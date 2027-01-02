FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap socat ripgrep ca-certificates procps curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1001 --create-home --shell /bin/bash agent \
 && mkdir /data && chown agent:agent /data
COPY --chmod=755 <<'EOF' /usr/local/bin/devailoop-entrypoint.mjs
// The worker's entrypoint, built into the worker's image. It enrols
// the worker if need be, fetches the worker bundle from the server, installs the Agent SDK from
// npm at the version the bundle's manifest names, and runs the bundle. Nothing here is secret.
// The bundle is run only when the release's signature on it verifies against the public keys pinned below (or the
// worker's own DEVAILOOP_BUNDLE_PUBLIC_KEYS): nothing the server says can add a key or switch the check off.
// Nothing it keeps in the volume is trusted at the next start: the bundle and the SDK are kept as the archives that were
// checked (the bundle with the signed release description), checked again, and unpacked afresh each time the worker starts.
// It holds no dollar sign, so that Compose does not interpolate it.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const env = process.env;
const dataDir = env.DEVAILOOP_DATA_DIR || '/data';
// Where the worker keeps its credential: a volume of its own on Kubernetes (the chart sets it), else the data volume.
const secretsDir = env.DEVAILOOP_SECRETS_DIR || dataDir;
// Where the unpacked bundle and the Agent SDK are kept: in the data volume unless DEVAILOOP_RUNTIME_DIR names a folder.
// The Helm chart names a folder of the worker pod's own that is not in the data volume (an emptyDir), because session
// pods mount parts of the data volume and could otherwise change the code the worker runs.
const runtimeDir = env.DEVAILOOP_RUNTIME_DIR || dataDir;
const withoutSlash = (url) => (url.endsWith('/') ? withoutSlash(url.slice(0, -1)) : url);
const server = withoutSlash(env.DEVAILOOP_SERVER_URL || '');
const registry = withoutSlash(env.DEVAILOOP_NPM_REGISTRY || 'https://registry.npmjs.org');
// `setup-github --export` makes the worker's GitHub App for a worker elsewhere: it touches nothing in the data
// volume, does not enrol (which would use up the enrolment token the cloud worker needs), and unpacks the
// bundle into a folder that is removed at the end.
const exporting = process.argv[2] === 'setup-github' && process.argv.includes('--export');
const bundlesDir = exporting ? mkdtempSync(join(tmpdir(), 'devailoop-export-')) : join(runtimeDir, 'bundle');
const credentialFile = join(secretsDir, 'worker-credential', 'credential.json');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// The release keys that sign worker-release.json: DevAILoop's own, used unless DEVAILOOP_BUNDLE_PUBLIC_KEYS gives others.
const PINNED_KEYS = [{"keyId":"a4926c25e7630ae8","publicKey":"MCowBQYDK2VwAyEAQ/UqmNZPEEqqhE0zYx9kuSHYb5HqMhQQDdXeSWj1Mz8="},{"keyId":"2e982e381c7f7b1b","publicKey":"MCowBQYDK2VwAyEAYlQAwiFcVRmJ31Lga/CYFB4Ruq+s/f/kFuswqU8JCb0="}]; // devailoop-pinned-keys
const SIGNED_CONTEXT = 'devailoop-worker-release-v1\n';
const checkOff = env.DEVAILOOP_BUNDLE_SIGNATURE?.trim() === 'off';
const floorFile = join(secretsDir, 'worker-bundle-floor');
const REFUSALS = {
  'no-pinned-keys': "this worker trusts no release key (DEVAILOOP_BUNDLE_PUBLIC_KEYS must list the public keys that verify your server's worker code; leave it unset to trust DevAILoop's own).",
  'no-signature': 'the server sent no signature for the worker code.',
  'unknown-key': 'the worker code is signed with a key this worker does not trust.',
  'bad-signature': 'the signature on the worker code does not verify.',
  'bad-index': 'the signed release description is not one this worker understands.',
  'older-version': 'the version offered is older than one this worker already ran (set DEVAILOOP_ALLOW_BUNDLE_DOWNGRADE=yes only for a rollback you meant).',
  'hash-mismatch': 'the bundle downloaded is not the one the release signature names.',
};
/** The server offered code that this worker will not run. `code` is a key of REFUSALS; `offered` the version offered, if the signature was good. */
class Refused extends Error {
  constructor(code, offered) {
    super(REFUSALS[code]);
    this.code = code;
    this.offered = offered;
  }
}
const versionPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(?![\s\S])/;
/** Negative when version a is older than b; a pre-release is older than its release. */
function compareVersions(a, b) {
  const [coreA, preA] = a.split(/-(.*)/s);
  const [coreB, preB] = b.split(/-(.*)/s);
  const partsA = coreA.split('.').map(Number);
  const partsB = coreB.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (partsA[i] !== partsB[i]) return partsA[i] < partsB[i] ? -1 : 1;
  if (preA === preB) return 0;
  if (preA === undefined) return 1;
  if (preB === undefined) return -1;
  const idsA = preA.split('.');
  const idsB = preB.split('.');
  for (let i = 0; i < Math.min(idsA.length, idsB.length); i++) {
    if (idsA[i] === idsB[i]) continue;
    const numA = /^\d+(?![\s\S])/.test(idsA[i]);
    const numB = /^\d+(?![\s\S])/.test(idsB[i]);
    if (numA && numB) return Number(idsA[i]) < Number(idsB[i]) ? -1 : 1;
    if (numA !== numB) return numA ? -1 : 1;
    return idsA[i] < idsB[i] ? -1 : 1;
  }
  return idsA.length === idsB.length ? 0 : idsA.length < idsB.length ? -1 : 1;
}

