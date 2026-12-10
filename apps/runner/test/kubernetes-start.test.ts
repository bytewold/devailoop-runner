import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { KubeApi } from '../src/kubernetes/api';
import { createKubernetesRunner } from '../src/kubernetes/start';

const env = {
  DEVAILOOP_NAMESPACE: 'w',
  DEVAILOOP_DATA_CLAIM: 'worker-data',
  DEVAILOOP_REGISTRY: 'registry.example.com',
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
