import { describe, expect, it } from 'vitest';
import {
  PROTECTED_PATHS_SCRIPT,
  WORKING_COPY_CHAIN_SCRIPT,
  protectedPathArgs,
  protectedPathsScriptArgs,
  workingCopyChainArgs,
} from '../src/container-runtime';
import { DEFAULT_CONTAINER_SETTINGS, SANDBOX_TMPDIR } from '../src/docker-args';
import {
  CHAIN_CHECK_INIT,
  anySessionSelector,
  ownSelector,
  egressPod,
  type PodSettings,
  commandPod,
  engineContainerPod,
  engineExecCommand,
  envSecret,
  labelValue,
  localLlmCheckPod,
  quantityOf,
  bridgeParts,
  runtimePod,
  CONTAINER_RUNTIME_KIND,
  CONTAINER_RUNTIME_PROXY_KIND,
  BRIDGE_INIT,
  DELIVER_KEY_COMMAND,
  RUNTIME_KEY_FILE,
  sandboxCheckPod,
  screenshotPod,
  sessionPod,
} from '../src/kubernetes/pod-spec';

const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: 'worker-data',
  owner: 'worker-data',
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};
const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const session = (over: Partial<Parameters<typeof sessionPod>[1]> = {}, with_: Partial<PodSettings> = {}) =>
  sessionPod(
    { ...settings, ...with_ },
    {
      name: 'devailoop-session-1',
      project: 'SHOP',
      image: 'registry.example.com/devailoop-agent-base@sha256:abc',
      instance: 'inst-1',
      cwd,
      args: ['--output-format', 'stream-json'],
      hasEnv: true,
      runnerImage: 'registry.example.com/devailoop-runner:1',
      ...over,
    },
  );
const container = (pod: ReturnType<typeof session>) => pod.spec!.containers[0]!;

