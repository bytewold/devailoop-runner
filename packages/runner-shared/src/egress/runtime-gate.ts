import { timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { type Server, type Socket, createServer, connect } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createPortForwarder } from '../runtime-ports/forwarder';
import { DEFAULT_PORT_RANGE, PORT_FORWARD_SOCKET } from '../runtime-ports/protocol';
import type { LimitSocket } from './socket-buffers';

/**
 * The two ends of the container runtime's link on Kubernetes, where the runtime is a pod of its own and the session pod reaches
 * it over the pod network. A static NetworkPolicy cannot pair a session pod with its own runtime pod, so every page-reading pod
 * may reach every runtime pod's gate, and the gate answers only to the session's token. The protocol is one line followed by a raw
 * pipe, so the two ends always ship together in the runner's image. The line is the token (64 hex characters) alone for the Docker
 * API, or the token, a colon and five digits for a published port of the runtime pod (DAIL-3527). Both go to the one gate port, so
 * a published port needs no NetworkPolicy rule of its own, and it gives the token's holder nothing the Docker API does not.
 */

/** The port the gate listens on in the runtime pod. */
export const RUNTIME_GATE_PORT = 2376;
/** How long a connection has to send its token. */
export const GATE_TOKEN_DEADLINE_MS = 5000;
/** How long what is left for one side may stand still after the other has closed, before both are ended. */
export const RELAY_STALL_MS = 10 * 60_000;
/*
 * What bounds the memory of the gate and the bridge (DAIL-3557). The kernel counts what is queued in their sockets against the
 * container's limit, and at the limit it kills the container: the gate is its pod's one container, so the whole runtime went with
 * it. So each TCP socket's buffers are capped, each end takes so many connections and no more, and the limit holds the worst case:
 * a connection is at most two TCP sockets (in the gate) of twice `RELAY_SOCKET_BUFFER_BYTES` each way, 1 MiB in all, so 192 MiB
 * with every connection stalled in both directions, and Node takes about 100 MiB beside it (with its heap capped as well:
 * `relayNodeFlags`). Measured that way, the gate peaked at 291 MiB. Change one of the three and work it out again.
 */
/** The connections each end takes at once: the 128 of published ports the forwarder allows, and 64 more for the Docker API. */
export const RELAY_MAX_CONNECTIONS = 192;
/** The memory limit of the gate's container and of the bridge's (the Docker worker's bridge too: DAIL-3591). */
export const RELAY_MEMORY_MIB = 384;
const TOKEN_LENGTH = 64;
const HEAD_LENGTH = TOKEN_LENGTH + 1;
/** The token, a colon, five digits and a newline. */
const PORT_HEAD_LENGTH = HEAD_LENGTH + 6;
const NEWLINE = 0x0a;
const COLON = 0x3a;
/** The bridge's fourth line of the key, when it is to make the socket of published ports. */
export const PORTS_KEY_LINE = 'ports';

/** The published port a head asks for, or null when it asks for one outside the range, or is not a port request. */
function publishedPort(head: Buffer): number | null {
  const found = /^:([0-9]{5})\n$/.exec(head.subarray(TOKEN_LENGTH, PORT_HEAD_LENGTH).toString('latin1'));
  const port = Number(found?.[1]);
  return port >= DEFAULT_PORT_RANGE.first && port <= DEFAULT_PORT_RANGE.last ? port : null;
}

/** Whether a string is a token as the runner makes them: 256 random bits in hex. */
export const isGateToken = (value: string) => /^[0-9a-f]{64}$/.test(value);

/** Relays both directions of two sockets, passing a half-close on (`docker exec` closes its half and waits for the output). */
export function pipeBoth(a: Socket, b: Socket, stallMs = RELAY_STALL_MS) {
  a.pipe(b);
  b.pipe(a);
  const both = () => {
    a.destroy();
    b.destroy();
  };
  // One side has closed cleanly: what is still queued for the other goes out first, however slowly it is taken. Ending both at
  // once would cut the end off it. Neither end has an idle timer, so a reader that has stopped is ended by one set here; a socket's
  // timeout does not fire while a write is still moving.
  const bothAfter = (other: Socket) => {
    if (!other.writableEnded || other.writableFinished || other.destroyed) return both();
    other.once('finish', both);
    other.setTimeout(stallMs, both);
  };
  a.on('error', both);
  b.on('error', both);
  a.on('close', () => bothAfter(b));
  b.on('close', () => bothAfter(a));
}

/**
 * The gate in the runtime pod: accepts a connection only when its first bytes are the token, then pipes it to the Docker API
 * (`target`) on the pod's loopback, or to the published port it names, on the same loopback address and in the forward's range only.
 * A wrong, short or late token closes the connection without a word, and nothing is logged about it.
 * `limit` caps each socket's kernel buffers; a connection over `RELAY_MAX_CONNECTIONS` is dropped.
 */
