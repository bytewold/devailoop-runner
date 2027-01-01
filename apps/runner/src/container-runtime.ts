import { posix } from 'node:path';
import { PORT_FORWARD_RANGE, PORT_FORWARD_SOCKET, PROTECTED_PATHS, projectDirOf } from '@devailoop/runner-shared';
import { RELAY_MAX_CONNECTIONS, RELAY_MEMORY_MIB, RELAY_SOCKET_BUFFER_BYTES } from '@devailoop/runner-shared/egress';
import type { SessionSpec } from './backend';
import {
  DATA_DIR,
  INSTANCE_LABEL,
  OWNER_LABEL,
  SECCOMP_PROFILE,
  SESSION_LABEL,
  type PageReadingNetwork,
  pageReadingProxyEnv,
  relayNodeFlags,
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
  CONTAINER_RUNTIME_BUILDX_CONFIG,
  CONTAINER_RUNTIME_DOCKER_CONFIG,
  CONTAINER_RUNTIME_HOST,
  CONTAINER_RUNTIME_SOCKET,
  CONTAINER_RUNTIME_SOCKET_DIR,
  type ContainerRuntimeRefusal,
} from './protocol';

/**
 * The container runtime of a session (protocol 7): a Docker-Engine-API endpoint the runner starts as a sidecar on the container
 * runtime's own internal network (a second one, apart from the session's), so that Dagger, `docker compose` and Testcontainers are
 * all clients of it. Its one way out is that network's own egress proxy, which has the Project's site list and no model endpoint. It gets no Docker socket, no host network, no published port and no variable of the worker's or the Project's.
 */

/** The port the sidecar's Docker API listens on, on the internal network (plain TCP: the network is the runtime's own). */
export const CONTAINER_RUNTIME_PORT = 2375;

/**
 * The sidecar's host on the container runtime's own internal network: a network alias, the same in every session, so the worker can allow it in
 * the session's sandbox before the sidecar (whose container name is random) exists. Part of the protocol, like the variables.
 */
export { CONTAINER_RUNTIME_HOST, CONTAINER_RUNTIME_SOCKET, CONTAINER_RUNTIME_SOCKET_DIR } from './protocol';

/** The oldest Docker API version the runner offers when the request names none. */
export const DEFAULT_MIN_API_VERSION = '1.41';

/**
 * The variables the runner sets in the session when it has a container runtime, and the worker cannot: this list is part of the
 * protocol, so changing it is a protocol change (docs/agent-containers.md). There is no tool-specific variable.
 */
export const CONTAINER_RUNTIME_ENV_NAMES = [
  'DOCKER_HOST',
  'TESTCONTAINERS_RYUK_DISABLED',
  'DOCKER_CONFIG',
  'BUILDX_CONFIG',
] as const;

/** Marks the volumes of a container runtime: `cache` is a Ticket's data-root (DAIL-2251), `scratch` is a concurrent session's own, `socket` is the bridge's socket directory. */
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

/** The exit code of `WORKING_COPY_CHAIN_SCRIPT` when the working directory, or a folder above it, is a link or not a folder. */
export const CHAIN_REFUSED_EXIT = 3;

/**
 * The shell that checks, from `$1` (a Project's directory, which is mounted as it is) and `$2` (the working directory below it),
 * that every folder from the Project's directory down to the working directory is a real folder: no link (a dangling one included)
 * and nothing missing. A session container can rename its Project's `working-copies` entries, and a subPath mount of the working
 * directory (a code review, a container runtime) follows a link to anything on the volume, another Project's folders included. It
 * must run where it sees the real volume and be given the Project's directory, never the working directory as a mount of its own,
 * which would follow the link and pass. It creates nothing. On refusal it writes one line (to stderr, and to
 * `/dev/termination-log`, which is a Kubernetes init container's message) and exits with `CHAIN_REFUSED_EXIT`. The link's target is
 * the Agent's text: no control character or backtick, and at most 80 characters.
 */
export const WORKING_COPY_CHAIN_SCRIPT = [
  'set -f; root="$1"; cwd="$2"',
  "q=$(printf '\\140')",
  `refuse() { printf '%s\\n' "$1" >&2; { printf '%s\\n' "$1" > /dev/termination-log; } 2>/dev/null; exit ${CHAIN_REFUSED_EXIT}; }`,
  'rel="${cwd#"$root"/}"',
  'tail="Ask your operator to check the last Run of the Ticket, and to remove the link itself (not what it points to) or the stray file, before starting the Ticket again."',
  'warn="A link here means a previous Run may have broken out of its sandbox, so nothing was run."',
  '[ "$rel" != "$cwd" ] || refuse "The working copy was not used: $q$cwd$q is not inside $q$root$q. $tail"',
  'cur="$root"; old="$IFS"; IFS=/; set -- $rel; IFS="$old"',
  'for c in "$@"; do',
  '  cur="$cur/$c"',
  '  if [ -L "$cur" ]; then',
  '    t=$(readlink "$cur" | tr -d "[:cntrl:]$q"); [ "${#t}" -gt 80 ] && t="$(printf %s "$t" | cut -c1-80)…"',
  '    refuse "The working copy was not used: $q$cur$q is a symbolic link (to $q$t$q), but it must be a real folder. $warn $tail"',
  '  fi',
  '  [ -d "$cur" ] || refuse "The working copy was not used: $q$cur$q is missing or is not a folder, but it must be a real folder. $warn $tail"',
  'done',
].join('\n');

/** The arguments of `WORKING_COPY_CHAIN_SCRIPT` for a session of a Project with this working directory. */
export const workingCopyChainArgs = (project: string, cwd: string): string[] => [projectDirOf(DATA_DIR, project), cwd];

/** The arguments of `PROTECTED_PATHS_SCRIPT` for a working copy: the working copy, then each protected path. */
export const protectedPathsScriptArgs = (cwd: string): string[] => [cwd, ...protectedPathArgs(cwd)];

