import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_BUILDKIT_IMAGE } from '../src/docker-args';
import { type BuildctlResult, clearBuildCache } from '../src/kubernetes-images';

// The clearing the Kubernetes backend does between Projects' builds, against a real BuildKit (DAIL-2685; "Projects do not
// share a build cache" in docs/agent-security.md): the BuildKit image of the chart's version runs as a container, and
// the runner's own `clearBuildCache` runs its `prune` and `du` there with the `buildctl` in the image. A cache mount one
// Project's build wrote is seen by the next build until the clear, and not after it.
//   DEVAILOOP_BUILDKIT_CLEAR_DOCKER=1 pnpm --filter @devailoop/runner exec vitest run test/buildkit-clear-docker
// It needs Docker and the network. CI's parity job runs it; with DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const enabled = process.env.DEVAILOOP_BUILDKIT_CLEAR_DOCKER === '1';
const name = `devailoop-buildkit-clear-test-${process.pid}`;

const docker = (args: string[], input?: string) => {
  const run = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 8 * 60 * 1000 });
  return { code: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' } satisfies BuildctlResult;
};
const buildctl = async (args: string[]) => docker(['exec', name, 'buildctl', ...args]);

/** A build of a Dockerfile in the container, as the runner's: no context, nothing offered. */
const build = (dockerfile: string) => {
  docker(['exec', '-i', name, 'sh', '-c', 'mkdir -p /df && cat > /df/Dockerfile'], dockerfile);
  return docker([
    'exec',
    name,
    'buildctl',
    'build',
    '--frontend',
    'dockerfile.v0',
    '--progress',
    'plain',
    '--local',
    'dockerfile=/df',
    '--local',
    'context=/df',
  ]);
};

const BASE = 'FROM busybox:1.37\n';

describe.runIf(enabled)("clearing a real BuildKit between two Projects' builds", () => {
  beforeAll(() => {
    const started = docker([
      'run',
      '--detach',
      '--privileged',
      '--name',
      name,
      '--entrypoint',
      'buildkitd',
      DEFAULT_BUILDKIT_IMAGE,
    ]);
    expect(started.code, started.stderr).toBe(0);
    for (let i = 0; i < 60; i++) {
      if (docker(['exec', name, 'buildctl', 'debug', 'workers']).code === 0) return;
      spawnSync('sleep', ['1']);
    }
    throw new Error('BuildKit did not start');
  }, 180_000);
  afterAll(() => void docker(['rm', '--force', '--volumes', name]));

  it('passes the check on a BuildKit with nothing in it, and on one that was just cleared', async () => {
    expect(await clearBuildCache(buildctl)).toBeNull();
    expect(build(`${BASE}RUN echo hi > /x\n`).code).toBe(0);
    expect(await clearBuildCache(buildctl)).toBeNull();
  }, 300_000);

  it.each([
    ['the default id (the target path)', ''],
    ['an explicit id', 'id=shared,'],
  ])(
    'shows a cache mount to the next build until it is cleared, and not after, with %s',
    async (_label, id) => {
      const mount = `--mount=type=cache,${id}target=/cache`;
      const planted = build(`${BASE}RUN ${mount} echo planted > /cache/file\n`);
      expect(planted.code, planted.stderr).toBe(0);
      // Without the clear another Project's build would see it: this is what the clear is for.
      const seen = build(`${BASE}RUN ${mount} test -e /cache/file\n`);
      expect(seen.code, seen.stderr).toBe(0);

      expect(await clearBuildCache(buildctl)).toBeNull();
      const gone = build(`${BASE}RUN ${mount} test ! -e /cache/file\n`);
      expect(gone.code, gone.stderr).toBe(0);
    },
    300_000,
  );
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)(
  'the BuildKit clearing test is required',
  () => {
    it('has DEVAILOOP_BUILDKIT_CLEAR_DOCKER=1 set', () => {
      expect(enabled).toBe(true);
    });
  },
);