describe('the pod of a session', () => {
  const pod = session();

  it('runs the engine in the image by digest as the agent user, with stdin open', () => {
    expect(container(pod).image).toBe('registry.example.com/devailoop-agent-base@sha256:abc');
    expect(container(pod).command).toEqual(['/usr/bin/tini', '--', 'claude', '--output-format', 'stream-json']);
    expect(container(pod).workingDir).toBe(cwd);
    expect(container(pod).stdin).toBe(true);
    expect(container(pod).stdinOnce).toBe(true);
    expect(pod.spec?.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001 });
    expect(pod.spec?.restartPolicy).toBe('Never');
  });

  it('has no capability, no privilege escalation, an unmasked /proc in a user namespace', () => {
    expect(container(pod).securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      procMount: 'Unmasked',
    });
    expect(pod.spec?.hostUsers).toBe(false);
  });

  it('uses the runner’s seccomp profile (Localhost), or none when told', () => {
    expect(pod.spec?.securityContext?.seccompProfile).toEqual({
      type: 'Localhost',
      localhostProfile: 'devailoop/agent.json',
    });
    const open = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, seccomp: 'unconfined' } });
    expect(open.spec?.securityContext?.seccompProfile).toEqual({ type: 'Unconfined' });
  });

  it('has no AppArmor profile that refuses the sandbox’s mounts, unless one is named', () => {
    expect(container(pod).securityContext?.appArmorProfile).toEqual({ type: 'Unconfined' });
    const named = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, apparmor: 'devailoop-agent' } });
    expect(container(named).securityContext?.appArmorProfile).toEqual({
      type: 'Localhost',
      localhostProfile: 'devailoop-agent',
    });
  });

  it('has memory and CPU limits from the settings', () => {
    expect(container(pod).resources?.limits).toEqual({ memory: '3Gi' });
    expect(container(pod).resources?.requests).toEqual({ cpu: '500m' });
    const capped = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, memory: '512m', cpus: '1.5' } });
    expect(container(capped).resources?.limits).toEqual({ memory: '512Mi', cpu: '1.5' });
  });

  it('runs the program under an init, as Docker’s --init does, so signals reach it', () => {
    expect(container(pod).command?.slice(0, 3)).toEqual(['/usr/bin/tini', '--', 'claude']);
  });

  it('never asks for more CPU than the limit allows', () => {
    const small = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, cpus: '0.25' } });
    expect(container(small).resources).toMatchObject({ limits: { cpu: '0.25' }, requests: { cpu: '250m' } });
    const wide = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, cpus: '4' } });
    expect(container(wide).resources?.requests).toEqual({ cpu: '500m' });
  });

  it('mounts only the session’s parts of the volume, at the same paths', () => {
    expect(container(pod).volumeMounts).toEqual([
      { name: 'data', mountPath: '/data/claude-configs/SHOP', subPath: 'claude-configs/SHOP' },
      { name: 'data', mountPath: '/data/projects/SHOP/home', subPath: 'projects/SHOP/home' },
      { name: 'data', mountPath: '/data/projects/SHOP/transfer', subPath: 'projects/SHOP/transfer', readOnly: true },
      { name: 'chat', mountPath: '/data/projects/SHOP/working-copies', readOnly: true },
      { name: 'data', mountPath: cwd, subPath: 'projects/SHOP/working-copies/SHOP-1' },
    ]);
    expect(pod.spec?.volumes).toEqual([
      { name: 'data', persistentVolumeClaim: { claimName: 'worker-data' } },
      { name: 'chat', emptyDir: { sizeLimit: '1Mi' } },
    ]);
    const mounted = JSON.stringify(container(pod).volumeMounts);
    for (const never of ['bundle', 'sdk', 'credential', 'github-app']) expect(mounted).not.toContain(never);
  });

  it('gives a chat without a working copy an empty read-only directory of its own, and mounts a working copy read-only for a review', () => {
    for (const readOnly of [undefined, false, true]) {
      const chat = session({ cwd: '/data/chat-without-working-copy', readOnly });
      expect(container(chat).volumeMounts?.at(-1)).toEqual({
        name: 'chat',
        mountPath: '/data/chat-without-working-copy',
        readOnly: true,
      });
      expect(JSON.stringify(container(chat).volumeMounts)).not.toContain('chat-without-working-copy","subPath');
      expect(chat.spec?.volumes).toContainEqual({ name: 'chat', emptyDir: { sizeLimit: '1Mi' } });
    }
    const review = session({ readOnly: true });
    expect(container(review).volumeMounts?.at(-1)).toEqual({
      name: 'data',
      mountPath: cwd,
      subPath: 'projects/SHOP/working-copies/SHOP-1',
      readOnly: true,
    });
    expect(container(review).volumeMounts?.[1]).not.toHaveProperty('readOnly');
  });

  it('sets HOME, the config directory and TMPDIR to its own, and takes the rest from a Secret', () => {
    expect(container(pod).env).toEqual([
      { name: 'TMPDIR', value: SANDBOX_TMPDIR },
      { name: 'HOME', value: '/data/projects/SHOP/home' },
      { name: 'CLAUDE_CONFIG_DIR', value: '/data/claude-configs/SHOP' },
    ]);
    expect(container(pod).envFrom).toEqual([{ secretRef: { name: 'devailoop-session-1' } }]);
    expect(container(session({ hasEnv: false })).envFrom).toBeUndefined();
  });

  it('keeps the values of the environment out of the pod, and puts them in a Secret', () => {
    const secret = envSecret(settings, 'devailoop-session-1', { ANTHROPIC_API_KEY: 'sk-ant-secret' }, 'inst-1');
    expect(JSON.stringify(pod)).not.toContain('sk-ant-secret');
    expect(secret.stringData).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-secret' });
    expect(secret.metadata?.name).toBe('devailoop-session-1');
    expect(secret.metadata?.labels).toEqual(pod.metadata?.labels);
  });

  it('leaves /tmp writable and its own, as a display needs: the root filesystem is not read-only and nothing is mounted there', () => {
    for (const p of [pod, session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, seccomp: 'unconfined' } })]) {
      expect(container(p).securityContext?.readOnlyRootFilesystem).toBeUndefined();
      const paths = (container(p).volumeMounts ?? []).map((mount) => mount.mountPath);
      expect(paths.filter((path) => path === '/tmp' || path.startsWith('/tmp/'))).toEqual([]);
    }
    expect(SANDBOX_TMPDIR.startsWith('/tmp')).toBe(false);
  });

  it('has no ServiceAccount token and no Service variables', () => {
    expect(pod.spec?.automountServiceAccountToken).toBe(false);
    expect(pod.spec?.enableServiceLinks).toBe(false);
    expect(pod.spec?.serviceAccountName).toBeUndefined();
  });

  it('carries the session, owner and instance labels, in the runner’s namespace', () => {
    expect(pod.metadata).toMatchObject({
      namespace: 'devailoop',
      labels: { 'devailoop.session': '1', 'devailoop.owner': 'worker-data', 'devailoop.instance': 'inst-1' },
    });
    expect(session({ instance: undefined }).metadata?.labels).not.toHaveProperty('devailoop.instance');
  });

  it('pulls with the pull Secret, and runs on the worker’s node when told', () => {
    expect(pod.spec?.imagePullSecrets).toBeUndefined();
    expect(pod.spec?.nodeSelector).toBeUndefined();
    const placed = session({}, { pullSecret: 'registry-pull', workerNode: 'node-1' });
    expect(placed.spec?.imagePullSecrets).toEqual([{ name: 'registry-pull' }]);
    expect(placed.spec?.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'node-1' });
  });
});

