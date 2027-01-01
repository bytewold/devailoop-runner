import { createServer as createHttpServer } from 'node:http';
import { type Server, createServer, connect, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EgressNet,
  type EgressProxyOptions,
  MAX_TUNNELS,
  SPARE_CONNECTIONS,
  createEgressProxy,
  parseTarget,
} from '../../src/egress/proxy';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** An echo server standing in for a public site. */
async function echo(): Promise<number> {
  const server = createServer((socket) => socket.pipe(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function start(
  rules: { sites: string[]; model?: { host: string; port: number }; modelPlainHttp?: boolean },
  answers: Record<string, string[]>,
  echoPort: number,
  overrides: { maxTunnels?: number; idleMs?: number; net?: EgressNet; limits?: EgressProxyOptions['limits'] } = {},
) {
  const lines: Record<string, unknown>[] = [];
  const connected: { address: string; port: number }[] = [];
  const net: EgressNet = {
    resolve: async (host) => {
      const found = answers[host];
      if (!found) throw new Error('no such name');
      return found;
    },
    // The stand-in "internet" is the echo server, whatever the address.
    connect: (address, port) =>
      new Promise<Socket>((resolve, reject) => {
        connected.push({ address, port });
        const socket = connect({ host: '127.0.0.1', port: echoPort });
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      }),
  };
  const proxy = createEgressProxy({
    session: 'S1',
    rules,
    net,
    log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    ...overrides,
  });
  servers.push(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  // The proxy's side of each client's connection.
  const clients: Socket[] = [];
  proxy.on('connect', (_req, socket) => clients.push(socket as Socket));
  return { port: (proxy.address() as { port: number }).port, lines, connected, clients, proxy };
}

/** Sends a raw request and returns what comes back until the proxy closes or `until` is seen. */
function ask(port: number, request: string, until?: string): Promise<{ text: string; socket: Socket }> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    let text = '';
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
      if (until && text.includes(until)) resolve({ text, socket });
    });
    socket.on('close', () => resolve({ text, socket }));
    socket.on('error', () => resolve({ text, socket }));
  });
}
const status = (text: string) => text.split(' ')[1];
const tunnel = (target: string) => `CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`;

