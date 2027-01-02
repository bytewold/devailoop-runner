import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_BASE_IMAGE,
  ENVIRONMENT_BUILD_TIME_LIMIT_MS,
  createLogger,
  environmentImageTag,
  environmentRepository,
  projectDirOf,
  type UrlCheckOutcome,
  readUrlCheckOutput,
} from '@devailoop/runner-shared';
import {
  AGENT_BASE_CONTEXT,
  RECIPE_LABEL,
  agentBaseBuildArgs,
  agentBaseDockerfile,
  mirrorReport,
  agentBaseRecipe,
  candidateBaseTag,
  type EnsureBaseImageInput,
} from './agent-base';
import { registryTrust, withCaFolder } from './mirrors';
import {
  type BuildContext,
  type CommandSpec,
  type ContainerBackend,
  type EngineContainer,
  type EngineContainerSpec,
  type EngineExecSpec,
  type Leftovers,
  type RunEvents,
  type RunningContainer,
  type SessionSpec,
  isCommandSpec,
} from './backend';
import {
  baseBuilderName,
  projectBuilderName,
  removeBuildersOfGoneProjects,
  removeLeftoverBuilders,
  stopBuilder,
  builderOomKills,
  builderRanOutOfMemory,
  ensureBuilder,
  exportBase,
} from './builder';
import type { Docker } from './docker-cli';
import {
  type AgentContainerSettings,
  DEFAULT_CONTAINER_SETTINGS,
  DATA_DIR,
  ENVIRONMENT_LABEL,
  INSTANCE_LABEL,
  SESSION_LABEL,
  buildImageArgs,
  commandRunArgs,
  engineContainerRunArgs,
  engineExecArgs,
  engineExecKillArgs,
  execPidFile,
  localLlmCheckArgs,
  urlCheckArgs,
  sandboxCheckArgs,
  sessionRunArgs,
} from './docker-args';
import {
  baseImageId,
  isOwnedBy,
  otherInstances,
  ownersOf,
  pruneEnvironmentImages,
  removeLeftoverBaseCandidates,
  removeLeftoverCandidates,
} from './images';
import {
  type BuildImageReply,
  type EnsureBaseImageReply,
  type LocalLlmCheckReply,
  type SandboxCheckReply,
  type ScreenshotReply,
} from './protocol';
import { localLlmReply, sandboxCheckReply } from './check-replies';
import {
  MEMORY_EVENTS_COMMAND,
  MEMORY_USE_COMMAND,
  commandRanOutOfMemory,
  machineRanOutOfMemory,
  oomCount,
  oomKillCount,
  parseMemoryUse,
} from './out-of-memory';
import { containerRuntimeSettings, createContainerRuntime, removeLeftoverRuntimeVolumes } from './container-runtime';
import { removeLeftoverMirror } from './mirror';
import { createPageReadingRunner, pageReadingLimit, removeLeftoverEgressNetworks } from './page-reading';
import {
  MAX_SCREENSHOT_OUTPUT_BYTES,
  screenshotImageOf,
  screenshotInput,
  screenshotResults,
  screenshotRunArgs,
  screenshotRunLimitMs,
  splitScreenshotImage,
  verifyScreenshotImage,
  ownerOfRunnerImage,
} from './screenshot';
import { type SelfUpdateDeps, createSelfUpdater } from './self-update';
import { createRunnerServer } from './server';
import type { Server } from 'node:net';

export { baseBuilderName, projectBuilderName } from './builder';
export { type Docker, realDocker } from './docker-cli';

export interface DockerBackendOptions {
  docker: Docker;
  /** The image the Agent's sessions run in when their Project has no Environment image. */
  image: string;
  /** The Docker volume holding the worker's data, of which each session's container gets only its own parts. */
  dataVolume: string;
  /** What each container may take from the host, and its system-call filter. The defaults when not given. */
  limits?: AgentContainerSettings;
  log?: (line: string) => void;
  /** How long a build may take. */
  buildTimeLimitMs?: number;
  /** Exports the base image for a build; replaced in tests, which have no Docker to export from. */
  exportBase?: typeof exportBase;
  /** The folder holding the files agent-base copies; replaced in tests. */
  agentBaseDir?: string;
  /** The runner's environment, which names the screenshot image (`screenshotImageOf`); the process's own when not given. */
  env?: Record<string, string | undefined>;
  /** Checks the signature of the screenshot image before it is pulled: the digest it is on, or why it is not good. Not checked when absent. */
  verifyImage?: (image: string) => Promise<{ digest: string } | { problem: string }>;
  /** The runner's own container id, to read the owner of its image from (where the screenshot image is published). */
  self?: string;
  /** How long the screenshot container may run; worked out from the number of variants when not given. Replaced in tests. */
  screenshotLimitMs?: number;
  /** The image the egress proxy and its self-test run in: the runner's own, found through `self`, unless this (or DEVAILOOP_EGRESS_PROXY_IMAGE) names one. */
  egressProxyImage?: string;
  /** The most page-reading sessions at once; DEVAILOOP_PAGE_READING_SESSIONS, else 8. */
  pageReadingSessions?: number;
}

export interface RunnerOptions extends DockerBackendOptions {
  /** What the runner needs to update itself (protocol 4); without it, updates are off. */
  selfUpdate?: Pick<SelfUpdateDeps, 'env' | 'self' | 'cosign' | 'trustedRoot'>;
  /** See `RunnerServerOptions.requestFrameTimeoutMs`. */
  requestFrameTimeoutMs?: number;
}

