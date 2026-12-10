import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SIGNING_REPOSITORY, signingIdentityRegexp } from '../src/self-update';

const root = fileURLToPath(new URL('../../..', import.meta.url));
// Its files (docs, workflows) are not in the runner's public source export, where this suite is skipped.
const inMonorepo = existsSync(`${root}/docs/verify-images.md`);
const read = (file: string) => readFileSync(`${root}/${file}`, 'utf8');

const identity = (repository: string, ref: string, workflow = 'images.yml') =>
  `https://github.com/${repository}/.github/workflows/${workflow}@${ref}`;

/** The `--certificate-identity-regexp '...'` patterns of docs/verify-images.md, in order: server, runner, release files and Helm chart (both the same as the server's). */
function documentedPatterns(): RegExp[] {
  const found = [...read('docs/verify-images.md').matchAll(/--certificate-identity-regexp '([^']+)'/g)];
  return found.map((match) => new RegExp(match[1] ?? ''));
}

describe.skipIf(!inMonorepo)('the documented signing identities', () => {
  const [server, runner] = inMonorepo ? documentedPatterns() : [];

  it('has a pattern for the server, one for the runner, and one each for the release files and the Helm chart', () => {
    const patterns = documentedPatterns();
    expect(patterns).toHaveLength(4);
    expect(patterns[2]?.source).toBe(server?.source);
    expect(patterns[3]?.source).toBe(server?.source);
  });

  it('accepts a server release tag and nothing else', () => {
    const repository = 'bytewold/devailoop';
    expect(server?.test(identity(repository, 'refs/tags/v1.2.3'))).toBe(true);
    expect(server?.test(identity(repository, 'refs/tags/v1.2.3-rc.1'))).toBe(true);
    for (const rejected of [
      identity(repository, 'refs/tags/runner-v0.6.0'),
      identity(repository, 'refs/heads/main'),
      identity(repository, 'refs/tags/v1.2'),
      identity(repository, 'refs/tags/v1.2.3/extra'),
      identity(repository, 'refs/tags/v1.2.3', 'other.yml'),
      identity('other/devailoop', 'refs/tags/v1.2.3'),
      `${identity(repository, 'refs/tags/v1.2.3')}.evil`.replace('github.com/', 'github.com.evil/'),
    ])
      expect(server?.test(rejected), rejected).toBe(false);
  });

  it('accepts a runner release tag and nothing else', () => {
    const repository = 'bytewold/devailoop';
    expect(runner?.test(identity(repository, 'refs/tags/runner-v0.6.0'))).toBe(true);
    for (const rejected of [
      identity(repository, 'refs/tags/v1.2.3'),
      identity(repository, 'refs/heads/main'),
      identity(repository, 'refs/tags/runner-v0.6'),
      identity(repository, 'refs/tags/runner-v0.6.0-rc.1'),
      identity('other/devailoop', 'refs/tags/runner-v0.6.0'),
    ])
      expect(runner?.test(rejected), rejected).toBe(false);
  });

  it('is no wider than the runner’s own check for the same repository', () => {
    const own = new RegExp(signingIdentityRegexp('bytewold', SIGNING_REPOSITORY).replace(/\(\?i:/g, '(?:'), 'i');
    for (const ref of ['refs/tags/runner-v0.6.0', 'refs/tags/v1.2.3', 'refs/heads/main', 'refs/tags/runner-v1.0']) {
      const id = identity('bytewold/devailoop', ref);
      if (runner?.test(id)) expect(own.test(id), id).toBe(true);
    }
  });

  it('pins the runner’s default repository to the one the documented runner identity names', () => {
    expect(runner?.test(identity(`bytewold/${SIGNING_REPOSITORY}`, 'refs/tags/runner-v0.6.0'))).toBe(true);
    const own = new RegExp(signingIdentityRegexp('bytewold', SIGNING_REPOSITORY).replace(/\(\?i:/g, '(?:'), 'i');
    expect(own.test(identity('bytewold/other', 'refs/tags/runner-v0.6.0'))).toBe(false);
  });

  it('leaves no pattern that accepts any ref', () => {
    for (const file of ['.github/workflows/images.yml', 'docs/verify-images.md', 'docs/ci-cd.md'])
      expect(read(file), file).not.toContain('refs/.+');
  });

  it('pins the same patterns in the release workflow’s summary', () => {
    const workflow = read('.github/workflows/images.yml');
    expect(workflow).toContain('refs/tags/v[0-9]+\\\\.[0-9]+\\\\.[0-9]+(-[0-9A-Za-z.-]+)?');
  });
});
