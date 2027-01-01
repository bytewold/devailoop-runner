import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { type LimitSocket, sometimes } from './socket-buffers';

/** The path of a registry API request a session may make: the version check, a manifest or a blob. Nothing else. */
const NAME = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*';
const PATH = new RegExp(
  `^/v2/(?:(?<name>${NAME})/(?:manifests/(?<ref>[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|sha256:[a-f0-9]{64})|blobs/(?<digest>sha256:[a-f0-9]{64})))$`,
);

/** The only request headers the front forwards: a session's own registry login or cookies never reach the mirror. */
const FORWARDED_REQUEST_HEADERS = ['accept', 'range', 'if-none-match', 'user-agent'];
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'docker-content-digest',
  'docker-distribution-api-version',
  'etag',
  'cache-control',
];

const MIRROR = "the runner's Docker Hub mirror";

/*
 * What bounds the memory of a front (DAIL-3633). Its container has EGRESS_RUNTIME_MEMORY_MIB (the runner's mirror.ts), and the
 * kernel counts what is queued in its sockets against that limit. So an answer is read from the registry only as fast as the
 * session takes it, each socket's buffers are capped (both peers are on the same host, so no speed is lost), and the sockets are
 * counted: each holds at most 512 KiB with both directions full, 72 MiB for all of the two limits below, beside Node (under
 * 100 MiB). A request over MIRROR_MAX_REGISTRY_SOCKETS waits for a socket; the registry, which every session of the owner
 * shares, so queues for no more than that many answers of one session.
 */
/** The session's connections at once; dockerd downloads three layers at a time. Further ones are closed. */
export const MIRROR_MAX_CONNECTIONS = 128;
/** The requests forwarded to the registry at once. */
export const MIRROR_MAX_REGISTRY_SOCKETS = 16;

export interface MirrorFrontOptions {
  /** Named in every log line. */
  session: string;
  /** The owner's registry, the only place a request is forwarded to. */
  upstream: { host: string; port: number };
  /** One structured line per request. */
  log: (line: string) => void;
  /** Requests a second a session may make; the burst is ten times that. */
  ratePerSecond: number;
  /** Bytes of answers a session may pull in all. */
  maxBytes: number;
  now?: () => number;
  /** Caps the kernel buffers of each socket, to the session and to the registry (socket-buffers.ts). */
  limit?: LimitSocket;
  maxConnections?: number;
  maxRegistrySockets?: number;
}

export interface Verdict {
  allowed: boolean;
  name?: string;
  ref?: string;
  reason: string;
  status?: number;
  code?: string;
}

/** Whether a request may be forwarded, by method and path alone. */
export function judgeRequest(method: string, url: string): Verdict {
  if (method !== 'GET' && method !== 'HEAD') {
    return {
      allowed: false,
      reason: `${method} is not allowed: ${MIRROR} only serves pulls`,
      status: 405,
      code: 'UNSUPPORTED',
    };
  }
  if (url === '/v2/' || url === '/v2') return { allowed: true, reason: 'version check' };
  const match = PATH.exec(url);
  if (!match?.groups) {
    return {
      allowed: false,
      reason: `${url.slice(0, 100)} is not allowed: ${MIRROR} only serves manifests and blobs by name`,
      status: 403,
      code: 'DENIED',
    };
  }
  const { name, ref, digest } = match.groups;
  return { allowed: true, name, ref: ref ?? digest, reason: 'pull' };
}

/**
 * The front of the runner's Docker Hub mirror for one session. It serves registry pulls (manifests and blobs, GET and
 * HEAD) to the sidecar of that session and forwards them to the owner's registry alone, whatever the Host header says. It
 * limits the session's request rate and bytes, and refuses everything else with a registry error that says why.
 */
