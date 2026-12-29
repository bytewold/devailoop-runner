import { describe, expect, it } from 'vitest';
import { agentBaseDockerfile, agentBaseRecipe, mirrorReport, NODE_BASE_IMAGE } from '../src/agent-base';
import { agentContainerSettings } from '../src/docker-args';
import {
  debianMirrorAddress,
  mirrorCaNotes,
  nodeImageRepository,
  parseMirrorCa,
  PUBLIC_SOURCES,
  type BaseSources,
  type MirrorCa,
} from '../src/mirrors';

// Throwaway certificates made for these tests (their keys were never kept): two authorities and a server's own.
const ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIBhDCCASugAwIBAgIUaEThqKmq2OrXs1t3rqVKkE/tE5wwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMQ29ycCBSb290IENBMCAXDTI2MTIyOTA1NTUyNVoYDzIxMjYx
MjA1MDU1NTI1WjAXMRUwEwYDVQQDDAxDb3JwIFJvb3QgQ0EwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAARpUoVzCsBkT9GIhJQ5ZrduGq6ILJBxKcStFBIDXgNE6FGB
541lSOEcUAsOhZngV5nToVJMT0DK/5KTgf1FheJdo1MwUTAdBgNVHQ4EFgQUcwSQ
OyzFL+ig6KGZgMk9/sMO3A4wHwYDVR0jBBgwFoAUcwSQOyzFL+ig6KGZgMk9/sMO
3A4wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiBjhzBi6EeuTBOj
VbVclOVWdP8Oib1EyeQXROT+xqK9eQIgHkFKcLNsYK1Nor9De0sGRHhZ2hkE/6Ca
4UL4saT2eOs=
-----END CERTIFICATE-----
`;
const SECOND_CA = `-----BEGIN CERTIFICATE-----
MIIBpDCCAUmgAwIBAgIUHghgajZyF2Tw7Ub/SlbUg01efnwwCgYIKoZIzj0EAwIw
JjEQMA4GA1UECgwHRXhhbXBsZTESMBAGA1UEAwwJU2Vjb25kIENBMCAXDTI2MTIy
OTA1NTUyNVoYDzIxMjYxMjA1MDU1NTI1WjAmMRAwDgYDVQQKDAdFeGFtcGxlMRIw
EAYDVQQDDAlTZWNvbmQgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASxV/Iv
0z8rzkkEMc14EVde/47RzvfdImu9e/yz7T0GDSgvF1W+tSKLgl9wFIJIua61Yd/C
ybCy/GCf7F7CI9aeo1MwUTAdBgNVHQ4EFgQULEXBBmwbGOcYgN99YWLUME+GoX4w
HwYDVR0jBBgwFoAULEXBBmwbGOcYgN99YWLUME+GoX4wDwYDVR0TAQH/BAUwAwEB
/zAKBggqhkjOPQQDAgNJADBGAiEAj2f56b6gEXfM3mgUq9FVGw+g5psPKpDUZdNj
NX5LnVYCIQCEQc1sYzINFN5qZdJYi6lrQRKXpI0jBJTfxEtLWghiJA==
-----END CERTIFICATE-----
`;
const SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIBizCCATGgAwIBAgIUZ3SQSoyosqBHEXBxEWdw/c+tdMEwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSbWlycm9yLmV4YW1wbGUuY29tMCAXDTI2MTIyOTA1NTUyNVoY
DzIxMjYxMjA1MDU1NTI1WjAdMRswGQYDVQQDDBJtaXJyb3IuZXhhbXBsZS5jb20w
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARetC4mAP93n4hFn0BKlQSPvdwCAVyf
GnCCTX6fZ8o4OIIKem8wI2wudU9pbtANiiGKPa40rEYYU205rLOVyAr/o00wSzAd
BgNVHQ4EFgQUewTThRqf+SK6lLaWEZFiKP3Fc1YwHwYDVR0jBBgwFoAUewTThRqf
+SK6lLaWEZFiKP3Fc1YwCQYDVR0TBAIwADAKBggqhkjOPQQDAgNIADBFAiEAjyDC
rRWTPaUGH86HDIHvmdJ9vjL8Lz45ON2JtUlQ8BgCIAY0PnECI5qBPufS12aq5fAs
2Tfz5badj5mb7j9ylBBT
-----END CERTIFICATE-----
`;

