import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { V1Container, V1Pod, V1Secret, V1Volume, V1VolumeMount } from '@kubernetes/client-node';
import { PROJECTS_DIR, PROTECTED_PATHS, URL_CHECK_SCRIPT, agentHomeOf, projectDirOf } from '@devailoop/runner-shared';
import {
  EGRESS_MEMORY_MIB,
  EGRESS_RUNTIME_MEMORY_MIB,
  relayNodeFlags,
  COMMAND_WRAPPER,
  EXEC_WRAPPER,
  INSTANCE_LABEL,
  LOCAL_LLM_CHECK_SCRIPT,
  OWNER_LABEL,
  SANDBOX_CHECK_SCRIPT,
  SANDBOX_TMPDIR,
  AGENT_UID,
  SESSION_LABEL,
  type AgentContainerSettings,
  commandSandboxSettings,
  sandboxCheckSettings,
  urlCheckSettings,
  homePartOf,
  projectParts,
} from '../docker-args';
import {
  CONTAINER_RUNTIME_PORT,
  CONTAINER_RUNTIME_SOCKET,
  CONTAINER_RUNTIME_SOCKET_DIR,
  DEFAULT_MIN_API_VERSION,
  PROTECTED_PATHS_SCRIPT,
  WORKING_COPY_CHAIN_SCRIPT,
  protectedPathsScriptArgs,
  workingCopyChainArgs,
} from '../container-runtime';
import { type EngineProfile, profileOf } from '../engines';
import { RUNTIME_GATE_PORT } from '@devailoop/runner-shared/egress';
import { CHAT_DIR, DATA_DIR } from '../request-checks';

/** The one container of every pod the runner makes. */
export const CONTAINER_NAME = 'agent';

/** The init of the Agent's image (the counterpart of Docker's `--init`): it forwards signals to the program and reaps what it leaves behind. Kubernetes has none, so the program would be PID 1, which the kernel gives no default signal action. */
export const INIT = ['/usr/bin/tini', '--'];

export { AGENT_UID };

/** What the Kubernetes backend is set up with by the runner's own environment, never by a request. */
export interface PodSettings {
  /** The namespace of the runner; every pod is made in it. */
  namespace: string;
  /** The worker's PersistentVolumeClaim, of which each pod mounts only its own parts (subPath). */
  dataClaim: string;
  /** Names the runner on its pods, so that runners sharing a namespace each clean up only their own. */
  owner: string;
  /** The Secret (of type dockerconfigjson) the pods pull their image with; none for a public registry. */
  pullSecret?: string;
  /** The ServiceAccount of every pod the runner makes (the chart's `<runner>-session`: no token, no Role); the admission policy requires it. */
  sessionAccount?: string;
  /** The runner's own pod, which owns the Secrets it makes, so that the cluster removes what a replaced runner leaves. */
  ownerPod?: { name: string; uid: string };
  /** The node the worker's pod runs on, for a ReadWriteOnce volume that only one node can mount. */
  workerNode?: string;
  /** The seccomp profile's path under the kubelet's seccomp folder, used when the limits say `devailoop`. */
  seccompProfile: string;
  limits: AgentContainerSettings;
  /**
   * Set when the chart's NetworkPolicies are on: every pod first waits, in the runner's own image, until none of `targets`
   * (`host:port`) connects, so that nothing in it runs before the network plugin has applied its policy.
   */
  networkWait?: { image: string; targets: string[] };
}

export const DEFAULT_SECCOMP_PROFILE = 'devailoop/agent.json';

/** Docker's size (`8g`, `512m`) as a Kubernetes quantity (`8Gi`, `512Mi`). */
export function quantityOf(size: string): string {
  const [, amount, unit] = /^(\d+)([bkmg])$/i.exec(size) ?? [];
  if (!amount || !unit) throw new Error(`"${size}" is not a size`);
  return amount + { b: '', k: 'Ki', m: 'Mi', g: 'Gi' }[unit.toLowerCase() as 'b' | 'k' | 'm' | 'g'];
}

/** A label value is at most 63 characters of letters, digits, `-`, `_` and `.`; anything else is replaced by a digest. */
export const labelValue = (value: string) =>
  /^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(value)
    ? value
    : createHash('sha256').update(value).digest('hex').slice(0, 40);

/**
 * The value of the session label of an ordinary session pod. A page-reading session pod (and its self-test) and its egress
 * proxy pod carry other values, so that the chart's policy of ordinary sessions, which opens the internet, never selects them.
 */
export const SESSION_KIND = '1';
export const PAGE_READING_KIND = 'page-reading';
export const PAGE_READING_PROXY_KIND = 'page-reading-proxy';
/** A session's container runtime pod (and the self-test of its network), and the proxy that is its only way out (DAIL-2649): kinds of their own, so that the chart's policies for them select nothing else. */
export const CONTAINER_RUNTIME_KIND = 'container-runtime';
export const CONTAINER_RUNTIME_PROXY_KIND = 'container-runtime-proxy';

