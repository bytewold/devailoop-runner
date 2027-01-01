import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import { bundle } from '../bundle.mjs';
import {
  MAX_TUNNELS,
  MIRROR_MAX_CONNECTIONS,
  MIRROR_MAX_REGISTRY_SOCKETS,
  RELAY_MAX_CONNECTIONS,
  RELAY_MEMORY_MIB,
  RELAY_SOCKET_BUFFER_BYTES,
  UNCAPPED_SOCKET_BYTES,
  UPSTREAM_SOCKET_BUFFER_BYTES,
} from '@devailoop/runner-shared/egress';
import { FORWARDER_DEFAULTS } from '../../../packages/runner-shared/src/runtime-ports/forwarder';
import { EGRESS_MEMORY_MIB, EGRESS_RUNTIME_MEMORY_MIB, egressNodeFlags } from '../src/docker-args';

const dir = mkdtempSync(join(tmpdir(), 'devailoop-egress-load-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PULLS = 5;
const CHUNK = Buffer.alloc(64 * 1024, 1);
const CHUNKS = 3200; // 200 MiB a pull

/** What Node takes of a relay's container, as measured with the relays full and stalled (DAIL-3591): under this. */
const NODE_MIB = 100;
const MiB = 1024 * 1024;
/** What the kernel may queue in a socket capped at `bytes`, both directions: it allows twice the cap in each. */
const queued = (bytes: number) => 4 * bytes;

describe('the memory limits of the relays (DAIL-3591)', () => {
  it('give the egress proxies room for every tunnel stalled in both directions, and the uncapped sockets', () => {
    const tunnel = queued(RELAY_SOCKET_BUFFER_BYTES) + queued(UPSTREAM_SOCKET_BUFFER_BYTES);
    const most = (MAX_TUNNELS * tunnel + UNCAPPED_SOCKET_BYTES) / MiB + NODE_MIB;
    expect(most).toBeLessThan(EGRESS_MEMORY_MIB);
    expect(most).toBeLessThan(EGRESS_RUNTIME_MEMORY_MIB);
  });

  it('give the Docker Hub mirror’s front room for every socket stalled in both directions (DAIL-3633)', () => {
    const sockets = MIRROR_MAX_CONNECTIONS + MIRROR_MAX_REGISTRY_SOCKETS;
    expect((sockets * queued(RELAY_SOCKET_BUFFER_BYTES)) / MiB + NODE_MIB).toBeLessThan(EGRESS_RUNTIME_MEMORY_MIB);
  });

  it('give the Docker worker’s bridge room for every connection of socat and of the forwarder stalled', () => {
    // The unix socket's own buffer (the kernel's default) beside each, and the forwarder's Node.
    const connection = queued(RELAY_SOCKET_BUFFER_BYTES) + 212_992;
    const all = RELAY_MAX_CONNECTIONS + FORWARDER_DEFAULTS.maxConnections;
    expect((all * connection) / MiB + NODE_MIB).toBeLessThan(RELAY_MEMORY_MIB);
  });
});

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
  it('keeps its own memory small with the heap flags it is run with: the rest of its limit is for its sockets', async () => {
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
    const proxy = spawn(process.execPath, [...egressNodeFlags(false), join(dir, 'dist/egress-proxy.js')], {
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
      if (peak > 0) expect(peak).toBeLessThan(128 * 0.85);
    } finally {
      proxy.kill();
      origin.close();
    }
    expect(sent).toBeGreaterThan(0);
  }, 120_000);
});
