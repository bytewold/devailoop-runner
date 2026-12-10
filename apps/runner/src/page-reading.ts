import type { CommandSpec, RunEvents, RunningContainer, SessionSpec } from './backend';
import {
  EGRESS_MEMORY_MIB,
  EGRESS_NETWORK_LABEL,
  EGRESS_RUNTIME_MEMORY_MIB,
  type PageReadingNetwork,
  egressNetworkCreateArgs,
  egressProbeRunArgs,
  egressProxyEnv,
  egressProxyRunArgs,
  pageReadingProxyEnv,
} from './docker-args';
import type { Docker } from './docker-cli';
import { modelEndpointOf } from '@devailoop/runner-shared/egress';
import { egressProxyEndedMessage } from './out-of-memory';
import type { PageReadingUnavailableReason } from './protocol';
import { type createContainerRuntime, runtimeDataRoot } from './container-runtime';

/** The most page-reading sessions at once unless DEVAILOOP_PAGE_READING_SESSIONS says otherwise: each takes a subnet of Docker's address pools. */
export const DEFAULT_PAGE_READING_SESSIONS = 8;

/** How long the proxy has to begin listening, and the self-test to answer. */
const PROXY_START_MS = 20_000;
const PROBE_LIMIT_MS = 30_000;

const SEE_DOCS = 'see docs/agent-containers.md';

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

export interface PageReadingDeps {
  docker: Docker;
  log: (line: string) => void;
  /** The runner's data volume, the owner label of everything made here. */
  owner: string;
  instance: () => string | undefined;
  /** The runner's own image (by id), which the proxy and the self-test run in, or null when it cannot be found. */
  proxyImage: () => Promise<string | null>;
  limit: number;
  /** Makes the sidecar of a session that asked for a container runtime (protocol 7); without it, such a session is refused. */
  runtime?: Pick<ReturnType<typeof createContainerRuntime>, 'prepare'>;
  /** Names a new container or network of this kind. */
  name: (kind: string) => string;
  /**
   * Starts the session's container on the network, with the environment that includes the proxy's variables; `name` is the
   * name the session container must have.
   */
  startSession(
    input: {
      name: string;
      net: PageReadingNetwork;
      env: Record<string, string>;
      spec: SessionSpec | CommandSpec;
      /** The volume of the container runtime's bridge socket, to mount read-only (protocol 9); absent without a runtime. */
      runtimeSocket?: string;
    },
    events: RunEvents,
  ): RunningContainer;
}

/** The runner's cap of page-reading sessions at once, from the environment: a whole number above 0. */
export function pageReadingLimit(value: string | undefined): number {
  const n = Number(value?.trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_PAGE_READING_SESSIONS;
}

/** Removes the internal networks that a runner of this owner left behind: the containers on them are already removed. */
export async function removeLeftoverEgressNetworks(docker: Docker, owner: string): Promise<number> {
  const listed = await docker.exec([
    'network',
    'ls',
    '--filter',
    `label=${EGRESS_NETWORK_LABEL}`,
    '--format',
    '{{.ID}}\t{{.Label "devailoop.owner"}}',
  ]);
  const ids = listed.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([id, who]) => id && who === owner)
    .map(([id]) => id!);
  if (ids.length > 0) await docker.exec(['network', 'rm', ...ids]);
  return ids.length;
}

/**
 * Runs a page-reading session: an internal network, the session's own egress proxy on it, the self-test, and only then the
 * session's container, on that network and with the proxy as its one way out. Everything made here is removed on every way
 * the session can end. The container is not started unless the network checks out; the refusal says why.
 */
