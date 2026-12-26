import { type ChildProcess, spawn } from 'node:child_process';
import type { AddressInfo, Server } from 'node:net';
import { homeDenyWrite } from '@devailoop/runner-shared';
import { afterEach, describe, expect, it } from 'vitest';

const HOME = '/data/projects/SHOP/home';
import {
  bindInstanceInContainer,
  openEngineContainer,
  runEngineExecInContainer,
  selfUpdateInContainer,
} from '../src/client';
import {
  commandListsProblem,
  commandSandboxSettings,
  engineContainerRunArgs,
  engineExecArgs,
  engineExecKillArgs,
} from '../src/docker-args';
import { WORKING_COPY_CHAIN_SCRIPT } from '../src/container-runtime';
import { RUNNER_PROTOCOL_VERSION } from '../src/protocol';
import { type Docker, createRunner } from '../src/docker-backend';

const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const open = { cwd, project: 'SHOP', readOnly: false };
const command = {
  cwd,
  script: 'ls',
  timeoutMs: 60_000,
  project: 'SHOP',
  allowedDomains: ['registry.npmjs.org'],
  denyRead: ['/data/secrets/key.pem'],
  denyWrite: [`${cwd}/.git/config`],
  readOnly: false,
};

/** A Docker whose `run` stays up until removed, and whose `exec` prints `script`'s output. */
function fakeDocker(script: string, killsExec = true) {
  /** The container's `oom_kill` count (null: unreadable); `onExec` is what the command's start does to it. */
  const memory = {
    kills: null as number | null,
    /** The `oom` count: how often the container reached its own limit (null: the line is missing). */
    hits: null as number | null,
    oomKilled: false,
    onExec: (_exec: ChildProcess, _run?: ChildProcess) => {},
  };
  const runs: { args: string[]; child: ChildProcess }[] = [];
  const execs: { args: string[]; child: ChildProcess }[] = [];
  const calls: string[][] = [];
  const docker: Docker = {
    spawn(args) {
      const isRun = args[0] === 'run';
      const child = spawn(process.execPath, ['-e', isRun ? 'setInterval(() => {}, 1000)' : script], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      (isRun ? runs : execs).push({ args, child });
      if (!isRun) memory.onExec(child, runs[0]?.child);
      return child;
    },
    async exec(args) {
      calls.push(args);
      if (args.includes('/sys/fs/cgroup/memory.events'))
        return memory.kills === null
          ? { code: 1, stdout: '', stderr: 'gone' }
          : {
              code: 0,
              stdout: `low 0\n${memory.hits === null ? '' : `oom ${memory.hits}\n`}oom_kill ${memory.kills}\n`,
              stderr: '',
            };
      if (args.includes('{{.State.OOMKilled}}')) return { code: 0, stdout: `${memory.oomKilled}\n`, stderr: '' };
      if (args[0] === 'rm') for (const run of runs) run.child.kill('SIGKILL');
      if (killsExec && args[0] === 'exec' && args.includes('kill -KILL "-$(cat "$1")" 2>/dev/null; rm -f "$1"'))
        for (const e of execs) e.child.kill('SIGKILL');
      return { code: 0, stdout: 'true\n', stderr: '' };
    },
  };
  return { docker, runs, execs, calls, memory };
}

let server: Server | undefined;
afterEach(() => server?.close());
async function listen(docker: Docker): Promise<string> {
  server = createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'vol', log: () => {} });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  await bindInstanceInContainer(address, 'test-instance-0001');
  return address;
}
const settingsOf = (args: string[]) => JSON.parse(args.at(-3)!);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a session container of the new engine', () => {
  it('is protocol 3 or newer', () => {
    expect(RUNNER_PROTOCOL_VERSION).toBeGreaterThanOrEqual(3);
  });

  it('is started with a session’s mounts and no variable of the worker’s', () => {
    const args = engineContainerRunArgs({ name: 'c1', image: 'devailoop-agent-base', dataVolume: 'vol', ...open });
    const image = args.indexOf('devailoop-agent-base');
    const options = args.slice(0, image);
    expect(options.filter((a, i) => options[i - 1] === '--env')).toEqual([
      'TMPDIR=/var/lib/devailoop-sandbox',
      expect.stringMatching(/^HOME=/),
      expect.stringMatching(/^CLAUDE_CONFIG_DIR=/),
    ]);
    expect(options).not.toContain('--env-file');
    expect(args.join(' ')).not.toMatch(/API_KEY|AWS_|OPENAI|GOOGLE_GENERATIVE/);
    // Only transfer and working-copies are read-only; the working copy is writable.
    expect(args.filter((a) => a.endsWith(',readonly')).map((a) => /target=([^,]+)/.exec(a)![1])).toEqual([
      '/data/projects/SHOP/transfer',
      '/data/projects/SHOP/working-copies',
    ]);
    const readOnly = engineContainerRunArgs({
      name: 'c1',
      image: 'devailoop-agent-base',
      dataVolume: 'vol',
      ...open,
      readOnly: true,
    });
    expect(readOnly.join(' ')).toMatch(/target=\/data\/projects\/SHOP\/working-copies\/SHOP-1,[^ ]*readonly/);
  });

  it('makes its sandbox settings afresh for each command, with the writes chosen by the runner', () => {
    const base = { name: 'c1', pidFile: '/p', ...command };
    const first = settingsOf(engineExecArgs(base));
    expect(first.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home', cwd]);
    expect(first.filesystem.denyWrite).toEqual([...command.denyWrite, ...homeDenyWrite(HOME)]);
    const second = settingsOf(
      engineExecArgs({ ...base, readOnly: true, allowedDomains: [], denyWrite: [...command.denyWrite, cwd] }),
    );
    expect(second.filesystem.allowWrite).toEqual([]);
    expect(second.filesystem.denyWrite).toEqual([...command.denyWrite, cwd]);
    expect(second.network.allowedDomains).toEqual([]);
    expect(engineExecArgs(base).join(' ')).not.toMatch(/--env|API_KEY/);
    expect(engineExecKillArgs('c1', '/p')).toContain('/p');
  });

  it('runs commands with settings of their own, in the one container', async () => {
    const { docker, runs, execs } = fakeDocker("process.stdout.write('out\\n'); process.exit(3)");
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    let out = '';
    const first = await runEngineExecInContainer(address, { ...command, handle: container.handle }, (t) => (out += t));
    const second = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, allowedDomains: [], denyWrite: [] },
      () => {},
    );
    expect(first).toEqual({ kind: 'finished', exitCode: 3 });
    expect(second).toEqual({ kind: 'finished', exitCode: 3 });
    expect(out).toContain('out');
    expect(runs).toHaveLength(1);
    expect(execs).toHaveLength(2);
    expect(settingsOf(execs[0]!.args).filesystem.denyWrite).toEqual([...command.denyWrite, ...homeDenyWrite(HOME)]);
    expect(settingsOf(execs[1]!.args).filesystem.denyWrite).toEqual(homeDenyWrite(HOME));
    expect(settingsOf(execs[1]!.args).network.allowedDomains).toEqual([]);
    container.close();
  });

  it('ends only the command when it is given up on, and the container stays', async () => {
    const { docker, execs, calls } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const controller = new AbortController();
    const pending = runEngineExecInContainer(
      address,
      { ...command, handle: container.handle },
      () => {},
      controller.signal,
    );
    setTimeout(() => controller.abort(), 200);
    expect(await pending).toMatchObject({ kind: 'failed' });
    await wait(300);
    expect(execs).toHaveLength(1);
    expect(calls.some((c) => c.includes('kill -KILL "-$(cat "$1")" 2>/dev/null; rm -f "$1"'))).toBe(true);
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
    container.close();
  });

  it('ends only the command when its time is up', async () => {
    const { docker, calls } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, timeoutMs: 1000 },
      () => {},
    );
    expect(result).toEqual({ kind: 'timed_out' });
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
    container.close();
  });

  it('reports a time-out even when docker exec ends with the shell code of a kill (9)', async () => {
    const { docker } = fakeDocker('setTimeout(() => process.exit(9), 1500)', false);
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, timeoutMs: 1000 },
      () => {},
    );
    expect(result).toEqual({ kind: 'timed_out' });
    container.close();
  });

  it('is removed when the connection that asked for it closes, and takes no command after that', async () => {
    const { docker, calls } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    container.close();
    await wait(300);
    expect(calls.some((c) => c[0] === 'rm' && c[1] === '--force')).toBe(true);
    const late = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(late).toMatchObject({ kind: 'failed', reason: expect.stringContaining('no such container') });
  });

  it('tells the worker when the runner removes it from its side', async () => {
    const { docker, runs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    runs[0]!.child.kill('SIGKILL');
    expect(await container.closed).toMatch(/closed/);
  });

  it('refuses a command that is not its own, and one for a handle nobody was given, running nothing', async () => {
    const { docker, execs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const run = (patch: Record<string, unknown>) =>
      runEngineExecInContainer(address, { ...command, handle: container.handle, ...patch }, () => {});
    expect(await run({ readOnly: true })).toMatchObject({ kind: 'failed', reason: expect.stringContaining('own') });
    expect(await run({ cwd: '/data/projects/SHOP/working-copies/SHOP-2' })).toMatchObject({ kind: 'failed' });
    expect(await run({ project: 'OTHER' })).toMatchObject({ kind: 'failed' });
    expect(await run({ denyWrite: ['x'] })).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('denied writes'),
    });
    expect(await run({ handle: 'deadbeef' })).toMatchObject({ kind: 'failed' });
    expect(execs).toHaveLength(0);
    container.close();
  });

  it('checks the working directory chain before it starts a read-only container, and starts none when it is refused', async () => {
    const line =
      'The working copy was not used: `/data/projects/SHOP/working-copies/SHOP-1` is a symbolic link (to `../x`).';
    const { docker, runs, calls } = fakeDocker('process.exit(0)');
    const checked: Docker = {
      ...docker,
      async exec(args, options) {
        if (args.includes(WORKING_COPY_CHAIN_SCRIPT)) {
          calls.push(args);
          return { code: 3, stdout: '', stderr: `${line}\n` };
        }
        return docker.exec(args, options);
      },
    };
    server = createRunner({
      docker: checked,
      image: 'devailoop-agent-base',
      egressProxyImage: 'runner:1',
      dataVolume: 'vol',
      log: () => {},
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await bindInstanceInContainer(address, 'test-instance-0001');
    await expect(openEngineContainer(address, { ...open, readOnly: true })).rejects.toThrow(line);
    expect(runs).toHaveLength(0);
    const helper = calls.find((c) => c.includes(WORKING_COPY_CHAIN_SCRIPT))!;
    expect(helper).toContain('runner:1');
    expect(helper.join(' ')).toContain('volume-subpath=projects/SHOP,volume-nocopy,readonly');
    // A writable container mounts only the Project's directory: nothing to check.
    expect(calls.filter((c) => c.includes(WORKING_COPY_CHAIN_SCRIPT))).toHaveLength(1);
    await openEngineContainer(address, open);
    expect(calls.filter((c) => c.includes(WORKING_COPY_CHAIN_SCRIPT))).toHaveLength(1);
  });

  it("refuses another Project's working copy and a foreign image, starting nothing", async () => {
    const { docker, runs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    await expect(
      openEngineContainer(address, { ...open, cwd: '/data/projects/OTHER/working-copies/OTHER-1' }),
    ).rejects.toThrow(/OTHER/);
    await expect(openEngineContainer(address, { ...open, image: 'evil:latest', projectId: 7 })).rejects.toThrow(
      /not an Environment image/,
    );
    await expect(openEngineContainer(address, { ...open, readOnly: 'yes' as unknown as boolean })).rejects.toThrow(
      /readOnly/,
    );
    expect(runs).toHaveLength(0);
  });
});

describe('a command of the new engine that runs out of memory', () => {
  const oomLimit = { limit: '3g', backend: 'docker' };

  it('is told as out of memory, with its own exit code, when the count of kills rose while it ran', async () => {
    const { docker, memory } = fakeDocker('process.exit(2)');
    memory.kills = 4;
    memory.onExec = () => void (memory.kills = 5);
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(result).toEqual({ kind: 'out_of_memory', oom: oomLimit, exitCode: 2 });
    container.close();
  });

  it('is an ordinary exit when the count did not rise, or the command succeeded', async () => {
    const failing = fakeDocker('process.exit(2)');
    failing.memory.kills = 4;
    let address = await listen(failing.docker);
    let container = await openEngineContainer(address, open);
    expect(await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {})).toEqual({
      kind: 'finished',
      exitCode: 2,
    });
    container.close();
    server?.close();

    const succeeding = fakeDocker('process.exit(0)');
    succeeding.memory.kills = 4;
    succeeding.memory.onExec = () => void (succeeding.memory.kills = 5);
    address = await listen(succeeding.docker);
    container = await openEngineContainer(address, open);
    expect(await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {})).toEqual({
      kind: 'finished',
      exitCode: 0,
    });
    container.close();
  });

  it('is told as the machine running out when kills rose but the container never reached its own limit', async () => {
    const { docker, memory } = fakeDocker('process.exit(137)');
    memory.kills = 4;
    memory.hits = 2;
    memory.onExec = () => void (memory.kills = 5);
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(result).toEqual({ kind: 'out_of_memory', oom: { ...oomLimit, cause: 'machine' }, exitCode: 137 });
    container.close();
  });

  it('is told as passing its limit when both the kills and the limit hits rose', async () => {
    const { docker, memory } = fakeDocker('process.exit(137)');
    memory.kills = 4;
    memory.hits = 2;
    memory.onExec = () => {
      memory.kills = 5;
      memory.hits = 3;
    };
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(result).toEqual({ kind: 'out_of_memory', oom: oomLimit, exitCode: 137 });
    container.close();
  });

  it('is reported as it is when the count cannot be read (cgroup v1)', async () => {
    const { docker, memory } = fakeDocker('process.exit(137)');
    memory.oomKilled = true;
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(result).toEqual({ kind: 'finished', exitCode: 137 });
    container.close();
  });

  it('is told with the container’s end when the whole container was killed for memory', async () => {
    const { docker, memory, runs } = fakeDocker('setInterval(() => {}, 1000)');
    memory.kills = 0;
    memory.oomKilled = true;
    memory.onExec = (exec) => {
      memory.kills = null;
      // The container goes, and the command's `docker exec` with it.
      setTimeout(() => {
        runs[0]!.child.kill('SIGKILL');
        exec.kill('SIGKILL');
      }, 100);
    };
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const pending = runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    const result = await Promise.race([pending, wait(8000).then(() => 'hung')]);
    expect(result).toMatchObject({ kind: 'out_of_memory', oom: oomLimit, containerEnded: true });
    await container.closed;
    expect(container.outOfMemory).toEqual(oomLimit);
  }, 15_000);

  it('tells the worker the container ended for memory when it ends with no command running', async () => {
    const { docker, memory, runs } = fakeDocker('process.exit(0)');
    memory.oomKilled = true;
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    runs[0]!.child.kill('SIGKILL');
    await container.closed;
    expect(container.outOfMemory).toEqual(oomLimit);
    expect(container.outOfMemory).not.toBeNull();
  });
});

