/**
 * The published-port forward's header (DAIL-2282). The in-sandbox mux (apps/runner/agent-base/devailoop-ports) writes it first on
 * each connection to the forwarder's socket, and the forwarder reads it: a version byte, exactly five digits of the port, `\n`.
 * The mux is a plain script in the agent image and cannot import this file, so a test runs the two against each other.
 */
export const PORT_FORWARD_VERSION = 1;
export const PORT_FORWARD_HEADER_BYTES = 7;
/** The ports the sidecar's dockerd is made to publish on, and the only ones the forward carries (100, not 2375). */
export const PORT_FORWARD_FIRST_PORT = 40000;
export const PORT_FORWARD_LAST_PORT = 40099;
export const PORT_FORWARD_RANGE = `${PORT_FORWARD_FIRST_PORT}-${PORT_FORWARD_LAST_PORT}`;
/** The forwarder's socket, beside the bridge's `docker.sock` in the session's socket directory. */
export const PORT_FORWARD_SOCKET = '/run/devailoop-runtime/ports.sock';

export interface PortRange {
  first: number;
  last: number;
}

export const DEFAULT_PORT_RANGE: PortRange = { first: PORT_FORWARD_FIRST_PORT, last: PORT_FORWARD_LAST_PORT };

export function encodePortHeader(port: number): Buffer {
  if (!Number.isInteger(port) || port < 10000 || port > 99999)
    throw new Error(`port ${port} cannot be put in a header`);
  return Buffer.from(`\x01${port}\n`, 'latin1');
}

export type PortHeader = { port: number } | { refused: 'version' | 'format' | 'range' };

/** Reads exactly `PORT_FORWARD_HEADER_BYTES` bytes. An unknown version is refused, never read as version 1. */
export function decodePortHeader(bytes: Buffer, range: PortRange = DEFAULT_PORT_RANGE): PortHeader {
  if (bytes.length !== PORT_FORWARD_HEADER_BYTES) return { refused: 'format' };
  if (bytes[0] !== PORT_FORWARD_VERSION) return { refused: 'version' };
  const digits = bytes.subarray(1, 6).toString('latin1');
  if (!/^[1-9][0-9]{4}$/.test(digits) || bytes[6] !== 0x0a) return { refused: 'format' };
  const port = Number(digits);
  if (port < range.first || port > range.last) return { refused: 'range' };
  return { port };
}
