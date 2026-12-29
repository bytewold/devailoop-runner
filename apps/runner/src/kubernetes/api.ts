import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { PassThrough, Readable, type Writable } from 'node:stream';
import {
  Attach,
  CoreV1Api,
  Exec,
  KubeConfig,
  type V1ContainerStatus,
  type V1Pod,
  type V1Secret,
  type V1Status,
} from '@kubernetes/client-node';
import { INSTANCE_LABEL } from '../docker-args';
import { CONTAINER_NAME } from './pod-spec';

/** How a pod stands, as far as the backend needs to know. */
export interface PodStatus {
  /** The container is running (it may have ended since). */
  started: boolean;
  /** Why it cannot start (an image that cannot be pulled, a profile the node does not have), when the kubelet says. */
  waiting?: { reason: string; message: string };
  /** How the container ended. `oomKilled` is the kubelet's own word for a kill at the memory limit. */
  terminated?: { exitCode: number; signal: number | null; oomKilled: boolean };
  /** The pod's address on the pod network, once it has one. */
  ip?: string;
  /** The init containers (and native sidecars) of the pod, in the kubelet's words; only the ones it has reported on. */
  init?: {
    name: string;
    restarts: number;
    running?: boolean;
    waiting?: { reason: string; message: string };
    terminated?: { exitCode: number; message?: string };
  }[];
}

/** An open stream to a container, ended with `close`. */
export interface Stream {
  close(): void;
}

/** The part of the Kubernetes API the backend uses, in the runner's namespace. Replaced in tests, which have no cluster. */
export interface KubeApi {
  createSecret(secret: V1Secret): Promise<void>;
  /** Deleting what is not there is not an error. */
  deleteSecret(name: string): Promise<void>;
  createPod(pod: V1Pod): Promise<void>;
  /** Deleting at once (no grace period); what is not there is not an error. */
  deletePod(name: string): Promise<void>;
  /** The pod's status; null when there is no such pod. */
  podStatus(name: string): Promise<PodStatus | null>;
  /** `instance` is the value of the pod's instance label, when it has one. */
  listPods(selector: string): Promise<{ name: string; images: string[]; instance?: string }[]>;
  /** Asks the API server to create the pod without keeping it (a server-side dry run): accepted, or why it was refused. */
  dryRunCreatePod(pod: V1Pod): Promise<{ accepted: true } | { accepted: false; message: string }>;
  /** Attaches to the container's standard streams, once it is running; `onClose` is called when the stream ends. */
  attach(
    pod: string,
    io: { stdin: Readable; stdout: Writable; stderr: Writable },
    onClose: () => void,
  ): Promise<Stream>;
  /** The container's log (stdout and stderr together), from its start; resolves when the container has ended. */
  logs(pod: string, out: Writable): Promise<void>;
  /**
   * Runs a command in the container (the pod's one, or `container`, which may be an init container that is a native sidecar);
   * `exit` is its exit code, null when the connection broke first. `stdin` is what the command reads (nothing by default).
   */
  exec(
    pod: string,
    command: string[],
    io: { stdout: Writable; stderr: Writable; stdin?: Readable; container?: string },
  ): Promise<Stream & { exit: Promise<number | null> }>;
}

const notFound = (error: unknown) => (error as { code?: number }).code === 404;

/** The API server's own message in the answer that refused a request; empty when it sent none. */
function refusalMessage(body: unknown): string {
  const text = typeof body === 'string' ? body : '';
  try {
    const parsed = (typeof body === 'string' ? JSON.parse(body) : body) as { message?: string } | null;
    return parsed?.message || text;
  } catch {
    // Not JSON: the text itself is the message.
    return text;
  }
}

/** Why a call to the API failed, in one line: its refusal, or what kept it from being reached. */
export function apiFailure(error: unknown): string {
  const { code, body, message, cause } = error as { code?: unknown; body?: unknown; message?: string; cause?: unknown };
  const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ');
  if (typeof code === 'number') return oneLine(`the Kubernetes API answered ${code}: ${refusalMessage(body)}`);
  return oneLine(`${message ?? String(error)}${cause instanceof Error ? `: ${cause.message}` : ''}`);
}

function statusOf(pod: V1Pod): PodStatus {
  const container: V1ContainerStatus | undefined = pod.status?.containerStatuses?.find(
    (status) => status.name === CONTAINER_NAME,
  );
  const state = container?.state;
  const ended = state?.terminated;
  const init = pod.status?.initContainerStatuses?.map((c) => ({
    name: c.name,
    restarts: c.restartCount,
    ...(c.state?.running ? { running: true } : {}),
    ...(c.state?.waiting
      ? { waiting: { reason: c.state.waiting.reason ?? '', message: c.state.waiting.message ?? '' } }
      : {}),
    ...(c.state?.terminated
      ? {
          terminated: {
            exitCode: c.state.terminated.exitCode,
            ...(c.state.terminated.message ? { message: c.state.terminated.message } : {}),
          },
        }
      : {}),
  }));
  return {
    ...(pod.status?.podIP ? { ip: pod.status.podIP } : {}),
    ...(init?.length ? { init } : {}),
    started: Boolean(state?.running ?? ended),
    ...(state?.waiting
      ? { waiting: { reason: state.waiting.reason ?? '', message: state.waiting.message ?? '' } }
      : {}),
    ...(ended
      ? {
          terminated: {
            exitCode: ended.exitCode,
            signal: ended.signal ?? null,
            oomKilled: ended.reason === 'OOMKilled',
          },
        }
      : {}),
  };
}

