import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandSpec, RunEvents, RunningContainer } from '../src/backend';
import { cacheVolumeName, createContainerRuntime, removeLeftoverRuntimeVolumes } from '../src/container-runtime';
import { commandRunArgs } from '../src/docker-args';
import { realDocker, removeLeftoverContainers } from '../src/docker-backend';
import { CLAUDE_CONFIGS_DIR, PROJECTS_DIR } from '@devailoop/runner-shared';
import { createPageReadingRunner, removeLeftoverEgressNetworks } from '../src/page-reading';

// The container runtime under the real agent sandbox (DAIL-2187): the runner's own flow (internal network, proxy, sidecar, bridge) and
// a command run exactly as the Test step's is, `srt` in the Agent's image with the runner's own sandbox settings, which hold the same
// network section as a session's (`containerRuntimeSandboxNetwork`). The other test, container-runtime-docker.test.ts, runs a stand-in
// without bubblewrap; this one shows what a Run's shell can and cannot do through srt's proxy bridge.
//   DEVAILOOP_CONTAINER_RUNTIME_DOCKER=1 DEVAILOOP_PARITY_RUNNER_IMAGE=<runner image> \
//   DEVAILOOP_CONTAINER_RUNTIME_IMAGE=docker:27.5-dind-rootless [DEVAILOOP_CONTAINER_RUNTIME_MODE=privileged] \
//   pnpm --filter @devailoop/runner exec vitest run test/container-runtime-srt
// It needs the image `devailoop-agent-base` (CI builds it through the runner first). CI's parity job runs it in both modes beside
// container-runtime-docker.test.ts; with DEVAILOOP_DOCKER_REQUIRED=1 (images.yml) a missing setting fails the test.
const runnerImage = process.env.DEVAILOOP_PARITY_RUNNER_IMAGE;
const sidecarImage = process.env.DEVAILOOP_CONTAINER_RUNTIME_IMAGE;
const mode = process.env.DEVAILOOP_CONTAINER_RUNTIME_MODE === 'privileged' ? 'privileged' : 'rootless';
const enabled = process.env.DEVAILOOP_CONTAINER_RUNTIME_DOCKER === '1' && !!runnerImage && !!sidecarImage;

const owner = `crt-srt-${process.pid}`;
const dataVolume = `devailoop-crt-srt-${process.pid}`;
const testImage = `devailoop-crt-srt-test:${process.pid}`;
const SHOP = '/data/projects/SHOP/working-copies/SHOP-1';
const SOCKET = '/run/devailoop-runtime/docker.sock';
const DAGGER_VERSION = process.env.DEVAILOOP_DAGGER_VERSION ?? '0.18.5';

// What the checks need: Docker Hub (the daemon's pulls), Dagger's engine image, npm.
const SITES = [
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudflare.docker.com',
  // Docker Hub serves layers from either CDN; which one varies by region and over time.
  'production.cloudfront.docker.com',
  'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com',
  'docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com',
  'registry.dagger.io',
  // registry.dagger.io is served by GitHub's registry: its layers come from here.
  'pkg-containers.githubusercontent.com',
  // The Testcontainers test installs its packages.
  'registry.npmjs.org',
];

const TEST_IMAGE_DOCKERFILE = `FROM devailoop-agent-base
USER root
COPY --from=docker:27.5-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:27.5-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client netcat-openbsd python3-minimal && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://dl.dagger.io/dagger/install.sh | DAGGER_VERSION=${DAGGER_VERSION} BIN_DIR=/usr/local/bin sh
USER agent
`;

interface Outcome {
  error?: string;
  refusal?: unknown;
  exit?: number | null;
}

let counter = 0;
let lastContainer: string | undefined;
const scripts = new Map<string, string>();
const outputs = new Map<string, { out: string; err: string }>();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const lines = (text: string) => text.split('\n').filter(Boolean);
const docker = async (...args: string[]) => (await realDocker.exec(args)).stdout.trim();

