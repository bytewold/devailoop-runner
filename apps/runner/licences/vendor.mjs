// Ships the full licence texts of the Go modules compiled into the runner image's binaries (docker, buildx,
// compose, cosign, buildctl). Why the texts ship, not only links: MIT, BSD and Apache-2.0 ask for the licence text
// (and Apache's NOTICE) to travel with a binary distribution. Legal review has not confirmed that links would not
// be enough; this is the cautious reading, and can be loosened once it has.
//
//   node apps/runner/licences/vendor.mjs generate [outDir]   needs Docker, Go and network (.github/workflows/licences.yml)
//   node apps/runner/licences/vendor.mjs check <image> ...   offline, needs only Node and Docker (images.yml)
//   node apps/runner/licences/vendor.mjs chromium [outDir]   needs Docker and network (.github/workflows/licences.yml)
//   node apps/runner/licences/vendor.mjs check --screenshot <image>   offline, for devailoop-screenshot
//
// `generate` reads each binary's build info (the module list Go embeds), downloads every module at that exact version
// through the Go checksum database, and keeps only the licence files at the root of each module's zip. Its output is
// reviewed and committed under apps/runner/licences/texts/, which the runner image copies to /app/licences/.
// `check` fails when a built image's binaries no longer match the committed manifest.json.
// This file runs in the public runner repository too, so it uses paths relative to apps/runner only.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
export const SCHEMA_VERSION = 1;
export const ARCHES = ['amd64', 'arm64'];
const MAX_FILE_BYTES = 1 << 20;
const MAX_TOTAL_BYTES = 8 << 20;
const MAX_ENTRIES = 500_000;
const LICENCE_NAME =
  /^(licen[cs]e|copying|notice|unlicense)([-_][a-z0-9_-]+(\.[0-9]+)*)?(\.(md|txt|rst|markdown|lesser|lib))?$/i;

// ---- Go build info -------------------------------------------------------------------------------------------

const BUILDINFO_MAGIC = Buffer.from('\xff Go buildinf:', 'latin1');

function readUvarint(buf, offset) {
  let value = 0;
  let shift = 0;
  for (let i = offset; i < buf.length && i < offset + 10; i++) {
    value += (buf[i] & 0x7f) * 2 ** shift;
    if (buf[i] < 0x80) return { value, next: i + 1 };
    shift += 7;
  }
  throw new Error('Bad varint in the Go build info.');
}

/** The module information text embedded in a Go binary (Go 1.18 or later), and the Go version that built it. */
export function readBuildInfo(binary) {
  let at = binary.indexOf(BUILDINFO_MAGIC);
  while (at !== -1 && at % 16 !== 0) at = binary.indexOf(BUILDINFO_MAGIC, at + 1);
  if (at === -1) throw new Error('No Go build info found: not a Go binary?');
  if ((binary[at + 15] & 2) === 0)
    throw new Error('This Go binary stores its build info by pointer, which is not supported (Go 1.18 or later is).');
  const version = readUvarint(binary, at + 32);
  const goVersion = binary.toString('utf8', version.next, version.next + version.value);
  const mod = readUvarint(binary, version.next + version.value);
  // The module text is wrapped in a 16-byte marker at each end.
  const text = binary.toString('utf8', mod.next + 16, mod.next + mod.value - 16);
  return { goVersion, ...parseModInfo(text) };
}

/** Parses the text of runtime/debug.BuildInfo.String(): `path`, `mod`, `dep`, `=>` (a replace) and `build` lines. */
export function parseModInfo(text) {
  const info = { path: '', main: undefined, deps: [], settings: {} };
  let last;
  for (const line of text.split('\n')) {
    const [kind, ...rest] = line.split('\t');
    if (kind === 'path') info.path = rest[0] ?? '';
    else if (kind === 'mod') info.main = { path: rest[0], version: rest[1], sum: rest[2] || undefined };
    else if (kind === 'dep') {
      last = { path: rest[0], version: rest[1], sum: rest[2] || undefined };
      info.deps.push(last);
    } else if (kind === '=>' && last) last.replace = { path: rest[0], version: rest[1], sum: rest[2] || undefined };
    else if (kind === 'build') {
      const eq = (rest[0] ?? '').indexOf('=');
      if (eq > 0) info.settings[rest[0].slice(0, eq)] = rest[0].slice(eq + 1);
    }
  }
  return info;
}

