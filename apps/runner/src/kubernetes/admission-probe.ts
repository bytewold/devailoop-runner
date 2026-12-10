import { randomBytes } from 'node:crypto';
import type { KubeApi } from './api';
import { admissionProbePod } from './pod-spec';
import type { PodSettings } from './pod-spec';

const NEXT_STEP =
  'Check that the cluster is Kubernetes 1.30 or later and that the ValidatingAdmissionPolicyBinding exists, ' +
  'or set runner.admissionPolicy.enabled: false (see "What the runner may do" in docs/kubernetes-worker.md).';

/**
 * Checks that the chart's admission policy is enforced: a dry-run create of a pod that only that policy refuses must be refused
 * by it. Null when it is; otherwise what to log, as the runner's first line. `policy` is the DEVAILOOP_ADMISSION_POLICY value;
 * "off" is not probed (the caller warns).
 */
export async function admissionPolicyProblem(
  api: KubeApi,
  settings: PodSettings,
  policy: string,
  image: string,
): Promise<string | null> {
  const pod = admissionProbePod(settings, { name: `devailoop-check-${randomBytes(6).toString('hex')}`, image });
  let outcome;
  try {
    outcome = await api.dryRunCreatePod(pod);
  } catch (error) {
    return `the admission policy ${policy} could not be checked: ${(error as Error).message}. ${NEXT_STEP}`;
  }
  if (outcome.accepted)
    return `the admission policy ${policy} is not in force: the API server accepted a pod that mounts the whole data claim. ${NEXT_STEP}`;
  if (!outcome.message.includes(`'${policy}'`))
    return `the admission policy ${policy} is not in force: the pod was refused by something else (${outcome.message}). ${NEXT_STEP}`;
  return null;
}