const VALID = {
  sdkVersion: '0.3.296',
  integrity: { 'linux-x64': `sha512-${'a'.repeat(86)}==`, 'linux-arm64': `sha512-${'b'.repeat(86)}==` },
};
const DIR = '/usr/local/share/devailoop-mirror';
const DEBIAN = { main: 'https://apt.example.com/debian', security: 'https://apt.example.com/debian-security' };
const HTTP_DEBIAN = { main: 'http://apt.example.com/debian', security: 'http://apt.example.com/debian-security' };
const NODE = 'registry.example.com:5000/library/node';

const parsed = (value: string): MirrorCa => {
  const ca = parseMirrorCa(value);
  if ('problem' in ca) throw new Error(ca.problem);
  return ca;
};
const problem = (value: string) => {
  const ca = parseMirrorCa(value);
  return 'problem' in ca ? ca.problem : null;
};
const sources = (more: Partial<BaseSources>): BaseSources => ({ ...PUBLIC_SOURCES, ...more });
const dockerfile = (more: Partial<BaseSources> = {}) => agentBaseDockerfile(VALID, sources(more));

describe("the node image mirror's repository", () => {
  it.each([
    'registry.example.com/library/node',
    'registry.example.com:5000/node',
    'registry:5000/docker-hub/library/node',
    'localhost/node',
    '[fd00::5]:5000/node',
  ])('takes %s', (given) => {
    expect(nodeImageRepository(given)).toBe(given);
  });

  it.each([
    'node',
    'library/node',
    'registry.example.com',
    'registry.example.com/',
    'https://registry.example.com/node',
    'registry.example.com/node:24',
    'registry.example.com/node@sha256:abc',
    'user:secret@registry.example.com/node',
    'registry.example.com/Node',
    'registry.example.com/node AS x',
    'registry.example.com/node\nRUN evil',
    'registry.example.com/$HOME',
    "registry.example.com/node'",
    'registry.example.com/node"',
    '--platform=linux/amd64',
    `registry.example.com/${'a'.repeat(300)}`,
  ])('refuses %j', (given) => {
    expect(nodeImageRepository(given)).toBeNull();
  });
});

describe("a Debian mirror's address", () => {
  it.each([
    ['http://apt.example.com/debian/', 'http://apt.example.com/debian'],
    ['https://proxy.corp:8443/repository/debian', 'https://proxy.corp:8443/repository/debian'],
  ])('takes %s', (given, used) => {
    expect(debianMirrorAddress(given)).toBe(used);
  });

  it.each([
    'ftp://apt.example.com/debian',
    'file:///srv/debian',
    'apt.example.com/debian',
    'https://user:secret@apt.example.com/debian',
    'https://apt.example.com/debian?token=secret',
    'https://apt.example.com/debian#x',
    'https://apt.example.com/debian\nTrusted: yes',
    'https://apt.example.com/debian bookworm',
    'https://apt.example.com/debian [trusted=yes]',
    "https://apt.example.com/';rm -rf /",
  ])('refuses %j', (given) => {
    expect(debianMirrorAddress(given)).toBeNull();
  });
});

