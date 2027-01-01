import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { agentBaseDockerfile, agentBaseRecipe } from '../src/agent-base';
import {
  buildctlArgs,
  buildctlDuRecords,
  createKubernetesImages,
  type KubernetesImagesOptions,
} from '../src/kubernetes-images';
import { createHash } from 'node:crypto';
import { createImageRecord } from '../src/image-record';
import { createRegistryClient, digestOf, type Manifest, registryFailure, type RegistryClient } from '../src/registry';

const integrity = { 'linux-x64': `sha512-${'A'.repeat(86)}==`, 'linux-arm64': `sha512-${'B'.repeat(86)}==` };
import { PUBLIC_SOURCES } from '../src/mirrors';

const sdk = { sdkVersion: '1.2.3', integrity };

/** A registry in memory: manifests by repository and tag, each with the labels of its image. */
function fakeRegistry(options: { deletable?: boolean } = {}) {
  const repos = new Map<string, Map<string, { manifest: Manifest; labels: Record<string, string> }>>();
  const removed: string[] = [];
  let counter = 0;
  const put = (repository: string, tag: string, labels: Record<string, string>, of?: Manifest) => {
    const manifest = of ?? {
      body: Buffer.from(`{"n":${counter++}}`),
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: '',
    };
    manifest.digest = digestOf(manifest.body);
    const tags = repos.get(repository) ?? new Map();
    tags.set(tag, { manifest, labels });
    repos.set(repository, tags);
    return manifest;
  };
  const client: RegistryClient = {
    async manifest(repository, reference) {
      const tags = repos.get(repository);
      if (reference.startsWith('sha256:'))
        return [...(tags?.values() ?? [])].find((entry) => entry.manifest.digest === reference)?.manifest ?? null;
      return tags?.get(reference)?.manifest ?? null;
    },
    async labels(repository, manifest) {
      return (
        [...(repos.get(repository)?.values() ?? [])].find((e) => e.manifest.digest === manifest.digest)?.labels ?? {}
      );
    },
    async tags(repository) {
      return [...(repos.get(repository)?.keys() ?? [])];
    },
    async tag(repository, reference, manifest) {
      const source = [...(repos.get(repository)?.values() ?? [])].find((e) => e.manifest.digest === manifest.digest);
      put(repository, reference, source?.labels ?? {}, manifest);
    },
    async remove(repository, digest) {
      if (options.deletable === false) return 'unsupported';
      const tags = repos.get(repository)!;
      for (const [tag, entry] of [...tags]) if (entry.manifest.digest === digest) tags.delete(tag);
      removed.push(`${repository}@${digest}`);
      return 'removed';
    },
    async repositories() {
      return [...repos.keys()];
    },
  };
  return { client, repos, put, removed };
}

/** A buildctl that pushes the image named in its arguments, as BuildKit would, and says what it was given. */
function fakeBuildctl(
  registry: ReturnType<typeof fakeRegistry>,
  outcome: { code: number; text?: string; swap?: boolean } = { code: 0 },
) {
  const calls: string[][] = [];
  /** What the runner does to BuildKit besides building (`prune`, `du`), in order, and how those answer. */
  const upkeep: { commands: string[]; pruneCode: number; pruneError: string; left: string } = {
    commands: [],
    pruneCode: 0,
    pruneError: '',
    left: '',
  };
  /** The DOCKER_CONFIG directory each build was given, and the config.json in it as buildctl would have read it. */
  const configs: { dir: string | undefined; json: string | null; writable: boolean }[] = [];
  /** The SSL_CERT_DIR each build was given, and the authority its first folder held as the build started. */
  const trusted: { dirs: string | undefined; ca: string | null }[] = [];
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    if (args[2] !== 'build') {
      upkeep.commands.push(args[2]!);
      const quick = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
      quick.stdout = new EventEmitter();
      quick.stderr = new EventEmitter();
      quick.kill = () => {};
      setImmediate(() => {
        if (args[2] === 'prune' && upkeep.pruneError) quick.stderr.emit('data', Buffer.from(upkeep.pruneError));
        if (args[2] === 'du') quick.stdout.emit('data', Buffer.from(upkeep.left));
        quick.emit('close', args[2] === 'prune' ? upkeep.pruneCode : 0);
      });
      return quick as unknown as ChildProcess;
    }
    calls.push(args);
    const dir = env.SSL_CERT_DIR?.split(':')[0];
    trusted.push({
      dirs: env.SSL_CERT_DIR,
      ca: dir && existsSync(join(dir, 'ca.pem')) ? readFileSync(join(dir, 'ca.pem'), 'utf8') : null,
    });
    const file = join(env.DOCKER_CONFIG ?? '/nonexistent', 'config.json');
    configs.push({
      dir: env.DOCKER_CONFIG,
      json: existsSync(file) ? readFileSync(file, 'utf8') : null,
      writable: env.DOCKER_CONFIG !== undefined && existsSync(env.DOCKER_CONFIG),
    });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(outcome.text ?? '#1 DONE\n'));
      if (outcome.code === 0) {
        const name = /name=([^,]+)/.exec(args[args.indexOf('--output') + 1]!)![1]!;
        const [reference, tag] =
          name.split(':').length > 2
            ? [name.slice(0, name.lastIndexOf(':')), name.slice(name.lastIndexOf(':') + 1)]
            : name.split(':');
        const labels = Object.fromEntries(
          args.flatMap((a, i) =>
            a.startsWith('label:')
              ? [a.slice(6).split(/=(.*)/s).slice(0, 2)]
              : args[i - 1] === '--opt' && a.startsWith('label:')
                ? []
                : [],
          ),
        );
        const repository = reference!.slice(reference!.indexOf('/') + 1);
        const pushed = registry.put(repository, tag!, labels as Record<string, string>);
        const metadata = args[args.indexOf('--metadata-file') + 1]!;
        writeFileSync(metadata, JSON.stringify({ 'containerimage.digest': pushed.digest }));
        // Someone who can push moves the candidate tag to an image of their own before the runner reads it back.
        if (outcome.swap) registry.put(repository, tag!, { 'devailoop.owner': 'owner-1' });
      }
      child.emit('close', outcome.code);
    });
    return child as unknown as ChildProcess;
  };
  return { run, calls, configs, trusted, upkeep };
}

const environmentHash = (dockerfile: string) =>
  createHash('sha256').update(dockerfile, 'utf8').digest('hex').slice(0, 12);

