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

type Answer = Awaited<ReturnType<KubeApi['dryRunCreatePod']>>;

/** Answers the probe (the first dry run) as given, and the pod as the runner makes it (the second) with `own`. */
const apiAnswering = (answer: Answer | Error, own: Answer = { accepted: true }) => {
  const dryRunCreatePod = vi
    .fn(async (_pod: V1Pod) => own)
    .mockImplementationOnce(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
  return { api: { dryRunCreatePod } as unknown as KubeApi, dryRunCreatePod };
};

const policy = 'w-runner-w';
const deniedWith = (why: string) =>
  `pods "p" is forbidden: ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${why}`;
const denial = deniedWith('a pod mounts only a subPath');
/** As Kubernetes 1.36 answered when the policy read a key the request did not have. */
const evaluationError = deniedWith(
  `expression 'variables.containers.all(c, true)' resulted in error: composited variable "containers" fails to evaluate: no such key: subResource`,
);

describe('the start-time probe of the admission policy', () => {
  it('passes when a rule of the policy refuses the pod that mounts the claim whole, and not the same pod without it', async () => {
    const { api, dryRunCreatePod } = apiAnswering({ accepted: false, message: denial });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toBeNull();
    const pod = dryRunCreatePod.mock.calls[0]![0];
    expect(pod.metadata!.name).toMatch(/^devailoop-check-[0-9a-f]{12}$/);
    expect(pod.spec!.serviceAccountName).toBe('w-session');
    expect(pod.spec!.containers[0]!.volumeMounts![0]).not.toHaveProperty('subPath');
    const own = dryRunCreatePod.mock.calls[1]![0];
    expect(own.metadata!.name).toBe(pod.metadata!.name);
    expect(own.spec!.containers[0]!.volumeMounts).toBeUndefined();
  });

  it.each([
    ['an expression that fails', evaluationError],
    ['an expression that does not compile', deniedWith('compilation error: compilation failed: undeclared reference')],
    ['a binding that cannot be configured', deniedWith('failed to configure binding: no such params')],
    ['no cost budget left', deniedWith('validation failed due to running out of cost budget')],
  ])('does not take %s for a refusal, and says so', async (_what, message) => {
    const { api } = apiAnswering({ accepted: false, message });
    const problem = await admissionPolicyProblem(api, settings, policy, 'img');
    expect(problem).toContain('the admission policy w-runner-w does not work: it could not be evaluated');
    expect(problem).toContain(message);
  });

  it('finds an evaluation error that the expected refusal hid', async () => {
    const { api } = apiAnswering({ accepted: false, message: denial }, { accepted: false, message: evaluationError });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toMatch(/could not be evaluated.*subResource/);
  });

  it('fails when the policy refuses a pod as the runner makes it', async () => {
    const own = deniedWith('a session pod runs as the session ServiceAccount');
    const { api } = apiAnswering({ accepted: false, message: denial }, { accepted: false, message: own });
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toMatch(
      /refuses a pod as the runner makes it \(.*session ServiceAccount/,
    );
  });

  it('passes when something else refuses the pod the runner makes', async () => {
    const quota = { accepted: false as const, message: 'exceeded quota: pods' };
    const { api } = apiAnswering({ accepted: false, message: denial }, quota);
    expect(await admissionPolicyProblem(api, settings, policy, 'img')).toBeNull();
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
