import { createServer as createHttpServer } from 'node:http';
import { type Server, createServer, connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type EgressNet, createEgressProxy, parseTarget } from '../../src/egress/proxy';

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
  overrides: { maxTunnels?: number } = {},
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
  return { port: (proxy.address() as { port: number }).port, lines, connected };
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
