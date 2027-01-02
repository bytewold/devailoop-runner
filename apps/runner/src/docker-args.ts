import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOME_DIR,
  PROJECTS_DIR,
  TICKET_HOMES_DIR,
  TRANSFER_DIR,
  WORKING_COPIES_DIR,
  agentHomeOf,
  homeDenyWrite,
  claudeConfigOf,
  projectDirOf,
  transcriptFolderOf,
  URL_CHECK_SCRIPT,
  GUARD_CHECK_SCRIPT,
  CLAUDE_GUARD_CHECK_SCRIPT,
  GUARD_OPEN_EXIT,
} from '@devailoop/runner-shared';
import { DEFAULT_NPM_REGISTRY, mirrorSettings, type BaseSources } from './mirrors';
import { type EngineProfile, profileOf } from './engines';
import {
  CHAT_DIR,
  DATA_DIR,
  allowedEnv,
  commandListsProblem,
  cwdProblem,
  localLlmCheckProblem,
  urlCheckProblem,
  type SessionTranscripts,
} from './request-checks';

export { DATA_DIR, allowedEnv, commandListsProblem, cwdProblem, localLlmCheckProblem, urlCheckProblem };
import { CONTAINER_RUNTIME_SOCKET_DIR, OLLAMA_PS_MARKER, containerRuntimeSandboxNetwork } from './protocol';

/** Every container the runner starts carries this label, so leftovers can be found and removed. */
export const SESSION_LABEL = 'devailoop.session';

/**
 * Everything the runner builds or starts carries this label, naming the runner's data volume, so
 * runners of different Organisations sharing one Docker host each clean up only their own.
 */
export const OWNER_LABEL = 'devailoop.owner';

/**
 * Names the DevAILoop instance (its database) the worker serving this runner belongs to, so that
 * instances sharing one Docker host can tell one another's containers and images apart.
 */
export const INSTANCE_LABEL = 'devailoop.instance';

/** The `--label` options naming the instance, none until the worker has told the runner which it is. */
const instanceLabel = (instance: string | undefined) => (instance ? ['--label', `${INSTANCE_LABEL}=${instance}`] : []);

/**
 * Claude Code's TMPDIR in every Agent container, so the sandbox's own proxy sockets live here and
 * not in /tmp, which a display needs writable. The sandbox never lets commands write here. It is
 * fixed by the runner, so the worker cannot send or change it; the Agent's image must create it.
 */
export const SANDBOX_TMPDIR = '/var/lib/devailoop-sandbox';

/**
 * What a container may take from the host, and the system-call filter it runs under. Set by the
 * runner's own environment when it starts (see `agentContainerSettings`), never by a request, so
 * the worker cannot widen it.
 */
export interface AgentContainerSettings extends BaseSources {
  /** Memory, and with it swap, in Docker's size format (`3g`). A process that passes it is killed. */
  memory: string;
  /** The same for the Environment builder: 8g, unless `DEVAILOOP_AGENT_MEMORY` is set, which it then follows. */
  buildMemory: string;
  /** How many processes and threads a container may have. */
  pids: number;
  /** The container's weight against others when CPUs are contended; nothing is slowed on an idle machine. */
  cpuShares: number;
  /** A hard cap in CPUs (`2`, `1.5`), none unless asked for. */
  cpus?: string;
  /** `devailoop`: the profile shipped with the runner. `unconfined`: no filter, the documented fallback. */
  seccomp: 'devailoop' | 'unconfined';
  /**
   * The AppArmor profile, on hosts that have AppArmor (Ubuntu). `unconfined` by default: Docker's own,
   * docker-default, refuses every mount, so bubblewrap cannot make its mount namespace under it.
   * Ignored by Docker where there is no AppArmor.
   */
  apparmor: string;
  /** The BuildKit image the Environment builder's container runs, pulled when the builder is first made. */
  buildkitImage: string;
}

/**
 * What `docker buildx create` runs in the builder's container, unless DEVAILOOP_BUILDKIT_IMAGE says otherwise: the
 * BuildKit that the runner image's `buildctl` comes from (apps/runner/Dockerfile, BUILDKIT_VERSION; a test keeps them equal).
 */
export const DEFAULT_BUILDKIT_IMAGE =
  'moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c';

export const DEFAULT_CONTAINER_SETTINGS: AgentContainerSettings = {
  memory: '3g',
  buildMemory: '8g',
  pids: 4096,
  cpuShares: 512,
  seccomp: 'devailoop',
  apparmor: 'unconfined',
  buildkitImage: DEFAULT_BUILDKIT_IMAGE,
  npmRegistry: DEFAULT_NPM_REGISTRY,
};

/** The seccomp profile shipped with the runner: Docker's default plus the calls bubblewrap needs. */
export const SECCOMP_PROFILE = fileURLToPath(new URL('../seccomp/agent.json', import.meta.url));

/** The `docker run` options of the runner's system-call filter and AppArmor profile, for what makes namespaces of its own. */
export const profileOptions = (limits: Pick<AgentContainerSettings, 'seccomp' | 'apparmor'>): string[] => [
  '--security-opt',
  `seccomp=${limits.seccomp === 'unconfined' ? 'unconfined' : SECCOMP_PROFILE}`,
  '--security-opt',
  `apparmor=${limits.apparmor}`,
];

