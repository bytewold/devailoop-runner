import { type ChildProcess, spawn } from 'node:child_process';
import type { AddressInfo, Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bindInstanceInContainer, runCommandInContainer } from '../src/client';
import { commandRunArgs } from '../src/docker-args';
import { type Docker, createRunner } from '../src/docker-backend';

const PROXY = `process.stdout.write('{"event":"listening","session":"x","address":"172.20.0.2:3128"}\\n'); setInterval(() => {}, 1000)`;
const COMMAND = `process.stdin.on('end', () => { process.stdout.write('stdin-closed\\n'); process.exit(3); }); process.stdin.resume()`;

/** Docker as the runner sees it: the proxy lists itself, the command ends when its stdin is closed. */
function fakeDocker() {
  const spawned: { args: string[]; env: Record<string, string>; child: ChildProcess }[] = [];
  const execs: string[][] = [];
  const docker: Docker = {
    spawn(args, env) {
      const script = args.includes('/app/dist/egress-proxy.js') ? PROXY : COMMAND;
      const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      spawned.push({ args, env, child });
      return child;
    },
    async exec(args) {
      execs.push(args);
      if (args[0] === 'rm')
        for (const s of spawned) if (args.includes(s.args[s.args.indexOf('--name') + 1]!)) s.child.kill();
      const probe = args[0] === 'run' && args.includes('/app/dist/egress-probe.js');
      return { code: 0, stdout: probe ? '{"failures":[]}\n' : '', stderr: '' };
    },
  };
  return { docker, spawned, execs };
}

let server: Server | undefined;
afterEach(() => server?.close());

async function listen(docker: Docker): Promise<string> {
  server = createRunner({
    docker,
    image: 'devailoop-agent-base',
    dataVolume: 'devailoop_worker-data',
    egressProxyImage: 'sha256:runner',
    log: () => {},
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  await bindInstanceInContainer(address, 'test-instance-0001');
  return address;
}

const command = {
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  script: 'pnpm test',
  timeoutMs: 20_000,
  project: 'SHOP',
  allowedDomains: ['registry.npmjs.org', 'container-runtime'],
  denyRead: [],
};

describe('a command with pageReading, through the Docker backend', () => {
  it('runs on the egress network with the proxy variables, closes stdin, and reports the exit; the proxy has no model', async () => {
    const { docker, spawned, execs } = fakeDocker();
    const address = await listen(docker);
    let out = '';
    const result = await runCommandInContainer(
      address,
      { ...command, pageReading: { sites: ['registry.npmjs.org', 'container-runtime'] } },
      (text) => void (out += text),
    );
    expect(result).toEqual({ kind: 'finished', exitCode: 3 });
    expect(out).toContain('stdin-closed');

    const proxy = spawned.find((s) => s.args.includes('/app/dist/egress-proxy.js'))!;
    expect(proxy.env.DEVAILOOP_EGRESS_MODEL).toBe('');
    const probe = execs.find((a) => a.includes('/app/dist/egress-probe.js'))!;
    expect(probe).toContain('DEVAILOOP_EGRESS_MODEL=');

    const run = spawned.find((s) => s.args.includes('--entrypoint') && !s.args.includes('/app/dist/egress-proxy.js'))!;
    const network = run.args[run.args.indexOf('--network') + 1]!;
    expect(execs).toContainEqual(expect.arrayContaining(['network', 'create', '--internal', network]));
    expect(run.args).toContain('--env');
    for (const name of ['HTTPS_PROXY', 'NO_PROXY']) expect(run.args).toContain(name);
    expect(run.env).toMatchObject({ HTTPS_PROXY: 'http://172.20.0.2:3128' });
    expect(run.args.some((a) => a.startsWith('HTTPS_PROXY='))).toBe(false);
    const settings = JSON.parse(run.args.at(-2)!) as { network: { allowedDomains: string[] } };
    expect(settings.network.allowedDomains).toContain('container-runtime');
    // The network is removed with the command.
    expect(execs).toContainEqual(['network', 'rm', network]);
  });

  it('runs a command without pageReading on the default network, as before', async () => {
    const { docker, spawned } = fakeDocker();
    const address = await listen(docker);
    await runCommandInContainer(address, command, () => undefined);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).not.toContain('--network');
  });
});

describe('the docker run for a command behind the proxy', () => {
  it('has the network and names its variables without their values, but gives DOCKER_HOST on the command line, as the docker client would otherwise read it', () => {
    const args = commandRunArgs({
      name: 'c1',
      image: 'img',
      dataVolume: 'vol',
      ...command,
      pageReading: { network: 'egress-1', proxy: '172.20.0.2:3128' },
      env: { HTTPS_PROXY: 'http://172.20.0.2:3128', DOCKER_HOST: 'tcp://container-runtime:2375' },
    });
    expect(args[args.indexOf('--network') + 1]).toBe('egress-1');
    expect(args).toEqual(expect.arrayContaining(['--env', 'HTTPS_PROXY', 'DOCKER_HOST=tcp://container-runtime:2375']));
    expect(args).not.toContain('DOCKER_HOST');
    expect(args.join(' ')).not.toContain('http://172');
  });
});
