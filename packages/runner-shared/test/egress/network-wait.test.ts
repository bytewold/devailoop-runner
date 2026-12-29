import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { waitForClosedNetwork } from '../../src/egress/network-wait';
import { realProbeNet } from '../../src/egress/probe';

const api = { host: '10.96.0.1', port: 443 };
const metadata = { host: '169.254.169.254', port: 80 };

/** A network where each attempt at the API connects or not as `answers` says, the last answer going on. */
function network(answers: boolean[]) {
  const tried: string[] = [];
  let at = 0;
  return {
    tried,
    net: {
      tcp: async (host: string) => {
        tried.push(host);
        if (host !== api.host) return false;
        return answers[Math.min(at++, answers.length - 1)]!;
      },
    },
  };
}

describe('the wait for a pod’s NetworkPolicy', () => {
  it('goes on only once the plugin has closed the network', async () => {
    const { net, tried } = network([true, true, true, false]);
    expect(await waitForClosedNetwork([api, metadata], net, { pauseMs: 1 })).toEqual([]);
    // Three rounds still open, then two in a row that connected nowhere.
    expect(tried.filter((host) => host === api.host)).toHaveLength(5);
    expect(tried.filter((host) => host === metadata.host)).toHaveLength(5);
  });

  it('does not take a single lost connection for a closed network', async () => {
    const { net, tried } = network([false, true, false]);
    expect(await waitForClosedNetwork([api], net, { pauseMs: 1 })).toEqual([]);
    expect(tried).toHaveLength(4);
  });

  it('gives up at its time limit, naming what it still reached', async () => {
    const { net } = network([true]);
    expect(await waitForClosedNetwork([api, metadata], net, { limitMs: 20, pauseMs: 1 })).toEqual([api]);
  });

  it('sees a server that answers as open, and a port that refuses as closed', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const target = { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
    expect(await waitForClosedNetwork([target], realProbeNet, { limitMs: 20, pauseMs: 1 })).toEqual([target]);
    await new Promise((resolve) => server.close(resolve));
    expect(await waitForClosedNetwork([target], realProbeNet, { pauseMs: 1 })).toEqual([]);
  });
});
