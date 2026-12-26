import type { V1Pod } from '@kubernetes/client-node';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { KubeApi } from '../src/kubernetes/api';
import { createKubernetesRunner } from '../src/kubernetes/start';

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

  it('starts when the policy refuses the probe', async () => {
    const fake = fakeApi({ accepted: false, message: "ValidatingAdmissionPolicy 'w-runner-w' denied request: x" });
    const found = await start({ DEVAILOOP_ADMISSION_POLICY: 'w-runner-w' }, fake);
    expect(found).toHaveProperty('server');
    expect(fake.dryRunCreatePod).toHaveBeenCalledTimes(1);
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
    const ended = { started: true, terminated: { exitCode: 0, signal: null, oomKilled: false } };
    const api = new Proxy(
      {},
      {
        get: (_target, name: string) => {
          if (name === 'createPod') return async (pod: V1Pod) => void created.push(pod);
          if (name === 'podStatus') return async () => ended;
          if (name === 'logs') return async (_pod: string, out: Writable) => void out.write(Buffer.from(state.output));
          return async () => (name.startsWith('list') ? [] : undefined);
        },
      },
    ) as unknown as KubeApi;
    return { api, created, state };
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
    expect(pod.spec!.containers[0]!.env).toContainEqual({
      name: 'DEVAILOOP_EGRESS_FORBIDDEN',
      value: 'w-runner:7070,buildkitd:1234,10.96.0.1:443,10.1.2.3:7070,169.254.169.254:80',
    });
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
