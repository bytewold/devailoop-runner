import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { CommandSpec, RunEvents, RunningContainer, SessionSpec } from '../src/backend';
import {
  egressNetworkCreateArgs,
  egressProbeRunArgs,
  egressProxyEnv,
  egressProxyRunArgs,
  pageReadingNetworkOptions,
  pageReadingProxyEnv,
  sessionRunArgs,
} from '../src/docker-args';
import type { Docker } from '../src/docker-cli';
import { profileOf } from '../src/engines';
import { type PageReadingDeps, createPageReadingRunner, pageReadingLimit } from '../src/page-reading';

const net = { network: 'devailoop-egress-1', proxy: '172.20.0.2:3128' };

describe('page-reading docker arguments', () => {
  it('makes an internal, labelled network', () => {
    const args = egressNetworkCreateArgs({ name: 'n1', owner: 'vol', instance: 'inst-0001' });
    expect(args.slice(0, 3)).toEqual(['network', 'create', '--internal']);
    expect(args).toContain('devailoop.owner=vol');
    expect(args).toContain('devailoop.instance=inst-0001');
    expect(args.at(-1)).toBe('n1');
  });

  it('gives the proxy of a session with a container runtime more memory, and a heap under it', () => {
    const args = egressProxyRunArgs({
      name: 'p1',
      network: 'n1',
      image: 'sha256:abc',
      owner: 'vol',
      containerRuntime: true,
    });
    const text = args.join(' ');
    expect(text).toContain('--memory 512m --memory-swap 512m');
    expect(args).toContain('--max-old-space-size=128');
  });

  it('runs the proxy locked down, on the internal network alone, from the given image', () => {
    const args = egressProxyRunArgs({ name: 'p1', network: 'n1', image: 'sha256:abc', owner: 'vol' });
    const has = (...pair: string[]) => expect(args.join(' ')).toContain(pair.join(' '));
    has('--network', 'n1');
    has('--user', 'node');
    expect(args).toContain('--read-only');
    has('--cap-drop', 'ALL');
    has('--security-opt', 'no-new-privileges');
    has('--memory', '128m');
    has('--pids-limit', '64');
    has('--add-host', 'host.docker.internal:host-gateway');
    has('--entrypoint', 'node');
    expect(args.slice(-4)).toEqual([
      'sha256:abc',
      '--max-old-space-size=32',
      '--max-semi-space-size=1',
      '/app/dist/egress-proxy.js',
    ]);
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args).not.toContain('--privileged');
    // Settings by name, values never on the command line.
    expect(args).toContain('DEVAILOOP_EGRESS_SITES');
    expect(args.join(' ')).not.toContain('example.com');
  });

  it('gives the proxy its settings', () => {
    expect(
      egressProxyEnv({ session: 's', sites: ['a.com', '*.b.org'], model: { host: 'api.anthropic.com', port: 443 } }),
    ).toEqual({
      DEVAILOOP_EGRESS_SESSION: 's',
      DEVAILOOP_EGRESS_SITES: '["a.com","*.b.org"]',
      DEVAILOOP_EGRESS_MODEL: 'api.anthropic.com:443',
      DEVAILOOP_EGRESS_LISTEN: 'auto:3128',
    });
  });

  it('gives the proxy and the self-test no model endpoint for a command', () => {
    expect(egressProxyEnv({ session: 's', sites: ['a.com'] }).DEVAILOOP_EGRESS_MODEL).toBe('');
    const probe = egressProbeRunArgs({ name: 'c1', net, image: 'sha256:abc', owner: 'vol' });
    expect(probe).toContain('DEVAILOOP_EGRESS_MODEL=');
  });

  it('puts the probe and the session on the network by the same options', () => {
    const probe = egressProbeRunArgs({
      name: 'c1',
      net,
      image: 'sha256:abc',
      owner: 'vol',
      model: { host: 'm', port: 443 },
    });
    const session = sessionRunArgs({
      name: 's1',
      project: 'SHOP',
      image: 'img',
      dataVolume: 'vol',
      cwd: '/data/projects/SHOP/working-copies/SHOP-1',
      env: {},
      args: [],
      pageReading: net,
    });
    for (const args of [probe, session]) expect(args.join(' ')).toContain(pageReadingNetworkOptions(net).join(' '));
    expect(probe).toContain('--rm');
    expect(probe).toContain('DEVAILOOP_EGRESS_PROXY=172.20.0.2:3128');
  });

  it('leaves an ordinary session on the default network, with no proxy', () => {
    const args = sessionRunArgs({
      name: 's1',
      project: 'SHOP',
      image: 'img',
      dataVolume: 'vol',
      cwd: '/data/projects/SHOP/working-copies/SHOP-1',
      env: {},
      args: [],
    });
    expect(args).not.toContain('--network');
  });

  it('sends the proxy variables, in both cases, and not local addresses', () => {
    expect(pageReadingProxyEnv(net)).toMatchObject({
      HTTPS_PROXY: 'http://172.20.0.2:3128',
      http_proxy: 'http://172.20.0.2:3128',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    });
  });

  it('does not let the worker send the proxy variables', () => {
    expect(profileOf().envNames.has('HTTPS_PROXY')).toBe(false);
  });
});

