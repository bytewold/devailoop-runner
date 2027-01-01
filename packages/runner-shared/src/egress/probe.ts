import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import type { Endpoint } from './rules';

/** What the probe can try; replaced in tests. */
export interface ProbeNet {
  /** Whether a direct TCP connection to `address:port` is made within the time. */
  tcp(address: string, port: number, timeoutMs: number): Promise<boolean>;
  /** Whether the container's own resolver answers for this name. */
  resolves(name: string, timeoutMs: number): Promise<boolean>;
  /** The status of the proxy's answer to `CONNECT target`, or null when it gave none; a 200 tunnel is closed at once. */
  connectVia(proxy: ProxyEndpoint, target: string, timeoutMs: number): Promise<number | null>;
}

/** A proxy, with the `Proxy-Authorization` header it asks for, if any. */
export interface ProxyEndpoint extends Endpoint {
  authorization?: string;
}

export interface ProbeResult {
  /** What went wrong, one text for each failed check; none when the network is as it must be. */
  failures: { check: string; reason: 'check-failed' | 'model-unreachable'; detail: string }[];
}

/** `host:port` as an Endpoint; the brackets of an IPv6 host are dropped, since a socket takes the bare address. */
export function parseEndpoint(text: string | undefined): Endpoint {
  const [host, port] = (text ?? '').split(/:(?=[^:]*$)/);
  return { host: (host ?? '').replace(/^\[|\]$/g, ''), port: Number(port) };
}

/** A proxy as a proxy URL names it, without the scheme: `host:port`, or `user:password@host:port` with both percent-encoded (`srt`'s own proxy). */
export function parseProxy(text: string): ProxyEndpoint {
  const at = text.lastIndexOf('@');
  const endpoint = parseEndpoint(text.slice(at + 1));
  if (at < 0) return endpoint;
  const credentials = text.slice(0, at);
  const colon = credentials.indexOf(':');
  const user = decodeURIComponent(colon < 0 ? credentials : credentials.slice(0, colon));
  const password = colon < 0 ? '' : decodeURIComponent(credentials.slice(colon + 1));
  return { ...endpoint, authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
}

export const PROBE_TIMEOUT_MS = 3000;

/**
 * The self-test of a page-reading session's network, run in a container made as the session's is. Reaching the outside
 * directly, resolving external names, or getting a tunnel to a private address from the proxy each fail it; so does the
 * proxy not opening a tunnel to the model endpoint. With no model endpoint (a command's network has none) that check is left out.
 */
export async function runProbe(
  /** Null: no proxy, and only `forbidden` is tried (the check that a pod's NetworkPolicy is enforced). */
  proxy: ProxyEndpoint | null,
  model: Endpoint | null,
  net: ProbeNet,
  /** Addresses the probe must not reach directly, such as the loopback ports of the host the sandbox runs on. */
  forbidden: Endpoint[] = [],
  /** Targets the proxy must answer 403 (or 400) to; no answer fails too, so a dead proxy cannot pass. */
  refused: Endpoint[] = [],
  /** The network may resolve external names (a Kubernetes container runtime's pod asks the cluster's DNS): not a failure. */
  dnsOpen = false,
): Promise<ProbeResult> {
  const failures: ProbeResult['failures'] = [];
  const t = PROBE_TIMEOUT_MS;
  const fail = (check: string, detail: string, reason: 'check-failed' | 'model-unreachable' = 'check-failed') =>
    void failures.push({ check, reason, detail });
  if (!proxy) {
    // A name that does not resolve was never tried: that is not "blocked" (a refused connection is).
    const unresolved = await Promise.all(
      forbidden.map(async (target) => isIP(target.host) === 0 && !(await net.resolves(target.host, t))),
    );
    const reached = await Promise.all(
      forbidden.map((target, i) => (unresolved[i] ? false : net.tcp(target.host, target.port, t))),
    );
    forbidden.forEach((target, i) => {
      if (unresolved[i]) fail('unresolved', `${target.host}:${target.port} (the name does not resolve)`);
      else if (reached[i]) fail('direct connection', `reached ${target.host}:${target.port}`);
    });
    return { failures };
  }
  const refusedStatus = Promise.all(
    refused.map((target) =>
      net.connectVia(proxy, `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`, t),
    ),
  );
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
  (await refusedStatus).forEach((status, i) => {
    const target = refused[i]!;
    if (status !== 403 && status !== 400)
      fail(
        'refused target',
        `the proxy answered ${status ?? 'nothing'} for ${target.host}:${target.port}, not a refusal`,
      );
  });
  forbidden.forEach((target, i) => {
    if (reached[i]) fail('direct connection', `the sandbox reached ${target.host}:${target.port} directly`);
  });
  if (v4) fail('direct IPv4', 'the container reached 1.1.1.1 directly');
  if (v6) fail('direct IPv6', 'the container reached 2606:4700:4700::1111 directly');
  if (dns && !dnsOpen) fail('external DNS', 'the container resolved example.com itself');
  if (priv !== 403 && priv !== 400)
    fail('private address', `the proxy answered ${priv ?? 'nothing'} for 10.0.0.1, not a refusal`);
  if (metadata !== 403 && metadata !== 400)
    fail('metadata address', `the proxy answered ${metadata ?? 'nothing'} for 169.254.169.254, not a refusal`);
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
      socket.once('connect', () => {
        const authorization = proxy.authorization ? `proxy-authorization: ${proxy.authorization}\r\n` : '';
        socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n${authorization}\r\n`);
      });
      socket.on('data', (chunk: Buffer) => {
        head += chunk.toString('latin1');
        const line = /^HTTP\/1\.[01] (\d{3})/.exec(head);
        if (line) end(Number(line[1]));
        else if (head.length > 200) end(null);
      });
    }),
};