describe('what a session pod mounts of the data claim', () => {
  it('is only the Project’s home and transfer folders, an empty working-copies and its Ticket’s working copy, parent before child, and never staging or the Project’s directory whole (DAIL-2764)', () => {
    const subPaths = (session().spec!.containers[0]!.volumeMounts ?? []).map((m) => m.subPath ?? m.mountPath);
    expect(subPaths).toEqual([
      'claude-configs/SHOP',
      'projects/SHOP/home',
      'projects/SHOP/transfer',
      '/data/projects/SHOP/working-copies',
      'projects/SHOP/working-copies/SHOP-1',
    ]);
  });

  it('gives a chat and a relevance check their Project’s home, and no more of the Project’s directory', () => {
    const subPaths = (cwd: string) =>
      (session({ cwd, args: [] }).spec!.containers[0]!.volumeMounts ?? []).map((m) => m.subPath ?? m.mountPath);
    expect(subPaths('/data/chat-without-working-copy')).toEqual([
      'claude-configs/SHOP',
      'projects/SHOP/home',
      '/data/chat-without-working-copy',
    ]);
    expect(subPaths('/data/relevance-checks/SHOP/abc')).toEqual([
      'claude-configs/SHOP',
      'projects/SHOP/home',
      'relevance-checks/SHOP/abc',
    ]);
  });

  it('refuses a working directory in the Project’s directory that is not in a Ticket’s working copy, never mounting the Project’s directory', () => {
    for (const bad of [
      '/data/projects/SHOP',
      '/data/projects/SHOP/working-copies',
      '/data/projects/SHOP/staging/SHOP-1',
    ])
      expect(() => session({ cwd: bad }), bad).toThrow(/not in a Ticket's working copy/);
  });

  it('is checked, for each protected path the container runtime mounts over the working copy, by the init container that prepares them', () => {
    const pod = runtimeOf();
    const init = pod.spec!.initContainers!.find((c) => c.name === 'protected-paths')!;
    expect(init.command).toEqual(['sh', '-c', PROTECTED_PATHS_SCRIPT, 'sh', ...protectedPathsScriptArgs(cwd)]);
    const sidecar = pod.spec!.initContainers!.find((c) => c.name === 'container-runtime')!;
    const overlays = sidecar
      .volumeMounts!.filter((m) => m.mountPath !== cwd && m.name === 'data')
      .map((m) => m.mountPath);
    expect(overlays.sort()).toEqual(
      protectedPathArgs(cwd)
        .map((arg) => arg.slice(2))
        .sort(),
    );
  });
});

const runnerImage = 'registry.example.com/devailoop-runner:1';
const runtimeOf = (over: Partial<Parameters<typeof runtimePod>[1]> = {}) =>
  runtimePod(settings, {
    name: 'devailoop-runtime-0123456789ab',
    project: 'SHOP',
    image: 'rt',
    cwd,
    readOnly: false,
    memory: '4g',
    disk: '20g',
    runnerImage,
    proxyEnv: { HTTPS_PROXY: 'http://10.0.0.9:3128' },
    ...over,
  });

describe('the pod of a container runtime (DAIL-2649)', () => {
  it('is a pod of its own, with the labels of the runtime, so that no policy of sessions selects it', () => {
    const pod = runtimeOf();
    expect(pod.metadata!.labels).toMatchObject({ 'devailoop.session': CONTAINER_RUNTIME_KIND });
    expect(pod.spec!.hostNetwork).toBeUndefined();
    expect(pod.spec!.hostUsers).toBe(false);
    expect(pod.spec!.automountServiceAccountToken).toBe(false);
    expect(pod.spec!.shareProcessNamespace).toBeUndefined();
  });

  it('mounts the working copy and each protected path as the sidecar of a session pod did, and has the chain check first', () => {
    const pod = runtimeOf();
    expect(pod.spec!.initContainers!.map((c) => c.name)).toEqual([
      CHAIN_CHECK_INIT,
      'protected-paths',
      'container-runtime',
    ]);
    const paths = pod.spec!.initContainers!.find((c) => c.name === 'protected-paths')!;
    expect(paths.image).toBe(runnerImage);
    expect(paths.volumeMounts?.map((m) => [m.subPath, m.readOnly ?? false])).toEqual([
      ['projects/SHOP/working-copies/SHOP-1', false],
    ]);
    for (const c of [...pod.spec!.initContainers!, ...pod.spec!.containers])
      expect(
        c.volumeMounts?.some((m) => m.subPath === 'projects/SHOP' && !m.readOnly),
        c.name,
      ).toBeFalsy();
    expect(runtimeOf({ readOnly: true }).spec!.initContainers!.map((c) => c.name)).toEqual([
      CHAIN_CHECK_INIT,
      'container-runtime',
    ]);
  });

  it('runs the gate as its one container, which alone reads the token from the pod’s own Secret', () => {
    const pod = runtimeOf();
    const gate = pod.spec!.containers[0]!;
    expect(pod.spec!.containers).toHaveLength(1);
    expect(gate.image).toBe(runnerImage);
    expect(gate.command).toEqual(['node', '/app/dist/runtime-gate.js', 'gate']);
    expect(gate.envFrom).toEqual([{ secretRef: { name: 'devailoop-runtime-0123456789ab' } }]);
    for (const c of pod.spec!.initContainers!) {
      expect(c.envFrom, c.name).toBeUndefined();
      expect(
        c.env?.some((e) => /TOKEN|SECRET|KEY/.test(e.name) && e.name !== 'DOCKER_TLS_CERTDIR'),
        c.name,
      ).toBeFalsy();
    }
    expect(gate.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true });
  });

  it('gives the sidecar the runtime’s proxy as its way out', () => {
    const sidecar = runtimeOf().spec!.initContainers!.find((c) => c.name === 'container-runtime')!;
    expect(sidecar.env).toContainEqual({ name: 'HTTPS_PROXY', value: 'http://10.0.0.9:3128' });
    expect(sidecar.restartPolicy).toBe('Always');
  });

  it('makes a chat’s pod with an empty read-only directory, never the data volume’s shared one', () => {
    const pod = runtimeOf({ cwd: '/data/chat-without-working-copy' });
    expect(pod.spec!.volumes!.some((v) => v.name === 'chat' && v.emptyDir)).toBe(true);
    expect(pod.spec!.initContainers!.map((c) => c.name)).not.toContain(CHAIN_CHECK_INIT);
  });

  it('is on the node of the worker, as the session pod is, for a volume that one node mounts', () => {
    const pod = runtimePod(
      { ...settings, workerNode: 'node-a' },
      {
        name: 'devailoop-runtime-0123456789ab',
        project: 'SHOP',
        image: 'rt',
        cwd,
        readOnly: false,
        memory: '4g',
        disk: '20g',
        runnerImage,
        proxyEnv: {},
      },
    );
    expect(pod.spec!.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'node-a' });
  });
});

