import { isIP } from 'node:net';
import { isPlainHostname, normaliseHost, siteMatches } from '../sites';

/** The one port a listed site may be reached on. */
export const SITE_PORT = 443;

export type IpVerdict = { public: true } | { public: false; range: string };

/** [first address, prefix length, name] */
type Range = [string, number, string];

const V4_REFUSED: Range[] = [
  ['0.0.0.0', 8, 'this network (0/8)'],
  ['10.0.0.0', 8, 'private (10/8)'],
  ['100.64.0.0', 10, 'carrier-grade NAT (100.64/10)'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local and cloud metadata'],
  ['172.16.0.0', 12, 'private (172.16/12)'],
  ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4 relay'],
  ['192.168.0.0', 16, 'private (192.168/16)'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'],
];

const parseV4 = (text: string): number | null => {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
};

const inV4 = (value: number, [first, bits]: Range): boolean => {
  const size = 2 ** (32 - bits);
  const start = parseV4(first)!;
  return value >= start && value < start + size;
};

/** The eight 16-bit groups of an IPv6 address (an embedded dotted IPv4 ending included), or null. */
function parseV6(text: string): number[] | null {
  if (text.includes('%')) return null;
  let plain = text;
  const dot = text.lastIndexOf('.');
  if (dot !== -1) {
    const colon = text.lastIndexOf(':');
    const v4 = parseV4(text.slice(colon + 1));
    if (v4 === null) return null;
    plain = `${text.slice(0, colon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const groups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const halves = plain.split('::');
  if (halves.length > 2) return null;
  const first = groups(halves[0]!);
  if (!first) return null;
  if (halves.length === 1) return first.length === 8 ? first : null;
  const second = groups(halves[1]!);
  if (!second || first.length + second.length > 7) return null;
  return [...first, ...Array<number>(8 - first.length - second.length).fill(0), ...second];
}

const sameBits = (groups: number[], prefix: number[], bits: number): boolean => {
  for (let i = 0; i < prefix.length && bits > 0; i++, bits -= 16) {
    const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if ((groups[i]! & mask) !== (prefix[i]! & mask)) return false;
  }
  return true;
};

/** Ranges inside 2000::/3 that are still not the public internet (the rest of the address space is refused whole). */
const V6_REFUSED: [number[], number, string][] = [
  [[0x2001, 0], 23, 'IETF protocol assignments (2001::/23, Teredo included)'],
  [[0x2001, 0x0db8], 32, 'documentation'],
  [[0x2002], 16, '6to4, which embeds an IPv4 address'],
  [[0x3fff], 20, 'documentation'],
];

/**
 * Whether an address is on the public internet. IPv4 is public outside the special-purpose ranges; IPv6 only inside the
 * global unicast block 2000::/3, outside the ranges in it that are not routed publicly. Everything that embeds an IPv4 address
 * (mapped `::ffff:`, compatible `::a.b.c.d`, NAT64 `64:ff9b::`, 6to4) is outside it, so is refused whole. Anything
 * that is not an address is not public.
 */
export function ipClass(address: string): IpVerdict {
  const kind = isIP(address);
  if (kind === 4) {
    const value = parseV4(address);
    if (value === null) return { public: false, range: 'not an address' };
    const hit = V4_REFUSED.find((range) => inV4(value, range));
    return hit ? { public: false, range: hit[2] } : { public: true };
  }
  if (kind === 6) {
    const groups = parseV6(address);
    if (!groups) return { public: false, range: 'not an address' };
    if ((groups[0]! & 0xe000) !== 0x2000) {
      if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
        return { public: false, range: 'IPv4-mapped IPv6' };
      if (groups[0] === 0x64 && groups[1] === 0xff9b)
        return { public: false, range: 'NAT64, which embeds an IPv4 address' };
      if ((groups[0]! & 0xfe00) === 0xfc00) return { public: false, range: 'unique local (fc00::/7)' };
      if ((groups[0]! & 0xffc0) === 0xfe80) return { public: false, range: 'link-local' };
      if ((groups[0]! & 0xff00) === 0xff00) return { public: false, range: 'multicast' };
      if (groups.every((g) => g === 0)) return { public: false, range: 'unspecified' };
      if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return { public: false, range: 'loopback' };
      return { public: false, range: 'outside global unicast (2000::/3)' };
    }
    const hit = V6_REFUSED.find(([prefix, bits]) => sameBits(groups, prefix, bits));
    return hit ? { public: false, range: hit[2] } : { public: true };
  }
  return { public: false, range: 'not an address' };
}

export interface Endpoint {
  host: string;
  port: number;
}

export interface EgressRules {
  /** The session's site list, as the worker sent it. */
  sites: string[];
  /** The model endpoint, which is allowed by exact host and port whatever it resolves to. */
  model?: Endpoint;
  /**
   * Whether the model endpoint is a plain `http://` one: the proxy then also forwards plain-HTTP requests to exactly that
   * host and port. Off for the usual https endpoint. In practice only a test's fake model is plain http.
   */
  modelPlainHttp?: boolean;
}

export type HostDecision =
  { allowed: true; pinned: boolean; host: string; reason: string } | { allowed: false; host: string; reason: string };

/** The host as the proxy compares it: lowercase, no brackets, no trailing dot. */
export const hostOf = (raw: string): string => normaliseHost(raw.replace(/^\[|\]$/g, ''));

/**
 * Whether a tunnel to `rawHost:port` may be opened, going by names alone. A host that is allowed here is still resolved
 * and checked by the proxy, unless it is the pinned model endpoint.
 */
export function hostAllowed(rawHost: string, port: number, rules: EgressRules): HostDecision {
  const host = hostOf(rawHost);
  if (rules.model && host === rules.model.host && port === rules.model.port)
    return { allowed: true, pinned: true, host, reason: 'the model endpoint' };
  if (isIP(host) !== 0) return { allowed: false, host, reason: 'an IP address, not a name' };
  if (!isPlainHostname(host)) return { allowed: false, host, reason: 'not a plain host name' };
  if (port !== SITE_PORT) return { allowed: false, host, reason: `port ${port}: only ${SITE_PORT} is open` };
  const site = rules.sites.find((entry) => siteMatches(entry, host));
  if (site === undefined) return { allowed: false, host, reason: 'not on the site list' };
  return { allowed: true, pinned: false, host, reason: `listed (${site})` };
}

/** Whether `ANTHROPIC_BASE_URL` is a plain `http://` URL. */
export function modelIsPlainHttp(env: Record<string, string>): boolean {
  try {
    return new URL(env.ANTHROPIC_BASE_URL?.trim() ?? '').protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The model endpoint a session will call, from its environment: `ANTHROPIC_BASE_URL`'s host and port (443 or 80 by its scheme
 * when it names none), otherwise api.anthropic.com. Null when the URL is not usable.
 */
export function modelEndpointOf(env: Record<string, string>): Endpoint | null {
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (!base) return { host: 'api.anthropic.com', port: 443 };
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { host: hostOf(url.hostname), port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80 };
  } catch {
    return null;
  }
}
