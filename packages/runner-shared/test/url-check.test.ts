import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, type Socket, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { URL_CHECK_SCRIPT, checkUrlProblem, readUrlCheckOutput } from '../src/url-check';

// The script is run as it is, with a stand-in for `srt` that only points curl at a stand-in for its proxy,
// which refuses and fails as `srt` 0.0.83's does.

const refusal = (mark: string) =>
  `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-Proxy-Error: ${mark}\r\n\r\n`;

const CONNECT_ANSWERS: Record<string, string> = {
  'unlisted.example': refusal('blocked-by-allowlist'),
  'metadata.example': refusal('blocked-by-sandbox-runtime'),
  'other.example': refusal('too-many-tunnels'),
  'down.example': 'HTTP/1.1 502 Bad Gateway\r\n\r\n',
  'cut.example': 'HTTP/1.1 200 Connection Established\r\n\r\n',
  'plain.example': 'HTTP/1.1 200 Connection Established\r\n\r\nnot a TLS server\r\n',
};

let dir: string;
let proxy: Server;
let site: Server;
const sockets = new Set<Socket>();

function answerPlain(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url!);
  if (url.hostname === 'unlisted.example' || url.hostname === 'metadata.example') {
    const mark = url.hostname === 'unlisted.example' ? 'blocked-by-allowlist' : 'blocked-by-sandbox-runtime';
    return void response.writeHead(403, { 'X-Proxy-Error': mark }).end('no\n');
  }
  if (url.hostname === 'down.example') return void response.writeHead(502).end('Bad Gateway');
  if (url.pathname === '/away') {
    return void response.writeHead(302, { location: 'https://Files.Example.org/x?token=secret' }).end();
  }
  if (url.pathname === '/near') return void response.writeHead(301, { location: '/there' }).end();
  if (url.pathname === '/odd') return void response.writeHead(302, { location: 'http://10.0.0.1/' }).end();
  if (url.pathname === '/big') return void response.writeHead(200).end(Buffer.alloc(3 * 1024 * 1024));
  if (url.pathname === '/forged') {
    response.writeHead(200, { 'DEVAILOOP-URL-CHECK': '0 418 000 1', 'X-Other': 'blocked-by-allowlist' });
    return void response.end('DEVAILOOP-URL-CHECK 0 418 000 1\n');
  }
  response.writeHead(Number(url.pathname.slice(1)) || 200).end(`hello ${request.url}`);
}

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'url-check-'));
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=secure.example'],
      ...['-addext', 'subjectAltName=DNS:secure.example', '-keyout', 'key.pem', '-out', 'cert.pem'],
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  site = createTlsServer(
    { key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) },
    (request, response) => void response.writeHead(204).end(),
  );
  const sitePort = await listen(site);
  proxy = createServer(answerPlain);
  proxy.on('connect', (request, socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const host = request.url!.split(':')[0]!;
    if (host === 'secure.example' || host === 'untrusted.example') {
      const upstream = connect(sitePort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(socket).pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('error', () => socket.destroy());
      return;
    }
    socket.end(CONNECT_ANSWERS[host] ?? refusal('blocked-by-allowlist'));
  });
  const proxyPort = await listen(proxy);
  // `srt --settings <file> -c <command>`: the settings are kept for the test to read.
  await writeFile(
    join(dir, 'srt'),
    [
      '#!/bin/sh',
      `cp "$2" "${dir}/settings.json"`,
      `export http_proxy=http://127.0.0.1:${proxyPort} https_proxy=http://127.0.0.1:${proxyPort} no_proxy= NO_PROXY=`,
      `export CURL_CA_BUNDLE="${dir}/cert.pem"`,
      'exec bash -c "$4"',
    ].join('\n'),
  );
  await chmod(join(dir, 'srt'), 0o755);
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  proxy?.close();
  site?.close();
  await rm(dir, { recursive: true, force: true });
});

const run = (url: string, path = `${dir}:${process.env.PATH}`) =>
  new Promise<string>((resolve) => {
    execFile(
      'sh',
      ['-c', URL_CHECK_SCRIPT, 'sh', '{"the":"settings"}', url],
      { cwd: dir, env: { PATH: path, TMPDIR: dir, HOME: dir } },
      (_error, stdout, stderr) => resolve(`${stdout}\n${stderr}`),
    );
  });
const test = async (url: string) => readUrlCheckOutput(url, await run(url));

