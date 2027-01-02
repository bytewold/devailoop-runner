import { type ChildProcess, spawn } from 'node:child_process';
import { type AddressInfo, type Server, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContainerProcess,
  bindInstanceInContainer,
  checkLocalLlmInContainer,
  checkUrlInContainer,
  checkSandboxInContainer,
  runCommandInContainer,
} from '../src/client';
import { WORKING_COPY_CHAIN_SCRIPT } from '../src/container-runtime';
import { Frame, encodeFrame } from '../src/protocol';
import { type Docker, createRunner, removeLeftoverContainers } from '../src/docker-backend';

/** Stands in for Claude Code in its container: echoes each line of stdin in capitals, then exits 7. */
const ECHO = `
process.stderr.write('starting\\n');
let rest = '';
process.stdin.on('data', (d) => { rest += d; let i; while ((i = rest.indexOf('\\n')) >= 0) { process.stdout.write(rest.slice(0, i).toUpperCase() + '\\n'); rest = rest.slice(i + 1); } });
process.stdin.on('end', () => process.exit(7));
`;
const HANG = 'setInterval(() => {}, 1000)';

/** Docker as the runner sees it, running a script in place of each container. */
function fakeDocker(script: string, answers: Record<string, { code: number; stdout?: string; stderr?: string }> = {}) {
  const spawned: { args: string[]; env: Record<string, string>; child: ChildProcess }[] = [];
  const execs: string[][] = [];
  const docker: Docker = {
    spawn(args, env) {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      spawned.push({ args, env, child });
      return child;
    },
    async exec(args) {
      execs.push(args);
      // Removing or killing a container ends the docker command attached to it.
      if (args[0] === 'rm' || args[0] === 'kill') {
        for (const session of spawned)
          if (args.includes(session.args[session.args.indexOf('--name') + 1]!)) session.child.kill('SIGKILL');
      }
      const answer = answers[args[0]!] ?? { code: 0 };
      return { code: answer.code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
    },
  };
  return { docker, spawned, execs };
}

let server: Server | undefined;
afterEach(() => server?.close());

async function listen(docker: Docker): Promise<string> {
  server = createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'devailoop_worker-data', log: () => {} });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  // Like the worker, which tells its runner the instance before asking for anything.
  await bindInstanceInContainer(address, 'test-instance-0001');
  return address;
}

const spawnOptions = (overrides: Partial<ConstructorParameters<typeof ContainerProcess>[1]> = {}) => ({
  command: '/app/node_modules/claude',
  args: ['--output-format', 'stream-json'],
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  env: { HOME: '/data/agent-home', DATABASE_URL: 'postgres://secret', ANTHROPIC_API_KEY: 'sk-ant-x' },
  signal: new AbortController().signal,
  ...overrides,
});

const SHOP = { project: 'SHOP', projectId: 7 };

const exited = (process: ContainerProcess) =>
  new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    process.once('exit', (code, signal) => resolve([code, signal])),
  );

const collect = (process: ContainerProcess) => {
  let out = '';
  process.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return () => out;
};