describe('the egress proxy', () => {
  it('tunnels to a listed name and connects to the address it checked', async () => {
    const echoPort = await echo();
    const p = await start({ sites: ['example.com'] }, { 'example.com': ['93.184.216.34'] }, echoPort);
    const { text, socket } = await ask(p.port, tunnel('example.com:443'), '200 Connection Established\r\n\r\n');
    expect(status(text)).toBe('200');
    socket.write('ping');
    await new Promise((resolve) => socket.once('data', resolve));
    socket.destroy();
    expect(p.connected).toEqual([{ address: '93.184.216.34', port: 443 }]);
    expect(p.lines).toContainEqual({
      event: 'decision',
      session: 'S1',
      host: 'example.com',
      port: 443,
      allowed: true,
      reason: 'listed (example.com)',
    });
  });

  it('forwards the bytes that arrive in the same write as the CONNECT head', async () => {
    const echoPort = await echo();
    const p = await start({ sites: ['example.com'] }, { 'example.com': ['93.184.216.34'] }, echoPort);
    const { text, socket } = await ask(p.port, `${tunnel('example.com:443')}EARLY-BYTES`, 'EARLY-BYTES');
    socket.destroy();
    expect(text).toContain('EARLY-BYTES');
  });

  it('refuses a name that is not listed', async () => {
    const p = await start({ sites: ['example.com'] }, { 'other.org': ['93.184.216.34'] }, await echo());
    expect(status((await ask(p.port, tunnel('other.org:443'))).text)).toBe('403');
    expect(p.connected).toEqual([]);
    expect(p.lines[0]).toMatchObject({ allowed: false, reason: 'not on the site list', host: 'other.org' });
  });

  it('refuses IP literals and other ports', async () => {
    const p = await start({ sites: ['*'] }, {}, await echo());
    for (const target of ['93.184.216.34:443', '[2606:4700::1]:443', '127.0.0.1:443', 'example.com:8080'])
      expect(status((await ask(p.port, tunnel(target))).text)).toBe('403');
    expect(p.connected).toEqual([]);
  });

  it('refuses a name when any of its addresses is not public', async () => {
    const answers = {
      'mixed.example.com': ['93.184.216.34', '10.0.0.5'],
      'meta.example.com': ['169.254.169.254'],
      'v6.example.com': ['::ffff:127.0.0.1'],
    };
    const p = await start({ sites: ['*'] }, answers, await echo());
    for (const name of Object.keys(answers))
      expect(status((await ask(p.port, tunnel(`${name}:443`))).text)).toBe('403');
    expect(p.connected).toEqual([]);
    expect(p.lines[0]).toMatchObject({ allowed: false, reason: 'resolves to 10.0.0.5: private (10/8)' });
  });

  it('answers 502 for a name that does not resolve', async () => {
    const p = await start({ sites: ['*'] }, {}, await echo());
    expect(status((await ask(p.port, tunnel('nowhere.example.com:443'))).text)).toBe('502');
  });

  it('allows the pinned model endpoint even when it is private', async () => {
    const p = await start(
      { sites: [], model: { host: 'llm.local', port: 11434 } },
      { 'llm.local': ['192.168.1.9'] },
      await echo(),
    );
    expect(status((await ask(p.port, tunnel('llm.local:11434'), '\r\n\r\n')).text)).toBe('200');
    expect(status((await ask(p.port, tunnel('llm.local:443'))).text)).toBe('403');
  });

  it("refuses the model endpoint on the proxy of a container runtime's network, which has none, while the session's own allows it", async () => {
    const echoPort = await echo();
    const answers = {
      'api.anthropic.com': ['160.79.104.10'],
      'llm.internal': ['10.0.0.5'],
      'example.com': ['93.184.216.34'],
    };
    const sites = ['example.com'];
    const session = await start({ sites, model: { host: 'api.anthropic.com', port: 443 } }, answers, echoPort);
    const runtime = await start({ sites }, answers, echoPort);
    expect(
      status((await ask(session.port, tunnel('api.anthropic.com:443'), '200 Connection Established\r\n\r\n')).text),
    ).toBe('200');
    const refused = await ask(runtime.port, tunnel('api.anthropic.com:443'));
    expect(status(refused.text)).toBe('403');
    expect(runtime.lines).toContainEqual(
      expect.objectContaining({ host: 'api.anthropic.com', allowed: false, reason: 'not on the site list' }),
    );
    expect(runtime.connected).toEqual([]);
    // A Local LLM's address and port are not pinned there either: refused for the port, before anything is resolved.
    expect(status((await ask(runtime.port, tunnel('llm.internal:11434'))).text)).toBe('403');
    expect(status((await ask(runtime.port, tunnel('host.docker.internal:11434'))).text)).toBe('403');
    expect(runtime.lines).toContainEqual(
      expect.objectContaining({ host: 'llm.internal', allowed: false, reason: 'port 11434: only 443 is open' }),
    );
    expect(runtime.lines).toContainEqual(
      expect.objectContaining({ host: 'host.docker.internal', allowed: false, reason: 'port 11434: only 443 is open' }),
    );
    expect(runtime.connected).toEqual([]);
    // A site the Project lists still works there: it carries the image pulls.
    const listed = await ask(runtime.port, tunnel('example.com:443'), '200 Connection Established\r\n\r\n');
    expect(status(listed.text)).toBe('200');
    expect(runtime.connected).toEqual([{ address: '93.184.216.34', port: 443 }]);
    listed.socket.destroy();
  });

  it('serves no plain HTTP', async () => {
    const p = await start({ sites: ['*'] }, { 'example.com': ['93.184.216.34'] }, await echo());
    const { text } = await ask(p.port, 'GET http://example.com/ HTTP/1.1\r\nhost: example.com\r\n\r\n');
    expect(status(text)).toBe('405');
    expect(p.connected).toEqual([]);
  });

  // DAIL-3591: the kernel counts what is queued in the sockets against the container's memory limit.
  it('caps the buffers of the client’s socket and of the one to the outside, and takes a bounded number', async () => {
    const atClient: Socket[] = [];
    const atUpstream: Socket[] = [];
    const limits = { client: (s: Socket) => void atClient.push(s), upstream: (s: Socket) => void atUpstream.push(s) };
    const echoPort = await echo();
    const answers = { 'example.com': ['93.184.216.34'] };
    const p = await start({ sites: ['example.com'] }, answers, echoPort, { limits });
    const { socket } = await ask(p.port, tunnel('example.com:443'), '\r\n\r\n');
    expect(atClient).toEqual(p.clients);
    expect(atUpstream.map((s) => s.remotePort)).toEqual([echoPort]);
    expect(p.proxy.maxConnections).toBe(MAX_TUNNELS + SPARE_CONNECTIONS);
    socket.destroy();
  });

  it('leaves the socket to the outside uncapped while there is a place, and caps a further one', async () => {
    const atUpstream: Socket[] = [];
    const uncapped = { places: 1, cappable: () => false };
    const limits = { client: () => {}, upstream: (s: Socket) => void atUpstream.push(s), uncapped };
    const answers = { 'example.com': ['93.184.216.34'] };
    const p = await start({ sites: ['example.com'] }, answers, await echo(), { limits });
    const first = await ask(p.port, tunnel('example.com:443'), '\r\n\r\n');
    expect(atUpstream).toEqual([]);
    const second = await ask(p.port, tunnel('example.com:443'), '\r\n\r\n');
    expect(atUpstream).toHaveLength(1);
    first.socket.destroy();
    second.socket.destroy();
  });

  it('caps both sockets of a plain-HTTP request to the model endpoint too', async () => {
    const origin = createHttpServer((_req, res) => res.end('ok'));
    servers.push(origin);
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    const originPort = (origin.address() as { port: number }).port;
    const capped: string[] = [];
    const limits = { client: () => void capped.push('client'), upstream: () => void capped.push('upstream') };
    const model = { host: 'llm.test', port: 11434 };
    const rules = { sites: [], model, modelPlainHttp: true };
    const p = await start(rules, { 'llm.test': ['10.0.0.5'] }, originPort, { limits });
    const { text } = await ask(p.port, 'GET http://llm.test:11434/v1 HTTP/1.1\r\nhost: llm.test:11434\r\n\r\n', 'ok');
    expect(status(text)).toBe('200');
    expect(capped).toEqual(['client', 'upstream']);
  });

  it('refuses a target that is not host:port, and stops at its tunnel limit', async () => {
    const answers = { 'example.com': ['93.184.216.34'] };
    const p = await start({ sites: ['example.com'] }, answers, await echo(), { maxTunnels: 1 });
    expect(status((await ask(p.port, 'CONNECT example.com HTTP/1.1\r\n\r\n')).text)).toBe('400');
    const first = await ask(p.port, tunnel('example.com:443'), '\r\n\r\n');
    expect(status(first.text)).toBe('200');
    expect(status((await ask(p.port, tunnel('example.com:443'))).text)).toBe('503');
    first.socket.destroy();
  });
});

