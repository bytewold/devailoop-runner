// The list of sites a page-reading chat may open, and how a host is compared with it. Shared by the runner's egress
// proxy and by whatever checks or edits the list, so that they cannot drift apart.

/** Most entries a site list may have. */
export const MAX_SITES = 1000;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A host as the proxy compares it: lowercase, with the dot of a fully qualified name dropped. */
export function normaliseHost(host: string): string {
  const lower = host.trim().toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

/** Whether this (normalised) text is a plain DNS name: letters, digits and hyphens in labels, and not an address in disguise. */
export function isPlainHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split('.');
  if (!labels.every((label) => LABEL.test(label))) return false;
  // `127.1`, `2130706433` and `0x7f.1` are addresses to the resolver: the last label of a name has a letter that is not hex-only.
  return /[a-z]/.test(labels[labels.length - 1]!) && !/^0x/.test(labels[labels.length - 1]!);
}

/** Why a site list is refused, or null. Each entry is `*`, a name, or `*.` and a name; IP addresses are not names. */
export function siteListProblem(list: unknown): string | null {
  if (!Array.isArray(list)) return 'the site list must be a list';
  if (list.length > MAX_SITES) return `the site list may have at most ${MAX_SITES} entries`;
  for (const entry of list) {
    if (typeof entry !== 'string') return 'every entry of the site list must be text';
    const site = normaliseHost(entry);
    if (site === '*' && entry.trim() === '*') continue;
    const name = site.startsWith('*.') ? site.slice(2) : site;
    if (!isPlainHostname(name)) return `"${entry.slice(0, 80)}" is not a site name, \`*.\` and a site name, or \`*\``;
  }
  return null;
}

/** Whether `host` (normalised) is covered by one entry: exactly, as a subdomain of `*.name` (the name itself is not), or by `*`. */
export function siteMatches(site: string, host: string): boolean {
  const entry = normaliseHost(site);
  if (entry === '*') return true;
  if (entry.startsWith('*.')) return host.endsWith(entry.slice(1)) && host.length > entry.length - 1;
  return host === entry;
}
