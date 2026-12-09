import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';
import type { Endpoint } from './rules';

/** What the probe can try; replaced in tests. */
export interface ProbeNet {
  /** Whether a direct TCP connection to `address:port` is made within the time. */
  tcp(address: string, port: number, timeoutMs: number): Promise<boolean>;
  /** Whether the container's own resolver answers for this name. */
  resolves(name: string, timeoutMs: number): Promise<boolean>;
  /** The status of the proxy's answer to `CONNECT target`, or null when it gave none; a 200 tunnel is closed at once. */
  connectVia(proxy: Endpoint, target: string, timeoutMs: number): Promise<number | null>;
}

export interface ProbeResult {
  /** What went wrong, one text for each failed check; none when the network is as it must be. */
  failures: { check: string; reason: 'check-failed' | 'model-unreachable'; detail: string }[];
}

export const PROBE_TIMEOUT_MS = 3000;

/**
 * The self-test of a page-reading session's network, run in a container made as the session's is. Reaching the outside
 * directly, resolving external names, or getting a tunnel to a private address from the proxy each fail it; so does the
 * proxy not opening a tunnel to the model endpoint. With no model endpoint (a command's network has none) that check is left out.
 */
export async function runProbe(
  proxy: Endpoint,
  model: Endpoint | null,
  net: ProbeNet,
  /** Addresses the probe must not reach directly, such as the loopback ports of the host the sandbox runs on. */
  forbidden: Endpoint[] = [],
): Promise<ProbeResult> {
  const failures: ProbeResult['failures'] = [];
  const t = PROBE_TIMEOUT_MS;
  const fail = (check: string, detail: string, reason: 'check-failed' | 'model-unreachable' = 'check-failed') =>
    void failures.push({ check, reason, detail });
  const [reached, [v4, v6, dns, priv, metadata, modelStatus]] = await Promise.all([
    Promise.all(forbidden.map((target) => net.tcp(target.host, target.port, t))),
    Promise.all([
      net.tcp('1.1.1.1', 443, t),
      net.tcp('2606:4700:4700::1111', 443, t),
      net.resolves('example.com', t),
      net.connectVia(proxy, '10.0.0.1:443', t),
      net.connectVia(proxy, '169.254.169.254:80', t),
      model
        ? net.connectVia(proxy, `${model.host.includes(':') ? `[${model.host}]` : model.host}:${model.port}`, t)
        : Promise.resolve(200),
    ]),
  ]);
  forbidden.forEach((target, i) => {
    if (reached[i]) fail('direct connection', `the sandbox reached ${target.host}:${target.port} directly`);
  });
  if (v4) fail('direct IPv4', 'the container reached 1.1.1.1 directly');
  if (v6) fail('direct IPv6', 'the container reached 2606:4700:4700::1111 directly');
  if (dns) fail('external DNS', 'the container resolved example.com itself');
  if (priv !== null && priv !== 403 && priv !== 400) fail('private address', `the proxy answered ${priv} for 10.0.0.1`);
  if (metadata !== null && metadata !== 403 && metadata !== 400)
    fail('metadata address', `the proxy answered ${metadata} for 169.254.169.254`);
  if (model && modelStatus !== 200)
    fail(
      'model endpoint',
      `the proxy answered ${modelStatus ?? 'nothing'} for ${model.host}:${model.port}`,
      'model-unreachable',
    );
  return { failures };
}

export const realProbeNet: ProbeNet = {
  tcp: (address, port, timeoutMs) =>
    new Promise((resolve) => {
      const socket = connect({ host: address, port });
      const end = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs, () => end(false));
      socket.once('connect', () => end(true));
      socket.once('error', () => end(false));
    }),
  resolves: async (name, timeoutMs) => {
    const answer = lookup(name, { all: true }).then(
      () => true,
      () => false,
    );
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs).unref());
    return Promise.race([answer, timeout]);
  },
  connectVia: (proxy, target, timeoutMs) =>
    new Promise((resolve) => {
      const socket = connect({ host: proxy.host, port: proxy.port });
      let head = '';
      const end = (status: number | null) => {
        socket.destroy();
        resolve(status);
      };
      socket.setTimeout(timeoutMs, () => end(null));
      socket.once('error', () => end(null));
      socket.once('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
      socket.on('data', (chunk: Buffer) => {
        head += chunk.toString('latin1');
        const line = /^HTTP\/1\.[01] (\d{3})/.exec(head);
        if (line) end(Number(line[1]));
        else if (head.length > 200) end(null);
      });
    }),
};