/** Far more than the kernel holds for a loopback connection, so that a slow reader is still taking it when the server closes. */
const LARGE = 16 * 1024 * 1024;

/** A server, and a client with a tunnel to it that reads nothing until told to. */
async function tunnelToSite(serve: (socket: Socket) => void, overrides: { idleMs?: number } = {}) {
  const site = createServer((socket) => {
    socket.on('error', () => {});
    serve(socket);
  });
  servers.push(site);
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const sitePort = (site.address() as { port: number }).port;
  const p = await start({ sites: ['example.com'] }, { 'example.com': ['93.184.216.34'] }, sitePort, overrides);
  const socket = connect({ host: '127.0.0.1', port: p.port });
  let got = 0;
  let failed: string | undefined;
  socket.on('error', (error) => (failed = error.message));
  socket.write(tunnel('example.com:443'));
  // The proxy's answer, and nothing after it: the site only speaks once it is spoken to.
  await new Promise((resolve) => socket.once('data', resolve));
  socket.pause();
  /** Reads all there is, a step at a time, and says how much came; `onStep` stands for what a client sends meanwhile. */
  const read = (onStep?: () => void) =>
    new Promise<{ got: number; failed: string | undefined }>((resolve) => {
      let next = 1024 * 1024;
      socket.on('data', (chunk: Buffer) => {
        got += chunk.length;
        if (got < next) return;
        next += 1024 * 1024;
        socket.pause();
        onStep?.();
        setTimeout(() => socket.resume(), 10);
      });
      socket.on('close', () => resolve({ got, failed }));
      socket.resume();
    });
  return { ...p, socket, read };
}

