import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// The decisions of the release pipeline are in infra/release.mjs; these tests keep them right, and keep the
// workflows that call it as the design says (docs/ci-cd.md, "Cutting a release").
type Run = Record<string, unknown>;
type Job = { name: string; conclusion: string | null };
type Api = (path: string) => Promise<unknown>;
interface Lookup {
  api: Api;
  repository: string;
  sha: string;
}
interface Release {
  CI_JOBS: [string, number][];
  checkVersion: (kind: string, version: string, tags: string[]) => { ok: boolean; tag?: string; message?: string };
  checkRunnerCode: (version: string, files: { core: string; worker: string; release: string }) => string | undefined;
  compareVersions: (a: unknown, b: unknown) => number;
  parseVersion: (text: string) => unknown;
  ciPassedIn: (file: string, run: Run, jobs: Job[]) => boolean;
  parityPassedIn: (file: string, run: Run, jobs: Job[]) => boolean;
  trusted: (run: Run, file: string, sha: string, repository: string) => boolean;
  ciPassed: (args: Lookup) => Promise<string | undefined>;
  parityPassed: (args: Lookup) => Promise<string | undefined>;
}
// The script and the workflows are not in the runner's public source export, where this suite is skipped.
const script = fileURLToPath(new URL('../../../infra/release.mjs', import.meta.url));
const available = existsSync(script);
// @ts-expect-error -- plain .mjs script without types
const release = (available ? await import('../../../infra/release.mjs') : {}) as Release;

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const SHA = 'a'.repeat(40);
const REPO = 'bytewold/devailoop';
// No token and no network: the lookups of the script throw, as they do when GitHub cannot be reached.
const OFFLINE = { GH_TOKEN: '', HTTPS_PROXY: 'http://127.0.0.1:9', NODE_USE_ENV_PROXY: '1' };

describe.skipIf(!available)('the version of a release', () => {
  const tags = ['v0.1.0', 'v0.2.0-rc.15', 'v0.2.0-rc.16', 'v0.1.1', 'runner-v0.9.1', 'v0.2.0-rc.2'];
  const check = (version: string, kind = 'server', list = tags) => release.checkVersion(kind, version, list);

  it('makes the tag name from a good version', () => {
    expect(check('0.2.0-rc.17')).toEqual({ ok: true, tag: 'v0.2.0-rc.17' });
    expect(check('0.10.0')).toEqual({ ok: true, tag: 'v0.10.0' });
    expect(check('0.9.2', 'runner')).toEqual({ ok: true, tag: 'runner-v0.9.2' });
  });

  it('refuses a leading v and says what to enter', () => {
    const result = check('v0.3.0');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('enter 0.3.0');
    expect(check('runner-v0.9.2', 'runner').message).toContain('enter 0.9.2');
  });

  it.each([
    '',
    '1.2',
    '1.2.3.4',
    '01.2.3',
    '1.2.3-',
    '1.2.3+build',
    '1.2.3-rc..1',
    '1.2.3-rc.',
    '1.2.3-rc.01',
    '1.2.3-',
    '1.2.3; rm -rf /',
    '$(id)',
    '1.2.3\n4',
  ])('refuses %j as not a version', (version) => {
    const result = check(version);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('is not a version');
  });

  it('refuses a tag that exists, and names it', () => {
    expect(check('0.1.1').message).toContain('v0.1.1 already exists');
  });

  it('orders by semver in the same major.minor line, and names the last tag', () => {
    expect(check('0.2.0-rc.3').message).toContain('is not newer than v0.2.0-rc.16, the last in its 0.2 line');
    expect(check('0.2.0-rc.9').ok).toBe(false);
    expect(check('0.1.0-rc.1').message).toContain('v0.1.1');
    expect(check('0.2.0').ok).toBe(true);
    // A release is newer than its pre-releases; a later pre-release of it is not.
    expect(check('0.2.0-rc.17', 'server', [...tags, 'v0.2.0']).ok).toBe(false);
  });

  it('compares a new line with every tag of the kind, and never with the other kind', () => {
    expect(check('0.0.9').ok).toBe(false);
    expect(check('0.3.0').ok).toBe(true);
    expect(check('0.9.1', 'runner', ['v5.0.0']).ok).toBe(true);
    expect(check('0.9.0', 'runner').message).toContain('runner-v0.9.1');
  });

  it('orders pre-release identifiers as semver does', () => {
    const order = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 1; i < order.length; i++) {
      const before = release.parseVersion(order[i - 1]!);
      expect(release.compareVersions(before, release.parseVersion(order[i]!)), order[i]).toBeLessThan(0);
    }
  });
});

