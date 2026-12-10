import { posix } from 'node:path';
import { PROTECTED_PATHS } from '@devailoop/runner-shared';
import type { SessionSpec } from './backend';
import {
  DATA_DIR,
  INSTANCE_LABEL,
  OWNER_LABEL,
  SECCOMP_PROFILE,
  SESSION_LABEL,
  type PageReadingNetwork,
  pageReadingProxyEnv,
} from './docker-args';
import type { Docker } from './docker-cli';
import {
  type MirrorAttachment,
  type MirrorSettings,
  MIRROR_ALIAS,
  MIRROR_ENDPOINT,
  createOwnerMirror,
  mirrorSettings,
  ownerTag,
} from './mirror';
import {
  CONTAINER_RUNTIME_DOCKER_CONFIG,
  CONTAINER_RUNTIME_HOST,
  CONTAINER_RUNTIME_SOCKET,
  CONTAINER_RUNTIME_SOCKET_DIR,
  type ContainerRuntimeRefusal,
} from './protocol';

/**
 * The container runtime of a session (protocol 7): a Docker-Engine-API endpoint the runner starts as a sidecar on the session's
 * internal network, so that Dagger, `docker compose` and Testcontainers are all clients of it. Its one way out is the session's
 * egress proxy. It gets no Docker socket, no host network, no published port and no variable of the worker's or the Project's.
 */

/** The port the sidecar's Docker API listens on, on the internal network (plain TCP: the network is the session's own). */
export const CONTAINER_RUNTIME_PORT = 2375;

/**
 * The sidecar's host on the session's own internal network: a network alias, the same in every session, so the worker can allow it in
 * the session's sandbox before the sidecar (whose container name is random) exists. Part of the protocol, like the variables.
 */
export { CONTAINER_RUNTIME_HOST, CONTAINER_RUNTIME_SOCKET, CONTAINER_RUNTIME_SOCKET_DIR } from './protocol';

/** The oldest Docker API version the runner offers when the request names none. */
export const DEFAULT_MIN_API_VERSION = '1.41';

/**
 * The variables the runner sets in the session when it has a container runtime, and the worker cannot: this list is part of the
 * protocol, so changing it is a protocol change (docs/agent-containers.md). There is no tool-specific variable. DOCKER_CONFIG is
 * set by Docker runners only (`dockerClientConfigEnv`).
 */
export const CONTAINER_RUNTIME_ENV_NAMES = ['DOCKER_HOST', 'TESTCONTAINERS_RYUK_DISABLED', 'DOCKER_CONFIG'] as const;

/** Marks the volumes of a container runtime: `cache` is a Project's data-root, `scratch` is a concurrent session's own, `socket` is the bridge's socket directory. */
export const RUNTIME_VOLUME_LABEL = 'devailoop.runtime-volume';

/** Removes the containers, networks and volumes inside the sidecar's own dockerd, keeping images and the build cache. */
const CLEAR_CHILDREN_SCRIPT = `D="docker -H tcp://127.0.0.1:${CONTAINER_RUNTIME_PORT}"; ids=$($D ps -aq); [ -z "$ids" ] || $D rm -f -v $ids; $D network prune -f; $D volume prune -af`;

const API_VERSION_PATTERN = /^[1-9]\d?\.\d{1,3}$/;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;
const READY_MS = 60_000;
const READY_POLL_MS = 1_000;

/** Why a `containerRuntime` request is not one the runner knows, or null. Only `docker-api` exists. */
export function containerRuntimeProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'must be an object';
  const { kind, minApiVersion } = value as { kind?: unknown; minApiVersion?: unknown };
  if (kind !== 'docker-api') return 'the only kind is "docker-api"';
  if (minApiVersion !== undefined && (typeof minApiVersion !== 'string' || !API_VERSION_PATTERN.test(minApiVersion)))
    return 'minApiVersion must be a Docker API version such as "1.41"';
  return null;
}

/** Whether Docker API version `have` is at least `wanted`; both are `major.minor`. */
export function apiVersionAtLeast(have: string, wanted: string): boolean {
  const parts = (v: string) => v.trim().split('.').map(Number);
  const [hm = 0, hn = 0] = parts(have);
  const [wm = 0, wn = 0] = parts(wanted);
  return hm > wm || (hm === wm && hn >= wn);
}

/** What the operator allows, from the runner's environment. Off unless DEVAILOOP_CONTAINER_RUNTIME_IMAGE names the sidecar image. */
export interface ContainerRuntimeSettings {
  image: string;
  /** `rootless` mounts the working copy; `privileged` runs a dockerd with `--privileged` and mounts nothing of the host. */
  mode: 'rootless' | 'privileged';
  memory: string;
  pids: number;
  cpus?: string;
  /** The most sessions with a runtime at once. */
  sessions: number;
  /** The size limit of the sidecar's data-root: Kubernetes' emptyDir of the pod, and on Docker the cap of a Project's cache volume (`enforceCacheCap`). */
  disk: string;
  /** The owner's Docker Hub mirror; absent unless DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE names its image. */
  mirror?: MirrorSettings;
}