/** Reads the container settings from the runner's environment, or says which variable is wrong. */
export function agentContainerSettings(
  env: Record<string, string | undefined>,
): { settings: AgentContainerSettings } | { problem: string } {
  const value = (name: string) => env[name]?.trim() || undefined;
  const settings: AgentContainerSettings = { ...DEFAULT_CONTAINER_SETTINGS };
  const memory = value('DEVAILOOP_AGENT_MEMORY');
  if (memory !== undefined) {
    if (!/^[1-9][0-9]*[bkmg]$/i.test(memory))
      return { problem: `DEVAILOOP_AGENT_MEMORY is "${memory}". It must be a size such as 8g or 512m.` };
    settings.memory = memory.toLowerCase();
    settings.buildMemory = settings.memory;
  }
  const pids = value('DEVAILOOP_AGENT_PIDS');
  if (pids !== undefined) {
    if (!/^[0-9]+$/.test(pids) || Number(pids) < 64)
      return { problem: `DEVAILOOP_AGENT_PIDS is "${pids}". It must be a whole number of at least 64.` };
    settings.pids = Number(pids);
  }
  const cpus = value('DEVAILOOP_AGENT_CPUS');
  if (cpus !== undefined) {
    if (!/^[0-9]+(\.[0-9]+)?$/.test(cpus) || Number(cpus) <= 0)
      return { problem: `DEVAILOOP_AGENT_CPUS is "${cpus}". It must be a number of CPUs above 0, such as 2 or 1.5.` };
    settings.cpus = cpus;
  }
  const seccomp = value('DEVAILOOP_AGENT_SECCOMP');
  if (seccomp !== undefined) {
    if (seccomp !== 'devailoop' && seccomp !== 'unconfined')
      return { problem: `DEVAILOOP_AGENT_SECCOMP is "${seccomp}". It must be devailoop or unconfined.` };
    settings.seccomp = seccomp;
  }
  const apparmor = value('DEVAILOOP_AGENT_APPARMOR');
  if (apparmor !== undefined) {
    if (apparmor.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(apparmor))
      return {
        problem: `DEVAILOOP_AGENT_APPARMOR is "${apparmor}". It must be unconfined or the name of an AppArmor profile loaded on the host.`,
      };
    settings.apparmor = apparmor;
  }
  const buildkit = value('DEVAILOOP_BUILDKIT_IMAGE');
  if (buildkit !== undefined) {
    if (buildkit.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(buildkit))
      return {
        problem: `DEVAILOOP_BUILDKIT_IMAGE is "${buildkit}". It must be an image name such as ${DEFAULT_BUILDKIT_IMAGE}.`,
      };
    settings.buildkitImage = buildkit;
  }
  const mirrors = mirrorSettings(value);
  if ('problem' in mirrors) return mirrors;
  Object.assign(settings, mirrors.sources);
  return { settings };
}

/** The user of the Agent's image (`useradd --uid 1001 agent`); given by number, as the image's own user names are not trusted. */
export const AGENT_UID = 1001;

/** What every Agent container is started with, whatever the image says. */
function fixedOptions(
  owner: string,
  instance?: string,
  limits: AgentContainerSettings = DEFAULT_CONTAINER_SETTINGS,
): string[] {
  return [
    // The Agent runs as an ordinary user, never root, even if the image's last USER is root. By number:
    // Docker resolves a name in the image's own /etc/passwd, which an Environment can rewrite to uid 0.
    '--user',
    `${AGENT_UID}:${AGENT_UID}`,
    // The Agent's sandbox has to create namespaces, which Docker's default system-call filter forbids:
    // the runner's profile is that filter with the calls bubblewrap needs added. The Agent runs as an
    // ordinary user, so it needs none of Docker's default capabilities, and gets no new privileges.
    // The sandbox also makes its own mounts, which Docker's AppArmor profile refuses (see `apparmor`).
    ...profileOptions(limits),
    // And mounts a fresh /proc for its own process namespace, which the kernel refuses inside a user
    // namespace while Docker's masks cover parts of the container's /proc (/proc/kcore, /proc/acpi...).
    // Unmasked, those are still closed to the Agent: it is an ordinary user with no capabilities.
    '--security-opt',
    'systempaths=unconfined',
    '--security-opt',
    'no-new-privileges',
    '--cap-drop',
    'ALL',
    // What a container may take from the host. Memory and swap are the same, so a runaway build is
    // stopped at the limit and does not swap the machine to a crawl.
    '--memory',
    limits.memory,
    '--memory-swap',
    limits.memory,
    '--pids-limit',
    String(limits.pids),
    '--cpu-shares',
    String(limits.cpuShares),
    ...(limits.cpus ? ['--cpus', limits.cpus] : []),
    // Nothing of the host or the worker is mounted here: not the GitHub App's key, not the socket.
    // A session gets only its own parts of the data volume, from sessionDataOptions.
    // A fixed value and no secret, so it is given on the command line.
    '--env',
    `TMPDIR=${SANDBOX_TMPDIR}`,
    // Reaches the machine Docker runs on, where a Local LLM may be listening.
    '--add-host',
    'host.docker.internal:host-gateway',
    '--init',
    '--label',
    `${SESSION_LABEL}=1`,
    '--label',
    `${OWNER_LABEL}=${owner}`,
    ...instanceLabel(instance),
  ];
}

/** The Project's Agent home as a part of the data volume, which every session of the Project mounts read-write. */
export const homePartOf = (project: string): string => `${PROJECTS_DIR}/${project}/${HOME_DIR}`;

/** A Ticket's own Agent home as a part of the data volume. */
export const ticketHomePartOf = (project: string, ticket: string): string =>
  `${PROJECTS_DIR}/${project}/${TICKET_HOMES_DIR}/${ticket}`;

