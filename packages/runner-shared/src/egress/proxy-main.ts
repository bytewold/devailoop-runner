import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { mayCapLate, uncappedSockets } from './outside-buffers';
import { UPSTREAM_SOCKET_BUFFER_BYTES, createEgressProxy } from './proxy';
import { hostOf } from './rules';
import { RELAY_SOCKET_BUFFER_BYTES, loadSocketBuffers } from './socket-buffers';

// The egress proxy as a program, run in its own container of the runner's image. Its settings are in the environment:
//   DEVAILOOP_EGRESS_SESSION  the session, named in every log line
//   DEVAILOOP_EGRESS_SITES    the session's site list, as JSON
//   DEVAILOOP_EGRESS_MODEL    the model endpoint, `host:port`; empty or absent when there is none (a command's network)
//   DEVAILOOP_EGRESS_MODEL_HTTP  `1` when that endpoint is plain http, so the proxy also forwards plain HTTP to it
//   DEVAILOOP_EGRESS_LISTEN   `host:port` to listen on; with the host `auto`, the container's own (internal network) address
const {
  DEVAILOOP_EGRESS_SESSION,
  DEVAILOOP_EGRESS_SITES,
  DEVAILOOP_EGRESS_MODEL,
  DEVAILOOP_EGRESS_MODEL_HTTP,
  DEVAILOOP_EGRESS_LISTEN,
} = process.env;
const [listenHost, listenPort] = (DEVAILOOP_EGRESS_LISTEN ?? '').split(/:(?=[^:]*$)/);
const [modelHost, modelPort] = (DEVAILOOP_EGRESS_MODEL ?? '').split(/:(?=[^:]*$)/);
if (!DEVAILOOP_EGRESS_SESSION || !listenHost || !listenPort) {
  process.stderr.write('the egress proxy needs DEVAILOOP_EGRESS_SESSION, _SITES and _LISTEN\n');
  process.exit(2);
}
const sites: unknown = JSON.parse(DEVAILOOP_EGRESS_SITES ?? '[]');
if (!Array.isArray(sites) || sites.some((site) => typeof site !== 'string')) process.exit(2);

// The addon is beside the program in the runner's image; the worker, which runs this program too, has none.
const buffers = loadSocketBuffers(new URL('./socket-buffers.node', import.meta.url));
/** A `net.ipv4` setting of this network namespace; empty when it cannot be read, and then every socket is capped. */
const tcpSetting = (name: string) => {
  try {
    return readFileSync(`/proc/sys/net/ipv4/${name}`, 'utf8');
  } catch {
    return '';
  }
};
const server = createEgressProxy({
  ...(buffers
    ? {
        limits: {
          client: buffers.limit(RELAY_SOCKET_BUFFER_BYTES),
          upstream: buffers.limit(UPSTREAM_SOCKET_BUFFER_BYTES),
          uncapped: {
            places: uncappedSockets(tcpSetting('tcp_rmem'), tcpSetting('tcp_wmem')),
            cappable: (socket) =>
              mayCapLate(
                { queued: buffers.queued(socket), offeredWindow: buffers.offeredWindow(socket) },
                UPSTREAM_SOCKET_BUFFER_BYTES,
              ),
          },
        },
      }
    : {}),
  session: DEVAILOOP_EGRESS_SESSION,
  rules: {
    sites: sites as string[],
    ...(modelHost && modelPort ? { model: { host: hostOf(modelHost), port: Number(modelPort) } } : {}),
    modelPlainHttp: DEVAILOOP_EGRESS_MODEL_HTTP === '1',
  },
  log: (line) => void process.stdout.write(`${line}\n`),
});
// `auto`: the container's only address, which is on the session's internal network, since it is connected to the
// way out only after it has begun listening, so nothing listens on that side.
const bindHost =
  listenHost === 'auto'
    ? Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address
    : listenHost;
if (!bindHost) {
  process.stderr.write('the egress proxy has no network address to listen on\n');
  process.exit(2);
}
server.listen(Number(listenPort), bindHost, () => {
  // A listen port of 0 is whichever the system gave.
  const port = (server.address() as AddressInfo).port;
  const line = { event: 'listening', session: DEVAILOOP_EGRESS_SESSION, address: `${bindHost}:${port}` };
  process.stdout.write(`${JSON.stringify(line)}\n`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