export const labelsOf = (
  settings: Pick<PodSettings, 'owner'>,
  instance?: string,
  kind: string = SESSION_KIND,
): Record<string, string> => ({
  [SESSION_LABEL]: kind,
  [OWNER_LABEL]: labelValue(settings.owner),
  ...(instance ? { [INSTANCE_LABEL]: labelValue(instance) } : {}),
});

/** The label selector for the pods and Secrets of this runner, page-reading ones and their proxies included. */
export const ownSelector = (settings: Pick<PodSettings, 'owner'>) =>
  `${SESSION_LABEL} in (${SESSION_KIND},${PAGE_READING_KIND},${PAGE_READING_PROXY_KIND},${CONTAINER_RUNTIME_KIND},${CONTAINER_RUNTIME_PROXY_KIND}),${OWNER_LABEL}=${labelValue(settings.owner)}`;

/** Every pod of any runner in the namespace that is a session's, for finding other instances. */
export const anySessionSelector = `${SESSION_LABEL} in (${SESSION_KIND},${PAGE_READING_KIND},${PAGE_READING_PROXY_KIND},${CONTAINER_RUNTIME_KIND},${CONTAINER_RUNTIME_PROXY_KIND})`;

/** The ServiceAccount of a pod: the session one, which has no token (and the pod mounts none: `automountServiceAccountToken: false`). */
const serviceAccountOf = (settings: Pick<PodSettings, 'sessionAccount'>) =>
  settings.sessionAccount ? { serviceAccountName: settings.sessionAccount } : {};

/** The runner's system-call profile, as a pod names it. */
const seccompProfileOf = ({ limits, seccompProfile }: Pick<PodSettings, 'limits' | 'seccompProfile'>) =>
  limits.seccomp === 'unconfined' ? { type: 'Unconfined' } : { type: 'Localhost', localhostProfile: seccompProfile };

/** The runner's AppArmor profile, as a container names it. */
const appArmorProfileOf = ({ limits }: Pick<PodSettings, 'limits'>) =>
  limits.apparmor === 'unconfined' ? { type: 'Unconfined' } : { type: 'Localhost', localhostProfile: limits.apparmor };

/**
 * What every Agent pod is started with, whatever the image says: the counterpart of `fixedOptions` in docker-args.ts.
 * The user is the Agent's, with no capability and no privilege escalation; the seccomp profile and the AppArmor profile
 * are the runner's; /proc is not masked (`procMount: Unmasked`, which needs `hostUsers: false`) so the sandbox can mount
 * its own; and the pod has no ServiceAccount token and no Service variables.
 */
function podOf(
  settings: PodSettings,
  input: {
    name: string;
    instance?: string;
    image: string;
    command: string[];
    workingDir?: string;
    env?: { name: string; value: string }[];
    secretName?: string;
    mounts?: PodMount[];
    stdin?: boolean;
    kind?: string;
    /** A container runtime's parts in the session pod: the bridge (a native sidecar) and its volumes. */
    runtime?: RuntimePodParts;
    /** The check of the working directory's chain (see `chainCheckInit`), the first init step, before anything mounts the working directory. */
    chainCheck?: V1Container;
  },
): V1Pod {
  const { limits } = settings;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: labelsOf(settings, input.instance, input.kind),
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...serviceAccountOf(settings),
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      ...initContainersOf(settings, [
        ...(input.chainCheck ? [input.chainCheck] : []),
        ...(input.runtime?.initContainers ?? []),
        ...emptyParentInit(input.image, input.mounts),
      ]),
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile: seccompProfileOf(settings),
      },
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          command: input.command,
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.stdin ? { stdin: true, stdinOnce: true } : {}),
          env: [{ name: 'TMPDIR', value: SANDBOX_TMPDIR }, ...(input.env ?? [])],
          ...(input.secretName ? { envFrom: [{ secretRef: { name: input.secretName } }] } : {}),
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] },
            procMount: 'Unmasked',
            appArmorProfile: appArmorProfileOf(settings),
          },
          resources: {
            // The memory limit is the whole of what the pod may take, swap included (a node without swap gives none).
            limits: { memory: quantityOf(limits.memory), ...(limits.cpus ? { cpu: limits.cpus } : {}) },
            // The weight against other pods when CPUs are contended: Docker's shares, 1024 being one CPU.
            // Never above the limit, which the API server refuses.
            requests: {
              cpu: `${Math.max(1, Math.min(Math.round((limits.cpuShares * 1000) / 1024), limits.cpus ? Math.floor(Number(limits.cpus) * 1000) : Infinity))}m`,
            },
          },
          ...(input.mounts?.length
            ? {
                volumeMounts: [
                  ...input.mounts.map((mount) =>
                    mount.empty
                      ? { name: CHAT_VOLUME, mountPath: mount.path, readOnly: true }
                      : {
                          name: 'data',
                          mountPath: mount.path,
                          subPath: mount.subPath,
                          ...(mount.readOnly ? { readOnly: true } : {}),
                        },
                  ),
                  ...(input.runtime?.agentMounts ?? []),
                ],
              }
            : {}),
        },
      ],
      ...(input.mounts?.length
        ? {
            volumes: [
              { name: 'data', persistentVolumeClaim: { claimName: settings.dataClaim } },
              ...(input.mounts.some((mount) => mount.empty)
                ? [{ name: CHAT_VOLUME, emptyDir: { sizeLimit: '1Mi' } }]
                : []),
              ...(input.runtime?.volumes ?? []),
            ],
          }
        : {}),
    },
  };
}

