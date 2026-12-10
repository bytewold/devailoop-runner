import type { ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  EGRESS_RUNTIME_MEMORY_MIB,
  INSTANCE_LABEL,
  OWNER_LABEL,
  type PageReadingNetwork,
  egressProxyEnv,
  egressProxyRunArgs,
  SESSION_LABEL,
  relayNodeFlags,
} from './docker-args';
import type { Docker } from './docker-cli';

/**
 * The owner's Docker Hub mirror: a `registry:2` in proxy mode that caches what the sessions' sidecars pull, reached only through a
 * front of the runner's image that each session has of its own (packages/runner-shared/src/egress/mirror-front.ts). The registry
 * is on two `internal` networks: `mirror`, where the fronts reach it, and `mirror-egress`, where the owner's egress proxy is, so
 * that what the mirror may fetch is the operator's site list and nothing a session can change. The registry never joins a session's
 * network, and nothing but the registry listens on `mirror`.
 */

export const MIRROR_ALIAS = 'registry-mirror';
export const MIRROR_PORT = 5000;
/** What the sidecar's dockerd is told, as `--registry-mirror`. */
export const MIRROR_ENDPOINT = `http://${MIRROR_ALIAS}:${MIRROR_PORT}`;
export const MIRROR_UPSTREAM = 'https://registry-1.docker.io';

/** Marks every container and network of the mirror (the value says which). */
export const MIRROR_LABEL = 'devailoop.mirror';
/** On the registry: the hash of its configuration and image, and an HMAC of the credentials. */
export const MIRROR_FINGERPRINT_LABEL = 'devailoop.mirror-fingerprint';
/** On the cache volume: the hash of the configuration without credentials; a cache fetched under another is dropped. */
export const MIRROR_CONFIG_LABEL = 'devailoop.mirror-config';

const RETRY_MS = 60_000;
const SIZE_CHECK_MS = 10 * 60_000;
const START_MS = 30_000;
const HEALTH_TRIES = 15;
const HEALTH_POLL_MS = 1_000;
// Docker Hub serves layers from either CDN; which one varies by region and over time.
const DEFAULT_SITES = [
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudflare.docker.com',
  'production.cloudfront.docker.com',
  'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com',
];

/** What the operator sets for the mirror. Absent unless DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE names the registry image. */
export interface MirrorSettings {
  image: string;
  sites: string[];
  /** A Go duration, as the registry's `proxy.ttl` takes it. */
  ttl: string;
  /** Bytes. */
  maxSize: number;
  sessionBytes: number;
  sessionRate: number;
  username?: string;
  password?: string;
}

const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;
const SITE_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const TTL_PATTERN = /^(\d+(\.\d+)?(ns|us|ms|s|m|h))+$/;
const UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

/** `50g`, `512m`, `1000000`: bytes, or null. */
export function parseSize(text: string | undefined): number | null {
  const found = /^(\d+)\s*([kmgt]?)b?$/i.exec(text?.trim() ?? '');
  const bytes = found ? Number(found[1]) * (UNITS[found[2]!.toLowerCase()] ?? 1) : 0;
  return bytes > 0 ? bytes : null;
}

/** The mirror's settings, or null when it is off (or its image is not an image name). */
export function mirrorSettings(env: Record<string, string | undefined>): MirrorSettings | null {
  const get = (name: string) => env[`DEVAILOOP_CONTAINER_RUNTIME_MIRROR_${name}`]?.trim();
  const image = get('IMAGE');
  if (!image || !IMAGE_PATTERN.test(image)) return null;
  const sites = (get('SITES') ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => SITE_PATTERN.test(s));
  const rate = Number(get('SESSION_RATE'));
  const ttl = get('TTL');
  const username = get('USERNAME');
  const password = env.DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD;
  return {
    image,
    sites: sites.length > 0 ? sites : DEFAULT_SITES,
    ttl: ttl && TTL_PATTERN.test(ttl) ? ttl : '168h',
    maxSize: parseSize(get('MAX_SIZE')) ?? 50 * UNITS.g!,
    sessionBytes: parseSize(get('SESSION_BYTES')) ?? 10 * UNITS.g!,
    sessionRate: Number.isFinite(rate) && rate > 0 ? rate : 20,
    ...(username && password ? { username, password } : {}),
  };
}

/** Short and stable for a Docker name: the owner (the data volume's name) hashed, so owners never share a mirror. */
export const ownerTag = (owner: string) => createHash('sha256').update(owner).digest('hex').slice(0, 8);

