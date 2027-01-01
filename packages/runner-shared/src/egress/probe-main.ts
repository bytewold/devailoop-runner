import { runProbe, realProbeNet, parseEndpoint as endpoint, parseProxy } from './probe';

// The self-test as a program: DEVAILOOP_EGRESS_PROXY (which may start with `user:password@`) and DEVAILOOP_EGRESS_MODEL are `host:port` (the model may be empty: none is checked), and DEVAILOOP_EGRESS_FORBIDDEN
// a comma-separated list of them that must not be reachable directly, DEVAILOOP_EGRESS_REFUSED one that the proxy must refuse a tunnel to, and DEVAILOOP_EGRESS_DNS
// "open" where the pod may resolve external names (all set by the runner only). Prints the result as one line of JSON.
const result = await runProbe(
  process.env.DEVAILOOP_EGRESS_PROXY ? parseProxy(process.env.DEVAILOOP_EGRESS_PROXY) : null,
  process.env.DEVAILOOP_EGRESS_MODEL ? endpoint(process.env.DEVAILOOP_EGRESS_MODEL) : null,
  realProbeNet,
  (process.env.DEVAILOOP_EGRESS_FORBIDDEN ?? '')
    .split(',')
    .filter(Boolean)
    .map((target) => endpoint(target)),
  (process.env.DEVAILOOP_EGRESS_REFUSED ?? '')
    .split(',')
    .filter(Boolean)
    .map((target) => endpoint(target)),
  process.env.DEVAILOOP_EGRESS_DNS === 'open',
);
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
