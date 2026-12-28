// Checks the Chromium zip of the screenshot image against pinned sha256 values (DAIL-2423).
//   node chromium.mjs serve <chromium-pins.json> -- <command> [args...]   (the Dockerfile's build step)
//   node chromium.mjs pin [<chromium-pins.json>]                           (the "Licences" workflow)
// playwright-core checks only the size of the headless shell zip it downloads, and it cannot install from a local file.
// `serve` therefore starts a server on 127.0.0.1, points playwright-core's download host at it and runs the install as
// its child. The server hands out a zip only when the path is one of the pins' keys and the sha256 of what the CDN sent
// equals the pin: an unpinned path gets 404, a network fault 502 (retry.mjs, around the install, retries it), and a
// hash that differs is final: the child is stopped and the exit code is 3, with no retry. Playwright still unpacks the
// zip and sets it up, so nothing depends on its install layout. Bind-mounted into the build step, not in the image.
// The upstream hosts are fixed here and are not read from the environment, so no variable can feed `pin`'s two sources
// from one place or point the build somewhere else; the functions take them as arguments for the tests.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const PLAYWRIGHT_CDN = 'https://cdn.playwright.dev';
export const CHROME_FOR_TESTING = 'https://storage.googleapis.com/chrome-for-testing-public';
/** The exit code of a checksum mismatch: not a network fault, so never retried. */
export const MISMATCH_EXIT_CODE = 3;
const SHA256 = /^[0-9a-f]{64}$/;

/** The CDN path of the headless shell zip of each platform (playwright-core's `cftUrl`), the keys of the pins. */
export function downloadPaths(chromiumVersion) {
  const prefix = `builds/cft/${chromiumVersion}`;
  return {
    amd64: `${prefix}/linux64/chrome-headless-shell-linux64.zip`,
    arm64: `${prefix}/linux-arm64/chrome-headless-shell-linux-arm64.zip`,
  };
}

/**
 * The CDN path of Playwright's own ffmpeg of each platform. Its installer always downloads it with Chromium and has no option not to
 * (it records videos, which shoot.mjs never does), so it is pinned too. Only Playwright publishes this build, so there is no second source
 * to compare it with when it is pinned: the pin holds later builds to the same file.
 */
export function ffmpegPaths(ffmpegRevision) {
  const prefix = `builds/ffmpeg/${ffmpegRevision}`;
  return { amd64: `${prefix}/ffmpeg-linux.zip`, arm64: `${prefix}/ffmpeg-linux-arm64.zip` };
}

/** The same file in Chrome for Testing's own bucket, which playwright's `builds/cft/` mirrors. */
export function chromeForTestingPath(path) {
  return path.replace(/^builds\/cft\//, '');
}

/** Throws unless the pins are the two platforms of their Chromium version and of their ffmpeg revision, each with a full sha256 (never "no check"). */
export function validatePins(pins) {
  if (
    !pins ||
    typeof pins !== 'object' ||
    typeof pins.chromiumVersion !== 'string' ||
    typeof pins.ffmpegRevision !== 'string' ||
    !pins.pins
  )
    throw new Error('chromium-pins.json is not {playwrightCore, chromiumVersion, ffmpegRevision, pins}.');
  const expected = [
    ...Object.values(downloadPaths(pins.chromiumVersion)),
    ...Object.values(ffmpegPaths(pins.ffmpegRevision)),
  ].sort();
  const actual = Object.keys(pins.pins).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual))
    throw new Error(
      `chromium-pins.json must pin exactly ${expected.join(' and ')}; it pins ${actual.join(', ') || 'nothing'}.`,
    );
  for (const [path, hash] of Object.entries(pins.pins))
    if (typeof hash !== 'string' || !SHA256.test(hash))
      throw new Error(
        `chromium-pins.json has no sha256 for ${path}. Run the "Licences" workflow (.github/workflows/licences.yml) on this branch, unpack its artifact at the repository root and commit apps/runner/screenshot/chromium-pins.json.`,
      );
}

async function hashDownload(url, file) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`${url} answered ${response.status}`);
  const hash = createHash('sha256');
  let size = 0;
  const counter = async function* (source) {
    for await (const chunk of source) {
      hash.update(chunk);
      size += chunk.length;
      yield chunk;
    }
  };
  await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(file));
  const length = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(length) && length !== size) throw new Error(`${url}: ${size} bytes of ${length}`);
  return hash.digest('hex');
}

/**
 * Runs `command` with playwright's download host pointed at a server that serves only pinned, verified zips.
 * Resolves with the command's exit code, or MISMATCH_EXIT_CODE after a checksum mismatch.
 */
