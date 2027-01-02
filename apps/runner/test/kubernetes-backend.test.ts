import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import type { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { PORT_RANGE_SCRIPT, type ContainerRuntimeSettings, portForwardEnv } from '../src/container-runtime';
import type { RunEvents } from '../src/backend';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { KubernetesImages } from '../src/kubernetes-images';
import type { KubeApi, PodStatus } from '../src/kubernetes/api';
import { hostAllowed } from '@devailoop/runner-shared/egress';
import { createKubernetesBackend } from '../src/kubernetes/backend';
import { sessionPod, type PodSettings } from '../src/kubernetes/pod-spec';
import { profileOf } from '../src/engines';

const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: 'worker-data',
  owner: 'worker-data',
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};

const runtimeSettings: ContainerRuntimeSettings = {
  image: 'docker:27-dind-rootless',
  mode: 'rootless',
  memory: '4g',
  pids: 2048,
  sessions: 4,
  disk: '20g',
};

/** Whether labels match a selector of `key=value` pairs, as the API server decides it. */
const selects = (selector: string, labels: Record<string, string> = {}) =>
  // Commas inside parentheses belong to an `in (a,b)` set.
  (selector.match(/[^,(]+(\([^)]*\))?/g) ?? []).every((term) => {
    const set = /^\s*([^\s=]+)\s+in\s+\(([^)]*)\)\s*$/.exec(term);
    if (set) return set[2]!.split(',').includes(labels[set[1]!] ?? '\0');
    const [key, value] = term.split('=');
    return labels[key!.trim()] === value!.trim();
  });

/** A cluster in memory: pods that are created, start at once, and end when the test says. */
function fakeApi(over: Partial<KubeApi> = {}) {
  const pods = new Map<string, V1Pod>();
  const secrets = new Map<string, V1Secret>();
  const status = new Map<string, PodStatus>();
  const attached = new Map<string, { stdin: Readable; stdout: Writable; stderr: Writable; end: () => void }>();
  const execs: { pod: string; command: string[] }[] = [];
  const api: KubeApi = {
    createSecret: async (secret) => void secrets.set(secret.metadata!.name!, secret),
    deleteSecret: async (name) => void secrets.delete(name),
    createPod: async (pod) => {
      pods.set(pod.metadata!.name!, pod);
      status.set(pod.metadata!.name!, { started: true });
    },
    deletePod: async (name) => {
      pods.delete(name);
      status.delete(name);
      attached.get(name)?.end();
    },
    podStatus: async (name) => status.get(name) ?? null,
    listPods: async (selector) =>
      [...pods.values()]
        .filter((pod) => selects(selector, pod.metadata!.labels))
        .map((pod) => ({
          name: pod.metadata!.name!,
          images: [pod.spec!.containers[0]!.image!],
          ...(pod.metadata!.labels?.['devailoop.instance']
            ? { instance: pod.metadata!.labels['devailoop.instance'] }
            : {}),
        })),
    dryRunCreatePod: async () => ({ accepted: true }),
    attach: async (pod, io, onClose) => {
      const end = () => {
        io.stdout.end();
        onClose();
      };
      attached.set(pod, { ...io, end });
      return { close: end };
    },
    logs: async (pod, out) => {
      out.write(Buffer.from(`log of ${pod}\n`));
    },
    exec: async (pod, command) => {
      execs.push({ pod, command });
      return { exit: Promise.resolve(0), close: () => {} };
    },
    ...over,
  };
  return { api, pods, secrets, status, attached, execs };
}

const images = (reference: string | null = 'registry.example.com/devailoop-agent-base@sha256:abc'): KubernetesImages =>
  ({
    reference: async () => reference,
    environmentImageProblem: async () => null,
    buildEnvironmentImage: async () => null,
    ensureAgentBase: async () => null,
    baseImageId: async () => 'sha256:abc',
    pruneEnvironmentImages: async () => ({ removed: [] }),
    removeLeftoverCandidates: async () => 0,
    otherInstances: async () => [],
    screenshotImage: async () => ({
      reference: 'registry.example.com/devailoop-screenshot@sha256:abc',
      pulledMs: null,
    }),
  }) as KubernetesImages;

function backendOf(
  cluster: ReturnType<typeof fakeApi>,
  reference?: string | null,
  extra: Partial<Parameters<typeof createKubernetesBackend>[0]> = {},
) {
  return createKubernetesBackend({
    api: cluster.api,
    settings,
    screenshotImage: () => ({ image: 'ghcr.io/acme/devailoop-screenshot:1.2.3' }),
    ...extra,
    images: extra.images ?? (() => images(reference)),
    log: () => {},
    pollMs: 1,
    endTimeoutMs: 200,
    startTimeoutMs: 200,
  });
}

function recorder() {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  type Done = Parameters<RunEvents['exit']>[0] | { error: string };
  let resolve: (value: Done) => void = () => {};
  const done = { promise: new Promise<Done>((r) => (resolve = r)), resolve: (value: Done) => resolve(value) };
  const events: RunEvents = {
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
    error: (message) => done.resolve({ error: message }),
    exit: (result) => done.resolve(result),
  };
  return {
    events,
    done: done.promise,
    out: () => Buffer.concat(out).toString(),
    err: () => Buffer.concat(err).toString(),
  };
}

const spec = {
  project: 'SHOP',
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  env: { ANTHROPIC_API_KEY: 'sk-ant-secret' },
  args: ['--print'],
  profile: profileOf(),
  readOnly: false,
};

describe('a pod whose network the plugin does not close in time', () => {
  /** A cluster where the wait for the NetworkPolicy ends as given and the pod's own container never starts. */
  function waiting(init: Omit<NonNullable<PodStatus['init']>[number], 'name' | 'restarts'>) {
    const cluster = fakeApi();
    const made: V1Pod[] = [];
    const base = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      made.push(pod);
      await base(pod);
      cluster.status.set(pod.metadata!.name!, {
        started: false,
        waiting: { reason: 'PodInitializing', message: '' },
        init: [{ name: 'network-wait', restarts: 0, ...init }],
      });
    };
    const backend = backendOf(cluster, undefined, {
      settings: { ...settings, networkWait: { image: 'runner:1', targets: ['10.96.0.1:443'] } },
      egressProxyImage: 'runner:1',
    });
    return { cluster, made, backend };
  }
  const open = { terminated: { exitCode: 3, message: 'reached 10.96.0.1:443\n' } };

  it('runs nothing of a session, says what it still reached, and removes the pod', async () => {
    const { cluster, made, backend } = waiting(open);
    const run = recorder();
    backend.runSession(spec, run.events);
    expect(await run.done).toEqual({
      error: expect.stringContaining(
        "Network check failed: the cluster's network plugin did not close the pod's network within 30 seconds: it still connected to 10.96.0.1:443.",
      ),
    });
    expect(made[0]!.spec!.initContainers![0]!.name).toBe('network-wait');
    expect(cluster.attached.size).toBe(0);
    await vi.waitFor(() => expect(cluster.pods.size + cluster.secrets.size).toBe(0));
  });

  it('reports the network probe’s own wait as what a session pod reaches', async () => {
    const { backend } = waiting(open);
    expect(await backend.networkProbe(['runner:7070'])).toEqual({ reached: ['10.96.0.1:443'] });
  });

  it('says the check could not run when the wait itself failed', async () => {
    const { backend } = waiting({ terminated: { exitCode: 1, message: 'Cannot find module\n  at x' } });
    expect(await backend.networkProbe(['runner:7070'])).toEqual({
      problem: "the check of the pod's network failed (exit 1: Cannot find module)",
    });
  });

  it('says why at once when the wait cannot start', async () => {
    const { backend } = waiting({
      waiting: { reason: 'CreateContainerError', message: 'cannot load seccomp profile' },
    });
    expect(await backend.networkProbe(['runner:7070'])).toEqual({
      problem: 'the pod could not start: CreateContainerError: cannot load seccomp profile',
    });
  });
});

