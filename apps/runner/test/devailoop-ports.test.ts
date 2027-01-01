import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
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

  // Needs no unix socket: the mux's one call to the forwarder is replaced, which also makes the order of events certain
  // (DAIL-3548). `answer` closes at once with far more than a paused client's kernel holds; `take` is slow to take what is sent,
  // and says on stdout how much it had when it was closed.
  const STAND_INS = {
    answer: `
      const socket = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
      socket.once('end', () => socket.end());
      socket.once('close', () => process.stdout.write('closed\\n'));
      queueMicrotask(() => { socket.emit('connect'); socket.push(Buffer.alloc(${32 * 1024 * 1024}, 1)); socket.push(null); });`,
    take: `
      let got = -7; // The forward's header.
      const socket = new Duplex({
        read() {},
        write: (chunk, _encoding, done) => void setTimeout(() => { got += chunk.length; done(); }, 20),
        // As the forwarder does once the service has closed.
        final(done) { this.push(null); done(); },
      });
      socket.once('close', () => process.stdout.write(got + '\\n'));
      queueMicrotask(() => socket.emit('connect'));`,
    // Answers once it has been told that the request is whole.
    atEnd: `
      let asked = '';
      const socket = new Duplex({
        read() {},
        write: (chunk, _encoding, done) => { asked += chunk; done(); },
        final(done) {
          done();
          setTimeout(() => { this.push('got ' + asked.slice(7)); this.push(null); }, 50);
        },
      });
      queueMicrotask(() => socket.emit('connect'));`,
    // Finishes its own side at once, and says what it is sent after that.
    early: `
      let asked = '';
      const socket = new Duplex({
        read() {},
        write: (chunk, _encoding, done) => { asked += chunk; done(); },
        final(done) { process.stdout.write(asked.slice(7) + '\\n'); done(); },
      });
      queueMicrotask(() => { socket.emit('connect'); socket.push('hello'); socket.push(null); });`,
  };

  /** The mux on one free port, with `net.connect` returning the stand-in; `said` is the first line the stand-in writes. */
  async function muxWith(
    standIn: keyof typeof STAND_INS,
    settings: { env?: NodeJS.ProcessEnv; halfOpen?: boolean } = {},
  ) {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), 'mux-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const preload = join(dir, 'preload.mjs');
    writeFileSync(
      preload,
      `import net from 'node:net';
      import { Duplex } from 'node:stream';
      const connect = net.connect;
      net.connect = (...args) => {
        if (!args[0]?.path) return connect(...args);${STAND_INS[standIn]}
        return socket;
      };`,
    );
    const env = {
      ...process.env,
      DEVAILOOP_RUNTIME_PORTS: `${port}-${port}`,
      DEVAILOOP_PORTS_SOCKET: '/no/such.sock',
      ...settings.env,
    };
    const child = spawn(process.execPath, ['--import', preload, MUX], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const said = new Promise<string>((resolveSaid) =>
      child.stdout!.once('data', (chunk) => resolveSaid(String(chunk).trim())),
    );
    // The probe would be a connection of its own: wait for the listener by the connection the test uses.
    const client = () =>
      new Promise<Socket>((resolveClient) => {
        const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: settings.halfOpen ?? false });
        socket.once('error', () => setTimeout(() => void client().then(resolveClient), 50));
        socket.once('connect', () => {
          socket.removeAllListeners('error');
          socket.on('error', () => undefined);
          cleanups.push(() => socket.destroy());
          resolveClient(socket);
        });
      });
    return { client: await client(), said };
  }

  it('gives a slow reader the whole of an answer whose connection has closed', async () => {
    const { client, said } = await muxWith('answer');
    client.pause();
    expect(await said).toBe('closed');
    let got = 0;
    client.on('data', (chunk) => (got += chunk.length));
    const closedNow = new Promise((resolveClose) => client.on('close', resolveClose));
    client.resume();
    await closedNow;
    expect(got).toBe(32 * 1024 * 1024);
  }, 15_000);

  it('gives a slow reader that goes on sending the whole of an answer whose connection has closed', async () => {
    const { client, said } = await muxWith('answer');
    client.pause();
    expect(await said).toBe('closed');
    let got = 0;
    let failed: string | undefined;
    let next = 1024 * 1024;
    client.on('error', (error) => (failed = error.message));
    client.on('data', (chunk) => {
      got += chunk.length;
      if (got < next) return;
      next += 1024 * 1024;
      client.pause();
      // As HTTP/2 does for what it has read.
      client.write('window update');
      setTimeout(() => client.resume(), 10);
    });
    const closedNow = new Promise((resolveClose) => client.on('close', resolveClose));
    client.resume();
    await closedNow;
    expect({ got, failed }).toEqual({ got: 32 * 1024 * 1024, failed: undefined });
  }, 30_000);

  it('ends the connection of a program that never closes it, some time after the answer', async () => {
    const { client } = await muxWith('answer', { env: { DEVAILOOP_PORTS_LINGER_MS: '200' }, halfOpen: true });
    const answered = new Promise((resolveEnd) => client.once('end', resolveEnd));
    client.resume();
    await answered;
    const closedNow = new Promise((resolveClose) => client.on('close', resolveClose));
    const sending = setInterval(() => client.write('x'), 20);
    cleanups.push(() => clearInterval(sending));
    await closedNow;
  }, 15_000);

  it('passes on the whole of what a client sent before it closed', async () => {
    const { client, said } = await muxWith('take');
    client.end(Buffer.alloc(2 * 1024 * 1024, 1));
    expect(await said).toBe(String(2 * 1024 * 1024));
  }, 15_000);

  /** Everything up to the mux's end of the connection. */
  const readToEnd = (client: Socket) =>
    new Promise<string>((resolveRead) => {
      let text = '';
      client.on('data', (chunk) => (text += chunk.toString()));
      client.on('end', () => resolveRead(text));
    });

  it('gives a program that half-closes after its request the answer, and then ends the connection', async () => {
    const { client } = await muxWith('atEnd', { halfOpen: true });
    const closedNow = new Promise((resolveClose) => client.on('close', resolveClose));
    client.end('request');
    expect(await readToEnd(client)).toBe('got request');
    await closedNow;
  }, 15_000);

  it('carries what a program sends after the other side has half-closed', async () => {
    const { client, said } = await muxWith('early', { halfOpen: true });
    expect(await readToEnd(client)).toBe('hello');
    client.end('and then');
    expect(await said).toBe('and then');
  }, 15_000);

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
