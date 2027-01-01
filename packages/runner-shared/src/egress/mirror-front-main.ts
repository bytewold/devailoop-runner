import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createMirrorFront } from './mirror-front';
import { RELAY_SOCKET_BUFFER_BYTES, loadSocketBuffers } from './socket-buffers';

// The mirror's front as a program, run in its own container of the runner's image, one for each session. Its settings are in the environment:
//   DEVAILOOP_MIRROR_SESSION   the session, named in every log line
//   DEVAILOOP_MIRROR_UPSTREAM  `host:port` of the owner's registry, the only place it forwards to
//   DEVAILOOP_MIRROR_LISTEN    `host:port` to listen on; with the host `auto`, the container's own address on the session's network
//   DEVAILOOP_MIRROR_RATE      requests a second
//   DEVAILOOP_MIRROR_MAX_BYTES bytes of answers the session may pull
const {
  DEVAILOOP_MIRROR_SESSION,
  DEVAILOOP_MIRROR_UPSTREAM,
  DEVAILOOP_MIRROR_LISTEN,
  DEVAILOOP_MIRROR_RATE,
  DEVAILOOP_MIRROR_MAX_BYTES,
} = process.env;
const [listenHost, listenPort] = (DEVAILOOP_MIRROR_LISTEN ?? '').split(/:(?=[^:]*$)/);
const [upstreamHost, upstreamPort] = (DEVAILOOP_MIRROR_UPSTREAM ?? '').split(/:(?=[^:]*$)/);
const rate = Number(DEVAILOOP_MIRROR_RATE);
const maxBytes = Number(DEVAILOOP_MIRROR_MAX_BYTES);
if (
  !DEVAILOOP_MIRROR_SESSION ||
  !listenHost ||
  !listenPort ||
  !upstreamHost ||
  !upstreamPort ||
  !(rate > 0) ||
  !(maxBytes > 0)
) {
  process.stderr.write('the mirror front needs DEVAILOOP_MIRROR_SESSION, _UPSTREAM, _LISTEN, _RATE and _MAX_BYTES\n');
  process.exit(2);
}

// The addon is beside the program in the runner's image.
const buffers = loadSocketBuffers(new URL('./socket-buffers.node', import.meta.url));
const server = createMirrorFront({
  ...(buffers ? { limit: buffers.limit(RELAY_SOCKET_BUFFER_BYTES) } : {}),
  session: DEVAILOOP_MIRROR_SESSION,
  upstream: { host: upstreamHost, port: Number(upstreamPort) },
  ratePerSecond: rate,
  maxBytes,
  log: (line) => void process.stdout.write(`${line}\n`),
});
// `auto`: the container's only address, on the session's network, since it joins the owner's mirror network only after it
// has begun listening, so nothing listens on that side.
const bindHost =
  listenHost === 'auto'
    ? Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address
    : listenHost;
if (!bindHost) {
  process.stderr.write('the mirror front has no network address to listen on\n');
  process.exit(2);
}
server.listen(Number(listenPort), bindHost, () => {
  const port = (server.address() as AddressInfo).port;
  const line = { event: 'listening', session: DEVAILOOP_MIRROR_SESSION, address: `${bindHost}:${port}` };
  process.stdout.write(`${JSON.stringify(line)}\n`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