describe('buildctl arguments', () => {
  const args = buildctlArgs({
    address: 'tcp://b:1234',
    dockerfileDir: '/d',
    contextDir: '/c',
    base: 'reg/p/devailoop-agent-base@sha256:abc',
    labels: { 'devailoop.environment': '3' },
    name: 'reg/p/devailoop-env-3:candidate-x',
    insecure: true,
    metadataFile: '/d/metadata.json',
  });
  it('pins the base, labels the image and pushes it', () => {
    expect(args).toContain('context:devailoop-agent-base=docker-image://reg/p/devailoop-agent-base@sha256:abc');
    expect(args).toContain('label:devailoop.environment=3');
    expect(args.at(-1)).toBe(
      'type=image,name=reg/p/devailoop-env-3:candidate-x,push=true,oci-mediatypes=true,registry.insecure=true',
    );
  });
  it('offers no build argument, secret, SSH agent or privilege', () => {
    const text = args.join(' ');
    expect(text).not.toMatch(/build-arg|--secret|--ssh|allow|entitlement/);
  });
});

describe('the registry login of buildctl', () => {
  let agentBaseDir: string;
  let mounted: string;
  const original = process.env.DOCKER_CONFIG;
  beforeEach(async () => {
    agentBaseDir = (await mkdtemp(join(tmpdir(), 'k8s-base-'))) + '/';
    await writeFile(join(agentBaseDir, 'devailoop-display'), '#!/bin/sh\n');
    await writeFile(join(agentBaseDir, 'devailoop-ports'), '#!/bin/sh\n');
    await writeFile(join(agentBaseDir, 'devailoop-ports.sh'), '#!/bin/sh\n');
    await mkdir(join(agentBaseDir, 'tools'));
    await writeFile(join(agentBaseDir, 'tools/package.json'), '{}\n');
    await writeFile(join(agentBaseDir, 'tools/package-lock.json'), '{}\n');
    mounted = await mkdtemp(join(tmpdir(), 'k8s-docker-config-'));
  });
  afterEach(async () => {
    if (original === undefined) delete process.env.DOCKER_CONFIG;
    else process.env.DOCKER_CONFIG = original;
    await rm(agentBaseDir, { recursive: true, force: true });
    await rm(mounted, { recursive: true, force: true });
  });

  const build = async (outcome?: { code: number }) => {
    const reg = fakeRegistry();
    const buildctl = fakeBuildctl(reg, outcome);
    const logs: string[] = [];
    const images = createKubernetesImages({
      registry: reg.client,
      host: 'reg:5000',
      path: 'dl/inst',
      buildkitAddress: 'tcp://buildkitd:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      agentBaseDir,
      runBuildctl: buildctl.run,
      checkSandbox: async () => ({ available: true }),
      imagesInUse: async () => [],
      log: (line) => logs.push(line),
    });
    const said: string[] = [];
    await images.ensureAgentBase(sdk, { say: (text) => void said.push(text), signal: new AbortController().signal });
    return { buildctl, logs, said };
  };

  it('gives buildctl a private copy of the mounted login, not the mount, and removes it afterwards', async () => {
    await writeFile(join(mounted, 'config.json'), '{"auths":{"reg:5000":{"auth":"dTpw"}}}');
    process.env.DOCKER_CONFIG = mounted;
    const t = await build();
    const [config] = t.buildctl.configs;
    expect(config!.dir).not.toBe(mounted);
    expect(config!.json).toBe('{"auths":{"reg:5000":{"auth":"dTpw"}}}');
    expect(process.env.DOCKER_CONFIG).toBe(mounted);
    expect(existsSync(config!.dir!)).toBe(false);
    expect(t.logs.join('\n')).toContain('with the registry login');
  });

  it('uses the login as it is at each build, so a rotated Secret is picked up', async () => {
    process.env.DOCKER_CONFIG = mounted;
    await writeFile(join(mounted, 'config.json'), '{"v":1}');
    const first = await build();
    await writeFile(join(mounted, 'config.json'), '{"v":2}');
    const second = await build();
    expect(first.buildctl.configs[0]!.json).toBe('{"v":1}');
    expect(second.buildctl.configs[0]!.json).toBe('{"v":2}');
  });

  it('builds anonymously, and says so, when there is no login file', async () => {
    process.env.DOCKER_CONFIG = mounted;
    const t = await build();
    expect(t.buildctl.configs[0]!.json).toBeNull();
    expect(t.buildctl.configs[0]!.writable).toBe(true);
    expect(t.said.join('')).toContain('pushing anonymously');
    delete process.env.DOCKER_CONFIG;
    expect((await build()).buildctl.configs[0]!.json).toBeNull();
  });

  it('removes the copy when the build fails', async () => {
    await writeFile(join(mounted, 'config.json'), '{}');
    process.env.DOCKER_CONFIG = mounted;
    const t = await build({ code: 1 });
    expect(existsSync(t.buildctl.configs[0]!.dir!)).toBe(false);
  });
});