describe('the bridge in a session pod (DAIL-2649)', () => {
  const pod = session({ runtime: bridgeParts({ bridgeImage: runnerImage }), pageReading: true });

  it('is the session pod’s only part of the runtime: no sidecar, no protected-paths step, no host alias', () => {
    expect(pod.spec!.initContainers!.map((c) => c.name)).toEqual([BRIDGE_INIT, 'mount-points']);
    expect(pod.spec!.hostAliases).toBeUndefined();
    expect(JSON.stringify(pod)).not.toContain('dind');
  });

  it('keeps the key in a volume that only the bridge mounts, and the agent mounts only the socket, read-only', () => {
    const bridge = pod.spec!.initContainers![0]!;
    expect(bridge.volumeMounts!.map((m) => m.name).sort()).toEqual(['runtime-key', 'runtime-socket']);
    const agent = pod.spec!.containers[0]!;
    const mounts = agent.volumeMounts!.filter((m) => m.name.startsWith('runtime-'));
    expect(mounts).toEqual([{ name: 'runtime-socket', mountPath: '/run/devailoop-runtime', readOnly: true }]);
    expect(bridge.env!.map((e) => e.name)).toEqual(['DEVAILOOP_RUNTIME_SOCKET', 'DEVAILOOP_RUNTIME_KEY']);
    expect(bridge.envFrom).toBeUndefined();
    expect(JSON.stringify(pod)).not.toMatch(/[0-9a-f]{64}/);
  });

  it('is given its key by a command that reads it from standard input', () => {
    expect(DELIVER_KEY_COMMAND.join(' ')).toContain(RUNTIME_KEY_FILE);
    expect(DELIVER_KEY_COMMAND.join(' ')).toContain('cat >');
  });
});

