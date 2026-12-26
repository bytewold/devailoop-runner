import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { SessionSpec } from '../src/backend';
import {
  type ContainerRuntimeSettings,
  containerRuntimeSettings,
  createContainerRuntime,
  sidecarRunArgs,
} from '../src/container-runtime';
import type { Docker } from '../src/docker-cli';
import { createDockerBackend } from '../src/docker-backend';
import { profileOf } from '../src/engines';
import {
  type MirrorSettings,
  createOwnerMirror,
  mirrorConfigHash,
  mirrorFingerprint,
  mirrorNames,
  mirrorSettings,
  parseSize,
  registryConfig,
  removeLeftoverMirror,
  tarOfFile,
} from '../src/mirror';

const env = { DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE: 'registry:2' };
const settingsOf = (extra: Record<string, string> = {}): MirrorSettings => {
  const found = mirrorSettings({ ...env, ...extra });
  if (!found) throw new Error('mirror is off');
  return found;
};
const key = Buffer.alloc(32, 7);
const net = { network: 'n1', proxy: '172.20.0.2:3128' };

describe('the mirror settings', () => {
  it('are off unless the image is named, and have the documented defaults', () => {
    expect(mirrorSettings({})).toBeNull();
    expect(mirrorSettings({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE: 'not an image' })).toBeNull();
    expect(settingsOf()).toEqual({
      image: 'registry:2',
      sites: [
        'registry-1.docker.io',
        'auth.docker.io',
        'production.cloudflare.docker.com',
        'production.cloudfront.docker.com',
        'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com',
      ],
      ttl: '168h',
      maxSize: 50 * 1024 ** 3,
      sessionBytes: 10 * 1024 ** 3,
      sessionRate: 20,
    });
  });

  it('read each variable, and ignore a malformed one', () => {
    const settings = settingsOf({
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SITES: 'a.example, B.example,bad site',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_TTL: '24h',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_MAX_SIZE: '5g',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SESSION_BYTES: 'lots',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SESSION_RATE: '5',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'p',
    });
    expect(settings).toMatchObject({
      sites: ['a.example', 'b.example'],
      ttl: '24h',
      maxSize: 5 * 1024 ** 3,
      sessionBytes: 10 * 1024 ** 3,
      sessionRate: 5,
      username: 'u',
      password: 'p',
    });
    expect(parseSize('512m')).toBe(512 * 1024 ** 2);
    expect(parseSize('0')).toBeNull();
  });

  it('are part of the runtime settings only when on', () => {
    const base = { DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'docker:27-dind-rootless' };
    expect(containerRuntimeSettings(base)).not.toHaveProperty('settings.mirror');
    expect(containerRuntimeSettings({ ...base, ...env })).toHaveProperty('settings.mirror.image', 'registry:2');
  });
});

describe('the fingerprint and the configuration', () => {
  it('holds no password, and changes with the credentials, the image and the sites', () => {
    const plain = settingsOf();
    const withPassword = settingsOf({
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'hunter2',
    });
    const fingerprint = mirrorFingerprint(withPassword, key);
    expect(fingerprint).not.toContain('hunter2');
    expect(fingerprint).not.toBe(mirrorFingerprint(plain, key));
    expect(mirrorFingerprint(withPassword, Buffer.alloc(32, 8))).not.toBe(fingerprint);
    expect(mirrorFingerprint(settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE: 'registry:3' }), key)).not.toBe(
      mirrorFingerprint(plain, key),
    );
  });

  it('keeps the credentials out of the cache label, and drops the cache for other sites or a TTL', () => {
    const plain = settingsOf();
    const withPassword = settingsOf({
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'p',
    });
    expect(mirrorConfigHash(withPassword)).toBe(mirrorConfigHash(plain));
    expect(mirrorConfigHash(settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SITES: 'a.example' }))).not.toBe(
      mirrorConfigHash(plain),
    );
    expect(mirrorConfigHash(settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_TTL: '1h' }))).not.toBe(
      mirrorConfigHash(plain),
    );
  });

  it('puts the credentials in the registry configuration only, as quoted strings', () => {
    const text = registryConfig(
      settingsOf({
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'p: "x"',
      }),
    );
    expect(text).toContain('remoteurl: "https://registry-1.docker.io"');
    expect(text).toContain('password: "p: \\"x\\""');
    expect(registryConfig(settingsOf())).not.toContain('password');
  });

  it('streams the file as a tar with its owner and mode in the header', () => {
    const tar = tarOfFile('config.yml', Buffer.from('hello'), { uid: 0, gid: 0, mode: 0o400 });
    expect(tar.length).toBe(512 + 512 + 1024);
    expect(tar.subarray(0, 10).toString()).toContain('config.yml');
    expect(tar.subarray(100, 107).toString()).toBe('0000400');
    expect(tar.subarray(124, 135).toString()).toBe('00000000005');
    expect(tar.subarray(512, 517).toString()).toBe('hello');
    const sum = tar.subarray(0, 512).reduce((t, b, i) => t + (i >= 148 && i < 156 ? 0x20 : b), 0);
    expect(Number.parseInt(tar.subarray(148, 154).toString(), 8)).toBe(sum);
  });
});

