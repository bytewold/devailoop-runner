import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import { bundle } from '../bundle.mjs';
import { EGRESS_MEMORY_MIB, relayNodeFlags } from '../src/docker-args';

const dir = mkdtempSync(join(tmpdir(), 'devailoop-egress-load-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PULLS = 5;
const CHUNK = Buffer.alloc(64 * 1024, 1);
const CHUNKS = 3200; // 200 MiB a pull

/** The resident size the kernel counts the process at its highest, in MiB; null off Linux. */
const peakMiB = (pid: number): number | null => {
  try {
    const kb = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    return kb ? Number(kb) / 1024 : null;
  } catch {
    return null;
  }
};

describe('the egress proxy under parallel large downloads', () => {
  it('stays well under its memory limit with the heap flags it is run with', async () => {
    await bundle({ outDir: dir });
    let sent = 0;
    const origin: Server = createServer((_req, res) => {
      res.writeHead(200);
      let n = 0;
      const write = () => {
        while (n < CHUNKS) {
          n++;
          if (!res.write(CHUNK)) return void res.once('drain', write);
        }
        res.end();
      };
      res.on('close', () => void (sent += n));
      write();
    });
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    const originPort = (origin.address() as AddressInfo).port;
    // The origin is the pinned model endpoint, which the rules let a tunnel reach on loopback.
    const proxy = spawn(process.execPath, [...relayNodeFlags(EGRESS_MEMORY_MIB), join(dir, 'dist/egress-proxy.js')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        DEVAILOOP_EGRESS_SESSION: 'load',
        DEVAILOOP_EGRESS_SITES: '[]',
        DEVAILOOP_EGRESS_MODEL: `127.0.0.1:${originPort}`,
        DEVAILOOP_EGRESS_LISTEN: '127.0.0.1:0',
      },
    });
    try {
      const address = await new Promise<string>((resolve) =>
        proxy.stdout.on('data', (chunk: Buffer) => {
          const found = /"address":"([^"]+)"/.exec(chunk.toString());
          if (found) resolve(found[1]!);
        }),
      );
      const [host, port] = address.split(':');
      let peak = 0;
      const timer = setInterval(() => (peak = Math.max(peak, peakMiB(proxy.pid!) ?? 0)), 50);
      const pulls = Array.from(
        { length: PULLS },
        () =>
          new Promise<number>((resolve, reject) => {
            const tunnel = request({ host, port: Number(port), method: 'CONNECT', path: `127.0.0.1:${originPort}` });
            tunnel.on('error', reject);
            tunnel.on('connect', (_res, socket) => {
              let received = 0;
              socket.write('GET / HTTP/1.1\r\nhost: origin\r\nconnection: close\r\n\r\n');
              socket.on('data', (data: Buffer) => (received += data.length));
              socket.on('close', () => resolve(received));
            });
            tunnel.end();
          }),
      );
      const received = await Promise.all(pulls);
      clearInterval(timer);
      peak = Math.max(peak, peakMiB(proxy.pid!) ?? 0);
      for (const bytes of received) expect(bytes).toBeGreaterThan(CHUNKS * CHUNK.length);
      if (peak > 0) expect(peak).toBeLessThan(EGRESS_MEMORY_MIB * 0.85);
    } finally {
      proxy.kill();
      origin.close();
    }
    expect(sent).toBeGreaterThan(0);
  }, 120_000);
});
