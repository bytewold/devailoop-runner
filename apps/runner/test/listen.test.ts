import { createServer, connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { listenAddress, listenOn } from '../src/listen';

const once = (address: string, port: number) =>
  new Promise<'connected' | 'refused'>((resolve) => {
    const socket = connect({ host: address, port }, () => {
      socket.destroy();
      resolve('connected');
    });
    socket.on('error', () => resolve('refused'));
  });

describe('the address the runner’s API listens on', () => {
  it('is every interface when nothing is set', async () => {
    expect(await listenAddress(undefined)).toEqual({ address: undefined });
    expect(await listenAddress('  ')).toEqual({ address: undefined });
  });

  it('is an IP address as given, or the one address of a name', async () => {
    expect(await listenAddress('10.231.1.2')).toEqual({ address: '10.231.1.2' });
    expect(await listenAddress('runner-api', async () => ['10.231.1.2', '10.231.1.2'])).toEqual({
      address: '10.231.1.2',
    });
  });

  it('refuses, naming the variable and why, a name with no address, with several, or that does not resolve', async () => {
    expect(await listenAddress('runner-api', async () => [])).toEqual({
      problem: 'DEVAILOOP_RUNNER_LISTEN is "runner-api". It did not resolve to an address.',
    });
    expect(await listenAddress('runner-api', async () => ['10.0.0.2', '10.0.1.2'])).toEqual({
      problem: 'DEVAILOOP_RUNNER_LISTEN is "runner-api". It resolved to 2 addresses (10.0.0.2, 10.0.1.2), not one.',
    });
    const failed = await listenAddress('runner-api', async () => {
      throw new Error('ENOTFOUND');
    });
    expect(failed).toEqual({ problem: 'DEVAILOOP_RUNNER_LISTEN is "runner-api". It did not resolve: ENOTFOUND.' });
    expect(await listenAddress('a b')).toHaveProperty('problem');
  });
});

describe('listening on the configured address', () => {
  it('accepts a connection to that address and refuses one to another local address', async () => {
    const server = createServer((socket) => socket.end());
    const failed = await listenOn(server, 0, '127.0.0.1', () => {});
    expect(failed).toBeNull();
    try {
      const port = (server.address() as { port: number }).port;
      expect(await once('127.0.0.1', port)).toBe('connected');
      expect(await once('127.0.0.2', port)).toBe('refused');
    } finally {
      server.close();
    }
  });

  it('says why it cannot listen, and does not fall back to every interface', async () => {
    const server = createServer();
    const failed = await listenOn(server, 0, '192.0.2.1', () => {});
    expect(failed?.problem).toContain('cannot listen on 192.0.2.1:0');
    expect(server.listening).toBe(false);
  });
});
