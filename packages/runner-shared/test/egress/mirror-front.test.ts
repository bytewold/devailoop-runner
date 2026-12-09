import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createMirrorFront, judgeRequest } from '../../src/egress/mirror-front';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const DIGEST = `sha256:${'a'.repeat(64)}`;

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
}

async function setup(
  upstream: (url: string) => { status: number; headers?: Record<string, string>; body?: string },
  options: { ratePerSecond?: number; maxBytes?: number; now?: () => number } = {},
) {
  const seen: Seen[] = [];
  const registry = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    const answer = upstream(req.url ?? '');
    res.writeHead(answer.status, answer.headers).end(answer.body ?? '');
  });
  const upstreamPort = await listen(registry);
  const lines: Record<string, unknown>[] = [];
  const front = createMirrorFront({
    session: 'S1',
    upstream: { host: '127.0.0.1', port: upstreamPort },
    ratePerSecond: options.ratePerSecond ?? 100,
    maxBytes: options.maxBytes ?? 1_000_000,
    now: options.now,
    log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  const port = await listen(front);
  return { port, seen, lines };
}

function get(port: number, path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('judgeRequest', () => {
  it.each([
    ['GET', '/v2/'],
    ['HEAD', '/v2/library/alpine/manifests/3.20'],
    ['GET', `/v2/library/alpine/manifests/${DIGEST}`],
    ['GET', `/v2/library/alpine/blobs/${DIGEST}`],
    ['GET', '/v2/a.b_c/d__e/manifests/latest'],
  ])('allows %s %s', (method, url) => {
    expect(judgeRequest(method, url).allowed).toBe(true);
  });

  it.each([
    ['GET', '/v2/_catalog'],
    ['GET', '/v2/library/alpine/tags/list'],
    ['GET', '/v2/library/alpine/manifests/latest?n=1'],
    ['GET', '/v2/Library/alpine/manifests/latest'],
    ['GET', '/v2/library/alpine/manifests/-bad'],
    ['GET', '/v2/library/alpine/blobs/latest'],
    ['GET', `/v2/library/alpine/blobs/sha256:${'A'.repeat(64)}`],
    ['GET', '/v2/library/../etc/manifests/latest'],
    ['GET', '/v2/library/alpine/blobs/uploads/'],
    ['PUT', '/v2/library/alpine/manifests/latest'],
    ['POST', `/v2/library/alpine/blobs/${DIGEST}`],
    ['DELETE', '/v2/library/alpine/manifests/latest'],
  ])('refuses %s %s', (method, url) => {
    expect(judgeRequest(method, url).allowed).toBe(false);
  });
});

describe('the mirror front', () => {
  it('forwards a pull, with only the allowed headers, and logs it', async () => {
    const { port, seen, lines } = await setup(() => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'set-cookie': 'x=1', 'docker-content-digest': DIGEST },
      body: 'manifest',
    }));
    const answer = await get(port, '/v2/library/alpine/manifests/3.20', 'GET', {
      accept: 'application/json',
      authorization: 'Bearer secret',
      cookie: 'a=b',
      host: 'evil.example',
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe('manifest');
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.headers['docker-content-digest']).toBe(DIGEST);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(seen[0]!.headers.accept).toBe('application/json');
    expect(seen[0]!.headers.host).toMatch(/^127\.0\.0\.1:/);
    expect(lines).toContainEqual(
      expect.objectContaining({
        session: 'S1',
        method: 'GET',
        name: 'library/alpine',
        ref: '3.20',
        allowed: true,
        bytes: 8,
      }),
    );
  });

  it('refuses what is not a pull, naming the mirror, and forwards nothing', async () => {
    const { port, seen, lines } = await setup(() => ({ status: 200 }));
    const catalog = await get(port, '/v2/_catalog');
    expect(catalog.status).toBe(403);
    expect(JSON.parse(catalog.body)).toEqual({
      errors: [{ code: 'DENIED', message: expect.stringContaining("the runner's Docker Hub mirror") as string }],
    });
    const push = await get(port, '/v2/library/alpine/manifests/x', 'PUT');
    expect(push.status).toBe(405);
    expect(seen).toHaveLength(0);
    expect(lines.every((line) => line.allowed === false)).toBe(true);
  });

  it('does not follow an upstream redirect', async () => {
    const { port } = await setup(() => ({ status: 307, headers: { location: 'http://evil.example/x' } }));
    const answer = await get(port, `/v2/library/alpine/blobs/${DIGEST}`);
    expect(answer.status).toBe(502);
    expect(answer.headers.location).toBeUndefined();
    expect(answer.body).toContain('redirect');
  });

  it('limits the request rate, naming the cause', async () => {
    let at = 0;
    const { port } = await setup(() => ({ status: 200 }), { ratePerSecond: 1, now: () => at });
    for (let i = 0; i < 10; i++) expect((await get(port, '/v2/')).status).toBe(200);
    const limited = await get(port, '/v2/');
    expect(limited.status).toBe(429);
    expect(limited.body).toContain('TOOMANYREQUESTS');
    expect(limited.body).toContain("this session's request limit on the runner's Docker Hub mirror");
    at += 2000;
    expect((await get(port, '/v2/')).status).toBe(200);
  });

  it("stops serving once the session's byte cap is reached", async () => {
    const { port } = await setup(() => ({ status: 200, body: 'x'.repeat(100) }), { maxBytes: 150 });
    expect((await get(port, '/v2/')).status).toBe(200);
    await get(port, '/v2/').catch(() => undefined);
    const refused = await get(port, '/v2/');
    expect(refused.status).toBe(429);
    expect(refused.body).toContain("this session's pull limit on the runner's Docker Hub mirror was reached");
  });

  it('answers 502 when the registry is down', async () => {
    const { port } = await setup(() => ({ status: 200 }));
    for (const server of servers.slice(0, 1)) server.close();
    const answer = await get(port, '/v2/');
    expect(answer.status).toBe(502);
    expect(answer.body).toContain('UNAVAILABLE');
  });

  describe('writes one line for every request, however it ends', () => {
    async function front(handler: Parameters<typeof createServer>[1], maxBytes = 1_000_000) {
      const registry = createServer(handler);
      const upstreamPort = await listen(registry);
      const lines: Record<string, unknown>[] = [];
      const server = createMirrorFront({
        session: 'S1',
        upstream: { host: '127.0.0.1', port: upstreamPort },
        ratePerSecond: 100,
        maxBytes,
        log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
      });
      return { port: await listen(server), lines };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

    it('when the byte cap is reached mid-answer', async () => {
      const { port, lines } = await front((_req, res) => void res.writeHead(200).end('x'.repeat(200_000)), 1000);
      await get(port, `/v2/library/alpine/blobs/${DIGEST}`).catch(() => undefined);
      await settle();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ allowed: false, name: 'library/alpine' });
      expect(String(lines[0]!.reason)).toContain('pull limit');
    });

    it('when the client aborts', async () => {
      const { port, lines } = await front((_req, res) => {
        res.writeHead(200);
        res.write('part');
      });
      await new Promise<void>((resolve) => {
        const req = request({ host: '127.0.0.1', port, path: '/v2/library/alpine/manifests/3.20' }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
          res.on('error', () => undefined);
        });
        req.on('error', () => undefined);
        req.end();
      });
      await settle();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ allowed: false, bytes: 4 });
      expect(String(lines[0]!.reason)).toContain('client');
    });

    it('when the registry breaks off mid-stream', async () => {
      const { port, lines } = await front((_req, res) => {
        res.writeHead(200);
        res.write('part');
        setTimeout(() => res.destroy(), 20);
      });
      await get(port, '/v2/library/alpine/manifests/3.20').catch(() => undefined);
      await settle();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ allowed: false, bytes: 4 });
    });

    it('once, for a request that ends normally', async () => {
      const { port, lines } = await front((_req, res) => void res.writeHead(200).end('ok'));
      await get(port, '/v2/');
      await settle();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ allowed: true, bytes: 2 });
    });
  });
});
