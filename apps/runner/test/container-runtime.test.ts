import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { SessionSpec } from '../src/backend';
import {
  BRIDGE_SCRIPT,
  CONTAINER_RUNTIME_ENV_NAMES,
  apiVersionAtLeast,
  bridgeRunArgs,
  cacheVolumeName,
  parseSize,
  containerRuntimeProblem,
  containerRuntimeSettings,
  type ContainerRuntimeSettings,
  createContainerRuntime,
  dockerClientConfig,
  PROTECTED_PATHS_SCRIPT,
  protectedPathArgs,
  protectedPathsHelperArgs,
  protectedPathsScriptArgs,
  runtimeDataRoot,
  sidecarRunArgs,
  socketVolumeArgs,
} from '../src/container-runtime';
import type { Docker } from '../src/docker-cli';
import { OWNER_LABEL, SECCOMP_PROFILE, runtimeSocketOptions } from '../src/docker-args';
import { profileOf } from '../src/engines';
import { RUNNER_PROTOCOL_VERSION } from '../src/protocol';

const rootless: ContainerRuntimeSettings = {
  image: 'docker:27-dind-rootless',
  mode: 'rootless',
  memory: '4g',
  pids: 2048,
  sessions: 4,
  disk: '20g',
};
const cwd = '/data/projects/DM/working-copies/DM-1';
const net = { network: 'n1', proxy: '172.20.0.2:3128' };

describe('the container runtime request', () => {
  it('is protocol 9 and has only the docker-api kind', () => {
    expect(RUNNER_PROTOCOL_VERSION).toBe(9);
    expect(containerRuntimeProblem({ kind: 'docker-api' })).toBeNull();
    expect(containerRuntimeProblem({ kind: 'docker-api', minApiVersion: '1.43' })).toBeNull();
    expect(containerRuntimeProblem({ kind: 'dagger' })).toMatch(/only kind/);
    expect(containerRuntimeProblem({ kind: 'docker-api', minApiVersion: 'new' })).toMatch(/minApiVersion/);
    expect(containerRuntimeProblem('docker-api')).toMatch(/object/);
  });

  it('compares API versions', () => {
    expect(apiVersionAtLeast('1.45', '1.41')).toBe(true);
    expect(apiVersionAtLeast('1.41', '1.41')).toBe(true);
    expect(apiVersionAtLeast('1.40', '1.41')).toBe(false);
    expect(apiVersionAtLeast('2.0', '1.99')).toBe(true);
  });

  it('keeps the worker from sending the variables the runner sets', () => {
    const env = Object.fromEntries(CONTAINER_RUNTIME_ENV_NAMES.map((name) => [name, 'x']));
    const kept = profileOf();
    for (const name of CONTAINER_RUNTIME_ENV_NAMES)
      expect(kept.envNames.has(name) || kept.envPrefixes.some((p) => name.startsWith(p))).toBe(false);
    expect(Object.keys(env)).toHaveLength(3);
  });
});

