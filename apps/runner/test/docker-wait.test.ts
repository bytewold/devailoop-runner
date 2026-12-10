import { describe, expect, it } from 'vitest';
import { MAX_BYTES, MAX_LINES, redact, section, until, type WaitSession } from './docker-wait';

const fast = { pollMs: 1, diagnoseMs: 30 };

function fakeSession(over: Partial<{ outcome: unknown; stdout: string; stderr: string; log: string[] }> = {}) {
  const state = { outcome: undefined as unknown, stdout: '', stderr: '', log: [] as string[], ...over };
  const session: WaitSession = {
    name: 'session A',
    outcome: () => state.outcome,
    stdout: () => state.stdout,
    stderr: () => state.stderr,
    log: () => state.log,
  };
  return { state, session };
}

describe('until', () => {
  it('returns what look finds, once it does', async () => {
    let polls = 0;
    expect(await until('a thing', async () => (++polls === 3 ? 'found' : undefined), fast)).toBe('found');
  });

  it('fails at once when the session has ended, with its outcome and output', async () => {
    const { session } = fakeSession({
      outcome: { exit: 125 },
      stdout: 'started=no',
      stderr: 'docker: pull access denied',
      log: ['runner: sidecar up'],
    });
    const started = Date.now();
    const error = await until('the child of session A', async () => undefined, { ...fast, ms: 60_000, session }).catch(
      (e: Error) => e,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    const message = (error as Error).message;
    expect(message.split('\n')[0]).toBe('session A ended before the child of session A');
    expect(message).toContain('{"exit":125}');
    expect(message).toContain('started=no');
    expect(message).toContain('pull access denied');
    expect(message).toContain('runner: sidecar up');
  });

  it('does not fail a session that ended just after the condition was met', async () => {
    const { session, state } = fakeSession();
    expect(
      await until(
        'a child',
        async () => {
          state.outcome = { exit: 0 };
          return 'yes';
        },
        { ...fast, session },
      ),
    ).toBe('yes');
  });

  it('on a timeout says it is still running, and shows the output and the diagnostics, marking what is empty or missing', async () => {
    const { session } = fakeSession({ stdout: 'hello', log: [] });
    const message = await until('a thing', async () => undefined, {
      ...fast,
      ms: 5,
      session,
      diagnostics: [
        { title: 'sidecar ps', collect: async () => 'CONTAINER a-child' },
        { title: 'sidecar logs', collect: async () => '' },
        { title: 'sidecar broken', collect: async () => Promise.reject(new Error('exec failed')) },
        { title: 'sidecar hung', collect: () => new Promise<string>(() => {}) },
      ],
    }).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(message.split('\n')[0]).toBe('timed out after 0 s waiting for a thing; the session is still running');
    expect(message).toContain('session A: still running');
    expect(message).toContain('--- stdout\nhello');
    expect(message).toContain('--- stderr\n(empty)');
    expect(message).toContain('--- runner log\n(empty)');
    expect(message).toContain('--- sidecar ps\nCONTAINER a-child');
    expect(message).toContain('--- sidecar logs\n(empty)');
    expect(message).toContain('--- sidecar broken\n(unavailable: exec failed)');
    expect(message).toContain('--- sidecar hung\n(unavailable: timed out after 0 s)');
  });

  it('without a session, a timeout names only what it waited for', async () => {
    const message = await until('the scratch volume to go', async () => undefined, { ...fast, ms: 5 }).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(message).toBe('timed out after 0 s waiting for the scratch volume to go');
  });

  it('hides secrets in every part, wherever they are', async () => {
    const { session } = fakeSession({
      outcome: { error: 'pw-s3cr3t failed' },
      stdout: 'pull https://user:pw-s3cr3t@mirror/v2/',
      stderr: 'Authorization: Bearer abc.def',
      log: ['mirror password pw-s3cr3t'],
    });
    const message = await until('x', async () => undefined, {
      ...fast,
      session,
      secrets: ['pw-s3cr3t'],
      diagnostics: [{ title: 'logs', collect: async () => 'token Bearer xyz123 pw-s3cr3t' }],
    }).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(message).not.toContain('pw-s3cr3t');
    expect(message).not.toContain('abc.def');
    expect(message).not.toContain('xyz123');
    expect(message).toContain('https://***@mirror/v2/');
  });
});

describe('section', () => {
  it('cuts to the last lines and says so', () => {
    const text = Array.from({ length: MAX_LINES + 10 }, (_, i) => `line ${i}`).join('\n');
    const shown = section('logs', text);
    expect(shown.split('\n')[0]).toBe(`--- logs (truncated to the last ${MAX_LINES} lines)`);
    expect(shown).toContain(`line ${MAX_LINES + 9}`);
    expect(shown).not.toContain('line 0\n');
  });

  it('cuts to the last bytes and says so', () => {
    const shown = section('stdout', 'x'.repeat(MAX_BYTES * 2));
    expect(shown.split('\n')[0]).toBe(`--- stdout (truncated to the last ${MAX_BYTES} bytes)`);
    expect(shown.length).toBeLessThan(MAX_BYTES + 100);
  });

  it('redacts before it cuts, so that a cut leaves no piece of a secret', () => {
    const secret = 'abcdefghijklmnop';
    const shown = section('stdout', `${'x'.repeat(MAX_BYTES - 5)}${secret}`, [secret]);
    expect(shown).not.toContain('abcd');
    expect(shown).not.toContain('mnop');
    expect(shown).toContain('***');
    expect(redact('see https://u:p@host/x')).toBe('see https://***@host/x');
  });
});
