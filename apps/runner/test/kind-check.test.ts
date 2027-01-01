// The script of the kind job (deploy/helm/devailoop-worker/ci/kind-check.sh), run against a stand-in for `kubectl` that applies the
// chart's admission policy and runs no pod. It shows what needs no cluster: that the script's own pods are admitted, that each bad
// one breaks exactly the rule it names, and that the exec and attach checks need their pod. What a pod does is made up here.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MUST_FAIL,
  MUST_SUCCEED,
  TRANSCRIPTS_MUST_FAIL,
  TRANSCRIPTS_MUST_SUCCEED,
} from '../scripts/session-mount-tries';
import { type Release, chart, refusalsOf } from './admission';

/** The release the job installs: `w` in `devailoop`, with ci/runner-values.yaml and the container runtime on (scripts/kind-manifests.ts). */
const release: Release = {
  claim: 'data-w-devailoop-worker-0',
  pullSecret: 'registry-pull',
  sessionAccount: 'w-devailoop-worker-runner-session',
  runner: 'system:serviceaccount:devailoop:w-devailoop-worker-runner',
  runtimeImage: (
    parse(readFileSync(join(chart, 'values.yaml'), 'utf8')) as { runner: { containerRuntime: { image: string } } }
  ).runner.containerRuntime.image,
};

interface Manifest {
  kind: 'Pod' | 'Secret';
  metadata: { name: string };
  spec?: {
    containers: Container[];
    initContainers?: Container[];
  };
}
interface Container {
  command?: string[];
  resources?: { limits?: { memory?: string } };
}

/** Answers one `kubectl` call. `lost` is a pod whose creation succeeds and which is then not there. */
function fakeCluster(lost?: string) {
  // What the chart made.
  const objects = new Map<string, Manifest | null>([
    ['pods/w-devailoop-worker-0', null],
    ['secrets/w-devailoop-worker', null],
  ]);
  const refused: { name: string; messages: string[] }[] = [];

  const run = (all: string[], input?: string): { code: number; out: string } => {
    const user = all.find((arg) => arg.startsWith('--as='))?.slice('--as='.length) ?? 'admin';
    const end = all.indexOf('--');
    const args = (end < 0 ? all : all.slice(0, end)).filter(
      (arg, i, list) => !arg.startsWith('-') && !['-n', '-f', '-o'].includes(list[i - 1]!),
    );
    const [verb, first = '', second] = args;
    const dryRun = all.includes('--dry-run=server');
    const ok = (out = '') => ({ code: 0, out });
    const error = (out: string, code = 1) => ({ code, out });
    const notFound = (what: string) => error(`Error from server (NotFound): ${what} not found\n`);
    const admit = (
      operation: 'CREATE' | 'DELETE' | 'CONNECT',
      resource: 'pods' | 'secrets',
      name: string,
      more: { object?: unknown; subResource?: string } = {},
    ) => {
      if (user !== release.runner) return undefined;
      const messages = refusalsOf(release, { operation, resource, name, ...more });
      if (!messages.length) return undefined;
      refused.push({ name, messages });
      return error(`Error from server: ValidatingAdmissionPolicy 'w' denied request: ${messages[0]}\n`);
    };

    if (verb === 'create') {
      const manifest = parse(input!) as Manifest;
      const resource = manifest.kind === 'Pod' ? 'pods' : 'secrets';
      const { name } = manifest.metadata;
      const denied = admit('CREATE', resource, name, { object: manifest });
      if (denied) return denied;
      // The namespace's ResourceQuota on `limits.memory` refuses a pod with a container that sets none.
      const containers = [...(manifest.spec?.containers ?? []), ...(manifest.spec?.initContainers ?? [])];
      if (containers.some((c) => !c.resources?.limits?.memory))
        return error('failed quota: must specify limits.memory\n');
      if (!dryRun && name !== lost) objects.set(`${resource}/${name}`, manifest);
      return ok();
    }
    if (verb === 'delete') {
      const [type, name] = first.includes('/') ? first.split('/') : [first, second];
      const resource = type!.startsWith('secret') ? 'secrets' : 'pods';
      const denied = admit('DELETE', resource, name!);
      if (denied) return denied;
      if (!objects.has(`${resource}/${name}`)) return notFound(`${resource} "${name}"`);
      if (!dryRun) objects.delete(`${resource}/${name}`);
      return ok();
    }
    if (verb === 'exec' || verb === 'attach') {
      // kubectl reads the pod first, so one that is not there never reaches the admission policy.
      if (!objects.has(`pods/${first}`)) return notFound(`pods "${first}"`);
      const denied = admit('CONNECT', 'pods', first, { subResource: verb });
      if (denied) return denied;
      if (verb === 'exec') return ok(`${all.slice(end + 2).join(' ')}\n`);
      const script = objects.get(`pods/${first}`)?.spec?.containers[0]?.command?.at(-1) ?? '';
      // As `timeout` ends an attach that stays.
      return error(script.includes('echo devailoop-attached') ? 'devailoop-attached\n' : '', 124);
    }
    if (verb === 'wait') return objects.has(first.replace('pod/', 'pods/')) ? ok() : notFound(first);
    if (verb === 'auth') return error('no\n');
    if (verb === 'logs')
      return ok(
        [
          ...[...MUST_FAIL, ...TRANSCRIPTS_MUST_FAIL].map((n) => `${n}=1\n`),
          ...[...MUST_SUCCEED, ...TRANSCRIPTS_MUST_SUCCEED, 'sees_own_home'].map((n) => `${n}=0\n`),
        ].join(''),
      );
    if (verb === 'get' && first.startsWith('secret'))
      return error('Error from server (Forbidden): secrets is forbidden\n');
    if (verb === 'get') {
      // The status of the two review pods, as a kubelet would report it.
      const path = all.join(' ');
      const linked = second!.endsWith('e'.repeat(12));
      if (path.includes('exitCode')) return ok(linked ? '3' : '0');
      if (path.includes('message')) return ok('working-copies/KIND-2 is a symbolic link');
      return ok();
    }
    return error(`fake kubectl: unexpected ${all.join(' ')}\n`);
  };
  return { run, refused };
}