describe('the bridge', () => {
  const args = bridgeRunArgs({
    name: 'b',
    network: 'n1',
    owner: 'vol',
    instance: 'inst',
    image: 'runner:1',
    socketVolume: 'sock',
    clientConfig: dockerClientConfig(net),
  });
  // Dagger's engine is a container that pulls for itself: the docker client gives it the session's proxy from this file.
  it("first writes the docker client's configuration, naming the session's proxy, beside the socket", () => {
    expect(BRIDGE_SCRIPT).toContain('> /run/devailoop-runtime/docker/config.json');
    expect(JSON.parse(dockerClientConfig(net))).toEqual({
      proxies: {
        default: {
          httpProxy: 'http://172.20.0.2:3128',
          httpsProxy: 'http://172.20.0.2:3128',
          noProxy: 'localhost,127.0.0.1,::1',
        },
      },
    });
  });

  // `-t 86400`: socat's default of half a second after one side closed cut off every `docker exec` (no `-i`) that took longer.
  it('is socat from the runner image, hard-wired to the sidecar, with nothing but its socket volume', () => {
    expect(args.slice(args.indexOf('--entrypoint'))).toEqual([
      '--entrypoint',
      'sh',
      'runner:1',
      '-c',
      BRIDGE_SCRIPT,
      'sh',
      dockerClientConfig(net),
      '-t',
      '86400',
      'UNIX-LISTEN:/run/devailoop-runtime/docker.sock,fork,mode=0666',
      'TCP:container-runtime:2375',
    ]);
    expect(BRIDGE_SCRIPT).toMatch(/exec socat "\$@"$/);
    expect(args).toContain('--read-only');
    expect(args.slice(args.indexOf('--user'), args.indexOf('--user') + 2)).toEqual(['--user', '65534:65534']);
    expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual(['--cap-drop', 'ALL']);
    expect(args).toContain('no-new-privileges');
  });

  it('gets no variable, no host path, no Docker socket and no network but the session network', () => {
    expect(args).not.toContain('--env');
    expect(args).not.toContain('--privileged');
    expect(args.filter((a) => a === '--mount')).toHaveLength(1);
    expect(args.join(' ')).not.toMatch(/docker\.sock:|--volume|-v /);
    expect(args.filter((a) => a === '--network')).toHaveLength(1);
    expect(args).toContain('n1');
  });

  it('keeps its socket in a tmpfs volume of the bridge uid, and the session mounts it read-only', () => {
    expect(socketVolumeArgs('vol', 'sock')).toContain('o=uid=65534,gid=65534,mode=0755');
    expect(runtimeSocketOptions('sock')).toEqual([
      '--mount',
      'type=volume,source=sock,target=/run/devailoop-runtime,readonly',
    ]);
    expect(runtimeSocketOptions(undefined)).toEqual([]);
  });
});

describe('the operator opt-in', () => {
  it('is off until the sidecar image is named', () => {
    expect(containerRuntimeSettings({})).toHaveProperty('off');
    expect(containerRuntimeSettings({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'docker:27-dind-rootless' })).toEqual({
      settings: {
        image: 'docker:27-dind-rootless',
        mode: 'rootless',
        memory: '4g',
        pids: 2048,
        sessions: 4,
        disk: '20g',
      },
    });
  });

  it('wants a single-tenant assertion for the privileged mode', () => {
    const env = { DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'docker:27-dind', DEVAILOOP_CONTAINER_RUNTIME_MODE: 'privileged' };
    expect(containerRuntimeSettings(env)).toHaveProperty('off');
    expect(containerRuntimeSettings({ ...env, DEVAILOOP_CONTAINER_RUNTIME_SINGLE_TENANT: 'yes' })).toHaveProperty(
      'settings',
    );
  });
});

