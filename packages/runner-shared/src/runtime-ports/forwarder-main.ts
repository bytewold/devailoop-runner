import { chmodSync, rmSync } from 'node:fs';
import { RELAY_SOCKET_BUFFER_BYTES, loadSocketBuffers } from '../egress/socket-buffers';
import { createPortForwarder } from './forwarder';
import { PORT_FORWARD_SOCKET } from './protocol';

// The port forwarder as a program, run in the bridge's container (DAIL-2282). Its settings:
//   DEVAILOOP_PORTS_TARGET  the IPv4 address of the sidecar, the only host it dials
//   DEVAILOOP_PORTS_SOCKET  the socket to listen on (default PORT_FORWARD_SOCKET)
const { DEVAILOOP_PORTS_TARGET, DEVAILOOP_PORTS_SOCKET } = process.env;
if (!DEVAILOOP_PORTS_TARGET) {
  process.stderr.write("the port forwarder needs DEVAILOOP_PORTS_TARGET, the sidecar's IPv4 address\n");
  process.exit(2);
}
const socket = DEVAILOOP_PORTS_SOCKET ?? PORT_FORWARD_SOCKET;
// The addon is beside the program in the runner's image (DAIL-3591).
const buffers = loadSocketBuffers(new URL('./socket-buffers.node', import.meta.url));
const server = createPortForwarder({
  ...(buffers ? { limit: buffers.limit(RELAY_SOCKET_BUFFER_BYTES) } : {}),
  target: DEVAILOOP_PORTS_TARGET,
  log: (line) => void process.stdout.write(`${line}\n`),
});
rmSync(socket, { force: true });
server.listen(socket, () => {
  chmodSync(socket, 0o666);
  process.stdout.write(`port forward listening on ${socket}\n`);
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
