import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import { kubernetesConfig } from '../src/kubernetes/config';

const env = {
  DEVAILOOP_NAMESPACE: 'devailoop',
  DEVAILOOP_DATA_CLAIM: 'worker-data',
  DEVAILOOP_REGISTRY: 'registry.example.com',
  DEVAILOOP_REGISTRY_USERNAME: 'pusher',
  DEVAILOOP_REGISTRY_PASSWORD: 'secret',
  DEVAILOOP_BUILDKIT_ADDRESS: 'tcp://devailoop-buildkitd:1234',
};

describe('the Kubernetes backend’s settings', () => {
  it('are read from the environment, with the defaults', () => {
    expect(kubernetesConfig(env, DEFAULT_CONTAINER_SETTINGS)).toMatchObject({
      config: {
        pods: { namespace: 'devailoop', dataClaim: 'worker-data', seccompProfile: 'devailoop/agent.json' },
        registry: { host: 'registry.example.com', path: '', insecure: false },
        buildkitAddress: 'tcp://devailoop-buildkitd:1234',
      },
    });
  });

  it('read where the record of built images is kept', () => {
    expect(
      kubernetesConfig({ ...env, DEVAILOOP_IMAGE_RECORD: '/state/images.json' }, DEFAULT_CONTAINER_SETTINGS),
    ).toMatchObject({ config: { imageRecord: '/state/images.json' } });
  });

  it('read the network policy switch and the runner Service, and refuse others', () => {
    expect(
      kubernetesConfig(
        { ...env, DEVAILOOP_NETWORK_POLICY: 'OFF', DEVAILOOP_RUNNER_SERVICE: 'w-runner:7070' },
        DEFAULT_CONTAINER_SETTINGS,
      ),
    ).toMatchObject({ config: { networkPolicy: 'off', runnerService: 'w-runner:7070' } });
    expect(kubernetesConfig({ ...env, DEVAILOOP_NETWORK_POLICY: 'maybe' }, DEFAULT_CONTAINER_SETTINGS)).toMatchObject({
      problem: expect.stringContaining('on or off'),
    });
  });

  it('have pods wait for their NetworkPolicy only where it is on, on the API and the metadata service', () => {
    const cluster = {
      DEVAILOOP_NETWORK_POLICY: 'on',
      DEVAILOOP_RUNNER_IMAGE: 'runner:1',
      KUBERNETES_SERVICE_HOST: 'fd00:10:96::1',
      DEVAILOOP_RUNNER_SERVICE: 'w-runner:7070',
    };
    const wait = (change: Record<string, string>) => {
      const found = kubernetesConfig({ ...env, ...cluster, ...change }, DEFAULT_CONTAINER_SETTINGS);
      return 'config' in found ? found.config.pods.networkWait : found;
    };
    expect(wait({})).toEqual({ image: 'runner:1', targets: ['[fd00:10:96::1]:443', '169.254.169.254:80'] });
    expect(wait({ DEVAILOOP_EGRESS_PROXY_IMAGE: 'mirror/runner:1' })).toMatchObject({ image: 'mirror/runner:1' });
    expect(wait({ DEVAILOOP_NETWORK_POLICY: 'off' })).toBeUndefined();
    expect(wait({ DEVAILOOP_NETWORK_POLICY: '' })).toBeUndefined();
  });

  it('take the namespace from the pod’s own when not given', () => {
    const { DEVAILOOP_NAMESPACE: _unused, ...rest } = env;
    expect(kubernetesConfig(rest, DEFAULT_CONTAINER_SETTINGS, () => 'in-pod')).toMatchObject({
      config: { pods: { namespace: 'in-pod' } },
    });
  });

  it('say which variable is missing or wrong', () => {
    const problem = (change: Record<string, string | undefined>) => {
      const found = kubernetesConfig({ ...env, ...change }, DEFAULT_CONTAINER_SETTINGS, () => undefined);
      return 'problem' in found ? found.problem : null;
    };
    expect(problem({ DEVAILOOP_NAMESPACE: undefined })).toMatch(/DEVAILOOP_NAMESPACE is not set/);
    expect(problem({ DEVAILOOP_DATA_CLAIM: undefined })).toMatch(/DEVAILOOP_DATA_CLAIM is not set/);
    expect(problem({ DEVAILOOP_DATA_CLAIM: 'Bad Name' })).toMatch(/name of a Kubernetes object/);
    expect(problem({ DEVAILOOP_REGISTRY: 'https://x' })).toMatch(/DEVAILOOP_REGISTRY is "https:\/\/x"/);
    expect(problem({ DEVAILOOP_BUILDKIT_ADDRESS: undefined })).toMatch(/DEVAILOOP_BUILDKIT_ADDRESS is not set/);
    expect(problem({ DEVAILOOP_REGISTRY_PASSWORD: undefined })).toMatch(/together/);
    const anonymous = { DEVAILOOP_REGISTRY_USERNAME: undefined, DEVAILOOP_REGISTRY_PASSWORD: undefined };
    expect(problem(anonymous)).toMatch(/push anonymously/);
    expect(problem({ ...anonymous, DEVAILOOP_REGISTRY_ALLOW_ANONYMOUS: 'true' })).toBeNull();
    expect(problem({ DEVAILOOP_PULL_SECRET: 'Bad' })).toMatch(/DEVAILOOP_PULL_SECRET/);
  });

  it('read the session ServiceAccount, the runner pod and the admission policy', () => {
    expect(
      kubernetesConfig(
        {
          ...env,
          DEVAILOOP_SESSION_SERVICE_ACCOUNT: 'w-session',
          DEVAILOOP_POD_NAME: 'w-runner-abc',
          DEVAILOOP_POD_UID: 'uid-1',
          DEVAILOOP_ADMISSION_POLICY: 'w-runner-ns',
        },
        DEFAULT_CONTAINER_SETTINGS,
      ),
    ).toMatchObject({
      config: {
        pods: { sessionAccount: 'w-session', ownerPod: { name: 'w-runner-abc', uid: 'uid-1' } },
        admissionPolicy: 'w-runner-ns',
      },
    });
    expect(kubernetesConfig({ ...env, DEVAILOOP_ADMISSION_POLICY: 'off' }, DEFAULT_CONTAINER_SETTINGS)).toMatchObject({
      config: { admissionPolicy: 'off' },
    });
  });

  it('refuse a wrong session ServiceAccount, a half-set runner pod and a wrong policy name', () => {
    const problem = (change: Record<string, string>) => {
      const found = kubernetesConfig({ ...env, ...change }, DEFAULT_CONTAINER_SETTINGS, () => undefined);
      return 'problem' in found ? found.problem : null;
    };
    expect(problem({ DEVAILOOP_SESSION_SERVICE_ACCOUNT: 'Bad Name' })).toMatch(/DEVAILOOP_SESSION_SERVICE_ACCOUNT/);
    expect(problem({ DEVAILOOP_POD_NAME: 'p' })).toMatch(/DEVAILOOP_POD_NAME and DEVAILOOP_POD_UID/);
    expect(problem({ DEVAILOOP_POD_UID: 'u' })).toMatch(/set together/);
    expect(problem({ DEVAILOOP_ADMISSION_POLICY: 'Bad Name' })).toMatch(/DEVAILOOP_ADMISSION_POLICY/);
  });
});
