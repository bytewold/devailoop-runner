import type { V1Pod } from '@kubernetes/client-node';
import { type AddressInfo, createServer } from 'node:net';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindInstanceInContainer, helloInContainer, runCommandInContainer } from '../src/client';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { KubeApi } from '../src/kubernetes/api';
import { createKubernetesRunner, kubernetesContainerRuntime } from '../src/kubernetes/start';

const env = {
  DEVAILOOP_NAMESPACE: 'w',
  DEVAILOOP_DATA_CLAIM: 'worker-data',
  DEVAILOOP_REGISTRY: 'registry.example.com',
  DEVAILOOP_REGISTRY_USERNAME: 'pusher',
  DEVAILOOP_REGISTRY_PASSWORD: 'secret',
  DEVAILOOP_BUILDKIT_ADDRESS: 'tcp://buildkitd:1234',
};

/** A fake API: every call does nothing and finds nothing, except the dry run, which answers as given. */
function fakeApi(dryRun: Awaited<ReturnType<KubeApi['dryRunCreatePod']>>) {
  const calls: string[] = [];
  const dryRunCreatePod = vi.fn(async () => dryRun);
  const api = new Proxy(
    {},
    {
      get: (_target, name: string) => {
        if (name === 'dryRunCreatePod') return dryRunCreatePod;
        return async () => {
          calls.push(name);
          return name.startsWith('list') ? [] : undefined;
        };
      },
    },
  ) as unknown as KubeApi;
  return { api, calls, dryRunCreatePod };
}

const start = (change: Record<string, string>, fake: ReturnType<typeof fakeApi>) =>
  createKubernetesRunner({ ...env, ...change }, DEFAULT_CONTAINER_SETTINGS, () => fake.api);

describe('starting the Kubernetes runner under the admission policy', () => {
  // Removing leftover images asks the registry; it answers that it holds nothing.
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the probe’s problem before it removes anything', async () => {
    const fake = fakeApi({ accepted: true });
    const found = await start({ DEVAILOOP_ADMISSION_POLICY: 'w-runner-w' }, fake);
    expect(found).toMatchObject({ problem: expect.stringMatching(/^the admission policy w-runner-w is not in force/) });
    expect(fake.calls).toEqual([]);
  });

  it('starts when the policy refuses the probe and admits the pod the runner makes', async () => {
    const fake = fakeApi({ accepted: true });
    fake.dryRunCreatePod.mockResolvedValueOnce({
      accepted: false,
      message: "ValidatingAdmissionPolicy 'w-runner-w' denied request: x",
    });
    const found = await start({ DEVAILOOP_ADMISSION_POLICY: 'w-runner-w' }, fake);
    expect(found).toHaveProperty('server');
    expect(fake.dryRunCreatePod).toHaveBeenCalledTimes(2);
    expect(fake.calls).toContain('listPods');
  });

  it('skips the probe when the policy is off', async () => {
    const fake = fakeApi({ accepted: true });
    const found = await start({ DEVAILOOP_ADMISSION_POLICY: 'off' }, fake);
    expect(found).toHaveProperty('server');
    expect(fake.dryRunCreatePod).not.toHaveBeenCalled();
  });

  it('does not probe outside the chart, where no policy is named', async () => {
    const fake = fakeApi({ accepted: true });
    expect(await start({}, fake)).toHaveProperty('server');
    expect(fake.dryRunCreatePod).not.toHaveBeenCalled();
  });
});