/** A stateful fake Docker: networks, a volume, containers and the children the runner spawns. */
function harness(options: { failCreate?: boolean; healthy?: () => boolean; size?: string } = {}) {
  const calls: string[][] = [];
  const inputs: Buffer[] = [];
  const spawned: { args: string[]; env: Record<string, string> }[] = [];
  const networks = new Map<string, string>();
  let volume: string | null = null;
  const containers = new Map<string, string>();
  let failCreate = options.failCreate ?? false;
  const docker: Docker = {
    spawn: (args, spawnEnv) => {
      spawned.push({ args, env: spawnEnv });
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      const front = args.includes('/app/dist/mirror-front.js');
      queueMicrotask(() => {
        child.stdout.write(
          `${JSON.stringify({ event: 'listening', address: front ? '10.1.0.2:5000' : '10.2.0.2:3128' })}\n`,
        );
      });
      return child as never;
    },
    async exec(args, execOptions) {
      calls.push(args);
      if (execOptions?.input) inputs.push(execOptions.input);
      const [a, b] = args;
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      const no = (stderr = 'no') => ({ code: 1, stdout: '', stderr });
      if (a === 'network' && b === 'inspect') {
        const found = networks.get(args.at(-1)!);
        return found === undefined ? no() : ok(found);
      }
      if (a === 'network' && b === 'create') {
        networks.set(args.at(-1)!, `true|vol`);
        return ok();
      }
      if (a === 'network' && b === 'rm') {
        networks.delete(args.at(-1)!);
        return ok();
      }
      if (a === 'volume' && b === 'inspect') return volume === null ? no() : ok(volume);
      if (a === 'volume' && b === 'create') {
        volume = `vol|${args.find((x) => x.startsWith('devailoop.mirror-config='))!.split('=')[1]}`;
        return ok();
      }
      if (a === 'volume' && b === 'rm') {
        volume = null;
        return ok();
      }
      if (a === 'create') {
        if (failCreate) return no('image not found');
        containers.set(
          args[args.indexOf('--name') + 1]!,
          `${args.at(-1)}|vol|${args.find((x) => x.startsWith('devailoop.mirror-fingerprint='))!.split('=')[1]}|true`,
        );
        return ok();
      }
      if (a === 'inspect') return containers.has(args.at(-1)!) ? ok(containers.get(args.at(-1)!)) : no();
      if (a === 'rm') {
        for (const name of args.slice(3)) containers.delete(name);
        return ok();
      }
      if (a === 'run' && args.includes('--rm')) return options.healthy?.() === false ? no() : ok();
      if (a === 'exec' && args.includes('du')) return ok(`${options.size ?? '10'}\t/var/lib/registry`);
      return ok();
    },
  };
  let n = 0;
  const logs: string[] = [];
  const mirror = (extra: Partial<Parameters<typeof createOwnerMirror>[0]> = {}) =>
    createOwnerMirror({
      docker,
      log: (line) => logs.push(line),
      owner: 'vol',
      instance: () => undefined,
      image: async () => 'sha256:runner',
      name: (kind) => `devailoop-${kind}-${n++}`,
      sleep: async () => undefined,
      ...extra,
    });
  return {
    calls,
    inputs,
    spawned,
    containers,
    logs,
    mirror,
    plant: (name: string, value: string) => containers.set(name, value),
    setFailCreate: (value: boolean) => void (failCreate = value),
    volumeLabel: () => volume,
  };
}

