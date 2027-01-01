import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { type Server, type Socket, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRuntimeBridge,
  createRuntimeGate,
  createRuntimePortBridge,
  isGateToken,
  pipeBoth,
  startRuntimeBridge,
} from '../../src/egress/runtime-gate';
import { encodePortHeader } from '../../src/runtime-ports/protocol';

const TOKEN = 'a'.repeat(32) + 'b'.repeat(32);
// A command sandbox may refuse to listen on a unix socket; what needs one is then left out.
const canListenUnix = await new Promise<boolean>((resolve) => {
  const dir = mkdtempSync(join(tmpdir(), 'b-'));
  const probe = createServer();
  const done = (can: boolean) => {
    rmSync(dir, { recursive: true, force: true });
    resolve(can);
  };
  probe.once('error', () => done(false));
  probe.listen(join(dir, 's'), () => probe.close(() => done(true)));
});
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

/** Stands in for the Docker API: answers each connection with `api:` and what it was sent, once its sender has finished (half-close). */
const api = () =>
  listen(
    createServer({ allowHalfOpen: true }, (socket) => {
      let got = '';
      socket.on('data', (chunk) => (got += chunk.toString()));
      socket.on('end', () => socket.end(`api:${got}`));
      socket.on('error', () => {});
    }),
  );

const talk = (port: number, send: string, finish = true): Promise<string> =>
  new Promise((resolve) => {
    let got = '';
    const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    sockets.push(socket);
    socket.on('data', (chunk) => (got += chunk.toString()));
    socket.on('end', () => socket.end());
    socket.on('close', () => resolve(got));
    socket.on('error', () => {});
    socket.on('connect', () => (finish ? socket.end(send) : socket.write(send)));
  });

describe('the runtime gate', () => {
  it('pipes a connection that starts with the token to the API, and keeps a half-close working', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${TOKEN}\nGET /version`)).toBe('api:GET /version');
  });

  it('closes a wrong token without a word and without reaching the API', async () => {
    const reached = vi.fn();
    const target = {
      host: '127.0.0.1',
      port: await listen(createServer((socket) => (reached(), socket.destroy()))),
    };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${'c'.repeat(64)}\nGET /version`)).toBe('');
    expect(await talk(gate, `${TOKEN}XGET`)).toBe('');
    expect(await talk(gate, 'GET /version HTTP/1.1\r\nHost: x\r\n\r\nGET /version HTTP/1.1\r\n\r\n')).toBe('');
    expect(reached).not.toHaveBeenCalled();
  });

  it('closes a connection that does not send its token in time', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target, deadlineMs: 50 }));
    expect(await talk(gate, TOKEN.slice(0, 10), false)).toBe('');
  });
});

describe('the runtime bridge', () => {
  it('sends the token first, so that a client of the bridge needs no key', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    const bridge = await listen(createRuntimeBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    expect(await talk(bridge, 'GET /info')).toBe('api:GET /info');
  });

  it('is refused by a gate that has another token', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: 'd'.repeat(64), target }));
    const bridge = await listen(createRuntimeBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    expect(await talk(bridge, 'GET /info')).toBe('');
  });
});

/** Listens on a port of the forward's range on the loopback, as a published port of the runtime pod does. */
const published = async (answer: (socket: Socket) => void): Promise<number> => {
  // Another test run on the machine may hold a port: try the next.
  for (let port = 40000 + Math.floor(Math.random() * 100), tries = 0; ; port = 40000 + ((port - 39999) % 100)) {
    const server = createServer({ allowHalfOpen: true }, answer);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      servers.push(server);
      return port;
    } catch (error) {
      if (++tries >= 100) throw error;
    }
  }
};
const echo = (socket: Socket) => {
  let got = '';
  socket.on('data', (chunk) => (got += chunk.toString()));
  socket.on('end', () => socket.end(`port:${got}`));
  socket.on('error', () => {});
};