describe('the proxy and the self-test of a container runtime (DAIL-2649)', () => {
  const egress = (role: Parameters<typeof egressPod>[1]['role']) =>
    egressPod(settings, { name: 'devailoop-proxy-0123456789ab', image: runnerImage, role, env: {} });

  it('have kinds of their own, and the runtime’s proxy has the memory of a runtime’s, the session’s the smaller', () => {
    expect(egress('runtime-proxy').metadata!.labels).toMatchObject({
      'devailoop.session': CONTAINER_RUNTIME_PROXY_KIND,
    });
    expect(egress('runtime-probe').metadata!.labels).toMatchObject({ 'devailoop.session': CONTAINER_RUNTIME_KIND });
    expect(egress('runtime-proxy').spec!.containers[0]!.resources!.limits!.memory).toBe('512Mi');
    expect(egress('proxy').spec!.containers[0]!.resources!.limits!.memory).toBe('128Mi');
    expect(egress('runtime-proxy').spec!.containers[0]!.command).toContain('/app/dist/egress-proxy.js');
    expect(egress('runtime-probe').spec!.containers[0]!.command).toContain('/app/dist/egress-probe.js');
  });

  it('are listed with the other pods of a session, so that a restart sweeps them', () => {
    expect(ownSelector(settings)).toContain(CONTAINER_RUNTIME_KIND);
    expect(ownSelector(settings)).toContain(CONTAINER_RUNTIME_PROXY_KIND);
    expect(anySessionSelector).toContain(CONTAINER_RUNTIME_PROXY_KIND);
  });
});

describe('the check of the working directory before a mount of it', () => {
  const runner = 'registry.example.com/devailoop-runner:1';
  const chain = (pod: ReturnType<typeof session>) => pod.spec?.initContainers?.[0];

  it('is the first init step of a review, from the runner’s image, mounting only the Project’s directory read-only', () => {
    const init = chain(session({ readOnly: true }))!;
    expect(init.name).toBe(CHAIN_CHECK_INIT);
    expect(init.image).toBe(runner);
    expect(init.command).toEqual(['sh', '-c', WORKING_COPY_CHAIN_SCRIPT, 'sh', ...workingCopyChainArgs('SHOP', cwd)]);
    expect(init.volumeMounts).toEqual([
      { name: 'data', mountPath: '/data/projects/SHOP', subPath: 'projects/SHOP', readOnly: true },
    ]);
    expect(init.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true });
  });

  it('is in the pod of a review’s engine container too, and not in a build’s session', () => {
    expect(
      chain(
        engineContainerPod(settings, {
          name: 'e',
          project: 'SHOP',
          image: 'a',
          cwd,
          readOnly: true,
          runnerImage: runner,
        }),
      )?.name,
    ).toBe(CHAIN_CHECK_INIT);
    expect(
      chain(engineContainerPod(settings, { name: 'e', project: 'SHOP', image: 'a', cwd, readOnly: false }))?.name,
    ).not.toBe(CHAIN_CHECK_INIT);
    // Only the step that makes the Ticket's folder in the empty working-copies.
    expect(session().spec?.initContainers?.map((c) => c.name)).toEqual(['mount-points']);
  });

  it("makes the Ticket's folder in the empty, read-only working-copies before its own mount is made (DAIL-2856)", () => {
    const p = session();
    const step = p.spec!.initContainers!.find((c) => c.name === 'mount-points')!;
    expect(step.image).toBe(p.spec!.containers[0]!.image);
    expect(step.command).toEqual(['mkdir', '-p', '/mount-points/SHOP-1']);
    expect(step.volumeMounts).toEqual([{ name: 'chat', mountPath: '/mount-points' }]);
    expect(step.securityContext).toMatchObject({ runAsNonRoot: true, allowPrivilegeEscalation: false });
    // The agent mounts that volume read-only, and holds nothing of it that a step could not make.
    expect(p.spec!.containers[0]!.volumeMounts!.find((m) => m.name === 'chat')).toEqual({
      name: 'chat',
      mountPath: '/data/projects/SHOP/working-copies',
      readOnly: true,
    });
  });

  it('refuses to make the pod of a review when the runner does not know its own image', () => {
    expect(() => session({ readOnly: true, runnerImage: undefined })).toThrow(/runner does not know its own image/);
  });
});

