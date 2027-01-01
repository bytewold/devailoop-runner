import { createServer, connect, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeGate, createRuntimePortBridge } from '../src/egress/runtime-gate';
import { createPortForwarder, type PortForwarderOptions } from '../src/runtime-ports/forwarder';
import { decodePortHeader, encodePortHeader } from '../src/runtime-ports/protocol';

describe('the port header', () => {
  it('round-trips a port in the range', () => {
    expect(decodePortHeader(encodePortHeader(40042))).toEqual({ port: 40042 });
  });

  it.each([
    ['an unknown version', Buffer.from('\x0240042\n', 'latin1'), 'version'],
    ['version 0', Buffer.from('\x0040042\n', 'latin1'), 'version'],
    ['a truncated header', Buffer.from('\x0140042', 'latin1'), 'format'],
    ['a long header', Buffer.from('\x01400421\n', 'latin1'), 'format'],
    ['non-digits', Buffer.from('\x014004a\n', 'latin1'), 'format'],
    ['a plus sign', Buffer.from('\x01+4004\n', 'latin1'), 'format'],
    ['a minus sign', Buffer.from('\x01-4004\n', 'latin1'), 'format'],
    ['a leading space', Buffer.from('\x01 4004\n', 'latin1'), 'format'],
    ['a leading zero', Buffer.from('\x0104004\n', 'latin1'), 'format'],
    ['no newline', Buffer.from('\x01400420', 'latin1'), 'format'],
    ['a port below the range', Buffer.from('\x0139999\n', 'latin1'), 'range'],
    ['a port above the range', Buffer.from('\x0140100\n', 'latin1'), 'range'],
    ['the Docker API port', Buffer.from('\x0123750\n', 'latin1'), 'range'],
  ])('refuses %s', (_name, bytes, reason) => {
    expect(decodePortHeader(bytes)).toEqual({ refused: reason });
  });

  it('takes both ends of the range', () => {
    expect(decodePortHeader(encodePortHeader(40000))).toEqual({ port: 40000 });
    expect(decodePortHeader(encodePortHeader(40099))).toEqual({ port: 40099 });
  });
});

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function listenTcp(server: Server): Promise<number> {
  closers.push(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

/** A forwarder (on TCP here: the rules are the same on its unix socket, and some sandboxes refuse a unix listen), whose range is the one port of a local echo server. */
async function setup(options: Partial<PortForwarderOptions> = {}) {
  const echoed: Socket[] = [];
  const echo = createServer((socket) => {
    echoed.push(socket);
    socket.on('error', () => undefined);
    socket.pipe(socket);
  });
  const port = await listenTcp(echo);
  const lines: string[] = [];
  const forwarder = createPortForwarder({
    target: '127.0.0.1',
    range: { first: port, last: port },
    log: (line) => lines.push(line),
    ...options,
  });
  const forwarderPort = await listenTcp(forwarder);
  const open = (): Socket => {
    const socket = connect(forwarderPort, '127.0.0.1');
    socket.on('error', () => undefined);
    closers.push(() => socket.destroy());
    return socket;
  };
  return { port, open, lines };
}

const readAll = (socket: Socket, bytes: number) =>
  new Promise<string>((resolve) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk.toString();
      if (text.length >= bytes) resolve(text);
    });
    socket.on('close', () => resolve(text));
  });
const closed = (socket: Socket) => new Promise<void>((resolve) => socket.on('close', () => resolve()));

