import { createServer, connect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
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