/**
 * The variables of a session with a container runtime, the same on every backend (protocol 9): the sidecar is reached through the
 * bridge's unix socket, which the sandbox lets through (`containerRuntimeSandboxNetwork`). There is no `TESTCONTAINERS_HOST_OVERRIDE`
 * here: the shell cannot connect to the ports a child publishes without the port forward (`portForwardEnv`), so the variable would
 * promise what may not be there. Changing the list is a protocol change.
 */
export const containerRuntimeEnv = (): Record<string, string> => ({
  DOCKER_HOST: `unix://${CONTAINER_RUNTIME_SOCKET}`,
  TESTCONTAINERS_RYUK_DISABLED: 'true',
});

/**
 * What a runner adds to `containerRuntimeEnv` (protocol 9): the docker client's configuration directory, which the bridge writes
 * (`bridgeRunArgs` on Docker, the key the runner delivers on Kubernetes), with the runtime's proxy for containers and builds.
 * That directory is read-only, so image builds keep their state elsewhere (protocol 12).
 */
export const dockerClientConfigEnv = (): Record<string, string> => ({
  DOCKER_CONFIG: CONTAINER_RUNTIME_DOCKER_CONFIG,
  BUILDX_CONFIG: CONTAINER_RUNTIME_BUILDX_CONFIG,
});

/** Protocol 10: where the agent image keeps the `BASH_ENV` hook that starts the in-sandbox listener (apps/runner/agent-base/devailoop-ports.sh). */
export const PORTS_HOOK = '/usr/local/lib/devailoop-ports.sh';

/**
 * Protocol 10: what a session adds only when the bounded port forward is up (`portForwardCheck` passed, and the bridge carries the
 * ports: a forwarder of its own on Docker, the runtime pod's gate on Kubernetes). Without these the hook does nothing and
 * Testcontainers keeps its own host.
 */
export const portForwardEnv = (): Record<string, string> => ({
  DEVAILOOP_RUNTIME_PORTS: PORT_FORWARD_RANGE,
  TESTCONTAINERS_HOST_OVERRIDE: '127.0.0.1',
  BASH_ENV: PORTS_HOOK,
});

const [RANGE_FIRST, RANGE_LAST] = PORT_FORWARD_RANGE.split('-');

/**
 * Run in the sidecar: prints what dockerd's own network namespace has, as `range=<first> <last>`, and in rootless mode what the
 * sidecar's outer namespace reserves, as `reserved=<list>`. In rootless mode dockerd runs in RootlessKit's child namespace, entered
 * through its user namespace as the nosuid check does.
 */
export const PORT_RANGE_SCRIPT = [
  'pid=$(pgrep -x dockerd | head -n1)',
  '[ -n "$pid" ] || { echo "dockerd is not running" >&2; exit 1; }',
  'if [ "$1" = rootless ]; then ns="-U -n"; else ns="-n"; fi',
  'echo "range=$(nsenter -t "$pid" $ns cat /proc/sys/net/ipv4/ip_local_port_range | tr -s "[:space:]" " ")"',
  '[ "$1" = rootless ] && echo "reserved=$(cat /proc/sys/net/ipv4/ip_local_reserved_ports)"',
  'exit 0',
].join('\n');

/**
 * Whether dockerd's published-port range is the forward's, from the output of `PORT_RANGE_SCRIPT`: null when it is right, else what was
 * found, for the Run's activity. Only then does the runner start the forwarder.
 */
export function portForwardCheck(mode: ContainerRuntimeSettings['mode'], output: string): string | null {
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(output)?.[1]?.trim();
  const range = field('range')?.replace(/\s+/g, ' ');
  if (range !== `${RANGE_FIRST} ${RANGE_LAST}`)
    return `dockerd's port range is ${range ? range.replace(' ', '-') : 'unknown'}, not ${PORT_FORWARD_RANGE}`;
  if (mode === 'rootless') {
    const reserved = field('reserved');
    if (reserved !== PORT_FORWARD_RANGE)
      return `the sidecar reserves ${reserved || 'no ports'}, not ${PORT_FORWARD_RANGE}, so its own connections could take a published port`;
  }
  return null;
}

/** The first IPv4 address of `docker inspect`'s output for the sidecar on the container runtime's network; null when it is anything else. */
export const pinnedSidecarAddress = (output: string): string | null => {
  const address = output.trim();
  return /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(address) &&
    address.split('.').every((part) => Number(part) <= 255)
    ? address
    : null;
};

/**
 * The docker client's `config.json` for a session: the container runtime's egress proxy (the one on its own network, with no model endpoint) under `proxies`, which the client gives every
 * container it starts as its proxy variables. Dagger's engine is such a container, and pulls images itself; without them it has
 * no way out. Inside the sandbox the shell's own proxy variables name srt's local proxy, which no container can reach, so the
 * client needs the proxy's address on the runtime's network. Local addresses go direct, as in `pageReadingProxyEnv`.
 *
 * There is no `httpProxy`: the proxy serves HTTPS tunnels only and refuses a plain-HTTP request, so the variable could only
 * send one container's call to another (`http://web`) to a proxy that answers 405. Without it that call goes direct, and
 * plain HTTP to anything outside still fails, as the runtime's network has no route out. HTTPS between containers by name
 * still goes to the proxy: `noProxy` cannot say "any service name" (docs/container-runtime.md).
 */
export function dockerClientConfig(net: PageReadingNetwork): string {
  const env = pageReadingProxyEnv(net);
  return JSON.stringify({
    proxies: { default: { httpsProxy: env.HTTPS_PROXY, noProxy: env.NO_PROXY } },
  });
}

/** The bridge's start: write the docker client's configuration ($1) where the session reads it, then become socat. */
export const BRIDGE_SCRIPT = `mkdir ${CONTAINER_RUNTIME_DOCKER_CONFIG} && printf '%s' "$1" > ${CONTAINER_RUNTIME_DOCKER_CONFIG}/config.json && shift && exec socat "$@"`;