/** The name of the init container that waits for the pod's NetworkPolicy; the backend tells its failure from the others by it. */
export const NETWORK_WAIT_INIT = 'network-wait';

/**
 * A pod's init containers: the wait for its NetworkPolicy first, where there is one, then its own. The wait runs from the
 * runner's image, never the Agent's, which the Project chooses, and ends before any other container starts, so no program of
 * the pod has a connection that was opened while its network was still open.
 */
function initContainersOf(
  settings: Pick<PodSettings, 'networkWait'>,
  own: V1Container[] = [],
): { initContainers?: V1Container[] } {
  const wait = settings.networkWait;
  const all: V1Container[] = [
    ...(wait
      ? [
          {
            name: NETWORK_WAIT_INIT,
            image: wait.image,
            imagePullPolicy: 'IfNotPresent',
            command: ['node', '/app/dist/network-wait.js'],
            env: [{ name: 'DEVAILOOP_WAIT_CLOSED', value: wait.targets.join(',') }],
            terminationMessagePolicy: 'FallbackToLogsOnError',
            securityContext: {
              runAsNonRoot: true,
              runAsUser: NODE_UID,
              runAsGroup: NODE_UID,
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ['ALL'] },
            },
            resources: { limits: { memory: '128Mi' }, requests: { cpu: '10m', memory: '32Mi' } },
          },
        ]
      : []),
    ...own,
  ];
  return all.length ? { initContainers: all } : {};
}

type PodMount = { path: string; subPath: string; readOnly?: boolean; empty?: true };

/**
 * The folders that a read-only empty directory must hold for the mounts below it: runc makes a read-only mount read-only at once and
 * then has to create the next mount's target inside it, which would fail (DAIL-2856). Each is the empty directory's path, and the
 * names of the mounts directly below it.
 */
function emptyParents(mounts: PodMount[] = []): { dir: string; names: string[] }[] {
  return mounts
    .filter((mount) => mount.empty)
    .map((mount) => ({
      dir: mount.path,
      names: mounts
        .filter((m) => !m.empty && m.path.startsWith(`${mount.path}/`))
        .map((m) => m.path.slice(mount.path.length + 1).split('/')[0]!),
    }))
    .filter((parent) => parent.names.length > 0);
}

/**
 * An init step that makes those folders in the empty volume, which it alone mounts read-write. It runs in the Agent's image as the Agent
 * user, with only that volume: nothing of the data volume is mounted in it.
 */
function emptyParentInit(image: string, mounts?: PodMount[]): V1Container[] {
  const names = [...new Set(emptyParents(mounts).flatMap((parent) => parent.names))];
  if (!names.length) return [];
  return [
    {
      name: 'mount-points',
      image,
      imagePullPolicy: 'IfNotPresent',
      command: ['mkdir', '-p', ...names.map((name) => `/mount-points/${name}`)],
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        allowPrivilegeEscalation: false,
        capabilities: { drop: ['ALL'] },
      },
      resources: { limits: { memory: '64Mi' } },
      volumeMounts: [{ name: CHAT_VOLUME, mountPath: '/mount-points' }],
    },
  ];
}

/** The empty volume a chat without a working copy is answered from: its own, never the data volume's shared directory. */
const CHAT_VOLUME = 'chat';

/** What a session pod gets of a container runtime on Kubernetes (protocol 9): only the bridge to the runtime's own pod. */
export interface RuntimePodParts {
  /** The bridge's socket directory in the agent container: read-only (protocol 9). */
  agentMounts: V1VolumeMount[];
  initContainers: V1Container[];
  volumes: V1Volume[];
}