/**
 * What a session sees of its Project's directory (DAIL-2764), as paths below the data directory, parent before child: the
 * Agent home read-write, `transfer` (what the worker leaves for the session to read) and `working-copies` read-only, and the
 * session's own working copy over `working-copies` (read-write, or read-only for a review). A mount point cannot be renamed, and
 * `working-copies` allows no other change, so no session container can rename, remove or replace an entry of it (a link put in
 * its place would be followed by a later subPath mount of the working copy). Nothing else of the Project's directory is
 * mounted: not `staging`, where the worker makes a new working copy. Pnpm's store is in the home, a mount of its own apart from
 * the working copy, which under `srt` (it binds the two separately) it always was, so installs copy and nothing is lost.
 * `cwd` must be a Ticket's working copy or a folder in it; any other place in the Project's directory is refused, never given
 * the Project's directory whole. Null for a `cwd` outside the Project's directory.
 *
 * With `ticketHome` (protocol 13) the home is the working copy's Ticket's own (`source`), mounted where the Project's home
 * is (`path`): HOME, the sandbox's rules and what tools wrote down about their home (pnpm's store path) stay valid, and no
 * other Ticket's session can change what this one finds there.
 */
export function projectParts(
  project: string,
  cwd: string,
  readOnly: boolean,
  ticketHome = false,
): { path: string; source?: string; readOnly: boolean; empty?: true }[] | null {
  const dir = projectDirOf(DATA_DIR, project);
  if (cwd !== dir && !cwd.startsWith(`${dir}/`)) return null;
  const rel = cwd.slice(dir.length + 1).split('/');
  if (rel[0] !== WORKING_COPIES_DIR || !rel[1] || rel.some((part) => part === '' || part === '.' || part === '..'))
    throw new Error(
      `The working directory ${cwd} is not in a Ticket's working copy of ${project}, so it is not mounted.`,
    );
  const below = (path: string) => `${PROJECTS_DIR}/${project}/${path}`;
  return [
    {
      path: homePartOf(project),
      ...(ticketHome ? { source: ticketHomePartOf(project, rel[1]) } : {}),
      readOnly: false,
    },
    { path: below(TRANSFER_DIR), readOnly: true },
    // An empty directory, never the volume's `working-copies`: the session sees no other Ticket's working copy (DAIL-2776).
    { path: below(WORKING_COPIES_DIR), readOnly: true, empty: true },
    { path: below(`${WORKING_COPIES_DIR}/${rel[1]}`), readOnly },
  ];
}

/** The size limit of the temporary Claude Code directory of a container; a session leaves a few kilobytes in it. */
export const CLAUDE_DIR_SCRATCH_SIZE = '256m';

/**
 * What a container gets of its Project's Claude Code directory, as paths below the data directory. `whole` is the Project's
 * directory, with every Ticket's transcripts: only for a session in a working copy whose request says nothing of them, from a
 * worker older than protocol 14. Every other container gets an empty temporary directory in its place, and in that one
 * `folder`, the transcripts of its working directory, when it asked for its own.
 */
export function claudeDirParts(input: {
  configDir: string;
  project: string;
  cwd: string;
  transcripts: SessionTranscripts | undefined;
  /** Whether `cwd` is in a working copy of the Project's (`projectParts`). */
  inWorkingCopy: boolean;
}): { dir: string; whole: boolean; folder?: string } {
  const dir = `${input.configDir}/${input.project}`;
  if (input.transcripts === 'own') {
    // Never the Project's directory where the session's own transcripts were asked for.
    if (!input.inWorkingCopy)
      throw new Error(`A session's own transcripts need a Ticket's working copy, not ${input.cwd}.`);
    return { dir, whole: false, folder: transcriptFolderOf(dir, input.cwd) };
  }
  return { dir, whole: input.transcripts === undefined && input.inWorkingCopy };
}

/**
 * What a session sees of the data volume: an empty, read-only tmpfs over all of it, and on it
 * only its part of the Project's own Claude Code directory (`claudeDirParts`: the transcripts of its own working copy, which
 * the sandbox closes to the Agent's commands) and the Project's own parts (`projectParts`). Its sandbox lets the session write
 * only in the home and its own working copy. No other Project's transcripts, home or working copy, no other Ticket's
 * transcripts, no mirror, nothing else. Each is at the same path as in the worker (session resume depends on stable paths),
 * but for a Ticket's own home (`ticketHome`), stored in `homes/<Ticket Number>` and mounted where the Project's is. HOME and
 * CLAUDE_CONFIG_DIR are set to the Project's own here, so the worker cannot choose others. With `readOnly` (a code review) the working copy is read-only, as a second layer under
 * the sandbox's own `denyWrite`; the home stays writable.
 */
