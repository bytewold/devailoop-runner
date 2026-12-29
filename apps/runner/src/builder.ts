import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentContainerSettings } from './docker-args';
import { baseImageId } from './images';
import type { RegistryTrust } from './mirrors';
import { MEMORY_EVENTS_COMMAND, oomKillCount } from './out-of-memory';
import type { Docker } from './docker-cli';

const run = promisify(execFile);

/** Pulling BuildKit the first time can take longer than a `docker` command usually may. */
const PREPARE_TIMEOUT_MS = 10 * 60 * 1000;

/** The cache one builder keeps, in MB: 2000 kept, no free-space rule, at most 10000 (the same form as the chart's BuildKit). */
const BUILDKITD_FLAGS = '--oci-worker-gc-keepstorage 2000,0,10000';

/**
 * The variable of a builder's container that holds a hash of the registry trust it was made with, so that a builder
 * made with another authority, or for another registry, can be told from one that is as the settings are now.
 */
const TRUST_VARIABLE = 'DEVAILOOP_BUILDKITD_TRUST';

const trustHash = (trust: RegistryTrust | null) =>
  trust
    ? createHash('sha256')
        .update(JSON.stringify([trust.registry, trust.ca]))
        .digest('hex')
    : '';

/**
 * Makes the builder with a BuildKit configuration that trusts `trust.ca` for that one registry. buildx reads both
 * files while it makes the builder and copies them into its container, so they are removed straight afterwards.
 */
