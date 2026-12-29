import { KubeConfig } from '@kubernetes/client-node';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { apiFailure, createKubeApi } from '../src/kubernetes/api';

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

/** A stand-in for the API server, which answers each request for a pod's log with `answer`; returns the client's API for it. */
async function apiWith(
  answer: (url: string, response: Parameters<Parameters<typeof createServer>[1] & object>[1]) => void,
) {
  server = createServer((request, response) => answer(request.url ?? '', response));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const config = new KubeConfig();
  config.loadFromOptions({
    clusters: [
      { name: 'c', server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true },
    ],
    users: [{ name: 'u' }],
    contexts: [{ name: 'x', cluster: 'c', user: 'u' }],
    currentContext: 'x',
  });
  return createKubeApi('devailoop', config);
}

function collector() {
  const chunks: string[] = [];
  let ended = false;
  const out = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
    final(done) {
      ended = true;
      done();
    },
  });
  return { out, text: () => chunks.join(''), ended: () => ended };
}

describe('following a pod log', () => {
  it('settles when the stream ends, leaves the sink open, and can follow again into the same sink', async () => {
    const urls: string[] = [];
    const api = await apiWith((url, response) => {
      urls.push(url);
      response.writeHead(200);
      response.end(`line ${urls.length}\n`);
    });
    const sink = collector();
    await api.logs('pod-1', sink.out);
    await api.logs('pod-1', sink.out);
    expect(sink.text()).toBe('line 1\nline 2\n');
    expect(sink.ended()).toBe(false);
    expect(urls[0]).toContain('/api/v1/namespaces/devailoop/pods/pod-1/log');
    expect(urls[0]).toContain('follow=true');
    expect(urls[0]).toContain('container=agent');
  });

  it('rejects when the connection drops, without an unhandled error', async () => {
    const unhandled: unknown[] = [];
    const record = (error: unknown) => unhandled.push(error);
    process.on('uncaughtException', record);
    process.on('unhandledRejection', record);
    try {
      const api = await apiWith((_url, response) => {
        response.writeHead(200);
        response.write('first\n');
        setTimeout(() => response.socket?.destroy(), 20);
      });
      const sink = collector();
      await expect(api.logs('pod-1', sink.out)).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sink.text()).toBe('first\n');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('uncaughtException', record);
      process.off('unhandledRejection', record);
    }
  });

  it('rejects when the API server refuses', async () => {
    const api = await apiWith((_url, response) => {
      response.writeHead(404);
      response.end('{}');
    });
    await expect(api.logs('gone', collector().out)).rejects.toThrow(/HTTP 404/);
  });
});

describe('a dry-run create of a pod', () => {
  const pod = { metadata: { name: 'p' }, spec: { containers: [] } };

  it('asks for dryRun=All and says it was accepted', async () => {
    const urls: string[] = [];
    const api = await apiWith((url, response) => {
      urls.push(url);
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end('{}');
    });
    expect(await api.dryRunCreatePod(pod)).toEqual({ accepted: true });
    expect(urls[0]).toContain('/api/v1/namespaces/devailoop/pods');
    expect(urls[0]).toContain('dryRun=All');
  });

  it.each([403, 422])('returns the message of a Status refused with %i', async (code) => {
    const api = await apiWith((_url, response) => {
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ kind: 'Status', code, message: "ValidatingAdmissionPolicy 'p' denied request: no" }),
      );
    });
    expect(await api.dryRunCreatePod(pod)).toEqual({
      accepted: false,
      message: "ValidatingAdmissionPolicy 'p' denied request: no",
    });
  });

  it('rethrows any other failure', async () => {
    const api = await apiWith((_url, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
    await expect(api.dryRunCreatePod(pod)).rejects.toThrow();
  });
});

describe('the status of a pod', () => {
  const pod = (message?: string) => ({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'p' },
    status: {
      initContainerStatuses: [
        {
          name: 'protected-paths',
          restartCount: 0,
          image: 'i',
          imageID: 'i',
          ready: false,
          state: { terminated: { exitCode: 1, ...(message === undefined ? {} : { message }) } },
        },
      ],
    },
  });
  const statusWith = async (body: object) => {
    const api = await apiWith((_url, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
    return api.podStatus('p');
  };

  it("carries an init container's termination message, which is how a refused protected path reaches the Run's note", async () => {
    const status = await statusWith(pod('`.vscode` in the working copy is a symbolic link (to `../x`)\n'));
    expect(status?.init).toEqual([
      {
        name: 'protected-paths',
        restarts: 0,
        terminated: { exitCode: 1, message: '`.vscode` in the working copy is a symbolic link (to `../x`)\n' },
      },
    ]);
  });

  it('leaves out an empty message, so that the backend keeps its "failed (exit N)"', async () => {
    for (const body of [pod(''), pod()]) {
      const status = await statusWith(body);
      expect(status?.init?.[0]?.terminated).toEqual({ exitCode: 1 });
    }
  });
});

describe('why a call to the API failed', () => {
  it('says what kept it from being reached, in one line', () => {
    const error = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.96.0.1:443') });
    expect(apiFailure(error)).toBe('fetch failed: connect ECONNREFUSED 10.96.0.1:443');
    expect(apiFailure({ code: 500, body: 'etcd is down\nTry later' })).toBe(
      'the Kubernetes API answered 500: etcd is down Try later',
    );
  });
});
