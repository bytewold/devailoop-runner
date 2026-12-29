// The wait for a pod's NetworkPolicy. Some network plugins (kind's kindnet among them) apply a new pod's policy only once they
// have learnt its address, up to a second or so after its program has started, and until then the pod reaches everything.

import { type ProbeNet } from './probe';
import type { Endpoint } from './rules';

/** The exit code of the wait when an address was still reachable at its time limit. */
export const NETWORK_OPEN_EXIT = 3;

/** How long the network plugin has to apply a new pod's policy. */
export const NETWORK_WAIT_LIMIT_MS = 30_000;

const ATTEMPT_MS = 1000;
const PAUSE_MS = 100;
/** How many rounds in a row must connect nowhere, so that one lost packet is not taken for a closed network. */
const CLOSED_ROUNDS = 2;

/**
 * Tries the targets until none of them connects, or the time is up: the ones still reached then, or none. A target only shows
 * that the policy is in place when something answers there and nothing but the pod's own policy keeps the pod from it: a target
 * behind an ingress policy of its own refuses a pod that is not yet under any.
 */
export async function waitForClosedNetwork(
  targets: Endpoint[],
  net: Pick<ProbeNet, 'tcp'>,
  options: { limitMs?: number; pauseMs?: number } = {},
): Promise<Endpoint[]> {
  const until = Date.now() + (options.limitMs ?? NETWORK_WAIT_LIMIT_MS);
  let closed = 0;
  for (;;) {
    const reached = await Promise.all(targets.map((target) => net.tcp(target.host, target.port, ATTEMPT_MS)));
    const open = targets.filter((_, i) => reached[i]);
    closed = open.length ? 0 : closed + 1;
    if (closed >= CLOSED_ROUNDS) return [];
    if (open.length && Date.now() >= until) return open;
    await new Promise((resolve) => setTimeout(resolve, options.pauseMs ?? PAUSE_MS));
  }
}
