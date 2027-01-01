import { spawn } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunEvents, RunningContainer, SessionSpec } from '../src/backend';
import { realDocker } from '../src/docker-backend';
import { profileOf } from '../src/engines';
import { createPageReadingRunner, removeLeftoverEgressNetworks } from '../src/page-reading';

// Page-reading chats reach only listed public sites, in real Docker (parity checklist item 10 of docs/agent-security-internals.md).
// The real flow runs (internal network, proxy container, the way out, the self-test); only the session container is a stand-in
// that runs a script instead of Claude Code, in the runner's own image, on the network the session would be on.
//   DEVAILOOP_EGRESS_DOCKER=1 DEVAILOOP_PARITY_RUNNER_IMAGE=<runner image> pnpm --filter @devailoop/runner exec vitest run test/egress-docker
// The runner image is built by CI's parity job; with DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const image = process.env.DEVAILOOP_PARITY_RUNNER_IMAGE;
const enabled = process.env.DEVAILOOP_EGRESS_DOCKER === '1' && !!image;
const owner = `egress-test-${process.pid}`;

/** Run in the session's place: tries each way out and prints what happened as JSON. */
const SCRIPT = `
const net = require('node:net');
const dns = require('node:dns').promises;
const proxy = process.env.HTTPS_PROXY.replace('http://', '').split(':');
const via = (target) => new Promise((resolve) => {
  const s = net.connect({ host: proxy[0], port: Number(proxy[1]) });
  let head = '';
  s.setTimeout(8000, () => { s.destroy(); resolve('timeout'); });
  s.on('error', () => resolve('error'));
  s.on('connect', () => s.write('CONNECT ' + target + ' HTTP/1.1\\r\\nhost: ' + target + '\\r\\n\\r\\n'));
  s.on('data', (d) => { head += d; const m = /^HTTP\\/1\\.. (\\d+)/.exec(head); if (m) { s.destroy(); resolve(m[1]); } });
});
const direct = (host) => new Promise((resolve) => {
  const s = net.connect({ host, port: 443 });
  s.setTimeout(4000, () => { s.destroy(); resolve(false); });
  s.on('connect', () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
(async () => {
  const out = {
    listed: await via('example.com:443'),
    subdomainOfListed: await via('www.example.com:443'),
    unlisted: await via('example.org:443'),
    otherPort: await via('example.com:8443'),
    ipLiteral: await via('93.184.216.34:443'),
    metadata: await via('169.254.169.254:80'),
    privateIp: await via('10.0.0.1:443'),
    // Listed names that the proxy's own resolver answers with private addresses.
    privateNameLocalhost: await via('localhost:443'),
    privateNameHost: await via('host.docker.internal:443'),
    directV4: await direct('1.1.1.1'),
    directV6: await direct('2606:4700:4700::1111'),
    dns: await dns.lookup('example.com').then(() => true, () => false),
  };
  console.log(JSON.stringify(out));
})();
`;

describe.skipIf(!enabled)('page reading in real Docker', () => {
  afterAll(async () => {
    await removeLeftoverEgressNetworks(realDocker, owner);
  });

  it('passes its self-test, and its session reaches only the listed public site', async () => {
    let stdout = '';
    let stderr = '';
    let counter = 0;
    const run = createPageReadingRunner({
      docker: realDocker,
      log: (line) => process.stdout.write(`${line}\n`),
      owner,
      instance: () => undefined,
      proxyImage: async () => image!,
      limit: 2,
      name: (kind) => `devailoop-egress-test-${process.pid}-${kind}-${++counter}`,
      startSession: ({ name, net, env }, events) => {
        const args = ['run', '--rm', '--name', name, '--network', net.network, '--entrypoint', 'node'];
        for (const key of Object.keys(env)) args.push('--env', key);
        const child = spawn('docker', [...args, image!, '-e', SCRIPT], { env: { ...process.env, ...env } });
        child.stdout.on('data', (chunk: Buffer) => void (stdout += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => void (stderr += chunk.toString()));
        child.on('close', (code, signal) => events.exit({ code, signal, outOfMemory: false }));
        const container: RunningContainer = {
          name,
          write: () => {},
          end: () => {},
          signal: () => {},
          remove: () => void realDocker.exec(['rm', '--force', name]),
        };
        return container;
      },
    });
    const spec: SessionSpec = {
      project: 'SHOP',
      cwd: '/data/projects/SHOP/working-copies/SHOP-1',
      env: {},
      args: [],
      profile: profileOf(),
      readOnly: false,
      pageReading: { sites: ['example.com', 'localhost', 'host.docker.internal'] },
    };
    const outcome = await new Promise<{ error?: string; exit?: number | null }>((resolve) => {
      const events: RunEvents = {
        stdout: () => {},
        stderr: () => {},
        error: (message) => resolve({ error: message }),
        exit: ({ code }) => resolve({ exit: code }),
      };
      run(spec, events);
    });
    // A refusal says which check failed, and what Docker's DNS on an internal network did (the Ticket's open question).
    expect(outcome, stderr).toEqual({ exit: 0 });
    const seen = JSON.parse(stdout.trim().split('\n').pop()!) as Record<string, unknown>;
    expect(seen).toEqual({
      listed: '200',
      subdomainOfListed: '403',
      unlisted: '403',
      otherPort: '403',
      ipLiteral: '403',
      metadata: '403',
      privateIp: '403',
      privateNameLocalhost: '403',
      privateNameHost: '403',
      directV4: false,
      directV6: false,
      dns: false,
    });
    // Nothing of the session is left.
    const left = await realDocker.exec(['network', 'ls', '--filter', `label=devailoop.owner=${owner}`, '--quiet']);
    expect(left.stdout.trim()).toBe('');
  }, 180_000);
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)(
  'page reading in real Docker is required',
  () => {
    it('has DEVAILOOP_EGRESS_DOCKER=1 and DEVAILOOP_PARITY_RUNNER_IMAGE set', () => {
      expect(enabled).toBe(true);
    });
  },
);
