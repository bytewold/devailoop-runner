// The runner's admission policy, evaluated as the API server would: deploy/helm/devailoop-worker/files/runner-policy.yaml itself.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluate } from '@marcbachmann/cel-js';
import { parse } from 'yaml';

export const chart = join(__dirname, '../../../deploy/helm/devailoop-worker');
const rules = parse(readFileSync(join(chart, 'files/runner-policy.yaml'), 'utf8')) as {
  variables: { name: string; expression: string }[];
  validations: { expression: string; message: string }[];
};

/** What templates/runner-policy.yaml adds to the rules of the file: the values of the release, and who it applies to. */
export interface Release {
  claim: string;
  pullSecret: string;
  sessionAccount: string;
  /** The container runtime's daemon image; "" while runner.containerRuntime is off. */
  runtimeImage: string;
  runner: string;
}

export interface Admission {
  operation: 'CREATE' | 'UPDATE' | 'DELETE' | 'CONNECT';
  resource: 'pods' | 'secrets';
  subResource?: string;
  name: string;
  object?: unknown;
  user?: string;
}

/** The messages of the validations the request fails, as the policy's binding (Deny) would give them; empty when it is admitted. */
export function refusalsOf({ runner, ...release }: Release, admission: Admission): string[] {
  const context: Record<string, unknown> = {
    object: admission.object ?? null,
    oldObject: null,
    request: {
      operation: admission.operation,
      name: admission.name,
      resource: { resource: admission.resource },
      // The API server leaves the key out when there is no subresource (it is `omitempty`), as on a plain create.
      ...(admission.subResource === undefined ? {} : { subResource: admission.subResource }),
      userInfo: { username: admission.user ?? runner },
    },
  };
  const variables: Record<string, unknown> = { ...release };
  for (const variable of rules.variables)
    variables[variable.name] = evaluate(variable.expression, { ...context, variables });
  return rules.validations
    .filter((validation) => evaluate(validation.expression, { ...context, variables }) !== true)
    .map((validation) => validation.message);
}
