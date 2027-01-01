import { spawn } from 'node:child_process';
import { type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ContainerProcess, bindInstanceInContainer } from '../src/client';
import { type Docker, createRunner } from '../src/docker-backend';
import { DEFAULT_CONTAINER_SETTINGS, commandRunArgs, engineContainerRunArgs, sessionRunArgs } from '../src/docker-args';
import { type PodSettings, commandPod, engineContainerPod, sessionPod } from '../src/kubernetes/pod-spec';
import { transcriptsProblem } from '../src/request-checks';

// Protocol 14: a session has only the transcripts of its own working copy, never those of the Project's other Tickets.

const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const chat = '/data/chat-without-working-copy';
const check = '/data/relevance-checks/SHOP/3';
const CONFIG = '/data/claude-configs/SHOP';
const FOLDER = 'claude-configs/SHOP/projects/-data-projects-SHOP-working-copies-SHOP-1';

const base = { name: 'c1', project: 'SHOP', image: 'img', dataVolume: 'data', cwd };
type Asked = 'own' | 'none' | undefined;
const session = (transcripts: Asked, over: { cwd?: string; readOnly?: boolean; ticketHome?: boolean } = {}) =>
  sessionRunArgs({ ...base, env: {}, args: [], ...over, ...(transcripts ? { transcripts } : {}) });
const command = (dir = cwd) => commandRunArgs({ ...base, cwd: dir, script: 'true', allowedDomains: [], denyRead: [] });
const engine = (readOnly = false) => engineContainerRunArgs({ ...base, readOnly });

const mounts = (args: string[]) => args.filter((_, i) => args[i - 1] === '--mount');
/** The mounts at or below the Project's Claude Code directory, in order. */
const configMounts = (args: string[]) => mounts(args).filter((m) => m.includes(`target=${CONFIG}`));

const scratch = `type=tmpfs,target=${CONFIG},tmpfs-size=256m,tmpfs-mode=1777`;
const own = `type=volume,source=data,target=/data/${FOLDER},volume-subpath=${FOLDER},volume-nocopy`;
const whole = `type=volume,source=data,target=${CONFIG},volume-subpath=claude-configs/SHOP,volume-nocopy`;

