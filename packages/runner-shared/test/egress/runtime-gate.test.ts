import { type Server, type Socket, connect, createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeBridge, createRuntimeGate, isGateToken } from '../../src/egress/runtime-gate';

const TOKEN = 'a'.repeat(32) + 'b'.repeat(32);
const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
});

const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
};

/** Stands in for the Docker API: answers each connection with `api:` and what it was sent, once its sender has finished (half-close). */
const api = () =>
  listen(
    createServer({ allowHalfOpen: true }, (socket) => {
      let got = '';
      socket.on('data', (chunk) => (got += chunk.toString()));
      socket.on('end', () => socket.end(`api:${got}`));
      socket.on('error', () => {});
    }),
  );

const talk = (port: number, send: string, finish = true): Promise<string> =>
  new Promise((resolve) => {
    let got = '';
    const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    sockets.push(socket);
    socket.on('data', (chunk) => (got += chunk.toString()));
    socket.on('end', () => socket.end());
    socket.on('close', () => resolve(got));
    socket.on('error', () => {});
    socket.on('connect', () => (finish ? socket.end(send) : socket.write(send)));
  });

describe('the runtime gate', () => {
  it('pipes a connection that starts with the token to the API, and keeps a half-close working', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${TOKEN}\nGET /version`)).toBe('api:GET /version');
  });

  it('closes a wrong token without a word and without reaching the API', async () => {
    const reached = vi.fn();
    const target = {
      host: '127.0.0.1',
      port: await listen(createServer((socket) => (reached(), socket.destroy()))),
    };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${'c'.repeat(64)}\nGET /version`)).toBe('');
    expect(await talk(gate, `${TOKEN}XGET`)).toBe('');
    expect(await talk(gate, 'GET /version HTTP/1.1\r\nHost: x\r\n\r\nGET /version HTTP/1.1\r\n\r\n')).toBe('');
    expect(reached).not.toHaveBeenCalled();
  });

  it('closes a connection that does not send its token in time', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target, deadlineMs: 50 }));
    expect(await talk(gate, TOKEN.slice(0, 10), false)).toBe('');
  });
});

describe('the runtime bridge', () => {
  it('sends the token first, so that a client of the bridge needs no key', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    const bridge = await listen(createRuntimeBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    expect(await talk(bridge, 'GET /info')).toBe('api:GET /info');
  });

  it('is refused by a gate that has another token', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: 'd'.repeat(64), target }));
    const bridge = await listen(createRuntimeBridge({ target: { host: '127.0.0.1', port: gate }, token: TOKEN }));
    expect(await talk(bridge, 'GET /info')).toBe('');
  });
});

describe('isGateToken', () => {
  it('accepts 64 lower-case hex characters only', () => {
    expect(isGateToken(TOKEN)).toBe(true);
    expect(isGateToken(TOKEN.slice(1))).toBe(false);
    expect(isGateToken(`${TOKEN.slice(1)}G`)).toBe(false);
    expect(isGateToken(`${TOKEN}\n`)).toBe(false);
  });
});

describe('a half-close after the token', () => {
  it('is passed on and the answer still comes back', async () => {
    const target = { host: '127.0.0.1', port: await api() };
    const gate = await listen(createRuntimeGate({ token: TOKEN, target }));
    expect(await talk(gate, `${TOKEN}\n`)).toBe('api:');
  });
});