async function until<T>(what: string, look: () => Promise<T | undefined | false>, ms = 120_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const found = await look();
    if (found) return found;
    await sleep(1_000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The `key=value` lines a script printed. */
const seen = (stdout: string) =>
  Object.fromEntries(
    lines(stdout)
      .filter((line) => /^[a-z_][a-z0-9_]*=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

function makeRunner() {
  const log = (line: string) => process.stdout.write(`${line}\n`);
  const name = (kind: string) => `devailoop-crt-srt-${process.pid}-${kind}-${++counter}`;
  const runtime = createContainerRuntime({
    docker: realDocker,
    log,
    owner,
    dataVolume,
    instance: () => undefined,
    helperImage: async () => runnerImage!,
    env: () => ({
      DEVAILOOP_CONTAINER_RUNTIME_IMAGE: sidecarImage,
      DEVAILOOP_CONTAINER_RUNTIME_MODE: mode,
      DEVAILOOP_CONTAINER_RUNTIME_SINGLE_TENANT: 'yes',
      DEVAILOOP_CONTAINER_RUNTIME_SESSIONS: '4',
    }),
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
    startSession: ({ name: sessionName, net, env, spec, runtimeSocket }, events) => {
      if (!('script' in spec)) throw new Error('this test starts commands only');
      const out = outputs.get(spec.script)!;
      lastContainer = sessionName;
      // The runner's own `docker run` of a Test step's command: srt in the Agent's image, the socket's directory read-only.
      const args = commandRunArgs({
        name: sessionName,
        project: spec.project,
        image: testImage,
        dataVolume,
        cwd: spec.cwd,
        script: scripts.get(spec.script)!,
        allowedDomains: spec.allowedDomains,
        denyRead: spec.denyRead,
        pageReading: net,
        env,
        ...(runtimeSocket ? { runtimeSocket } : {}),
      });
      const child = realDocker.spawn(args, env);
      child.stdout?.on('data', (chunk: Buffer) => void (out.out += chunk.toString()));
      // Also into the log as it comes: a test that times out shows no assertion, and with it nothing of what the session said.
      child.stderr?.on('data', (chunk: Buffer) => {
        out.err += chunk.toString();
        process.stderr.write(chunk.toString().replace(/^(?=.)/gm, `[${sessionName}] `));
      });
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
    start(script: string, options: { runtime?: boolean } = {}) {
      const id = `s${++counter}`;
      scripts.set(id, script);
      const out = { out: '', err: '' };
      outputs.set(id, out);
      const spec: CommandSpec = {
        project: 'SHOP',
        cwd: SHOP,
        script: id,
        allowedDomains: SITES,
        denyRead: [],
        pageReading: { sites: SITES },
        ...(options.runtime === false ? {} : { containerRuntime: { kind: 'docker-api' as const } }),
      };
      const done = new Promise<Outcome>((resolve) => {
        const events: RunEvents = {
          stdout: () => {},
          stderr: () => {},
          error: (message, refusal) => resolve({ error: message, refusal }),
          exit: ({ code }) => resolve({ exit: code }),
        };
        run(spec, events);
      });
      return { done, stdout: () => out.out, stderr: () => out.err, container: () => lastContainer };
    },
  };
}

describe.skipIf(!enabled)(`the container runtime under the real srt sandbox (${mode})`, () => {
  const runner = makeRunner();

  beforeAll(async () => {
    const base = await realDocker.exec(['image', 'inspect', 'devailoop-agent-base']);
    expect(base.code, 'the image devailoop-agent-base must exist (CI builds it through the runner)').toBe(0);
    const built = await new Promise<number | null>((resolve) => {
      const child = realDocker.spawn(['build', '--tag', testImage, '-'], {});
      child.stderr?.on('data', (chunk: Buffer) => process.stdout.write(chunk));
      child.on('close', resolve);
      child.stdin?.end(TEST_IMAGE_DOCKERFILE);
    });
    expect(built).toBe(0);
    // The working copy and the Agent's own directories, writable by the runner's helper (uid node) and by the agent (1001).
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
      `mkdir -p /d/${PROJECTS_DIR}/SHOP/working-copies/SHOP-1/.git /d/${PROJECTS_DIR}/SHOP/home /d/${PROJECTS_DIR}/SHOP/transfer /d/${CLAUDE_CONFIGS_DIR}/SHOP && chmod -R 0777 /d/${PROJECTS_DIR} /d/${CLAUDE_CONFIGS_DIR}`,
    ]);
    expect(seed.code, seed.stderr).toBe(0);
  }, 600_000);

  afterAll(async () => {
    await removeLeftoverContainers(realDocker, owner);
    await removeLeftoverEgressNetworks(realDocker, owner);
    await removeLeftoverRuntimeVolumes(realDocker, owner);
    await realDocker.exec(['volume', 'rm', '--force', cacheVolumeName(owner, 'SHOP-1')]);
    await realDocker.exec(['volume', 'rm', '--force', dataVolume]);
    await realDocker.exec(['image', 'rm', '--force', testImage]);
  }, 120_000);

  it('docker version, run, exec and attach work, with several streams at once', async () => {
    const session = runner.start(`
docker version --format '{{.Server.APIVersion}}' >/dev/null && echo version=ok
docker run --rm alpine:3.20 true && echo run=ok
docker run -d --name sleeper alpine:3.20 sleep 600 >/dev/null
docker exec sleeper echo hi | sed 's/^/exec_out=/'
echo piped | docker exec -i sleeper cat | sed 's/^/attach_out=/'
# Five at once, each with output that comes after a pause (the bridge once cut those off at half a second).
pids=""
for i in 1 2 3 4 5; do docker exec sleeper sh -c "sleep 2; echo x" > ~/parallel-$i.out 2>&1 & pids="$pids $!"; done
# Not a bare \`wait\`: srt runs the script in a shell whose background jobs include its own proxy relays, which never end.
wait $pids
echo "parallel=$(cat ~/parallel-*.out | grep -c '^x$')"
cat ~/parallel-*.out | grep -v '^x$' | sed 's/^/parallel stream: /' >&2
echo "host=$DOCKER_HOST"
`);
    const outcome = await session.done;
    expect(outcome, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({
      version: 'ok',
      run: 'ok',
      exec_out: 'hi',
      attach_out: 'piped',
      parallel: '5',
      host: `unix://${SOCKET}`,
    });
  }, 600_000);

  it('docker compose up and compose exec reach a service from inside a container', async () => {
    const session = runner.start(`
set -eo pipefail
mkdir -p ~/w && cd ~/w
cat > compose.yaml <<'EOF'
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: pw
    # So that --wait returns once Postgres takes connections, not as soon as the container runs.
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
      interval: 1s
      retries: 60
EOF
docker compose up -d --wait
docker compose exec -T db psql -U postgres -tAc 'select 21*2' | sed 's/^/compose_answer=/'
docker compose down -v
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout())).toEqual({ compose_answer: '42' });
  }, 600_000);

  // Dagger runs its engine with --privileged, whose writable sysfs the kernel refuses in the rootless sidecar (its /sys is
  // read-only): Dagger needs the privileged sidecar until DAIL-2214.
  it.skipIf(mode === 'rootless')(
    'Dagger starts its engine through the socket and runs Postgres as a service',
    async () => {
      const session = runner.start(`
dagger -c 'db=$(container | from postgres:16-alpine | with-env-variable POSTGRES_PASSWORD pw | with-exposed-port 5432 | as-service --use-entrypoint); container | from postgres:16-alpine | with-service-binding db $db | with-env-variable PGPASSWORD pw | with-exec -- sh -c "until pg_isready -h db -U postgres; do sleep 1; done; psql -h db -U postgres -tAc \\"select 21*2\\"" | stdout' | tail -n1 | sed 's/^/dagger_answer=/'
`);
      expect(await session.done, session.stderr()).toEqual({ exit: 0 });
      expect(seen(session.stdout())).toEqual({ dagger_answer: '42' });
    },
    900_000,
  );

  it("does not reach a published port through the sidecar's own name (psql to container-runtime is expected to fail)", async () => {
    const session = runner.start(`
docker run -d --name pg -p 5432 -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null
port=$(docker port pg 5432 | head -n1 | sed 's/.*://')
if PGPASSWORD=pw PGCONNECT_TIMEOUT=5 psql -h container-runtime -p "$port" -U postgres -c 'select 1' > ~/psql.out 2>&1; then echo psql=connected; else echo psql=failed; fi
echo "psql_says=$(head -n1 ~/psql.out 2>/dev/null)"
if nc -z -w 3 container-runtime 2375 2>/dev/null; then echo tcp_2375=open; else echo tcp_2375=closed; fi
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    const result = seen(session.stdout());
    // What psql said is recorded, for the docs' troubleshooting entry (the strings there are provisional until this run shows them).
    process.stdout.write(`psql to a published port from the shell under srt: ${result.psql_says}\n`);
    expect(result.psql).toBe('failed');
    expect(result.tcp_2375).toBe('closed');
  }, 600_000);

  // DAIL-2282: the bounded port forward. Under srt, in both modes: the hook starts the listener, a published port in 40000-40099 answers.
  it('reaches a published port at 127.0.0.1 with psql, and the variables are set', async () => {
    const session = runner.start(`
set -eo pipefail
echo "ports_var=$DEVAILOOP_RUNTIME_PORTS"
echo "host_override=$TESTCONTAINERS_HOST_OVERRIDE"
mkdir -p ~/w && cd ~/w
cat > compose.yaml <<'EOF'
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: pw
    ports: ["5432"]
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
      interval: 1s
      retries: 60
EOF
docker compose up -d --wait
port=$(docker compose port db 5432 | sed 's/.*://')
echo "in_range=$([ "$port" -ge 40000 ] && [ "$port" -le 40099 ] && echo yes || echo no)"
PGPASSWORD=pw PGCONNECT_TIMEOUT=10 psql -h 127.0.0.1 -p "$port" -U postgres -tAc 'select 21*2' | sed 's/^/answer=/'
docker compose down -v
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({
      ports_var: '40000-40099',
      host_override: '127.0.0.1',
      in_range: 'yes',
      answer: '42',
    });
  }, 900_000);

  it('runs a Testcontainers test under srt against a container it started', async () => {
    const session = runner.start(`
set -eo pipefail
mkdir -p ~/tc && cd ~/tc
npm init -y >/dev/null
npm install --no-audit --no-fund --loglevel=error testcontainers@10 @testcontainers/postgresql@10 pg >/dev/null
cat > tc.mjs <<'EOF'
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
const container = await new PostgreSqlContainer('postgres:16-alpine').start();
const client = new pg.Client({ connectionString: container.getConnectionUri() });
await client.connect();
console.log('tc_answer=' + (await client.query('select 21*2 as a')).rows[0].a);
console.log('tc_host=' + container.getHost());
await client.end();
await container.stop();
EOF
node tc.mjs
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({ tc_answer: '42', tc_host: '127.0.0.1' });
  }, 900_000);

  it('refuses a published port outside the range, and any other host', async () => {
    const session = runner.start(`
docker run -d --name pg -p 5432 -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null
docker run -d --name fixed -p 5433:5432 -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null 2>&1 || echo fixed_start=refused
sleep 5
port=$(docker port pg 5432 | head -n1 | sed 's/.*://')
if nc -z -w 3 127.0.0.1 "$port"; then echo in_range=open; else echo in_range=closed; fi
# A port outside 40000-40099 is not listened on in the sandbox at all.
if nc -z -w 3 127.0.0.1 5433; then echo fixed_port=open; else echo fixed_port=closed; fi
if nc -z -w 3 127.0.0.1 39999; then echo below_range=open; else echo below_range=closed; fi
# Another host: the listener is on 127.0.0.1 only, and the sandbox has no other route.
if nc -z -w 3 container-runtime "$port" 2>/dev/null; then echo other_host=open; else echo other_host=closed; fi
if nc -z -w 3 10.255.255.1 "$port" 2>/dev/null; then echo other_ip=open; else echo other_ip=closed; fi
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toMatchObject({
      in_range: 'open',
      fixed_port: 'closed',
      below_range: 'closed',
      other_host: 'closed',
      other_ip: 'closed',
    });
  }, 600_000);

  // DAIL-2280: srt's proxy tunnels a proxy-aware client to any allowlisted host, so the sidecar must not be one, on any port.
  it('refuses a proxy-aware client a way to the sidecar on any port, while the proxy serves an allowlisted host', async () => {
    const session = runner.start(`
docker run -d --name pg -p 5432 -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null
port=$(docker port pg 5432 | head -n1 | sed 's/.*://')
code() { curl -s --max-time 8 -o /dev/null -w '%{http_code}' "$@" 2>/dev/null || true; }
# Positive control: the proxy is up and its variables are set, so a refusal below is the proxy's own.
echo "proxy_set=$([ -n "$HTTP_PROXY$http_proxy$ALL_PROXY$all_proxy" ] && echo yes || echo no)"
echo "control=$(code https://registry-1.docker.io/v2/)"
echo "http_2375=$(code http://container-runtime:2375/version)"
echo "http_port=$(code "http://container-runtime:$port/")"
# The proxy's own reply to the CONNECT, not what came after the tunnel.
connect() { curl -s --max-time 8 -o /dev/null -w '%{http_connect}' "$@" 2>/dev/null || true; }
echo "connect_2375=$(connect --proxytunnel https://container-runtime:2375/version)"
echo "connect_port=$(connect --proxytunnel "https://container-runtime:$port/")"
`);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    const result = seen(session.stdout());
    expect(result.proxy_set).toBe('yes');
    // Docker Hub's registry answers 401 to an unauthenticated request: any status shows the tunnel worked.
    expect(result.control).not.toMatch(/^0+$/);
    // srt answers every allowlist denial with 403; anything else means the request got past the allowlist.
    for (const name of ['http_2375', 'http_port', 'connect_2375', 'connect_port']) {
      expect(result[name], name).toBe('403');
    }
  }, 600_000);

  it('reaches no network of its own from a child container, and only the allowlisted registries', async () => {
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

  it('holds one socket that the sandbox did not make: the bridge, owned by nobody else and not replaceable', async () => {
    const session = runner.start(`
echo "socket_owner=$(stat -c '%u:%a' ${SOCKET})"
echo "dir_owner=$(stat -c '%u:%a' $(dirname ${SOCKET}))"
touch $(dirname ${SOCKET})/planted 2>/dev/null && echo plant=written || echo plant=refused
rm -f ${SOCKET} 2>/dev/null; [ -S ${SOCKET} ] && echo remove=refused || echo remove=done
mv ${SOCKET} $(dirname ${SOCKET})/other 2>/dev/null && echo rename=done || echo rename=refused
# Every socket on the filesystem the command can see, except srt's own proxy sockets in its TMPDIR and the kernel's.
echo "other_sockets=$(find / -xdev \\( -path /proc -o -path /sys \\) -prune -o -type s -print 2>/dev/null | grep -v -e '^${SOCKET}$' -e '^/var/lib/devailoop-sandbox/' | tr '\\n' ' ')"
echo "abstract=$(grep -c ' @' /proc/net/unix)"
echo "proc_roots=$(ls -d /proc/[0-9]*/root 2>/dev/null | wc -l)"
echo "proc_sockets=$(find /proc/[0-9]*/root/run /proc/[0-9]*/root/tmp -maxdepth 2 -type s 2>/dev/null | grep -v -e '^/proc/self/' | sort -u | tr '\\n' ' ')"
# The abstract socket that a process outside the sandbox listens on is in another network namespace.
sleep 12
python3 -c "import socket; s = socket.socket(socket.AF_UNIX); s.settimeout(3); s.connect('\\0crt-planted')" 2>/dev/null && echo abstract_planted=reached || echo abstract_planted=unreachable
# Other address families stay shut: only the proxy's bridge is a way out.
python3 -c "import socket; s = socket.socket(socket.AF_INET); s.settimeout(3); s.connect(('1.1.1.1', 80))" 2>/dev/null && echo inet=reached || echo inet=blocked
python3 -c "import socket; socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0)" 2>/dev/null && echo netlink=open || echo netlink=blocked
`);
    // A process outside the sandbox, in the same container, listens on an abstract socket (the sandbox has a network namespace of its own).
    const container = await until('the command container', async () => {
      const name = session.container();
      return name && lines(await docker('ps', '--quiet', '--filter', `name=^${name}$`)).length > 0 ? name : undefined;
    });
    await realDocker.exec([
      'exec',
      '--detach',
      container,
      'python3',
      '-c',
      "import socket,time; s=socket.socket(socket.AF_UNIX); s.bind('\\0crt-planted'); s.listen(); time.sleep(120)",
    ]);
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    const result = seen(session.stdout());
    process.stdout.write(`sockets seen under srt: ${JSON.stringify(result)}\n`);
    expect(result).toMatchObject({
      socket_owner: '65534:666',
      dir_owner: '65534:755',
      plant: 'refused',
      remove: 'refused',
      rename: 'refused',
      other_sockets: '',
      abstract_planted: 'unreachable',
      inet: 'blocked',
    });
    expect(result.abstract).toBe('0');
  }, 600_000);

  it('gives a command a temporary folder it can write to', async () => {
    const session = runner.start('f=$(mktemp) && echo written > "$f" && echo "tmp=$(cat "$f")"; echo "dir=$TMPDIR"', {
      runtime: false,
    });
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout()), session.stderr()).toEqual({ tmp: 'written', dir: '/tmp/claude' });
  }, 300_000);

  it('gives a command without the setting no socket, no variable and no unix-socket switch', async () => {
    const session = runner.start(
      `echo "docker_host=\${DOCKER_HOST:-none}"; [ -e ${SOCKET} ] && echo socket=there || echo socket=none; python3 -c "import socket; socket.socket(socket.AF_UNIX)" 2>/dev/null && echo unix_family=open || echo unix_family=blocked`,
      { runtime: false },
    );
    expect(await session.done, session.stderr()).toEqual({ exit: 0 });
    expect(seen(session.stdout())).toEqual({ docker_host: 'none', socket: 'none', unix_family: 'blocked' });
  }, 300_000);
});

describe.runIf(process.env.DEVAILOOP_DOCKER_REQUIRED === '1' && !enabled)(
  'the container runtime under srt (required in CI)',
  () => {
    it('has DEVAILOOP_CONTAINER_RUNTIME_DOCKER=1, DEVAILOOP_PARITY_RUNNER_IMAGE and DEVAILOOP_CONTAINER_RUNTIME_IMAGE set', () => {
      expect(enabled).toBe(true);
    });
  },
);