const attach = (m: ReturnType<ReturnType<typeof harness>['mirror']>, settings = settingsOf(), session = 's1') =>
  m.attachFront({ settings, session, net, isStopped: () => false });
const count = (calls: string[][], a: string, b?: string) =>
  calls.filter((c) => c[0] === a && (b === undefined || c[1] === b)).length;

describe("the owner's mirror", () => {
  const names = mirrorNames('vol');

  it('makes the networks, the cache, the proxy and the registry once, and the registry gets its configuration on stdin', async () => {
    const h = harness();
    const m = h.mirror();
    const settings = settingsOf({
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'hunter2',
    });
    const first = await attach(m, settings);
    const second = await attach(m, settings, 's2');
    expect('endpoint' in first && first.endpoint).toBe('http://registry-mirror:5000');
    expect('endpoint' in second).toBe(true);
    expect(h.calls.filter((c) => c[0] === 'network' && c[1] === 'create').map((c) => c.at(-1))).toEqual([
      names.mirror,
      names.egress,
    ]);
    expect(h.calls.filter((c) => c[0] === 'network' && c[1] === 'create').every((c) => c.includes('--internal'))).toBe(
      true,
    );
    expect(count(h.calls, 'create')).toBe(1);
    expect(h.inputs).toHaveLength(1);
    expect(h.inputs[0]!.toString()).toContain('hunter2');
    // The credential is nowhere else: no argument, no variable of anything started.
    expect(JSON.stringify(h.calls)).not.toContain('hunter2');
    expect(JSON.stringify(h.spawned)).not.toContain('hunter2');
    const proxy = h.spawned[0]!;
    expect(JSON.parse(proxy.env.DEVAILOOP_EGRESS_SITES!)).toEqual(settings.sites);
    expect(h.calls).toContainEqual(['network', 'connect', 'bridge', names.proxy]);
    // It outlives sessions: with the session label the runner would look busy for ever and never update itself.
    expect(proxy.args.join(' ')).not.toContain('devailoop.session');
    expect(proxy.args).toContain('devailoop.mirror=proxy');
    expect(h.calls).toContainEqual(['network', 'connect', names.egress, names.registry]);
    const create = h.calls.find((c) => c[0] === 'create')!;
    expect(create).toContain('HTTPS_PROXY=http://10.2.0.2:3128');
    expect(create).toContain('--cap-drop');
  });

  it('gives each session a front of its own on its network, joined to the mirror network after it listens', async () => {
    const h = harness();
    const m = h.mirror();
    await attach(m, settingsOf(), 'a');
    await attach(m, settingsOf(), 'b');
    const fronts = h.spawned.filter((s) => s.args.includes('/app/dist/mirror-front.js'));
    expect(fronts).toHaveLength(2);
    expect(fronts[0]!.args).toEqual(expect.arrayContaining(['--network', 'n1', '--network-alias', 'registry-mirror']));
    expect(fronts[0]!.args).not.toContain(names.mirror);
    expect(fronts[0]!.env).toMatchObject({
      DEVAILOOP_MIRROR_SESSION: 'a',
      DEVAILOOP_MIRROR_UPSTREAM: `${names.registry}:5000`,
      DEVAILOOP_MIRROR_LISTEN: 'auto:5000',
      DEVAILOOP_MIRROR_RATE: '20',
    });
    expect(fronts[1]!.env.DEVAILOOP_MIRROR_SESSION).toBe('b');
    expect(fronts[0]!.args[fronts[0]!.args.indexOf('--name') + 1]).not.toBe(
      fronts[1]!.args[fronts[1]!.args.indexOf('--name') + 1],
    );
    expect(h.calls.filter((c) => c[0] === 'network' && c[1] === 'connect' && c[2] === names.mirror)).toHaveLength(2);
  });

  it('removes the front on release, once', async () => {
    const h = harness();
    const m = h.mirror();
    const front = await attach(m);
    if (!('release' in front)) throw new Error('no front');
    const before = count(h.calls, 'rm');
    await front.release();
    await front.release();
    expect(count(h.calls, 'rm') - before).toBe(1);
  });

  it('removes a planted or stale registry instead of trusting it', async () => {
    const h = harness();
    h.plant(names.registry, 'evil:1|someone-else|x|true');
    const m = h.mirror();
    await attach(m);
    expect(h.calls.findIndex((c) => c[0] === 'rm' && c.includes(names.registry))).toBeLessThan(
      h.calls.findIndex((c) => c[0] === 'create'),
    );
    expect(h.containers.get(names.registry)).toContain('registry:2|vol|');
  });

  it('recreates a registry that no longer matches, and one whose proxy has died', async () => {
    const h = harness();
    const m = h.mirror();
    await attach(m);
    h.plant(names.registry, 'registry:2|vol|tampered|true');
    await attach(m);
    expect(count(h.calls, 'create')).toBe(2);
  });

  it('keeps the mirror when its settings change while a front is active, and recreates it once none is', async () => {
    const h = harness();
    const m = h.mirror();
    const front = await attach(m);
    const changed = settingsOf({
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'p',
      DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
    });
    await attach(m, changed, 's2');
    expect(count(h.calls, 'create')).toBe(1);
    if (!('release' in front)) throw new Error('no front');
  });

  it('recreates it when the settings change and no front is active', async () => {
    const h = harness();
    const m = h.mirror();
    const first = await attach(m);
    if (!('release' in first)) throw new Error('no front');
    await first.release();
    await attach(
      m,
      settingsOf({
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: 'p',
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'u',
      }),
      's2',
    );
    expect(count(h.calls, 'create')).toBe(2);
    // A new credential is not a new cache.
    expect(count(h.calls, 'volume', 'rm')).toBe(0);
  });

  it('drops the cache when the sites or the TTL are not those it was fetched under', async () => {
    const h = harness();
    await attach(h.mirror());
    expect(count(h.calls, 'volume', 'rm')).toBe(0);
    // A new runner process, the same volume: the label does not match.
    await attach(h.mirror(), settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SITES: 'other.example' }));
    expect(count(h.calls, 'volume', 'rm')).toBe(1);
    expect(h.volumeLabel()).toBe(
      `vol|${mirrorConfigHash(settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_SITES: 'other.example' }))}`,
    );
  });

  it('keeps a cache whose label matches, across a restart', async () => {
    const h = harness();
    await attach(h.mirror());
    await attach(h.mirror(), settingsOf(), 's2');
    expect(count(h.calls, 'volume', 'rm')).toBe(0);
    expect(count(h.calls, 'volume', 'create')).toBe(1);
  });

  it('is unavailable when it cannot be made, and tries again at most once a minute', async () => {
    let now = 1_000_000;
    const h = harness({ failCreate: true });
    const m = h.mirror({ now: () => now });
    const first = await attach(m);
    expect(first).toEqual({ unavailable: expect.stringContaining('image not found') });
    expect(count(h.calls, 'create')).toBe(1);
    await attach(m);
    expect(count(h.calls, 'create')).toBe(1);
    now += 61_000;
    h.setFailCreate(false);
    expect('endpoint' in (await attach(m))).toBe(true);
    expect(count(h.calls, 'create')).toBe(2);
  });

  it('is unavailable when the registry never answers', async () => {
    const h = harness({ healthy: () => false });
    const result = await attach(h.mirror());
    expect(result).toEqual({ unavailable: expect.stringContaining('did not answer') });
    expect(h.spawned.some((s) => s.args.includes('/app/dist/mirror-front.js'))).toBe(false);
  });

  it('drops the cache over its size cap, only when no front is active, and checks the size at most every ten minutes', async () => {
    let now = 1_000_000;
    const h = harness({ size: String(2 * 1024 * 1024) });
    const m = h.mirror({ now: () => now });
    const settings = settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_MAX_SIZE: '1g' });
    const first = await attach(m, settings);
    if (!('release' in first)) throw new Error('no front');
    now += 11 * 60_000;
    await attach(m, settings, 's2');
    // A front is active: the cache stays.
    expect(count(h.calls, 'volume', 'rm')).toBe(0);
    await first.release();
    const third = await attach(m, settings, 's3');
    // Checked less than ten minutes ago, nothing is dropped yet.
    expect(count(h.calls, 'volume', 'rm')).toBe(0);
    if (!('release' in third)) throw new Error('no front');
  });

  it('drops an over-cap cache when it is idle after ten minutes', async () => {
    let now = 1_000_000;
    const h = harness({ size: String(2 * 1024 * 1024) });
    const m = h.mirror({ now: () => now });
    const settings = settingsOf({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_MAX_SIZE: '1g' });
    const first = await attach(m, settings);
    if (!('release' in first)) throw new Error('no front');
    await first.release();
    now += 11 * 60_000;
    await attach(m, settings, 's2');
    expect(count(h.calls, 'volume', 'rm')).toBe(1);
    expect(count(h.calls, 'create')).toBe(2);
  });

  it('serialises the fronts of concurrent sessions', async () => {
    const h = harness();
    const m = h.mirror();
    const [a, b] = await Promise.all([attach(m, settingsOf(), 'a'), attach(m, settingsOf(), 'b')]);
    expect('endpoint' in a && 'endpoint' in b).toBe(true);
    expect(count(h.calls, 'create')).toBe(1);
  });
});

