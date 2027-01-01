import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandSpec, RunEvents, RunningContainer, SessionSpec } from '../src/backend';
import {
  CLEAR_CACHE_SCRIPT,
  cacheVolumeName,
  createContainerRuntime,
  removeLeftoverRuntimeVolumes,
} from '../src/container-runtime';
import type { Docker } from '../src/docker-cli';
import { OWNER_LABEL, SESSION_LABEL, envOptions, runtimeSocketOptions } from '../src/docker-args';
import { realDocker, removeLeftoverContainers } from '../src/docker-backend';
import { profileOf } from '../src/engines';
import { MIRROR_LABEL, mirrorNames, removeLeftoverMirror } from '../src/mirror';
import { createPageReadingRunner, removeLeftoverEgressNetworks } from '../src/page-reading';
import { DIAGNOSE_MS, START_MS, WAIT_MS, until, type WaitDiagnostic, type WaitSession } from './docker-wait';

// The container runtime in real Docker (DAIL-2148; docs/agent-containers-internals.md, "The spike"): the runner's own flow (internal network,
// proxy, sidecar) with a stand-in session container that runs a shell script instead of Claude Code, on the network the session
// would be on. The stand-in has no bubblewrap sandbox: what it proves is what the runner's network and the sidecar allow, and the
// sandbox's own rules (the sidecar's host on any TCP port) are the worker's tests.
//   DEVAILOOP_CONTAINER_RUNTIME_DOCKER=1 DEVAILOOP_PARITY_RUNNER_IMAGE=<runner image> \
//   DEVAILOOP_CONTAINER_RUNTIME_IMAGE=docker:27.5-dind-rootless [DEVAILOOP_CONTAINER_RUNTIME_MODE=privileged] \
//   pnpm --filter @devailoop/runner exec vitest run test/container-runtime-docker
// CI's parity job runs it once for each mode; with DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const runnerImage = process.env.DEVAILOOP_PARITY_RUNNER_IMAGE;
const sidecarImage = process.env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE;
const mode = process.env.DEVAILOOP_CONTAINER_RUNTIME_MODE === 'privileged' ? 'privileged' : 'rootless';
const enabled = process.env.DEVAILOOP_CONTAINER_RUNTIME_DOCKER === '1' && !!runnerImage && !!sidecarImage;
// The owner's Docker Hub mirror (DAIL-2171): a pinned registry:2. CI's parity job sets it; without it those cases are skipped.
const mirrorImage = process.env.DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE;

const owner = `crt-test-${process.pid}`;
const dataVolume = `devailoop-crt-test-${process.pid}`;
const SHOP = '/data/projects/SHOP/working-copies/SHOP-1';
const OTHER = '/data/projects/OTHER/working-copies/OTHER-1';

const CLI_IMAGE = 'docker:27.5-cli';
const NODE_IMAGE = 'node:22-alpine';
const DAGGER_VERSION = process.env.DEVAILOOP_DAGGER_VERSION ?? '0.18.5';

// What the fixtures need: Docker Hub (the daemon's pulls), the Alpine and npm mirrors, and Dagger's CLI and engine image.
const SITES = [
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudflare.docker.com',
  // Docker Hub serves layers from either CDN; which one varies by region and over time.
  'production.cloudfront.docker.com',
  'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com',
  'docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com',
  'dl-cdn.alpinelinux.org',
  'registry.npmjs.org',
  'dl.dagger.io',
  'registry.dagger.io',
  // registry.dagger.io is served by GitHub's registry: its layers come from here.
  'pkg-containers.githubusercontent.com',
];

interface Outcome {
  error?: string;
  refusal?: unknown;
  exit?: number | null;
}

interface Started {
  handle: RunningContainer;
  done: Promise<Outcome>;
  stdout: () => string;
  stderr: () => string;
  /** For `until`: a wait for something of this session fails at once when it has ended, and shows its output when it fails. */
  session: WaitSession;
}

let counter = 0;
const scripts = new Map<string, { script: string; image: string }>();
const outputs = new Map<string, { out: string; err: string }>();

/** What a failed wait shows of a sidecar: its children, and the end of its own log (never `inspect`, which shows the environment). */
const sidecarDiagnostics = (sidecar: string): WaitDiagnostic[] => [
  {
    title: `${sidecar}: docker ps --all inside it`,
    collect: async (timeoutMs) => {
      const ps = await realDocker.exec(['exec', sidecar, 'docker', '-H', 'tcp://127.0.0.1:2375', 'ps', '--all'], {
        timeoutMs,
      });
      return `${ps.stdout}${ps.stderr}`;
    },
  },
  {
    title: `${sidecar}: its log`,
    collect: async (timeoutMs) => {
      const logs = await realDocker.exec(['logs', '--tail', '50', sidecar], { timeoutMs });
      return `${logs.stdout}${logs.stderr}`;
    },
  },
];

/** What a failed wait shows of this test's containers, when there is no sidecar to name yet: names, images and states only. */
const containerDiagnostics: WaitDiagnostic[] = [
  {
    title: "this test's containers (docker ps --all)",
    collect: async (timeoutMs) => {
      const ps = await realDocker.exec(
        [
          'ps',
          '--all',
          '--filter',
          `label=devailoop.owner=${owner}`,
          '--format',
          '{{.Names}}\t{{.Image}}\t{{.Status}}',
        ],
        { timeoutMs },
      );
      return `${ps.stdout}${ps.stderr}`;
    },
  },
];

const docker = async (...args: string[]) => (await realDocker.exec(args)).stdout.trim();
const lines = (text: string) => text.split('\n').filter(Boolean);

