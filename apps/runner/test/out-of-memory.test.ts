import { describe, expect, it } from 'vitest';
import {
  commandRanOutOfMemory,
  machineRanOutOfMemory,
  memoryForPeople,
  oomCount,
  oomKillCount,
  outOfMemoryMessage,
  parseMemoryUse,
} from '../src/out-of-memory';

describe('the out-of-memory message', () => {
  it('writes the limit for people and the raw setting next to the variable, with the Docker Desktop advice', () => {
    const text = outOfMemoryMessage("The Agent's session", { limit: '3g', backend: 'docker' });
    expect(text).toBe(
      [
        "The Agent's session ran out of memory: it reached its limit of 3 GiB and was stopped.",
        'To fix it, do one of these:',
        '- Raise DEVAILOOP_AGENT_MEMORY on the runner (now 3g). Docker must have that much free too: with Docker Desktop on Windows, set `memory=` in `.wslconfig` in your Windows user folder, then run `wsl --shutdown`.',
        "- Lower the worker's Sessions on the Workers page, so that fewer sessions share the memory.",
        '(exit code 137, OOM-killed)',
      ].join('\n'),
    );
  });

  it('names the Helm value, and no Docker advice, on Kubernetes', () => {
    const text = outOfMemoryMessage('The Test command `pnpm test`', { limit: '8g', backend: 'kubernetes' });
    expect(text).toContain('limit of 8 GiB');
    expect(text).toContain('runner.agent.memoryGi');
    expect(text).not.toContain('wsl');
  });

  it('still reads well when the runner did not say its limit', () => {
    expect(outOfMemoryMessage('The command', { limit: '', backend: 'docker' })).toContain(
      'The command ran out of memory and was stopped.',
    );
  });

  it('turns a Docker size into one for people, and leaves anything else alone', () => {
    expect(memoryForPeople('512m')).toBe('512 MiB');
    expect(memoryForPeople('3G')).toBe('3 GiB');
    expect(memoryForPeople('3.5')).toBe('3.5');
  });
});

describe('the message of a session container', () => {
  const oom = { limit: '3g', backend: 'docker' as const };

  it('shows the command’s own exit code, or none when the container went with it', () => {
    expect(outOfMemoryMessage('The command', oom, { exitCode: 2 })).toContain('(exit code 2, OOM-killed)');
    const gone = outOfMemoryMessage("The session's container", oom, {
      exitCode: null,
      after: 'Your command was stopped.',
    });
    expect(gone).not.toContain('exit code');
    expect(gone.split('\n')[1]).toBe('Your command was stopped.');
  });
});

describe('the count of kills for memory', () => {
  it('is read from memory.events, and is null where there is none', () => {
    expect(oomKillCount('low 0\nhigh 0\nmax 3\noom 3\noom_kill 2\n')).toBe(2);
    expect(oomKillCount('true\n')).toBeNull();
  });

  it('says a failed command ran out of memory only when it can tell', async () => {
    const never = new Promise<boolean | null>(() => {});
    expect(await commandRanOutOfMemory(1, async () => 2, never)).toEqual({ outOfMemory: true });
    expect(await commandRanOutOfMemory(2, async () => 2, never)).toEqual({ outOfMemory: false });
    expect(await commandRanOutOfMemory(null, async () => null, never)).toEqual({ outOfMemory: false });
    expect(await commandRanOutOfMemory(1, async () => null, Promise.resolve(true))).toEqual({
      outOfMemory: true,
      containerEnded: true,
    });
    expect(await commandRanOutOfMemory(1, async () => null, Promise.resolve(null))).toEqual({ outOfMemory: false });
  });
});

describe('telling the machine running out of memory from the container passing its limit', () => {
  const gib = 1024 ** 3;

  it('reads the peak and the limit, and nothing when there is no limit', () => {
    expect(parseMemoryUse(`${gib}\n${3 * gib}\n`)).toEqual({ peak: gib, limit: 3 * gib });
    expect(parseMemoryUse(`${gib}\nmax\n`)).toBeNull();
    expect(parseMemoryUse('')).toBeNull();
  });

  it('says the machine ran out when the container stayed well below its limit, and only then', () => {
    expect(machineRanOutOfMemory({ peak: gib, limit: 3 * gib })).toBe(true);
    expect(machineRanOutOfMemory({ peak: 3 * gib, limit: 3 * gib })).toBe(false);
    expect(machineRanOutOfMemory(null)).toBe(false);
  });

  it('tells a killed command so, with or without the container', async () => {
    const low = () => ({ peak: gib, limit: 3 * gib });
    expect(await commandRanOutOfMemory(0, async () => 1, Promise.resolve(null), low)).toEqual({
      outOfMemory: true,
      machineMemory: true,
    });
    expect(await commandRanOutOfMemory(0, async () => null, Promise.resolve(true), low)).toEqual({
      outOfMemory: true,
      containerEnded: true,
      machineMemory: true,
    });
    expect(
      await commandRanOutOfMemory(
        0,
        async () => 1,
        Promise.resolve(null),
        () => ({ peak: 3 * gib, limit: 3 * gib }),
      ),
    ).toEqual({
      outOfMemory: true,
    });
  });

  it('does not tell a Run to raise the limit when the machine ran out', () => {
    const text = outOfMemoryMessage('The session', { limit: '3g', backend: 'docker', cause: 'machine' });
    expect(text).toContain("the worker's machine ran out of memory");
    expect(text).toContain("Lower the worker's Sessions on the Workers page");
    expect(text).toContain('bigger instance');
    expect(text).not.toContain('Raise DEVAILOOP_AGENT_MEMORY');
  });
});

describe('the verdict from the cgroup limit hits', () => {
  const high = () => ({ peak: 2.9 * 1024 ** 3, limit: 3 * 1024 ** 3 });

  it('reads the oom count apart from oom_kill', () => {
    expect(oomCount('max 3\noom 3\noom_kill 5\n')).toBe(3);
    expect(oomCount('true\n')).toBeNull();
  });

  it('is the machine when kills rose and the limit hits did not, even with a peak above 80%', async () => {
    expect(
      await commandRanOutOfMemory(1, async () => 2, Promise.resolve(null), high, { before: 0, read: async () => 0 }),
    ).toEqual({ outOfMemory: true, machineMemory: true });
  });

  it('is the container limit when both rose, even with a low last peak', async () => {
    const low = () => ({ peak: 1024 ** 3, limit: 3 * 1024 ** 3 });
    expect(
      await commandRanOutOfMemory(1, async () => 2, Promise.resolve(null), low, { before: 0, read: async () => 1 }),
    ).toEqual({ outOfMemory: true });
  });
});
