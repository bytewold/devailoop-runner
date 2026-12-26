// Writes the notices of what a published image carries that is not an npm package of the lockfile (those are in
// /app/THIRD_PARTY_NOTICES, scripts/third-party-notices.mjs): Node.js, the Debian packages, the Go binaries the runner
// image copies in (docker, buildx, compose, cosign, buildctl), Chromium and the packages installed outside the lockfile.
//
//   node system-notices.mjs <image name> <component,component,...> [--out /app] [--texts <dir>]
//
// It runs in the image's last stage, so everything it reports is read from the image itself: versions from the binaries
// and packages, the licence files from where they are installed. The upstream texts that cannot be read from the image
// (the Go binaries carry none) are committed in `texts/`. It writes /app/THIRD_PARTY_NOTICES.system and
// /app/third-party-licenses/<component>/, and fails with a message naming the image and what is missing when a text or
// a version cannot be found, so that an image never ships with a pointer that leads nowhere. The output holds no build
// paths, build arguments or dates, so two builds of one commit match.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(import.meta.url);

/** The Go binaries: the licence is Apache-2.0 for every one, the texts were taken from `textsVersion` of the source. */
const GO_BINARIES = {
  'docker-cli': {
    title: 'Docker CLI',
    source: 'https://github.com/docker/cli',
    binary: '/usr/local/bin/docker',
    command: ['docker', '--version'],
    pattern: /Docker version v?(\d[\w.+-]*)/,
    textsVersion: '28.5.2',
  },
  'docker-buildx': {
    title: 'Docker Buildx plugin',
    source: 'https://github.com/docker/buildx',
    binary: '/usr/local/libexec/docker/cli-plugins/docker-buildx',
    command: ['docker', 'buildx', 'version'],
    pattern: /docker\/buildx v?(\d[\w.+-]*)/,
    textsVersion: '0.29.1',
  },
  'docker-compose': {
    title: 'Docker Compose plugin',
    source: 'https://github.com/docker/compose',
    binary: '/usr/local/libexec/docker/cli-plugins/docker-compose',
    command: ['docker', 'compose', 'version'],
    pattern: /Compose version v?(\d[\w.+-]*)/,
    textsVersion: '2.40.3',
  },
  cosign: {
    title: 'cosign',
    source: 'https://github.com/sigstore/cosign',
    binary: '/usr/local/bin/cosign',
    command: ['cosign', 'version'],
    pattern: /GitVersion:\s+v?(\d[\w.+-]*)/,
    textsVersion: '2.5.3',
  },
  buildkit: {
    title: 'BuildKit (buildctl)',
    source: 'https://github.com/moby/buildkit',
    binary: '/usr/local/bin/buildctl',
    command: ['buildctl', '--version'],
    pattern: /moby\/buildkit v?(\d[\w.+-]*)/,
    textsVersion: '0.35.1',
  },
};

/** Packages installed with npm outside the lockfile (so not in THIRD_PARTY_NOTICES): where they are, which files are theirs. */
const PACKAGES = {
  pnpm: { title: 'pnpm', directory: '/usr/local/lib/devailoop-tools/node_modules/pnpm' },
  'playwright-core': { title: 'playwright-core', directory: '/app/node_modules/playwright-core' },
};

const PACKAGE_FILES = /^(licen[sc]e|notice|copying|thirdpartynotices?)([.\-_]|$)/i;
const CHROMIUM_FILES = /^(licen[sc]e|notice|copying|credits|third[_-]?party)/i;
const CHROMIUM_MAX_BYTES = 64 * 1024 * 1024;

const MODINFO_START = Buffer.from('3077af0c9274080241e1c107e6d618e6', 'hex');
const MODINFO_END = Buffer.from('f932433186182072008242104116d8f2', 'hex');