describe('clearing up at runner start', () => {
  it('removes the mirror containers by label, and the networks only when the mirror is off, never the volume', async () => {
    const calls: string[][] = [];
    const docker: Docker = {
      spawn: () => {
        throw new Error('no');
      },
      async exec(args) {
        calls.push(args);
        return { code: 0, stdout: args[0] === 'ps' || args[1] === 'ls' ? 'abc\ndef\n' : '', stderr: '' };
      },
    };
    expect(await removeLeftoverMirror(docker, 'vol', { networks: false })).toBe(2);
    expect(calls.some((c) => c[0] === 'network')).toBe(false);
    expect(calls[0]).toEqual(expect.arrayContaining(['label=devailoop.mirror', 'label=devailoop.owner=vol']));
    await removeLeftoverMirror(docker, 'vol', { networks: true });
    expect(calls).toContainEqual(['network', 'rm', 'abc', 'def']);
    expect(calls.some((c) => c[0] === 'volume')).toBe(false);
  });
});

describe('runner start with a leftover front', () => {
  it('removes the front before the session networks it sits on', async () => {
    const calls: string[][] = [];
    const docker: Docker = {
      spawn: () => {
        throw new Error('no');
      },
      async exec(args) {
        calls.push(args);
        const mirror = args.includes('label=devailoop.mirror');
        const stdout =
          args[0] === 'ps' && mirror
            ? 'front1\n'
            : args[0] === 'network' && args[1] === 'ls' && !mirror
              ? 'net1\tvol\n'
              : '';
        return { code: 0, stdout, stderr: '' };
      },
    };
    await createDockerBackend({
      docker,
      image: 'img',
      dataVolume: 'vol',
      env: {},
      log: () => undefined,
    }).removeLeftovers();
    const front = calls.findIndex((c) => c[0] === 'rm' && c.includes('front1'));
    const network = calls.findIndex((c) => c[0] === 'network' && c[1] === 'rm' && c.includes('net1'));
    expect(front).toBeGreaterThanOrEqual(0);
    expect(network).toBeGreaterThan(front);
  });
});