/**
 * Parses the `require` and `replace` lines of a vendor.mod (docker/cli's list of vendored modules, in go.mod syntax)
 * into build-info shaped deps: [{ path, version, replace? }]. Indirect requirements are kept: the file does not say
 * which of the modules a binary links, so the list is a superset of what is compiled in.
 */
export function parseVendorMod(text) {
  const required = [];
  const replaces = new Map();
  let block = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (block && line === ')') {
      block = '';
      continue;
    }
    let words = line.split(/\s+/);
    if (!block) {
      if (/^(require|replace|exclude|retract)$/.test(words[0]) && words[1] === '(') {
        block = words[0];
        continue;
      }
      block = '';
      const kind = words[0];
      words = words.slice(1);
      if (kind !== 'require' && kind !== 'replace') continue;
      addVendorModLine(kind, words, required, replaces);
      continue;
    }
    addVendorModLine(block, words, required, replaces);
  }
  return required.map((dep) => {
    const replacement = replaces.get(`${dep.path}@${dep.version}`) ?? replaces.get(dep.path);
    return replacement ? { ...dep, replace: replacement } : dep;
  });
}

function addVendorModLine(kind, words, required, replaces) {
  const unquote = (word) => word.replace(/^"|"$/g, '');
  if (kind === 'require' && words.length === 2) required.push({ path: unquote(words[0]), version: words[1] });
  else if (kind === 'replace') {
    const arrow = words.indexOf('=>');
    if (arrow < 1) return;
    const from = unquote(words[0]);
    const key = arrow === 2 ? `${from}@${words[1]}` : from;
    replaces.set(key, { path: unquote(words[arrow + 1]), version: words[arrow + 2] });
  }
}

/** What is wrong with the claim that a binary was built from `version` of the module its deps come from, or ''. */
export function versionProblem(info, version) {
  const bare = version.replace(/^v/, '').replace(/\+incompatible$/, '');
  const ldflags = info.settings['-ldflags'] ?? '';
  return new RegExp(`\\bVersion=${bare.replace(/[.]/g, '\\.')}\\b`).test(ldflags)
    ? ''
    : `its build info does not say it was built as version ${bare} (-ldflags: ${ldflags || 'none'})`;
}

// ---- Module paths ------------------------------------------------------------------------------------------

/** Module paths come from untrusted build info and become directory names, so they are checked first. */
export function checkModulePath(path) {
  const bad =
    typeof path !== 'string' ||
    path === '' ||
    path.startsWith('/') ||
    path.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..');
  if (bad) throw new Error(`Refusing the module path ${JSON.stringify(path)}.`);
  return path;
}

/** The module that was fetched for an entry of the build info: the replacement when there is one. */
export function fetched(dep) {
  if (!dep.replace) return { path: checkModulePath(dep.path), version: dep.version };
  if (!dep.replace.version)
    throw new Error(`${dep.path} is replaced by a directory (${dep.replace.path}), which cannot be verified.`);
  return { path: checkModulePath(dep.replace.path), version: dep.replace.version };
}

// ---- Zip reading -------------------------------------------------------------------------------------------