describe('a session through the runner', () => {
  it("carries stdin, stdout, stderr and the exit code between the SDK and the container's process", async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const address = await listen(docker);
    let stderr = '';
    const process = new ContainerProcess(address, spawnOptions(), (text) => (stderr += text), SHOP);
    const out = collect(process);
    const exit = exited(process);
    process.stdin.write('hello\n');
    process.stdin.write('again\n');
    process.stdin.end();

    expect(await exit).toEqual([7, null]);
    expect(out()).toBe('HELLO\nAGAIN\n');
    expect(stderr).toBe('starting\n');
    expect(process.exitCode).toBe(7);

    // Only Claude Code's arguments go on, after the image; the worker's database address does not.
    const args = spawned[0]!.args;
    expect(args.slice(-2)).toEqual(['--output-format', 'stream-json']);
    // HOME is the runner's to set, to the Project's own home.
    expect(spawned[0]!.env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-x' });
    expect(args).toContain('HOME=/data/projects/SHOP/home');
    expect(args.join(' ')).not.toContain('postgres://secret');
  });

  it('passes on a notice of the runner, and drops one it cannot read', async () => {
    server = createServer((socket) => {
      socket.on('data', () => {
        socket.write(encodeFrame(Frame.notice, 'not json'));
        socket.write(
          encodeFrame(
            Frame.notice,
            JSON.stringify({ kind: 'docker-hub-mirror-unavailable', reason: 'it did not start' }),
          ),
        );
        socket.end(encodeFrame(Frame.exit, JSON.stringify({ code: 0, signal: null })));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const notices: unknown[] = [];
    const process = new ContainerProcess(address, spawnOptions(), undefined, SHOP, (notice) => notices.push(notice));
    expect(await exited(process)).toEqual([0, null]);
    expect(notices).toEqual([{ kind: 'docker-hub-mirror-unavailable', reason: 'it did not start' }]);
  });

  it('serves a request that names the claude-code engine, and refuses an unknown one', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const address = await listen(docker);
    const served = new ContainerProcess(address, spawnOptions(), undefined, { ...SHOP, engine: 'claude-code' });
    const exit = exited(served);
    served.stdin.end();
    expect(await exit).toEqual([7, null]);
    expect(spawned[0]!.args.slice(-2)).toEqual(['--output-format', 'stream-json']);

    const refused = new ContainerProcess(address, spawnOptions(), undefined, { ...SHOP, engine: 'other' });
    const failure = new Promise<Error>((resolve) => refused.once('error', resolve));
    refused.stdin.end();
    expect((await failure).message).toBe(
      'The runner refused the session: the runner has no engine profile named "other"',
    );
    expect(spawned).toHaveLength(1);
  });

  it('refuses a container runtime without page reading, and one of an unknown kind', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const address = await listen(docker);
    const refusedWith = async (target: Record<string, unknown>) => {
      const process = new ContainerProcess(address, spawnOptions(), undefined, { ...SHOP, ...target });
      const failure = new Promise<Error>((resolve) => process.once('error', resolve));
      return (await failure).message;
    };
    expect(await refusedWith({ containerRuntime: { kind: 'docker-api' } })).toContain(
      'containerRuntime needs pageReading',
    );
    expect(
      await refusedWith({ containerRuntime: { kind: 'dagger' }, pageReading: { sites: ['example.com'] } }),
    ).toContain('containerRuntime: the only kind is "docker-api"');
    expect(
      await refusedWith({
        cwd: '/data/chat-without-working-copy',
        containerRuntime: { kind: 'docker-api' },
        pageReading: { sites: ['example.com'] },
      }),
    ).toContain('containerRuntime is not for a chat without a working copy');
    expect(spawned).toHaveLength(0);
  });

  it('takes pageReading and containerRuntime on a command, with no model endpoint, and checks them as a session does', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const address = await listen(docker);
    const command = {
      cwd: '/data/projects/SHOP/working-copies/SHOP-1',
      script: 'true',
      timeoutMs: 5000,
      project: 'SHOP',
      allowedDomains: [],
      denyRead: [],
    };
    const failed = async (more: Record<string, unknown>) => {
      const result = await runCommandInContainer(address, { ...command, ...more }, () => undefined);
      return result.kind === 'failed' ? result.reason : result.kind;
    };
    expect(await failed({ containerRuntime: { kind: 'docker-api' } })).toContain('containerRuntime needs pageReading');
    expect(await failed({ pageReading: { sites: ['10.0.0.1'] } })).toContain(
      'pageReading: "10.0.0.1" is not a site name',
    );
    // Past the checks: the proxy cannot start for want of an image, which is not a complaint about a model.
    const reason = await failed({ pageReading: { sites: ['example.com'] } });
    expect(reason).toContain('the runner could not find its own image');
    expect(spawned).toHaveLength(0);
  });

  it('refuses a bad site list, and a page-reading session it cannot make safe, with the reason', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const address = await listen(docker);
    const badList = new ContainerProcess(address, spawnOptions(), undefined, {
      ...SHOP,
      pageReading: { sites: ['10.0.0.1'] },
    });
    const listFailure = new Promise<Error>((resolve) => badList.once('error', resolve));
    expect((await listFailure).message).toContain('pageReading: "10.0.0.1" is not a site name');

    // This runner has no image of its own to run the proxy in (no `self`).
    const unsafe = new ContainerProcess(address, spawnOptions(), undefined, {
      ...SHOP,
      pageReading: { sites: ['example.com'] },
    });
    const failure = new Promise<Error>((resolve) => unsafe.once('error', resolve));
    const error = (await failure) as Error & { code?: string; reason?: string };
    expect(error.message).toMatch(
      /^The runner refused the session: Not configured: the runner could not find its own image/,
    );
    expect([error.code, error.reason]).toEqual(['page-reading-unavailable', 'not-configured']);
    expect(spawned).toHaveLength(0);
  });

  it('drops the script path when the SDK names a JavaScript runtime as the command', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const process = new ContainerProcess(
      await listen(docker),
      spawnOptions({ command: '/usr/bin/node', args: ['/app/cli.js', '-p'] }),
      undefined,
      SHOP,
    );
    const exit = exited(process);
    process.stdin.end();
    await exit;
    expect(spawned[0]!.args.slice(-1)).toEqual(['-p']);
  });

  it('says so on stderr, and removes the container, when it ran out of memory', async () => {
    const { docker, execs, spawned } = fakeDocker('process.exit(137)', { container: { code: 0, stdout: 'true\n' } });
    const address = await listen(docker);
    let stderr = '';
    const process = new ContainerProcess(address, spawnOptions(), (text) => (stderr += text), SHOP);
    const exit = exited(process);
    process.stdin.end();
    expect(await exit).toEqual([137, null]);
    expect(process.outOfMemory).toEqual({ limit: '3g', backend: 'docker' });
    expect(stderr).toContain('ran out of memory');
    expect(stderr).toContain('DEVAILOOP_AGENT_MEMORY');
    const name = spawned[0]!.args[spawned[0]!.args.indexOf('--name') + 1]!;
    expect(execs).toContainEqual(['container', 'inspect', '--format', '{{.State.OOMKilled}}', name]);
    expect(execs).toContainEqual(['rm', '--force', name]);
  });

  const GIB = 1024 ** 3;
  const killedAfterASecond = 'setTimeout(() => process.exit(137), 1600)';

  it('says the machine ran out of memory, not the limit, when the session was killed far below its limit', async () => {
    const { docker } = fakeDocker(killedAfterASecond, {
      container: { code: 0, stdout: 'true\n' },
      exec: { code: 0, stdout: `${GIB}\n${3 * GIB}\n` },
    });
    const address = await listen(docker);
    let stderr = '';
    const process = new ContainerProcess(address, spawnOptions(), (text) => (stderr += text), SHOP);
    const exit = exited(process);
    process.stdin.end();
    expect(await exit).toEqual([137, null]);
    expect(process.outOfMemory).toEqual({ limit: '3g', backend: 'docker', cause: 'machine' });
    expect(stderr).toContain("worker's machine ran out of memory");
    expect(stderr).toContain("Lower the worker's Sessions on the Workers page");
    expect(stderr).not.toContain('raises the limit');
  });

  it('still says the limit when the session had nearly reached it', async () => {
    const { docker } = fakeDocker(killedAfterASecond, {
      container: { code: 0, stdout: 'true\n' },
      exec: { code: 0, stdout: `${Math.floor(2.9 * GIB)}\n${3 * GIB}\n` },
    });
    const address = await listen(docker);
    let stderr = '';
    const process = new ContainerProcess(address, spawnOptions(), (text) => (stderr += text), SHOP);
    const exit = exited(process);
    process.stdin.end();
    await exit;
    expect(process.outOfMemory).toEqual({ limit: '3g', backend: 'docker' });
    expect(stderr).toContain('raises the limit');
  });

  it('says nothing about memory, and still removes the container, when it ended otherwise', async () => {
    const { docker, execs, spawned } = fakeDocker('process.exit(1)', { container: { code: 0, stdout: 'false\n' } });
    const address = await listen(docker);
    let stderr = '';
    const process = new ContainerProcess(address, spawnOptions(), (text) => (stderr += text), SHOP);
    const exit = exited(process);
    process.stdin.end();
    expect(await exit).toEqual([1, null]);
    expect(stderr).toBe('');
    const name = spawned[0]!.args[spawned[0]!.args.indexOf('--name') + 1]!;
    expect(execs).toContainEqual(['rm', '--force', name]);
  });

  it('removes the container when the session is killed', async () => {
    const { docker, execs } = fakeDocker(HANG);
    const process = new ContainerProcess(await listen(docker), spawnOptions(), undefined, SHOP);
    const exit = exited(process);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(process.kill('SIGKILL')).toBe(true);

    await exit;
    expect(process.killed).toBe(true);
    expect(execs.some((args) => args[0] === 'rm' && args[1] === '--force')).toBe(true);
  });

  it('removes the container when the SDK aborts the session', async () => {
    const { docker, execs } = fakeDocker(HANG);
    const controller = new AbortController();
    const process = new ContainerProcess(
      await listen(docker),
      spawnOptions({ signal: controller.signal }),
      undefined,
      SHOP,
    );
    const exit = exited(process);
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await exit;
    expect(execs.some((args) => args[0] === 'kill' || args[0] === 'rm')).toBe(true);
  });

  it('removes the container when the worker goes away mid-session', async () => {
    const { docker, execs, spawned } = fakeDocker(HANG);
    const process = new ContainerProcess(await listen(docker), spawnOptions(), undefined, SHOP);
    await new Promise((resolve) => setTimeout(resolve, 200));
    (process as unknown as { socket: { destroy(): void } }).socket.destroy();

    await new Promise((resolve) => spawned[0]!.child.once('exit', resolve));
    const name = spawned[0]!.args[spawned[0]!.args.indexOf('--name') + 1];
    expect(execs).toContainEqual(['rm', '--force', name]);
  });

  it('refuses a working directory outside the data volume, starting nothing', async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const process = new ContainerProcess(await listen(docker), spawnOptions({ cwd: '/run/secrets' }), undefined, SHOP);
    const errors: Error[] = [];
    process.on('error', (error) => errors.push(error));
    await exited(process);
    expect(errors[0]?.message).toContain("must be a Ticket's working copy");
    expect(spawned).toHaveLength(0);
  });

  it('checks the chain of the working directory first for a review, and starts nothing when it is refused', async () => {
    const line = 'The working copy was not used: `/data/projects/SHOP/working-copies` is a symbolic link (to `../..`).';
    const run = async (answer: { code: number; stderr?: string }) => {
      const { docker, spawned, execs } = fakeDocker(ECHO, { run: answer });
      const { exec } = docker;
      // The sandbox check, which comes before it, passes.
      docker.exec = async (args, options) =>
        args.some((arg) => arg.startsWith('devailoop-check-'))
          ? { code: 0, stdout: '', stderr: '' }
          : exec(args, options);
      server = createRunner({
        docker,
        image: 'devailoop-agent-base',
        egressProxyImage: 'runner:1',
        dataVolume: 'devailoop_worker-data',
        log: () => {},
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
      await bindInstanceInContainer(address, 'test-instance-0001');
      const process = new ContainerProcess(address, spawnOptions(), undefined, { ...SHOP, readOnly: true });
      const errors: Error[] = [];
      process.on('error', (error) => errors.push(error));
      process.stdin.end();
      await exited(process);
      server.close();
      return { errors, spawned, execs };
    };
    const refused = await run({ code: 3, stderr: `${line}\n` });
    expect(refused.errors[0]?.message).toContain(line);
    expect(refused.spawned).toHaveLength(0);
    const checks = refused.execs.filter((a) => a.includes(WORKING_COPY_CHAIN_SCRIPT));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain('runner:1');
    // A check that cannot be run refuses too.
    const broken = await run({ code: 125, stderr: 'docker: error\n' });
    expect(broken.errors[0]?.message).toContain('could not be checked');
    expect(broken.spawned).toHaveLength(0);
    // Passed, the review starts, with its working directory mounted read-only.
    const passed = await run({ code: 0 });
    expect(passed.errors).toEqual([]);
    expect(passed.spawned).toHaveLength(1);
    expect(passed.spawned[0]!.args.join(' ')).toContain('working-copies/SHOP-1,volume-subpath');
  });

  it("refuses another Project's working copy, starting nothing", async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const process = new ContainerProcess(
      await listen(docker),
      spawnOptions({ cwd: '/data/projects/BLOG/working-copies/BLOG-3' }),
      undefined,
      SHOP,
    );
    const errors: Error[] = [];
    process.on('error', (error) => errors.push(error));
    await exited(process);
    expect(errors[0]?.message).toContain('belongs to a Ticket of BLOG, not of SHOP');
    expect(spawned).toHaveLength(0);
  });

  it("mounts only the session's own working copy, home and Claude Code directory", async () => {
    const { docker, spawned } = fakeDocker(ECHO);
    const process = new ContainerProcess(await listen(docker), spawnOptions(), undefined, SHOP);
    const exit = exited(process);
    process.stdin.end();
    await exit;
    const { args } = spawned[0]!;
    expect(args.filter((arg, i) => args[i - 1] === '--mount')).toEqual([
      'type=tmpfs,target=/data,tmpfs-size=1m,tmpfs-mode=0555',
      'type=volume,source=devailoop_worker-data,target=/data/claude-configs/SHOP,volume-subpath=claude-configs/SHOP,volume-nocopy',
      'type=volume,source=devailoop_worker-data,target=/data/projects/SHOP/home,volume-subpath=projects/SHOP/home,volume-nocopy',
      'type=volume,source=devailoop_worker-data,target=/data/projects/SHOP/transfer,volume-subpath=projects/SHOP/transfer,volume-nocopy,readonly',
      'type=tmpfs,target=/data/projects/SHOP/working-copies,tmpfs-size=1m,tmpfs-mode=0555,readonly',
      'type=volume,source=devailoop_worker-data,target=/data/projects/SHOP/working-copies/SHOP-1,volume-subpath=projects/SHOP/working-copies/SHOP-1,volume-nocopy',
    ]);
  });

  it('says so when the runner cannot be reached', async () => {
    const process = new ContainerProcess('127.0.0.1:1', spawnOptions(), undefined, SHOP);
    const errors: Error[] = [];
    process.on('error', (error) => errors.push(error));
    await exited(process);
    expect(errors[0]?.message).toContain('could not be reached');
  });
});