export async function serve({ pins, upstream, command, args = [], log = console.error }) {
  validatePins(pins);
  const dir = mkdtempSync(join(tmpdir(), 'chromium-pins-'));
  const verified = new Map(); // key -> file, so that a retried install does not download again
  const requested = [];
  let mismatch = false;
  let child;
  let counter = 0;
  const stopChild = () => {
    try {
      if (child?.pid) process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  };
  const server = createServer((request, response) => {
    void (async () => {
      const key = (request.url ?? '').replace(/^\//, '');
      requested.push(key);
      if (mismatch) return void response.writeHead(403).end();
      if (request.method !== 'GET' || !Object.hasOwn(pins.pins, key)) {
        log(`chromium: refused ${request.method} /${key.slice(0, 200)}: not a pinned download`);
        return void response.writeHead(404).end();
      }
      let file = verified.get(key);
      if (!file) {
        const temp = join(dir, `download-${++counter}.zip`);
        let actual;
        try {
          actual = await hashDownload(`${upstream}/${key}`, temp);
        } catch (error) {
          rmSync(temp, { force: true });
          log(`chromium: could not download ${key}: ${error instanceof Error ? error.message : error}`);
          return void response.writeHead(502).end();
        }
        if (actual !== pins.pins[key]) {
          mismatch = true;
          rmSync(temp, { force: true });
          log(
            `chromium: CHECKSUM MISMATCH (not a network failure: do not re-run the job). ${key}\n  pinned: ${pins.pins[key]}\n  actual: ${actual}\nInvestigate before re-pinning: the archive on the CDN is not the one pinned.`,
          );
          stopChild();
          return void response.writeHead(502).end();
        }
        verified.set(key, temp);
        file = temp;
      }
      const size = statSync(file).size;
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': size });
      createReadStream(file).pipe(response);
    })().catch(() => response.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `http://127.0.0.1:${server.address().port}`;
  try {
    const code = await new Promise((resolve) => {
      child = spawn(command, args, {
        stdio: 'inherit',
        detached: true,
        env: { ...process.env, PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST: host, PLAYWRIGHT_DOWNLOAD_HOST: host },
      });
      child.on('error', (error) => {
        log(`chromium: could not run ${command}: ${error.message}`);
        resolve(127);
      });
      child.on('close', (status, signal) => resolve(status ?? (signal ? 143 : 1)));
    });
    return mismatch ? MISMATCH_EXIT_CODE : code;
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    serve.lastRequests = requested;
  }
}

/** Downloads the Chromium zips from both sources, and ffmpeg's from its only one, and returns the pins; throws when the two sources differ. */
export async function pin({
  chromiumVersion,
  ffmpegRevision,
  playwrightCore,
  playwrightHost,
  testingHost,
  log = console.error,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'chromium-pin-'));
  try {
    const pins = {};
    for (const [platform, path] of Object.entries(downloadPaths(chromiumVersion))) {
      const [fromPlaywright, fromGoogle] = [
        await hashDownload(`${playwrightHost}/${path}`, join(dir, 'a.zip')),
        await hashDownload(`${testingHost}/${chromeForTestingPath(path)}`, join(dir, 'b.zip')),
      ];
      if (fromPlaywright !== fromGoogle)
        throw new Error(
          `${platform}: cdn.playwright.dev sends sha256 ${fromPlaywright} but Chrome for Testing sends ${fromGoogle} for ${path}. Nothing was pinned.`,
        );
      log(`chromium: ${platform} ${fromPlaywright}  ${path}`);
      pins[path] = fromPlaywright;
    }
    for (const [platform, path] of Object.entries(ffmpegPaths(ffmpegRevision))) {
      pins[path] = await hashDownload(`${playwrightHost}/${path}`, join(dir, 'a.zip'));
      log(`chromium: ${platform} ${pins[path]}  ${path}`);
    }
    return { playwrightCore, chromiumVersion, ffmpegRevision, pins };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'serve' && rest.length >= 3 && rest[1] === '--') {
    const code = await serve({
      pins: JSON.parse(readFileSync(rest[0], 'utf8')),
      upstream: PLAYWRIGHT_CDN,
      command: rest[2],
      args: rest.slice(3),
    });
    process.exit(code);
  } else if (command === 'pin' && rest.length <= 1) {
    const modules = join(here, 'node_modules', 'playwright-core');
    if (!existsSync(join(modules, 'browsers.json'))) {
      console.error('Run npm ci in apps/runner/screenshot first.');
      process.exit(2);
    }
    const browsers = JSON.parse(readFileSync(join(modules, 'browsers.json'), 'utf8')).browsers;
    const shell = browsers.find((b) => b.name === 'chromium-headless-shell');
    const result = await pin({
      chromiumVersion: shell.browserVersion,
      ffmpegRevision: browsers.find((b) => b.name === 'ffmpeg').revision,
      playwrightCore: JSON.parse(readFileSync(join(modules, 'package.json'), 'utf8')).version,
      playwrightHost: PLAYWRIGHT_CDN,
      testingHost: CHROME_FOR_TESTING,
    });
    const out = rest[0] ?? join(here, 'chromium-pins.json');
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    console.error(`chromium: wrote ${out}`);
  } else {
    console.error(
      'Usage: node chromium.mjs serve <chromium-pins.json> -- <command> [args...] | pin [<chromium-pins.json>]',
    );
    process.exit(2);
  }
}
