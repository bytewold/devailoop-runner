import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import * as chromium from '../screenshot/chromium.mjs';

const VERSION = '161.0.8219.4';
const paths = chromium.downloadPaths(VERSION) as { amd64: string; arm64: string };
const FFMPEG = '1013';
const ffmpeg = chromium.ffmpegPaths(FFMPEG) as { amd64: string; arm64: string };
const sha256 = (body: string) => createHash('sha256').update(body).digest('hex');

// A stand-in for the CDN: serves `bodies` by path and counts what was asked.
let servers: Server[] = [];
afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});
async function cdn(bodies: Record<string, string>): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url ?? '');
    const body = bodies[(request.url ?? '').slice(1)];
    if (body === undefined) return void response.writeHead(404).end();
    response.writeHead(200, { 'content-length': Buffer.byteLength(body) }).end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { url: `http://127.0.0.1:${address.port}`, asked };
}

const pinsFor = (amd64: string, arm64 = 'a'.repeat(64)) => ({
  playwrightCore: '1.66.1',
  chromiumVersion: VERSION,
  ffmpegRevision: FFMPEG,
  pins: {
    [paths.amd64]: amd64,
    [paths.arm64]: arm64,
    [ffmpeg.amd64]: sha256('ffmpeg'),
    [ffmpeg.arm64]: 'b'.repeat(64),
  },
});

// The stand-in for the install: fetches the path from the download host it was given, the way playwright does, and
// prints the outcome of each request on stdout.
const install = (...requested: string[]) => [
  '-e',
  `(async () => { const host = process.env.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST; if (host !== process.env.PLAYWRIGHT_DOWNLOAD_HOST) process.exit(9);
    let code = 0; for (const path of ${JSON.stringify(requested)}) { const r = await fetch(host + '/' + path); console.log(path + ' ' + r.status + ' ' + (await r.text())); if (r.status !== 200) code = 1; } process.exit(code); })()`,
];