describe('published ports through the gate', () => {
  const api0 = async () => ({ host: '127.0.0.1', port: await api() });

  it('pipes a connection that names a port of the range to it, not to the API', async () => {
    const port = await published(echo);
    const gate = await listen(createRuntimeGate({ token: TOKEN, target: await api0() }));
    expect(await talk(gate, `${TOKEN}:${port}\nSELECT 1`)).toBe('port:SELECT 1');
  });

  it('refuses a wrong token, a port outside the range and a malformed line, reaching nothing', async () => {
    const reached = vi.fn();
    const target = {
      host: '127.0.0.1',
      port: await listen(createServer((socket) => (reached(), socket.destroy()))),
    };
    const port = await published((socket) => (reached(), socket.destroy()));
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${'c'.repeat(64)}:${port}\nx`)).toBe('');
    // The Docker API itself is not a published port, and neither is anything else of the pod's.
    for (const asked of [`0${2375}`, String(target.port).padStart(5, '0'), '39999', '40100', '4000x'])
      expect(await talk(gate, `${TOKEN}:${asked}\nx`)).toBe('');
    expect(await talk(gate, `${TOKEN}:${port}Xx`)).toBe('');
    expect(reached).not.toHaveBeenCalled();
  });

  it('carries a connection of the in-sandbox listener to the port its header names, both ways', async () => {
    const port = await published((socket) => {
      socket.once('data', (chunk) => socket.end(`port:${chunk.toString()}`));
      socket.on('error', () => {});
    });
    const gate = await listen(createRuntimeGate({ token: TOKEN, target: await api0() }));
    const bridge = await listen(createRuntimePortBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    // The header, then what the client sends, without finishing: the listener in the sandbox waits for the answer.
    const sent = Buffer.concat([encodePortHeader(port), Buffer.from('ping')]).toString('latin1');
    expect(await talk(bridge, sent, false)).toBe('port:ping');
  });
});

describe('isGateToken', () => {
  it('accepts 64 lower-case hex characters only', () => {
    expect(isGateToken(TOKEN)).toBe(true);
    expect(isGateToken(TOKEN.slice(1))).toBe(false);
    expect(isGateToken(`${TOKEN.slice(1)}G`)).toBe(false);
    expect(isGateToken(`${TOKEN}\n`)).toBe(false);
  });
});

describe('a half-close after the token', () => {
  it('is passed on and the answer still comes back', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${TOKEN}\n`)).toBe('api:');
  });
});

describe('the start of the bridge from what the runner delivers', () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const folder = () => {
    // Short: a unix socket's path has room for about 100 characters.
    const made = mkdtempSync(join(tmpdir(), 'b-'));
    folders.push(made);
    return made;
  };
  const clientConfig = '{"proxies":{"default":{"httpProxy":"http://10.0.0.9:3128"}}}';

  it('has the client’s configuration there, readable by the agent, before the socket is', async () => {
    const dir = folder();
    const socketPath = join(dir, 's');
    const dockerConfigDir = join(dir, 'docker');
    let listening!: () => void;
    const up = new Promise<void>((resolve) => (listening = resolve));
    const server = startRuntimeBridge(
      { key: `${TOKEN}\n127.0.0.1:2376\n${clientConfig}\n`, socketPath, dockerConfigDir },
      listening,
    )!;
    servers.push(server);
    server.on('error', () => {});
    // Already on return, while the socket is still to be listened on.
    expect(readFileSync(join(dockerConfigDir, 'config.json'), 'utf8')).toBe(clientConfig);
    expect(statSync(join(dockerConfigDir, 'config.json')).mode & 0o777).toBe(0o644);
    expect(statSync(dockerConfigDir).mode & 0o777).toBe(0o755);
    if (!canListenUnix) return;
    await up;
    expect(statSync(socketPath).isSocket()).toBe(true);
  });

  it.skipIf(!canListenUnix)(
    'makes the socket of published ports beside the other only when the key says so',
    async () => {
      const start = async (ports: string) => {
        const dir = folder();
        let server!: Server;
        await new Promise<void>((resolve) => {
          server = startRuntimeBridge(
            { key: `${TOKEN}\n127.0.0.1:2376\n${clientConfig}\n${ports}\n`, socketPath: join(dir, 'docker.sock') },
            resolve,
          )!;
        });
        servers.push(server);
        return readdirSync(dir).sort();
      };
      expect(await start('ports')).toEqual(['docker.sock', 'ports.sock']);
      expect(await start('')).toEqual(['docker.sock']);
    },
  );

  it('makes nothing while the token or the gate’s address is missing', () => {
    const dir = folder();
    for (const key of ['', 'short\n127.0.0.1:2376\n', `${TOKEN}\n\n`, `${TOKEN}\nhost:0\n`])
      expect(
        startRuntimeBridge({ key, socketPath: join(dir, 's'), dockerConfigDir: join(dir, 'docker') }, () => {}),
      ).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });
});

