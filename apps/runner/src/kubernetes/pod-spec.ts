import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { V1Container, V1HostAlias, V1Pod, V1Secret, V1Volume, V1VolumeMount } from '@kubernetes/client-node';
import { PROJECTS_DIR, PROTECTED_PATHS, agentHomeOf, projectDirOf } from '@devailoop/runner-shared';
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
  SESSION_LABEL,
  type AgentContainerSettings,
  commandSandboxSettings,
  sandboxCheckSettings,
} from '../docker-args';
import {
  CONTAINER_RUNTIME_HOST,
  CONTAINER_RUNTIME_PORT,
  CONTAINER_RUNTIME_SOCKET,
  CONTAINER_RUNTIME_SOCKET_DIR,
  DEFAULT_MIN_API_VERSION,
  PROTECTED_PATHS_SCRIPT,
  bridgeSocatArgs,
  protectedPathsScriptArgs,
} from '../container-runtime';
import { type EngineProfile, profileOf } from '../engines';
import { DATA_DIR } from '../request-checks';

/** The one container of every pod the runner makes. */
export const CONTAINER_NAME = 'agent';

/** The init of the Agent's image (the counterpart of Docker's `--init`): it forwards signals to the program and reaps what it leaves behind. Kubernetes has none, so the program would be PID 1, which the kernel gives no default signal action. */
export const INIT = ['/usr/bin/tini', '--'];

/** The user of the Agent's image (`useradd --uid 1001 agent`); Kubernetes needs the number, not the name. */
export const AGENT_UID = 1001;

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
  `${SESSION_LABEL} in (${SESSION_KIND},${PAGE_READING_KIND},${PAGE_READING_PROXY_KIND}),${OWNER_LABEL}=${labelValue(settings.owner)}`;

/** Every pod of any runner in the namespace that is a session's, for finding other instances. */
export const anySessionSelector = `${SESSION_LABEL} in (${SESSION_KIND},${PAGE_READING_KIND},${PAGE_READING_PROXY_KIND})`;

/** The ServiceAccount of a pod: the session one, which has no token (and the pod mounts none: `automountServiceAccountToken: false`). */
const serviceAccountOf = (settings: Pick<PodSettings, 'sessionAccount'>) =>
  settings.sessionAccount ? { serviceAccountName: settings.sessionAccount } : {};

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
    mounts?: { path: string; subPath: string; readOnly?: boolean }[];
    stdin?: boolean;
    kind?: string;
    /** A container runtime's parts: native sidecar, its init steps, its host alias and volume. */
    runtime?: RuntimePodParts;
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
      ...(input.runtime
        ? { hostAliases: input.runtime.hostAliases, initContainers: input.runtime.initContainers }
        : {}),
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile:
          limits.seccomp === 'unconfined'
            ? { type: 'Unconfined' }
            : { type: 'Localhost', localhostProfile: settings.seccompProfile },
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
            appArmorProfile:
              limits.apparmor === 'unconfined'
                ? { type: 'Unconfined' }
                : { type: 'Localhost', localhostProfile: limits.apparmor },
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
                  ...input.mounts.map((mount) => ({
                    name: 'data',
                    mountPath: mount.path,
                    subPath: mount.subPath,
                    ...(mount.readOnly ? { readOnly: true } : {}),
                  })),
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
              ...(input.runtime?.volumes ?? []),
            ],
          }
        : {}),
    },
  };
}

/** What a session pod gets of a container runtime on Kubernetes (protocol 7). */
export interface RuntimePodParts {
  /** The bridge's socket directory in the agent container: read-only (protocol 9). */
  agentMounts: V1VolumeMount[];
  hostAliases: V1HostAlias[];
  initContainers: V1Container[];
  volumes: V1Volume[];
}