function fail(message) {
  console.error('devailoop worker: ' + message);
  process.exit(1);
}
/** The server cannot be reached: a network error or a 5xx. */
class Unreachable extends Error {}

/** The most read of an answer that is small by nature: an enrolment, a signed index, a manifest, an error. The bundle itself is not read with it. */
const SMALL_ANSWER_BYTES = 4 * 1024 * 1024;

/** Reads a body, giving up when more than `limit` bytes arrive (counted after decompression). */
async function readCapped(response, limit) {
  const tooLarge = () => new Unreachable('the answer of ' + server + ' was over ' + limit / 1024 / 1024 + ' MiB, so it was not read.');
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks = [];
  let received = 0;
  const reader = response.body?.getReader();
  for (;;) {
    const { done, value } = reader ? await reader.read() : { done: true };
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function call(path, options = {}) {
  let response;
  try {
    // A redirect is refused: following it would send the enrolment token, or the body of a call, to wherever it points.
    response = await fetch(server + path, { ...options, redirect: 'error' });
  } catch (error) {
    const reason = error.cause?.message || error.message;
    throw new Unreachable(/redirect/i.test(reason)
      ? server + ' answered with a redirect, which this worker does not follow because it would send its credential on. Set DEVAILOOP_SERVER_URL to the address it redirects to, for example the https:// one.'
      : 'cannot reach ' + server + ': ' + reason);
  }
  if (response.status >= 500) throw new Unreachable(server + ' answered ' + response.status);
  return response;
}

async function message(response) {
  try {
    return JSON.parse((await readCapped(response, SMALL_ANSWER_BYTES)).toString('utf8')).error?.message || 'The server answered ' + response.status + '.';
  } catch {
    return 'The server answered ' + response.status + '.';
  }
}

/** On Kubernetes, a worker that cannot find its credential has most likely been started by a chart that is newer than its image: the credential did not go. */
function upgradeHint() {
  return env.KUBERNETES_SERVICE_HOST ? ' (looked for the credential in ' + credentialFile + '. If this worker had enrolled before and you have just upgraded the chart, do not issue a new token: rebuild the worker image with the entrypoint of the chart\'s release and upgrade the server first, see docs/kubernetes-worker.md, "Upgrading to secrets outside /data". A worker that never enrolled, whose token ran out or whose secrets volume was lost needs a new token, see "If the volume is lost, or the token ran out".)' : '';
}

/** Writes the credential the way credential-files.ts does: a file of its own in the same folder, opened 0600, flushed, then renamed, so that a crash leaves the old credential or the whole new one. */
function writeCredential(credential, enrolledWith) {
  mkdirSync(join(secretsDir, 'worker-credential'), { recursive: true, mode: 0o700 });
  const temporary = credentialFile + '.tmp';
  rmSync(temporary, { force: true });
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify({ credential, enrolledWith }, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, credentialFile);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  chmodSync(credentialFile, 0o600);
}

async function credential() {
  const token = env.DEVAILOOP_ENROLMENT_TOKEN;
  let stored = null;
  try {
    stored = JSON.parse(readFileSync(credentialFile, 'utf8'));
  } catch {}
  if (stored?.credential && (!token || sha256(token) === stored.enrolledWith)) return stored.credential;
  if (!token) fail('this worker has no credential yet (looked in ' + credentialFile + '), and DEVAILOOP_ENROLMENT_TOKEN is not set in worker.env (.env on a one-machine install).' + upgradeHint());
  const response = await call('/api/worker/enrol', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enrolmentToken: token }),
  });
  if (!response.ok) {
    if (stored?.credential) {
      console.error('devailoop worker: the enrolment token in worker.env (.env on a one-machine install) was refused; carrying on with the stored credential.');
      return stored.credential;
    }
    fail('enrolment was refused. ' + (await message(response)) + upgradeHint());
  }
  const { credential } = JSON.parse((await readCapped(response, SMALL_ANSWER_BYTES)).toString('utf8'));
  writeCredential(credential, sha256(token));
  return credential;
}

