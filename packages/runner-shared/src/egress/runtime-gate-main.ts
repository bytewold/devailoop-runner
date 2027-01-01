import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { RUNTIME_GATE_PORT, createRuntimeGate, isGateToken, startRuntimeBridge } from './runtime-gate';
import { type LimitSocket, RELAY_SOCKET_BUFFER_BYTES, loadSocketBuffers, sometimes } from './socket-buffers';

// The two ends of the container runtime's link on Kubernetes as a program, from the runner's image (src/runtime-gate.ts):
//   gate    in the runtime pod. DEVAILOOP_RUNTIME_TOKEN is the session's token (from the pod's own Secret); DEVAILOOP_RUNTIME_API is the
//           Docker API's `host:port` on the pod's loopback. Listens on the gate's port on every address.
//   bridge  in the session pod. DEVAILOOP_RUNTIME_SOCKET is the unix socket to make, DEVAILOOP_RUNTIME_KEY the file the runner writes
//           (a line each: the token, the gate's `host:port`, the docker client's configuration, and `ports` when published ports
//           are forwarded, for which it makes `ports.sock` beside the socket) once it has started the runtime pod;
//           DEVAILOOP_RUNTIME_DOCKER_CONFIG is the directory the bridge writes that configuration in.
// Neither prints the token. A bridge that has no key does not make its socket.
const mode = process.argv[2];
const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  return process.exit(2);
};
const hostPort = (value: string) => {
  const [host, port] = value.split(/:(?=[^:]*$)/);
  return host && Number(port) > 0 ? { host, port: Number(port) } : null;
};

/** The cap on each socket's kernel buffers, from the addon beside this program. */
const socketLimit = (): { limit?: LimitSocket } => {
  const buffers = loadSocketBuffers(new URL('./socket-buffers.node', import.meta.url));
  return buffers ? { limit: buffers.limit(RELAY_SOCKET_BUFFER_BYTES) } : {};
};
const logDropped = (server: Server) => server.on('drop', sometimes('too many connections at once: one was closed'));

if (mode === 'gate') {
  const token = process.env.DEVAILOOP_RUNTIME_TOKEN ?? '';
  const api = hostPort(process.env.DEVAILOOP_RUNTIME_API ?? '');
  if (!isGateToken(token) || !api) fail('the runtime gate needs DEVAILOOP_RUNTIME_TOKEN and DEVAILOOP_RUNTIME_API');
  const gate = createRuntimeGate({ token, target: api!, ...socketLimit() });
  logDropped(gate);
  gate.listen(RUNTIME_GATE_PORT, '0.0.0.0', () => process.stdout.write('{"event":"listening"}\n'));
} else if (mode === 'bridge') {
  const socketPath = process.env.DEVAILOOP_RUNTIME_SOCKET ?? '';
  const keyFile = process.env.DEVAILOOP_RUNTIME_KEY ?? '';
  if (!socketPath || !keyFile) fail('the runtime bridge needs DEVAILOOP_RUNTIME_SOCKET and DEVAILOOP_RUNTIME_KEY');
  const dockerConfigDir = process.env.DEVAILOOP_RUNTIME_DOCKER_CONFIG;
  const limit = socketLimit();
  const start = () => {
    const bridge = startRuntimeBridge(
      { key: readFileSync(keyFile, 'utf8'), socketPath, ...(dockerConfigDir ? { dockerConfigDir } : {}), ...limit },
      () => process.stdout.write('{"event":"listening"}\n'),
    );
    if (bridge) logDropped(bridge);
    return bridge !== null;
  };
  const poll = setInterval(() => {
    try {
      if (existsSync(keyFile) && start()) clearInterval(poll);
    } catch {
      // Half written: the next look finds it whole (the runner writes it to another name and renames it).
    }
  }, 200);
} else fail('the runtime gate program is run as `gate` or `bridge`');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