export function mirrorNames(owner: string) {
  const tag = ownerTag(owner);
  return {
    mirror: `devailoop-mirror-${tag}`,
    egress: `devailoop-mirror-egress-${tag}`,
    registry: `devailoop-mirror-registry-${tag}`,
    proxy: `devailoop-mirror-proxy-${tag}`,
    volume: `devailoop-mirror-cache-${tag}`,
  };
}

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The hash of what decides what the cache may hold: the upstream, the sites it is fetched through, and how long it is kept. */
export const mirrorConfigHash = (settings: MirrorSettings) =>
  sha({ upstream: MIRROR_UPSTREAM, sites: [...settings.sites].sort(), ttl: settings.ttl });

/** The registry's fingerprint: the configuration and image, and an HMAC of the credentials, never a bare hash of a password. */
export const mirrorFingerprint = (settings: MirrorSettings, key: Buffer) =>
  `${sha({ config: mirrorConfigHash(settings), image: settings.image })}-${createHmac('sha256', key)
    .update(JSON.stringify([settings.username ?? '', settings.password ?? '']))
    .digest('hex')}`;

/** The registry's `config.yml`. Strings are JSON, which YAML reads as double-quoted scalars. */
export function registryConfig(settings: MirrorSettings): string {
  return [
    'version: 0.1',
    'log:',
    '  level: info',
    'storage:',
    '  filesystem:',
    '    rootdirectory: /var/lib/registry',
    '  delete:',
    '    enabled: true',
    '  cache:',
    '    blobdescriptor: inmemory',
    'http:',
    `  addr: :${MIRROR_PORT}`,
    'proxy:',
    `  remoteurl: ${JSON.stringify(MIRROR_UPSTREAM)}`,
    `  ttl: ${JSON.stringify(settings.ttl)}`,
    ...(settings.username && settings.password
      ? [`  username: ${JSON.stringify(settings.username)}`, `  password: ${JSON.stringify(settings.password)}`]
      : []),
    '',
  ].join('\n');
}