describe.skipIf(!available)('the runner version against the code', () => {
  const files = (core: string, worker: string, rel: string) => ({
    core: `export const RECOMMENDED_RUNNER_VERSION = '${core}';`,
    worker: `    image: ghcr.io/x/devailoop-runner:${worker}@sha256:${'0'.repeat(64)}`,
    release: `    image: ghcr.io/x/devailoop-runner:${rel}@sha256:${'0'.repeat(64)}`,
  });

  it('accepts a version all three name', () => {
    expect(release.checkRunnerCode('0.9.2', files('0.9.2', '0.9.2', '0.9.2'))).toBeUndefined();
  });

  it('names what differs', () => {
    const message = release.checkRunnerCode('0.9.2', files('0.9.1', '0.9.2', '0.9.3')) ?? '';
    expect(message).toContain('RECOMMENDED_RUNNER_VERSION in packages/core/src/runner-version.ts is 0.9.1');
    expect(message).toContain('docker-compose.release.yml is 0.9.3');
    expect(message).not.toContain('deploy/worker/compose.yaml is');
  });

  it('reads the real files', () => {
    const core = read('packages/core/src/runner-version.ts');
    const version = /RECOMMENDED_RUNNER_VERSION = '([^']+)'/.exec(core)?.[1] ?? '';
    const files = { core, worker: read('deploy/worker/compose.yaml'), release: read('docker-compose.release.yml') };
    expect(release.checkRunnerCode(version, files)).toBeUndefined();
  });
});

const ciJobs = (prefix: string, over: Partial<Record<string, string | null>> = {}): Job[] =>
  release.CI_JOBS.flatMap(([id, count]) =>
    Array.from({ length: count }, (_, i) => ({
      name: `${prefix}${id}${count > 1 ? ` (leg ${i})` : ''}`,
      conclusion: over[id] === undefined ? 'success' : over[id]!,
    })),
  );
const parityLegs = (prefix: string, conclusions = ['success', 'success']): Job[] =>
  conclusions.map((conclusion, i) => ({ name: `${prefix}parity (leg ${i}, ubuntu)`, conclusion }));

