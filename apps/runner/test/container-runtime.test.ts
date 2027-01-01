import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { SessionSpec } from '../src/backend';
import {
  BRIDGE_PORTS_SCRIPT,
  BRIDGE_SCRIPT,
  CACHE_KEEP,
  CLEAR_CACHE_SCRIPT,
  CONTAINER_RUNTIME_ENV_NAMES,
  CONTAINER_RUNTIME_SOCKET_DIR,
  dockerClientConfigEnv,
  apiVersionAtLeast,
  bridgeRunArgs,
  cacheClearHelperArgs,
  CACHE_IDENTITY_LABEL,
  WORKING_COPIES_SCRIPT,
  cacheVolumeName,
  parseWorkingCopies,
  pruneRuntimeCaches,
  ticketOfWorkingDirectory,
  workingCopiesHelperArgs,
  parseSize,
  PORT_RANGE_SCRIPT,
  STOP_FORWARDER_SCRIPT,
  pinnedSidecarAddress,
  portForwardCheck,
  portForwardEnv,
  ROOTLESS_PRELUDE,
  containerRuntimeProblem,
  containerRuntimeSettings,
  type ContainerRuntimeSettings,
  createContainerRuntime,
  dockerClientConfig,
  CHAIN_REFUSED_EXIT,
  PROTECTED_PATHS_SCRIPT,
  WORKING_COPY_CHAIN_SCRIPT,
  workingCopyChainHelperArgs,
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
  it('came before protocol 12 and has only the docker-api kind', () => {
    expect(RUNNER_PROTOCOL_VERSION).toBeGreaterThanOrEqual(12);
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
    expect(Object.keys(env)).toHaveLength(4);
  });

  it('keeps the state of image builds out of the client’s configuration, which is read-only', () => {
    const env = dockerClientConfigEnv();
    expect(env.BUILDX_CONFIG).toBe('/dev/shm/devailoop-buildx');
    expect(env.BUILDX_CONFIG!.startsWith(`${CONTAINER_RUNTIME_SOCKET_DIR}/`)).toBe(false);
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
    // No `httpProxy` (DAIL-3538): the proxy refuses plain HTTP, so a call to `http://web` must not be sent to it.
    expect(JSON.parse(dockerClientConfig(net))).toEqual({
      proxies: { default: { httpsProxy: 'http://172.20.0.2:3128', noProxy: 'localhost,127.0.0.1,::1' } },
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
      // DAIL-3591: so many connections and no more, and each TCP socket's buffers capped, to stay within the memory limit.
      'UNIX-LISTEN:/run/devailoop-runtime/docker.sock,fork,mode=0666,max-children=192,backlog=128',
      'TCP:container-runtime:2375,rcvbuf=131072,sndbuf=131072',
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

/** What a fake Docker answers for the working-copy listing and the cache volume's identity label: the working copy DM-1, with identity `12:1700000000.5`. */
const IDENTITY = '12:1700000000.5';
const workingCopyAnswer = (args: string[], listing = 'DM-1\x0012\x001700000000.5\x00') => {
  if (args[0] === 'run' && args.includes(WORKING_COPIES_SCRIPT)) return { code: 0, stdout: listing, stderr: '' };
  if (args[0] === 'volume' && args[1] === 'inspect' && args.includes(`{{index .Labels "${CACHE_IDENTITY_LABEL}"}}`))
    return { code: 0, stdout: `${IDENTITY}\n`, stderr: '' };
  return undefined;
};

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
      cacheVolume: cacheVolumeName('vol', 'DM-1'),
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

describe('the working copy chain script', () => {
  const root = mkdtempSync(join(tmpdir(), 'chain-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  /** A Project directory with a working copy, changed by `setup` (given the Project directory), then checked. */
  const check = (setup: (project: string) => void) => {
    const project = join(root, `P${n++}`);
    mkdirSync(join(project, 'working-copies', 'P-1'), { recursive: true });
    setup(project);
    const cwd = join(project, 'working-copies', 'P-1');
    const ran = spawnSync('sh', ['-c', WORKING_COPY_CHAIN_SCRIPT, 'sh', project, cwd], { encoding: 'utf8' });
    return { project, code: ran.status, stderr: ran.stderr.trim() };
  };

  it('passes a working copy that is a real folder in real folders, and creates nothing', () => {
    const { project, code, stderr } = check(() => {});
    expect([code, stderr]).toEqual([0, '']);
    expect(readdirSync(project)).toEqual(['working-copies']);
  });

  it('refuses a working copy that is a link, naming it and where it goes, and tells what to do', () => {
    const { project, code, stderr } = check((p) => {
      rmSync(join(p, 'working-copies', 'P-1'), { recursive: true });
      symlinkSync('../../Q/working-copies/Q-3', join(p, 'working-copies', 'P-1'));
    });
    expect(code).toBe(CHAIN_REFUSED_EXIT);
    expect(stderr).toContain(
      `\`${project}/working-copies/P-1\` is a symbolic link (to \`../../Q/working-copies/Q-3\`)`,
    );
    expect(stderr).toContain('broken out of its sandbox');
    expect(stderr).toContain('remove the link itself');
  });

  it('refuses working-copies being a link, and a link that dangles', () => {
    const { project, code, stderr } = check((p) => {
      rmSync(join(p, 'working-copies'), { recursive: true });
      symlinkSync('../..', join(p, 'working-copies'));
    });
    expect(code).toBe(CHAIN_REFUSED_EXIT);
    expect(stderr).toContain(`\`${project}/working-copies\` is a symbolic link (to \`../..\`)`);
    const dangling = check((p) => {
      rmSync(join(p, 'working-copies', 'P-1'), { recursive: true });
      symlinkSync('/does/not/exist', join(p, 'working-copies', 'P-1'));
    });
    expect(dangling.code).toBe(CHAIN_REFUSED_EXIT);
    expect(dangling.stderr).toContain('a symbolic link (to `/does/not/exist`)');
  });

  it('refuses a working copy that is missing or a file', () => {
    const missing = check((p) => rmSync(join(p, 'working-copies', 'P-1'), { recursive: true }));
    expect(missing.code).toBe(CHAIN_REFUSED_EXIT);
    expect(missing.stderr).toContain('is missing or is not a folder');
    const file = check((p) => {
      rmSync(join(p, 'working-copies', 'P-1'), { recursive: true });
      writeFileSync(join(p, 'working-copies', 'P-1'), '');
    });
    expect(file.code).toBe(CHAIN_REFUSED_EXIT);
  });

  it('writes a link target with no control character or backtick, cut at 80 characters', () => {
    const { stderr } = check((p) => {
      rmSync(join(p, 'working-copies', 'P-1'), { recursive: true });
      symlinkSync(`a\`b\n${'x'.repeat(200)}`, join(p, 'working-copies', 'P-1'));
    });
    expect(stderr.split('\n')).toHaveLength(1);
    expect(stderr).toContain(`(to \`ab${'x'.repeat(78)}…\`)`);
  });

  it('is run by a helper of the runner’s own image with no network and the Project’s directory only, read-only', () => {
    const args = workingCopyChainHelperArgs({
      name: 'h',
      image: 'runner',
      dataVolume: 'vol',
      project: 'DM',
      cwd: '/data/projects/DM/working-copies/DM-1',
      owner: 'vol',
    });
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'none']);
    const mounts = args.filter((a) => a.startsWith('type=volume'));
    expect(mounts).toEqual([
      'type=volume,source=vol,target=/data/projects/DM,volume-subpath=projects/DM,volume-nocopy,readonly',
    ]);
    expect(args.slice(-3)).toEqual(['sh', '/data/projects/DM', '/data/projects/DM/working-copies/DM-1']);
    expect(args).toContain('runner');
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

describe('the offline clear of a cache volume', () => {
  const root = mkdtempSync(join(tmpdir(), 'clear-cache-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const file = (path: string, text = 'x') => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  /** A data-root as a dockerd leaves it, with one container (layer `A`) and one image layer (`B`). */
  const tree = () => {
    const dir = join(root, `dr${n++}`);
    for (const path of [
      'containers/c1/config.v2.json',
      'containers/c1/hostconfig.json',
      'network/files/local-kv.db',
      'volumes/metadata.db',
      'plugins/p/config.json',
      'swarm/state.json',
      'tmp/t',
      'engine-id',
      `overlay2/${A}/diff/planted`,
      `overlay2/${A}-init/diff/x`,
      `overlay2/${B}/diff/layer`,
      'buildkit/cache.db',
      'image/overlay2/imagedb/content/sha256/abc',
      'image/overlay2/repositories.json',
    ])
      file(join(dir, path));
    file(join(dir, 'image/overlay2/layerdb/mounts/c1/mount-id'), A);
    file(join(dir, 'image/overlay2/layerdb/mounts/c1/init-id'), `${A}-init`);
    return dir;
  };
  const clear = (dir: string) =>
    spawnSync('sh', ['-c', CLEAR_CACHE_SCRIPT, 'sh', dir], { encoding: 'utf8', timeout: 20_000 });

  it('removes the records of containers, networks, volumes, plugins and swarm, and the containers layers, and keeps images and the build cache', () => {
    const dir = tree();
    const ran = clear(dir);
    expect(ran.status, ran.stderr).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['buildkit', 'image', 'overlay2']);
    expect(readdirSync(join(dir, 'overlay2'))).toEqual([B]);
    expect(existsSync(join(dir, 'image/overlay2/layerdb/mounts'))).toBe(false);
    expect(existsSync(join(dir, 'image/overlay2/imagedb/content/sha256/abc'))).toBe(true);
    expect(existsSync(join(dir, 'image/overlay2/repositories.json'))).toBe(true);
    expect(existsSync(join(dir, 'buildkit/cache.db'))).toBe(true);
  });

  it('is repeatable, and succeeds on an empty volume', () => {
    const dir = tree();
    expect(clear(dir).status).toBe(0);
    expect(clear(dir).status).toBe(0);
    const empty = join(root, `dr${n++}`);
    mkdirSync(empty);
    expect(clear(empty).status).toBe(0);
  });

  it('removes entries with odd names, hidden ones included', () => {
    const dir = tree();
    file(join(dir, '.hidden/x'));
    file(join(dir, '..dots/x'));
    file(join(dir, 'image buildkit/x'));
    expect(clear(dir).status).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['buildkit', 'image', 'overlay2']);
  });

  it('does not follow an id that leads out of the layer folder', () => {
    const dir = tree();
    // 64 characters that would reach the build cache through `overlay2/..`.
    const sneaky = '../buildkit/'.padEnd(64, 'y');
    file(join(dir, 'buildkit', ''.padEnd(52, 'y')));
    file(join(dir, 'image/overlay2/layerdb/mounts/c2/mount-id'), sneaky);
    expect(clear(dir).status).toBe(0);
    expect(existsSync(join(dir, 'buildkit', ''.padEnd(52, 'y')))).toBe(true);
  });

  it('ignores an id that is too long, has several lines, or is not hexadecimal, and reads no more than a few bytes of it', () => {
    const dir = tree();
    file(join(dir, 'image/overlay2/layerdb/mounts/c2/mount-id'), `${B}\n${'z'.repeat(5)}`);
    file(join(dir, 'image/overlay2/layerdb/mounts/c3/mount-id'), 'b'.repeat(2_000_000));
    file(join(dir, 'image/overlay2/layerdb/mounts/c4/mount-id'), 'B'.repeat(64));
    file(join(dir, 'image/overlay2/layerdb/mounts/c5/mount-id'), `${B}-init-init`);
    expect(clear(dir).status).toBe(0);
    expect(existsSync(join(dir, `overlay2/${B}/diff/layer`))).toBe(true);
    expect(existsSync(join(dir, `overlay2/${A}`))).toBe(false);
  });

  it('does not open a FIFO or a link where an id file belongs', () => {
    const dir = tree();
    mkdirSync(join(dir, 'image/overlay2/layerdb/mounts/c2'), { recursive: true });
    expect(spawnSync('mkfifo', [join(dir, 'image/overlay2/layerdb/mounts/c2/mount-id')]).status).toBe(0);
    mkdirSync(join(dir, 'image/overlay2/layerdb/mounts/c3'), { recursive: true });
    file(join(dir, 'outside-id'), B);
    symlinkSync(join(dir, 'outside-id'), join(dir, 'image/overlay2/layerdb/mounts/c3/mount-id'));
    symlinkSync(join(dir, 'overlay2'), join(dir, 'image/overlay2/layerdb/mounts/c4'));
    const ran = clear(dir);
    expect(ran.status, ran.stderr).toBe(0);
    expect(existsSync(join(dir, `overlay2/${B}/diff/layer`))).toBe(true);
  });

  it('removes a link where a container record belongs without following it', () => {
    const dir = tree();
    const outside = join(root, `outside${n++}`);
    file(join(outside, 'keep'));
    symlinkSync(outside, join(dir, 'containers/link'));
    symlinkSync(outside, join(dir, 'volumes-link'));
    expect(clear(dir).status).toBe(0);
    expect(existsSync(join(outside, 'keep'))).toBe(true);
    expect(existsSync(join(dir, 'volumes-link'))).toBe(false);
  });

  it.each([...CACHE_KEEP])('refuses a kept folder that is a link (%s), and removes nothing under it', (name) => {
    const dir = tree();
    const outside = join(root, `outside${n++}`);
    file(join(outside, 'keep'));
    rmSync(join(dir, name), { recursive: true, force: true });
    symlinkSync(outside, join(dir, name));
    const ran = clear(dir);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(`${name} is not a plain folder`);
    expect(existsSync(join(outside, 'keep'))).toBe(true);
  });

  it('refuses an image folder whose layerdb is a link', () => {
    const dir = tree();
    const outside = join(root, `outside${n++}`);
    mkdirSync(join(outside, 'mounts/c9'), { recursive: true });
    rmSync(join(dir, 'image/overlay2/layerdb'), { recursive: true });
    symlinkSync(outside, join(dir, 'image/overlay2/layerdb'));
    const ran = clear(dir);
    expect(ran.status).toBe(1);
    expect(existsSync(join(outside, 'mounts/c9'))).toBe(true);
  });

  it('runs as the helper: no network, a read-only root, two capabilities, the volume only, and the script', () => {
    const args = cacheClearHelperArgs({ name: 'h', image: 'img', volume: 'vol', owner: 'o', instance: 'i' });
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after('--network')).toBe('none');
    expect(args).toContain('--read-only');
    expect(after('--user')).toBe('0');
    expect(after('--cap-drop')).toBe('ALL');
    expect(args.filter((a, i) => args[i - 1] === '--cap-add')).toEqual(['DAC_OVERRIDE', 'FOWNER']);
    expect(args).toContain('no-new-privileges');
    expect(args.filter((a, i) => args[i - 1] === '--mount')).toEqual([
      'type=volume,source=vol,target=/cache,volume-nocopy',
    ]);
    expect(args).toContain(`${OWNER_LABEL}=o`);
    expect(args.slice(-5)).toEqual(['img', '-c', CLEAR_CACHE_SCRIPT, 'sh', '/cache']);
    expect(args.some((a) => a.includes('/var/run/docker.sock'))).toBe(false);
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
        const known = workingCopyAnswer(args);
        if (known) return known;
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
      BUILDX_CONFIG: '/dev/shm/devailoop-buildx',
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
        const known = workingCopyAnswer(args);
        if (known) return known;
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
    return { made, calls, lines, cache: cacheVolumeName('vol', 'DM-1') };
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
    expect(volumes[0]).toBe(cacheVolumeName('vol', 'DM-1'));
    expect(volumes[1]).toContain('-scratch-');
    await second.prepared.release();
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(volumes[1]!))).toBe(true);
    await first.prepared.release();
  });

  it('gives a branch merge an empty volume, removed with its session, never a cache', async () => {
    const { runtime, calls } = make('1.45');
    const merge = { ...spec, cwd: '/data/projects/DM/working-copies/DM-B3' };
    const made = await runtime.prepare({ spec: merge, dataRoot: 'project-cache', net, isStopped: () => false });
    if (!('prepared' in made)) throw new Error(made.problem);
    const volume = calls.find((c) => c[0] === 'volume' && c[1] === 'create' && !c.includes('type=tmpfs'))!;
    expect(volume.at(-1)).toContain('-scratch-');
    await made.prepared.release();
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(volume.at(-1)!))).toBe(true);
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
    expect(volumes[0]).not.toBe(cacheVolumeName('vol', 'DM-1'));
    expect(volumes[1]).toBe(cacheVolumeName('vol', 'DM-1'));
    const sidecars = calls.filter((c) => c[0] === 'run' && c.includes('--network-alias'));
    expect(JSON.stringify(sidecars[0])).not.toContain(`source=${cacheVolumeName('vol', 'DM-1')},`);
    expect(sidecars[0]!.join(' ')).toContain(`source=${volumes[0]},`);
    await review.prepared.release();
    expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(volumes[0]!))).toBe(true);
    await build.prepared.release();
  });

  it('runs only the check of the working directory for a read-only session, not the helper that writes', async () => {
    const { runtime, calls } = make('1.45');
    const made = await runtime.prepare({
      spec: { ...spec, readOnly: true },
      dataRoot: 'scratch',
      net,
      isStopped: () => false,
    });
    expect('prepared' in made).toBe(true);
    // The bridge starts with sh too, to write the docker client's configuration; no other container may.
    const helpers = calls.filter(
      (c) => c[c.indexOf('--entrypoint') + 1] === 'sh' && !c.includes(BRIDGE_SCRIPT) && !c.includes(ROOTLESS_PRELUDE),
    );
    expect(helpers.map((c) => c.includes(WORKING_COPY_CHAIN_SCRIPT))).toEqual([true]);
  });

  it('refuses a session whose working directory chain is refused, with the helper’s line, starting no sidecar and not offering to go on without a runtime', async () => {
    const calls: string[][] = [];
    const line = 'The working copy was not used: `/data/projects/DM/working-copies` is a symbolic link.';
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const chain = args.includes(WORKING_COPY_CHAIN_SCRIPT);
        return { code: chain ? CHAIN_REFUSED_EXIT : 0, stdout: '', stderr: chain ? `${line}\n` : '' };
      },
    } as unknown as Docker;
    const runtime = createContainerRuntime({
      docker,
      log: () => undefined,
      owner: 'vol',
      dataVolume: 'vol',
      instance: () => undefined,
      helperImage: async () => 'sha256:abc',
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind' }),
      name: (kind) => `devailoop-${kind}`,
      sleep: async () => undefined,
    });
    for (const readOnly of [true, false]) {
      const made = await runtime.prepare({
        spec: { ...spec, readOnly },
        dataRoot: 'scratch',
        net,
        isStopped: () => false,
      });
      expect(made).toEqual({ problem: line });
    }
    expect(calls.some((c) => c.includes('--network-alias'))).toBe(false);
  });

  it("clears the sidecar's children after it is ready and before it is removed, keeping images", async () => {
    const { runtime, calls } = make('1.45');
    const made = await prepare(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    const clears = () =>
      calls
        .map((c, i) =>
          c[0] === 'exec' && c.includes('sh') && !c.join(' ').includes('mountinfo') && !c.includes(PORT_RANGE_SCRIPT)
            ? i
            : -1,
        )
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

  describe('the offline clear', () => {
    type Override = (args: string[]) => { code: number; stdout?: string; stderr?: string } | undefined;
    const build = (override: Override = () => undefined, noImageAt = 0) => {
      const calls: string[][] = [];
      const lines: string[] = [];
      const docker = {
        exec: async (args: string[]) => {
          calls.push(args);
          const given = override(args);
          if (given) return { stdout: '', stderr: '', ...given };
          const known = workingCopyAnswer(args);
          if (known) return known;
          const volumeInspect = args[0] === 'volume' && args[1] === 'inspect';
          return {
            code: 0,
            stdout:
              args[0] === 'exec'
                ? args.includes('sh')
                  ? 'rw,nosuid,nodev'
                  : '1.45'
                : volumeInspect
                  ? '{"Mountpoint":"/x"}'
                  : '',
            stderr: '',
          };
        },
      } as unknown as Docker;
      let n = 0;
      let asked = 0;
      const runtime = createContainerRuntime({
        docker,
        log: (l) => lines.push(l),
        owner: 'vol',
        dataVolume: 'vol',
        instance: () => undefined,
        helperImage: async () => (++asked === noImageAt ? null : 'sha256:abc'),
        env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind' }),
        name: (kind) => `devailoop-${kind}-0000000${n++}`,
        sleep: async () => undefined,
      });
      return { runtime, calls, lines };
    };
    const isClear = (c: string[]) => c[0] === 'run' && c.includes(CLEAR_CACHE_SCRIPT);
    const isSidecar = (c: string[]) => c[0] === 'run' && c.includes('--network-alias');
    const cache = cacheVolumeName('vol', 'DM-1');
    const mounted = (c: string[]) => c.filter((a) => a.startsWith('type=volume,source=')).map((a) => a.split(',')[1]);

    it('clears the cache before the sidecar starts on it, and again after the sidecar is removed', async () => {
      const { runtime, calls } = build();
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      const first = calls.findIndex(isClear);
      expect(first).toBeGreaterThan(-1);
      expect(first).toBeLessThan(calls.findIndex(isSidecar));
      expect(calls[first]).toContain(`type=volume,source=${cache},target=/cache,volume-nocopy`);
      // Not after the daemon answers: the clear that counts must not depend on it.
      expect(first).toBeLessThan(calls.findIndex((c) => c[0] === 'exec' && c.includes('version')));
      await made.prepared.release();
      const last = calls.findLastIndex(isClear);
      expect(last).toBeGreaterThan(first);
      expect(last).toBeGreaterThan(calls.findLastIndex((c) => c[0] === 'rm' && c.includes('--volumes')));
      expect(calls.filter(isClear)).toHaveLength(2);
    });

    it('does not clear a scratch volume, which starts empty', async () => {
      const { runtime, calls } = build();
      const made = await runtime.prepare({ spec, dataRoot: 'scratch', net, isStopped: () => false });
      if (!('prepared' in made)) throw new Error(made.problem);
      await made.prepared.release();
      expect(calls.some(isClear)).toBe(false);
    });

    const dropsCache = (c: string[]) =>
      c[0] === 'volume' && c[1] === 'rm' && !c.includes('--force') && c.at(-1) === cache;

    it('drops the cache volume when the clear fails on a volume nothing uses, and starts on a fresh cache', async () => {
      const { runtime, calls, lines } = build((c) =>
        isClear(c) ? { code: 1, stderr: 'image holds a link or a file where a folder belongs\n' } : undefined,
      );
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      const dropped = calls.findIndex(dropsCache);
      expect(dropped).toBeGreaterThan(calls.findIndex(isClear));
      expect(dropped).toBeLessThan(calls.findIndex(isSidecar));
      // Made again, empty, and mounted: one planted file does not turn the cache off for the Project.
      expect(calls.filter((c) => c[0] === 'volume' && c[1] === 'create' && c.at(-1) === cache)).toHaveLength(2);
      expect(mounted(calls.find(isSidecar)!)[0]).toBe(`source=${cache}`);
      expect(calls.some((c) => c[0] === 'rm' && c.includes('--force') && c.at(-1)!.includes('clear'))).toBe(true);
      expect(lines.some((l) => l.includes('was dropped') && l.includes('a file where a folder belongs'))).toBe(true);
      expect(calls.some((c) => c[0] === 'volume' && c[1] === 'create' && c.at(-1)!.includes('-scratch-'))).toBe(false);
      await made.prepared.release();
    });

    it('gives the session an empty volume, never the cache, when the failing cache cannot be dropped, and says why', async () => {
      const { runtime, calls, lines } = build((c) =>
        isClear(c)
          ? { code: 1, stderr: 'overlay2 is not a plain folder\n' }
          : dropsCache(c)
            ? { code: 1, stderr: 'volume is in use\n' }
            : undefined,
      );
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      expect(mounted(calls.find(isSidecar)!)[0]).toMatch(new RegExp(`^source=${cache}-scratch-`));
      expect(calls.some((c) => c[0] === 'rm' && c.includes('--force') && c.at(-1)!.includes('clear'))).toBe(true);
      expect(
        lines.some(
          (l) =>
            l.includes('is not used') && l.includes('overlay2 is not a plain folder') && l.includes('volume is in use'),
        ),
      ).toBe(true);
      await made.prepared.release();
      // The scratch volume goes, and the cache is not cleared again (nothing ran on it).
      expect(calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.at(-1)!.includes('-scratch-'))).toBe(true);
      expect(calls.filter(isClear)).toHaveLength(1);
      // The next session tries the cache again from the start.
      const next = await prepare(runtime);
      if (!('prepared' in next)) throw new Error(next.problem);
      expect(calls.filter(isClear)).toHaveLength(2);
      await next.prepared.release();
    });

    it('does not use the cache when the runner has no image to clear it with', async () => {
      const { runtime, calls, lines } = build(undefined, 3); // the listing asks first, the size check second, the clear third
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      expect(calls.some(isClear)).toBe(false);
      expect(calls.some(dropsCache)).toBe(false);
      expect(mounted(calls.find(isSidecar)!)[0]).toContain('-scratch-');
      expect(lines.some((l) => l.includes('own image'))).toBe(true);
      await made.prepared.release();
    });

    describe('a cache for each Ticket (DAIL-2251)', () => {
      const created = (calls: string[][]) => calls.filter((c) => c[0] === 'volume' && c[1] === 'create');
      const sidecarOf = (calls: string[][]) => mounted(calls.find(isSidecar)!)[0];

      it('names the cache for the Ticket of the working copy, and labels it with the Ticket and the working copy', async () => {
        const { runtime, calls } = build();
        const made = await prepare(runtime);
        if (!('prepared' in made)) throw new Error(made.problem);
        expect(cache).not.toBe(cacheVolumeName('vol', 'DM-2'));
        expect(sidecarOf(calls)).toBe(`source=${cache}`);
        const args = created(calls)
          .find((c) => c.at(-1) === cache)!
          .join(' ');
        expect(args).toContain('devailoop.runtime-project=DM');
        expect(args).toContain('devailoop.runtime-ticket=DM-1');
        expect(args).toContain(`${CACHE_IDENTITY_LABEL}=${IDENTITY}`);
        await made.prepared.release();
      });

      it('gives a Ticket that is not DM-1 a cache of its own, and the same one every time', async () => {
        const other = { ...spec, cwd: '/data/projects/DM/working-copies/DM-2' };
        const { runtime, calls } = build((c) =>
          c[0] === 'run' && c.includes(WORKING_COPIES_SCRIPT)
            ? { code: 0, stdout: 'DM-1\x0012\x001700000000.5\x00DM-2\x0013\x001700000001.5\x00' }
            : c[0] === 'volume' && c[1] === 'inspect' && c.includes(`{{index .Labels "${CACHE_IDENTITY_LABEL}"}}`)
              ? { code: 0, stdout: c.at(-1)!.endsWith('dm-2') ? '13:1700000001.5\n' : `${IDENTITY}\n` }
              : undefined,
        );
        const first = await runtime.prepare({ spec: other, dataRoot: 'project-cache', net, isStopped: () => false });
        if (!('prepared' in first)) throw new Error(first.problem);
        expect(sidecarOf(calls)).toBe(`source=${cacheVolumeName('vol', 'DM-2')}`);
        await first.prepared.release();
        const again = await runtime.prepare({ spec: other, dataRoot: 'project-cache', net, isStopped: () => false });
        if (!('prepared' in again)) throw new Error(again.problem);
        const sidecars = calls.filter(isSidecar).map((c) => mounted(c)[0]);
        expect(sidecars).toEqual(Array(2).fill(`source=${cacheVolumeName('vol', 'DM-2')}`));
        expect(
          calls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.at(-1) === cacheVolumeName('vol', 'DM-2')),
        ).toBe(false);
        await again.prepared.release();
      });

      it('gives a writable session whose directory is not a Ticket working copy an empty volume, and says why', async () => {
        const { runtime, calls, lines } = build();
        const made = await runtime.prepare({
          spec: { ...spec, cwd: '/data/projects/DM/working-copies/DM-1/sub' },
          dataRoot: 'project-cache',
          net,
          isStopped: () => false,
        });
        if (!('prepared' in made)) throw new Error(made.problem);
        expect(sidecarOf(calls)).toContain('-scratch-');
        expect(lines.some((l) => l.includes("not a Ticket's working copy"))).toBe(true);
        await made.prepared.release();
      });

      it.each([
        [
          'the listing fails',
          (c: string[]) => (c.includes(WORKING_COPIES_SCRIPT) ? { code: 1, stderr: 'x\n' } : undefined),
        ],
        [
          'the birth time is not reported',
          (c: string[]) => (c.includes(WORKING_COPIES_SCRIPT) ? { code: 0, stdout: 'DM-1\x0012\x000\x00' } : undefined),
        ],
        [
          'the working copy is not in the list',
          (c: string[]) => (c.includes(WORKING_COPIES_SCRIPT) ? { code: 0, stdout: '' } : undefined),
        ],
      ])('gives the session an empty volume when %s', async (_why, override) => {
        const { runtime, calls } = build(override);
        const made = await prepare(runtime);
        if (!('prepared' in made)) throw new Error(made.problem);
        expect(sidecarOf(calls)).toContain('-scratch-');
        expect(calls.some(isClear)).toBe(false);
        await made.prepared.release();
      });

      const otherIdentity = (c: string[]) =>
        c[0] === 'volume' && c[1] === 'inspect' && c.includes(`{{index .Labels "${CACHE_IDENTITY_LABEL}"}}`)
          ? { code: 0, stdout: '99:1600000000.1\n' }
          : undefined;

      it('removes a cache of another working copy and starts it again empty', async () => {
        const { runtime, calls, lines } = build(otherIdentity);
        const made = await prepare(runtime);
        if (!('prepared' in made)) throw new Error(made.problem);
        expect(calls.filter(dropsCache)).toHaveLength(1);
        expect(created(calls).filter((c) => c.at(-1) === cache)).toHaveLength(2);
        expect(sidecarOf(calls)).toBe(`source=${cache}`);
        expect(lines.some((l) => l.includes('another working copy'))).toBe(true);
        await made.prepared.release();
      });

      it('never uses a cache of another working copy that cannot be removed', async () => {
        const { runtime, calls } = build((c) =>
          dropsCache(c) ? { code: 1, stderr: 'volume is in use\n' } : otherIdentity(c),
        );
        const made = await prepare(runtime);
        if (!('prepared' in made)) throw new Error(made.problem);
        expect(sidecarOf(calls)).toContain('-scratch-');
        expect(mounted(calls.find(isSidecar)!).join()).not.toContain(`source=${cache},`);
        expect(calls.some(isClear)).toBe(false);
        await made.prepared.release();
      });
    });

    it('does not clear, or use, a cache that a container of another session still uses', async () => {
      const { runtime, calls } = build((c) => (c[0] === 'ps' ? { code: 0, stdout: 'abc123\n' } : undefined));
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      expect(calls.some((c) => c[0] === 'ps' && c.includes(`volume=${cache}`))).toBe(true);
      expect(calls.some(isClear)).toBe(false);
      expect(calls.some(dropsCache)).toBe(false);
      expect(mounted(calls.find(isSidecar)!)[0]).toContain('-scratch-');
      await made.prepared.release();
    });

    it('does not use the cache when it cannot be told whether it is in use', async () => {
      const { runtime, calls } = build((c) => (c[0] === 'ps' ? { code: 1, stderr: 'no daemon\n' } : undefined));
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      expect(calls.some(isClear)).toBe(false);
      expect(calls.some(dropsCache)).toBe(false);
      expect(mounted(calls.find(isSidecar)!)[0]).toContain('-scratch-');
      await made.prepared.release();
    });

    it('only logs a clear after the session that fails, and keeps the cache for the next session', async () => {
      let sessionEnded = false;
      const { runtime, calls, lines } = build((c) =>
        sessionEnded && isClear(c) ? { code: 1, stderr: 'timed out\n' } : undefined,
      );
      const made = await prepare(runtime);
      if (!('prepared' in made)) throw new Error(made.problem);
      sessionEnded = true;
      await made.prepared.release();
      expect(lines.some((l) => l.includes('was not cleared after the session') && l.includes('timed out'))).toBe(true);
      sessionEnded = false;
      const next = await prepare(runtime);
      if (!('prepared' in next)) throw new Error(next.problem);
      expect(mounted(calls.filter(isSidecar).at(-1)!)[0]).toBe(`source=${cache}`);
      await next.prepared.release();
    });

    it('clears the cache after a sidecar that failed to start, and not when none was made', async () => {
      const failing = build((c) => (isSidecar(c) ? { code: 125, stderr: 'no such image\n' } : undefined));
      expect(await prepare(failing.runtime)).toMatchObject({ refusal: { reason: 'failed' } });
      expect(failing.calls.filter(isClear)).toHaveLength(2);
      const stopped = build();
      const refused = await stopped.runtime.prepare({ spec, dataRoot: 'project-cache', net, isStopped: () => true });
      expect('problem' in refused).toBe(true);
      expect(stopped.calls.filter(isClear)).toHaveLength(0);
    });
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

describe('the bounded port forward', () => {
  const sidecar = (settings: ContainerRuntimeSettings) =>
    sidecarRunArgs({
      name: 'rt1',
      network: 'n1',
      owner: 'vol',
      settings,
      dataVolume: 'vol',
      cwd,
      cacheVolume: 'c',
      proxyEnv: {},
    });

  it('sets the range with a sysctl in privileged mode, and reserves it only in rootless mode', () => {
    const privileged = sidecar({ ...rootless, mode: 'privileged' });
    expect(privileged).toContain('net.ipv4.ip_local_port_range=40000 40099');
    expect(privileged.join(' ')).not.toContain('ip_local_reserved_ports');
    const text = sidecar(rootless).join(' ');
    expect(text).toContain('--sysctl net.ipv4.ip_local_reserved_ports=40000-40099');
    expect(text).not.toContain('ip_local_port_range=');
  });

  it('starts the rootless daemon through a wrapper that sets the range, then the image entrypoint', () => {
    const args = sidecar(rootless);
    const image = args.indexOf(rootless.image);
    expect(args.slice(image - 2, image)).toEqual(['--entrypoint', 'sh']);
    expect(args.slice(image + 1, image + 4)).toEqual(['-c', ROOTLESS_PRELUDE, 'sh']);
    expect(ROOTLESS_PRELUDE).toContain('40000 40099');
    expect(ROOTLESS_PRELUDE).toContain('exec dockerd-entrypoint.sh "$@"');
    expect(sidecar({ ...rootless, mode: 'privileged' })).not.toContain('--entrypoint');
  });

  it.skipIf(process.platform === 'win32')(
    'has a `dockerd` started by name go through the wrapper to the real one',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'prelude-'));
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        // As the image's entrypoint does: `dockerd` by name, sometimes with a folder of its own put first on the PATH.
        writeFileSync(
          join(bin, 'dockerd-entrypoint.sh'),
          '#!/bin/sh\nPATH="/first:$PATH"\nexec dockerd --host=x "$@"\n',
          { mode: 0o755 },
        );
        writeFileSync(join(bin, 'dockerd'), '#!/bin/sh\necho "real $*"\necho "$PATH"\n', { mode: 0o755 });
        // The write to /proc is left out: here it would change (or be refused by) this machine's own range.
        const prelude = ROOTLESS_PRELUDE.replace('/proc/sys/net/ipv4/ip_local_port_range', join(dir, 'range'));
        const ran = spawnSync('sh', ['-c', prelude, 'sh', '--registry-mirror=http://m a'], {
          encoding: 'utf8',
          env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir },
        });
        expect(ran.stderr).toBe('');
        expect(ran.stdout).toBe(`real --host=x --registry-mirror=http://m a\n/first:${bin}:${process.env.PATH}\n`);
        // `pgrep -x dockerd` finds the daemon only when it was started by its name.
        expect(ROOTLESS_PRELUDE).toContain('exec dockerd "$@"');
        expect(readFileSync(join(dir, 'range'), 'utf8')).toBe('40000 40099\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('is on only when dockerd reports the range (and, rootless, the reserved ports)', () => {
    expect(portForwardCheck('privileged', 'range=40000 40099\n')).toBeNull();
    expect(portForwardCheck('rootless', 'range=40000 40099\nreserved=40000-40099\n')).toBeNull();
    expect(portForwardCheck('privileged', 'range=32768 60999\n')).toBe(
      "dockerd's port range is 32768-60999, not 40000-40099",
    );
    expect(portForwardCheck('privileged', '')).toContain('unknown');
    expect(portForwardCheck('rootless', 'range=40000 40099\nreserved=\n')).toContain('reserves no ports');
    expect(portForwardCheck('rootless', 'range=40000 40099\nreserved=40000-40050\n')).toContain('40000-40050');
    expect(PORT_RANGE_SCRIPT).toContain('nsenter -t "$pid" $ns cat /proc/sys/net/ipv4/ip_local_port_range');
  });

  it('pins only a literal IPv4 address', () => {
    expect(pinnedSidecarAddress('172.20.0.3\n')).toBe('172.20.0.3');
    for (const bad of ['', 'container-runtime', '172.20.0.300', '172.20.0.3; rm', '<no value>']) {
      expect(pinnedSidecarAddress(bad)).toBeNull();
    }
  });

  it('gives the bridge the forwarder and its target only when there is a target, and the memory of a relay', () => {
    const base = {
      name: 'b',
      network: 'n1',
      owner: 'vol',
      image: 'runner:1',
      socketVolume: 'sock',
      clientConfig: '{}',
    };
    const without = bridgeRunArgs(base);
    expect(without.join(' ')).toContain('--memory 384m --memory-swap 384m');
    expect(without.join(' ')).not.toContain('port-forwarder');
    const withForward = bridgeRunArgs({ ...base, forwardTarget: '172.20.0.3' });
    expect(withForward).toContain('DEVAILOOP_PORTS_TARGET=172.20.0.3');
    expect(withForward.join(' ')).toContain('--memory 384m --memory-swap 384m');
    expect(withForward).toContain(BRIDGE_PORTS_SCRIPT);
    expect(BRIDGE_PORTS_SCRIPT).toContain('/app/dist/port-forwarder.js');
    expect(BRIDGE_PORTS_SCRIPT.endsWith('exec socat "$@"')).toBe(true);
  });

  it('has three variables, none of them a secret', () => {
    expect(portForwardEnv()).toEqual({
      DEVAILOOP_RUNTIME_PORTS: '40000-40099',
      TESTCONTAINERS_HOST_OVERRIDE: '127.0.0.1',
      BASH_ENV: '/usr/local/lib/devailoop-ports.sh',
    });
  });

  const fake = (range: string) => {
    const calls: string[][] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const stdout = args.includes(PORT_RANGE_SCRIPT)
          ? range
          : args[0] === 'inspect'
            ? '172.20.0.3\n'
            : args[0] === 'exec' && args.includes('sh')
              ? 'rw,nosuid,nodev'
              : args[0] === 'exec'
                ? '1.45'
                : '';
        return { code: 0, stdout, stderr: '' };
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
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind', DEVAILOOP_CONTAINER_RUNTIME_MODE: 'rootless' }),
      name: (kind) => `devailoop-${kind}-0000000${n++}`,
      sleep: async () => undefined,
    });
    return { runtime, calls };
  };
  const prepared = (runtime: ReturnType<typeof fake>['runtime']) =>
    runtime.prepare({
      spec: {
        project: 'DM',
        cwd,
        readOnly: false,
        containerRuntime: { kind: 'docker-api' },
      },
      dataRoot: 'project-cache',
      net,
      isStopped: () => false,
    });

  it('starts the forwarder at the pinned address and adds the variables when the range is right', async () => {
    const { runtime, calls } = fake('range=40000 40099\nreserved=40000-40099\n');
    const made = await prepared(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(made.prepared.env).toMatchObject(portForwardEnv());
    expect(made.prepared.portForwardUnavailable).toBeUndefined();
    expect(calls.some((c) => c.includes('DEVAILOOP_PORTS_TARGET=172.20.0.3'))).toBe(true);
    await made.prepared.release();
  });

  const lateSocket = (killFails: boolean) => {
    const calls: string[][] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        const socketTest =
          args.includes('test') && args.includes('-S') && args.includes('/run/devailoop-runtime/ports.sock');
        if (socketTest) return { code: 1, stdout: '', stderr: '' };
        if (args.includes(STOP_FORWARDER_SCRIPT))
          return { code: killFails ? 1 : 0, stdout: '', stderr: killFails ? 'kill: no\n' : '' };
        const stdout = args.includes(PORT_RANGE_SCRIPT)
          ? 'range=40000 40099\nreserved=40000-40099\n'
          : args[0] === 'inspect'
            ? '172.20.0.3\n'
            : args[0] === 'exec' && args.includes('sh')
              ? 'rw,nosuid,nodev'
              : args[0] === 'exec'
                ? '1.45'
                : '';
        return { code: 0, stdout, stderr: '' };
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
      env: () => ({ DEVAILOOP_CONTAINER_RUNTIME_IMAGE: 'dind', DEVAILOOP_CONTAINER_RUNTIME_MODE: 'rootless' }),
      name: (kind) => `devailoop-${kind}-0000000${n++}`,
      sleep: async () => undefined,
    });
    return { runtime, calls };
  };

  it('stops a forwarder that is late, with tools the image has, and goes on without the forward', async () => {
    const { runtime, calls } = lateSocket(false);
    const made = await prepared(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(calls.some((c) => c.includes(STOP_FORWARDER_SCRIPT))).toBe(true);
    expect(calls.some((c) => c.includes('pkill'))).toBe(false);
    expect(made.prepared.portForwardUnavailable).toBe('the forwarder did not make its socket in time');
    expect(made.prepared.env).not.toHaveProperty('BASH_ENV');
    await made.prepared.release();
  });

  it('refuses the runtime when the late forwarder cannot be stopped', async () => {
    const { runtime } = lateSocket(true);
    const made = await prepared(runtime);
    expect('prepared' in made).toBe(false);
    if ('prepared' in made) return;
    expect(made.problem).toContain('the late port forwarder could not be stopped');
  });

  it('starts no forwarder and says what it found when the range is wrong', async () => {
    const { runtime, calls } = fake('range=32768 60999\n');
    const made = await prepared(runtime);
    if (!('prepared' in made)) throw new Error(made.problem);
    expect(made.prepared.env).not.toHaveProperty('BASH_ENV');
    expect(made.prepared.env).not.toHaveProperty('TESTCONTAINERS_HOST_OVERRIDE');
    expect(made.prepared.portForwardUnavailable).toBe("dockerd's port range is 32768-60999, not 40000-40099");
    expect(calls.some((c) => c.join(' ').includes('port-forwarder'))).toBe(false);
    await made.prepared.release();
  });
});

