import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  baseBuilderName,
  ensureBuilder,
  exportBase,
  legacyBuilderName,
  projectBuilderName,
  removeBuildersOfGoneProjects,
  removeLeftoverBuilders,
} from '../src/builder';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { Docker } from '../src/docker-backend';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('the builders', () => {
  it('are named from the runner and, for a Project, its id, so no two Projects share one', () => {
    expect(legacyBuilderName('devailoop_worker-data')).toBe('devailoop-devailoop_worker-data');
    const p3 = projectBuilderName('devailoop_worker-data', 3);
    expect(p3).toMatch(/^devailoop-devailoop_worker-data-[0-9a-f]{8}-p3$/);
    expect(projectBuilderName('devailoop_worker-data', 33)).not.toBe(p3);
    expect(baseBuilderName('devailoop_worker-data')).toMatch(/^devailoop-devailoop_worker-data-[0-9a-f]{8}-base$/);
    expect(baseBuilderName('a b/c')).toMatch(/^devailoop-a_b_c-/);
    // Two long names that start alike are still apart, and a builder name is never the old one.
    const long = 'x'.repeat(40);
    expect(projectBuilderName(`${long}1`, 3)).not.toBe(projectBuilderName(`${long}2`, 3));
    expect(p3).not.toBe(legacyBuilderName('devailoop_worker-data'));
  });

  const fake = (listing: string) => {
    const execs: string[][] = [];
    const docker: Docker = {
      spawn() {
        throw new Error('nothing is started here');
      },
      async exec(args) {
        execs.push(args);
        return { code: args[0] === 'ps' ? 0 : 1, stdout: args[0] === 'ps' ? listing : '', stderr: '' };
      },
    };
    return { docker, execs };
  };
  const container = (name: string, state: string) => `buildx_buildkit_${name}0 ${state}\n`;

  it('are cleaned up at start: the shared builder goes, a running one of the runner is stopped, others are left', async () => {
    const owner = 'vol';
    const listing =
      container(projectBuilderName(owner, 4), 'running') +
      container(baseBuilderName(owner), 'exited') +
      container(projectBuilderName('other', 4), 'running');
    const { docker, execs } = fake(listing);
    await removeLeftoverBuilders(docker, owner);
    // buildx did not know the old builder, so its container and state are removed by name.
    expect(execs).toContainEqual(['buildx', 'rm', legacyBuilderName(owner)]);
    expect(execs).toContainEqual(['rm', '--force', `buildx_buildkit_${legacyBuilderName(owner)}0`]);
    expect(execs).toContainEqual(['volume', 'rm', '--force', `buildx_buildkit_${legacyBuilderName(owner)}0_state`]);
    expect(execs.filter((args) => args[1] === 'stop')).toEqual([['buildx', 'stop', projectBuilderName(owner, 4)]]);
  });

  it('are removed, with their state, for Projects that are gone, and for no others', async () => {
    const owner = 'vol';
    const listing =
      container(projectBuilderName(owner, 4), 'exited') +
      container(projectBuilderName(owner, 5), 'exited') +
      container(baseBuilderName(owner), 'exited') +
      container(projectBuilderName('other', 6), 'exited');
    const { docker, execs } = fake(listing);
    await removeBuildersOfGoneProjects(docker, owner, { '4': ['devailoop-env-4:x'], '9': [] });
    const removed = execs.filter((args) => args[0] === 'buildx' && args[1] === 'rm');
    expect(removed).toEqual([['buildx', 'rm', projectBuilderName(owner, 5)]]);
  });
});