describe('the sidecar', () => {
  const args = (settings = rootless) =>
    sidecarRunArgs({
      name: 'rt1',
      network: 'n1',
      owner: 'vol',
      settings,
      dataVolume: 'vol',
      cwd,
      cacheVolume: cacheVolumeName('vol', 'DM'),
      proxyEnv: { HTTPS_PROXY: 'http://172.20.0.2:3128' },
    });

  it('drops every capability, limits itself and lays the protected paths read-only over the working copy', () => {
    const text = args().join(' ');
    expect(text).toContain('--cap-drop ALL');
    expect(text).toContain('--memory 4g');
    expect(text).toContain('--pids-limit 2048');
    expect(text).toContain(`target=${cwd},volume-subpath=projects/DM/working-copies/DM-1,volume-nocopy `);
    expect(text).toContain(
      `target=${cwd}/.git/hooks,volume-subpath=projects/DM/working-copies/DM-1/.git/hooks,volume-nocopy,readonly`,
    );
    expect(text).toContain(`target=${cwd}/.mcp.json,`);
    expect(text).not.toContain('--privileged');
  });

  it("gives the rootless daemon only what RootlessKit and runc need: newuidmap's two capabilities, the runner's system-call profile, an unmasked /proc and a tun device", () => {
    const text = args().join(' ');
    expect(text).toContain('--cap-drop ALL --cap-add SETUID --cap-add SETGID');
    expect(text).toContain(`--security-opt seccomp=${SECCOMP_PROFILE}`);
    expect(text).toContain('--security-opt apparmor=unconfined');
    // runc's fresh /proc for a child container is refused while Docker masks parts of the sidecar's.
    expect(text).toContain('--security-opt systempaths=unconfined');
    expect(text).toContain('--device /dev/net/tun');
    // newuidmap is setuid: with no-new-privileges it cannot set the uid map and the daemon never starts.
    expect(text).not.toContain('no-new-privileges');
    expect(text).not.toContain('seccomp=unconfined');
  });

  it('never gets the Docker socket, the host network or a published port', () => {
    for (const settings of [rootless, { ...rootless, mode: 'privileged' as const }]) {
      const text = args(settings).join(' ');
      expect(text).not.toContain('docker.sock');
      expect(text).not.toContain('--network host');
      expect(text).not.toContain('--publish');
      expect(text).not.toContain(' -p ');
    }
  });

  it('gives the sidecar the same network alias in every session', () => {
    expect(args(rootless).join(' ')).toContain('--network-alias container-runtime');
  });

  it('mounts no working copy in the privileged mode', () => {
    const text = args({ ...rootless, mode: 'privileged' }).join(' ');
    expect(text).toContain('--privileged');
    expect(text).not.toContain(cwd);
    expect(text).toContain('/var/lib/docker');
  });

  it('mounts the working copy read-only for a read-only session', () => {
    const text = sidecarRunArgs({
      name: 'rt1',
      network: 'n1',
      owner: 'vol',
      settings: rootless,
      dataVolume: 'vol',
      cwd,
      readOnly: true,
      cacheVolume: 'c',
      proxyEnv: {},
    }).join(' ');
    expect(text).toContain(`target=${cwd},volume-subpath=projects/DM/working-copies/DM-1,volume-nocopy,readonly`);
  });

  it('names every protected path of the working copy for the helper, files and directories', () => {
    const named = protectedPathArgs(cwd);
    expect(named).toContain(`f:${cwd}/.mcp.json`);
    expect(named).toContain(`d:${cwd}/.git/hooks`);
    expect(named).toContain(`f:${cwd}/.git/config`);
    expect(named.some((n) => n.includes('.bashrc'))).toBe(false);
  });

  it('lays no protected-path overlays over a read-only session, whose working copy is read-only whole', () => {
    const run = (readOnly: boolean) =>
      sidecarRunArgs({
        name: 'rt1',
        network: 'n1',
        owner: 'vol',
        settings: rootless,
        dataVolume: 'vol',
        cwd,
        readOnly,
        cacheVolume: 'c',
        proxyEnv: {},
      }).join(' ');
    expect(run(true)).not.toContain(`target=${cwd}/.mcp.json`);
    expect(run(false)).toContain(`target=${cwd}/.mcp.json`);
  });

  it('mounts an overlay for exactly the protected paths the helper checks', () => {
    const mounted = [
      ...sidecarRunArgs({
        name: 'rt1',
        network: 'n1',
        owner: 'vol',
        settings: rootless,
        dataVolume: 'vol',
        cwd,
        readOnly: false,
        cacheVolume: 'c',
        proxyEnv: {},
      })
        .join(' ')
        .matchAll(/target=(\S+?),volume-subpath/g),
    ]
      .map((m) => m[1]!)
      .filter((path) => path !== cwd);
    const checked = protectedPathArgs(cwd).map((arg) => arg.slice(2));
    expect(mounted.sort()).toEqual(checked.sort());
    const helper = protectedPathsHelperArgs({
      name: 'h',
      image: 'i',
      dataVolume: 'vol',
      project: 'DM',
      cwd,
      owner: 'vol',
    });
    expect(helper.slice(-1 - protectedPathArgs(cwd).length)).toEqual(protectedPathsScriptArgs(cwd));
  });
});