/** A tar of one file, for `docker cp -`: the owner and mode are set in the header, so nothing touches the host's disk. */
export function tarOfFile(name: string, content: Buffer, own: { uid: number; gid: number; mode: number }): Buffer {
  const header = Buffer.alloc(512);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  header.write(name, 0, 100, 'utf8');
  header.write(octal(own.mode, 8), 100, 'ascii');
  header.write(octal(own.uid, 8), 108, 'ascii');
  header.write(octal(own.gid, 8), 116, 'ascii');
  header.write(octal(content.length, 12), 124, 'ascii');
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(padded);
  return Buffer.concat([header, padded, Buffer.alloc(1024)]);
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

export interface OwnerMirrorDeps {
  docker: Docker;
  log: (line: string) => void;
  owner: string;
  instance: () => string | undefined;
  /** The runner's own image, in which the fronts, the egress proxy and the health check run. */
  image: () => Promise<string | null>;
  name: (kind: string) => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A front of a session, or why there is none. */
export type MirrorAttachment = { endpoint: string; release(): Promise<void> } | { unavailable: string };

interface Up {
  fingerprint: string;
  image: string;
  alive: boolean;
}

/** The owner's mirror: made when a session first needs it, one lock around every change of it and of the fronts. */
export function createOwnerMirror(deps: OwnerMirrorDeps) {
  const { docker, log, owner } = deps;
  const names = mirrorNames(owner);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = deps.now ?? Date.now;
  // Held in memory only: a restart removes the mirror, so a fingerprint never has to be checked against an older key.
  const key = randomBytes(32);
  let up: Up | null = null;
  let fronts = 0;
  let failure: { at: number; problem: string } | null = null;
  let sizeCheckedAt = 0;

  let tail: Promise<unknown> = Promise.resolve();
  const locked = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };

  const labels = (kind: string) => [
    '--label',
    `${OWNER_LABEL}=${owner}`,
    '--label',
    `${MIRROR_LABEL}=${kind}`,
    ...(deps.instance() ? ['--label', `${INSTANCE_LABEL}=${deps.instance()}`] : []),
  ];

  const remove = (name: string) => docker.exec(['rm', '--force', '--volumes', name]).catch(() => undefined);

  /** Runs `docker run` attached and waits for the program's `listening` line; the later lines are logged. */
  function startAttached(
    args: string[],
    env: Record<string, string>,
    tag: string,
    onClose: () => void,
  ): Promise<{ address: string } | { problem: string }> {
    const child: ChildProcess = docker.spawn(args, env);
    return new Promise((resolve) => {
      let done = false;
      let buffered = '';
      let errors = '';
      const finish = (value: { address: string } | { problem: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ problem: `${tag} did not start in time` }), START_MS);
      child.stdout?.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        let at: number;
        while ((at = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, at).trim();
          buffered = buffered.slice(at + 1);
          if (!line) continue;
          const listening = /^\{"event":"listening".*"address":"([^"]+)"/.exec(line);
          if (listening && !done) finish({ address: listening[1]! });
          else log(`${tag} ${line}`);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => void (errors = (errors + chunk.toString('utf8')).slice(-1000)));
      child.on('error', () => finish({ problem: `${tag}: ${firstLine(errors) || 'docker run failed'}` }));
      child.on('close', () => {
        finish({ problem: `${tag} ended: ${firstLine(errors) || 'no reason given'}` });
        onClose();
      });
    });
  }

  async function ensureNetwork(name: string): Promise<string | null> {
    const asked = await docker.exec([
      'network',
      'inspect',
      '--format',
      `{{.Internal}}|{{index .Labels "${OWNER_LABEL}"}}`,
      name,
    ]);
    if (asked.code === 0) {
      if (asked.stdout.trim() === `true|${owner}`) return null;
      // Not ours, or not internal: a planted network is removed, not trusted.
      const gone = await docker.exec(['network', 'rm', name]);
      if (gone.code !== 0)
        return `the network ${name} is not the mirror's and cannot be removed: ${firstLine(gone.stderr)}`;
    }
    const made = await docker.exec(['network', 'create', '--internal', ...labels('network'), name]);
    return made.code === 0 ? null : `docker network create failed: ${firstLine(made.stderr)}`;
  }

  async function ensureVolume(config: string): Promise<string | null> {
    const asked = await docker.exec([
      'volume',
      'inspect',
      '--format',
      `{{index .Labels "${OWNER_LABEL}"}}|{{index .Labels "${MIRROR_CONFIG_LABEL}"}}`,
      names.volume,
    ]);
    if (asked.code === 0) {
      if (asked.stdout.trim() === `${owner}|${config}`) return null;
      // Fetched under another configuration: nothing of it is served.
      log(`mirror: the cache was fetched under another configuration and is dropped`);
      const gone = await docker.exec(['volume', 'rm', '--force', names.volume]);
      if (gone.code !== 0) return `the cache volume could not be dropped: ${firstLine(gone.stderr)}`;
    }
    const made = await docker.exec([
      'volume',
      'create',
      ...labels('volume'),
      '--label',
      `${MIRROR_CONFIG_LABEL}=${config}`,
      names.volume,
    ]);
    return made.code === 0 ? null : `docker volume create failed: ${firstLine(made.stderr)}`;
  }

  /** Calls `/v2/` of the registry from the runner's image on `mirror`, never through a front. */
  async function healthy(image: string): Promise<boolean> {
    const script =
      'fetch(`http://${process.argv[1]}/v2/`,{signal:AbortSignal.timeout(5000)}).then((r)=>process.exit(r.status===200?0:1),()=>process.exit(1))';
    const asked = await docker.exec(
      [
        'run',
        '--rm',
        '--name',
        deps.name('mirror-check'),
        '--network',
        names.mirror,
        '--user',
        'node',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        '64m',
        '--pids-limit',
        '32',
        ...labels('check'),
        '--entrypoint',
        'node',
        image,
        '-e',
        script,
        `${names.registry}:${MIRROR_PORT}`,
      ],
      { timeoutMs: 20_000 },
    );
    return asked.code === 0;
  }

  async function teardown() {
    await remove(names.registry);
    await remove(names.proxy);
    up = null;
  }

  async function registryIsOurs(state: Up): Promise<boolean> {
    const asked = await docker.exec([
      'inspect',
      '--format',
      `{{.Config.Image}}|{{index .Config.Labels "${OWNER_LABEL}"}}|{{index .Config.Labels "${MIRROR_FINGERPRINT_LABEL}"}}|{{.State.Running}}`,
      names.registry,
    ]);
    return asked.code === 0 && asked.stdout.trim() === `${state.image}|${owner}|${state.fingerprint}|true`;
  }

  /** Makes the mirror from nothing: whatever stands under its fixed names is removed first, never trusted. */
  async function create(settings: MirrorSettings, image: string, fingerprint: string): Promise<string | null> {
    await teardown();
    const config = mirrorConfigHash(settings);
    for (const network of [names.mirror, names.egress]) {
      const problem = await ensureNetwork(network);
      if (problem) return problem;
    }
    const volume = await ensureVolume(config);
    if (volume) return volume;

    const proxyArgs = egressProxyRunArgs({
      name: names.proxy,
      network: names.egress,
      image,
      owner,
      instance: deps.instance(),
      // It carries the image pulls of every session of the owner.
      containerRuntime: true,
    });
    // It outlives sessions, so it must not carry the session label: `busyReason` counts those, and the runner would never update.
    const at = proxyArgs.indexOf(`${SESSION_LABEL}=1`);
    if (at > 0 && proxyArgs[at - 1] === '--label') proxyArgs.splice(at - 1, 2);
    proxyArgs.splice(1, 0, '--label', `${MIRROR_LABEL}=proxy`);
    const state: Up = { fingerprint, image: settings.image, alive: true };
    const proxy = await startAttached(
      proxyArgs,
      egressProxyEnv({ session: 'mirror', sites: settings.sites, model: { host: settings.sites[0]!, port: 443 } }),
      'mirror proxy',
      () => void (state.alive = false),
    );
    if ('problem' in proxy) return proxy.problem;
    // Only now the way out, so that the proxy listened on the internal side alone.
    const out = await docker.exec(['network', 'connect', 'bridge', names.proxy]);
    if (out.code !== 0) return `the mirror's proxy could not reach the way out: ${firstLine(out.stderr)}`;

    const proxyUrl = `http://${proxy.address}`;
    const made = await docker.exec([
      'create',
      '--name',
      names.registry,
      '--network',
      names.mirror,
      // Not read-only: `docker cp` cannot write the configuration into a read-only root.
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '512m',
      '--memory-swap',
      '512m',
      '--pids-limit',
      '256',
      ...labels('registry'),
      '--label',
      `${MIRROR_FINGERPRINT_LABEL}=${fingerprint}`,
      '--env',
      `HTTPS_PROXY=${proxyUrl}`,
      '--env',
      `https_proxy=${proxyUrl}`,
      '--mount',
      `type=volume,source=${names.volume},target=/var/lib/registry`,
      settings.image,
    ]);
    if (made.code !== 0) return `the registry could not be created: ${firstLine(made.stderr)}`;
    // The credentials travel on stdin, as a file only the registry's user reads: never in the environment or on the host's disk.
    const copied = await docker.exec(['cp', '-', `${names.registry}:/etc/docker/registry`], {
      input: tarOfFile('config.yml', Buffer.from(registryConfig(settings), 'utf8'), { uid: 0, gid: 0, mode: 0o400 }),
    });
    if (copied.code !== 0) return `the registry's configuration could not be written: ${firstLine(copied.stderr)}`;
    const joined = await docker.exec(['network', 'connect', names.egress, names.registry]);
    if (joined.code !== 0) return `the registry could not join its egress network: ${firstLine(joined.stderr)}`;
    const started = await docker.exec(['start', names.registry]);
    if (started.code !== 0) return `the registry could not start: ${firstLine(started.stderr)}`;
    for (let tries = 0; tries < HEALTH_TRIES; tries++) {
      if (!state.alive) return "the mirror's egress proxy ended";
      if (await healthy(image)) {
        up = state;
        return null;
      }
      await sleep(HEALTH_POLL_MS);
    }
    return 'the registry did not answer /v2/ in time';
  }

  /** Whether the cache is over its cap; only asked every few minutes. */
  async function overCap(settings: MirrorSettings): Promise<boolean> {
    const now = clock();
    if (now - sizeCheckedAt < SIZE_CHECK_MS) return false;
    sizeCheckedAt = now;
    const asked = await docker.exec(['exec', names.registry, 'du', '-sk', '/var/lib/registry']);
    const kilobytes = Number(/^(\d+)/.exec(asked.stdout.trim())?.[1]);
    return asked.code === 0 && Number.isFinite(kilobytes) && kilobytes * 1024 > settings.maxSize;
  }

  /** Under the lock: the mirror is up and fit to use, or the reason it is not. */
  async function ensure(settings: MirrorSettings): Promise<string | null> {
    const image = await deps.image();
    if (!image) return "the runner could not find its own image to run the mirror's proxy and fronts in";
    const fingerprint = mirrorFingerprint(settings, key);
    if (up && up.fingerprint !== fingerprint) {
      if (fronts > 0) log('mirror: its configuration changed; it is recreated when no session uses it');
      else await teardown();
    }
    if (up) {
      if (up.alive && (await registryIsOurs(up)) && (await healthy(image))) {
        if (fronts === 0 && (await overCap(settings))) {
          log('mirror: the cache is over its size cap and is dropped');
          await teardown();
          await docker.exec(['volume', 'rm', '--force', names.volume]);
        } else return null;
      } else {
        log('mirror: the registry is not healthy and is recreated');
        await teardown();
      }
    }
    if (failure && clock() - failure.at < RETRY_MS) return failure.problem;
    const problem = await create(settings, image, fingerprint);
    if (problem) {
      await teardown();
      failure = { at: clock(), problem };
      return problem;
    }
    failure = null;
    sizeCheckedAt = clock();
    return null;
  }

  /** The session's own front, on its network and on `mirror`: never reused, so its counters start at zero. */
  function attachFront(input: {
    settings: MirrorSettings;
    session: string;
    net: PageReadingNetwork;
    isStopped: () => boolean;
  }): Promise<MirrorAttachment> {
    return locked(async () => {
      const { settings, net } = input;
      const problem = await ensure(settings);
      if (problem) return { unavailable: problem };
      const image = await deps.image();
      if (!image || input.isStopped()) return { unavailable: 'the session was stopped' };
      const name = deps.name('mirror-front');
      const env = {
        DEVAILOOP_MIRROR_SESSION: input.session,
        DEVAILOOP_MIRROR_UPSTREAM: `${names.registry}:${MIRROR_PORT}`,
        DEVAILOOP_MIRROR_LISTEN: `auto:${MIRROR_PORT}`,
        DEVAILOOP_MIRROR_RATE: String(settings.sessionRate),
        DEVAILOOP_MIRROR_MAX_BYTES: String(settings.sessionBytes),
      };
      const gone = () => remove(name);
      const started = await startAttached(
        [
          'run',
          '--name',
          name,
          '--network',
          net.network,
          '--network-alias',
          MIRROR_ALIAS,
          '--user',
          'node',
          '--read-only',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--memory',
          `${EGRESS_RUNTIME_MEMORY_MIB}m`,
          '--memory-swap',
          `${EGRESS_RUNTIME_MEMORY_MIB}m`,
          '--pids-limit',
          '64',
          ...labels('front'),
          ...Object.keys(env).flatMap((variable) => ['--env', variable]),
          '--entrypoint',
          'node',
          image,
          ...relayNodeFlags(EGRESS_RUNTIME_MEMORY_MIB),
          '/app/dist/mirror-front.js',
        ],
        env,
        `${input.session} mirror front`,
        () => undefined,
      );
      if ('problem' in started) {
        await gone();
        return { unavailable: started.problem };
      }
      // Only now the owner's network, so that the front listened on the session's side alone.
      const joined = await docker.exec(['network', 'connect', names.mirror, name]);
      if (joined.code !== 0 || input.isStopped()) {
        await gone();
        return {
          unavailable:
            joined.code !== 0
              ? `the front could not reach the mirror: ${firstLine(joined.stderr)}`
              : 'the session was stopped',
        };
      }
      fronts++;
      let released = false;
      return {
        endpoint: MIRROR_ENDPOINT,
        release: () =>
          locked(async () => {
            if (released) return;
            released = true;
            await gone();
            fronts--;
          }),
      };
    });
  }

  return { attachFront };
}

/**
 * What the runner removes when it starts: the mirror's containers (registry, proxy, fronts), and its networks when the mirror is off.
 * The cache volume is kept: it is the point of the mirror, and its label drops it when the configuration has changed.
 */
export async function removeLeftoverMirror(
  docker: Docker,
  owner: string,
  options: { networks: boolean },
): Promise<number> {
  const filters = ['--filter', `label=${MIRROR_LABEL}`, '--filter', `label=${OWNER_LABEL}=${owner}`];
  const containers = await docker.exec(['ps', '--all', '--quiet', ...filters]);
  const ids = containers.stdout
    .split('\n')
    .map((n) => n.trim())
    .filter(Boolean);
  if (ids.length > 0) await docker.exec(['rm', '--force', '--volumes', ...ids]);
  if (options.networks) {
    const listed = await docker.exec(['network', 'ls', '--quiet', ...filters]);
    const networks = listed.stdout
      .split('\n')
      .map((n) => n.trim())
      .filter(Boolean);
    if (networks.length > 0) await docker.exec(['network', 'rm', ...networks]);
  }
  return ids.length;
}