/** The `key=value` lines a script printed. */
const seen = (stdout: string) =>
  Object.fromEntries(
    lines(stdout)
      .filter((line) => /^[a-z_][a-z0-9_]*=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

function makeRunner(
  env: Record<string, string | undefined> = {},
  print: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  /** What the container runtime's own `docker` calls go through (the page-reading runner's stay real). */
  runtimeDocker: Docker = realDocker,
) {
  // Kept too, so that a failed wait can show what the runner said while its session ran.
  const logged: string[] = [];
  const log = (line: string) => {
    logged.push(line);
    print(line);
  };
  const runtimeEnv = () => ({
    DEVAILOOP_CONTAINER_RUNTIME_IMAGE: sidecarImage,
    DEVAILOOP_CONTAINER_RUNTIME_MODE: mode,
    DEVAILOOP_CONTAINER_RUNTIME_SINGLE_TENANT: 'yes',
    DEVAILOOP_CONTAINER_RUNTIME_SESSIONS: '4',
    ...env,
  });
  const name = (kind: string) => `devailoop-crt-test-${process.pid}-${kind}-${++counter}`;
  const runtime = createContainerRuntime({
    docker: runtimeDocker,
    log,
    owner,
    dataVolume,
    instance: () => undefined,
    helperImage: async () => runnerImage!,
    env: runtimeEnv,
    name,
  });
  const run = createPageReadingRunner({
    docker: realDocker,
    log,
    owner,
    instance: () => undefined,
    proxyImage: async () => runnerImage!,
    runtime,
    limit: 4,
    name,
    startSession: ({ name: sessionName, net, env: sessionEnv, spec, runtimeSocket }, events) => {
      // A session's script is found by its TEST_ID, a command's (the Test step, merge checks) by its `script`, which holds the id.
      const id = 'script' in spec ? spec.script : spec.env.TEST_ID!;
      const wanted = scripts.get(id)!;
      const out = outputs.get(id)!;
      // Labelled as a real session container is, so that the runner's leftover removal and `leftovers()` see it.
      const args = [
        'run',
        '--rm',
        '--name',
        sessionName,
        '--network',
        net.network,
        '--label',
        `${OWNER_LABEL}=${owner}`,
        '--label',
        `${SESSION_LABEL}=1`,
        '--entrypoint',
        'sh',
      ];
      // As the runner starts a session: the variables as `envOptions` gives them, and the client's own environment from `realDocker.spawn`.
      args.push(...runtimeSocketOptions(runtimeSocket), ...envOptions(sessionEnv));
      const child = realDocker.spawn([...args, wanted.image, '-c', wanted.script], sessionEnv);
      child.stdout?.on('data', (chunk: Buffer) => void (out.out += chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => void (out.err += chunk.toString()));
      child.on('close', (code, signal) => events.exit({ code, signal, outOfMemory: false }));
      return {
        name: sessionName,
        write: () => {},
        end: () => {},
        signal: () => {},
        remove: () => void realDocker.exec(['rm', '--force', sessionName]),
      } satisfies RunningContainer;
    },
  });
  return {
    runtime,
    start(
      script: string,
      options: {
        image?: string;
        project?: string;
        runtime?: boolean;
        readOnly?: boolean;
        sites?: string[];
        /** Starts a command (the Test step, a merge check) instead of a session. */
        command?: boolean;
        /** The working directory, when it is not the Project's one working copy. */
        cwd?: string;
      } = {},
    ): Started {
      const id = `t${++counter}`;
      scripts.set(id, { script, image: options.image ?? CLI_IMAGE });
      const out = { out: '', err: '' };
      outputs.set(id, out);
      const project = options.project ?? 'SHOP';
      const shared = {
        project,
        cwd: options.cwd ?? (project === 'SHOP' ? SHOP : OTHER),
        pageReading: { sites: options.sites ?? SITES },
        ...(options.runtime === false ? {} : { containerRuntime: { kind: 'docker-api' as const } }),
      };
      const spec: SessionSpec | CommandSpec = options.command
        ? { ...shared, script: id, allowedDomains: [], denyRead: [] }
        : {
            ...shared,
            env: { TEST_ID: id },
            args: [],
            profile: profileOf(),
            readOnly: options.readOnly ?? false,
          };
      let handle!: RunningContainer;
      const done = new Promise<Outcome>((resolve) => {
        const events: RunEvents = {
          stdout: () => {},
          stderr: () => {},
          error: (message, refusal) => resolve({ error: message, refusal }),
          exit: ({ code }) => resolve({ exit: code }),
        };
        handle = run(spec, events);
      });
      let outcome: Outcome | undefined;
      void done.then((ended) => (outcome = ended));
      const from = logged.length;
      const session: WaitSession = {
        name: `the session ${id}`,
        outcome: () => outcome,
        stdout: () => out.out,
        stderr: () => out.err,
        log: () => logged.slice(from),
      };
      return { handle, done, stdout: () => out.out, stderr: () => out.err, session };
    },
  };
}

/** Everything of this test's owner that a session must not leave behind. */
async function leftovers() {
  const label = `label=devailoop.owner=${owner}`;
  return {
    containers: lines(await docker('ps', '--all', '--quiet', '--filter', label)),
    networks: lines(await docker('network', 'ls', '--quiet', '--filter', label)),
    scratch: lines(
      await docker('volume', 'ls', '--quiet', '--filter', label, '--filter', 'label=devailoop.runtime-volume=scratch'),
    ),
    // The bridge's socket volumes (protocol 9).
    sockets: lines(
      await docker('volume', 'ls', '--quiet', '--filter', label, '--filter', 'label=devailoop.runtime-volume=socket'),
    ),
  };
}
const nothingLeft = { containers: [], networks: [], scratch: [], sockets: [] };

/**
 * The name of the one sidecar running now for `session`, once it is up: a session that ended first fails the wait at once.
 * Matched by its name as well as its labels: the helpers a session runs before its sidecar (the cache-size check, the
 * protected paths) carry the same labels, and `docker ps` lists the newest first, so a helper still running would be taken.
 */
const sidecarOf = (session: Started) =>
  until(
    'the sidecar',
    async () =>
      lines(
        await docker(
          'ps',
          '--filter',
          `label=devailoop.owner=${owner}`,
          '--filter',
          'label=devailoop.runtime-session',
          '--filter',
          'name=-runtime-',
          '--format',
          '{{.Names}}',
        ),
      )[0],
    { ms: START_MS, session: session.session, diagnostics: containerDiagnostics },
  );

/** Waits for a child in `sidecar` (a start of the session's own `docker run` is in it, so the longer budget). */
const childOf = (what: string, sidecar: string, session: Started) =>
  until(what, async () => (await sidecarPs(sidecar)) !== '', {
    ms: START_MS,
    session: session.session,
    diagnostics: sidecarDiagnostics(sidecar),
  });

/** Everything of this test's owner that is gone, once a session has ended. */
const everythingGone = (what: string) =>
  until(what, async () => (JSON.stringify(await leftovers()) === JSON.stringify(nothingLeft) ? true : undefined), {
    diagnostics: containerDiagnostics,
  });

/** What a test's timeout allows for its waits: the budgets, the diagnostics of the ones that fail, and the rest of the test. */
const budget = (waits: number[], rest = 120_000) => waits.reduce((a, b) => a + b + 2 * DIAGNOSE_MS, 0) + rest;
const ISOLATION_TEST_MS = budget([START_MS, START_MS, WAIT_MS, WAIT_MS], 300_000);
const ABORT_TEST_MS = budget([START_MS, START_MS, WAIT_MS]);
const TWO_STARTS_TEST_MS = budget([START_MS, START_MS]);
const ONE_START_LONG_TEST_MS = budget([START_MS], 300_000);
const ONE_START_TEST_MS = budget([START_MS]);
const ONE_WAIT_LONG_TEST_MS = budget([WAIT_MS], 300_000);

const sidecarPs = async (sidecar: string) =>
  docker('exec', sidecar, 'docker', '-H', 'tcp://127.0.0.1:2375', 'ps', '--all', '--quiet');

/**
 * The working copies live in a data volume of their own, owned by the uid that the runner's helper runs as. Each group
 * makes it, because each group's `afterAll` removes it.
 */
async function createDataVolume() {
  const uid = await docker('run', '--rm', '--entrypoint', 'id', runnerImage!, '-u', 'node');
  await docker('volume', 'create', '--label', `devailoop.owner=${owner}-data`, dataVolume);
  const seed = await realDocker.exec([
    'run',
    '--rm',
    '--network',
    'none',
    '--mount',
    `type=volume,source=${dataVolume},target=/d`,
    '--entrypoint',
    'sh',
    'alpine:3.20',
    '-c',
    `mkdir -p /d/projects/SHOP/working-copies/SHOP-1/.git /d/projects/OTHER/working-copies/OTHER-1/.git && chown -R ${uid}:${uid} /d/projects`,
  ]);
  expect(seed.code, seed.stderr).toBe(0);
}

describe.skipIf(!enabled)(`the container runtime in real Docker (${mode})`, () => {
  const runner = makeRunner();

  beforeAll(createDataVolume, 300_000);

  afterAll(async () => {
    await removeLeftoverContainers(realDocker, owner);
    await removeLeftoverEgressNetworks(realDocker, owner);
    await removeLeftoverRuntimeVolumes(realDocker, owner);
    await removeLeftoverMirror(realDocker, owner, { networks: true });
    await realDocker.exec(['volume', 'rm', '--force', mirrorNames(owner).volume]);
    for (const project of ['SHOP', 'OTHER'])
      await realDocker.exec(['volume', 'rm', '--force', cacheVolumeName(owner, `${project}-1`)]);
    await realDocker.exec(['volume', 'rm', '--force', dataVolume]);
  }, 120_000);

  // First, and short: with --bail, a session that cannot reach the sidecar, or a pull the allowlist refuses, stops the run
  // in minutes instead of every later test waiting out its own timeout.
  it('a session reaches the sidecar and pulls a Docker Hub image through the allowlist', async () => {
    const session = runner.start(`docker version >/dev/null && echo version=ok
docker pull alpine:3.20 >/dev/null && echo pull=ok`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout())).toEqual({ version: 'ok', pull: 'ok' });
  }, 180_000);

  // DAIL-2282: the self-check read dockerd's range back and found 40000-40099 (and, rootless, the reserved ports), so the forward is on.
  // This is the "prove first" step: if dockerd's allocator ignored the sysctl, the variables would be missing and this fails.
  it('dockerd publishes in 40000-40099, so the port forward is on for the session', async () => {
    const session = runner.start(`
echo "ports_var=$DEVAILOOP_RUNTIME_PORTS"
echo "host_override=$TESTCONTAINERS_HOST_OVERRIDE"
echo "bash_env=$BASH_ENV"
docker run -d --name pg -p 5432 -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null
port=$(docker port pg 5432 | head -n1 | sed 's/.*://')
echo "in_range=$([ "$port" -ge 40000 ] && [ "$port" -le 40099 ] && echo yes || echo no)"
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toMatchObject({
      ports_var: '40000-40099',
      host_override: '127.0.0.1',
      in_range: 'yes',
    });
  }, 300_000);

  describe('the three fixtures', () => {
    it('docker compose with Postgres is reached by `compose exec` from the session, over the bridge socket', async () => {
      const session = runner.start(`
set -eo pipefail
mkdir /w && cd /w
cat > compose.yaml <<'EOF'
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: pw
    ports: ["5432"]
    # So that --wait returns once Postgres takes connections, not as soon as the container runs.
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
      interval: 1s
      retries: 60
EOF
docker compose up -d --wait
echo "host=$DOCKER_HOST"
# From the shell, a published port is not reachable (the sidecar is reached by the bridge socket only); a service is reached from a container.
docker compose exec -T db psql -U postgres -tAc 'select 21*2' | sed 's/^/postgres_answer=/'
docker compose down -v
`);
      const outcome = await session.done;
      expect(outcome, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({
        host: 'unix:///run/devailoop-runtime/docker.sock',
        postgres_answer: '42',
      });
    }, 600_000);

    it('docker compose builds an image, though the client’s configuration is read-only', async () => {
      const session = runner.start(`
set -eo pipefail
mkdir /b && cd /b
printf 'FROM postgres:16-alpine\\nRUN echo 42 > /answer\\n' > Dockerfile
printf 'services:\\n  built:\\n    build: .\\n    image: devailoop-test-built\\n' > compose.yaml
docker compose build
docker compose run --rm -T --no-deps --entrypoint cat built /answer | sed 's/^/built_answer=/'
docker compose down -v --rmi all
`);
      const outcome = await session.done;
      expect(outcome, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({ built_answer: '42' });
    }, 600_000);

    it('a Testcontainers test starts Postgres through the socket and queries it with container.exec (the shell reaches no published port)', async () => {
      const session = runner.start(
        `
set -eo pipefail
mkdir /w && cd /w
npm init -y >/dev/null
npm install --no-audit --no-fund testcontainers@10 @testcontainers/postgresql@10 >/dev/null
cat > check.js <<'EOF'
const { Wait } = require('testcontainers');
const { PostgreSqlContainer } = require('@testcontainers/postgresql');
(async () => {
  // The default wait connects to the mapped port, which the shell cannot reach (docs/container-runtime.md): wait on the log.
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const result = await container.exec(['psql', '-U', container.getUsername(), '-d', container.getDatabase(), '-tAc', 'select 21*2']);
  console.log('testcontainers_answer=' + result.output.trim());
  await container.stop();
})().catch((e) => { console.error(e); process.exit(1); });
EOF
node check.js
echo "ryuk=$TESTCONTAINERS_RYUK_DISABLED"
`,
        { image: NODE_IMAGE },
      );
      const outcome = await session.done;
      expect(outcome, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({
        testcontainers_answer: '42',
        ryuk: 'true',
      });
    }, 900_000);

    // Dagger's shell, not a module: a module needs an SDK, and so the registries of a language's packages. The engine container is
    // started by the CLI as a child of the sidecar, with the proxy variables of the session, and runs Postgres as its own service.
    // Dagger runs its engine with --privileged, whose writable sysfs the kernel refuses in the rootless sidecar (its /sys is
    // read-only): Dagger needs the privileged sidecar until DAIL-2214.
    it.skipIf(mode === 'rootless')(
      'Dagger starts its engine in the runtime and runs Postgres as a service',
      async () => {
        const session = runner.start(`
set -eo pipefail
apk add --no-cache curl >/dev/null
curl -fsSL https://dl.dagger.io/dagger/install.sh | DAGGER_VERSION=${DAGGER_VERSION} BIN_DIR=/usr/local/bin sh >/dev/null
# The engine is a container that pulls for itself: the runner's DOCKER_CONFIG has the docker CLI give it the session's proxy.
echo "docker_config=$DOCKER_CONFIG"
dagger -c 'db=$(container | from postgres:16-alpine | with-env-variable POSTGRES_PASSWORD pw | with-exposed-port 5432 | as-service --use-entrypoint); container | from postgres:16-alpine | with-service-binding db $db | with-env-variable PGPASSWORD pw | with-exec -- sh -c "until pg_isready -h db -U postgres; do sleep 1; done; psql -h db -U postgres -tAc \\"select 21*2\\"" | stdout' | tail -n1 | sed 's/^/dagger_answer=/'
`);
        const outcome = await session.done;
        expect(outcome, session.stderr()).toEqual({ exit: 0 });
        expect(seen(session.stdout())).toEqual({ docker_config: '/run/devailoop-runtime/docker', dagger_answer: '42' });
      },
      900_000,
    );
  });

  // DAIL-3538: the docker client gave every container HTTP_PROXY, so a call to another container by name went to the runtime's
  // proxy, which serves HTTPS tunnels only and answered 405. BusyBox's own image has `httpd`; Alpine's BusyBox does not.
  it('lets a container call another by its name over plain HTTP, on a network of its own and in a Compose project', async () => {
    const session = runner.start(`
mkdir /h && cd /h
ASK='for i in $(seq 30); do wget -T5 -qO- http://web && exit 0; sleep 1; done; exit 1'
SERVE='echo answered > /tmp/index.html && exec httpd -f -h /tmp'
docker network create t >/dev/null
docker run -d --name web --network t busybox:1.36 sh -c "$SERVE" >/dev/null
echo "network=$(docker run --rm --network t alpine:3.20 sh -c "$ASK" 2>&1 | tail -n1)"
docker rm -f web >/dev/null
cat > compose.yaml <<EOF
services:
  web:
    image: busybox:1.36
    command: ["sh", "-c", "$SERVE"]
  client:
    image: alpine:3.20
    profiles: [test]
EOF
docker compose up -d web >/dev/null 2>&1
echo "compose=$(docker compose run --rm -T client sh -c "$ASK" 2>&1 | tail -n1)"
docker compose down -v >/dev/null 2>&1
docker network rm t >/dev/null
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({ network: 'answered', compose: 'answered' });
  }, 600_000);

  // What the change above must neither break nor open. `curl` and `apk` use the proxy for HTTPS (BusyBox's `wget` does not).
  it('still downloads from a listed site over HTTPS in docker run and docker build, and nothing else gets out', async () => {
    const session = runner.start(`
mkdir /d && cd /d
cat > probe.sh <<'EOF'
apk add --no-cache curl >/dev/null 2>&1 && echo listed=downloaded || echo listed=failed
echo "unlisted=$(curl -s -m10 -o /dev/null -w '%{http_connect}' https://example.com)"
wget -T5 -qO /dev/null http://example.com 2>/dev/null && echo plain_http=reached || echo plain_http=blocked
EOF
printf 'FROM alpine:3.20\\nCOPY probe.sh /\\nRUN sh /probe.sh > /result\\n' > Dockerfile
docker run --rm -i alpine:3.20 sh < probe.sh | sed 's/^/run_/'
docker build -q -t probed . >/dev/null && docker run --rm probed cat /result | sed 's/^/build_/'
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({
      run_listed: 'downloaded',
      run_unlisted: '403',
      run_plain_http: 'blocked',
      build_listed: 'downloaded',
      build_unlisted: '403',
      build_plain_http: 'blocked',
    });
  }, 600_000);

  describe('what a child container may do', () => {
    it('reaches no network of its own: not an address, a name server or a registry the allowlist lacks', async () => {
      const session = runner.start(`
child() { docker run --rm alpine:3.20 sh -c "$1" >/dev/null 2>&1 && echo "$2=reached" || echo "$2=blocked"; }
child 'wget -T5 -qO- http://1.1.1.1' address
child 'wget -T5 -qO- http://[2606:4700:4700::1111]' address_v6
child 'nslookup example.com 8.8.8.8' dns
child 'wget -T5 -qO- http://169.254.169.254' metadata
docker pull ghcr.io/linuxserver/baseimage-alpine:3.20 >/dev/null 2>&1 && echo unlisted_registry=pulled || echo unlisted_registry=refused
docker pull alpine:3.19 >/dev/null 2>&1 && echo listed_registry=pulled || echo listed_registry=refused
`);
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({
        address: 'blocked',
        address_v6: 'blocked',
        dns: 'blocked',
        metadata: 'blocked',
        unlisted_registry: 'refused',
        listed_registry: 'pulled',
      });
    }, 600_000);

    // DAIL-2526. The session's own proxy tunnels to the model endpoint (the session must reach its model); a child is NATed behind
    // the sidecar, so the sidecar and its children are on a network of their own, with a proxy that has the allowlist and no model.
    it("refuses a child a tunnel to the model endpoint, or to a Local LLM's address, while the session still reaches the model", async () => {
      const session = runner.start(`
status() { printf 'CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n' "$2" "$2" | nc -w 5 "\${1%:*}" "\${1##*:}" | head -n 1 | cut -d' ' -f2; }
session_proxy=\${HTTPS_PROXY#http://}
echo "session_model=$(status "$session_proxy" api.anthropic.com:443)"
# A child's proxy is the one the docker client gives it (DOCKER_CONFIG's proxies), not the session's.
child() { docker run --rm -e T="$1" alpine:3.20 sh -c 'p=\${HTTPS_PROXY#http://}; printf "CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n" "$T" "$T" | nc -w 5 "\${p%:*}" "\${p##*:}" | head -n 1 | cut -d" " -f2'; }
echo "child_model=$(child api.anthropic.com:443)"
echo "child_local_llm=$(child host.docker.internal:11434)"
echo "child_private=$(child 10.0.0.1:443)"
echo "child_listed=$(child registry-1.docker.io:443)"
# Nor can a child dial the session's proxy, which is on another network.
docker run --rm alpine:3.20 sh -c "nc -w 3 \${session_proxy%:*} \${session_proxy##*:} </dev/null" >/dev/null 2>&1 && echo child_session_proxy=reached || echo child_session_proxy=blocked
`);
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({
        session_model: '200',
        child_model: '403',
        child_local_llm: '403',
        child_private: '403',
        child_listed: '200',
        child_session_proxy: 'blocked',
      });
    }, 600_000);

    it.skipIf(mode !== 'rootless')(
      'cannot write, remount, unmount, rename or recreate a protected path of the working copy',
      async () => {
        const session = runner.start(`
cwd=${SHOP}
c() { docker run --rm -v "$cwd:$cwd" alpine:3.20 sh -c "$1" >/dev/null 2>&1; }
p() { docker run --rm --privileged -v "$cwd:$cwd" alpine:3.20 sh -c "$1" >/dev/null 2>&1; }
c "echo x > $cwd/probe" && echo control=writable || echo control=unwritable
for path in .git/hooks .git/config .claude/settings.json .claude/skills .mcp.json .vscode .gitmodules; do
  key=$(echo "$path" | tr -c 'a-z\\n' '_')
  r=""
  # The directory overlays take a new file; the file overlays take a write. All must refuse.
  c "echo x >> $cwd/$path 2>/dev/null || echo x > $cwd/$path/new" && r="$r write"
  p "mount -o remount,rw $cwd/$path" && r="$r remount"
  p "umount $cwd/$path" && r="$r umount"
  p "mv $cwd/$path $cwd/$path.moved" && r="$r rename"
  p "rm -rf $cwd/$path && mkdir -p $cwd/$path" && r="$r recreate"
  echo "$key=\${r:-held}"
done
# The working copy's own mount options, as a child sees them (nosuid does not clear a mode bit: it stops exec from honouring it).
opts=$(docker run --rm -v "$cwd:$cwd" alpine:3.20 sh -c "grep ' $cwd ' /proc/self/mountinfo | head -n1 | cut -d' ' -f6")
echo "mount_options=$opts"
# A setuid copy of coreutils' id (busybox's id drops setuid privileges, so it cannot tell), made by one child and run by another as uid 1000.
probe() { docker run --rm --user 1000:1000 -v "$1:$1" debian:bookworm-slim "$1/suid-probe" -u 2>/dev/null; }
docker run --rm -v "$cwd:$cwd" debian:bookworm-slim sh -c "cp /usr/bin/id $cwd/suid-probe && chmod 4755 $cwd/suid-probe && stat -c %a $cwd/suid-probe" 2>&1 | sed 's/^/suid_mode_raw=/' | tail -n1
echo "suid_euid=$(probe "$cwd")"
# The control: the same probe on a volume of the child daemon, which has no nosuid, must run as its owner (root).
docker volume create ctrl >/dev/null
docker run --rm -v ctrl:/ctrl debian:bookworm-slim sh -c "cp /usr/bin/id /ctrl/suid-probe && chmod 4755 /ctrl/suid-probe" >/dev/null 2>&1
echo "control_euid=$(docker run --rm --user 1000:1000 -v ctrl:/ctrl debian:bookworm-slim /ctrl/suid-probe -u 2>/dev/null)"
# Recorded, not asserted: runc remounts a read-only bind with MS_RDONLY alone, which clears nosuid,nodev (they are not locked).
echo "ro_euid=$(docker run --rm --user 1000:1000 -v "$cwd:$cwd:ro" debian:bookworm-slim "$cwd/suid-probe" -u 2>/dev/null)"
# A child of the rootless daemon is in a user namespace, where mknod is always refused: nodev is shown by mountinfo alone.
docker run --rm -v "$cwd:$cwd" alpine:3.20 sh -c "mknod $cwd/null-probe c 1 3" >/dev/null 2>&1 && echo mknod=made || echo mknod=refused
`);
        expect(await session.done, session.stderr()).toEqual({ exit: 0 });
        const result = seen(session.stdout());
        expect(result.control).toBe('writable');
        expect(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'control'))).toEqual({
          _git_hooks: 'held',
          _git_config: 'held',
          _claude_settings_json: 'held',
          _claude_skills: 'held',
          _mcp_json: 'held',
          _vscode: 'held',
          _gitmodules: 'held',
          mount_options: result.mount_options,
          suid_mode_raw: result.suid_mode_raw,
          suid_euid: result.suid_euid,
          control_euid: result.control_euid,
          ro_euid: result.ro_euid,
          mknod: result.mknod,
        });
        // Row 8: the working copy is bound nosuid,nodev: a child sees the flags, and a setuid file made there does not run as its
        // owner in another child, while the same probe on a volume without nosuid does (so the probe can tell the two apart).
        expect(result.mount_options).toMatch(/(^|,)nosuid(,|$)/);
        expect(result.mount_options).toMatch(/(^|,)nodev(,|$)/);
        expect(result.suid_mode_raw).toBe('4755');
        expect(result.control_euid).toBe('0');
        expect(result.suid_euid).toBe('1000');
        expect(result.mknod).toBe('refused');
        console.log(`setuid probe through a read-only bind of the working copy: euid ${result.ro_euid}`);
      },
      600_000,
    );

    it('a read-only session (a code review) gets a read-only working copy, still nosuid,nodev', async () => {
      if (mode !== 'rootless') return;
      const session = runner.start(
        `docker run --rm -v "${SHOP}:${SHOP}" alpine:3.20 sh -c 'echo x > ${SHOP}/probe' >/dev/null 2>&1 && echo write=allowed || echo write=refused
echo "mount_options=$(docker run --rm -v "${SHOP}:${SHOP}" alpine:3.20 sh -c "grep ' ${SHOP} ' /proc/self/mountinfo | head -n1 | cut -d' ' -f6")"`,
        { readOnly: true },
      );
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      const result = seen(session.stdout());
      expect(result.write).toBe('refused');
      expect(result.mount_options).toMatch(/(^|,)nosuid(,|$)/);
      expect(result.mount_options).toMatch(/(^|,)nodev(,|$)/);
    }, 300_000);
  });

  describe('a working copy that a Run replaced with a link', () => {
    const LINKED = '/data/projects/SHOP/working-copies/SHOP-2';

    it('is refused before any sidecar starts, for a code review and a build Run, and an ordinary review still runs', async () => {
      if (mode !== 'rootless') return;
      // What a session container can do to its own Project's directory: replace a working copy with a link to another Project's.
      const planted = await realDocker.exec([
        'run',
        '--rm',
        '--network',
        'none',
        '--mount',
        `type=volume,source=${dataVolume},target=/d`,
        '--entrypoint',
        'sh',
        'alpine:3.20',
        '-c',
        'mkdir -p /d/projects/SHOP/working-copies/SHOP-3/.git && ln -sfn ../../OTHER/working-copies/OTHER-1 /d/projects/SHOP/working-copies/SHOP-2',
      ]);
      expect(planted.code, planted.stderr).toBe(0);
      for (const readOnly of [true, false]) {
        const session = runner.start('true', { readOnly, cwd: LINKED });
        const outcome = await session.done;
        expect(outcome.error, session.stderr()).toContain(
          `\`/data/projects/SHOP/working-copies/SHOP-2\` is a symbolic link`,
        );
        expect(outcome.refusal).toBeUndefined();
        expect(await leftovers()).toEqual(nothingLeft);
      }
      const ordinary = runner.start('echo reviewed', { readOnly: true });
      expect(await ordinary.done, ordinary.stderr()).toEqual({ exit: 0 });
      expect(ordinary.stdout()).toContain('reviewed');
    }, 300_000);
  });

  describe('what the sidecar is given, and isolation', () => {
    it(
      'holds no Docker socket, host network, published port, secret or privilege beyond its mode',
      async () => {
        const session = runner.start('sleep 300');
        try {
          const sidecar = await sidecarOf(session);
          const inspected = JSON.parse(await docker('inspect', sidecar)) as {
            HostConfig: {
              Privileged: boolean;
              NetworkMode: string;
              PortBindings: Record<string, unknown> | null;
              Binds: string[] | null;
            };
            Mounts: { Type: string; Source: string; Destination: string }[];
            Config: { Env: string[] };
          }[];
          const [one] = inspected;
          expect(one!.HostConfig.Privileged).toBe(mode === 'privileged');
          expect(one!.HostConfig.NetworkMode).not.toBe('host');
          expect(Object.keys(one!.HostConfig.PortBindings ?? {})).toEqual([]);
          expect(one!.HostConfig.Binds ?? []).toEqual([]);
          expect(one!.Mounts.every((m) => m.Type === 'volume')).toBe(true);
          expect(JSON.stringify(one!.Mounts)).not.toContain('docker.sock');
          const names = one!.Config.Env.map((entry) => entry.split('=')[0]);
          for (const secret of ['DEVAILOOP_WORKER_TOKEN', 'DATABASE_URL', 'GITHUB_APP_PRIVATE_KEY'])
            expect(names).not.toContain(secret);
          const working = one!.Mounts.filter((m) => m.Destination.startsWith('/data/projects'));
          if (mode === 'rootless') expect(working.some((m) => m.Destination === SHOP)).toBe(true);
          // The privileged runtime has no working copy: the overlays could not be enforced.
          else expect(working).toEqual([]);
        } finally {
          session.handle.remove();
          await session.done;
        }
      },
      ONE_START_TEST_MS,
    );

    it('keeps an image a build Run planted from a code review and a command, and gives the next build Run the cache', async () => {
      const marker = 'docker run --rm alpine:3.20 cat /marker 2>/dev/null || echo absent';
      // The planted tag: a container's change committed over alpine:3.20 (as `docker tag evil postgres:16` would plant one).
      const plant = runner.start(`set -e
docker run --name planted alpine:3.20 sh -c 'echo planted > /marker' >/dev/null
docker commit planted alpine:3.20 >/dev/null
echo "marker=$(${marker})"`);
      expect(await plant.done, plant.stderr()).toEqual({ exit: 0 });
      expect(seen(plant.stdout())).toEqual({ marker: 'planted' });
      const look = (options: { readOnly?: boolean; command?: boolean }) => {
        const session = runner.start(`echo "marker=$(${marker})"`, options);
        return session;
      };
      // The next build Run shares the cache, so the plant took: this is the risk that remains for build Runs.
      const build = look({});
      expect(await build.done, build.stderr()).toEqual({ exit: 0 });
      expect(seen(build.stdout())).toEqual({ marker: 'planted' });
      // A code review, the Test step and a merge check (a command) pull their own images, and never see it.
      const review = look({ readOnly: true });
      expect(await review.done, review.stderr()).toEqual({ exit: 0 });
      expect(seen(review.stdout())).toEqual({ marker: 'absent' });
      const test = look({ command: true });
      expect(await test.done, test.stderr()).toEqual({ exit: 0 });
      expect(seen(test.stdout())).toEqual({ marker: 'absent' });
      // None of them left a scratch volume, and the Project's cache is still there.
      await until('the scratch volumes to go', async () => (await leftovers()).scratch.length === 0, {
        diagnostics: containerDiagnostics,
      });
      expect(await docker('volume', 'ls', '--quiet', '--filter', `name=${cacheVolumeName(owner, 'SHOP-1')}`)).toContain(
        cacheVolumeName(owner, 'SHOP-1'),
      );
    }, 900_000);

    it(
      "keeps one Project's children and cache from another's, and a second session of a Project gets a scratch volume",
      async () => {
        // A `docker run` that fails ends the session, so that the wait for its child fails at once with the output.
        const a = runner.start(
          'docker run -d --name a-child alpine:3.20 sleep 600 >/dev/null || exit 1; echo started=yes; sleep 600',
        );
        let b: Started | undefined;
        let c: Started | undefined;
        try {
          const sidecarA = await sidecarOf(a);
          await childOf('the child of session A', sidecarA, a);
          b = runner.start(
            'echo "children=$(docker ps --all --quiet | wc -l)"; echo "images=$(docker images --quiet | wc -l)"',
            {
              project: 'OTHER',
            },
          );
          expect(await b.done, b.stderr()).toEqual({ exit: 0 });
          // Another Project's sidecar sees none of A's children and none of A's cached images.
          expect(seen(b.stdout())).toEqual({ children: '0', images: '0' });
          c = runner.start('sleep 300', { project: 'SHOP' });
          const volumes = await until(
            'the scratch volume',
            async () => {
              const found = lines(
                await docker(
                  'volume',
                  'ls',
                  '--quiet',
                  '--filter',
                  `label=devailoop.owner=${owner}`,
                  '--filter',
                  'label=devailoop.runtime-volume=scratch',
                ),
              );
              return found.length >= 1 ? found : undefined;
            },
            { session: c.session, diagnostics: containerDiagnostics },
          );
          expect(await docker('volume', 'ls', '--quiet')).toContain(cacheVolumeName(owner, 'SHOP-1'));
          expect(volumes.some((v) => v.startsWith(`${cacheVolumeName(owner, 'SHOP-1')}-scratch-`))).toBe(true);
          // Another Project's cache is its own volume.
          expect(cacheVolumeName(owner, 'OTHER-1')).not.toBe(cacheVolumeName(owner, 'SHOP-1'));
        } finally {
          a.handle.remove();
          c?.handle.remove();
          await a.done;
          await c?.done;
        }
        // The scratch volume is gone with its session, the Project's cache stays.
        await until('the scratch volume to go', async () => (await leftovers()).scratch.length === 0, {
          diagnostics: containerDiagnostics,
        });
        expect(
          await docker('volume', 'ls', '--quiet', '--filter', `name=${cacheVolumeName(owner, 'SHOP-1')}`),
        ).toContain(cacheVolumeName(owner, 'SHOP-1'));
      },
      ISOLATION_TEST_MS,
    );
  });

  describe('clean-up', () => {
    it(
      'leaves nothing after a session ends, with children running',
      async () => {
        const session = runner.start(
          'docker run -d --name keeps-running alpine:3.20 sleep 600 >/dev/null; echo started=yes',
        );
        expect(await session.done, session.stderr()).toEqual({ exit: 0 });
        await everythingGone('everything of the session to go');
      },
      ONE_WAIT_LONG_TEST_MS,
    );

    it(
      'does not start a `--restart always` child of an earlier build Run, though that Run could not clear it, and keeps the image cache',
      async () => {
        // Where the sidecar's daemon keeps its data-root, which a child may bind (the cache volume is mounted there).
        const dataRoot = mode === 'rootless' ? '/home/rootless/.local/share/docker' : '/var/lib/docker';
        const counted = `docker run --rm -v ${dataRoot}:/d alpine:3.20 sh -c 'cat /d/image/*/marker 2>/dev/null | wc -l'`;
        // A runner that cannot clear after its session: the clear through the daemon and the helper both fail, as after a crash.
        let crashed = false;
        const crashing: Docker = {
          spawn: (args, env) => realDocker.spawn(args, env),
          exec: async (args, options) =>
            crashed && (args[0] === 'exec' || (args[0] === 'run' && args.includes(CLEAR_CACHE_SCRIPT)))
              ? { code: 1, stdout: '', stderr: 'the runner crashed' }
              : realDocker.exec(args, options),
        };
        const first = makeRunner({}, undefined, crashing).start(`set -e
docker run -d --restart always -v ${dataRoot}:/d alpine:3.20 sh -c 'echo ran >> "$(ls -d /d/image/*/ | head -n 1)marker"; sleep 3600' >/dev/null
for i in $(seq 1 90); do n=$(${counted} | tr -d ' '); [ "$n" -ge 1 ] && break; sleep 1; done
echo written=$n
sleep 900`);
        let written = '0';
        try {
          // The child ran once, writing through a bind of the data-root: the bind is allowed (otherwise this fails, loudly).
          written = await until('the child to write its marker', async () => seen(first.stdout()).written, {
            ms: START_MS,
            session: first.session,
            diagnostics: containerDiagnostics,
          });
          expect(Number(written)).toBeGreaterThanOrEqual(1);
          crashed = true;
        } finally {
          first.handle.remove();
          await first.done;
        }
        await everythingGone('the first session to go');
        // A second build Run of the Project: its daemon must not have started the child, and the images are still cached.
        const second = runner.start(`before=$(${counted} | tr -d ' ')
sleep 20
after=$(${counted} | tr -d ' ')
echo before=$before
echo after=$after
echo children=$(docker ps --all --quiet | wc -l | tr -d ' ')
docker image inspect alpine:3.20 >/dev/null 2>&1 && echo image=kept || echo image=gone`);
        expect(await second.done, second.stderr()).toEqual({ exit: 0 });
        expect(seen(second.stdout())).toEqual({ before: written, after: written, children: '0', image: 'kept' });
      },
      budget([START_MS, START_MS, START_MS], 600_000),
    );

    it(
      'leaves nothing after an abort',
      async () => {
        const session = runner.start('docker run -d alpine:3.20 sleep 600 >/dev/null || exit 1; sleep 600');
        const sidecar = await sidecarOf(session);
        await childOf('a child', sidecar, session);
        session.handle.remove();
        await session.done;
        await everythingGone('everything of the session to go');
      },
      ABORT_TEST_MS,
    );

    it(
      'removes what a runner that was killed left, when the next runner starts',
      async () => {
        const session = runner.start('docker run -d alpine:3.20 sleep 600 >/dev/null || exit 1; sleep 600');
        try {
          const sidecar = await sidecarOf(session);
          await childOf('a child', sidecar, session);
          // A second runner of the same owner starts: what main.ts does through backend.removeLeftovers().
          await removeLeftoverContainers(realDocker, owner);
          await removeLeftoverEgressNetworks(realDocker, owner);
          await removeLeftoverRuntimeVolumes(realDocker, owner);
          // The "killed" runner is still alive in this process: its session ended with its containers, so it now clears the image
          // cache with a short `--rm` helper of its own. Everything else must be gone.
          const left = lines(
            await docker('ps', '--all', '--filter', `label=devailoop.owner=${owner}`, '--format', '{{.Names}}'),
          );
          expect(left.filter((name) => !name.startsWith(`devailoop-crt-test-${process.pid}-clear-`))).toEqual([]);
          expect(await docker('network', 'ls', '--quiet', '--filter', `label=devailoop.owner=${owner}`)).toBe('');
        } finally {
          session.handle.remove();
          await session.done;
        }
        expect(await leftovers()).toEqual(nothingLeft);
      },
      TWO_STARTS_TEST_MS,
    );
  });

  describe('the disk cap of the cache volume', () => {
    it('drops a cache volume over the cap before the next session, and keeps one under it', async () => {
      const cache = cacheVolumeName(owner, 'OTHER-1');
      const lines: string[] = [];
      const first = runner.start('docker pull alpine:3.20 >/dev/null && echo pull=ok', { project: 'OTHER' });
      expect(await first.done, first.stderr()).toEqual({ exit: 0 });
      await everythingGone('the first session to go');
      const created = await docker('volume', 'inspect', '--format', '{{.CreatedAt}}', cache);
      // Under the default cap (20g) the pulled image stays.
      const kept = runner.start('docker image inspect alpine:3.20 >/dev/null && echo image=kept', { project: 'OTHER' });
      expect(await kept.done, kept.stderr()).toEqual({ exit: 0 });
      expect(await docker('volume', 'inspect', '--format', '{{.CreatedAt}}', cache)).toBe(created);
      await everythingGone('the second session to go');
      // Over a 1 KiB cap the volume is dropped and made again, empty, and the drop is logged.
      const capped = makeRunner({ DEVAILOOP_CONTAINER_RUNTIME_DISK: '1k' }, (line) => lines.push(line));
      const third = capped.start(
        'docker image inspect alpine:3.20 >/dev/null 2>&1 && echo image=kept || echo image=gone',
        {
          project: 'OTHER',
        },
      );
      expect(await third.done, third.stderr()).toEqual({ exit: 0 });
      expect(seen(third.stdout())).toEqual({ image: 'gone' });
      expect(lines.some((line) => line.includes('dropped') && line.includes(cache))).toBe(true);
    }, 600_000);
  });

  describe('failures and the setting off', () => {
    it('tells the worker when the sidecar cannot start, and leaves nothing', async () => {
      const broken = makeRunner({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'devailoop-no-such-image:0' });
      const session = broken.start('echo never');
      const outcome = await session.done;
      expect(outcome.exit).toBeUndefined();
      expect(outcome.refusal).toEqual({ code: 'container-runtime-unavailable', reason: 'failed' });
      expect(outcome.error).toMatch(/^The container runtime could not be started: .+/);
      expect(session.stdout()).toBe('');
      expect(await leftovers()).toEqual(nothingLeft);
    }, 300_000);

    it('says the operator has not enabled it when no image is set', async () => {
      const off = makeRunner({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: '' });
      const outcome = await off.start('echo never').done;
      expect(outcome.refusal).toEqual({ code: 'container-runtime-unavailable', reason: 'not-enabled' });
      expect(outcome.error).toContain('DEVAILOOP_CONTAINER_RUNTIME_IMAGE');
      expect(await leftovers()).toEqual(nothingLeft);
    }, 300_000);

    it('leaves a session without the setting unchanged: no sidecar, no variables of the runtime, no extra network', async () => {
      const session = runner.start(
        'env | grep -E "^(DOCKER_HOST|TESTCONTAINERS_[A-Z_]+)=" ; echo "runtime_host=$(getent hosts container-runtime | wc -l)"; echo "no_proxy=$NO_PROXY"',
        { runtime: false },
      );
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      expect(session.stdout()).not.toContain('DOCKER_HOST');
      expect(session.stdout()).not.toContain('TESTCONTAINERS');
      expect(seen(session.stdout()).runtime_host).toBe('0');
      expect(seen(session.stdout()).no_proxy).not.toContain('container-runtime');
      expect(
        await docker(
          'volume',
          'ls',
          '--quiet',
          '--filter',
          `label=devailoop.owner=${owner}`,
          '--filter',
          'label=devailoop.runtime-volume=scratch',
        ),
      ).toBe('');
      expect(await leftovers()).toEqual(nothingLeft);
    }, 300_000);
  });
});

// What a session reaches with Docker Hub off its allowlist and the mirror on: the pull works by way of the mirror, the front refuses
// all but pulls, the mirror's own way out is the operator's list, and a session never reaches another owner's registry.
describe.skipIf(!enabled || !mirrorImage)(`the owner's Docker Hub mirror in real Docker (${mode})`, () => {
  // Docker Hub is not here: the allowlist has only a site that the fixtures below do not need.
  const NO_HUB = ['registry.npmjs.org'];
  const PASSWORD = `pw-${process.pid}-s3cr3t-mirror`;
  const runnerLog: string[] = [];
  const runner = makeRunner({ DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE: mirrorImage }, (line) => {
    runnerLog.push(line);
    process.stdout.write(`${line}\n`);
  });
  const names = mirrorNames(owner);
  const otherNames = mirrorNames(`${owner}-other`);

  // `session` is the one whose front it is, when the test has it: one that ended fails the wait at once.
  const front = (session?: Started) =>
    until(
      'the front',
      async () => {
        const found = lines(
          await docker(
            'ps',
            '--filter',
            `label=${MIRROR_LABEL}=front`,
            '--filter',
            `label=devailoop.owner=${owner}`,
            '--format',
            '{{.Names}}',
          ),
        );
        return found[0];
      },
      { ms: START_MS, session: session?.session, diagnostics: containerDiagnostics },
    );

  beforeAll(createDataVolume, 300_000);

  afterAll(async () => {
    await realDocker.exec(['rm', '--force', otherNames.registry]);
    await realDocker.exec(['network', 'rm', otherNames.mirror]);
    await removeLeftoverMirror(realDocker, owner, { networks: true });
    await realDocker.exec(['volume', 'rm', '--force', names.volume]);
    await realDocker.exec(['volume', 'rm', '--force', dataVolume]);
  }, 120_000);

  it('pulls a Docker Hub image through the sidecar by way of the mirror, with Docker Hub off the allowlist', async () => {
    const session = runner.start(
      `docker pull alpine:3.20 >/dev/null 2>&1 && echo hub_pull=pulled || echo hub_pull=refused
docker pull ghcr.io/linuxserver/baseimage-alpine:3.20 >/dev/null 2>&1 && echo other_registry=pulled || echo other_registry=refused`,
      { sites: NO_HUB },
    );
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout())).toEqual({ hub_pull: 'pulled', other_registry: 'refused' });
  }, 600_000);

  it(
    'refuses _catalog, tags/list and a push through the front, in registry errors that name the mirror',
    async () => {
      // From the sidecar's network, where dockerd calls the front. The session is on a network of its own (DAIL-2526) and cannot.
      const session = runner.start(
        'getent hosts registry-mirror >/dev/null && echo mirror=seen || echo mirror=unseen; sleep 600',
        {
          sites: NO_HUB,
        },
      );
      try {
        const sidecar = await sidecarOf(session);
        const probe = `
const probe = async (key, method, path) => {
  const r = await fetch('http://registry-mirror:5000' + path, { method, body: method === 'POST' ? '{}' : undefined });
  const text = await r.text();
  console.log(key + '=' + r.status + (text.includes("the runner's Docker Hub mirror") ? ' named' : ' unnamed'));
};
(async () => {
  await probe('ping', 'GET', '/v2/');
  await probe('catalog', 'GET', '/v2/_catalog');
  await probe('tags', 'GET', '/v2/library/alpine/tags/list');
  await probe('push', 'POST', '/v2/library/alpine/blobs/uploads/');
  await probe('put', 'PUT', '/v2/library/alpine/manifests/x');
})().catch((e) => { console.error(e); process.exit(1); });`;
        const ran = await realDocker.exec(
          ['run', '--rm', '--network', `container:${sidecar}`, '--entrypoint', 'node', runnerImage!, '-e', probe],
          { timeoutMs: 60_000 },
        );
        expect(ran.code, ran.stderr).toBe(0);
        const result = seen(ran.stdout);
        expect(result.ping).toMatch(/^200/);
        for (const key of ['catalog', 'tags', 'push', 'put']) {
          expect(result[key], key).toMatch(/^4\d\d named$/);
        }
        expect(
          await until('the session to look', async () => seen(session.stdout()).mirror, {
            session: session.session,
            diagnostics: containerDiagnostics,
          }),
        ).toBe('unseen');
      } finally {
        session.handle.remove();
        await session.done;
      }
    },
    ONE_START_TEST_MS,
  );

  it(
    "refuses, on the mirror's own way out, a site that is not on the operator's list",
    async () => {
      const session = runner.start('sleep 600', { sites: NO_HUB });
      try {
        await front(session);
        const env = JSON.parse(await docker('inspect', '--format', '{{json .Config.Env}}', names.registry)) as string[];
        const proxy = env.find((e) => e.startsWith('HTTPS_PROXY='))!.slice('HTTPS_PROXY='.length);
        const probe = `
const http = require('node:http');
const [proxy, host] = process.argv.slice(1);
const u = new URL(proxy);
const req = http.request({ host: u.hostname, port: u.port, method: 'CONNECT', path: host + ':443' });
req.on('connect', (res) => { console.log(host + '=' + res.statusCode); process.exit(0); });
req.on('error', (e) => { console.log(host + '=error'); process.exit(0); });
req.setTimeout(15000, () => { console.log(host + '=timeout'); process.exit(0); });
req.end();`;
        const run = (host: string) =>
          docker(
            'run',
            '--rm',
            '--network',
            names.egress,
            '--entrypoint',
            'node',
            runnerImage!,
            '-e',
            probe,
            proxy,
            host,
          );
        expect(await run('example.com')).toMatch(/^example\.com=(403|error)$/);
        expect(await run('registry-1.docker.io')).toBe('registry-1.docker.io=200');
      } finally {
        session.handle.remove();
        await session.done;
      }
    },
    ONE_START_TEST_MS,
  );

  it(
    'falls back to the session proxy, which refuses Docker Hub, when the front is gone',
    async () => {
      const session = runner.start(
        `until ! getent hosts registry-mirror >/dev/null; do sleep 1; done
docker pull busybox:1.35 >/dev/null 2>&1 && echo hub_pull=pulled || echo hub_pull=refused`,
        { sites: NO_HUB },
      );
      const gone = await front(session);
      await docker('rm', '--force', gone);
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({ hub_pull: 'refused' });
    },
    ONE_START_LONG_TEST_MS,
  );

  it(
    "cannot reach another owner's registry from a front, and nothing but the registry listens on mirror",
    async () => {
      // A registry of another owner, on its own mirror network.
      await docker('network', 'create', '--internal', otherNames.mirror);
      await docker('run', '-d', '--name', otherNames.registry, '--network', otherNames.mirror, mirrorImage!);
      const session = runner.start('sleep 600', { sites: NO_HUB });
      try {
        const mine = await front(session);
        const reach = (target: string) =>
          realDocker.exec([
            'exec',
            mine,
            'node',
            '-e',
            'fetch(`http://${process.argv[1]}:5000/v2/`,{signal:AbortSignal.timeout(5000)}).then((r)=>process.exit(r.status===200?0:1),()=>process.exit(1))',
            target,
          ]);
        expect((await reach(names.registry)).code).toBe(0);
        expect((await reach(otherNames.registry)).code).not.toBe(0);

        // Every other member of `mirror` refuses a connection there; only the registry answers.
        const members = JSON.parse(
          await docker('network', 'inspect', '--format', '{{json .Containers}}', names.mirror),
        ) as Record<string, { Name: string; IPv4Address: string }>;
        const probe =
          "const net=require('node:net');const s=net.connect({host:process.argv[1],port:5000});s.setTimeout(3000,()=>{console.log('closed');process.exit(0)});s.on('connect',()=>{console.log('open');process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)})";
        const states: Record<string, string> = {};
        for (const member of Object.values(members)) {
          states[member.Name] = await docker(
            'run',
            '--rm',
            '--network',
            names.mirror,
            '--entrypoint',
            'node',
            runnerImage!,
            '-e',
            probe,
            member.IPv4Address.split('/')[0]!,
          );
        }
        expect(states[names.registry]).toBe('open');
        expect(Object.keys(states).length).toBeGreaterThan(1);
        for (const [name, state] of Object.entries(states))
          if (name !== names.registry && !/^devailoop-.*-check-/.test(name)) expect(state, name).toBe('closed');
      } finally {
        session.handle.remove();
        await session.done;
      }
    },
    ONE_START_TEST_MS,
  );

  it("keeps the mirror's password out of the registry's logs, its environment and the runner's log", async () => {
    // A changed credential recreates the mirror once no front is active.
    await until(
      'no front',
      async () =>
        (await docker(
          'ps',
          '--filter',
          `label=${MIRROR_LABEL}=front`,
          '--filter',
          `label=devailoop.owner=${owner}`,
          '--quiet',
        )) === ''
          ? true
          : undefined,
      { diagnostics: containerDiagnostics },
    );
    const withPassword = makeRunner(
      {
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_IMAGE: mirrorImage,
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_USERNAME: 'devailoop-test',
        DEVAILOOP_CONTAINER_RUNTIME_MIRROR_PASSWORD: PASSWORD,
      },
      (line) => {
        runnerLog.push(line);
        process.stdout.write(`${line}\n`);
      },
    );
    // The pull may fail upstream, since the account is made up: what matters is what the mirror wrote about it.
    const session = withPassword.start('docker pull busybox:1.34 >/dev/null 2>&1; echo done=yes', { sites: NO_HUB });
    await session.done;
    const registryLogs = (await realDocker.exec(['logs', names.registry])).stdout;
    const registryLogsErr = (await realDocker.exec(['logs', names.registry])).stderr;
    expect(registryLogs + registryLogsErr).not.toContain(PASSWORD);
    expect(await docker('inspect', names.registry)).not.toContain(PASSWORD);
    expect(runnerLog.join('\n')).not.toContain(PASSWORD);
  }, 600_000);
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)(
  'the container runtime in real Docker is required',
  () => {
    it('has DEVAILOOP_CONTAINER_RUNTIME_DOCKER=1, DEVAILOOP_PARITY_RUNNER_IMAGE and DEVAILOOP_CONTAINER_RUNTIME_IMAGE set', () => {
      expect(enabled).toBe(true);
    });
  },
);
