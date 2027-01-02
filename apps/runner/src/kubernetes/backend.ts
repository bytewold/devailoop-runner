import { randomBytes } from 'node:crypto';
import { PassThrough, Readable, Writable } from 'node:stream';
import { AGENT_BASE_IMAGE, createLogger, readUrlCheckOutput } from '@devailoop/runner-shared';
import {
  type CommandSpec,
  type ContainerBackend,
  type EngineContainer,
  type EngineContainerSpec,
  type EngineExecSpec,
  type RunEvents,
  type RunningContainer,
  type SessionSpec,
  isCommandSpec,
} from '../backend';
import { sandboxCheckReply, localLlmReply } from '../check-replies';
import { type PageReadingNetwork, engineExecKillArgs, execPidFile, pageReadingProxyEnv } from '../docker-args';
import { type KubernetesImages, sharedWithOtherInstance } from '../kubernetes-images';
import { MEMORY_EVENTS_COMMAND, commandRanOutOfMemory, oomKillCount } from '../out-of-memory';
import type { ContainerRuntimeRefusal, SandboxCheckReply, ScreenshotReply } from '../protocol';
import { MAX_SCREENSHOT_OUTPUT_BYTES, screenshotInput, screenshotResults, screenshotRunLimitMs } from '../screenshot';
import type { KubeApi, PodStatus } from './api';
import {
  CHAIN_REFUSED_EXIT,
  type ContainerRuntimeSettings,
  containerRuntimeEnv,
  dockerClientConfig,
  dockerClientConfigEnv,
  PORT_RANGE_SCRIPT,
  portForwardCheck,
  portForwardEnv,
} from '../container-runtime';
import { type KubernetesPageReadingDeps, createKubernetesPageReading, type RuntimeKey } from './page-reading';
import {
  type PodSettings,
  BRIDGE_INIT,
  CONTAINER_RUNTIME_KIND,
  DELIVER_KEY_COMMAND,
  RUNTIME_API,
  anySessionSelector,
  commandPod,
  egressPod,
  CHAIN_CHECK_INIT,
  NETWORK_WAIT_INIT,
  engineContainerPod,
  engineExecCommand,
  envSecret,
  localLlmCheckPod,
  urlCheckPod,
  labelValue,
  ownSelector,
  sandboxCheckPod,
  screenshotPod,
  screenshotSelector,
  bridgeParts,
  runtimePod,
  sessionPod,
} from './pod-spec';
import type { V1Pod } from '@kubernetes/client-node';
import { NETWORK_OPEN_EXIT, NETWORK_WAIT_LIMIT_MS, PORTS_KEY_LINE } from '@devailoop/runner-shared/egress';

const runnerLog = createLogger('runner');

export interface KubernetesBackendOptions {
  api: KubeApi;
  settings: PodSettings;
  /** The image side (registry, BuildKit), made with what only the backend can do: run the sandbox check in a pod and list the images in use. */
  images: (deps: {
    checkSandbox: (reference: string) => Promise<SandboxCheckReply>;
    imagesInUse: () => Promise<string[]>;
    /** The instance the runner is bound to, once it is. */
    instance: () => string | undefined;
  }) => KubernetesImages;
  /** The screenshot image to run (`screenshotImageOf`, with the owner of the runner's own image), or why there is none. */
  screenshotImage?: () => { image: string } | { problem: string };
  /** How long the screenshot pod may run; worked out from the number of variants when not given. Replaced in tests. */
  screenshotLimitMs?: number;
  log?: (line: string) => void;
  /** How long a pod may take to start, an image pull included. */
  startTimeoutMs?: number;
  /** How long after a stream ended the pod's end is waited for. */
  endTimeoutMs?: number;
  /** How often a pod is looked at. */
  pollMs?: number;
  /** The image the egress proxy and its self-test run in: the runner's own (DEVAILOOP_EGRESS_PROXY_IMAGE, else DEVAILOOP_RUNNER_IMAGE). Page reading is refused without one. */
  egressProxyImage?: string;
  /** Replaced in tests: how long the sidecar may take before the session is refused. */
  runtimeStartMs?: number;
  /** Replaced in tests: how long the read of the daemon's port range may take before the forward is given up. */
  portRangeReadMs?: number;
  /** The operator's container runtime settings, from the runner's environment; sessions that ask for one are refused when off. */
  containerRuntime?: KubernetesContainerRuntime;
  /** The most page-reading sessions at once; DEVAILOOP_PAGE_READING_SESSIONS, else 8. */
  pageReadingSessions?: number;
  /** Replaced in tests: how long the self-test may take. */
  probeLimitMs?: number;
  /** `host:port` addresses that a session pod must not reach (the runner, BuildKit, the API server, the metadata service): passed to the page-reading self-test. */
  forbiddenTargets?: string[];
}

/** A backend that can also try what a session pod's network reaches. */
export interface KubernetesBackend extends ContainerBackend {
  /** Runs a pod with a session pod's labels that tries to connect to each target; the ones it reached, or why it could not run. */
  networkProbe(targets: string[]): Promise<{ reached: string[] } | { problem: string }>;
}

/** The container runtime of a Kubernetes runner (`kubernetesContainerRuntime` in start.ts): its settings, or why it is off. */
export type KubernetesContainerRuntime =
  | {
      settings: ContainerRuntimeSettings & {
        /** Why published ports are not forwarded on this worker (the chart); absent when they are. */
        portForwardOff?: string;
        /** No system-call filter on the daemon's container; else the runner's own profile. */
        unconfined?: boolean;
      };
    }
  | { off: string; reason?: ContainerRuntimeRefusal['reason'] };