describe("the sandbox check in the Agent's image", () => {
  it('passes when the check runs, and is run once per image', async () => {
    const { docker, execs } = fakeDocker(ECHO, { image: { code: 0, stdout: 'sha256:abc\n' } });
    const address = await listen(docker);
    expect(await checkSandboxInContainer(address)).toEqual({ available: true });
    expect(await checkSandboxInContainer(address)).toEqual({ available: true });
    expect(execs.filter((args) => args[0] === 'run')).toHaveLength(1);
  });

  it('runs the check again after a failure, so a fixed host is noticed', async () => {
    const { docker, execs } = fakeDocker(ECHO, {
      image: { code: 0, stdout: 'sha256:abc\n' },
      run: { code: 6, stderr: 'apply-seccomp: nested userns\n' },
    });
    const address = await listen(docker);
    const runs = () => execs.filter((args) => args[0] === 'run').length;
    expect(await checkSandboxInContainer(address)).toMatchObject({ available: false });
    expect(runs()).toBe(1);
    expect(await checkSandboxInContainer(address)).toMatchObject({ available: false });
    expect(runs()).toBe(2);
  });

  it('fails, saying why, when bubblewrap cannot run in the image', async () => {
    const { docker } = fakeDocker(ECHO, {
      image: { code: 0, stdout: 'sha256:abc\n' },
      run: { code: 4, stderr: 'bwrap: No permissions to create new namespace\n' },
    });
    const check = await checkSandboxInContainer(await listen(docker));
    expect(check).toEqual({
      available: false,
      reason: expect.stringContaining('No permissions to create new namespace'),
    });
  });

  it("fails, saying how to fix it, when the image has no directory for the sandbox's sockets", async () => {
    const said =
      "the Agent's image must create /var/lib/devailoop-sandbox, owned by agent; build it on devailoop-agent-base";
    const { docker } = fakeDocker(ECHO, {
      image: { code: 0, stdout: 'sha256:abc\n' },
      run: { code: 5, stderr: `${said}\n` },
    });
    const check = await checkSandboxInContainer(await listen(docker));
    expect(check).toEqual({ available: false, reason: `In the Agent's image: ${said}` });
  });

  it("fails, with srt's own line and a pointer to the docs, when the host refuses the nested user namespace", async () => {
    const said =
      'apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN)';
    const { docker } = fakeDocker(ECHO, {
      image: { code: 0, stdout: 'sha256:abc\n' },
      run: { code: 6, stderr: `Error: something first\n${said}\n` },
    });
    const check = await checkSandboxInContainer(await listen(docker));
    expect(check).toEqual({ available: false, reason: expect.stringContaining(said) });
    expect(check).toMatchObject({ reason: expect.stringContaining('docs/install.md, "Ubuntu 26.04 hosts"') });
    expect(check).toMatchObject({ reason: expect.stringContaining('checks again each time it starts') });
  });

  it("fails with srt's first line and no Ubuntu pointer for any other srt failure", async () => {
    const { docker } = fakeDocker(ECHO, {
      image: { code: 0, stdout: 'sha256:abc\n' },
      run: { code: 6, stderr: 'Error: listen EPERM: operation not permitted\n' },
    });
    const check = await checkSandboxInContainer(await listen(docker));
    expect(check).toEqual({ available: false, reason: expect.stringContaining('listen EPERM') });
    expect(check).not.toMatchObject({ reason: expect.stringContaining('Ubuntu 26.04') });
  });

  it('fails when the image is not there', async () => {
    const { docker } = fakeDocker(ECHO, { image: { code: 1, stderr: 'Error: No such image: devailoop-agent-base\n' } });
    const check = await checkSandboxInContainer(await listen(docker));
    expect(check).toEqual({ available: false, reason: expect.stringContaining('No such image') });
  });

  it('fails when the runner cannot be reached', async () => {
    expect(await checkSandboxInContainer('127.0.0.1:1')).toMatchObject({ available: false, unreachable: true });
  });
});