/** The entries of a zip: name, whether it is a regular file, and a function that reads it (capped). */
export function readZipEntries(zip) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not a zip file.');
  const count = zip.readUInt16LE(end + 10);
  if (count > MAX_ENTRIES) throw new Error('The zip has too many entries.');
  let at = zip.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('Bad zip directory.');
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const local = zip.readUInt32LE(at + 42);
    const compressedSize = zip.readUInt32LE(at + 20);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    entries.push({
      name,
      size,
      regular: (mode & 0xf000) === 0x8000 || (mode & 0xf000) === 0,
      read() {
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const compressed = zip.subarray(start, start + compressedSize);
        if (method === 0) return Buffer.from(compressed);
        if (method === 8) return inflateRawSync(compressed, { maxOutputLength: MAX_FILE_BYTES });
        throw new Error(`Unsupported zip method ${method} for ${name}.`);
      },
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * The licence files at the root of a module's zip (its entries are all under `<path>@<version>/`): regular files whose
 * name is on a fixed list, UTF-8 text with no NUL, within the size caps. Returns [{ name, text }], sorted by name.
 */
export function extractLicenceFiles(zip, prefix) {
  const found = [];
  let total = 0;
  for (const entry of readZipEntries(zip)) {
    if (!entry.name.startsWith(`${prefix}/`)) continue;
    const name = entry.name.slice(prefix.length + 1);
    if (name.includes('/') || !LICENCE_NAME.test(name) || !entry.regular) continue;
    if (entry.size > MAX_FILE_BYTES) throw new Error(`${prefix}/${name} is larger than ${MAX_FILE_BYTES} bytes.`);
    const bytes = entry.read();
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES)
      throw new Error(`The licence files of ${prefix} are larger than ${MAX_TOTAL_BYTES} bytes in all.`);
    if (bytes.includes(0)) throw new Error(`${prefix}/${name} is not text.`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${prefix}/${name} is not UTF-8.`);
    }
    found.push({ name, text });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

// ---- Manifest, index and check -----------------------------------------------------------------------------

/** Every module a binary was built from, as the manifest lists it (without texts): main module first, then sorted. */
export function moduleList(info, mainVersion, extraDeps = []) {
  const deps = [...info.deps, ...extraDeps];
  if (!deps.length)
    throw new Error(
      `The build info of ${info.path || 'a binary'} lists no dependencies (it was probably built with a vendor directory outside module mode). Name where to take them from in sources.json (depsFrom).`,
    );
  const modules = [];
  if (info.main) {
    const version = info.main.version === '(devel)' ? mainVersion : info.main.version;
    if (!version)
      throw new Error(`The main module ${info.main.path} is (devel); name its version in sources.json (mainVersion).`);
    modules.push({
      path: checkModulePath(info.main.path),
      version,
      main: true,
      asserted: info.main.version === '(devel)',
    });
  }
  for (const dep of deps) {
    const module = { path: checkModulePath(dep.path), version: dep.version };
    if (dep.replace) {
      const replacement = fetched(dep);
      module.replace = { path: replacement.path, version: replacement.version };
    }
    modules.push(module);
  }
  const seen = new Map();
  for (const module of modules) {
    const lower = (module.replace ?? module).path.toLowerCase();
    const known = seen.get(lower);
    if (known !== undefined && known !== (module.replace ?? module).path) {
      throw new Error(`Two modules differ only by case: ${known} and ${(module.replace ?? module).path}.`);
    }
    seen.set(lower, (module.replace ?? module).path);
  }
  return modules.sort(
    (a, b) => Number(!!b.main) - Number(!!a.main) || a.path.localeCompare(b.path) || a.version.localeCompare(b.version),
  );
}

/** The directory (under texts/) of a module's licence files: keyed by what was fetched. */
export function moduleDirectory(module) {
  const f = module.replace ?? module;
  return `go/${f.path}@${f.version}`;
}

const moduleKey = (module) =>
  `${module.path}@${module.version}${module.replace ? ` => ${module.replace.path}@${module.replace.version}` : ''}`;

/** Compares a binary's modules with the manifest's for one architecture. Returns a list of differences. */
export function compareModules(name, arch, actual, manifestBinary) {
  const expected = new Map(manifestBinary.modules.filter((m) => m.arches.includes(arch)).map((m) => [moduleKey(m), m]));
  const differences = [];
  for (const module of actual) {
    if (!expected.delete(moduleKey(module)))
      differences.push(`${name} (${arch}): ${moduleKey(module)} is in the image but not in manifest.json`);
  }
  for (const key of expected.keys())
    differences.push(`${name} (${arch}): ${key} is in manifest.json but not in the image`);
  return differences;
}

export const NEXT_STEP =
  'Run the "Licences" workflow (.github/workflows/licences.yml) on this ref, unpack its artifact at the repository root over apps/runner/licences/texts/, apps/runner/screenshot/licences/ and apps/runner/screenshot/chromium-pins.json, and commit it.';

/** The plain-ASCII index.txt of a set of binaries. `imageName` says which image it is for. */
export function renderIndex(manifest, imageName) {
  const lines = [
    `Third-party licences of the Go programs in the ${imageName} image`,
    '',
    `This directory (/app/licences) holds the licence texts of every Go module compiled into the programs below.`,
    'manifest.json lists them for machines. Each module has one directory, go/<module>@<version>/, with the licence and',
    'NOTICE files as the module names them. A module used by several programs is listed under each of them but stored once.',
    '',
    'To copy this directory out of the image:',
    '  id=$(docker create <image>)',
    '  docker cp "$id":/app/licences ./licences',
    '  docker rm "$id"',
    '',
  ];
  for (const [name, binary] of Object.entries(manifest.binaries)) {
    lines.push('='.repeat(78), `${name}  (from ${binary.image})`, '');
    for (const module of binary.modules) {
      const note = [
        module.replace ? `replaced by ${module.replace.path} ${module.replace.version}` : '',
        module.arches.length < ARCHES.length ? `${module.arches.join(', ')} only` : '',
        module.asserted ? 'version named by hand' : '',
      ].filter(Boolean);
      lines.push(`${module.path} ${module.version}${note.length ? `  (${note.join('; ')})` : ''}`);
      lines.push(
        module.files.length
          ? `    ${module.dir}/ : ${module.files.join(', ')}`
          : '    (the module ships no licence file)',
      );
    }
    lines.push('');
  }
  return lines.join('\n').replace(/[^\x20-\x7e\n]/g, '?');
}

// ---- Chromium's credits (devailoop-screenshot) -----------------------------------------------------------------

const MAX_CREDITS_BYTES = 32 << 20;
const REMOTE_URL = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const DROPPED_ELEMENTS = /<(script|iframe|object|applet|frameset)\b[\s\S]*?<\/\1\s*>/gi;
const NEVER_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset', 'link', 'base']);
const LOADING_ATTRIBUTES = new Set([
  'src',
  'srcset',
  'poster',
  'data',
  'background',
  'action',
  'formaction',
  'ping',
  'xlink:href',
  'srcdoc',
]);

/**
 * Cleans the HTML of chrome://credits so that it is safe to ship and renders offline: no scripts, no event
 * handlers, no javascript: URLs, no frames or plugins, and nothing that loads a remote resource. The page's text
 * and its plain links (which load nothing) stay. Throws when the result is not UTF-8 text or is too large.
 */
export function cleanCreditsHtml(html) {
  let out = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(DROPPED_ELEMENTS, '')
    .replace(/<(script|iframe|object|applet|frameset)\b[\s\S]*$/i, '');
  out = out.replace(/<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g, (whole, tag, attributes) => {
    const name = tag.toLowerCase();
    if (NEVER_ELEMENTS.has(name)) return '';
    if (name === 'meta' && /http-equiv/i.test(attributes)) return '';
    const kept = [];
    for (const match of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
      const attribute = match[1].toLowerCase();
      const value = (match[2] ?? '').replace(/^["']|["']$/g, '');
      const plain = value.replace(/[\u0000-\u0020]/g, '');
      if (attribute.startsWith('on')) continue;
      if (/^(javascript|vbscript):/i.test(plain)) continue;
      if (LOADING_ATTRIBUTES.has(attribute) && !/^(#|data:image\/(png|gif|jpeg|webp);base64,)/i.test(plain)) continue;
      if (attribute === 'href' && REMOTE_URL.test(plain) && !/^(https?|mailto):/i.test(plain)) continue;
      if (attribute === 'style' && /url\s*\(|@import|expression\s*\(/i.test(value)) continue;
      kept.push(match[0]);
    }
    return `<${tag}${kept.length ? ` ${kept.join(' ')}` : ''}>`;
  });
  out = out.replace(/@import[^;}]*[;}]?/gi, '').replace(/url\(\s*(?!["']?(?:data:image\/|#))[^)]*\)/gi, 'none');
  const bytes = Buffer.from(out, 'utf8');
  if (bytes.length > MAX_CREDITS_BYTES)
    throw new Error(`The credits page is ${bytes.length} bytes, over the ${MAX_CREDITS_BYTES} cap.`);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('The credits page is not valid UTF-8 text.');
  }
  if (out.includes('\u0000')) throw new Error('The credits page holds a NUL character.');
  return out;
}

/** The screenshot manifest, from what was read inside the image. */
export function screenshotManifest({ playwrightCore, browserRevision, chromiumVersion }) {
  return { schemaVersion: SCHEMA_VERSION, playwrightCore, browserRevision, chromiumVersion };
}

/** The plain-ASCII index.txt of the screenshot image's licences. */
export function renderScreenshotIndex(manifest, imageName = 'devailoop-screenshot') {
  const lines = [
    `Third-party licences of the browser in the ${imageName} image`,
    '',
    'This directory (/app/licences) holds the credits page of the Chromium browser the image takes screenshots with:',
    `  chromium/credits.html   chrome://credits of Chromium ${manifest.chromiumVersion}, saved so that it renders offline`,
    '  manifest.json           the Playwright version, browser revision and Chromium version it was taken from',
    '',
    `Playwright (playwright-core) ${manifest.playwrightCore}, browser directory ${manifest.browserRevision}.`,
    '',
    'To copy this directory out of the image:',
    '  id=$(docker create <image>)',
    '  docker cp "$id":/app/licences ./licences',
    '  docker rm "$id"',
    '',
  ];
  return lines.join('\n').replace(/[^\x20-\x7e\n]/g, '?');
}

/** Differences between what an image holds ({playwrightCore, browserRevisions: [..]}) and the manifest. */
export function compareScreenshot(actual, manifest) {
  const differences = [];
  if (actual.playwrightCore !== manifest.playwrightCore)
    differences.push(
      `playwright-core is ${actual.playwrightCore} in the image but ${manifest.playwrightCore} in manifest.json`,
    );
  if (actual.browserRevisions.length !== 1 || actual.browserRevisions[0] !== manifest.browserRevision)
    differences.push(
      `the browser directory under /opt/browsers is ${actual.browserRevisions.join(', ') || '(none)'} in the image but ${manifest.browserRevision} in manifest.json`,
    );
  return differences;
}

// ---- Docker and Go, used by generate and check ----------------------------------------------------------------

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });

function copyOut(image, path, platform) {
  const platformArgs = platform ? ['--platform', `linux/${platform}`] : [];
  const id = run('docker', ['create', ...platformArgs, image, 'unused']).trim();
  const dir = mkdtempSync(join(tmpdir(), 'devailoop-licences-'));
  try {
    run('docker', ['cp', `${id}:${path}`, join(dir, 'binary')]);
    return readFileSync(join(dir, 'binary'));
  } finally {
    run('docker', ['rm', id]);
    rmSync(dir, { recursive: true, force: true });
  }
}

function resolveDigests(image) {
  const repository = image.replace(/@.*$/, '').replace(/:[^/:]+$/, '');
  const index = run('docker', ['buildx', 'imagetools', 'inspect', image, '--format', '{{.Manifest.Digest}}']).trim();
  const raw = JSON.parse(run('docker', ['buildx', 'imagetools', 'inspect', `${repository}@${index}`, '--raw']));
  const arch = {};
  for (const m of raw.manifests ?? [])
    if (m.platform?.os === 'linux' && ARCHES.includes(m.platform.architecture))
      arch[m.platform.architecture] = m.digest;
  return { reference: `${repository}@${index}`, index, arch };
}

function goEnvironment(cache) {
  const env = {
    PATH: process.env.PATH,
    HOME: cache,
    GOMODCACHE: join(cache, 'mod'),
    GOPROXY: 'https://proxy.golang.org',
    GOSUMDB: 'sum.golang.org',
    // Go makes the module cache read-only, and then it could not be removed at the end.
    GOFLAGS: '-modcacherw',
    GOPRIVATE: '',
    GONOSUMDB: '',
    GONOSUMCHECK: '',
    GOINSECURE: '',
    GONOPROXY: '',
    GOTOOLCHAIN: 'local',
    GOWORK: 'off',
  };
  const shown = JSON.parse(run('go', ['env', '-json'], { env, cwd: cache }));
  for (const [key, value] of Object.entries({
    GOPROXY: env.GOPROXY,
    GOSUMDB: env.GOSUMDB,
    GOFLAGS: env.GOFLAGS,
    GOPRIVATE: '',
    GONOSUMDB: '',
    GONOPROXY: '',
    GOINSECURE: '',
  })) {
    if (shown[key] !== value)
      throw new Error(`go env ${key} is ${JSON.stringify(shown[key])}, expected ${JSON.stringify(value)}.`);
  }
  return env;
}