/** Reads the Go module list a Go binary embeds, without running it: only the module, its dependencies and their replacements. */
export function goModules(binary) {
  // The module information sits between two fixed 16-byte markers (Go's runtime/debug.modinfo). Looking for them, not for
  // the `\xff Go buildinf:` header, finds it in every layout: the header of newer Go (1.26 and later) is not there.
  const start = binary.indexOf(MODINFO_START);
  if (start < 0) return undefined;
  const end = binary.indexOf(MODINFO_END, start + MODINFO_START.length);
  if (end < 0) return undefined;
  const lines = binary
    .subarray(start + MODINFO_START.length, end)
    .toString('utf8')
    .split('\n');
  const dependencies = [];
  for (const line of lines) {
    const [kind, path, version] = line.split('\t');
    if (kind === 'dep' && path) dependencies.push({ path, version: version ?? '' });
    // Only these three kinds are read: `build` lines can hold build flags, and `path` and `vcs.*` describe the build.
    if (kind === '=>' && path && dependencies.length > 0) {
      dependencies[dependencies.length - 1].replacement = { path, version: version ?? '' };
    }
  }
  return dependencies;
}

function major(version) {
  return version.split('.')[0];
}

class Notices {
  constructor({ image, root, texts, out, run }) {
    this.image = image;
    this.root = root;
    this.texts = texts;
    this.out = out;
    this.run = run;
    this.blocks = [];
    this.written = [];
  }

  fail(message) {
    throw new Error(`${this.image}: ${message}`);
  }

  inRoot(path) {
    return join(this.root, path);
  }

  /** Copies a file into the component's directory of the image; returns the path inside the image. */
  copyText(component, source, name) {
    const directory = join(this.out, 'third-party-licenses', component);
    mkdirSync(directory, { recursive: true });
    const target = join(directory, name);
    copyFileSync(source, target);
    this.written.push(target);
    return `/${relative(this.root, target)}`;
  }

  textsDirectory(component) {
    return `/${relative(this.root, join(this.out, 'third-party-licenses', component))}/`;
  }

  block(title, fields, extra = []) {
    const lines = [`== ${title}`];
    for (const [name, value] of fields) lines.push(`${name}: ${value}`);
    this.blocks.push([...lines, ...extra].join('\n'));
  }

  nodejs() {
    const licence = this.inRoot('/usr/local/LICENSE');
    if (!existsSync(licence)) {
      this.fail(
        'the Node.js licence is not at /usr/local/LICENSE; check the node base image and where it installs Node.js.',
      );
    }
    const files = [this.copyText('nodejs', licence, 'LICENSE')];
    for (const [name, file] of [
      ['npm', '/usr/local/lib/node_modules/npm/LICENSE'],
      ['corepack', '/usr/local/lib/node_modules/corepack/LICENSE.md'],
    ]) {
      if (existsSync(this.inRoot(file)))
        files.push(this.copyText('nodejs', this.inRoot(file), `${name}-${file.split('/').pop()}`));
    }
    this.block('Node.js (with the npm and corepack it bundles)', [
      ['Version', this.run.nodeVersion],
      ['Licence', 'MIT, and the licences of the software Node.js bundles, which its LICENSE file lists'],
      ['Texts', files.join(', ')],
      ['Source', 'https://github.com/nodejs/node'],
    ]);
  }

  debian() {
    const docs = this.inRoot('/usr/share/doc');
    const copyrights = existsSync(docs)
      ? readdirSync(docs).filter((name) => existsSync(join(docs, name, 'copyright')))
      : [];
    if (copyrights.length === 0) {
      this.fail(
        'no copyright files under /usr/share/doc; the Debian packages notices cannot be pointed to. Check the base image.',
      );
    }
    const release = this.inRoot('/etc/debian_version');
    this.block(`Debian packages (${copyrights.length} with a copyright file)`, [
      ['Version', existsSync(release) ? readFileSync(release, 'utf8').trim() : 'unknown'],
      ['Licence', 'each package its own: GPL, LGPL, BSD, MIT and others, named in its copyright file'],
      [
        'Texts',
        '/usr/share/doc/<package>/copyright; /usr/share/common-licenses holds the full text of the common licences',
      ],
      ['Source', 'https://www.debian.org/distrib/packages (the source of every package: apt-get source <package>)'],
    ]);
  }