/** Stands in for a socket, without the chance of real ones: what is written to it is taken only when the test calls `take`. */
function standIn() {
  let taking = false;
  let waiting: (() => void) | undefined;
  const state = { taken: 0, takenAtClose: undefined as number | undefined };
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      const accept = () => {
        state.taken += chunk.length;
        done();
      };
      if (taking) accept();
      else waiting = accept;
    },
  });
  // What it had when it was closed: a destroyed socket takes nothing more.
  stream.once('close', () => (state.takenAtClose = state.taken));
  const take = () => {
    taking = true;
    waiting?.();
  };
  const socket = Object.assign(stream, { setTimeout: () => stream }) as unknown as Socket;
  return { socket, state, take };
}

const closed = (socket: Socket) => new Promise<void>((resolve) => socket.once('close', () => resolve()));

/** Far more than the kernel holds for a loopback connection, so that a paused reader leaves bytes queued in the relay. */
const LARGE = 32 * 1024 * 1024;

/** Relays each connection to a target that answers `LARGE` bytes and closes at once, and reads nothing until told to. */
async function relayToClosingTarget(stallMs: number) {
  const target = standIn();
  target.take();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    pipeBoth(client, target.socket, stallMs);
    target.socket.push(Buffer.alloc(LARGE, 1));
    target.socket.push(null);
  });
  const reader = connect({ host: '127.0.0.1', port: await listen(server), allowHalfOpen: true });
  sockets.push(reader);
  reader.on('error', () => {});
  reader.pause();
  // The client's half-close, which `docker exec` without `-i` sends before the output: the target can then close.
  reader.end();
  await vi.waitFor(() => expect(target.socket.destroyed).toBe(true));
  const connections = () => new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));
  return { reader, connections };
}

/** Reads all there is, stopping for `pauseMs` after each 4 MB, and counts the bytes up to the close. */
const readInSteps = (reader: Socket, pauseMs: number) =>
  new Promise<number>((resolve) => {
    let got = 0;
    let next = 4 * 1024 * 1024;
    reader.on('data', (chunk) => {
      got += chunk.length;
      if (got < next) return;
      next += 4 * 1024 * 1024;
      reader.pause();
      setTimeout(() => reader.resume(), pauseMs);
    });
    reader.on('close', () => resolve(got));
    reader.resume();
  });

describe('a side that reads slower than the other writes (DAIL-3550)', () => {
  it.each(['first', 'second'])('gets all of it although the other has closed (the %s of the two)', async (place) => {
    const client = standIn();
    const api = standIn();
    api.take();
    if (place === 'first') pipeBoth(client.socket, api.socket);
    else pipeBoth(api.socket, client.socket);
    // As `docker exec` without `-i`: the client finishes, then the API answers and closes.
    client.socket.push('request');
    client.socket.push(null);
    await vi.waitFor(() => expect(api.socket.writableFinished).toBe(true));
    const done = closed(api.socket);
    api.socket.push(Buffer.alloc(1000, 1));
    api.socket.push(Buffer.alloc(234, 1));
    api.socket.push(null);
    await done;
    expect(client.socket.destroyed).toBe(false);
    client.take();
    await vi.waitFor(() => expect(client.state.takenAtClose).toBe(1234));
  });

  it('is ended at once when the other fails', async () => {
    const client = standIn();
    const api = standIn();
    pipeBoth(client.socket, api.socket);
    api.socket.push(Buffer.alloc(1234, 1));
    const done = closed(client.socket);
    api.socket.destroy(new Error('reset'));
    await done;
    expect(client.state.takenAtClose).toBe(0);
  });

  it('is not cut while it goes on reading, for longer than the stall time', async () => {
    const { reader } = await relayToClosingTarget(500);
    // Eight stops of 150 ms, more than twice the stall time in all.
    expect(await readInSteps(reader, 150)).toBe(LARGE);
  }, 15_000);

  it('is ended when it never reads', async () => {
    const { reader, connections } = await relayToClosingTarget(200);
    expect(await connections()).toBe(1);
    await vi.waitFor(async () => expect(await connections()).toBe(0), { timeout: 4000 });
    expect(await readInSteps(reader, 0)).toBeLessThan(LARGE);
  });

  it('gets the whole output through the bridge and the gate after its half-close', async () => {
    const api = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('error', () => {});
      socket.resume();
      socket.on('end', () => socket.end(Buffer.alloc(LARGE, 1)));
    });
    const gate = await listen(
      createRuntimeGate({ token: TOKEN, target: { host: '127.0.0.1', port: await listen(api) } }),
    );
    const bridge = await listen(createRuntimeBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    const reader = connect({ host: '127.0.0.1', port: bridge, allowHalfOpen: true });
    sockets.push(reader);
    reader.on('error', () => {});
    reader.pause();
    reader.end('POST /exec');
    expect(await readInSteps(reader, 20)).toBe(LARGE);
  }, 15_000);
});
