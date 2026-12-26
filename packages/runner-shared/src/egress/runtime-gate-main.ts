import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { RUNTIME_GATE_PORT, createRuntimeBridge, createRuntimeGate, isGateToken } from './runtime-gate';

// The two ends of the container runtime's link on Kubernetes as a program, from the runner's image (src/runtime-gate.ts):
//   gate    in the runtime pod. DEVAILOOP_RUNTIME_TOKEN is the session's token (from the pod's own Secret); DEVAILOOP_RUNTIME_API is the
//           Docker API's `host:port` on the pod's loopback. Listens on the gate's port on every address.
//   bridge  in the session pod. DEVAILOOP_RUNTIME_SOCKET is the unix socket to make, DEVAILOOP_RUNTIME_KEY the file the runner writes
//           (two lines: the token, and the gate's `host:port`) once it has started the runtime pod.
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

if (mode === 'gate') {
  const token = process.env.DEVAILOOP_RUNTIME_TOKEN ?? '';
  const api = hostPort(process.env.DEVAILOOP_RUNTIME_API ?? '');
  if (!isGateToken(token) || !api) fail('the runtime gate needs DEVAILOOP_RUNTIME_TOKEN and DEVAILOOP_RUNTIME_API');
  createRuntimeGate({ token, target: api! }).listen(RUNTIME_GATE_PORT, '0.0.0.0', () =>
    process.stdout.write('{"event":"listening"}\n'),
  );
} else if (mode === 'bridge') {
  const socketPath = process.env.DEVAILOOP_RUNTIME_SOCKET ?? '';
  const keyFile = process.env.DEVAILOOP_RUNTIME_KEY ?? '';
  if (!socketPath || !keyFile) fail('the runtime bridge needs DEVAILOOP_RUNTIME_SOCKET and DEVAILOOP_RUNTIME_KEY');
  const start = () => {
    const [token = '', target = ''] = readFileSync(keyFile, 'utf8').split('\n');
    const gate = hostPort(target);
    if (!isGateToken(token) || !gate) return false;
    if (existsSync(socketPath)) unlinkSync(socketPath);
    createRuntimeBridge({ target: gate, token }).listen(socketPath, () => {
      chmodSync(socketPath, 0o666);
      process.stdout.write('{"event":"listening"}\n');
    });
    return true;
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
