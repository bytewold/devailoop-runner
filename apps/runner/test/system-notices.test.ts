import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import { generate, goModules } from '../notices/system-notices.mjs';

type Run = { exec: (command: string[]) => string; nodeVersion: string; browsersPath: string };
const texts = new URL('../notices/texts', import.meta.url).pathname;
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

const scratch = mkdtempSync(join(tmpdir(), 'devailoop-system-notices-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function put(root: string, path: string, content: string | Buffer = 'text') {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

const MODINFO_START = Buffer.from('3077af0c9274080241e1c107e6d618e6', 'hex');
const MODINFO_END = Buffer.from('f932433186182072008242104116d8f2', 'hex');

/**
 * A Go binary's tail: the module information between its two markers, with (Go before 1.26) or without (1.26 and
 * later) the `buildinf` header and the length-prefixed version before it.
 */
function goBinary(information: string, { header = true } = {}) {
  const modinfo = Buffer.concat([MODINFO_START, Buffer.from(information), MODINFO_END]);
  const length = modinfo.length < 128 ? [modinfo.length] : [(modinfo.length & 0x7f) | 0x80, modinfo.length >> 7];
  return Buffer.concat([
    Buffer.from('some code'),
    ...(header
      ? [Buffer.from('\xff Go buildinf:', 'latin1'), Buffer.from([8, 2]), Buffer.alloc(16), Buffer.from('\x08go1.24.3')]
      : []),
    Buffer.from(length),
    modinfo,
    Buffer.from('more data'),
  ]);
}

const information = [
  'path\tgithub.com/docker/cli/cmd/docker',
  'mod\tgithub.com/docker/cli\t(devel)\t',
  'dep\tgithub.com/spf13/cobra\tv1.9.1\th1:abc',
  'dep\tgolang.org/x/sys\tv0.30.0\th1:def',
  '=>\tgolang.org/x/sys-fork\tv0.31.0\th1:ghi',
  'build\t-ldflags="-X main.token=secret"',
  'build\tvcs.revision=0123',
].join('\n');

describe('goModules', () => {
  it('lists the dependencies and their replacements, and nothing of the build', () => {
    expect(goModules(goBinary(information))).toEqual([
      { path: 'github.com/spf13/cobra', version: 'v1.9.1' },
      {
        path: 'golang.org/x/sys',
        version: 'v0.30.0',
        replacement: { path: 'golang.org/x/sys-fork', version: 'v0.31.0' },
      },
    ]);
  });

  it('reads the layout of Go 1.26 and later, which has no buildinf header', () => {
    expect(goModules(goBinary(information, { header: false }))).toEqual(goModules(goBinary(information)));
    expect(goModules(goBinary(information, { header: false }))).toHaveLength(2);
  });

  it('knows a binary with no dependencies, and one that holds no module information', () => {
    expect(goModules(goBinary(''))).toEqual([]);
    expect(goModules(Buffer.from('plain'))).toBeUndefined();
    expect(goModules(Buffer.concat([MODINFO_START, Buffer.from('dep\tx\tv1\n')]))).toBeUndefined();
  });

  it('reads every real Go binary in the store (every esbuild version) and keeps its build settings out', () => {
    const store = new URL('../../../node_modules/.pnpm/', import.meta.url).pathname;
    const platform = `${process.platform}-${process.arch}`;
    const directories = readdirSync(store).filter((name) => name.startsWith(`@esbuild+${platform}@`));
    expect(directories.length).toBeGreaterThan(0);
    for (const directory of directories) {
      const file = join(store, directory, 'node_modules/@esbuild', platform, 'bin/esbuild');
      const modules = goModules(readFileSync(file)) as { path: string }[] | undefined;
      expect(modules, directory).toBeDefined();
      expect(
        modules!.map((module) => module.path),
        directory,
      ).toContain('golang.org/x/sys');
      expect(JSON.stringify(modules), directory).not.toMatch(/ldflags|vcs|build\t/);
    }
  });
});

describe('generate', () => {
  function imageRoot(name: string) {
    const root = join(scratch, name);
    put(root, '/usr/local/LICENSE', 'Node licence');
    put(root, '/usr/local/lib/node_modules/npm/LICENSE', 'npm licence');
    put(root, '/usr/share/doc/bash/copyright', 'bash');
    put(root, '/etc/debian_version', '12.12\n');
    put(root, '/usr/local/bin/docker', goBinary(information));
    return root;
  }
  const run = (output = 'Docker version 28.5.2, build abc'): Run => ({
    exec: () => output,
    nodeVersion: '24.1.0',
    browsersPath: '/opt/browsers',
  });
  const options = (root: string, components: string[], extra: Partial<{ run: Run }> = {}) => ({
    image: 'devailoop-test',
    components,
    root,
    texts,
    run: run(),
    ...extra,
  });

  it('writes the index and copies the texts, with the layout the README promises', () => {
    const root = imageRoot('layout');
    const file = generate(options(root, ['nodejs', 'debian', 'docker-cli']));
    const index = readFileSync(file, 'utf8');
    expect(file).toBe(join(root, 'app/THIRD_PARTY_NOTICES.system'));
    expect(index).toContain('/app/THIRD_PARTY_NOTICES');
    expect(index).toMatch(/== Node\.js[^\n]*\nVersion: 24\.1\.0\n/);
    expect(index).toContain('Version: 12.12');
    expect(index).toContain('== Docker CLI\nVersion: 28.5.2\nLicence: Apache-2.0');
    expect(index).toContain(
      '/app/third-party-licenses/docker-cli/LICENSE, /app/third-party-licenses/docker-cli/NOTICE',
    );
    expect(index).toContain(
      'github.com/spf13/cobra v1.9.1 https://pkg.go.dev/github.com/spf13/cobra@v1.9.1?tab=licenses',
    );
    expect(index).toContain('(replaced by golang.org/x/sys-fork v0.31.0)');
    expect(index).not.toMatch(/ldflags|secret|vcs\.|build\t/);
    expect(index).not.toContain(root);
    expect(readdirSync(join(root, 'app/third-party-licenses/nodejs')).sort()).toEqual(['LICENSE', 'npm-LICENSE']);
    expect(readFileSync(join(root, 'app/third-party-licenses/docker-cli/NOTICE'), 'utf8')).toContain('Docker');
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(statSync(join(root, 'app/third-party-licenses')).mode & 0o777).toBe(0o755);
    expect(statSync(file).mtimeMs).toBe(1000);
  });

  it('writes the same bytes twice', () => {
    const root = imageRoot('twice');
    const first = readFileSync(generate(options(root, ['nodejs', 'debian', 'docker-cli'])), 'utf8');
    expect(readFileSync(generate(options(root, ['nodejs', 'debian', 'docker-cli'])), 'utf8')).toBe(first);
  });

  it('fails naming the image and what is missing', () => {
    const root = imageRoot('missing');
    rmSync(join(root, 'usr/local/LICENSE'));
    expect(() => generate(options(root, ['nodejs']))).toThrow(
      /devailoop-test: the Node\.js licence is not at \/usr\/local\/LICENSE/,
    );
    rmSync(join(root, 'usr/share/doc'), { recursive: true });
    expect(() => generate(options(root, ['debian']))).toThrow(
      /devailoop-test: no copyright files under \/usr\/share\/doc/,
    );
    expect(() => generate(options(root, ['docker-cli'], { run: run('nothing') }))).toThrow(
      /cannot read the version of Docker CLI/,
    );
    expect(() => generate(options(root, ['nonsense']))).toThrow(/unknown component/);
    put(root, '/usr/local/bin/docker', 'not a Go binary');
    expect(() => generate(options(root, ['docker-cli']))).toThrow(
      /devailoop-test: cannot find the Go module list in Docker CLI \(\/usr\/local\/bin\/docker\)/,
    );
  });

  it('warns when a binary is another major version than its committed texts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    generate(options(imageRoot('drift'), ['docker-cli'], { run: run('Docker version 29.0.0, build abc') }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('committed licence texts are from 28.5.2'));
    warn.mockRestore();
  });

  it('copies the licence files of an installed package and of the Chromium download, never through a link', () => {
    const root = imageRoot('browsers');
    put(root, '/app/node_modules/playwright-core/package.json', '{"version":"1.54.2","license":"Apache-2.0"}');
    put(root, '/app/node_modules/playwright-core/LICENSE', 'playwright');
    put(root, '/app/node_modules/playwright-core/ThirdPartyNotices.txt', 'notices');
    put(root, '/app/node_modules/playwright-core/lib/other.js', 'code');
    put(
      root,
      '/app/node_modules/playwright-core/browsers.json',
      '{"browsers":[{"name":"chromium-headless-shell","revision":"1181","browserVersion":"139.0.7258.5"}]}',
    );
    put(root, '/opt/browsers/chromium_headless_shell-1181/chrome-linux/LICENSE.headless_shell', 'chromium');
    put(root, '/opt/browsers/chromium_headless_shell-1181/chrome-linux/headless_shell', 'binary');
    symlinkSync('/etc/passwd', join(root, 'opt/browsers/chromium_headless_shell-1181/CREDITS.html'));
    const index = readFileSync(generate(options(root, ['playwright-core', 'chromium'])), 'utf8');
    expect(index).toContain('== playwright-core\nVersion: 1.54.2\nLicence: Apache-2.0');
    expect(readdirSync(join(root, 'app/third-party-licenses/playwright-core')).sort()).toEqual([
      'LICENSE',
      'ThirdPartyNotices.txt',
    ]);
    expect(index).toContain('139.0.7258.5 (Playwright build 1181)');
    expect(readdirSync(join(root, 'app/third-party-licenses/chromium'))).toEqual([
      'chromium_headless_shell-1181__chrome-linux__LICENSE.headless_shell',
    ]);
  });

  it('says plainly when the Chromium download holds no licence files', () => {
    const root = imageRoot('bare');
    put(
      root,
      '/app/node_modules/playwright-core/browsers.json',
      '{"browsers":[{"name":"chromium-headless-shell","revision":"1","browserVersion":"1.2.3"}]}',
    );
    put(root, '/opt/browsers/x/headless_shell', 'binary');
    expect(readFileSync(generate(options(root, ['chromium'])), 'utf8')).toContain(
      'The Playwright download carries no licence files. Read them at the Source links.',
    );
  });
});

describe('the committed texts and the Dockerfiles', () => {
  it('have an entry for every binary the runner image copies in', () => {
    const dockerfile = read('apps/runner/Dockerfile');
    const copied = [...dockerfile.matchAll(/^COPY --from=(\S+) (\S+) (\S+)$/gm)].filter(
      ([, from]) => from !== 'bundle',
    );
    expect(copied.map(([, , source]) => source).sort()).toEqual([
      '/ko-app/cosign',
      '/usr/bin/buildctl',
      '/usr/local/bin/docker',
      '/usr/local/libexec/docker/cli-plugins/docker-buildx',
      '/usr/local/libexec/docker/cli-plugins/docker-compose',
    ]);
    expect(readdirSync(texts).sort()).toEqual(['buildkit', 'cosign', 'docker-buildx', 'docker-cli', 'docker-compose']);
    for (const component of readdirSync(texts)) {
      expect(readFileSync(join(texts, component, 'LICENSE'), 'utf8')).toContain('Apache License');
    }
    expect(dockerfile).toContain(
      'system-notices.mjs devailoop-runner nodejs,debian,docker-cli,docker-buildx,docker-compose,cosign,buildkit',
    );
  });

  // The server's Dockerfile is not in the runner's public source export.
  it.skipIf(!existsSync(new URL('../../../docker/Dockerfile', import.meta.url)))(
    'run in the last stage of each published image',
    () => {
      expect(read('docker/Dockerfile')).toContain('system-notices.mjs devailoop-server nodejs,debian,pnpm');
      const screenshot = read('apps/runner/screenshot/Dockerfile');
      expect(screenshot).toContain('system-notices.mjs devailoop-screenshot nodejs,debian,playwright-core,chromium');
      // Its context is apps/runner, kept to what it names.
      expect(read('apps/runner/screenshot/Dockerfile.dockerignore').split('\n').filter(Boolean)).toEqual([
        '*',
        '!notices',
        '!screenshot/shoot.mjs',
        '!screenshot/licences',
        '!screenshot/retry.mjs',
        '!screenshot/chromium.mjs',
        '!screenshot/chromium-pins.json',
        '!screenshot/package.json',
        '!screenshot/package-lock.json',
      ]);
      expect(screenshot).not.toMatch(/^COPY .* \.\s/m);
    },
  );
});
