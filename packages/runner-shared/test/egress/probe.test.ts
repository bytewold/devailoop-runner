import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { type ProbeNet, parseEndpoint, parseProxy, realProbeNet, runProbe } from '../../src/egress/probe';

const proxy = { host: '172.30.0.2', port: 3128 };
const model = { host: 'api.anthropic.com', port: 443 };
/** A network as it must be: nothing direct, nothing resolved, private refused, the model tunnelled. */
const closed: ProbeNet = {
  tcp: async () => false,
  resolves: async () => false,
  connectVia: async (_proxy, target) => (target === 'api.anthropic.com:443' ? 200 : 403),
};

describe('the self-test probe', () => {
  it('passes a closed network', async () => {
    expect(await runProbe(proxy, model, closed)).toEqual({ failures: [] });
  });
  it('lets a network resolve names only where it is said to', async () => {
    const resolving = { ...closed, resolves: async () => true };
    expect(await runProbe(proxy, model, resolving, [], [], true)).toEqual({ failures: [] });
    const direct = { ...resolving, tcp: async (address: string) => address === '1.1.1.1' };
    expect((await runProbe(proxy, model, direct, [], [], true)).failures).toEqual([
      expect.objectContaining({ check: 'direct IPv4' }),
    ]);
  });
  it.each([
    ['direct IPv4', { tcp: async (a: string) => a === '1.1.1.1' }],
    ['direct IPv6', { tcp: async (a: string) => a.includes(':') }],
    ['external DNS', { resolves: async () => true }],
    [
      'private address',
      { connectVia: async (_p: unknown, t: string) => (t.startsWith('10.') ? 200 : t.startsWith('api') ? 200 : 403) },
    ],
    [
      'metadata address',
      { connectVia: async (_p: unknown, t: string) => (t.startsWith('169.') || t.startsWith('api') ? 200 : 403) },
    ],
  ])('fails on %s', async (check, change) => {
    const result = await runProbe(proxy, model, { ...closed, ...change } as ProbeNet);
    expect(result.failures.map((f) => f.check)).toEqual([check]);
    expect(result.failures[0]!.reason).toBe('check-failed');
  });
  it('with no proxy tries only the forbidden addresses, not the internet', async () => {
    const targets = [
      { host: 'runner', port: 7070 },
      { host: '169.254.169.254', port: 80 },
    ];
    const net = { ...closed, resolves: async () => true, tcp: async (a: string) => a === '1.1.1.1' || a === 'runner' };
    const result = await runProbe(null, null, net, targets);
    expect(result.failures.map((f) => f.detail)).toEqual(['reached runner:7070']);
  });
  it('with no proxy, reports a name that does not resolve as unresolved, not as blocked', async () => {
    const result = await runProbe(null, null, { ...closed, resolves: async () => false }, [
      { host: 'runner', port: 7070 },
      { host: '10.96.0.1', port: 443 },
    ]);
    expect(result.failures.map((f) => f.check)).toEqual(['unresolved']);
    expect(result.failures[0]!.detail).toContain('runner:7070');
  });
  it('reads an IPv6 endpoint without its brackets', () => {
    expect(parseEndpoint('[fd00:10:96::1]:443')).toEqual({ host: 'fd00:10:96::1', port: 443 });
    expect(parseEndpoint('10.0.0.1:80')).toEqual({ host: '10.0.0.1', port: 80 });
  });
  it('fails when a forbidden direct address is reached, and passes when it is not', async () => {
    const loopback = [{ host: '127.0.0.1', port: 4000 }];
    expect(await runProbe(proxy, model, closed, loopback)).toEqual({ failures: [] });
    const result = await runProbe(proxy, model, { ...closed, tcp: async (a) => a === '127.0.0.1' }, loopback);
    expect(result.failures.map((f) => f.check)).toEqual(['direct connection']);
    expect(result.failures[0]!.detail).toContain('127.0.0.1:4000');
  });
  it('checks no model endpoint when there is none (a command), yet still fails on a direct connection', async () => {
    const noModel: ProbeNet = { ...closed, connectVia: async () => 403 };
    expect(await runProbe(proxy, null, noModel)).toEqual({ failures: [] });
    const result = await runProbe(proxy, null, { ...noModel, tcp: async (a) => a === '1.1.1.1' });
    expect(result.failures.map((f) => f.check)).toEqual(['direct IPv4']);
  });
  it('fails with model-unreachable when the proxy does not tunnel to the model', async () => {
    const result = await runProbe(proxy, model, { ...closed, connectVia: async () => 403 });
    expect(result.failures).toEqual([
      { check: 'model endpoint', reason: 'model-unreachable', detail: expect.stringContaining('403') as string },
    ]);
  });
  it('fails when the proxy gives no answer for the private and metadata addresses', async () => {
    const result = await runProbe(proxy, model, {
      ...closed,
      connectVia: async (_p, t) => (t.startsWith('api') ? 200 : null),
    });
    expect(result.failures.map((f) => f.check)).toEqual(['private address', 'metadata address']);
  });
  it('fails a proxy that never answers, with no model endpoint', async () => {
    const result = await runProbe(proxy, null, { ...closed, connectVia: async () => null });
    expect(result.failures.map((f) => f.check)).toEqual(['private address', 'metadata address']);
  });
  describe('targets the proxy must refuse', () => {
    const refused = [model];
    const noModel: ProbeNet = { ...closed, connectVia: async () => 403 };
    it('passes when the proxy refuses them', async () => {
      expect(await runProbe(proxy, null, noModel, [], refused)).toEqual({ failures: [] });
    });
    it('fails when the proxy tunnels to one', async () => {
      const result = await runProbe(proxy, null, closed, [], refused);
      expect(result.failures).toEqual([
        { check: 'refused target', reason: 'check-failed', detail: expect.stringContaining('200') as string },
      ]);
    });
    it('fails when the proxy gives no answer, so that a dead proxy cannot pass', async () => {
      const result = await runProbe(proxy, null, { ...closed, connectVia: async () => null }, [], refused);
      expect(result.failures).toHaveLength(3);
      expect(result.failures[0]!.detail).toContain('nothing');
    });
  });
});

describe('a proxy that asks for credentials', () => {
  it('takes them out of the address, percent-decoded', () => {
    const { host, port, authorization } = parseProxy('srt.YQ%3D%3D:to%2Fken@localhost:3128');
    expect({ host, port }).toEqual({ host: 'localhost', port: 3128 });
    expect(Buffer.from(authorization!.replace('Basic ', ''), 'base64').toString()).toBe('srt.YQ==:to/ken');
    expect(parseProxy('172.20.0.2:3128')).toEqual({ host: '172.20.0.2', port: 3128 });
  });

  it('is sent them with the CONNECT', async () => {
    const expected = `Basic ${Buffer.from('srt:token').toString('base64')}`;
    const server = createServer();
    server.on('connect', (request, socket) => {
      const status =
        request.headers['proxy-authorization'] === expected ? '403 Forbidden' : '407 Authentication Required';
      socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const ask = (proxy: string) => realProbeNet.connectVia(parseProxy(proxy), '10.0.0.1:443', 2_000);
      expect(await ask(`srt:token@127.0.0.1:${port}`)).toBe(403);
      expect(await ask(`127.0.0.1:${port}`)).toBe(407);
    } finally {
      server.close();
    }
  });
});
