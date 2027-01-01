import { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import type { ContainerRuntimeRefusal } from '../protocol';
import { type CommandSpec, type RunEvents, type RunningContainer, type SessionSpec, isCommandSpec } from '../backend';
import { EGRESS_MEMORY_MIB, EGRESS_RUNTIME_MEMORY_MIB, type PageReadingNetwork, egressProxyEnv } from '../docker-args';
import { RUNTIME_GATE_PORT, hostAllowed, modelEndpointOf } from '@devailoop/runner-shared/egress';
import { egressProxyEndedMessage } from '../out-of-memory';
import type { PageReadingUnavailableReason } from '../protocol';
import type { KubeApi } from './api';
import { type PodSettings, egressPod } from './pod-spec';

/** How long the proxy has to begin listening, and the self-test to answer. */
const PROXY_START_MS = 20_000;
/** What a session pod's bridge is given once it runs: the runtime's gate, the token it asks for, and the runtime's proxy. */
export interface RuntimeKey {
  gate: string;
  token: string;
  proxy: string;
  /** Published ports are forwarded: the bridge makes their socket, and the session gets the forward's variables. */
  ports: boolean;
}

export const PROBE_LIMIT_MS = 30_000;

const SEE_DOCS = 'see docs/kubernetes-worker.md';

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

export interface KubernetesPageReadingDeps {
  api: Pick<KubeApi, 'createPod' | 'deletePod' | 'createSecret' | 'deleteSecret' | 'logs' | 'podStatus'>;
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'workerNode' | 'networkWait'>;
  log: (line: string) => void;
  instance: () => string | undefined;
  /** The runner's own image, which the proxy and the self-test run in; null when it is not known. */
  proxyImage: () => string | null;
  /** The most page-reading sessions at once. */
  limit: number;
  /** How long to wait before following the proxy's log again when the stream ended with the pod still running. */
  refollowMs?: number;
  name: (kind: string) => string;
  /** Waits until the pod's container runs; throws why it cannot, null when `stopped` says so. */
  waitStarted: (name: string, stopped: () => boolean) => Promise<unknown>;
  /** Addresses (`host:port`) that the self-test must find unreachable, besides its own checks. */
  forbidden?: string[];
  /** Runs the self-test pod to its end (and deletes it): its output, or why it could not run. */
  runProbe: (
    pod: ReturnType<typeof egressPod>,
    limitMs: number,
  ) => Promise<{ code: number | null; output: string } | { problem: string }>;
  /**
   * The session's container runtime, which runs in a pod of its own on a network that reaches only a proxy with the Project's
   * site list and no model endpoint (DAIL-2649); absent when this runner cannot start one.
   */
  runtime?: {
    /** The runtime pod for a session, whose sidecar uses the runtime's proxy at `proxy`; or why it cannot be made. */
    pod(input: { name: string; spec: SessionSpec | CommandSpec; proxy: string }): V1Pod | { problem: string };
    /** The Secret the runtime pod's gate reads its token from (named like the pod). */
    secret(name: string, token: string): V1Secret;
    /**
     * Waits until the runtime pod's sidecar answers and its gate runs; its address (and why its published ports are not forwarded,
     * when they are not), or why it did not start (or null when `stopped`).
     */
    started(
      name: string,
      stopped: () => boolean,
    ): Promise<{ ip: string; portForwardOff?: string } | { problem: string; refusal?: ContainerRuntimeRefusal } | null>;
  };
  /**
   * Starts the pod of a session or of a command (a Test step's), with the proxy variables in its environment; `name` is the name
   * it must have. The pod is labelled so that the chart's page-reading policy, which lets it reach the proxy only, applies to it.
   * With a runtime, `runtime` is what its bridge is given once it runs (the gate's address and the token): not in the pod's spec
   * or environment. A command ends through `events` as a session does, and the pods made here are deleted when it does.
   */
  start(
    input: {
      name: string;
      net: PageReadingNetwork;
      env: Record<string, string>;
      spec: SessionSpec | CommandSpec;
      runtime?: RuntimeKey;
    },
    events: RunEvents,
  ): RunningContainer;
}

/** Why a probe found a network open that a missing NetworkPolicy would leave open (the chart older than the runner). */
const OPEN_NETWORK_CHECKS = new Set(['direct IPv4', 'direct IPv6', 'external DNS', 'direct connection']);

/**
 * Runs a page-reading session on Kubernetes: the session's own egress proxy in a pod of its own (a sidecar would share the
 * session's network, which no policy can split), the self-test in a pod with the session pod's labels, and only then the
 * session's pod, whose NetworkPolicy lets it reach the proxy and nothing else. The pods made here are deleted on every way
 * the session can end. The session is not run unless the self-test finds the network closed; the refusal says why.
 */
export function createKubernetesPageReading(deps: KubernetesPageReadingDeps) {
  const { api, log } = deps;
  let active = 0;

  return function run(spec: SessionSpec | CommandSpec, events: RunEvents): RunningContainer {
    const command = isCommandSpec(spec);
    const sessionName = deps.name(command ? 'command' : 'session');
    const proxyName = deps.name('proxy');
    const probeName = deps.name('probe');
    // A session with a container runtime also has a proxy and a self-test for the runtime's network, and the runtime's pod.
    const runtimeProxyName = deps.name('proxy');
    const runtimeProbeName = deps.name('probe');
    const runtimeName = deps.name('runtime');
    const queued: Buffer[] = [];
    let queuedEnd = false;
    let real: RunningContainer | undefined;
    let stopped = false;
    let finished = false;
    let counted = false;
    let made = false;
    let madeRuntime = false;
    let lost = false;
    let proxyDied = false;
    let cleaning: Promise<void> | undefined;

    const cleanup = () =>
      (cleaning ??= (async () => {
        const names = [
          ...(made ? [proxyName, probeName] : []),
          ...(madeRuntime ? [runtimeName, runtimeProxyName, runtimeProbeName] : []),
        ];
        await Promise.all(names.map((name) => api.deletePod(name).catch(() => undefined)));
        if (madeRuntime) await api.deleteSecret(runtimeName).catch(() => undefined);
        if (counted) active--;
        counted = false;
      })());

    const end = async (done: () => void) => {
      if (finished) return;
      finished = true;
      await cleanup();
      done();
    };
    const refuse = (reason: PageReadingUnavailableReason, message: string) =>
      end(() => events.error(`${message}; ${SEE_DOCS}.`, { code: 'page-reading-unavailable', reason }));
    const stoppedExit = () => end(() => events.exit({ code: null, signal: 'SIGKILL', outOfMemory: false }));
    // After each step of the set-up: ends it when the session was cancelled or its proxy died.
    const halted = () =>
      proxyDied
        ? refuse('check-failed', 'Network check failed: the egress proxy ended during the self-test')
        : stopped
          ? stoppedExit()
          : undefined;

    /**
     * Makes a proxy pod and waits until it says where it listens, then follows its log. When it ends after that, the session lost
     * its way out (or, before its session pod started, the set-up is stopped).
     */
    async function startProxy(input: {
      name: string;
      role: 'proxy' | 'runtime-proxy';
      image: string;
      instance: string | undefined;
      env: Record<string, string>;
      memory: string;
      /** Which proxy the session's stderr names when it ends. */
      what?: string;
    }): Promise<{ address: string } | { failure: string }> {
      let ready = false;
      await api.createPod(
        egressPod(deps.settings, {
          name: input.name,
          image: input.image,
          instance: input.instance,
          role: input.role,
          env: input.env,
        }),
      );
      if (stopped || proxyDied) return { failure: 'stopped' };
      try {
        await deps.waitStarted(input.name, () => stopped);
      } catch (error) {
        return { failure: `the egress proxy pod did not start: ${(error as Error).message}` };
      }
      if (stopped || proxyDied) return { failure: 'stopped' };

      // The proxy's log: its first line says where it listens, then each decision is a line. It ends with the proxy.
      let address: string | undefined;
      let heard: ((found: string | null) => void) | undefined;
      let buffered = '';
      let lastLine = '';
      const lines = new Writable({
        write(chunk: Buffer, _encoding, done) {
          buffered += chunk.toString('utf8');
          let at: number;
          while ((at = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, at).trim();
            buffered = buffered.slice(at + 1);
            if (!line) continue;
            const listening = /^\{"event":"listening".*"address":"([^"]+)"/.exec(line);
            if (listening && !address) {
              address = listening[1];
              heard?.(address ?? null);
            } else {
              lastLine = line;
              log(`${sessionName} egress ${line}`);
            }
          }
          done();
        },
      });
      const ended = (killed: boolean) => {
        heard?.(null);
        if (!ready || finished) return;
        if (!real) {
          proxyDied = true;
          return;
        }
        // The session lost its way out: its network stays closed, and the session ends.
        lost = true;
        events.stderr(Buffer.from(egressProxyEndedMessage(killed, killed ? input.memory : undefined, input.what)));
        real.remove();
      };
      // A followed log can end while the pod still runs (a dropped connection, an idle timeout): only the pod's end is the proxy's.
      const follow = (): void => {
        buffered = '';
        api.logs(input.name, lines).then(afterStream, afterStream);
      };
      const afterStream = async (): Promise<void> => {
        if (finished) return;
        const status = await api.podStatus(input.name).catch(() => undefined);
        if (finished) return;
        if (status === null || status?.terminated) return ended(status?.terminated?.oomKilled === true);
        await new Promise((resolve) => setTimeout(resolve, deps.refollowMs ?? 1000));
        if (!finished) follow();
      };
      follow();
      const listening = await new Promise<string | null>((resolve) => {
        if (address) return resolve(address);
        const timer = setTimeout(() => resolve(null), PROXY_START_MS);
        heard = (found) => {
          clearTimeout(timer);
          resolve(found);
        };
      });
      if (!listening) return { failure: `the egress proxy did not start${lastLine ? `: ${firstLine(lastLine)}` : ''}` };
      ready = true;
      return { address: listening };
    }

    /** Runs a self-test pod and says what it found: null when the network is as it must be, else the refusal's reason and message. */
    async function selfTest(
      pod: ReturnType<typeof egressPod>,
      where: string,
    ): Promise<{ reason: PageReadingUnavailableReason; message: string } | null> {
      const probed = await deps.runProbe(pod, PROBE_LIMIT_MS);
      let failures: { check?: string; reason: PageReadingUnavailableReason; detail: string }[];
      try {
        if ('problem' in probed) throw new Error(probed.problem);
        const last = probed.output.trim().split('\n').pop() ?? '';
        failures = (JSON.parse(last) as { failures: typeof failures }).failures;
        if (probed.code !== 0 || !Array.isArray(failures)) throw new Error('no result');
      } catch (error) {
        return {
          reason: 'check-failed',
          message: `Network check failed: ${where}the self-test did not run (${firstLine((error as Error).message)})`,
        };
      }
      const failed = failures[0];
      if (!failed) return null;
      if (failed.reason === 'model-unreachable')
        return { reason: 'model-unreachable', message: `Not reachable: ${failed.detail}` };
      // An open network on the runtime's pods most likely means a chart older than the runner, which has no policy for them.
      const hint =
        where && failures.some((f) => f.check && OPEN_NETWORK_CHECKS.has(f.check))
          ? ". Its pods are not under a NetworkPolicy: if the runner was updated, update the Helm chart to the same version (it adds NetworkPolicies for the container runtime's pods)"
          : '';
      return { reason: 'check-failed', message: `Network check failed: ${where}${failed.detail}${hint}` };
    }

    void (async () => {
      await Promise.resolve();
      if (active >= deps.limit)
        return refuse(
          'busy',
          `Busy: ${active} page-reading sessions and commands are already running on this runner, its limit (DEVAILOOP_PAGE_READING_SESSIONS is ${deps.limit})`,
        );
      active++;
      counted = true;
      // A command (a Test step's) calls no model: its proxy has none, and its self-test leaves that check out.
      const model = isCommandSpec(spec) ? undefined : (modelEndpointOf(spec.env) ?? undefined);
      if (!model && !isCommandSpec(spec))
        return refuse(
          'not-configured',
          'Not configured: ANTHROPIC_BASE_URL is not a usable URL, so the egress proxy cannot be told which model endpoint to allow',
        );
      const image = deps.proxyImage();
      if (!image)
        return refuse(
          'not-configured',
          "Not configured: the runner does not know its own image to run the egress proxy in (set DEVAILOOP_RUNNER_IMAGE or DEVAILOOP_EGRESS_PROXY_IMAGE to the runner's image)",
        );
      const instance = deps.instance();
      const setupFailed = (what: string) =>
        refuse('not-configured', `Not configured: the page-reading network could not be set up: ${what}`);
      if (spec.containerRuntime && !deps.runtime)
        return end(() =>
          events.error('The container runtime is not available: this runner cannot start one', {
            code: 'container-runtime-unavailable',
            reason: 'not-supported',
          }),
        );

      made = true;
      const sites = spec.pageReading?.sites ?? [];
      const started = await startProxy({
        name: proxyName,
        role: 'proxy',
        image,
        instance,
        env: egressProxyEnv({ session: sessionName, sites, model }),
        memory: `${EGRESS_MEMORY_MIB}m`,
      });
      {
        const h = halted();
        if (h) return h;
      }
      if ('failure' in started) return setupFailed(started.failure);

      const net: PageReadingNetwork = { network: proxyName, proxy: started.address };
      const failedCheck = await selfTest(
        egressPod(deps.settings, {
          name: probeName,
          image,
          instance,
          role: 'probe',
          env: {
            DEVAILOOP_EGRESS_PROXY: net.proxy,
            DEVAILOOP_EGRESS_MODEL: model ? `${model.host}:${model.port}` : '',
            ...(deps.forbidden?.length ? { DEVAILOOP_EGRESS_FORBIDDEN: deps.forbidden.join(',') } : {}),
          },
        }),
        '',
      );
      {
        const h = halted();
        if (h) return h;
      }
      if (failedCheck) return refuse(failedCheck.reason, failedCheck.message);

      // The container runtime's own pod, on its own network: a child container is NATed to the address of the pod it runs in, so in
      // the session's pod no rule could tell it from the session, and the session's proxy tunnels to the model endpoint (with its
      // own API key, a child could post the working copy there; with a Local LLM, the address check is skipped for it). The runtime
      // pod's policy reaches a proxy with the Project's site list and no model endpoint, and the session pod reaches the runtime
      // only through its gate, which asks for a token only this session's pod is given (DAIL-2649).
      let runtimeKey: RuntimeKey | undefined;
      if (spec.containerRuntime && deps.runtime) {
        const runtimeSetupFailed = (detail: string) =>
          refuse('not-configured', `Not configured: the container runtime's network could not be set up: ${detail}`);
        madeRuntime = true;
        const runtimeProxy = await startProxy({
          name: runtimeProxyName,
          role: 'runtime-proxy',
          image,
          instance,
          env: egressProxyEnv({ session: sessionName, sites, model: undefined }),
          memory: `${EGRESS_RUNTIME_MEMORY_MIB}m`,
          what: "the container runtime's egress proxy",
        });
        {
          const h = halted();
          if (h) return h;
        }
        if ('failure' in runtimeProxy) return runtimeSetupFailed(runtimeProxy.failure);
        // The model endpoint must be refused there, unless the Project's own site list names it; and the session's proxy must be
        // out of direct reach, so a runtime pod that is on the session's network by mistake fails the session.
        const refused =
          !model || hostAllowed(model.host, model.port, { sites }).allowed ? '' : `${model.host}:${model.port}`;
        const failedRuntimeCheck = await selfTest(
          egressPod(deps.settings, {
            name: runtimeProbeName,
            image,
            instance,
            role: 'runtime-probe',
            env: {
              DEVAILOOP_EGRESS_PROXY: runtimeProxy.address,
              DEVAILOOP_EGRESS_MODEL: '',
              // Its pods may ask the cluster's DNS, which the daemon's child containers use (the chart's policy).
              DEVAILOOP_EGRESS_DNS: 'open',
              DEVAILOOP_EGRESS_FORBIDDEN: [net.proxy, ...(deps.forbidden ?? [])].join(','),
              ...(refused ? { DEVAILOOP_EGRESS_REFUSED: refused } : {}),
            },
          }),
          "the container runtime's network: ",
        );
        {
          const h = halted();
          if (h) return h;
        }
        if (failedRuntimeCheck) return refuse(failedRuntimeCheck.reason, failedRuntimeCheck.message);

        const token = randomBytes(32).toString('hex');
        const pod = deps.runtime.pod({ name: runtimeName, spec, proxy: runtimeProxy.address });
        if ('problem' in pod)
          return end(() =>
            events.error(`The container runtime could not be started: ${pod.problem}`, {
              code: 'container-runtime-unavailable',
              reason: 'failed',
            }),
          );
        // The Secret first (the gate takes its token from it); both are deleted with the session.
        await api.createSecret(deps.runtime.secret(runtimeName, token));
        await api.createPod(pod);
        log(`${sessionName}: container runtime in the pod ${runtimeName}, through the proxy pod ${runtimeProxyName}`);
        {
          const h = halted();
          if (h) return h;
        }
        const up = await deps.runtime.started(runtimeName, () => stopped);
        {
          const h = halted();
          if (h) return h;
        }
        if (!up || 'problem' in up)
          return end(() =>
            events.error(
              !up
                ? 'The container runtime was stopped'
                : up.refusal
                  ? `The container runtime could not be started: ${up.problem}`
                  : up.problem,
              up ? up.refusal : { code: 'container-runtime-unavailable', reason: 'failed' },
            ),
          );
        // The runtime works without the forward: the Run is told why it has none, as on a Docker worker.
        const { portForwardOff } = up;
        if (portForwardOff !== undefined) {
          log(`${sessionName}: the port forward is off: ${portForwardOff}`);
          if (command)
            events.stderr(
              Buffer.from(
                `Published ports are not reachable from the shell: ${portForwardOff}; run clients inside a container instead\n`,
              ),
            );
          else events.notice?.({ kind: 'port-forward-unavailable', reason: portForwardOff });
        }
        runtimeKey = {
          gate: `${up.ip}:${RUNTIME_GATE_PORT}`,
          token,
          proxy: runtimeProxy.address,
          ports: portForwardOff === undefined,
        };
      }

      log(`${sessionName}: page reading through the proxy pod ${proxyName} at ${started.address}`);
      real = deps.start(
        {
          name: sessionName,
          net,
          spec,
          env: isCommandSpec(spec) ? {} : spec.env,
          ...(runtimeKey ? { runtime: runtimeKey } : {}),
        },
        {
          stdout: (chunk) => events.stdout(chunk),
          stderr: (chunk) => events.stderr(chunk),
          error: (message, refusal) => void end(() => events.error(message, refusal)),
          exit: (result) => void end(() => events.exit({ ...result, ...(lost ? { pageReadingLost: true } : {}) })),
        },
      );
      for (const chunk of queued.splice(0)) real.write(chunk);
      if (queuedEnd) real.end();
      if (runtimeKey) {
        // A runtime pod that ends (evicted, deleted, its node gone) leaves the session's `docker` commands with a refused connection: say why.
        const watch = setInterval(() => {
          if (finished) return clearInterval(watch);
          void api.podStatus(runtimeName).then(
            (status) => {
              if (finished || status === undefined || (status && !status.terminated)) return;
              clearInterval(watch);
              events.stderr(
                Buffer.from(
                  `The container runtime's pod ended; \`docker\` commands will fail for the rest of this ${command ? 'command' : 'session'}.\n`,
                ),
              );
            },
            () => undefined,
          );
        }, deps.refollowMs ?? 5000);
        watch.unref();
      }
    })().catch(
      (error: Error) =>
        void refuse('not-configured', `Not configured: the page-reading network could not be set up: ${error.message}`),
    );

    return {
      name: sessionName,
      write: (chunk) => void (real ? real.write(chunk) : queued.push(chunk)),
      end: () => void (real ? real.end() : (queuedEnd = true)),
      signal: (signal) => {
        if (real) return real.signal(signal);
        stopped = true;
      },
      remove: () => {
        stopped = true;
        if (real) real.remove();
      },
    };
  };
}