/** What `setup-github --export` shows the server instead of a credential: the unused enrolment token, which the fetch does not use up. */
function exportHeaders() {
  const token = env.DEVAILOOP_ENROLMENT_TOKEN;
  if (!token) fail('DEVAILOOP_ENROLMENT_TOKEN is not set. Pass the worker\'s enrolment token with -e DEVAILOOP_ENROLMENT_TOKEN=... (it is not used up).');
  return { 'x-devailoop-enrolment-token': token };
}

/** Writes a file by rename, so that a crash leaves the old file or the whole new one. */
function put(file, data) {
  const temporary = file + '.tmp';
  writeFileSync(temporary, data);
  renameSync(temporary, file);
}

/** Unpacks a tar.gz that is in memory (the very bytes that were checked) into `dir`, taking no owner or permissions from it. */
function extract(bytes, dir, more = []) {
  return spawnSync('tar', ['-xzf', '-', '--no-same-owner', '--no-same-permissions', '-C', dir, ...more], { input: bytes, stdio: ['pipe', 'inherit', 'inherit'], maxBuffer: 1 << 20 });
}

/**
 * The bundle this worker last ran, if the archive kept for it is still the one that was checked: its bytes hash to the sha256
 * in `current`, and the release description kept with it carries a signature that verifies now (with the signature check
 * off, only the hash can be checked). The unpacked folder is never looked at: it is made afresh from these bytes.
 */
function cached() {
  try {
    const sha = readFileSync(join(bundlesDir, 'current'), 'utf8').trim();
    if (!/^[0-9a-f]{64}(?![\s\S])/.test(sha)) return null;
    const bytes = readFileSync(join(bundlesDir, sha + '.tar.gz'));
    if (sha256(bytes) !== sha) return null;
    if (checkOff) {
      const manifest = JSON.parse(readFileSync(join(bundlesDir, sha + '.manifest.json'), 'utf8'));
      return manifest.sha256 === sha ? { sha, bytes, manifest } : null;
    }
    const index = checkIndex(readFileSync(join(bundlesDir, sha + '.release.json')), readFileSync(join(bundlesDir, sha + '.release.json.sig')));
    return index.bundle.sha256 === sha ? { sha, bytes, manifest: index.bundle } : null;
  } catch {
    return null;
  }
}

function trustedKeys() {
  const given = env.DEVAILOOP_BUNDLE_PUBLIC_KEYS?.trim();
  if (!given) return PINNED_KEYS;
  try {
    const keys = JSON.parse(given);
    if (Array.isArray(keys)) return keys;
  } catch {}
  return fail('DEVAILOOP_BUNDLE_PUBLIC_KEYS must be a JSON list of {"keyId": "...", "publicKey": "<base64 SPKI DER>"}.');
}

