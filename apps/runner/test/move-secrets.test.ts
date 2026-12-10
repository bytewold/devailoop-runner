import { spawnSync } from 'node:child_process';
import {
  linkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The init container of the worker pod (templates/statefulset.yaml) runs this script: it moves the GitHub App's key and the
// worker's credential off the data volume, which session pods mount parts of, into the secrets volume.
const script = join(__dirname, '../../../deploy/helm/devailoop-worker/files/move-secrets.sh');

let root: string;
let data: string;
let secrets: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'move-secrets-'));
  data = join(root, 'data');
  secrets = join(root, 'secrets');
  mkdirSync(data);
  mkdirSync(secrets);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (path: string, content: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
};
const run = (env: Record<string, string> = {}) => {
  const result = spawnSync('sh', ['-c', readFileSync(script, 'utf8')], {
    env: { PATH: process.env.PATH ?? '', DATA_DIR: data, SECRETS_DIR: secrets, ...env },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
};
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const superseded = (folder: string) =>
  readdirSync(join(secrets, folder)).filter((name) => name.startsWith('superseded-'));

describe('move-secrets.sh', () => {
  it('moves the files of both folders, deletes the originals and sets the modes', () => {
    put(join(data, 'github-app/app.json'), '{"id":"1"}');
    put(join(data, 'github-app/private-key.pem'), 'KEY');
    put(join(data, 'worker-credential/credential.json'), '{"credential":"c"}');
    const { status, out } = run();
    expect(status).toBe(0);
    expect(out).toContain('move-secrets: moved');
    expect(readFileSync(join(secrets, 'github-app/private-key.pem'), 'utf8')).toBe('KEY');
    expect(readFileSync(join(secrets, 'worker-credential/credential.json'), 'utf8')).toBe('{"credential":"c"}');
    expect(readdirSync(join(data, 'github-app'))).toEqual([]);
    expect(readdirSync(join(data, 'worker-credential'))).toEqual([]);
    expect(mode(join(secrets, 'github-app'))).toBe('700');
    expect(mode(join(secrets, 'github-app/private-key.pem'))).toBe('600');
    // Nothing of the file's content is logged.
    expect(out).not.toContain('KEY');
  });

  it('moves a file once, and a second run moves nothing, not even a file put there later', () => {
    put(join(data, 'worker-credential/credential.json'), 'one');
    expect(run().status).toBe(0);
    put(join(data, 'worker-credential/later.json'), 'planted');
    const again = run();
    expect(again.status).toBe(0);
    expect(again.out).not.toContain('moved');
    expect(readFileSync(join(data, 'worker-credential/later.json'), 'utf8')).toBe('planted');
    expect(readdirSync(join(secrets, 'worker-credential'))).not.toContain('later.json');
    expect(readFileSync(join(secrets, 'worker-credential/credential.json'), 'utf8')).toBe('one');
    expect(superseded('worker-credential')).toEqual([]);
  });

  it('deletes the leftover of a crash between the copy and the delete without calling it superseded', () => {
    put(join(data, 'github-app/app.json'), 'A');
    put(join(data, 'github-app/private-key.pem'), 'K');
    put(join(secrets, 'github-app/app.json'), 'A');
    const { status, out } = run();
    expect(status).toBe(0);
    expect(out).not.toContain('superseded');
    expect(readdirSync(join(data, 'github-app'))).toEqual([]);
    expect(readFileSync(join(secrets, 'github-app/private-key.pem'), 'utf8')).toBe('K');
  });

  it('keeps the data volume copy as superseded when the secrets volume holds a different file, and overwrites nothing', () => {
    put(join(secrets, 'worker-credential/credential.json'), 'NEW');
    put(join(data, 'worker-credential/credential.json'), 'OLD');
    const { status, out } = run();
    expect(status).toBe(0);
    expect(out).toContain('move-secrets: superseded');
    expect(readFileSync(join(secrets, 'worker-credential/credential.json'), 'utf8')).toBe('NEW');
    const folder = superseded('worker-credential')[0]!;
    expect(readFileSync(join(secrets, 'worker-credential', folder, 'credential.json'), 'utf8')).toBe('OLD');
    expect(mode(join(secrets, 'worker-credential', folder))).toBe('700');
    expect(mode(join(secrets, 'worker-credential', folder, 'credential.json'))).toBe('600');
    expect(readdirSync(join(data, 'worker-credential'))).toEqual([]);
  });

  it('is not misled by a copy that a crash cut short, and moves the file into place', () => {
    put(join(data, 'worker-credential/credential.json'), 'C');
    put(join(secrets, 'worker-credential/credential.json.moving'), 'half');
    const { status, out } = run();
    expect(status).toBe(0);
    expect(out).not.toContain('superseded');
    expect(readFileSync(join(secrets, 'worker-credential/credential.json'), 'utf8')).toBe('C');
    expect(superseded('worker-credential')).toEqual([]);
    expect(existsSync(join(secrets, 'worker-credential/credential.json.moving'))).toBe(false);
    expect(readdirSync(join(data, 'worker-credential'))).toEqual([]);
  });

  it('refuses a source folder that is a link into the secrets volume, and deletes nothing there', () => {
    put(join(secrets, 'github-app/private-key.pem'), 'KEY');
    // A data directory reached through a link, as after a swap: the folder's real path differs from DATA/name.
    mkdirSync(join(root, 'real'));
    symlinkSync(join(secrets, 'github-app'), join(root, 'real/github-app'));
    symlinkSync(join(root, 'real'), join(root, 'linked'));
    const { status } = run({ DATA_DIR: join(root, 'linked') });
    expect(status).toBe(0);
    expect(readFileSync(join(secrets, 'github-app/private-key.pem'), 'utf8')).toBe('KEY');
  });

  it('refuses a symlink, a folder and a hard-linked file, and leaves them where they are', () => {
    mkdirSync(join(data, 'github-app'), { recursive: true });
    put(join(root, 'elsewhere'), 'OTHER PROJECT');
    symlinkSync(join(root, 'elsewhere'), join(data, 'github-app/link'));
    mkdirSync(join(data, 'github-app/sub'));
    put(join(root, 'shared'), 'SHARED');
    linkSync(join(root, 'shared'), join(data, 'github-app/hard'));
    put(join(data, 'github-app/private-key.pem'), 'K');
    const { status, out } = run();
    expect(status).toBe(0);
    for (const entry of ['link', 'sub', 'hard']) {
      expect(out).toContain(`refused ${join(data, 'github-app', entry)}`);
      expect(existsSync(join(data, 'github-app', entry))).toBe(true);
      expect(existsSync(join(secrets, 'github-app', entry))).toBe(false);
    }
    expect(out).toContain('inspect it, then delete it');
    expect(readFileSync(join(secrets, 'github-app/private-key.pem'), 'utf8')).toBe('K');
    expect(existsSync(join(data, 'github-app/private-key.pem'))).toBe(false);
  });

  it('refuses a source folder that is a symlink, and never follows it', () => {
    put(join(root, 'elsewhere/credential.json'), 'OTHER');
    mkdirSync(data, { recursive: true });
    symlinkSync(join(root, 'elsewhere'), join(data, 'worker-credential'));
    const { status, out } = run();
    expect(status).toBe(0);
    expect(out).toContain(`refused ${join(data, 'worker-credential')}: it is a symlink`);
    expect(readFileSync(join(root, 'elsewhere/credential.json'), 'utf8')).toBe('OTHER');
    expect(readdirSync(join(secrets, 'worker-credential'))).toEqual([]);
  });

  it('fails, and keeps the original, when the target cannot be written', () => {
    put(join(data, 'worker-credential/credential.json'), 'C');
    // A file where the target folder should be.
    put(join(secrets, 'worker-credential'), 'in the way');
    const { status, out } = run();
    expect(status).toBe(1);
    expect(out).toContain('move-secrets: failed');
    expect(readFileSync(join(data, 'worker-credential/credential.json'), 'utf8')).toBe('C');
  });

  describe('the marker .moved-from-data', () => {
    const marker = () => join(secrets, '.moved-from-data');

    it('is written after a clean run, also with nothing to move', () => {
      expect(run().status).toBe(0);
      expect(existsSync(marker())).toBe(true);
    });

    it('is written when an entry was refused', () => {
      mkdirSync(join(data, 'github-app/sub'), { recursive: true });
      expect(run().status).toBe(0);
      expect(existsSync(marker())).toBe(true);
    });

    it('is not written when a copy fails', () => {
      put(join(data, 'worker-credential/credential.json'), 'C');
      put(join(secrets, 'worker-credential'), 'in the way');
      expect(run().status).toBe(1);
      expect(existsSync(marker())).toBe(false);
    });

    it('stops all import once present, and logs what is left, with hostile names made harmless', () => {
      writeFileSync(marker(), '');
      put(join(data, 'worker-credential/credential.json'), 'PLANTED');
      put(join(data, 'github-app/a\nmove-secrets: moved fake\u001b[31m'), 'X');
      const { status, out } = run();
      expect(status).toBe(0);
      expect(readFileSync(join(data, 'worker-credential/credential.json'), 'utf8')).toBe('PLANTED');
      expect(existsSync(join(secrets, 'worker-credential/credential.json'))).toBe(false);
      expect(out).toContain(`${join(data, 'worker-credential/credential.json')}; the worker does not use it`);
      expect(out).toContain(`${join(data, 'github-app/a?move-secrets: moved fake?[31m')}; the worker does not use it`);
      expect(out.split('\n').filter((line) => line.startsWith('move-secrets: moved'))).toEqual([]);
      expect(out).not.toContain('\u001b');
    });
  });
});