/** The bridge's init container in the session pod, where the runner delivers the key (`DELIVER_KEY_SCRIPT`). */
export const BRIDGE_INIT = 'runtime-bridge';
/** Where the bridge reads the key: a volume of its own, which the agent container does not mount. */
const RUNTIME_KEY_DIR = '/runtime-key';
export const RUNTIME_KEY_FILE = `${RUNTIME_KEY_DIR}/key`;
/** Run in the bridge by the runner, with the key on its standard input (never in an argument): written to another name, then renamed, so the bridge never reads half of it. */
export const DELIVER_KEY_COMMAND = [
  'sh',
  '-c',
  `umask 077 && cat > ${RUNTIME_KEY_FILE}.tmp && mv ${RUNTIME_KEY_FILE}.tmp ${RUNTIME_KEY_FILE}`,
];

/**
 * The container runtime's part of a session pod (DAIL-2649): only the bridge, a native sidecar (an init container with `restartPolicy:
 * Always`, Kubernetes 1.29 or later) from the runner's image. It listens on the one unix socket of a directory that the agent mounts
 * read-only, and relays each connection to the gate of the session's runtime pod (`runtimePod`), sending the session's token first.
 * It makes its socket only when the runner has delivered the token and the gate's address into a memory volume that only it mounts,
 * so the agent, which starts when the socket exists, never finds a runtime it cannot reach, and never holds the token. The
 * sidecar itself is not in this pod: a child container is NATed to the address of the pod it runs in, and in this pod that is the
 * session's, whose proxy tunnels to the model endpoint.
 */
