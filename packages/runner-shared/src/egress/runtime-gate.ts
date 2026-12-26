import { timingSafeEqual } from 'node:crypto';
import { type Server, type Socket, createServer, connect } from 'node:net';

/**
 * The two ends of the container runtime's link on Kubernetes, where the runtime is a pod of its own and the session pod reaches
 * it over the pod network. A static NetworkPolicy cannot pair a session pod with its own runtime pod, so every page-reading pod
 * may reach every runtime pod's gate, and the gate answers only to the session's token. The protocol is nothing but the token
 * (64 hex characters and a newline) followed by a raw pipe, so the two ends always ship together in the runner's image.
 */

/** The port the gate listens on in the runtime pod. */
export const RUNTIME_GATE_PORT = 2376;
/** How long a connection has to send its token. */
export const GATE_TOKEN_DEADLINE_MS = 5000;
const TOKEN_LENGTH = 64;
const HEAD_LENGTH = TOKEN_LENGTH + 1;

/** Whether a string is a token as the runner makes them: 256 random bits in hex. */
export const isGateToken = (value: string) => /^[0-9a-f]{64}$/.test(value);

/** Relays both directions of two sockets, passing a half-close on (`docker exec` closes its half and waits for the output). */
function pipeBoth(a: Socket, b: Socket) {
  a.pipe(b);
  b.pipe(a);
  const both = () => {
    a.destroy();
    b.destroy();
  };
  a.on('error', both);
  b.on('error', both);
  a.on('close', both);
  b.on('close', both);
}

/**
 * The gate in the runtime pod: accepts a connection only when its first bytes are the token, then pipes it to the Docker API
 * on the pod's loopback. A wrong, short or late token closes the connection without a word, and nothing is logged about it.
 */
export function createRuntimeGate(input: {
  token: string;
  target: { host: string; port: number };
  deadlineMs?: number;
}): Server {
  const wanted = Buffer.from(input.token, 'latin1');
  return createServer({ allowHalfOpen: true }, (client) => {
    let head = Buffer.alloc(0);
    let checked = false;
    const timer = setTimeout(() => client.destroy(), input.deadlineMs ?? GATE_TOKEN_DEADLINE_MS);
    client.on('error', () => client.destroy());
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.length < HEAD_LENGTH) return;
      client.off('data', onData);
      checked = true;
      clearTimeout(timer);
      client.pause();
      const given = head.subarray(0, TOKEN_LENGTH);
      if (head[TOKEN_LENGTH] !== 0x0a || !timingSafeEqual(given, wanted)) return void client.destroy();
      const upstream = connect({ host: input.target.host, port: input.target.port, allowHalfOpen: true });
      upstream.once('connect', () => {
        const rest = head.subarray(HEAD_LENGTH);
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
}

/**
 * The bridge in the session pod: listens on a unix socket (the agent's `DOCKER_HOST`) and relays each connection to the gate,
 * sending the token first. The program that makes it (runtime-gate-main.ts) makes the socket only once the runner has delivered
 * the token and the gate's address, so the agent, which starts when the socket exists, never finds a runtime that is not reachable.
 */
export function createRuntimeBridge(input: { target: { host: string; port: number }; token: string }): Server {
  const line = Buffer.from(`${input.token}\n`, 'latin1');
  return createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ host: input.target.host, port: input.target.port, allowHalfOpen: true });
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
}