async function withTrustArgs<T>(trust: RegistryTrust | null, work: (args: string[]) => Promise<T>): Promise<T> {
  if (!trust) return work([]);
  const dir = await mkdtemp(join(tmpdir(), 'devailoop-buildkitd-'));
  try {
    const ca = join(dir, 'ca.pem');
    const config = join(dir, 'buildkitd.toml');
    await writeFile(ca, trust.ca);
    await writeFile(config, `[registry.${JSON.stringify(trust.registry)}]\n  ca=[${JSON.stringify(ca)}]\n`);
    return await work(['--driver-opt', `env.${TRUST_VARIABLE}=${trustHash(trust)}`, '--buildkitd-config', config]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** The line buildx says its error in: the last `ERROR:` line, else the last line, since BuildKit's progress comes first. */
function errorLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const error = lines.findLast((line) => line.startsWith('ERROR:'));
  return (error ?? lines.at(-1) ?? 'no reason given').replace(/^ERROR:\s*/, '');
}

/** The name the runner's one shared builder had before each Project got its own (DAIL-2685); it is removed at start. */
export const legacyBuilderName = (owner: string) => `devailoop-${owner.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}`;

/**
 * What the names of a runner's builders start with: its owner (its data volume), cut short, and a hash of the whole of
 * it, so runners of different Organisations on one Docker host never share a builder, and two long names that
 * start alike are still apart.
 */
const builderPrefix = (owner: string) =>
  `devailoop-${owner.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 30)}-${createHash('sha256').update(owner).digest('hex').slice(0, 8)}`;

/**
 * The buildx builder one Project's Environment builds run in. `RUN --mount=type=cache` mounts and layers are shared
 * by every build a builder runs, so a Project's builds get a builder, with its own state, that no other Project uses.
 */
export const projectBuilderName = (owner: string, projectId: number) => `${builderPrefix(owner)}-p${projectId}`;

/** The builder the runner's own build of devailoop-agent-base runs in: never a Project's. */
export const baseBuilderName = (owner: string) => `${builderPrefix(owner)}-base`;

/** The container buildx runs a `docker-container` builder in. */
const builderContainer = (name: string) => `buildx_buildkit_${name}0`;
const builderState = (name: string) => `${builderContainer(name)}_state`;

/**
 * How many processes the kernel has killed in the builder's container for want of memory, from its cgroup's
 * `memory.events` (cgroup v2, which Docker Desktop and current Linux distributions use), or null when that cannot
 * be read. A `RUN` step killed inside the builder counts here, though the builder itself keeps running.
 */
export async function builderOomKills(docker: Docker, name: string): Promise<number | null> {
  try {
    const events = await docker.exec(['exec', builderContainer(name), ...MEMORY_EVENTS_COMMAND]);
    return events.code === 0 ? oomKillCount(events.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the builder has run out of memory since `before`, the count `builderOomKills` gave before the build:
 * a step of the build was killed, or the builder's own container was (which Docker records, and which leaves
 * nothing to exec in).
 */
export async function builderRanOutOfMemory(docker: Docker, name: string, before: number | null): Promise<boolean> {
  const after = await builderOomKills(docker, name);
  if (after !== null && after > (before ?? 0)) return true;
  try {
    const inspected = await docker.exec([
      'container',
      'inspect',
      '--format',
      '{{.State.OOMKilled}}',
      builderContainer(name),
    ]);
    return inspected.code === 0 && inspected.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** The image the builder's container was made from, and the hash of its registry trust; null when it cannot be told. */
async function builderMade(docker: Docker, name: string): Promise<{ image: string; trust: string } | null> {
  try {
    const inspected = await docker.exec([
      'container',
      'inspect',
      '--format',
      '{{.Config.Image}} {{json .Config.Env}}',
      builderContainer(name),
    ]);
    const found = inspected.stdout.trim();
    if (inspected.code !== 0 || !found) return null;
    const space = found.indexOf(' ');
    if (space < 0) return { image: found, trust: '' };
    const env = (JSON.parse(found.slice(space + 1)) as string[] | null) ?? [];
    const variable = env.find((entry) => entry.startsWith(`${TRUST_VARIABLE}=`));
    return { image: found.slice(0, space), trust: variable?.slice(TRUST_VARIABLE.length + 1) ?? '' };
  } catch {
    return null;
  }
}

/** Whether two image references are the same, Docker Hub's `docker.io/` prefix aside. */
const sameImage = (a: string, b: string) => hubName(a) === hubName(b);
const hubName = (image: string) => image.replace(/^(docker\.io\/)?(library\/)?/, '');

/**
 * Makes sure the builder exists, runs, and has the container limits as they are now, so a builder
 * that was removed, stopped or made under other limits is put right before a build and never
 * builds unlimited. The `docker-container` driver has no process limit of its own, so every limit
 * is set with `docker update` on its container. `trust` is given for the builder of devailoop-agent-base alone,
 * which pulls the node image from a mirror: no Project's builder gets it. Returns why it cannot, or null.
 */
export async function ensureBuilder(
  docker: Docker,
  name: string,
  limits: AgentContainerSettings,
  log: (line: string) => void = () => {},
  trust: RegistryTrust | null = null,
) {
  const needs = `It needs ${limits.buildkitImage}, which is pulled from a registry (DEVAILOOP_BUILDKIT_IMAGE names another).`;
  const create = async () => {
    const created = await withTrustArgs(trust, (trustArgs) =>
      docker.exec([
        'buildx',
        'create',
        '--name',
        name,
        '--driver',
        'docker-container',
        '--driver-opt',
        `image=${limits.buildkitImage}`,
        // Replaces buildx's default flags, which allow the network.host entitlement; nothing is allowed here. BuildKit
        // prunes the builder's cache to this size while it runs.
        '--buildkitd-flags',
        BUILDKITD_FLAGS,
        ...trustArgs,
      ]),
    );
    return created.code === 0 ? null : `The builder ${name} could not be made: ${errorLine(created.stderr)}. ${needs}`;
  };
  const start = async () => {
    const started = await docker.exec(['buildx', 'inspect', '--bootstrap', name], { timeoutMs: PREPARE_TIMEOUT_MS });
    return started.code === 0
      ? null
      : `The builder ${name} could not be started: ${errorLine(started.stderr)}. ${needs}`;
  };
  // Only a builder buildx does not know is made; one it knows that cannot start shows why it cannot.
  const known = await docker.exec(['buildx', 'inspect', name]);
  if (known.code !== 0) {
    const problem = await create();
    if (problem) return problem;
  }
  const problem = await start();
  if (problem) return problem;

  // A builder keeps the image and the configuration it was made with, so one made before the image was pinned, under
  // another DEVAILOOP_BUILDKIT_IMAGE, or with another registry trust than the settings give now, is made again, keeping
  // its build cache. Nothing builds on it yet: this runs before a build.
  const made = await builderMade(docker, name);
  const outdated =
    made === null
      ? null
      : !sameImage(made.image, limits.buildkitImage)
        ? `The builder ${name} ran ${made.image}, not ${limits.buildkitImage}, so it is made again with ${limits.buildkitImage}`
        : made.trust !== trustHash(trust)
          ? `What the builder ${name} trusts for the node image's registry has changed (DEVAILOOP_NODE_IMAGE_MIRROR, DEVAILOOP_MIRROR_CA), so it is made again`
          : null;
  if (outdated) {
    log(`${outdated} (its build cache is kept).`);
    const removed = await docker.exec(['buildx', 'rm', '--keep-state', name]);
    if (removed.code !== 0)
      return `The builder ${name} could not be replaced: ${errorLine(removed.stderr)}. Remove it with "docker buildx rm ${name}".`;
    const remade = (await create()) ?? (await start());
    if (remade) return remade;
  }
  const updated = await docker.exec([
    'update',
    '--memory',
    limits.buildMemory,
    '--memory-swap',
    limits.buildMemory,
    '--pids-limit',
    String(limits.pids),
    '--cpu-shares',
    String(limits.cpuShares),
    ...(limits.cpus ? ['--cpus', limits.cpus] : []),
    builderContainer(name),
  ]);
  if (updated.code !== 0) return `The limits of the builder ${name} could not be set: ${firstLine(updated.stderr)}`;
  return null;
}

/** Stops a builder when its build is over, keeping its state (cache), so an idle Project's builder takes no memory. */
export async function stopBuilder(docker: Docker, name: string): Promise<void> {
  await docker.exec(['buildx', 'stop', name]).catch(() => {});
}

/** Removes a builder with its state. When buildx does not know it, its container and state volume are removed by name. */
export async function removeBuilder(docker: Docker, name: string): Promise<void> {
  const removed = await docker.exec(['buildx', 'rm', name]).catch(() => null);
  if (removed?.code === 0) return;
  await docker.exec(['rm', '--force', builderContainer(name)]).catch(() => {});
  await docker.exec(['volume', 'rm', '--force', builderState(name)]).catch(() => {});
}

interface BuilderContainer {
  /** The builder's name, as buildx knows it. */
  name: string;
  /** The Project it is the builder of, or 'base' for the one of devailoop-agent-base. */
  kind: number | 'base';
  running: boolean;
}

/** The runner's own builders as containers: the exact names `projectBuilderName` and `baseBuilderName` make, nothing else. */
async function ownBuilders(docker: Docker, owner: string): Promise<BuilderContainer[]> {
  const listed = await docker.exec([
    'ps',
    '--all',
    '--format',
    '{{.Names}} {{.State}}',
    '--filter',
    'name=buildx_buildkit_',
  ]);
  if (listed.code !== 0) return [];
  const prefix = `buildx_buildkit_${builderPrefix(owner)}-`;
  const found: BuilderContainer[] = [];
  for (const line of listed.stdout.split('\n')) {
    const [container, state] = line.trim().split(' ');
    if (!container?.startsWith(prefix) || !container.endsWith('0')) continue;
    const kind = container.slice(prefix.length, -1);
    const match = /^p([1-9][0-9]*)$/.exec(kind);
    if (kind !== 'base' && !match) continue;
    found.push({
      name: container.slice('buildx_buildkit_'.length, -1),
      kind: match ? Number(match[1]) : 'base',
      running: state === 'running',
    });
  }
  return found;
}

/**
 * Start of a runner: removes the builder every Project shared before DAIL-2685, which may hold cache a Project planted
 * (devailoop-agent-base gets a builder of its own), and stops the runner's builders a stopped runner left running.
 */
export async function removeLeftoverBuilders(docker: Docker, owner: string): Promise<void> {
  await removeBuilder(docker, legacyBuilderName(owner));
  for (const builder of await ownBuilders(docker, owner)) if (builder.running) await stopBuilder(docker, builder.name);
}

/** Removes the builders, with their state, of Projects that are not in `keep` (the Projects that still exist). */
export async function removeBuildersOfGoneProjects(
  docker: Docker,
  owner: string,
  keep: Record<string, string[]>,
  log: (line: string) => void = () => {},
): Promise<void> {
  for (const builder of await ownBuilders(docker, owner)) {
    if (builder.kind === 'base' || String(builder.kind) in keep) continue;
    log(`removing the builder ${builder.name}: Project ${builder.kind} is gone`);
    await removeBuilder(docker, builder.name);
  }
}

/** devailoop-agent-base as an OCI layout on disk, which a build can name as a context. */
export interface BaseExport {
  /** The id of the image exported. */
  id: string;
  dir: string;
  /** The digest of the layout's manifest, which pins the context. */
  digest: string;
}

/** Where exported layouts are kept: in the runner's own temporary directory, so nothing outlives its container. */
export const BASE_EXPORT_DIR = join(tmpdir(), 'devailoop-base-export');

const unpack = async (tar: string, dir: string) => void (await run('tar', ['-xf', tar, '-C', dir]));

/** The digest of the manifest `index.json` of an OCI layout lists first. */
async function layoutDigest(dir: string): Promise<string | null> {
  try {
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')) as { manifests?: { digest?: unknown }[] };
    const digest = index.manifests?.[0]?.digest;
    return typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

/**
 * Exports the base image, once for each id it has: a container builder cannot see Docker's local
 * images, so a build gets it as a layout the buildx client serves. Only the newest export is kept.
 * Returns the export, or why it could not be made.
 */
export async function exportBase(
  docker: Docker,
  image: string,
  root: string = BASE_EXPORT_DIR,
  extract: (tar: string, dir: string) => Promise<void> = unpack,
): Promise<BaseExport | { problem: string }> {
  const id = await baseImageId(docker, image);
  if (id === null) return { problem: `${image} is not there, so nothing can be built on it.` };
  const name = id.replace(/[^A-Za-z0-9]/g, '_');
  const dir = join(root, name);
  const existing = existsSync(dir) ? await layoutDigest(dir) : null;
  if (existing) return { id, dir, digest: existing };

  const partial = join(root, `${name}.partial`);
  const tar = join(root, `${name}.tar`);
  try {
    await rm(partial, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    const saved = await docker.exec(['save', '--output', tar, image], { timeoutMs: PREPARE_TIMEOUT_MS });
    if (saved.code !== 0) return { problem: `${image} could not be exported: ${firstLine(saved.stderr)}` };
    await extract(tar, partial);
    const digest = await layoutDigest(partial);
    if (digest === null)
      return { problem: `${image} was exported, but not as an OCI layout. Docker 26 or newer does that.` };
    await rename(partial, dir);
    for (const other of await readdir(root))
      if (other !== name) await rm(join(root, other), { recursive: true, force: true });
    return { id, dir, digest };
  } catch (error) {
    return { problem: `${image} could not be exported: ${(error as Error).message}` };
  } finally {
    await rm(tar, { force: true });
    await rm(partial, { recursive: true, force: true });
  }
}