/** Stops the forwarder in the bridge (no `pkill` there) and removes its socket ($1); fails if a process could not be killed. */
export const STOP_FORWARDER_SCRIPT = [
  'rc=0',
  'for p in /proc/[0-9]*; do',
  '  [ "$(cat "$p/comm" 2>/dev/null)" = node ] && { kill "${p#/proc/}" || rc=1; }',
  'done',
  'rm -f "$1"',
  'exit $rc',
].join('\n');

/** The forwarder's Node runs with the heap of a relay of this size (protocol 10); its container's limit is `RELAY_MEMORY_MIB`. */
const BRIDGE_PORTS_HEAP_MIB = 128;

/** `BRIDGE_SCRIPT` with the port forwarder started first (its target is in `DEVAILOOP_PORTS_TARGET`); socat stays the container's main process. */
export const BRIDGE_PORTS_SCRIPT = BRIDGE_SCRIPT.replace(
  '&& exec socat',
  `&& { node ${relayNodeFlags(BRIDGE_PORTS_HEAP_MIB).join(' ')} /app/dist/port-forwarder.js & } && exec socat`,
);

/**
 * How long the bridge keeps a connection after one side has closed its half: a day, longer than any session. socat's own
 * default is half a second, and `docker exec` without `-i` closes its half at once: the bridge then cut off every exec whose
 * output took longer, which ended at once with no output and exit code 0. The sidecar closes its half when the exec ends, and
 * is removed with the session, which closes whatever is left.
 */
export const BRIDGE_HALF_CLOSE_SECONDS = 86_400;

/*
 * What bounds the bridge's memory (DAIL-3591), as the gate's and bridge's on Kubernetes (runner-shared's egress/runtime-gate.ts):
 * the kernel counts what is queued in its sockets against the container's limit, and kills there. So each TCP socket's buffers
 * are capped (socat's own options here, the addon in the forwarder) and the connections counted: socat takes
 * `RELAY_MAX_CONNECTIONS` at once, one process each, and the next one waits; the forwarder takes 128. `RELAY_MEMORY_MIB` holds
 * both, each connection stalled: at most 512 KiB of TCP buffers, the unix socket's and the process.
 */
/** The connections that may wait for socat to take them: its own default, 5, fails a burst of them. */
const BRIDGE_BACKLOG = 128;

/** The bridge's fixed target and listener: the agent cannot choose where the socket leads. */
export const bridgeSocatArgs = (target: string): string[] => [
  '-t',
  String(BRIDGE_HALF_CLOSE_SECONDS),
  `UNIX-LISTEN:${CONTAINER_RUNTIME_SOCKET},fork,mode=0666,max-children=${RELAY_MAX_CONNECTIONS},backlog=${BRIDGE_BACKLOG}`,
  `TCP:${target},rcvbuf=${RELAY_SOCKET_BUFFER_BYTES},sndbuf=${RELAY_SOCKET_BUFFER_BYTES}`,
];

/**
 * The `docker run` of the bridge (protocol 9): socat from the runner's own image, outside the sandbox, on the container runtime's network,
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
  /** Protocol 10: the sidecar's address on the container runtime's network (`pinnedSidecarAddress`); given only where the port forward is up. */
  forwardTarget?: string;
}): string[] {
  const memory = `${RELAY_MEMORY_MIB}m`;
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
    memory,
    '--memory-swap',
    memory,
    ...(input.forwardTarget ? ['--env', `DEVAILOOP_PORTS_TARGET=${input.forwardTarget}`] : []),
    // socat forks for each connection: compose, Dagger and parallel `exec`s hold several streams at once.
    '--pids-limit',
    '256',
    '--mount',
    `type=volume,source=${input.socketVolume},target=${CONTAINER_RUNTIME_SOCKET_DIR}`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    input.forwardTarget ? BRIDGE_PORTS_SCRIPT : BRIDGE_SCRIPT,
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

/** Labels of a Ticket's cache volume (DAIL-2251). Docker cannot change a volume's labels, so nothing in a session can rewrite them. */
export const CACHE_PROJECT_LABEL = 'devailoop.runtime-project';
export const CACHE_TICKET_LABEL = 'devailoop.runtime-ticket';
/** The identity of the working copy the cache was made for: its inode and birth time. */
export const CACHE_IDENTITY_LABEL = 'devailoop.runtime-working-copy';

/** The name of a Ticket's cache volume, the sidecar's data-root. The owner tag is 8 hex characters and a Ticket Number has one hyphen, so no two names collide. */
export const cacheVolumeName = (owner: string, ticket: string) =>
  `devailoop-runtime-${ownerTag(owner)}-${ticket.toLowerCase()}`;

/**
 * The Ticket Number of a working directory `/data/projects/<P>/working-copies/<P>-<n>` of this Project, or null: a chat, a
 * relevance check, or a branch merge's working copy, which is cloned anew for every merge, so that a cache of it would
 * never be used again.
 */
export function ticketOfWorkingDirectory(project: string, cwd: string): string | null {
  const prefix = `${projectDirOf(DATA_DIR, project)}/working-copies/`;
  if (!cwd.startsWith(prefix)) return null;
  const name = cwd.slice(prefix.length);
  return new RegExp(`^${project}-[1-9][0-9]*$`).test(name) ? name : null;
}

const PROJECT_CODE_PATTERN = /^[A-Z][A-Z0-9]*$/;

/**
 * Run in the helper of `workingCopiesHelperArgs` with a Project's directory at `$1`: prints, for each real folder of its
 * `working-copies` (`find -P` and `stat` never follow a link, and a session can rename or replace the entries), the path, the inode and
 * the birth time, each ended by a NUL, so that an entry's name cannot add a record of its own. The birth time comes from `stat`: the
 * `%B@` of `find` is always empty on Linux. Fails when there is no real `working-copies` folder.
 */
export const WORKING_COPIES_SCRIPT = [
  'd="$1/working-copies"',
  '[ -d "$d" ] && [ ! -L "$d" ] || { echo "the Project has no working-copies folder" >&2; exit 1; }',
  `find -P "$d" -mindepth 1 -maxdepth 1 -type d -exec stat --printf '%n\\0%i\\0%.9W\\0' {} +`,
].join('\n');

/** The `docker run` of the helper that lists a Project's working copies with their identity: no network, the Project's directory read-only. */
export function workingCopiesHelperArgs(input: {
  name: string;
  image: string;
  dataVolume: string;
  project: string;
  owner: string;
  instance?: string;
}): string[] {
  const dir = projectDirOf(DATA_DIR, input.project);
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
    '--read-only',
    '--memory',
    '64m',
    '--pids-limit',
    '32',
    ...labels(input.owner, input.instance, input.name),
    '--mount',
    `type=volume,source=${input.dataVolume},target=${dir},volume-subpath=projects/${input.project},volume-nocopy,readonly`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    WORKING_COPIES_SCRIPT,
    'sh',
    dir,
  ];
}

