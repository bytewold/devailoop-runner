import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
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
type Images = Record<string, { digest: string; imageId: string }>;
interface CandidateLookup extends Lookup {
  download: (path: string) => Promise<Buffer>;
  manifest: (digest: string) => Promise<unknown>;
  version: string;
}
interface Found {
  found?: boolean;
  unknown?: boolean;
  reason?: string;
  refused?: string;
  link?: string;
  expires?: string;
  images?: Images;
}
interface Release {
  RUNTIME_LEGS: string[];
  RECORD_DAYS: number;
  CANDIDATE_PACKAGE: string;
  findCandidate: (args: CandidateLookup) => Promise<Found>;
  beforeTagNote: (result: Found, args: { sha: string; version: string; repository: string }) => string;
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
  const files = (core: string, worker: string, rel: string, protocol = 11) => ({
    core: `export const RECOMMENDED_RUNNER_VERSION = '${core}';\nexport const RECOMMENDED_RUNNER_PROTOCOL = 11;`,
    protocol: `export const RUNNER_PROTOCOL_VERSION = ${protocol};`,
    worker: `    image: ghcr.io/x/devailoop-runner:${worker}@sha256:${'0'.repeat(64)}`,
    release: `    image: ghcr.io/x/devailoop-runner:${rel}@sha256:${'0'.repeat(64)}`,
  });

