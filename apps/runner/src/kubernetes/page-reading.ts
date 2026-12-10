import { Writable } from 'node:stream';
import type { RunEvents, RunningContainer, SessionSpec } from '../backend';
import { EGRESS_MEMORY_MIB, EGRESS_RUNTIME_MEMORY_MIB, type PageReadingNetwork, egressProxyEnv } from '../docker-args';
import { modelEndpointOf } from '@devailoop/runner-shared/egress';
import { egressProxyEndedMessage } from '../out-of-memory';
import type { PageReadingUnavailableReason } from '../protocol';
import type { KubeApi } from './api';
import { type PodSettings, egressPod } from './pod-spec';

/** How long the proxy has to begin listening, and the self-test to answer. */
const PROXY_START_MS = 20_000;
export const PROBE_LIMIT_MS = 30_000;

const SEE_DOCS = 'see docs/kubernetes-worker.md';

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

export interface KubernetesPageReadingDeps {
  api: Pick<KubeApi, 'createPod' | 'deletePod' | 'logs' | 'podStatus'>;
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'workerNode'>;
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
  /** Runs the self-test pod to its end (and deletes it): its output, or why it could not run. */
  runProbe: (
    pod: ReturnType<typeof egressPod>,
    limitMs: number,
  ) => Promise<{ code: number | null; output: string } | { problem: string }>;
  /**
   * Starts the session's pod, with the proxy variables in its environment; `name` is the name the session must have. The
   * pod is labelled so that the chart's page-reading policy, which lets it reach the proxy only, applies to it.
   */
  startSession(
    input: { name: string; net: PageReadingNetwork; env: Record<string, string>; spec: SessionSpec },
    events: RunEvents,
  ): RunningContainer;
}

/**
 * Runs a page-reading session on Kubernetes: the session's own egress proxy in a pod of its own (a sidecar would share the
 * session's network, which no policy can split), the self-test in a pod with the session pod's labels, and only then the
 * session's pod, whose NetworkPolicy lets it reach the proxy and nothing else. The pods made here are deleted on every way
 * the session can end. The session is not run unless the self-test finds the network closed; the refusal says why.
 */
export function createKubernetesPageReading(deps: KubernetesPageReadingDeps) {
  const { api, log } = deps;
  let active = 0;

  return function run(spec: SessionSpec, events: RunEvents): RunningContainer {
    const sessionName = deps.name('session');
    const proxyName = deps.name('proxy');
    const probeName = deps.name('probe');
    const queued: Buffer[] = [];
    let queuedEnd = false;
    let real: RunningContainer | undefined;
    let stopped = false;
    let finished = false;
    let counted = false;
    let made = false;
    let proxyReady = false;
    let lost = false;
    let proxyDied = false;
    let cleaning: Promise<void> | undefined;

    const cleanup = () =>
      (cleaning ??= (async () => {
        if (made) await Promise.all([proxyName, probeName].map((name) => api.deletePod(name).catch(() => undefined)));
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

    void (async () => {
      await Promise.resolve();
      if (active >= deps.limit)
        return refuse(
          'busy',
          `Busy: ${active} page-reading sessions are already running on this runner, its limit (DEVAILOOP_PAGE_READING_SESSIONS is ${deps.limit})`,
        );
      active++;
      counted = true;
      const model = modelEndpointOf(spec.env);
      if (!model)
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

      made = true;
      const containerRuntime = Boolean(spec.containerRuntime);
      const proxyMemory = `${containerRuntime ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB}m`;
      const proxyEnv = egressProxyEnv({ session: sessionName, sites: spec.pageReading?.sites ?? [], model });
      await api.createPod(
        egressPod(deps.settings, { name: proxyName, image, instance, role: 'proxy', env: proxyEnv, containerRuntime }),
      );
      {
        const h = halted();
        if (h) return h;
      }
      try {
        await deps.waitStarted(proxyName, () => stopped);
      } catch (error) {
        return setupFailed(`the egress proxy pod did not start: ${(error as Error).message}`);
      }
      {
        const h = halted();
        if (h) return h;
      }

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
        if (!proxyReady || finished) return;
        if (!real) {
          proxyDied = true;
          return;
        }
        // The session lost its way out: its network stays closed, and the session ends.
        lost = true;
        events.stderr(Buffer.from(egressProxyEndedMessage(killed, killed ? proxyMemory : undefined)));
        real.remove();
      };
      // A followed log can end while the pod still runs (a dropped connection, an idle timeout): only the pod's end is the proxy's.
      const follow = (): void => {
        buffered = '';
        api.logs(proxyName, lines).then(afterStream, afterStream);
      };
      const afterStream = async (): Promise<void> => {
        if (finished) return;
        const status = await api.podStatus(proxyName).catch(() => undefined);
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
      if (!listening) return setupFailed(`the egress proxy did not start${lastLine ? `: ${firstLine(lastLine)}` : ''}`);
      proxyReady = true;
      {
        const h = halted();
        if (h) return h;
      }

      const net: PageReadingNetwork = { network: proxyName, proxy: listening };
      const probed = await deps.runProbe(
        egressPod(deps.settings, {
          name: probeName,
          image,
          instance,
          role: 'probe',
          env: { DEVAILOOP_EGRESS_PROXY: net.proxy, DEVAILOOP_EGRESS_MODEL: `${model.host}:${model.port}` },
        }),
        PROBE_LIMIT_MS,
      );
      {
        const h = halted();
        if (h) return h;
      }
      let failures: { reason: PageReadingUnavailableReason; detail: string }[];
      try {
        if ('problem' in probed) throw new Error(probed.problem);
        const last = probed.output.trim().split('\n').pop() ?? '';
        failures = (JSON.parse(last) as { failures: typeof failures }).failures;
        if (probed.code !== 0 || !Array.isArray(failures)) throw new Error('no result');
      } catch (error) {
        return refuse(
          'check-failed',
          `Network check failed: the self-test did not run (${firstLine((error as Error).message)})`,
        );
      }
      const failed = failures[0];
      if (failed)
        return failed.reason === 'model-unreachable'
          ? refuse('model-unreachable', `Not reachable: ${failed.detail}`)
          : refuse('check-failed', `Network check failed: ${failed.detail}`);

      log(`${sessionName}: page reading through the proxy pod ${proxyName} at ${listening}`);
      real = deps.startSession(
        { name: sessionName, net, spec, env: spec.env },
        {
          stdout: (chunk) => events.stdout(chunk),
          stderr: (chunk) => events.stderr(chunk),
          error: (message, refusal) => void end(() => events.error(message, refusal)),
          exit: (result) => void end(() => events.exit({ ...result, ...(lost ? { pageReadingLost: true } : {}) })),
        },
      );
      for (const chunk of queued.splice(0)) real.write(chunk);
      if (queuedEnd) real.end();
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
