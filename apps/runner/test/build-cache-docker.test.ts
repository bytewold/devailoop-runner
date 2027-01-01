import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import { ensureBuilder, projectBuilderName, removeBuilder, stopBuilder } from '../src/builder';
import { realDocker } from '../src/docker-backend';

// Two Projects' builds, in the builders the runner makes for them, in real Docker (DAIL-2685; "Projects do not share a build
// cache" in docs/agent-security.md): what one Project's build writes to a `RUN --mount=type=cache` mount, with the default id
// (the target path) or an explicit one, is not in the other's, and the other's build does not reuse the first's layers.
//   DEVAILOOP_BUILD_CACHE_DOCKER=1 pnpm --filter @devailoop/runner exec vitest run test/build-cache-docker
// It needs Docker with buildx and the network (BuildKit and busybox are pulled). CI's parity job runs it; with
// DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const enabled = process.env.DEVAILOOP_BUILD_CACHE_DOCKER === '1';
const owner = `devailoop-cache-test-${process.pid}`;
const first = projectBuilderName(owner, 1);
const second = projectBuilderName(owner, 2);

/** `docker buildx build` of a Dockerfile on stdin, with no context: its exit code and log. */
const build = (builder: string, dockerfile: string) => {
  const run = spawnSync('docker', ['buildx', 'build', '--builder', builder, '--progress=plain', '-'], {
    input: dockerfile,
    encoding: 'utf8',
    timeout: 8 * 60 * 1000,
  });
  return { code: run.status, log: `${run.stdout}${run.stderr}` };
};

const plant = (id: string) => `RUN --mount=type=cache,${id}target=/cache echo planted > /cache/file`;
const BASE = 'FROM busybox:1.37\n';
/** Each test starts builders (pulling BuildKit the first time) and runs builds, each allowed up to 8 minutes by `build`. */
const TEST_TIMEOUT = 20 * 60 * 1000;

/**
 * Whether the build's `RUN` step was taken from the cache. Only that step is looked at: the `FROM` step is `CACHED` whenever
 * the builder pulled the base image before, which is the builder's own cache and says nothing about another Project's layers.
 */
const runStepCached = (log: string): boolean => {
  const step = /^#(\d+) \[\d+\/\d+\] RUN /m.exec(log)?.[1];
  if (!step) throw new Error(`The build log has no RUN step:\n${log}`);
  return new RegExp(`^#${step} CACHED$`, 'm').test(log);
};

describe.runIf(enabled)("two Projects' builds, in real Docker", () => {
  afterAll(async () => {
    await removeBuilder(realDocker, first);
    await removeBuilder(realDocker, second);
  }, TEST_TIMEOUT);

  it.each([
    ['the default id (the target path)', ''],
    ['an explicit id', 'id=shared,'],
  ])(
    "does not show one Project's cache mount to another's build, with %s",
    async (_name, id) => {
      for (const builder of [first, second])
        expect(await ensureBuilder(realDocker, builder, DEFAULT_CONTAINER_SETTINGS)).toBeNull();
      const planted = build(first, `${BASE}${plant(id)}\n`);
      expect(planted.code, planted.log).toBe(0);
      await stopBuilder(realDocker, first);

      // The same target and id: this fails if the file is there.
      const looked = build(second, `${BASE}RUN --mount=type=cache,${id}target=/cache test ! -e /cache/file\n`);
      expect(looked.code, looked.log).toBe(0);
      await stopBuilder(realDocker, second);

      // The first Project's own cache is still its own: the file is there for it.
      const own = build(first, `${BASE}RUN --mount=type=cache,${id}target=/cache test -e /cache/file\n`);
      expect(own.code, own.log).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    "does not reuse one Project's layers for another's build",
    async () => {
      const dockerfile = `${BASE}RUN echo layer-${process.pid} > /layer\n`;
      expect(build(first, dockerfile).code).toBe(0);
      const again = build(first, dockerfile);
      expect(runStepCached(again.log), again.log).toBe(true);
      const other = build(second, dockerfile);
      expect(other.code, other.log).toBe(0);
      expect(runStepCached(other.log), other.log).toBe(false);
    },
    TEST_TIMEOUT,
  );
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)('the build cache test is required', () => {
  it('has DEVAILOOP_BUILD_CACHE_DOCKER=1 set', () => {
    expect(enabled).toBe(true);
  });
});
