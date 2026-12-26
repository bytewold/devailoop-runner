import { connect, createServer, type Server, type Socket } from 'node:net';
import { DEFAULT_PORT_RANGE, PORT_FORWARD_HEADER_BYTES, decodePortHeader, type PortRange } from './protocol';

export interface PortForwarderOptions {
  /** The one address it dials: the sidecar's, pinned by the runner at session start. Never a name, never from the client. */
  target: string;
  range?: PortRange;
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

/**
 * The server for the forward's socket. It carries TCP to `target` on the range only, for whoever connects to its socket, which is
 * the session's own. A connection that does not start with a good header, or that would be the 129th, is closed at once.
 */
export function createPortForwarder(options: PortForwarderOptions): Server {
  const { target } = options;
  if (!IPV4.test(target)) throw new Error(`the port forwarder's target must be an IPv4 address, not a name: ${target}`);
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

  return createServer((client) => {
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
    client.on('error', end);
    client.on('close', end);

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
      upstream = connect({ host: target, port: header.port });
      upstream.on('error', end);
      upstream.on('close', end);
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