describe.skipIf(!available)('what counts as ci having passed', () => {
  it('lists the jobs of ci.yml, as many as it makes', () => {
    type CiJob = { strategy?: { matrix: { include?: unknown[] } } };
    const ci = parse(read('.github/workflows/ci.yml')) as { jobs: Record<string, CiJob> };
    const expected = Object.entries(ci.jobs).map(([id, job]) => [id, job.strategy?.matrix.include?.length ?? 1]);
    expect(release.CI_JOBS).toEqual(expected);
  });

  it('accepts a finished by-hand ci run that succeeded, and nothing less', () => {
    expect(release.ciPassedIn('ci.yml', { status: 'completed', conclusion: 'success' }, [])).toBe(true);
    expect(release.ciPassedIn('ci.yml', { status: 'completed', conclusion: 'failure' }, [])).toBe(false);
    expect(release.ciPassedIn('ci.yml', { status: 'in_progress', conclusion: null }, [])).toBe(false);
  });

  it('accepts a release run whose called ci jobs all succeeded, while the run itself is still going', () => {
    const jobs = [
      ...ciJobs('release / ci / '),
      { name: 'release / check', conclusion: 'success' },
      { name: 'release / tag', conclusion: null },
    ];
    expect(release.ciPassedIn('release-server.yml', { status: 'in_progress', conclusion: null }, jobs)).toBe(true);
  });

  it.each([
    ['a failed job', { audit: 'failure' }],
    ['a skipped job', { notices: 'skipped' }],
    ['a job still running', { migrations: null }],
  ])('refuses a release run with %s', (_name, over) => {
    expect(release.ciPassedIn('release-runner.yml', {}, ciJobs('release / ci / ', over))).toBe(false);
  });

  it('refuses a release run with a job missing, or a matrix short of a leg', () => {
    const all = ciJobs('release / ci / ');
    expect(
      release.ciPassedIn(
        'release-server.yml',
        {},
        all.filter((job) => !job.name.includes('audit')),
      ),
    ).toBe(false);
    expect(
      release.ciPassedIn(
        'release-server.yml',
        {},
        all.filter((job) => job.name !== 'release / ci / test (leg 3)'),
      ),
    ).toBe(false);
  });

  it('does not take notices-images for notices, nor jobs that another job of the run called', () => {
    const jobs = ciJobs('release / ci / ').filter((job) => job.name !== 'release / ci / notices');
    expect(release.ciPassedIn('release-server.yml', {}, jobs)).toBe(false);
    expect(release.ciPassedIn('release-server.yml', {}, ciJobs('release / other / '))).toBe(false);
    expect(release.ciPassedIn('release-server.yml', {}, ciJobs(''))).toBe(false);
  });

  it('counts parity only with both legs, from the parity workflow or a server release run', () => {
    expect(release.parityPassedIn('parity.yml', {}, parityLegs(''))).toBe(true);
    expect(release.parityPassedIn('parity.yml', {}, parityLegs('', ['success']))).toBe(false);
    expect(release.parityPassedIn('parity.yml', {}, parityLegs('', ['success', 'skipped']))).toBe(false);
    expect(release.parityPassedIn('release-server.yml', {}, parityLegs('release / parity / '))).toBe(true);
    expect(
      release.parityPassedIn('release-server.yml', {}, parityLegs('release / parity / ', ['success', 'failure'])),
    ).toBe(false);
    expect(release.parityPassedIn('release-runner.yml', {}, parityLegs('release / parity / '))).toBe(false);
    expect(release.parityPassedIn('ci.yml', {}, parityLegs(''))).toBe(false);
  });

  it('trusts only a by-hand run on main of this repository, of the file, at the commit', () => {
    const run = {
      path: '.github/workflows/ci.yml@refs/heads/main',
      head_sha: SHA,
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_repository: { full_name: REPO },
    };
    expect(release.trusted(run, 'ci.yml', SHA, REPO)).toBe(true);
    for (const change of [
      { path: '.github/workflows/other.yml' },
      { head_sha: 'b'.repeat(40) },
      { event: 'push' },
      { head_branch: 'feature' },
      { head_repository: { full_name: 'someone/fork' } },
    ]) {
      expect(release.trusted({ ...run, ...change }, 'ci.yml', SHA, REPO), JSON.stringify(change)).toBe(false);
    }
  });
});

