import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// A release is whatever a v* or runner-v* tag points at, so images.yml starts with a guard job that every other
// job needs, and runner-source.yml checks its ref (docs/ci-cd.md, "Signing: custody and rotation").

const root = fileURLToPath(new URL('../../..', import.meta.url));
// The workflows are not in the runner's public source export, where this suite is skipped.
const imagesFile = `${root}/.github/workflows/images.yml`;
const sourceFile = `${root}/.github/workflows/runner-source.yml`;
const publishFile = `${root}/.github/workflows/publish-distribution.yml`;

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  environment?: string;
  steps: Step[];
}
// A skipped suite's body still runs, so a file that is not in the export loads as no jobs.
const load = (file: string): { jobs: Record<string, Job> } =>
  existsSync(file) ? (parse(readFileSync(file, 'utf8')) as { jobs: Record<string, Job> }) : { jobs: {} };
const needsOf = (job: Job): string[] =>
  job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
const scripts = (job: Job): string[] => job.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));

describe.skipIf(!existsSync(imagesFile))('images.yml refuses a tag that is not a reviewed commit on main', () => {
  const jobs = load(imagesFile).jobs;
  const guard = jobs['guard'] as Job;
  const others = Object.entries(jobs).filter(([name]) => name !== 'guard');

  it('has every other job need the guard job, and the guard itself no condition', () => {
    expect(guard.if).toBeUndefined();
    expect(others.length).toBeGreaterThan(8);
    expect(others.filter(([, job]) => !needsOf(job).includes('guard')).map(([name]) => name)).toEqual([]);
  });

  it('keeps cleanup, which runs after failures, from running when the guard failed', () => {
    expect(jobs['cleanup']?.if).toContain("needs.guard.result == 'success'");
  });

  it('has the tag pattern and the ancestor check in the guard', () => {
    const script = scripts(guard).join('\n');
    expect(script).toContain(String.raw`pattern='^(runner-)?v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'`);
    expect(script).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
  });

  it('gets origin/main from a full checkout, and does not fetch without the credentials it dropped', () => {
    // The repository is private: after persist-credentials: false a `git fetch` fails, so every release would be
    // refused. fetch-depth: 0 brings every branch, origin/main included.
    const checkout = guard.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(0);
    if (checkout?.with?.['persist-credentials'] === false) {
      expect(scripts(guard).join('\n')).not.toMatch(/git (fetch|pull|ls-remote)/);
    }
  });

  it('reads refs and inputs only through the environment, never interpolated into a script', () => {
    for (const [name, job] of [['guard', guard] as const, ...Object.entries(load(sourceFile).jobs)]) {
      for (const script of scripts(job)) {
        expect(script, `a script of ${name}`).not.toMatch(/\$\{\{\s*(github\.(ref|ref_name|head_ref)|inputs\.)/);
      }
    }
  });

  it('puts the jobs that hold secrets or assume an AWS role in an environment on a tag run, and no job on main', () => {
    for (const name of ['server', 'licensing', 'sign-worker']) {
      expect(jobs[name]?.environment, name).toBe("${{ startsWith(github.ref, 'refs/tags/v') && 'release' || '' }}");
    }
    expect(jobs['staging']?.environment).toBe('release-staging');
    expect(jobs['screenshot']?.environment).toBe('runner-release');
    expect(jobs['runner']?.environment).toBe(
      "${{ startsWith(github.ref, 'refs/tags/runner-v') && 'runner-release' || '' }}",
    );
    expect(load(sourceFile).jobs['sync']?.environment).toBe('runner-release');
  });
});

describe.skipIf(!existsSync(sourceFile))('runner-source.yml checks its ref and never moves a tag', () => {
  const text = existsSync(sourceFile) ? readFileSync(sourceFile, 'utf8') : '';
  const sync = (existsSync(sourceFile) ? load(sourceFile).jobs['sync'] : undefined) as Job;

  it('refuses a ref that is not main or a runner-v tag on main', () => {
    const script = scripts(sync).join('\n');
    expect(script).toContain('refs/heads/main');
    expect(script).toContain('refs/tags/runner-v');
    expect(script).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
  });

  it('has no force push and no moved tag', () => {
    expect(text).not.toMatch(/git push -f|git push --force|git tag -f|git tag --force/);
  });

  it('uses a short-lived App token, not the long-lived token', () => {
    expect(text).not.toContain('RUNNER_PUBLIC_TOKEN');
    expect(text).toContain('actions/create-github-app-token@');
  });
});

// The dry run: the guard's own script, in a repository with an origin, as a run on GitHub would start it.
describe.skipIf(!existsSync(imagesFile))('the guard script, run as a tag or by-hand run on a branch would', () => {
  const guard = load(imagesFile).jobs['guard'];
  const script = (guard ? scripts(guard) : []).find((run) => run.includes('merge-base')) ?? '';
  let dir = '';
  let work = '';
  let mainSha = '';
  let branchSha = '';
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-guard-'));
    const origin = join(dir, 'origin.git');
    work = join(dir, 'work');
    git(dir, 'init', '--bare', '-b', 'main', origin);
    git(dir, 'clone', origin, work);
    git(work, 'checkout', '-b', 'main');
    git(work, 'commit', '--allow-empty', '-m', 'reviewed');
    git(work, 'push', 'origin', 'main');
    mainSha = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-b', 'backdoor');
    git(work, 'commit', '--allow-empty', '-m', 'unmerged backdoor');
    branchSha = git(work, 'rev-parse', 'HEAD');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (event: string, ref: string, sha: string): { status: number | null; out: string } => {
    const result = spawnSync('bash', ['-c', script], {
      cwd: work,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', HOME: dir, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_SHA: sha },
    });
    return { status: result.status, out: result.stdout + result.stderr };
  };

  it('refuses v99.0.0 at an unmerged commit', () => {
    const result = run('push', 'refs/tags/v99.0.0', branchSha);
    expect(result.status).toBe(1);
    expect(result.out).toContain('is not on main');
    expect(result.out).toContain('Do not move or re-push the tag');
  });

  it('refuses a runner-v tag at an unmerged commit', () => {
    expect(run('push', 'refs/tags/runner-v9.9.9', branchSha).status).toBe(1);
  });

  it.each(['vanything', 'v1.2', 'v1.2.3.4', 'v1.2.3-', 'x1.2.3', 'runner-vanything'])(
    'refuses the tag name %s even at a commit on main',
    (name) => {
      const result = run('push', `refs/tags/${name}`, mainSha);
      expect(result.status).toBe(1);
      expect(result.out).toContain('Delete it and push a valid tag');
    },
  );

  it('refuses a by-hand run on a branch, and a push of a branch', () => {
    const byHand = run('workflow_dispatch', 'refs/heads/backdoor', branchSha);
    expect(byHand.status).toBe(1);
    expect(byHand.out).toContain('only from main');
    expect(run('push', 'refs/heads/main', mainSha).status).toBe(1);
  });

  it('refuses a by-hand run from main at a commit that main does not hold', () => {
    expect(run('workflow_dispatch', 'refs/heads/main', branchSha).status).toBe(1);
  });

  it.each(['v1.2.3', 'v1.2.3-rc.1', 'runner-v0.8.1'])('accepts the tag %s at a commit on main', (name) => {
    expect(run('push', `refs/tags/${name}`, mainSha).status).toBe(0);
  });

  it('accepts a by-hand run on main', () => {
    expect(run('workflow_dispatch', 'refs/heads/main', mainSha).status).toBe(0);
  });
});

// Least privilege: the token a job holds can push packages or mint an OIDC token only where the job says so.
describe.skipIf(!existsSync(imagesFile))('images.yml grants permissions per job', () => {
  const workflow = load(imagesFile) as {
    permissions?: Record<string, string>;
    jobs: Record<string, { permissions?: Record<string, string> }>;
  };
  const jobs = workflow.jobs;

  it('grants only contents: read to the whole workflow', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it.each([
    ['server-image', { contents: 'read', packages: 'write', actions: 'read' }],
    ['server', { contents: 'read', packages: 'write', 'id-token': 'write' }],
    ['runner', { contents: 'read', packages: 'write', 'id-token': 'write' }],
    ['screenshot', { contents: 'read', packages: 'write', 'id-token': 'write' }],
    ['licensing', { contents: 'read', 'id-token': 'write' }],
    ['cleanup', { contents: 'read', packages: 'write' }],
  ])('gives %s what it pushes, signs or reads, and no more', (name, expected) => {
    expect(jobs[name]?.permissions).toEqual(expected);
  });

  it('lets the guard read the code, earlier runs for its gate, and a release candidate', () => {
    expect(jobs['guard']?.permissions).toEqual({ contents: 'read', actions: 'read', packages: 'read' });
  });

  it.each(['parity', 'container-runtime'])('lets %s only read the code and the packages', (name) => {
    expect(jobs[name]?.permissions).toEqual({ contents: 'read', packages: 'read' });
  });

  it.each(['server-prebuilt', 'sign-worker', 'sigstore-root', 'check-release', 'staging'])(
    'lets %s only read the code',
    (name) => {
      expect(jobs[name]?.permissions).toEqual({ contents: 'read' });
    },
  );
});

// A release is checked and staged by its tag's run, and published by a workflow that a person starts.
describe.skipIf(!existsSync(imagesFile))('images.yml ends at staging', () => {
  const workflow = load(imagesFile);
  const jobs = workflow.jobs as Record<string, Job & { env?: Record<string, string> }>;
  const check = jobs['check-release']!;
  const staging = jobs['staging']!;
  const runs = (job: Job) => scripts(job).join('\n');

  it('keeps the job ids that publishing asks GitHub about as the names of the jobs', () => {
    expect((check as { name?: string }).name).toBeUndefined();
    expect((staging as { name?: string }).name).toBeUndefined();
  });

  it('checks after the manifest, and stages only what passed', () => {
    expect(needsOf(check)).toContain('manifest');
    expect(needsOf(staging)).toContain('check-release');
    // A condition with always() or !cancelled() would stage after a failed check.
    expect(staging.if).toBe("${{ startsWith(github.ref, 'refs/tags/v') }}");
    expect(check.if).toBe(staging.if);
    expect(check.environment).toBeUndefined();
  });

  it('exports once, checks that export and the signed files, and hands them on for 30 days', () => {
    const script = runs(check);
    expect(script).toContain('export-distribution.mjs "$RUNNER_TEMP/export" checked/release-files/docker-compose');
    expect(script).toContain(
      'check-release.sh "${GITHUB_REF_NAME#v}" --local checked/release-files "$RUNNER_TEMP/export"',
    );
    expect(script.indexOf('check-release.sh')).toBeLessThan(script.indexOf('tar -cf checked/distribution.tar'));
    const upload = check.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with).toMatchObject({ name: 'checked-release', 'retention-days': 30 });
  });

  it('cannot reach the public repository: no key, token, push or start of the publishing', () => {
    const text = JSON.stringify(jobs);
    expect(text).not.toContain('DISTRIBUTION_APP');
    expect(text).not.toMatch(/bytewold\/devailoop-dist(?!-staging)[^"]*\.git/);
    expect(text).not.toMatch(/publish-distribution\.yml|gh workflow run|\/dispatches/);
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.env?.['DIST_REPO'], name).toBe(name === 'staging' ? 'bytewold/devailoop-dist-staging' : undefined);
      expect((job as { permissions?: Record<string, string> }).permissions?.['actions'], name).not.toBe('write');
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/create-github-app-token@'))
          expect(step.with?.['repositories'], name).toBe('devailoop-dist-staging');
        if (step.run?.includes('push-distribution.sh')) expect(name).toBe('staging');
      }
    }
  });

  it('pushes the checked export with the staging App, then gives the checksum of what it pushed', () => {
    const all = runs(staging);
    const push = 'infra/push-distribution.sh checked/release-files export';
    expect(all).toContain(push);
    expect(all).not.toContain('export-distribution.mjs');
    expect(all).toContain('node infra/release-record.mjs record checked/release-files export');
    expect(all.indexOf(push)).toBeLessThan(all.indexOf('release-record.mjs'));
    const token = staging.steps.find((step) => step.uses?.startsWith('actions/create-github-app-token@'));
    expect(token?.with).toEqual({
      'app-id': '${{ vars.STAGING_APP_ID }}',
      'private-key': '${{ secrets.STAGING_APP_PRIVATE_KEY }}',
      owner: 'bytewold',
      repositories: 'devailoop-dist-staging',
    });
  });

  it('refuses a staging repository that is not private, before it pushes', () => {
    const all = runs(staging);
    expect(all).toContain('[[ "$visibility" == private ]]');
    expect(all.indexOf('== private')).toBeLessThan(all.indexOf('push-distribution.sh'));
  });
});

describe.skipIf(!existsSync(publishFile))('publish-distribution.yml publishes only what was tested', () => {
  type Publish = {
    on: Record<string, { inputs?: Record<string, { required?: boolean }> }>;
    permissions?: Record<string, string>;
    jobs: Record<
      string,
      Job & { env?: Record<string, string>; permissions?: Record<string, string>; concurrency?: unknown }
    >;
  };
  const workflow = (existsSync(publishFile) ? parse(readFileSync(publishFile, 'utf8')) : { jobs: {} }) as Publish;
  const job = workflow.jobs['distribution']!;
  const steps = job?.steps ?? [];
  const at = (match: (step: Step) => boolean) => steps.findIndex(match);
  const running = (text: string) => at((step) => step.run?.includes(text) ?? false);
  const using = (action: string) => at((step) => step.uses?.startsWith(`${action}@`) ?? false);

  it('is started by hand only, with the checksum, in the release environment, one publication at a time', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on['workflow_dispatch']?.inputs?.['checksum']?.required).toBe(true);
    expect(Object.keys(workflow.jobs)).toEqual(['distribution']);
    expect(job.environment).toBe('release');
    expect(job.if).toBeUndefined();
    expect(job.concurrency).toEqual({ group: 'distribution-repo', 'cancel-in-progress': false });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(job.env?.['DIST_REPO']).toBe('bytewold/devailoop-dist');
  });

  it('takes the files from the images run it finds, never building, exporting or reading staging', () => {
    const download = steps[using('actions/download-artifact')];
    expect(download?.with).toMatchObject({
      name: 'checked-release',
      'run-id': '${{ steps.run.outputs.run_id }}',
    });
    expect(steps[running('release-record.mjs find-run')]?.id).toBe('run');
    expect(running('release-record.mjs find-run')).toBeLessThan(using('actions/download-artifact'));
    const all = JSON.stringify(job);
    expect(all).not.toMatch(/export-distribution\.mjs|gh release download|docker build|STAGING|dist-staging/);
  });

  it('checks the checksum and the signatures before it makes a token or pushes, then checks without one', () => {
    const verify = running('release-record.mjs verify checked/release-files export');
    const cosign = running('cosign verify-blob');
    const token = using('actions/create-github-app-token');
    const push = running('infra/push-distribution.sh checked/release-files export');
    expect(verify).toBeGreaterThan(using('actions/download-artifact'));
    expect(cosign).toBeGreaterThan(verify);
    expect(token).toBeGreaterThan(cosign);
    expect(push).toBeGreaterThan(token);
    // No step before these goes on after a failure.
    expect(JSON.stringify(job)).not.toMatch(/continue-on-error|always\(\)|!cancelled/);
    expect(steps[verify]?.env).toEqual({ CHECKSUM: '${{ inputs.checksum }}' });
    // The signing workflow stays images.yml, at the tag this run is on.
    expect(steps[cosign]?.run).toContain(
      '--certificate-identity "https://github.com/${GITHUB_REPOSITORY}/.github/workflows/images.yml@${GITHUB_REF}"',
    );
    expect(steps[cosign]?.run).toContain("expected=$'docker-compose.release.yml\\n");
    expect(steps[token]?.with?.['repositories']).toBe('devailoop-dist');
    const last = steps.at(-1);
    expect(last?.run).toBe(
      'infra/distribution/check-release.sh "${GITHUB_REF_NAME#v}" --published checked/release-files export',
    );
    expect(last?.env).toBeUndefined();
  });

  it('moves main only for the highest release among those published, and fails when it cannot read them', () => {
    const latest = steps[running('release-is-latest.mjs')];
    expect(latest?.run).toContain('set -o pipefail');
    expect(latest?.run).toContain('git ls-remote --tags --refs "https://github.com/${DIST_REPO}.git"');
    expect(steps[running('push-distribution.sh')]?.env?.['LATEST']).toBe('${{ steps.latest.outputs.latest }}');
  });

  const guard = steps[0]?.run ?? '';
  const start = (ref: string, actor = 'User', event = 'workflow_dispatch') =>
    spawnSync('bash', ['-c', guard], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', GITHUB_EVENT_NAME: event, GITHUB_REF: ref, ACTOR_TYPE: actor },
    }).status;

  it('goes on only for a person on a release tag', () => {
    expect(steps[0]?.env).toEqual({ ACTOR_TYPE: '${{ github.event.sender.type }}' });
    expect(start('refs/tags/v1.2.3')).toBe(0);
    expect(start('refs/tags/v1.2.3-rc.1')).toBe(0);
    for (const ref of ['refs/heads/main', 'refs/heads/v1.2.3', 'refs/tags/runner-v1.2.3', 'refs/tags/v1.2'])
      expect(start(ref), ref).toBe(1);
    expect(start('refs/tags/v1.2.3', 'Bot')).toBe(1);
    expect(start('refs/tags/v1.2.3', '')).toBe(1);
    expect(start('refs/tags/v1.2.3', 'User', 'push')).toBe(1);
  });
});