describe('the certificates of DEVAILOOP_MIRROR_CA', () => {
  it('reads PEM, and the same as one line of base64', () => {
    const ca = parsed(ROOT_CA);
    expect(ca.pem).toBe(ROOT_CA);
    expect(parsed(Buffer.from(ROOT_CA).toString('base64'))).toEqual(ca);
    expect(parsed(`Bag Attributes\n${ROOT_CA.replace(/\n/g, '\r\n')}`).pem).toBe(ROOT_CA);
    expect(ca.certificates).toEqual([expect.objectContaining({ subject: 'CN=Corp Root CA', authority: true })]);
    expect(ca.certificates[0]!.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });

  it('keeps them in one order without duplicates, so that rearranging them builds nothing again', () => {
    const one = parsed(ROOT_CA + SECOND_CA);
    expect(parsed(SECOND_CA + ROOT_CA + SECOND_CA)).toEqual(one);
    expect(one.certificates).toHaveLength(2);
    expect(one.certificates[1]!.subject).toBe('O=Example, CN=Second CA');
  });

  it.each(['/etc/ssl/corp.pem', './ca.pem', '~/ca', 'C:\\certs\\ca.crt', 'ca.pem'])(
    'says that %s is a path, and how to give the certificate',
    (path) => {
      expect(problem(path)).toContain('not a path to it');
      expect(problem(path)).toContain('base64 -w0 ca.pem');
      expect(problem(path)).toContain('runner.mirrorCa');
    },
  );

  it.each([
    ['text', 'not a certificate!'],
    ['base64 of something else', Buffer.from('hello').toString('base64')],
    ['a broken certificate', '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'],
    ['a cut-off one beside a good one', `${ROOT_CA}-----BEGIN CERTIFICATE-----\nAAAA\n`],
    ['a line that would end the heredoc', `${ROOT_CA}-----BEGIN X-----\nDEVAILOOP_CA\n`],
  ])('refuses %s', (_, value) => {
    expect(problem(value)).toContain('holds no certificate');
  });

  it('refuses a private key, without quoting it', () => {
    const key = ['-----BEGIN', 'PRIVATE KEY-----\nc2VjcmV0\n-----END', 'PRIVATE KEY-----\n'].join(' ');
    for (const value of [ROOT_CA + key, Buffer.from(ROOT_CA + key).toString('base64')]) {
      expect(problem(value)).toContain('holds a private key');
      expect(problem(value)).not.toContain('c2VjcmV0');
    }
  });

  it('leaves out of the build whatever is written around the certificates', () => {
    expect(parsed(`DEVAILOOP_CA\nRUN evil\n${ROOT_CA}RUN evil\n`).pem).toBe(ROOT_CA);
  });

  it('refuses more than 128 KB', () => {
    expect(problem(ROOT_CA.repeat(300))).toContain('128 KB');
  });

  it('warns of one that has expired or is not an authority', () => {
    expect(mirrorCaNotes(parsed(ROOT_CA)).map((note) => note.warn)).toEqual([false]);
    expect(mirrorCaNotes(parsed(ROOT_CA))[0]!.text).toContain('valid until 2126-12-05');
    const expired = mirrorCaNotes(parsed(ROOT_CA), new Date('2200-01-01'));
    expect(expired[1]).toEqual({ warn: true, text: expect.stringContaining('has expired') });
    expect(mirrorCaNotes(parsed(SERVER_CERT))[1]).toEqual({
      warn: true,
      text: expect.stringContaining("is not a certificate authority's"),
    });
  });
});

describe('the mirror settings', () => {
  const both = { DEVAILOOP_DEBIAN_MIRROR: DEBIAN.main, DEVAILOOP_DEBIAN_SECURITY_MIRROR: DEBIAN.security };

  it('are read into the container settings', () => {
    const found = agentContainerSettings({
      ...both,
      DEVAILOOP_NODE_IMAGE_MIRROR: ` ${NODE} `,
      DEVAILOOP_MIRROR_CA: Buffer.from(ROOT_CA).toString('base64'),
    });
    expect(found).toHaveProperty('settings', expect.objectContaining({ nodeImageMirror: NODE, debianMirror: DEBIAN }));
    expect('settings' in found && found.settings.mirrorCa?.pem).toBe(ROOT_CA);
  });

  it('change nothing when empty, as compose passes them when unset', () => {
    expect(
      agentContainerSettings({
        DEVAILOOP_NODE_IMAGE_MIRROR: '',
        DEVAILOOP_DEBIAN_MIRROR: '',
        DEVAILOOP_DEBIAN_SECURITY_MIRROR: '',
        DEVAILOOP_MIRROR_CA: '',
      }),
    ).toEqual(agentContainerSettings({}));
  });

  it.each([
    [{ DEVAILOOP_DEBIAN_MIRROR: DEBIAN.main }, 'DEVAILOOP_DEBIAN_SECURITY_MIRROR is not'],
    [{ DEVAILOOP_DEBIAN_SECURITY_MIRROR: DEBIAN.security }, 'DEVAILOOP_DEBIAN_MIRROR is not'],
    [{ ...both, DEVAILOOP_DEBIAN_SECURITY_MIRROR: 'https://u:hunter2@x.example' }, 'DEBIAN_SECURITY_MIRROR must be'],
    [{ DEVAILOOP_NODE_IMAGE_MIRROR: 'u:hunter2@x.example/node' }, 'DEVAILOOP_NODE_IMAGE_MIRROR must be'],
    [{ DEVAILOOP_MIRROR_CA: 'hunter2' }, 'DEVAILOOP_MIRROR_CA'],
    [{ ...both, DEVAILOOP_DEBIAN_MIRROR: 'https://[fd00::5]/debian', DEVAILOOP_MIRROR_CA: ROOT_CA }, 'IPv6'],
  ])('refuses %j and does not quote a value', (env, said) => {
    const found = agentContainerSettings(env);
    expect(found).toEqual({ problem: expect.stringContaining(said) });
    expect(JSON.stringify(found)).not.toContain('hunter2');
  });
});

describe('the agent-base Dockerfile with mirrors', () => {
  it('holds nothing of them without any, and never names a frontend to be pulled from Docker Hub', () => {
    const plain = agentBaseDockerfile(VALID);
    expect(dockerfile()).toBe(plain);
    for (const added of ['devailoop-mirror', 'apt.conf', 'sources.list', 'Error-Mode', '--cacert', 'EXTRA_CA'])
      expect(plain).not.toContain(added);
    for (const text of [plain, dockerfile({ nodeImageMirror: NODE, debianMirror: DEBIAN, mirrorCa: parsed(ROOT_CA) })])
      expect(text).not.toMatch(/^#\s*syntax\s*=/im);
  });

  it("starts from the mirror's copy of the same node image", () => {
    const digest = NODE_BASE_IMAGE.slice('node'.length);
    expect(digest).toMatch(/^:24-bookworm-slim@sha256:[0-9a-f]{64}$/);
    expect(dockerfile({ nodeImageMirror: NODE }).split('\n')[0]).toBe(`FROM ${NODE}${digest}`);
  });

  it("replaces Debian's sources, keeps the signature check, and fails on an archive it cannot fetch", () => {
    const text = dockerfile({ debianMirror: HTTP_DEBIAN });
    expect(text).toContain(`COPY --chmod=644 <<'DEVAILOOP_SOURCES' /etc/apt/sources.list.d/debian.sources
Types: deb
URIs: http://apt.example.com/debian
Suites: bookworm bookworm-updates
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: http://apt.example.com/debian-security
Suites: bookworm-security
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
DEVAILOOP_SOURCES
`);
    expect(text).toContain('RUN rm -f /etc/apt/sources.list \\\n && apt-get -o APT::Update::Error-Mode=any update');
    expect(text).not.toMatch(/trusted\s*[:=]|AllowUnauthenticated|Check-Valid-Until/i);
    // http needs no authority.
    expect(text).not.toContain('devailoop-mirror');
  });

  it('gives apt the public authorities until ca-certificates is installed, for an https mirror', () => {
    const text = dockerfile({ debianMirror: DEBIAN });
    expect(text).toContain('require("tls").rootCertificates');
    expect(text).toContain(`-o Acquire::https::CaInfo=${DIR}/bundle.pem update`);
    expect(text).toContain(`apt-get -o Acquire::https::CaInfo=${DIR}/bundle.pem install`);
    // Nothing of it stays: the system's own trust is there by then.
    expect(text).toContain(`RUN rm -rf ${DIR}\n`);
    expect(text).not.toContain('apt.conf.d');
  });

  it("trusts the CA for one command at a time, and leaves it to apt alone, for the mirrors' hosts", () => {
    const mirrorCa = parsed(ROOT_CA);
    const text = dockerfile({
      debianMirror: { main: DEBIAN.main, security: 'https://security.example.com:8443/debian-security' },
      mirrorCa,
    });
    expect(text).toContain(`COPY --chmod=644 <<'DEVAILOOP_CA' ${DIR}/ca.pem\n${ROOT_CA}DEVAILOOP_CA\n`);
    expect(text).toContain(`RUN cat /etc/ssl/certs/ca-certificates.crt ${DIR}/ca.pem > ${DIR}/bundle.pem\n`);
    expect(text).toContain(`/etc/apt/apt.conf.d/90devailoop-mirror
Acquire::https::apt.example.com::CaInfo "${DIR}/bundle.pem";
Acquire::https::security.example.com::CaInfo "${DIR}/bundle.pem";
DEVAILOOP_APT
`);
    expect(text).toContain(`RUN NODE_EXTRA_CA_CERTS=${DIR}/ca.pem npm ci --ignore-scripts`);
    expect(text).toContain(`curl -fsSL --retry 3 --cacert ${DIR}/bundle.pem -o /tmp/claude.tgz`);
    // Never for everything the image runs.
    expect(text).not.toMatch(/^ENV\s|update-ca-certificates|\/usr\/local\/share\/ca-certificates|cafile/m);
    expect(text).not.toContain(`rm -rf ${DIR}`);
  });

  // COPY makes a folder that is missing with the file's mode, and a folder without "x" is closed to every user but
  // root: apt, which downloads as a user of its own, and the agent.
  it.each([
    ['a CA alone', { mirrorCa: parsed(ROOT_CA) }],
    ['a CA and https Debian mirrors', { mirrorCa: parsed(ROOT_CA), debianMirror: DEBIAN }],
    ['a CA and http Debian mirrors', { mirrorCa: parsed(ROOT_CA), debianMirror: HTTP_DEBIAN }],
    ['https Debian mirrors alone', { debianMirror: DEBIAN }],
  ])('has the folder of every file it copies in before copying it, with %s', (_name, more: Partial<BaseSources>) => {
    // The folders of the node image that files are copied to.
    const folders = new Set(['/etc/apt/sources.list.d', '/etc/apt/apt.conf.d', '/usr/local/bin', '/usr/local/lib']);
    const written: string[] = [];
    for (const line of dockerfile(more).split('\n')) {
      const made = /^RUN mkdir -p (\S+)$/.exec(line);
      if (made) folders.add(made[1]!);
      const file = /^COPY --chmod=644 (?:<<'\w+'|\S+) (\S+)$/.exec(line)?.[1];
      if (!file) continue;
      written.push(file);
      expect(folders, file).toContain(file.slice(0, file.lastIndexOf('/')));
    }
    expect(written).toContain('/usr/local/lib/devailoop-ports.sh');
    if (more.mirrorCa) expect(written).toContain(`${DIR}/ca.pem`);
  });

  it('uses the CA for npm and the download without any Debian mirror, and gives apt nothing', () => {
    const text = dockerfile({ mirrorCa: parsed(ROOT_CA) });
    expect(text).toContain('NODE_EXTRA_CA_CERTS=');
    expect(text).toContain('--cacert');
    expect(text).not.toContain('apt.conf.d');
    expect(text).not.toContain('Acquire::');
  });

  it('is another recipe for each mirror and for another CA', () => {
    const recipes = [
      {},
      { nodeImageMirror: NODE },
      { debianMirror: DEBIAN },
      { debianMirror: HTTP_DEBIAN },
      { mirrorCa: parsed(ROOT_CA) },
      { mirrorCa: parsed(SECOND_CA) },
    ].map((more) => agentBaseRecipe(dockerfile(more)));
    expect(new Set(recipes).size).toBe(recipes.length);
  });
});

describe('where a failed build with mirrors says it fetched from', () => {
  it('says nothing without any', () => {
    expect(mirrorReport(PUBLIC_SOURCES)).toBe('');
  });

  it('names each source and its setting, those not set too', () => {
    const report = mirrorReport(sources({ nodeImageMirror: NODE, mirrorCa: parsed(ROOT_CA) }));
    expect(report).toContain(`- Node image: ${NODE}:24-bookworm-slim@sha256:`);
    expect(report).toContain('(DEVAILOOP_NODE_IMAGE_MIRROR)');
    expect(report).toContain("- Debian packages: Debian's own servers (DEVAILOOP_DEBIAN_MIRROR not set)");
    expect(report).toContain('- npm packages: https://registry.npmjs.org (DEVAILOOP_NPM_REGISTRY not set)');
    expect(report).toContain('- Extra CA certificates: 1 (DEVAILOOP_MIRROR_CA)');
    expect(report).toContain('built before stays in use');
  });
});
