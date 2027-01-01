import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawned: { env: Record<string, string> }[] = [];
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (_command: string, _args: string[], options: { env: Record<string, string> }) => {
    spawned.push(options);
    return new EventEmitter();
  },
}));

import { realDocker } from '../src/docker-cli';
import { envOptions } from '../src/docker-args';

describe('the docker client started for a session', () => {
  beforeEach(() => {
    spawned.length = 0;
  });

  it("keeps the session's DOCKER_HOST out of its own environment, or `docker run` would look the sidecar's name up on the host", () => {
    realDocker.spawn(['run'], { DOCKER_HOST: 'tcp://container-runtime:2375', HTTPS_PROXY: 'http://p:3128' });
    expect(spawned[0]!.env.DOCKER_HOST).toBe(process.env.DOCKER_HOST);
    expect(spawned[0]!.env.HTTPS_PROXY).toBe('http://p:3128');
  });

  it('gives the session’s BUILDX_CONFIG on the command line, with the other variables the client reads', () => {
    expect(envOptions({ BUILDX_CONFIG: '/dev/shm/devailoop-buildx' })).toEqual([
      '--env',
      'BUILDX_CONFIG=/dev/shm/devailoop-buildx',
    ]);
  });

  it("keeps the session's DOCKER_CONFIG out of it too, or the runner's client would lose its own configuration", () => {
    realDocker.spawn(['run'], { DOCKER_CONFIG: '/run/devailoop-runtime/docker' });
    expect(spawned[0]!.env.DOCKER_CONFIG).toBe(process.env.DOCKER_CONFIG);
    expect(envOptions({ DOCKER_CONFIG: '/run/devailoop-runtime/docker' })).toEqual([
      '--env',
      'DOCKER_CONFIG=/run/devailoop-runtime/docker',
    ]);
  });

  it('gives that variable to the container on the command line, the rest by name', () => {
    expect(envOptions({ DOCKER_HOST: 'tcp://container-runtime:2375', HTTPS_PROXY: 'http://p:3128' })).toEqual([
      '--env',
      'DOCKER_HOST=tcp://container-runtime:2375',
      '--env',
      'HTTPS_PROXY',
    ]);
  });
});
