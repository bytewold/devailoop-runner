import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { DOCKER_CLIENT_ENV } from './docker-args';

/** How the runner reaches Docker. Replaced in tests. */
export interface Docker {
  /** Starts `docker` with these arguments, adding `env` to its environment. */
  spawn(args: string[], env: Record<string, string>): ChildProcess;
  /** Runs `docker` with these arguments to the end, or kills it after `timeoutMs` (two minutes unless given), writing `input` to its stdin. */
  exec(
    args: string[],
    options?: { timeoutMs?: number; input?: Buffer },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
}

export const realDocker: Docker = {
  spawn: (args, env) =>
    spawn('docker', args, {
      // Only what the docker command itself needs, and the session's own variables.
      env: {
        PATH: process.env.PATH ?? '',
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
        ...Object.fromEntries(Object.entries(env).filter(([name]) => !DOCKER_CLIENT_ENV.includes(name))),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  exec: (args, options) =>
    new Promise((resolve) => {
      const child = execFile(
        'docker',
        args,
        { timeout: options?.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          resolve({ code, stdout, stderr });
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options?.input);
    }),
};