/**
 * A Project's working copies by Ticket Number, each with its identity (`<inode>:<birth time>`), or null when the birth time is not
 * reported (then the identity is unreadable: an inode alone is reused). Null for the whole listing when the helper fails: nothing is then
 * concluded from it.
 */
export function parseWorkingCopies(project: string, stdout: string): Map<string, string | null> | null {
  const parts = stdout.split('\0');
  if (parts.pop() !== '' || parts.length % 3 !== 0) return stdout === '' ? new Map() : null;
  const found = new Map<string, string | null>();
  const name = new RegExp(`^${project}-[1-9][0-9]*$`);
  for (let i = 0; i < parts.length; i += 3) {
    const [path, inode, birth] = [parts[i]!, parts[i + 1]!, parts[i + 2]!];
    // A name holds no slash, so what follows the last one is the whole name.
    const entry = path.slice(path.lastIndexOf('/') + 1);
    if (!name.test(entry)) continue;
    found.set(
      entry,
      /^[1-9][0-9]*$/.test(inode) && /^[1-9][0-9]*(\.[0-9]+)?$/.test(birth) ? `${inode}:${birth}` : null,
    );
  }
  return found;
}

/** Lists a Project's working copies (see `parseWorkingCopies`); null when it could not be done. */
async function listWorkingCopies(input: {
  docker: Docker;
  project: string;
  owner: string;
  dataVolume: string;
  instance?: string;
  helperImage: () => Promise<string | null>;
  name: string;
}): Promise<{ copies: Map<string, string | null> } | { why: string }> {
  if (!PROJECT_CODE_PATTERN.test(input.project)) return { why: 'the Project code is not one' };
  const image = await input.helperImage();
  if (!image) return { why: 'the runner could not find its own image to list the working copies with' };
  const run = await input.docker
    .exec(
      workingCopiesHelperArgs({
        name: input.name,
        image,
        dataVolume: input.dataVolume,
        project: input.project,
        owner: input.owner,
        instance: input.instance,
      }),
      { timeoutMs: 30_000 },
    )
    .catch((error: unknown) => ({
      code: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }));
  if (run.code !== 0)
    return { why: `the working copies could not be listed: ${firstLine(run.stderr) || `exit ${run.code}`}` };
  const copies = parseWorkingCopies(input.project, run.stdout);
  return copies ? { copies } : { why: 'the list of the working copies was not understood' };
}

/**
 * Removes the cache volumes of this owner that no Ticket can use any more (DAIL-2251): a Ticket's whose working copy is gone or is a
 * different one (a Ticket made again), and every cache of the earlier kind, shared by a whole Project, which a build Run of another Ticket
 * may have changed. `docker volume rm` runs without `--force`, so a volume a container uses is kept and the next call tries again. Nothing
 * is removed for a Project whose working copies cannot be listed. `skip` is what this runner holds. With `only`, just that Project's
 * Ticket caches (and the legacy ones) are looked at, using `known` for it when already listed. Returns the number removed.
 */
export async function pruneRuntimeCaches(input: {
  docker: Docker;
  log: (line: string) => void;
  owner: string;
  dataVolume: string;
  instance?: string;
  helperImage: () => Promise<string | null>;
  name: (kind: string) => string;
  skip: ReadonlySet<string>;
  only?: { project: string; copies: Map<string, string | null> };
}): Promise<number> {
  const { docker, log } = input;
  const listed = await docker.exec([
    'volume',
    'ls',
    '--quiet',
    '--filter',
    `label=${RUNTIME_VOLUME_LABEL}=cache`,
    '--filter',
    `label=${OWNER_LABEL}=${input.owner}`,
  ]);
  const names =
    listed.code === 0
      ? listed.stdout
          .split('\n')
          .map((n) => n.trim())
          .filter(Boolean)
      : [];
  if (names.length === 0) return 0;
  const inspected = await docker.exec([
    'volume',
    'inspect',
    '--format',
    `{{.Name}}\t{{index .Labels "${CACHE_PROJECT_LABEL}"}}\t{{index .Labels "${CACHE_TICKET_LABEL}"}}\t{{index .Labels "${CACHE_IDENTITY_LABEL}"}}`,
    ...names,
  ]);
  if (inspected.code !== 0) return 0;
  const listings = new Map<string, Map<string, string | null> | null>();
  if (input.only) listings.set(input.only.project, input.only.copies);
  let removed = 0;
  for (const line of inspected.stdout.split('\n')) {
    const [name, project = '', ticket = '', identity = ''] = line.trim().split('\t');
    if (!name || !names.includes(name) || input.skip.has(name)) continue;
    let why: string;
    if (project === '' || ticket === '') why = 'it is shared by a whole Project, which the Ticket caches replace';
    else {
      if (input.only && input.only.project !== project) continue;
      if (!PROJECT_CODE_PATTERN.test(project)) continue;
      if (!listings.has(project)) {
        const result = await listWorkingCopies({
          docker,
          project,
          owner: input.owner,
          dataVolume: input.dataVolume,
          instance: input.instance,
          helperImage: input.helperImage,
          name: input.name('list'),
        });
        listings.set(project, 'copies' in result ? result.copies : null);
        if (!('copies' in result)) log(`${project}: its image caches were not checked: ${result.why}`);
      }
      const copies = listings.get(project);
      if (!copies) continue;
      const current = copies.get(ticket);
      if (current === undefined) why = `the working copy of ${ticket} is gone`;
      else if (current === null || current !== identity) why = `${ticket} has a different working copy now`;
      else continue;
    }
    const gone = await docker.exec(['volume', 'rm', name]);
    if (gone.code === 0) {
      removed++;
      log(`${name}: the image cache was removed, ${why}`);
    }
  }
  return removed;
}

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