function sessionDataOptions(
  dataVolume: string,
  project: string,
  cwd: string,
  profile: EngineProfile = profileOf(),
  readOnly = false,
  ticketHome = false,
  // No default: a session's absent `transcripts` is not the same as `none`.
  transcripts: SessionTranscripts | undefined,
): string[] {
  const part = (path: string, ro = false, source = path) => [
    '--mount',
    `type=volume,source=${dataVolume},target=${DATA_DIR}/${path},volume-subpath=${source},volume-nocopy${ro ? ',readonly' : ''}`,
  ];
  const parts = cwd === CHAT_DIR ? null : projectParts(project, cwd, readOnly, ticketHome);
  // Never the Project's home where the Ticket's own was asked for.
  if (ticketHome && !parts) throw new Error(`A Ticket's own home needs its working copy, not ${cwd}.`);
  const claude = claudeDirParts({
    configDir: profile.configDir,
    project,
    cwd,
    transcripts,
    inWorkingCopy: parts !== null,
  });
  return [
    '--mount',
    `type=tmpfs,target=${DATA_DIR},tmpfs-size=1m,tmpfs-mode=0555`,
    ...(claude.whole
      ? part(claude.dir)
      : [
          // Writable to the Agent's user, which Claude Code runs as: it keeps its own settings and state there.
          '--mount',
          `type=tmpfs,target=${DATA_DIR}/${claude.dir},tmpfs-size=${CLAUDE_DIR_SCRATCH_SIZE},tmpfs-mode=1777`,
          ...(claude.folder ? part(claude.folder) : []),
        ]),
    // A chat or a relevance check has no working copy of the Project's, but HOME is its home: that, and no more of the Project's directory.
    ...(parts ? [] : part(homePartOf(project))),
    // A chat without a working copy gets an empty read-only directory of its own, never the volume's, which every Project shares.
    ...(cwd === CHAT_DIR
      ? ['--mount', `type=tmpfs,target=${CHAT_DIR},tmpfs-size=1m,tmpfs-mode=0555,readonly`]
      : parts
        ? parts.flatMap((p) =>
            p.empty
              ? ['--mount', `type=tmpfs,target=${DATA_DIR}/${p.path},tmpfs-size=1m,tmpfs-mode=0555,readonly`]
              : part(p.path, p.readOnly, p.source),
          )
        : part(cwd.slice(DATA_DIR.length + 1), readOnly)),
    '--env',
    `HOME=${agentHomeOf(DATA_DIR, project)}`,
    '--env',
    `${profile.configEnvVar}=${posix.join(DATA_DIR, profile.configDir, project)}`,
  ];
}

/** The oldest Docker Engine the runner works with: mounting part of a volume (`volume-subpath`) came in 26. */
export const MIN_DOCKER_MAJOR_VERSION = 26;

/** Why the runner cannot work with this Docker Engine, given its version, or null. */
export function dockerVersionProblem(version: string): string | null {
  const major = Number(/^(\d+)\./.exec(version.trim())?.[1]);
  if (Number.isInteger(major) && major >= MIN_DOCKER_MAJOR_VERSION) return null;
  return `Docker Engine ${version.trim() || '(unknown)'} is too old: the runner needs ${MIN_DOCKER_MAJOR_VERSION} or newer, to give each Project its own Agent home. Update Docker (Docker Desktop 4.29 or newer).`;
}

/**
 * Variables that the `docker` client itself reads, so that giving it their values in its environment would redirect the
 * client, not only the container (`DOCKER_HOST=tcp://container-runtime:2375` made `docker run` look the sidecar's name up on
 * the host; `DOCKER_CONFIG` would take the runner's own configuration away). They are given on the command line instead; none
 * is a secret. `realDocker.spawn` leaves them out of the client's environment.
 */
export const DOCKER_CLIENT_ENV = ['DOCKER_HOST', 'DOCKER_CONFIG', 'BUILDX_CONFIG'];

/** `--env` for each variable of a session, by name so values stay off the command line, except those the docker client reads. */
export const envOptions = (env: Record<string, string>): string[] =>
  Object.keys(env).flatMap((name) => ['--env', DOCKER_CLIENT_ENV.includes(name) ? `${name}=${env[name]}` : name]);

/** The mount of the container runtime's socket directory: read-only, so that nothing in the session can write or replace the socket. */
export const runtimeSocketOptions = (volume: string | undefined): string[] =>
  volume ? ['--mount', `type=volume,source=${volume},target=${CONTAINER_RUNTIME_SOCKET_DIR},readonly`] : [];

/**
 * The `docker run` for one session: The engine's program in the Agent's image, talking over stdio. The
 * environment is passed by name, so its values come from the docker command's own environment and stay off the
 * command line, except the variables the docker client reads itself (`DOCKER_CLIENT_ENV`, no secrets), which
 * `envOptions` gives with their values.
 */
export function sessionRunArgs(input: {
  limits?: AgentContainerSettings;
  name: string;
  project: string;
  image: string;
  dataVolume: string;
  instance?: string;
  cwd: string;
  env: Record<string, string>;
  args: string[];
  /** The engine's profile, resolved by the caller; Claude Code when absent. */
  profile?: EngineProfile;
  /** The working directory is mounted read-only (a code review). */
  readOnly?: boolean;
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
  /** A page-reading session: the network it runs on, whose only other member is its egress proxy. */
  pageReading?: PageReadingNetwork;
  /** A container runtime's bridge socket (protocol 9): its volume, mounted read-only. */
  runtimeSocket?: string;
  /** What the session asked for of its transcripts (protocol 14); absent from an older worker. */
  transcripts?: SessionTranscripts;
}): string[] {
  return [
    'run',
    '-i',
    '--name',
    input.name,
    ...fixedOptions(input.dataVolume, input.instance, input.limits),
    ...(input.pageReading ? pageReadingNetworkOptions(input.pageReading) : []),
    ...sessionDataOptions(
      input.dataVolume,
      input.project,
      input.cwd,
      input.profile,
      input.readOnly,
      input.ticketHome,
      input.transcripts,
    ),
    ...runtimeSocketOptions(input.runtimeSocket),
    '--workdir',
    input.cwd,
    ...envOptions(input.env),
    // Explicit, so that the image's ENTRYPOINT cannot wrap the session.
    '--entrypoint',
    (input.profile ?? profileOf()).program,
    input.image,
    ...input.args,
  ];
}

