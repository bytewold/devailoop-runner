import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The mirrors the build of devailoop-agent-base downloads from, and the certificate authority it trusts for them, as
 * the runner's settings give them (docs/agent-containers.md, "Building from mirrors"). Everything that passes here is
 * written into the Dockerfile, the image's history and the build log, so no value holds a login, a quote or a space.
 */
export interface BaseSources {
  /** The npm registry the build downloads from. */
  npmRegistry: string;
  /** The repository the node base image is pulled from, in place of Docker Hub's `node`. */
  nodeImageMirror?: string;
  /** Debian's two archives. */
  debianMirror?: { main: string; security: string };
  mirrorCa?: MirrorCa;
}

export interface MirrorCertificate {
  subject: string;
  /** SHA-256, as `openssl x509 -fingerprint -sha256` prints it. */
  fingerprint: string;
  validTo: Date;
  /** Whether it is a certificate authority's certificate. */
  authority: boolean;
}

export interface MirrorCa {
  /** The certificates, encoded again from what was parsed, in a fixed order and without duplicates. */
  pem: string;
  certificates: MirrorCertificate[];
}

/** Where the build's npm packages come from, unless DEVAILOOP_NPM_REGISTRY names a mirror. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

export const PUBLIC_SOURCES: BaseSources = { npmRegistry: DEFAULT_NPM_REGISTRY };

/** A host (a name or an IPv6 number), an optional port and path, and nothing else. */
const ADDRESS = String.raw`(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::[0-9]+)?(?:\/[A-Za-z0-9._~@%+/-]*)?$`;
const HTTPS_ADDRESS = new RegExp(`^https://${ADDRESS}`);
const WEB_ADDRESS = new RegExp(`^https?://${ADDRESS}`);
/**
 * A registry host (with a dot, a port, or `localhost`, as Docker tells it from a Docker Hub name) and a repository
 * path. A tag or a digest does not fit: a path part holds no `:` or `@`.
 */
const REPOSITORY =
  /^(?:localhost(?::[0-9]{1,5})?|(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+(?::[0-9]{1,5})?|[A-Za-z0-9-]+:[0-9]{1,5}|\[[0-9A-Fa-f:.]+\](?::[0-9]{1,5})?)(?:\/[a-z0-9]+(?:(?:\.|__?|-+)[a-z0-9]+)*)+$/;

/** More than a company's authorities take, and less than one environment variable may hold. */
const CA_LIMIT = 128 * 1024;

function address(value: string, pattern: RegExp): string | null {
  if (value.length > 255 || !pattern.test(value) || !URL.canParse(value)) return null;
  return value.replace(/\/+$/, '');
}

/** The npm mirror's address as the build uses it (no trailing slash), or null when the runner cannot use it. */
export const npmRegistryAddress = (value: string) => address(value, HTTPS_ADDRESS);

/** A Debian mirror's address, `http://` too, as Debian's own is: apt checks the archive's signature. */
export const debianMirrorAddress = (value: string) => address(value, WEB_ADDRESS);

export function nodeImageRepository(value: string): string | null {
  return value.length <= 255 && REPOSITORY.test(value) ? value : null;
}

const CA_SETTING = 'DEVAILOOP_MIRROR_CA (runner.mirrorCa in the Helm chart)';
const CA_COMMAND =
  'Use the output of: base64 -w0 ca.pem (in the Helm chart, --set-file runner.mirrorCa=ca.pem takes the file as it is).';

/**
 * The certificates of DEVAILOOP_MIRROR_CA: PEM text, or that text as one line of base64. The problem never quotes
 * the value, which may hold a private key.
 */
export function parseMirrorCa(value: string): MirrorCa | { problem: string } {
  if (value.length > CA_LIMIT)
    return { problem: `${CA_SETTING} is larger than 128 KB. Give only your company's own authorities.` };
  const unreadable = { problem: `${CA_SETTING} holds no certificate the runner can read. ${CA_COMMAND}` };
  let text = value;
  if (!text.includes('-----BEGIN')) {
    if (/^(?:\/|\.{1,2}[/\\]|~|[A-Za-z]:\\)|\.(?:pem|crt|cer)$/i.test(text))
      return { problem: `${CA_SETTING} must hold the certificate itself, not a path to it. ${CA_COMMAND}` };
    const encoded = text.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return unreadable;
    text = Buffer.from(encoded, 'base64').toString('utf8');
  }
  if (/-----BEGIN [^-\n]*PRIVATE KEY-----/.test(text))
    return { problem: `${CA_SETTING} holds a private key. Give only the authority's certificate, never its key.` };
  const begins = text.match(/-----BEGIN [^-\n]*-----/g) ?? [];
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0 || blocks.length !== begins.length) return unreadable;
  const found = new Map<string, X509Certificate>();
  try {
    for (const block of blocks) {
      const certificate = new X509Certificate(block);
      found.set(certificate.fingerprint256, certificate);
    }
  } catch {
    return unreadable;
  }
  const certificates = [...found.keys()].sort().map((fingerprint) => found.get(fingerprint)!);
  return {
    pem: certificates.map((certificate) => `${certificate.toString().trimEnd()}\n`).join(''),
    certificates: certificates.map((certificate) => ({
      // A subject is one line for each of its parts, and its text is whoever made the certificate's.
      subject: (certificate.subject ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ', '),
      fingerprint: certificate.fingerprint256,
      validTo: new Date(certificate.validTo),
      authority: certificate.ca,
    })),
  };
}

