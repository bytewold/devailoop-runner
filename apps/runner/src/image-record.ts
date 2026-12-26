import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** The most entries kept, so that a record that is never pruned cannot grow without bound. The oldest go first. */
const MAX_ENTRIES = 5000;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KEY = /^[^:@\s]+:[^:@\s]+$/;

/**
 * The runner's own record of the images it built or verified: the digest each tag (`repository:tag`) was set to when the
 * runner made it. A session runs an image only when the registry's digest for the tag is the recorded one, so a tag that
 * someone else moved (to a foreign image, or back to an older one of the runner's own) and the labels in an image's config,
 * which whoever can push may set, are never trusted alone. Kept in `file` when there is one, so that a restart keeps it;
 * without, it lasts as long as the process.
 */
export interface ImageRecord {
  /** The digest recorded for the tag, if any. */
  get(repository: string, tag: string): string | undefined;
  set(repository: string, tag: string, digest: string): void;
  forget(repository: string, tag: string): void;
}

export function createImageRecord(file?: string, log: (line: string) => void = () => {}): ImageRecord {
  const entries = new Map<string, string>();
  if (file) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      // The first format was a list of digests: nothing in it says which tag, so it is dropped and the images are rebuilt once.
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        for (const [key, digest] of Object.entries(parsed))
          if (KEY.test(key) && typeof digest === 'string' && DIGEST.test(digest)) entries.set(key, digest);
    } catch (error) {
      // Missing on first start (or after an upgrade from a runner without a record): the images are rebuilt once.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log(`the image record could not be read, so it starts empty: ${(error as Error).message}`);
    }
  }
  const save = () => {
    if (!file) return;
    try {
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      log(`the image record could not be written (${(error as Error).message}); it holds until the runner restarts`);
    }
  };
  const key = (repository: string, tag: string) => `${repository}:${tag}`;
  return {
    get: (repository, tag) => entries.get(key(repository, tag)),
    set(repository, tag, digest) {
      const entry = key(repository, tag);
      if (entries.get(entry) === digest) return;
      // Deleted first, so that a tag set again counts as the newest.
      entries.delete(entry);
      entries.set(entry, digest);
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
      save();
    },
    forget(repository, tag) {
      if (entries.delete(key(repository, tag))) save();
    },
  };
}
