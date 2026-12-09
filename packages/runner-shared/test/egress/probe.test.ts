import { describe, expect, it } from 'vitest';
import { type ProbeNet, runProbe } from '../../src/egress/probe';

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
  it('treats no answer for a private address as refused', async () => {
    const result = await runProbe(proxy, model, {
      ...closed,
      connectVia: async (_p, t) => (t.startsWith('api') ? 200 : null),
    });
    expect(result.failures).toEqual([]);
  });
});
