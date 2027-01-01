import { connect, createServer, type Server, type Socket } from 'node:net';
import { DEFAULT_PORT_RANGE, PORT_FORWARD_HEADER_BYTES, decodePortHeader, type PortRange } from './protocol';

/**
 * Where an accepted port leads. `target` is the one address it dials: the sidecar's, pinned by the runner at session start; never a
 * name, never from the client. On Kubernetes the way there is the runtime pod's gate, so `dial` opens it (`egress/runtime-gate.ts`).
 * The socket `dial` returns must allow a half-open connection, so that each side's end is passed on by itself.
 */
export type PortForwarderOptions = PortForwarderSettings & ({ target: string } | { dial: (port: number) => Socket });

interface PortForwarderSettings {
  range?: PortRange;
  /** Caps the kernel buffers of each socket dialled (`egress/socket-buffers.ts`); the accepted ones are unix sockets, which hold little. */
  limit?: (socket: Socket) => void;
  maxConnections?: number;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  lifetimeMs?: number;
  /** Refusals are logged at most once in this many ms, with a count of those left out. */
  logIntervalMs?: number;
  log?: (line: string) => void;
}

export const FORWARDER_DEFAULTS = {
  maxConnections: 128,
  headerTimeoutMs: 5_000,
  idleTimeoutMs: 10 * 60_000,
  lifetimeMs: 4 * 60 * 60_000,
  logIntervalMs: 1_000,
};

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Dials `target`, which must be an address: a name could be made to point elsewhere. */
function dialAddress(target: string): (port: number) => Socket {
  if (!IPV4.test(target)) throw new Error(`the port forwarder's target must be an IPv4 address, not a name: ${target}`);
  return (port) => connect({ host: target, port, allowHalfOpen: true });
}

/**
 * The server for the forward's socket. It carries TCP to where the options lead, on the range only, for whoever connects to its socket, which is
 * the session's own. A connection that does not start with a good header, or that would be the 129th, is closed at once.
 * A half-close is passed on either way, and the other direction is carried until it finishes too (DAIL-3592). A client that has closed
 * altogether looks the same as one that has half-closed, until something is written to it: the timers end what waits for a silent service.
 */
export function createPortForwarder(options: PortForwarderOptions): Server {
  const dial = 'dial' in options ? options.dial : dialAddress(options.target);
  const range = options.range ?? DEFAULT_PORT_RANGE;
  const max = options.maxConnections ?? FORWARDER_DEFAULTS.maxConnections;
  const headerTimeout = options.headerTimeoutMs ?? FORWARDER_DEFAULTS.headerTimeoutMs;
  const idleTimeout = options.idleTimeoutMs ?? FORWARDER_DEFAULTS.idleTimeoutMs;
  const lifetime = options.lifetimeMs ?? FORWARDER_DEFAULTS.lifetimeMs;
  const interval = options.logIntervalMs ?? FORWARDER_DEFAULTS.logIntervalMs;
  const log = options.log ?? (() => undefined);

  let open = 0;
  let lastLog = -Infinity;
  let skipped = 0;
  const refuse = (client: Socket, reason: string) => {
    client.destroy();
    const now = Date.now();
    if (now - lastLog < interval) {
      skipped += 1;
      return;
    }
    log(`port forward refused a connection: ${reason}${skipped ? ` (${skipped} more not logged)` : ''}`);
    lastLog = now;
    skipped = 0;
  };

  return createServer({ allowHalfOpen: true }, (client) => {
    if (open >= max) return refuse(client, 'too many connections');
    open += 1;
    let upstream: Socket | undefined;
    let ended = false;
    const timers: NodeJS.Timeout[] = [];
    const end = () => {
      if (ended) return;
      ended = true;
      open -= 1;
      for (const timer of timers) clearTimeout(timer);
      client.destroy();
      upstream?.destroy();
    };
    // An error is followed by the close.
    client.on('error', () => undefined);
    // What the client sent last may still be queued for the service: it goes first, and what the service still sends is dropped. The
    // timers run on until `end`, with the service's idle timer on again: the client's went with its socket.
    client.on('close', () => {
      if (upstream?.writableEnded && !upstream.writableFinished && !upstream.destroyed) {
        upstream.once('finish', end);
        upstream.setTimeout(idleTimeout, end);
        upstream.unpipe(client);
        upstream.resume();
      } else end();
    });
    // A client that finishes before it has sent a whole header has no use for a connection.
    client.once('end', () => {
      if (!upstream) end();
    });

    const chunks: Buffer[] = [];
    let have = 0;
    const headerTimer = setTimeout(() => {
      refuse(client, 'no header in time');
      end();
    }, headerTimeout);
    timers.push(headerTimer);

    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      have += chunk.length;
      if (have < PORT_FORWARD_HEADER_BYTES) return;
      client.off('data', onData);
      client.pause();
      clearTimeout(headerTimer);
      const all = Buffer.concat(chunks);
      const header = decodePortHeader(all.subarray(0, PORT_FORWARD_HEADER_BYTES), range);
      if ('refused' in header) {
        refuse(client, `bad header (${header.refused})`);
        return end();
      }
      const rest = all.subarray(PORT_FORWARD_HEADER_BYTES);
      upstream = dial(header.port);
      options.limit?.(upstream);
      // The service has finished its side, which the pipe passes on. A slow client may take the rest for longer than the service
      // says nothing, so from here only the client's idle timer counts: it sees what goes either way.
      upstream.on('end', () => upstream?.setTimeout(0));
      // Reported by the close that follows.
      upstream.on('error', () => undefined);
      // A service that is gone altogether, not only finished: what the client still sends is read and dropped. Its connection is
      // left to close when the client does, or by the timers: destroyed with something unread, or sent something once it is, the
      // kernel would reset it and discard what a slow client has yet to receive (DAIL-3615).
      upstream.on('close', () => {
        if (!upstream?.readableEnded || client.destroyed) return end();
        client.unpipe(upstream);
        client.resume();
      });
      upstream.once('connect', () => {
        if (ended) return;
        if (rest.length > 0) upstream?.write(rest);
        client.pipe(upstream as Socket);
        (upstream as Socket).pipe(client);
        client.resume();
      });
      client.setTimeout(idleTimeout, end);
      upstream.setTimeout(idleTimeout, end);
      timers.push(setTimeout(end, lifetime));
    };
    client.on('data', onData);
  });
}
