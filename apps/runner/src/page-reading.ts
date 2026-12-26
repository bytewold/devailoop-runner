import { type CommandSpec, type RunEvents, type RunningContainer, type SessionSpec, isCommandSpec } from './backend';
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
import { type Endpoint, hostAllowed, modelEndpointOf } from '@devailoop/runner-shared/egress';
import { egressProxyEndedMessage } from './out-of-memory';
import type { PageReadingUnavailableReason } from './protocol';
import { type createContainerRuntime, runtimeDataRoot } from './container-runtime';

/** The most page-reading sessions at once unless DEVAILOOP_PAGE_READING_SESSIONS says otherwise: each takes a subnet of Docker's address pools. */
export const DEFAULT_PAGE_READING_SESSIONS = 8;

/** How long a proxy has to begin listening, and a self-test to answer. */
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
    let lost = false;
    // The proxy ended before the session container started.
    let proxyDied = false;
    const probeName = deps.name('probe');
    const runtimeNetworkName = deps.name('egress');
    const runtimeProxyName = deps.name('proxy');
    const runtimeProbeName = deps.name('probe');
    let cleaning: Promise<void> | undefined;
    // The container runtime's network was asked for: it is removed with the rest.
    let madeRuntimeNetwork = false;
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
          await docker
            .exec([
              'rm',
              '--force',
              sessionName,
              proxyName,
              probeName,
              ...(madeRuntimeNetwork ? [runtimeProxyName, runtimeProbeName] : []),
            ])
            .catch(() => undefined);
          const removed = await docker
            .exec(['network', 'rm', networkName, ...(madeRuntimeNetwork ? [runtimeNetworkName] : [])])
            .catch(() => ({ code: 1, stderr: '' }));
          if (removed.code !== 0) {
            // A network that was never made makes the one command fail for the other too: remove each.
            for (const network of [networkName, ...(madeRuntimeNetwork ? [runtimeNetworkName] : [])])
              await docker.exec(['network', 'rm', network]).catch(() => undefined);
          }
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
          `Busy: ${active} page-reading sessions and commands are already running on this runner, its limit (DEVAILOOP_PAGE_READING_SESSIONS is ${deps.limit})`,
        );
      // The slot is taken before anything is awaited, so sessions that start together are all counted.
      active++;
      counted = true;
      // A command (a Test step's) calls no model: its proxy has none, and the self-test leaves that check out.
      const model = isCommandSpec(spec) ? undefined : modelEndpointOf(spec.env);
      if (!model && !isCommandSpec(spec))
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

      // A proxy, attached: its first line says where it listens, then each decision is a line. The session's has the model
      // endpoint; a container runtime's has none (see below).
      const startProxy = async (input: {
        name: string;
        network: string;
        model: Endpoint | undefined;
        runtime: boolean;
      }): Promise<{ address: string } | { failure: string }> => {
        const what = input.runtime ? "the container runtime's egress proxy" : 'the egress proxy';
        const proxy = docker.spawn(
          egressProxyRunArgs({
            name: input.name,
            network: input.network,
            image,
            owner: deps.owner,
            instance,
            containerRuntime: input.runtime,
            hostGateway: !input.runtime,
          }),
          {
            ...egressProxyEnv({ session: sessionName, sites: spec.pageReading?.sites ?? [], model: input.model }),
          },
        );
        const memory = `${input.runtime ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB}m`;
        let stderr = '';
        proxy.stderr?.on('data', (chunk: Buffer) => void (stderr = (stderr + chunk.toString('utf8')).slice(-1000)));
        let address: string | undefined;
        let heard: ((found: string | null) => void) | undefined;
        let buffered = '';
        let ready = false;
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
            } else log(`${sessionName} ${input.runtime ? 'runtime ' : ''}egress ${line}`);
          }
        });
        proxy.on('error', () => heard?.(null));
        proxy.on('close', () => {
          heard?.(null);
          if (!ready || finished) return;
          if (!real) {
            proxyDied = true;
            return;
          }
          // The session lost its way out: its network stays closed, and the session ends.
          lost = true;
          void (async () => {
            // Before the removal, which takes the proxy's record with it.
            const inspected = await docker
              .exec(['container', 'inspect', '--format', '{{.State.OOMKilled}}', input.name])
              .catch(() => undefined);
            const killed = inspected?.code === 0 && inspected.stdout.trim() === 'true';
            events.stderr(
              Buffer.from(
                egressProxyEndedMessage(killed, killed ? memory : undefined, input.runtime ? what : undefined),
              ),
            );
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
        if (!listening) return { failure: `${what} did not start${stderr ? `: ${firstLine(stderr)}` : ''}` };
        // Only now the way out, so that the proxy listened on the internal side alone.
        const connected = await docker.exec(['network', 'connect', 'bridge', input.name]);
        if (connected.code !== 0) return { failure: firstLine(connected.stderr) || 'docker network connect failed' };
        ready = true;
        return { address: listening };
      };
      // The self-test of one network: undefined when it passes, else the refusal.
      const selfTest = async (input: {
        name: string;
        net: PageReadingNetwork;
        model?: Endpoint;
        forbidden?: string[];
        refused?: Endpoint[];
        where: string;
      }): Promise<{ reason: PageReadingUnavailableReason; message: string } | undefined> => {
        const probed = await docker.exec(
          egressProbeRunArgs({
            name: input.name,
            net: input.net,
            image,
            owner: deps.owner,
            instance,
            model: input.model,
            forbidden: input.forbidden,
            refused: input.refused,
          }),
          { timeoutMs: PROBE_LIMIT_MS },
        );
        if (proxyDied || stopped) return undefined;
        let failures: { reason: PageReadingUnavailableReason; detail: string }[];
        try {
          const last = probed.stdout.trim().split('\n').pop() ?? '';
          failures = (JSON.parse(last) as { failures: typeof failures }).failures;
          if (probed.code !== 0 || !Array.isArray(failures)) throw new Error('no result');
        } catch {
          return {
            reason: 'check-failed',
            message: `Network check failed: ${input.where}the self-test did not run (${firstLine(probed.stderr) || `exit ${probed.code}`})`,
          };
        }
        const failed = failures[0];
        if (!failed) return undefined;
        return failed.reason === 'model-unreachable'
          ? { reason: 'model-unreachable', message: `Not reachable: ${failed.detail}` }
          : { reason: 'check-failed', message: `Network check failed: ${input.where}${failed.detail}` };
      };

      const started = await startProxy({
        name: proxyName,
        network: networkName,
        model: model ?? undefined,
        runtime: false,
      });
      if ('failure' in started) return setupFailed(started.failure);
      {
        const h = halted();
        if (h) return h;
      }
      const net: PageReadingNetwork = { network: networkName, proxy: started.address };
      const failedCheck = await selfTest({ name: probeName, net, model: model ?? undefined, where: '' });
      {
        const h = halted();
        if (h) return h;
      }
      if (failedCheck) return refuse(failedCheck.reason, failedCheck.message);

      let runtimeEnv: Record<string, string> = {};
      let runtimeSocket: string | undefined;
      // The container runtime's own network: its sidecar, bridge and mirror front are on it, with a proxy of its own that has the
      // site list and no model endpoint, so that a child container, which the sidecar NATs and no rule can tell from anything
      // else, cannot reach the model endpoint (and, with a Local LLM, a private address that endpoint's pin skips the check for).
      // The session's own network and proxy are not on it, and Docker keeps internal networks apart.
      let runtimeNet: PageReadingNetwork | undefined;
      if (spec.containerRuntime) {
        if (!deps.runtime)
          return end(() =>
            events.error('The container runtime is not available: this runner cannot start one', {
              code: 'container-runtime-unavailable',
              reason: 'not-supported',
            }),
          );
        const runtimeSetupFailed = (detail: string) =>
          refuse('not-configured', `Not configured: the container runtime's network could not be set up: ${detail}`);
        madeRuntimeNetwork = true;
        const runtimeCreated = await docker.exec(
          egressNetworkCreateArgs({ name: runtimeNetworkName, owner: deps.owner, instance }),
        );
        if (runtimeCreated.code !== 0)
          return runtimeSetupFailed(firstLine(runtimeCreated.stderr) || 'docker network create failed');
        {
          const h = halted();
          if (h) return h;
        }
        const runtimeStarted = await startProxy({
          name: runtimeProxyName,
          network: runtimeNetworkName,
          model: undefined,
          runtime: true,
        });
        if ('failure' in runtimeStarted) return runtimeSetupFailed(runtimeStarted.failure);
        {
          const h = halted();
          if (h) return h;
        }
        runtimeNet = { network: runtimeNetworkName, proxy: runtimeStarted.address };
        // The model endpoint must be refused there, unless the Project's own site list names it; and the session's proxy must be
        // out of reach, so a sidecar on both networks by mistake fails the session.
        const refused =
          model && !hostAllowed(model.host, model.port, { sites: spec.pageReading?.sites ?? [] }).allowed
            ? [model]
            : [];
        const failedRuntimeCheck = await selfTest({
          name: runtimeProbeName,
          net: runtimeNet,
          forbidden: [net.proxy],
          refused,
          where: "the container runtime's network: ",
        });
        {
          const h = halted();
          if (h) return h;
        }
        if (failedRuntimeCheck) return refuse(failedRuntimeCheck.reason, failedRuntimeCheck.message);
        const prepared = await deps.runtime.prepare({
          spec: {
            project: spec.project,
            cwd: spec.cwd,
            readOnly: 'readOnly' in spec ? spec.readOnly : false,
            containerRuntime: spec.containerRuntime,
          },
          dataRoot: runtimeDataRoot(spec),
          net: runtimeNet,
          isStopped: () => stopped || proxyDied,
        });
        if ('problem' in prepared) return end(() => events.error(prepared.problem, prepared.refusal));
        releaseRuntime = prepared.prepared.release;
        runtimeEnv = prepared.prepared.env;
        runtimeSocket = prepared.prepared.socketVolume;
        if (prepared.prepared.mirrorUnavailable !== undefined)
          events.notice?.({ kind: 'docker-hub-mirror-unavailable', reason: prepared.prepared.mirrorUnavailable });
        if (prepared.prepared.portForwardUnavailable !== undefined)
          events.notice?.({ kind: 'port-forward-unavailable', reason: prepared.prepared.portForwardUnavailable });
        // A Test step's command has no activity of its own: whoever reads its output learns why `psql` could not connect.
        if (prepared.prepared.portForwardUnavailable !== undefined && isCommandSpec(spec))
          events.stderr(
            Buffer.from(
              `Published ports are not reachable from the shell: ${prepared.prepared.portForwardUnavailable}; run clients inside a container instead\n`,
            ),
          );
        const h = halted();
        if (h) return h;
      }

      log(`${sessionName}: page reading on ${networkName} through the proxy at ${net.proxy}`);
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