describe('the working copies listing (DAIL-2251)', () => {
  it('finds the Ticket of a working directory of the Project, and nothing else', () => {
    expect(ticketOfWorkingDirectory('DM', '/data/projects/DM/working-copies/DM-12')).toBe('DM-12');
    expect(ticketOfWorkingDirectory('DM', '/data/projects/DM/working-copies/DM-12/sub')).toBeNull();
    // A branch merge's working copy.
    expect(ticketOfWorkingDirectory('DM', '/data/projects/DM/working-copies/DM-B3')).toBeNull();
    expect(ticketOfWorkingDirectory('DM', '/data/projects/DM/working-copies/OTHER-1')).toBeNull();
    expect(ticketOfWorkingDirectory('DM', '/data/chat-without-working-copy')).toBeNull();
  });

  it('reads NUL-separated records and ignores names that are not of the Project', () => {
    const copies = parseWorkingCopies('DM', 'DM-1\x0012\x001700000000.5\x00DM-2\x003\x000\x00evil\n\x005\x006\x00');
    expect([...copies!]).toEqual([
      ['DM-1', '12:1700000000.5'],
      ['DM-2', null],
    ]);
    expect(parseWorkingCopies('DM', '')!.size).toBe(0);
    expect(parseWorkingCopies('DM', 'DM-1\x0012\x00')).toBeNull();
  });

  it('runs the helper with no network, no capability and the Project directory read-only', () => {
    const args = workingCopiesHelperArgs({
      name: 'n',
      image: 'i',
      dataVolume: 'vol',
      project: 'DM',
      owner: 'vol',
    }).join(' ');
    expect(args).toContain('--network none --user node --cap-drop ALL');
    expect(args).toContain('source=vol,target=/data/projects/DM,volume-subpath=projects/DM,volume-nocopy,readonly');
  });

  const root = mkdtempSync(join(tmpdir(), 'wcl-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('lists the real folders of working-copies, with a link or a file left out, and fails with no such folder', () => {
    mkdirSync(join(root, 'working-copies', 'DM-1'), { recursive: true });
    mkdirSync(join(root, 'working-copies', 'DM-2'));
    symlinkSync(join(root, 'working-copies', 'DM-1'), join(root, 'working-copies', 'DM-3'));
    writeFileSync(join(root, 'working-copies', 'DM-4'), '');
    const ran = spawnSync('sh', ['-c', WORKING_COPIES_SCRIPT, 'sh', root], { encoding: 'utf8' });
    expect(ran.status).toBe(0);
    const copies = parseWorkingCopies('DM', ran.stdout)!;
    expect([...copies.keys()].sort()).toEqual(['DM-1', 'DM-2']);
    // The identity is really read: without a birth time no build Run would ever have a cache. (GNU stat, the image's, gives a fraction;
    // the stat of Ubuntu 26.04 gives whole seconds.)
    for (const identity of copies.values()) expect(identity).toMatch(/^[1-9][0-9]*:[1-9][0-9]*(\.[0-9]+)?$/);
    expect(new Set(copies.values()).size).toBe(2);
    const none = spawnSync('sh', ['-c', WORKING_COPIES_SCRIPT, 'sh', join(root, 'nothing')], { encoding: 'utf8' });
    expect(none.status).not.toBe(0);
  });
});

