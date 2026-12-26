import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Server } from 'node:net';

/**
 * The address the runner's API listens on: what `DEVAILOOP_RUNNER_LISTEN` says, an IP address or a name that has exactly one
 * IPv4 address (the shipped Compose file names the runner's alias on the `runner` network, so that the API is not
 * reachable from `runner-egress`). Resolved once, at start. Unset, every interface (`undefined`), as before.
 * Anything else is refused, never answered by listening everywhere.
 */
export async function listenAddress(
  value: string | undefined,
  resolve: (name: string) => Promise<string[]> = async (name) =>
    (await lookup(name, { all: true, family: 4 })).map((found) => found.address),
): Promise<{ address: string | undefined } | { problem: string }> {
  const wanted = value?.trim();
  if (!wanted) return { address: undefined };
  const refused = (why: string) => ({ problem: `DEVAILOOP_RUNNER_LISTEN is "${wanted}". ${why}` });
  if (isIP(wanted)) return { address: wanted };
  if (!/^[A-Za-z0-9]([A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/.test(wanted))
    return refused('It must be an IP address or a name.');
  let found: string[];
  try {
    found = [...new Set(await resolve(wanted))];
  } catch (error) {
    return refused(`It did not resolve: ${(error as Error).message}.`);
  }
  if (found.length === 0) return refused('It did not resolve to an address.');
  if (found.length > 1) return refused(`It resolved to ${found.length} addresses (${found.join(', ')}), not one.`);
  return { address: found[0] };
}

/** What to say at every start when the API listens on every interface (Docker, where the runner has two networks). */
export const LISTEN_EVERYWHERE_WARNING =
  'the runner API listens on every interface, including runner-egress. Give the runner the alias runner-api on the runner network and set DEVAILOOP_RUNNER_LISTEN=runner-api (deploy/worker/compose.yaml, docs/remote-worker.md, "Where the runner listens"). A later runner release will require it';

/** Listens on the address, and says why it could not (a bad address, a port in use) instead of throwing. */
export function listenOn(
  server: Server,
  port: number,
  address: string | undefined,
  onListening: () => void,
): Promise<{ problem: string } | null> {
  return new Promise((resolve) => {
    const failed = (error: Error) =>
      resolve({ problem: `cannot listen on ${address ?? 'every interface'}:${port}: ${error.message}` });
    server.once('error', failed);
    const done = () => {
      server.off('error', failed);
      onListening();
      resolve(null);
    };
    if (address === undefined) server.listen(port, done);
    else server.listen(port, address, done);
  });
}