describe('the Kubernetes backend', () => {
  it('says it is the Kubernetes backend', () => {
    expect(backendOf(fakeApi()).kind).toBe('kubernetes');
  });

  it.each([
    ['the operator has not enabled it', undefined, 'not-enabled'],
    ['is off', { off: 'DEVAILOOP_CONTAINER_RUNTIME_IMAGE is not set' }, 'not-enabled'],
    ['is privileged', { settings: { ...runtimeSettings, mode: 'privileged' as const } }, 'not-supported'],
  ])('refuses a container runtime when %s, and makes no pod', async (_why, containerRuntime, reason) => {
    const cluster = fakeApi();
    const error = vi.fn();
    backendOf(cluster, undefined, { containerRuntime }).runSession(
      { ...spec, pageReading: { sites: [] }, containerRuntime: { kind: 'docker-api' } },
      { ...recorder().events, error },
    );
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(expect.stringContaining('container runtime'), {
        code: 'container-runtime-unavailable',
        reason,
      }),
    );
    expect(cluster.pods.size).toBe(0);
  });

  it('runs a session as a pod with its environment in a Secret, passing stdio and the exit', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));

    const pod = cluster.pods.get(container.name)!;
    expect(pod.spec!.containers[0]!.image).toBe('registry.example.com/devailoop-agent-base@sha256:abc');
    expect(JSON.stringify(pod)).not.toContain('sk-ant-secret');
    expect(cluster.secrets.get(container.name)?.stringData).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-secret' });

    const io = cluster.attached.get(container.name)!;
    const input: Buffer[] = [];
    io.stdin.on('data', (chunk: Buffer) => input.push(chunk));
    container.write(Buffer.from('hello'));
    io.stdout.write(Buffer.from('answer'));
    io.stderr.write(Buffer.from('warning'));
    await vi.waitFor(() => expect(Buffer.concat(input).toString()).toBe('hello'));
    expect(run.out()).toBe('answer');
    expect(run.err()).toBe('warning');

    cluster.status.set(container.name, { started: true, terminated: { exitCode: 3, signal: null, oomKilled: false } });
    io.end();
    expect(await run.done).toEqual({ code: 3, signal: null, outOfMemory: false });
    // The pod and its Secret are gone once it ended.
    expect(cluster.pods.size).toBe(0);
    expect(cluster.secrets.size).toBe(0);
  });

  it('reports a pod killed at its memory limit as out of memory', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    cluster.status.set(container.name, { started: true, terminated: { exitCode: 137, signal: 9, oomKilled: true } });
    cluster.attached.get(container.name)!.end();
    expect(await run.done).toEqual({ code: 137, signal: null, outOfMemory: true });
    expect(run.err()).toContain('ran out of memory at its limit of 3g');
  });

  it('deletes the pod and its Secret when the connection drops (the server removes the container)', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    container.remove();
    await vi.waitFor(() => expect(cluster.pods.size + cluster.secrets.size).toBe(0));
    await run.done;
  });

  it('deletes a pod whose removal was asked for before it was made', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    container.remove();
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    expect(cluster.pods.size).toBe(0);
    expect(cluster.secrets.size).toBe(0);
  });

  it('reports one exit when a run is removed while its pod is pending, or its image is looked up', async () => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: false,
        waiting: { reason: 'ContainerCreating', message: '' },
      });
    };
    const run = recorder();
    const exits = vi.fn();
    const container = backendOf(cluster).runCommand(
      { project: 'SHOP', cwd: spec.cwd, script: 'sleep 99', allowedDomains: [], denyRead: [] },
      { ...run.events, exit: (result) => (exits(result), run.events.exit(result)) },
    );
    await vi.waitFor(() => expect(cluster.pods.has(container.name)).toBe(true));
    container.remove();
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(exits).toHaveBeenCalledTimes(1);
    expect(cluster.pods.size).toBe(0);
  });

  it('reports one exit when the removal comes during the image lookup', async () => {
    const cluster = fakeApi();
    let release: (image: string) => void = () => {};
    const backend = createKubernetesBackend({
      api: cluster.api,
      settings,
      images: () => ({ ...images(), reference: () => new Promise<string>((resolve) => (release = resolve)) }),
      log: () => {},
      pollMs: 1,
    });
    const run = recorder();
    const container = backend.runSession(spec, run.events);
    container.remove();
    release('img');
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    expect(cluster.pods.size).toBe(0);
  });

  it('passes on the output and exit of a session whose program ended before attach', async () => {
    const cluster = fakeApi({
      attach: async () => {
        throw new Error('cannot attach to a container in a completed pod');
      },
    });
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      await create(pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: 2, signal: null, oomKilled: false },
      });
    };
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: false });
    expect(run.err()).toBe(`log of ${container.name}\n`);
    expect(cluster.pods.size + cluster.secrets.size).toBe(0);
  });

  it('does the same when the program ends between the pod’s start and the attach', async () => {
    const cluster = fakeApi();
    cluster.api.attach = async (pod) => {
      cluster.status.set(pod, { started: true, terminated: { exitCode: 2, signal: null, oomKilled: false } });
      throw new Error('cannot attach to a container in a completed pod');
    };
    const run = recorder();
    backendOf(cluster).runSession(spec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: false });
  });

  it('kills with the pod’s deletion, and tells other signals to the program', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    container.signal('SIGTERM');
    await vi.waitFor(() => expect(cluster.execs).toEqual([{ pod: container.name, command: ['kill', '-TERM', '1'] }]));
    container.signal('SIGKILL');
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    await run.done;
  });

  it('runs a command to its end, with its log as output', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runCommand(
      { project: 'SHOP', cwd: spec.cwd, script: 'pnpm test', allowedDomains: [], denyRead: [] },
      run.events,
    );
    await vi.waitFor(() => expect(cluster.pods.has(container.name)).toBe(true));
    cluster.status.set(container.name, { started: true, terminated: { exitCode: 1, signal: null, oomKilled: false } });
    expect(await run.done).toEqual({ code: 1, signal: null, outOfMemory: false });
    expect(run.out()).toBe(`log of ${container.name}\n`);
    expect(cluster.secrets.size).toBe(0);
    expect(cluster.pods.size).toBe(0);
  });

  it('says why when the image is not in the registry, and makes no pod', async () => {
    const cluster = fakeApi();
    const run = recorder();
    backendOf(cluster, null).runSession(spec, run.events);
    expect(await run.done).toEqual({ error: 'the image is not in the registry' });
    expect(cluster.pods.size).toBe(0);
  });

  it('says why when the image cannot be pulled, and deletes the pod', async () => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: false,
        waiting: { reason: 'ImagePullBackOff', message: 'unauthorized\nmore' },
      });
    };
    const run = recorder();
    backendOf(cluster).runSession(spec, run.events);
    const result = await run.done;
    expect(result).toMatchObject({ error: expect.stringContaining('ImagePullBackOff: unauthorized') });
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    expect(cluster.secrets.size).toBe(0);
  });

  it('removes the pods and Secrets a stopped runner left, and is busy while one runs', async () => {
    const cluster = fakeApi();
    const backend = backendOf(cluster);
    const labels = { 'devailoop.session': '1', 'devailoop.owner': 'worker-data' };
    await cluster.api.createPod({
      metadata: { name: 'left', labels },
      spec: { containers: [{ name: 'agent', image: 'x' }] },
    });
    await cluster.api.createSecret({ metadata: { name: 'left', labels } });
    expect(await backend.busyReason()).toMatch(/still running/);
    expect(await backend.removeLeftovers()).toEqual({ containers: 1, images: 0, baseImages: 0 });
    expect(cluster.pods.size + cluster.secrets.size).toBe(0);
    expect(await backend.busyReason()).toBeNull();
  });

  it('runs commands of the new engine in one pod, and ends the lease when the pod goes', async () => {
    const cluster = fakeApi();
    const backend = backendOf(cluster);
    const ended = vi.fn();
    const lease = await backend.startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: false },
      new AbortController().signal,
      ended,
    );
    if (!lease || 'problem' in lease) throw new Error('no pod');
    const run = recorder();
    const command = lease.exec(
      {
        project: 'SHOP',
        cwd: spec.cwd,
        script: 'ls',
        allowedDomains: [],
        denyRead: [],
        denyWrite: [],
        readOnly: false,
      },
      run.events,
    );
    expect(await run.done).toEqual({ code: 0, signal: null, outOfMemory: false });
    command.kill();
    await vi.waitFor(() => expect(cluster.execs.some((e) => e.command[2]?.includes('kill -KILL'))).toBe(true));
    cluster.status.delete(lease.name);
    await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { timeout: 4000 });
  });

  /** An engine pod whose cgroup count of kills is `kills.count` (null: unreadable), and whose commands exit as `exitCode` says. */
  const memoryPod = (kills: { count: number | null }, exitCode: number, onCommand: () => void) =>
    fakeApi({
      exec: async (_pod, command, io) => {
        if (command.includes('/sys/fs/cgroup/memory.events')) {
          if (kills.count !== null) io.stdout.write(Buffer.from(`low 0\noom_kill ${kills.count}\n`));
          return { exit: Promise.resolve(kills.count === null ? 1 : 0), close: () => {} };
        }
        if (command[2]?.includes('kill -KILL')) return { exit: Promise.resolve(0), close: () => {} };
        onCommand();
        return { exit: Promise.resolve(exitCode), close: () => {} };
      },
    });
  const engineSpec = {
    project: 'SHOP',
    cwd: spec.cwd,
    script: 'make',
    allowedDomains: [],
    denyRead: [],
    denyWrite: [],
    readOnly: false,
  };

  it('tells a command of the new engine as out of memory when the pod’s count of kills rose', async () => {
    const kills = { count: 3 as number | null };
    const cluster = memoryPod(kills, 2, () => void (kills.count = 4));
    const lease = await backendOf(cluster).startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: false },
      new AbortController().signal,
      () => {},
    );
    if (!lease || 'problem' in lease) throw new Error('no pod');
    const run = recorder();
    lease.exec(engineSpec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: true });
  });

  it('reports a failed command as it is when the count did not rise', async () => {
    const cluster = memoryPod({ count: 3 }, 2, () => {});
    const lease = await backendOf(cluster).startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: false },
      new AbortController().signal,
      () => {},
    );
    if (!lease || 'problem' in lease) throw new Error('no pod');
    const run = recorder();
    lease.exec(engineSpec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: false });
  });

  it('tells the command and the lease when the kubelet says the whole pod was killed for memory', async () => {
    const kills = { count: 3 as number | null };
    const cluster = memoryPod(kills, 137, () => {
      kills.count = null;
      for (const name of cluster.status.keys())
        cluster.status.set(name, {
          started: true,
          terminated: { exitCode: 137, signal: null, oomKilled: true },
        });
    });
    const ended = vi.fn();
    const lease = await backendOf(cluster).startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: false },
      new AbortController().signal,
      ended,
    );
    if (!lease || 'problem' in lease) throw new Error('no pod');
    const run = recorder();
    lease.exec(engineSpec, run.events);
    expect(await run.done).toEqual({ code: 137, signal: null, outOfMemory: true, containerEnded: true });
    await vi.waitFor(() => expect(ended).toHaveBeenCalledWith({ outOfMemory: true }), { timeout: 4000 });
  }, 15_000);

  it('removes the engine pod when the worker goes away', async () => {
    const cluster = fakeApi();
    const abort = new AbortController();
    const lease = await backendOf(cluster).startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: true },
      abort.signal,
      () => {},
    );
    expect(lease).not.toBeNull();
    abort.abort();
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
  });

  const failingCheck = (code: number, log: string) => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: code, signal: null, oomKilled: false },
      });
    };
    cluster.api.logs = async (_pod, out) => void out.write(Buffer.from(log));
    return cluster;
  };

  it('runs the sandbox check in a pod set up as a session’s is, without the data volume, and removes it', async () => {
    const cluster = fakeApi();
    let checkPod: V1Pod | undefined;
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: 0, signal: null, oomKilled: false },
      });
      checkPod = pod;
    };
    expect(await backendOf(cluster).checkSandbox()).toEqual({ available: true });
    expect(cluster.pods.size).toBe(0);
    const session = sessionPod(settings, {
      name: 's',
      project: 'SHOP',
      image: 'img',
      cwd: spec.cwd,
      args: [],
      profile: profileOf(),
      readOnly: false,
      hasEnv: false,
    });
    expect(JSON.stringify(checkPod)).not.toContain('/data');
    expect(checkPod!.spec!.volumes ?? []).toEqual([]);
    expect(checkPod!.spec!.hostUsers).toBe(false);
    expect(checkPod!.spec!.hostUsers).toBe(session.spec!.hostUsers);
    const context = checkPod!.spec!.containers[0]!.securityContext;
    expect(context).toMatchObject({ procMount: 'Unmasked', capabilities: { drop: ['ALL'] } });
    expect(context).toEqual(session.spec!.containers[0]!.securityContext);
    expect(context!.seccompProfile ?? checkPod!.spec!.securityContext?.seccompProfile).toBeDefined();
  });

  it('runs the sandbox check again after a failure, but remembers a pass', async () => {
    const created: string[] = [];
    const checked = (code: number) => {
      const cluster = failingCheck(code, 'bwrap: No permissions to create new namespace\n');
      const create = cluster.api.createPod;
      cluster.api.createPod = async (pod) => (created.push(pod.metadata!.name!), create(pod));
      return backendOf(cluster);
    };
    const failing = checked(4);
    expect(await failing.checkSandbox()).toMatchObject({ available: false });
    expect(await failing.checkSandbox()).toMatchObject({ available: false });
    expect(created).toHaveLength(2);
    created.length = 0;
    const passing = checked(0);
    expect(await passing.checkSandbox()).toEqual({ available: true });
    expect(await passing.checkSandbox()).toEqual({ available: true });
    expect(created).toHaveLength(1);
  });

  it('runs the sandbox check in the image it is asked about', async () => {
    const cluster = failingCheck(0, '');
    const checked: string[] = [];
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => (checked.push(pod.spec!.containers[0]!.image!), create(pod));
    const backend = backendOf(cluster, undefined, {
      images: () => ({ ...images(), reference: async (image) => `registry.example.com/${image}` }),
    });
    await backend.checkSandbox();
    await backend.checkSandbox('devailoop-env-7:0123456789ab');
    expect(checked).toEqual([
      'registry.example.com/devailoop-agent-base',
      'registry.example.com/devailoop-env-7:0123456789ab',
    ]);
  });

  it('says what controls the runner’s pods when the sandbox check fails, not the worker’s chart values', async () => {
    const proc = await backendOf(
      failingCheck(4, "bwrap: Can't mount proc on /newroot/proc: Operation not permitted\n"),
    ).checkSandbox();
    expect(proc).toMatchObject({ available: false, reason: expect.stringContaining('nothing to switch on') });
    const seccomp = await backendOf(failingCheck(4, 'bwrap: No permissions to create new namespace\n')).checkSandbox();
    expect(seccomp).toMatchObject({
      available: false,
      reason: expect.stringContaining('DEVAILOOP_AGENT_SECCOMP_PROFILE'),
    });
    for (const reply of [proc, seccomp]) {
      expect(JSON.stringify(reply)).not.toMatch(/userNamespaces\.enabled|appArmor\.type|seccomp\.type|docker compose/);
    }
  });

  it('says it could not try a target whose name does not resolve', async () => {
    const cluster = fakeApi();
    cluster.api.logs = async (_pod, out) =>
      void out.write(
        Buffer.from('{"failures":[{"check":"unresolved","reason":"check-failed","detail":"runner:7070 (x)"}]}\n'),
      );
    const base = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      await base(pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: 0, signal: null, oomKilled: false },
      });
    };
    const found = await backendOf(cluster, undefined, { egressProxyImage: 'runner:1' }).networkProbe(['runner:7070']);
    expect(found).toMatchObject({ problem: expect.stringContaining('could not try runner:7070') });
  });

  it('runs the Local LLM check in a pod at the host it is given', async () => {
    const cluster = failingCheck(7, 'curl: (7) Failed to connect to ollama.llm.svc port 11434\n');
    let url = '';
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      url = JSON.stringify(pod.spec!.containers[0]!.command);
      await create(pod);
    };
    const reply = await backendOf(cluster).checkLocalLlm({ host: 'ollama.llm.svc', port: 11434, model: 'qwen' });
    expect(url).toContain('http://ollama.llm.svc:11434');
    expect(reply).toMatchObject({
      ok: false,
      kind: 'unreachable',
      detail: expect.stringContaining('Failed to connect'),
    });
    expect(cluster.pods.size).toBe(0);
  });

  it('tests a URL in a pod with nothing mounted, and says when the pod could not run it', async () => {
    const cluster = failingCheck(0, 'DEVAILOOP-URL-CHECK 56 000 403 0.01\nX-Proxy-Error: blocked-by-allowlist\n');
    let volumes: unknown = 'no pod';
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      volumes = pod.spec!.volumes ?? [];
      await create(pod);
    };
    const check = { url: 'https://example.org/', allowedDomains: [] };
    expect(await backendOf(cluster).checkUrl(check)).toEqual({ kind: 'blocked-list' });
    expect(volumes).toEqual([]);
    expect(cluster.pods.size).toBe(0);
    cluster.api.createPod = async () => {
      throw new Error('refused by the cluster');
    };
    expect(await backendOf(cluster).checkUrl(check)).toEqual({ kind: 'not-run', reason: 'runner' });
  });

  describe('binding to an instance', () => {
    const podOf = (name: string, instance: string) =>
      ({
        metadata: { name, labels: { 'devailoop.session': '1', 'devailoop.instance': instance } },
        spec: { containers: [{ name: 'agent', image: 'x' }] },
      }) as V1Pod;

    it('refuses when another instance’s pods are in the namespace', async () => {
      const cluster = fakeApi();
      await cluster.api.createPod(podOf('other-pod', 'other-instance'));
      const reason = await backendOf(cluster).bindInstance('my-instance');
      expect(reason).toContain('other-instance');
    });

    it('refuses when another instance’s images are in the registry path', async () => {
      const backend = createKubernetesBackend({
        api: fakeApi().api,
        settings,
        images: () => ({ ...images(), otherInstances: async () => ['image-instance'] }),
        log: () => {},
      });
      expect(await backend.bindInstance('my-instance')).toContain('image-instance');
    });

    it('accepts its own pods and an empty namespace', async () => {
      const cluster = fakeApi();
      await cluster.api.createPod(podOf('my-pod', 'my-instance'));
      expect(await backendOf(cluster).bindInstance('my-instance')).toBeNull();
    });
  });

  it('removes the leftover pods and Secrets of its owner only', async () => {
    const cluster = fakeApi();
    const labelled = (name: string, labels: Record<string, string>) => ({
      metadata: { name, labels },
      spec: { containers: [{ name: 'agent', image: 'x' }] },
    });
    const own = { 'devailoop.session': '1', 'devailoop.owner': 'worker-data' };
    await cluster.api.createPod(labelled('mine', own));
    await cluster.api.createPod(labelled('other-owner', { ...own, 'devailoop.owner': 'someone-else' }));
    await cluster.api.createPod(labelled('not-ours', { 'devailoop.owner': 'worker-data' }));
    await cluster.api.createSecret({ metadata: { name: 'mine', labels: own } });
    await cluster.api.createSecret({ metadata: { name: 'other-owner', labels: { ...own, 'devailoop.owner': 'x' } } });
    const result = await backendOf(cluster).removeLeftovers();
    expect(result.containers).toBe(1);
    expect([...cluster.pods.keys()].sort()).toEqual(['not-ours', 'other-owner']);
    expect([...cluster.secrets.keys()]).toEqual(['other-owner']);
  });

  describe('screenshots', () => {
    const variants = [{ html: '<p>a</p>' }, { html: '<p>b</p>' }];
    const png = Buffer.from('png').toString('base64');
    const lines = (...results: object[]) => results.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const podOf = (cluster: ReturnType<typeof fakeApi>) => [...cluster.pods.keys()][0]!;
    const noBackendSignal = new AbortController().signal;

    it('runs the pages in a pod of their own, sent on stdin, and reads its output lines', async () => {
      const cluster = fakeApi();
      let received = '';
      const attach = cluster.api.attach;
      cluster.api.attach = (pod, io, onClose) => {
        io.stdin.on('data', (chunk: Buffer) => (received += chunk.toString()));
        return attach(pod, io, onClose);
      };
      const pulling = vi.fn();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: pulling, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      const name = podOf(cluster);
      const pod = cluster.pods.get(name)!;
      expect(pod.metadata!.labels).toMatchObject({ 'devailoop.screenshot': '1', 'devailoop.owner': 'worker-data' });
      expect(pod.metadata!.labels).not.toHaveProperty('devailoop.session');
      expect(pod.spec!.containers[0]!.image).toBe('registry.example.com/devailoop-screenshot@sha256:abc');
      const io = cluster.attached.get(name)!;
      io.stdout.write(lines({ index: 0, png }, { index: 1, error: 'too tall' }));
      cluster.status.set(name, { started: true, terminated: { exitCode: 0, signal: null, oomKilled: false } });
      io.end();
      expect(await reply).toEqual({
        ok: true,
        pulledMs: null,
        results: [{ png }, { error: 'too tall' }],
      });
      expect(JSON.parse(received)).toEqual({ variants, timeoutMs: 15_000 });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('keeps what was screenshotted when the time limit comes, and removes the pod', async () => {
      const cluster = fakeApi();
      const reply = backendOf(cluster, undefined, { screenshotLimitMs: 300 }).screenshot(
        { variants },
        { onPulling: () => {}, signal: noBackendSignal },
      );
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      cluster.attached.get(podOf(cluster))!.stdout.write(lines({ index: 0, png }));
      expect(await reply).toMatchObject({
        ok: true,
        results: [{ png }, { error: 'the screenshot tool took too long and was stopped before it' }],
      });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('removes the pod when the request is given up on', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      controller.abort();
      expect(await reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('removes the pod when the request is given up on while it is being created', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      const create = cluster.api.createPod;
      let createdNow: () => void = () => {};
      const created = new Promise<void>((resolve) => (createdNow = resolve));
      cluster.api.createPod = async (pod) => {
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await create(pod);
        createdNow();
      };
      const backend = backendOf(cluster);
      const reply = await backend.screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      expect(reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      // The pod only exists from here on: it is what the runner deletes afterwards that is checked.
      await created;
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(await backend.busyReason()).toBeNull();
    });

    it('removes the pod when the request is given up on before its container has started', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      cluster.api.createPod = async (pod) => {
        cluster.pods.set(pod.metadata!.name!, pod);
        cluster.status.set(pod.metadata!.name!, { started: false });
        setTimeout(() => controller.abort(), 20);
      };
      const backend = backendOf(cluster);
      const reply = await backend.screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      expect(reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(await backend.busyReason()).toBeNull();
    });

    it('reads the log of a program that ended before the attach', async () => {
      const cluster = fakeApi();
      cluster.api.createPod = async (pod) => {
        cluster.pods.set(pod.metadata!.name!, pod);
        cluster.status.set(pod.metadata!.name!, {
          started: true,
          terminated: { exitCode: 0, signal: null, oomKilled: false },
        });
      };
      cluster.api.logs = async (_pod, out) => void out.write(Buffer.from(lines({ index: 0, png }, { index: 1, png })));
      expect(
        await backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal }),
      ).toMatchObject({ ok: true, results: [{ png }, { png }] });
    });

    it('says why when the pod fails or the image is not to be had', async () => {
      const cluster = fakeApi();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      const name = podOf(cluster);
      cluster.status.set(name, { started: true, terminated: { exitCode: 1, signal: null, oomKilled: false } });
      cluster.attached.get(name)!.end();
      expect(await reply).toEqual({ ok: false, reason: 'The screenshot tool failed: exit 1' });
      const refused = createKubernetesBackend({
        api: fakeApi().api,
        settings,
        images: () => images(),
        log: () => {},
        screenshotImage: () => ({ problem: 'no version' }),
      });
      expect(await refused.screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal })).toEqual({
        ok: false,
        reason: 'no version',
      });
    });

    it('counts a screenshot pod in what the runner removes and in being busy', async () => {
      const cluster = fakeApi();
      const backend = backendOf(cluster);
      void backend.screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
      expect(await backend.busyReason()).toMatch(/screenshot pod/);
      expect((await backend.removeLeftovers()).containers).toBe(1);
      expect(cluster.pods.size).toBe(0);
    });
  });

  describe('page reading', () => {
    const pageSpec = { ...spec, pageReading: { sites: ['example.com'] } };
    interface Hooks {
      /** What the proxy pod's log does; the first call is the first time the log is followed. */
      proxyLog?: (out: Writable, pod: string, call: number) => Promise<void>;
      /** Whether the self-test pod ends at once (it does by default). */
      probeEnds?: boolean;
      /** Held while the self-test pod's log is read. */
      probeLog?: () => Promise<void>;
      /** What a self-test pod says, when it differs from one pod to the next. */
      probeFor?: (pod: V1Pod) => string;
    }
    const listening = '{"event":"listening","session":"s","address":"10.1.2.3:3128"}\n';
    const withProxy = (
      probe: string,
      extra: Partial<Parameters<typeof createKubernetesBackend>[0]> = {},
      hooks: Hooks = {},
    ) => {
      const cluster = fakeApi();
      const created: V1Pod[] = [];
      const base = cluster.api.createPod;
      cluster.api.createPod = async (pod) => {
        await base(pod);
        created.push(pod);
        // The runtime pod is up with an address, and the session pod's bridge runs (it waits there for its key).
        if (
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime' &&
          pod.metadata!.name!.includes('-runtime-')
        )
          cluster.status.set(pod.metadata!.name!, { started: true, ip: '10.9.9.9' });
        if (pod.spec!.initContainers?.some((c) => c.name === 'runtime-bridge'))
          cluster.status.set(pod.metadata!.name!, {
            started: true,
            init: [{ name: 'runtime-bridge', restarts: 0, running: true }],
          });
        // The self-test pod runs to its end at once.
        if (pod.metadata!.name!.includes('-probe-') && hooks.probeEnds !== false)
          cluster.status.set(pod.metadata!.name!, {
            started: true,
            terminated: { exitCode: 0, signal: null, oomKilled: false },
          });
      };
      let calls = 0;
      cluster.api.logs = async (pod, out) => {
        if (pod.includes('-proxy-')) {
          if (hooks.proxyLog) return hooks.proxyLog(out, pod, calls++);
          // The runtime's proxy is at another address than the session's.
          const runtime = cluster.pods.get(pod)?.metadata?.labels?.['devailoop.session'] === 'container-runtime-proxy';
          out.write(Buffer.from(runtime ? listening.replace('10.1.2.3', '10.1.2.4') : listening));
          // The proxy runs until it is deleted.
          await vi.waitFor(() => expect(cluster.pods.has(pod)).toBe(false), { timeout: 5000 });
        } else {
          await hooks.probeLog?.();
          const made = created.find((candidate) => candidate.metadata!.name === pod);
          out.write(Buffer.from(hooks.probeFor && made ? hooks.probeFor(made) : probe));
        }
      };
      const backend = backendOf(cluster, undefined, { egressProxyImage: 'runner:1', ...extra });
      return { cluster, backend, created };
    };
    const gone = (cluster: ReturnType<typeof fakeApi>, name: string) => {
      cluster.pods.delete(name);
      cluster.status.delete(name);
    };
    const proxyOf = (cluster: ReturnType<typeof fakeApi>) =>
      [...cluster.pods.keys()].find((name) => name.includes('-proxy-'))!;
    const refusalOf = (backend: ReturnType<typeof backendOf>) =>
      new Promise<{ message: string; refusal?: unknown }>((resolve) =>
        backend.runSession(pageSpec, {
          ...recorder().events,
          error: (message, refusal) => resolve({ message, refusal }),
        }),
      );

    it("runs the proxy in a pod of its own, self-tests the session pod's network, then starts the session on it", async () => {
      const { cluster, backend } = withProxy('{"failures":[]}\n');
      const run = recorder();
      const container = backend.runSession(pageSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));

      const labelOf = (name: string) => cluster.pods.get(name)!.metadata!.labels!['devailoop.session'];
      const proxy = [...cluster.pods.keys()].find((name) => name.includes('-proxy-'))!;
      expect(labelOf(proxy)).toBe('page-reading-proxy');
      expect(cluster.pods.get(proxy)!.spec!.containers[0]!.image).toBe('runner:1');
      expect(labelOf(container.name)).toBe('page-reading');
      // The self-test pod was made with the session's labels, then removed.
      expect([...cluster.pods.keys()].some((name) => name.includes('-probe-'))).toBe(false);
      expect(cluster.secrets.get(container.name)?.stringData).toMatchObject({
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        HTTPS_PROXY: 'http://10.1.2.3:3128',
      });
      // Everything of the runner's is found by its selectors: the session, its proxy.
      expect(await backend.busyReason()).toMatch(/still running/);

      cluster.status.set(container.name, {
        started: true,
        terminated: { exitCode: 0, signal: null, oomKilled: false },
      });
      cluster.attached.get(container.name)!.end();
      expect(await run.done).toMatchObject({ code: 0 });
      expect(cluster.pods.size).toBe(0);
    });

    it('gives the self-test pod the addresses a session pod must not reach', async () => {
      const { cluster, backend, created } = withProxy('{"failures":[]}\n', {
        forbiddenTargets: ['runner:7070', '10.96.0.1:443'],
      });
      const container = backend.runSession(pageSpec, recorder().events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      const probe = created.find((pod) => pod.metadata!.name!.includes('-probe-'))!;
      expect(probe.spec!.containers[0]!.env).toContainEqual({
        name: 'DEVAILOOP_EGRESS_FORBIDDEN',
        value: 'runner:7070,10.96.0.1:443',
      });
    });

    const envOf = (pod: V1Pod) => Object.fromEntries(pod.spec!.containers[0]!.env!.map((e) => [e.name, e.value ?? '']));
    /** What the daemon's namespaces say of its ports when the forward's range is set (`PORT_RANGE_SCRIPT`). */
    const RANGE_SET = 'range=40000 40099 \nreserved=40000-40099\n';
    const withRuntime = (
      probe = '{"failures":[]}\n',
      hooks: Hooks = {},
      settings = {},
      range = RANGE_SET,
      extra: Partial<Parameters<typeof createKubernetesBackend>[0]> = {},
    ) => {
      const containerRuntime = { settings: { ...runtimeSettings, ...settings } };
      const made = withProxy(probe, { containerRuntime, ...extra }, hooks);
      // The key is delivered by exec into the bridge, with the key on standard input.
      const delivered: { pod: string; container?: string; command: string[]; text: string }[] = [];
      const exec = made.cluster.api.exec;
      made.cluster.api.exec = async (pod, command, io) => {
        if (io.container === 'container-runtime') {
          made.cluster.execs.push({ pod, command });
          io.stdout.write(Buffer.from(range));
          return { exit: Promise.resolve(0), close: () => {} };
        }
        if (io.container !== 'runtime-bridge') return exec(pod, command, io);
        let text = '';
        for await (const chunk of io.stdin!) text += chunk.toString();
        delivered.push({ pod, container: io.container, command, text });
        return { exit: Promise.resolve(0), close: () => {} };
      };
      return { ...made, delivered };
    };
    const runtimeSpec = { ...pageSpec, containerRuntime: { kind: 'docker-api' as const } };
    const clientConfig = (proxy: string) =>
      JSON.stringify({
        proxies: { default: { httpsProxy: proxy, noProxy: 'localhost,127.0.0.1,::1' } },
      });

    it('runs the container runtime in a pod of its own, with the bridge as the only part of it in the session pod', async () => {
      const { cluster, backend, created, delivered } = withRuntime();
      const run = recorder();
      const container = backend.runSession(runtimeSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));

      const labelled = (kind: string) => created.filter((pod) => pod.metadata!.labels!['devailoop.session'] === kind);
      const runtimePod = labelled('container-runtime').find((pod) => pod.metadata!.name!.includes('-runtime-'))!;
      expect(runtimePod).toBeDefined();
      const sidecar = runtimePod.spec!.initContainers!.find((c) => c.name === 'container-runtime')!;
      expect(sidecar).toMatchObject({
        image: 'docker:27-dind-rootless',
        restartPolicy: 'Always',
        securityContext: { capabilities: { drop: ['ALL'] } },
      });
      expect(sidecar.securityContext?.privileged).toBeUndefined();
      // No variable of the worker's: only the proxy's and the Docker daemon's own, and nothing from a Secret.
      expect(sidecar.env!.map((e) => e.name).sort()).toEqual(
        ['DOCKER_TLS_CERTDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'].sort(),
      );
      // The runtime's own proxy is its way out, not the session's.
      expect(sidecar.env).toContainEqual({ name: 'HTTPS_PROXY', value: 'http://10.1.2.4:3128' });
      expect(sidecar.envFrom).toBeUndefined();
      const mounts = sidecar.volumeMounts!;
      expect(mounts.find((m) => m.mountPath === spec.cwd)).toMatchObject({ name: 'data' });
      expect(mounts.find((m) => m.mountPath === `${spec.cwd}/.claude/hooks`)).toMatchObject({ readOnly: true });
      expect(runtimePod.spec!.volumes).toContainEqual({ name: 'runtime-data', emptyDir: { sizeLimit: '20Gi' } });

      // The session pod has the bridge and nothing of the sidecar: its network is the session's, so a child there reaches the model.
      const pod = cluster.pods.get(container.name)!.spec!;
      expect(pod.initContainers!.map((c) => c.name)).toEqual(['runtime-bridge', 'mount-points']);
      expect(pod.hostAliases).toBeUndefined();
      expect(cluster.secrets.get(container.name)?.stringData).toMatchObject({
        DOCKER_HOST: 'unix:///run/devailoop-runtime/docker.sock',
        TESTCONTAINERS_RYUK_DISABLED: 'true',
        DOCKER_CONFIG: '/run/devailoop-runtime/docker',
        BUILDX_CONFIG: '/dev/shm/devailoop-buildx',
      });
      // The daemon was made to publish in the forward's range, and was asked whether it does: the session gets the forward.
      expect(runtimePod.spec!.securityContext!.sysctls).toEqual([
        { name: 'net.ipv4.ip_local_reserved_ports', value: '40000-40099' },
      ]);
      expect(cluster.execs.find((e) => e.pod === runtimePod.metadata!.name)?.command).toContain(PORT_RANGE_SCRIPT);
      expect(cluster.secrets.get(container.name)?.stringData).toMatchObject(portForwardEnv());

      // The token is in the runtime pod's own Secret, delivered to the bridge on standard input, and nowhere else.
      const secret = cluster.secrets.get(runtimePod.metadata!.name!)!;
      const token = secret.stringData!.DEVAILOOP_RUNTIME_TOKEN!;
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(secret.stringData!.DEVAILOOP_RUNTIME_API).toBe('127.0.0.1:2375');
      expect(runtimePod.spec!.containers[0]!.envFrom).toEqual([{ secretRef: { name: runtimePod.metadata!.name! } }]);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]).toMatchObject({
        pod: container.name,
        container: 'runtime-bridge',
        // The runtime's proxy (the second made), not the session's (10.1.2.3): containers and builds have no other way out.
        text: `${token}\n10.9.9.9:2376\n${clientConfig('http://10.1.2.4:3128')}\nports\n`,
      });
      expect(delivered[0]!.command.join(' ')).not.toContain(token);
      const everywhereElse = JSON.stringify([
        cluster.secrets.get(container.name),
        cluster.pods.get(container.name),
        created.filter((made) => made !== runtimePod),
        run.err(),
      ]);
      expect(everywhereElse).not.toContain(token);

      // It all goes with the session.
      cluster.status.set(container.name, {
        started: true,
        terminated: { exitCode: 0, signal: null, oomKilled: false },
      });
      cluster.attached.get(container.name)!.end();
      expect(await run.done).toMatchObject({ code: 0 });
      expect(cluster.pods.size).toBe(0);
      expect(cluster.secrets.size).toBe(0);
    });

    it.each([
      [
        'the daemon’s range is another',
        {},
        'range=32768 60999 \nreserved=40000-40099\n',
        "dockerd's port range is 32768-60999, not 40000-40099",
        true,
      ],
      [
        'the chart does not turn it on',
        { portForwardOff: 'the Helm chart does not turn it on' },
        undefined,
        'the Helm chart does not turn it on',
        false,
      ],
    ])(
      'runs the runtime without the port forward, and says why, when %s',
      async (_why, settings, range, reason, asked) => {
        const { cluster, backend, created, delivered } = withRuntime(undefined, {}, settings, range);
        const notices: unknown[] = [];
        const container = backend.runSession(runtimeSpec, {
          ...recorder().events,
          notice: (notice) => notices.push(notice),
        });
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        expect(notices).toEqual([{ kind: 'port-forward-unavailable', reason }]);
        const env = cluster.secrets.get(container.name)!.stringData!;
        expect(env.DOCKER_HOST).toBe('unix:///run/devailoop-runtime/docker.sock');
        for (const name of Object.keys(portForwardEnv())) expect(env).not.toHaveProperty(name);
        // No ports' socket for the bridge to make.
        expect(delivered[0]!.text.endsWith('\n\n')).toBe(true);
        const runtimePod = created.find((pod) => pod.metadata!.name!.includes('-runtime-'))!;
        // An older chart's policy refuses the sysctl: it is only there when the chart turned the forward on.
        expect(runtimePod.spec!.securityContext!.sysctls !== undefined).toBe(asked);
        expect(cluster.execs.some((e) => e.command.includes(PORT_RANGE_SCRIPT))).toBe(asked);
        container.remove();
      },
    );

    /** What the exec that reads the daemon's range does, when it is not to answer it. */
    type RangeExec = () => ReturnType<KubeApi['exec']>;
    const exited = (code: number | null, stderr = ''): KubeApi['exec'] => {
      return async (_pod, _command, io) => {
        io.stderr.write(Buffer.from(stderr));
        return { exit: Promise.resolve(code), close: () => {} };
      };
    };
    /** A session with a runtime whose range exec is `rangeExec`: it must start all the same, without the forward, and say why. */
    const startsWithoutForward = async (rangeExec: KubeApi['exec'], reason: string) => {
      const { cluster, backend, delivered } = withRuntime(undefined, {}, {}, undefined, { portRangeReadMs: 30 });
      const exec = cluster.api.exec;
      cluster.api.exec = async (pod, command, io) =>
        io.container === 'container-runtime' ? rangeExec(pod, command, io) : exec(pod, command, io);
      const notices: unknown[] = [];
      const container = backend.runSession(runtimeSpec, {
        ...recorder().events,
        notice: (notice) => notices.push(notice),
      });
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(notices).toEqual([
        { kind: 'port-forward-unavailable', reason: `dockerd's port range could not be read (${reason})` },
      ]);
      const env = cluster.secrets.get(container.name)!.stringData!;
      expect(env.DOCKER_HOST).toBe('unix:///run/devailoop-runtime/docker.sock');
      for (const name of Object.keys(portForwardEnv())) expect(env).not.toHaveProperty(name);
      expect(delivered[0]!.text.endsWith('\n\n')).toBe(true);
      container.remove();
    };

    it.each([
      ['the script fails', exited(1, 'dockerd is not running\nat somewhere'), 'dockerd is not running'],
      ['the stream closes with no exit code', exited(null), 'no output'],
      [
        'the exec is refused',
        async () => {
          throw new Error('the connection was refused\nat somewhere');
        },
        'the connection was refused',
      ],
    ] satisfies [string, KubeApi['exec'], string][])(
      'runs the runtime without the port forward when %s as the daemon’s range is read',
      async (_why, rangeExec, reason) => startsWithoutForward(rangeExec, reason),
    );

    it('gives the read of the range up when it is not answered in time, and closes the exec', async () => {
      const close = vi.fn();
      const unanswered: RangeExec = async () => ({ exit: new Promise<number | null>(() => {}), close });
      await startsWithoutForward(unanswered, 'no answer in time');
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('closes an exec of the range that opens only after the read was given up', async () => {
      const close = vi.fn();
      let open!: () => void;
      const late = new Promise<void>((resolve) => (open = resolve));
      await startsWithoutForward(async () => {
        await late;
        return { exit: new Promise<number | null>(() => {}), close };
      }, 'no answer in time');
      expect(close).not.toHaveBeenCalled();
      open();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    });

    // DAIL-2649: a child container of the runtime is NATed to the address of the pod it runs in, and the proxy cannot tell it from
    // the pod. The runtime is in a pod whose only way out is a proxy that has the site list and no model endpoint.
    it('refuses a child a tunnel to the model endpoint, while the session still reaches it', async () => {
      const { cluster, backend, created } = withRuntime();
      const container = backend.runSession(runtimeSpec, recorder().events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));

      const proxies = created.filter((pod) => pod.metadata!.name!.includes('-proxy-'));
      const sessionProxy = proxies.find((pod) => pod.metadata!.labels!['devailoop.session'] === 'page-reading-proxy')!;
      const runtimeProxy = proxies.find(
        (pod) => pod.metadata!.labels!['devailoop.session'] === 'container-runtime-proxy',
      )!;
      const rulesOf = (pod: V1Pod) => {
        const env = envOf(pod);
        const [host, port] = env.DEVAILOOP_EGRESS_MODEL!.split(/:(?=[^:]*$)/);
        return {
          sites: JSON.parse(env.DEVAILOOP_EGRESS_SITES!) as string[],
          ...(host ? { model: { host, port: Number(port) } } : {}),
        };
      };
      // The session's proxy has the model endpoint, pinned (the session reaches its model through it) ...
      expect(hostAllowed('api.anthropic.com', 443, rulesOf(sessionProxy))).toMatchObject({
        allowed: true,
        pinned: true,
      });
      // ... the runtime's has the Project's sites and no model endpoint, so a child's CONNECT to it is refused.
      expect(envOf(runtimeProxy).DEVAILOOP_EGRESS_MODEL).toBe('');
      expect(hostAllowed('api.anthropic.com', 443, rulesOf(runtimeProxy)).allowed).toBe(false);
      expect(hostAllowed('example.com', 443, rulesOf(runtimeProxy)).allowed).toBe(true);
      // The session's own self-test checks the model endpoint is reached through its proxy; the runtime's checks it is refused through
      // the runtime's, and that the session's proxy is out of direct reach.
      const probes = created.filter((pod) => pod.metadata!.name!.includes('-probe-'));
      const sessionProbe = envOf(probes.find((pod) => pod.metadata!.labels!['devailoop.session'] === 'page-reading')!);
      const runtimeProbe = envOf(
        probes.find((pod) => pod.metadata!.labels!['devailoop.session'] === 'container-runtime')!,
      );
      expect(sessionProbe).toMatchObject({
        DEVAILOOP_EGRESS_PROXY: '10.1.2.3:3128',
        DEVAILOOP_EGRESS_MODEL: 'api.anthropic.com:443',
      });
      expect(runtimeProbe).toMatchObject({
        DEVAILOOP_EGRESS_PROXY: '10.1.2.4:3128',
        DEVAILOOP_EGRESS_MODEL: '',
        DEVAILOOP_EGRESS_REFUSED: 'api.anthropic.com:443',
        DEVAILOOP_EGRESS_FORBIDDEN: '10.1.2.3:3128',
        // Its pod asks the cluster's DNS, so a name that resolves there is no finding; in the session's pod it is.
        DEVAILOOP_EGRESS_DNS: 'open',
      });
      expect(sessionProbe).not.toHaveProperty('DEVAILOOP_EGRESS_DNS');
    });

    it.each([
      ['under the runner’s own seccomp profile', {}, { type: 'Localhost', localhostProfile: 'devailoop/agent.json' }],
      ['with no system-call filter where the operator says so', { unconfined: true }, { type: 'Unconfined' }],
    ])('starts the daemon %s', async (_how, settings, profile) => {
      const { backend, created } = withRuntime(undefined, {}, settings);
      const container = backend.runSession(runtimeSpec, recorder().events);
      const daemon = () =>
        created.flatMap((pod) => pod.spec!.initContainers ?? []).find((c) => c.name === 'container-runtime');
      await vi.waitFor(() => expect(daemon()).toBeDefined());
      expect(daemon()!.securityContext!.seccompProfile).toEqual(profile);
      container.remove();
    });

    it('does not ask for the model endpoint to be refused when the Project’s own site list names it', async () => {
      const { cluster, backend, created } = withRuntime();
      const container = backend.runSession(
        { ...runtimeSpec, pageReading: { sites: ['api.anthropic.com'] } },
        recorder().events,
      );
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      const probe = created.find(
        (pod) =>
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime' && pod.metadata!.name!.includes('-probe-'),
      )!;
      expect(envOf(probe)).not.toHaveProperty('DEVAILOOP_EGRESS_REFUSED');
    });

    it('refuses the session, makes no session pod and removes everything, when a tunnel to the model endpoint is not refused on the runtime’s network', async () => {
      const failure = {
        check: 'refused target',
        reason: 'check-failed',
        detail: 'the proxy answered 200 for api.anthropic.com:443, not a refusal',
      };
      const { cluster, backend, created } = withRuntime('{"failures":[]}\n', {
        probeFor: (pod) =>
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime'
            ? `${JSON.stringify({ failures: [failure] })}\n`
            : '{"failures":[]}\n',
      });
      const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
        backend.runSession(runtimeSpec, {
          ...recorder().events,
          error: (message, refusal) => resolve({ message, refusal }),
        }),
      );
      expect(result.message).toMatch(
        /^Network check failed: the container runtime's network: the proxy answered 200 for api\.anthropic\.com:443, not a refusal;/,
      );
      // Not a chart that is too old: that is told only when the network is open.
      expect(result.message).not.toContain('Helm');
      expect(result.refusal).toEqual({ code: 'page-reading-unavailable', reason: 'check-failed' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(cluster.secrets.size).toBe(0);
      expect(created.some((pod) => pod.metadata!.name!.includes('-session-'))).toBe(false);
      expect(created.some((pod) => pod.metadata!.name!.includes('-runtime-'))).toBe(false);
    });

    it('says to update the chart when the runtime’s network is open, as it is under no NetworkPolicy', async () => {
      const failure = {
        check: 'direct IPv4',
        reason: 'check-failed',
        detail: 'the container reached 1.1.1.1 directly',
      };
      const { backend } = withRuntime('{"failures":[]}\n', {
        probeFor: (pod) =>
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime'
            ? `${JSON.stringify({ failures: [failure] })}\n`
            : '{"failures":[]}\n',
      });
      const result = await new Promise<string>((resolve) =>
        backend.runSession(runtimeSpec, { ...recorder().events, error: (message) => resolve(message) }),
      );
      expect(result).toContain("the container runtime's network: the container reached 1.1.1.1 directly");
      expect(result).toContain('update the Helm chart to the same version');
    });

    it('fails the session, and removes its pods, when the key cannot be delivered to the bridge', async () => {
      const { cluster, backend } = withRuntime();
      cluster.api.exec = async () => ({ exit: Promise.resolve(1), close: () => {} });
      const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
        backend.runSession(runtimeSpec, {
          ...recorder().events,
          error: (message, refusal) => resolve({ message, refusal }),
        }),
      );
      expect(result.message).toContain('the runtime bridge did not receive its key (exit 1)');
      expect(result.refusal).toEqual({ code: 'container-runtime-unavailable', reason: 'failed' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(cluster.secrets.size).toBe(0);
    });

    describe('a command (a Test step)', () => {
      const commandSpec = {
        project: 'SHOP',
        cwd: spec.cwd,
        script: 'pnpm test',
        allowedDomains: ['example.com'],
        denyRead: [],
        pageReading: { sites: ['example.com'] },
      };
      const runtimeCommand = { ...commandSpec, containerRuntime: { kind: 'docker-api' as const } };
      const ends = (cluster: ReturnType<typeof fakeApi>, name: string, exitCode = 0) =>
        cluster.status.set(name, { started: true, terminated: { exitCode, signal: null, oomKilled: false } });

      it('gets the runtime in a pod of its own behind proxies that have no model endpoint, and all of it goes with the command', async () => {
        const { cluster, backend, created, delivered } = withRuntime();
        const run = recorder();
        const container = backend.runCommand(runtimeCommand, run.events);
        await vi.waitFor(() => expect(delivered).toHaveLength(1));

        const labelled = (kind: string) => created.filter((pod) => pod.metadata!.labels!['devailoop.session'] === kind);
        const commandPod = cluster.pods.get(container.name)!;
        expect(container.name).toContain('-command-');
        expect(commandPod.metadata!.labels!['devailoop.session']).toBe('page-reading');
        expect(commandPod.spec!.initContainers!.map((c) => c.name)).toContain('runtime-bridge');
        // The command's environment is the proxy's and the runtime client's variables, and nothing of a session's.
        const env = cluster.secrets.get(container.name)!.stringData!;
        expect(env).toMatchObject({
          HTTPS_PROXY: 'http://10.1.2.3:3128',
          DOCKER_HOST: 'unix:///run/devailoop-runtime/docker.sock',
          DOCKER_CONFIG: '/run/devailoop-runtime/docker',
          BUILDX_CONFIG: '/dev/shm/devailoop-buildx',
        });
        expect(Object.keys(env).join(' ')).not.toMatch(/ANTHROPIC|TOKEN|KEY/);
        // Neither of its proxies, nor either self-test, has a model endpoint to reach or to refuse.
        for (const pod of [...created.filter((p) => p.metadata!.name!.includes('-proxy-'))])
          expect(envOf(pod).DEVAILOOP_EGRESS_MODEL).toBe('');
        for (const pod of created.filter((p) => p.metadata!.name!.includes('-probe-'))) {
          expect(envOf(pod).DEVAILOOP_EGRESS_MODEL).toBe('');
          expect(envOf(pod)).not.toHaveProperty('DEVAILOOP_EGRESS_REFUSED');
        }
        expect(labelled('container-runtime').some((pod) => pod.metadata!.name!.includes('-runtime-'))).toBe(true);
        expect(env).toMatchObject(portForwardEnv());
        expect(run.err()).not.toContain('Published ports are not reachable');

        // The token goes to the bridge on standard input, and is nowhere in the command's pod, Secret or output.
        const runtimeName = [...cluster.pods.keys()].find((name) => name.includes('-runtime-'))!;
        const token = cluster.secrets.get(runtimeName)!.stringData!.DEVAILOOP_RUNTIME_TOKEN!;
        expect(delivered[0]).toMatchObject({
          pod: container.name,
          text: `${token}\n10.9.9.9:2376\n${clientConfig('http://10.1.2.4:3128')}\nports\n`,
        });
        expect(delivered[0]!.command.join(' ')).not.toContain(token);
        expect(JSON.stringify([env, commandPod, run.err(), run.out()])).not.toContain(token);

        ends(cluster, container.name, 0);
        expect(await run.done).toMatchObject({ code: 0 });
        expect(cluster.pods.size).toBe(0);
        expect(cluster.secrets.size).toBe(0);
      });

      it('says on its stderr why published ports are not forwarded', async () => {
        const { backend, delivered } = withRuntime(undefined, {}, { portForwardOff: 'turned off by the operator' });
        const run = recorder();
        const container = backend.runCommand(runtimeCommand, run.events);
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        expect(run.err()).toContain(
          'Published ports are not reachable from the shell: turned off by the operator; run clients inside a container instead\n',
        );
        container.remove();
      });

      it('says "this command" when the runtime’s pod ends mid-command', async () => {
        const { cluster, backend, delivered } = withRuntime();
        const run = recorder();
        const container = backend.runCommand(runtimeCommand, run.events);
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        gone(
          cluster,
          [...cluster.pods.keys()].find((name) => name.includes('-runtime-'))!,
        );
        await vi.waitFor(() => expect(run.err()).toContain('for the rest of this command'), { timeout: 8000 });
        container.remove();
      });

      it('runs behind the proxy alone, with no runtime pod, when it asks for none', async () => {
        const { cluster, backend } = withProxy('{"failures":[]}\n');
        const run = recorder();
        const container = backend.runCommand(commandSpec, run.events);
        await vi.waitFor(() => expect(cluster.pods.has(container.name)).toBe(true));
        expect([...cluster.pods.keys()].some((name) => name.includes('-runtime-'))).toBe(false);
        expect(cluster.secrets.get(container.name)!.stringData).toMatchObject({ HTTPS_PROXY: 'http://10.1.2.3:3128' });
        expect(run.err()).toBe('');
        ends(cluster, container.name, 2);
        expect(await run.done).toMatchObject({ code: 2 });
        expect(cluster.pods.size).toBe(0);
        expect(cluster.secrets.size).toBe(0);
      });

      it.each([
        ['the operator has not enabled it', undefined, 'not-enabled'],
        ['is privileged', { settings: { ...runtimeSettings, mode: 'privileged' as const } }, 'not-supported'],
      ])('refuses a runtime when %s, and makes no pod', async (_why, containerRuntime, reason) => {
        const cluster = fakeApi();
        const error = vi.fn();
        backendOf(cluster, undefined, { containerRuntime }).runCommand(runtimeCommand, { ...recorder().events, error });
        await vi.waitFor(() =>
          expect(error).toHaveBeenCalledWith(expect.stringContaining('container runtime'), {
            code: 'container-runtime-unavailable',
            reason,
          }),
        );
        expect(cluster.pods.size).toBe(0);
      });

      it('refuses a runtime when the runner does not know its own image, and makes no runtime pod', async () => {
        const cluster = fakeApi();
        const backend = backendOf(cluster, undefined, { containerRuntime: { settings: runtimeSettings } });
        const refusal = await new Promise<unknown>((resolve) =>
          backend.runCommand(runtimeCommand, { ...recorder().events, error: (_message, found) => resolve(found) }),
        );
        expect(refusal).toMatchObject({ code: 'page-reading-unavailable' });
        expect(cluster.pods.size).toBe(0);
      });

      it('refuses with the check’s own message when the working directory is a link, and removes everything', async () => {
        const message = 'The working copy was not used: `/data/projects/SHOP/working-copies` is a symbolic link.';
        const { cluster, backend } = withProxy(
          '{"failures":[]}\n',
          { containerRuntime: { settings: runtimeSettings }, runtimeStartMs: 20 },
          {},
        );
        const create = cluster.api.createPod;
        cluster.api.createPod = async (pod) => {
          await create(pod);
          if (pod.metadata!.name!.includes('-runtime-'))
            cluster.status.set(pod.metadata!.name!, {
              started: false,
              init: [{ name: 'working-copy-check', restarts: 0, terminated: { exitCode: 3, message } }],
            });
        };
        const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
          backend.runCommand(runtimeCommand, {
            ...recorder().events,
            error: (text, refusal) => resolve({ message: text, refusal }),
          }),
        );
        expect(result.message).toContain(message);
        expect(result.refusal).toBeUndefined();
        await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
        expect(cluster.secrets.size).toBe(0);
      });

      it('removes every pod and Secret when it is cancelled during the set-up, and when it is cancelled running', async () => {
        const early = withRuntime();
        const first = early.backend.runCommand(runtimeCommand, recorder().events);
        first.remove();
        await vi.waitFor(() => expect(early.cluster.pods.size).toBe(0));
        expect(early.cluster.secrets.size).toBe(0);

        const { cluster, backend, delivered } = withRuntime();
        const run = recorder();
        const container = backend.runCommand(runtimeCommand, run.events);
        await vi.waitFor(() => expect(delivered).toHaveLength(1));
        container.remove();
        expect(await run.done).toMatchObject({ signal: 'SIGKILL' });
        await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
        expect(cluster.secrets.size).toBe(0);
      });
    });

    it('says so on the session’s stderr when the runtime’s pod ends mid-session', async () => {
      const { cluster, backend } = withRuntime();
      const run = recorder();
      const container = backend.runSession(runtimeSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      const runtime = [...cluster.pods.keys()].find((name) => name.includes('-runtime-'))!;
      cluster.pods.delete(runtime);
      cluster.status.delete(runtime);
      await vi.waitFor(() => expect(run.err()).toContain("The container runtime's pod ended"), { timeout: 8000 });
      container.remove();
    });

    it('refuses a runtime when the runner does not know its own image, which the gate and the bridge run from', async () => {
      const cluster = fakeApi();
      const backend = backendOf(cluster, undefined, { containerRuntime: { settings: runtimeSettings } });
      const refusal = await new Promise<unknown>((resolve) =>
        backend.runSession(runtimeSpec, { ...recorder().events, error: (_message, found) => resolve(found) }),
      );
      expect(refusal).toMatchObject({ code: 'page-reading-unavailable', reason: 'not-configured' });
      expect(cluster.pods.size).toBe(0);
    });

    it.each([
      [
        'an image that cannot be pulled',
        [{ name: 'container-runtime', restarts: 0, waiting: { reason: 'ImagePullBackOff', message: 'no such image' } }],
        'ImagePullBackOff',
      ],
      [
        'a sidecar that was restarted (a failed postStart)',
        [{ name: 'container-runtime', restarts: 1, waiting: { reason: 'CrashLoopBackOff', message: '' } }],
        'ended before it was ready',
      ],
      [
        'a step that failed',
        [{ name: 'protected-paths', restarts: 0, terminated: { exitCode: 1 } }],
        'failed (exit 1)',
      ],
      [
        'the step that writes the daemon’s sub-ids failing',
        [{ name: 'sub-ids', restarts: 0, terminated: { exitCode: 1 } }],
        "Preparing the daemon's user ids failed (exit 1)",
      ],
      [
        'the step that writes the daemon’s sub-ids not starting',
        [{ name: 'sub-ids', restarts: 0, waiting: { reason: 'CreateContainerError', message: 'no such file' } }],
        "Preparing the daemon's user ids could not start: CreateContainerError: no such file",
      ],
      [
        'a protected path that is a link, with the reason the step gave',
        [
          {
            name: 'protected-paths',
            restarts: 0,
            terminated: { exitCode: 1, message: '`.vscode` in the working copy is a symbolic link (to `../x`)\nmore' },
          },
        ],
        'Preparing the working copy for it failed: `.vscode` in the working copy is a symbolic link (to `../x`)',
      ],
      [
        'a sidecar that never gets ready',
        [{ name: 'container-runtime', restarts: 0, waiting: { reason: 'PodInitializing', message: '' } }],
        'did not become ready in time',
      ],
    ])('refuses the container runtime, and removes the pod, for %s', async (_why, init, text) => {
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        { containerRuntime: { settings: runtimeSettings }, runtimeStartMs: 20 },
        {},
      );
      const create = cluster.api.createPod;
      cluster.api.createPod = async (pod) => {
        await create(pod);
        if (
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime' &&
          pod.metadata!.name!.includes('-runtime-')
        )
          cluster.status.set(pod.metadata!.name!, { started: false, init });
      };
      const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
        backend.runSession(
          { ...pageSpec, containerRuntime: { kind: 'docker-api' } },
          { ...recorder().events, error: (message, refusal) => resolve({ message, refusal }) },
        ),
      );
      expect(result.message).toContain(text);
      expect(result.refusal).toEqual({ code: 'container-runtime-unavailable', reason: 'failed' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(cluster.secrets.size).toBe(0);
    });

    it('fails the session with the check’s own message, and does not go on without a runtime, when the working directory is a link', async () => {
      const message =
        'The working copy was not used: `/data/projects/SHOP/working-copies` is a symbolic link (to `../..`).';
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        { containerRuntime: { settings: runtimeSettings }, runtimeStartMs: 20 },
        {},
      );
      const create = cluster.api.createPod;
      cluster.api.createPod = async (pod) => {
        await create(pod);
        if (
          pod.metadata!.labels!['devailoop.session'] === 'container-runtime' &&
          pod.metadata!.name!.includes('-runtime-')
        )
          cluster.status.set(pod.metadata!.name!, {
            started: false,
            init: [
              { name: 'working-copy-check', restarts: 0, terminated: { exitCode: 3, message: `${message}\nmore` } },
              { name: 'protected-paths', restarts: 0, waiting: { reason: 'PodInitializing', message: '' } },
            ],
          });
      };
      const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
        backend.runSession(
          { ...pageSpec, containerRuntime: { kind: 'docker-api' } },
          { ...recorder().events, error: (text, refusal) => resolve({ message: text, refusal }) },
        ),
      );
      expect(result).toEqual({ message });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('fails a review with the check’s message, from the runner’s image, and a failed check without a message says so', async () => {
      for (const [terminated, expected] of [
        [
          { exitCode: 3, message: 'The working copy was not used: `/x` is a symbolic link (to `/y`).' },
          'The working copy was not used: `/x` is a symbolic link (to `/y`).',
        ],
        [{ exitCode: 1 }, 'The working copy was not used: its check failed (exit 1).'],
      ] as const) {
        const cluster = fakeApi();
        const create = cluster.api.createPod;
        let created: V1Pod | undefined;
        cluster.api.createPod = async (pod) => {
          await create(pod);
          created = pod;
          cluster.status.set(pod.metadata!.name!, {
            started: false,
            init: [{ name: 'working-copy-check', restarts: 0, terminated }],
          });
        };
        const backend = backendOf(cluster, undefined, { egressProxyImage: 'runner:1' });
        const result = await new Promise<{ message: string; refusal?: unknown }>((resolve) =>
          backend.runSession(
            { ...spec, readOnly: true },
            { ...recorder().events, error: (text, refusal) => resolve({ message: text, refusal }) },
          ),
        );
        expect(result).toEqual({ message: expected });
        expect(created?.spec?.initContainers?.[0]).toMatchObject({ name: 'working-copy-check', image: 'runner:1' });
        await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      }
    });

    it('fails a review that has no runner image to be checked by, and makes no pod', async () => {
      const cluster = fakeApi();
      const backend = backendOf(cluster);
      const result = await new Promise<string>((resolve) =>
        backend.runSession({ ...spec, readOnly: true }, { ...recorder().events, error: (text) => resolve(text) }),
      );
      expect(result).toContain('does not know its own image');
      expect(cluster.pods.size).toBe(0);
    });

    it('refuses the session, and removes its pods, when the self-test finds the network open', async () => {
      const failure = { reason: 'check-failed', detail: 'a direct connection to 1.1.1.1:443 succeeded' };
      const { cluster, backend } = withProxy(`${JSON.stringify({ failures: [failure] })}\n`);
      const errors: { message: string; refusal?: unknown }[] = [];
      const done = new Promise<void>((resolve) =>
        backend.runSession(pageSpec, {
          ...recorder().events,
          error: (message, refusal) => {
            errors.push({ message, refusal });
            resolve();
          },
        }),
      );
      await done;
      expect(errors[0]!.message).toMatch(/^Network check failed: a direct connection to 1\.1\.1\.1:443 succeeded/);
      expect(errors[0]!.refusal).toEqual({ code: 'page-reading-unavailable', reason: 'check-failed' });
      expect(cluster.pods.size).toBe(0);
      expect(cluster.attached.size).toBe(0);
    });

    it('refuses as not configured without an image to run the proxy in', async () => {
      const cluster = fakeApi();
      const refusal = await new Promise<unknown>((resolve) =>
        backendOf(cluster).runSession(pageSpec, { ...recorder().events, error: (_message, found) => resolve(found) }),
      );
      expect(refusal).toEqual({ code: 'page-reading-unavailable', reason: 'not-configured' });
      expect(cluster.pods.size).toBe(0);
    });

    it('refuses as busy over its limit of sessions', async () => {
      const { cluster, backend } = withProxy('{"failures":[]}\n', { pageReadingSessions: 1 });
      const first = backend.runSession(pageSpec, recorder().events);
      await vi.waitFor(() => expect(cluster.attached.has(first.name)).toBe(true));
      const refusal = await new Promise<unknown>((resolve) =>
        backend.runSession(pageSpec, { ...recorder().events, error: (_message, found) => resolve(found) }),
      );
      expect(refusal).toEqual({ code: 'page-reading-unavailable', reason: 'busy' });
      first.remove();
    });

    it('says that the proxy pod was killed for running out of memory, when the kubelet says so', async () => {
      const { cluster, backend } = withProxy('{"failures":[]}\n');
      const run = recorder();
      const container = backend.runSession(pageSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      const proxy = proxyOf(cluster);
      cluster.status.set(proxy, { started: true, terminated: { exitCode: 137, signal: null, oomKilled: true } });
      cluster.pods.delete(proxy);
      await run.done;
      expect(run.err()).toMatch(/egress proxy was killed: it ran out of memory \(its limit is 512 MiB\)/);
    });

    it('keeps the session when the proxy log stream ends while the proxy pod still runs, and ends it with the pod', async () => {
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        {},
        {
          proxyLog: async (out, pod, call) => {
            out.write(Buffer.from(listening));
            // The first stream breaks; the next ones last until the pod is gone.
            if (call > 0) await vi.waitFor(() => expect(cluster.pods.has(pod)).toBe(false), { timeout: 5000 });
          },
        },
      );
      const run = recorder();
      const container = backend.runSession(pageSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(run.err()).toBe('');
      expect(cluster.pods.has(container.name)).toBe(true);

      gone(cluster, proxyOf(cluster));
      const result = await run.done;
      expect(result).toMatchObject({ signal: 'SIGKILL', pageReadingLost: true });
      expect(run.err()).toMatch(/egress proxy ended/);
      expect(cluster.pods.size).toBe(0);
    });

    it('stops a session whose proxy pod ends mid-session, as lost page reading, and removes every pod', async () => {
      const { cluster, backend } = withProxy('{"failures":[]}\n');
      const run = recorder();
      const container = backend.runSession(pageSpec, run.events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      cluster.status.set(proxyOf(cluster), {
        started: true,
        terminated: { exitCode: 1, signal: null, oomKilled: false },
      });
      cluster.pods.delete(proxyOf(cluster));
      expect(await run.done).toMatchObject({ pageReadingLost: true });
      expect(cluster.pods.size).toBe(0);
      expect(cluster.secrets.size).toBe(0);
    });

    it('refuses the session when the proxy ends during the self-test', async () => {
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        {},
        {
          probeLog: async () => {
            gone(cluster, proxyOf(cluster));
            await new Promise((resolve) => setTimeout(resolve, 50));
          },
        },
      );
      const found = await refusalOf(backend);
      expect(found.message).toMatch(/the egress proxy ended during the self-test/);
      expect(found.refusal).toEqual({ code: 'page-reading-unavailable', reason: 'check-failed' });
      expect(cluster.attached.size).toBe(0);
      expect(cluster.pods.size).toBe(0);
    });

    it('ends a session cancelled during the set-up as killed, removes its pods and frees its slot', async () => {
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        { pageReadingSessions: 1, probeLimitMs: 150 },
        { probeEnds: false },
      );
      const run = recorder();
      const container = backend.runSession(pageSpec, run.events);
      await vi.waitFor(() => expect([...cluster.pods.keys()].some((name) => name.includes('-probe-'))).toBe(true));
      container.remove();
      expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
      expect(cluster.pods.size).toBe(0);
      expect(cluster.attached.size).toBe(0);
      // Its slot is free again: the next session is not refused as busy.
      // (Its self-test is held too, so it is refused for that, not as busy.)
      expect((await refusalOf(backend)).refusal).toMatchObject({ reason: 'check-failed' });
    });

    it("gives the self-test pod the session pod's labels, so the same policy applies to it", async () => {
      const { cluster, backend, created } = withProxy('{"failures":[]}\n');
      const container = backend.runSession(pageSpec, recorder().events);
      await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
      const probe = created.find((pod) => pod.metadata!.name!.includes('-probe-'))!;
      const session = cluster.pods.get(container.name)!;
      expect(probe.metadata!.labels).toEqual(session.metadata!.labels);
      expect(probe.metadata!.labels).toMatchObject({ 'devailoop.session': 'page-reading' });
      container.remove();
    });

    it('refuses the session when the self-test takes too long', async () => {
      const { cluster, backend } = withProxy('{"failures":[]}\n', { probeLimitMs: 30 }, { probeEnds: false });
      const found = await refusalOf(backend);
      expect(found.message).toMatch(/^Network check failed: the self-test did not run \(it took longer/);
      expect(found.refusal).toEqual({ code: 'page-reading-unavailable', reason: 'check-failed' });
      expect(cluster.pods.size).toBe(0);
    });

    it('refuses at once as not configured, with its message, when the proxy ends before it listens', async () => {
      const { cluster, backend } = withProxy(
        '{"failures":[]}\n',
        {},
        {
          proxyLog: async (out, pod) => {
            out.write(Buffer.from('{"event":"error","message":"no IPv4 address"}\n'));
            cluster.status.set(pod, {
              started: true,
              terminated: { exitCode: 1, signal: null, oomKilled: false },
            });
          },
        },
      );
      const started = Date.now();
      const found = await refusalOf(backend);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(found.refusal).toEqual({ code: 'page-reading-unavailable', reason: 'not-configured' });
      expect(found.message).toMatch(/the egress proxy did not start.*no IPv4 address/);
      expect(cluster.pods.size).toBe(0);
    });
  });
});
