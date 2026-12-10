// The wait of the real-Docker tests: polls, and when it fails says what happened, from the CI log alone (DAIL-2301).

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The session a wait is for: when it has ended the wait fails at once, and a failure shows its output. */
export interface WaitSession {
  name: string;
  /** What the session ended with, or undefined while it runs. */
  outcome(): unknown;
  stdout(): string;
  stderr(): string;
  /** The runner's log lines since the session started. */
  log(): string[];
}

/** More to show on a failure: it gets the time it has, and must stop its own work when that is up. */
export interface WaitDiagnostic {
  title: string;
  collect(timeoutMs: number): Promise<string>;
}

export interface WaitOptions {
  /** How long to wait. */
  ms?: number;
  session?: WaitSession;
  diagnostics?: WaitDiagnostic[];
  /** Values that never appear in the error. */
  secrets?: string[];
  pollMs?: number;
  /** The time each diagnostic has. */
  diagnoseMs?: number;
}

export const WAIT_MS = 120_000;
/** A wait that includes a sidecar's start: the runner itself allows its Docker API 60 s and its bridge 30 s after the container runs. */
export const START_MS = 300_000;
export const DIAGNOSE_MS = 15_000;
export const MAX_BYTES = 8_192;
export const MAX_LINES = 50;

/** Removes what must not reach a CI log. Runs on each part before it is cut, so that a cut never leaves a piece of a secret. */
export function redact(text: string, secrets: string[] = []): string {
  let result = text;
  for (const secret of secrets) if (secret) result = result.split(secret).join('***');
  return result
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]*@/gi, '$1***@')
    .replace(/(authorization:?\s*)(?:basic|bearer)?\s*[^\s"',;]+/gi, '$1***')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
}

/** The last lines and bytes of a part, saying so when it cut, and `(empty)` when there is nothing. */
export function section(title: string, text: string, secrets: string[] = []): string {
  const clean = redact(text, secrets).trimEnd();
  if (!clean) return `--- ${title}\n(empty)`;
  let kept = clean.split('\n');
  const notes: string[] = [];
  if (kept.length > MAX_LINES) {
    kept = kept.slice(-MAX_LINES);
    notes.push(`the last ${MAX_LINES} lines`);
  }
  let body = kept.join('\n');
  if (Buffer.byteLength(body) > MAX_BYTES) {
    body = Buffer.from(body).subarray(-MAX_BYTES).toString();
    notes.push(`the last ${MAX_BYTES} bytes`);
  }
  return `--- ${title}${notes.length ? ` (truncated to ${notes.join(' and ')})` : ''}\n${body}`;
}

async function diagnose(diagnostic: WaitDiagnostic, ms: number, secrets: string[]): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const text = await Promise.race([
      diagnostic.collect(ms),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
      }),
    ]);
    return section(diagnostic.title, text, secrets);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `--- ${diagnostic.title}\n(unavailable: ${redact(message, secrets)})`;
  } finally {
    clearTimeout(timer);
  }
}

async function report(headline: string, options: WaitOptions): Promise<string> {
  const secrets = options.secrets ?? [];
  const parts = [headline];
  const { session } = options;
  if (session) {
    const outcome = session.outcome();
    parts.push(
      section(
        'outcome',
        outcome === undefined ? `${session.name}: still running` : `${session.name}: ${JSON.stringify(outcome)}`,
        secrets,
      ),
      section('stdout', session.stdout(), secrets),
      section('stderr', session.stderr(), secrets),
      section('runner log', session.log().join('\n'), secrets),
    );
  }
  const ms = options.diagnoseMs ?? DIAGNOSE_MS;
  parts.push(...(await Promise.all((options.diagnostics ?? []).map((d) => diagnose(d, ms, secrets)))));
  return parts.join('\n');
}

/**
 * Polls `look` until it finds something. Each poll looks first, then whether the session has ended, then the deadline: a session
 * that ended just after the condition was met is not a failure, and one that ended always beats a timeout.
 */
export async function until<T>(
  what: string,
  look: () => Promise<T | undefined | false>,
  options: WaitOptions = {},
): Promise<T> {
  const ms = options.ms ?? WAIT_MS;
  for (const end = Date.now() + ms; ;) {
    const found = await look();
    if (found) return found;
    const outcome = options.session?.outcome();
    if (outcome !== undefined) throw new Error(await report(`${options.session!.name} ended before ${what}`, options));
    if (Date.now() >= end)
      throw new Error(
        await report(
          `timed out after ${Math.round(ms / 1000)} s waiting for ${what}${options.session ? '; the session is still running' : ''}`,
          options,
        ),
      );
    await sleep(options.pollMs ?? 1_000);
  }
}
