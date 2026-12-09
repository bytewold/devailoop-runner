import { describe, expect, it } from 'vitest';
import { commandRanOutOfMemory, memoryForPeople, oomKillCount, outOfMemoryMessage } from '../src/out-of-memory';

describe('the out-of-memory message', () => {
  it('writes the limit for people and the raw setting next to the variable, with the Docker Desktop advice', () => {
    const text = outOfMemoryMessage("The Agent's session", { limit: '3g', backend: 'docker' });
    expect(text).toBe(
      [
        "The Agent's session ran out of memory: it reached its limit of 3 GiB and was stopped.",
        'To fix it, do one of these:',
        '- Raise DEVAILOOP_AGENT_MEMORY on the runner (now 3g). Docker must have that much free too: with Docker Desktop on Windows, set `memory=` in `.wslconfig` in your Windows user folder, then run `wsl --shutdown`.',
        '- Lower Max active build Runs, so that fewer sessions share the memory.',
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
