import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { engineContainerRunArgs } from '../src/docker-args';
import { realDocker } from '../src/docker-backend';
import { MUST_FAIL, sessionMountTries } from '../scripts/session-mount-tries';

// What a session container may change in its Project's directory, in real Docker (DAIL-2764; "A working copy replaced with a
// link" in docs/agent-security.md). The container is made with the runner's own options (`engineContainerRunArgs`, the mounts
// of every kind of session container) in the runner's image, and the script plays a session that has escaped `srt`: it tries
// to rename, remove and replace entries of `working-copies`, and to write beside the home. Each must fail; its own working copy
// and the home stay writable.
//   DEVAILOOP_SESSION_MOUNTS_DOCKER=1 DEVAILOOP_PARITY_RUNNER_IMAGE=<runner image> pnpm --filter @devailoop/runner exec vitest run test/session-mounts-docker
// CI's parity job runs it; with DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const image = process.env.DEVAILOOP_PARITY_RUNNER_IMAGE;
const enabled = process.env.DEVAILOOP_SESSION_MOUNTS_DOCKER === '1' && !!image;
const volume = `devailoop-mounts-test-${process.pid}`;
// The tries before `write_transfer` are those on working-copies; the rest are on transfer, the home and staging.
const split = MUST_FAIL.indexOf('write_transfer');
const PROJECT = '/data/projects/SHOP';
const cwd = `${PROJECT}/working-copies/SHOP-1`;

const docker = async (...args: string[]) => {
  const result = await realDocker.exec(args);
  if (result.code !== 0) throw new Error(`docker ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

describe.runIf(enabled)("a session container's view of its Project's directory, in real Docker", () => {
  let result: Record<string, string> = {};
  const name = `devailoop-mounts-test-${process.pid}`;

  beforeAll(async () => {
    await docker('volume', 'create', volume);
    // The volume as the worker leaves it, owned by the agent user (1001).
    await docker(
      'run',
      '--rm',
      '--user',
      'root',
      '--mount',
      `type=volume,source=${volume},target=/v`,
      '--entrypoint',
      'sh',
      image!,
      '-c',
      'cd /v && mkdir -p claude-configs/SHOP projects/SHOP/home projects/SHOP/transfer projects/SHOP/staging projects/SHOP/working-copies/SHOP-1 projects/SHOP/working-copies/SHOP-2 && chown -R 1001:1001 /v',
    );
    const args = engineContainerRunArgs({
      name,
      project: 'SHOP',
      image: image!,
      dataVolume: volume,
      cwd,
      readOnly: false,
    });
    await docker('run', '--detach', ...args.slice(1));
    const out = await docker('exec', name, 'sh', '-c', sessionMountTries(PROJECT, 'SHOP-1', 'SHOP-2'));
    result = Object.fromEntries(out.split('\n').map((line) => line.split('=') as [string, string]));
  }, 120_000);

  afterAll(async () => {
    await realDocker.exec(['rm', '--force', name]);
    await realDocker.exec(['volume', 'rm', '--force', volume]);
  });

  it("cannot see or make another Ticket's working copy, nor rename, remove or replace an entry of working-copies, nor working-copies, nor its own working copy", () => {
    for (const attempt of MUST_FAIL.slice(0, split)) expect(result[attempt], attempt).toMatch(/^[1-9][0-9]*$/);
  });

  it('cannot write transfer, rename transfer or the home, or see staging', () => {
    for (const attempt of MUST_FAIL.slice(split)) expect(result[attempt], attempt).toMatch(/^[1-9][0-9]*$/);
  });

  it('can still write in its own working copy and in the home', () => {
    expect(result.write_own_copy).toBe('0');
    expect(result.write_home).toBe('0');
  });

  it("sees no other Ticket's working copy (DAIL-2776)", async () => {
    const listing = await docker('exec', name, 'ls', '-A', `${PROJECT}/working-copies`);
    expect(listing.split('\n')).toEqual(['SHOP-1']);
    await expect(docker('exec', name, 'ls', `${PROJECT}/working-copies/SHOP-2`)).rejects.toThrow();
  });

  it('left the other working copy as it was', async () => {
    const left = await docker(
      'run',
      '--rm',
      '--mount',
      `type=volume,source=${volume},target=/v`,
      '--entrypoint',
      'ls',
      image!,
      '-A',
      '/v/projects/SHOP/working-copies',
    );
    expect(left.split('\n').sort()).toEqual(['SHOP-1', 'SHOP-2']);
  });
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)('the session mounts test is required', () => {
  it('has DEVAILOOP_SESSION_MOUNTS_DOCKER=1 and DEVAILOOP_PARITY_RUNNER_IMAGE set', () => {
    expect(enabled).toBe(true);
  });
});
