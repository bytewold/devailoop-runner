import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPortForwarder } from '@devailoop/runner-shared';

const MUX = resolve(__dirname, '../agent-base/devailoop-ports');
const HOOK = resolve(__dirname, '../agent-base/devailoop-ports.sh');

const cleanups: Array<() => void> = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A port free on 127.0.0.1 and on 127.0.0.2, so that the mux can take it on one and the "sidecar" on the other. */
const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address() as { port: number };
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
};

/** An echo server as the "sidecar" at 127.0.0.2:port, and a real forwarder in front of it on a unix socket. */
async function setup() {
  const port = await freePort();
  const echo = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.pipe(socket);
  });
  cleanups.push(() => echo.close());
  await new Promise<void>((resolveListen) => echo.listen(port, '127.0.0.2', resolveListen));
  const dir = mkdtempSync(join(tmpdir(), 'devailoop-ports-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, 'ports.sock');
  const forwarder = createPortForwarder({ target: '127.0.0.2', range: { first: port, last: port } });
  await new Promise<void>((resolveListen) => forwarder.listen(socket, resolveListen));
  cleanups.push(() => forwarder.close());
  return { port, socket };
}

const waitListening = (port: number) =>
  new Promise<void>((resolveWait) => {
    const poll = () => {
      const probe = connect(port, '127.0.0.1');
      probe.on('connect', () => {
        probe.destroy();
        resolveWait();
      });
      probe.on('error', () => setTimeout(poll, 50));
    };
    poll();
  });

const roundTrip = (port: number, text: string) =>
  new Promise<string>((resolveRound) => {
    const client = connect(port, '127.0.0.1');
    let got = '';
    client.on('error', () => resolveRound(got));
    client.on('data', (chunk) => {
      got += chunk.toString();
      if (got.length >= text.length) {
        client.destroy();
        resolveRound(got);
      }
    });
    client.on('close', () => resolveRound(got));
    client.write(text);
  });

// Some sandboxes (an Agent's own) refuse a unix listen; the forwarder's rules are tested on TCP in packages/runner-shared either way,
// and these tests need the real socket, which CI has.
const canListenUnix = await new Promise<boolean>((resolveProbe) => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  const probe = createServer();
  probe.on('error', () => {
    rmSync(dir, { recursive: true, force: true });
    resolveProbe(false);
  });
  probe.listen(join(dir, 'p.sock'), () => {
    probe.close();
    rmSync(dir, { recursive: true, force: true });
    resolveProbe(true);
  });
});

describe('devailoop-ports', () => {
  it('rejects a range that is not five digits to five digits', () => {
    const run = spawnSync(process.execPath, [MUX], { env: { ...process.env, DEVAILOOP_RUNTIME_PORTS: '40000' } });
    expect(run.status).toBe(2);
  });

  it.skipIf(!canListenUnix)(
    'carries a connection through the real forwarder to the target, and a second copy exits quietly',
    async () => {
      const { port, socket } = await setup();
      const env = { ...process.env, DEVAILOOP_RUNTIME_PORTS: `${port}-${port}`, DEVAILOOP_PORTS_SOCKET: socket };
      children.push(spawn(process.execPath, [MUX], { env, stdio: 'ignore' }));
      await waitListening(port);
      expect(await roundTrip(port, 'hello')).toBe('hello');
      expect(spawnSync(process.execPath, [MUX], { env }).status).toBe(0);
    },
  );

  it.skipIf(!canListenUnix)(
    'carries only the range it was given: a port outside the forwarder range is closed with nothing back',
    async () => {
      const { port, socket } = await setup();
      // The mux's range is one port, and the forwarder's another: the forwarder refuses the header.
      const other = await freePort();
      const env = { ...process.env, DEVAILOOP_RUNTIME_PORTS: `${other}-${other}`, DEVAILOOP_PORTS_SOCKET: socket };
      children.push(spawn(process.execPath, [MUX], { env, stdio: 'ignore' }));
      await waitListening(other);
      expect(other).not.toBe(port);
      expect(await roundTrip(other, 'hello')).toBe('');
    },
  );
});

describe('devailoop-ports.sh', () => {
  const run = (env: Record<string, string>, extra = '') =>
    spawnSync('bash', ['-c', `. ${HOOK}; ${extra}`], {
      env: { PATH: process.env.PATH ?? '', ...env },
      encoding: 'utf8',
    });

  it.skipIf(!canListenUnix)(
    'does nothing when the forward is not on, the socket is missing or the shell has a route',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'hook-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const marker = join(dir, 'ran');
      const fake = join(dir, 'mux');
      writeFileSync(fake, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
      const routes = join(dir, 'route');
      writeFileSync(routes, 'Iface\tDestination\neth0\t00000000\n');
      const socket = join(dir, 's.sock');
      const server = createServer();
      cleanups.push(() => server.close());
      server.listen(socket);
      const base = { DEVAILOOP_PORTS_BIN: fake, DEVAILOOP_PORTS_SOCKET: socket, DEVAILOOP_PORTS_ROUTE_FILE: routes };
      for (const env of [
        { ...base },
        { ...base, DEVAILOOP_RUNTIME_PORTS: '40000-40099', DEVAILOOP_PORTS_SOCKET: join(dir, 'missing.sock') },
        { ...base, DEVAILOOP_RUNTIME_PORTS: '40000-40099' },
      ]) {
        const result = run(env);
        expect(result.status).toBe(0);
        expect(result.stdout + result.stderr).toBe('');
      }
      expect(spawnSync('test', ['-e', marker]).status).not.toBe(0);
    },
  );

  it.skipIf(!canListenUnix)('says so, once, when the listener is not up in time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fake = join(dir, 'mux');
    writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const routes = join(dir, 'route');
    writeFileSync(routes, 'Iface\tDestination\n');
    const socket = join(dir, 's.sock');
    const server = createServer();
    cleanups.push(() => server.close());
    await new Promise<void>((resolveListen) => server.listen(socket, resolveListen));
    const result = run({
      DEVAILOOP_PORTS_BIN: fake,
      DEVAILOOP_PORTS_SOCKET: socket,
      DEVAILOOP_PORTS_ROUTE_FILE: routes,
      DEVAILOOP_RUNTIME_PORTS: '40000-40099',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/^devailoop-ports: the port forward did not start in time.*\n$/);
  });

  it.skipIf(!canListenUnix)('does not try again, wait or print in a nested bash after a failed attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fake = join(dir, 'mux');
    writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const routes = join(dir, 'route');
    writeFileSync(routes, 'Iface\tDestination\n');
    const socket = join(dir, 's.sock');
    const server = createServer();
    cleanups.push(() => server.close());
    await new Promise<void>((resolveListen) => server.listen(socket, resolveListen));
    const env = {
      DEVAILOOP_PORTS_BIN: fake,
      DEVAILOOP_PORTS_SOCKET: socket,
      DEVAILOOP_PORTS_ROUTE_FILE: routes,
      DEVAILOOP_RUNTIME_PORTS: '40000-40099',
    };
    const first = run(env, `bash -c '. ${HOOK}; echo nested'`);
    expect(first.stdout).toBe('nested\n');
    // One line, from the outer shell; the nested one stays quiet.
    expect(first.stderr.trim().split('\n')).toHaveLength(1);
    const started = Date.now();
    const nested = spawnSync('bash', ['-c', `. ${HOOK}; echo nested`], {
      env: { PATH: process.env.PATH ?? '', ...env, DEVAILOOP_PORTS_TRIED: '1' },
      encoding: 'utf8',
    });
    expect(nested.stderr).toBe('');
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
