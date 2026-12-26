import { type AddressInfo, type Server, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import { helloInContainer, screenshotInContainer } from '../src/client';
import { Frame, FrameReader, RUNNER_PROTOCOL_VERSION, UNKNOWN_REQUEST, encodeFrame } from '../src/protocol';
import { type Docker, createRunner } from '../src/docker-backend';

let server: Server | undefined;
afterEach(() => {
  server?.close();
  delete process.env.DEVAILOOP_VERSION;
});

const docker: Docker = {
  spawn() {
    throw new Error('nothing is started here');
  },
  async exec() {
    return { code: 1, stdout: '', stderr: 'unexpected' };
  },
};

async function listen(make: () => Server): Promise<string> {
  server = make();
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

/** A server that answers every request with `bytes` and keeps the connection open. */
const answering = (bytes: Buffer) => () =>
  createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', () => socket.write(bytes));
  });

describe('a malformed answer from the runner', () => {
  it('is an unreachable runner, not an uncaught error, when the reply is not JSON', async () => {
    const address = await listen(answering(encodeFrame(Frame.reply, 'not json {')));
    const result = await helloInContainer(address);
    expect(result).toMatchObject({ unreachable: true });
    expect((result as { reason: string }).reason).toContain('could not be read');
  });

  it('is an unreachable runner when a frame announces more than the limit', async () => {
    const header = Buffer.alloc(5);
    header.writeUInt8(Frame.reply, 0);
    header.writeUInt32BE(0xffffffff, 1);
    const address = await listen(answering(header));
    expect(await helloInContainer(address)).toMatchObject({ unreachable: true });
  });
});

describe('hello', () => {
  it('is answered with the protocol version and the image’s published version', async () => {
    process.env.DEVAILOOP_VERSION = '0.2.0';
    const address = await listen(() =>
      createRunner({
        docker,
        image: 'base',
        dataVolume: 'vol',
        log: () => {},
        exportBase: async () => ({ id: 'x', dir: '/', digest: 'sha256:x' }),
      }),
    );
    expect(await helloInContainer(address)).toEqual({
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerVersion: '0.2.0',
      updates: 'off',
      backend: 'docker',
      containerRuntimeMode: 'none',
      dockerHubMirror: false,
    });
  });

  it('says whether the runner has a Docker Hub mirror', async () => {
    const env = { ...process.env };
    process.env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE = 'dind:1';
    process.env.DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE = 'registry:2';
    try {
      const address = await listen(() => createRunner({ docker, image: 'base', dataVolume: 'vol', log: () => {} }));
      expect(await helloInContainer(address)).toMatchObject({
        containerRuntimeMode: 'rootless',
        dockerHubMirror: true,
      });
      delete process.env.DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE;
      expect(await helloInContainer(address)).toMatchObject({ dockerHubMirror: false });
    } finally {
      for (const name of ['DEVAILOOP_CONTAINER_RUNTIME_IMAGE', 'DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE'])
        if (env[name] === undefined) delete process.env[name];
        else process.env[name] = env[name];
    }
  });

  it('is told as dev when the image carries no version', async () => {
    delete process.env.DEVAILOOP_VERSION;
    const address = await listen(() =>
      createRunner({
        docker,
        image: 'base',
        dataVolume: 'vol',
        log: () => {},
        exportBase: async () => ({ id: 'x', dir: '/', digest: 'sha256:x' }),
      }),
    );
    expect(await helloInContainer(address)).toMatchObject({ runnerVersion: 'dev' });
  });

  it('is unsupported by a runner that predates it, which refuses any request it does not know', async () => {
    const address = await listen(() =>
      createServer((socket) => {
        socket.on('data', () =>
          socket.end(encodeFrame(Frame.error, JSON.stringify({ message: 'the runner does not do that' }))),
        );
      }),
    );
    expect(await helloInContainer(address)).toEqual({ unsupported: true });
  });

  it('is unsupported by a runner whose refusal names the request after the marker', async () => {
    const message = `${UNKNOWN_REQUEST}: "future-request" (the worker and the runner do not match; update the older of the two)`;
    const address = await listen(() =>
      createServer((socket) => {
        socket.on('data', () => socket.end(encodeFrame(Frame.error, JSON.stringify({ message }))));
      }),
    );
    expect(await helloInContainer(address)).toEqual({ unsupported: true });
    expect(await screenshotInContainer(address, [{ html: '<p>x</p>' }])).toMatchObject({ unsupported: true });
  });

  it('is what a runner answers to a request it does not know, naming it', async () => {
    const address = await listen(() =>
      createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'vol', log: () => {} }),
    );
    const [host, port] = address.split(':');
    const message = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host, port: Number(port) });
      const reader = new FrameReader((type, payload) => {
        if (type === Frame.error) resolve((JSON.parse(payload.toString('utf8')) as { message: string }).message);
      });
      socket.on('data', (chunk: Buffer) => reader.push(chunk));
      socket.on('error', reject);
      socket.write(encodeFrame(Frame.request, JSON.stringify({ kind: 'engine-command' })));
    });
    expect(message.startsWith(UNKNOWN_REQUEST)).toBe(true);
    expect(message).toContain('"engine-command"');
  });

  it('is unreachable when nothing listens', async () => {
    const address = await listen(() => createServer());
    server!.close();
    expect(await helloInContainer(address)).toMatchObject({ unreachable: true });
  });
});

describe('the limits on a connection to the runner', () => {
  const make = () => listen(() => createRunner({ docker, image: 'base', dataVolume: 'vol', log: () => {} }));
  const open = async (address: string) => {
    const [host, port] = address.split(':');
    const socket = connect({ host: host!, port: Number(port) });
    socket.on('error', () => {});
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    return socket;
  };
  const closed = (socket: ReturnType<typeof connect>) =>
    new Promise<void>((resolve) => socket.once('close', () => resolve()));

  it('drops a connection whose first frame claims more than a request may hold', async () => {
    const socket = await open(await make());
    const header = Buffer.alloc(5);
    header.writeUInt8(Frame.request, 0);
    header.writeUInt32BE(33 * 1024 * 1024, 1);
    socket.write(header);
    await closed(socket);
  });

  it('closes a connection that sends no request, and leaves one that has sent its request', async () => {
    const [host, port] = (
      await listen(() =>
        createRunner({ docker, image: 'base', dataVolume: 'vol', log: () => {}, requestFrameTimeoutMs: 100 }),
      )
    ).split(':');
    const silent = await open(`${host}:${port}`);
    await closed(silent);
    const talking = await open(`${host}:${port}`);
    const replies: Buffer[] = [];
    talking.on('data', (chunk: Buffer) => replies.push(chunk));
    talking.write(encodeFrame(Frame.request, JSON.stringify({ kind: 'hello' })));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(Buffer.concat(replies).length).toBeGreaterThan(0);
    talking.destroy();
  });

  it('reads a screenshot request of four 1 MiB variants whose JSON is larger than 4 MiB', async () => {
    const address = await make();
    const socket = await open(address);
    const replies: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => replies.push(chunk));
    const html = '\n'.repeat(1024 * 1024);
    socket.write(
      encodeFrame(Frame.request, JSON.stringify({ kind: 'screenshot', variants: [html, html, html, html] })),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(Buffer.concat(replies).length).toBeGreaterThan(0);
    socket.destroy();
  });

  it('refuses connections beyond its maximum', async () => {
    const address = await make();
    (server as Server).maxConnections = 1;
    const first = await open(address);
    const second = await open(address);
    await closed(second);
    expect(first.destroyed).toBe(false);
    first.destroy();
  });
});
