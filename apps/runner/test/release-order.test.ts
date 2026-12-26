import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../..', import.meta.url));
// The workflow is not in the runner's public source export, where this suite is skipped.
const workflowFile = `${root}/.github/workflows/images.yml`;

interface Step {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}
interface Job {
  needs?: string[];
  if?: string;
  outputs?: Record<string, string>;
  steps: Step[];
}

describe.skipIf(!existsSync(workflowFile))('the runner image is published only after its screenshot image', () => {
  // A skipped suite's body still runs, so the file is read only where it exists.
  const jobs = existsSync(workflowFile)
    ? (parse(readFileSync(workflowFile, 'utf8')) as { jobs: Record<string, Job> }).jobs
    : {};
  const runner = jobs['runner'] as Job;
  const screenshot = jobs['screenshot'] as Job;
  const tag = "startsWith(github.ref, 'refs/tags/runner-v')";

  it('has the runner job wait for the screenshot job of the same run', () => {
    expect(runner.needs).toContain('screenshot');
  });

  it('requires the screenshot job to have succeeded on a runner-v* tag, and lets a by-hand run through', () => {
    expect(runner.if).toContain('!cancelled() && !failure()');
    expect(runner.if).toContain(`(!${tag} || needs.screenshot.result == 'success')`);
    expect(screenshot.if).toContain(tag);
  });

  it('gives the screenshot digest out', () => {
    expect(screenshot.outputs?.['digest']).toBe('${{ steps.push.outputs.digest }}');
  });

  it('verifies that digest, passed through env, with the exact identity, before anything is built', () => {
    const index = runner.steps.findIndex((step) => step.name?.startsWith('Check the screenshot image'));
    expect(index).toBeGreaterThanOrEqual(0);
    const step = runner.steps[index] as Step;
    expect(step.if).toBe(tag);
    expect(step.env?.['SCREENSHOT_DIGEST']).toBe('${{ needs.screenshot.outputs.digest }}');
    expect(step.run).not.toContain('${{');
    expect(step.run).toContain('^sha256:[0-9a-f]{64}$');
    expect(step.run).toContain('devailoop-screenshot@$SCREENSHOT_DIGEST');
    expect(step.run).toContain(
      '--certificate-identity "https://github.com/${GITHUB_REPOSITORY}/.github/workflows/images.yml@${GITHUB_REF}"',
    );
    expect(step.run).not.toContain('identity-regexp');
    const build = runner.steps.findIndex((s) => s.name?.startsWith('Build the amd64 image'));
    expect(index).toBeLessThan(build);
  });

  it('says in the run summary when the runner image was not published', () => {
    const last = screenshot.steps[screenshot.steps.length - 1] as Step;
    expect(last.if).toContain('failure()');
    expect(last.run).toContain('Re-run failed jobs');
  });
});
