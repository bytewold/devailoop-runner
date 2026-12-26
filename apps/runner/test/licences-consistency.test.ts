import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const runner = join(__dirname, '..');
const read = (path: string) => readFileSync(join(runner, path), 'utf8');
const json = (path: string) => JSON.parse(read(path)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a test reads committed JSON.

const dockerfile = read('Dockerfile');
const screenshotDockerfile = read('screenshot/Dockerfile');
const manifest = json('licences/texts/manifest.json');
const sources = json('licences/sources.json');

/** The image reference of the last `COPY --from=<ref>` / `FROM <ref>` in a Dockerfile that starts with `repository`. */
function references(text: string, repository: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:--from=|^FROM\s+)(\S+)/gm)) {
    const ref = m[1] as string;
    if (ref.startsWith(repository)) found.add(ref);
  }
  return [...found];
}

const digestOf = (ref: string) => /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];

describe('the pinned images and the committed licence texts', () => {
  it('pins docker and cosign to the digests in the manifest, in the Dockerfile and sources.json', () => {
    for (const [repository, names] of [
      ['docker:', ['docker', 'docker-buildx', 'docker-compose']],
      ['ghcr.io/sigstore/cosign/cosign:', ['cosign']],
    ] as const) {
      const refs = references(dockerfile, repository);
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) expect(digestOf(ref), `${ref} has no digest`).toBeDefined();
      for (const name of names) {
        const expected = digestOf(manifest.binaries[name].image);
        expect(expected, `${name} in manifest.json`).toBeDefined();
        for (const ref of refs) expect(digestOf(ref)).toBe(expected);
        const source = sources.binaries.find((b: { name: string }) => b.name === name);
        expect(digestOf(source.image), `${name} in sources.json`).toBe(expected);
      }
    }
  });

  it('keeps buildctl at the BUILDKIT_VERSION image', () => {
    const version = /^ARG BUILDKIT_VERSION=(\S+)/m.exec(dockerfile)?.[1];
    const from = /^FROM (moby\/buildkit:\S+) AS buildkit/m.exec(dockerfile)?.[1];
    expect(from).toContain('${BUILDKIT_VERSION}@sha256:');
    const source = sources.binaries.find((b: { name: string }) => b.name === 'buildctl');
    expect(source.image).toBe(`moby/buildkit:${version}@${digestOf(from as string)}`);
    expect(manifest.binaries.buildctl.image).toBe(`moby/buildkit@${digestOf(from as string)}`);
  });

  it('rejects a tag without a digest', () => {
    expect(digestOf('docker:28-cli')).toBeUndefined();
    expect(digestOf('docker:28-cli@sha256:abc')).toBeUndefined();
  });

  it('installs playwright-core in the screenshot Dockerfile from its lockfile', () => {
    expect(screenshotDockerfile).toMatch(/^\s*npm ci /m);
  });

  it('records the playwright-core version of the screenshot lockfile', () => {
    const version = json('screenshot/package-lock.json').packages['node_modules/playwright-core'].version;
    expect(json('screenshot/package.json').dependencies['playwright-core']).toBe(version);
    expect(json('screenshot/licences/manifest.json').playwrightCore).toBe(version);
  });

  it('has every file the manifests list, none of them empty', () => {
    let count = 0;
    for (const binary of Object.values(manifest.binaries) as { modules: { dir: string; files: string[] }[] }[]) {
      for (const module of binary.modules) {
        for (const file of module.files) {
          const path = join(runner, 'licences/texts', module.dir, file);
          expect(existsSync(path), path).toBe(true);
          expect(readFileSync(path).length, path).toBeGreaterThan(0);
          count++;
        }
      }
    }
    expect(count).toBeGreaterThan(400);
    expect(existsSync(join(runner, 'licences/texts/index.txt'))).toBe(true);
    expect(readFileSync(join(runner, 'screenshot/licences/chromium/credits.html')).length).toBeGreaterThan(1000);
  });

  it('copies the texts into both images', () => {
    expect(dockerfile).toContain('COPY apps/runner/licences/texts/ /app/licences/');
    expect(screenshotDockerfile).toMatch(/^COPY screenshot\/licences\/ \/app\/licences\/$/m);
    // An octal --chmod would also make the directories 0644, which user 1001 cannot enter.
    expect(screenshotDockerfile).not.toMatch(/^COPY --chmod=\d+ screenshot\/licences\//m);
  });
});
