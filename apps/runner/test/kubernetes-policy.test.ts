import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import {
  type PodSettings,
  commandPod,
  egressPod,
  engineContainerPod,
  envSecret,
  localLlmCheckPod,
  urlCheckPod,
  bridgeParts,
  runtimePod,
  sandboxCheckPod,
  admissionProbePod,
  screenshotPod,
  sessionPod,
} from '../src/kubernetes/pod-spec';
import { type Admission, chart, refusalsOf } from './admission';

/** What templates/runner-policy.yaml adds to the rules of the file: the values of the release. */
const runtimeImage = `docker:27.5-dind-rootless@sha256:${'a'.repeat(64)}`;
/** A release with runner.containerRuntime on; `off` below is the same release with it off, the chart's default. */
const release = { claim: 'data-w-0', pullSecret: 'registry-pull', sessionAccount: 'w-runner-session', runtimeImage };
const RUNNER = 'system:serviceaccount:devailoop:w-runner';

const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: release.claim,
  owner: release.claim,
  pullSecret: release.pullSecret,
  sessionAccount: release.sessionAccount,
  ownerPod: { name: 'w-runner-abc', uid: '1234' },
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};

type Json = Record<string, unknown>;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const refusals = (admission: Admission) => refusalsOf({ ...release, runner: RUNNER }, admission);

const create = (pod: V1Pod) =>
  refusals({ operation: 'CREATE', resource: 'pods', name: pod.metadata!.name!, object: plain(pod) });
const bad = (
  pod: V1Pod,
  change: (spec: NonNullable<V1Pod['spec']> & Json) => void,
  named = 'devailoop-session-0123456789ab',
) => {
  const copy = plain(pod);
  copy.metadata!.name = named;
  change(copy.spec as NonNullable<V1Pod['spec']> & Json);
  return create(copy);
};

const image = 'registry.example.com/devailoop-agent-base@sha256:abc';
const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const runtime = bridgeParts({ bridgeImage: 'registry.example.com/devailoop-runner:1' });
const runtimeInput = {
  name: 'devailoop-runtime-0123456789ab',
  project: 'SHOP',
  image: runtimeImage,
  cwd,
  readOnly: false,
  memory: '2g',
  disk: '10g',
  runnerImage: 'registry.example.com/devailoop-runner:1',
  proxyEnv: { HTTP_PROXY: 'http://proxy:3128' },
};
const session = sessionPod(settings, {
  name: 'devailoop-session-0123456789ab',
  project: 'SHOP',
  image,
  instance: 'inst',
  cwd,
  args: ['-p'],
  hasEnv: true,
});