describe('leftover containers', () => {
  it('are found by their label and removed', async () => {
    const { docker, execs } = fakeDocker(ECHO, {
      ps: { code: 0, stdout: 'aaa\nbbb\n' },
      container: { code: 0, stdout: 'aaa\tv\nbbb\t\n' },
    });
    expect(await removeLeftoverContainers(docker, 'v')).toBe(2);
    expect(execs).toEqual([
      ['ps', '--all', '--quiet', '--no-trunc', '--filter', 'label=devailoop.session'],
      ['container', 'inspect', '--format', '{{.Id}}\t{{index .Config.Labels "devailoop.owner"}}', 'aaa', 'bbb'],
      ['rm', '--force', 'aaa', 'bbb'],
    ]);
  });
});

describe('testing a URL through the runner', () => {
  const check = { url: 'https://example.org/', allowedDomains: ['example.org'] };

  it('reads what the script in the container found', async () => {
    const { docker, execs } = fakeDocker(ECHO, {
      run: { code: 0, stdout: '', stderr: '\nDEVAILOOP-URL-CHECK 0 200 200 0.25\nDEVAILOOP-URL-REDIRECT \n' },
    });
    expect(await checkUrlInContainer(await listen(docker), check)).toEqual({ kind: 'answered', status: 200, ms: 250 });
    expect(execs.find((args) => args[0] === 'run')!.at(-1)).toBe(check.url);
  });

  it('refuses a URL that is not http or https before any container', async () => {
    const { docker, execs } = fakeDocker(ECHO);
    await expect(checkUrlInContainer(await listen(docker), { ...check, url: 'file:///x' })).rejects.toThrow(
      /http or https/,
    );
    expect(execs.some((args) => args[0] === 'run')).toBe(false);
  });
});