  it('refuses a release whose protocol the server does not name, which the Workers page relies on', () => {
    const message = release.checkRunnerCode('0.9.2', files('0.9.2', '0.9.2', '0.9.2', 13)) ?? '';
    expect(message).toContain('RECOMMENDED_RUNNER_PROTOCOL');
    expect(message).toContain('is 11, and the runner speaks 13');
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
    // The protocol in the source runs ahead of the recommended release's until the next one is prepared.
    const named = /RECOMMENDED_RUNNER_PROTOCOL = (\d+)/.exec(core)?.[1] ?? '';
    const files = {
      core,
      protocol: `export const RUNNER_PROTOCOL_VERSION = ${named};`,
      worker: read('deploy/worker/compose.yaml'),
      release: read('docker-compose.release.yml'),
    };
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

const digest = (c: string) => `sha256:${c.repeat(64)}`;

/** A zip as upload-artifact makes one: deflated, with the sizes in the central directory only. */
function zipOf(name: string, text: string): Buffer {
  const data = deflateRawSync(Buffer.from(text));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, Buffer.from(name), data, central, Buffer.from(name), end]);
}

const IMAGES: Images = {
  amd64: { digest: digest('1'), imageId: digest('2') },
  arm64: { digest: digest('3'), imageId: digest('4') },
};
const legs = (conclusions: Record<string, string> = {}): Job[] =>
  release.RUNTIME_LEGS.map((name) => ({ name, conclusion: conclusions[name] ?? 'success' }));

/** A record.json that differs from the good one of run 5 in `over`. */
const recordOf = (over: Record<string, unknown>): string =>
  JSON.stringify({ version: '1.2.3', commit: SHA, run: '5', attempt: '1', images: IMAGES, ...over });

interface WorldRun {
  id?: number;
  attempt?: number;
  /** The record.json of the run; by default the one that matches the run and IMAGES. */
  record?: string | undefined;
  run?: Run;
  jobs?: Job[];
  expired?: boolean;
}
type World = WorldRun & { sha?: string; version?: string; runs?: WorldRun[]; images?: Images };

/** GitHub and the registry as a passing by-hand run on main leaves them, with what each option changes. */
function candidateWorld(options: World = {}): CandidateLookup {
  const sha = options.sha ?? SHA;
  const version = options.version ?? '1.2.3';
  const runs = (options.runs ?? [options]).map((r) => {
    const id = r.id ?? 5;
    const attempt = r.attempt ?? 1;
    return {
      run: {
        id,
        run_number: id,
        run_attempt: attempt,
        html_url: `https://github.com/run/${id}`,
        path: '.github/workflows/container-runtime.yml',
        head_sha: sha,
        event: 'workflow_dispatch',
        head_branch: 'main',
        head_repository: { full_name: REPO },
        status: 'completed',
        conclusion: 'success',
        ...r.run,
      },
      jobs: r.jobs ?? legs(),
      artifacts: [
        {
          id,
          name: `runner-candidate-record-${attempt}`,
          expired: r.expired ?? false,
          expires_at: '2030-01-08T10:00:00Z',
        },
      ],
      record:
        r.record ?? JSON.stringify({ version, commit: sha, run: String(id), attempt: String(attempt), images: IMAGES }),
    };
  });
  const images = options.images ?? IMAGES;
  const byId = (id: string | undefined) => runs.find((r) => String(r.run.id) === id)!;
  const list = (key: string, items: unknown[]) => Promise.resolve({ total_count: items.length, [key]: items });
  return {
    repository: REPO,
    sha,
    version,
    api: (path) => {
      if (path.includes('/workflows/container-runtime.yml/runs')) {
        const all = runs.map((r) => r.run);
        return list('workflow_runs', all);
      }
      const [, id, what] = /runs\/(\d+)\/(jobs|artifacts)/.exec(path) ?? [];
      return what === 'jobs' ? list('jobs', byId(id).jobs) : list('artifacts', byId(id).artifacts);
    },
    download: (path) => Promise.resolve(zipOf('record.json', byId(/artifacts\/(\d+)\/zip/.exec(path)?.[1]).record)),
    // The registry holds `images`: an index for each, whose linux manifest has the image ID as its config.
    manifest: (ref) => {
      for (const [arch, image] of Object.entries(images)) {
        const manifest = digest(arch === 'amd64' ? 'a' : 'b');
        if (ref === image.digest) {
          return Promise.resolve({
            manifests: [
              { digest: digest('f'), platform: { os: 'unknown', architecture: 'unknown' } },
              { digest: manifest, platform: { os: 'linux', architecture: arch } },
            ],
          });
        }
        if (ref === manifest) return Promise.resolve({ config: { digest: image.imageId } });
      }
      return Promise.reject(new Error('the registry answered 404'));
    },
  };
}

describe.skipIf(!available)('the images a by-hand run tested', () => {
  const find = (options?: World) => release.findCandidate(candidateWorld(options));
  const firstLeg = () => release.RUNTIME_LEGS[0]!;

  it('are published when all four legs passed and the registry holds them with the recorded IDs', async () => {
    expect(await find()).toEqual({
      found: true,
      link: '[run #5](https://github.com/run/5)',
      expires: '2030-01-08T10:00:00Z',
      images: IMAGES,
    });
  });

  it.each([
    ['a missing leg', () => ({ jobs: legs().slice(1) })],
    ['a failed leg', () => ({ jobs: legs({ [firstLeg()]: 'failure' }) })],
    ['a skipped leg', () => ({ jobs: legs({ [firstLeg()]: 'skipped' }) })],
    ['a run on a branch', () => ({ run: { head_branch: 'feature' } })],
    ['a run of another commit', () => ({ run: { head_sha: 'b'.repeat(40) } })],
    ['a run that did not succeed', () => ({ run: { conclusion: 'failure' } })],
    ['a run that was not by hand', () => ({ run: { event: 'push' } })],
  ] as [string, () => World][])('are not published after %s', async (_name, options) => {
    expect(await find(options())).toEqual({
      found: false,
      reason: `no container-runtime run started by hand on main passed at commit ${SHA.slice(0, 7)}`,
    });
  });

  it.each([
    ['an expired record', { expired: true }],
    ['a record that is not JSON', { record: 'nothing' }],
    ['a record of another version', { record: recordOf({ version: '1.2.2' }) }],
    ['a record of another commit', { record: recordOf({ commit: 'b'.repeat(40) }) }],
    ['a record of another attempt', { record: recordOf({ attempt: '2' }) }],
    ['a record of another run', { record: recordOf({ run: '6' }) }],
    ['a record with no arm64 image', { record: recordOf({ images: { amd64: IMAGES['amd64'] } }) }],
    ['a digest that is no digest', { record: recordOf({ images: { ...IMAGES, amd64: { digest: 'latest' } } }) }],
  ] as [string, World][])('are not published with %s', async (_name, options) => {
    const result = await find(options);
    expect(result.found).toBe(false);
    expect(result.reason).toContain('record of the tested images is missing or unreadable');
  });

  it('are not published when they can no longer be pulled', async () => {
    const result = await find({ images: {} });
    expect(result.found).toBe(false);
    expect(result.reason).toContain('can no longer be pulled');
  });

  it('refuse the release when the registry holds other IDs than the record', async () => {
    const result = await find({ images: { ...IMAGES, arm64: { digest: digest('3'), imageId: digest('9') } } });
    expect(result.found).toBeUndefined();
    expect(result.refused).toContain(`the arm64 image ${digest('3')}`);
    expect(result.refused).toContain(digest('9'));
    expect(result.refused).toContain(digest('4'));
    expect(result.refused).toContain('artifacts of every by-hand container-runtime run on this commit');
    expect(result.refused).toContain("that run's is runner-candidate-record-1;");
  });

  it('are built and tested in the release when GitHub cannot be asked', async () => {
    const api = () => Promise.reject(new Error('GET /x answered 403'));
    expect(await release.findCandidate({ ...candidateWorld(), api })).toEqual({
      found: false,
      unknown: true,
      reason: 'GitHub did not say whether the tests had passed (GET /x answered 403)',
    });
  });

  it('come from the newest run that has them, never from two runs', async () => {
    const result = await find({ runs: [{ id: 5 }, { id: 8, expired: true }, { id: 7 }] });
    expect(result.link).toBe('[run #7](https://github.com/run/7)');
  });

  // What the messages and docs/ci-cd.md tell a person who wants the release to build its own images.
  it('are built in the release only when no passing run has a record any more', async () => {
    const gone = { id: 8, expired: true };
    expect((await find({ runs: [{ id: 5 }, gone] })).link).toBe('[run #5](https://github.com/run/5)');
    expect((await find({ runs: [{ id: 5, expired: true }, gone] })).found).toBe(false);
  });

  it('are those of the record of the latest attempt, after failed jobs were re-run', async () => {
    expect((await find({ attempt: 3 })).found).toBe(true);
  });

  it('are described before the tag, with what to do when there are none', async () => {
    const note = (result: Found) => release.beforeTagNote(result, { sha: SHA, version: '1.2.3', repository: REPO });
    const passed = note(await find());
    expect(passed).toContain('**Container runtime tests: passed**');
    expect(passed).toContain('until 2030-01-08 10:00 UTC');
    const none = note(await find({ jobs: [] }));
    expect(none).toContain('no passing run found for aaaaaaa');
    expect(none).toContain('gh workflow run container-runtime --ref main');
    expect(none).toContain('1.2.3 is used up');
    // No environment asks a reviewer, so the note offers no pause: testing first is for the next release.
    expect(none).toContain('The tag is made as soon as the checks pass, with nothing to approve');
    expect(none).toContain('wait for it to pass before you start `release-runner`');
    expect(none).not.toMatch(/reject|If you approve/);
    expect(note(await find({ expired: true }))).toContain('no usable run for aaaaaaa**, because');
  });
});

// `release.mjs candidate` as the guard runs it, with `fetch` answering from a list of routes: any other URL, or
// another token, is a 404. The world is the same as the one findCandidate is tested in.
describe.skipIf(!available)('the candidate command, run against GitHub and ghcr', () => {
  interface Route {
    auth: string;
    body: string;
  }
  const api = `https://api.github.com`;
  const registry = 'https://ghcr.io/v2/bytewold/devailoop-runner-candidate/manifests/';
  const basic = `Basic ${Buffer.from('someone:run-token').toString('base64')}`;
  const stub = `
import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(process.env.ROUTES, 'utf8'));
globalThis.fetch = async (url, init = {}) => {
  const route = routes[url];
  if (!route || init.headers?.Authorization !== route.auth) return new Response('', { status: 404 });
  return new Response(Buffer.from(route.body, 'base64'));
};`;

  async function routesOf(world: CandidateLookup): Promise<Record<string, Route>> {
    const routes: Record<string, Route> = {};
    const add = (url: string, auth: string, body: Buffer | object) => {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      routes[url] = { auth, body: bytes.toString('base64') };
    };
    for (const path of [
      `/repos/${REPO}/actions/workflows/container-runtime.yml/runs?head_sha=${SHA}&event=workflow_dispatch&`,
      `/repos/${REPO}/actions/runs/5/jobs?filter=latest&`,
      `/repos/${REPO}/actions/runs/5/artifacts?`,
    ]) {
      const url = `${path}per_page=100&page=1`;
      add(`${api}${url}`, 'Bearer run-token', (await world.api(url)) as object);
    }
    const zip = `/repos/${REPO}/actions/artifacts/5/zip`;
    add(`${api}${zip}`, 'Bearer run-token', await world.download(zip));
    add('https://ghcr.io/token?service=ghcr.io&scope=repository:bytewold/devailoop-runner-candidate:pull', basic, {
      token: 'registry-token',
    });
    for (const ref of [digest('1'), digest('3'), digest('a'), digest('b')]) {
      add(`${registry}${ref}`, 'Bearer registry-token', (await world.manifest(ref)) as object);
    }
    return routes;
  }

  function run(routes: Record<string, Route>) {
    const dir = mkdtempSync(join(tmpdir(), 'release-candidate-'));
    try {
      const file = (name: string, text: string) => {
        writeFileSync(join(dir, name), text);
        return join(dir, name);
      };
      const out = file('output', '');
      const summary = file('summary', '');
      const preload = pathToFileURL(file('fetch.mjs', stub)).href;
      const result = spawnSync('node', ['--import', preload, join(root, 'infra/release.mjs'), 'candidate'], {
        encoding: 'utf8',
        env: {
          PATH: process.env['PATH'] ?? '',
          ROUTES: file('routes.json', JSON.stringify(routes)),
          TAG: 'runner-v1.2.3',
          GITHUB_SHA: SHA,
          GITHUB_REPOSITORY: REPO,
          GITHUB_ACTOR: 'someone',
          GH_TOKEN: 'run-token',
          GITHUB_OUTPUT: out,
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      return {
        status: result.status,
        text: result.stdout + result.stderr,
        output: readFileSync(out, 'utf8').split('\n').filter(Boolean),
        summary: readFileSync(summary, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the outputs the guard job of images.yml reads, for a good record', async () => {
    const result = run(await routesOf(candidateWorld()));
    expect(result.status, result.text).toBe(0);
    expect(result.output).toEqual([
      'candidate=true',
      `candidate-amd64=${digest('1')}`,
      `candidate-id-amd64=${digest('2')}`,
      `candidate-arm64=${digest('3')}`,
      `candidate-id-arm64=${digest('4')}`,
    ]);
    expect(result.summary).toContain('**Container runtime tests: skipped, already passed.**');
    const images = parse(read('.github/workflows/images.yml')) as {
      jobs: { guard: { outputs: Record<string, string> } };
    };
    const named = Object.values(images.jobs.guard.outputs).flatMap(
      (value) => /steps\.candidate\.outputs\.([a-z0-9-]+)/.exec(value)?.[1] ?? [],
    );
    expect(named.sort()).toEqual(result.output.map((line) => line.split('=')[0]).sort());
  });

  it('refuses the release when the record contradicts the registry', async () => {
    const images = { ...IMAGES, arm64: { digest: digest('3'), imageId: digest('9') } };
    const result = run(await routesOf(candidateWorld({ images })));
    expect(result.status).toBe(1);
    expect(result.output).toEqual([]);
    expect(result.summary).toContain('### Release refused');
    expect(result.summary).toContain(digest('9'));
  });

  it('builds and tests in the release when the registry no longer has an image', async () => {
    const routes = await routesOf(candidateWorld());
    delete routes[`${registry}${digest('3')}`];
    const result = run(routes);
    expect(result.status, result.text).toBe(0);
    expect(result.output).toEqual(['candidate=false']);
    expect(result.summary).toContain('can no longer be pulled (the registry answered 404)');
  });
});

// The two scripts that need ghcr and Docker, with stand-ins for both on the PATH.
const hasJq = spawnSync('jq', ['--version']).status === 0;
const inStandIn = <T>(commands: Record<string, string>, use: (dir: string, path: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), 'release-stand-in-'));
  try {
    for (const [name, script] of Object.entries(commands)) {
      writeFileSync(join(dir, name), `#!/bin/bash\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    return use(dir, `${dir}:${process.env['PATH'] ?? ''}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe.skipIf(!available || !hasJq)('docker/pull-runner-candidate.sh', () => {
  // Notes each call with the login's directory, and answers as the registry would.
  const docker = `echo "$* [$DOCKER_CONFIG]" >> "$LOG"
case "$*" in
  "buildx imagetools inspect --raw "*@${digest('1')}) echo '{"manifests":[{"digest":"sha256:m","platform":{"os":"linux","architecture":"arm64"}}]}';;
  "buildx imagetools inspect --raw "*@sha256:m) echo '{"config":{"digest":"${digest('2')}"}}';;
  "image inspect "*) echo 1.2.3;;
esac`;
  const pull = (id: string, version = '1.2.3') =>
    inStandIn({ docker }, (dir, path) => {
      const log = join(dir, 'log');
      const out = join(dir, 'output');
      writeFileSync(out, '');
      const script = join(root, 'docker/pull-runner-candidate.sh');
      const result = spawnSync('bash', [script, digest('1'), id, 'linux/arm64', 'local:tag', version], {
        encoding: 'utf8',
        env: {
          PATH: path,
          // The script's mktemp must use the tests' temporary folder: /tmp may not be writable.
          TMPDIR: tmpdir(),
          LOG: log,
          GITHUB_OUTPUT: out,
          GITHUB_ACTOR: 'someone',
          GITHUB_REPOSITORY_OWNER: 'Owner',
          REGISTRY_TOKEN: 'secret-token',
        },
      });
      const calls = readFileSync(log, 'utf8');
      const config = /\[(.+)\]/.exec(calls)?.[1] ?? '';
      return {
        status: result.status,
        text: result.stdout + result.stderr,
        calls,
        config,
        configLeft: existsSync(config),
        output: readFileSync(out, 'utf8'),
      };
    });

  it('pulls the platform by digest, tags it, and leaves no login behind', () => {
    const result = pull(digest('2'));
    expect(result.status, result.text).toBe(0);
    expect(result.output).toBe(`imageid=${digest('2')}\n`);
    const image = 'ghcr.io/owner/devailoop-runner-candidate@sha256:m';
    expect(result.calls).toContain(`pull --quiet --platform linux/arm64 ${image}`);
    expect(result.calls).toContain(`tag ${image} local:tag`);
    expect(result.calls).not.toContain('secret-token');
    expect(result.config).not.toBe('');
    expect(result.configLeft).toBe(false);
  });

  it('fails on another image ID or version, and says to re-run all jobs', () => {
    for (const result of [pull(digest('9')), pull(digest('2'), '1.2.4')]) {
      expect(result.status).toBe(1);
      expect(result.text).toContain('Re-run all jobs');
      expect(result.output).toBe('');
      expect(result.configLeft).toBe(false);
    }
    expect(pull(digest('9')).calls).not.toContain('pull --quiet');
  });
});

describe.skipIf(!available || !hasJq)('docker/check-package-private.sh', () => {
  const check = (curl: string) =>
    inStandIn({ curl }, (_dir, path) => {
      const script = join(root, 'docker/check-package-private.sh');
      return spawnSync('bash', [script, 'owner/devailoop-runner-candidate'], { env: { PATH: path } }).status;
    });

  it('fails only when the package can be read with no login', () => {
    expect(check(`echo '{"token":"t"}'`)).toBe(1);
    expect(check(`echo '{"errors":[]}'`)).toBe(0);
    expect(check(`[[ "$*" == *tags/list ]] && exit 22; echo '{"token":"t"}'`)).toBe(0);
    expect(check('exit 7')).toBe(0);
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
    // As prepared for a release: the runner speaks the protocol the server names.
    const named = /RECOMMENDED_RUNNER_PROTOCOL = (\d+)/.exec(read('packages/core/src/runner-version.ts'))?.[1] ?? '';
    mkdirSync(join(work, 'apps/runner/src'), { recursive: true });
    writeFileSync(join(work, 'apps/runner/src/protocol.ts'), `export const RUNNER_PROTOCOL_VERSION = ${named};\n`);
    git(work, 'tag', 'v0.2.0');
    sha = git(work, 'rev-parse', 'HEAD');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const record = (env: Record<string, string> = {}) => {
    const out = join(dir, 'output');
    const summary = join(dir, 'summary');
    const file = join(dir, 'candidate', 'record.json');
    writeFileSync(out, '');
    writeFileSync(summary, '');
    rmSync(file, { force: true });
    const result = spawnSync('node', [join(root, 'infra/release.mjs'), 'record'], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: dir,
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: '5',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        BUILD_RESULT: 'success',
        TESTS_RESULT: 'success',
        DIGEST_AMD64: digest('1'),
        ID_AMD64: digest('2'),
        DIGEST_ARM64: digest('3'),
        ID_ARM64: digest('4'),
        RECORD: file,
        ...OFFLINE,
        ...env,
      },
    });
    return {
      status: result.status,
      text: result.stdout + result.stderr,
      summary: readFileSync(summary, 'utf8'),
      output: readFileSync(out, 'utf8'),
      record: existsSync(file) ? readFileSync(file, 'utf8') : undefined,
    };
  };
  const codeVersion = () =>
    /RECOMMENDED_RUNNER_VERSION = '([^']+)'/.exec(read('packages/core/src/runner-version.ts'))?.[1] ?? '';

  it('writes a record that a release of the same commit and version accepts, and says what to do next', async () => {
    const result = record();
    expect(result.status, result.text).toBe(0);
    expect(result.output).toContain('written=true');
    expect(result.summary).toContain(`**Runner ${codeVersion()} is ready to release from commit ${sha.slice(0, 7)}.**`);
    expect(result.summary).toContain(`| linux/arm64 | \`${digest('3')}\` | \`${digest('4')}\` |`);
    const world = candidateWorld({ sha, record: result.record, attempt: 2, version: codeVersion() });
    expect(await release.findCandidate(world)).toMatchObject({
      found: true,
      images: { amd64: { digest: digest('1'), imageId: digest('2') } },
    });
  });

  it('writes no record when a leg or the build failed, and says there is no release candidate', () => {
    const failures: Record<string, string>[] = [
      { TESTS_RESULT: 'failure' },
      { BUILD_RESULT: 'failure', TESTS_RESULT: 'skipped' },
    ];
    for (const env of failures) {
      const result = record(env);
      expect(result.status, result.text).toBe(0);
      expect(result.record).toBeUndefined();
      expect(result.output).not.toContain('written');
      expect(result.summary).toContain('**No release candidate.** Failed:');
    }
  });

  it('writes no record of images that have no digest', () => {
    const result = record({ ID_ARM64: '' });
    expect(result.status).toBe(1);
    expect(result.record).toBeUndefined();
  });

  it('says that the version is already released, not that it is ready', () => {
    git(work, 'tag', `runner-v${codeVersion()}`);
    const result = record();
    git(work, 'tag', '-d', `runner-v${codeVersion()}`);
    expect(result.summary).toContain('is already released');
    expect(result.summary).not.toContain('ready to release');
  });

  it('tells a runner release before the tag that it cannot say whether the tests passed, and goes on', () => {
    const result = plan({ VERSION: codeVersion(), KIND: 'runner' });
    expect(result.status, result.text).toBe(0);
    expect(result.summary).toContain('**Container runtime tests: unknown.**');
    expect(result.output).toContain(`tag=runner-v${codeVersion()}`);
  });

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

  it('builds and tests in the release when the earlier runs cannot be read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-candidate-'));
    const out = join(dir, 'output');
    const summary = join(dir, 'summary');
    const run = (tag: string) =>
      spawnSync('node', [join(root, 'infra/release.mjs'), 'candidate'], {
        encoding: 'utf8',
        env: {
          PATH: process.env['PATH'] ?? '',
          GITHUB_SHA: SHA,
          GITHUB_REPOSITORY: REPO,
          GITHUB_OUTPUT: out,
          GITHUB_STEP_SUMMARY: summary,
          TAG: tag,
          ...OFFLINE,
        },
      });
    try {
      expect(run('runner-v1.2.3').status).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe('candidate=false\n');
      expect(readFileSync(summary, 'utf8')).toContain('running in this release run');
      expect(run('v1.2.3').status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    name?: string;
    needs?: string | string[];
    if?: string;
    uses?: string;
    strategy?: { matrix: { arch: string[]; mode: string[] } };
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
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read', packages: 'read' });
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
    expect(guard.permissions).toEqual({ contents: 'read', actions: 'read', packages: 'read' });
    expect(load('images.yml').jobs['parity']?.with).toEqual({
      arches: 'both',
      'passed-before': "${{ needs.guard.outputs.parity-passed == 'true' }}",
      'candidate-amd64': '${{ needs.guard.outputs.candidate-amd64 }}',
      'candidate-arm64': '${{ needs.guard.outputs.candidate-arm64 }}',
      'candidate-id-amd64': '${{ needs.guard.outputs.candidate-id-amd64 }}',
      'candidate-id-arm64': '${{ needs.guard.outputs.candidate-id-arm64 }}',
    });
    const candidate = steps.findIndex((step) => step.run === 'node infra/release.mjs candidate');
    expect(candidate).toBeGreaterThan(gate);
    expect(steps[candidate]?.if).toContain("startsWith(github.ref, 'refs/tags/runner-v')");
  });

  // Evaluates a job's `if:` as GitHub does, for the results of the jobs it needs.
  interface Scenario {
    ref: string;
    event: string;
    results?: Record<string, string>;
    found?: string;
  }
  const runs = (name: string, { ref, event, results = {}, found }: Scenario) => {
    const expression = (load('images.yml').jobs[name]?.if ?? '')
      .replace(/^\$\{\{|\}\}$/g, '')
      .replace(/(needs|inputs)\.([a-z-]+)/g, "$1['$2']");
    const needs = Object.fromEntries(
      ['guard', 'parity', 'container-runtime', 'sigstore-root', 'screenshot'].map((job) => [
        job,
        { result: results[job] ?? 'success', outputs: { candidate: found } },
      ]),
    );
    // The workflow's own expression, from this repository, evaluated as JavaScript.
    const evaluate = new Function(
      ...['needs', 'inputs', 'github', 'startsWith', 'cancelled', 'failure'],
      `return ${expression}`,
    ) as (...args: unknown[]) => unknown;
    return Boolean(
      evaluate(
        needs,
        {},
        { ref, event_name: event },
        (text: string, start: string) => text.startsWith(start),
        () => false,
        () => Object.values(results).includes('failure'),
      ),
    );
  };
  const tag = { ref: 'refs/tags/runner-v1.2.3', event: 'push' };
  const byHand = { ref: 'refs/heads/main', event: 'workflow_dispatch' };
  const skipped = { 'container-runtime': 'skipped' };

  it.each(['runner', 'screenshot'])(
    'runs the %s job without the container runtime legs only for images that passed them',
    (name) => {
      expect(runs(name, tag)).toBe(true);
      expect(runs(name, { ...tag, results: skipped, found: 'true' })).toBe(true);
      expect(runs(name, { ...tag, results: skipped, found: 'false' })).toBe(false);
      for (const job of ['guard', 'parity']) {
        for (const result of ['failure', 'skipped']) {
          const results = { ...skipped, [job]: result };
          expect(runs(name, { ...tag, results, found: 'true' }), `${job} ${result}`).toBe(false);
        }
      }
    },
  );

  it('skips the legs on a runner tag only when a candidate was found, and keeps by-hand runs as they were', () => {
    expect(runs('container-runtime', { ...tag, found: 'true' })).toBe(false);
    expect(runs('container-runtime', { ...tag, found: 'false' })).toBe(true);
    expect(runs('container-runtime', byHand)).toBe(false);
    expect(runs('runner', { ...byHand, results: { ...skipped, screenshot: 'skipped' } })).toBe(true);
  });

  it('copies a candidate instead of building it, then checks and signs as ever', () => {
    const steps = (load('images.yml').jobs['runner']?.steps ?? []) as (Step & { id?: string })[];
    const at = (name: string) => steps.findIndex((step) => step.name?.startsWith(name));
    const promote = steps[at('Publish the tested candidate')]!;
    expect(promote.if).toBe("needs.guard.outputs.candidate == 'true'");
    expect(promote.run).toContain('imagetools create "${args[@]}" "$IMAGE-candidate@$AMD64" "$IMAGE-candidate@$ARM64"');
    expect(release.CANDIDATE_PACKAGE).toBe('devailoop-runner-candidate');
    expect(steps.find((step) => step.id === 'push')?.if).toBe("needs.guard.outputs.candidate != 'true'");
    expect(at('Publish the tested candidate')).toBeLessThan(at('Check the pushed image'));
    expect(at('Check the pushed image')).toBeLessThan(at('Sign the image'));
  });

  it('gives packages: write only to the by-hand job that builds the candidate, on main, with no tests in it', () => {
    const workflow = load('container-runtime.yml');
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const writers = Object.entries(workflow.jobs).filter(([, job]) =>
      Object.values(job.permissions ?? {}).includes('write'),
    );
    expect(writers.map(([name]) => name)).toEqual(['build']);
    const build = workflow.jobs['build'] as WorkflowJob;
    expect(build.if).toBe("${{ github.ref == 'refs/heads/main' }}");
    expect(JSON.stringify(build)).not.toMatch(/pnpm|vitest|secrets\./);
    const legsJob = load('container-runtime-tests.yml').jobs['tests'] as WorkflowJob;
    for (const job of [build, legsJob]) {
      const checkout = job.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    }
    expect(load('container-runtime-tests.yml').permissions).toEqual({ contents: 'read', packages: 'read' });
    expect(Object.keys(load('container-runtime-tests.yml').on)).toEqual(['workflow_call']);
  });

  it('records a run only after all four legs, under the names and for the days the release reads', () => {
    const jobs = load('container-runtime.yml').jobs;
    expect(jobs['record']?.needs).toEqual(['build', 'tests']);
    const upload = jobs['record']?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with).toMatchObject({
      name: 'runner-candidate-record-${{ github.run_attempt }}',
      'retention-days': release.RECORD_DAYS,
    });
    expect(upload?.with?.['overwrite']).toBeUndefined();
    const legsJob = load('container-runtime-tests.yml').jobs['tests'] as WorkflowJob;
    expect(legsJob.name).toBe('${{ matrix.mode }} ${{ matrix.arch }}');
    const { arch, mode } = legsJob.strategy!.matrix;
    expect(release.RUNTIME_LEGS).toEqual(arch.flatMap((a) => mode.map((m) => `tests / ${m} ${a}`)));
    expect(jobs['tests']?.uses).toBe('./.github/workflows/container-runtime-tests.yml');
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