/** Every kind of pod the runner makes, with its settings. */
const podsOf = (settings: PodSettings): Record<string, V1Pod> => ({
  'a session': sessionPod(settings, {
    name: 'devailoop-session-0123456789ab',
    project: 'SHOP',
    image,
    instance: 'inst',
    cwd,
    args: ['-p'],
    hasEnv: true,
  }),
  'a session with a container runtime': sessionPod(settings, {
    name: 'devailoop-session-0123456789ab',
    project: 'SHOP',
    image,
    cwd,
    args: ['-p'],
    hasEnv: true,
    pageReading: true,
    runtime,
    runnerImage: image,
  }),
  'a read-only session (a review)': sessionPod(settings, {
    name: 'devailoop-session-0123456789ab',
    project: 'SHOP',
    image,
    cwd,
    args: ['-p'],
    hasEnv: false,
    readOnly: true,
    runnerImage: image,
  }),
  'a chat without a working copy': sessionPod(settings, {
    name: 'devailoop-session-0123456789ab',
    project: 'SHOP',
    image,
    cwd: '/data/chat-without-working-copy',
    args: [],
    hasEnv: true,
  }),
  'a relevance check': sessionPod(settings, {
    name: 'devailoop-session-0123456789ab',
    project: 'SHOP',
    image,
    cwd: '/data/relevance-checks/SHOP/abc',
    args: [],
    hasEnv: true,
    readOnly: true,
  }),
  'a command': commandPod(settings, {
    name: 'devailoop-command-0123456789ab',
    project: 'SHOP',
    image,
    cwd,
    script: 'true',
    allowedDomains: [],
    denyRead: [],
  }),
  'an engine pod': engineContainerPod(settings, {
    name: 'devailoop-engine-0123456789ab',
    project: 'SHOP',
    image,
    cwd,
    readOnly: false,
  }),
  'the sandbox check': sandboxCheckPod(settings, { name: 'devailoop-check-0123456789ab', image }),
  'the Local LLM check': localLlmCheckPod(settings, {
    name: 'devailoop-llm-check-0123456789ab',
    image,
    host: 'llm.local',
    port: 11434,
    model: 'm',
  }),
  'the test of a URL': urlCheckPod(settings, {
    name: 'devailoop-check-0123456789ab',
    image,
    url: 'https://registry.npmjs.org/',
    allowedDomains: ['registry.npmjs.org'],
  }),
  'a screenshot pod': screenshotPod(settings, { name: 'devailoop-screenshot-0123456789ab', image }),
  'an egress proxy': egressPod(settings, {
    name: 'devailoop-proxy-0123456789ab',
    image,
    role: 'proxy',
    env: { A: 'b' },
  }),
  'the egress proxy of a container runtime': egressPod(settings, {
    name: 'devailoop-proxy-0123456789ab',
    image,
    role: 'runtime-proxy',
    env: { A: 'b' },
  }),
  'the self-test of a container runtime’s network': egressPod(settings, {
    name: 'devailoop-probe-0123456789ab',
    image,
    role: 'runtime-probe',
    env: {},
  }),
  'a container runtime': runtimePod(settings, runtimeInput),
  'a container runtime with a read-only working copy': runtimePod(settings, { ...runtimeInput, readOnly: true }),
  'a container runtime whose published ports are forwarded': runtimePod(settings, {
    ...runtimeInput,
    portForward: true,
  }),
  'the network probe': egressPod(settings, {
    name: 'devailoop-probe-0123456789ab',
    image,
    role: 'network-probe',
    env: { DEVAILOOP_EGRESS_FORBIDDEN: 'runner:7070' },
  }),
  'the egress probe': egressPod(settings, { name: 'devailoop-probe-0123456789ab', image, role: 'probe', env: {} }),
});
const everyPod = podsOf(settings);

const networkWait = {
  image: 'registry.example.com/devailoop-runner:1',
  targets: ['10.96.0.1:443', '169.254.169.254:80'],
};