export function bridgeParts(input: { bridgeImage: string }): RuntimePodParts {
  return {
    agentMounts: [{ name: 'runtime-socket', mountPath: CONTAINER_RUNTIME_SOCKET_DIR, readOnly: true }],
    initContainers: [
      {
        name: BRIDGE_INIT,
        image: input.bridgeImage,
        imagePullPolicy: 'IfNotPresent',
        restartPolicy: 'Always',
        command: ['node', '/app/dist/runtime-gate.js', 'bridge'],
        env: [
          { name: 'DEVAILOOP_RUNTIME_SOCKET', value: CONTAINER_RUNTIME_SOCKET },
          { name: 'DEVAILOOP_RUNTIME_KEY', value: RUNTIME_KEY_FILE },
        ],
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65534,
          runAsGroup: 65534,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        // The agent starts only when the socket is there, which is when the key has been delivered.
        startupProbe: {
          exec: { command: ['test', '-S', CONTAINER_RUNTIME_SOCKET] },
          periodSeconds: 1,
          failureThreshold: 180,
        },
        resources: { limits: { memory: '128Mi' }, requests: { cpu: '10m' } },
        volumeMounts: [
          { name: 'runtime-socket', mountPath: CONTAINER_RUNTIME_SOCKET_DIR },
          { name: 'runtime-key', mountPath: RUNTIME_KEY_DIR },
        ],
      },
    ],
    volumes: [
      // The kubelet makes both world-writable, so the bridge (65534) can write them; the agent container mounts only the first, read-only.
      { name: 'runtime-socket', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
      { name: 'runtime-key', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
    ],
  };
}

/** The pod of a session's container runtime (`runtimePod`): its API, on the pod's loopback. */
export const RUNTIME_API = `127.0.0.1:${CONTAINER_RUNTIME_PORT}`;

/**
 * A session's container runtime in a pod of its own (DAIL-2649): a Docker-API sidecar, and a gate (the pod's one container, from the
 * runner's image) that is the only way in: it passes a connection to the Docker API only when it starts with the session's token,
 * which is in the pod's own Secret (`envFrom` of the gate alone, never of the sidecar, whose children are NATed to this pod's
 * address). Its labels are the runtime's, so the chart's policy lets it reach only the runtime's proxy, which has the Project's site
 * list and no model endpoint, and takes connections from page-reading session pods on the gate's port only.
 * It is a native sidecar (an init container with `restartPolicy: Always`, Kubernetes 1.29 or later), so it ends with the pod; its
 * `postStart` waits until the Docker API answers at `minApiVersion` or later, so the gate starts only then. It has no Secret, no
 * variable of the worker's or the Project's, and no host path: only the working copy (with each protected path laid over it
 * read-only, as a subPath mount of its own, exactly as a session pod's sidecar had it) and an emptyDir, capped, as its data-root,
 * which is not kept between sessions. Only the rootless mode exists here: a privileged sidecar would give the node away.
 * Switched off: the daemon cannot start in this pod (`NO_CONTAINER_RUNTIME` in backend.ts).
 */
export function runtimePod(
  settings: PodSettings,
  input: {
    name: string;
    instance?: string;
    project: string;
    image: string;
    cwd: string;
    readOnly: boolean;
    memory: string;
    cpus?: string;
    disk: string;
    /** The runner's own image, which the gate and the steps before the sidecar run from. */
    runnerImage: string;
    minApiVersion?: string;
    proxyEnv: Record<string, string>;
  },
): V1Pod {
  const rel = input.cwd.slice(DATA_DIR.length + 1);
  const mount = (subPath: string, readOnly: boolean) => ({
    name: 'data',
    mountPath: `${DATA_DIR}/${subPath}`,
    subPath,
    ...(readOnly ? { readOnly: true } : {}),
  });
  const chat = input.cwd === CHAT_DIR;
  const overlays =
    input.readOnly || chat
      ? []
      : PROTECTED_PATHS.filter((entry) => entry.base === 'working-copy').map((entry) =>
          mount(posix.join(rel, entry.path), true),
        );
  const wanted = input.minApiVersion ?? DEFAULT_MIN_API_VERSION;
  const ask = `docker -H tcp://127.0.0.1:${CONTAINER_RUNTIME_PORT} version --format '{{.Server.APIVersion}}'`;
  const waitForApi = `i=0; while [ $i -lt 60 ]; do v=$(${ask} 2>/dev/null) && [ -n "$v" ] && [ "$(printf '%s\\n%s\\n' "${wanted}" "$v" | sort -V | head -n1)" = "${wanted}" ] && exit 0; i=$((i+1)); sleep 1; done; exit 1`;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: labelsOf(settings, input.instance, CONTAINER_RUNTIME_KIND),
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...serviceAccountOf(settings),
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      // Beside the session pod: the working copy is a volume of the one claim, which may be mounted on one node only.
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      ...initContainersOf(settings, [
        ...(!chat && inProjectDirectory(input.project, input.cwd)
          ? [chainCheckInit(input.runnerImage, input.project, input.cwd)]
          : []),
        // The protected paths the working copy lacks are made first, as the Agent, so each can be mounted over it.
        ...(input.readOnly
          ? []
          : [
              {
                name: 'protected-paths',
                // The runner's own image, never the Agent's, which the Project chooses (DAIL-2764): this step runs after the chain check and before the sidecar mounts the working copy.
                image: input.runnerImage,
                imagePullPolicy: 'IfNotPresent' as const,
                command: ['sh', '-c', PROTECTED_PATHS_SCRIPT, 'sh', ...protectedPathsScriptArgs(input.cwd)],
                securityContext: {
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ['ALL'] },
                },
                resources: { limits: { memory: '64Mi' } },
                // Only the Ticket's working copy, over `working-copies` read-only (it is mounted after the chain check, which ran first): nothing here can swap a folder of `working-copies`.
                volumeMounts: chat
                  ? [mount(rel, false)]
                  : projectParts(input.project, input.cwd, false)!
                      .slice(2)
                      .filter((part) => !part.empty)
                      .map((part) => mount(part.path, part.readOnly)),
              },
            ]),
        {
          name: 'container-runtime',
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          restartPolicy: 'Always',
          env: [
            { name: 'DOCKER_TLS_CERTDIR', value: '' },
            ...Object.entries(input.proxyEnv).map(([name, value]) => ({ name, value })),
          ],
          // The rootless daemon needs its user-namespace helpers, which are setuid, and a seccomp and AppArmor profile that lets it make namespaces.
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            allowPrivilegeEscalation: true,
            capabilities: { drop: ['ALL'] },
            procMount: 'Unmasked',
            seccompProfile: { type: 'Unconfined' },
            appArmorProfile: { type: 'Unconfined' },
          },
          lifecycle: { postStart: { exec: { command: ['sh', '-c', waitForApi] } } },
          resources: {
            limits: { memory: quantityOf(input.memory), ...(input.cpus ? { cpu: input.cpus } : {}) },
            requests: { cpu: '250m' },
          },
          volumeMounts: [
            { name: 'runtime-data', mountPath: '/home/rootless/.local/share/docker' },
            chat ? { name: CHAT_VOLUME, mountPath: CHAT_DIR, readOnly: true } : mount(rel, input.readOnly),
            ...overlays,
          ],
        },
      ]),
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.runnerImage,
          imagePullPolicy: 'IfNotPresent',
          command: ['node', '/app/dist/runtime-gate.js', 'gate'],
          envFrom: [{ secretRef: { name: input.name } }],
          ports: [{ containerPort: RUNTIME_GATE_PORT }],
          securityContext: {
            runAsNonRoot: true,
            runAsUser: NODE_UID,
            runAsGroup: NODE_UID,
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          resources: { limits: { memory: '64Mi' }, requests: { cpu: '10m', memory: '32Mi' } },
        },
      ],
      volumes: [
        { name: 'data', persistentVolumeClaim: { claimName: settings.dataClaim } },
        { name: 'runtime-data', emptyDir: { sizeLimit: quantityOf(input.disk) } },
        ...(chat ? [{ name: CHAT_VOLUME, emptyDir: { sizeLimit: '1Mi' } }] : []),
      ],
    },
  };
}

