import { createLogger } from '@devailoop/runner-shared';
import type { Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { AgentContainerSettings } from '../docker-args';
import { pageReadingLimit } from '../page-reading';
import { createImageRecord } from '../image-record';
import { createKubernetesImages } from '../kubernetes-images';
import { createRegistryClient } from '../registry';
import { ownerOfRunnerImage, screenshotImageOf, verifyScreenshotImage } from '../screenshot';
import { createRunnerServer } from '../server';
import { type Cosign, type SelfUpdater, realCosign } from '../self-update';
import { type KubeApi, apiFailure, createKubeApi } from './api';
import { admissionPolicyProblem } from './admission-probe';
import { containerRuntimeSettings } from '../container-runtime';
import { type KubernetesBackend, type KubernetesContainerRuntime, createKubernetesBackend } from './backend';
import { type KubernetesConfig, METADATA_TARGET, apiServerTarget, kubernetesConfig } from './config';

const log = createLogger('runner');

/** How often the runner checks again that session pods cannot reach it. */
const NETWORK_RECHECK_MS = 15 * 60_000;

/** The addresses (`host:port`) that a session pod must not reach: the runner, BuildKit, the API server and the cloud metadata service. */
export function forbiddenTargets(env: Record<string, string | undefined>, config: KubernetesConfig): string[] {
  const api = apiServerTarget(env);
  return [
    ...(config.runnerService ? [config.runnerService] : []),
    config.buildkitAddress.replace(/^tcp:\/\//, ''),
    ...(api ? [api] : []),
    // The runner's own pod, which answers once it listens, whether or not its Service has a ready endpoint yet.
    ...(env.DEVAILOOP_POD_IP?.trim() && config.runnerService
      ? [`${env.DEVAILOOP_POD_IP.trim()}:${config.runnerService.split(':').pop()}`]
      : []),
    METADATA_TARGET,
  ];
}

const NETWORK_NEXT_STEP =
  'The network plugin of the cluster must enforce NetworkPolicy, and apply it to a new pod within 30 seconds, or set runner.networkPolicy.enabled: false to accept this (see "Network policies" in docs/kubernetes-worker.md).';

/** What the network check found: nothing reached, a target reached, or that it could not be run. */
type NetworkResult = { ok: true } | { reached: string } | { unchecked: string };

async function networkResult(backend: KubernetesBackend, targets: string[]): Promise<NetworkResult> {
  const found = await backend.networkProbe(targets);
  if ('problem' in found)
    return { unchecked: `the network policy could not be checked: ${found.problem}. ${NETWORK_NEXT_STEP}` };
  if (found.reached.length > 0)
    return {
      reached: `the network policy is not enforced: a pod with a session pod's labels connected to ${found.reached.join(', ')}. ${NETWORK_NEXT_STEP}`,
    };
  return { ok: true };
}

/** A Kubernetes runner is updated with its Helm release, not by itself. */
export const noSelfUpdate = (): SelfUpdater => ({
  updates: () => 'off',
  updating: () => false,
  helperRunning: () => false,
  takeLastUpdate: async () => undefined,
  request: async () => ({
    outcome: 'updates-off',
    detail: 'This runner runs on Kubernetes: upgrade the Helm release to update it.',
  }),
});

/**
 * The runtime the chart turned on (`runner.containerRuntime`), or why it is off. The image is named by digest, because the
 * admission policy gives that one image more than any other; and the daemon's API has no login, so only NetworkPolicies keep
 * other pods from it.
 */
export function kubernetesContainerRuntime(
  env: Record<string, string | undefined>,
  networkPolicy: 'on' | 'off' | undefined,
): KubernetesContainerRuntime {
  if (!env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE?.trim())
    return {
      off: 'it is not turned on for this Kubernetes worker (runner.containerRuntime.enabled in the Helm chart; see docs/kubernetes-worker.md)',
    };
  const found = containerRuntimeSettings(env);
  if ('off' in found) return found;
  if (!/@sha256:[0-9a-f]{64}$/.test(found.settings.image))
    return { off: 'DEVAILOOP_CONTAINER_RUNTIME_IMAGE must name the image by digest (…@sha256:…) on Kubernetes' };
  if (networkPolicy !== 'on')
    return {
      off: "it needs NetworkPolicies (runner.networkPolicy.enabled), which alone keep other pods from the daemon's API",
    };
  // `containerRuntimeSettings` drops what it cannot read, which would leave the daemon with no CPU limit at all.
  const cpus = env.DEVAILOOP_CONTAINER_RUNTIME_CPUS?.trim();
  if (cpus && !(/^\d+(\.\d+)?$/.test(cpus) && Number(cpus) > 0))
    return {
      off: `DEVAILOOP_CONTAINER_RUNTIME_CPUS (runner.containerRuntime.cpus) must be a number of CPUs above 0, such as 2 or 1.5, not "${cpus}"`,
    };
  const seccomp = env.DEVAILOOP_CONTAINER_RUNTIME_SECCOMP?.trim();
  if (seccomp && seccomp !== 'unconfined')
    return { off: 'DEVAILOOP_CONTAINER_RUNTIME_SECCOMP must be "unconfined" or empty' };
  const portForwardOff = portForwardSetting(env.DEVAILOOP_CONTAINER_RUNTIME_PORTS?.trim());
  return {
    settings: {
      ...found.settings,
      ...(seccomp ? { unconfined: true } : {}),
      ...(portForwardOff ? { portForwardOff } : {}),
    },
  };
}

/**
 * Why published ports are not forwarded, or null when the chart says they are (`on`). A chart that says nothing is older than the
 * runner: its admission policy refuses a runtime pod that reserves the ports, so the runner must not make one.
 */
function portForwardSetting(value: string | undefined): string | null {
  if (value === 'on') return null;
  if (value === 'off')
    return 'the operator turned it off for this Kubernetes worker (runner.containerRuntime.publishedPorts)';
  return 'the Helm chart does not turn it on: update the chart to the same version as the runner';
}

/** The runner's server with the Kubernetes backend, and what to say when it listens; or why it cannot start. */
export async function createKubernetesRunner(
  env: Record<string, string | undefined>,
  limits: AgentContainerSettings,
  api: (namespace: string) => KubeApi = createKubeApi,
  signatures: { cosign: Cosign; trustedRoot: string } = {
    cosign: realCosign,
    trustedRoot: fileURLToPath(new URL('../sigstore/trusted_root.json', import.meta.url)),
  },
  /** How often the network check is repeated, and what happens when it then fails; replaced in tests. */
  recheck: { everyMs: number; lost: (problem: string) => void } = {
    everyMs: NETWORK_RECHECK_MS,
    lost: (problem) => {
      log.error(`stopping: ${problem}`);
      process.exit(1);
    },
  },
): Promise<
  | {
      server: Server;
      summary: string;
      removed: { containers: number; images: number };
      /**
       * Checks the network once the server listens, so that the runner's own port answers, then keeps checking. A problem means
       * a session pod reached a target (or the first check could not run) and the runner must not go on.
       */
      verifyNetwork: () => Promise<string | null>;
    }
  | { problem: string }
> {
  const found = kubernetesConfig(env, limits);
  if ('problem' in found) return found;
  const config: KubernetesConfig = found.config;
  const kube = api(config.pods.namespace);
  const registry = createRegistryClient(config.registry);
  // The runner's own image says whose screenshot image to use, as the Docker runner reads it from its container.
  const screenshotImage = () => screenshotImageOf(env, ownerOfRunnerImage(env.DEVAILOOP_RUNNER_IMAGE ?? ''));
  const containerRuntime = kubernetesContainerRuntime(env, config.networkPolicy);
  if (env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE?.trim() && 'off' in containerRuntime)
    log.warn(
      `DEVAILOOP_CONTAINER_RUNTIME_IMAGE is set, but no session gets a container runtime: ${containerRuntime.off}`,
    );
  if (!config.imageRecord)
    log.warn(
      'DEVAILOOP_IMAGE_RECORD is not set: the record of the images the runner built is kept in memory only, so every image is built again after a restart',
    );
  const record = createImageRecord(config.imageRecord, (line) => log.warn(line));
  const backend = createKubernetesBackend({
    api: kube,
    settings: config.pods,
    screenshotImage,
    egressProxyImage: env.DEVAILOOP_EGRESS_PROXY_IMAGE?.trim() || env.DEVAILOOP_RUNNER_IMAGE?.trim(),
    forbiddenTargets: forbiddenTargets(env, config),
    containerRuntime,
    pageReadingSessions: pageReadingLimit(env.DEVAILOOP_PAGE_READING_SESSIONS),
    images: ({ checkSandbox, imagesInUse, instance }) =>
      createKubernetesImages({
        registry,
        host: config.registry.host,
        path: config.registry.path,
        insecure: config.registry.insecure,
        buildkitAddress: config.buildkitAddress,
        record,
        owner: config.pods.owner,
        memoryLimit: limits.memory,
        sources: limits,
        checkSandbox,
        imagesInUse,
        instance,
        screenshotReference: () => {
          const found = screenshotImage();
          return 'image' in found ? found.image : null;
        },
        verifyScreenshotImage: (image) => verifyScreenshotImage(signatures.cosign, signatures.trustedRoot, image, env),
        log: (line) => log.info(line),
        warn: (line) => log.warn(line),
      }),
  });
  if (config.admissionPolicy === 'off') {
    log.warn(
      'runner.admissionPolicy.enabled is false: nothing limits what the runner may create, so a taken-over runner can reach the worker\'s credentials (see "What the runner may do" in docs/kubernetes-worker.md)',
    );
  } else if (!config.admissionPolicy) {
    log.warn(
      'DEVAILOOP_ADMISSION_POLICY is not set: the runner does not check that the admission policy that limits it is in force, so a taken-over runner may reach the worker\'s credentials (see "What the runner may do" in docs/kubernetes-worker.md)',
    );
  } else {
    const problem = await admissionPolicyProblem(
      kube,
      config.pods,
      config.admissionPolicy,
      env.DEVAILOOP_RUNNER_IMAGE?.trim() || 'devailoop-runner',
    );
    if (problem) return { problem };
  }
  const targets = forbiddenTargets(env, config);
  let verifyNetwork = async (): Promise<string | null> => null;
  if (config.networkPolicy === 'on') {
    verifyNetwork = async () => {
      const first = await networkResult(backend, targets);
      if ('reached' in first) return first.reached;
      if ('unchecked' in first) return first.unchecked;
      let unchecked = 0;
      const timer = setInterval(() => {
        void networkResult(backend, targets).then((later) => {
          if ('reached' in later) return recheck.lost(later.reached);
          if ('unchecked' in later) {
            // Not a finding: the API, a quota or the clock may have failed once. Say so and try again at the next turn.
            unchecked += 1;
            log.warn(`${later.unchecked} (${unchecked} in a row; the runner goes on)`);
          } else unchecked = 0;
        });
      }, recheck.everyMs);
      timer.unref();
      return null;
    };
  } else {
    log.warn(
      `${config.networkPolicy === 'off' ? 'runner.networkPolicy.enabled is false' : 'DEVAILOOP_NETWORK_POLICY is not set'}: the runner does not check that session pods are cut off from it, so on a cluster whose network plugin ignores NetworkPolicy, or with no policy, a session pod that is taken over reaches the runner (7070) and BuildKit (1234), which have no authentication (see "Network policies" in docs/kubernetes-worker.md)`,
    );
  }
  if (limits.seccomp === 'unconfined')
    log.warn('DEVAILOOP_AGENT_SECCOMP=unconfined: no system calls are filtered in session pods');
  // The registry's part warns and goes on by itself: what fails here is the pods and Secrets, which the runner needs gone.
  const removed = await backend.removeLeftovers().catch((error: unknown) => ({
    problem: `the pods and Secrets of earlier sessions could not be removed: ${apiFailure(error)}`,
  }));
  if ('problem' in removed) return removed;
  const server = createRunnerServer({ backend, updater: noSelfUpdate });
  const { pods } = config;
  return {
    server,
    removed,
    verifyNetwork,
    summary: `sessions run as pods in the namespace ${pods.namespace} (images from ${config.registry.host}${config.registry.path ? `/${config.registry.path}` : ''}, built by BuildKit at ${config.buildkitAddress}) with parts of the claim ${pods.dataClaim} under /data${pods.workerNode ? `, on the node ${pods.workerNode}` : ''}; each pod may take ${limits.memory} of memory${limits.cpus ? ` and ${limits.cpus} CPUs` : ''}, system calls filtered by ${limits.seccomp === 'unconfined' ? 'nothing (DEVAILOOP_AGENT_SECCOMP=unconfined)' : `the profile ${pods.seccompProfile}`}, AppArmor profile ${limits.apparmor}`,
  };
}