describe('the admission policy of the runner (deploy/helm/devailoop-worker/files/runner-policy.yaml)', () => {
  describe('admits what the runner makes', () => {
    for (const [what, pod] of Object.entries(everyPod))
      it(what, () => {
        expect(create(pod)).toEqual([]);
      });

    // A network plugin may apply a pod's policy only after its program has started (kind's does), so none may start before it.
    for (const [what, pod] of Object.entries(podsOf({ ...settings, networkWait })))
      it(`${what}, waiting for its NetworkPolicy before anything else runs`, () => {
        const [first, ...rest] = pod.spec!.initContainers!;
        expect(first).toMatchObject({
          name: 'network-wait',
          image: networkWait.image,
          command: ['node', '/app/dist/network-wait.js'],
          env: [{ name: 'DEVAILOOP_WAIT_CLOSED', value: '10.96.0.1:443,169.254.169.254:80' }],
        });
        expect(first).not.toHaveProperty('volumeMounts');
        expect(first).not.toHaveProperty('restartPolicy');
        expect(rest).toEqual(everyPod[what]!.spec!.initContainers ?? []);
        expect(create(pod)).toEqual([]);
      });

    it('a create request with no subResource key, as the API server sends it, and one with an empty key', () => {
      const request = {
        operation: 'CREATE' as const,
        resource: 'pods' as const,
        name: session.metadata!.name!,
        object: plain(session),
      };
      expect(refusals(request)).toEqual([]);
      expect(refusals({ ...request, subResource: '' })).toEqual([]);
    });

    it('the probe pod is refused by the volume rule alone, and is the sandbox check pod otherwise', () => {
      const name = 'devailoop-check-0123456789ab';
      const probe = admissionProbePod(settings, { name, image });
      expect(create(probe)).toEqual([expect.stringContaining('subPath of the worker')]);
      const check = sandboxCheckPod(settings, { name, image });
      const strip = (pod: V1Pod) => ({
        ...plain(pod),
        spec: {
          ...plain(pod).spec,
          volumes: undefined,
          containers: [{ ...plain(pod).spec!.containers[0], volumeMounts: undefined }],
        },
      });
      expect(strip(probe)).toEqual(strip(check));
    });

    it('the Secret of a session, owned by the runner’s pod, and its deletion', () => {
      const secret = envSecret(settings, 'devailoop-session-0123456789ab', { A: 'b' });
      expect(secret.metadata?.ownerReferences?.[0]).toEqual({
        apiVersion: 'v1',
        kind: 'Pod',
        name: 'w-runner-abc',
        uid: '1234',
      });
      expect(
        refusals({ operation: 'CREATE', resource: 'secrets', name: secret.metadata!.name!, object: plain(secret) }),
      ).toEqual([]);
      expect(refusals({ operation: 'DELETE', resource: 'secrets', name: secret.metadata!.name! })).toEqual([]);
    });

    it('the deletion of its pod, and an exec or an attach into it', () => {
      const name = 'devailoop-engine-0123456789ab';
      expect(refusals({ operation: 'DELETE', resource: 'pods', name })).toEqual([]);
      for (const subResource of ['exec', 'attach'])
        expect(refusals({ operation: 'CONNECT', resource: 'pods', subResource, name })).toEqual([]);
    });
  });

  describe('refuses what would reach the worker’s credentials', () => {
    it('an exec, an attach or a deletion on the worker’s pod, and a deletion of the worker’s Secret', () => {
      for (const subResource of ['exec', 'attach'])
        expect(refusals({ operation: 'CONNECT', resource: 'pods', subResource, name: 'w-0' })).not.toEqual([]);
      expect(refusals({ operation: 'DELETE', resource: 'pods', name: 'w-0' })).not.toEqual([]);
      expect(refusals({ operation: 'DELETE', resource: 'secrets', name: 'w' })).not.toEqual([]);
    });

    it('a pod named like the worker’s', () => {
      expect(bad(session, () => {}, 'w-0')).not.toEqual([]);
    });

    it('a Secret of the worker’s name, of a token type, or owned by something else, and any change of a Secret or pod', () => {
      const secret = (change: (s: V1Secret) => void, name = 'devailoop-session-0123456789ab') => {
        const made = plain(envSecret(settings, name, { A: 'b' }));
        change(made);
        return refusals({ operation: 'CREATE', resource: 'secrets', name, object: made });
      };
      expect(secret(() => {}, 'w')).not.toEqual([]);
      expect(secret((s) => (s.type = 'kubernetes.io/service-account-token'))).not.toEqual([]);
      expect(
        secret((s) => (s.metadata!.ownerReferences = [{ apiVersion: 'v1', kind: 'Node', name: 'n', uid: 'u' }])),
      ).not.toEqual([]);
      expect(
        refusals({
          operation: 'UPDATE',
          resource: 'secrets',
          name: 'devailoop-session-0123456789ab',
          object: { metadata: {} },
        }),
      ).not.toEqual([]);
      expect(
        refusals({
          operation: 'UPDATE',
          resource: 'pods',
          name: 'devailoop-session-0123456789ab',
          object: { metadata: {}, spec: {} },
        }),
      ).not.toEqual([]);
    });

    it('the worker’s Secret as a volume, in envFrom, or as a variable', () => {
      expect(bad(session, (s) => s.volumes!.push({ name: 'w', secret: { secretName: 'w' } }))).not.toEqual([]);
      expect(bad(session, (s) => (s.containers[0]!.envFrom = [{ secretRef: { name: 'w' } }]))).not.toEqual([]);
      expect(
        bad(session, (s) => (s.containers[0]!.envFrom = [{ secretRef: { name: 'devailoop-session-ffffffffffff' } }])),
      ).not.toEqual([]);
      expect(
        bad(
          session,
          (s) => (s.containers[0]!.envFrom = [{ configMapRef: { name: 'devailoop-session-0123456789ab' } }]),
        ),
      ).not.toEqual([]);
      expect(
        bad(session, (s) =>
          s.containers[0]!.env!.push({
            name: 'K',
            valueFrom: { secretKeyRef: { name: 'w', key: 'GITHUB_APP_PRIVATE_KEY' } },
          }),
        ),
      ).not.toEqual([]);
    });

    it('the whole data volume, or the GitHub App’s key or the worker’s credential in it, or a way up out of an allowed directory', () => {
      const mounts = (subPath: string | undefined) => (s: NonNullable<V1Pod['spec']>) =>
        (s.containers[0]!.volumeMounts = [
          { name: 'data', mountPath: '/data/x', ...(subPath === undefined ? {} : { subPath }) },
        ]);
      for (const subPath of [
        undefined,
        '',
        'github-app',
        'worker-credential',
        'projects',
        '/projects/SHOP',
        'projects/../github-app',
        'projects/SHOP/..',
        '../data',
        'sdk-cache/x',
      ])
        expect(bad(session, mounts(subPath)), `subPath ${String(subPath)}`).not.toEqual([]);
      expect(
        bad(
          session,
          (s) =>
            (s.containers[0]!.volumeMounts![0] = { name: 'data', mountPath: '/x', subPathExpr: '$(HOME)' } as never),
        ),
      ).not.toEqual([]);
      expect(bad(session, mounts('projects/SHOP/home'))).toEqual([]);
    });

    it('the secrets claim (the GitHub App’s key and the worker’s credential live in it, apart from the data volume)', () => {
      const secrets = (s: NonNullable<V1Pod['spec']>) => {
        s.volumes!.push({ name: 'secrets', persistentVolumeClaim: { claimName: 'w-secrets' } });
        s.containers[0]!.volumeMounts = [{ name: 'secrets', mountPath: '/x', subPath: 'github-app' }];
      };
      expect(bad(session, secrets)).toContainEqual(expect.stringContaining('volumes are emptyDir'));
      expect(
        bad(session, (s) => {
          secrets(s);
          s.containers[0]!.volumeMounts = [{ name: 'secrets', mountPath: '/x' }];
        }),
      ).not.toEqual([]);
    });

    it('the same, in an init container', () => {
      const runtime = everyPod['a container runtime']!;
      const named = 'devailoop-runtime-0123456789ab';
      expect(bad(runtime, () => undefined, named)).toEqual([]);
      expect(
        bad(
          runtime,
          (s) => (s.initContainers![0]!.volumeMounts = [{ name: 'data', mountPath: '/x', subPath: 'github-app' }]),
          named,
        ),
      ).not.toEqual([]);
      expect(
        bad(
          runtime,
          (s) =>
            s
              .initContainers!.find((c) => c.name === 'container-runtime')!
              .env!.push({ name: 'K', valueFrom: { secretKeyRef: { name: 'w', key: 'k' } } }),
          named,
        ),
      ).not.toEqual([]);
      // The gate's environment comes from the pod's own Secret only.
      expect(bad(runtime, (s) => (s.containers[0]!.envFrom = [{ secretRef: { name: 'worker' } }]), named)).not.toEqual(
        [],
      );
    });

    it('an ephemeral container', () => {
      expect(bad(session, (s) => (s.ephemeralContainers = [{ name: 'e', image: 'x' }]))).not.toEqual([]);
    });

    it('another ServiceAccount (the worker’s, which may carry a cloud role), or a mounted token', () => {
      expect(bad(session, (s) => (s.serviceAccountName = 'w'))).not.toEqual([]);
      expect(bad(session, (s) => (s.serviceAccountName = 'default'))).not.toEqual([]);
      expect(bad(session, (s) => delete s.serviceAccountName)).not.toEqual([]);
      expect(bad(session, (s) => (s.automountServiceAccountToken = true))).not.toEqual([]);
      expect(bad(session, (s) => delete s.automountServiceAccountToken)).not.toEqual([]);
      expect(
        bad(session, (s) =>
          s.volumes!.push({ name: 't', projected: { sources: [{ serviceAccountToken: { path: 't' } }] } }),
        ),
      ).not.toEqual([]);
    });

    it('a host path, another claim, a host namespace, a privileged container, capabilities or a host port', () => {
      expect(bad(session, (s) => s.volumes!.push({ name: 'h', hostPath: { path: '/' } }))).not.toEqual([]);
      expect(
        bad(session, (s) => (s.volumes![0] = { name: 'data', persistentVolumeClaim: { claimName: 'other' } })),
      ).not.toEqual([]);
      expect(bad(session, (s) => (s.hostNetwork = true))).not.toEqual([]);
      expect(bad(session, (s) => (s.hostPID = true))).not.toEqual([]);
      expect(bad(session, (s) => (s.hostIPC = true))).not.toEqual([]);
      expect(bad(session, (s) => (s.containers[0]!.securityContext = { privileged: true }))).not.toEqual([]);
      expect(
        bad(session, (s) => (s.containers[0]!.securityContext = { capabilities: { add: ['SYS_ADMIN'] } })),
      ).not.toEqual([]);
      expect(bad(session, (s) => (s.containers[0]!.ports = [{ containerPort: 80, hostPort: 80 }]))).not.toEqual([]);
      expect(
        bad(session, (s) => (s.securityContext = { sysctls: [{ name: 'kernel.msgmax', value: '1' }] })),
      ).not.toEqual([]);
    });

    it('a container that escalates privilege or unmasks /proc without a user namespace of its own', () => {
      expect(bad(session, (s) => (s.hostUsers = true))).not.toEqual([]);
      expect(bad(session, (s) => delete s.hostUsers)).not.toEqual([]);
    });

    it('a root pod in the host user namespace, unconfined or with the default escalation', () => {
      const hostRoot = (s: NonNullable<V1Pod['spec']> & Json) => {
        delete s.hostUsers;
        s.securityContext = {
          runAsUser: 0,
          seccompProfile: { type: 'Unconfined' },
          appArmorProfile: { type: 'Unconfined' },
        };
        s.containers[0]!.securityContext = {
          runAsUser: 0,
          seccompProfile: { type: 'Unconfined' },
          appArmorProfile: { type: 'Unconfined' },
        };
      };
      expect(bad(session, hostRoot)).not.toEqual([]);
      const confined = (c: NonNullable<V1Pod['spec']>['containers'][number]) => {
        c.securityContext = { allowPrivilegeEscalation: false };
      };
      expect(
        bad(session, (s) => {
          delete s.hostUsers;
          confined(s.containers[0]!);
          s.containers[0]!.securityContext!.seccompProfile = { type: 'Unconfined' };
        }),
      ).not.toEqual([]);
      expect(
        bad(session, (s) => {
          delete s.hostUsers;
          confined(s.containers[0]!);
          s.containers[0]!.securityContext!.appArmorProfile = { type: 'Unconfined' };
        }),
      ).not.toEqual([]);
      expect(
        bad(session, (s) => {
          delete s.hostUsers;
          confined(s.containers[0]!);
          s.securityContext = { appArmorProfile: { type: 'Unconfined' } };
        }),
      ).not.toEqual([]);
      expect(
        bad(session, (s) => {
          delete s.hostUsers;
          s.containers[0]!.securityContext = {};
        }),
      ).not.toEqual([]);
    });

    it('a runtime class, a priority class, capabilities not dropped, or a user that may be root', () => {
      expect(bad(session, (s) => (s.runtimeClassName = 'kata'))).not.toEqual([]);
      expect(bad(session, (s) => (s.priorityClassName = 'system-node-critical'))).not.toEqual([]);
      expect(bad(session, (s) => delete s.containers[0]!.securityContext!.capabilities)).not.toEqual([]);
      expect(bad(session, (s) => (s.containers[0]!.securityContext!.capabilities = { drop: ['NET_RAW'] }))).not.toEqual(
        [],
      );
      expect(
        bad(session, (s) => (s.initContainers = [{ name: 'i', image: 'x', securityContext: { capabilities: {} } }])),
      ).not.toEqual([]);
      const root = (s: NonNullable<V1Pod['spec']> & Json, pod: Json | undefined, container: Json | undefined) => {
        delete s.hostUsers;
        s.securityContext = { ...pod, seccompProfile: { type: 'RuntimeDefault' } };
        s.containers[0]!.securityContext = {
          allowPrivilegeEscalation: false,
          capabilities: { drop: ['ALL'] },
          ...container,
        };
      };
      // Without a user namespace of its own: uid 0 at either level, or no uid and no runAsNonRoot, is root.
      expect(bad(session, (s) => root(s, { runAsUser: 0 }, undefined))).not.toEqual([]);
      expect(bad(session, (s) => root(s, { runAsUser: 1000 }, { runAsUser: 0 }))).not.toEqual([]);
      expect(bad(session, (s) => root(s, undefined, undefined))).not.toEqual([]);
      expect(bad(session, (s) => root(s, { runAsNonRoot: true }, undefined))).toEqual([]);
      expect(bad(session, (s) => root(s, { runAsUser: 1000 }, undefined))).toEqual([]);
      expect(bad(session, (s) => root(s, undefined, { runAsNonRoot: true }))).toEqual([]);
    });

    it('the shared chat directory of the volume, which a chat gets as an empty directory of its own instead', () => {
      const chat = everyPod['a chat without a working copy']!;
      const mounts = chat.spec!.containers[0]!.volumeMounts!;
      expect(mounts.some((m) => m.subPath?.startsWith('chat-without-working-copy'))).toBe(false);
      expect(
        bad(
          chat,
          (s) =>
            (s.containers[0]!.volumeMounts![2] = {
              name: 'data',
              mountPath: '/data/chat-without-working-copy',
              subPath: 'chat-without-working-copy',
            }),
        ),
      ).not.toEqual([]);
    });

    it('is satisfied by a confined pod without a user namespace of its own', () => {
      expect(
        bad(session, (s) => {
          delete s.hostUsers;
          s.securityContext = { seccompProfile: { type: 'RuntimeDefault' }, runAsNonRoot: true };
          s.containers[0]!.securityContext = {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] },
          };
        }),
      ).toEqual([]);
    });

    it('another pull Secret', () => {
      expect(bad(session, (s) => (s.imagePullSecrets = [{ name: 'w' }]))).not.toEqual([]);
    });

    it('any request of someone else is not the policy’s (the binding’s matchConditions say whose it is)', () => {
      // The policy file itself holds no user check: the chart's template does, so only the template's expression is checked here.
      const template = readFileSync(join(chart, 'templates/runner-policy.yaml'), 'utf8');
      expect(template).toContain("request.userInfo.username == 'system:serviceaccount:%s:%s'");
      expect(template).toContain('failurePolicy: Fail');
      expect(template).toContain('validationActions: ["Deny"]');
    });
  });

  it('the runner’s Role is the pods it makes and execs into, and the Secrets it makes and deletes: never a Secret read, nor a change', () => {
    // No Helm here: the rules block of the template holds no template action, so it is plain YAML.
    const template = readFileSync(join(chart, 'templates/runner.yaml'), 'utf8');
    const role = /^kind: Role\n[\s\S]*?^rules:\n([\s\S]*?)^---$/m.exec(template)?.[1];
    expect(role).toBeDefined();
    const rules = parse(role!) as { apiGroups: string[]; resources: string[]; verbs: string[] }[];
    expect(rules).toEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'get', 'list', 'delete'] },
      { apiGroups: [''], resources: ['secrets'], verbs: ['create', 'delete'] },
      { apiGroups: [''], resources: ['pods/attach', 'pods/exec'], verbs: ['create', 'get'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    ]);
  });
});