  goBinary(component) {
    const spec = GO_BINARIES[component];
    const output = this.run.exec(spec.command);
    const version = spec.pattern.exec(output)?.[1];
    if (!version) {
      this.fail(
        `cannot read the version of ${spec.title} from \`${spec.command.join(' ')}\`; check the binary was copied to ${spec.binary}.`,
      );
    }
    if (major(version) !== major(spec.textsVersion)) {
      console.warn(
        `${this.image}: ${spec.title} is ${version} but its committed licence texts are from ${spec.textsVersion}; check them against ${spec.source}.`,
      );
    }
    const files = [];
    for (const name of readdirSync(join(this.texts, component)).sort()) {
      files.push(this.copyText(component, join(this.texts, component, name), name));
    }
    const binaryPath = this.inRoot(spec.binary);
    if (!existsSync(binaryPath)) this.fail(`${spec.title} is not at ${spec.binary}.`);
    const modules = goModules(readFileSync(binaryPath));
    const extra = [];
    if (modules === undefined) {
      this.fail(`cannot find the Go module list in ${spec.title} (${spec.binary}); check how the binary was built.`);
    }
    if (modules.length === 0) {
      extra.push('No Go modules are compiled into it besides its own.');
    } else {
      extra.push(`Go modules compiled into it (${modules.length}), each with where its licence is:`);
      for (const module of modules) {
        const replacement = module.replacement
          ? ` (replaced by ${module.replacement.path} ${module.replacement.version})`
          : '';
        const target = module.replacement ?? module;
        extra.push(
          `  ${module.path} ${module.version}${replacement} https://pkg.go.dev/${target.path}@${target.version}?tab=licenses`,
        );
      }
    }
    this.block(
      spec.title,
      [
        ['Version', version],
        ['Licence', 'Apache-2.0'],
        ['Texts', `${files.join(', ')} (taken from version ${spec.textsVersion})`],
        ['Source', `${spec.source}/tree/v${version}`],
      ],
      extra,
    );
  }

  npmPackage(component) {
    const spec = PACKAGES[component];
    const directory = this.inRoot(spec.directory);
    const manifest = join(directory, 'package.json');
    if (!existsSync(manifest)) this.fail(`${spec.title} is not installed at ${spec.directory}.`);
    const { version, license } = JSON.parse(readFileSync(manifest, 'utf8'));
    const names = readdirSync(directory)
      .filter((name) => PACKAGE_FILES.test(name) && lstatSync(join(directory, name)).isFile())
      .sort();
    if (!names.some((name) => /^licen[sc]e/i.test(name))) {
      this.fail(`${spec.title} ships no licence file in ${spec.directory}.`);
    }
    const files = names.map((name) => this.copyText(component, join(directory, name), name));
    this.block(spec.title, [
      ['Version', version],
      ['Licence', typeof license === 'string' ? license : 'see its licence file'],
      ['Texts', files.join(', ')],
      ['Source', `https://www.npmjs.com/package/${component}/v/${version}`],
    ]);
  }