/** How long the read of the daemon's port range may take before the forward is given up. */
const PORT_RANGE_READ_MS = 15_000;
/** How long a session pod with a container runtime may take to get its sidecar going (image pull and the Docker API's wait), before the agent starts. */
const RUNTIME_START_MS = 3 * 60_000;

/** The check of the working directory's chain failed: the session is failed with its message (a link there may mean an escape), never run on without it. */
class ChainRefusedError extends Error {}

/** The message of a failed chain check in a pod's status, or null: its own termination message, or that it ended, or could not start. */
function chainCheckFailure(status: PodStatus): string | null {
  const c = status.init?.find((init) => init.name === CHAIN_CHECK_INIT);
  if (!c) return null;
  if (c.waiting && FATAL_WAITING.has(c.waiting.reason))
    return `The working copy was not used: its check could not start (${c.waiting.reason}: ${firstLine(c.waiting.message)}).`;
  if (c.terminated && c.terminated.exitCode !== 0)
    return c.terminated.exitCode === CHAIN_REFUSED_EXIT && c.terminated.message
      ? firstLine(c.terminated.message)
      : `The working copy was not used: its check failed (exit ${c.terminated.exitCode}).`;
  return null;
}

/** The pod's wait for its NetworkPolicy failed, so nothing else of it ran; `open` is what it still reached. */
class NetworkWaitError extends Error {
  constructor(
    message: string,
    readonly open: string[] = [],
  ) {
    super(message);
  }
}

/** Why the pod's wait for its NetworkPolicy failed, or null while it has not. */
function networkWaitFailure(status: PodStatus): Error | null {
  const c = status.init?.find((init) => init.name === NETWORK_WAIT_INIT);
  if (!c) return null;
  if (c.waiting && FATAL_WAITING.has(c.waiting.reason))
    return new Error(`the pod could not start: ${c.waiting.reason}: ${firstLine(c.waiting.message)}`);
  if (!c.terminated || c.terminated.exitCode === 0) return null;
  const said = firstLine(c.terminated.message ?? '');
  const open = c.terminated.exitCode === NETWORK_OPEN_EXIT ? /^reached (.+)$/.exec(said)?.[1]?.split(', ') : undefined;
  return new NetworkWaitError(
    open
      ? `the cluster's network plugin did not close the pod's network within ${NETWORK_WAIT_LIMIT_MS / 1000} seconds: it still connected to ${open.join(', ')}`
      : `the check of the pod's network failed (exit ${c.terminated.exitCode}${said ? `: ${said}` : ''})`,
    open,
  );
}

/** The sidecar (or the step before it) could not start; the session is refused as having no container runtime, not failed. */
class RuntimeStartError extends Error {}

/** The init containers of a runtime's start, by what each does, for the reason when one fails. */
const RUNTIME_STEPS: Record<string, string> = {
  'protected-paths': 'Preparing the working copy for it',
  'sub-ids': "Preparing the daemon's user ids",
  'container-runtime': 'The container runtime',
};

/**
 * Why a pod's container runtime has failed to start, from its init containers, or null while it may still: a pull or config
 * error, a step that failed, a sidecar that ended or was restarted (a failed `postStart` kills it), or one that is not up in time.
 */
function runtimeStartProblem(status: PodStatus, late: boolean): string | null {
  for (const c of status.init ?? []) {
    const step = Object.hasOwn(RUNTIME_STEPS, c.name) ? RUNTIME_STEPS[c.name] : undefined;
    if (!step) continue;
    if (c.waiting && FATAL_WAITING.has(c.waiting.reason))
      return `${step} could not start: ${c.waiting.reason}: ${firstLine(c.waiting.message)}`;
    if (c.name !== 'container-runtime' && c.terminated && c.terminated.exitCode !== 0)
      return c.terminated.message
        ? `${step} failed: ${firstLine(c.terminated.message)}`
        : `${step} failed (exit ${c.terminated.exitCode})`;
    if (c.name === 'container-runtime' && (c.restarts > 0 || c.terminated))
      return `${step} ended before it was ready (its Docker API did not answer in time or at the version needed, or it could not run here)`;
    if (c.waiting?.reason === 'CrashLoopBackOff') return `${step} keeps crashing`;
  }
  return late
    ? 'The container runtime did not become ready in time (it needs Kubernetes 1.33 or later, and /dev/net/tun on the node)'
    : null;
}

/** Why a container waits that no waiting will cure. */
const FATAL_WAITING = new Set([
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
  'ErrImageNeverPull',
]);

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

const sink = (write: (chunk: Buffer) => void) =>
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      write(chunk);
      done();
    },
  });