describe.skipIf(!available)('finding a pass through the API', () => {
  const ciRun = (over: Run = {}) => ({
    id: 1,
    html_url: 'https://github.com/run/1',
    path: '.github/workflows/ci.yml',
    head_sha: SHA,
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_repository: { full_name: REPO },
    status: 'completed',
    conclusion: 'success',
    ...over,
  });
  const apiOf = (runs: Record<string, Run[]>, jobs: Record<string, Job[]> = {}): Api => {
    return (path) => {
      const file = /workflows\/([^/]+)\/runs/.exec(path)?.[1];
      if (file !== undefined) {
        return Promise.resolve({ total_count: (runs[file] ?? []).length, workflow_runs: runs[file] ?? [] });
      }
      const id = /runs\/(\d+)\/jobs/.exec(path)?.[1] ?? '';
      return Promise.resolve({ total_count: (jobs[id] ?? []).length, jobs: jobs[id] ?? [] });
    };
  };
  const lookup = (api: Api): Lookup => ({ api, repository: REPO, sha: SHA });

  it('returns the run that passed', async () => {
    expect(await release.ciPassed(lookup(apiOf({ 'ci.yml': [ciRun()] })))).toBe('https://github.com/run/1');
  });

  it('finds none when the only run failed, is not trusted, or there is no run', async () => {
    expect(await release.ciPassed(lookup(apiOf({ 'ci.yml': [ciRun({ conclusion: 'failure' })] })))).toBeUndefined();
    expect(await release.ciPassed(lookup(apiOf({ 'ci.yml': [ciRun({ head_branch: 'x' })] })))).toBeUndefined();
    expect(await release.ciPassed(lookup(apiOf({})))).toBeUndefined();
  });

  it('reads the jobs of a release run, and its own in-progress run', async () => {
    const run = ciRun({
      id: 7,
      path: '.github/workflows/release-server.yml',
      status: 'in_progress',
      conclusion: null,
      html_url: 'https://github.com/run/7',
    });
    const api = apiOf({ 'release-server.yml': [run] }, { '7': ciJobs('release / ci / ') });
    expect(await release.ciPassed(lookup(api))).toBe('https://github.com/run/7');
  });

  it('reads every page', async () => {
    const api: Api = (path) => {
      const page = Number(/page=(\d+)/.exec(path)?.[1]);
      const failed = Array.from({ length: 100 }, () => ciRun({ conclusion: 'failure' }));
      const last = [ciRun({ html_url: 'https://github.com/run/last' })];
      return Promise.resolve({ total_count: 101, workflow_runs: page === 1 ? failed : last });
    };
    expect(await release.ciPassed(lookup(api))).toBe('https://github.com/run/last');
  });

  it('throws when the API cannot be read, so the caller fails closed', async () => {
    await expect(release.ciPassed(lookup(() => Promise.reject(new Error('GET /x answered 403'))))).rejects.toThrow(
      '403',
    );
    await expect(release.ciPassed(lookup(() => Promise.resolve({})))).rejects.toThrow('no workflow_runs');
  });

  it('finds the parity of an earlier release run', async () => {
    const run = ciRun({ id: 9, path: '.github/workflows/release-server.yml', html_url: 'https://github.com/run/9' });
    const api = apiOf({ 'release-server.yml': [run] }, { '9': parityLegs('release / parity / ') });
    expect(await release.parityPassed(lookup(api))).toBe('https://github.com/run/9');
  });
});

describe.skipIf(!available)('the plan, run in a repository', () => {
  let dir = '';
  let work = '';
  let sha = '';
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-plan-'));
    const origin = join(dir, 'origin.git');
    work = join(dir, 'work');
    git(dir, 'init', '--bare', '-b', 'main', origin);
    git(dir, 'clone', origin, work);
    git(work, 'checkout', '-b', 'main');
    git(work, 'commit', '--allow-empty', '-m', 'reviewed');
    git(work, 'push', 'origin', 'main');
    // The plan reads the runner's version from the working copy it runs in.
    for (const file of [
      'packages/core/src/runner-version.ts',
      'deploy/worker/compose.yaml',
      'docker-compose.release.yml',
    ]) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), read(file));
    }
    git(work, 'tag', 'v0.2.0');
    sha = git(work, 'rev-parse', 'HEAD');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const plan = (env: Record<string, string>) => {
    const out = join(dir, 'output');
    const summary = join(dir, 'summary');
    writeFileSync(out, '');
    writeFileSync(summary, '');
    const result = spawnSync('node', [join(root, 'infra/release.mjs'), 'plan'], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: dir,
        KIND: 'server',
        GITHUB_SHA: sha,
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: REPO,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        ...OFFLINE,
        ...env,
      },
    });
    return {
      status: result.status,
      text: result.stdout + result.stderr,
      summary: readFileSync(summary, 'utf8'),
      output: readFileSync(out, 'utf8'),
    };
  };

  it('refuses a bad version with no tag and no spent version, in the log and the summary', () => {
    const result = plan({ VERSION: 'v0.3.0' });
    expect(result.status).toBe(1);
    expect(result.text).toContain('enter 0.3.0');
    expect(result.summary).toContain('### Release refused');
    expect(result.summary).toContain('no version is spent');
    expect(result.output).toBe('');
  });

  it('refuses a version that is not newer, with the last tag named', () => {
    expect(plan({ VERSION: '0.2.0' }).text).toContain('already exists');
    expect(plan({ VERSION: '0.1.0-rc.1' }).text).toContain('v0.2.0');
  });

  it('refuses a run that is not on main, or a commit that is not on main', () => {
    expect(plan({ VERSION: '0.3.0', GITHUB_REF: 'refs/heads/other' }).text).toContain('started from main');
    git(work, 'checkout', '-b', 'side');
    git(work, 'commit', '--allow-empty', '-m', 'unmerged');
    const side = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', 'main');
    const result = plan({ VERSION: '0.3.0', GITHUB_SHA: side });
    expect(result.status).toBe(1);
    expect(result.text).toContain('is not on main');
  });

  it('fails toward running the checks when the earlier runs cannot be read', () => {
    const result = plan({ VERSION: '0.3.0' });
    expect(result.status).toBe(0);
    expect(result.output).toContain('tag=v0.3.0');
    expect(result.output).toContain('ci-needed=true');
    expect(result.output).toContain('parity-needed=true');
    expect(result.summary).toContain('Commit [');
  });

  it('refuses a runner whose code names another version', () => {
    const result = plan({ VERSION: '0.9.9', KIND: 'runner' });
    expect(result.status).toBe(1);
    expect(result.text).toContain('No tag was made');
  });
});