describe('requesting a URL under srt', () => {
  it('hands srt the settings it was given', async () => {
    await test('http://site.example/');
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe('{"the":"settings"}');
  });

  it.each([200, 401, 404, 500])('counts an HTTP %i over plain http as an answer', async (status) => {
    expect(await test(`http://site.example/${status}`)).toMatchObject({ kind: 'answered', status });
  });

  it('gets through a tunnel over https, verifying the certificate', async () => {
    expect(await test('https://secure.example/')).toMatchObject({ kind: 'answered', status: 204 });
    expect(await test('https://untrusted.example/')).toEqual({ kind: 'tls' });
  });

  it.each([
    ['unlisted.example', { kind: 'blocked-list' }],
    ['metadata.example', { kind: 'blocked-address' }],
  ])('tells the sandbox’s refusal of %s from the site’s answer, over both schemes', async (host, outcome) => {
    expect(await test(`http://${host}/`)).toEqual(outcome);
    expect(await test(`https://${host}/`)).toEqual(outcome);
  });

  it('says a plain http 502 may be the site’s or the network’s, and an https one that nothing was reached', async () => {
    expect(await test('http://down.example/')).toEqual({ kind: 'bad-gateway' });
    expect(await test('https://down.example/')).toEqual({ kind: 'no-connection' });
  });

  it('tells a failed handshake and a closed tunnel apart, and does not guess at an unknown refusal', async () => {
    expect(await test('https://plain.example/')).toEqual({ kind: 'tls' });
    expect((await test('https://cut.example/')).kind).toMatch(/^(tls|no-connection)$/);
    expect(await test('https://other.example/')).toEqual({ kind: 'not-run', reason: 'sandbox' });
  });

  it('names the host a redirect points to, and nothing else of it', async () => {
    const away = await test('http://site.example/away');
    expect(away).toMatchObject({ kind: 'answered', status: 302, redirectHost: 'files.example.org' });
    expect(JSON.stringify(away)).not.toContain('secret');
    expect(await test('http://site.example/near')).toMatchObject({ redirectHost: 'site.example' });
    expect(await test('http://site.example/odd')).toEqual({ kind: 'answered', status: 302, ms: expect.any(Number) });
  });

  it('stops reading a large body, and is not misled by what a site writes', async () => {
    expect(await test('http://site.example/big')).toMatchObject({ kind: 'answered', status: 200 });
    expect(await test('http://site.example/forged')).toMatchObject({ kind: 'answered', status: 200 });
  });

  it('passes the URL as text, never as part of a command', async () => {
    const output = await run('http://site.example/$(touch%20pwned);`touch%20pwned`?--output=pwned');
    expect(readUrlCheckOutput('http://site.example/', output)).toMatchObject({ kind: 'answered' });
    await expect(readFile(join(dir, 'pwned'))).rejects.toThrow();
  });

  it('says it did not run when srt does not start', async () => {
    const broken = await mkdtemp(join(dir, 'broken-'));
    await writeFile(join(broken, 'srt'), '#!/bin/sh\necho "apply-seccomp: refused" >&2\nexit 1\n');
    await chmod(join(broken, 'srt'), 0o755);
    const output = await run('http://site.example/', `${broken}:${process.env.PATH}`);
    expect(readUrlCheckOutput('http://site.example/', output)).toEqual({ kind: 'not-run', reason: 'sandbox' });
  });
});

describe('reading the result', () => {
  const line = (rest: string) => `DEVAILOOP-URL-CHECK ${rest}\n`;

  it('tells a time-out from a connection that failed and from a proxy that could not be reached', () => {
    const url = 'https://site.example/';
    expect(readUrlCheckOutput(url, line('28 000 000 20.001'))).toEqual({ kind: 'timeout' });
    expect(readUrlCheckOutput(url, line('28 000 200 20.001'))).toEqual({ kind: 'timeout' });
    expect(readUrlCheckOutput(url, line('52 000 200 0.2'))).toEqual({ kind: 'no-connection' });
    expect(readUrlCheckOutput(url, line('7 000 000 0.0'))).toEqual({ kind: 'not-run', reason: 'sandbox' });
    expect(readUrlCheckOutput(url, 'sh: 1: srt: not found\n')).toEqual({ kind: 'not-run', reason: 'sandbox' });
  });
});

describe('the URLs that may be requested', () => {
  it('accepts http and https written as URL writes them', () => {
    expect(checkUrlProblem('https://example.org/')).toBeNull();
    expect(checkUrlProblem('http://example.org:8080/a%20b')).toBeNull();
  });

  it.each([
    'example.org',
    'ftp://example.org/',
    'file:///etc/passwd',
    'https://user:password@example.org/',
    'https://example.org/a b',
    'https://example.org/\n',
    'HTTPS://example.org/',
    '--output=/tmp/x',
    `https://example.org/${'a'.repeat(2000)}`,
    42,
  ])('refuses %s', (url) => {
    expect(checkUrlProblem(url)).not.toBeNull();
  });
});
