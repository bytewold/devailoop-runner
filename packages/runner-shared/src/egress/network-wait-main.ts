import { NETWORK_OPEN_EXIT, waitForClosedNetwork } from './network-wait';
import { parseEndpoint, realProbeNet } from './probe';

// The wait as a program, the first init container of a Kubernetes runner's pods: DEVAILOOP_WAIT_CLOSED is a comma-separated list
// of `host:port` that must stop connecting before anything else in the pod starts (set by the runner only). Its one line of
// output is the pod's termination message.
const targets = (process.env.DEVAILOOP_WAIT_CLOSED ?? '').split(',').filter(Boolean).map(parseEndpoint);
if (targets.length === 0) {
  process.stderr.write('no address to try\n');
  process.exit(1);
}
const open = await waitForClosedNetwork(targets, realProbeNet);
if (open.length > 0) {
  const named = open.map(({ host, port }) => `${host.includes(':') ? `[${host}]` : host}:${port}`);
  process.stderr.write(`reached ${named.join(', ')}\n`);
  process.exit(NETWORK_OPEN_EXIT);
}
process.exit(0);