/** The backend that runs sessions and commands as pods of the runner's namespace, with the Kubernetes API. */
export function createKubernetesBackend(options: KubernetesBackendOptions): KubernetesBackend {
  const { api, settings } = options;
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const { limits } = settings;
  const startTimeoutMs = options.startTimeoutMs ?? 5 * 60_000;
  const endTimeoutMs = options.endTimeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 500;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let instance: string | undefined;
  const podName = (kind: string) => `devailoop-${kind}-${randomBytes(6).toString('hex')}`;

  const images = options.images({
    instance: () => instance,
    checkSandbox: (reference) => checkSandboxOf(reference),
    imagesInUse: async () =>
      [...(await api.listPods(ownSelector(settings))), ...(await api.listPods(screenshotSelector(settings)))].flatMap(
        (pod) => pod.images,
      ),
  });

  /** Deletes a pod and its Secret; what is already gone is fine, and a failure is logged, not thrown. */
  const cleanUp = async (name: string, hasSecret: boolean) => {
    await api.deletePod(name).catch((error: Error) => log(`${name} could not be deleted: ${error.message}`));
    if (hasSecret)
      await api
        .deleteSecret(name)
        .catch((error: Error) => log(`the Secret ${name} could not be deleted: ${error.message}`));
  };

  /** Waits until the container runs (or has ended); throws why it cannot start, or when the pod is gone or the time is up. */
  async function waitStarted(name: string, stopped: () => boolean, runtime = false): Promise<PodStatus | null> {
    const began = Date.now();
    const until = began + startTimeoutMs;
    for (;;) {
      if (stopped()) return null;
      const status = await api.podStatus(name);
      if (!status) throw new Error('the pod was removed before it started');
      const unchecked = chainCheckFailure(status);
      if (unchecked) throw new ChainRefusedError(unchecked);
      const open = networkWaitFailure(status);
      if (open) throw open;
      if (status.started || status.terminated) return status;
      if (runtime) {
        const problem = runtimeStartProblem(status, Date.now() - began > (options.runtimeStartMs ?? RUNTIME_START_MS));
        if (problem) throw new RuntimeStartError(problem);
      }
      if (status.waiting && FATAL_WAITING.has(status.waiting.reason))
        throw new Error(`the pod could not start: ${status.waiting.reason}: ${firstLine(status.waiting.message)}`);
      if (Date.now() > until)
        throw new Error(
          `the pod did not start within ${Math.round(startTimeoutMs / 1000)} seconds${status.waiting ? ` (${status.waiting.reason})` : ''}`,
        );
      await wait(pollMs);
    }
  }

  /** How many processes the kernel has killed for memory in an engine pod's container (cgroup v2), or null when that cannot be read. */
  async function engineOomKills(name: string): Promise<number | null> {
    let out = '';
    try {
      const run = await api.exec(name, MEMORY_EVENTS_COMMAND, {
        stdout: sink((chunk) => void (out += chunk.toString('utf8'))),
        stderr: sink(() => {}),
      });
      return (await run.exit) === 0 ? oomKillCount(out) : null;
    } catch {
      return null;
    }
  }

  /** How the container ended, waiting for the kubelet to say. Null when the pod is gone or it did not say in time. */
  async function waitEnded(name: string): Promise<NonNullable<PodStatus['terminated']> | null> {
    const until = Date.now() + endTimeoutMs;
    while (Date.now() < until) {
      const status = await api.podStatus(name).catch(() => null);
      if (!status) return null;
      if (status.terminated) return status.terminated;
      await wait(pollMs);
    }
    return null;
  }

  const oomMessage = `The container ran out of memory at its limit of ${limits.memory} and was stopped. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.\n`;

  /**
   * Makes a pod and reports its output until it ends. A session is attached to (its stdin stays open); a command's log
   * is followed. The pod and its Secret are deleted at the end, and at once by `remove`, which is how a dropped connection
   * (the server aborts) ends it too.
   */
  function launch(input: {
    name: string;
    where: string;
    image: () => Promise<string | null>;
    pod: (image: string) => V1Pod;
    env: Record<string, string>;
    events: RunEvents;
    attach: boolean;
    /** The pod has a container runtime: its failure to start is a refusal of the runtime. */
    runtime?: boolean;
    /** Runs once the pod is made, alongside waiting for it to start (the bridge's key is delivered while the agent waits for the socket); its failure fails the run. */
    afterCreate?: () => Promise<void>;
  }): RunningContainer {
    const { name, events } = input;
    const stdin = new PassThrough();
    stdin.on('error', () => {});
    const hasSecret = Object.keys(input.env).length > 0;
    let removed = false;
    let created = false;
    let finished = false;
    let closeStream: () => void = () => {};
    const remove = () => {
      if (removed) return;
      removed = true;
      stdin.destroy();
      closeStream();
      if (created) void cleanUp(name, hasSecret);
    };
    /** Ends the run with one exit, whatever else is under way. */
    const finish = async (result: { code: number | null; signal: string | null; outOfMemory: boolean }) => {
      if (finished) return;
      finished = true;
      await cleanUp(name, hasSecret);
      events.exit(result);
    };
    /** A run removed before it ended is told as killed, which is what the server waits for. */
    const finishRemoved = () => finish({ code: null, signal: 'SIGKILL', outOfMemory: false });
    const fail = (message: string, refusal?: ContainerRuntimeRefusal) => {
      if (finished) return;
      if (removed) return void finishRemoved();
      finished = true;
      void cleanUp(name, hasSecret);
      events.error(message, refusal);
    };

    void (async () => {
      const image = await input.image();
      if (removed) return finishRemoved();
      if (!image) return fail(`the image is not in the registry`);
      if (hasSecret) await api.createSecret(envSecret(settings, name, input.env, instance));
      created = true;
      await api.createPod(input.pod(image));
      log(`${input.where} (${image})`);
      if (input.afterCreate)
        void input.afterCreate().catch((error: Error) =>
          fail(`The container runtime could not be started: ${error.message}`, {
            code: 'container-runtime-unavailable',
            reason: 'failed',
          }),
        );
      if (removed) return finishRemoved();
      const started = await waitStarted(name, () => removed, input.runtime);
      if (!started) return finishRemoved();
      let ended: () => void = () => {};
      const streamEnded = new Promise<void>((resolve) => (ended = resolve));
      const out = sink((chunk) => events.stdout(chunk));
      const err = sink((chunk) => events.stderr(chunk));
      let attached = false;
      if (input.attach && !started.terminated) {
        try {
          const stream = await api.attach(name, { stdin, stdout: out, stderr: err }, ended);
          closeStream = () => stream.close();
          if (removed) stream.close();
          attached = true;
        } catch (error) {
          // The program may have ended since: then its log is what it said, and attach is refused.
          const now = await api.podStatus(name).catch(() => null);
          if (!now?.terminated) throw error;
        }
      }
      if (attached) await streamEnded;
      else {
        // A command's log, or the log of a session whose program ended before attach: both streams together. A session's is
        // most likely the program's complaint, so it goes as stderr.
        const sinkOf = input.attach ? err : out;
        await api.logs(name, sinkOf).catch(() => {});
      }
      const terminated = await waitEnded(name);
      if (finished) return;
      log(`${name} ended (${terminated ? terminated.exitCode : 'unknown'})`);
      if (terminated?.oomKilled) events.stderr(Buffer.from(oomMessage));
      await finish({
        code: terminated ? terminated.exitCode : null,
        signal: terminated ? null : removed ? 'SIGKILL' : null,
        outOfMemory: terminated?.oomKilled ?? false,
      });
    })().catch((error: Error) =>
      error instanceof ChainRefusedError
        ? fail(error.message)
        : error instanceof NetworkWaitError
          ? fail(
              `Network check failed: ${error.message}. Nothing was run in the pod; see "Network policies" in docs/kubernetes-worker.md.`,
            )
          : error instanceof RuntimeStartError
            ? fail(`The container runtime could not be started: ${error.message}`, {
                code: 'container-runtime-unavailable',
                reason: 'failed',
              })
            : fail(`the pod ${name} could not be run: ${error.message}`),
    );

    return {
      name,
      write: (chunk) => void stdin.write(chunk),
      end: () => void stdin.end(),
      signal: (signal) => {
        if (signal === 'SIGKILL') return remove();
        // The pod's first process is the program itself, so it is the one to tell.
        const name_ = /^SIG[A-Z0-9]+$/.test(signal) ? signal.slice(3) : 'TERM';
        void api
          .exec(name, ['kill', `-${name_}`, '1'], { stdout: sink(() => {}), stderr: sink(() => {}) })
          .catch(() => {});
      },
      remove,
    };
  }

  const imageFor = (image: string | undefined) => () => images.reference(image || AGENT_BASE_IMAGE);

  /** The runtime pod's parts for page reading (DAIL-2649); none when the runtime is off here or the runner does not know its own image. */
  const runtimeBuilder: KubernetesPageReadingDeps['runtime'] = (() => {
    const configured = options.containerRuntime;
    const runnerImage = options.egressProxyImage?.trim();
    if (!configured || !('settings' in configured) || configured.settings.mode !== 'rootless' || !runnerImage)
      return undefined;
    const runtime = configured.settings;
    return {
      pod: ({ name, spec, proxy }) => {
        if (!spec.containerRuntime) return { problem: 'the session has no container runtime' };
        return runtimePod(settings, {
          name,
          instance,
          project: spec.project,
          image: runtime.image,
          cwd: spec.cwd,
          readOnly: !isCommandSpec(spec) && spec.readOnly === true,
          memory: runtime.memory,
          ...(runtime.cpus ? { cpus: runtime.cpus } : {}),
          disk: runtime.disk,
          runnerImage,
          ...(runtime.unconfined ? { unconfined: true } : {}),
          ...(spec.containerRuntime.minApiVersion ? { minApiVersion: spec.containerRuntime.minApiVersion } : {}),
          proxyEnv: pageReadingProxyEnv({ network: name, proxy }),
          ...(runtime.portForwardOff === undefined ? { portForward: true } : {}),
        });
      },
      secret: (name, token) =>
        envSecret(
          settings,
          name,
          { DEVAILOOP_RUNTIME_TOKEN: token, DEVAILOOP_RUNTIME_API: RUNTIME_API },
          instance,
          CONTAINER_RUNTIME_KIND,
        ),
      started: async (name, stopped) => {
        const refusal = { code: 'container-runtime-unavailable', reason: 'failed' } as const;
        try {
          const status = await waitStarted(name, stopped, true);
          if (!status) return null;
          if (status.terminated) return { problem: 'its pod ended as soon as it started', refusal };
          if (!status.ip) return { problem: 'its pod has no address', refusal };
          const portForwardOff = runtime.portForwardOff ?? (await portRangeProblem(name));
          return { ip: status.ip, ...(portForwardOff !== null ? { portForwardOff } : {}) };
        } catch (error) {
          if (error instanceof RuntimeStartError) return { problem: error.message, refusal };
          // The check of the working directory says why in its own words, and a link there may mean an escape: not a refusal of the runtime.
          if (error instanceof ChainRefusedError) return { problem: error.message };
          if (error instanceof NetworkWaitError) return { problem: `Network check failed: ${error.message}` };
          throw error;
        }
      },
    };
  })();

  /**
   * Whether the runtime pod's daemon publishes in the forward's range, read from its namespaces as on a Docker worker: null, or why
   * published ports are not forwarded. Never throws: the runtime works without the forward.
   */
  async function portRangeProblem(pod: string): Promise<string | null> {
    let out = '';
    let err = '';
    let stream: { close(): void } | undefined;
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    const read = async () => {
      const run = await api.exec(pod, ['sh', '-c', PORT_RANGE_SCRIPT, 'sh', 'rootless'], {
        container: 'container-runtime',
        stdout: sink((chunk) => (out += chunk.toString())),
        stderr: sink((chunk) => (err += chunk.toString())),
      });
      // Opened after the read was given up: nothing else would close it.
      if (over) run.close();
      else stream = run;
      return run.exit;
    };
    try {
      const code = await Promise.race([
        read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('no answer in time')),
            options.portRangeReadMs ?? PORT_RANGE_READ_MS,
          );
        }),
      ]);
      if (code === 0) return portForwardCheck('rootless', out);
      return `dockerd's port range could not be read (${firstLine(err) || 'no output'})`;
    } catch (error) {
      return `dockerd's port range could not be read (${firstLine((error as Error).message)})`;
    } finally {
      over = true;
      clearTimeout(timer);
      stream?.close();
    }
  }

  /** Hands a session pod's bridge the runtime's gate and the token, once it runs: by exec, with the key on its standard input (never in an argument, the pod's spec or the agent's environment). */
  async function deliverKey(pod: string, key: RuntimeKey): Promise<void> {
    const until = Date.now() + (options.runtimeStartMs ?? RUNTIME_START_MS);
    for (;;) {
      const status = await api.podStatus(pod);
      if (!status) throw new Error('the pod was removed before the runtime bridge started');
      if (status.init?.find((c) => c.name === BRIDGE_INIT)?.running) break;
      if (Date.now() > until) throw new Error('the runtime bridge did not start in time');
      await wait(pollMs);
    }
    const run = await api.exec(pod, DELIVER_KEY_COMMAND, {
      container: BRIDGE_INIT,
      // The third line is the docker client's configuration, with the runtime's proxy, never the session's.
      stdin: Readable.from([
        `${key.token}\n${key.gate}\n${dockerClientConfig({ network: pod, proxy: key.proxy })}\n${key.ports ? PORTS_KEY_LINE : ''}\n`,
      ]),
      stdout: sink(() => {}),
      stderr: sink(() => {}),
    });
    const code = await run.exit;
    if (code !== 0) throw new Error(`the runtime bridge did not receive its key (exit ${code ?? 'unknown'})`);
  }

  const runPageReading = createKubernetesPageReading({
    api,
    settings,
    log,
    instance: () => instance,
    proxyImage: () => options.egressProxyImage?.trim() || null,
    limit: options.pageReadingSessions ?? 8,
    refollowMs: options.pollMs,
    name: podName,
    waitStarted,
    forbidden: options.forbiddenTargets ?? [],
    runProbe: (pod, limitMs) => runCheck(pod, options.probeLimitMs ?? limitMs),
    ...(runtimeBuilder ? { runtime: runtimeBuilder } : {}),
    start: ({ name, net, spec, env, runtime }, events) => {
      const proxyEnv = { ...env, ...pageReadingProxyEnv(net) };
      if (isCommandSpec(spec)) {
        const parts = runtime ? runtimeParts() : undefined;
        return launch({
          name,
          where: `started ${name} in ${spec.cwd}, page reading through ${net.proxy} (command)`,
          image: imageFor(spec.image),
          pod: (image) =>
            commandPod(settings, {
              ...commandPodInput(name, spec, image),
              pageReading: true,
              hasEnv: true,
              ...(parts ? { runtime: parts } : {}),
            }),
          env: { ...proxyEnv, ...(runtime ? runtimeClientEnv(runtime) : {}) },
          events,
          attach: false,
          runtime: Boolean(spec.containerRuntime),
          ...(runtime ? { afterCreate: () => deliverKey(name, runtime) } : {}),
        });
      }
      return launch({
        name,
        where: `started ${name} in ${spec.cwd}, page reading through ${net.proxy}`,
        image: imageFor(spec.image),
        pod: (image) => sessionPod(settings, sessionPodInput(name, spec, image, true, net)),
        env: { ...proxyEnv, ...(spec.containerRuntime ? runtimeClientEnv(runtime) : {}) },
        events,
        attach: true,
        runtime: Boolean(spec.containerRuntime),
        ...(runtime ? { afterCreate: () => deliverKey(name, runtime) } : {}),
      });
    },
  });

  /**
   * The variables of a session or command with a runtime: the bridge's socket, the client's configuration beside it, and the port
   * forward's when the bridge carries published ports.
   */
  const runtimeClientEnv = (key?: RuntimeKey) => ({
    ...containerRuntimeEnv(),
    ...dockerClientConfigEnv(),
    ...(key?.ports ? portForwardEnv() : {}),
  });

  /** Why a session's container runtime is refused on this runner, or null. */
  function runtimeRefusal(): { message: string; refusal: ContainerRuntimeRefusal } | null {
    const configured = options.containerRuntime;
    const refuse = (message: string, reason: ContainerRuntimeRefusal['reason']) => ({
      message: `The container runtime is not available: ${message}`,
      refusal: { code: 'container-runtime-unavailable' as const, reason },
    });
    if (!configured || 'off' in configured)
      return refuse(
        configured
          ? configured.off
          : 'the operator has not enabled it (DEVAILOOP_CONTAINER_RUNTIME_IMAGE is not set on the runner)',
        configured?.reason ?? 'not-enabled',
      );
    if (configured.settings.mode !== 'rootless')
      return refuse('Kubernetes workers have no privileged runtime', 'not-supported');
    return null;
  }

  /** The bridge's parts of a pod that has a container runtime; the caller has checked that the runner can make them. */
  function runtimeParts() {
    return bridgeParts({ bridgeImage: options.egressProxyImage?.trim() ?? '' });
  }

  function commandPodInput(name: string, spec: CommandSpec, image: string) {
    return {
      name,
      project: spec.project,
      image,
      instance,
      cwd: spec.cwd,
      script: spec.script,
      allowedDomains: spec.allowedDomains,
      denyRead: spec.denyRead,
      ...(spec.denyWrite ? { denyWrite: spec.denyWrite } : {}),
      ...(spec.ticketHome ? { ticketHome: true } : {}),
    };
  }

  function sessionPodInput(
    name: string,
    spec: SessionSpec,
    image: string,
    pageReading: boolean,
    net?: PageReadingNetwork,
  ) {
    const configured = options.containerRuntime;
    const runtime =
      spec.containerRuntime && net && configured && 'settings' in configured && options.egressProxyImage?.trim()
        ? bridgeParts({ bridgeImage: options.egressProxyImage.trim() })
        : undefined;
    return {
      ...(runtime ? { runtime } : {}),
      ...(options.egressProxyImage?.trim() ? { runnerImage: options.egressProxyImage.trim() } : {}),
      name,
      project: spec.project,
      image,
      instance,
      cwd: spec.cwd,
      args: spec.args,
      profile: spec.profile,
      readOnly: spec.readOnly,
      ...(spec.ticketHome ? { ticketHome: true } : {}),
      ...(spec.transcripts ? { transcripts: spec.transcripts } : {}),
      hasEnv: Object.keys(spec.env).length > 0 || pageReading,
      ...(pageReading ? { pageReading } : {}),
    };
  }

  /** Runs a pod of one of the checks to its end, and returns what it wrote and how it ended, or why the pod could not run. */
  async function runCheck(
    pod: V1Pod,
    limitMs?: number,
  ): Promise<{ code: number | null; output: string } | { problem: string; open?: string[] }> {
    const name = pod.metadata?.name ?? '';
    try {
      await api.createPod(pod);
      const started = await waitStarted(name, () => false);
      if (!started) return { problem: 'the pod did not start' };
      let output = '';
      // The time limit counts from the container's start.
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'late'>((resolve) => {
        if (limitMs) timer = setTimeout(() => resolve('late'), limitMs);
      });
      const finished = (async () => {
        await api.logs(
          name,
          sink((chunk) => {
            if (output.length < 100_000) output += chunk.toString('utf8');
          }),
        );
        return waitEnded(name);
      })();
      finished.catch(() => {});
      const ended = await Promise.race([finished, timedOut]).finally(() => clearTimeout(timer));
      if (ended === 'late') return { problem: `it took longer than ${Math.round((limitMs ?? 0) / 1000)} seconds` };
      return { code: ended?.exitCode ?? null, output };
    } catch (error) {
      const open = error instanceof NetworkWaitError ? error.open : [];
      return { problem: (error as Error).message, ...(open.length ? { open } : {}) };
    } finally {
      await cleanUp(name, false);
    }
  }

  // A passing sandbox check is remembered per image digest; a failure is not, since the node may be fixed meanwhile.
  const sandboxChecks = new Map<string, Promise<SandboxCheckReply>>();
  function checkSandboxOf(reference: string): Promise<SandboxCheckReply> {
    let check = sandboxChecks.get(reference);
    if (!check) {
      check = runCheck(sandboxCheckPod(settings, { name: podName('check'), image: reference, instance })).then(
        (result): SandboxCheckReply => {
          if ('problem' in result)
            return { available: false, reason: `The sandbox check could not run in a pod: ${result.problem}` };
          return sandboxCheckReply(result.code, result.output, limits, log, 'kubernetes');
        },
      );
      sandboxChecks.set(reference, check);
      const forget = () => {
        if (sandboxChecks.get(reference) === check) sandboxChecks.delete(reference);
      };
      void check.then((reply) => {
        if (!reply.available) forget();
      }, forget);
    }
    return check;
  }

  /** Runs the screenshot pod for these pages and reads its answer. The time limit counts from the container's start. */
  function runScreenshots(
    image: string,
    variants: { html: string }[],
    signal: AbortSignal,
  ): Promise<{ stdout: string; stopped?: string } | { problem: string }> {
    type Result = { stdout: string; stopped?: string } | { problem: string };
    const name = podName('screenshot');
    return new Promise<Result>((resolve) => {
      const stdin = new PassThrough();
      stdin.on('error', () => {});
      let stdout = '';
      let stderr = '';
      let settled = false;
      let created = false;
      let timer: NodeJS.Timeout | undefined;
      let closeStream: () => void = () => {};
      const finish = (result: Result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        stdin.destroy();
        closeStream();
        if (created) void cleanUp(name, false);
        resolve(result);
      };
      const onAbort = () => finish({ problem: 'The request was given up on.' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) return onAbort();
      const out = sink((chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_SCREENSHOT_OUTPUT_BYTES)
          finish({ stdout, stopped: 'the screenshots were too large and the tool was stopped before it' });
      });
      const err = sink((chunk) => void (stderr = (stderr + chunk.toString('utf8')).slice(-2000)));
      void (async () => {
        created = true;
        await api.createPod(screenshotPod(settings, { name, image, instance }));
        // Given up while the pod was being created: `finish` deleted a pod that did not exist yet.
        if (settled) return void cleanUp(name, false);
        log(`started ${name} (${image})`);
        const started = await waitStarted(name, () => settled);
        if (!started) return void cleanUp(name, false);
        // On the time limit or the output cap, what was already screenshotted is kept: only the rest falls back.
        timer = setTimeout(
          () => finish({ stdout, stopped: 'the screenshot tool took too long and was stopped before it' }),
          options.screenshotLimitMs ?? screenshotRunLimitMs(variants.length),
        );
        let ended: () => void = () => {};
        const streamEnded = new Promise<void>((resolve) => (ended = resolve));
        let attached = false;
        if (!started.terminated) {
          try {
            const stream = await api.attach(name, { stdin, stdout: out, stderr: err }, ended);
            closeStream = () => stream.close();
            if (settled) stream.close();
            attached = true;
            stdin.end(screenshotInput(variants));
          } catch (error) {
            // The program may have ended since: then its log is what it said, and attach is refused.
            const now = await api.podStatus(name).catch(() => null);
            if (!now?.terminated) throw error;
          }
        }
        if (attached) await streamEnded;
        else await api.logs(name, out).catch(() => {});
        const terminated = await waitEnded(name);
        if (terminated?.oomKilled) return finish({ problem: 'The screenshot tool ran out of memory and was stopped.' });
        if (terminated?.exitCode === 0) return finish({ stdout });
        const why =
          firstLine(stderr) || (terminated ? `exit ${terminated.exitCode}` : 'its pod did not say how it ended');
        finish({ problem: `The screenshot tool failed: ${why}` });
      })().catch((error: Error) =>
        finish({ problem: `The screenshot pod ${name} could not be run: ${error.message}` }),
      );
    });
  }

  return {
    async networkProbe(targets) {
      const image = options.egressProxyImage?.trim();
      if (!image) return { problem: 'the runner does not know its own image (DEVAILOOP_RUNNER_IMAGE)' };
      const result = await runCheck(
        egressPod(settings, {
          name: podName('probe'),
          image,
          instance,
          role: 'network-probe',
          env: { DEVAILOOP_EGRESS_FORBIDDEN: targets.join(',') },
        }),
        60_000,
      );
      // A probe pod whose own wait ran out found the same as the probe would: a pod with a session's labels reaching these.
      if ('problem' in result) return result.open ? { reached: result.open } : result;
      try {
        const failures = (
          JSON.parse(result.output.trim().split('\n').pop() ?? '') as { failures: { check?: string; detail: string }[] }
        ).failures;
        if (result.code !== 0 || !Array.isArray(failures)) throw new Error('no result');
        const unresolved = failures.filter((failure) => failure.check === 'unresolved');
        if (unresolved.length > 0)
          return { problem: `the probe could not try ${unresolved.map((failure) => failure.detail).join(', ')}` };
        return { reached: failures.map((failure) => failure.detail.replace(/^reached /, '')) };
      } catch {
        return { problem: `the probe pod gave no result (exit ${result.code})` };
      }
    },
    kind: 'kubernetes',
    containerRuntimeMode: runtimeBuilder ? 'rootless' : 'none',
    memoryLimit: limits.memory,
    defaultImage: AGENT_BASE_IMAGE,

    environmentImageProblem: (image, projectId, project) => images.environmentImageProblem(image, projectId, project),

    runSession(spec: SessionSpec, events) {
      const name = podName('session');
      const refused = spec.containerRuntime ? runtimeRefusal() : null;
      if (refused) {
        queueMicrotask(() => events.error(refused.message, refused.refusal));
        return { name, write: () => undefined, end: () => undefined, signal: () => undefined, remove: () => undefined };
      }
      if (spec.pageReading) return runPageReading(spec, events);
      return launch({
        name,
        where: `started ${name} in ${spec.cwd}`,
        image: imageFor(spec.image),
        pod: (image) => sessionPod(settings, sessionPodInput(name, spec, image, false)),
        env: spec.env,
        events,
        attach: true,
      });
    },

    runCommand(spec: CommandSpec, events) {
      const name = podName('command');
      const refused = spec.containerRuntime ? runtimeRefusal() : null;
      if (refused) {
        queueMicrotask(() => events.error(refused.message, refused.refusal));
        return { name, write: () => undefined, end: () => undefined, signal: () => undefined, remove: () => undefined };
      }
      if (spec.pageReading) return runPageReading(spec, events);
      return launch({
        name,
        where: `started ${name} in ${spec.cwd}`,
        image: imageFor(spec.image),
        pod: (image) => commandPod(settings, commandPodInput(name, spec, image)),
        env: {},
        events,
        attach: false,
      });
    },

    async startEngineContainer(spec: EngineContainerSpec, signal, onEnded) {
      const name = podName('engine');
      let gone = false;
      let ready = false;
      /** Whether the kubelet says the pod was killed for memory; null when it did not get to say. */
      let endedForMemory: (oomKilled: boolean | null) => void = () => {};
      const endVerdict = new Promise<boolean | null>((resolve) => (endedForMemory = resolve));
      const remove = () => {
        if (gone) return;
        gone = true;
        endedForMemory(null);
        void cleanUp(name, false);
      };
      const onAbort = () => {
        if (!gone) log(`${name}: the worker went away, removing the pod`);
        remove();
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) return null;
      try {
        const image = await images.reference(spec.image || AGENT_BASE_IMAGE);
        if (!image) return { problem: 'the image is not in the registry' };
        if (gone) return null;
        await api.createPod(
          engineContainerPod(settings, {
            ...(options.egressProxyImage?.trim() ? { runnerImage: options.egressProxyImage.trim() } : {}),
            name,
            project: spec.project,
            image,
            instance,
            cwd: spec.cwd,
            readOnly: spec.readOnly,
            ...(spec.ticketHome ? { ticketHome: true } : {}),
          }),
        );
        log(`started ${name} in ${spec.cwd} (${image})${spec.readOnly ? ', read-only' : ''}`);
        const started = await waitStarted(name, () => gone);
        if (!started) return null;
        if (started.terminated) {
          remove();
          return { problem: 'the pod ended as soon as it started' };
        }
      } catch (error) {
        remove();
        return gone && signal.aborted ? null : { problem: (error as Error).message };
      }
      ready = true;
      // The pod ending on its own (it was deleted, evicted or its node went away) ends the lease.
      void (async () => {
        while (!gone) {
          await wait(Math.max(pollMs, 2000));
          const status = await api.podStatus(name).catch(() => undefined);
          if (status === undefined) continue;
          if (gone) return;
          if (status === null || status.terminated) {
            log(`${name} ended`);
            const oomKilled = status?.terminated?.oomKilled ?? null;
            endedForMemory(oomKilled);
            remove();
            if (ready) onEnded({ outOfMemory: oomKilled === true });
          }
        }
      })();
      const container: EngineContainer = {
        name,
        remove,
        exec: (exec: EngineExecSpec, events) => {
          const pidFile = execPidFile(randomBytes(6).toString('hex'));
          let exited = false;
          let killed = false;
          // How many processes the kernel had killed in the pod's container for memory when the command started.
          void engineOomKills(name).then((before) => {
            // Given up on before the command was started: it never runs.
            if (killed) {
              exited = true;
              return events.exit({ code: null, signal: 'SIGKILL', outOfMemory: false });
            }
            log(`started a command in ${name}`);
            const started = api.exec(name, engineExecCommand({ ...exec, pidFile }), {
              stdout: sink((chunk) => events.stdout(chunk)),
              stderr: sink((chunk) => events.stderr(chunk)),
            });
            started.then(
              (run) => {
                if (killed) run.close();
                void run.exit.then(async (code) => {
                  if (exited) return;
                  exited = true;
                  const memory =
                    code === 0
                      ? { outOfMemory: false }
                      : await commandRanOutOfMemory(before, () => engineOomKills(name), endVerdict);
                  events.exit({ code, signal: null, ...memory });
                });
              },
              (error: Error) => {
                if (exited) return;
                exited = true;
                events.error(`the command could not be run in the pod: ${error.message}`);
              },
            );
          });
          // Only this command's process group; the pod stays for the session's next command. Asked for before the
          // group leader has written its pid, the kill finds nothing, so it is asked again until the command has ended.
          const killGroup = () => {
            const killCommand = engineExecKillArgs(name, pidFile).slice(2);
            void api.exec(name, killCommand, { stdout: sink(() => {}), stderr: sink(() => {}) }).catch(() => {});
          };
          const kill = () => {
            if (killed) return;
            killed = true;
            const again = setInterval(() => {
              if (exited) return clearInterval(again);
              killGroup();
            }, 500);
            again.unref();
            killGroup();
          };
          return { kill };
        },
      };
      return container;
    },

    async checkSandbox(image) {
      const wanted = image || AGENT_BASE_IMAGE;
      const reference = await images.reference(wanted);
      if (!reference) return { available: false, reason: `The Agent's image ${wanted} is not in the registry yet.` };
      return checkSandboxOf(reference);
    },

    async checkLocalLlm(request) {
      const started = Date.now();
      const reference = await images.reference(AGENT_BASE_IMAGE);
      if (!reference)
        return { ok: false, kind: 'unreachable', detail: `${AGENT_BASE_IMAGE} is not in the registry yet` };
      const result = await runCheck(
        localLlmCheckPod(settings, { name: podName('llm-check'), image: reference, instance, ...request }),
      );
      if ('problem' in result) return { ok: false, kind: 'unreachable', detail: result.problem };
      // The log has both streams; curl says nothing on stderr when it succeeds.
      return localLlmReply({ code: result.code, stdout: result.output, stderr: result.output }, request.model, started);
    },

    async checkUrl(request) {
      const reference = await images.reference(AGENT_BASE_IMAGE);
      if (!reference) return { kind: 'not-run', reason: 'runner' };
      const result = await runCheck(
        urlCheckPod(settings, {
          // The kind of the sandbox check's pod: the chart's admission policy allows no other, and is updated apart from the runner.
          name: podName('check'),
          image: reference,
          instance,
          url: request.url,
          allowedDomains: request.allowedDomains,
        }),
        90_000,
      );
      if ('problem' in result) {
        log(`the test of a URL could not run in a pod: ${result.problem}`);
        return { kind: 'not-run', reason: 'runner' };
      }
      return readUrlCheckOutput(request.url, result.output);
    },

    buildEnvironmentImage: (input, context) => images.buildEnvironmentImage(input, context),
    pruneEnvironmentImages: (keep) => images.pruneEnvironmentImages(keep),
    ensureAgentBase: (input, context) => images.ensureAgentBase(input, context),
    baseImageId: () => images.baseImageId(),

    async screenshot(input, { onPulling, signal }): Promise<ScreenshotReply> {
      const found = options.screenshotImage?.() ?? {
        problem: 'this runner has no published version, so it does not know which screenshot image to use',
      };
      if ('problem' in found) return { ok: false, reason: found.problem };
      const copy = await images.screenshotImage(found.image, onPulling, signal);
      if ('problem' in copy) return { ok: false, reason: copy.problem };
      const ran = await runScreenshots(copy.reference, input.variants, signal);
      if ('problem' in ran) return { ok: false, reason: ran.problem };
      return {
        ok: true,
        pulledMs: copy.pulledMs,
        results: screenshotResults(ran.stdout, input.variants.length, ran.stopped),
      };
    },

    async bindInstance(wanted) {
      // Pods of any runner in the namespace carry the session label; those of another instance are not ours to share with.
      const others = new Set<string>();
      for (const pod of await api.listPods(anySessionSelector))
        if (pod.instance && pod.instance !== labelValue(wanted)) others.add(pod.instance);
      for (const image of await images.otherInstances(wanted)) others.add(image);
      if (others.size > 0) return sharedWithOtherInstance(others);
      instance = wanted;
      return null;
    },

    async removeLeftovers() {
      const selector = ownSelector(settings);
      const pods = [...(await api.listPods(selector)), ...(await api.listPods(screenshotSelector(settings)))];
      await Promise.all(pods.map((pod) => api.deletePod(pod.name)));
      // A session's Secret is named like its pod; the runner cannot list Secrets. Those of other leftovers go with the old runner pod.
      await Promise.all(pods.map((pod) => api.deleteSecret(pod.name)));
      return { containers: pods.length, images: await images.removeLeftoverCandidates(), baseImages: 0 };
    },

    async busyReason() {
      // The short-lived probe pods (self-tests and the network check) are not work.
      const pods = [
        ...(await api.listPods(ownSelector(settings))),
        ...(await api.listPods(screenshotSelector(settings))),
      ].filter((pod) => !pod.name.includes('-probe-'));
      return pods.length > 0 ? 'a session, command, engine or screenshot pod is still running' : null;
    },
  };
}