describe('the protected paths script', () => {
  const root = mkdtempSync(join(tmpdir(), 'protected-paths-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  const prepare = (setup: (dir: string) => void) => {
    const dir = join(root, `wc${n++}`);
    mkdirSync(dir, { recursive: true });
    setup(dir);
    const ran = spawnSync('sh', ['-c', PROTECTED_PATHS_SCRIPT, 'sh', ...protectedPathsScriptArgs(dir)], {
      encoding: 'utf8',
    });
    return { dir, code: ran.status, stderr: ran.stderr.trim() };
  };

  it('makes the protected paths a working copy lacks', () => {
    const { dir, code } = prepare(() => {});
    expect(code).toBe(0);
    expect(lstatSync(join(dir, '.vscode')).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, '.mcp.json')).isFile()).toBe(true);
    expect(lstatSync(join(dir, '.git/hooks')).isDirectory()).toBe(true);
  });

  it('refuses a protected folder that is a link, naming it and where it goes', () => {
    const { code, stderr } = prepare((dir) => symlinkSync('../../../OTHER', join(dir, '.vscode')));
    expect(code).toBe(1);
    expect(stderr).toBe(
      '`.vscode` in the working copy is a symbolic link (to `../../../OTHER`), and protected paths may not be links. Replace it with a real folder in the repository to use the container runtime.',
    );
  });

  it('refuses a protected file that is a link, a dangling one too, and creates nothing', () => {
    const { dir, code, stderr } = prepare((d) => symlinkSync('/does/not/exist', join(d, '.mcp.json')));
    expect(code).toBe(1);
    expect(stderr).toContain('`.mcp.json` in the working copy is a symbolic link (to `/does/not/exist`)');
    expect(stderr).toContain('with a real file');
    expect(existsSync(join(dir, '.vscode'))).toBe(false);
  });

  it('refuses a link on a folder above a protected path, naming both', () => {
    const { code, stderr } = prepare((dir) => {
      mkdirSync(join(dir, 'real'));
      symlinkSync('real', join(dir, '.claude'));
    });
    expect(code).toBe(1);
    expect(stderr).toMatch(/^`\.claude` \(which holds `\.claude\/[^`]+`\) is a symbolic link \(to `real`\)/);
  });

  it('refuses a link that stays inside the working copy as well', () => {
    const { code } = prepare((dir) => {
      mkdirSync(join(dir, 'tools'));
      symlinkSync('tools', join(dir, '.idea'));
    });
    expect(code).toBe(1);
  });

  it('does not follow a link elsewhere in the working copy, and does not mind one', () => {
    const { dir, code } = prepare((d) => {
      symlinkSync('../..', join(d, 'docs'));
      writeFileSync(join(d, 'README.md'), 'x');
    });
    expect(code).toBe(0);
    expect(lstatSync(join(dir, 'docs')).isSymbolicLink()).toBe(true);
  });

  it("strips control characters and backticks from the link's target, and cuts it at 80 characters", () => {
    const { stderr } = prepare((dir) => symlinkSync(`a\`b${'x'.repeat(100)}`, join(dir, '.ripgreprc')));
    expect(stderr.split('\n')).toHaveLength(1);
    expect(stderr).toContain(`(to \`ab${'x'.repeat(78)}…\`)`);
  });
});