describe.skipIf(!available)('the gate, run as images.yml runs it', () => {
  const gate = (env: Record<string, string>) => {
    const result = spawnSync('node', [join(root, 'infra/release.mjs'), 'gate'], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPO, ...OFFLINE, ...env },
    });
    return { status: result.status, text: result.stdout + result.stderr };
  };

  it('refuses a tag name that is not a release tag, before any lookup', () => {
    const result = gate({ TAG: 'v1.2.3; echo hi' });
    expect(result.status).toBe(1);
    expect(result.text).toContain('is not a release tag name');
  });

  it('fails closed when the result of ci cannot be read, and says why nothing is published', () => {
    const result = gate({ TAG: 'v1.2.3' });
    expect(result.status).toBe(1);
    expect(result.text).toContain('fails closed');
    expect(result.text).toContain('Nothing is published for v1.2.3 at aaaaaaa');
    expect(result.text).toContain('re-run this run');
  });
});

describe.skipIf(!available)('the workflows', () => {
  interface Step {
    name?: string;
    uses?: string;
    if?: string;
    env?: Record<string, string>;
    run?: string;
    with?: Record<string, unknown>;
  }
  interface WorkflowJob {
    needs?: string | string[];
    uses?: string;
    environment?: string;
    permissions?: Record<string, string>;
    secrets?: unknown;
    steps?: Step[];
    with?: Record<string, unknown>;
  }
  interface Workflow {
    on: Record<string, unknown>;
    permissions?: Record<string, string>;
    jobs: Record<string, WorkflowJob>;
  }
  const load = (name: string) => parse(read(`.github/workflows/${name}`)) as Workflow;
  const scripts = (job: WorkflowJob) => (job.steps ?? []).flatMap((step) => (step.run === undefined ? [] : [step.run]));

  it('has ci callable, and by hand', () => {
    expect(Object.keys(load('ci.yml').on).sort()).toEqual(['workflow_call', 'workflow_dispatch']);
  });

  it.each(['server', 'runner'])(
    'has release-%s start by hand only, read-only, and call release.yml with no secrets',
    (kind) => {
      const workflow = load(`release-${kind}.yml`);
      expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
      expect(workflow.permissions).toEqual({ contents: 'read' });
      const job = workflow.jobs['release'] as WorkflowJob;
      expect(job.uses).toBe('./.github/workflows/release.yml');
      expect(job.secrets).toBeUndefined();
      expect(job.with).toEqual({ kind, version: '${{ inputs.version }}' });
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read' });
    },
  );

  it('gives only the tag job an environment and the App key, and the test jobs no write permission', () => {
    const jobs = load('release.yml').jobs;
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.environment === undefined, name).toBe(name !== 'tag');
      for (const level of Object.values(job.permissions ?? {})) expect(level, name).not.toBe('write');
      if (name !== 'tag') expect(JSON.stringify(job), name).not.toMatch(/secrets\./);
      expect(job.secrets, name).toBeUndefined();
    }
    expect(jobs['tag']?.environment).toBe('release-tag');
    expect(jobs['ci']?.uses).toBe('./.github/workflows/ci.yml');
    expect(jobs['parity']?.uses).toBe('./.github/workflows/parity.yml');
  });

  it('makes the tag only after the checks, from a minimal token, the tested commit, without overwriting', () => {
    const tag = load('release.yml').jobs['tag'] as WorkflowJob;
    expect(tag.needs).toEqual(['check', 'ci', 'parity']);
    const steps = tag.steps ?? [];
    const gate = steps.findIndex((step) => step.run === 'node infra/release.mjs gate');
    const app = steps.findIndex((step) => step.uses?.startsWith('actions/create-github-app-token@'));
    const make = steps.findIndex((step) => step.run?.includes('git/refs'));
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(app);
    expect(app).toBeLessThan(make);
    expect(steps[app]?.with?.['permission-contents']).toBe('write');
    expect(steps[gate]?.env?.['REQUIRE_RELEASE_RUN']).toBe('true');
    const script = steps[make]?.run ?? '';
    expect(script).toContain('--method POST');
    expect(script).toContain('-f sha="$GITHUB_SHA"');
    expect(script).not.toMatch(/PATCH|--force|-f force/);
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });

  it('checks the runner pin of a server release before the tag, and runs parity only when it is needed', () => {
    const jobs = load('release.yml').jobs;
    const pin = (jobs['check']?.steps ?? []).find((step) => step.run?.includes('infra/check-runner-pin.mjs'));
    expect(pin?.if).toContain("inputs.kind == 'server'");
    expect(JSON.stringify(jobs['parity'])).toContain("needs.check.outputs.parity-needed == 'true'");
    expect(JSON.stringify(jobs['ci'])).toContain("needs.check.outputs.ci-needed == 'true'");
  });

  it('puts no input into a script: they reach it through env', () => {
    for (const name of ['release.yml', 'release-server.yml', 'release-runner.yml', 'images.yml', 'runner-source.yml']) {
      for (const job of Object.values(load(name).jobs)) {
        for (const script of scripts(job)) {
          expect(script, name).not.toMatch(/\$\{\{\s*(inputs\.|github\.(ref|ref_name|event)\b)/);
        }
      }
    }
  });

  it('has images.yml run the gate after the ancestor check, for a push, with the tag through env', () => {
    const guard = load('images.yml').jobs['guard'] as WorkflowJob;
    const steps = guard.steps ?? [];
    const ancestor = steps.findIndex((step) => step.run?.includes('merge-base'));
    const gate = steps.findIndex((step) => step.run === 'node infra/release.mjs gate');
    expect(ancestor).toBeGreaterThanOrEqual(0);
    expect(gate).toBeGreaterThan(ancestor);
    expect(steps[gate]?.if).toContain("github.event_name == 'push'");
    expect(steps[gate]?.env?.['TAG']).toBe('${{ github.ref_name }}');
    expect(guard.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(load('images.yml').jobs['parity']?.with).toEqual({
      arches: 'both',
      'passed-before': "${{ needs.guard.outputs.parity-passed == 'true' }}",
    });
  });

  it('has runner-source run the same gate, after its ancestor check, on a tag push', () => {
    const sync = load('runner-source.yml').jobs['sync'] as WorkflowJob;
    const steps = sync.steps ?? [];
    const ancestor = steps.findIndex((step) => step.run?.includes('merge-base'));
    const gate = steps.findIndex((step) => step.run === 'node infra/release.mjs gate');
    expect(gate).toBeGreaterThan(ancestor);
    expect(steps[gate]?.if).toContain("github.event_name == 'push'");
    expect(sync.permissions).toEqual({ contents: 'read', actions: 'read' });
  });

  it('makes every step of parity do nothing when it passed before, apart from the one that says so', () => {
    const parity = load('parity.yml').jobs['parity'] as WorkflowJob;
    const steps = parity.steps ?? [];
    expect(steps.length).toBeGreaterThan(10);
    for (const step of steps) {
      if (step.name === 'Say that the suite passed before') expect(step.if).toBe('${{ inputs.passed-before }}');
      else expect(step.if, step.name ?? step.uses).toBe('${{ !inputs.passed-before }}');
    }
  });

  it('adds no automatic trigger: pull requests keep only the type-check', () => {
    for (const name of ['release.yml', 'release-server.yml', 'release-runner.yml']) {
      const on = Object.keys(load(name).on);
      expect(
        on.filter((trigger) => !['workflow_call', 'workflow_dispatch'].includes(trigger)),
        name,
      ).toEqual([]);
    }
  });
});
