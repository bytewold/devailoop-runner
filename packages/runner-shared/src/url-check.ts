// The test of one URL from inside the Agent's sandbox: what is run, and how its output is read. Shared by the
// runner's two backends and by a worker without a runner, so that they cannot answer differently.

import { isPlainHostname, normaliseHost } from './sites';

/** The longest URL that may be tested. */
export const MAX_CHECK_URL_LENGTH = 2000;

/** The most time one request may take, and the time after which its whole `srt` command is killed. */
const REQUEST_SECONDS = 20;
const SANDBOX_SECONDS = 45;
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * What a test found. `blocked-list` and `blocked-address` are the sandbox's own refusals; `bad-gateway` is a plain
 * http `502`, which the site and the sandbox's proxy answer alike. `not-run` says nothing about the URL.
 * Nothing here is text from the site: a number, or a host name that has passed `isPlainHostname`.
 */
export type UrlCheckOutcome =
  | { kind: 'answered'; status: number; ms: number; redirectHost?: string }
  | { kind: 'blocked-list' }
  | { kind: 'blocked-address' }
  | { kind: 'no-connection' }
  | { kind: 'timeout' }
  | { kind: 'tls' }
  | { kind: 'bad-gateway' }
  | { kind: 'not-run'; reason: 'sandbox' | 'runner' };

/** Why a URL is not one that may be requested, or null. It must be written as `URL` writes it, so that `curl` reads the same address. */
export function checkUrlProblem(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_CHECK_URL_LENGTH) {
    return `the URL must be 1 to ${MAX_CHECK_URL_LENGTH} characters`;
  }
  if (/[\u0000-\u0020\u007f]/.test(url)) return 'the URL may not have spaces or control characters';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'the URL cannot be read';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'the URL must be http or https';
  if (parsed.username !== '' || parsed.password !== '') return 'the URL may not have a user name or password';
  if (parsed.href !== url) return 'the URL must be written in its normal form';
  return null;
}

/**
 * The command run under `srt`, with the URL in `DEVAILOOP_CHECK_URL` so that it is never part of the text of a
 * command. No config file, no globbing, no redirects followed, TLS verified, the body read up to a limit and
 * dropped. Only the proxy's refusal header is kept of what the site answers; the result goes to stderr, where no
 * header can imitate it. No single quote may be written in it: the script below puts it between them.
 */
const URL_CHECK_COMMAND = [
  `curl -q -s --globoff --proto "=http,https" --max-time ${REQUEST_SECONDS} --max-filesize ${MAX_BODY_BYTES}`,
  `-D - -o >(head -c ${MAX_BODY_BYTES} >/dev/null)`,
  '-w "%{stderr}\\nDEVAILOOP-URL-CHECK %{exitcode} %{http_code} %{http_connect} %{time_total}\\nDEVAILOOP-URL-REDIRECT %{redirect_url}\\n"',
  '--url "$DEVAILOOP_CHECK_URL" | grep -ai "^x-proxy-error:"',
].join(' ');

/** Writes the `srt` settings given as `$1` to a file and requests the URL given as `$2` under them. */
export const URL_CHECK_SCRIPT = [
  'f="$(mktemp)" && printf "%s" "$1" > "$f" || exit 6',
  `DEVAILOOP_CHECK_URL="$2" timeout -k 5 ${SANDBOX_SECONDS} srt --settings "$f" -c '${URL_CHECK_COMMAND}'`,
  'rm -f "$f"',
].join('\n');

/** `curl`'s exit codes for a failure of the TLS handshake or of the certificate. */
const TLS_EXIT_CODES = new Set([35, 51, 53, 54, 58, 59, 60, 66, 77, 80, 82, 83, 90, 91]);
const EXIT_TIMED_OUT = 28;
/** The proxy itself could not be resolved or reached. */
const PROXY_EXIT_CODES = new Set([5, 7]);

const NOT_RUN: UrlCheckOutcome = { kind: 'not-run', reason: 'sandbox' };

/** What a marked refusal of the sandbox's proxy means, as `srt` 0.0.83 writes it; null when the mark is not one of its refusals of a destination. */
function refusalOf(mark: string | undefined): UrlCheckOutcome | null {
  if (mark === 'blocked-by-allowlist') return { kind: 'blocked-list' };
  if (mark === 'blocked-by-sandbox-runtime') return { kind: 'blocked-address' };
  return null;
}

/** The host a redirect points to, when it is an http(s) URL with a plain host name. Its path and query are never kept. */
function redirectHostOf(target: string): string | undefined {
  try {
    const url = new URL(target);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const host = normaliseHost(url.hostname);
    return isPlainHostname(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads what `URL_CHECK_SCRIPT` wrote when it requested `url`: its stdout and stderr together, in any order of the
 * two (a pod's log mixes them). With no result line the sandbox did not run the request.
 */
export function readUrlCheckOutput(url: string, output: string): UrlCheckOutcome {
  const lines = output.split(/\r?\n/);
  const result = lines
    .map((line) => /^DEVAILOOP-URL-CHECK (\d+) (\d{3}) (\d{3}) (\d+(?:\.\d+)?)$/.exec(line))
    .find((found) => found !== null);
  if (!result) return NOT_RUN;
  const [exit, status, tunnel, seconds] = result.slice(1).map(Number) as [number, number, number, number];
  const marks = lines.map((line) => /^x-proxy-error:\s*(\S+)/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean);
  const https = url.startsWith('https:');

  // Over https the proxy answers the CONNECT apart from the site, so its answer cannot be taken for the site's.
  if (https && tunnel !== 0 && tunnel !== 200) {
    if (tunnel === 502) return { kind: 'no-connection' };
    return (tunnel === 403 && refusalOf(marks[0])) || NOT_RUN;
  }
  if (status >= 100) {
    // Over plain http the proxy's own answers are told only by its mark, and a failed connection carries none.
    if (!https) {
      const refused = status === 403 ? refusalOf(marks[0]) : null;
      if (refused) return refused;
      if (status === 502 && marks.length === 0) return { kind: 'bad-gateway' };
    }
    const redirect = lines.find((line) => line.startsWith('DEVAILOOP-URL-REDIRECT '));
    const redirectHost = redirect ? redirectHostOf(redirect.slice('DEVAILOOP-URL-REDIRECT '.length)) : undefined;
    return {
      kind: 'answered',
      status,
      ms: Math.min(Math.round(seconds * 1000), REQUEST_SECONDS * 1000),
      ...(redirectHost === undefined ? {} : { redirectHost }),
    };
  }
  if (exit === EXIT_TIMED_OUT) return { kind: 'timeout' };
  if (PROXY_EXIT_CODES.has(exit)) return NOT_RUN;
  if (TLS_EXIT_CODES.has(exit)) return { kind: 'tls' };
  return exit === 0 ? NOT_RUN : { kind: 'no-connection' };
}
