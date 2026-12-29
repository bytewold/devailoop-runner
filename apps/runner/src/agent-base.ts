import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AGENT_BASE_IMAGE } from '@devailoop/runner-shared';
import { DEFAULT_NPM_REGISTRY, PUBLIC_SOURCES, type BaseSources } from './mirrors';

/** The platforms of Claude Code that agent-base can be built for, by the architecture BuildKit names them with. */
export const CLAUDE_PLATFORMS = { amd64: 'linux-x64', arm64: 'linux-arm64' } as const;

/** What the worker asks for: the Claude Code version, and the npm integrity of its package for each platform. */
export interface EnsureBaseImageInput {
  sdkVersion: string;
  integrity: Record<(typeof CLAUDE_PLATFORMS)[keyof typeof CLAUDE_PLATFORMS], string>;
}

/** The recipe's own files, which the runner carries beside its code (like seccomp/agent.json). */
export const AGENT_BASE_CONTEXT = fileURLToPath(new URL('../agent-base/', import.meta.url));

const SDK_PACKAGE = 'claude-agent-sdk';

/** What agent-base is built on: Node 24 on Debian, as the worker's image is. */
export const NODE_BASE_IMAGE =
  'node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8';

/** The labels that say what an agent-base was built from. */
export const SDK_VERSION_LABEL = 'devailoop.agent-base.sdk-version';
export const RECIPE_LABEL = 'devailoop.agent-base.recipe';

/** Semantic Versioning 2.0: no leading `v`, no leading zeros, an optional pre-release and no build metadata. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
/** What npm prints as `integrity` for a tarball: sha512 in base64 (64 bytes, so 86 characters and `==`). */
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** Why a request is refused, or null. Only what passes is ever written into the Dockerfile. */
export function ensureBaseImageProblem(input: unknown): string | null {
  const { sdkVersion, integrity } = (input ?? {}) as { sdkVersion?: unknown; integrity?: unknown };
  if (typeof sdkVersion !== 'string' || sdkVersion.length > 64 || !SEMVER.test(sdkVersion))
    return 'sdkVersion must be a version such as 1.2.3 (semver, with no leading "v" and no build metadata)';
  if (typeof integrity !== 'object' || integrity === null || Array.isArray(integrity))
    return 'integrity must give the npm integrity of each platform';
  const given = Object.keys(integrity).sort();
  const wanted = Object.values(CLAUDE_PLATFORMS).sort();
  if (given.join() !== wanted.join()) return `integrity must name exactly ${wanted.join(' and ')}`;
  for (const [platform, hash] of Object.entries(integrity as Record<string, unknown>))
    if (typeof hash !== 'string' || !INTEGRITY.test(hash))
      return `the integrity for ${platform} must be an npm sha512-… hash`;
  return null;
}

/** The mirrors' certificate and, for apt and curl, the public authorities and it. Root's, and nobody else writes it. */
const MIRROR_DIR = '/usr/local/share/devailoop-mirror';
/** Not under /usr/local/share/ca-certificates: update-ca-certificates would then trust it for every site. */
const MIRROR_CA_FILE = `${MIRROR_DIR}/ca.pem`;
const MIRROR_BUNDLE_FILE = `${MIRROR_DIR}/bundle.pem`;
/** The public authorities the node image's own Node carries, with the mirrors' one: what apt trusts before ca-certificates is installed. */
const FIRST_BUNDLE = `node -e 'const fs=require("fs"),dir="${MIRROR_DIR}/"; fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(dir+"bundle.pem",require("tls").rootCertificates.concat(fs.existsSync(dir+"ca.pem")?fs.readFileSync(dir+"ca.pem","utf8"):[]).join("\\n"))'`;

/** A file written by the Dockerfile itself. `content` ends with a new line, and has no line that is `name`. */
const heredoc = (name: string, path: string, content: string) =>
  `COPY --chmod=644 <<'${name}' ${path}\n${content}${name}\n`;

/** Debian's sources as the node image has them, with the mirrors' addresses; signatures are checked with Debian's own key. */
function debianSources({ main, security }: { main: string; security: string }): string {
  const stanza = (uri: string, suites: string) =>
    `Types: deb\nURIs: ${uri}\nSuites: ${suites}\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n`;
  return `${stanza(main, 'bookworm bookworm-updates')}\n${stanza(security, 'bookworm-security')}`;
}

