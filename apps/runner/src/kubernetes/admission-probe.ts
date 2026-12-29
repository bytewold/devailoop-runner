import { randomBytes } from 'node:crypto';
import type { KubeApi } from './api';
import { admissionProbePod, sandboxCheckPod } from './pod-spec';
import type { PodSettings } from './pod-spec';

const NEXT_STEP =
  'Check that the cluster is Kubernetes 1.30 or later and that the ValidatingAdmissionPolicyBinding exists, ' +
  'or set runner.admissionPolicy.enabled: false (see "What the runner may do" in docs/kubernetes-worker.md).';

const BROKEN_NEXT_STEP =
  'Upgrade the Helm release to the latest chart, with the images of the same release, ' +
  'or set runner.admissionPolicy.enabled: false (see "What the runner may do" in docs/kubernetes-worker.md).';

/**
 * What the API server says in place of a rule's message when it could not apply the policy: an expression that failed or did not
 * compile, a binding it could not configure, or no cost budget left. With `failurePolicy: Fail` each is a refusal too.
 */
const EVALUATION_ERROR = /resulted in error|compilation (error|failed)|failed to configure|cost budget/;

/**
 * Checks that the chart's admission policy is enforced and works, with two dry-run creates: a pod that only that policy refuses
 * must be refused by one of its rules, and the same pod without what is wrong with it, as the runner makes it, must not be
 * refused by the policy. The second is needed because a refusal tells of the first failing rule only. Null when both hold;
 * otherwise what to log, as the runner's first line. `policy` is the DEVAILOOP_ADMISSION_POLICY value; "off" is not probed
 * (the caller warns).
 */
export async function admissionPolicyProblem(
  api: KubeApi,
  settings: PodSettings,
  policy: string,
  image: string,
): Promise<string | null> {
  const options = { name: `devailoop-check-${randomBytes(6).toString('hex')}`, image };
  const byPolicy = (message: string) => message.includes(`'${policy}'`);
  const broken = (message: string) =>
    `the admission policy ${policy} does not work: it could not be evaluated, which refuses a pod whatever is in it (${message}). ${BROKEN_NEXT_STEP}`;
  try {
    const probe = await api.dryRunCreatePod(admissionProbePod(settings, options));
    if (probe.accepted)
      return `the admission policy ${policy} is not in force: the API server accepted a pod that mounts the whole data claim. ${NEXT_STEP}`;
    if (!byPolicy(probe.message))
      return `the admission policy ${policy} is not in force: the pod was refused by something else (${probe.message}). ${NEXT_STEP}`;
    if (EVALUATION_ERROR.test(probe.message)) return broken(probe.message);
    const own = await api.dryRunCreatePod(sandboxCheckPod(settings, options));
    // A refusal by something else (a quota, another webhook) says nothing about this policy.
    if (own.accepted || !byPolicy(own.message)) return null;
    if (EVALUATION_ERROR.test(own.message)) return broken(own.message);
    return `the admission policy ${policy} refuses a pod as the runner makes it (${own.message}). ${BROKEN_NEXT_STEP}`;
  } catch (error) {
    return `the admission policy ${policy} could not be checked: ${(error as Error).message}. ${NEXT_STEP}`;
  }
}