describe('screenshot/chromium.mjs serve', () => {
  it('hands the installer a zip whose sha256 equals the pin, and exits with the install code', async () => {
    const upstream = await cdn({ [paths.amd64]: 'the zip' });
    const code = await chromium.serve({
      pins: pinsFor(sha256('the zip')),
      upstream: upstream.url,
      command: process.execPath,
      args: install(paths.amd64),
      log: () => undefined,
    });
    expect(code).toBe(0);
    expect(upstream.asked).toEqual([`/${paths.amd64}`]);
  });

  it("hands out Playwright's ffmpeg too, which its installer always downloads with Chromium", async () => {
    const upstream = await cdn({ [paths.amd64]: 'the zip', [ffmpeg.amd64]: 'ffmpeg' });
    const code = await chromium.serve({
      pins: pinsFor(sha256('the zip')),
      upstream: upstream.url,
      command: process.execPath,
      args: install(paths.amd64, ffmpeg.amd64),
      log: () => undefined,
    });
    expect(code).toBe(0);
  });

  it('downloads a pinned zip once, so that a retried install is served from the verified copy', async () => {
    const upstream = await cdn({ [paths.amd64]: 'the zip' });
    await chromium.serve({
      pins: pinsFor(sha256('the zip')),
      upstream: upstream.url,
      command: process.execPath,
      args: install(paths.amd64, paths.amd64),
      log: () => undefined,
    });
    expect(upstream.asked).toHaveLength(1);
  });

  it('passes on the exit code of a failing install', async () => {
    const upstream = await cdn({});
    const code = await chromium.serve({
      pins: pinsFor(sha256('x')),
      upstream: upstream.url,
      command: process.execPath,
      args: ['-e', 'process.exit(7)'],
      log: () => undefined,
    });
    expect(code).toBe(7);
  });

  it('refuses a path that is not pinned without asking the CDN, whatever the request looks like', async () => {
    const upstream = await cdn({ 'builds/cft/other.zip': 'other' });
    const messages: string[] = [];
    const code = await chromium.serve({
      pins: pinsFor(sha256('x')),
      upstream: upstream.url,
      command: process.execPath,
      args: install(
        'builds/cft/other.zip',
        `${paths.amd64}?x=1`,
        paths.amd64.replace('cft', 'c%66t'),
        `${paths.amd64}/`,
      ),
      log: (message: string) => messages.push(message),
    });
    expect(code).toBe(1);
    expect(upstream.asked).toEqual([]);
    expect(messages.join('\n')).toContain('not a pinned download');
  });

  it('stops at once with exit code 3 when the sha256 differs, and serves nothing after it', async () => {
    const upstream = await cdn({ [paths.amd64]: 'tampered', [paths.arm64]: 'fine' });
    const messages: string[] = [];
    const code = await chromium.serve({
      pins: pinsFor(sha256('the zip'), sha256('fine')),
      upstream: upstream.url,
      command: process.execPath,
      // After the mismatch the install would go on to the second platform's zip, and must not get it.
      args: [
        '-e',
        `const host = process.env.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST; fetch(host + '/${paths.amd64}').then(() => new Promise((r) => setTimeout(r, 30000)), () => process.exit(1));`,
      ],
      log: (message: string) => messages.push(message),
    });
    expect(code).toBe(chromium.MISMATCH_EXIT_CODE);
    expect(chromium.MISMATCH_EXIT_CODE).toBe(3);
    expect(upstream.asked).toEqual([`/${paths.amd64}`]);
    const text = messages.join('\n');
    expect(text).toContain('CHECKSUM MISMATCH');
    expect(text).toContain(sha256('the zip'));
    expect(text).toContain(sha256('tampered'));
  });

  it('answers 502, not a mismatch, when the CDN fails, so that the retry runs the install again', async () => {
    const upstream = await cdn({});
    const code = await chromium.serve({
      pins: pinsFor(sha256('x')),
      upstream: upstream.url,
      command: process.execPath,
      args: install(paths.amd64),
      log: () => undefined,
    });
    expect(code).toBe(1);
  });

  it('refuses pins with no hash, a short hash or the wrong paths, and never skips the check', async () => {
    for (const bad of [pinsFor(''), pinsFor('abc'), pinsFor(sha256('x').toUpperCase())]) {
      await expect(
        chromium.serve({ pins: bad, upstream: 'http://127.0.0.1:1', command: process.execPath, args: ['-e', '0'] }),
      ).rejects.toThrow(/no sha256|Licences/);
    }
    const wrong = { ...pinsFor(sha256('x')), chromiumVersion: '1.0.0.0' };
    await expect(
      chromium.serve({ pins: wrong, upstream: 'http://127.0.0.1:1', command: process.execPath }),
    ).rejects.toThrow(/must pin exactly/);
  });
});

describe('screenshot/chromium.mjs pin', () => {
  it('writes the hashes both sources agree on', async () => {
    const files = { [paths.amd64]: 'one', [paths.arm64]: 'two', [ffmpeg.amd64]: 'three', [ffmpeg.arm64]: 'four' };
    const playwright = await cdn(files);
    const testing = await cdn({
      [chromium.chromeForTestingPath(paths.amd64)]: 'one',
      [chromium.chromeForTestingPath(paths.arm64)]: 'two',
    });
    const result = await chromium.pin({
      chromiumVersion: VERSION,
      ffmpegRevision: FFMPEG,
      playwrightCore: '1.66.1',
      playwrightHost: playwright.url,
      testingHost: testing.url,
      log: () => undefined,
    });
    expect(result.pins).toEqual({
      [paths.amd64]: sha256('one'),
      [paths.arm64]: sha256('two'),
      [ffmpeg.amd64]: sha256('three'),
      [ffmpeg.arm64]: sha256('four'),
    });
    expect(() => chromium.validatePins(result)).not.toThrow();
  });

  it('pins nothing when the sources differ', async () => {
    const playwright = await cdn({ [paths.amd64]: 'one', [paths.arm64]: 'two' });
    const testing = await cdn({
      [chromium.chromeForTestingPath(paths.amd64)]: 'other',
      [chromium.chromeForTestingPath(paths.arm64)]: 'two',
    });
    await expect(
      chromium.pin({
        chromiumVersion: VERSION,
        ffmpegRevision: FFMPEG,
        playwrightCore: '1.66.1',
        playwrightHost: playwright.url,
        testingHost: testing.url,
        log: () => undefined,
      }),
    ).rejects.toThrow(/Nothing was pinned/);
  });
});