/** What the Dockerfile adds for Debian mirrors and a CA; every part is empty without them. */
function mirrorSteps({ debianMirror, mirrorCa }: BaseSources) {
  const httpsHosts = [
    ...new Set(
      Object.values(debianMirror ?? {})
        .filter((mirror) => mirror.startsWith('https://'))
        .map((mirror) => new URL(mirror).hostname),
    ),
  ];
  const trust = httpsHosts.length > 0 ? `-o Acquire::https::CaInfo=${MIRROR_BUNDLE_FILE} ` : '';
  const before = [
    // The folder is made first: COPY would make it with the file's mode, 644, and then only root could open it, not
    // apt's own user and not the agent.
    mirrorCa ? `RUN mkdir -p ${MIRROR_DIR}\n${heredoc('DEVAILOOP_CA', MIRROR_CA_FILE, mirrorCa.pem)}` : '',
    debianMirror
      ? heredoc('DEVAILOOP_SOURCES', '/etc/apt/sources.list.d/debian.sources', debianSources(debianMirror))
      : '',
  ].join('');
  const after: string[] = [];
  if (mirrorCa) {
    after.push(`RUN cat /etc/ssl/certs/ca-certificates.crt ${MIRROR_CA_FILE} > ${MIRROR_BUNDLE_FILE}\n`);
    // Only apt, and only for the mirrors' hosts, keeps trusting it: Environments run apt-get on this image.
    if (httpsHosts.length > 0)
      after.push(
        heredoc(
          'DEVAILOOP_APT',
          '/etc/apt/apt.conf.d/90devailoop-mirror',
          httpsHosts.map((host) => `Acquire::https::${host}::CaInfo "${MIRROR_BUNDLE_FILE}";\n`).join(''),
        ),
      );
  } else if (httpsHosts.length > 0) {
    // ca-certificates is installed by now.
    after.push(`RUN rm -rf ${MIRROR_DIR}\n`);
  }
  return {
    before,
    prepare: `${debianMirror ? 'rm -f /etc/apt/sources.list \\\n && ' : ''}${trust ? `${FIRST_BUNDLE} \\\n && ` : ''}`,
    // apt-get update only warns about an archive it could not fetch, and the image would miss its updates.
    update: `${debianMirror ? '-o APT::Update::Error-Mode=any ' : ''}${trust}`,
    install: trust,
    after: after.join(''),
  };
}

/**
 * The Dockerfile of devailoop-agent-base: what the Agent's sessions run in, kept small and free of
 * DevAILoop's own code. Claude Code's binary is the SDK's platform package for the architecture
 * being built, fetched from npm and checked against the integrity before anything is installed.
 * `sources` names the mirrors everything comes from, and the CA they are trusted with; the integrities and the node
 * image's digest are the same for a mirror. Without them the text is the same as before there were any, so that an
 * image already built stays as it is.
 */
export function agentBaseDockerfile(input: EnsureBaseImageInput, sources: BaseSources = PUBLIC_SOURCES): string {
  const { sdkVersion, integrity } = input;
  const { npmRegistry: registry, mirrorCa } = sources;
  const mirrors = mirrorSteps(sources);
  // npm ci then takes the lockfile's registry.npmjs.org packages from the mirror. Left out for the default, so
  // that its recipe, and with it an image already built, stays as it is.
  const toolsRegistry = registry === DEFAULT_NPM_REGISTRY ? '' : ` --registry='${registry}'`;
  const tarball = (platform: string) =>
    `${registry}/@anthropic-ai/${SDK_PACKAGE}-${platform}/-/${SDK_PACKAGE}-${platform}-${sdkVersion}.tgz`;
  const arm = (arch: string, platform: keyof typeof integrity) =>
    `${arch}) url='${tarball(platform)}'; integrity='${integrity[platform]}';;`;
  return `FROM ${nodeImage(sources)}
ARG TARGETARCH
${mirrors.before}# git for working copies; bubblewrap and socat are what the Agent's sandbox is built on.
# python3-minimal because the Agent reaches for \`python3 -\` to script edits; a Project that
# needs pip, venv or the full standard library adds them in its Environment.
RUN ${mirrors.prepare}apt-get ${mirrors.update}update \\
 && apt-get ${mirrors.install}install -y --no-install-recommends git bubblewrap socat ripgrep ca-certificates procps curl python3-minimal tini \\
 && rm -rf /var/lib/apt/lists/*
${mirrors.after}# pnpm and srt from a lockfile: npm ci stops when a package does not match the integrity in it.
COPY tools /usr/local/lib/devailoop-tools
RUN ${mirrorCa ? `NODE_EXTRA_CA_CERTS=${MIRROR_CA_FILE} ` : ''}npm ci --ignore-scripts --prefix /usr/local/lib/devailoop-tools${toolsRegistry} \\
 && ln -s /usr/local/lib/devailoop-tools/node_modules/.bin/pnpm /usr/local/lib/devailoop-tools/node_modules/.bin/pnpx /usr/local/lib/devailoop-tools/node_modules/.bin/srt /usr/local/bin/
# The same uid as the worker's agent user, so both can work on the files in /data. The runner
# makes /var/lib/devailoop-sandbox Claude Code's TMPDIR (SANDBOX_TMPDIR), so the sandbox's own
# sockets are kept there, out of /tmp and out of every command's reach. The runner's sandbox
# check refuses an image without it.
RUN useradd --uid 1001 --create-home --shell /bin/bash agent \\
 && mkdir /data && chown agent:agent /data \\
 && mkdir -p /var/lib/devailoop-sandbox && chown agent:agent /var/lib/devailoop-sandbox && chmod 700 /var/lib/devailoop-sandbox
# Claude Code ${sdkVersion}: the SDK's native binary, taken from npm only if the tarball is the one the integrity names.
RUN case "$TARGETARCH" in \\
 ${arm('amd64', 'linux-x64')} \\
 ${arm('arm64', 'linux-arm64')} \\
 *) echo "no Claude Code for $TARGETARCH" >&2; exit 1;; \\
 esac \\
 && curl -fsSL --retry 3 ${mirrorCa ? `--cacert ${MIRROR_BUNDLE_FILE} ` : ''}-o /tmp/claude.tgz "$url" \\
 && node -e 'const h="sha512-"+require("crypto").createHash("sha512").update(require("fs").readFileSync("/tmp/claude.tgz")).digest("base64"); if (h !== process.argv[1]) { console.error("the tarball does not match its integrity hash"); process.exit(1); }' "$integrity" \\
 && mkdir /tmp/claude-package && tar -xzf /tmp/claude.tgz -C /tmp/claude-package --strip-components=1 package/claude \\
 && install -m 755 /tmp/claude-package/claude /usr/local/bin/claude \\
 && rm -rf /tmp/claude.tgz /tmp/claude-package
# Starts a display that works inside the sandbox, for Projects that need one. Xvfb itself is
# not here, to keep the image small: a Project's Environment adds it (docs/agent-containers.md,
# "Xvfb in the Environment").
COPY --chmod=755 devailoop-display /usr/local/bin/devailoop-display
# The published-port forward's listener and the BASH_ENV file that starts it, used only when a container runtime has the forward on.
COPY --chmod=755 devailoop-ports /usr/local/bin/devailoop-ports
COPY --chmod=644 devailoop-ports.sh /usr/local/lib/devailoop-ports.sh
USER agent
CMD ["claude", "--version"]
`;
}