/** What the offline clear leaves in a cache volume's top level: the images and the build cache, and the storage drivers' layers. Everything else is state the daemon acts on at start. */
export const CACHE_KEEP = ['image', 'buildkit', 'overlay2', 'fuse-overlayfs', 'vfs', 'containerd'] as const;

/**
 * Run as root by `cacheClearHelperArgs`, with the cache volume at `$1`: removes what a dockerd acts on when it starts (the records of
 * containers and their restart policies, networks, volumes, plugins, swarm services) from a data-root, with no daemon running.
 * The volume is what an earlier Run's Agent could write, so it is read as hostile: it never changes into it or runs anything from
 * it, refuses a kept folder that is a link (a link would make `rm` or the next daemon follow it elsewhere), reads an id from a
 * regular file only, at most 80 bytes, and removes a container's layer only if the id is 64 hexadecimal characters. It fails when
 * anything but the kept entries is left, naming at most ten of them, each cut and without control characters.
 */
export const CLEAR_CACHE_SCRIPT = [
  'c="$1"',
  'fail() { printf "%s\\n" "$1" >&2; exit 1; }',
  'gone() { [ ! -e "$1" ] && [ ! -L "$1" ]; }',
  'plain() { gone "$1" || { [ ! -L "$1" ] && [ -d "$1" ]; }; }',
  'for k in ' + CACHE_KEEP.join(' ') + '; do plain "$c/$k" || fail "$k is not a plain folder"; done',
  'for d in "$c"/image/*; do',
  '  gone "$d" && continue',
  '  plain "$d" && [ -d "$d" ] && plain "$d/layerdb" && plain "$d/layerdb/mounts" || fail "image holds a link or a file where a folder belongs"',
  '  for m in "$d"/layerdb/mounts/*; do',
  '    [ -d "$m" ] && [ ! -L "$m" ] || continue',
  '    for f in mount-id init-id; do',
  '      [ -f "$m/$f" ] && [ ! -L "$m/$f" ] || continue',
  '      id=$(head -c 80 "$m/$f")',
  '      base="${id%-init}"',
  '      [ "${#base}" -eq 64 ] || continue',
  '      case "$base" in *[!0-9a-f]*) continue;; esac',
  '      for s in overlay2 fuse-overlayfs vfs vfs/dir; do rm -rf "$c/$s/$base" "$c/$s/$base-init"; done',
  '    done',
  '  done',
  '  rm -rf "$d/layerdb/mounts" || fail "the records of the containers layers could not be removed"',
  'done',
  'rest() {',
  '  for e in "$c"/* "$c"/.[!.]* "$c"/..?*; do',
  '    gone "$e" && continue',
  '    n="${e##*/}"',
  '    case "$n" in ' + CACHE_KEEP.join('|') + ') continue;; esac',
  '    "$@"',
  '  done',
  '}',
  'remove() { rm -rf "$e" || fail "something in the cache could not be removed"; }',
  'rest remove',
  'show() { printf "%s\\n" "$n" | head -n 1 | cut -c1-60 | tr -d "[:cntrl:]"; }',
  'left=$(rest show | head -n 10 | tr "\\n" " ")',
  '[ -z "$left" ] || fail "left in the cache: $left"',
  'for d in "$c"/image/*; do gone "$d/layerdb/mounts" || fail "the records of the containers layers are still there"; done',
].join('\n');

/** How long the offline clear may take: a planted tree of many files must not hold a session for ever. */
export const CLEAR_CACHE_TIMEOUT_MS = 120_000;

/**
 * The `docker run` of the helper that clears a cache volume with no daemon on it (`CLEAR_CACHE_SCRIPT`): as root with only the two
 * capabilities to remove files of other uids (the data-root holds sub-uid files), no network, a read-only root, and the volume at
 * `/cache`. Run before a sidecar starts on the volume, and after it is removed.
 */
