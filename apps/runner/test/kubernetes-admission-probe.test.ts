import { describe, expect, it, vi } from 'vitest';
import type { V1Pod } from '@kubernetes/client-node';
import { admissionPolicyProblem } from '../src/kubernetes/admission-probe';
import type { KubeApi } from '../src/kubernetes/api';
import type { PodSettings } from '../src/kubernetes/pod-spec';

const settings = {
  namespace: 'w',
  owner: 'worker-data',
  dataClaim: 'worker-data',
  sessionAccount: 'w-session',
  limits: { memory: '1g', cpuShares: 1024, seccomp: 'runtime-default', apparmor: 'unconfined' },
} as unknown as PodSettings;

const apiAnswering = (answer: Awaited<ReturnType<KubeApi['dryRunCreatePod']>> | Error) => {
  const dryRunCreatePod = vi.fn(async (_pod: V1Pod) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { api: { dryRunCreatePod } as unknown as KubeApi, dryRunCreatePod };
};

const policy = 'w-runner-w';
const denial = `ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: a pod mounts only a subPath`;

describe('the start-time probe of the admission policy', () => {
  it('passes when the refusal names the policy, and sends a pod that mounts the claim whole', async () => {
    const { api, dryRunCreatePod } = apiAnswering({ accepted: false, message: denial });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toBeNull();
    const pod = dryRunCreatePod.mock.calls[0]![0];
    expect(pod.metadata!.name).toMatch(/^devailoop-check-[0-9a-f]{12}$/);
    expect(pod.spec!.serviceAccountName).toBe('w-session');
    expect(pod.spec!.containers[0]!.volumeMounts![0]).not.toHaveProperty('subPath');
  });

  it('fails when the pod is accepted', async () => {
    const { api } = apiAnswering({ accepted: true });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toMatch(
      /^the admission policy w-runner-w is not in force: the API server accepted.*runner\.admissionPolicy\.enabled: false/,
    );
  });

  it('fails when something else refused it', async () => {
    const { api } = apiAnswering({ accepted: false, message: 'admission webhook "kyverno" denied the request' });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toMatch(/refused by something else \(.*kyverno/);
  });

  it('fails, with the reason, when the API cannot be asked', async () => {
    const { api } = apiAnswering(new Error('connect ECONNREFUSED'));
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toMatch(
      /could not be checked: connect ECONNREFUSED/,
    );
  });
});