/** Checks the signature on the release's index and returns the index, parsed from the very bytes that were verified. */
function checkIndex(indexBytes, signatureBytes) {
  const keys = trustedKeys();
  if (!keys.length) throw new Refused('no-pinned-keys');
  let signature;
  try {
    signature = JSON.parse(signatureBytes.toString('utf8'));
  } catch {
    throw new Refused('no-signature');
  }
  const key = keys.find((candidate) => candidate.keyId === signature?.keyId);
  if (!key) throw new Refused('unknown-key');
  let good = false;
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' });
    good = verify(null, Buffer.concat([Buffer.from(SIGNED_CONTEXT), indexBytes]), publicKey, Buffer.from(String(signature.signature), 'base64'));
  } catch {}
  if (!good) throw new Refused('bad-signature');
  let index;
  try {
    index = JSON.parse(indexBytes.toString('utf8'));
  } catch {
    throw new Refused('bad-index');
  }
  const bundle = index?.bundle;
  if (index?.schema !== 1 || index.purpose !== 'devailoop-worker-release' || typeof index.version !== 'string' || !versionPattern.test(index.version) || !/^[0-9a-f]{64}(?![\s\S])/.test(bundle?.sha256 ?? '') || !bundle.sdk) {
    throw new Refused('bad-index');
  }
  return index;
}

function readFloor() {
  try {
    const floor = readFileSync(floorFile, 'utf8').trim();
    return versionPattern.test(floor) ? floor : null;
  } catch {
    return null;
  }
}

/** The signed index of the release the server runs; refuses what does not verify or would take the worker back to an older release. */
async function signedIndex() {
  const files = [];
  for (const name of ['worker-release.json', 'worker-release.json.sig']) {
    const response = await call('/api/worker/files/' + name);
    files.push(response.ok ? await readCapped(response, SMALL_ANSWER_BYTES) : null);
  }
  if (!files[0]) throw new Refused('no-signature');
  const index = checkIndex(files[0], files[1] ?? Buffer.alloc(0));
  const floor = exporting ? null : readFloor();
  if (floor && compareVersions(index.version, floor) < 0 && env.DEVAILOOP_ALLOW_BUNDLE_DOWNGRADE?.trim() !== 'yes') throw new Refused('older-version', index.version);
  return { index, files };
}

/** Fetches the bundle when the server has a newer one than `have`. Returns what to run: its sha256, its archive's bytes and its manifest. */
async function fetchBundle(headers, have) {
  const signed = checkOff ? null : await signedIndex();
  const index = signed?.index ?? null;
  const response = await call('/api/worker/bundle', { headers: have && (!index || have.sha === index.bundle.sha256) ? { ...headers, 'if-none-match': '"' + have.sha + '"' } : headers });
  if (response.status === 304 && have) {
    if (index) {
      // The same bundle under a newer release description: keep the description that was just checked.
      put(join(bundlesDir, have.sha + '.release.json'), signed.files[0]);
      put(join(bundlesDir, have.sha + '.release.json.sig'), signed.files[1] ?? Buffer.alloc(0));
      recordFloor(index.version);
    }
    return have;
  }
  if (exporting && response.status === 401) fail('the server refused the enrolment token. ' + (await message(response)));
  if (response.status === 401 || response.status === 403) fail('the server refused this worker (' + response.status + '): it has been revoked. Add it again on the Workers page.');
  if (!response.ok) fail('the server would not send the worker bundle. ' + (await message(response)));
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha = sha256(bytes);
  let manifest;
  if (index) {
    // The signed index names the bundle: neither the server's header nor its manifest route is taken for it.
    if (sha !== index.bundle.sha256) throw new Refused('hash-mismatch', index.version);
    manifest = index.bundle;
  } else {
    const announced = (response.headers.get('x-devailoop-bundle-sha256') || '').toLowerCase();
    if (sha !== announced) fail('the bundle downloaded has sha256 ' + sha + ', not the ' + announced + ' the server announced. Refusing to run it.');
    const manifestResponse = await call('/api/worker/bundle/manifest', { headers });
    if (!manifestResponse.ok) fail('the server would not send the bundle manifest. ' + (await message(manifestResponse)));
    manifest = JSON.parse((await readCapped(manifestResponse, SMALL_ANSWER_BYTES)).toString('utf8'));
    if (manifest.sha256 !== sha) fail('the manifest names sha256 ' + manifest.sha256 + ', not ' + sha + '. Refusing to run the bundle.');
  }
  // Kept as it was checked: the next start checks it again and unpacks it afresh.
  put(join(bundlesDir, sha + '.tar.gz'), bytes);
  put(join(bundlesDir, sha + '.manifest.json'), JSON.stringify(manifest));
  if (index) {
    put(join(bundlesDir, sha + '.release.json'), signed.files[0]);
    put(join(bundlesDir, sha + '.release.json.sig'), signed.files[1] ?? Buffer.alloc(0));
  }
  put(join(bundlesDir, 'current'), sha + '\n');
  if (index) recordFloor(index.version);
  return { sha, bytes, manifest };
}

