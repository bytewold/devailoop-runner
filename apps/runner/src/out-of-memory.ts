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
  if (oom.cause === 'machine') {
    const code = extra.exitCode === undefined ? 137 : extra.exitCode;
    return [
      `${what} was stopped because the worker's machine ran out of memory. It had not reached its own limit${known ? ` of ${memoryForPeople(oom.limit)}` : ''}, so raising that limit would not help.`,
      ...(extra.after ? [extra.after] : []),
      'To fix it, do one of these:',
      "- Lower the worker's Sessions on the Workers page, so that fewer sessions share the machine.",
      '- Use a bigger instance (or a machine with more memory). A worker needs about the per-session memory limit for each build Run at once, plus 2 GiB for the system, Docker and the runner.',
      ...(code === null ? [] : [`(exit code ${code}, OOM-killed)`]),
    ].join('\n');
  }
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
    "- Lower the worker's Sessions on the Workers page, so that fewer sessions share the memory.",
    ...(code === null ? [] : [`(exit code ${code}, OOM-killed)`]),
  ].join('\n');
}

/** What a session's stderr says when its egress proxy ended and the session lost its way out: `killed` when it ran out of memory. */
export function egressProxyEndedMessage(
  killed: boolean,
  limit?: string,
  /** Which proxy: a session with a container runtime has two. */
  what = "the session's egress proxy",
): string {
  const text = `${what.charAt(0).toUpperCase()}${what.slice(1)}`;
  return killed
    ? `${text} was killed: it ran out of memory${limit ? ` (its limit is ${memoryForPeople(limit)})` : ''}. The session lost its way out and was stopped.\n`
    : `${text} ended, so the session lost its way out and was stopped.\n`;
}

/** What a container's cgroup (v2) says about the processes the kernel killed in it, as `docker exec` and the Kubernetes exec run it. */
export const MEMORY_EVENTS_COMMAND = ['cat', '/sys/fs/cgroup/memory.events'];

/** The `oom_kill` count of a cgroup's `memory.events`, or null when it says none (cgroup v1 has no such file). */
export function oomKillCount(memoryEvents: string): number | null {
  const kills = /^oom_kill\s+(\d+)$/m.exec(memoryEvents)?.[1];
  return kills === undefined ? null : Number(kills);
}

/**
 * The `oom` count of a cgroup's `memory.events`: how often the cgroup reached its own `memory.max` and ran out. Unlike
 * `oom_kill`, it does not rise when the machine's OOM killer chose a process of the cgroup.
 */
export function oomCount(memoryEvents: string): number | null {
  const hits = /^oom\s+(\d+)$/m.exec(memoryEvents)?.[1];
  return hits === undefined ? null : Number(hits);
}

/** The files of a container's cgroup (v2) that tell how near its limit it has been, as `docker exec` runs them. */
export const MEMORY_USE_COMMAND = ['sh', '-c', 'cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.max'];

/** A container's highest use and its limit in bytes, from `MEMORY_USE_COMMAND`'s output; null when either is missing or the limit is `max`. */
export function parseMemoryUse(output: string): { peak: number; limit: number } | null {
  const [peak, limit] = output.trim().split(/\s+/).map(Number);
  if (peak === undefined || limit === undefined || !Number.isFinite(peak) || !Number.isFinite(limit) || limit <= 0)
    return null;
  return { peak, limit };
}

/**
 * Whether a container the kernel killed for memory was killed by the machine running out of it: its highest use was
 * well below its own limit. Not known (false) when it was never measured.
 */
export function machineRanOutOfMemory(use: { peak: number; limit: number } | null): boolean {
  return use !== null && use.peak < use.limit * 0.8;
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
  /** The container's highest use and limit as last measured while it ran: the verdict when its cgroup is gone. */
  lastUse: () => { peak: number; limit: number } | null = () => null,
  /**
   * The container's `oom` count (see `oomCount`) before the command and now. A kill that came with no rise of it was
   * the machine's, not the container's own limit: exact while the container lives. Without it, `lastUse` decides.
   */
  limitHits?: { before: number | null; read: () => Promise<number | null> },
): Promise<{ outOfMemory: boolean; containerEnded?: boolean; machineMemory?: boolean }> {
  if (before === null) return { outOfMemory: false };
  const after = await readKills();
  if (after !== null) {
    if (after <= before) return { outOfMemory: false };
    const hitsAfter = limitHits ? await limitHits.read() : null;
    const machine =
      limitHits && limitHits.before !== null && hitsAfter !== null
        ? hitsAfter <= limitHits.before
        : machineRanOutOfMemory(lastUse());
    return machine ? { outOfMemory: true, machineMemory: true } : { outOfMemory: true };
  }
  let timer: NodeJS.Timeout | undefined;
  const killed = await Promise.race([
    endVerdict,
    new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), CONTAINER_END_WAIT_MS))),
  ]);
  clearTimeout(timer);
  if (killed !== true) return { outOfMemory: false };
  return machineRanOutOfMemory(lastUse())
    ? { outOfMemory: true, containerEnded: true, machineMemory: true }
    : { outOfMemory: true, containerEnded: true };
}