/** Downloads modules (`path@version` strings) and returns Map(path@version -> { zip, sum, hash }). */
function downloadModules(specs, env, cache) {
  const result = new Map();
  for (let i = 0; i < specs.length; i += 40) {
    const batch = specs.slice(i, i + 40);
    const output = run('go', ['mod', 'download', '-json', ...batch], { env, cwd: cache });
    for (const text of output.replace(/}\s*{/g, '}\u0000{').split('\u0000')) {
      if (!text.trim()) continue;
      const module = JSON.parse(text);
      if (module.Error) throw new Error(`Could not download ${module.Path}@${module.Version}: ${module.Error}`);
      result.set(`${module.Path}@${module.Version}`, { zip: module.Zip, sum: module.Sum, hash: module.Origin?.Hash });
    }
  }
  return result;
}

function generate(outDir) {
  const sources = JSON.parse(readFileSync(join(here, 'sources.json'), 'utf8'));
  const cache = mkdtempSync(join(tmpdir(), 'devailoop-gomod-'));
  try {
    const env = goEnvironment(cache);
    const manifest = { schemaVersion: SCHEMA_VERSION, binaries: {} };
    const files = new Map();
    for (const source of sources.binaries) {
      const digests = resolveDigests(source.image);
      const byKey = new Map();
      for (const arch of ARCHES) {
        const info = readBuildInfo(
          copyOut(`${digests.reference.replace(/@.*/, '')}@${digests.arch[arch] ?? digests.index}`, source.path, arch),
        );
        let extraDeps = [];
        let sourceHash;
        if (source.depsFrom) {
          const { module: root, version } = source.depsFrom;
          const problem = versionProblem(info, version);
          if (problem) throw new Error(`${source.name} (${arch}): ${problem}.`);
          const got = downloadModules([`${root}@${version}`], env, cache).get(`${root}@${version}`);
          const prefix = `${checkModulePath(root)}@${version}`;
          const entry = readZipEntries(readFileSync(got.zip)).find((e) => e.name === `${prefix}/vendor.mod`);
          if (!entry) throw new Error(`${prefix} has no vendor.mod at its root: cannot list ${source.name}'s modules.`);
          sourceHash = got.hash;
          const commit = /\bGitCommit=([0-9a-f]+)/.exec(info.settings['-ldflags'] ?? '')?.[1];
          if (commit && !sourceHash?.startsWith(commit))
            throw new Error(
              `${source.name}: built from commit ${commit}, but ${prefix} is ${sourceHash ?? 'unknown'}.`,
            );
          extraDeps = [{ path: root, version }, ...parseVendorMod(entry.read().toString('utf8'))];
        }
        const modules = moduleList(info, source.mainVersion, extraDeps);
        const specs = [...new Set(modules.map((m) => `${(m.replace ?? m).path}@${(m.replace ?? m).version}`))];
        const downloaded = downloadModules(specs, env, cache);
        for (const dep of [...info.deps, ...extraDeps]) {
          const got = downloaded.get(`${fetched(dep).path}@${fetched(dep).version}`);
          const want = dep.replace ? dep.replace.sum : dep.sum;
          if (want && got.sum !== want)
            throw new Error(`${dep.path}@${dep.version}: the build info says ${want}, go downloaded ${got.sum}.`);
        }
        const revision = info.settings['vcs.revision'];
        for (const module of modules) {
          const f = module.replace ?? module;
          const got = downloaded.get(`${f.path}@${f.version}`);
          if (module.main && module.asserted && revision) {
            if (got.hash !== revision)
              throw new Error(
                `${module.path}: the binary was built from ${revision}, but ${f.version} is ${got.hash}.`,
              );
            module.asserted = false;
          }
          const key = moduleKey(module);
          const known = byKey.get(key);
          if (known) known.arches.push(arch);
          else {
            const found = extractLicenceFiles(readFileSync(got.zip), `${f.path}@${f.version}`);
            files.set(moduleDirectory(module), found);
            byKey.set(key, {
              ...module,
              dir: moduleDirectory(module),
              files: found.map((x) => x.name),
              arches: [arch],
            });
          }
        }
      }
      manifest.binaries[source.name] = {
        image: digests.reference,
        platforms: digests.arch,
        modules: [...byKey.values()],
      };
    }
    const texts = resolve(outDir ?? join(here, 'texts'));
    rmSync(texts, { recursive: true, force: true });
    for (const [dir, found] of files) {
      mkdirSync(join(texts, dir), { recursive: true });
      for (const { name, text } of found) writeFileSync(join(texts, dir, name), text);
    }
    writeFileSync(join(texts, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(texts, 'index.txt'), `${renderIndex(manifest, 'devailoop-runner')}\n`);
    console.log(`Wrote the licence texts of ${files.size} modules to ${texts}`);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

const CREDITS_SCRIPT = `
import { chromium } from '/app/node_modules/playwright-core/index.mjs';
const full = process.env.CREDITS_BROWSER === 'full';
const browser = await chromium.launch(full ? { channel: 'chromium' } : {});
const result = { version: browser.version(), html: null };
try {
  const page = await browser.newPage();
  await page.goto('chrome://credits', { timeout: 60000 });
  const html = await page.content();
  if (html.length > 10000 && /licen[cs]e/i.test(html)) result.html = html;
} catch (error) {
  result.error = String(error);
}
await browser.close();
process.stdout.write(JSON.stringify(result));
`;

function screenshotCredits(image) {
  // `--entrypoint` takes only the program and must come before the image; its arguments follow the image.
  const docker = (options, [entrypoint, ...args]) =>
    JSON.parse(
      run('docker', ['run', '--rm', ...options, '--entrypoint', entrypoint, image, ...args], {
        stdio: ['ignore', 'pipe', 'inherit'],
      }),
    );
  const shell = docker(['-e', 'CREDITS_BROWSER=shell'], ['node', '--input-type=module', '-e', CREDITS_SCRIPT]);
  if (shell.html) return shell;
  console.error(
    `The headless shell does not serve chrome://credits (${shell.error ?? 'empty page'}); trying full Chromium.`,
  );
  const full = docker(
    ['--user', '0', '-e', 'CREDITS_BROWSER=full', '-e', 'PLAYWRIGHT_BROWSERS_PATH=/tmp/full-browsers'],
    [
      'sh',
      '-c',
      'cd /app && npx playwright-core install chromium >&2 && node --input-type=module -e "$0"',
      CREDITS_SCRIPT,
    ],
  );
  if (full.version !== shell.version)
    throw new Error(`The headless shell is Chromium ${shell.version} but full Chromium is ${full.version}.`);
  if (!full.html)
    throw new Error(`Full Chromium does not serve chrome://credits either (${full.error ?? 'empty page'}).`);
  return full;
}

const READ_IMAGE_SCRIPT = `
const { readFileSync, readdirSync } = require('node:fs');
const pkg = JSON.parse(readFileSync('/app/node_modules/playwright-core/package.json', 'utf8'));
const dirs = readdirSync('/opt/browsers').filter((d) => /^chromium/.test(d));
process.stdout.write(JSON.stringify({ playwrightCore: pkg.version, browserRevisions: dirs }));
`;

function readScreenshotImage(image) {
  return JSON.parse(run('docker', ['run', '--rm', '--entrypoint', 'node', image, '-e', READ_IMAGE_SCRIPT]));
}

function chromiumCredits(outDir) {
  const image = 'devailoop-screenshot-licences';
  // The screenshot image builds with apps/runner as its context, as images.yml builds it.
  run('docker', ['build', '-t', image, '-f', join(here, '..', 'screenshot', 'Dockerfile'), join(here, '..')], {
    stdio: 'inherit',
  });
  const inside = readScreenshotImage(image);
  if (inside.browserRevisions.length !== 1)
    throw new Error(`Expected one browser directory under /opt/browsers, found ${inside.browserRevisions.join(', ')}.`);
  const credits = screenshotCredits(image);
  const manifest = screenshotManifest({
    playwrightCore: inside.playwrightCore,
    browserRevision: inside.browserRevisions[0],
    chromiumVersion: credits.version,
  });
  const out = resolve(outDir ?? join(here, '..', 'screenshot', 'licences'));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'chromium'), { recursive: true });
  writeFileSync(join(out, 'chromium', 'credits.html'), cleanCreditsHtml(credits.html));
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(out, 'index.txt'), `${renderScreenshotIndex(manifest)}\n`);
  console.log(`Wrote Chromium ${manifest.chromiumVersion}'s credits to ${out}`);
}