describe('starting the Kubernetes runner with the network check', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A fake API whose probe pod ends at once and writes `output` to its log. */
  function probingApi(first: string) {
    const state = { output: first };
    const created: V1Pod[] = [];
    const dryRun = vi.fn(async (_pod: V1Pod) => ({ accepted: true as const }));
    const ended = { started: true, terminated: { exitCode: 0, signal: null, oomKilled: false } };
    const api = new Proxy(
      {},
      {
        get: (_target, name: string) => {
          if (name === 'createPod') return async (pod: V1Pod) => void created.push(pod);
          if (name === 'dryRunCreatePod') return dryRun;
          if (name === 'podStatus') return async () => ended;
          if (name === 'logs') return async (_pod: string, out: Writable) => void out.write(Buffer.from(state.output));
          return async () => (name.startsWith('list') ? [] : undefined);
        },
      },
    ) as unknown as KubeApi;
    return { api, created, state, dryRun };
  }
  const networkEnv = {
    DEVAILOOP_NETWORK_POLICY: 'on',
    DEVAILOOP_RUNNER_SERVICE: 'w-runner:7070',
    DEVAILOOP_RUNNER_IMAGE: 'runner:1',
    KUBERNETES_SERVICE_HOST: '10.96.0.1',
    KUBERNETES_SERVICE_PORT: '443',
    DEVAILOOP_POD_IP: '10.1.2.3',
  };
  const verify = async (found: Awaited<ReturnType<typeof createKubernetesRunner>>) =>
    'verifyNetwork' in found ? found.verifyNetwork() : (found as { problem: string }).problem;
  const startWith = (fake: { api: KubeApi }, change: Record<string, string> = {}) =>
    createKubernetesRunner({ ...env, ...networkEnv, ...change }, DEFAULT_CONTAINER_SETTINGS, () => fake.api);

  it('refuses to start, naming what a pod with a session’s labels reached', async () => {
    const fake = probingApi(
      '{"failures":[{"check":"direct connection","reason":"check-failed","detail":"reached w-runner:7070"}]}\n',
    );
    const found = await startWith(fake);
    // Nothing is tried before the server listens.
    expect(fake.created).toEqual([]);
    expect(await verify(found)).toMatch(/network policy is not enforced.*connected to w-runner:7070/);
    const pod = fake.created[0]!;
    expect(pod.metadata!.labels).toMatchObject({ 'devailoop.session': '1' });
    // Waited for as a session's pod waits: on the addresses that no ingress policy closes.
    expect(pod.spec!.initContainers).toMatchObject([
      { name: 'network-wait', env: [{ value: '10.96.0.1:443,169.254.169.254:80' }] },
    ]);
    expect(pod.spec!.containers[0]!.env).toContainEqual({
      name: 'DEVAILOOP_EGRESS_FORBIDDEN',
      value: 'w-runner:7070,buildkitd:1234,10.96.0.1:443,10.1.2.3:7070,169.254.169.254:80',
    });
  });

  it('makes pods that wait for nothing when the network policy is off', async () => {
    const fake = probingApi('{"failures":[]}\n');
    const found = await startWith(fake, { DEVAILOOP_NETWORK_POLICY: 'off', DEVAILOOP_ADMISSION_POLICY: 'w-runner-w' });
    expect(found).toHaveProperty('problem');
    expect(fake.dryRun.mock.calls[0]![0].spec!.initContainers).toBeUndefined();
  });

  it('starts when nothing is reached', async () => {
    const found = await startWith(probingApi('{"failures":[]}\n'));
    expect(found).toHaveProperty('server');
    expect(await verify(found)).toBeNull();
  });

  it('says so when the probe could not run', async () => {
    const found = await startWith(probingApi('garbage\n'));
    expect(await verify(found)).toMatch(/could not be checked/);
  });

  it('does not probe when the network policy is off', async () => {
    const fake = probingApi('{"failures":[{"detail":"reached x:1"}]}\n');
    const found = await startWith(fake, { DEVAILOOP_NETWORK_POLICY: 'off' });
    expect(found).toHaveProperty('server');
    expect(fake.created).toEqual([]);
  });

  it('checks again later and says when sessions can reach the runner', async () => {
    const fake = probingApi('{"failures":[]}\n');
    const lost = vi.fn();
    const found = await createKubernetesRunner(
      { ...env, ...networkEnv },
      DEFAULT_CONTAINER_SETTINGS,
      () => fake.api,
      undefined,
      { everyMs: 20, lost },
    );
    expect(await verify(found)).toBeNull();
    fake.state.output = '{"failures":[{"detail":"reached 169.254.169.254:80"}]}\n';
    await vi.waitFor(() => expect(lost).toHaveBeenCalledWith(expect.stringContaining('169.254.169.254:80')));
  });

  it('goes on, with a warning, when a later check merely could not run', async () => {
    const fake = probingApi('{"failures":[]}\n');
    const lost = vi.fn();
    const found = await createKubernetesRunner(
      { ...env, ...networkEnv },
      DEFAULT_CONTAINER_SETTINGS,
      () => fake.api,
      undefined,
      { everyMs: 10, lost },
    );
    expect(await verify(found)).toBeNull();
    const before = fake.created.length;
    fake.state.output = 'garbage\n';
    await vi.waitFor(() => expect(fake.created.length).toBeGreaterThan(before + 2));
    expect(lost).not.toHaveBeenCalled();
  });
});