describe('preparing a runtime', () => {
  const spec: SessionSpec = {
    project: 'DM',
    cwd,
    env: {},
    args: [],
    profile: profileOf(),
    readOnly: false,
    pageReading: { sites: [] },
    containerRuntime: { kind: 'docker-api' },
  };
  const make = (
    version: string,
    env: Record<string, string> = { DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind' },
    mountOptions = 'rw,nosuid,nodev,relatime',
  ) => {
    const calls: string[][] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const volumeInspect = args[0] === 'volume' && args[1] === 'inspect';
        return {
          code: 0,
          stdout:
            args[0] === 'exec'
              ? args.includes('sh')
                ? mountOptions
                : version
              : volumeInspect
                ? '{"Mountpoint":"/var/lib/docker/volumes/vol/_data"}'
                : '',
          stderr: '',
        };
      },
    } as unknown as Docker;
    let n = 0;
    const runtime = createContainerRuntime({
      docker,
      log: () => undefined,
      owner: 'vol',
      dataVolume: 'vol',
      instance: () => undefined,
      helperImage: async () => 'sha256:abc',
      env: () => env,
      name: (kind) => `devailoop-${kind}-0000000${n++}`,
      sleep: async () => undefined,
    });
    return { runtime, calls };
  };
  const prepare = (runtime: ReturnType<typeof make>['runtime']) =>
    runtime.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => false });

  it('sets the three variables and removes the sidecar on release', async () => {
    const { runtime, calls } = make('1.45');
    const made = await prepare(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(made.prepared.env).toMatchObject({
      DOCKER_HOST: 'unix:///run/devailoop-runtime/docker.sock',
      TESTCONTAINERS_RYUK_DISABLED: 'true',
      DOCKER_CONFIG: '/run/devailoop-runtime/docker',
    });
    expect(Object.keys(made.prepared.env)).not.toContain('TESTCONTAINERS_HOST_OVERRIDE');
    expect(made.prepared.socketVolume).toMatch(/-socket-/);
    await made.prepared.release();
    await made.prepared.release();
    // The bridge and the sidecar, once each; the socket's volume goes too.
    expect(calls.filter((c) => c[0] === 'rm')).toHaveLength(2);
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(made.prepared.socketVolume))).toBe(true);
  });

  it('refuses the session, and removes what it made, when the working copy is mounted without nosuid,nodev', async () => {
    const { runtime, calls } = make('1.45', undefined, 'rw,relatime');
    const made = await prepare(runtime);
    expect('prepared' in made).toBe(false);
    if ('prepared' in made) return;
    expect(made.problem).toContain('could not be made nosuid,nodev');
    expect(calls.some((c) => c[0] === 'rm' && c.includes('--volumes'))).toBe(true);
  });

  it('applies nosuid,nodev inside the daemon, once it answers and before the children are cleared', async () => {
    const { runtime, calls } = make('1.45');
    const made = await prepare(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    const applied = calls.findIndex((c) => c[0] === 'exec' && c.at(-2) === 'sh' && c.at(-1) === cwd);
    expect(applied).toBeGreaterThan(calls.findIndex((c) => c[0] === 'exec' && c.includes('version')));
    const script = calls[applied]!.at(-3)!;
    expect(script).toContain('nsenter -t "$pid" -U -m');
    expect(script).toContain('remount,bind,');
    expect(script).toContain('nosuid,nodev');
    // Source and target both: busybox's `mount` cannot remount a target it has to look up (container-runtime-docker.test.ts runs it).
    expect(script).toContain('nosuid,nodev" "$1" "$1"');
    await made.prepared.release();
  });

  const overCap = async (rmFails: boolean) => {
    const calls: string[][] = [];
    const lines: string[] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const du = args[0] === 'run' && args.includes('du');
        const rm = args[0] === 'volume' && args[1] === 'rm';
        if (rm && rmFails) return { code: 1, stdout: '', stderr: 'volume is in use\n' };
        return {
          code: 0,
          stdout: du
            ? '31457280\t/cache'
            : args[0] === 'exec'
              ? args.includes('sh')
                ? 'rw,nosuid,nodev'
                : '1.45'
              : '',
          stderr: '',
        };
      },
    } as unknown as Docker;
    let n = 0;
    const runtime = createContainerRuntime({
      docker,
      log: (l) => lines.push(l),
      owner: 'vol',
      dataVolume: 'vol',
      instance: () => undefined,
      helperImage: async () => 'sha256:abc',
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind', DEVAILOOP_CONTAINER_RUNTIME_DISK: '20g' }),
      name: (kind) => `devailoop-${kind}-0000000${n++}`,
      sleep: async () => undefined,
    });
    const made = await runtime.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => false });
    return { made, calls, lines, cache: cacheVolumeName('vol', 'DM') };
  };

  it('drops a cache volume over the disk cap before the sidecar starts, and logs it', async () => {
    const { made, calls, lines, cache } = await overCap(false);
    if (!('prepared' in made)) throw new Error(made.problem);
    const index = (match: (c: string[]) => boolean) => calls.findIndex(match);
    const rm = index((c) => c[0] === 'volume' && c[1] === 'rm' && c.at(-1) === cache && !c.includes('--force'));
    expect(rm).toBeGreaterThan(index((c) => c[0] === 'run' && c.includes('du')));
    expect(rm).toBeLessThan(index((c) => c[0] === 'run' && c.includes('--detach') && c.includes('--network-alias')));
    expect(calls.filter((c) => c[0] === 'volume' && c[1] === 'create' && c.at(-1) === cache)).toHaveLength(2);
    expect(lines.some((l) => l.includes('dropped') && l.includes(cache))).toBe(true);
    // The measuring helper carries the owner label, so the runner's sweep finds it.
    const du = calls.find((c) => c[0] === 'run' && c.includes('du'))!;
    expect(du).toContain(`${OWNER_LABEL}=vol`);
    await made.prepared.release();
  });

  it('keeps an over-cap volume that Docker refuses to remove (in use), logs why, and starts the session', async () => {
    const { made, calls, lines, cache } = await overCap(true);
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(calls.filter((c) => c[0] === 'volume' && c[1] === 'create' && c.at(-1) === cache)).toHaveLength(1);
    expect(calls.some((c) => c.includes('--force') && c.includes(cache))).toBe(false);
    const sidecar = calls.find((c) => c[0] === 'run' && c.includes('--network-alias'))!;
    expect(sidecar.some((a) => a.includes(`source=${cache},`))).toBe(true);
    expect(lines.some((l) => l.includes('not dropped') && l.includes('volume is in use'))).toBe(true);
    await made.prepared.release();
  });

  it('keeps a cache volume under the cap, and never a held one', async () => {
    const { runtime, calls } = make('1.45');
    const first = await prepare(runtime);
    const second = await prepare(runtime);
    if (!('prepared' in first) || !('prepared' in second)) throw new Error('not prepared');
    // The unmeasurable (empty) answer drops nothing, and the scratch volume of the concurrent session is not measured.
    expect(calls.filter((c) => c[0] === 'run' && c.includes('du'))).toHaveLength(1);
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && !c.includes('--force'))).toBe(false);
    await second.prepared.release();
    await first.prepared.release();
  });

  it('parses sizes', () => {
    expect(parseSize('20g')).toBe(20 * 1024 ** 3);
    expect(parseSize('512M')).toBe(512 * 1024 ** 2);
    expect(parseSize('1.5g')).toBe(1.5 * 1024 ** 3);
    expect(parseSize('lots')).toBeNull();
  });

  it('gives a concurrent session of the Project a scratch volume, removed with it', async () => {
    const { runtime, calls } = make('1.45');
    const first = await prepare(runtime);
    const second = await prepare(runtime);
    if (!('prepared' in first) || !('prepared' in second)) throw new Error('not prepared');
    const volumes = calls
      .filter((c) => c[0] === 'volume' && c[1] === 'create' && !c.includes('type=tmpfs'))
      .map((c) => c.at(-1));
    expect(volumes[0]).toBe(cacheVolumeName('vol', 'DM'));
    expect(volumes[1]).toContain('-scratch-');
    await second.prepared.release();
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(volumes[1]!))).toBe(true);
    await first.prepared.release();
  });

  it('gives a scratch request its own empty volume, never the cache, so a build Run still gets the cache', async () => {
    const { runtime, calls } = make('1.45');
    const review = await runtime.prepare({ spec, dataRoot: 'scratch', net, isStopped: () => false });
    const build = await prepare(runtime);
    if (!('prepared' in review) || !('prepared' in build)) throw new Error('not prepared');
    const volumes = calls
      .filter((c) => c[0] === 'volume' && c[1] === 'create' && !c.includes('type=tmpfs'))
      .map((c) => c.at(-1)!);
    expect(volumes[0]).toMatch(/-scratch-/);
    expect(volumes[0]).not.toBe(cacheVolumeName('vol', 'DM'));
    expect(volumes[1]).toBe(cacheVolumeName('vol', 'DM'));
    const sidecars = calls.filter((c) => c[0] === 'run' && c.includes('--network-alias'));
    expect(JSON.stringify(sidecars[0])).not.toContain(`source=${cacheVolumeName('vol', 'DM')},`);
    expect(sidecars[0]!.join(' ')).toContain(`source=${volumes[0]},`);
    await review.prepared.release();
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(volumes[0]!))).toBe(true);
    await build.prepared.release();
  });

  it('runs no helper for a read-only session', async () => {
    const { runtime, calls } = make('1.45');
    const made = await runtime.prepare({
      spec: { ...spec, readOnly: true },
      dataRoot: 'scratch',
      net,
      isStopped: () => false,
    });
    expect('prepared' in made).toBe(true);
    // The bridge starts with sh too, to write the docker client's configuration; no other container may.
    expect(calls.some((c) => c[c.indexOf('--entrypoint') + 1] === 'sh' && !c.includes(BRIDGE_SCRIPT))).toBe(false);
  });

  it("clears the sidecar's children after it is ready and before it is removed, keeping images", async () => {
    const { runtime, calls } = make('1.45');
    const made = await prepare(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    const clears = () =>
      calls
        .map((c, i) => (c[0] === 'exec' && c.includes('sh') && !c.join(' ').includes('mountinfo') ? i : -1))
        .filter((i) => i >= 0);
    const ready = calls.findIndex((c) => c[0] === 'exec' && c.includes('version'));
    expect(clears()).toHaveLength(1);
    expect(clears()[0]).toBeGreaterThan(ready);
    const script = calls[clears()[0]!]!.at(-1)!;
    expect(script).toContain('volume prune -af');
    expect(script).toContain('network prune');
    expect(script).not.toContain('image prune');
    await made.prepared.release();
    expect(clears()).toHaveLength(2);
    expect(clears()[1]).toBeLessThan(calls.findIndex((c) => c[0] === 'rm'));
  });

  it('starts the bridge after the sidecar answers, and waits for its socket', async () => {
    const { runtime, calls } = make('1.45');
    const made = await prepare(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    const bridge = calls.findIndex((c) => c[0] === 'run' && c.includes(BRIDGE_SCRIPT));
    expect(bridge).toBeGreaterThan(calls.findIndex((c) => c[0] === 'exec' && c.includes('version')));
    expect(calls.findIndex((c) => c[0] === 'exec' && c.includes('-S'))).toBeGreaterThan(bridge);
  });

  it('refuses when the operator has not enabled it, or the API is too old', async () => {
    const off = await prepare(make('1.45', {}).runtime);
    expect(off).toMatchObject({ refusal: { code: 'container-runtime-unavailable', reason: 'not-enabled' } });
    const old = make('1.40');
    const refused = await prepare(old.runtime);
    expect(refused).toMatchObject({ refusal: { reason: 'not-supported' } });
    expect(old.calls.some((c) => c[0] === 'rm')).toBe(true);
  });
});

describe('which requests share the Project cache', () => {
  const session = { project: 'DM', cwd, env: {}, args: [], readOnly: false };
  const command = { project: 'DM', cwd, script: 'true', allowedDomains: [], denyRead: [] };
  it('is only a session that may write the working copy (a build Run)', () => {
    expect(runtimeDataRoot(session)).toBe('project-cache');
  });
  it('is not a code review, a command (the Test step, merge checks) or anything unrecognised', () => {
    expect(runtimeDataRoot({ ...session, readOnly: true })).toBe('scratch');
    expect(runtimeDataRoot(command)).toBe('scratch');
    expect(runtimeDataRoot({ ...command, readOnly: false })).toBe('scratch');
    expect(runtimeDataRoot({})).toBe('scratch');
    expect(runtimeDataRoot({ readOnly: 'no' })).toBe('scratch');
  });
});