const openTunnels = (server: Server) =>
  new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));

/** Stands in for the connection to a server that reads nothing until the test calls `take`. */
function slowServer() {
  let waiting: (() => void) | undefined;
  let taking = false;
  const state = { taken: 0, takenAtClose: undefined as number | undefined };
  const stream = new Duplex({
    allowHalfOpen: false,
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
  return { socket: Object.assign(stream, { setTimeout: () => stream }) as unknown as Socket, state, take };
}

describe('the end of a tunnel (DAIL-3590)', () => {
  it('gives a slow client all of it when the server closes while some is still queued in the proxy', async () => {
    let site: Socket | undefined;
    const t = await tunnelToSite((socket) => socket.once('data', () => (site = socket)));
    t.socket.write('go');
    await vi.waitFor(() => expect(site).toBeDefined());
    // Small pieces, until the client's kernel buffers are full and the proxy holds one itself: then the server closes.
    const piece = Buffer.alloc(8 * 1024, 1);
    let sent = 0;
    while (t.clients[0]!.writableLength === 0) {
      site!.write(piece);
      sent += piece.length;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    site!.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await t.read()).got).toBe(sent);
  }, 30_000);

  it('gives a slow client all of it although it goes on sending after the server has closed', async () => {
    const t = await tunnelToSite((socket) => socket.once('data', () => socket.end(Buffer.alloc(LARGE, 1))));
    t.socket.write('go');
    // As HTTP/2 does for what it has read: it must not make the kernel reset the connection.
    expect(await t.read(() => t.socket.write('window update'))).toEqual({ got: LARGE, failed: undefined });
  }, 30_000);

  it('ends a client that never reads by the idle timeout', async () => {
    const t = await tunnelToSite((socket) => socket.once('data', () => socket.end(Buffer.alloc(LARGE, 1))), {
      idleMs: 300,
    });
    t.socket.write('go');
    await vi.waitFor(async () => expect(await openTunnels(t.proxy)).toBe(0), { timeout: 5000 });
    expect((await t.read()).got).toBeLessThan(LARGE);
  });

  /** A tunnel to the stand-in server, from a client that has asked for it. */
  async function tunnelToSlowServer() {
    const server = slowServer();
    const net: EgressNet = { resolve: async () => ['93.184.216.34'], connect: async () => server.socket };
    const p = await start({ sites: ['example.com'] }, {}, 0, { net, maxTunnels: 1 });
    const { socket } = await ask(p.port, tunnel('example.com:443'), '200 Connection Established\r\n\r\n');
    return { ...p, server, socket };
  }

  it('gives a slow server all of it when it closes its side first, and counts the tunnel until then', async () => {
    const t = await tunnelToSlowServer();
    t.socket.end(Buffer.alloc(1234, 1));
    await vi.waitFor(() => expect(t.server.socket.writableEnded).toBe(true));
    const closed = new Promise((resolve) => t.socket.once('close', resolve));
    t.server.socket.push(null);
    await closed;
    await vi.waitFor(() => expect(t.clients[0]!.closed).toBe(true));
    expect(t.server.socket.destroyed).toBe(false);
    expect(status((await ask(t.port, tunnel('example.com:443'))).text)).toBe('503');
    t.server.take();
    await vi.waitFor(() => expect(t.server.state.takenAtClose).toBe(1234));
  });

  it('ends the tunnel at once when the connection to the server fails', async () => {
    const t = await tunnelToSlowServer();
    const closed = new Promise((resolve) => t.socket.once('close', resolve));
    t.server.socket.destroy(new Error('reset'));
    await closed;
  });
});

describe('parseTarget', () => {
  it('reads host:port and [v6]:port', () => {
    expect(parseTarget('example.com:443')).toEqual({ host: 'example.com', port: 443 });
    expect(parseTarget('[::1]:80')).toEqual({ host: '::1', port: 80 });
    for (const bad of ['example.com', 'example.com:0', 'example.com:99999', '::1:80', 'a b:1', ''])
      expect(parseTarget(bad)).toBeNull();
  });
});

describe('the egress proxy and a plain-http model endpoint', () => {
  /** A web server standing in for the model; the proxy's "internet" is this port. */
  async function model(): Promise<number> {
    const server = createHttpServer((req, res) => {
      res
        .writeHead(200, { 'content-type': 'text/plain' })
        .end(`model saw ${req.method} ${req.url} host=${req.headers.host}`);
    });
    servers.push(server as unknown as Server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as { port: number }).port;
  }
  const get = (port: number, url: string) => ask(port, `GET ${url} HTTP/1.1\r\nhost: x\r\n\r\n`);

  it('forwards a request for exactly the pinned endpoint, and logs it', async () => {
    const upstream = await model();
    const proxy = await start(
      { sites: [], model: { host: 'fake-model', port: 8123 }, modelPlainHttp: true },
      { 'fake-model': ['127.0.0.1'] },
      upstream,
    );
    const { text } = await get(proxy.port, 'http://fake-model:8123/v1/messages?x=1');
    expect(status(text)).toBe('200');
    expect(text).toContain('model saw GET /v1/messages?x=1');
    expect(proxy.lines).toContainEqual(expect.objectContaining({ host: 'fake-model', port: 8123, allowed: true }));
  });
  it.each([
    ['another host', 'http://other:8123/'],
    ['another port', 'http://fake-model:8124/'],
    ['an address', 'http://127.0.0.1:8123/'],
    ['a metadata address', 'http://169.254.169.254/latest/meta-data/'],
    ['https in the URL', 'https://fake-model:8123/'],
  ])('refuses %s', async (_name, url) => {
    const upstream = await model();
    const proxy = await start(
      { sites: ['example.com'], model: { host: 'fake-model', port: 8123 }, modelPlainHttp: true },
      { 'fake-model': ['127.0.0.1'] },
      upstream,
    );
    const { text } = await get(proxy.port, url);
    expect(status(text)).toBe('405');
    expect(proxy.lines.some((line) => line.allowed === true)).toBe(false);
  });
  it('forwards nothing when the model endpoint is https', async () => {
    const upstream = await model();
    const proxy = await start(
      { sites: [], model: { host: 'fake-model', port: 8123 } },
      { 'fake-model': ['127.0.0.1'] },
      upstream,
    );
    const { text } = await get(proxy.port, 'http://fake-model:8123/v1/messages');
    expect(status(text)).toBe('405');
    expect(proxy.connected).toEqual([]);
  });
});