function checkScreenshot(image) {
  const dir = join(here, '..', 'screenshot', 'licences');
  if (!existsSync(join(dir, 'manifest.json')))
    throw new Error(`apps/runner/screenshot/licences/manifest.json does not exist. ${NEXT_STEP}`);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const differences = compareScreenshot(readScreenshotImage(image), manifest);
  if (!existsSync(join(dir, 'chromium', 'credits.html'))) differences.push('chromium/credits.html is missing');
  if (differences.length) {
    console.error(`The Chromium credits do not match the image:\n  ${differences.join('\n  ')}\n${NEXT_STEP}`);
    process.exit(1);
  }
  console.log(`The Chromium credits match ${image}.`);
}

function check(images) {
  const texts = join(here, 'texts');
  if (!existsSync(join(texts, 'manifest.json')))
    throw new Error(`apps/runner/licences/texts/manifest.json does not exist. ${NEXT_STEP}`);
  const manifest = JSON.parse(readFileSync(join(texts, 'manifest.json'), 'utf8'));
  const sources = JSON.parse(readFileSync(join(here, 'sources.json'), 'utf8'));
  const differences = [];
  for (const image of images) {
    const arch = run('docker', ['image', 'inspect', '--format', '{{.Architecture}}', image]).trim();
    for (const source of sources.binaries) {
      const binary = manifest.binaries[source.name];
      if (!binary) {
        differences.push(`${source.name} is not in manifest.json`);
        continue;
      }
      const info = readBuildInfo(copyOut(image, source.installedPath));
      // A binary whose build info lists no dependencies has them from sources.json's depsFrom, which only the
      // generate step can read: here its modules are the manifest's, and the binary's version is checked.
      let extraDeps = [];
      if (source.depsFrom) {
        const problem = versionProblem(info, source.depsFrom.version);
        if (problem) differences.push(`${source.name} (${arch}): ${problem}`);
        extraDeps = binary.modules
          .filter((m) => m.arches.includes(arch))
          .map((m) => ({ path: m.path, version: m.version, ...(m.replace ? { replace: m.replace } : {}) }));
      }
      differences.push(
        ...compareModules(
          source.name,
          arch,
          moduleList(info, binary.modules.find((m) => m.main)?.version, extraDeps),
          binary,
        ),
      );
      for (const module of binary.modules.filter((m) => m.arches.includes(arch))) {
        for (const file of module.files)
          if (!existsSync(join(texts, module.dir, file))) differences.push(`${join(module.dir, file)} is missing`);
      }
    }
  }
  if (differences.length) {
    console.error(`The licence texts do not match the image:\n  ${differences.join('\n  ')}\n${NEXT_STEP}`);
    process.exit(1);
  }
  console.log(`The licence texts match ${images.join(', ')}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'generate') generate(args[0]);
  else if (command === 'chromium') chromiumCredits(args[0]);
  else if (command === 'check' && args[0] === '--screenshot' && args.length === 2) checkScreenshot(args[1]);
  else if (command === 'check' && args.length > 0) check(args);
  else {
    console.error(
      'Usage: node apps/runner/licences/vendor.mjs generate [outDir] | chromium [outDir] | check <image> ... | check --screenshot <image>',
    );
    process.exit(2);
  }
}
