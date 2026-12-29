import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const templates = `${root}deploy/helm/devailoop-worker/templates/`;
// The workflow is not in the runner's public source export, where these tests are skipped.
const workflowPath = `${root}.github/workflows/helm.yml`;
const hasWorkflow = existsSync(workflowPath);
const refused = `${root}deploy/helm/devailoop-worker/ci/refused.sh`;
const workflow = hasWorkflow ? readFileSync(workflowPath, 'utf8') : '';

/** The workflow's awk program that holds `text`. */
function awkProgram(text: string): string {
  const program = [...workflow.matchAll(/\bawk (?:-v \S+ )?'([^'\n]*)'/g)]
    .map((m) => m[1]!)
    .find((p) => p.includes(text));
  if (!program) throw new Error(`helm.yml has no awk program with ${text}`);
  return program;
}

// helm.yml runs only by hand and needs helm, so this checks what it can against the templates with the
// package's other tests (DAIL-3448).
describe.skipIf(!hasWorkflow)('the helm workflow', () => {
  it("looks for DAC_OVERRIDE in the seccomp installer's settings, not in its comments", () => {
    const out = execFileSync('awk', [awkProgram('kind: DaemonSet'), `${templates}seccomp-installer.yaml`], {
      encoding: 'utf8',
    });
    expect(out).toContain('kind: DaemonSet');
    expect(out).not.toContain('DAC_OVERRIDE');
  });

  it("looks for the metadata address in the policies' rules, not in their comments", () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-workflow-'));
    try {
      execFileSync('awk', ['-v', `d=${dir}`, awkProgram('"/doc"'), `${templates}networkpolicy.yaml`]);
      const documents = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8'));
      expect(documents.join('')).toContain('kind: NetworkPolicy');
      expect(documents.join('')).not.toContain('169.254.169.254');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expects exactly the NetworkPolicies the chart has', () => {
    // Every template, so that a policy added in another file is seen.
    const template = readdirSync(templates)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => readFileSync(`${templates}${name}`, 'utf8'))
      .join('\n---\n');
    // What each naming helper of _helpers.tpl adds to the release's full name.
    const helpers: Record<string, string> = { fullname: '', runnerName: '-runner', buildkitName: '-buildkitd' };
    const named = /^kind: NetworkPolicy\nmetadata:\n {2}name: \{\{ include "devailoop-worker\.(\w+)" \. \}\}(\S*)$/gm;
    const inChart = [...template.matchAll(named)].map((m) => helpers[m[1]!]! + m[2]!);
    const list = /printf 'w-devailoop-worker%s\\n' ''([^|]*)\|/.exec(workflow)?.[1];
    const expected = ['', ...(list?.match(/-[a-z-]+/g) ?? [])];
    expect(inChart).toHaveLength(template.match(/^kind: NetworkPolicy$/gm)!.length);
    expect(expected.sort()).toEqual(inChart.sort());
  });

  // A step runs with `bash -e` and no pipefail (DAIL-3475).
  it('has no check that cannot fail: a `! command`, or a render piped inside `if`', () => {
    expect(workflow).not.toMatch(/^\s+! /m);
    expect(workflow).not.toMatch(/^\s+if (helm|notes)\b/m);
  });

  it('expects each refusal to give a message the chart has', () => {
    const chart = readdirSync(templates)
      .map((name) => readFileSync(`${templates}${name}`, 'utf8'))
      .join('\n');
    const calls = workflow.match(/^\s+refused .*$/gm)!;
    for (const call of calls) {
      const message = /^\s+refused (?:'([^']+)'|"([^"]+)") helm /.exec(call);
      expect(message, call).not.toBeNull();
      expect(chart).toContain(message![1] ?? message![2]);
    }
  });

  it.each([
    ['passes a refusal with the expected message', 'echo "Error: the reason"; exit 1', 0],
    ['fails on a failure for another reason', 'echo "Error: something else"; exit 1', 1],
    ['fails on a command that succeeds', 'echo "the reason"', 1],
  ])('`refused` %s', (_, command, status) => {
    const script = `. "$1"; refused 'the reason' sh -c "$2"`;
    expect(spawnSync('bash', ['-ec', script, 'bash', refused, command]).status).toBe(status);
  });

  it('does not ask `helm template` for NOTES.txt, which it never shows', () => {
    expect(workflow).not.toMatch(/--show-only\s+templates\/NOTES\.txt/);
  });
});