/**
 * What a `command` request is run with: the settings file for `srt` (Claude Code's sandbox as a
 * program) arrives as $1 and the script as $2, so neither is ever part of the shell text.
 * `srt` gives the script `TMPDIR=/tmp/claude` and lets it write there, but only if the directory exists, and does not make it:
 * without it, anything that needs a temporary file fails. It is in the container's own /tmp.
 */
export const COMMAND_WRAPPER =
  'mkdir -p /tmp/claude; f="$(mktemp)" && printf "%s" "$1" > "$f" && exec srt --settings "$f" bash -c "$2"';

/** The `srt` settings for a command: the same inputs as a session's sandbox gets. */
export function commandSandboxSettings(input: {
  project: string;
  cwd: string;
  allowedDomains: string[];
  denyRead: string[];
  /** Paths that may not be changed inside what is writable, besides the home's protected paths every request gets. */
  denyWrite?: string[];
  /** Only for `engine-exec`: nothing may be changed. */
  readOnly?: boolean;
  /** The command has a container runtime (protocol 9): its bridge's socket is let through. */
  containerRuntime?: boolean;
}): string {
  // A working directory denied whole (a code review's) is not offered as writable, as without the runner:
  // offered and then denied, `srt` makes its placeholders for absent files (`.bashrc`) inside the read-only
  // bind of it, which bubblewrap cannot create, so no command starts.
  const cwdDenied = (input.denyWrite ?? []).includes(input.cwd);
  return srtSettings(
    input.allowedDomains,
    {
      denyRead: [claudeConfigOf(DATA_DIR, input.project), ...input.denyRead],
      allowWrite: input.readOnly
        ? []
        : [agentHomeOf(DATA_DIR, input.project), ...(cwdDenied || input.cwd === CHAT_DIR ? [] : [input.cwd])],
      // Every request gets the home's protected paths, so that it does not depend on the worker, git included.
      // The working copy's are the worker's to send (`denyWrite`) for the Test command: a repository may track
      // them, and git must be able to change them. Nothing where nothing is writable.
      denyWrite: [
        ...new Set([
          ...(input.denyWrite ?? []),
          ...(input.readOnly ? [] : homeDenyWrite(agentHomeOf(DATA_DIR, input.project))),
        ]),
      ],
      // Only for `engine-exec` (`readOnly` is set): the worker hides the whole data directory, and
      // `srt` puts an empty directory over it, so what the session may read is given back, read-only ones too.
      // The worker's own `allowRead` is never used.
      ...(input.readOnly === undefined ? {} : { allowRead: [agentHomeOf(DATA_DIR, input.project), input.cwd] }),
    },
    input.containerRuntime ? containerRuntimeSandboxNetwork() : undefined,
  );
}

/**
 * The one place that shapes `srt` settings, for a command and for the sandbox check. A restricted network starts
 * srt's proxy (socat), and no `allowAllUnixSockets` has it run `apply-seccomp`: what a session's commands go through.
 */
function srtSettings(
  allowedDomains: string[],
  filesystem: { denyRead: string[]; allowWrite: string[]; denyWrite: string[]; allowRead?: string[] },
  unixSockets?: { allowAllUnixSockets: boolean; allowUnixSockets: string[] },
): string {
  return JSON.stringify({ network: { allowedDomains, deniedDomains: [], ...unixSockets }, filesystem });
}

/** The settings of the test of a URL: a command's network rules, and no path it may write. */
export const urlCheckSettings = (allowedDomains: string[]): string =>
  srtSettings(allowedDomains, { denyRead: [], allowWrite: [], denyWrite: [] });

/**
 * The `docker run` for a Project's command (its Test command, or a git command): `srt` runs the script in the
 * Project's image with a session's mounts and sandbox settings, and no variable of the worker's,
 * so no credential. Nothing is read from stdin.
 */
export function commandRunArgs(input: {
  limits?: AgentContainerSettings;
  name: string;
  project: string;
  image: string;
  dataVolume: string;
  instance?: string;
  cwd: string;
  script: string;
  allowedDomains: string[];
  denyRead: string[];
  /** Paths the command may not change besides the home's protected ones (the Test command's working copy entries). */
  denyWrite?: string[];
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
  /** A command behind the egress proxy (protocol 8): the network it runs on, and the variables that name the proxy and the sidecar (by name only). */
  pageReading?: PageReadingNetwork;
  env?: Record<string, string>;
  /** The container runtime's bridge socket (protocol 9): its volume, mounted read-only, and the sandbox lets the socket through. */
  runtimeSocket?: string;
}): string[] {
  const settings = commandSandboxSettings({ ...input, containerRuntime: input.runtimeSocket !== undefined });
  return [
    'run',
    '--name',
    input.name,
    ...fixedOptions(input.dataVolume, input.instance, input.limits),
    ...(input.pageReading ? pageReadingNetworkOptions(input.pageReading) : []),
    ...envOptions(input.env ?? {}),
    ...sessionDataOptions(input.dataVolume, input.project, input.cwd, undefined, false, input.ticketHome, 'none'),
    ...runtimeSocketOptions(input.runtimeSocket),
    '--workdir',
    input.cwd,
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    COMMAND_WRAPPER,
    'sh',
    settings,
    input.script,
  ];
}

/**
 * The `docker run` for a session's container of the new engine: the mounts and options of a command's
 * container, kept alive for `engine-exec` to run commands in. No variable of the worker's, and
 * no stdin; `docker exec` brings each command and its sandbox settings.
 */