describe('an update while a session container is served', () => {
  it('is refused as busy for as long as the engine container connection is open', async () => {
    const { docker: inner } = fakeDocker('');
    const repo = 'ghcr.io/acme/devailoop-runner';
    const inspect = JSON.stringify([
      {
        Image: 'sha256:own',
        Config: { Image: `${repo}:0.4.0`, Labels: { 'com.docker.compose.project': 'devailoop' } },
        Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }],
      },
    ]);
    const docker: Docker = {
      spawn: (args, options) => inner.spawn(args, options),
      async exec(args) {
        const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
        if (args[0] === 'container' && args[1] === 'inspect' && !args.includes('--format')) return ok(inspect);
        if (args[0] === 'image' && args.includes('{{json .RepoDigests}}')) return ok('[]');
        if (args[0] === 'ps') return ok('');
        return inner.exec(args);
      },
    };
    server = createRunner({
      docker,
      image: 'devailoop-agent-base',
      dataVolume: 'vol',
      log: () => {},
      selfUpdate: {
        env: { DEVAILOOP_VERSION: '0.4.0' },
        self: 'abc123',
        cosign: async () => ({ code: 1, stdout: '', stderr: '' }),
        trustedRoot: '',
      },
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await bindInstanceInContainer(address, 'test-instance-0001');
    const container = await openEngineContainer(address, open);
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(await selfUpdateInContainer(address, { version: '0.5.0', digest })).toMatchObject({
      outcome: 'refused',
      busy: true,
    });
    expect(container.handle).toBeTruthy();
  });
});

