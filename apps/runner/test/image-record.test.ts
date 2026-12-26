import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createImageRecord } from '../src/image-record';

const digest = (c: string) => `sha256:${c.repeat(64)}`;

describe('the image record', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'image-record-'));
    file = join(dir, 'images.json');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('keeps the digest of a tag across a restart, and forgets one', () => {
    const record = createImageRecord(file);
    record.set('p/base', 'current', digest('a'));
    record.set('p/env-1', 'abc', digest('b'));
    record.forget('p/env-1', 'abc');
    const again = createImageRecord(file);
    expect(again.get('p/base', 'current')).toBe(digest('a'));
    expect(again.get('p/env-1', 'abc')).toBeUndefined();
  });

  it('starts empty, and says so, with a corrupt file', async () => {
    await writeFile(file, '{not json');
    const logs: string[] = [];
    const record = createImageRecord(file, (line) => logs.push(line));
    expect(record.get('p/base', 'current')).toBeUndefined();
    expect(logs.join('\n')).toMatch(/could not be read/);
  });

  it('starts empty without saying so when there is no file, and drops the old list format', async () => {
    const logs: string[] = [];
    expect(createImageRecord(file, (line) => logs.push(line)).get('a', 'b')).toBeUndefined();
    await writeFile(file, JSON.stringify([`p/base@${digest('a')}`]));
    expect(createImageRecord(file, (line) => logs.push(line)).get('p/base', 'current')).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it('ignores loaded entries that are not a tag and a sha256 digest', async () => {
    await writeFile(
      file,
      JSON.stringify({ 'p/base:current': digest('a'), 'no-tag': digest('b'), 'p/x:t': 'sha256:short', 'p/y:t': 7 }),
    );
    const record = createImageRecord(file);
    expect(record.get('p/base', 'current')).toBe(digest('a'));
    expect(record.get('p/x', 't')).toBeUndefined();
    expect(record.get('p/y', 't')).toBeUndefined();
  });

  it('logs a failed write and keeps the entry in memory', async () => {
    const logs: string[] = [];
    const record = createImageRecord(join(dir, 'missing', 'images.json'), (line) => logs.push(line));
    record.set('p/base', 'current', digest('a'));
    expect(record.get('p/base', 'current')).toBe(digest('a'));
    expect(logs.join('\n')).toMatch(/could not be written/);
  });

  it('drops the oldest entries past the cap', () => {
    const record = createImageRecord();
    for (let i = 0; i < 5001; i++) record.set('p/env', `t${i}`, digest('a'));
    expect(record.get('p/env', 't0')).toBeUndefined();
    expect(record.get('p/env', 't1')).toBe(digest('a'));
    expect(record.get('p/env', 't5000')).toBe(digest('a'));
  });
});