export function createRuntimeGate(input: {
  token: string;
  target: { host: string; port: number };
  deadlineMs?: number;
  limit?: LimitSocket;
}): Server {
  const wanted = Buffer.from(input.token, 'latin1');
  const server = createServer({ allowHalfOpen: true }, (client) => {
    input.limit?.(client);
    let head = Buffer.alloc(0);
    let checked = false;
    const timer = setTimeout(() => client.destroy(), input.deadlineMs ?? GATE_TOKEN_DEADLINE_MS);
    client.on('error', () => client.destroy());
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.length < HEAD_LENGTH) return;
      const forPort = head[TOKEN_LENGTH] === COLON;
      const length = forPort ? PORT_HEAD_LENGTH : HEAD_LENGTH;
      if (head.length < length) return;
      client.off('data', onData);
      checked = true;
      clearTimeout(timer);
      client.pause();
      const given = head.subarray(0, TOKEN_LENGTH);
      if (!timingSafeEqual(given, wanted)) return void client.destroy();
      const port = forPort ? publishedPort(head) : head[TOKEN_LENGTH] === NEWLINE ? input.target.port : null;
      if (port === null) return void client.destroy();
      const upstream = connect({ host: input.target.host, port, allowHalfOpen: true });
      input.limit?.(upstream);
      upstream.once('connect', () => {
        const rest = head.subarray(length);
        if (rest.length > 0) upstream.write(rest);
        pipeBoth(client, upstream);
        client.resume();
      });
      upstream.once('error', () => {
        upstream.destroy();
        client.destroy();
      });
    };
    client.on('data', onData);
    // A client that finishes before it has sent a whole token has no use for one.
    client.once('end', () => !checked && client.destroy());
    client.on('close', () => clearTimeout(timer));
  });
  server.maxConnections = RELAY_MAX_CONNECTIONS;
  return server;
}

/**
 * The bridge in the session pod: listens on a unix socket (the agent's `DOCKER_HOST`) and relays each connection to the gate,
 * sending the token first. The program that makes it (runtime-gate-main.ts) makes the socket only once the runner has delivered
 * the token and the gate's address, so the agent, which starts when the socket exists, never finds a runtime that is not reachable.
 */
export function createRuntimeBridge(input: {
  target: { host: string; port: number };
  token: string;
  limit?: LimitSocket;
}): Server {
  const line = Buffer.from(`${input.token}\n`, 'latin1');
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ host: input.target.host, port: input.target.port, allowHalfOpen: true });
    input.limit?.(upstream);
    upstream.once('connect', () => {
      upstream.write(line);
      pipeBoth(client, upstream);
    });
    upstream.once('error', () => {
      upstream.destroy();
      client.destroy();
    });
    client.on('error', () => upstream.destroy());
  });
  server.maxConnections = RELAY_MAX_CONNECTIONS;
  return server;
}

/**
 * The bridge's socket of published ports, beside `docker.sock`: the server the in-sandbox listener (devailoop-ports) connects to.
 * Each connection names its port in the forward's header, and is carried to the gate with the token and that port.
 */
export function createRuntimePortBridge(input: {
  target: { host: string; port: number };
  token: string;
  log?: (line: string) => void;
  limit?: LimitSocket;
}): Server {
  return createPortForwarder({
    dial: (port) => {
      const upstream = connect({ ...input.target, allowHalfOpen: true });
      input.limit?.(upstream);
      // Queued until connected, so it goes before anything of the client's.
      upstream.write(`${input.token}:${port}\n`);
      return upstream;
    },
    ...(input.log ? { log: input.log } : {}),
  });
}

/**
 * Starts the bridge from what the runner delivers: the token, the gate's `host:port`, the docker client's `config.json` and, when
 * published ports are forwarded, `PORTS_KEY_LINE`, a line each. Null while there is no token and address yet. The client's configuration (the runtime's proxy, which the client hands
 * to containers and builds, their only way out) is written before the socket is made: the agent starts when it sees the socket.
 */
export function startRuntimeBridge(
  input: { key: string; socketPath: string; dockerConfigDir?: string; limit?: LimitSocket },
  listening: () => void,
): Server | null {
  const [token = '', address = '', clientConfig = '', ports = ''] = input.key.split('\n');
  const [host, port] = address.split(/:(?=[^:]*$)/);
  if (!isGateToken(token) || !host || !(Number(port) > 0)) return null;
  if (input.dockerConfigDir && clientConfig) {
    const file = join(input.dockerConfigDir, 'config.json');
    mkdirSync(input.dockerConfigDir, { recursive: true });
    writeFileSync(file, clientConfig);
    // The agent is another user: whatever the umask, it must read them.
    chmodSync(input.dockerConfigDir, 0o755);
    chmodSync(file, 0o644);
  }
  const target = { host, port: Number(port) };
  const listenOn = (server: Server, path: string, then: () => void) => {
    if (existsSync(path)) unlinkSync(path);
    server.listen(path, () => {
      chmodSync(path, 0o666);
      then();
    });
  };
  const limit = input.limit ? { limit: input.limit } : {};
  const bridge = createRuntimeBridge({ target, token, ...limit });
  const start = () => listenOn(bridge, input.socketPath, listening);
  if (ports !== PORTS_KEY_LINE) {
    start();
    return bridge;
  }
  // First the ports' socket, so it is there when the agent starts: the shell's hook looks for it.
  const log = (line: string) => void process.stdout.write(`${line}\n`);
  const forward = createRuntimePortBridge({ target, token, log, ...limit });
  const failed = (error: Error) => {
    process.stderr.write(`published ports are not forwarded: ${error.message}\n`);
    start();
  };
  forward.once('error', failed);
  listenOn(forward, join(dirname(input.socketPath), basename(PORT_FORWARD_SOCKET)), () => {
    forward.off('error', failed);
    start();
  });
  bridge.once('close', () => forward.close());
  return bridge;
}