/** The exit code a `V1Status` of an exec tells: 0 on success, the cause `ExitCode` on failure, null when it says neither. */
export function exitCodeOf(status: V1Status): number | null {
  if (status.status === 'Success') return 0;
  const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode');
  const code = Number(cause?.message);
  return Number.isInteger(code) ? code : null;
}

function defaultConfig(): KubeConfig {
  const config = new KubeConfig();
  config.loadFromDefault();
  return config;
}

/**
 * Follows a container's log into `out` and settles when the stream ends (resolved) or breaks (rejected); `out` is never ended,
 * so the log can be followed again into it. The client library's own `Log` cannot do this: it never says that the stream
 * ended, and a dropped connection is an unhandled error that stops the process.
 */
export async function followLog(config: KubeConfig, namespace: string, pod: string, out: Writable): Promise<void> {
  const cluster = config.getCurrentCluster();
  if (!cluster) throw new Error('No currently active cluster');
  const url = new URL(`${cluster.server}/api/v1/namespaces/${namespace}/pods/${pod}/log`);
  url.searchParams.set('container', CONTAINER_NAME);
  url.searchParams.set('follow', 'true');
  // The cluster's authority, the client certificate and the credential, as for every other call of the runner.
  const options: https.RequestOptions = { method: 'GET' };
  await config.applyToHTTPSOptions(options);
  const request = (url.protocol === 'https:' ? https : http).request(url, options);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
    request.end();
  });
  try {
    if (response.statusCode !== 200)
      throw new Error(`the log of ${pod} could not be read (HTTP ${response.statusCode})`);
    // Rejects when the connection drops; resolves when the server ends the stream.
    for await (const chunk of response) if (!out.write(chunk as Buffer)) await once(out, 'drain');
  } finally {
    response.destroy();
    request.destroy();
  }
}

/** The Kubernetes API of the cluster the runner is in (its ServiceAccount) or of `KUBECONFIG`, for one namespace. */
export function createKubeApi(namespace: string, config: KubeConfig = defaultConfig()): KubeApi {
  const core = config.makeApiClient(CoreV1Api);
  const attacher = new Attach(config);
  const executor = new Exec(config);

  return {
    async createSecret(body) {
      await core.createNamespacedSecret({ namespace, body });
    },
    async deleteSecret(name) {
      await core.deleteNamespacedSecret({ namespace, name }).catch((error: unknown) => {
        if (!notFound(error)) throw error;
      });
    },
    async createPod(body) {
      await core.createNamespacedPod({ namespace, body });
    },
    async deletePod(name) {
      await core.deleteNamespacedPod({ namespace, name, gracePeriodSeconds: 0 }).catch((error: unknown) => {
        if (!notFound(error)) throw error;
      });
    },
    async podStatus(name) {
      try {
        return statusOf(await core.readNamespacedPod({ namespace, name }));
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async listPods(labelSelector) {
      const listed = await core.listNamespacedPod({ namespace, labelSelector });
      return listed.items.map((pod) => ({
        name: pod.metadata?.name ?? '',
        images: (pod.spec?.containers ?? []).map((container) => container.image ?? ''),
        ...(pod.metadata?.labels?.[INSTANCE_LABEL] ? { instance: pod.metadata.labels[INSTANCE_LABEL] } : {}),
      }));
    },
    async dryRunCreatePod(body) {
      try {
        await core.createNamespacedPod({ namespace, body, dryRun: 'All' });
        return { accepted: true };
      } catch (error) {
        const { code, body: raw } = error as { code?: number; body?: unknown };
        if (code !== 403 && code !== 422) throw error;
        return { accepted: false, message: refusalMessage(raw) || (error as Error).message };
      }
    },
    async attach(pod, io, onClose) {
      const socket = await attacher.attach(namespace, pod, CONTAINER_NAME, io.stdout, io.stderr, io.stdin, false);
      socket.on('close', onClose);
      return { close: () => socket.close() };
    },
    logs: (pod, out) => followLog(config, namespace, pod, out),
    async exec(pod, command, io) {
      let settle: (code: number | null) => void = () => {};
      const exit = new Promise<number | null>((resolve) => (settle = resolve));
      const socket = await executor.exec(
        namespace,
        pod,
        io.container ?? CONTAINER_NAME,
        command,
        io.stdout,
        io.stderr,
        io.stdin ?? new PassThrough(),
        false,
        (status) => settle(exitCodeOf(status)),
      );
      socket.on('close', () => settle(null));
      return { exit, close: () => socket.close() };
    },
  };
}