/** What names a build of agent-base: its Dockerfile and the files it copies. Equal recipes give the same image. */
export function agentBaseRecipe(dockerfile: string, contextDir: string = AGENT_BASE_CONTEXT): string {
  const hash = createHash('sha256').update(dockerfile);
  for (const file of [
    'devailoop-display',
    'devailoop-ports',
    'devailoop-ports.sh',
    'tools/package.json',
    'tools/package-lock.json',
  ]) {
    hash.update('\0').update(readFileSync(`${contextDir}${file}`));
  }
  return hash.digest('hex');
}

/** The `docker buildx build` arguments for one build of agent-base; the Dockerfile comes on stdin. */
export function agentBaseBuildArgs(input: {
  builder: string;
  tag: string;
  sdkVersion: string;
  recipe: string;
  contextDir?: string;
}): string[] {
  return [
    'buildx',
    'build',
    '--builder',
    input.builder,
    '--load',
    '--progress=plain',
    '--label',
    `${SDK_VERSION_LABEL}=${input.sdkVersion}`,
    '--label',
    `${RECIPE_LABEL}=${input.recipe}`,
    '--tag',
    input.tag,
    '--file',
    '-',
    input.contextDir ?? AGENT_BASE_CONTEXT,
  ];
}

/** The node image the build starts from: the runner's own tag and digest, so a mirror cannot change what is in it. */
export function nodeImage({ nodeImageMirror }: BaseSources): string {
  return nodeImageMirror ? `${nodeImageMirror}${NODE_BASE_IMAGE.slice(NODE_BASE_IMAGE.indexOf(':'))}` : NODE_BASE_IMAGE;
}

/**
 * Added to why a build failed when a mirror or a CA is set: where each part came from, those not set included, since
 * a forgotten one is a likely cause. Empty without any, so that the reasons then stay as they are.
 */
export function mirrorReport(sources: BaseSources): string {
  const { npmRegistry, nodeImageMirror, debianMirror, mirrorCa } = sources;
  if (npmRegistry === DEFAULT_NPM_REGISTRY && !nodeImageMirror && !debianMirror && !mirrorCa) return '';
  const from = (name: string, set: string | undefined, otherwise: string) =>
    set ? `${set} (${name})` : `${otherwise} (${name} not set)`;
  return [
    '',
    'This build fetched from:',
    `- Node image: ${from('DEVAILOOP_NODE_IMAGE_MIRROR', nodeImageMirror && nodeImage(sources), 'Docker Hub')}`,
    `- Debian packages: ${from('DEVAILOOP_DEBIAN_MIRROR', debianMirror?.main, "Debian's own servers")}`,
    `- Debian security updates: ${from('DEVAILOOP_DEBIAN_SECURITY_MIRROR', debianMirror?.security, "Debian's own servers")}`,
    `- npm packages: ${from('DEVAILOOP_NPM_REGISTRY', npmRegistry === DEFAULT_NPM_REGISTRY ? undefined : npmRegistry, npmRegistry)}`,
    `- Extra CA certificates: ${from('DEVAILOOP_MIRROR_CA', mirrorCa && String(mirrorCa.certificates.length), 'none')}`,
    'If the error above names one of these addresses, check that this host can reach it. See "Building from mirrors" in docs/agent-containers.md.',
    `A ${AGENT_BASE_IMAGE} built before stays in use, with the mirrors and certificates it was built with: these settings are not in effect until a build succeeds.`,
  ].join('\n');
}

export const candidateBaseTag = (suffix: string) => `${AGENT_BASE_IMAGE}:candidate-${suffix}`;