export function engineContainerRunArgs(input: {
  limits?: AgentContainerSettings;
  name: string;
  project: string;
  image: string;
  dataVolume: string;
  instance?: string;
  cwd: string;
  readOnly: boolean;
  /** The home is the working copy's Ticket's own (protocol 13). */
  ticketHome?: boolean;
}): string[] {
  return [
    'run',
    '--name',
    input.name,
    ...fixedOptions(input.dataVolume, input.instance, input.limits),
    ...sessionDataOptions(
      input.dataVolume,
      input.project,
      input.cwd,
      undefined,
      input.readOnly,
      input.ticketHome,
      'none',
    ),
    '--workdir',
    input.cwd,
    '--entrypoint',
    'sleep',
    input.image,
    'infinity',
  ];
}

/**
 * What `engine-exec` runs in the container: `setsid` makes the command's own session and process group, whose
 * leader writes its pid to $3 (so that the group can be killed without the container) and then runs `srt`.
 * The settings file is made for this command and removed with it. The settings arrive as $1, the script as $2.
 */
export const EXEC_WRAPPER =
  'exec setsid -w sh -c \'echo $$ > "$3" && f="$(mktemp)" && printf "%s" "$1" > "$f" && srt --settings "$f" bash -c "$2"; code=$?; rm -f "$f" "$3"; exit $code\' sh "$1" "$2" "$3"';

/** Where a command's group leader writes its pid, in the directory the Agent's image creates for the sandbox. */
export const execPidFile = (id: string) => `${SANDBOX_TMPDIR}/exec-${id}.pid`;

/** The `docker exec` of one command in a session container, with `srt` settings made afresh for it. */
export function engineExecArgs(input: {
  name: string;
  project: string;
  cwd: string;
  script: string;
  allowedDomains: string[];
  denyRead: string[];
  denyWrite: string[];
  readOnly: boolean;
  pidFile: string;
}): string[] {
  return [
    'exec',
    '--workdir',
    input.cwd,
    input.name,
    'sh',
    '-c',
    EXEC_WRAPPER,
    'sh',
    commandSandboxSettings(input),
    input.script,
    input.pidFile,
  ];
}

/**
 * The `docker exec` that kills the process group of the command that wrote its pid to `pidFile`. No `--`: the
 * `kill` of dash (the image's /bin/sh) does not accept it, and fails with "Illegal number".
 */
export function engineExecKillArgs(name: string, pidFile: string): string[] {
  return ['exec', name, 'sh', '-c', 'kill -KILL "-$(cat "$1")" 2>/dev/null; rm -f "$1"', 'sh', pidFile];
}

/** The sandbox check's exit code when Claude Code's own sandbox could not be checked. */
export const CLAUDE_UNCHECKED_EXIT = 10;

/**
 * The same commands the worker's own check runs, in the Agent's image, and then a real command through `srt`, as a
 * session runs it, that cannot reach a closed path or a blocked host (the check's script arrives as $1). `srt`'s `apply-seccomp` makes a nested user namespace, which some
 * hosts refuse although the plain `bwrap` above passes. What `srt` said, cut to 4000 bytes, goes to stderr.
 */
export const SANDBOX_CHECK_SCRIPT = [
  `[ "$(id -u)" = ${AGENT_UID} ] || { echo "the Agent's container does not run as uid ${AGENT_UID}" >&2; exit 7; }`,
  '[ ! -w /proc/sys/kernel/core_pattern ] || { echo "/proc/sys/kernel/core_pattern is writable to the Agent" >&2; exit 8; }',
  'socat -V >/dev/null 2>&1 || { echo "socat, which the sandbox needs, is not usable" >&2; exit 3; }',
  'bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-net --unshare-pid true || exit 4',
  `test -d ${SANDBOX_TMPDIR} && test -w ${SANDBOX_TMPDIR} || { echo "the Agent's image must create ${SANDBOX_TMPDIR}, owned by agent; build it on devailoop-agent-base" >&2; exit 5; }`,
  `said="$(node -e "$1" 2>&1)" || { code=$?; printf "%s\\n" "$said" | head -c 4000 >&2; [ "$code" = ${GUARD_OPEN_EXIT} ] || code=6; exit "$code"; }`,
  // Claude Code's own sandbox, which `srt`'s passing does not prove, against a stand-in model in this container.
  `said="$(node -e "$2" /tmp claude 2>&1)" || { code=$?; printf "%s\\n" "$said" | head -c 4000 >&2; [ "$code" = ${GUARD_OPEN_EXIT} ] || code=${CLAUDE_UNCHECKED_EXIT}; exit "$code"; }`,
].join('\n');

/** Every Environment image the runner builds carries this label, naming its Project's id. */
export const ENVIRONMENT_LABEL = 'devailoop.environment';

/** The name `devailoop-agent-base` has inside a build: the Dockerfile's `FROM` finds it as a named context. */
export const BASE_CONTEXT_NAME = 'devailoop-agent-base';

/**
 * The `docker buildx build` for a Project's Environment, run in the runner's own builder (see
 * builder.ts) so its container's limits apply. The Dockerfile comes on stdin and the build
 * context is an empty directory (`contextDir`), so it cannot read a file of the host's; nothing it
 * says can add a secret, a mount of the host's or a privilege, because none is offered here.
 * `--load` puts the image in Docker's image store, where sessions find it. The builder's container
 * cannot see Docker's images, so devailoop-agent-base is given as a named context from an OCI
 * layout (`base`).
 *
 * The context must not be `-`, however much shorter that is: buildx then reads stdin that begins
 * like a tar header as an archive, and builds the Dockerfile inside it, which nothing has checked
 * (environmentProblem read the outer text). Such a header can be plain text. With `--file -`,
 * stdin is always the Dockerfile itself.
 */