/** What the runner logs at start about each certificate it trusts for the mirrors. */
export function mirrorCaNotes(ca: MirrorCa, now: Date = new Date()): { warn: boolean; text: string }[] {
  return ca.certificates.flatMap(({ subject, fingerprint, validTo, authority }) => {
    const named = `the certificate "${subject}" (SHA-256 ${fingerprint})`;
    return [
      { warn: false, text: `trusting ${named} for the mirrors, valid until ${validTo.toISOString().slice(0, 10)}` },
      ...(validTo < now ? [{ warn: true, text: `${named} has expired` }] : []),
      ...(authority ? [] : [{ warn: true, text: `${named} is not a certificate authority's` }]),
    ];
  });
}

/** The registry the node image comes from, and the authority to trust for it: only when both settings are there. */
export interface RegistryTrust {
  /** `host[:port]`, as BuildKit's configuration names a registry. */
  registry: string;
  /** PEM text. */
  ca: string;
}

export function registryTrust({ nodeImageMirror, mirrorCa }: BaseSources): RegistryTrust | null {
  if (!nodeImageMirror || !mirrorCa) return null;
  return { registry: nodeImageMirror.slice(0, nodeImageMirror.indexOf('/')), ca: mirrorCa.pem };
}

/**
 * Runs `work`, the build of devailoop-agent-base, with a folder that holds the authority alone for its
 * `SSL_CERT_DIR`: the build's client fetches the registry's tokens itself, and Go reads that folder as well as its
 * default bundle file. `existing` is an `SSL_CERT_DIR` the process already has, which stays. The folder is removed
 * afterwards.
 */
export async function withCaFolder<T>(
  trust: RegistryTrust | null,
  work: (env: Record<string, string>) => Promise<T>,
  existing?: string,
): Promise<T> {
  if (!trust) return work({});
  const root = await mkdtemp(join(tmpdir(), 'devailoop-mirror-ca-'));
  try {
    const dir = join(root, 'certs');
    await mkdir(dir);
    await writeFile(join(dir, 'ca.pem'), trust.ca);
    return await work({ SSL_CERT_DIR: existing ? `${dir}:${existing}` : dir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Whether a Debian mirror is `https://` and reached by an IPv6 number, which apt cannot be given an authority for. */
const isHttpsIpv6 = (mirror: string) => /^https:\/\/\[/.test(mirror);

type Read = (name: string) => string | undefined;

/** Reads the mirror settings, or says which one is wrong. A refused address is not quoted: it may hold a password. */
export function mirrorSettings(value: Read): { sources: BaseSources } | { problem: string } {
  const sources: BaseSources = { ...PUBLIC_SOURCES };

  const npm = value('DEVAILOOP_NPM_REGISTRY');
  if (npm !== undefined) {
    const registry = npmRegistryAddress(npm);
    if (registry === null)
      return {
        problem:
          'DEVAILOOP_NPM_REGISTRY must be an https:// address such as https://npm.example.com/repository/npm, with no user name, password, query or fragment.',
      };
    sources.npmRegistry = registry;
  }

  const node = value('DEVAILOOP_NODE_IMAGE_MIRROR');
  if (node !== undefined) {
    const repository = nodeImageRepository(node);
    if (repository === null)
      return {
        problem:
          'DEVAILOOP_NODE_IMAGE_MIRROR must be a repository with its registry, such as registry.example.com/library/node: no https://, tag, digest, user name or password. The runner adds its own tag and digest.',
      };
    sources.nodeImageMirror = repository;
  }

  const main = value('DEVAILOOP_DEBIAN_MIRROR');
  const security = value('DEVAILOOP_DEBIAN_SECURITY_MIRROR');
  if (main !== undefined && security === undefined)
    return {
      problem:
        "DEVAILOOP_DEBIAN_MIRROR is set but DEVAILOOP_DEBIAN_SECURITY_MIRROR is not. Set both: without the security mirror, the image would miss Debian's security updates.",
    };
  if (main === undefined && security !== undefined)
    return { problem: 'DEVAILOOP_DEBIAN_SECURITY_MIRROR is set but DEVAILOOP_DEBIAN_MIRROR is not. Set both.' };
  if (main !== undefined && security !== undefined) {
    const debian = { main: debianMirrorAddress(main), security: debianMirrorAddress(security) };
    for (const [name, found] of [
      ['DEVAILOOP_DEBIAN_MIRROR', debian.main],
      ['DEVAILOOP_DEBIAN_SECURITY_MIRROR', debian.security],
    ])
      if (found === null)
        return {
          problem: `${name} must be an http:// or https:// address such as https://apt.example.com/debian, with no user name, password, query or fragment.`,
        };
    sources.debianMirror = { main: debian.main!, security: debian.security! };
  }

  const ca = value('DEVAILOOP_MIRROR_CA');
  if (ca !== undefined) {
    const parsed = parseMirrorCa(ca);
    if ('problem' in parsed) return parsed;
    if (sources.debianMirror && Object.values(sources.debianMirror).some(isHttpsIpv6))
      return {
        problem: `A Debian mirror is an https:// address with an IPv6 number, which apt cannot be given ${CA_SETTING} for. Name the mirror by its host name.`,
      };
    sources.mirrorCa = parsed;
  }
  return { sources };
}