describe('the port forwarder', () => {
  it('caps the buffers of the socket it dials (DAIL-3591)', async () => {
    const capped: Socket[] = [];
    const { port, open } = await setup({ limit: (socket) => void capped.push(socket) });
    const socket = open();
    socket.write(Buffer.concat([encodePortHeader(port), Buffer.from('hello')]));
    expect(await readAll(socket, 5)).toBe('hello');
    expect(capped.map((s) => s.remotePort)).toEqual([port]);
  });

  it('carries a connection to the target on a port in the range, with bytes sent beside the header kept', async () => {
    const { port, open } = await setup();
    const socket = open();
    socket.write(Buffer.concat([encodePortHeader(port), Buffer.from('hel')]));
    socket.write('lo');
    expect(await readAll(socket, 5)).toBe('hello');
  });

  it('refuses a port outside the range, and logs it', async () => {
    const { port, open, lines } = await setup();
    const socket = open();
    socket.write(encodePortHeader(port + 1));
    await closed(socket);
    expect(lines.join('\n')).toContain('bad header (range)');
  });

  it('refuses a header with an unknown version', async () => {
    const { port, open } = await setup();
    const socket = open();
    socket.write(Buffer.from(`\x02${port}\n`, 'latin1'));
    await closed(socket);
  });

  it('refuses a header of bad bytes and one that never finishes', async () => {
    const { open } = await setup({ headerTimeoutMs: 50 });
    const bad = open();
    bad.write(Buffer.from('GET / HTTP/1.1\r\n', 'latin1'));
    await closed(bad);
    const slow = open();
    slow.write(Buffer.from('\x01400', 'latin1'));
    await closed(slow);
  });

  it('closes a connection whose target does not answer', async () => {
    const { open } = await setup({ range: { first: 1, last: 99999 } });
    const socket = open();
    socket.write(encodePortHeader(10001));
    await closed(socket);
  });

  it('closes the 129th connection at once and counts waiting headers', async () => {
    const { port, open, lines } = await setup({ maxConnections: 3, headerTimeoutMs: 60_000 });
    const held = [open(), open(), open()];
    for (const socket of held) socket.write(Buffer.from('\x01', 'latin1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const extra = open();
    await closed(extra);
    expect(lines.join('\n')).toContain('too many connections');
    // A free slot is given back when a connection ends.
    held[0]?.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = open();
    again.write(Buffer.concat([encodePortHeader(port), Buffer.from('ok')]));
    expect(await readAll(again, 2)).toBe('ok');
  });

  it('ends an idle connection and one that outlives its lifetime', async () => {
    const idle = await setup({ idleTimeoutMs: 50 });
    const a = idle.open();
    a.write(encodePortHeader(idle.port));
    await closed(a);
    const long = await setup({ lifetimeMs: 100 });
    const b = long.open();
    b.write(encodePortHeader(long.port));
    const keepAlive = setInterval(() => b.write('x'), 20);
    await closed(b);
    clearInterval(keepAlive);
  });

  it('logs refusals at a limited rate and counts those left out', async () => {
    const { open, lines } = await setup({ logIntervalMs: 60_000 });
    for (let n = 0; n < 5; n += 1) {
      const socket = open();
      socket.write(Buffer.from('\x01xxxxx\n', 'latin1'));
      await closed(socket);
    }
    expect(lines).toHaveLength(1);
  });

  it('takes an address only, never a name', () => {
    expect(() => createPortForwarder({ target: 'container-runtime' })).toThrow(/not a name/);
    expect(() => createPortForwarder({ target: '172.20.0.2' })).not.toThrow();
  });
});

/** Far more than the kernel holds for a loopback connection, so that a paused reader leaves bytes queued in the forwarder. */
const LARGE = 32 * 1024 * 1024;

/** Stands in for the connection to a target, without the chance of real sockets: `dial` returns it. */
function standIn(write: (chunk: Buffer, done: () => void) => void = (_chunk, done) => done(), allowHalfOpen = true) {
  const socket = new Duplex({
    allowHalfOpen,
    read() {},
    write: (chunk: Buffer, _encoding, done) => write(chunk, done),
    // As a service does, it closes its side once it has been told that nothing more comes.
    final(done) {
      this.push(null);
      done();
    },
  });
  queueMicrotask(() => socket.emit('connect'));
  return Object.assign(socket, { setTimeout: () => socket }) as unknown as Socket;
}

/** A target that answers `LARGE` bytes and closes at once, so its close comes while the client's side still has bytes queued. */
function closingTarget() {
  const socket = standIn();
  socket.once('end', () => socket.end());
  queueMicrotask(() => {
    socket.push(Buffer.alloc(LARGE, 1));
    socket.push(null);
  });
  return socket;
}

/** Sends the header and reads nothing until `read` is called, which counts every byte up to the close. */
function slowReader(forwarderPort: number, port: number) {
  const socket = connect(forwarderPort, '127.0.0.1');
  socket.on('error', () => undefined);
  closers.push(() => socket.destroy());
  socket.pause();
  socket.write(encodePortHeader(port));
  return {
    socket,
    read: () =>
      new Promise<number>((resolve) => {
        let got = 0;
        socket.on('data', (chunk) => (got += chunk.length));
        socket.on('close', () => resolve(got));
        socket.resume();
      }),
  };
}

/** Reads all there is, a step at a time, writing a few bytes at each step, as HTTP/2 does for what it has read. */
function readWhileSending(socket: Socket) {
  return new Promise<{ got: number; failed: string | undefined }>((resolve) => {
    let got = 0;
    let failed: string | undefined;
    let next = 1024 * 1024;
    socket.on('error', (error) => (failed = error.message));
    socket.on('data', (chunk: Buffer) => {
      got += chunk.length;
      if (got < next) return;
      next += 1024 * 1024;
      socket.pause();
      socket.write('window update');
      setTimeout(() => socket.resume(), 10);
    });
    socket.on('close', () => resolve({ got, failed }));
    socket.resume();
  });
}

const connectionsOf = (server: Server) =>
  new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));