export function buildImageArgs(input: {
  builder: string;
  base: { dir: string; digest: string };
  tag: string;
  projectId: number;
  owner: string;
  instance?: string;
  contextDir: string;
}): string[] {
  return [
    'buildx',
    'build',
    '--builder',
    input.builder,
    '--load',
    '--progress=plain',
    '--build-context',
    `${BASE_CONTEXT_NAME}=oci-layout://${input.base.dir}@${input.base.digest}`,
    '--label',
    `${ENVIRONMENT_LABEL}=${input.projectId}`,
    '--label',
    `${OWNER_LABEL}=${input.owner}`,
    ...instanceLabel(input.instance),
    '--tag',
    input.tag,
    '--file',
    '-',
    input.contextDir,
  ];
}

/** The sandbox check needs nothing of the data volume, so it gets none of it. */
export function sandboxCheckArgs(input: {
  name: string;
  image: string;
  owner: string;
  instance?: string;
  limits?: AgentContainerSettings;
}): string[] {
  return [
    'run',
    '--rm',
    '--name',
    input.name,
    ...fixedOptions(input.owner, input.instance, input.limits),
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    SANDBOX_CHECK_SCRIPT,
    'sh',
    GUARD_CHECK_SCRIPT,
    CLAUDE_GUARD_CHECK_SCRIPT,
  ];
}

/**
 * Sends one tiny Messages API request. Its stdout is the response body, then a line with the HTTP
 * status; a failure to get any response ends it with curl's exit code and message on stderr. After a
 * 2xx it adds the marker line and the body of Ollama's `/api/ps` (which says the loaded model's
 * context window), if there is one. The URL and the body are arguments, never part of the script.
 */
export const LOCAL_LLM_CHECK_SCRIPT =
  'out=$(curl -sS --connect-timeout 10 --max-time 180 -H "content-type: application/json" -H "x-api-key: local-llm" ' +
  '-H "anthropic-version: 2023-06-01" -d "$2" -w "\\n%{http_code}" "$1/v1/messages") || exit $?; ' +
  'printf "%s\\n" "$out"; ' +
  `case "$(printf "%s" "$out" | tail -n 1)" in 2??) echo '${OLLAMA_PS_MARKER}'; curl -s --connect-timeout 5 --max-time 10 "$1/api/ps" 2>/dev/null || true;; esac`;

/** The `docker run` that asks a Local LLM for one token, from a container set up as a session's is. */
export function localLlmCheckArgs(input: {
  limits?: AgentContainerSettings;
  name: string;
  image: string;
  owner: string;
  instance?: string;
  host: string;
  port: number;
  model: string;
}): string[] {
  const bare = input.host.replace(/^\[|\]$/g, '');
  const url = `http://${bare.includes(':') ? `[${bare}]` : bare}:${input.port}`;
  const body = JSON.stringify({ model: input.model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] });
  return [
    'run',
    '--rm',
    '--name',
    input.name,
    ...fixedOptions(input.owner, input.instance, input.limits),
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    LOCAL_LLM_CHECK_SCRIPT,
    'sh',
    url,
    body,
  ];
}

/** The `docker run` that requests a URL as a session's command would: its network, the Agent's image and `srt`, and nothing of the data volume. */
export function urlCheckArgs(input: {
  limits?: AgentContainerSettings;
  name: string;
  image: string;
  owner: string;
  instance?: string;
  url: string;
  allowedDomains: string[];
}): string[] {
  return [
    'run',
    '--rm',
    '--name',
    input.name,
    ...fixedOptions(input.owner, input.instance, input.limits),
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    URL_CHECK_SCRIPT,
    'sh',
    urlCheckSettings(input.allowedDomains),
    input.url,
  ];
}

/** The port the egress proxy listens on, on the internal network. */
export const EGRESS_PROXY_PORT = 3128;

/** Marks the Docker network of a page-reading session, which the runner removes with the session and sweeps when it starts. */
export const EGRESS_NETWORK_LABEL = 'devailoop.egress-network';

/** What a page-reading session's container, and its self-test, are given of the network: one place, so the test sees what the session does. */
export interface PageReadingNetwork {
  /** The internal Docker network; the proxy is its only other member. */
  network: string;
  /** The proxy's address on it, `host:port`. */
  proxy: string;
}

/** The container options that put a container on the session's network. */
export const pageReadingNetworkOptions = (net: PageReadingNetwork): string[] => ['--network', net.network];

/** The proxy variables of a page-reading session's container: its one way out. Local addresses are not sent through it. */
export function pageReadingProxyEnv(net: PageReadingNetwork): Record<string, string> {
  const url = `http://${net.proxy}`;
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };
}

const egressLabels = (owner: string, instance: string | undefined, session: string) => [
  '--label',
  `${OWNER_LABEL}=${owner}`,
  '--label',
  `${EGRESS_NETWORK_LABEL}=${session}`,
  ...instanceLabel(instance),
];

/** `docker network create` for a session's internal network: no route out, so the proxy is the only way. */
export function egressNetworkCreateArgs(input: { name: string; owner: string; instance?: string }): string[] {
  return ['network', 'create', '--internal', ...egressLabels(input.owner, input.instance, input.name), input.name];
}

/**
 * The memory of an egress proxy's container. It holds what the kernel may queue in the proxy's sockets, which counts against the
 * limit (`MAX_TUNNELS` in runner-shared's egress/proxy.ts has the figures), beside Node. Both proxies hold the same sockets, so
 * they get the same memory; a container runtime's, which relays image pulls, also has the larger heap (`egressNodeFlags`): Node's
 * buffers are not counted against its heap limit and are freed only when the collector runs, so its resident size follows the
 * throughput, not the heap.
 */