export function createMirrorFront(options: MirrorFrontOptions): Server {
  const now = options.now ?? Date.now;
  const burst = options.ratePerSecond * 10;
  let tokens = burst;
  let last = now();
  let bytes = 0;

  const take = () => {
    const at = now();
    tokens = Math.min(burst, tokens + ((at - last) / 1000) * options.ratePerSecond);
    last = at;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };

  // Otherwise as Node's global agent, which has no limit on its sockets.
  const agent = new Agent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: 5000,
    maxSockets: options.maxRegistrySockets ?? MIRROR_MAX_REGISTRY_SOCKETS,
  });

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 0 }, (req, res) => {
    const method = req.method ?? '';
    const url = req.url ?? '';
    const log = (verdict: Verdict, sent = 0) =>
      options.log(
        JSON.stringify({
          event: 'request',
          session: options.session,
          method,
          name: verdict.name,
          ref: verdict.ref,
          allowed: verdict.allowed,
          reason: verdict.reason,
          bytes: sent,
        }),
      );
    const refuse = (verdict: Verdict) => {
      log(verdict);
      const body = JSON.stringify({ errors: [{ code: verdict.code, message: verdict.reason }] });
      res.writeHead(verdict.status ?? 403, { 'content-type': 'application/json', connection: 'close' }).end(body);
    };

    const verdict = judgeRequest(method, url);
    if (!verdict.allowed) return refuse(verdict);
    if (!take()) {
      return refuse({
        ...verdict,
        allowed: false,
        reason: `this session's request limit on ${MIRROR} was reached: wait a moment and try again`,
        status: 429,
        code: 'TOOMANYREQUESTS',
      });
    }
    if (bytes >= options.maxBytes) {
      return refuse({
        ...verdict,
        allowed: false,
        reason: `this session's pull limit on ${MIRROR} was reached`,
        status: 429,
        code: 'TOOMANYREQUESTS',
      });
    }

    const headers: Record<string, string> = {};
    for (const key of FORWARDED_REQUEST_HEADERS) {
      const value: IncomingHttpHeaders[string] = req.headers[key];
      if (typeof value === 'string') headers[key] = value;
    }
    headers.host = `${options.upstream.host}:${options.upstream.port}`;
    const forwarded = httpRequest(
      { agent, host: options.upstream.host, port: options.upstream.port, method, path: url, headers },
      (answer) => {
        const status = answer.statusCode ?? 502;
        if (status >= 300 && status < 400 && status !== 304) {
          answer.resume();
          return refuse({
            ...verdict,
            allowed: false,
            reason: `${MIRROR} answered with a redirect, which is not followed`,
            status: 502,
            code: 'UNAVAILABLE',
          });
        }
        const out: Record<string, string> = {};
        for (const key of FORWARDED_RESPONSE_HEADERS) {
          const value = answer.headers[key];
          if (typeof value === 'string') out[key] = value;
        }
        res.writeHead(status, out);
        let sent = 0;
        // One line for each forwarded request, whichever way it ends.
        let logged = false;
        const finish = (reason?: string) => {
          if (logged) return;
          logged = true;
          log(reason === undefined ? verdict : { ...verdict, allowed: false, reason }, sent);
        };
        answer.on('data', (chunk: Buffer) => {
          sent += chunk.length;
          bytes += chunk.length;
          if (bytes > options.maxBytes) {
            // Over the cap mid-answer: cut it, so the pull fails rather than runs on.
            finish(`this session's pull limit on ${MIRROR} was reached mid-answer`);
            answer.destroy();
            res.destroy();
            return;
          }
          // The session reads more slowly than the registry sends: the registry waits, so the rest is not held here.
          if (!res.write(chunk)) answer.pause();
        });
        res.on('drain', () => answer.resume());
        answer.on('end', () => {
          finish();
          res.end();
        });
        answer.on('error', () => {
          finish(`${MIRROR}'s answer broke off`);
          res.destroy();
        });
        res.on('close', () => finish('the client closed the connection before the answer was complete'));
      },
    );
    forwarded.on('error', () => {
      if (res.headersSent) return void res.destroy();
      refuse({ ...verdict, allowed: false, reason: `${MIRROR} did not answer`, status: 502, code: 'UNAVAILABLE' });
    });
    forwarded.on('socket', (socket) => options.limit?.(socket));
    res.on('close', () => forwarded.destroy());
    forwarded.end();
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('connection', (socket) => options.limit?.(socket));
  server.maxConnections = options.maxConnections ?? MIRROR_MAX_CONNECTIONS;
  server.on('drop', sometimes('too many connections at once: one was closed'));
  server.on('close', () => agent.destroy());
  return server;
}
