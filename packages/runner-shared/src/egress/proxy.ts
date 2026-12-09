import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { type EgressRules, hostAllowed, hostOf, ipClass } from './rules';

/** How the proxy reaches the outside; replaced in tests. */
export interface EgressNet {
  /** Every address a name has, as the resolver gives them. */
  resolve(host: string): Promise<string[]>;
  /** A TCP connection to exactly this address. */
  connect(address: string, port: number, timeoutMs: number): Promise<Socket>;
}

export const realNet: EgressNet = {
  resolve: async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address),
  connect: (address, port, timeoutMs) =>
    new Promise((resolve, reject) => {
      const socket = connect({ host: address, port });
      const timer = setTimeout(() => socket.destroy(new Error('connect timed out')), timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    }),
};

export interface EgressProxyOptions {
  /** Named in every log line. */
  session: string;
  rules: EgressRules;
  /** One structured line per decision. */
  log: (line: string) => void;
  net?: EgressNet;
  maxTunnels?: number;
  connectTimeoutMs?: number;
  idleMs?: number;
}

export const MAX_TUNNELS = 256;
export const CONNECT_TIMEOUT_MS = 10_000;
export const IDLE_MS = 15 * 60_000;

/** Splits the target of a CONNECT (`host:port`, `[v6]:port`); null when it is anything else. */
export function parseTarget(target: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s[\]]+)):(\d{1,5})$/.exec(target);
  if (!match) return null;
  const port = Number(match[3]);
  return port >= 1 && port <= 65535 ? { host: match[1] ?? match[2]!, port } : null;
}

/**
 * The target of a plain-HTTP request this proxy may forward: an absolute-URI `http://` request to exactly the pinned model
 * endpoint, and only when that endpoint is plain http. Null for anything else.
 */
function plainModelTarget(url: string, rules: EgressRules): { host: string; port: number; path: string } | null {
  if (!rules.modelPlainHttp || !rules.model) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const port = parsed.port ? Number(parsed.port) : 80;
  if (hostOf(parsed.hostname) !== rules.model.host || port !== rules.model.port) return null;
  return { host: rules.model.host, port, path: `${parsed.pathname}${parsed.search}` };
}

/**
 * The egress proxy of one page-reading session. It tunnels HTTPS (CONNECT) and nothing else: no plain-HTTP forwarding and
 * no TLS interception, so it never sees what is inside a tunnel. A name is resolved here, and the tunnel is made to an
 * address that was checked, so a name that answers differently a moment later gains nothing.
 */
export function createEgressProxy(options: EgressProxyOptions): Server {
  const net = options.net ?? realNet;
  const maxTunnels = options.maxTunnels ?? MAX_TUNNELS;
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleMs = options.idleMs ?? IDLE_MS;
  let open = 0;

  const decide = (host: string, port: number, allowed: boolean, reason: string) =>
    options.log(JSON.stringify({ event: 'decision', session: options.session, host, port, allowed, reason }));

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 10_000 }, (req, res) => {
    const plain = plainModelTarget(req.url ?? '', options.rules);
    if (!plain) {
      decide(req.headers.host ?? '', 0, false, 'not a CONNECT request: only HTTPS tunnels are served');
      return void res.writeHead(405, { allow: 'CONNECT', connection: 'close' }).end();
    }
    void (async () => {
      let addresses: string[] = [];
      try {
        addresses = await net.resolve(plain.host);
      } catch {
        // Reported below.
      }
      let upstream: Socket | undefined;
      for (const address of addresses) {
        try {
          upstream = await net.connect(address, plain.port, connectTimeout);
          break;
        } catch {
          // The next address of the name.
        }
      }
      if (!upstream) {
        decide(plain.host, plain.port, false, 'could not connect');
        return void res.writeHead(502, { connection: 'close' }).end();
      }
      decide(plain.host, plain.port, true, 'the model endpoint (plain http)');
      const headers: Record<string, string | string[] | undefined> = { ...req.headers, connection: 'close' };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      const forwarded = httpRequest(
        { createConnection: () => upstream, method: req.method, path: plain.path, headers },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      forwarded.on('error', () => res.destroy());
      req.on('error', () => forwarded.destroy());
      res.on('close', () => forwarded.destroy());
      req.pipe(forwarded);
    })();
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  const refuse = (socket: Duplex, status: string) => {
    socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
  };

  server.on('connect', (req: IncomingMessage, duplex: Duplex, head: Buffer) => {
    // Over TCP, which is all this server listens on, it is a net.Socket.
    const socket = duplex as Socket;
    socket.on('error', () => {});
    const target = parseTarget(req.url ?? '');
    if (!target) {
      decide(String(req.url ?? '').slice(0, 100), 0, false, 'not a host:port');
      return refuse(socket, '400 Bad Request');
    }
    const verdict = hostAllowed(target.host, target.port, options.rules);
    if (!verdict.allowed) {
      decide(verdict.host, target.port, false, verdict.reason);
      return refuse(socket, '403 Forbidden');
    }
    if (open >= maxTunnels) {
      decide(verdict.host, target.port, false, 'too many tunnels at once');
      return refuse(socket, '503 Service Unavailable');
    }
    open++;
    let counted = true;
    const done = () => {
      if (counted) open--;
      counted = false;
    };
    socket.on('close', done);
    void (async () => {
      let addresses: string[];
      try {
        addresses = await net.resolve(verdict.host);
      } catch {
        decide(verdict.host, target.port, false, 'the name did not resolve');
        return refuse(socket, '502 Bad Gateway');
      }
      if (addresses.length === 0) {
        decide(verdict.host, target.port, false, 'the name did not resolve');
        return refuse(socket, '502 Bad Gateway');
      }
      if (!verdict.pinned) {
        for (const address of addresses) {
          const class_ = ipClass(address);
          if (!class_.public) {
            decide(verdict.host, target.port, false, `resolves to ${address}: ${class_.range}`);
            return refuse(socket, '403 Forbidden');
          }
        }
      }
      let upstream: Socket | undefined;
      for (const address of addresses) {
        try {
          upstream = await net.connect(address, target.port, connectTimeout);
          break;
        } catch {
          // The next address of the name.
        }
      }
      if (!upstream) {
        decide(verdict.host, target.port, false, 'could not connect');
        return refuse(socket, '502 Bad Gateway');
      }
      decide(verdict.host, target.port, true, verdict.reason);
      if (socket.destroyed) return void upstream.destroy();
      upstream.on('error', () => socket.destroy());
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.setTimeout(idleMs, () => socket.destroy());
      upstream.setTimeout(idleMs, () => upstream.destroy());
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
    })();
  });
  return server;
}
