import type { OutOfMemory } from './protocol';

/** A Docker size (`3g`, `512m`) as people write it: "3 GiB". Anything else is returned as it came. */
export function memoryForPeople(size: string): string {
  const found = /^(\d+)([bkmg])$/i.exec(size.trim());
  if (!found) return size;
  const unit = { b: 'B', k: 'KiB', m: 'MiB', g: 'GiB' }[found[2]!.toLowerCase() as 'b' | 'k' | 'm' | 'g'];
  return `${found[1]} ${unit}`;
}

/**
 * What a Run or a Test Run says when a container was killed for passing its memory limit: a headline, then the
 * ways out, as they are on the runner's platform. `what` is the subject of the first sentence.
 */
export function outOfMemoryMessage(
  what: string,
  oom: OutOfMemory,
  /** `exitCode`: the command's own, `null` to leave the line out (137 when not given). `after`: a sentence of what else was lost. */
  extra: { exitCode?: number | null; after?: string } = {},
): string {
  const known = oom.limit !== '';
  const headline = known
    ? `${what} ran out of memory: it reached its limit of ${memoryForPeople(oom.limit)} and was stopped.`
    : `${what} ran out of memory and was stopped.`;
  const raise =
    oom.backend === 'kubernetes'
      ? `- Raise \`runner.agent.memoryGi\` in the Helm chart${known ? ` (now ${oom.limit})` : ''}, and make sure the nodes have that much to spare.`
      : `- Raise DEVAILOOP_AGENT_MEMORY on the runner${known ? ` (now ${oom.limit})` : ''}. Docker must have that much free too: with Docker Desktop on Windows, set \`memory=\` in \`.wslconfig\` in your Windows user folder, then run \`wsl --shutdown\`.`;
  const code = extra.exitCode === undefined ? 137 : extra.exitCode;
  return [
    headline,
    ...(extra.after ? [extra.after] : []),
    'To fix it, do one of these:',
    raise,
    '- Lower Max active build Runs, so that fewer sessions share the memory.',
    ...(code === null ? [] : [`(exit code ${code}, OOM-killed)`]),
  ].join('\n');
}

/** What a session's stderr says when its egress proxy ended and the session lost its way out: `killed` when it ran out of memory. */
export function egressProxyEndedMessage(killed: boolean, limit?: string): string {
  return killed
    ? `The session's egress proxy was killed: it ran out of memory${limit ? ` (its limit is ${memoryForPeople(limit)})` : ''}. The session lost its way out and was stopped.\n`
    : "The session's egress proxy ended, so the session lost its way out and was stopped.\n";
}

/** What a container's cgroup (v2) says about the processes the kernel killed in it, as `docker exec` and the Kubernetes exec run it. */
export const MEMORY_EVENTS_COMMAND = ['cat', '/sys/fs/cgroup/memory.events'];

/** The `oom_kill` count of a cgroup's `memory.events`, or null when it says none (cgroup v1 has no such file). */
export function oomKillCount(memoryEvents: string): number | null {
  const kills = /^oom_kill\s+(\d+)$/m.exec(memoryEvents)?.[1];
  return kills === undefined ? null : Number(kills);
}

/** How long a command whose container ended waits for the backend to say whether it was killed for memory. */
export const CONTAINER_END_WAIT_MS = 5000;

/**
 * Whether a command of a session container that failed ran out of memory: the container's count of kills (`readKills`)
 * rose since `before`, or the container itself was killed (`endVerdict`, waited for at most `CONTAINER_END_WAIT_MS`).
 * Anything not known is no: a count that could not be read before the command is not waited for.
 */
export async function commandRanOutOfMemory(
  before: number | null,
  readKills: () => Promise<number | null>,
  endVerdict: Promise<boolean | null>,
): Promise<{ outOfMemory: boolean; containerEnded?: boolean }> {
  if (before === null) return { outOfMemory: false };
  const after = await readKills();
  if (after !== null) return { outOfMemory: after > before };
  let timer: NodeJS.Timeout | undefined;
  const killed = await Promise.race([
    endVerdict,
    new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), CONTAINER_END_WAIT_MS))),
  ]);
  clearTimeout(timer);
  return killed === true ? { outOfMemory: true, containerEnded: true } : { outOfMemory: false };
}