export function cacheClearHelperArgs(input: {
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
    '--read-only',
    '--user',
    '0',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'DAC_OVERRIDE',
    '--cap-add',
    'FOWNER',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '128m',
    '--pids-limit',
    '32',
    '--mount',
    `type=volume,source=${input.volume},target=/cache,volume-nocopy`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    CLEAR_CACHE_SCRIPT,
    'sh',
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
 * The least a rootless dockerd starts with, measured in real Docker (row 1 of the spike in docs/agent-containers-internals.md): RootlessKit maps the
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
 * Protocol 10: the sidecar's published-port range. Privileged, dockerd shares the sidecar's namespace, so the range is a sysctl on it.
 * Rootless, dockerd runs in RootlessKit's child namespace, which a sysctl on the sidecar does not reach (`ROOTLESS_PRELUDE` sets it
 * there); the outer namespace, where the outbound connections are made and RootlessKit listens, reserves the range instead.
 * Reserving it in privileged mode would leave dockerd no source ports at all.
 */
const portRangeOptions = (mode: ContainerRuntimeSettings['mode']): string[] =>
  mode === 'rootless'
    ? ['--sysctl', `net.ipv4.ip_local_reserved_ports=${PORT_FORWARD_RANGE}`]
    : ['--sysctl', `net.ipv4.ip_local_port_range=${RANGE_FIRST} ${RANGE_LAST}`];

/**
 * The rootless sidecar's entrypoint: puts a `dockerd` wrapper first on the `PATH`, then runs the image's own entrypoint, which has
 * RootlessKit start `dockerd` by that name. So the wrapper runs in RootlessKit's child network namespace, sets the port range there
 * and becomes the real `dockerd`, which it finds by taking itself off the `PATH`. It must start it by that name, not by its full path:
 * `pgrep -x dockerd` (below, and in `PORT_RANGE_SCRIPT`) looks for it. The wrapper has the daemon's name because the image offers no
 * setting for its path. It depends on the image's internals; `portForwardCheck` reads the range back, so a drift only turns the
 * forward off.
 */
export const ROOTLESS_PRELUDE = [
  'd="${TMPDIR:-/tmp}/devailoop-bin"',
  '[ -d "$d" ] || mkdir "$d"',
  `printf '#!/bin/sh\\necho "${RANGE_FIRST} ${RANGE_LAST}" > /proc/sys/net/ipv4/ip_local_port_range || echo "dockerd: the port range was not set" >&2\\nPATH="$(echo "$PATH" | sed "s#%s:##")"\\nexec dockerd "$@"\\n' "$d" > "$d/dockerd"`,
  'chmod +x "$d/dockerd"',
  'export PATH="$d:$PATH"',
  'exec dockerd-entrypoint.sh "$@"',
].join('\n');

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
    ...portRangeOptions(settings.mode),
    ...(rootless ? ['--entrypoint', 'sh'] : []),
    settings.image,
    ...(rootless ? ['-c', ROOTLESS_PRELUDE, 'sh'] : []),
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

/**
 * The `docker run` of the helper that checks a working directory's chain (`WORKING_COPY_CHAIN_SCRIPT`): the runner's own image,
 * no network, the Project's directory (and nothing else of the volume) mounted read-only, so that it sees the real folders.
 */
export function workingCopyChainHelperArgs(input: {
  name: string;
  image: string;
  dataVolume: string;
  project: string;
  cwd: string;
  owner: string;
  instance?: string;
}): string[] {
  const dir = projectDirOf(DATA_DIR, input.project);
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
    '--read-only',
    '--memory',
    '64m',
    '--pids-limit',
    '32',
    ...labels(input.owner, input.instance, input.name),
    '--mount',
    `type=volume,source=${input.dataVolume},target=${dir},volume-subpath=projects/${input.project},volume-nocopy,readonly`,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    WORKING_COPY_CHAIN_SCRIPT,
    'sh',
    ...workingCopyChainArgs(input.project, input.cwd),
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
 * the session goes without. Docker makes a front on the container runtime's network; another backend plugs in here.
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
  /** Why the Docker Hub mirror is not used by this session although the runner has one; absent when it is used or there is none. */
  mirrorUnavailable?: string;
  /** Protocol 10: why the bounded port forward is off for this session although a runtime is; absent when it is up. */
  portForwardUnavailable?: string;
  release(): Promise<void>;
}

/**
 * Where a session's sidecar keeps its images (DAIL-2191). Only a build Run, a session that may write the working copy, has
 * its Ticket's cache (DAIL-2251: one per Ticket, never shared with another Ticket's build Run); a code review, the Test step's checks and the integration-branch merge checks start from an empty image store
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
   * Checks, in a helper of the runner's own image that sees the Project's real directory, that the working directory and every
   * folder above it (down from the Project's directory) is a real folder. Null when it is, else why not: a link, a missing folder,
   * or a check that could not be run (which refuses too). For any container that mounts the working directory as a mount of its own.
   */
  async function checkWorkingDirectory(input: { project: string; cwd: string }): Promise<string | null> {
    const image = await deps.helperImage();
    if (!image) return 'The working copy was not used: the runner could not find its own image to check it with.';
    const run = await docker
      .exec(
        workingCopyChainHelperArgs({
          name: deps.name('chain'),
          image,
          dataVolume: deps.dataVolume,
          project: input.project,
          cwd: input.cwd,
          owner: deps.owner,
          instance: deps.instance(),
        }),
        { timeoutMs: 30_000 },
      )
      .catch((error: unknown) => ({
        code: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      }));
    if (run.code === 0) return null;
    return run.code === CHAIN_REFUSED_EXIT
      ? firstLine(run.stderr)
      : `The working copy was not used: it could not be checked (${firstLine(run.stderr) || `exit ${run.code}`}).`;
  }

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
  }): Promise<{ prepared: PreparedRuntime } | { problem: string; refusal?: ContainerRuntimeRefusal }> {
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
    // A build Run's cache is its Ticket's, the Ticket of the working directory the runner has checked and mounts (DAIL-2251).
    const ticket = ticketOfWorkingDirectory(spec.project, spec.cwd);
    let cacheVolume = ticket
      ? cacheVolumeName(deps.owner, ticket)
      : `devailoop-runtime-${ownerTag(deps.owner)}-${spec.project.toLowerCase()}`;
    let scratch = input.dataRoot === 'scratch';
    /** Why a build Run has no cache of its Ticket, for the log. */
    let scratchWhy = input.dataRoot === 'scratch' ? 'a review or command' : undefined;
    let identity = '';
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
    /**
     * Clears a Project's cache volume with no daemon on it, so that nothing the daemon would start at its own start survives
     * (a `--restart always` child, a plugin, a swarm service). Null when it is cleared, else why not; the volume is then not used.
     * Not run while a container uses the volume (another runner's session): a clear under a live daemon would corrupt it.
     */
    const clearCacheOffline = async (volume: string): Promise<{ why: string; helperFailed?: true } | null> => {
      const using = await docker
        .exec(['ps', '--all', '--quiet', '--filter', `volume=${volume}`])
        .catch(() => undefined);
      if (!using || using.code !== 0)
        return {
          why: `it could not be checked whether a container uses it: ${firstLine(using?.stderr ?? '') || 'no answer'}`,
        };
      if (using.stdout.trim() !== '') return { why: 'a container of another session still uses it' };
      const image = await deps.helperImage();
      if (!image) return { why: 'the runner could not find its own image to clear it with' };
      const helper = deps.name('clear');
      const cleared = await docker
        .exec(cacheClearHelperArgs({ name: helper, image, volume, owner: deps.owner, instance: deps.instance() }), {
          timeoutMs: CLEAR_CACHE_TIMEOUT_MS,
        })
        .catch((error: unknown) => ({
          code: 1,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        }));
      if (cleared.code === 0) return null;
      // A helper that timed out is still running: it must not go on removing files under a sidecar started after it.
      await docker.exec(['rm', '--force', helper]).catch(() => undefined);
      // Only here is the volume known to be free and its content to blame: `prepare` may drop it.
      return {
        helperFailed: true,
        why: `the clear failed (exit ${cleared.code}): ${
          firstLine(cleared.stderr)
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .slice(0, 300) || 'no output'
        }`,
      };
    };
    const release = async () => {
      if (removed) return;
      removed = true;
      // The sidecar's children go from its data-root (the cache keeps images and build cache only), then the sidecar itself.
      if (madeContainer) await clearChildren(name);
      if (madeBridge) await docker.exec(['rm', '--force', '--volumes', bridgeName]).catch(() => undefined);
      if (madeContainer) await docker.exec(['rm', '--force', '--volumes', name]).catch(() => undefined);
      // The daemon is gone, so the cache can be cleared offline now, whether or not the clear through the daemon worked. Only logged
      // when it fails: the next session clears again before its sidecar starts, and that clear is the one that counts.
      if (madeContainer && !scratch) {
        const reason = await clearCacheOffline(cacheVolume);
        if (reason !== null)
          log(`${name}: the image cache ${cacheVolume} was not cleared after the session: ${reason.why}`);
      }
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

    if (!scratch) {
      // The cache is bound to the working copy itself: its inode and birth time. A Ticket made again, or a Ticket Number that comes
      // back, has another, so it never inherits a cache. A session that cannot be sure of it gets an empty cache.
      if (!ticket) {
        scratch = true;
        scratchWhy = "the working directory is not a Ticket's working copy";
      } else {
        const listing = await listWorkingCopies({
          docker,
          project: spec.project,
          owner: deps.owner,
          dataVolume: deps.dataVolume,
          instance,
          helperImage: deps.helperImage,
          name: deps.name('list'),
        });
        if ('why' in listing) {
          scratch = true;
          scratchWhy = listing.why;
        } else {
          const found = listing.copies.get(ticket);
          if (!found) {
            scratch = true;
            scratchWhy =
              found === undefined
                ? `the working copy of ${ticket} was not found`
                : `the working copy of ${ticket} reports no birth time, so it cannot be told from another one`;
          } else {
            identity = found;
            await pruneRuntimeCaches({
              docker,
              log,
              owner: deps.owner,
              dataVolume: deps.dataVolume,
              instance,
              helperImage: deps.helperImage,
              name: deps.name,
              skip: held,
              only: { project: spec.project, copies: listing.copies },
            }).catch(() => undefined);
          }
        }
      }
      if (scratch) log(`${name}: no image cache of ${ticket ?? spec.project} is used: ${scratchWhy}`);
    }

    // A scratch volume is named after the sidecar's own random name, so no session ever mounts another's.
    if (scratch || held.has(cacheVolume)) {
      scratch = true;
      scratchWhy ??= 'the cache is in use';
      cacheVolume = `${cacheVolume}-scratch-${name.slice(-12)}`;
    } else held.add(cacheVolume);
    const volumeLabels = () => [
      '--label',
      `${OWNER_LABEL}=${deps.owner}`,
      '--label',
      `${RUNTIME_VOLUME_LABEL}=${scratch ? 'scratch' : 'cache'}`,
      ...(scratch
        ? []
        : [
            '--label',
            `${CACHE_PROJECT_LABEL}=${spec.project}`,
            '--label',
            `${CACHE_TICKET_LABEL}=${ticket}`,
            '--label',
            `${CACHE_IDENTITY_LABEL}=${identity}`,
          ]),
    ];
    let volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
    madeVolume = true;
    if (!scratch && volume.code === 0) {
      // `volume create` of a name that exists changes nothing, labels included: the volume must say it is of this working copy.
      const said = await docker.exec([
        'volume',
        'inspect',
        '--format',
        `{{index .Labels "${CACHE_IDENTITY_LABEL}"}}`,
        cacheVolume,
      ]);
      if (said.code !== 0 || said.stdout.trim() !== identity) {
        const dropped = said.code === 0 ? await docker.exec(['volume', 'rm', cacheVolume]) : said;
        if (dropped.code === 0) {
          log(
            `${name}: the image cache ${cacheVolume} was of another working copy, so it was removed and starts again empty`,
          );
          volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
        } else {
          // Never used as it is.
          log(
            `${name}: the image cache ${cacheVolume} is not used, this session starts with an empty one: it is of another working copy and could not be removed: ${firstLine(dropped.stderr)}`,
          );
          held.delete(cacheVolume);
          scratch = true;
          scratchWhy = 'the cache of another working copy could not be removed';
          cacheVolume = `${cacheVolume}-scratch-${name.slice(-12)}`;
          volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
        }
      }
    }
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
      if (dropped) volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
    }
    if (volume.code !== 0) return fail(firstLine(volume.stderr) || 'docker volume create failed');
    if (input.isStopped()) return fail('the session was stopped');

    // What a daemon starts by itself (restart policies) is removed from the cache before any sidecar starts on it: an Agent of an
    // earlier build Run may have planted it, and made the clear at the end of its Run fail. A cache that cannot be cleared is not used.
    if (!scratch) {
      let notCleared = await clearCacheOffline(cacheVolume);
      // The helper itself failed on a volume nothing uses: something in it (a file where a folder belongs, a link) defeats the clear,
      // and would do so for every later session. Drop the volume, as a volume over the cap is, and start a fresh cache. Docker's local
      // driver removes a volume without following the links inside it. In the other cases the volume is not touched.
      if (notCleared?.helperFailed) {
        const dropped = await docker.exec(['volume', 'rm', cacheVolume]);
        if (dropped.code === 0) {
          log(`${name}: the image cache ${cacheVolume} was dropped, so that it starts again empty: ${notCleared.why}`);
          volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
          if (volume.code !== 0) return fail(firstLine(volume.stderr) || 'docker volume create failed');
          notCleared = null;
        } else notCleared = { why: `${notCleared.why}; it could not be dropped: ${firstLine(dropped.stderr)}` };
      }
      if (notCleared !== null) {
        log(
          `${name}: the image cache ${cacheVolume} is not used, this session starts with an empty one: ${notCleared.why}`,
        );
        held.delete(cacheVolume);
        scratch = true;
        scratchWhy = 'the cache could not be cleared';
        cacheVolume = `${cacheVolume}-scratch-${name.slice(-12)}`;
        volume = await docker.exec(['volume', 'create', ...volumeLabels(), cacheVolume]);
        if (volume.code !== 0) return fail(firstLine(volume.stderr) || 'docker volume create failed');
      }
      if (input.isStopped()) return fail('the session was stopped');
    }

    // The sidecar mounts the working directory as a subPath of its own, which follows a link to anything on the volume: so every
    // folder down to it is checked first, for a code review too, and a refusal ends the session (it does not go on without a runtime).
    if (settings.mode === 'rootless') {
      const bad = await checkWorkingDirectory({ project: spec.project, cwd: spec.cwd });
      if (bad) {
        await release();
        return { problem: bad };
      }
      if (input.isStopped()) return fail('the session was stopped');
    }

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

    // The session's front of the mirror. Never a reason to refuse the session: without it, pulls go through the container runtime's proxy.
    let mirrored = false;
    let mirrorUnavailable: string | undefined;
    if (settings.mirror) {
      const attached = await mirrorForSession({
        settings: settings.mirror,
        session: name,
        net,
        isStopped: input.isStopped,
      }).catch((error: unknown) => ({ unavailable: error instanceof Error ? error.message : String(error) }));
      if ('unavailable' in attached) {
        mirrorUnavailable = attached.unavailable;
        log(
          `${name}: the Docker Hub mirror is not used, pulls go through the container runtime's proxy: ${attached.unavailable}`,
        );
      } else {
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

    // The port forward, only if dockerd really has the range: else no forwarder is started at all (fail closed), and the Run is told why.
    let forwardTarget: string | undefined;
    let portForwardUnavailable: string | undefined;
    const ranged = await docker.exec(['exec', name, 'sh', '-c', PORT_RANGE_SCRIPT, 'sh', settings.mode]);
    const wrongRange =
      ranged.code === 0
        ? portForwardCheck(settings.mode, ranged.stdout)
        : `dockerd's port range could not be read (${firstLine(ranged.stderr) || 'no output'})`;
    if (wrongRange === null) {
      const inspected = await docker.exec([
        'inspect',
        '--format',
        `{{(index .NetworkSettings.Networks ${JSON.stringify(net.network)}).IPAddress}}`,
        name,
      ]);
      forwardTarget = (inspected.code === 0 ? pinnedSidecarAddress(inspected.stdout) : null) ?? undefined;
      if (!forwardTarget)
        portForwardUnavailable = "the sidecar's address on the container runtime's network could not be read";
    } else portForwardUnavailable = wrongRange;
    if (portForwardUnavailable) log(`${name}: the port forward is off: ${portForwardUnavailable}`);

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
        ...(forwardTarget ? { forwardTarget } : {}),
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
    if (forwardTarget) {
      let forwarding = false;
      for (let waited = 0; waited < 5_000 && !forwarding; waited += 500) {
        forwarding = (await docker.exec(['exec', bridgeName, 'test', '-S', PORT_FORWARD_SOCKET])).code === 0;
        if (!forwarding) await sleep(500);
      }
      if (!forwarding) {
        // A forwarder that is late must not start listening after the session was told there is none.
        // The image has no pkill (no procps): walk /proc. Only the forwarder is a node process in the bridge.
        const stopped = await docker
          .exec(['exec', bridgeName, 'sh', '-c', STOP_FORWARDER_SCRIPT, 'sh', PORT_FORWARD_SOCKET])
          .catch(() => ({ code: 1, stdout: '', stderr: '' }));
        if (stopped.code !== 0)
          return fail(`the late port forwarder could not be stopped: ${firstLine(stopped.stderr) || 'kill failed'}`);
        forwardTarget = undefined;
        portForwardUnavailable = 'the forwarder did not make its socket in time';
        log(`${name}: the port forward is off: ${portForwardUnavailable}`);
      }
    }

    log(
      `${name}: container runtime (${settings.mode}, API ${version}) for ${spec.project} on ${net.network}, ${scratch ? `scratch (${scratchWhy})` : `cache of ${ticket}`} volume ${cacheVolume}`,
    );
    return {
      prepared: {
        env: { ...containerRuntimeEnv(), ...dockerClientConfigEnv(), ...(forwardTarget ? portForwardEnv() : {}) },
        socketVolume,
        ...(forwardTarget || !portForwardUnavailable ? {} : { portForwardUnavailable }),
        ...(mirrorUnavailable === undefined ? {} : { mirrorUnavailable }),
        release,
      },
    };
  }

  /** Removes the caches no Ticket can use (see `pruneRuntimeCaches`), for every Project: at the runner's start. */
  const pruneCaches = () =>
    pruneRuntimeCaches({
      docker,
      log,
      owner: deps.owner,
      dataVolume: deps.dataVolume,
      instance: deps.instance(),
      helperImage: deps.helperImage,
      name: deps.name,
      skip: held,
    });

  return { prepare, checkWorkingDirectory, pruneCaches };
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
