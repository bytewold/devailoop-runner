import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { type UncappedPlaces, createOutsideBuffers } from './outside-buffers';
import { type EgressRules, hostAllowed, hostOf, ipClass } from './rules';
import { type LimitSocket, sometimes } from './socket-buffers';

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
  /**
   * Caps each socket's kernel buffers: `client` for an accepted one, `upstream` for one to the outside. With `uncapped`, so
   * many tunnels have their socket to the outside left as it is (outside-buffers.ts).
   */
  limits?: { client: LimitSocket; upstream: LimitSocket; uncapped?: UncappedPlaces };
  maxTunnels?: number;
  connectTimeoutMs?: number;
  idleMs?: number;
}

/*
 * What bounds the memory of the proxy (DAIL-3591). The kernel counts what is queued in its sockets against the container's
 * limit, and at the limit it kills the container. So the tunnels are counted and the sockets' buffers capped, but for some to
 * the outside (outside-buffers.ts), and the limit (EGRESS_MEMORY_MIB in the runner's docker-args.ts) holds the worst case: a
 * tunnel is a socket to the client and one to the outside, each with twice its cap in each direction, 1.5 MiB with both
 * stalled both ways, so 240 MiB for MAX_TUNNELS; beside that, at most UNCAPPED_SOCKET_BYTES (144 MiB) and Node (under
 * 100 MiB). Change one of these and work it out again.
 */
export const MAX_TUNNELS = 160;
/** SO_RCVBUF and SO_SNDBUF of a capped socket to the outside. Larger than the client's: over a long way it sets how fast a tunnel goes. */
export const UPSTREAM_SOCKET_BUFFER_BYTES = 256 * 1024;
/** Connections taken beyond the tunnels, so that one too many is still answered; further ones are closed. */
export const SPARE_CONNECTIONS = 32;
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
 * Relays a tunnel both ways, and ends it without cutting off what is still on its way to the slower side (DAIL-3590). After a
 * clean close, what is queued for the other side goes out first; an error before that ends both at once. The idle timeouts
 * set here bound a side that never reads.
 */
function relayTunnel(client: Socket, upstream: Socket, head: Buffer, idleMs: number) {
  client.setTimeout(idleMs, () => client.destroy());
  upstream.setTimeout(idleMs, () => upstream.destroy());
  if (head?.length) upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
  // The server has closed its side, and the socket to it ends itself: nothing more can be sent there, so what the client still
  // sends is read and dropped. The client's connection is left to close when the client does: destroyed with something unread,
  // or sent something once it is, the kernel would reset it and discard what a slow client has yet to receive.
  upstream.on('end', () => {
    client.unpipe(upstream);
    client.resume();
  });
  // Reported by the close that follows.
  upstream.on('error', () => {});
  upstream.on('close', () => {
    if (!upstream.readableEnded) client.destroy();
  });
  client.on('close', () => {
    // Ended but not finished: the client's last bytes are still queued for the server.
    if (upstream.writableEnded && !upstream.writableFinished) upstream.once('finish', () => upstream.destroy());
    else upstream.destroy();
  });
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

  const { limits } = options;
  const outsideBuffers = limits?.uncapped
    ? createOutsideBuffers({ ...limits.uncapped, cap: limits.upstream })
    : limits?.upstream;

  /** A connection to the first of the addresses that takes one; undefined when none does. */
  const connectTo = async (addresses: string[], port: number): Promise<Socket | undefined> => {
    for (const address of addresses) {
      try {
        return await net.connect(address, port, connectTimeout);
      } catch {
        // The next address of the name.
      }
    }
    return undefined;
  };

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
      const upstream = await connectTo(addresses, plain.port);
      if (!upstream) {
        decide(plain.host, plain.port, false, 'could not connect');
        return void res.writeHead(502, { connection: 'close' }).end();
      }
      decide(plain.host, plain.port, true, 'the model endpoint (plain http)');
      // A Local LLM is near: a capped socket is no slower, and takes no place from a tunnel.
      limits?.upstream(upstream);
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
  server.on('connection', (socket) => options.limits?.client(socket));
  server.maxConnections = maxTunnels + SPARE_CONNECTIONS;
  server.on('drop', sometimes('too many connections at once: one was closed'));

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
    let upstream: Socket | undefined;
    let counted = true;
    // A tunnel counts until both its connections are gone: one may still be taking what was queued for it.
    const done = () => {
      if (!counted || !socket.destroyed || upstream?.destroyed === false) return;
      open--;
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
      upstream = await connectTo(addresses, target.port);
      if (!upstream) {
        decide(verdict.host, target.port, false, 'could not connect');
        return refuse(socket, '502 Bad Gateway');
      }
      decide(verdict.host, target.port, true, verdict.reason);
      if (socket.destroyed) return void upstream.destroy();
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      relayTunnel(socket, upstream, head, idleMs);
      outsideBuffers?.(upstream, socket);
      upstream.on('close', done);
    })();
  });
  return server;
}
