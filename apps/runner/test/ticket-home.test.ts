import { spawn } from 'node:child_process';
import { type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerProcess, bindInstanceInContainer, openEngineContainer, runCommandInContainer } from '../src/client';
import { type Docker, createRunner } from '../src/docker-backend';
import {
  DEFAULT_CONTAINER_SETTINGS,
  commandRunArgs,
  engineContainerRunArgs,
  projectParts,
  sessionRunArgs,
} from '../src/docker-args';
import { type PodSettings, commandPod, engineContainerPod, sessionPod } from '../src/kubernetes/pod-spec';
import { ticketHomeProblem } from '../src/request-checks';

// Protocol 13: `ticketHome` mounts the own home of the working copy's Ticket where the Project's home is.

const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const HOME = '/data/projects/SHOP/home';
const OWN = 'projects/SHOP/homes/SHOP-1';

const base = { name: 'c1', project: 'SHOP', image: 'img', dataVolume: 'data', cwd };
const session = (ticketHome?: boolean, readOnly = false) =>
  sessionRunArgs({ ...base, env: {}, args: [], readOnly, ...(ticketHome === undefined ? {} : { ticketHome }) });
const command = (ticketHome?: boolean) =>
  commandRunArgs({
    ...base,
    script: 'true',
    allowedDomains: [],
    denyRead: [],
    ...(ticketHome === undefined ? {} : { ticketHome }),
  });
const engine = (ticketHome?: boolean) =>
  engineContainerRunArgs({ ...base, readOnly: false, ...(ticketHome === undefined ? {} : { ticketHome }) });

const mounts = (args: string[]) => args.filter((_, i) => args[i - 1] === '--mount');
const homeMounts = (args: string[]) =>
  mounts(args).filter((m) => /volume-subpath=projects\/SHOP\/homes?(\/|,)/.test(m));

describe("a Ticket's own home on Docker", () => {
  const own = `type=volume,source=data,target=${HOME},volume-subpath=${OWN},volume-nocopy`;

  it.each([
    ['a session', () => session(true)],
    ['a code review', () => session(true, true)],
    ['a command', () => command(true)],
    ['a session container of the new engine', () => engine(true)],
  ])('is the only home of %s, mounted read-write where the Project’s is', (_what, args) => {
    expect(homeMounts(args())).toEqual([own]);
  });

  it('leaves HOME and everything else as they are', () => {
    expect(session(true)).toContain(`HOME=${HOME}`);
    expect(mounts(session(true)).filter((m) => m !== own)).toEqual(
      mounts(session()).filter((m) => !m.includes(`target=${HOME},`)),
    );
    expect(command(true).at(-2)).toEqual(command().at(-2));
  });

  it('changes nothing without the flag', () => {
    const shared = `type=volume,source=data,target=${HOME},volume-subpath=projects/SHOP/home,volume-nocopy`;
    for (const args of [session(), session(false), command(), engine()]) expect(homeMounts(args)).toEqual([shared]);
    expect(projectParts('SHOP', cwd, false)).toEqual(projectParts('SHOP', cwd, false, false));
  });

  it('is never replaced by the Project’s home where there is no working copy', () => {
    for (const other of ['/data/chat-without-working-copy', '/data/relevance-checks/SHOP/3'])
      expect(() => sessionRunArgs({ ...base, cwd: other, env: {}, args: [], ticketHome: true })).toThrow(
        /needs its working copy/,
      );
  });
});

