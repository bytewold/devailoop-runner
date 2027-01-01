import { spawn } from 'node:child_process';
import { type AddressInfo, type Server } from 'node:net';
import { branchWorkingCopyName } from '@devailoop/runner-shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerProcess, bindInstanceInContainer, openEngineContainer, runCommandInContainer } from '../src/client';
import { type Docker, createRunner } from '../src/docker-backend';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import { type PodSettings, commandPod, engineContainerPod, sessionPod } from '../src/kubernetes/pod-spec';
import { cwdProblem } from '../src/request-checks';

// A branch merge works in `<code>-B<id>`, which is no Ticket Number: the runner accepts it as it does a Ticket's working copy.

const name = branchWorkingCopyName('SHOP', 3);
const cwd = `/data/projects/SHOP/working-copies/${name}`;
const HOME = '/data/projects/SHOP/home';
const OWN_HOME = `projects/SHOP/homes/${name}`;
const CONFIG = '/data/claude-configs/SHOP';
const TRANSCRIPTS = `claude-configs/SHOP/projects/-data-projects-SHOP-working-copies-${name}`;

const mounts = (args: string[]) => args.filter((_, i) => args[i - 1] === '--mount');
const volume = (path: string, subpath = path) =>
  `type=volume,source=data,target=/data/${path},volume-subpath=${subpath},volume-nocopy`;

describe("a branch merge's requests", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A runner whose Docker runs nothing but a script that exits at once; it keeps what it was asked to run. */
  async function listen() {
    const spawned: string[][] = [];
    const docker: Docker = {
      spawn(args) {
        spawned.push(args);
        const script = args.includes('sleep') ? 'setInterval(() => {}, 1000)' : '';
        return spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      },
      async exec() {
        return { code: 0, stdout: 'true\n', stderr: '' };
      },
    };
    server = createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'data', log: () => {} });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await bindInstanceInContainer(address, 'test-instance-0001');
    const containers = () => spawned.filter((args) => args[0] === 'run' && mounts(args).length > 1);
    return { address, containers };
  }

  /** The mounts of the home, the transcripts and the working copy: what is the merge's own. */
  const owned = (args: string[]) => ({
    home: mounts(args).filter((m) => m.includes(`target=${HOME},`)),
    config: mounts(args).filter((m) => m.includes(`target=${CONFIG}`)),
    workingCopy: mounts(args).filter((m) => m.includes(`target=${cwd},`)),
  });
  const home = `type=volume,source=data,target=${HOME},volume-subpath=${OWN_HOME},volume-nocopy`;
  const emptyConfig = `type=tmpfs,target=${CONFIG},tmpfs-size=256m,tmpfs-mode=1777`;
  const workingCopy = volume(`projects/SHOP/working-copies/${name}`);

  it('runs the conflict session with its own home and its own transcripts', async () => {
    const { address, containers } = await listen();
    const session = new ContainerProcess(
      address,
      { command: 'claude', args: [], cwd, env: {}, signal: new AbortController().signal },
      undefined,
      { project: 'SHOP', projectId: 7, ticketHome: true, transcripts: 'own' },
    );
    const exit = new Promise((resolve, reject) => {
      session.once('exit', resolve);
      session.once('error', reject);
    });
    session.stdin.end();
    await exit;

    expect(containers().map(owned)).toEqual([
      { home: [home], config: [emptyConfig, volume(TRANSCRIPTS)], workingCopy: [workingCopy] },
    ]);
  });

  it('runs the git commands, the Test command and an engine’s conflict container with its own home', async () => {
    const { address, containers } = await listen();
    const command = await runCommandInContainer(
      address,
      {
        cwd,
        project: 'SHOP',
        projectId: 7,
        script: 'git status',
        timeoutMs: 10_000,
        allowedDomains: [],
        denyRead: [],
        ticketHome: true,
      },
      () => {},
    );
    // Not refused; what the stand-in Docker says of the container is beside the point.
    expect(command).not.toMatchObject({ kind: 'failed' });
    const engine = await openEngineContainer(address, {
      cwd,
      project: 'SHOP',
      projectId: 7,
      readOnly: false,
      ticketHome: true,
    });
    engine.close();

    const own = { home: [home], config: [emptyConfig], workingCopy: [workingCopy] };
    expect(containers().map(owned)).toEqual([own, own]);
  });

  it('mounts the same own parts in a Kubernetes pod', () => {
    const settings: PodSettings = {
      namespace: 'devailoop',
      dataClaim: 'worker-data',
      owner: 'worker-data',
      seccompProfile: 'devailoop/agent.json',
      limits: DEFAULT_CONTAINER_SETTINGS,
    };
    const input = { name: 'p1', project: 'SHOP', image: 'img', cwd, runnerImage: 'runner', ticketHome: true };
    const pods = {
      session: sessionPod(settings, { ...input, args: [], hasEnv: false, transcripts: 'own' }),
      command: commandPod(settings, { ...input, script: 'true', allowedDomains: [], denyRead: [] }),
      engine: engineContainerPod(settings, { ...input, readOnly: false }),
    };
    for (const [what, pod] of Object.entries(pods)) {
      const subPaths = (pod.spec!.containers[0]!.volumeMounts ?? []).flatMap((m) => m.subPath ?? []);
      expect(
        subPaths.filter((path) => path.startsWith('claude-configs') || path.startsWith('projects/SHOP/home')),
        what,
      ).toEqual(what === 'session' ? [TRANSCRIPTS, OWN_HOME] : [OWN_HOME]);
      expect(subPaths, what).toContain(`projects/SHOP/working-copies/${name}`);
    }
  });

  it("are refused from another Project's directory, and for names a branch merge does not have", () => {
    expect(cwdProblem(cwd, 'SHOP')).toBeNull();
    expect(cwdProblem(cwd, 'OTHER')).toMatch(/not of OTHER/);
    expect(cwdProblem(`/data/projects/OTHER/working-copies/${name}`, 'SHOP')).toMatch(/directory of OTHER/);
    for (const other of ['SHOP-B', 'SHOP-B0', 'SHOP-B03', 'SHOP-BB3', 'SHOP-X3', 'SHOP-B3-1', `${name}/src`])
      expect(cwdProblem(`/data/projects/SHOP/working-copies/${other}`, 'SHOP'), other).toMatch(/must be/);
  });
});