  chromium() {
    const manifest = this.inRoot(`${PACKAGES['playwright-core'].directory}/browsers.json`);
    if (!existsSync(manifest)) this.fail('playwright-core is not installed, so the Chromium version is unknown.');
    const entry = JSON.parse(readFileSync(manifest, 'utf8')).browsers.find(
      (browser) => browser.name === 'chromium-headless-shell',
    );
    if (!entry) this.fail('playwright-core lists no chromium-headless-shell.');
    const base = this.inRoot(this.run.browsersPath);
    if (!existsSync(base)) this.fail(`the browsers are not installed at ${this.run.browsersPath}.`);
    // Only regular files of the download, a few folders deep: a link is never followed.
    const found = [];
    const walk = (directory, depth) => {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const stat = lstatSync(path);
        if (stat.isFile() && CHROMIUM_FILES.test(name) && stat.size <= CHROMIUM_MAX_BYTES) found.push(path);
        else if (stat.isDirectory() && depth < 3) walk(path, depth + 1);
      }
    };
    walk(base, 0);
    const files = found.map((path) => this.copyText('chromium', path, relative(base, path).split('/').join('__')));
    const upstream = `https://chromium.googlesource.com/chromium/src/+/refs/tags/${entry.browserVersion}`;
    this.block('Chromium headless shell (as downloaded by Playwright)', [
      ['Version', `${entry.browserVersion} (Playwright build ${entry.revision})`],
      ['Licence', 'BSD-3-Clause for Chromium, and the licences of the many libraries it bundles'],
      [
        'Texts',
        files.length > 0
          ? files.join(', ')
          : 'The Playwright download carries no licence files. Read them at the Source links.',
      ],
      ['Source', `${upstream}/LICENSE`],
    ]);
  }

  component(name) {
    if (name === 'nodejs') this.nodejs();
    else if (name === 'debian') this.debian();
    else if (name === 'chromium') this.chromium();
    else if (name in GO_BINARIES) this.goBinary(name);
    else if (name in PACKAGES) this.npmPackage(name);
    else this.fail(`unknown component "${name}".`);
  }
}

const HEADER = [
  'The third-party software in this image that is not an npm package. (The npm packages are in /app/THIRD_PARTY_NOTICES, when this image has that file.)',
  'Each entry gives the name, its version, its licence, and where its licence and notice texts are. Every path is inside this image.',
  'To copy them all out: docker run --rm --entrypoint tar <this image> -C / -c app/THIRD_PARTY_NOTICES.system app/third-party-licenses usr/share/doc usr/local/LICENSE | tar -x',
  "When this image has /app/licences, it holds the full licence texts of the Go modules listed below, or Chromium's credits; /app/licences/index.txt says what is there.",
  '',
].join('\n');

/**
 * Writes the notices for `components` of `image` under `out` (an absolute path inside `root`). `run` is how it reads the
 * image: `exec(command)` returns a command's output, `nodeVersion` and `browsersPath` say what Node.js and where the browsers are.
 */
export function generate({ image, components, root = '/', out = '/app', texts, run }) {
  const notices = new Notices({ image, root, texts, out: join(root, out), run });
  rmSync(join(notices.out, 'third-party-licenses'), { recursive: true, force: true });
  for (const component of components) notices.component(component);
  const file = join(notices.out, 'THIRD_PARTY_NOTICES.system');
  writeFileSync(file, `${HEADER}\n${notices.blocks.join('\n\n')}\n`, { mode: 0o644 });
  notices.written.push(file);
  // Fixed modes and times, so that the layer does not depend on the machine or the day it was built.
  const fixed = new Date(1000);
  const directories = new Set();
  for (const path of notices.written) {
    chmodSync(path, 0o644);
    for (let directory = dirname(path); directory.length > notices.out.length; directory = dirname(directory)) {
      directories.add(directory);
    }
  }
  for (const directory of [...directories, join(notices.out, 'third-party-licenses')].filter(existsSync))
    chmodSync(directory, 0o755);
  for (const path of [...notices.written, ...directories]) utimesSync(path, fixed, fixed);
  return file;
}

/** Runs the image's own binaries with nothing of the build's environment: only the command's version is read from the output. */
function execInImage(command) {
  try {
    return execFileSync(command[0], command.slice(1), {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp' },
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(`cannot run \`${command.join(' ')}\`: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

if (process.argv[1] === MAIN) {
  const [image, list, ...flags] = process.argv.slice(2);
  const flag = (name, fallback) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] : fallback);
  if (!image || !list) {
    console.error('Usage: node system-notices.mjs <image name> <component,component,...> [--out /app] [--texts <dir>]');
    process.exit(2);
  }
  try {
    const file = generate({
      image,
      components: list.split(',').filter(Boolean),
      out: flag('--out', '/app'),
      texts: flag('--texts', join(dirname(MAIN), 'texts')),
      run: {
        exec: execInImage,
        nodeVersion: process.version.replace(/^v/, ''),
        browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '/opt/browsers',
      },
    });
    console.log(`${image}: notices written to ${file}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