describe('the pod of a command', () => {
  const pod = commandPod(settings, {
    name: 'devailoop-command-1',
    project: 'SHOP',
    image: 'registry.example.com/devailoop-env-3@sha256:def',
    cwd,
    script: 'pnpm test',
    allowedDomains: ['registry.npmjs.org'],
    denyRead: ['/data/projects/SHOP/secrets'],
  });

  it('runs srt with the script and the sandbox settings, and takes no variable of the worker’s', () => {
    const [init, dashes, shell, flag, wrapper, , sandbox, script] = container(pod).command!;
    expect([init, dashes]).toEqual(['/usr/bin/tini', '--']);
    expect([shell, flag]).toEqual(['sh', '-c']);
    expect(wrapper).toContain('srt --settings');
    expect(JSON.parse(sandbox!).network.allowedDomains).toEqual(['registry.npmjs.org']);
    expect(script).toBe('pnpm test');
    expect(container(pod).envFrom).toBeUndefined();
    expect(container(pod).stdin).toBeUndefined();
  });

  it('has the same guarantees as a session’s', () => {
    expect(container(pod).securityContext).toMatchObject({ procMount: 'Unmasked', allowPrivilegeEscalation: false });
    expect(pod.spec).toMatchObject({ hostUsers: false, automountServiceAccountToken: false });
    expect(container(pod).volumeMounts).toHaveLength(5);
  });

  it('behind the egress proxy has the page-reading label, its Secret, and the bridge only when it has a runtime', () => {
    const input = {
      name: 'devailoop-command-1',
      project: 'SHOP',
      image: 'img',
      cwd,
      script: 'pnpm test',
      allowedDomains: [],
      denyRead: [],
      pageReading: true,
      hasEnv: true,
    };
    const proxied = commandPod(settings, input);
    expect(proxied.metadata!.labels!['devailoop.session']).toBe('page-reading');
    expect(container(proxied).envFrom).toEqual([{ secretRef: { name: 'devailoop-command-1' } }]);
    expect(proxied.spec!.initContainers?.some((c) => c.name === 'runtime-bridge') ?? false).toBe(false);
    expect(JSON.stringify(JSON.parse(container(proxied).command![6]!).network)).not.toContain('allowAllUnixSockets');

    const withRuntime = commandPod(settings, { ...input, runtime: bridgeParts({ bridgeImage: 'runner:1' }) });
    expect(withRuntime.spec!.initContainers!.map((c) => c.name)).toContain('runtime-bridge');
    expect(container(withRuntime).volumeMounts).toContainEqual(
      expect.objectContaining({ mountPath: '/run/devailoop-runtime', readOnly: true }),
    );
    expect(JSON.stringify(JSON.parse(container(withRuntime).command![6]!).network)).toContain('allowAllUnixSockets');
  });
});

describe('the pod of a session of the new engine, and its commands', () => {
  it('keeps the pod alive with the mounts of a command’s', () => {
    const pod = engineContainerPod(settings, {
      name: 'devailoop-engine-1',
      project: 'SHOP',
      image: 'img',
      cwd,
      readOnly: false,
    });
    expect(container(pod).command).toEqual(['/usr/bin/tini', '--', 'sleep', 'infinity']);
    expect(container(pod).volumeMounts).toHaveLength(5);
  });

  it('runs a command in the working directory with settings made for it', () => {
    const command = engineExecCommand({
      project: 'SHOP',
      cwd,
      script: 'ls',
      allowedDomains: [],
      denyRead: [],
      denyWrite: [],
      readOnly: true,
      pidFile: `${SANDBOX_TMPDIR}/exec-1.pid`,
    });
    expect(command.slice(0, 2)).toEqual(['sh', '-c']);
    expect(command[2]).toMatch(/^cd "\$4" && exec setsid/);
    expect(command.slice(-3)).toEqual(['ls', `${SANDBOX_TMPDIR}/exec-1.pid`, cwd]);
  });
});