/** The name of the init container that checks the working directory's chain; the backend tells its failure from the others by it. */
export const CHAIN_CHECK_INIT = 'working-copy-check';

/** Whether a working directory is a folder of the Project's own directory, which is what the chain check walks. */
const inProjectDirectory = (project: string, cwd: string) => cwd.startsWith(`${projectDirOf(DATA_DIR, project)}/`);

/**
 * The first init step of a pod that mounts the working directory as a mount of its own (a code review, a container runtime): the
 * runner's own image, not the Agent's, which the Project chooses, checks with `WORKING_COPY_CHAIN_SCRIPT` that every folder from the
 * Project's directory down to the working directory is a real folder. It mounts the Project's directory (never the working directory,
 * whose own mount would follow a link and pass), read-only; it exits with 3 and says why in its termination message. The kubelet
 * makes a container's subPath mounts only as it creates the container, after the init steps before it have ended.
 */
function chainCheckInit(runnerImage: string | undefined, project: string, cwd: string): V1Container {
  if (!runnerImage)
    throw new Error(
      'The working copy was not used: the runner does not know its own image (DEVAILOOP_RUNNER_IMAGE), which checks it.',
    );
  const dir = projectDirOf(DATA_DIR, project);
  return {
    name: CHAIN_CHECK_INIT,
    image: runnerImage,
    imagePullPolicy: 'IfNotPresent',
    command: ['sh', '-c', WORKING_COPY_CHAIN_SCRIPT, 'sh', ...workingCopyChainArgs(project, cwd)],
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true },
    resources: { limits: { memory: '64Mi' } },
    volumeMounts: [{ name: 'data', mountPath: dir, subPath: `${PROJECTS_DIR}/${project}`, readOnly: true }],
  };
}

/**
 * What a session sees of the data volume: only the Project's own Claude Code directory and the Project's own parts (`projectParts`:
 * the home, `transfer` and `working-copies`, the last two read-only, and the Ticket's working copy over it) and, for a chat that
 * has no working copy, an empty directory, each a subPath of the worker's volume at the same path as in the worker. Never the
 * bundle, the SDK cache, the worker's credential or the GitHub App's key. HOME and the config variable are the Project's own and
 * are set here, so the worker cannot choose others. Mounts are listed parent before child.
 */
function sessionData(project: string, cwd: string, profile: EngineProfile, readOnly: boolean) {
  const part = (path: string, ro = false) => ({
    path: `${DATA_DIR}/${path}`,
    subPath: path,
    ...(ro ? { readOnly: true } : {}),
  });
  const parts = cwd === CHAT_DIR ? null : projectParts(project, cwd, readOnly);
  return {
    mounts: [
      part(`${profile.configDir}/${project}`),
      // A chat or a relevance check has no working copy of the Project's, but HOME is its home: that, and no more of the Project's directory.
      ...(parts ? [] : [part(homePartOf(project))]),
      ...(cwd === CHAT_DIR
        ? [{ path: CHAT_DIR, subPath: '', readOnly: true, empty: true as const }]
        : parts
          ? parts.map((p) =>
              p.empty
                ? { path: `${DATA_DIR}/${p.path}`, subPath: '', readOnly: true, empty: true as const }
                : part(p.path, p.readOnly),
            )
          : [part(cwd.slice(DATA_DIR.length + 1), readOnly)]),
    ],
    env: [
      { name: 'HOME', value: agentHomeOf(DATA_DIR, project) },
      { name: profile.configEnvVar, value: posix.join(DATA_DIR, profile.configDir, project) },
    ],
  };
}

/** The Secret holding a session's environment, so that its values are never in the pod's spec. Owned by the runner like the pod, and deleted with it. */
export function envSecret(
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'ownerPod'>,
  name: string,
  env: Record<string, string>,
  instance?: string,
  kind?: string,
): V1Secret {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name,
      namespace: settings.namespace,
      labels: labelsOf(settings, instance, kind),
      // No `blockOwnerDeletion`: with the OwnerReferencesPermissionEnforcement admission plugin it needs a right the runner does not have.
      ...(settings.ownerPod
        ? {
            ownerReferences: [
              { apiVersion: 'v1', kind: 'Pod', name: settings.ownerPod.name, uid: settings.ownerPod.uid },
            ],
          }
        : {}),
    },
    type: 'Opaque',
    stringData: env,
  };
}