describe('a side that reads slower than the other writes (DAIL-3548)', () => {
  it('gets the whole answer of a target that has closed', async () => {
    let target: Socket | undefined;
    const forwarder = createPortForwarder({ dial: () => (target = closingTarget()) });
    const reader = slowReader(await listenTcp(forwarder), 40001);
    await vi.waitFor(() => expect(target?.destroyed).toBe(true));
    expect(await reader.read()).toBe(LARGE);
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });

  it('gets to the target the whole of what a client sent before it closed', async () => {
    let got = 0;
    let gotAtClose: number | undefined;
    const forwarder = createPortForwarder({
      dial: () => {
        const target = standIn((chunk, done) => {
          // Slow: the client has closed long before this has been taken.
          setTimeout(() => {
            got += chunk.length;
            done();
          }, 20);
        });
        // What it had when it was closed: a destroyed socket takes nothing more.
        target.once('close', () => (gotAtClose = got));
        return target;
      },
    });
    const client = connect(await listenTcp(forwarder), '127.0.0.1');
    client.on('error', () => undefined);
    const sent = 2 * 1024 * 1024;
    client.end(Buffer.concat([encodePortHeader(40001), Buffer.alloc(sent, 1)]));
    await vi.waitFor(() => expect(gotAtClose).toBeDefined(), { timeout: 10_000 });
    expect(gotAtClose).toBe(sent);
  }, 15_000);

  it('is still ended by the idle timeout when it never reads', async () => {
    const forwarder = createPortForwarder({ dial: closingTarget, idleTimeoutMs: 200 });
    const reader = slowReader(await listenTcp(forwarder), 40001);
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(1));
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0), { timeout: 4000 });
    expect(await reader.read()).toBeLessThan(LARGE);
  });

  it.each([
    ['', false],
    [' to a client that goes on sending', true],
  ])(
    'gets the whole answer through the bridge and the gate%s',
    async (_name, sending) => {
      // A published port on the gate's loopback, in the forward's range: another run may hold one, so try the next.
      const app = createServer((socket) => {
        socket.on('error', () => undefined);
        socket.once('data', () => socket.end(Buffer.alloc(LARGE, 1)));
      });
      let port = 40000 + Math.floor(Math.random() * 100);
      for (let tries = 0; !app.listening; tries += 1, port = 40000 + ((port - 39999) % 100)) {
        expect(tries).toBeLessThan(100);
        await new Promise<void>((resolve) => {
          app.once('error', () => resolve());
          app.listen(port, '127.0.0.1', resolve);
        });
        if (app.listening) break;
      }
      closers.push(() => app.close());
      const token = 'a'.repeat(64);
      const gate = await listenTcp(createRuntimeGate({ token, target: { host: '127.0.0.1', port: 1 } }));
      const bridge = createRuntimePortBridge({ target: { host: '127.0.0.1', port: gate }, token });
      const reader = slowReader(await listenTcp(bridge), port);
      reader.socket.write('GET');
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!sending) expect(await reader.read()).toBe(LARGE);
      else expect(await readWhileSending(reader.socket)).toEqual({ got: LARGE, failed: undefined });
    },
    30_000,
  );
});