describe('the pod of the egress proxy', () => {
  it('has a user namespace of its own, like the session pods', () => {
    const pod = egressPod({ namespace: 'ns', owner: 'o', sessionAccount: undefined } as never, {
      name: 'devailoop-proxy-0123456789ab',
      image: 'i',
      role: 'proxy',
      env: {},
    });
    expect(pod.spec?.hostUsers).toBe(false);
  });
});

describe('the pods of the checks', () => {
  it('give the sandbox check no part of the volume', () => {
    const pod = sandboxCheckPod(settings, { name: 'devailoop-check-1', image: 'img' });
    expect(container(pod).volumeMounts).toBeUndefined();
    expect(pod.spec?.volumes).toBeUndefined();
    expect(container(pod).command?.[2]).toContain('bwrap');
    expect(container(pod).securityContext).toMatchObject({ procMount: 'Unmasked' });
  });

  it('pass the Local LLM’s address and body as arguments, not in the script', () => {
    const pod = localLlmCheckPod(settings, {
      name: 'devailoop-llm-check-1',
      image: 'img',
      host: '10.0.0.5',
      port: 11434,
      model: 'qwen',
    });
    const command = container(pod).command!;
    expect(command[4]).toBe('http://10.0.0.5:11434');
    expect(JSON.parse(command[5]!)).toMatchObject({ model: 'qwen', max_tokens: 1 });
    expect(command[2]).not.toContain('qwen');
  });
});

describe('quantities and labels', () => {
  it('turns Docker sizes into Kubernetes quantities', () => {
    expect(quantityOf('8g')).toBe('8Gi');
    expect(quantityOf('512M')).toBe('512Mi');
    expect(quantityOf('64k')).toBe('64Ki');
    expect(quantityOf('1000b')).toBe('1000');
    expect(() => quantityOf('lots')).toThrow();
  });

  it('keeps a label value valid', () => {
    expect(labelValue('worker-data')).toBe('worker-data');
    expect(labelValue('postgres://user@host/db?x=1')).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('the pod of a screenshot run', () => {
  const pod = screenshotPod(
    { ...settings, pullSecret: 'pull' },
    { name: 'devailoop-screenshot-1', image: 'img@sha256:a' },
  );
  const spec = pod.spec!;
  const main = spec.containers[0]!;

  it('is not a session, and has its own label and the runner as its owner', () => {
    expect(pod.metadata!.labels).toEqual({ 'devailoop.screenshot': '1', 'devailoop.owner': 'worker-data' });
  });

  it('has no privilege, no token, no data volume, no environment and a read-only root', () => {
    expect(main.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(spec).toMatchObject({
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostUsers: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1001 },
      imagePullSecrets: [{ name: 'pull' }],
    });
    expect(main.env).toBeUndefined();
    expect(main.command).toBeUndefined();
    expect(spec.volumes!.every((volume) => volume.emptyDir?.medium === 'Memory')).toBe(true);
    expect(JSON.stringify(spec)).not.toContain('persistentVolumeClaim');
  });

  it('has the seccomp and AppArmor profiles of a session, which let Chromium’s own sandbox make namespaces', () => {
    const profiles = (made: typeof pod) => [
      made.spec!.securityContext!.seccompProfile,
      made.spec!.containers[0]!.securityContext!.appArmorProfile,
    ];
    expect(profiles(pod)).toEqual([
      { type: 'Localhost', localhostProfile: 'devailoop/agent.json' },
      { type: 'Unconfined' },
    ]);
    const limits = { ...settings.limits, seccomp: 'unconfined' as const, apparmor: 'my-profile' };
    expect(profiles(screenshotPod({ ...settings, limits }, { name: 'n', image: 'i' }))).toEqual([
      { type: 'Unconfined' },
      { type: 'Localhost', localhostProfile: 'my-profile' },
    ]);
  });

  it('takes the HTML on stdin and is limited to 2Gi', () => {
    expect(main).toMatchObject({ stdin: true, stdinOnce: true, resources: { limits: { memory: '2Gi' } } });
  });
});