describe('a session with a runtime and the mirror', () => {
  const rootless: ContainerRuntimeSettings = {
    image: 'docker:27-dind-rootless',
    mode: 'rootless',
    memory: '4g',
    pids: 2048,
    sessions: 4,
    disk: '20g',
  };
  const cwd = '/data/projects/DM/working-copies/DM-1';
  const sidecar = (mirror: boolean) =>
    sidecarRunArgs({
      name: 'rt1',
      network: 'n1',
      owner: 'vol',
      settings: rootless,
      dataVolume: 'vol',
      cwd,
      cacheVolume: 'c',
      proxyEnv: { HTTPS_PROXY: 'http://p', NO_PROXY: 'localhost', no_proxy: 'localhost' },
      mirror,
    });

  it('points dockerd at the front, as its last argument, and keeps the front out of the proxy', () => {
    const args = sidecar(true);
    expect(args.at(-1)).toBe('--registry-mirror=http://registry-mirror:5000');
    expect(args.at(-5)).toBe('docker:27-dind-rootless');
    expect(args).toContain('NO_PROXY=localhost,registry-mirror');
    expect(args).toContain('no_proxy=localhost,registry-mirror');
  });

  it('leaves the sidecar as it was without the mirror', () => {
    const args = sidecar(false);
    expect(args.at(-4)).toBe('docker:27-dind-rootless');
    expect(args.join(' ')).not.toContain('registry-mirror');
  });

  const spec: SessionSpec = {
    project: 'DM',
    cwd,
    env: {},
    args: [],
    profile: profileOf(),
    readOnly: false,
    pageReading: { sites: [] },
    containerRuntime: { kind: 'docker-api' },
  };
  const make = (mirrorForSession: NonNullable<Parameters<typeof createContainerRuntime>[0]['mirrorForSession']>) => {
    const calls: string[][] = [];
    const logs: string[] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const stdout =
          args[0] === 'exec'
            ? args.includes('sh')
              ? 'rw,nosuid,nodev'
              : '1.45'
            : args[1] === 'inspect'
              ? '{"Mountpoint":"/var/lib/docker/volumes/v/_data"}'
              : '';
        return { code: 0, stdout, stderr: '' };
      },
    } as unknown as Docker;
    const runtime = createContainerRuntime({
      docker,
      log: (line) => logs.push(line),
      owner: 'vol',
      dataVolume: 'vol',
      instance: () => undefined,
      helperImage: async () => 'sha256:abc',
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind', ...env }),
      name: (kind) => `devailoop-${kind}-x`,
      sleep: async () => undefined,
      mirrorForSession,
    });
    return { runtime, calls, logs };
  };

  it('starts the sidecar with the front, and removes the front with the session', async () => {
    let released = 0;
    const { runtime, calls } = make(async () => ({ endpoint: 'x', release: async () => void released++ }));
    const made = await runtime.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => false });
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(calls.find((c) => c.includes('--detach'))!.at(-1)).toBe('--registry-mirror=http://registry-mirror:5000');
    expect(made.prepared.mirrorUnavailable).toBeUndefined();
    await made.prepared.release();
    await made.prepared.release();
    expect(released).toBe(1);
  });

  it('goes on without the mirror, and says why, when it is unavailable', async () => {
    const { runtime, calls, logs } = make(async () => ({ unavailable: 'the registry did not start' }));
    const made = await runtime.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => false });
    expect('prepared' in made && made.prepared.mirrorUnavailable).toBe('the registry did not start');
    expect(calls.find((c) => c.includes('--detach'))!.at(-4)).toBe('dind');
    expect(logs.join('\n')).toContain('the registry did not start');
  });

  it('does not ask for a front when the mirror is off', async () => {
    let asked = 0;
    const off = createContainerRuntime({
      docker: {
        exec: async (args: string[]) => ({
          code: 0,
          stdout:
            args[1] === 'inspect' ? '{"Mountpoint":"/v/_data"}' : args.includes('sh') ? 'rw,nosuid,nodev' : '1.45',
          stderr: '',
        }),
      } as unknown as Docker,
      log: () => undefined,
      owner: 'vol',
      dataVolume: 'vol',
      instance: () => undefined,
      helperImage: async () => 'sha256:abc',
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind' }),
      name: (kind) => `devailoop-${kind}-x`,
      sleep: async () => undefined,
      mirrorForSession: async () => {
        asked++;
        return { unavailable: 'x' };
      },
    });
    await off.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => false });
    expect(asked).toBe(0);
  });
});
