import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type Server, type Socket, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RELAY_MAX_CONNECTIONS,
  createRuntimeBridge,
  createRuntimeGate,
  createRuntimePortBridge,
} from '../../src/egress/runtime-gate';
import { limitSocketBuffers, loadSocketAddon, loadSocketBuffers } from '../../src/egress/socket-buffers';
import { encodePortHeader } from '../../src/runtime-ports/protocol';

const TOKEN = 'a'.repeat(64);
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const source = join(root, 'packages/runner-shared/native/socket-buffers.c');

const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
});

const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
};
/** An end that answers each connection with `ok`. */
const upstream = () =>
  listen(
    createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end('ok'));
    }),
  );
const ask = (port: number, send: string | Buffer): Promise<string> =>
  new Promise((resolve) => {
    let got = '';
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.on('data', (chunk) => (got += chunk.toString()));
    socket.on('close', () => resolve(got));
    socket.on('error', () => {});
    socket.write(send);
  });

/** `limitSocketBuffers` over a stand-in addon that records the descriptor and size of each call. */
const recorded = (errno = 0) => {
  const calls: [number, number][] = [];
  const failed = vi.fn();
  const limit = limitSocketBuffers(
    (fd, bytes) => {
      calls.push([fd, bytes]);
      return errno;
    },
    1000,
    failed,
  );
  return { calls, failed, limit };
};

describe('capping a socket’s buffers', () => {
  it('is done at once on an accepted socket', async () => {
    const { calls, limit } = recorded();
    const capped = new Promise<[number, number][]>((resolve) => {
      const server = createServer((socket) => {
        sockets.push(socket);
        limit(socket);
        resolve([...calls]);
      });
      void listen(server).then((port) => sockets.push(connect(port, '127.0.0.1').on('error', () => {})));
    });
    const [[fd, bytes] = [], ...more] = await capped;
    expect(fd).toBeGreaterThan(2);
    expect(bytes).toBe(1000);
    expect(more).toEqual([]);
  });

  it('waits for the connection of a socket that has no descriptor yet, and says when the cap failed', async () => {
    const { calls, failed, limit } = recorded(9);
    const port = await upstream();
    const socket = connect(port, 'localhost');
    sockets.push(socket);
    socket.on('error', () => {});
    limit(socket);
    expect(calls).toHaveLength(0);
    await new Promise((resolve) => socket.once('connect', resolve));
    expect(calls).toHaveLength(1);
    expect(failed).toHaveBeenCalledWith(9);
  });
});

describe('the relays of the runtime (DAIL-3557)', () => {
  it('caps the gate’s two sockets of a connection and the bridge’s one to the gate, on both its sockets', async () => {
    const api = await upstream();
    const atGate = recorded();
    const gate = createRuntimeGate({ token: TOKEN, target: { host: '127.0.0.1', port: api }, limit: atGate.limit });
    const target = { host: '127.0.0.1', port: await listen(gate) };
    const atBridge = recorded();
    const bridge = await listen(createRuntimeBridge({ target, token: TOKEN, limit: atBridge.limit }));
    expect(await ask(bridge, 'GET /version')).toBe('ok');
    expect(new Set(atGate.calls.map(([fd]) => fd)).size).toBe(2);
    expect(atBridge.calls).toHaveLength(1);

    const atPorts = recorded();
    const ports = await listen(createRuntimePortBridge({ target, token: TOKEN, limit: atPorts.limit }));
    // Nothing listens on the published port: the socket to the gate is capped all the same.
    await ask(ports, encodePortHeader(40000));
    expect(atPorts.calls).toHaveLength(1);
  });

  it('takes no more connections than the memory limit was worked out for', () => {
    const target = { host: '127.0.0.1', port: 1 };
    expect(createRuntimeGate({ token: TOKEN, target }).maxConnections).toBe(RELAY_MAX_CONNECTIONS);
    expect(createRuntimeBridge({ token: TOKEN, target }).maxConnections).toBe(RELAY_MAX_CONNECTIONS);
  });
});

describe('the socket buffer addon', () => {
  it('leaves a relay uncapped, and says so, where it is not there', () => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(loadSocketBuffers(new URL('./no-such-addon.node', import.meta.url))).toBeNull();
      expect(String(said.mock.calls[0]?.[0])).toContain('socket buffers are not capped');
    } finally {
      said.mockRestore();
    }
  });

  it('is compiled by the runner’s image beside the programs that load it', () => {
    const dockerfile = readFileSync(join(root, 'apps/runner/Dockerfile'), 'utf8');
    expect(dockerfile).toContain('-o /out/dist/socket-buffers.node packages/runner-shared/native/socket-buffers.c');
    const programs = ['egress/runtime-gate-main.ts', 'egress/proxy-main.ts', 'runtime-ports/forwarder-main.ts'];
    for (const program of programs) {
      const main = readFileSync(join(root, 'packages/runner-shared/src', program), 'utf8');
      expect(main).toContain("loadSocketBuffers(new URL('./socket-buffers.node', import.meta.url))");
    }
  });

  // Needs a C compiler and Node's headers: a machine without them leaves it out.
  const cc = process.env.CC || 'cc';
  const headers = join(dirname(dirname(process.execPath)), 'include/node');
  const canCompile = spawnSync(cc, ['--version']).status === 0 && existsSync(join(headers, 'node_api.h'));

  it.skipIf(!canCompile)(
    'compiles without a warning, sets a socket’s buffers, answers with the errno when it cannot, and reads its state',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sockbuf-'));
      try {
        const out = join(dir, 'socket-buffers.node');
        execFileSync(cc, ['-shared', '-fPIC', '-Wall', '-Wextra', '-Werror', `-I${headers}`, '-o', out, source]);
        const { setSocketBuffers: set, queuedSocketBytes, offeredWindowBytes } = loadSocketAddon(out);
        expect(set(-1, 1024)).not.toBe(0);
        expect([queuedSocketBytes(-1), offeredWindowBytes(-1)]).toEqual([-1, -1]);
        const failed = vi.fn();
        const socket = connect(await upstream(), '127.0.0.1');
        sockets.push(socket);
        limitSocketBuffers(set, 128 * 1024, failed)(socket);
        expect(failed).not.toHaveBeenCalled();
        await new Promise((resolve) => socket.once('connect', resolve));
        const { fd } = (socket as unknown as { _handle: { fd: number } })._handle;
        expect(queuedSocketBytes(fd)).toBe(0);
        expect(offeredWindowBytes(fd)).toBeGreaterThan(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