/** The settings, or why the runtime is off (told to the worker when a session asks for it). */
export function containerRuntimeSettings(
  env: Record<string, string | undefined>,
): { settings: ContainerRuntimeSettings } | { off: string } {
  const image = env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE?.trim();
  if (!image)
    return { off: 'the operator has not enabled it (DEVAILOOP_CONTAINER_RUNTIME_IMAGE is not set on the runner)' };
  if (!IMAGE_PATTERN.test(image)) return { off: 'DEVAILOOP_CONTAINER_RUNTIME_IMAGE is not an image name' };
  const mode = env.DEVAILOOP_CONTAINER_RUNTIME_MODE?.trim() || 'rootless';
  if (mode !== 'rootless' && mode !== 'privileged')
    return { off: 'DEVAILOOP_CONTAINER_RUNTIME_MODE must be "rootless" or "privileged"' };
  if (mode === 'privileged' && env.DEVAILOOP_CONTAINER_RUNTIME_SINGLE_TENANT?.trim() !== 'yes')
    return {
      off: 'a privileged runtime needs the operator to assert that this Docker host is single-tenant and disposable (DEVAILOOP_CONTAINER_RUNTIME_SINGLE_TENANT=yes)',
    };
  const number = (name: string, fallback: number) => {
    const n = Number(env[name]?.trim());
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  const cpus = env.DEVAILOOP_CONTAINER_RUNTIME_CPUS?.trim();
  const mirror = mirrorSettings(env);
  return {
    settings: {
      image,
      mode,
      memory: env.DEVAILOOP_CONTAINER_RUNTIME_MEMORY?.trim() || '4g',
      pids: number('DEVAILOOP_CONTAINER_RUNTIME_PIDS', 2048),
      ...(cpus && /^\d+(\.\d+)?$/.test(cpus) ? { cpus } : {}),
      sessions: number('DEVAILOOP_CONTAINER_RUNTIME_SESSIONS', 4),
      disk: env.DEVAILOOP_CONTAINER_RUNTIME_DISK?.trim() || '20g',
      ...(mirror ? { mirror } : {}),
    },
  };
}

/** A path is a file, not a directory, among the protected paths. */
const protectedIsFile = (path: string) =>
  /\.(json|md)$/.test(path) || ['.gitmodules', '.gitconfig', '.ripgreprc', '.git/config'].includes(path);

/** The protected paths of a working copy, as `d:`/`f:` arguments for the helper that creates the missing ones. */
export const protectedPathArgs = (cwd: string): string[] =>
  PROTECTED_PATHS.filter((entry) => entry.base === 'working-copy').map(
    (entry) => `${protectedIsFile(entry.path) ? 'f' : 'd'}:${posix.join(cwd, entry.path)}`,
  );

/**
 * The shell that makes ready the protected paths of a working copy, from `$1` (the working copy) and the `d:`/`f:` arguments of
 * `protectedPathArgs`. First it refuses, with one line on stderr (and in `/dev/termination-log`, which is what a Kubernetes
 * init container's message is), any protected path that is a symbolic link, or lies below one inside the working copy: each is
 * mounted over the session as a subPath of its own, and the mount follows a link to anything on the volume, another Project's
 * folder included. Every part is tested with `-L` before anything else, so a dangling link is refused too. Only then does it
 * create what is missing; it never follows a symlink. The link's target is the repository's own text: no control character or
 * backtick, and at most 80 characters.
 */
export const PROTECTED_PATHS_SCRIPT = `set -f; cwd="$1"; shift
q=$(printf '\\140')
refuse() { printf '%s\\n' "$1" >&2; { printf '%s\\n' "$1" > /dev/termination-log; } 2>/dev/null; exit 1; }
check() {
  cur="$cwd"; walked=""; rel="\${2#?:}"; rel="\${rel#"$cwd"/}"; old="$IFS"; IFS=/; set -- "$1" $rel; IFS="$old"; kind="$1"; shift
  for c in "$@"; do
    cur="$cur/$c"; walked="\${walked:+$walked/}$c"
    [ -L "$cur" ] || continue
    t=$(readlink "$cur" | tr -d "[:cntrl:]$q"); [ "\${#t}" -gt 80 ] && t="$(printf %s "$t" | cut -c1-80)…"
    why="is a symbolic link (to $q$t$q), and protected paths may not be links. Replace it with a real"
    if [ "$walked" != "$rel" ]; then refuse "$q$walked$q (which holds $q$rel$q) $why folder in the repository to use the container runtime."; fi
    if [ "$kind" = d ]; then w=folder; else w=file; fi
    refuse "$q$walked$q in the working copy $why $w in the repository to use the container runtime."
  done
}
for p in "$@"; do check "\${p%%:*}" "$p"; done
for p in "$@"; do t="\${p#?:}"; [ -L "$t" ] && continue; case "$p" in d:*) mkdir -p "$t";; f:*) mkdir -p "$(dirname "$t")"; [ -e "$t" ] || : > "$t";; esac; done`;

/** The arguments of `PROTECTED_PATHS_SCRIPT` for a working copy: the working copy, then each protected path. */
export const protectedPathsScriptArgs = (cwd: string): string[] => [cwd, ...protectedPathArgs(cwd)];

/**
 * The variables of a session with a container runtime, the same on every backend (protocol 9): the sidecar is reached through the
 * bridge's unix socket, which the sandbox lets through (`containerRuntimeSandboxNetwork`). There is no `TESTCONTAINERS_HOST_OVERRIDE`:
 * the shell cannot connect to the ports a child publishes, so the variable would promise what is not there. Changing the list is a
 * protocol change.
 */
export const containerRuntimeEnv = (): Record<string, string> => ({
  DOCKER_HOST: `unix://${CONTAINER_RUNTIME_SOCKET}`,
  TESTCONTAINERS_RYUK_DISABLED: 'true',
});

/**
 * What a Docker runner adds to `containerRuntimeEnv` (protocol 9): the docker client's configuration directory, which the bridge
 * writes (`bridgeRunArgs`). Not on Kubernetes, which has no bridge container to write it.
 */
export const dockerClientConfigEnv = (): Record<string, string> => ({ DOCKER_CONFIG: CONTAINER_RUNTIME_DOCKER_CONFIG });

/**
 * The docker client's `config.json` for a session: the session's egress proxy under `proxies`, which the client gives every
 * container it starts as its proxy variables. Dagger's engine is such a container, and pulls images itself; without them it has
 * no way out. Inside the sandbox the shell's own proxy variables name srt's local proxy, which no container can reach, so the
 * client needs the proxy's address on the session's network. Local addresses go direct, as in `pageReadingProxyEnv`.
 */
export function dockerClientConfig(net: PageReadingNetwork): string {
  const env = pageReadingProxyEnv(net);
  return JSON.stringify({
    proxies: { default: { httpProxy: env.HTTP_PROXY, httpsProxy: env.HTTPS_PROXY, noProxy: env.NO_PROXY } },
  });
}

/** The bridge's start: write the docker client's configuration ($1) where the session reads it, then become socat. */
export const BRIDGE_SCRIPT = `mkdir ${CONTAINER_RUNTIME_DOCKER_CONFIG} && printf '%s' "$1" > ${CONTAINER_RUNTIME_DOCKER_CONFIG}/config.json && shift && exec socat "$@"`;

/**
 * How long the bridge keeps a connection after one side has closed its half: a day, longer than any session. socat's own
 * default is half a second, and `docker exec` without `-i` closes its half at once: the bridge then cut off every exec whose
 * output took longer, which ended at once with no output and exit code 0. The sidecar closes its half when the exec ends, and
 * is removed with the session, which closes whatever is left.
 */
export const BRIDGE_HALF_CLOSE_SECONDS = 86_400;

/** The bridge's fixed target and listener: the agent cannot choose where the socket leads. */
export const bridgeSocatArgs = (target: string): string[] => [
  '-t',
  String(BRIDGE_HALF_CLOSE_SECONDS),
  `UNIX-LISTEN:${CONTAINER_RUNTIME_SOCKET},fork,mode=0666`,
  `TCP:${target}`,
];

/**
 * The `docker run` of the bridge (protocol 9): socat from the runner's own image, outside the sandbox, on the session's network,
 * listening on the one socket in `socketVolume` and dialling the sidecar and nothing else. First it writes `clientConfig`
 * (`dockerClientConfig`) beside the socket. No variable, no host path, no Docker socket, no capability, a read-only root; only
 * that volume is mounted. The session mounts the same volume read-only.
 */
export function bridgeRunArgs(input: {
  name: string;
  network: string;
  owner: string;
  instance?: string;
  image: string;
  socketVolume: string;
  /** The docker client's `config.json` for the session (`dockerClientConfig`). */
  clientConfig: string;
}): string[] {
  return [
    'run',
    '--detach',
    '--name',
    input.name,
    '--network',
    input.network,
    // Not `devailoop.runtime-session`: that names a sidecar.
    '--label',
    `${OWNER_LABEL}=${input.owner}`,
    '--label',
    `${SESSION_LABEL}=1`,
    ...(input.instance ? ['--label', `${INSTANCE_LABEL}=${input.instance}`] : []),
    '--user',
    '65534:65534',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--memory',
    '64m',
    '--memory-swap',
    '64m',
    // socat forks for each connection: compose, Dagger and parallel `exec`s hold several streams at once.
    '--pids-limit',
    '256',
    '--mount',
    `type=volume,source=${input.socketVolume},target=${CONTAINER_RUNTIME_SOCKET_DIR}`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    BRIDGE_SCRIPT,
    'sh',
    input.clientConfig,
    ...bridgeSocatArgs(`${CONTAINER_RUNTIME_HOST}:${CONTAINER_RUNTIME_PORT}`),
  ];
}

/** The socket directory's volume: a tmpfs owned by the bridge's uid, so that nothing else can write it. */
export const socketVolumeArgs = (owner: string, name: string): string[] => [
  'volume',
  'create',
  '--driver',
  'local',
  '--opt',
  'type=tmpfs',
  '--opt',
  'device=tmpfs',
  '--opt',
  'o=uid=65534,gid=65534,mode=0755',
  '--label',
  `${OWNER_LABEL}=${owner}`,
  '--label',
  `${RUNTIME_VOLUME_LABEL}=socket`,
  name,
];

/** The name of a Project's cache volume, the sidecar's data-root. */
export const cacheVolumeName = (owner: string, project: string) =>
  `devailoop-runtime-${ownerTag(owner)}-${project.toLowerCase()}`;

/** A size such as `20g`, `512m` or `1.5G` (or plain bytes) in bytes; null when it is not one. */
export function parseSize(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(text.trim());
  if (!match) return null;
  const power = ['', 'k', 'm', 'g', 't'].indexOf(match[2]!.toLowerCase());
  return Math.floor(Number(match[1]) * 1024 ** power);
}

/** The `docker run` of the short-lived helper that measures a cache volume: it reads it, as root with only DAC_READ_SEARCH (the data-root holds other uids' files), and has no network. */
export function cacheSizeHelperArgs(input: {
  name: string;
  image: string;
  volume: string;
  owner: string;
  instance?: string;
}): string[] {
  return [
    'run',
    '--rm',
    '--name',
    input.name,
    ...labels(input.owner, input.instance, input.name),
    '--network',
    'none',
    '--user',
    '0',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'DAC_READ_SEARCH',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '64m',
    '--pids-limit',
    '32',
    '--mount',
    `type=volume,source=${input.volume},target=/cache,readonly,volume-nocopy`,
    '--entrypoint',
    'du',
    input.image,
    '-sk',
    '/cache',
  ];
}

const labels = (owner: string, instance: string | undefined, session: string) => [
  '--label',
  `${OWNER_LABEL}=${owner}`,
  '--label',
  `${SESSION_LABEL}=1`,
  '--label',
  `devailoop.runtime-session=${session}`,
  ...(instance ? ['--label', `${INSTANCE_LABEL}=${instance}`] : []),
];

/**
 * The least a rootless dockerd starts with, measured in real Docker (row 1 of the spike in docs/agent-containers.md): RootlessKit maps the
 * sidecar's user to a range of uids with the setuid `newuidmap`/`newgidmap`, which needs SETUID and SETGID and no
 * `no-new-privileges`; it makes user and network namespaces, which Docker's default system-call filter refuses and the
 * runner's own profile allows; it mounts in them, which Docker's AppArmor profile refuses on Ubuntu; and its network
 * is a tap device on /dev/net/tun. The daemon starts without `systempaths=unconfined`, but its child containers do not:
 * while Docker masks parts of the sidecar's /proc, the kernel refuses the fresh /proc that runc mounts for a child
 * ("error mounting \"proc\" to rootfs"), as it does for the agent's sandbox. Every other capability stays dropped and
 * the sidecar is never privileged.
 */
const ROOTLESS_DAEMON_OPTIONS = [
  '--cap-drop',
  'ALL',
  '--cap-add',
  'SETUID',
  '--cap-add',
  'SETGID',
  '--security-opt',
  `seccomp=${SECCOMP_PROFILE}`,
  '--security-opt',
  'apparmor=unconfined',
  '--security-opt',
  'systempaths=unconfined',
  '--device',
  '/dev/net/tun',
];

/**
 * The `docker run` of the sidecar. In `rootless` mode it drops every capability but the two RootlessKit needs and mounts the working copy at its own absolute
 * path, with each protected path laid read-only over it from outside, and the Project's data-root. In `privileged` mode it mounts
 * nothing of the host: the read-only overlays could not be enforced there. Never a Docker socket, a host path, the host network or a
 * published port.
 */
export function sidecarRunArgs(input: {
  name: string;
  network: string;
  owner: string;
  instance?: string;
  settings: ContainerRuntimeSettings;
  dataVolume: string;
  cwd: string;
  /** A read-only session (a code review): the working copy is mounted read-only. */
  readOnly?: boolean;
  cacheVolume: string;
  proxyEnv: Record<string, string>;
  /** The session has a front of the owner's Docker Hub mirror: dockerd uses it, and does not send it through the proxy. */
  mirror?: boolean;
}): string[] {
  const { settings, cwd } = input;
  const proxyEnv = Object.entries(input.proxyEnv).map(([name, value]) =>
    input.mirror && /^no_proxy$/i.test(name) ? ([name, `${value},${MIRROR_ALIAS}`] as const) : ([name, value] as const),
  );
  const rootless = settings.mode === 'rootless';
  const sub = (path: string, ro: boolean) =>
    `type=volume,source=${input.dataVolume},target=${path},volume-subpath=${path.slice(DATA_DIR.length + 1)},volume-nocopy${ro ? ',readonly' : ''}`;
  // A read-only session has the whole working copy read-only, so the overlays protect nothing (and nothing has checked them: the helper is not run).
  const overlays =
    rootless && !input.readOnly
      ? PROTECTED_PATHS.filter((entry) => entry.base === 'working-copy').flatMap((entry) => [
          '--mount',
          sub(posix.join(cwd, entry.path), true),
        ])
      : [];
  return [
    'run',
    '--detach',
    '--name',
    input.name,
    '--network',
    input.network,
    '--network-alias',
    CONTAINER_RUNTIME_HOST,
    ...labels(input.owner, input.instance, input.name),
    '--memory',
    settings.memory,
    '--memory-swap',
    settings.memory,
    '--pids-limit',
    String(settings.pids),
    ...(settings.cpus ? ['--cpus', settings.cpus] : []),
    ...(rootless ? ROOTLESS_DAEMON_OPTIONS : ['--privileged']),
    '--env',
    'DOCKER_TLS_CERTDIR=',
    ...proxyEnv.flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    '--mount',
    `type=volume,source=${input.cacheVolume},target=${rootless ? '/home/rootless/.local/share/docker' : '/var/lib/docker'}`,
    ...(rootless ? ['--mount', sub(cwd, input.readOnly === true), ...overlays] : []),
    settings.image,
    ...(input.mirror ? [`--registry-mirror=${MIRROR_ENDPOINT}`] : []),
  ];
}

/**
 * Run in the rootless sidecar as its user, with the working copy's path as `$1`: enters the daemon's user and mount namespace,
 * remounts the working copy there with `nosuid,nodev` (keeping the options it has, which are locked and cannot be cleared: `ro`
 * for a review), and prints its mount options after. The kernel honours these flags only on a remount, and Docker's own mounts
 * never make one. Children of the daemon bind-mount it with the flags. The path is given twice, as source and target: with the
 * target alone, the image's busybox `mount` looks it up in /proc/mounts and says it cannot find it, though it is there.
 */
const NOSUID_NODEV_SCRIPT = [
  'pid=$(pgrep -x dockerd | head -n1)',
  '[ -n "$pid" ] || { echo "dockerd is not running" >&2; exit 1; }',
  `exec nsenter -t "$pid" -U -m sh -c '`,
  `opts() { awk -v p="$1" '"'"'$5 == p { o = $6 } END { print o }'"'"' /proc/self/mountinfo; };`,
  `mount -o "remount,bind,$(opts "$1"),nosuid,nodev" "$1" "$1" >&2 || exit 1; opts "$1"' sh "$1"`,
].join('\n');

/** The `docker run` of the helper that creates the protected paths a working copy lacks, so that each can be mounted over it. */
export function protectedPathsHelperArgs(input: {
  name: string;
  image: string;
  dataVolume: string;
  project: string;
  cwd: string;
  owner: string;
  instance?: string;
}): string[] {
  const dir = `${DATA_DIR}/projects/${input.project}`;
  return [
    'run',
    '--rm',
    '--name',
    input.name,
    '--network',
    'none',
    '--user',
    'node',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '64m',
    '--pids-limit',
    '32',
    ...labels(input.owner, input.instance, input.name),
    '--mount',
    `type=volume,source=${input.dataVolume},target=${dir},volume-subpath=projects/${input.project},volume-nocopy`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    PROTECTED_PATHS_SCRIPT,
    'sh',
    ...protectedPathsScriptArgs(input.cwd),
  ];
}

export interface ContainerRuntimeDeps {
  docker: Docker;
  log: (line: string) => void;
  owner: string;
  dataVolume: string;
  instance: () => string | undefined;
  /** The runner's own image, in which the helper that creates protected paths runs. */
  helperImage: () => Promise<string | null>;
  /** The runner's environment; the opt-in is read from it for each session. */
  env: () => Record<string, string | undefined>;
  name: (kind: string) => string;
  /** Waits between readiness checks; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Replaced in tests: the seam that gives a session its front of the owner's Docker Hub mirror (see `mirrorForSession`). */
  mirrorForSession?: MirrorForSession;
}

/**
 * The seam of the mirror: which endpoint of the owner's Docker Hub mirror a session's sidecar uses, and how it is let go, or why
 * the session goes without. Docker makes a front on the session's network; another backend plugs in here.
 */
export type MirrorForSession = (input: {
  settings: MirrorSettings;
  session: string;
  net: PageReadingNetwork;
  isStopped: () => boolean;
}) => Promise<MirrorAttachment>;

/** What a session with a container runtime is given back: its variables, and the removal of everything made for it. */
export interface PreparedRuntime {
  env: Record<string, string>;
  /** The volume holding the bridge's socket: the session mounts it read-only at `CONTAINER_RUNTIME_SOCKET_DIR`. */
  socketVolume: string;
  release(): Promise<void>;
}

/**
 * Where a session's sidecar keeps its images (DAIL-2191). Only a build Run, a session that may write the working copy, shares
 * the Project's cache; a code review, the Test step's checks and the integration-branch merge checks start from an empty image store
 * of their own, so an image a build Run planted (`docker tag evil postgres:16`) never reaches them. Anything that is not clearly
 * a writable session, including a request kind added later, gets `scratch`.
 */
export type RuntimeDataRoot = 'project-cache' | 'scratch';

export const runtimeDataRoot = (spec: { script?: unknown; readOnly?: unknown }): RuntimeDataRoot =>
  !('script' in spec) && spec.readOnly === false ? 'project-cache' : 'scratch';

/**
 * Keeps a Project's cache volume under `DEVAILOOP_CONTAINER_RUNTIME_DISK`: measures it, and when it is over, drops it (a Project that
 * is over its cap starts from an empty cache; the images are pulled again). Called only for a volume this runner does not hold;
 * a volume that any container still uses (another runner's session) is never removed, since `docker volume rm` refuses it without
 * `--force`. Says in the log what it did and why. Returns whether the volume was dropped; a measurement that fails leaves it alone.
 */
export async function enforceCacheCap(input: {
  docker: Docker;
  log: (line: string) => void;
  settings: ContainerRuntimeSettings;
  volume: string;
  owner: string;
  instance?: string;
  helperImage: () => Promise<string | null>;
  name: string;
}): Promise<boolean> {
  const { docker, log, volume } = input;
  const cap = parseSize(input.settings.disk);
  if (cap === null) {
    log(
      `${volume}: DEVAILOOP_CONTAINER_RUNTIME_DISK "${input.settings.disk}" is not a size, so the cache volume is not capped`,
    );
    return false;
  }
  const image = await input.helperImage();
  if (!image) return false;
  const measured = await docker.exec(
    cacheSizeHelperArgs({ name: input.name, image, volume, owner: input.owner, instance: input.instance }),
    { timeoutMs: 120_000 },
  );
  const kib = measured.code === 0 ? Number(/^(\d+)/.exec(measured.stdout.trim())?.[1]) : NaN;
  if (!Number.isFinite(kib)) {
    log(
      `${volume}: its size could not be measured, so it is not checked against the cap: ${firstLine(measured.stderr) || 'no output'}`,
    );
    return false;
  }
  const bytes = kib * 1024;
  if (bytes <= cap) return false;
  const removed = await docker.exec(['volume', 'rm', volume]);
  if (removed.code !== 0) {
    log(
      `${volume}: ${bytes} bytes, over the cap of ${cap} (DEVAILOOP_CONTAINER_RUNTIME_DISK=${input.settings.disk}), but it was not dropped: ${firstLine(removed.stderr)}`,
    );
    return false;
  }
  log(
    `${volume}: dropped, ${bytes} bytes was over the cap of ${cap} (DEVAILOOP_CONTAINER_RUNTIME_DISK=${input.settings.disk}); the next session pulls its images again`,
  );
  return true;
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** Starts and removes the sidecars. One runner has one; the cache volumes it holds are tracked here, so a concurrent session gets a scratch volume. */
export function createContainerRuntime(deps: ContainerRuntimeDeps) {
  const { docker, log } = deps;
  const held = new Set<string>();
  let active = 0;
  const mirrorForSession: MirrorForSession = deps.mirrorForSession ?? ((input) => mirror.attachFront(input));
  const mirror = createOwnerMirror({
    docker,
    log,
    owner: deps.owner,
    instance: deps.instance,
    image: deps.helperImage,
    name: deps.name,
    sleep: deps.sleep,
  });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const refusal = (reason: ContainerRuntimeRefusal['reason']): ContainerRuntimeRefusal => ({
    code: 'container-runtime-unavailable',
    reason,
  });

  /**
   * Makes the sidecar for a session whose network and proxy are up. `sessionName` names the sidecar's host (the session's own
   * name with a `-runtime` suffix is not used: the sidecar has a name of its own, which resolves on the network).
   */
  async function prepare(input: {
    /** A session's, or a command's (which is never read-only). */
    spec: Pick<SessionSpec, 'project' | 'cwd' | 'readOnly' | 'containerRuntime'>;
    /** Required, so that a new caller has to choose (see `runtimeDataRoot`). */
    dataRoot: RuntimeDataRoot;
    net: PageReadingNetwork;
    isStopped: () => boolean;
  }): Promise<{ prepared: PreparedRuntime } | { problem: string; refusal: ContainerRuntimeRefusal }> {
    const { spec, net } = input;
    const request = spec.containerRuntime;
    if (!request) return { problem: 'no container runtime was asked for', refusal: refusal('failed') };
    const configured = containerRuntimeSettings(deps.env());
    if ('off' in configured)
      return { problem: `The container runtime is not available: ${configured.off}`, refusal: refusal('not-enabled') };
    const { settings } = configured;
    if (active >= settings.sessions)
      return {
        problem: `The container runtime is busy: ${active} sessions already have one (DEVAILOOP_CONTAINER_RUNTIME_SESSIONS is ${settings.sessions})`,
        refusal: refusal('busy'),
      };
    active++;
    const instance = deps.instance();
    const name = deps.name('runtime');
    let cacheVolume = cacheVolumeName(deps.owner, spec.project);
    let scratch = input.dataRoot === 'scratch';
    let removed = false;
    let madeContainer = false;
    let madeVolume = false;
    let madeBridge = false;
    let madeSocketVolume = false;
    const bridgeName = deps.name('bridge');
    const socketVolume = deps.name('socket');
    let front: (() => Promise<void>) | null = null;
    const clearChildren = (sidecar: string) =>
      docker.exec(['exec', sidecar, 'sh', '-c', CLEAR_CHILDREN_SCRIPT]).catch(() => undefined);
    const release = async () => {
      if (removed) return;
      removed = true;
      // The sidecar's children go from its data-root (the cache keeps images and build cache only), then the sidecar itself.
      if (madeContainer) await clearChildren(name);
      if (madeBridge) await docker.exec(['rm', '--force', '--volumes', bridgeName]).catch(() => undefined);
      if (madeContainer) await docker.exec(['rm', '--force', '--volumes', name]).catch(() => undefined);
      if (madeSocketVolume) await docker.exec(['volume', 'rm', '--force', socketVolume]).catch(() => undefined);
      await front?.().catch(() => undefined);
      if (scratch && madeVolume) await docker.exec(['volume', 'rm', '--force', cacheVolume]).catch(() => undefined);
      if (!scratch) held.delete(cacheVolume);
      active--;
    };
    const fail = async (problem: string, reason: ContainerRuntimeRefusal['reason'] = 'failed') => {
      await release();
      return { problem: `The container runtime could not be started: ${problem}`, refusal: refusal(reason) };
    };

    // A scratch volume is named after the sidecar's own random name, so no session ever mounts another's.
    if (scratch || held.has(cacheVolume)) {
      scratch = true;
      cacheVolume = `${cacheVolume}-scratch-${name.slice(-12)}`;
    } else held.add(cacheVolume);
    const volumeLabels = [
      '--label',
      `${OWNER_LABEL}=${deps.owner}`,
      '--label',
      `${RUNTIME_VOLUME_LABEL}=${scratch ? 'scratch' : 'cache'}`,
    ];
    let volume = await docker.exec(['volume', 'create', ...volumeLabels, cacheVolume]);
    madeVolume = true;
    if (!scratch && volume.code === 0) {
      // Between sessions, with no session of this runner holding the volume (`held`): a volume over the cap is dropped.
      const dropped = await enforceCacheCap({
        docker,
        log,
        settings,
        volume: cacheVolume,
        owner: deps.owner,
        instance,
        helperImage: deps.helperImage,
        name: deps.name('size'),
      });
      if (dropped) volume = await docker.exec(['volume', 'create', ...volumeLabels, cacheVolume]);
    }
    if (volume.code !== 0) return fail(firstLine(volume.stderr) || 'docker volume create failed');
    if (input.isStopped()) return fail('the session was stopped');

    // A read-only session writes nothing, and the helper would write the working copy.
    if (settings.mode === 'rootless' && !spec.readOnly) {
      const image = await deps.helperImage();
      if (!image) return fail('the runner could not find its own image to lay the protected paths with');
      const made = await docker.exec(
        protectedPathsHelperArgs({
          name: deps.name('paths'),
          image,
          dataVolume: deps.dataVolume,
          project: spec.project,
          cwd: spec.cwd,
          owner: deps.owner,
          instance,
        }),
        { timeoutMs: 30_000 },
      );
      if (made.code !== 0) return fail(`the protected paths could not be prepared: ${firstLine(made.stderr)}`);
      if (input.isStopped()) return fail('the session was stopped');
    }

    // The session's front of the mirror. Never a reason to refuse the session: without it, pulls go through the session's proxy.
    let mirrored = false;
    if (settings.mirror) {
      const attached = await mirrorForSession({
        settings: settings.mirror,
        session: name,
        net,
        isStopped: input.isStopped,
      }).catch((error: unknown) => ({ unavailable: error instanceof Error ? error.message : String(error) }));
      if ('unavailable' in attached)
        log(
          `${name}: the Docker Hub mirror is not used, pulls go through the session's proxy: ${attached.unavailable}`,
        );
      else {
        front = attached.release;
        mirrored = true;
      }
      if (input.isStopped()) return fail('the session was stopped');
    }

    madeContainer = true;
    const started = await docker.exec(
      sidecarRunArgs({
        name,
        network: net.network,
        owner: deps.owner,
        instance,
        settings,
        dataVolume: deps.dataVolume,
        cwd: spec.cwd,
        readOnly: spec.readOnly,
        cacheVolume,
        proxyEnv: pageReadingProxyEnv(net),
        mirror: mirrored,
      }),
    );
    if (started.code !== 0) return fail(firstLine(started.stderr) || 'docker run failed');
    const wanted = request.minApiVersion ?? DEFAULT_MIN_API_VERSION;
    let version = '';
    for (let waited = 0; waited < READY_MS; waited += READY_POLL_MS) {
      if (input.isStopped()) return fail('the session was stopped');
      const asked = await docker.exec([
        'exec',
        name,
        'docker',
        '-H',
        `tcp://127.0.0.1:${CONTAINER_RUNTIME_PORT}`,
        'version',
        '--format',
        '{{.Server.APIVersion}}',
      ]);
      version = asked.code === 0 ? asked.stdout.trim() : '';
      if (version) break;
      await sleep(READY_POLL_MS);
    }
    if (!version) return fail('its Docker API did not answer in time');
    if (!apiVersionAtLeast(version, wanted))
      return fail(`its Docker API is ${version}, older than the ${wanted} the session needs`, 'not-supported');

    // nosuid,nodev cannot be set on a volume subpath mount, nor by Docker's local driver on a bind (it never remounts). They are
    // added to the working copy's mount in the daemon's own namespace, where its children get it from; then read back from there.
    if (settings.mode === 'rootless') {
      const mounted = await docker.exec(['exec', name, 'sh', '-c', NOSUID_NODEV_SCRIPT, 'sh', spec.cwd]);
      const options = mounted.code === 0 ? (mounted.stdout.trim().split('\n').pop() ?? '').split(/[\s,]+/) : [];
      if (!options.includes('nosuid') || !options.includes('nodev'))
        return fail(
          `the working copy could not be made nosuid,nodev in the sidecar (its mount options: ${mounted.stdout.trim() || firstLine(mounted.stderr) || 'unknown'})`,
        );
    }

    // Whatever a crashed runner left in the cache must not start in this session (restart policies).
    await clearChildren(name);

    // The bridge, only now that the sidecar answers: the session reaches it through a socket, never by the network.
    const bridgeImage = await deps.helperImage();
    if (!bridgeImage) return fail('the runner could not find its own image to start the bridge from');
    madeSocketVolume = true;
    const socket = await docker.exec(socketVolumeArgs(deps.owner, socketVolume));
    if (socket.code !== 0) return fail(firstLine(socket.stderr) || 'docker volume create failed');
    madeBridge = true;
    const bridged = await docker.exec(
      bridgeRunArgs({
        name: bridgeName,
        network: net.network,
        owner: deps.owner,
        instance,
        image: bridgeImage,
        socketVolume,
        clientConfig: dockerClientConfig(net),
      }),
    );
    if (bridged.code !== 0) return fail(`the bridge could not be started: ${firstLine(bridged.stderr)}`);
    let listening = false;
    for (let waited = 0; waited < 30_000 && !listening; waited += 500) {
      if (input.isStopped()) return fail('the session was stopped');
      listening = (await docker.exec(['exec', bridgeName, 'test', '-S', CONTAINER_RUNTIME_SOCKET])).code === 0;
      if (!listening) await sleep(500);
    }
    if (!listening) return fail('the bridge did not make its socket in time');

    log(
      `${name}: container runtime (${settings.mode}, API ${version}) for ${spec.project} on ${net.network}, ${scratch ? `scratch (${input.dataRoot === 'scratch' ? 'a review or command' : 'the cache is in use'})` : 'cache'} volume ${cacheVolume}`,
    );
    return {
      prepared: {
        env: { ...containerRuntimeEnv(), ...dockerClientConfigEnv() },
        socketVolume,
        release,
      },
    };
  }

  return { prepare };
}

/** Removes the scratch volumes a runner of this owner left behind, and the cache volumes no sidecar uses are kept. */
export async function removeLeftoverRuntimeVolumes(docker: Docker, owner: string): Promise<number> {
  const names: string[] = [];
  for (const kind of ['scratch', 'socket']) {
    const listed = await docker.exec([
      'volume',
      'ls',
      '--quiet',
      '--filter',
      `label=${RUNTIME_VOLUME_LABEL}=${kind}`,
      '--filter',
      `label=${OWNER_LABEL}=${owner}`,
    ]);
    names.push(
      ...listed.stdout
        .split('\n')
        .map((n) => n.trim())
        .filter(Boolean),
    );
  }
  if (names.length > 0) await docker.exec(['volume', 'rm', '--force', ...names]);
  return names.length;
}