describe('a client that goes on sending after the target has closed (DAIL-3615)', () => {
  /** A target that answers `bytes` to the first thing it gets and closes. */
  async function closingForwarder(options: Partial<PortForwarderOptions> = {}, bytes = LARGE) {
    const app = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.end(Buffer.alloc(bytes, 1)));
    });
    const port = await listenTcp(app);
    const forwarder = createPortForwarder({ target: '127.0.0.1', range: { first: port, last: port }, ...options });
    const forwarderPort = await listenTcp(forwarder);
    const open = (allowHalfOpen = false): Socket => {
      const socket = connect({ port: forwarderPort, host: '127.0.0.1', allowHalfOpen });
      socket.on('error', () => undefined);
      closers.push(() => socket.destroy());
      socket.write(Buffer.concat([encodePortHeader(port), Buffer.from('go')]));
      return socket;
    };
    return { forwarder, open };
  }

  /** Reads to the end of the answer of a connection that stays open on the client's side. */
  const answered = (socket: Socket) =>
    new Promise<void>((resolve) => {
      socket.once('end', () => resolve());
      socket.resume();
    });

  it('gives a slow client all of it', async () => {
    const { forwarder, open } = await closingForwarder();
    expect(await readWhileSending(open())).toEqual({ got: LARGE, failed: undefined });
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  }, 30_000);

  it('keeps the slot of a connection until the client closes it', async () => {
    const lines: string[] = [];
    const { forwarder, open } = await closingForwarder({ maxConnections: 1, log: (line) => lines.push(line) }, 3);
    const held = open(true);
    await answered(held);
    await closed(open());
    expect(lines.join('\n')).toContain('too many connections');
    held.end();
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
    expect(await readAll(open(), 3)).toHaveLength(3);
  });

  it('ends a client that goes on sending and never closes, by the lifetime', async () => {
    const { forwarder, open } = await closingForwarder({ lifetimeMs: 300 }, 3);
    const socket = open(true);
    await answered(socket);
    const sending = setInterval(() => socket.write('x'), 20);
    closers.push(() => clearInterval(sending));
    await closed(socket);
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });

  it('gives the slot back when the target fails while what a closed client sent is still queued', async () => {
    const targets: Socket[] = [];
    // Takes nothing, and ends its own side when the other does, as a socket does.
    const forwarder = createPortForwarder({
      maxConnections: 1,
      dial: () => {
        const target = standIn(() => undefined, false);
        targets.push(target);
        return target;
      },
    });
    const port = await listenTcp(forwarder);
    const client = connect(port, '127.0.0.1');
    client.on('error', () => undefined);
    client.write(Buffer.concat([encodePortHeader(40001), Buffer.from('data')]));
    await vi.waitFor(() => expect(targets[0]?.writableLength).toBeGreaterThan(0));
    targets[0]!.push(null);
    // The client ends its side on this end of the answer, and is then gone.
    client.resume();
    await closed(client);
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
    targets[0]!.destroy(new Error('reset'));
    const next = connect(port, '127.0.0.1');
    next.on('error', () => undefined);
    closers.push(() => next.destroy());
    next.write(encodePortHeader(40001));
    await vi.waitFor(() => expect(targets).toHaveLength(2));
  });
});