describe("a builder's registry trust", () => {
  const limits = DEFAULT_CONTAINER_SETTINGS;
  const trust = { registry: 'mirror.example.com', ca: 'the company root\n' };

  /** A builder buildx knows, whose container was made with `env`; `buildx create` changes what it holds. */
  function existing(env: string[]) {
    const execs: string[][] = [];
    let held = env;
    const docker: Docker = {
      spawn() {
        throw new Error('nothing is started here');
      },
      async exec(args) {
        execs.push(args);
        if (args[1] === 'create')
          held = args.filter((arg) => arg.startsWith('env.')).map((arg) => arg.slice('env.'.length));
        const inspected = args[0] === 'container' ? `${limits.buildkitImage} ${JSON.stringify(held)}\n` : '';
        return { code: 0, stdout: inspected, stderr: '' };
      },
    };
    const done = () => execs.filter((args) => args[0] === 'buildx' && ['rm', 'create'].includes(args[1]!));
    return { docker, execs, done, env: () => held };
  }

  it('makes it again, keeping its state, only when the authority or the registry changes or goes', async () => {
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    const builder = existing([]);
    const made = async (with_: typeof trust | null) => {
      builder.execs.length = 0;
      expect(await ensureBuilder(builder.docker, 'base', limits, log, with_)).toBeNull();
      return builder.done().map((args) => args.slice(1, 3).join(' '));
    };
    // Made before the settings were there.
    expect(await made(trust)).toEqual(['rm --keep-state', 'create --name']);
    expect(lines.at(-1)).toContain('DEVAILOOP_MIRROR_CA');
    expect(lines.at(-1)).toContain('its build cache is kept');
    expect(await made(trust)).toEqual([]);
    expect(await made({ ...trust, ca: 'another root\n' })).toEqual(['rm --keep-state', 'create --name']);
    expect(await made({ ...trust, registry: 'other.example.com' })).toEqual(['rm --keep-state', 'create --name']);
    expect(await made(null)).toEqual(['rm --keep-state', 'create --name']);
    expect(builder.env()).toEqual([]);
    expect(await made(null)).toEqual([]);
  });

  it('leaves alone a builder made without any, as every Project builder is', async () => {
    const builder = existing(['PATH=/usr/bin']);
    expect(await ensureBuilder(builder.docker, 'p7', limits)).toBeNull();
    expect(builder.done()).toEqual([]);
  });
});

describe('exporting the base image', () => {
  let root: string;
  beforeEach(async () => (root = await mkdtemp(join(tmpdir(), 'devailoop-export-test-'))));
  afterEach(() => rm(root, { recursive: true, force: true }));

  const docker = (id: string | null, saves: string[]): Docker => ({
    spawn() {
      throw new Error('nothing is started here');
    },
    async exec(args) {
      if (args[0] === 'image')
        return id ? { code: 0, stdout: `${id}\n`, stderr: '' } : { code: 1, stdout: '', stderr: 'No such image\n' };
      saves.push(args.join(' '));
      await writeFile(args[2]!, 'tar');
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const layout = (digest: string | null) => async (_tar: string, dir: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.json'), JSON.stringify({ manifests: digest ? [{ digest }] : [] }));
  };

  it('saves it once for each id, pins its digest, and keeps only the newest', async () => {
    const saves: string[] = [];
    const first = await exportBase(docker('sha256:one', saves), 'devailoop-agent-base', root, layout(DIGEST));
    expect(first).toMatchObject({ id: 'sha256:one', digest: DIGEST, dir: join(root, 'sha256_one') });
    const again = await exportBase(
      docker('sha256:one', saves),
      'devailoop-agent-base',
      root,
      layout('sha256:' + 'b'.repeat(64)),
    );
    expect(again).toEqual(first);
    expect(saves).toHaveLength(1);

    await exportBase(docker('sha256:two', saves), 'devailoop-agent-base', root, layout(DIGEST));
    expect(saves).toHaveLength(2);
    expect(await readdir(root)).toEqual(['sha256_two']);
  });

  it('says why it cannot', async () => {
    expect(await exportBase(docker(null, []), 'devailoop-agent-base', root, layout(DIGEST))).toEqual({
      problem: 'devailoop-agent-base is not there, so nothing can be built on it.',
    });
    expect(await exportBase(docker('sha256:one', []), 'devailoop-agent-base', root, layout(null))).toEqual({
      problem: expect.stringContaining('not as an OCI layout'),
    });
    expect(await readdir(root)).toEqual([]);
  });
});