describe('a container runtime on the Kubernetes runner', () => {
  const image = `docker:27.5-dind-rootless@sha256:${'a'.repeat(64)}`;
  const runtimeEnv = {
    DEVAILOOP_RUNNER_IMAGE: 'runner:1',
    DEVAILOOP_CONTAINER_RUNTIME_IMAGE: image,
    DEVAILOOP_NETWORK_POLICY: 'on',
  };
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const modeOf = async (change: Record<string, string>) => {
    const found = await start(change, fakeApi({ accepted: true }));
    if (!('server' in found)) throw new Error(found.problem);
    await new Promise<void>((resolve) => found.server.listen(0, '127.0.0.1', resolve));
    try {
      const hello = await helloInContainer(`127.0.0.1:${(found.server.address() as AddressInfo).port}`);
      return 'containerRuntimeMode' in hello ? hello.containerRuntimeMode : undefined;
    } finally {
      found.server.close();
    }
  };

  it('is offered, rootless, where the chart turned it on', async () => {
    expect(await modeOf(runtimeEnv)).toBe('rootless');
    expect(await modeOf({ DEVAILOOP_RUNNER_IMAGE: 'runner:1' })).toBe('none');
  });

  it('forwards published ports only where the chart says so', () => {
    const off = (value?: string) => {
      const found = kubernetesContainerRuntime(
        { ...runtimeEnv, ...(value === undefined ? {} : { DEVAILOOP_CONTAINER_RUNTIME_PORTS: value }) },
        'on',
      );
      if (!('settings' in found)) throw new Error(found.off);
      return found.settings.portForwardOff;
    };
    expect(off('on')).toBeUndefined();
    expect(off('off')).toContain('runner.containerRuntime.publishedPorts');
    // A chart older than the runner sets nothing: its policy would refuse the pod that reserves the ports.
    expect(off()).toContain('update the chart');
  });

  it('takes its settings from the chart’s variables', () => {
    expect(
      kubernetesContainerRuntime(
        {
          ...runtimeEnv,
          DEVAILOOP_CONTAINER_RUNTIME_MEMORY: '6g',
          DEVAILOOP_CONTAINER_RUNTIME_SECCOMP: 'unconfined',
        },
        'on',
      ),
    ).toMatchObject({ settings: { image, memory: '6g', mode: 'rootless', unconfined: true } });
  });

  it('is off without the chart’s value, an image by digest, or NetworkPolicies', () => {
    const off = (change: Record<string, string>, policy: 'on' | 'off' | 'unset' = 'on') => {
      const found = kubernetesContainerRuntime({ ...runtimeEnv, ...change }, policy === 'unset' ? undefined : policy);
      return 'off' in found ? found.off : null;
    };
    expect(off({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: '' })).toContain('runner.containerRuntime.enabled');
    expect(off({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'docker:dind-rootless' })).toContain('by digest');
    expect(off({}, 'off')).toContain('NetworkPolicies');
    expect(off({}, 'unset')).toContain('NetworkPolicies');
  });

  it.each(['500m', '1500m', '0', 'two'])('is off with a CPU limit of %s, which would otherwise be no limit', (cpus) => {
    expect(kubernetesContainerRuntime({ ...runtimeEnv, DEVAILOOP_CONTAINER_RUNTIME_CPUS: cpus }, 'on')).toEqual({
      off: expect.stringContaining(`must be a number of CPUs above 0, such as 2 or 1.5, not "${cpus}"`),
    });
  });

  it('takes a CPU limit given as a number', () => {
    expect(kubernetesContainerRuntime({ ...runtimeEnv, DEVAILOOP_CONTAINER_RUNTIME_CPUS: '1.5' }, 'on')).toMatchObject({
      settings: { cpus: '1.5' },
    });
  });

  it('is refused at once, with no pod made, while it is off', async () => {
    const fake = fakeApi({ accepted: true });
    const found = await start({ DEVAILOOP_RUNNER_IMAGE: 'runner:1' }, fake);
    if (!('server' in found)) throw new Error(found.problem);
    await new Promise<void>((resolve) => found.server.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(found.server.address() as AddressInfo).port}`;
    try {
      await bindInstanceInContainer(address, 'instance-1');
      const result = await runCommandInContainer(
        address,
        {
          project: 'APP',
          cwd: '/data/projects/APP/working-copies/APP-1',
          script: 'docker version',
          allowedDomains: [],
          denyRead: [],
          timeoutMs: 5_000,
          pageReading: { sites: ['example.com'] },
          containerRuntime: { kind: 'docker-api' },
        },
        () => {},
      );
      expect(result).toEqual({
        kind: 'failed',
        code: 'container-runtime-unavailable',
        reason: expect.stringContaining('it is not turned on for this Kubernetes worker'),
      });
      expect(fake.calls).not.toContain('createPod');
      expect(fake.calls).not.toContain('createSecret');
    } finally {
      found.server.close();
    }
  });
});

describe('starting the Kubernetes runner when the registry cannot be used', () => {
  const warnings: string[] = [];
  beforeEach(() => {
    warnings.length = 0;
    vi.spyOn(console, 'warn').mockImplementation((line: string) => void warnings.push(line));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The warnings about the clean-up of the registry; the start logs others, about settings these tests leave unset. */
  const registryWarnings = () => warnings.filter((line) => line.includes('leftover build images'));
  const notFound = () =>
    new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND registry.example.com') });

  it('starts, with one warning that names the registry and the cause, when its name is not found', async () => {
    vi.stubGlobal('fetch', async () => Promise.reject(notFound()));
    expect(await start({}, fakeApi({ accepted: true }))).toHaveProperty('server');
    expect(registryWarnings()).toEqual([
      expect.stringMatching(/registry\.example\.com: getaddrinfo ENOTFOUND registry\.example\.com\./),
    ]);
  });

  it('starts when the connection to the registry is refused', async () => {
    // A port that was free a moment ago: nothing listens on it.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const registry = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    await new Promise((resolve) => server.close(resolve));
    const found = await start(
      { DEVAILOOP_REGISTRY: registry, DEVAILOOP_REGISTRY_INSECURE: 'true' },
      fakeApi({ accepted: true }),
    );
    expect(found).toHaveProperty('server');
    expect(registryWarnings()).toEqual([expect.stringContaining(`${registry}: connect ECONNREFUSED`)]);
  });

  it.each([
    ['its repositories', '/_catalog'],
    ['the tags of a repository', '/tags/list'],
    ['a manifest', '/manifests/'],
  ])('starts when the registry answers 500 for %s, and logs no login or token', async (_what, broken) => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://auth.example.com/')) return Response.json({ token: 'the-token' });
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.authorization !== 'Bearer the-token')
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="https://auth.example.com/token"' },
        });
      if (url.includes(broken)) return new Response('', { status: 500 });
      if (url.includes('/_catalog')) return Response.json({ repositories: ['devailoop-env-3'] });
      return Response.json({ tags: ['candidate-1'] });
    });
    expect(await start({}, fakeApi({ accepted: true }))).toHaveProperty('server');
    expect(registryWarnings()).toEqual([expect.stringMatching(/registry\.example\.com: the registry answered 500 /)]);
    for (const secret of ['pusher', 'secret', 'the-token', Buffer.from('pusher:secret').toString('base64')])
      expect(warnings.join('\n')).not.toContain(secret);
  });

  it('does not repeat an answer it cannot read, which may hold a token', async () => {
    vi.stubGlobal('fetch', async () => new Response('the-token is not JSON'));
    expect(await start({}, fakeApi({ accepted: true }))).toHaveProperty('server');
    expect(registryWarnings()).toEqual([expect.stringContaining('registry.example.com: ')]);
    expect(warnings.join('\n')).not.toContain('the-token');
  });

  it('starts after 30 seconds when the registry never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error)),
        ),
    );
    vi.stubGlobal('fetch', asked);
    let found: Awaited<ReturnType<typeof start>> | undefined;
    void start({}, fakeApi({ accepted: true })).then((done) => void (found = done));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(asked).toHaveBeenCalled();
    expect(found).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(found).toHaveProperty('server');
    expect(registryWarnings()).toEqual([
      expect.stringContaining('registry.example.com: it did not answer within 30 seconds.'),
    ]);
  });

  it.each(['listPods', 'deletePod', 'deleteSecret'] as const)(
    'does not start, and says why, when %s of an earlier session is refused',
    async (call) => {
      const refusal = Object.assign(new Error('HTTP-Code: 403\nMessage: Unknown API Status Code!\nHeaders: {}'), {
        code: 403,
        body: JSON.stringify({ message: 'pods is forbidden: the runner may not do that' }),
      });
      const api = new Proxy(
        {},
        {
          get: (_target, name: string) => async () => {
            if (name === call) throw refusal;
            return name === 'listPods' ? [{ name: 'devailoop-session-1', images: [] }] : undefined;
          },
        },
      ) as unknown as KubeApi;
      expect(await createKubernetesRunner(env, DEFAULT_CONTAINER_SETTINGS, () => api)).toEqual({
        problem:
          'the pods and Secrets of earlier sessions could not be removed: the Kubernetes API answered 403: pods is forbidden: the runner may not do that',
      });
    },
  );
});