export function createPageReadingRunner(deps: PageReadingDeps) {
  const { docker, log } = deps;
  let active = 0;

  return function run(spec: SessionSpec | CommandSpec, events: RunEvents): RunningContainer {
    const sessionName = deps.name('session');
    const networkName = deps.name('egress');
    const proxyName = deps.name('proxy');
    const queued: Buffer[] = [];
    let queuedEnd = false;
    let real: RunningContainer | undefined;
    let stopped = false;
    let finished = false;
    let counted = false;
    // Whether anything was made that needs removing.
    let made = false;
    let proxyReady = false;
    let lost = false;
    // The proxy ended before the session container started.
    let proxyDied = false;
    const probeName = deps.name('probe');
    let cleaning: Promise<void> | undefined;
    let releaseRuntime: (() => Promise<void>) | undefined;

    const cleanup = () =>
      (cleaning ??= (async () => {
        if (made) {
          // The session container first, when there is a runtime: it mounts the bridge's socket volume, which Docker will not
          // remove while any container, stopped or not, refers to it.
          if (releaseRuntime) await docker.exec(['rm', '--force', sessionName]).catch(() => undefined);
          // The sidecar's own removal next: it takes its child containers and scratch volume with it.
          await releaseRuntime?.().catch(() => undefined);
          // The containers first: a network with a member cannot be removed.
          await docker.exec(['rm', '--force', sessionName, proxyName, probeName]).catch(() => undefined);
          const removed = await docker.exec(['network', 'rm', networkName]).catch(() => ({ code: 1, stderr: '' }));
          if (removed.code !== 0) await docker.exec(['network', 'rm', networkName]).catch(() => undefined);
        }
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

    // After each step of the set-up: ends it when the session was cancelled or its proxy died, so that the removal never
    // runs alongside a step still in flight.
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
      // The slot is taken before anything is awaited, so sessions that start together are all counted.
      active++;
      counted = true;
      // A command (a Test step's) calls no model: its proxy has none, and the self-test leaves that check out.
      const model = 'script' in spec ? undefined : modelEndpointOf(spec.env);
      if (!model && !('script' in spec))
        return refuse(
          'not-configured',
          'Not configured: ANTHROPIC_BASE_URL is not a usable URL, so the egress proxy cannot be told which model endpoint to allow',
        );
      const image = await deps.proxyImage();
      if (stopped) return stoppedExit();
      if (!image)
        return refuse(
          'not-configured',
          "Not configured: the runner could not find its own image to run the egress proxy in (set DEVAILOOP_EGRESS_PROXY_IMAGE to the runner's image)",
        );
      const instance = deps.instance();
      const setupFailed = (what: string) =>
        refuse('not-configured', `Not configured: the page-reading network could not be set up: ${what}`);

      made = true;
      const created = await docker.exec(egressNetworkCreateArgs({ name: networkName, owner: deps.owner, instance }));
      if (created.code !== 0) return setupFailed(firstLine(created.stderr) || 'docker network create failed');
      {
        const h = halted();
        if (h) return h;
      }

      // The proxy, attached: its first line says where it listens, then each decision is a line.
      const proxy = docker.spawn(
        egressProxyRunArgs({
          name: proxyName,
          network: networkName,
          image,
          owner: deps.owner,
          instance,
          containerRuntime: Boolean(spec.containerRuntime),
        }),
        {
          ...egressProxyEnv({ session: sessionName, sites: spec.pageReading?.sites ?? [], model: model ?? undefined }),
        },
      );
      const proxyMemory = `${spec.containerRuntime ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB}m`;
      let proxyStderr = '';
      proxy.stderr?.on(
        'data',
        (chunk: Buffer) => void (proxyStderr = (proxyStderr + chunk.toString('utf8')).slice(-1000)),
      );
      let address: string | undefined;
      let heard: ((found: string | null) => void) | undefined;
      let buffered = '';
      proxy.stdout?.on('data', (chunk: Buffer) => {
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
          } else log(`${sessionName} egress ${line}`);
        }
      });
      proxy.on('error', () => heard?.(null));
      proxy.on('close', () => {
        heard?.(null);
        if (!proxyReady || finished) return;
        if (!real) {
          proxyDied = true;
          return;
        }
        // The session lost its way out: its network stays closed, and the session ends.
        lost = true;
        void (async () => {
          // Before the removal, which takes the proxy's record with it.
          const inspected = await docker
            .exec(['container', 'inspect', '--format', '{{.State.OOMKilled}}', proxyName])
            .catch(() => undefined);
          const killed = inspected?.code === 0 && inspected.stdout.trim() === 'true';
          events.stderr(Buffer.from(egressProxyEndedMessage(killed, killed ? proxyMemory : undefined)));
          if (real) real.remove();
          else proxyDied = true;
        })();
      });
      const listening = await new Promise<string | null>((resolve) => {
        if (address) return resolve(address);
        const timer = setTimeout(() => resolve(null), PROXY_START_MS);
        heard = (found) => {
          clearTimeout(timer);
          resolve(found);
        };
      });
      if (!listening)
        return setupFailed(`the egress proxy did not start${proxyStderr ? `: ${firstLine(proxyStderr)}` : ''}`);
      {
        const h = halted();
        if (h) return h;
      }
      // Only now the way out, so that the proxy listened on the internal side alone.
      const connected = await docker.exec(['network', 'connect', 'bridge', proxyName]);
      if (connected.code !== 0) return setupFailed(firstLine(connected.stderr) || 'docker network connect failed');
      proxyReady = true;
      {
        const h = halted();
        if (h) return h;
      }

      const net: PageReadingNetwork = { network: networkName, proxy: listening };
      const probed = await docker.exec(
        egressProbeRunArgs({ name: probeName, net, image, owner: deps.owner, instance, model: model ?? undefined }),
        { timeoutMs: PROBE_LIMIT_MS },
      );
      {
        const h = halted();
        if (h) return h;
      }
      let failures: { reason: PageReadingUnavailableReason; detail: string }[];
      try {
        const last = probed.stdout.trim().split('\n').pop() ?? '';
        failures = (JSON.parse(last) as { failures: typeof failures }).failures;
        if (probed.code !== 0 || !Array.isArray(failures)) throw new Error('no result');
      } catch {
        return refuse(
          'check-failed',
          `Network check failed: the self-test did not run (${firstLine(probed.stderr) || `exit ${probed.code}`})`,
        );
      }
      const failed = failures[0];
      if (failed)
        return failed.reason === 'model-unreachable'
          ? refuse('model-unreachable', `Not reachable: ${failed.detail}`)
          : refuse('check-failed', `Network check failed: ${failed.detail}`);

      let runtimeEnv: Record<string, string> = {};
      let runtimeSocket: string | undefined;
      if (spec.containerRuntime) {
        if (!deps.runtime)
          return end(() =>
            events.error('The container runtime is not available: this runner cannot start one', {
              code: 'container-runtime-unavailable',
              reason: 'not-supported',
            }),
          );
        const prepared = await deps.runtime.prepare({
          spec: {
            project: spec.project,
            cwd: spec.cwd,
            readOnly: 'readOnly' in spec ? spec.readOnly : false,
            containerRuntime: spec.containerRuntime,
          },
          dataRoot: runtimeDataRoot(spec),
          net,
          isStopped: () => stopped || proxyDied,
        });
        if ('problem' in prepared) return end(() => events.error(prepared.problem, prepared.refusal));
        releaseRuntime = prepared.prepared.release;
        runtimeEnv = prepared.prepared.env;
        runtimeSocket = prepared.prepared.socketVolume;
        const h = halted();
        if (h) return h;
      }

      log(`${sessionName}: page reading on ${networkName} through the proxy at ${listening}`);
      real = deps.startSession(
        {
          name: sessionName,
          net,
          spec,
          ...(runtimeSocket ? { runtimeSocket } : {}),
          env: { ...('env' in spec ? spec.env : {}), ...pageReadingProxyEnv(net), ...runtimeEnv },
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
    })().catch((error: Error) => void setupFailedLate(error));

    function setupFailedLate(error: Error) {
      return refuse('not-configured', `Not configured: the page-reading network could not be set up: ${error.message}`);
    }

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
        // Before the session started, the set-up sees this at its next step and removes what it made.
        if (real) real.remove();
      },
    };
  };
}
