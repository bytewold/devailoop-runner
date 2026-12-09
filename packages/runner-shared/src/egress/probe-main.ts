import { runProbe, realProbeNet } from './probe';

// The self-test as a program: DEVAILOOP_EGRESS_PROXY and DEVAILOOP_EGRESS_MODEL are `host:port` (the model may be empty: none is checked), and DEVAILOOP_EGRESS_FORBIDDEN
// a comma-separated list of them that must not be reachable directly. Prints the result as one line of JSON.
const endpoint = (text: string | undefined) => {
  const [host, port] = (text ?? '').split(/:(?=[^:]*$)/);
  return { host: host ?? '', port: Number(port) };
};
const result = await runProbe(
  endpoint(process.env.DEVAILOOP_EGRESS_PROXY),
  process.env.DEVAILOOP_EGRESS_MODEL ? endpoint(process.env.DEVAILOOP_EGRESS_MODEL) : null,
  realProbeNet,
  (process.env.DEVAILOOP_EGRESS_FORBIDDEN ?? '')
    .split(',')
    .filter(Boolean)
    .map((target) => endpoint(target)),
);
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