describe('checking a Local LLM through the runner', () => {
  const llm = { host: 'host.docker.internal', port: 11434, model: 'qwen3.5:9b' };

  it('says it answered when the status is 2xx', async () => {
    const { docker, execs } = fakeDocker(ECHO, { run: { code: 0, stdout: '{"content":[]}\n200' } });
    expect(await checkLocalLlmInContainer(await listen(docker), llm)).toMatchObject({ ok: true });
    expect(execs.find((args) => args[0] === 'run')).toContain('http://host.docker.internal:11434');
  });

  it('reports the context window Ollama lists for the model, also for an implied :latest tag', async () => {
    const ps = (name: string) => JSON.stringify({ models: [{ name, model: name, context_length: 4096 }] });
    for (const [listed, wanted] of [
      ['qwen3.5:9b', 'qwen3.5:9b'],
      ['llama3:latest', 'llama3'],
    ]) {
      const { docker } = fakeDocker(ECHO, {
        run: { code: 0, stdout: `{"content":[]}\n200\n---api-ps---\n${ps(listed!)}` },
      });
      expect(await checkLocalLlmInContainer(await listen(docker), { ...llm, model: wanted! })).toMatchObject({
        ok: true,
        contextLength: 4096,
      });
    }
  });

  it('passes without a context window when /api/ps is missing, not JSON or does not list the model', async () => {
    for (const ps of ['', '404 page not found', '{"models":[{"name":"other:1b","context_length":4096}]}']) {
      const { docker } = fakeDocker(ECHO, { run: { code: 0, stdout: `{"content":[]}\n200\n---api-ps---\n${ps}` } });
      const reply = await checkLocalLlmInContainer(await listen(docker), llm);
      expect(reply).toMatchObject({ ok: true });
      expect(reply).not.toHaveProperty('contextLength');
    }
  });

  it('says what the server answered with when it refuses', async () => {
    const { docker } = fakeDocker(ECHO, { run: { code: 0, stdout: '{"error":"model not found"}\n404' } });
    expect(await checkLocalLlmInContainer(await listen(docker), llm)).toEqual({
      ok: false,
      kind: 'http',
      status: 404,
      body: '{"error":"model not found"}',
    });
  });

  it("says it could not be reached, with curl's message", async () => {
    const { docker } = fakeDocker(ECHO, {
      run: { code: 7, stderr: 'curl: (7) Failed to connect to host.docker.internal port 11434\n' },
    });
    expect(await checkLocalLlmInContainer(await listen(docker), llm)).toEqual({
      ok: false,
      kind: 'unreachable',
      detail: 'curl: (7) Failed to connect to host.docker.internal port 11434',
    });
  });

  it('refuses a host that is not plain, without starting a container', async () => {
    const { docker, execs } = fakeDocker(ECHO);
    await expect(checkLocalLlmInContainer(await listen(docker), { ...llm, host: 'x;y' })).rejects.toThrow(
      /refused.*host/,
    );
    expect(execs.filter((args) => args[0] === 'run')).toHaveLength(0);
  });
});