describe('pageReadingLimit', () => {
  it('is 8 unless a whole number above 0 is given', () => {
    expect([undefined, '', 'x', '0', '-1', '2.5'].map(pageReadingLimit)).toEqual([8, 8, 8, 8, 8, 8]);
    expect(pageReadingLimit('3')).toBe(3);
  });
});

/** A fake Docker whose proxy container is a child the test controls. */
function harness(
  options: {
    probe?: string;
    probeCode?: number;
    limit?: number;
    image?: string | null;
    fail?: string;
    slow?: 'create' | 'probe';
    imageMs?: number;
    runtime?: PageReadingDeps['runtime'];
    proxyOomKilled?: boolean;
  } = {},
) {
  const execs: string[][] = [];
  const proxy = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const docker: Docker = {
    spawn: () => proxy as never,
    async exec(args) {
      execs.push(args);
      const key = `${args[0]} ${args[1] ?? ''}`.trim();
      if (options.slow === 'create' && key === 'network create') await new Promise((r) => setTimeout(r, 50));
      if (options.slow === 'probe' && args[0] === 'run') await new Promise((r) => setTimeout(r, 50));
      if (options.fail === key) return { code: 1, stdout: '', stderr: `${key} failed\nmore` };
      if (args[0] === 'run' && args.includes('/app/dist/egress-probe.js'))
        return { code: options.probeCode ?? 0, stdout: options.probe ?? '{"failures":[]}\n', stderr: '' };
      if (args[0] === 'container' && args[1] === 'inspect')
        return { code: 0, stdout: `${options.proxyOomKilled ?? false}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  let counter = 0;
  const started: {
    name: string;
    env: Record<string, string>;
    events: RunEvents;
    container: RunningContainer;
    runtimeSocket?: string;
  }[] = [];
  const written: string[] = [];
  const events = {
    stdout: vi.fn(),
    stderr: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
  };
  const run = createPageReadingRunner({
    docker,
    log: () => {},
    owner: 'vol',
    instance: () => 'inst-0001',
    proxyImage: async () => {
      if (options.imageMs) await new Promise((r) => setTimeout(r, options.imageMs));
      return options.image === undefined ? 'sha256:runner' : options.image;
    },
    limit: options.limit ?? 8,
    runtime: options.runtime,
    name: (kind) => `devailoop-${kind}-${++counter}`,
    startSession: ({ name, env, runtimeSocket }, ev) => {
      const container: RunningContainer = {
        name,
        write: (chunk) => void written.push(chunk.toString()),
        end: () => void written.push('<end>'),
        signal: () => {},
        remove: vi.fn(() => ev.exit({ code: null, signal: 'SIGKILL', outOfMemory: false })),
      };
      started.push({ name, env, events: ev, container, ...(runtimeSocket ? { runtimeSocket } : {}) });
      return container;
    },
  });
  const spec = (env: Record<string, string> = {}): SessionSpec => ({
    project: 'SHOP',
    cwd: '/data/projects/SHOP/working-copies/SHOP-1',
    env,
    args: [],
    profile: profileOf(),
    readOnly: false,
    pageReading: { sites: ['example.com'] },
  });
  const listening = () => proxy.stdout.write('{"event":"listening","session":"x","address":"172.20.0.2:3128"}\n');
  return { run, spec, events, execs, proxy, started, written, listening };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const removed = (execs: string[][]) => execs.filter((a) => a[0] === 'rm' || (a[0] === 'network' && a[1] === 'rm'));

describe('a page-reading session', () => {
  it('goes network, proxy, way out, self-test, then the session, and passes stdin on', async () => {
    const h = harness();
    const container = h.run(h.spec({ ANTHROPIC_API_KEY: 'k' }), h.events);
    container.write(Buffer.from('early'));
    container.end();
    await settle();
    h.listening();
    await settle();
    expect(h.execs.map((a) => a.slice(0, a[0] === 'run' ? 4 : 3).join(' '))).toEqual([
      'network create --internal',
      'network connect bridge',
      expect.stringMatching(/^run --rm --name devailoop-probe-\d+$/),
    ]);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.env).toMatchObject({ ANTHROPIC_API_KEY: 'k', HTTPS_PROXY: 'http://172.20.0.2:3128' });
    expect(h.written).toEqual(['early', '<end>']);
    expect(h.events.error).not.toHaveBeenCalled();
  });

  it('cleans up, proxy before network, when the session ends, and counts it done', async () => {
    const h = harness({ limit: 1 });
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await settle();
    h.started[0]!.events.exit({ code: 0, signal: null, outOfMemory: false });
    await settle();
    expect(h.events.exit).toHaveBeenCalledWith({ code: 0, signal: null, outOfMemory: false });
    expect(removed(h.execs)).toEqual([
      ['rm', '--force', h.started[0]!.name, 'devailoop-proxy-3', 'devailoop-probe-4'],
      ['network', 'rm', 'devailoop-egress-2'],
    ]);
    // The limit of 1 is free again.
    const next = harness({ limit: 1 });
    next.run(next.spec(), next.events);
    await settle();
    expect(next.events.error).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a failing check',
      '{"failures":[{"check":"direct IPv4","reason":"check-failed","detail":"the container reached 1.1.1.1 directly"}]}',
      'check-failed',
      'Network check failed: the container reached 1.1.1.1 directly; see docs/agent-containers.md.',
    ],
    [
      'a proxy that does not reach the model',
      '{"failures":[{"check":"model endpoint","reason":"model-unreachable","detail":"the proxy answered 403 for api.anthropic.com:443"}]}',
      'model-unreachable',
      'Not reachable: the proxy answered 403 for api.anthropic.com:443; see docs/agent-containers.md.',
    ],
    [
      'a probe that says nothing',
      'garbage',
      'check-failed',
      'Network check failed: the self-test did not run (exit 0); see docs/agent-containers.md.',
    ],
  ])('refuses on %s, starts no session and removes what it made', async (_name, probe, reason, message) => {
    const h = harness({ probe });
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await settle();
    expect(h.events.error).toHaveBeenCalledWith(message, { code: 'page-reading-unavailable', reason });
    expect(h.started).toHaveLength(0);
    expect(removed(h.execs)).toHaveLength(2);
  });

  it('refuses, starts nothing and ends once when the proxy dies during the self-test', async () => {
    const h = harness({ slow: 'probe' });
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await new Promise((r) => setTimeout(r, 20));
    h.proxy.emit('close');
    await new Promise((r) => setTimeout(r, 100));
    expect(h.started).toHaveLength(0);
    expect(h.events.exit).not.toHaveBeenCalled();
    expect(h.events.error).toHaveBeenCalledTimes(1);
    expect(h.events.error).toHaveBeenCalledWith(
      'Network check failed: the egress proxy ended during the self-test; see docs/agent-containers.md.',
      { code: 'page-reading-unavailable', reason: 'check-failed' },
    );
    expect(removed(h.execs)).toHaveLength(2);
  });

  it.each(['create', 'proxy', 'probe'] as const)(
    'removes the network, proxy and probe when cancelled during the %s step, after that step',
    async (step) => {
      const h = harness({ slow: step === 'proxy' ? undefined : step });
      const container = h.run(h.spec(), h.events);
      if (step === 'create') await new Promise((r) => setTimeout(r, 10));
      else {
        await settle();
        if (step === 'probe') {
          h.listening();
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      container.remove();
      if (step === 'proxy') h.listening();
      await new Promise((r) => setTimeout(r, 150));
      expect(h.started).toHaveLength(0);
      const gone = removed(h.execs);
      expect(gone).toHaveLength(2);
      expect(gone[0]).toEqual(expect.arrayContaining(['rm', '--force', expect.stringMatching(/probe/)]));
      expect(gone[1]![1]).toBe('rm');
      // Nothing is removed before the step in flight has finished.
      const lastStep = h.execs.findIndex((a) => a === gone[0]);
      expect(lastStep).toBe(h.execs.length - 2);
    },
  );

  it('counts a session at once, so sessions that start together are held to the limit', async () => {
    const h = harness({ limit: 1, imageMs: 50 });
    h.run(h.spec(), h.events);
    h.run(h.spec(), h.events);
    h.run(h.spec(), h.events);
    await new Promise((r) => setTimeout(r, 120));
    expect(h.events.error).toHaveBeenCalledTimes(2);
    expect(h.events.error).toHaveBeenCalledWith(expect.stringMatching(/^Busy:/), expect.anything());
  });

  it('refuses as busy at the limit', async () => {
    const h = harness({ limit: 1 });
    h.run(h.spec(), h.events);
    await settle();
    h.run(h.spec(), h.events);
    await settle();
    expect(h.events.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Busy: 1 page-reading sessions are already running/),
      { code: 'page-reading-unavailable', reason: 'busy' },
    );
  });

  it('refuses as not configured with no image, or a model URL that cannot be used', async () => {
    const noImage = harness({ image: null });
    noImage.run(noImage.spec(), noImage.events);
    await settle();
    expect(noImage.events.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Not configured: the runner could not find its own image/),
      {
        code: 'page-reading-unavailable',
        reason: 'not-configured',
      },
    );
    expect(noImage.execs).toEqual([]);
    const badUrl = harness();
    badUrl.run(badUrl.spec({ ANTHROPIC_BASE_URL: 'nonsense' }), badUrl.events);
    await settle();
    expect(badUrl.events.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Not configured: ANTHROPIC_BASE_URL/),
      expect.anything(),
    );
  });

  it.each(['network create', 'network connect'])('refuses as not configured when %s fails', async (fail) => {
    const h = harness({ fail });
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await settle();
    expect(h.events.error).toHaveBeenCalledWith(expect.stringContaining(`${fail} failed;`), {
      code: 'page-reading-unavailable',
      reason: 'not-configured',
    });
    expect(h.started).toHaveLength(0);
    expect(removed(h.execs).length).toBeGreaterThan(0);
  });

  it('refuses when the proxy exits before it listens', async () => {
    const h = harness();
    h.run(h.spec(), h.events);
    await settle();
    h.proxy.stderr.write('boom\n');
    h.proxy.emit('close', 1);
    await settle();
    expect(h.events.error).toHaveBeenCalledWith(
      expect.stringContaining('the egress proxy did not start: boom'),
      expect.anything(),
    );
  });

  it('says that the proxy was killed for running out of memory, when it was', async () => {
    const h = harness({ proxyOomKilled: true });
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await settle();
    h.proxy.emit('close', 137);
    await settle();
    const said = String(h.events.stderr.mock.calls[0]![0]);
    expect(said).toContain('egress proxy was killed: it ran out of memory (its limit is 128 MiB)');
    expect(said).not.toContain('Page reading');
    expect(h.started[0]!.container.remove).toHaveBeenCalled();
  });

  it('stops the session when the proxy dies, and says so in the exit', async () => {
    const h = harness();
    h.run(h.spec(), h.events);
    await settle();
    h.listening();
    await settle();
    h.proxy.emit('close', 137);
    await settle();
    expect(h.started[0]!.container.remove).toHaveBeenCalled();
    expect(String(h.events.stderr.mock.calls[0]![0])).toContain('egress proxy ended');
    expect(h.events.exit).toHaveBeenCalledWith(expect.objectContaining({ pageReadingLost: true }));
  });

  it('removes what it made when the worker goes away before the session started', async () => {
    const h = harness();
    const container = h.run(h.spec(), h.events);
    await settle();
    container.remove();
    h.listening();
    await settle();
    expect(removed(h.execs).length).toBe(2);
    expect(h.started).toHaveLength(0);
  });
});

describe('a page-reading session with a container runtime', () => {
  const ask = (h: ReturnType<typeof harness>) => ({
    ...h.spec({ DOCKER_HOST: 'tcp://evil:1', ANTHROPIC_API_KEY: 'k' }),
    containerRuntime: { kind: 'docker-api' as const },
  });

  it("gives the session the runtime's variables over the worker's, and releases the sidecar before the network goes", async () => {
    const order: string[] = [];
    const h0: { execs: string[][] } = { execs: [] };
    const release = vi.fn(async () => void order.push(`release after ${h0.execs.length} execs`));
    const prepare = vi.fn(async () => ({
      prepared: { env: { DOCKER_HOST: 'tcp://rt:2375' }, socketVolume: 'sock-vol', release },
    }));
    const h = harness({ runtime: { prepare } });
    h0.execs = h.execs;
    h.run(ask(h), h.events);
    await settle();
    h.listening();
    await settle();
    expect(h.started[0]!.env).toMatchObject({ DOCKER_HOST: 'tcp://rt:2375', ANTHROPIC_API_KEY: 'k' });
    expect(h.started[0]).toMatchObject({ runtimeSocket: 'sock-vol' });
    expect(prepare).toHaveBeenCalledOnce();
    const before = h.execs.length;
    h.started[0]!.events.exit({ code: 0, signal: null, outOfMemory: false });
    await settle();
    expect(release).toHaveBeenCalledOnce();
    // Released before the removal of the session's containers and of the network.
    expect(order).toEqual([`release after ${before + 1} execs`]);
    // The session container is removed on its own first, so that the socket volume it mounts can go.
    expect(h.execs[before]).toEqual(['rm', '--force', h.started[0]!.name]);
    expect(removed(h.execs).length).toBeGreaterThan(0);
  });

  it('asks for the shared cache only for a writable session, and for scratch for a review or a command', async () => {
    const asked = async (make: (h: ReturnType<typeof harness>) => SessionSpec | CommandSpec) => {
      const prepare = vi.fn(async () => ({
        problem: 'off',
        refusal: { code: 'container-runtime-unavailable' as const, reason: 'not-enabled' as const },
      }));
      const h = harness({ runtime: { prepare } });
      h.run(make(h), h.events);
      await settle();
      h.listening();
      await settle();
      expect(prepare).toHaveBeenCalledOnce();
      return (prepare.mock.calls[0] as unknown as [{ dataRoot: string }])[0].dataRoot;
    };
    expect(await asked((h) => ({ ...ask(h), readOnly: false }))).toBe('project-cache');
    expect(await asked((h) => ({ ...ask(h), readOnly: true }))).toBe('scratch');
    expect(
      await asked(() => ({
        project: 'SHOP',
        cwd: '/data/projects/SHOP/working-copies/SHOP-1',
        script: 'true',
        allowedDomains: [],
        denyRead: [],
        pageReading: { sites: [] },
        containerRuntime: { kind: 'docker-api' as const },
      })),
    ).toBe('scratch');
  });

  it('ends the session with the refusal when the runtime cannot be made, and starts no session', async () => {
    const refusal = { code: 'container-runtime-unavailable' as const, reason: 'not-enabled' as const };
    const h = harness({ runtime: { prepare: async () => ({ problem: 'off', refusal }) } });
    h.run(ask(h), h.events);
    await settle();
    h.listening();
    await settle();
    expect(h.started).toHaveLength(0);
    expect(h.events.error).toHaveBeenCalledWith('off', refusal);
  });

  it('refuses as not supported when the runner has no container runtime', async () => {
    const h = harness();
    h.run(ask(h), h.events);
    await settle();
    h.listening();
    await settle();
    expect(h.started).toHaveLength(0);
    expect(h.events.error).toHaveBeenCalledWith(expect.stringContaining('container runtime'), {
      code: 'container-runtime-unavailable',
      reason: 'not-supported',
    });
  });
});