export const EGRESS_MEMORY_MIB = 512;
export const EGRESS_RUNTIME_MEMORY_MIB = 512;
/** The memory of a self-test's container, which relays nothing. */
export const EGRESS_PROBE_MEMORY_MIB = 128;

/**
 * The Node flags that keep a relay's resident size well under its container's memory: a heap of a quarter of it and a
 * small young generation (the default one alone can grow to 48 MiB), so that the collector also frees the buffers of the
 * streams passing through. The program's own memory stays small: it only pipes bytes.
 */
export const relayNodeFlags = (memoryMib: number): string[] => [
  `--max-old-space-size=${Math.floor(memoryMib / 4)}`,
  '--max-semi-space-size=1',
];

/** The Node flags of an egress proxy. A session's own keeps the heap of a 128 MiB relay: it is its sockets that need the rest. */
export const egressNodeFlags = (containerRuntime: boolean): string[] =>
  relayNodeFlags(containerRuntime ? EGRESS_RUNTIME_MEMORY_MIB : 128);

/** What a container of the runner's own image needs to run a program of it, as nobody and with nothing: shared by the proxy and the probe. */
const egressContainerOptions = (input: {
  name: string;
  network: string;
  owner: string;
  instance?: string;
  memoryMib?: number;
}): string[] => [
  '--name',
  input.name,
  '--network',
  input.network,
  '--user',
  'node',
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--memory',
  `${input.memoryMib ?? EGRESS_PROBE_MEMORY_MIB}m`,
  '--memory-swap',
  `${input.memoryMib ?? EGRESS_PROBE_MEMORY_MIB}m`,
  // Node's own threads and its resolver's pool are about 15; a connection is a socket, not a thread.
  '--pids-limit',
  '64',
  '--label',
  `${SESSION_LABEL}=1`,
  ...egressLabels(input.owner, input.instance, input.network),
];

/**
 * The `docker run` of a session's egress proxy, from the runner's own image (named by id): attached, so its log lines
 * are its output. It is on the internal network alone and listens only there (`auto`); the runner connects it to the
 * way out afterwards. The settings are passed by name (see `egressProxyEnv`). `host.docker.internal` is for a Local LLM.
 */
export function egressProxyRunArgs(input: {
  name: string;
  network: string;
  image: string;
  owner: string;
  instance?: string;
  /** The proxy is the container runtime's: it gets the memory of one that relays image pulls. */
  containerRuntime?: boolean;
  /** Whether `host.docker.internal` resolves in it (for a Local LLM); off for a proxy that has no model endpoint. Default on. */
  hostGateway?: boolean;
}): string[] {
  const memoryMib = input.containerRuntime ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB;
  return [
    'run',
    ...egressContainerOptions({ ...input, memoryMib }),
    ...(input.hostGateway === false ? [] : ['--add-host', 'host.docker.internal:host-gateway']),
    ...Object.keys(egressProxyEnv({ session: '', sites: [], model: undefined })).flatMap((name) => ['--env', name]),
    '--entrypoint',
    'node',
    input.image,
    ...egressNodeFlags(input.containerRuntime ?? false),
    '/app/dist/egress-proxy.js',
  ];
}

const modelSetting = (model: { host: string; port: number } | undefined) =>
  model ? `${model.host}:${model.port}` : '';

/**
 * The proxy's settings: session, site list and model endpoint (empty when there is none). The model is a required argument,
 * so that the proxy of a container runtime's network, which must have none, is never given one by default.
 */
export const egressProxyEnv = (input: {
  session: string;
  sites: string[];
  model: { host: string; port: number } | undefined;
}): Record<string, string> => ({
  DEVAILOOP_EGRESS_SESSION: input.session,
  DEVAILOOP_EGRESS_SITES: JSON.stringify(input.sites),
  DEVAILOOP_EGRESS_MODEL: modelSetting(input.model),
  DEVAILOOP_EGRESS_LISTEN: `auto:${EGRESS_PROXY_PORT}`,
});

/** The `docker run` of the self-test: the runner's image on the session's network, built with the session's own network options. */
export function egressProbeRunArgs(input: {
  name: string;
  net: PageReadingNetwork;
  image: string;
  owner: string;
  instance?: string;
  model?: { host: string; port: number };
  /** Direct addresses (`host:port`) that must not be reachable from the container. */
  forbidden?: string[];
  /** Targets the proxy must refuse a tunnel to: `DEVAILOOP_EGRESS_REFUSED` is set by the runner only, it is not an operator setting. */
  refused?: { host: string; port: number }[];
}): string[] {
  const options = egressContainerOptions({ ...input, network: input.net.network });
  // The network is the session's own options, not a copy of them.
  const at = options.indexOf('--network');
  options.splice(at, 2, ...pageReadingNetworkOptions(input.net));
  return [
    'run',
    '--rm',
    ...options,
    '--env',
    `DEVAILOOP_EGRESS_PROXY=${input.net.proxy}`,
    '--env',
    `DEVAILOOP_EGRESS_MODEL=${modelSetting(input.model)}`,
    ...(input.forbidden?.length ? ['--env', `DEVAILOOP_EGRESS_FORBIDDEN=${input.forbidden.join(',')}`] : []),
    ...(input.refused?.length
      ? ['--env', `DEVAILOOP_EGRESS_REFUSED=${input.refused.map(modelSetting).join(',')}`]
      : []),
    '--entrypoint',
    'node',
    input.image,
    '/app/dist/egress-probe.js',
  ];
}