/**
 * The container runtime of a session pod: a Docker-API sidecar in the pod itself, so that it shares the pod's network and so the
 * page-reading NetworkPolicy, which lets the pod reach its egress proxy only, binds it and the containers it starts. It is a
 * native sidecar (an init container with `restartPolicy: Always`, Kubernetes 1.29 or later), so it ends with the agent and the pod
 * completes; its `postStart` waits until the Docker API answers at `minApiVersion` or later, so the agent starts only then.
 * `container-runtime` is a host alias of 127.0.0.1, which makes `DOCKER_HOST` the same as on Docker. The sidecar has no Secret,
 * no variable of the worker's or the Project's, and no host path: only the working copy (with each protected path laid over it
 * read-only, as a subPath mount of its own) and an emptyDir, capped, as its data-root. The data-root is not kept between sessions.
 * Only the rootless mode exists here: a privileged sidecar would give the node away.
 */
export function runtimePodParts(input: {
  image: string;
  agentImage: string;
  cwd: string;
  readOnly: boolean;
  memory: string;
  cpus?: string;
  disk: string;
  /** The runner's own image, which the bridge (socat) runs from. */
  bridgeImage: string;
  minApiVersion?: string;
  proxyEnv: Record<string, string>;
}): RuntimePodParts {
  const rel = input.cwd.slice(DATA_DIR.length + 1);
  const mount = (subPath: string, readOnly: boolean) => ({
    name: 'data',
    mountPath: `${DATA_DIR}/${subPath}`,
    subPath,
    ...(readOnly ? { readOnly: true } : {}),
  });
  const overlays = input.readOnly
    ? []
    : PROTECTED_PATHS.filter((entry) => entry.base === 'working-copy').map((entry) =>
        mount(posix.join(rel, entry.path), true),
      );
  const wanted = input.minApiVersion ?? DEFAULT_MIN_API_VERSION;
  const ask = `docker -H tcp://127.0.0.1:${CONTAINER_RUNTIME_PORT} version --format '{{.Server.APIVersion}}'`;
  const waitForApi = `i=0; while [ $i -lt 60 ]; do v=$(${ask} 2>/dev/null) && [ -n "$v" ] && [ "$(printf '%s\\n%s\\n' "${wanted}" "$v" | sort -V | head -n1)" = "${wanted}" ] && exit 0; i=$((i+1)); sleep 1; done; exit 1`;
  return {
    agentMounts: [{ name: 'runtime-socket', mountPath: CONTAINER_RUNTIME_SOCKET_DIR, readOnly: true }],
    hostAliases: [{ ip: '127.0.0.1', hostnames: [CONTAINER_RUNTIME_HOST] }],
    initContainers: [
      // The protected paths the working copy lacks are made first, as the Agent, so each can be mounted over it.
      ...(input.readOnly
        ? []
        : [
            {
              name: 'protected-paths',
              image: input.agentImage,
              imagePullPolicy: 'IfNotPresent' as const,
              command: ['sh', '-c', PROTECTED_PATHS_SCRIPT, 'sh', ...protectedPathsScriptArgs(input.cwd)],
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['ALL'] },
              },
              resources: { limits: { memory: '64Mi' } },
              volumeMounts: [mount(rel, false)],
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
          mount(rel, input.readOnly),
          ...overlays,
        ],
      },
      // The bridge (protocol 9): socat from the runner's image, hard-wired to the sidecar, no variable, no Secret, only the socket's volume.
      {
        name: 'runtime-bridge',
        image: input.bridgeImage,
        imagePullPolicy: 'IfNotPresent',
        restartPolicy: 'Always',
        command: ['socat', ...bridgeSocatArgs(`${CONTAINER_RUNTIME_HOST}:${CONTAINER_RUNTIME_PORT}`)],
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65534,
          runAsGroup: 65534,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        // The agent starts only when the socket is there.
        startupProbe: {
          exec: { command: ['test', '-S', CONTAINER_RUNTIME_SOCKET] },
          periodSeconds: 1,
          failureThreshold: 60,
        },
        resources: { limits: { memory: '64Mi' }, requests: { cpu: '10m' } },
        volumeMounts: [{ name: 'runtime-socket', mountPath: CONTAINER_RUNTIME_SOCKET_DIR }],
      },
    ],
    volumes: [
      { name: 'runtime-data', emptyDir: { sizeLimit: quantityOf(input.disk) } },
      // The kubelet makes it world-writable, so the bridge (65534) can write it; the agent container mounts it read-only.
      { name: 'runtime-socket', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
    ],
  };
}