describe('the admission policy and the container runtime (runner.containerRuntime)', () => {
  const made = () => runtimePod(settings, runtimeInput);
  type Spec = NonNullable<V1Pod['spec']> & Json;
  type Change = (spec: Spec, daemon: NonNullable<Spec['initContainers']>[number]) => void;
  /** What the policy says of the runner's own runtime pod after a change. */
  const changed = (change: Change, meta: (pod: V1Pod) => void = () => {}) => {
    const pod = plain(made());
    const spec = pod.spec as Spec;
    change(
      spec,
      spec.initContainers!.find((c) => c.name === 'container-runtime')!,
    );
    meta(pod);
    return create(pod);
  };
  const capabilities = 'may not add capabilities';
  const volumes = "a pod's volumes are emptyDir";
  const mounts = "only the container runtime's daemon mounts";
  const only = (...messages: string[]) => messages.map((message) => expect.stringContaining(message));

  it('lets the runtime pod reserve the forward’s ports, and set no other sysctl', () => {
    const forwarding = () => runtimePod(settings, { ...runtimeInput, portForward: true });
    const sysctls = only('a pod may not set sysctls');
    const set = (name: string, value: string) => changed((spec) => (spec.securityContext!.sysctls = [{ name, value }]));
    expect(set('net.ipv4.ip_local_reserved_ports', '1-65535')).toEqual(sysctls);
    expect(set('net.ipv4.ip_local_port_range', '40000-40099')).toEqual(sysctls);
    expect(set('kernel.msgmax', '40000-40099')).toEqual(sysctls);
    expect(
      changed((spec) => {
        spec.securityContext!.sysctls = [
          { name: 'net.ipv4.ip_local_reserved_ports', value: '40000-40099' },
          { name: 'net.ipv4.ip_unprivileged_port_start', value: '0' },
        ];
      }),
    ).toEqual(sysctls);
    // Neither with the runtime off, nor on a pod that is not the runtime's.
    const pod = forwarding();
    expect(
      refusalsOf(
        { ...release, runtimeImage: '', runner: RUNNER },
        { operation: 'CREATE', resource: 'pods', name: pod.metadata!.name!, object: plain(pod) },
      ),
    ).toEqual(expect.arrayContaining(sysctls));
    expect(bad(forwarding(), () => {}, 'devailoop-session-0123456789ab')).toEqual(expect.arrayContaining(sysctls));
  });

  it('is shut while the runtime is off: the same pod is refused for its capabilities and its host path', () => {
    const pod = made();
    expect(
      refusalsOf(
        { ...release, runtimeImage: '', runner: RUNNER },
        { operation: 'CREATE', resource: 'pods', name: pod.metadata!.name!, object: plain(pod) },
      ),
    ).toEqual(only(capabilities, volumes));
  });

  it('allows the daemon SETUID and SETGID, and no other or further capability', () => {
    for (const add of [['SETUID', 'SETGID', 'SYS_ADMIN'], ['SETUID', 'SYS_ADMIN'], ['SETUID', 'SETUID'], ['SETUID']])
      expect(changed((_, daemon) => (daemon.securityContext!.capabilities!.add = add))).toEqual(only(capabilities));
  });

  it('allows them to no other container of the pod, and to no other image', () => {
    const add = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'], add: ['SETUID', 'SETGID'] } };
    expect(changed((spec) => (spec.containers[0]!.securityContext = add))).toEqual(only(capabilities));
    expect(changed((spec) => (spec.initContainers![0]!.securityContext = add))).toEqual(only(capabilities));
    expect(changed((_, daemon) => (daemon.image = 'attacker/image'))).toEqual(only(capabilities, mounts));
  });

  it('gives them to no daemon that reads a Secret, or that has no memory limit', () => {
    expect(changed((_, daemon) => (daemon.envFrom = [{ secretRef: { name: runtimeInput.name } }]))).toEqual(
      only(capabilities, mounts),
    );
    expect(changed((_, daemon) => delete daemon.resources)).toEqual(only(capabilities, mounts));
  });

  it('allows one host path, /dev/net/tun as a character device', () => {
    const host = (hostPath: { path: string; type?: string }) =>
      changed((spec) => (spec.volumes!.find((v) => v.name === 'tun')!.hostPath = hostPath));
    for (const hostPath of [
      { path: '/' },
      { path: '/dev', type: 'CharDevice' },
      { path: '/dev/net/tun/..', type: 'CharDevice' },
      { path: '/dev/net/tun' },
      { path: '/dev/net/tun', type: 'Directory' },
    ])
      expect(host(hostPath)).toEqual(only(volumes));
    expect(
      changed((spec) => spec.volumes!.push({ name: 'tun2', hostPath: { path: '/dev/net/tun', type: 'CharDevice' } })),
    ).toEqual(only('one host path at most'));
  });

  it('lets only the daemon mount it, at that path', () => {
    const tun = { name: 'tun', mountPath: '/dev/net/tun' };
    expect(changed((spec) => (spec.containers[0]!.volumeMounts = [tun]))).toEqual(only(mounts));
    for (const change of [{ mountPath: '/host-tun' }, { subPath: 'x' }, { mountPropagation: 'HostToContainer' }])
      expect(
        changed((_, daemon) =>
          Object.assign(
            daemon.volumeMounts!.find((m) => m.name === 'tun')!,
            change,
          ),
        ),
      ).toEqual(only(mounts));
  });

  it('gives a pod none of it without a runtime’s name, labels and a user namespace of its own', () => {
    const refused = only(capabilities, volumes);
    expect(
      changed(
        () => {},
        (pod) => (pod.metadata!.name = 'devailoop-session-0123456789ab'),
      ),
      // As a session pod it breaks the rule of its Secret's name as well.
    ).toEqual(expect.arrayContaining(refused));
    const forged: Record<string, string>[] = [
      { 'devailoop.session': '1', 'devailoop.owner': release.claim },
      { 'devailoop.session': 'container-runtime', 'devailoop.owner': 'other' },
      // Another policy of the namespace could select such a pod, and policies add up.
      { 'devailoop.session': 'container-runtime', 'devailoop.owner': release.claim, app: 'buildkit' },
    ];
    for (const labels of forged)
      expect(
        changed(
          () => {},
          (pod) => (pod.metadata!.labels = labels),
        ),
      ).toEqual(refused);
    expect(
      changed(
        () => {},
        (pod) => delete pod.metadata!.labels,
      ),
    ).toEqual(refused);
    expect(changed((spec) => delete spec.hostUsers)).toEqual(expect.arrayContaining(refused));
  });
});