const sandboxInput = {
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  script: 'ls',
  timeoutMs: 60_000,
  project: 'SHOP',
  allowedDomains: ['registry.npmjs.org'],
  denyRead: ['/data/secrets/key.pem'],
  denyWrite: ['/data/projects/SHOP/working-copies/SHOP-1/.git/config'],
  readOnly: false,
};

describe('the sandbox of an engine-exec command', () => {
  it('lets the runner choose what is writable and adds the worker’s denials', () => {
    const settings = JSON.parse(commandSandboxSettings(sandboxInput));
    expect(settings.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home', sandboxInput.cwd]);
    expect(settings.filesystem.denyWrite).toEqual([...sandboxInput.denyWrite, ...homeDenyWrite(HOME)]);
    expect(settings.filesystem.denyRead).toEqual(['/data/claude-configs/SHOP', '/data/secrets/key.pem']);
  });

  it('does not offer the working directory as writable when the worker denies all of it (a code review)', () => {
    const settings = JSON.parse(commandSandboxSettings({ ...sandboxInput, denyWrite: [sandboxInput.cwd] }));
    expect(settings.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home']);
    expect(settings.filesystem.denyWrite).toEqual([sandboxInput.cwd, ...homeDenyWrite(HOME)]);
  });

  it('writes nowhere when read-only, but can still read its home and working copy', () => {
    const settings = JSON.parse(commandSandboxSettings({ ...sandboxInput, readOnly: true }));
    expect(settings.filesystem.allowWrite).toEqual([]);
    expect(settings.filesystem.denyWrite).toEqual(sandboxInput.denyWrite);
    expect(settings.filesystem.allowRead).toEqual(['/data/projects/SHOP/home', sandboxInput.cwd]);
  });

  it('leaves a plain command without allowRead', () => {
    const { denyWrite: _d, readOnly: _r, ...plain } = sandboxInput;
    expect(JSON.parse(commandSandboxSettings(plain)).filesystem).not.toHaveProperty('allowRead');
  });
});

describe("an engine-exec request's lists", () => {
  const ok = { script: 'true', allowedDomains: [], denyRead: [], denyWrite: [], readOnly: false, timeoutMs: 5000 };
  it('is refused for bad lists or a flag that is not true or false', () => {
    expect(commandListsProblem(ok)).toBeNull();
    expect(commandListsProblem({ ...ok, denyWrite: ['relative'] })).toMatch(/denied writes/);
    expect(commandListsProblem({ ...ok, denyWrite: undefined })).toMatch(/denied writes/);
    expect(commandListsProblem({ ...ok, readOnly: 'yes' })).toMatch(/readOnly/);
    expect(commandListsProblem({ ...ok, readOnly: undefined })).toMatch(/readOnly/);
  });
});