describe('a side that finishes its half first (DAIL-3592)', () => {
  /** A service that keeps its side open when the other finishes, and takes what comes. */
  async function halfOpenService(serve: (socket: Socket) => void, options: Partial<PortForwarderOptions> = {}) {
    const app = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('error', () => undefined);
      closers.push(() => socket.destroy());
      serve(socket);
    });
    const port = await listenTcp(app);
    const forwarder = createPortForwarder({ target: '127.0.0.1', range: { first: port, last: port }, ...options });
    const forwarderPort = await listenTcp(forwarder);
    const open = (): Socket => {
      const socket = connect({ port: forwarderPort, host: '127.0.0.1', allowHalfOpen: true });
      socket.on('error', () => undefined);
      closers.push(() => socket.destroy());
      return socket;
    };
    return { port, forwarder, open };
  }

  /** Everything up to the other side's end. */
  const readToEnd = (socket: Socket) =>
    new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (chunk) => (text += chunk.toString()));
      socket.on('end', () => resolve(text));
      socket.on('close', () => resolve(text));
    });

  /** Answers some time after the request has ended. */
  const answersAtEnd = (socket: Socket) => {
    let asked = '';
    socket.on('data', (chunk) => (asked += chunk.toString()));
    socket.on('end', () => setTimeout(() => socket.end(`got ${asked}`), 50));
  };

  it('gives a client that half-closes after its request the whole answer, and then ends the connection', async () => {
    const { port, forwarder, open } = await halfOpenService(answersAtEnd);
    const socket = open();
    socket.end(Buffer.concat([encodePortHeader(port), Buffer.from('request')]));
    expect(await readToEnd(socket)).toBe('got request');
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });

  it('passes on a half-close through the bridge and the gate', async () => {
    const app = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('error', () => undefined);
      answersAtEnd(socket);
    });
    let port = 40000 + Math.floor(Math.random() * 100);
    for (let tries = 0; !app.listening; tries += 1, port = 40000 + ((port - 39999) % 100)) {
      expect(tries).toBeLessThan(100);
      await new Promise<void>((resolve) => {
        app.once('error', () => resolve());
        app.listen(port, '127.0.0.1', resolve);
      });
      if (app.listening) break;
    }
    closers.push(() => app.close());
    const token = 'a'.repeat(64);
    const gate = await listenTcp(createRuntimeGate({ token, target: { host: '127.0.0.1', port: 1 } }));
    const bridge = createRuntimePortBridge({ target: { host: '127.0.0.1', port: gate }, token });
    const socket = connect({ port: await listenTcp(bridge), host: '127.0.0.1', allowHalfOpen: true });
    closers.push(() => socket.destroy());
    socket.end(Buffer.concat([encodePortHeader(port), Buffer.from('request')]));
    expect(await readToEnd(socket)).toBe('got request');
  });

  it('carries what a client sends after the service has half-closed', async () => {
    let heard: Promise<string> | undefined;
    const { port, forwarder, open } = await halfOpenService((socket) => {
      heard = readToEnd(socket);
      socket.end('hello');
    });
    const socket = open();
    socket.write(encodePortHeader(port));
    expect(await readToEnd(socket)).toBe('hello');
    socket.end('and then');
    expect(await heard).toBe('and then');
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });

  it('ends a half-closed connection to a service that says nothing, by the idle timeout', async () => {
    const { port, forwarder, open } = await halfOpenService((socket) => socket.resume(), { idleTimeoutMs: 300 });
    const socket = open();
    socket.end(encodePortHeader(port));
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(1));
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0), { timeout: 4000 });
  });

  it('ends a client that finishes before its header is whole', async () => {
    const { forwarder, open } = await halfOpenService(() => undefined, { headerTimeoutMs: 60_000 });
    const socket = open();
    socket.end(Buffer.from('\x01400', 'latin1'));
    await readToEnd(socket);
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });

  it('ends by the idle timeout a finished service that does not take the last of what a gone client sent', async () => {
    let target: Socket | undefined;
    const forwarder = createPortForwarder({
      idleTimeoutMs: 200,
      dial: () => {
        let idle: NodeJS.Timeout | undefined;
        const socket = standIn(() => undefined);
        // A socket's idle timer, as far as a target that does nothing has one.
        socket.setTimeout = (ms: number, then?: () => void) => {
          clearTimeout(idle);
          if (ms > 0 && then) idle = setTimeout(then, ms);
          return socket;
        };
        socket.once('close', () => clearTimeout(idle));
        queueMicrotask(() => socket.push(null));
        return (target = socket);
      },
    });
    const client = connect(await listenTcp(forwarder), '127.0.0.1');
    client.on('error', () => undefined);
    client.resume();
    client.end(Buffer.concat([encodePortHeader(40001), Buffer.from('data')]));
    await closed(client);
    await vi.waitFor(() => expect(target?.destroyed).toBe(true), { timeout: 4000 });
    expect(await connectionsOf(forwarder)).toBe(0);
  });

  it('gets to the service what a client sent before it left, when the service then writes to it', async () => {
    let release = () => {};
    let got = '';
    let finished = false;
    let target: Socket | undefined;
    const forwarder = createPortForwarder({
      dial: () => {
        target = standIn((chunk, done) => {
          release = () => {
            got += chunk.toString();
            done();
          };
        });
        target.once('finish', () => (finished = true));
        return target;
      },
    });
    const client = connect(await listenTcp(forwarder), '127.0.0.1');
    client.on('error', () => undefined);
    client.end(Buffer.concat([encodePortHeader(40001), Buffer.from('last words')]));
    await vi.waitFor(() => expect(target?.writableEnded).toBe(true));
    client.destroy();
    // The first write to a socket that has gone is taken; the next fails.
    for (let n = 0; n < 3; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      target!.push('too late');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(target!.destroyed).toBe(false);
    release();
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(got).toBe('last words');
    await vi.waitFor(async () => expect(await connectionsOf(forwarder)).toBe(0));
  });
});
