import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';

/** SO_RCVBUF and SO_SNDBUF of a relay's TCP socket to a peer beside it (DAIL-3557); the kernel allows twice this. */
export const RELAY_SOCKET_BUFFER_BYTES = 128 * 1024;

/** Caps what the kernel may queue in a TCP socket, in both directions. */
export type LimitSocket = (socket: Socket) => void;

/** `setSocketBuffers` of native/socket-buffers.c: 0, or the errno it failed with. */
export type SetSocketBuffers = (fd: number, bytes: number) => number;

/** `queuedSocketBytes` and `offeredWindowBytes` of native/socket-buffers.c: a figure of a socket, or -1 when it cannot be told. */
export type SocketBytes = (fd: number) => number;

/** The addon as the runner's image has it, at `path`. Throws when it is not there. */
export function loadSocketAddon(path: string): {
  setSocketBuffers: SetSocketBuffers;
  queuedSocketBytes: SocketBytes;
  offeredWindowBytes: SocketBytes;
} {
  const addon = {
    exports: {} as Partial<{
      setSocketBuffers: SetSocketBuffers;
      queuedSocketBytes: SocketBytes;
      offeredWindowBytes: SocketBytes;
    }>,
  };
  process.dlopen(addon, path);
  const { setSocketBuffers, queuedSocketBytes, offeredWindowBytes } = addon.exports;
  if (!setSocketBuffers || !queuedSocketBytes || !offeredWindowBytes)
    throw new Error(`${path} has not all the functions of native/socket-buffers.c`);
  return { setSocketBuffers, queuedSocketBytes, offeredWindowBytes };
}

/** Says something on standard error, at most once a minute. */
export function sometimes(message: string): () => void {
  let last = -Infinity;
  return () => {
    if (Date.now() - last < 60_000) return;
    last = Date.now();
    process.stderr.write(`${message}\n`);
  };
}

/** What a relay does with its sockets' kernel buffers. */
export interface SocketBuffers {
  /** The cap of a socket's buffers at `bytes`. */
  limit: (bytes: number) => LimitSocket;
  /** What the kernel holds for a socket, or -1 when it cannot be told. */
  queued: (socket: Socket) => number;
  /** The most a socket has offered its peer to send without being read, or -1 when it cannot be told. */
  offeredWindow: (socket: Socket) => number;
}

/**
 * The above from the addon at `addon` (beside the program, in the runner's image). Null when it cannot be loaded, as in a
 * program run from source: that is said on standard error, and the relay works but is not bounded.
 */
export function loadSocketBuffers(addon: URL): SocketBuffers | null {
  try {
    const { setSocketBuffers, queuedSocketBytes, offeredWindowBytes } = loadSocketAddon(fileURLToPath(addon));
    const failed = sometimes('a socket’s buffers could not be capped');
    const of = (read: SocketBytes) => (socket: Socket) => {
      const fd = descriptorOf(socket);
      return fd < 0 ? -1 : read(fd);
    };
    return {
      limit: (bytes) => limitSocketBuffers(setSocketBuffers, bytes, failed),
      queued: of(queuedSocketBytes),
      offeredWindow: of(offeredWindowBytes),
    };
  } catch (error) {
    process.stderr.write(`socket buffers are not capped: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

/** Node has no public name for a socket's descriptor; its handle has it once the socket exists. */
const descriptorOf = (socket: Socket) => (socket as Socket & { _handle?: { fd?: number } | null })._handle?.fd ?? -1;

/**
 * Applies `set` to a socket: at once when it has a descriptor (an accepted one has), else when it connects, before any listener
 * added after this one. A socket it cannot be set on is relayed all the same, and `failed` is told.
 */
export function limitSocketBuffers(
  set: SetSocketBuffers,
  bytes: number,
  failed?: (errno: number) => void,
): LimitSocket {
  return (socket) => {
    const apply = () => {
      const fd = descriptorOf(socket);
      if (fd < 0) return false;
      const errno = set(fd, bytes);
      if (errno !== 0) failed?.(errno);
      return true;
    };
    if (!apply()) socket.once('connect', apply);
  };
}