describe('removing the caches no Ticket can use (DAIL-2251)', () => {
  const run = async (input: {
    volumes: Record<string, { project?: string; ticket?: string; identity?: string }>;
    listing?: string | null;
    skip?: string[];
    rmFails?: boolean;
  }) => {
    const calls: string[][] = [];
    const docker = {
      exec: async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'volume' && args[1] === 'ls')
          return { code: 0, stdout: Object.keys(input.volumes).join('\n'), stderr: '' };
        if (args[0] === 'volume' && args[1] === 'inspect')
          return {
            code: 0,
            stdout: Object.entries(input.volumes)
              .map(([n, v]) => [n, v.project ?? '', v.ticket ?? '', v.identity ?? ''].join('\t'))
              .join('\n'),
            stderr: '',
          };
        if (args[0] === 'run')
          return input.listing === null
            ? { code: 1, stdout: '', stderr: 'no folder\n' }
            : { code: 0, stdout: input.listing ?? 'DM-1\x0012\x001700000000.5\x00', stderr: '' };
        if (args[0] === 'volume' && args[1] === 'rm' && input.rmFails) return { code: 1, stdout: '', stderr: 'in use' };
        return { code: 0, stdout: '', stderr: '' };
      },
    } as unknown as Docker;
    const removed = await pruneRuntimeCaches({
      docker,
      log: () => undefined,
      owner: 'vol',
      dataVolume: 'vol',
      helperImage: async () => 'img',
      name: (k) => k,
      skip: new Set(input.skip ?? []),
    });
    const rm = calls.filter((c) => c[0] === 'volume' && c[1] === 'rm');
    return { removed, rm, calls };
  };
  const live = { project: 'DM', ticket: 'DM-1', identity: '12:1700000000.5' };

  it('keeps the cache of a working copy that is still there, and removes the rest, without --force', async () => {
    const { rm } = await run({
      volumes: {
        keep: live,
        gone: { ...live, ticket: 'DM-2', identity: '1:1' },
        again: { ...live, identity: '99:5' },
        legacy: {},
      },
    });
    expect(rm.map((c) => c.at(-1)).sort()).toEqual(['again', 'gone', 'legacy']);
    expect(rm.some((c) => c.includes('--force'))).toBe(false);
  });

  it('leaves a volume this runner holds', async () => {
    const { rm } = await run({ volumes: { held: { ...live, ticket: 'DM-2' }, legacy: {} }, skip: ['held', 'legacy'] });
    expect(rm).toEqual([]);
  });

  it('removes no Ticket cache of a Project whose working copies cannot be listed', async () => {
    const { rm } = await run({ volumes: { gone: { ...live, ticket: 'DM-2' } }, listing: null });
    expect(rm).toEqual([]);
  });

  it('does not count a volume it could not remove', async () => {
    const { removed } = await run({ volumes: { legacy: {} }, rmFails: true });
    expect(removed).toBe(0);
  });
});
