import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain script with no type declarations.
import * as vendor from '../licences/vendor.mjs';

interface Entry {
  name: string;
  data: Buffer | string;
  mode?: number;
}

/** A zip with deflated entries, written by hand so the tests need no zip library. */
function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data);
    const body = deflateRawSync(raw);
    const name = Buffer.from(entry.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    head.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    central.push(head, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function varint(n: number): Buffer {
  const bytes: number[] = [];
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

/** A fake Go binary: padding, then the build info header (16-byte aligned) with inline version and module text. */
function goBinary(version: string, modinfo: string): Buffer {
  const marker = Buffer.alloc(16, 0x41);
  const wrapped = Buffer.concat([marker, Buffer.from(modinfo), marker]);
  const header = Buffer.alloc(32);
  header.write('\xff Go buildinf:', 0, 'latin1');
  header[14] = 8;
  header[15] = 2;
  return Buffer.concat([
    Buffer.alloc(48, 7),
    header,
    varint(version.length),
    Buffer.from(version),
    varint(wrapped.length),
    wrapped,
  ]);
}

const MODINFO = [
  'path\tgithub.com/docker/cli/cmd/docker',
  'mod\tgithub.com/docker/cli\t(devel)\t',
  'dep\tgithub.com/spf13/cobra\tv1.9.1\t',
  'dep\tgithub.com/old/thing\tv1.0.0\t',
  '=>\tgithub.com/new/thing\tv1.2.0\th1:abc=',
  'build\tvcs.revision=deadbeef',
  '',
].join('\n');

describe('readBuildInfo', () => {
  it('reads the Go version, the main module, the deps with their replaces and the build settings', () => {
    const info = vendor.readBuildInfo(goBinary('go1.24.1', MODINFO));
    expect(info.goVersion).toBe('go1.24.1');
    expect(info.main).toMatchObject({ path: 'github.com/docker/cli', version: '(devel)' });
    expect(info.deps).toHaveLength(2);
    expect(info.deps[1]).toMatchObject({
      path: 'github.com/old/thing',
      replace: { path: 'github.com/new/thing', version: 'v1.2.0', sum: 'h1:abc=' },
    });
    expect(info.settings['vcs.revision']).toBe('deadbeef');
  });

  it('refuses a file that is not a Go binary', () => {
    expect(() => vendor.readBuildInfo(Buffer.alloc(100))).toThrow(/No Go build info/);
  });
});

describe('module paths', () => {
  it.each(['', '/abs', 'a/../b', 'a//b', 'a/./b', 'a\\b', 'a\nb'])('rejects %j', (path) => {
    expect(() => vendor.checkModulePath(path)).toThrow();
  });

  it('accepts an ordinary path', () => {
    expect(vendor.checkModulePath('github.com/Azure/go-ansiterm')).toBe('github.com/Azure/go-ansiterm');
  });

  it('fails on a directory replace', () => {
    expect(() => vendor.fetched({ path: 'a/b', version: 'v1', replace: { path: './local', version: '' } })).toThrow(
      /directory/,
    );
  });

  it('fails on two modules whose paths differ only by case', () => {
    const info = vendor.parseModInfo(
      'mod\tx/main\tv1.0.0\t\ndep\tgithub.com/Foo/bar\tv1\t\ndep\tgithub.com/foo/bar\tv1\t',
    );
    expect(() => vendor.moduleList(info)).toThrow(/only by case/);
  });
});

describe('moduleList', () => {
  it('needs a version for a (devel) main module, and marks it as named by hand', () => {
    const info = vendor.parseModInfo(MODINFO);
    expect(() => vendor.moduleList(info)).toThrow(/mainVersion/);
    const modules = vendor.moduleList(info, 'v28.0.0+incompatible');
    expect(modules[0]).toMatchObject({
      path: 'github.com/docker/cli',
      version: 'v28.0.0+incompatible',
      main: true,
      asserted: true,
    });
    expect(modules[2]).toMatchObject({ path: 'github.com/spf13/cobra' });
  });

  it('keys the texts of a replaced module by the replacement', () => {
    const modules = vendor.moduleList(vendor.parseModInfo(MODINFO), 'v1.0.0');
    const replaced = modules.find((m: { path: string }) => m.path === 'github.com/old/thing');
    expect(vendor.moduleDirectory(replaced)).toBe('go/github.com/new/thing@v1.2.0');
  });
});

describe('extractLicenceFiles', () => {
  const prefix = 'example.com/m@v1.0.0';

  it('keeps licence files at the module root, and nothing else', () => {
    const files = vendor.extractLicenceFiles(
      zip([
        { name: `${prefix}/LICENSE`, data: 'MIT text' },
        { name: `${prefix}/NOTICE`, data: 'notice' },
        { name: `${prefix}/main.go`, data: 'package m' },
        { name: `${prefix}/sub/LICENSE`, data: 'nested' },
        { name: `${prefix}/LICENSE.md.go`, data: 'x' },
        { name: `other@v1/LICENSE`, data: 'elsewhere' },
      ]),
      prefix,
    );
    expect(files).toEqual([
      { name: 'LICENSE', text: 'MIT text' },
      { name: 'NOTICE', text: 'notice' },
    ]);
  });

  it('keeps a licence file named with a version, such as LICENSE-APACHE-2.0.txt', () => {
    const files = vendor.extractLicenceFiles(
      zip([
        { name: `${prefix}/LICENSE-APACHE-2.0.txt`, data: 'Apache text' },
        { name: `${prefix}/LICENSE-2.0.go`, data: 'package m' },
      ]),
      prefix,
    );
    expect(files).toEqual([{ name: 'LICENSE-APACHE-2.0.txt', text: 'Apache text' }]);
  });

  it('skips a symlink', () => {
    expect(
      vendor.extractLicenceFiles(zip([{ name: `${prefix}/LICENSE`, data: '/etc/passwd', mode: 0o120777 }]), prefix),
    ).toEqual([]);
  });

  it('refuses an oversize file and a file that is not text', () => {
    expect(() =>
      vendor.extractLicenceFiles(zip([{ name: `${prefix}/LICENSE`, data: Buffer.alloc(2 << 20, 65) }]), prefix),
    ).toThrow(/larger/);
    expect(() =>
      vendor.extractLicenceFiles(zip([{ name: `${prefix}/LICENSE`, data: Buffer.from([65, 0, 66]) }]), prefix),
    ).toThrow(/not text/);
    expect(() =>
      vendor.extractLicenceFiles(zip([{ name: `${prefix}/COPYING`, data: Buffer.from([0xff, 0xfe, 65]) }]), prefix),
    ).toThrow(/UTF-8/);
  });
});

describe('manifest, index and check', () => {
  const manifest = {
    schemaVersion: 1,
    binaries: {
      docker: {
        image: 'docker@sha256:aa',
        modules: [
          { path: 'a/b', version: 'v1', dir: 'go/a/b@v1', files: ['LICENSE'], arches: ['amd64', 'arm64'] },
          { path: 'c/d', version: 'v2', dir: 'go/c/d@v2', files: [], arches: ['amd64'] },
        ],
      },
    },
  };

  it('renders a plain-ASCII index that explains the layout and marks one-architecture modules', () => {
    const index = vendor.renderIndex(manifest, 'devailoop-runner');
    expect(index).toMatch(/^[\x20-\x7e\n]*$/);
    expect(index).toContain('docker cp "$id":/app/licences ./licences');
    expect(index).toContain('stored once');
    expect(index).toContain('c/d v2  (amd64 only)');
    expect(index).toContain('go/a/b@v1/ : LICENSE');
  });

  it('reports what differs per architecture and the next step', () => {
    const binary = manifest.binaries.docker;
    expect(
      vendor.compareModules(
        'docker',
        'amd64',
        [
          { path: 'a/b', version: 'v1' },
          { path: 'c/d', version: 'v2' },
        ],
        binary,
      ),
    ).toEqual([]);
    // c/d is amd64 only, so arm64 must not have it.
    expect(vendor.compareModules('docker', 'arm64', [{ path: 'a/b', version: 'v1' }], binary)).toEqual([]);
    const differences = vendor.compareModules('docker', 'arm64', [{ path: 'a/b', version: 'v3' }], binary);
    expect(differences).toEqual([
      'docker (arm64): a/b@v3 is in the image but not in manifest.json',
      'docker (arm64): a/b@v1 is in manifest.json but not in the image',
    ]);
    expect(vendor.NEXT_STEP).toContain('licences.yml');
  });
});

describe('binaries without dependencies in their build info', () => {
  const bare =
    'path\tgithub.com/docker/cli/cmd/docker\nbuild\t-ldflags="-X github.com/docker/cli/cli/version.Version=28.5.2"\n';

  it('fails instead of listing no modules', () => {
    expect(() => vendor.moduleList(vendor.parseModInfo(bare))).toThrow(/depsFrom/);
  });

  it('takes the modules from the extra list, and checks the version in the ldflags', () => {
    const info = vendor.parseModInfo(bare);
    const modules = vendor.moduleList(info, undefined, [
      { path: 'github.com/docker/cli', version: 'v28.5.2+incompatible' },
    ]);
    expect(modules).toHaveLength(1);
    expect(vendor.versionProblem(info, 'v28.5.2+incompatible')).toBe('');
    expect(vendor.versionProblem(info, 'v28.5.3+incompatible')).toMatch(/28\.5\.3/);
  });

  it('parses a vendor.mod: blocks, single lines, comments and replaces', () => {
    const deps = vendor.parseVendorMod(
      [
        'module github.com/docker/cli',
        'require (',
        '\tgithub.com/spf13/cobra v1.9.1 // indirect',
        '\tgithub.com/old/thing v1.0.0',
        ')',
        'require github.com/single/one v0.1.0',
        'replace github.com/old/thing => github.com/new/thing v1.2.0',
        'exclude github.com/x/y v1.0.0',
      ].join('\n'),
    );
    expect(deps).toEqual([
      { path: 'github.com/spf13/cobra', version: 'v1.9.1' },
      { path: 'github.com/old/thing', version: 'v1.0.0', replace: { path: 'github.com/new/thing', version: 'v1.2.0' } },
      { path: 'github.com/single/one', version: 'v0.1.0' },
    ]);
  });
});