describe('what a session container has of the Claude Code directory, on Docker', () => {
  it.each([
    ['a build', () => session('own')],
    ['a code review', () => session('own', { readOnly: true })],
    ['a build with its Ticket’s own home', () => session('own', { ticketHome: true })],
  ])('is an empty temporary one with the folder of its own working copy for %s', (_what, args) => {
    expect(configMounts(args())).toEqual([scratch, own]);
    expect(args()).toContain(`CLAUDE_CONFIG_DIR=${CONFIG}`);
  });

  it('is the empty one alone for a session that keeps no transcript, and for every command', () => {
    for (const args of [
      session('none'),
      session('none', { cwd: chat }),
      session(undefined, { cwd: chat }),
      session(undefined, { cwd: check }),
      command(),
      command(chat),
      engine(),
      engine(true),
    ])
      expect(configMounts(args)).toEqual([scratch]);
  });

  it('is the Project’s whole directory only for a session in a working copy whose request says nothing of it', () => {
    expect(configMounts(session(undefined))).toEqual([whole]);
  });

  it('is never the Project’s directory where its own was asked for and there is no working copy', () => {
    for (const other of [chat, check])
      expect(() => session('own', { cwd: other })).toThrow(/need a Ticket's working copy/);
  });

  it('gives two Tickets whose numbers begin alike different folders', () => {
    const folderOf = (ticket: string) =>
      configMounts(session('own', { cwd: `/data/projects/SHOP/working-copies/${ticket}` }))[1];
    expect(new Set(['SHOP-1', 'SHOP-10', 'SHOP-11'].map(folderOf)).size).toBe(3);
  });
});

describe('what a session pod has of the Claude Code directory, on Kubernetes', () => {
  const settings: PodSettings = {
    namespace: 'devailoop',
    dataClaim: 'worker-data',
    owner: 'worker-data',
    seccompProfile: 'devailoop/agent.json',
    limits: DEFAULT_CONTAINER_SETTINGS,
  };
  const input = { name: 'p1', project: 'SHOP', image: 'img', cwd, runnerImage: 'runner' };
  const sessionOf = (transcripts: Asked, over: { cwd?: string; readOnly?: boolean } = {}) =>
    sessionPod(settings, { ...input, ...over, args: [], hasEnv: false, ...(transcripts ? { transcripts } : {}) });
  const configOf = (pod: ReturnType<typeof sessionPod>) =>
    (pod.spec!.containers[0]!.volumeMounts ?? []).filter((m) => m.mountPath.startsWith(CONFIG));

  const empty = { name: 'claude-dir', mountPath: CONFIG };
  const folder = { name: 'data', mountPath: `/data/${FOLDER}`, subPath: FOLDER };
  const volume = { name: 'claude-dir', emptyDir: { sizeLimit: '1Gi' } };

  it('is an empty volume with the folder of its own working copy, for a build and a code review', () => {
    for (const pod of [sessionOf('own'), sessionOf('own', { readOnly: true })]) {
      expect(configOf(pod)).toEqual([empty, folder]);
      expect(pod.spec!.volumes).toContainEqual(volume);
    }
  });

  it('is the empty volume alone for a session that keeps no transcript, and for every command', () => {
    const pods = [
      sessionOf('none'),
      sessionOf(undefined, { cwd: chat }),
      sessionOf(undefined, { cwd: check }),
      commandPod(settings, { ...input, script: 'true', allowedDomains: [], denyRead: [] }),
      engineContainerPod(settings, { ...input, readOnly: false }),
    ];
    for (const pod of pods) {
      expect(configOf(pod)).toEqual([empty]);
      expect(pod.spec!.volumes).toContainEqual(volume);
    }
  });

  it('is the Project’s whole directory only for a session in a working copy whose request says nothing of it', () => {
    const pod = sessionOf(undefined);
    expect(configOf(pod)).toEqual([{ name: 'data', mountPath: CONFIG, subPath: 'claude-configs/SHOP' }]);
    expect(pod.spec!.volumes!.map((v) => v.name)).not.toContain('claude-dir');
    expect(() => sessionOf('own', { cwd: chat })).toThrow(/need a Ticket's working copy/);
  });
});

describe('a request that says what it wants of the transcripts', () => {
  it('is checked: own or none, and own only with a Ticket’s working copy', () => {
    for (const fine of [undefined, 'own', 'none']) expect(transcriptsProblem(fine, cwd)).toBeNull();
    expect(transcriptsProblem('all', cwd)).toMatch(/"own" or "none"/);
    expect(transcriptsProblem(true, cwd)).toMatch(/"own" or "none"/);
    expect(transcriptsProblem('none', chat)).toBeNull();
    for (const other of [chat, check, `${cwd}/src`])
      expect(transcriptsProblem('own', other)).toMatch(/need a Ticket's working copy/);
  });

  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A runner whose Docker runs nothing but a script that exits at once; it keeps what it was asked to run and said. */
  async function listen() {
    const spawned: string[][] = [];
    const said: string[] = [];
    const docker: Docker = {
      spawn(args) {
        spawned.push(args);
        return spawn(process.execPath, ['-e', ''], { stdio: ['pipe', 'pipe', 'pipe'] });
      },
      async exec() {
        return { code: 0, stdout: 'true\n', stderr: '' };
      },
    };
    server = createRunner({
      docker,
      image: 'devailoop-agent-base',
      dataVolume: 'data',
      log: (line) => said.push(line),
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await bindInstanceInContainer(address, 'test-instance-0001');
    return { address, spawned, said };
  }

  const serve = (address: string, transcripts: Asked, dir = cwd) => {
    const served = new ContainerProcess(
      address,
      { command: 'claude', args: [], cwd: dir, env: {}, signal: new AbortController().signal },
      undefined,
      { project: 'SHOP', projectId: 7, ...(transcripts ? { transcripts } : {}) },
    );
    served.stdin.end();
    return served;
  };
  const ended = (address: string, transcripts: Asked, dir = cwd) =>
    new Promise((resolve) => serve(address, transcripts, dir).once('exit', resolve));
  const started = (spawned: string[][]) => spawned.filter((args) => args[0] === 'run' && mounts(args).length > 1);
  const wholeSaid = /whole Claude Code directory; update the worker/;

  it('reaches the session’s container', async () => {
    const { address, spawned, said } = await listen();
    await ended(address, 'own');
    expect(started(spawned).map(configMounts)).toEqual([[scratch, own]]);
    await ended(address, 'none');
    expect(configMounts(started(spawned)[1]!)).toEqual([scratch]);
    expect(said.join('\n')).not.toMatch(wholeSaid);
  });

  it('is logged where it says nothing and the Project’s whole directory is given', async () => {
    const { address, spawned, said } = await listen();
    await ended(address, undefined, chat);
    expect(said.join('\n')).not.toMatch(wholeSaid);
    await ended(address, undefined);
    expect(configMounts(started(spawned).at(-1)!)).toEqual([whole]);
    expect(said.join('\n')).toMatch(wholeSaid);
  });

  it('is refused, starting nothing, when it asks for its own without a Ticket’s working copy', async () => {
    const { address, spawned } = await listen();
    const failure = await new Promise<Error>((resolve) => serve(address, 'own', chat).once('error', resolve));
    expect(failure.message).toMatch(/need a Ticket's working copy/);
    expect(spawned).toEqual([]);
  });
});
