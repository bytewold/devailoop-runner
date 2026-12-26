import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

const retry = new URL('../screenshot/retry.mjs', import.meta.url).pathname;
const dockerfile = readFileSync(new URL('../screenshot/Dockerfile', import.meta.url), 'utf8');

// A server on 127.0.0.1 that resets the first `resets` connections and answers the rest.
let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});
async function flakyServer(resets: number): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const created = createServer((socket) => {
    count++;
    if (count <= resets) socket.resetAndDestroy();
    else socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
  });
  server = created;
  await new Promise<void>((resolve) => created.listen(0, '127.0.0.1', resolve));
  const address = created.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { port: address.port, connections: () => count };
}

// The stand-in for the browser download: fetches once and fails on a reset, as the installer's attempt does.
const fetchOnce = `fetch('http://127.0.0.1:' + process.argv[1]).then(() => process.exit(0), (e) => { console.error(String(e.cause?.code ?? e)); process.exit(1); })`;

function run(port: number) {
  return new Promise<{ status: number | null; stderr: string }>((resolve) => {
    // Asynchronously: spawnSync would block the event loop the server needs.
    const child = spawn(process.execPath, [retry, process.execPath, '-e', fetchOnce, String(port)], {
      env: { ...process.env, RETRY_DELAYS: '0' },
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

describe('screenshot/retry.mjs', () => {
  it('runs the command again after a reset connection, and succeeds', async () => {
    const { port, connections } = await flakyServer(2);
    const result = await run(port);
    expect(result.status).toBe(0);
    expect(connections()).toBe(3);
    expect(result.stderr).toContain('attempt 1 of 5 failed (exit code 1); waiting 0 s');
    expect(result.stderr).toContain('attempt 2 of 5 failed');
  });

  it('gives up after 5 runs with the last exit code', async () => {
    const { port, connections } = await flakyServer(100);
    const result = await run(port);
    expect(result.status).toBe(1);
    expect(connections()).toBe(5);
    expect(result.stderr).toContain('attempt 5 of 5 failed (exit code 1); giving up with exit code 1');
  });

  it('does not run again after a success', async () => {
    const { port, connections } = await flakyServer(0);
    expect((await run(port)).status).toBe(0);
    expect(connections()).toBe(1);
  });

  it('treats a command killed by a signal as a failure', () => {
    const result = spawnSync(
      process.execPath,
      [retry, process.execPath, '-e', "process.kill(process.pid, 'SIGKILL')"],
      {
        env: { ...process.env, RETRY_DELAYS: '0' },
      },
    );
    expect(result.status).toBe(128 + 9);
  });

  it('is what the Dockerfile runs the install through, and it keeps TLS checks and the default CDNs', () => {
    expect(dockerfile).toContain('node /retry.mjs npx playwright-core install --with-deps --only-shell chromium');
    expect(dockerfile).toContain('--mount=type=bind,source=screenshot/retry.mjs,target=/retry.mjs');
    expect(dockerfile).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(dockerfile).not.toContain('PLAYWRIGHT_DOWNLOAD_HOST');
    expect(dockerfile).not.toMatch(/COPY .*retry\.mjs/);
  });
});