/** The runner on Docker: the server with a Docker backend, and a self-updater that recreates its Compose service. */
export function createRunner(options: RunnerOptions): Server {
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const { selfUpdate } = options;
  return createRunnerServer({
    requestFrameTimeoutMs: options.requestFrameTimeoutMs,
    backend: createDockerBackend({
      verifyImage: selfUpdate?.cosign
        ? (image) => verifyScreenshotImage(selfUpdate.cosign, selfUpdate.trustedRoot, image, selfUpdate.env)
        : undefined,
      self: selfUpdate?.self || undefined,
      ...options,
    }),
    log,
    updater: (hooks) =>
      createSelfUpdater({
        docker: options.docker,
        env: { DEVAILOOP_RUNNER_UPDATES: 'off' },
        self: '',
        cosign: async () => ({ code: 1, stdout: '', stderr: 'not available' }),
        trustedRoot: '',
        ...options.selfUpdate,
        ...hooks,
      }),
  });
}

const runnerLog = createLogger('runner');

const containerName = (kind: string) => `devailoop-${kind}-${randomBytes(6).toString('hex')}`;

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** How many processes the kernel has killed for memory in a running container (cgroup v2), or null when that cannot be read. */
async function engineOomKills(docker: Docker, name: string): Promise<number | null> {
  try {
    const events = await docker.exec(['exec', name, ...MEMORY_EVENTS_COMMAND]);
    return events.code === 0 ? oomKillCount(events.stdout) : null;
  } catch {
    return null;
  }
}