/**
 * What a session sees of the data volume: only the Project's own Claude Code directory and the Project's own directory
 * (and the working directory of a chat that has none in it), each a subPath of the worker's volume at the same path as
 * in the worker. Never the bundle, the SDK cache, the worker's credential or the GitHub App's key. HOME and the config
 * variable are the Project's own and are set here, so the worker cannot choose others. Read-only (a code review), the
 * working directory is a mount of its own over the Project's, read-only.
 */
function sessionData(project: string, cwd: string, profile: EngineProfile, readOnly: boolean) {
  const part = (path: string, ro = false) => ({
    path: `${DATA_DIR}/${path}`,
    subPath: path,
    ...(ro ? { readOnly: true } : {}),
  });
  const inProjectDir = cwd.startsWith(`${projectDirOf(DATA_DIR, project)}/`);
  return {
    mounts: [
      part(`${profile.configDir}/${project}`),
      part(`${PROJECTS_DIR}/${project}`),
      ...(inProjectDir && !readOnly ? [] : [part(cwd.slice(DATA_DIR.length + 1), readOnly)]),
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
): V1Secret {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name,
      namespace: settings.namespace,
      labels: labelsOf(settings, instance),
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
  },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), false);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, 'sh', '-c', COMMAND_WRAPPER, 'sh', commandSandboxSettings(input), input.script],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
  });
}

/** The pod of a session of the new engine: the mounts of a command's pod, kept alive for the commands run in it. */
export function engineContainerPod(
  settings: PodSettings,
  input: { name: string; project: string; image: string; instance?: string; cwd: string; readOnly: boolean },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), input.readOnly);
  return podOf(settings, {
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

/** The label of a screenshot pod. It has no session label: it is not a session, so no policy or selector of sessions reaches it. */
export const SCREENSHOT_LABEL = 'devailoop.screenshot';

/** The label selector for the screenshot pods of this runner. */
export const screenshotSelector = (settings: Pick<PodSettings, 'owner'>) =>
  `${SCREENSHOT_LABEL}=1,${OWNER_LABEL}=${labelValue(settings.owner)}`;

/**
 * The pod of one screenshot run (the counterpart of `screenshotRunArgs`): the screenshot image with its own entrypoint, the
 * pages on stdin, nothing of the data volume, no service account, no variable and no init. A read-only root with the two
 * places the browser writes to, in memory; the memory limit holds those too. Chromium runs without its own sandbox, so
 * the pod's seccomp and AppArmor profiles are the runtime's, not the Agent's. Its network is shut by a NetworkPolicy
 * that selects the screenshot label (docs/kubernetes-worker.md).
 */
export function screenshotPod(
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'sessionAccount' | 'workerNode'>,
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
        seccompProfile: { type: 'RuntimeDefault' },
      },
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
            appArmorProfile: { type: 'RuntimeDefault' },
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
 * read-only root, no capability and 128Mi of memory, 512Mi for the proxy of a session with a container runtime (the counterpart of `egressContainerOptions`). Nothing of the data volume.
 */
export function egressPod(
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'sessionAccount' | 'workerNode'>,
  input: {
    name: string;
    image: string;
    instance?: string;
    role: 'proxy' | 'probe';
    env: Record<string, string>;
    containerRuntime?: boolean;
  },
): V1Pod {
  const memoryMib = input.role === 'proxy' && input.containerRuntime ? EGRESS_RUNTIME_MEMORY_MIB : EGRESS_MEMORY_MIB;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: labelsOf(settings, input.instance, input.role === 'proxy' ? PAGE_READING_PROXY_KIND : PAGE_READING_KIND),
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      ...serviceAccountOf(settings),
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 5,
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: NODE_UID,
        runAsGroup: NODE_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          command: [
            'node',
            ...(input.role === 'proxy' ? relayNodeFlags(memoryMib) : []),
            input.role === 'proxy' ? '/app/dist/egress-proxy.js' : '/app/dist/egress-probe.js',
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