/** The pod of one session: the engine's program in the Agent's image, talking over stdio (attach). The environment comes from `envSecret`. */
export function sessionPod(
  settings: PodSettings,
  input: {
    name: string;
    project: string;
    image: string;
    instance?: string;
    cwd: string;
    args: string[];
    profile?: EngineProfile;
    readOnly?: boolean;
    /** Whether there is a Secret of the same name with the session's environment. */
    hasEnv: boolean;
    /** A page-reading session: its pod is labelled for the chart's page-reading policy, which lets it reach its egress proxy only. */
    pageReading?: boolean;
    /** The container runtime's parts, from `runtimePodParts`. */
    runtime?: RuntimePodParts;
    /** The runner's own image, which checks the working directory of a read-only pod or one with a runtime. */
    runnerImage?: string;
  },
): V1Pod {
  const profile = input.profile ?? profileOf();
  const data = sessionData(input.project, input.cwd, profile, input.readOnly ?? false);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, profile.program, ...input.args],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
    secretName: input.hasEnv ? input.name : undefined,
    stdin: true,
    ...(input.pageReading ? { kind: PAGE_READING_KIND } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(input.cwd !== CHAT_DIR && inProjectDirectory(input.project, input.cwd) && input.readOnly
      ? { chainCheck: chainCheckInit(input.runnerImage, input.project, input.cwd) }
      : {}),
  });
}

/** The pod of a Project's command: `srt` runs the script with a session's mounts and sandbox settings, and no variable of the worker's. */
export function commandPod(
  settings: PodSettings,
  input: {
    name: string;
    project: string;
    image: string;
    instance?: string;
    cwd: string;
    script: string;
    allowedDomains: string[];
    denyRead: string[];
    denyWrite?: string[];
    /** A command behind the egress proxy: its pod is labelled for the chart's page-reading policy, which lets it reach its proxy only. */
    pageReading?: boolean;
    /** Whether there is a Secret of the same name with the command's environment (the proxy's variables). */
    hasEnv?: boolean;
    /** The container runtime's parts, from `bridgeParts`: the sandbox lets the bridge's socket through. */
    runtime?: RuntimePodParts;
  },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), false);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [
      ...INIT,
      'sh',
      '-c',
      COMMAND_WRAPPER,
      'sh',
      commandSandboxSettings({ ...input, containerRuntime: input.runtime !== undefined }),
      input.script,
    ],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
    ...(input.hasEnv ? { secretName: input.name } : {}),
    ...(input.pageReading ? { kind: PAGE_READING_KIND } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
  });
}

/** The pod of a session of the new engine: the mounts of a command's pod, kept alive for the commands run in it. */
export function engineContainerPod(
  settings: PodSettings,
  input: {
    name: string;
    project: string;
    image: string;
    instance?: string;
    cwd: string;
    readOnly: boolean;
    runnerImage?: string;
  },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), input.readOnly);
  return podOf(settings, {
    ...(input.readOnly && inProjectDirectory(input.project, input.cwd)
      ? { chainCheck: chainCheckInit(input.runnerImage, input.project, input.cwd) }
      : {}),
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, 'sleep', 'infinity'],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
  });
}

/** What an `exec` in an engine pod runs for one command (the counterpart of `engineExecArgs`): the wrapper in the working directory. */
export function engineExecCommand(input: {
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
    'sh',
    '-c',
    `cd "$4" && ${EXEC_WRAPPER}`,
    'sh',
    commandSandboxSettings(input),
    input.script,
    input.pidFile,
    input.cwd,
  ];
}

/** The pod of the sandbox check: nothing of the data volume, and the check's script. */
export function sandboxCheckPod(
  settings: PodSettings,
  input: { name: string; image: string; instance?: string },
): V1Pod {
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: ['sh', '-c', SANDBOX_CHECK_SCRIPT, 'sh', sandboxCheckSettings()],
  });
}

/**
 * The pod of the start-time probe (never run: it is only a dry-run create). It is the sandbox check's pod, an allowed pod, with
 * one difference: it mounts the whole data claim, no subPath. Only the admission policy's volume rule refuses that, so a refusal
 * that names the policy shows that rule is enforced.
 */
export function admissionProbePod(settings: PodSettings, input: { name: string; image: string }): V1Pod {
  const pod = sandboxCheckPod(settings, input);
  pod.spec!.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: settings.dataClaim } }];
  pod.spec!.containers[0]!.volumeMounts = [{ name: 'data', mountPath: '/probe', readOnly: true }];
  return pod;
}

/** The pod that asks a Local LLM for one token, set up as a session's is. */
export function localLlmCheckPod(
  settings: PodSettings,
  input: { name: string; image: string; instance?: string; host: string; port: number; model: string },
): V1Pod {
  const bare = input.host.replace(/^\[|\]$/g, '');
  const url = `http://${bare.includes(':') ? `[${bare}]` : bare}:${input.port}`;
  const body = JSON.stringify({ model: input.model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] });
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: ['sh', '-c', LOCAL_LLM_CHECK_SCRIPT, 'sh', url, body],
  });
}