/** How many times a running container's cgroup reached its own memory limit (`memory.events` `oom`), or null when that cannot be read. */
async function engineLimitHits(docker: Docker, name: string): Promise<number | null> {
  try {
    const events = await docker.exec(['exec', name, ...MEMORY_EVENTS_COMMAND]);
    return events.code === 0 ? oomCount(events.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * Measures a container's highest memory use and limit once a second while it runs. The cgroup is gone once the kernel
 * kills the container, so `last()` is all that is known then. Stop it when the container is gone.
 */
function measureMemory(docker: Docker, name: string) {
  let last: { peak: number; limit: number } | null = null;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void engineMemoryUse(docker, name)
      .then((use) => {
        if (use) last = use;
      })
      .finally(() => (busy = false));
  }, 1000);
  timer.unref();
  return { last: () => last, stop: () => clearInterval(timer) };
}

/** A running container's highest memory use and its limit (cgroup v2), or null when that cannot be read. */
async function engineMemoryUse(docker: Docker, name: string): Promise<{ peak: number; limit: number } | null> {
  try {
    const use = await docker.exec(['exec', name, ...MEMORY_USE_COMMAND]);
    return use.code === 0 ? parseMemoryUse(use.stdout) : null;
  } catch {
    return null;
  }
}

/** Removes the containers of sessions that were cut off, such as by a restart of the runner or the worker. */
export async function removeLeftoverContainers(docker: Docker, owner: string): Promise<number> {
  const listed = await docker.exec(['ps', '--all', '--quiet', '--no-trunc', '--filter', `label=${SESSION_LABEL}`]);
  // Full ids, as `container inspect` prints them below.
  const listedIds = listed.stdout
    .split('\n')
    .map((id) => id.trim())
    .filter(Boolean);
  // Only the runner's own, and those from before containers had an owner: another runner's are live.
  const owners = await ownersOf(docker, 'container', listedIds);
  const ids = listedIds.filter((id) => isOwnedBy(owners.get(id), owner));
  if (ids.length > 0) await docker.exec(['rm', '--force', ...ids]);
  return ids.length;
}

/** The backend that runs sessions, commands and builds as containers of the local Docker, by building `docker` commands. */
export function createDockerBackend(options: DockerBackendOptions): ContainerBackend {
  const { docker } = options;
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const warn = options.log ?? ((line: string) => runnerLog.warn(line));
  const limits = options.limits ?? DEFAULT_CONTAINER_SETTINGS;
  const buildTimeLimitMs = options.buildTimeLimitMs ?? ENVIRONMENT_BUILD_TIME_LIMIT_MS;
  const exportBaseImage = options.exportBase ?? exportBase;
  const baseBuilder = baseBuilderName(options.dataVolume);
  // The instance the worker belongs to, once it has said; stamped on everything the runner makes.
  let instance: string | undefined;
  /** The instance the host was last looked at in full for, and found to hold nothing of another's. */
  let checkedFor: string | undefined;

  /** The other instances seen on this host. When it could not be looked at in full, that is said, and `checkedFor` left. */
  async function lookForOthers(wanted: string): Promise<string[]> {
    const { others, unchecked } = await otherInstances(docker, wanted);
    if (others.length > 0) return others;
    if (unchecked === null) checkedFor = wanted;
    else
      warn(
        `this Docker host could not be checked for another DevAILoop instance: ${unchecked}. The check is made again before the next image build; make sure no other instance uses this host`,
      );
    return [];
  }

  const noBuildHere = (others: string[]) =>
    `this Docker host is used by another DevAILoop instance (${others.join(', ')}), so no image is built here`;
  // One build at a time, Environment or base: the builders have the limits of one, and a base build must not change
  // under an Environment build, which exports it. A builder that is not building is stopped.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  // A passing sandbox check is remembered per image: an image with the same id passes again. A failure is not, since
  // it mostly belongs to the host, which an admin may fix while the runner runs.
  const sandboxChecks = new Map<string, Promise<SandboxCheckReply>>();

  async function checkSandboxOf(image: string): Promise<SandboxCheckReply> {
    const inspected = await docker.exec(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (inspected.code !== 0) {
      return { available: false, reason: `The Agent's image ${image} is not there: ${firstLine(inspected.stderr)}` };
    }
    const id = inspected.stdout.trim();
    let check = sandboxChecks.get(id);
    if (!check) {
      check = docker
        .exec(sandboxCheckArgs({ name: containerName('check'), image, owner: options.dataVolume, instance, limits }))
        .then(({ code, stderr }) => sandboxCheckReply(code, stderr, limits, log));
      sandboxChecks.set(id, check);
      const forget = () => {
        if (sandboxChecks.get(id) === check) sandboxChecks.delete(id);
      };
      void check.then((reply) => {
        if (!reply.available) forget();
      }, forget);
    }
    return check;
  }

  // The pull of the screenshot image, while there is one. It belongs to the runner, not to the request that began
  // it, so it goes on when the worker stops waiting and the next request finds the image there.
  let screenshotPull: Promise<string | null> | null = null;

  /** Makes sure the screenshot image is here: the time a pull took that this call waited for, or why there is none. */
  async function ensureScreenshotImage(
    reference: string,
    onPulling: () => void,
    signal: AbortSignal,
  ): Promise<{ pulledMs: number | null } | { problem: string }> {
    // Run and tagged as repository:tag; a digest the reference is pinned to is only checked against what was verified.
    const { name: image, pinned, runAs } = splitScreenshotImage(reference);
    const present = await docker.exec(['image', 'inspect', '--format', '{{.Id}}', runAs]);
    if (present.code === 0) return { pulledMs: null };
    const started = Date.now();
    onPulling();
    if (!screenshotPull) {
      log(`pulling ${reference}, the first use of the screenshot tool`);
      const pull = (async () => {
        const verified = await options.verifyImage?.(image);
        if (verified && 'problem' in verified) return verified.problem;
        // The digest the signature is on, not the tag again: the tag may have moved since it was checked.
        if (verified && pinned && verified.digest !== pinned)
          return `${image} is pinned to ${pinned}, but the signature is on ${verified.digest}`;
        const target = verified ? `${image.replace(/:[^:/]+$/, '')}@${verified.digest}` : pinned ? reference : image;
        const pulled = await docker.exec(['pull', target], { timeoutMs: 10 * 60_000 });
        if (pulled.code !== 0) return `${target} could not be pulled: ${firstLine(pulled.stderr)}`;
        if (target === image) return null;
        const tagged = await docker.exec(['tag', target, image]);
        return tagged.code === 0 ? null : `${target} could not be tagged ${image}: ${firstLine(tagged.stderr)}`;
      })();
      screenshotPull = pull.finally(() => void (screenshotPull = null));
      screenshotPull.catch(() => {});
    }
    const waited = await new Promise<string | null | 'stopped'>((resolve, reject) => {
      const stop = () => resolve('stopped');
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      screenshotPull!.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
    if (waited === 'stopped')
      return { problem: 'The wait for the screenshot tool was given up; its image is still being pulled.' };
    return waited ? { problem: waited } : { pulledMs: Date.now() - started };
  }

  /** The owner of the runner's own image, which is where the screenshot image is published too; null when it cannot be told. */
  async function ownImageOwner(): Promise<string | null> {
    if (!options.self) return null;
    const found = await docker.exec(['container', 'inspect', '--format', '{{.Config.Image}}', options.self]);
    return found.code === 0 ? ownerOfRunnerImage(found.stdout) : null;
  }

  /** Runs the screenshot container for these pages and reads its answer. */
  function runScreenshots(
    image: string,
    variants: { html: string }[],
    signal: AbortSignal,
  ): Promise<{ stdout: string; stopped?: string } | { problem: string }> {
    return new Promise((resolve) => {
      const name = containerName('screenshot');
      const child = docker.spawn(screenshotRunArgs(image, name, limits), {});
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: { stdout: string; stopped?: string } | { problem: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        void docker.exec(['rm', '--force', name]);
        resolve(result);
      };
      const onAbort = () => finish({ problem: 'The request was given up on.' });
      // On the time limit or the output cap, what was already screenshotted is kept: only the rest falls back.
      const timer = setTimeout(
        () => finish({ stdout, stopped: 'the screenshot tool took too long and was stopped before it' }),
        options.screenshotLimitMs ?? screenshotRunLimitMs(variants.length),
      );
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_SCREENSHOT_OUTPUT_BYTES)
          finish({ stdout, stopped: 'the screenshots were too large and the tool was stopped before it' });
      });
      child.stderr?.on('data', (chunk: Buffer) => void (stderr = (stderr + chunk.toString('utf8')).slice(-2000)));
      child.on('error', (error) => finish({ problem: `docker could not be started: ${error.message}` }));
      child.on('close', (code) =>
        finish(
          code === 0 ? { stdout } : { problem: `The screenshot tool failed: ${firstLine(stderr) || `exit ${code}`}` },
        ),
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(screenshotInput(variants));
    });
  }

  /** A read-only container mounts the working directory as a mount of its own, which follows a link: its chain is checked first. */
  const needsChainCheck = (spec: { project: string; cwd: string; readOnly?: boolean }) =>
    spec.readOnly === true && spec.cwd.startsWith(`${projectDirOf(DATA_DIR, spec.project)}/`);

  /**
   * Starts a container with `start` once the working directory's chain is known to be real folders (see
   * `checkWorkingDirectory`); a refusal ends the session with its message and nothing is started. What is written or asked of the
   * container before it is started is kept and done then.
   */
  function startAfterChainCheck(
    name: string,
    spec: { project: string; cwd: string; readOnly?: boolean },
    events: RunEvents,
    start: () => RunningContainer,
  ): RunningContainer {
    if (!needsChainCheck(spec)) return start();
    let inner: RunningContainer | null = null;
    let removed = false;
    const waiting: ((container: RunningContainer) => void)[] = [];
    const later = (action: (container: RunningContainer) => void) =>
      inner ? action(inner) : void waiting.push(action);
    void containerRuntime
      .checkWorkingDirectory(spec)
      .then((problem) => {
        if (removed) return;
        if (problem) {
          log(`${name}: ${problem}`);
          return events.error(problem);
        }
        inner = start();
        for (const action of waiting.splice(0)) action(inner);
      })
      .catch((error: unknown) => {
        if (!removed)
          events.error(`The working copy was not used: ${error instanceof Error ? error.message : String(error)}`);
      });
    return {
      name,
      write: (chunk) => later((container) => container.write(chunk)),
      end: () => later((container) => container.end()),
      signal: (signal) => later((container) => container.signal(signal)),
      remove: () => {
        removed = true;
        later((container) => container.remove());
      },
    };
  }

  /** Starts a `docker run` and reports its output; it ends with the exit, after the container is looked at and removed. */
  function launch(
    name: string,
    where: string,
    args: string[],
    env: Record<string, string>,
    events: RunEvents,
    closeStdin: boolean,
  ): RunningContainer {
    const child = docker.spawn(args, env);
    log(where);
    const memory = measureMemory(docker, name);
    let exited = false;
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      void docker.exec(['rm', '--force', name]);
    };
    if (closeStdin) child.stdin?.end();
    else child.stdin?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => events.stdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => events.stderr(chunk));
    child.on('error', (error) => {
      if (exited) return;
      exited = true;
      memory.stop();
      events.error(`docker could not be started: ${error.message}`);
    });
    // 'close', not 'exit': only then has everything the process wrote been passed on.
    child.on('close', (code, signal) => {
      if (exited) return;
      exited = true;
      log(`${name} ended (${signal ?? code})`);
      void finish(code, signal);
    });
    /** When the container ran out of memory the worker is told so on stderr; the container (started without --rm, so that Docker still knew) is then removed. */
    async function finish(code: number | null, signal: string | null) {
      memory.stop();
      let outOfMemory = false;
      let machineMemory = false;
      if (!removed) {
        try {
          const inspected = await docker.exec(['container', 'inspect', '--format', '{{.State.OOMKilled}}', name]);
          if (inspected.code === 0 && inspected.stdout.trim() === 'true') {
            outOfMemory = true;
            // Docker says OOMKilled for the machine's OOM killer too; a container far below its limit was that.
            machineMemory = machineRanOutOfMemory(memory.last());
            events.stderr(
              Buffer.from(
                machineMemory
                  ? `The worker's machine ran out of memory and the container was stopped before it reached its limit of ${limits.memory}. Lower the worker's Sessions on the Workers page or use a bigger instance; raising DEVAILOOP_AGENT_MEMORY would not help.\n`
                  : `The container ran out of memory at its limit of ${limits.memory} and was stopped. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.\n`,
              ),
            );
          }
        } catch {
          // Whether it ran out of memory could not be asked: the exit is reported as it is.
        }
      }
      void docker.exec(['rm', '--force', name]);
      events.exit({ code, signal, outOfMemory, ...(machineMemory ? { machineMemory } : {}) });
    }
    return {
      name,
      write: (chunk) => void child.stdin?.write(chunk),
      end: () => void child.stdin?.end(),
      signal: (signal) => {
        // Stopping the docker command does not stop its container, so the container is told directly.
        if (signal === 'SIGKILL') remove();
        else void docker.exec(['kill', '--signal', /^SIG[A-Z0-9]+$/.test(signal) ? signal : 'SIGTERM', name]);
      },
      remove,
    };
  }

  /** Runs one `docker buildx build`, with the Dockerfile on stdin and its output as log frames; killed on the time limit or when the worker goes away. */
  function runDockerBuild(
    signal: AbortSignal,
    args: string[],
    dockerfile: string,
    say: (text: string) => void,
    env: Record<string, string> = {},
  ) {
    return new Promise<{ code: number | null; timedOut: boolean; gone: boolean }>((resolve) => {
      const child = docker.spawn(args, env);
      let timedOut = false;
      let gone = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, buildTimeLimitMs);
      // The worker went away: nobody is waiting for the image, so the build stops.
      const onAbort = () => {
        gone = true;
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      child.stdout?.on('data', (chunk: Buffer) => say(chunk.toString('utf8')));
      child.stderr?.on('data', (chunk: Buffer) => say(chunk.toString('utf8')));
      child.stdin?.on('error', () => {});
      child.on('error', (error) => {
        say(`docker could not be started: ${error.message}\n`);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({ code, timedOut, gone });
      });
      child.stdin?.end(dockerfile);
    });
  }

  async function egressProxyImage(): Promise<string | null> {
    const given = options.egressProxyImage ?? (options.env ?? process.env).DEVAILOOP_EGRESS_PROXY_IMAGE?.trim();
    if (given) return given;
    if (!options.self) return null;
    // By id, so that it is the image this runner runs, whatever its tag has become.
    const found = await docker.exec(['container', 'inspect', '--format', '{{.Image}}', options.self]);
    return found.code === 0 && found.stdout.trim() ? found.stdout.trim() : null;
  }

  const containerRuntime = createContainerRuntime({
    docker,
    log,
    owner: options.dataVolume,
    dataVolume: options.dataVolume,
    instance: () => instance,
    helperImage: egressProxyImage,
    env: () => options.env ?? process.env,
    name: containerName,
  });

  const runPageReading = createPageReadingRunner({
    docker,
    log,
    runtime: containerRuntime,
    owner: options.dataVolume,
    instance: () => instance,
    proxyImage: egressProxyImage,
    limit:
      options.pageReadingSessions ?? pageReadingLimit((options.env ?? process.env).DEVAILOOP_PAGE_READING_SESSIONS),
    name: containerName,
    startSession: ({ name, net, env, spec, runtimeSocket }, events) =>
      isCommandSpec(spec)
        ? launch(
            name,
            `started ${name} on ${net.network} (command)`,
            commandRunArgs({
              name,
              project: spec.project,
              image: spec.image || options.image,
              dataVolume: options.dataVolume,
              instance,
              limits,
              cwd: spec.cwd,
              script: spec.script,
              allowedDomains: spec.allowedDomains,
              denyRead: spec.denyRead,
              ...(spec.denyWrite ? { denyWrite: spec.denyWrite } : {}),
              ticketHome: spec.ticketHome,
              pageReading: net,
              env,
              ...(runtimeSocket ? { runtimeSocket } : {}),
            }),
            env,
            events,
            true,
          )
        : startAfterChainCheck(name, spec, events, () =>
            launch(
              name,
              `started ${name} on ${net.network}`,
              sessionRunArgs({
                name,
                project: spec.project,
                image: spec.image || options.image,
                dataVolume: options.dataVolume,
                instance,
                cwd: spec.cwd,
                env,
                args: spec.args,
                profile: spec.profile,
                limits,
                readOnly: spec.readOnly,
                ticketHome: spec.ticketHome,
                transcripts: spec.transcripts,
                pageReading: net,
                ...(runtimeSocket ? { runtimeSocket } : {}),
              }),
              env,
              events,
              false,
            ),
          ),
  });

  const memoryReason = `The build ran out of memory at the builder's limit of ${limits.buildMemory}. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.`;
  const failedBuildReason = (built: { code: number | null; timedOut: boolean }) =>
    built.timedOut
      ? `The build took longer than ${Math.round(buildTimeLimitMs / 60_000)} minutes and was stopped.`
      : `docker build failed${built.code === null ? '' : ` (exit code ${built.code})`}. The log shows why.`;

  return {
    kind: 'docker',
    memoryLimit: limits.memory,
    defaultImage: options.image,

    async environmentImageProblem(image, projectId, project) {
      const inspected = await docker.exec([
        'image',
        'inspect',
        '--format',
        `{{ index .Config.Labels "${ENVIRONMENT_LABEL}" }}\t{{ index .Config.Labels "${INSTANCE_LABEL}" }}`,
        image,
      ]);
      if (inspected.code !== 0) return `the image ${image} is not there: ${firstLine(inspected.stderr)}`;
      const [builtFor, builtIn = ''] = inspected.stdout.trim().split('\t');
      if (builtFor !== String(projectId)) return `the image ${image} was not built by the runner for ${project}`;
      // Another instance's image of the same name is not this instance's, whatever Project id it has there.
      if (instance && builtIn && builtIn !== '<no value>' && builtIn !== instance)
        return `the image ${image} was built for another DevAILoop instance`;
      return null;
    },

    runSession(spec: SessionSpec, events) {
      if (spec.pageReading) return runPageReading(spec, events);
      const name = containerName('session');
      const image = spec.image || options.image;
      return startAfterChainCheck(name, spec, events, () =>
        launch(
          name,
          `started ${name} in ${spec.cwd} (${image})`,
          sessionRunArgs({
            name,
            project: spec.project,
            image,
            dataVolume: options.dataVolume,
            instance,
            cwd: spec.cwd,
            env: spec.env,
            args: spec.args,
            profile: spec.profile,
            limits,
            readOnly: spec.readOnly,
            ticketHome: spec.ticketHome,
            transcripts: spec.transcripts,
          }),
          spec.env,
          events,
          false,
        ),
      );
    },

    runCommand(spec: CommandSpec, events) {
      if (spec.pageReading) return runPageReading(spec, events);
      const name = containerName('command');
      const image = spec.image || options.image;
      return launch(
        name,
        `started ${name} in ${spec.cwd} (${image})`,
        commandRunArgs({
          name,
          project: spec.project,
          image,
          dataVolume: options.dataVolume,
          instance,
          limits,
          cwd: spec.cwd,
          script: spec.script,
          allowedDomains: spec.allowedDomains,
          denyRead: spec.denyRead,
          ...(spec.denyWrite ? { denyWrite: spec.denyWrite } : {}),
          ticketHome: spec.ticketHome,
        }),
        {},
        events,
        true,
      );
    },

    async startEngineContainer(spec: EngineContainerSpec, signal, onEnded) {
      /** Whether the kernel killed this container for memory: inspected once, when it ended, before it is removed. */
      let endedForMemory: (oomKilled: boolean | null) => void = () => {};
      const endVerdict = new Promise<boolean | null>((resolve) => (endedForMemory = resolve));
      const image = spec.image || options.image;
      const name = containerName('engine');
      if (needsChainCheck(spec)) {
        const refused = await containerRuntime.checkWorkingDirectory(spec);
        if (refused) return { problem: refused };
      }
      let gone = false;
      /** The container's highest use and limit as last measured, once a second while it runs: the cgroup is gone when the kernel killed the container. */
      let measure: ReturnType<typeof measureMemory> | undefined;
      const remove = () => {
        if (gone) return;
        gone = true;
        measure?.stop();
        endedForMemory(null);
        void docker.exec(['rm', '--force', name]);
      };
      const onAbort = () => {
        if (!gone) log(`${name}: the worker went away, removing the container`);
        remove();
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      const child = docker.spawn(
        engineContainerRunArgs({
          name,
          project: spec.project,
          image,
          dataVolume: options.dataVolume,
          instance,
          limits,
          cwd: spec.cwd,
          readOnly: spec.readOnly,
          ticketHome: spec.ticketHome,
        }),
        {},
      );
      log(`started ${name} in ${spec.cwd} (${image})${spec.readOnly ? ', read-only' : ''}`);
      let stderr = '';
      child.stdout?.resume();
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString('utf8');
      });
      let ready = false;
      let problem: string | undefined;
      child.on('error', (error) => {
        remove();
        if (!ready) problem = `docker could not be started: ${error.message}`;
      });
      // The container ending on its own (it was removed, or Docker went away) ends the lease.
      child.on('close', (code) => {
        log(`${name} ended (${code})`);
        const wasReady = ready;
        if (!wasReady) {
          remove();
          problem ??= `the container did not start: ${firstLine(stderr) || `docker exited with ${code}`}`;
          return;
        }
        // Docker still knows the container (it was not started with --rm): ask whether it was killed for memory, then remove it.
        void (async () => {
          let oomKilled: boolean | null = null;
          if (!gone) {
            try {
              const inspected = await docker.exec(['container', 'inspect', '--format', '{{.State.OOMKilled}}', name]);
              if (inspected.code === 0) oomKilled = inspected.stdout.trim() === 'true';
            } catch {
              // Not known: the end is reported without a word of memory.
            }
          }
          const machineMemory = oomKilled === true && machineRanOutOfMemory(measure?.last() ?? null);
          endedForMemory(oomKilled);
          remove();
          onEnded({ outOfMemory: oomKilled === true, ...(machineMemory ? { machineMemory } : {}) });
        })();
      });
      // `docker exec` needs it running: wait for that, for at most a minute.
      for (let attempt = 0; attempt < 240 && !gone && !signal.aborted; attempt++) {
        const inspected = await docker.exec(['container', 'inspect', '--format', '{{.State.Running}}', name]);
        if (inspected.code === 0 && inspected.stdout.trim() === 'true') {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (problem !== undefined) return { problem };
      if (gone || signal.aborted) return null;
      if (!ready) {
        remove();
        return { problem: 'the container did not start in time' };
      }
      measure = measureMemory(docker, name);
      const container: EngineContainer = {
        name,
        remove,
        exec: (exec: EngineExecSpec, events) => {
          const pidFile = execPidFile(randomBytes(6).toString('hex'));
          let exited = false;
          let killed = false;
          let run: ReturnType<Docker['spawn']> | undefined;
          // How many processes the kernel had killed in the container for memory when the command started.
          const killsBefore = engineOomKills(docker, name);
          const hitsBefore = engineLimitHits(docker, name);
          // Only this command's process group; the container stays for the session's next command. Asked for before the
          // group leader has written its pid, the kill finds nothing, so it is asked again until the command has ended.
          const kill = () => {
            if (killed) return;
            killed = true;
            if (!run) return;
            const again = setInterval(() => {
              if (exited) return clearInterval(again);
              void docker.exec(engineExecKillArgs(name, pidFile));
            }, 200);
            again.unref();
            void docker.exec(engineExecKillArgs(name, pidFile));
          };
          void Promise.all([killsBefore, hitsBefore]).then(([before, hitsBeforeCommand]) => {
            // Given up on before the command was started: it never runs.
            if (killed) {
              exited = true;
              return events.exit({ code: null, signal: 'SIGKILL', outOfMemory: false });
            }
            const started = docker.spawn(engineExecArgs({ ...exec, name, pidFile }), {});
            run = started;
            log(`started a command in ${name}`);
            started.stdin?.end();
            started.stdout?.on('data', (chunk: Buffer) => events.stdout(chunk));
            started.stderr?.on('data', (chunk: Buffer) => events.stderr(chunk));
            started.on('error', (error) => {
              if (exited) return;
              exited = true;
              events.error(`docker could not be started: ${error.message}`);
            });
            started.on('close', (code, sig) => {
              if (exited) return;
              exited = true;
              void (async () => {
                const memory =
                  code === 0
                    ? { outOfMemory: false }
                    : await commandRanOutOfMemory(
                        before,
                        () => engineOomKills(docker, name),
                        endVerdict,
                        () => measure?.last() ?? null,
                        { before: hitsBeforeCommand, read: () => engineLimitHits(docker, name) },
                      );
                events.exit({ code, signal: sig, ...memory });
              })();
            });
          });
          return { kill };
        },
      };
      return container;
    },

    checkSandbox: (image) => checkSandboxOf(image || options.image),

    async checkLocalLlm(request): Promise<LocalLlmCheckReply> {
      const started = Date.now();
      const { code, stdout, stderr } = await docker.exec(
        localLlmCheckArgs({
          name: containerName('llm-check'),
          image: options.image,
          owner: options.dataVolume,
          instance,
          ...request,
          limits,
        }),
      );
      return localLlmReply({ code, stdout, stderr }, request.model, started);
    },

    async checkUrl(request): Promise<UrlCheckOutcome> {
      const { stdout, stderr } = await docker.exec(
        urlCheckArgs({
          name: containerName('check'),
          image: options.image,
          owner: options.dataVolume,
          instance,
          url: request.url,
          allowedDomains: request.allowedDomains,
          limits,
        }),
      );
      return readUrlCheckOutput(request.url, `${stdout}\n${stderr}`);
    },

    /**
     * Builds a Project's Environment image: to a tag of its own first, which becomes the
     * Project's image only once the sandbox check has passed in it, so a failed build or check
     * never replaces an image the Project's sessions use.
     */
    async buildEnvironmentImage({ projectId, dockerfile }, { say, signal }) {
      const image = environmentImageTag(
        projectId,
        createHash('sha256').update(dockerfile, 'utf8').digest('hex').slice(0, 12),
      );
      const candidate = `${environmentRepository(projectId)}:candidate-${randomBytes(6).toString('hex')}`;
      const untagCandidate = () => docker.exec(['image', 'rm', candidate]);
      // A build is where tags are overwritten, so look again for another instance, which may have started since.
      const others = instance ? await lookForOthers(instance) : [];
      if (others.length > 0) return { refused: noBuildHere(others) };
      log(`building ${candidate} for Project ${projectId}`);
      const builder = projectBuilderName(options.dataVolume, projectId);
      return exclusive(async (): Promise<BuildImageReply | null> => {
        try {
          return await buildInBuilder(builder);
        } finally {
          await stopBuilder(docker, builder);
        }
      });

      async function buildInBuilder(builder: string): Promise<BuildImageReply | null> {
        say("Preparing this Project's builder...\n");
        const problem = await ensureBuilder(docker, builder, limits, log);
        const base = problem ? null : await exportBaseImage(docker, AGENT_BASE_IMAGE);
        const prepared = problem ? { problem } : base && 'problem' in base ? base : { base: base! };
        if ('problem' in prepared) {
          say(`${prepared.problem}\n`);
          return { built: false, reason: prepared.problem } satisfies BuildImageReply;
        }
        // The worker went away while the builder was made: nobody is waiting for the image.
        if (signal.aborted) return null;
        const { base: exportedBase } = prepared;

        const killsBefore = await builderOomKills(docker, builder);
        // An empty directory for this build alone, as its context: see buildImageArgs for why it is not "-".
        const contextDir = await mkdtemp(join(tmpdir(), 'devailoop-build-context-'));
        let built: Awaited<ReturnType<typeof runDockerBuild>>;
        try {
          built = await runDockerBuild(
            signal,
            buildImageArgs({
              builder,
              base: exportedBase,
              tag: candidate,
              projectId,
              owner: options.dataVolume,
              instance,
              contextDir,
            }),
            dockerfile,
            say,
          );
        } finally {
          await rm(contextDir, { recursive: true, force: true });
        }
        if (built.gone) {
          await untagCandidate();
          return null;
        }
        if (built.code !== 0) {
          await untagCandidate();
          if (!built.timedOut && (await builderRanOutOfMemory(docker, builder, killsBefore))) {
            say(`${memoryReason}\n`);
            return { built: false, reason: memoryReason };
          }
          return { built: false, reason: failedBuildReason(built) };
        }

        say("\nChecking that the Agent's sandbox works in the new image...\n");
        let check: SandboxCheckReply;
        try {
          check = await checkSandboxOf(candidate);
        } catch (error) {
          check = { available: false, reason: (error as Error).message };
        }
        if (!check.available) {
          say(`The sandbox check failed: ${check.reason}\n`);
          await untagCandidate();
          return {
            built: false,
            reason: `The image built, but the Agent's sandbox cannot work in it. ${check.reason}`,
          };
        }
        say('The sandbox check passed.\n');

        const tagged = await docker.exec(['image', 'tag', candidate, image]);
        await untagCandidate();
        if (tagged.code !== 0)
          return { built: false, reason: `The image could not be tagged ${image}: ${firstLine(tagged.stderr)}` };
        say(`Tagged ${image}.\n`);
        return { built: true, image, baseImageId: exportedBase.id };
      }
    },

    pruneEnvironmentImages: async (keep) => {
      const pruned = await pruneEnvironmentImages(docker, keep, options.dataVolume, log);
      // After a build, never during one: a builder is removed only while no build runs.
      await exclusive(() => removeBuildersOfGoneProjects(docker, options.dataVolume, keep, log));
      return pruned;
    },

    /** Builds devailoop-agent-base from the runner's own recipe unless the image of that name already comes from it. */
    async ensureAgentBase(input: EnsureBaseImageInput, { say, signal }: BuildContext) {
      const contextDir = options.agentBaseDir ?? AGENT_BASE_CONTEXT;
      const dockerfile = agentBaseDockerfile(input, limits);
      const recipe = agentBaseRecipe(dockerfile, contextDir);
      const candidate = candidateBaseTag(randomBytes(6).toString('hex'));
      const untagCandidate = () => docker.exec(['image', 'rm', candidate]);

      const failed = (reason: string) => ({ built: false, reason: `${reason}${mirrorReport(limits)}` }) as const;

      // One base build at a time, and never while an Environment build is exporting the base.
      return exclusive(async (): Promise<EnsureBaseImageReply | null> => {
        if (signal.aborted) return null;
        // Read now, every time: the image may have been removed or replaced since the last request.
        const current = await docker.exec([
          'image',
          'inspect',
          '--format',
          `{{index .Config.Labels "${RECIPE_LABEL}"}}`,
          AGENT_BASE_IMAGE,
        ]);
        if (current.code === 0 && current.stdout.trim() === recipe)
          return { built: true, image: AGENT_BASE_IMAGE, skipped: true };

        // The name is the host's: if it could not be checked when the runner was bound, look before writing it.
        const others = instance && checkedFor !== instance ? await lookForOthers(instance) : [];
        if (others.length > 0) return { built: false, reason: noBuildHere(others) };

        say(`Building ${AGENT_BASE_IMAGE} with Claude Code ${input.sdkVersion}...\n`);
        const before = await baseImageId(docker, AGENT_BASE_IMAGE);
        try {
          // Only here: the node image is the one thing that comes from the mirror's registry.
          const trust = registryTrust(limits);
          const builderProblem = await ensureBuilder(docker, baseBuilder, limits, log, trust);
          if (builderProblem) {
            say(`${builderProblem}\n`);
            return failed(builderProblem);
          }
          if (signal.aborted) return null;
          const killsBefore = await builderOomKills(docker, baseBuilder);
          const built = await withCaFolder(trust, (env) =>
            runDockerBuild(
              signal,
              agentBaseBuildArgs({
                builder: baseBuilder,
                tag: candidate,
                sdkVersion: input.sdkVersion,
                recipe,
                contextDir,
              }),
              dockerfile,
              say,
              env,
            ),
          );
          if (built.gone) return null;
          if (built.code !== 0) {
            if (!built.timedOut && (await builderRanOutOfMemory(docker, baseBuilder, killsBefore))) {
              say(`${memoryReason}\n`);
              return failed(memoryReason);
            }
            return failed(failedBuildReason(built));
          }
          say("\nChecking that the Agent's sandbox works in the new image...\n");
          let check: SandboxCheckReply;
          try {
            check = await checkSandboxOf(candidate);
          } catch (error) {
            check = { available: false, reason: (error as Error).message };
          }
          if (!check.available) {
            say(`The sandbox check failed: ${check.reason}\n`);
            return failed(`The image built, but the Agent's sandbox cannot work in it. ${check.reason}`);
          }
          say('The sandbox check passed.\n');
          const tagged = await docker.exec(['image', 'tag', candidate, AGENT_BASE_IMAGE]);
          if (tagged.code !== 0)
            return failed(`The image could not be tagged ${AGENT_BASE_IMAGE}: ${firstLine(tagged.stderr)}`);
          say(`Tagged ${AGENT_BASE_IMAGE}.\n`);
          // The image the name left is of no use any more. Never by force: one a container uses stays.
          const after = await baseImageId(docker, AGENT_BASE_IMAGE);
          if (before !== null && before !== after) {
            const removedOld = await docker.exec(['image', 'rm', before]);
            if (removedOld.code !== 0)
              log(`the previous ${AGENT_BASE_IMAGE} ${before} was left: ${firstLine(removedOld.stderr)}`);
          }
          return { built: true, image: AGENT_BASE_IMAGE, skipped: false };
        } finally {
          await untagCandidate();
          await stopBuilder(docker, baseBuilder);
        }
      });
    },

    baseImageId: () => baseImageId(docker, AGENT_BASE_IMAGE),

    async screenshot(input, { onPulling, signal }): Promise<ScreenshotReply> {
      const found = screenshotImageOf(options.env ?? process.env, await ownImageOwner());
      if ('problem' in found) return { ok: false, reason: found.problem };
      const ready = await ensureScreenshotImage(found.image, onPulling, signal);
      if ('problem' in ready) return { ok: false, reason: ready.problem };
      const ran = await runScreenshots(splitScreenshotImage(found.image).runAs, input.variants, signal);
      if ('problem' in ran) return { ok: false, reason: ran.problem };
      return {
        ok: true,
        pulledMs: ready.pulledMs,
        results: screenshotResults(ran.stdout, input.variants.length, ran.stopped),
      };
    },

    async bindInstance(wanted) {
      const others = await lookForOthers(wanted);
      if (others.length > 0) {
        return (
          `this Docker host is already used by another DevAILoop instance (${others.join(', ')}). Two instances would share the Environment image names and devailoop-agent-base. ` +
          "Run each instance on a Docker host of its own, or remove the other instance's sessions and Environment images (docker rm / docker rmi) if it is gone."
        );
      }
      instance = wanted;
      return null;
    },

    async removeLeftovers(): Promise<Leftovers> {
      const containers = await removeLeftoverContainers(docker, options.dataVolume);
      await removeLeftoverBuilders(docker, options.dataVolume);
      // Before the session networks: a leftover front is a member of one, and a network with a member cannot be removed.
      // The mirror is made again by the first session that needs it, so that it runs the configuration of now; its cache is kept.
      const configured = containerRuntimeSettings(options.env ?? process.env);
      await removeLeftoverMirror(docker, options.dataVolume, {
        networks: !('settings' in configured && configured.settings.mirror),
      });
      // After the containers: a network with a member cannot be removed.
      await removeLeftoverEgressNetworks(docker, options.dataVolume);
      await removeLeftoverRuntimeVolumes(docker, options.dataVolume);
      // The caches of Tickets whose working copy is gone, and the earlier per-Project ones (DAIL-2251); one that is in use is kept.
      await containerRuntime
        .pruneCaches()
        .catch((error: unknown) => log(`the image caches were not checked: ${String(error)}`));
      // No build is under way before the runner listens, so every candidate tag is one a stopped build left behind.
      const images = await removeLeftoverCandidates(docker, options.dataVolume);
      const baseImages = await removeLeftoverBaseCandidates(docker, AGENT_BASE_IMAGE);
      return { containers, images, baseImages };
    },

    async busyReason() {
      const listed = await docker.exec(['ps', '--quiet', '--no-trunc', '--filter', `label=${SESSION_LABEL}`]);
      if (listed.code !== 0) throw new Error(firstLine(listed.stderr));
      const ids = listed.stdout
        .split('\n')
        .map((id) => id.trim())
        .filter(Boolean);
      const owners = await ownersOf(docker, 'container', ids);
      return ids.some((id) => isOwnedBy(owners.get(id), options.dataVolume))
        ? 'a session, command or engine container is still running'
        : null;
    },
  };
}