/** Unpacks the bundle into a folder made new for this start, so that nothing left in the volume since the last start is run. */
function unpackBundle({ sha, bytes, manifest }) {
  const target = join(bundlesDir, sha);
  const staging = target + '.new';
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const untar = extract(bytes, staging);
  if (untar.status !== 0) fail('the bundle could not be unpacked.');
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest));
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  // Of the others, the old bundles can go.
  for (const name of readdirSync(bundlesDir)) if (name !== sha && !name.startsWith(sha + '.') && name !== 'current') rmSync(join(bundlesDir, name), { recursive: true, force: true });
}

/** The newest release this worker has verified is the lowest it will take again. */
function recordFloor(version) {
  if (exporting) return;
  const floor = readFloor();
  if (!floor || compareVersions(version, floor) > 0) {
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(floorFile, version + '\n');
  }
}

/**
 * Installs one npm package into `dir`, afresh at every start, from the archive kept for it when that still hashes to the
 * integrity the manifest holds, else from the registry (and keeps it).
 */
async function install(name, version, integrity, dir, archive) {
  const checked = (bytes) => 'sha512-' + createHash('sha512').update(bytes).digest('base64') === integrity;
  let bytes = null;
  try {
    const kept = readFileSync(archive);
    if (checked(kept)) bytes = kept;
  } catch {}
  if (!bytes) {
    const response = await fetch(registry + '/' + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz');
    if (!response.ok) fail('npm answered ' + response.status + ' for ' + name + '@' + version + '.');
    bytes = Buffer.from(await response.arrayBuffer());
    if (!checked(bytes)) fail(name + '@' + version + ' does not match the integrity hash in the manifest. Refusing to install it.');
    mkdirSync(dirname(archive), { recursive: true });
    put(archive, bytes);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const untar = extract(bytes, dir, ['--strip-components=1']);
  if (untar.status !== 0) fail(name + '@' + version + ' could not be unpacked.');
}

/** The Agent SDK, and Claude Code with it, at the manifest's version: cached per version in the volume. */
async function installSdk(bundleDir, manifest) {
  const { sdk } = manifest;
  const platform = sdk.name + '-linux-' + (process.arch === 'arm64' ? 'arm64' : 'x64');
  const cache = join(runtimeDir, 'sdk', sdk.version, 'node_modules'); // a node_modules tree, so the SDK finds its platform package from its real path
  const wanted = [[sdk.name, sdk.integrity], [platform, sdk.platforms[platform]]];
  for (const [name, integrity] of wanted) {
    if (!integrity) fail('the manifest has no integrity hash for ' + name + '.');
    await install(name, sdk.version, integrity, join(cache, name), join(runtimeDir, 'sdk', sdk.version, 'archives', name.replace('/', '__') + '.tgz'));
    const link = join(bundlesDir, bundleDir, 'node_modules', name);
    rmSync(link, { recursive: true, force: true });
    mkdirSync(join(link, '..'), { recursive: true });
    symlinkSync(join(cache, name), link);
  }
  // The version to run is in place and checked: the others can go.
  const versions = join(runtimeDir, 'sdk');
  for (const name of readdirSync(versions)) if (name !== sdk.version) rmSync(join(versions, name), { recursive: true, force: true });
  return manifest;
}

const setup = process.argv[2] === 'setup-github';
if (!server) fail('DEVAILOOP_SERVER_URL is not set. Set it in worker.env; a one-machine install has it in docker-compose.yml.');
// The worker sends its credential to the server and runs the code it downloads from it, so a plain-HTTP address
// is refused unless the traffic stays on one machine or inside a Compose or Kubernetes network (a loopback address
// or a name of one label, such as server), or DEVAILOOP_ALLOW_INSECURE_SERVER_URL=yes says it is meant.
function insecureReason(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:') return '';
  const host = url.hostname;
  if (host === 'localhost' || host === '[::1]' || (host.startsWith('127.') && host.split('.').length === 4)) return '';
  if (host && !host.includes('.') && !host.includes(':')) return '';
  return host;
}
if (insecureReason(server) && env.DEVAILOOP_ALLOW_INSECURE_SERVER_URL?.trim() !== 'yes') {
  fail('DEVAILOOP_SERVER_URL is ' + server + ', a plain http:// address. The worker sends its credential to the server and runs the code it downloads from it, so anyone on the network path could read the credential and replace the code. Use an https:// address. http:// is accepted only for localhost and for a server with a one-word name (such as http://server:3000 inside Compose or Kubernetes); to accept this address anyway, set DEVAILOOP_ALLOW_INSECURE_SERVER_URL=yes.');
}
mkdirSync(bundlesDir, { recursive: true });
let have = exporting ? null : cached();
let bundle = have;
// What the worker reports on the Workers page about this start: checked, checking off, or a refusal.
let check = checkOff ? { state: 'off' } : { state: 'verified' };
if (checkOff) console.error('devailoop worker: DEVAILOOP_BUNDLE_SIGNATURE=off: this worker runs whatever code the server sends. Use this only for development.');
try {
  bundle = await fetchBundle(exporting ? exportHeaders() : { authorization: 'Bearer ' + (await credential()) }, have);
} catch (error) {
  if (error instanceof Refused) {
    if (!have) fail('refusing the code the server offers: ' + error.message + ' There is no earlier bundle to run, so this worker cannot start. See docs/remote-worker.md, "Signed worker code".');
    console.error('devailoop worker: refusing the code the server offers (' + error.code + '): ' + error.message + ' Keeping the bundle ' + have.sha + '.');
    check = { state: 'refused', code: error.code, ...(error.offered ? { offered: error.offered } : {}) };
  } else if (error instanceof Unreachable && !have) {
    fail(error.message + '; there is no cached bundle to start, so this worker cannot start until the server answers (a worker pod on Kubernetes fetches the bundle each time it is created).');
  } else if (!(error instanceof Unreachable) || !have) {
    fail(error.message);
  } else {
    console.error('devailoop worker: ' + error.message + '; starting the cached bundle ' + have.sha + '.');
    check = null;
  }
}
// Making the App needs no Agent SDK.
unpackBundle(bundle);
const sha = bundle.sha;
const manifest = exporting ? bundle.manifest : await installSdk(sha, bundle.manifest);

if (check?.state === 'refused') check.kept = manifest.version;
const script = setup ? 'setup-github.js' : 'main.js';
const childEnv = { ...env };
if (!setup) delete childEnv.DEVAILOOP_ENROLMENT_TOKEN;
// The worker writes a marker that it can drain when the host stops, only when this entrypoint forwards SIGHUP to it (below). A marker an earlier
// worker left on the volume must not outlive it: a bundle that does not write one (an older bundle after a rollback) would leave a stale claim.
rmSync(join(dataDir, 'drain-capable'), { force: true });
const child = spawn('node', [join(bundlesDir, sha, 'dist', script), ...process.argv.slice(setup ? 3 : 2)], {
  stdio: 'inherit',
  // The worker holds its credential by now: the enrolment token, which only enrols, stays with the entrypoint.
  env: { ...childEnv, DEVAILOOP_BUNDLE_SHA256: sha, DEVAILOOP_ENTRYPOINT_SIGNALS: 'SIGHUP', DEVAILOOP_VERSION: manifest.version, ...(check ? { DEVAILOOP_BUNDLE_CHECK: JSON.stringify(check) } : {}) },
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGUSR2', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => {
  if (exporting) rmSync(bundlesDir, { recursive: true, force: true });
  process.exit(code ?? (signal ? 1 : 0));
});
EOF
COPY <<'EOF' /usr/local/lib/devailoop-tools/package.json
{
  "name": "devailoop-tools",
  "version": "1.0.0",
  "private": true,
  "description": "Global tools installed into every DevAILoop image with npm ci",
  "dependencies": {
    "@anthropic-ai/sandbox-runtime": "0.0.83",
    "pnpm": "10.34.10"
  }
}
EOF
COPY <<'EOF' /usr/local/lib/devailoop-tools/package-lock.json
{
  "name": "devailoop-tools",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "devailoop-tools",
      "version": "1.0.0",
      "dependencies": {
        "@anthropic-ai/sandbox-runtime": "0.0.83",
        "pnpm": "10.34.10"
      }
    },
    "node_modules/@anthropic-ai/sandbox-runtime": {
      "version": "0.0.83",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/sandbox-runtime/-/sandbox-runtime-0.0.83.tgz",
      "integrity": "sha512-yEusORnVJrNseF/9fvjVYyk6tr79/aFbIB3T/X8p2puLZdaaiGNeYN50v0CE+1DT70v7XuzKOAnTivh1f5cksA==",
      "license": "Apache-2.0",
      "dependencies": {
        "@pondwader/socks5-server": "^1.0.10",
        "commander": "^12.1.0",
        "node-forge": "^1.4.0",
        "zod": "^3.25.0"
      },
      "bin": {
        "srt": "dist/cli.js"
      },
      "engines": {
        "node": ">=22.12.0"
      },
      "peerDependencies": {
        "@microsoft/mxc-sdk": "^1.0.1"
      },
      "peerDependenciesMeta": {
        "@microsoft/mxc-sdk": {
          "optional": true
        }
      }
    },
    "node_modules/@pondwader/socks5-server": {
      "version": "1.0.10",
      "resolved": "https://registry.npmjs.org/@pondwader/socks5-server/-/socks5-server-1.0.10.tgz",
      "integrity": "sha512-bQY06wzzR8D2+vVCUoBsr5QS2U6UgPUQRmErNwtsuI6vLcyRKkafjkr3KxbtGFf9aBBIV2mcvlsKD1UYaIV+sg==",
      "license": "MIT"
    },
    "node_modules/commander": {
      "version": "12.1.0",
      "resolved": "https://registry.npmjs.org/commander/-/commander-12.1.0.tgz",
      "integrity": "sha512-Vw8qHK3bZM9y/P10u3Vib8o/DdkvA2OtPtZvD871QKjy74Wj1WSKFILMPRPSdUSx5RFK1arlJzEtA4PkFgnbuA==",
      "license": "MIT",
      "engines": {
        "node": ">=18"
      }
    },
    "node_modules/node-forge": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/node-forge/-/node-forge-1.5.0.tgz",
      "integrity": "sha512-tgu4P1sZf7VLoFb6MYApMTG1R2wEItBN7GFtY180fgwO7ePGH7yIzRK97YsRiRJJZZTwEFOHnz+naCvz8DJgMQ==",
      "license": "(BSD-3-Clause OR GPL-2.0)",
      "engines": {
        "node": ">= 6.13.0"
      }
    },
    "node_modules/pnpm": {
      "version": "10.34.10",
      "resolved": "https://registry.npmjs.org/pnpm/-/pnpm-10.34.10.tgz",
      "integrity": "sha512-0/VP2B0ZRYbSINWus5ieYnqjzQrYomFiuuKkpuCkF41emQVtjTP2MDSwYz2pQsf1n4Q7q6Nxapg3qCbJqqAeSg==",
      "license": "MIT",
      "bin": {
        "pnpm": "bin/pnpm.cjs",
        "pnpx": "bin/pnpx.cjs"
      },
      "engines": {
        "node": ">=18.12"
      },
      "funding": {
        "url": "https://opencollective.com/pnpm"
      }
    },
    "node_modules/zod": {
      "version": "3.25.76",
      "resolved": "https://registry.npmjs.org/zod/-/zod-3.25.76.tgz",
      "integrity": "sha512-gzUt/qt81nXsFGKIFcC3YnfEAx5NkunCfnDlvuBSSFS02bcXu4Lmea0AFIUwbLWxWPx3d9p8S5QoaujKcNQxcQ==",
      "license": "MIT",
      "funding": {
        "url": "https://github.com/sponsors/colinhacks"
      }
    }
  }
}
EOF
RUN npm ci --ignore-scripts --prefix /usr/local/lib/devailoop-tools \
 && ln -s /usr/local/lib/devailoop-tools/node_modules/.bin/pnpm /usr/local/lib/devailoop-tools/node_modules/.bin/pnpx /usr/local/lib/devailoop-tools/node_modules/.bin/srt /usr/local/bin/
ENV NODE_ENV=production DEVAILOOP_DATA_DIR=/data
USER agent
VOLUME /data
ENTRYPOINT ["node", "/usr/local/bin/devailoop-entrypoint.mjs"]