/** The pod that requests a URL as a session's command would, with nothing of the data volume. */
export function urlCheckPod(
  settings: PodSettings,
  input: { name: string; image: string; instance?: string; url: string; allowedDomains: string[] },
): V1Pod {
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: ['sh', '-c', URL_CHECK_SCRIPT, 'sh', urlCheckSettings(input.allowedDomains), input.url],
  });
}

/** The label of a screenshot pod. It has no session label: it is not a session, so no policy or selector of sessions reaches it. */
export const SCREENSHOT_LABEL = 'devailoop.screenshot';

/** The label selector for the screenshot pods of this runner. */
export const screenshotSelector = (settings: Pick<PodSettings, 'owner'>) =>
  `${SCREENSHOT_LABEL}=1,${OWNER_LABEL}=${labelValue(settings.owner)}`;

/**
 * The pod of one screenshot run (the counterpart of `screenshotRunArgs`): the screenshot image with its own entrypoint, the
 * pages on stdin, nothing of the data volume, no service account, no variable and no init. A read-only root with the two
 * places the browser writes to, in memory; the memory limit holds those too. Chromium's own sandbox makes user namespaces,
 * so the seccomp and AppArmor profiles are the Agent's: the runtime's refuse them, and a node without AppArmor rejects a
 * pod that asks for the runtime's. Its network is shut by a NetworkPolicy that selects the screenshot label
 * (docs/kubernetes-worker.md).
 */
export function screenshotPod(
  settings: Pick<
    PodSettings,
    'namespace' | 'owner' | 'pullSecret' | 'sessionAccount' | 'workerNode' | 'limits' | 'seccompProfile' | 'networkWait'
  >,
  input: { name: string; image: string; instance?: string },
): V1Pod {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: {
        [SCREENSHOT_LABEL]: '1',
        [OWNER_LABEL]: labelValue(settings.owner),
        ...(input.instance ? { [INSTANCE_LABEL]: labelValue(input.instance) } : {}),
      },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...serviceAccountOf(settings),
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile: seccompProfileOf(settings),
      },
      ...initContainersOf(settings),
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          stdin: true,
          stdinOnce: true,
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
            appArmorProfile: appArmorProfileOf(settings),
          },
          resources: { limits: { memory: '2Gi' }, requests: { cpu: '500m', memory: '1Gi' } },
          volumeMounts: [
            { name: 'tmp', mountPath: '/tmp' },
            { name: 'shm', mountPath: '/dev/shm' },
          ],
        },
      ],
      volumes: [
        { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
        { name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
      ],
    },
  };
}

/**
 * A pod of a page-reading session's network: its egress proxy (`proxy`), or the self-test (`probe`), which carries the
 * session pod's own labels so that the same NetworkPolicy shapes what it sees. The runner's own image, as nobody, with a
 * read-only root, no capability and 128Mi of memory, 512Mi for a container runtime's proxy (the counterpart of `egressContainerOptions`). Nothing of the data volume.
 */
export function egressPod(
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'sessionAccount' | 'workerNode' | 'networkWait'>,
  input: {
    name: string;
    image: string;
    instance?: string;
    /**
     * `network-probe` carries an ordinary session pod's labels, to try what its NetworkPolicy lets it reach. `runtime-proxy` is the
     * proxy of a session's container runtime pod, with a site list and no model endpoint, and `runtime-probe` its self-test, which
     * carries the runtime pod's labels.
     */
    role: 'proxy' | 'probe' | 'network-probe' | 'runtime-proxy' | 'runtime-probe';
    env: Record<string, string>;
  },
): V1Pod {
  const relays = input.role === 'proxy' || input.role === 'runtime-proxy';
  // The runtime's proxy relays image pulls, which are large.
  const memoryMib = input.role === 'runtime-proxy' ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: labelsOf(
        settings,
        input.instance,
        input.role === 'proxy'
          ? PAGE_READING_PROXY_KIND
          : input.role === 'runtime-proxy'
            ? CONTAINER_RUNTIME_PROXY_KIND
            : input.role === 'runtime-probe'
              ? CONTAINER_RUNTIME_KIND
              : input.role === 'network-probe'
                ? SESSION_KIND
                : PAGE_READING_KIND,
      ),
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...serviceAccountOf(settings),
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: NODE_UID,
        runAsGroup: NODE_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      ...initContainersOf(settings),
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          command: [
            'node',
            ...(relays ? relayNodeFlags(memoryMib) : []),
            relays ? '/app/dist/egress-proxy.js' : '/app/dist/egress-probe.js',
          ],
          env: Object.entries(input.env).map(([name, value]) => ({ name, value })),
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          resources: { limits: { memory: `${memoryMib}Mi` }, requests: { cpu: '50m', memory: '64Mi' } },
        },
      ],
    },
  };
}

/** The user `node` of the runner's image, which the egress pods run as. */
const NODE_UID = 1000;
