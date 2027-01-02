import { type ChildProcess, spawn } from 'node:child_process';
import type { AddressInfo, Server } from 'node:net';
import { environmentImageTag } from '@devailoop/runner-shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerProcess, bindInstanceInContainer, openEngineContainer } from '../src/client';
import { type Docker, createRunner } from '../src/docker-backend';

const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const SHOP = { project: 'SHOP', projectId: 7 };
const ENVIRONMENT_IMAGE = environmentImageTag(7, '0123456789ab');

/** Docker whose sandbox check ends with `check` for an image, and which counts the checks and the containers started. */
function fakeDocker(check: (image: string) => { code: number; stderr?: string } | Error) {
  const started: string[][] = [];
  const checked: string[] = [];
  const children: ChildProcess[] = [];
  const docker: Docker = {
    spawn(args) {
      started.push(args);
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(child);
      return child;
    },
    async exec(args) {
      if (args[0] === 'rm') for (const child of children) child.kill('SIGKILL');
      if (args[0] === 'run' && args.some((arg) => arg.startsWith('devailoop-check-'))) {
        const image = args.includes(ENVIRONMENT_IMAGE) ? ENVIRONMENT_IMAGE : 'devailoop-agent-base';
        checked.push(image);
        const found = check(image);
        if (found instanceof Error) throw found;
        return { code: found.code, stdout: '', stderr: found.stderr ?? '' };
      }
      // The labels of an Environment image, which the runner looks at before it uses one.
      if (args[0] === 'image' && args.join(' ').includes('.Config.Labels'))
        return { code: 0, stdout: '7\t', stderr: '' };
      if (args[0] === 'image' && args[1] === 'inspect')
        return { code: 0, stdout: `sha256:${args.at(-1)}\n`, stderr: '' };
      return { code: 0, stdout: 'true\n', stderr: '' };
    },
  };
  return { docker, started, checked };
}

const BROKEN = { code: 4, stderr: 'bwrap: No permissions to create new namespace\n' };

let server: Server | undefined;
afterEach(() => server?.close());
async function listen(docker: Docker): Promise<string> {
  server = createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'vol', log: () => {} });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  await bindInstanceInContainer(address, 'test-instance-0001');
  return address;
}

/** Starts a session and says how it went: the runner's refusal, or the exit after its input ended. */
function session(address: string, image?: string, onStderr?: (text: string) => void): Promise<string> {
  const options = { command: 'claude', args: ['-p'], cwd, env: {}, signal: new AbortController().signal };
  const child = new ContainerProcess(address, options, onStderr, { ...SHOP, ...(image ? { image } : {}) });
  child.stdin.end();
  return new Promise((resolve) => {
    child.once('error', (error) => resolve(error.message));
    child.once('exit', (code) => resolve(`exit ${code}`));
  });
}

describe('a session whose sandbox cannot work', () => {
  it('is refused by the runner itself, for either engine, and no container is started', async () => {
    const { docker, started } = fakeDocker(() => BROKEN);
    const address = await listen(docker);
    let stderr = '';
    expect(await session(address, undefined, (text) => (stderr += text))).toMatch(
      /the sandbox is unavailable.*bwrap: No permissions/,
    );
    // The SDK drops the error of a process, so the reason reaches the Run as its stderr.
    expect(stderr).toMatch(/^The runner refused the session: .*the sandbox is unavailable/);
    await expect(openEngineContainer(address, { ...SHOP, cwd, readOnly: false })).rejects.toThrow(
      /the sandbox is unavailable.*bwrap: No permissions/,
    );
    expect(started).toEqual([]);
  });

  it('is refused when the sandbox could not be checked', async () => {
    const { docker, started } = fakeDocker(() => new Error('docker went away'));
    expect(await session(await listen(docker))).toMatch(/could not be checked: docker went away/);
    expect(started).toEqual([]);
  });

  it('is checked in the image it would run in, not only in the default one', async () => {
    const { docker, started, checked } = fakeDocker((image) => (image === ENVIRONMENT_IMAGE ? BROKEN : { code: 0 }));
    const address = await listen(docker);
    expect(await session(address, ENVIRONMENT_IMAGE)).toMatch(/the sandbox is unavailable/);
    expect(started).toEqual([]);
    expect(checked).toEqual([ENVIRONMENT_IMAGE]);
  });

  it('starts once the sandbox works, which is then not checked again', async () => {
    let fixed = false;
    const { docker, started, checked } = fakeDocker(() => (fixed ? { code: 0 } : BROKEN));
    const address = await listen(docker);
    expect(await session(address)).toMatch(/the sandbox is unavailable/);
    fixed = true;
    expect(await session(address)).toBe('exit 0');
    expect(await session(address)).toBe('exit 0');
    expect(started).toHaveLength(2);
    expect(checked).toHaveLength(2);
  });
});
