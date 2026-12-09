import { describe, expect, it } from 'vitest';
import { hostAllowed, ipClass, modelEndpointOf, modelIsPlainHttp } from '../../src/egress/rules';

describe('ipClass', () => {
  const refused = [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.5',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:8.8.8.8',
    '::127.0.0.1',
    '::8.8.8.8',
    '64:ff9b::8.8.8.8',
    '64:ff9b::7f00:1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'ff02::1',
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '2001:db8::1',
    '2002:7f00:1::1',
    '2002:0808:0808::1',
    '3fff::1',
    '4000::1',
    'fec0::1',
    '2001:1ff:ffff::1',
  ];
  const open = [
    '1.1.1.1',
    '8.8.8.8',
    '9.255.255.255',
    '11.0.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '126.255.255.255',
    '128.0.0.1',
    '169.253.255.255',
    '169.255.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.0.1.1',
    '192.169.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2001:200::1',
    '2a00:1450:4001::200e',
    '2000::1',
    '3ffe::1',
  ];
  it.each(refused)('refuses %s', (address) => {
    expect(ipClass(address).public).toBe(false);
  });
  it.each(open)('accepts %s', (address) => {
    expect(ipClass(address)).toEqual({ public: true });
  });
  it.each(['example.com', '', '1.2.3', '256.1.1.1', '1:2:3', 'fe80::1%eth0', '0x7f.1'])(
    'refuses %j as not an address',
    (text) => {
      expect(ipClass(text).public).toBe(false);
    },
  );
  it('names the range', () => {
    expect(ipClass('169.254.169.254')).toEqual({ public: false, range: 'link-local and cloud metadata' });
  });
});

describe('hostAllowed', () => {
  const rules = {
    sites: ['example.com', '*.docs.org', 'Mixed.Case.NET.'],
    model: { host: 'llm.internal', port: 11434 },
  };
  const allowed = (host: string, port = 443) => hostAllowed(host, port, rules).allowed;
  it('matches exact names, lowercased and without a trailing dot', () => {
    expect(allowed('example.com')).toBe(true);
    expect(allowed('EXAMPLE.com.')).toBe(true);
    expect(allowed('mixed.case.net')).toBe(true);
    expect(allowed('www.example.com')).toBe(false);
    expect(allowed('badexample.com')).toBe(false);
  });
  it('matches subdomains of *.x at any depth, never x itself', () => {
    expect(allowed('a.docs.org')).toBe(true);
    expect(allowed('a.b.docs.org')).toBe(true);
    expect(allowed('docs.org')).toBe(false);
    expect(allowed('xdocs.org')).toBe(false);
  });
  it('lets * match every plain name', () => {
    expect(hostAllowed('anything.example', 443, { sites: ['*'] }).allowed).toBe(true);
  });
  it('allows only port 443 for sites', () => {
    expect(allowed('example.com', 8443)).toBe(false);
    expect(allowed('example.com', 80)).toBe(false);
  });
  it('refuses IP literals, even with *', () => {
    for (const host of [
      '1.1.1.1',
      '[2606:4700:4700::1111]',
      '2606:4700:4700::1111',
      '127.0.0.1',
      '2130706433',
      '0x7f.1',
    ])
      expect(hostAllowed(host, 443, { sites: ['*'] }).allowed).toBe(false);
  });
  it('pins the model endpoint to its host and port', () => {
    expect(hostAllowed('llm.internal', 11434, rules)).toMatchObject({ allowed: true, pinned: true });
    expect(allowed('llm.internal', 443)).toBe(false);
    expect(hostAllowed('10.0.0.5', 8080, { sites: [], model: { host: '10.0.0.5', port: 8080 } })).toMatchObject({
      allowed: true,
      pinned: true,
    });
  });
  it('refuses everything with an empty list but the model', () => {
    expect(hostAllowed('example.com', 443, { sites: [] }).allowed).toBe(false);
  });
});

describe('modelEndpointOf', () => {
  it('defaults to the Anthropic API', () => {
    expect(modelEndpointOf({})).toEqual({ host: 'api.anthropic.com', port: 443 });
  });
  it('takes host and port from ANTHROPIC_BASE_URL', () => {
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'http://host.docker.internal:11434/x' })).toEqual({
      host: 'host.docker.internal',
      port: 11434,
    });
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'https://Gateway.example.com' })).toEqual({
      host: 'gateway.example.com',
      port: 443,
    });
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'http://llm' })).toEqual({ host: 'llm', port: 80 });
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'http://[::1]:9' })).toEqual({ host: '::1', port: 9 });
  });
  it('is null for a URL that cannot be used', () => {
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'nonsense' })).toBeNull();
    expect(modelEndpointOf({ ANTHROPIC_BASE_URL: 'ftp://x' })).toBeNull();
  });
});

describe('modelIsPlainHttp', () => {
  it('is true only for an http:// base URL', () => {
    expect(modelIsPlainHttp({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' })).toBe(true);
    expect(modelIsPlainHttp({ ANTHROPIC_BASE_URL: 'https://llm.example.com' })).toBe(false);
    expect(modelIsPlainHttp({})).toBe(false);
    expect(modelIsPlainHttp({ ANTHROPIC_BASE_URL: 'not a url' })).toBe(false);
  });
});