describe("a Ticket's own home on Kubernetes", () => {
  const settings: PodSettings = {
    namespace: 'devailoop',
    dataClaim: 'worker-data',
    owner: 'worker-data',
    seccompProfile: 'devailoop/agent.json',
    limits: DEFAULT_CONTAINER_SETTINGS,
  };
  const input = { name: 'p1', project: 'SHOP', image: 'img', cwd, runnerImage: 'runner' };
  const pods = (ticketHome: boolean, dir = cwd) => ({
    session: () => sessionPod(settings, { ...input, cwd: dir, args: [], hasEnv: false, ticketHome }),
    review: () => sessionPod(settings, { ...input, cwd: dir, args: [], hasEnv: false, readOnly: true, ticketHome }),
    command: () =>
      commandPod(settings, {
        ...input,
        cwd: dir,
        script: 'true',
        allowedDomains: [],
        denyRead: [],
        ticketHome,
      }),
    engine: () => engineContainerPod(settings, { ...input, cwd: dir, readOnly: false, ticketHome }),
  });
  const homes = (pod: ReturnType<typeof sessionPod>) =>
    (pod.spec!.containers[0]!.volumeMounts ?? []).filter((m) => /^projects\/SHOP\/homes?(\/|$)/.test(m.subPath ?? ''));

  it('is the only home of each pod, mounted where the Project’s is', () => {
    for (const [what, pod] of Object.entries(pods(true))) {
      expect(homes(pod()), what).toEqual([{ name: 'data', mountPath: HOME, subPath: OWN }]);
      expect(pod().spec!.containers[0]!.env, what).toContainEqual({ name: 'HOME', value: HOME });
    }
  });

  it('is the Project’s home without the flag, and is refused without a working copy', () => {
    for (const [what, pod] of Object.entries(pods(false)))
      expect(homes(pod()), what).toEqual([{ name: 'data', mountPath: HOME, subPath: 'projects/SHOP/home' }]);
    expect(pods(true, '/data/chat-without-working-copy').session).toThrow(/needs its working copy/);
  });
});

describe('a request that asks for the Ticket’s own home', () => {
  it('is checked: true or false, and only with a Ticket’s working copy', () => {
    for (const fine of [undefined, false, true]) expect(ticketHomeProblem(fine, cwd)).toBeNull();
    expect(ticketHomeProblem('yes', cwd)).toMatch(/true or false/);
    for (const other of ['/data/chat-without-working-copy', '/data/relevance-checks/SHOP/3', `${cwd}/src`])
      expect(ticketHomeProblem(true, other)).toMatch(/needs its working copy/);
  });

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
    return { address, spawned };
  }

  const commandRequest = {
    cwd,
    project: 'SHOP',
    projectId: 7,
    script: 'true',
    timeoutMs: 10_000,
    allowedDomains: [],
    denyRead: [],
  };

  it('reaches the container of a session, a command and an engine container', async () => {
    const { address, spawned } = await listen();
    const served = new ContainerProcess(
      address,
      { command: 'claude', args: [], cwd, env: {}, signal: new AbortController().signal },
      undefined,
      { project: 'SHOP', projectId: 7, ticketHome: true },
    );
    const exit = new Promise((resolve) => served.once('exit', resolve));
    served.stdin.end();
    await exit;
    await runCommandInContainer(address, { ...commandRequest, ticketHome: true }, () => {});
    const container = await openEngineContainer(address, {
      cwd,
      project: 'SHOP',
      projectId: 7,
      readOnly: false,
      ticketHome: true,
    });
    container.close();

    const started = spawned.filter((args) => args[0] === 'run' && mounts(args).length > 1);
    expect(started).toHaveLength(3);
    for (const args of started) expect(homeMounts(args)).toEqual([expect.stringContaining(`volume-subpath=${OWN},`)]);
  });

  it('is refused, starting nothing, without a Ticket’s working copy', async () => {
    const { address, spawned } = await listen();
    const refused = await runCommandInContainer(
      address,
      { ...commandRequest, cwd: '/data/chat-without-working-copy', ticketHome: true },
      () => {},
    );
    expect(refused).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/needs its working copy/) });
    await expect(
      openEngineContainer(address, {
        cwd: '/data/relevance-checks/SHOP/3',
        project: 'SHOP',
        projectId: 7,
        readOnly: true,
        ticketHome: true,
      }),
    ).rejects.toThrow(/needs its working copy/);
    const session = new ContainerProcess(
      address,
      {
        command: 'claude',
        args: [],
        cwd: '/data/chat-without-working-copy',
        env: {},
        signal: new AbortController().signal,
      },
      undefined,
      { project: 'SHOP', projectId: 7, ticketHome: true },
    );
    const failure = await new Promise<Error>((resolve) => session.once('error', resolve));
    expect(failure.message).toMatch(/needs its working copy/);
    expect(spawned).toEqual([]);
  });
});
