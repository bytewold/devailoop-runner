import type { Socket } from 'node:net';
import type { LimitSocket } from './socket-buffers';

/*
 * Which tunnels of the egress proxy leave their socket to the outside to the kernel (DAIL-3591). Capping a socket's buffers
 * (socket-buffers.ts) also turns off the kernel's autotuning, and a download from far away then goes many times slower. So
 * as many tunnels as the memory set aside holds are left uncapped, and the others are capped. A new tunnel takes a free
 * place, else the place of the tunnel that has carried nothing for longest, which is capped then, else it is capped itself.
 * Only a socket that may still be capped gives up its place (`cappable`): one that holds nothing, and that has not offered the
 * server more than a capped socket can take. The kernel cannot take back a window it has offered, so a socket capped late
 * after that drops what arrives and all but stops; and a cap frees nothing that is queued. So a tunnel that has carried a
 * large download keeps its place until it closes.
 */

/** Memory set aside for the uncapped sockets to the outside, each of which the kernel may fill to its own maxima. */
export const UNCAPPED_SOCKET_BYTES = 144 * 1024 * 1024;
/** How long a tunnel must have carried nothing before another may take its place. */
export const IDLE_PLACE_MS = 1000;

/**
 * How many sockets may be uncapped, from the network namespace's `tcp_rmem` and `tcp_wmem` (three figures each, the last the
 * most autotuning gives a socket). None when they cannot be read.
 */
export function uncappedSockets(tcpRmem: string, tcpWmem: string): number {
  const most = (setting: string) => Number(setting.trim().split(/\s+/)[2]);
  const each = most(tcpRmem) + most(tcpWmem);
  return each > 0 ? Math.floor(UNCAPPED_SOCKET_BYTES / each) : 0;
}

/** Whether a socket that has been uncapped may be capped now, by what the kernel says of it (-1: it cannot be told). */
export function mayCapLate(socket: { queued: number; offeredWindow: number }, capBytes: number): boolean {
  // A capped buffer is twice `capBytes` or a little less, and about half of a buffer is window: stay under that.
  return socket.queued === 0 && socket.offeredWindow >= 0 && socket.offeredWindow <= (capBytes * 3) / 4;
}

export interface UncappedPlaces {
  /** How many tunnels may have an uncapped socket to the outside at once. */
  places: number;
  /** Whether a socket that has been uncapped may be capped now. */
  cappable: (socket: Socket) => boolean;
  idleMs?: number;
}

/** Called once for each tunnel, when it is made: gives its socket to the outside a place, or caps it. */
export function createOutsideBuffers(
  options: UncappedPlaces & { cap: LimitSocket },
): (upstream: Socket, client: Socket) => void {
  const idleMs = options.idleMs ?? IDLE_PLACE_MS;
  /** The uncapped sockets, each with when a byte last went through its tunnel. */
  const held = new Map<Socket, number>();

  const longestIdle = () => {
    let found: [Socket, number] | undefined;
    for (const [socket, last] of held) {
      if (Date.now() - last >= idleMs && (!found || last < found[1]) && options.cappable(socket))
        found = [socket, last];
    }
    return found?.[0];
  };

  return (upstream, client) => {
    if (held.size >= options.places) {
      const idle = longestIdle();
      if (!idle) return options.cap(upstream);
      held.delete(idle);
      options.cap(idle);
    }
    held.set(upstream, Date.now());
    // A tunnel that has lost its place is not given one back: a cap cannot be undone.
    const carried = () => void (held.has(upstream) && held.set(upstream, Date.now()));
    upstream.on('data', carried);
    client.on('data', carried);
    upstream.once('close', () => held.delete(upstream));
  };
}