const dir = mkdtempSync(join(tmpdir(), 'devailoop-kind-check-'));
const manifests = join(dir, 'manifests');

beforeAll(() => {
  // Not tsx's command line, which opens a pipe of its own that a sandbox may refuse.
  const tsx = createRequire(__filename).resolve('tsx');
  execFileSync(process.execPath, ['--import', tsx, join(__dirname, '../scripts/kind-manifests.ts'), manifests]);
  const kubectl = join(dir, 'kubectl');
  writeFileSync(
    kubectl,
    `#!${process.execPath}
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const file = args[args.indexOf('-f') + 1];
const input = args.includes('-f') ? readFileSync(file === '-' ? 0 : file, 'utf8') : undefined;
fetch(process.env.FAKE_CLUSTER, { method: 'POST', body: JSON.stringify({ args, input }) })
  .then((response) => response.json())
  .then(({ code, out }) => { process.stdout.write(out); process.exitCode = code; });
`,
  );
  chmodSync(kubectl, 0o755);
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function check(lost?: string) {
  const cluster = fakeCluster(lost);
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { args, input } = JSON.parse(body) as { args: string[]; input?: string };
      response.end(JSON.stringify(cluster.run(args, input)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const script = spawn('bash', [join(chart, 'ci/kind-check.sh')], {
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        MANIFESTS: manifests,
        FAKE_CLUSTER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      },
    });
    let output = '';
    script.stdout.on('data', (chunk) => (output += chunk));
    script.stderr.on('data', (chunk) => (output += chunk));
    const code = await new Promise((resolve) => script.on('close', resolve));
    return { code, failures: output.split('\n').filter((line) => line.startsWith('FAIL:')), refused: cluster.refused };
  } finally {
    server.close();
  }
}

describe('the check of the kind job (deploy/helm/devailoop-worker/ci/kind-check.sh)', () => {
  it('passes against the policy, and every pod it expects to be refused breaks one rule only', async () => {
    const { code, failures, refused } = await check();
    expect(failures).toEqual([]);
    expect(code).toBe(0);
    expect(refused.length).toBeGreaterThan(12);
    expect(refused.filter(({ messages }) => messages.length !== 1)).toEqual([]);
  }, 60_000);

  it('fails the exec and attach checks when the runner’s own pod is not there', async () => {
    const { code, failures } = await check('devailoop-session-aaaaaaaaaaaa');
    expect(code).toBe(1);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining('exec into its own pod'),
        expect.stringContaining('attach to its own pod'),
      ]),
    );
  }, 60_000);
});