describe('images in a registry', () => {
  let agentBaseDir: string;
  beforeEach(async () => {
    agentBaseDir = (await mkdtemp(join(tmpdir(), 'k8s-base-'))) + '/';
    await writeFile(join(agentBaseDir, 'devailoop-display'), '#!/bin/sh\n');
    await writeFile(join(agentBaseDir, 'devailoop-ports'), '#!/bin/sh\n');
    await writeFile(join(agentBaseDir, 'devailoop-ports.sh'), '#!/bin/sh\n');
    await mkdir(join(agentBaseDir, 'tools'));
    await writeFile(join(agentBaseDir, 'tools/package.json'), '{}\n');
    await writeFile(join(agentBaseDir, 'tools/package-lock.json'), '{}\n');
  });
  afterEach(() => rm(agentBaseDir, { recursive: true, force: true }));

  const setup = (
    reg = fakeRegistry(),
    outcome?: { code: number; text?: string; swap?: boolean },
    extra: Partial<KubernetesImagesOptions> = {},
  ) => {
    const buildctl = fakeBuildctl(reg, outcome);
    const logs: string[] = [];
    const checked: string[] = [];
    const images = createKubernetesImages({
      registry: reg.client,
      host: 'reg:5000',
      path: 'dl/inst',
      insecure: true,
      buildkitAddress: 'tcp://buildkitd:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      agentBaseDir,
      runBuildctl: buildctl.run,
      checkSandbox: async (image) => (checked.push(image), { available: true }),
      imagesInUse: async () => [],
      log: (line) => logs.push(line),
      ...extra,
    });
    const said: string[] = [];
    const context = { say: (text: string) => void said.push(text), signal: new AbortController().signal };
    return { reg, buildctl, images, said, context, checked, logs };
  };

  it('gives the build of agent-base alone the authority for the tokens of the node mirror', async () => {
    vi.stubEnv('SSL_CERT_DIR', '');
    const sources = {
      ...PUBLIC_SOURCES,
      nodeImageMirror: 'mirror.example.com/library/node',
      mirrorCa: { pem: 'the company root\n', certificates: [] },
    };
    const t = setup(undefined, undefined, { sources });
    await t.images.ensureAgentBase(sdk, t.context);
    await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context);
    expect(t.buildctl.trusted).toEqual([
      { dirs: expect.stringContaining('devailoop-mirror-ca-'), ca: 'the company root\n' },
      { dirs: '', ca: null },
    ]);
    expect(existsSync(t.buildctl.trusted[0]!.dirs!)).toBe(false);

    // A folder the runner already reads stays.
    vi.stubEnv('SSL_CERT_DIR', '/etc/own-certs');
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    expect(t.buildctl.trusted[2]!.dirs).toMatch(/certs:\/etc\/own-certs$/);
    vi.unstubAllEnvs();
  });

  it('builds agent-base once for a recipe, and again for a new SDK version', async () => {
    const t = setup();
    const first = await t.images.ensureAgentBase(sdk, t.context);
    expect(first).toEqual({ built: true, image: 'devailoop-agent-base', skipped: false });
    const digest = await t.images.baseImageId();
    expect(digest).toMatch(/^sha256:/);
    expect(t.checked).toEqual([`reg:5000/dl/inst/devailoop-agent-base@${digest}`]);
    expect(await t.images.ensureAgentBase(sdk, t.context)).toEqual({
      built: true,
      image: 'devailoop-agent-base',
      skipped: true,
    });
    expect(t.buildctl.calls).toHaveLength(1);
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    expect(t.buildctl.calls).toHaveLength(2);
    expect(await t.images.baseImageId()).not.toBe(digest);
    const recipe = agentBaseRecipe(agentBaseDockerfile(sdk), agentBaseDir);
    expect(recipe).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds agent-base again, from the mirror, when an npm mirror is named', async () => {
    const reg = fakeRegistry();
    await setup(reg).images.ensureAgentBase(sdk, setup(reg).context);
    const mirrored = setup(reg, undefined, { sources: { npmRegistry: 'https://npm.example.com' } });
    expect(await mirrored.images.ensureAgentBase(sdk, mirrored.context)).toMatchObject({ skipped: false });
    expect(mirrored.buildctl.calls).toHaveLength(1);
  });

  it('says where it fetched from when a build of agent-base from mirrors fails', async () => {
    const mirrored = setup(fakeRegistry(), { code: 1 }, { sources: { npmRegistry: 'https://npm.example.com' } });
    expect(await mirrored.images.ensureAgentBase(sdk, mirrored.context)).toEqual({
      built: false,
      reason: expect.stringMatching(/^buildctl build failed[^]*- npm packages: https:\/\/npm\.example\.com /),
    });
  });

  it('builds an Environment on the digest of agent-base, checks it and tags it by its Dockerfile', async () => {
    const t = setup();
    expect(
      await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context),
    ).toMatchObject({
      built: false,
    });
    await t.images.ensureAgentBase(sdk, t.context);
    const base = (await t.images.baseImageId())!;
    const reply = await t.images.buildEnvironmentImage(
      { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' },
      t.context,
    );
    expect(reply).toMatchObject({ built: true, baseImageId: base });
    const image = (reply as { image: string }).image;
    expect(image).toMatch(/^devailoop-env-3:[0-9a-f]{12}$/);
    const args = t.buildctl.calls.at(-1)!.join(' ');
    expect(args).toContain(`docker-image://reg:5000/dl/inst/devailoop-agent-base@${base}`);
    expect(args).toContain('label:devailoop.owner=owner-1');
    expect(await t.images.reference(image)).toMatch(/^reg:5000\/dl\/inst\/devailoop-env-3@sha256:/);
    expect(await t.images.environmentImageProblem(image, 3, 'P')).toBeNull();
    expect(await t.images.environmentImageProblem(image, 4, 'P')).toMatch(/not built by the runner/);
    expect(await t.images.environmentImageProblem('devailoop-env-3:ffffffffffff', 3, 'P')).toMatch(
      /not in the registry/,
    );
  });

  it('does not run, and builds again, an older image of its own that a tag was moved back to', async () => {
    const t = setup();
    await t.images.ensureAgentBase(sdk, t.context);
    const older = (await t.reg.client.manifest('dl/inst/devailoop-agent-base', 'current'))!;
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    const newer = (await t.images.baseImageId())!;
    expect(newer).not.toBe(older.digest);
    await t.reg.client.tag('dl/inst/devailoop-agent-base', 'current', older);
    expect(await t.images.baseImageId()).toBeNull();
    expect(await t.images.reference('devailoop-agent-base')).toBeNull();
    expect(await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context)).toMatchObject({
      skipped: false,
    });
    expect(await t.images.baseImageId()).not.toBe(older.digest);
  });

  it('does not run an Environment tag moved back to an older image, and is usable again after a rebuild', async () => {
    const t = setup();
    await t.images.ensureAgentBase(sdk, t.context);
    const first = (await t.images.buildEnvironmentImage(
      { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n# a\n' },
      t.context,
    )) as { image: string };
    const older = (await t.reg.client.manifest('dl/inst/devailoop-env-3', first.image.split(':')[1]!))!;
    const second = (await t.images.buildEnvironmentImage(
      { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n# b\n' },
      t.context,
    )) as { image: string };
    await t.reg.client.tag('dl/inst/devailoop-env-3', second.image.split(':')[1]!, older);
    expect(await t.images.environmentImageProblem(second.image, 3, 'P')).toMatch(/Rebuild the Project's Environment/);
    expect(await t.images.reference(second.image)).toBeNull();
    await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n# b\n' }, t.context);
    expect(await t.images.environmentImageProblem(second.image, 3, 'P')).toBeNull();
  });

  it('does not build an Environment on an agent base someone else pushed to current', async () => {
    const record = createImageRecord();
    const t = setup(undefined, undefined, { record });
    await t.images.ensureAgentBase(sdk, t.context);
    const foreign = t.reg.put('dl/inst/devailoop-agent-base', 'current', { 'devailoop.owner': 'owner-1' });
    const before = t.buildctl.calls.length;
    const reply = await t.images.buildEnvironmentImage(
      { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' },
      t.context,
    );
    expect(reply).toMatchObject({ built: false, reason: expect.stringMatching(/not the image this runner built/) });
    expect(t.buildctl.calls).toHaveLength(before);
    expect(t.buildctl.calls.flat().join(' ')).not.toContain(foreign.digest);
    const tag = environmentHash('FROM devailoop-agent-base\n');
    expect(record.get('dl/inst/devailoop-env-3', tag)).toBeUndefined();
    // After the base is rebuilt, the Environment builds on the runner's own.
    await t.images.ensureAgentBase(sdk, t.context);
    const base = (await t.images.baseImageId())!;
    expect(base).not.toBe(foreign.digest);
    expect(
      await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context),
    ).toMatchObject({ built: true, baseImageId: base });
  });

  it('refuses a build whose candidate tag was swapped after the push, and records nothing', async () => {
    const record = createImageRecord();
    const t = setup(undefined, { code: 0, swap: true }, { record });
    const reply = await t.images.ensureAgentBase(sdk, t.context);
    expect(reply).toMatchObject({ built: false, reason: expect.stringMatching(/now holds another image/) });
    expect(record.get('dl/inst/devailoop-agent-base', 'current')).toBeUndefined();
    expect(t.checked).toEqual([]);
    expect(await t.images.baseImageId()).toBeNull();
  });

  describe('the screenshot image', () => {
    const upstream = 'ghcr.io/acme/devailoop-screenshot:1.2.3';
    const signed = `sha256:${'a'.repeat(64)}`;
    const verified = () => ({ verifyScreenshotImage: async () => ({ digest: signed }) });
    const never = new AbortController().signal;

    it('copies it into the registry once, verified, by the digest the signature is on', async () => {
      const t = setup(undefined, undefined, verified());
      const pulling = [] as number[];
      const first = await t.images.screenshotImage(upstream, () => pulling.push(1), never);
      expect(first).toMatchObject({
        reference: expect.stringMatching(/^reg:5000\/dl\/inst\/devailoop-screenshot@sha256:/),
      });
      expect(pulling).toHaveLength(1);
      const args = t.buildctl.calls.at(-1)!;
      expect(args).toContain(`label:devailoop.screenshot.source=${signed}`);
      expect(args).toContain('label:devailoop.owner=owner-1');
      expect(args.at(-1)).toMatch(/name=reg:5000\/dl\/inst\/devailoop-screenshot:candidate-/);
      expect(t.logs.join('\n')).toContain(`copying ghcr.io/acme/devailoop-screenshot@${signed}`);
      expect(await t.reg.client.manifest('dl/inst/devailoop-screenshot', '1.2.3')).not.toBeNull();
      const again = await t.images.screenshotImage(upstream, () => pulling.push(1), never);
      expect(again).toMatchObject({ reference: (first as { reference: string }).reference, pulledMs: null });
      expect(pulling).toHaveLength(1);
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('copies it again when the image the runner is set to use is from another owner at the same version', async () => {
      const t = setup(undefined, undefined, verified());
      await t.images.screenshotImage(upstream, () => {}, never);
      const other = 'ghcr.io/other/devailoop-screenshot:1.2.3';
      await t.images.screenshotImage(other, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
      expect(t.buildctl.calls.at(-1)).toContain(`label:devailoop.screenshot.image=${other}`);
      await t.images.screenshotImage(other, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
    });

    it('says why when the signature is not good, and tries again the next time', async () => {
      let good = false;
      const t = setup(undefined, undefined, {
        verifyScreenshotImage: async () => (good ? { digest: signed } : { problem: 'no good' }),
      });
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toEqual({ problem: 'no good' });
      expect(t.buildctl.calls).toHaveLength(0);
      good = true;
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toMatchObject({ pulledMs: expect.any(Number) });
    });

    it('copies a pinned image again when the copy is of another digest, and refuses a mismatch', async () => {
      const t = setup(undefined, undefined, verified());
      await t.images.screenshotImage(upstream, () => {}, never);
      const other = `sha256:${'b'.repeat(64)}`;
      expect(await t.images.screenshotImage(`${upstream}@${other}`, () => {}, never)).toEqual({
        problem: `${upstream} is pinned to ${other}, but the signature is on ${signed}`,
      });
      const pinned = `${upstream}@${signed}`;
      await t.images.screenshotImage(pinned, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
      expect(await t.reg.client.tags('dl/inst/devailoop-screenshot')).toContain(`pinned-${'a'.repeat(12)}`);
      await t.images.screenshotImage(pinned, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
    });

    it('does not run a tag another runner made', async () => {
      const t = setup(undefined, undefined, verified());
      t.reg.put('dl/inst/devailoop-screenshot', '1.2.3', { 'devailoop.owner': 'someone-else' });
      await t.images.screenshotImage(upstream, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('goes on with the copy when the wait is given up, and the next request finds it', async () => {
      const t = setup(undefined, undefined, verified());
      const controller = new AbortController();
      const waiting = t.images.screenshotImage(upstream, () => {}, controller.signal);
      controller.abort();
      expect(await waiting).toMatchObject({ problem: expect.stringContaining('given up') });
      await vi.waitFor(async () =>
        expect(await t.reg.client.manifest('dl/inst/devailoop-screenshot', '1.2.3')).not.toBeNull(),
      );
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toMatchObject({ pulledMs: null });
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('is shared by requests that arrive during the copy', async () => {
      const t = setup(undefined, undefined, verified());
      const [a, b] = await Promise.all([
        t.images.screenshotImage(upstream, () => {}, never),
        t.images.screenshotImage(upstream, () => {}, never),
      ]);
      expect(a).toMatchObject({ reference: (b as { reference: string }).reference });
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('keeps the copy it is set to use when pruning, and removes its own older ones', async () => {
      const t = setup(undefined, undefined, { ...verified(), screenshotReference: () => upstream });
      await t.images.screenshotImage(upstream, () => {}, never);
      await t.images.screenshotImage('ghcr.io/acme/devailoop-screenshot:1.2.2', () => {}, never);
      t.reg.put('dl/inst/devailoop-screenshot', 'candidate-x', { 'devailoop.owner': 'owner-1' });
      expect(await t.images.pruneEnvironmentImages({})).toMatchObject({
        removed: expect.arrayContaining(['devailoop-screenshot:1.2.2']),
      });
      const left = await t.reg.client.tags('dl/inst/devailoop-screenshot');
      expect(left).toEqual(expect.arrayContaining(['1.2.3', 'candidate-x']));
      expect(left).not.toContain('1.2.2');
    });
  });

  it('labels what it builds with the bound instance and finds the images of another one', async () => {
    let bound: string | undefined;
    const t = setup(undefined, undefined, { instance: () => bound });
    bound = 'instance-a';
    await t.images.ensureAgentBase(sdk, t.context);
    expect(t.buildctl.calls.at(-1)!.join(' ')).toContain('label:devailoop.instance=instance-a');
    await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context);
    expect(await t.images.otherInstances('instance-a')).toEqual([]);
    expect(await t.images.otherInstances('instance-b')).toEqual(['instance-a']);
    // The image of another instance is refused for a Project, too.
    bound = 'instance-b';
    expect(
      await t.images.environmentImageProblem(
        `devailoop-env-3:${(await t.reg.client.tags('dl/inst/devailoop-env-3')).find((tag) => !tag.startsWith('candidate'))}`,
        3,
        'P',
      ),
    ).toMatch(/another DevAILoop instance/);
  });

  describe('a registry that cannot be read when the runner is bound', () => {
    /** Another instance's Environment image is in the path, and the registry fails while `down` says so. */
    function sharedPath(call: 'repositories' | 'tags' | 'manifest' | 'labels' = 'repositories') {
      const reg = fakeRegistry();
      reg.put('dl/inst/devailoop-env-7', 'abc', { 'devailoop.instance': 'instance-a', 'devailoop.owner': 'owner-1' });
      const registry = { down: true };
      const real = reg.client[call] as (...args: unknown[]) => Promise<unknown>;
      reg.client[call] = (async (...args: unknown[]) => {
        if (registry.down) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
        return real(...args);
      }) as never;
      const warned: string[] = [];
      const t = setup(reg, undefined, { instance: () => 'instance-b', warn: (line) => void warned.push(line) });
      return { ...t, registry, warned };
    }

    it.each(['repositories', 'tags', 'manifest', 'labels'] as const)(
      'warns, once, that the check was not made when %s fails',
      async (call) => {
        const t = sharedPath(call);
        expect(await t.images.otherInstances('instance-b')).toEqual([]);
        await t.images.otherInstances('instance-b');
        expect(t.warned).toHaveLength(1);
        expect(t.warned[0]).toContain('reg:5000 could not be checked');
        expect(t.warned[0]).toContain('connect ECONNREFUSED');
      },
    );

    it('warns that a registry which does not list its repositories cannot be checked', async () => {
      const t = sharedPath();
      t.registry.down = false;
      t.reg.client.repositories = async () => null;
      expect(await t.images.otherInstances('instance-b')).toEqual([]);
      expect(t.warned).toEqual([expect.stringContaining('does not list its repositories')]);
    });

    it('checks again before a build, and refuses it when another instance is there', async () => {
      const t = sharedPath();
      await t.images.otherInstances('instance-b');
      t.registry.down = false;
      const reply = await t.images.ensureAgentBase(sdk, t.context);
      expect(reply).toMatchObject({ built: false, reason: expect.stringContaining('instance-a') });
      expect(t.buildctl.calls).toHaveLength(0);
      expect(t.warned.at(-1)).toContain('instance-a');
    });

    it('checks again before pruning, and removes nothing when another instance is there', async () => {
      const t = sharedPath();
      await t.images.otherInstances('instance-b');
      t.registry.down = false;
      expect(await t.images.pruneEnvironmentImages({})).toEqual({ removed: [] });
      expect(t.reg.removed).toEqual([]);
    });

    it('builds again once the other instance’s images are gone', async () => {
      const t = sharedPath();
      t.registry.down = false;
      expect((await t.images.ensureAgentBase(sdk, t.context))?.built).toBe(false);
      t.reg.repos.delete('dl/inst/devailoop-env-7');
      expect((await t.images.ensureAgentBase(sdk, t.context))?.built).toBe(true);
    });

    it('does not hold up a build while the check still cannot be made', async () => {
      const t = sharedPath();
      await t.images.otherInstances('instance-b');
      expect((await t.images.ensureAgentBase(sdk, t.context))?.built).toBe(true);
      expect(t.warned).toHaveLength(1);
    });

    it('looks only until the path was once read in full', async () => {
      const reg = fakeRegistry();
      const listed = vi.spyOn(reg.client, 'repositories');
      const t = setup(reg, undefined, { instance: () => 'instance-b' });
      await t.images.otherInstances('instance-b');
      await t.images.ensureAgentBase(sdk, t.context);
      expect(listed).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves the image alone when the sandbox check fails', async () => {
    const t = setup(undefined, undefined, { checkSandbox: async () => ({ available: false, reason: 'no bwrap' }) });
    const reply = await t.images.ensureAgentBase(sdk, t.context);
    expect(reply).toMatchObject({ built: false, reason: expect.stringContaining('no bwrap') });
    expect(await t.images.baseImageId()).toBeNull();
  });

  it('says why a build failed, naming memory when a step was killed', async () => {
    const t = setup(undefined, { code: 1, text: 'process did not complete successfully: exit code: 137\n' });
    expect(await t.images.ensureAgentBase(sdk, t.context)).toMatchObject({
      built: false,
      reason: expect.stringContaining('ran out of memory'),
    });
    const plain = setup(undefined, { code: 1 });
    expect(await plain.images.ensureAgentBase(sdk, plain.context)).toMatchObject({
      built: false,
      reason: expect.stringContaining('exit code 1'),
    });
  });

  it('prunes old Environment and agent-base images, never a kept, current or used one', async () => {
    const t = setup(undefined, undefined, { imagesInUse: async () => [] });
    const { reg } = t;
    const owned = { 'devailoop.owner': 'owner-1' };
    const repo = 'dl/inst/devailoop-env-3';
    reg.put(repo, 'aaaaaaaaaaaa', owned);
    reg.put(repo, 'bbbbbbbbbbbb', owned);
    reg.put(repo, 'cccccccccccc', owned);
    reg.put(repo, 'candidate-1', owned);
    reg.put(repo, 'dddddddddddd', { 'devailoop.owner': 'someone-else' });
    reg.put('dl/inst/devailoop-env-4', 'eeeeeeeeeeee', owned);
    reg.put('other/devailoop-env-5', 'ffffffffffff', owned);
    reg.put('dl/inst/devailoop-agent-base', 'old', owned);
    reg.put('dl/inst/devailoop-agent-base', 'current', owned);
    const used = (await reg.client.manifest(repo, 'cccccccccccc'))!.digest;
    const pruner = setup(reg, undefined, { imagesInUse: async () => [`reg:5000/${repo}@${used}`] });
    const result = await pruner.images.pruneEnvironmentImages({ '3': ['devailoop-env-3:aaaaaaaaaaaa'] });
    expect(result.removed.sort()).toEqual([
      'devailoop-agent-base:old',
      'devailoop-env-3:bbbbbbbbbbbb',
      'devailoop-env-4:eeeeeeeeeeee',
    ]);
    expect(await reg.client.tags(repo)).toEqual(['aaaaaaaaaaaa', 'cccccccccccc', 'candidate-1', 'dddddddddddd']);
    expect(await reg.client.tags('other/devailoop-env-5')).toEqual(['ffffffffffff']);
  });

  it('prunes the old images of real builds, which each left a candidate tag', async () => {
    const t = setup();
    const df = (n: number) => `FROM devailoop-agent-base\nRUN echo ${n}\n`;
    await t.images.ensureAgentBase(sdk, t.context);
    const first = (await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: df(1) }, t.context)) as {
      image: string;
    };
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    const second = (await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: df(2) }, t.context)) as {
      image: string;
    };
    const result = await t.images.pruneEnvironmentImages({ '3': [second.image] });
    expect(result.removed).toContain(first.image);
    expect(result.removed.some((name) => name.startsWith('devailoop-agent-base:recipe-'))).toBe(true);
    expect(await t.images.reference(second.image)).not.toBeNull();
    expect(await t.images.reference(first.image)).toBeNull();
    expect(await t.images.baseImageId()).not.toBeNull();
  });

  it('resolves the bare agent-base name to its current image', async () => {
    const t = setup();
    expect(await t.images.reference('devailoop-agent-base')).toBeNull();
    await t.images.ensureAgentBase(sdk, t.context);
    expect(await t.images.reference('devailoop-agent-base')).toMatch(
      /^reg:5000\/dl\/inst\/devailoop-agent-base@sha256:/,
    );
  });

  it('says so when the registry does not allow deleting', async () => {
    const reg = fakeRegistry({ deletable: false });
    reg.put('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', { 'devailoop.owner': 'owner-1' });
    const t = setup(reg);
    expect(await t.images.pruneEnvironmentImages({})).toEqual({ removed: [] });
    expect(t.logs.join('\n')).toMatch(/does not allow deleting/);
  });

  it('removes only candidates no real tag shares', async () => {
    const t = setup();
    const own = { 'devailoop.owner': 'owner-1' };
    const manifest = t.reg.put('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', own);
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-1', own, manifest);
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-2', own);
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-3', { 'devailoop.owner': 'someone-else' });
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-4', {});
    expect(await t.images.removeLeftoverCandidates()).toBe(1);
    expect(await t.reg.client.tags('dl/inst/devailoop-env-3')).toEqual([
      'aaaaaaaaaaaa',
      'candidate-1',
      'candidate-3',
      'candidate-4',
    ]);
  });

  describe('an image someone else pushed to a tag of the runner', () => {
    const forged = { 'devailoop.owner': 'owner-1', 'devailoop.environment': '3' };

    it('is not used for agent-base: the build is not skipped and no session gets the foreign digest', async () => {
      const t = setup();
      await t.images.ensureAgentBase(sdk, t.context);
      const mine = (await t.images.baseImageId())!;
      const recipe = agentBaseRecipe(agentBaseDockerfile(sdk), agentBaseDir);
      const foreign = t.reg.put('dl/inst/devailoop-agent-base', 'current', {
        'devailoop.owner': 'owner-1',
        'devailoop.recipe': recipe,
      });
      expect(foreign.digest).not.toBe(mine);
      expect(await t.images.baseImageId()).toBeNull();
      expect(await t.images.reference('devailoop-agent-base')).toBeNull();
      const reply = await t.images.ensureAgentBase(sdk, t.context);
      expect(reply).toMatchObject({ built: true, skipped: false });
      expect(t.buildctl.calls).toHaveLength(2);
      expect(await t.images.baseImageId()).not.toBe(foreign.digest);
    });

    it('is refused for an Environment, even with the right labels', async () => {
      const t = setup();
      await t.images.ensureAgentBase(sdk, t.context);
      const reply = await t.images.buildEnvironmentImage(
        { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' },
        t.context,
      );
      const image = (reply as { image: string }).image;
      const foreign = t.reg.put('dl/inst/devailoop-env-3', image.split(':')[1]!, forged);
      expect(await t.images.environmentImageProblem(image, 3, 'P')).toMatch(/not built by this runner/);
      expect(await t.images.reference(image)).toBeNull();
      expect(foreign.digest).toMatch(/^sha256:/);
    });

    it('is refused for an Environment when its owner label is empty or another, even if its digest were recorded', async () => {
      const record = createImageRecord();
      const t = setup(undefined, undefined, { record });
      for (const owner of [{} as Record<string, string>, { 'devailoop.owner': 'other' }]) {
        const foreign = t.reg.put('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', {
          'devailoop.environment': '3',
          ...owner,
        });
        record.set('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', foreign.digest);
        expect(await t.images.environmentImageProblem('devailoop-env-3:aaaaaaaaaaaa', 3, 'P')).toMatch(
          /not built by this runner/,
        );
      }
    });

    it('is not run for the screenshot tool, and the copy is made again', async () => {
      const upstream = 'ghcr.io/acme/devailoop-screenshot:1.2.3';
      const signed = `sha256:${'a'.repeat(64)}`;
      const t = setup(undefined, undefined, { verifyScreenshotImage: async () => ({ digest: signed }) });
      const never = new AbortController().signal;
      const first = (await t.images.screenshotImage(upstream, () => {}, never)) as { reference: string };
      const foreign = t.reg.put('dl/inst/devailoop-screenshot', '1.2.3', {
        'devailoop.owner': 'owner-1',
        'devailoop.screenshot.image': 'ghcr.io/acme/devailoop-screenshot:1.2.3',
        'devailoop.screenshot.source': signed,
      });
      const second = (await t.images.screenshotImage(upstream, () => {}, never)) as { reference: string };
      expect(t.buildctl.calls).toHaveLength(2);
      expect(second.reference).not.toContain(foreign.digest);
      expect(second.reference).not.toBe(first.reference);
    });

    it('is not run for the screenshot tool when the signed digest has changed since the copy', async () => {
      const upstream = 'ghcr.io/acme/devailoop-screenshot:1.2.3';
      let signed = `sha256:${'a'.repeat(64)}`;
      const t = setup(undefined, undefined, { verifyScreenshotImage: async () => ({ digest: signed }) });
      const never = new AbortController().signal;
      await t.images.screenshotImage(upstream, () => {}, never);
      await t.images.screenshotImage(upstream, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(1);
      signed = `sha256:${'b'.repeat(64)}`;
      await t.images.screenshotImage(upstream, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
      expect(t.buildctl.calls.at(-1)).toContain(`label:devailoop.screenshot.source=${signed}`);
    });
  });

  it('rebuilds once the images of a release that had no record, and keeps the record across a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'k8s-record-'));
    try {
      const file = join(dir, 'images.json');
      const reg = fakeRegistry();
      const labels = {
        'devailoop.owner': 'owner-1',
        'devailoop.recipe': agentBaseRecipe(agentBaseDockerfile(sdk), agentBaseDir),
      };
      reg.put('dl/inst/devailoop-agent-base', 'current', labels);
      const before = setup(reg, undefined, { record: createImageRecord(file) });
      expect(await before.images.ensureAgentBase(sdk, before.context)).toMatchObject({ skipped: false });
      expect(before.buildctl.calls).toHaveLength(1);
      const after = setup(reg, undefined, { record: createImageRecord(file) });
      expect(await after.images.ensureAgentBase(sdk, after.context)).toMatchObject({ skipped: true });
      expect(after.buildctl.calls).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the registry client', () => {
  it('answers a token challenge and then lists tags, following the next link', async () => {
    const seen: string[] = [];
    const client = createRegistryClient({
      host: 'r:5000',
      insecure: true,
      auth: { username: 'u', password: 'p' },
      fetch: async (url, init) => {
        seen.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.startsWith('http://auth/')) return Response.json({ token: 'T' });
        const headers = init?.headers as Record<string, string> | undefined;
        if (headers?.authorization !== 'Bearer T')
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate': 'Bearer realm="http://auth/token",service="reg",scope="repository:a/b:pull"',
            },
          });
        const path = new URL(url).pathname;
        const second = url.includes('last=');
        if (path === '/v2/a/b/tags/list')
          return second
            ? Response.json({ tags: ['y'] })
            : new Response(JSON.stringify({ tags: ['x'] }), {
                headers: { link: '</v2/a/b/tags/list?n=1000&last=x>; rel="next"' },
              });
        if (path === '/v2/_catalog')
          return second
            ? Response.json({ repositories: ['r2'] })
            : new Response(JSON.stringify({ repositories: ['r1'] }), {
                headers: { link: '<http://r:5000/v2/_catalog?n=1000&last=r1>; rel="next"' },
              });
        return new Response('', { status: 404 });
      },
    });
    expect(await client.tags('a/b')).toEqual(['x', 'y']);
    expect(await client.repositories()).toEqual(['r1', 'r2']);
  });

  it('does not read a registry that fails as one with no labels or no list', async () => {
    const client = createRegistryClient({
      host: 'r',
      fetch: async (url) => new Response('', { status: url.includes('_catalog') ? 429 : 500 }),
    });
    const manifest = {
      body: Buffer.from(JSON.stringify({ config: { digest: `sha256:${'0'.repeat(64)}` } })),
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: '',
    };
    await expect(client.labels('a', manifest)).rejects.toThrow('answered 500');
    await expect(client.repositories()).rejects.toThrow('answered 429');
  });

  it('works out a digest from the bytes and tells deleting is not allowed', async () => {
    const body = JSON.stringify({ schemaVersion: 2 });
    const client = createRegistryClient({
      host: 'r',
      fetch: async (url, init) =>
        init?.method === 'DELETE'
          ? new Response('', { status: 405 })
          : url.endsWith('/missing')
            ? new Response('', { status: 404 })
            : new Response(body, { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' } }),
    });
    expect((await client.manifest('a', 'latest'))?.digest).toBe(digestOf(Buffer.from(body)));
    expect(await client.manifest('a', 'missing')).toBeNull();
    expect(await client.remove('a', `sha256:${'0'.repeat(64)}`)).toBe('unsupported');
  });
});

describe("keeping Projects' builds apart in the one BuildKit", () => {
  const build = (t: ReturnType<typeof setupApart>, projectId: number) =>
    t.images.buildEnvironmentImage({ projectId, dockerfile: 'FROM devailoop-agent-base\n' }, t.context);

  function setupApart(shared?: {
    reg: ReturnType<typeof fakeRegistry>;
    buildctl: ReturnType<typeof fakeBuildctl>;
    record: ReturnType<typeof createImageRecord>;
  }) {
    const reg = shared?.reg ?? fakeRegistry();
    const buildctl = shared?.buildctl ?? fakeBuildctl(reg);
    const record = shared?.record ?? createImageRecord();
    const logs: string[] = [];
    const images = createKubernetesImages({
      registry: reg.client,
      host: 'reg:5000',
      path: 'dl/inst',
      buildkitAddress: 'tcp://b:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      runBuildctl: buildctl.run,
      checkSandbox: async () => ({ available: true }),
      imagesInUse: async () => [],
      record,
      log: (line) => void logs.push(line),
    });
    const said: string[] = [];
    const context = { say: (text: string) => void said.push(text), signal: new AbortController().signal };
    return { reg, buildctl, images, said, context, record, logs };
  }

  /** A base image the runner built, which Environment builds start from. */
  async function withBase() {
    const t = setupApart();
    await t.images.ensureAgentBase(sdk, t.context);
    t.buildctl.upkeep.commands.length = 0;
    t.said.length = 0;
    return t;
  }

  it('clears the whole cache before the first build, and between builds of different Projects, not of one', async () => {
    const t = setupApart();
    await t.images.ensureAgentBase(sdk, t.context);
    expect(t.buildctl.upkeep.commands).toEqual(['prune', 'du']);
    expect(t.said.join('')).toContain('Clearing the build cache...');
    expect(t.buildctl.calls).toHaveLength(1);
    t.buildctl.upkeep.commands.length = 0;

    expect((await build(t, 3))?.built).toBe(true);
    expect(t.buildctl.upkeep.commands).toEqual(['prune', 'du']);
    await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n# b\n' }, t.context);
    expect(t.buildctl.upkeep.commands).toEqual(['prune', 'du']);
    expect((await build(t, 4))?.built).toBe(true);
    expect(t.buildctl.upkeep.commands).toEqual(['prune', 'du', 'prune', 'du']);
    await build(t, 3);
    expect(t.buildctl.upkeep.commands).toHaveLength(6);
    // The base is skipped when it is current: that clears nothing.
    await t.images.ensureAgentBase(sdk, t.context);
    expect(t.buildctl.upkeep.commands).toHaveLength(6);
  });

  it('clears again after a restart of the runner, which does not know whose build was last', async () => {
    const first = await withBase();
    await build(first, 3);
    first.buildctl.upkeep.commands.length = 0;
    // The same registry and BuildKit, a new runner process.
    const restarted = setupApart(first);
    await build(restarted, 3);
    expect(first.buildctl.upkeep.commands).toEqual(['prune', 'du']);
  });

  it('refuses the build, and clears again next time, when the cache cannot be shown to be empty', async () => {
    const t = await withBase();
    t.buildctl.upkeep.left = '{"ID":"abc","Mutable":true}\n';
    const refused = await build(t, 3);
    expect(refused).toEqual({
      built: false,
      reason: expect.stringContaining('This build was not started: the build cache could not be cleared'),
    });
    expect(t.said.join('')).toContain(
      'Try again in a few minutes. If this keeps happening, contact your DevAILoop operator.',
    );
    expect(t.buildctl.calls).toHaveLength(1);

    t.buildctl.upkeep.left = '';
    t.buildctl.upkeep.pruneCode = 1;
    t.buildctl.upkeep.pruneError = 'error: connection refused\n';
    expect((await build(t, 3))?.built).toBe(false);
    expect(t.buildctl.calls).toHaveLength(1);
    // The operator finds the cause in the runner's log.
    expect(t.logs.join('\n')).toContain('buildctl prune failed (exit code 1): error: connection refused');

    t.buildctl.upkeep.pruneCode = 0;
    expect((await build(t, 3))?.built).toBe(true);
  });
});

describe("reading what `buildctl du --format '{{json .}}'` prints", () => {
  it.each([
    ['nothing', '', 0],
    ['null for no records', 'null\n', 0],
    ['an empty array', '[]\n', 0],
    ['an array of one record', '[{"ID":"a","Size":1}]\n', 1],
    ['an array of two', '[{"ID":"a"},{"ID":"b"}]', 2],
    ['an object a line', '{"ID":"a"}\n{"ID":"b"}\n{"ID":"c"}\n', 3],
    ['one object', '{"ID":"a"}\n', 1],
  ])('counts %s', (_name, text, records) => {
    expect(buildctlDuRecords(text)).toBe(records);
  });

  it.each(['ID  RECLAIMABLE  SIZE\nabc  true  1MB\n', '{"ID":"a"}\nnot json\n', '3\n'])(
    'cannot tell %j, which is a refusal, not an empty cache',
    (text) => {
      expect(buildctlDuRecords(text)).toBeNull();
    },
  );
});

describe('removing leftover candidates from a registry that fails', () => {
  function sweeping(registry: RegistryClient, host: string, leftoverTimeLimitMs?: number) {
    const warnings: string[] = [];
    const images = createKubernetesImages({
      registry,
      host,
      path: '',
      buildkitAddress: 'tcp://b:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      checkSandbox: async () => ({ available: true }),
      imagesInUse: async () => [],
      leftoverTimeLimitMs,
      warn: (line) => void warnings.push(line),
    });
    return { images, warnings };
  }

  it('gives up on one that accepts the connection and never answers', async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => void sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const t = sweeping(createRegistryClient({ host, insecure: true }), host, 200);
      expect(await t.images.removeLeftoverCandidates()).toBe(0);
      expect(sockets.length).toBeGreaterThan(0);
      expect(t.warnings).toEqual([expect.stringContaining(`${host}: it did not answer within 0.2 seconds.`)]);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  it('counts what it removed before the registry failed', async () => {
    const reg = fakeRegistry();
    reg.put('devailoop-env-3', 'candidate-1', { 'devailoop.owner': 'owner-1' });
    reg.put('devailoop-env-3', 'candidate-2', { 'devailoop.owner': 'owner-1' });
    let deletes = 0;
    const t = sweeping(
      {
        ...reg.client,
        remove: async () => {
          if (++deletes > 1) throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
          return 'removed';
        },
      },
      'reg:5000',
    );
    expect(await t.images.removeLeftoverCandidates()).toBe(1);
    expect(t.warnings).toEqual([expect.stringContaining('reg:5000: socket hang up.')]);
  });

  it('asks for no manifest of a repository that has no candidate', async () => {
    const reg = fakeRegistry();
    reg.put('devailoop-env-3', 'aaaaaaaaaaaa', { 'devailoop.owner': 'owner-1' });
    const manifest = vi.spyOn(reg.client, 'manifest');
    const t = sweeping(reg.client, 'reg:5000');
    expect(await t.images.removeLeftoverCandidates()).toBe(0);
    expect(manifest).not.toHaveBeenCalled();
    expect(t.warnings).toEqual([]);
  });

  it('names the failure of each address a name has', () => {
    const errors = [new Error('connect ECONNREFUSED ::1:5000'), new Error('connect ECONNREFUSED 127.0.0.1:5000')];
    expect(registryFailure(new TypeError('fetch failed', { cause: new AggregateError(errors) }))).toBe(
      'connect ECONNREFUSED ::1:5000, connect ECONNREFUSED 127.0.0.1:5000',
    );
  });
});
