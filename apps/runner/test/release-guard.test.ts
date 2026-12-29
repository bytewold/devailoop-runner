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

interface Step {
  name?: string;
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
    expect(jobs['distribution']?.environment).toBe('release');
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

  it.each(['server-prebuilt', 'sign-worker', 'sigstore-root', 'distribution'])('lets %s only read the code', (name) => {
    expect(jobs[name]?.permissions).toEqual({ contents: 'read' });
  });
});
