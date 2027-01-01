import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDLE_PLACE_MS,
  UNCAPPED_SOCKET_BYTES,
  createOutsideBuffers,
  mayCapLate,
  uncappedSockets,
} from '../../src/egress/outside-buffers';

const MiB = 1024 * 1024;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** `places` uncapped places over stand-in sockets; `grown` holds those that may no longer be capped. */
function setup(places: number) {
  const capped: Socket[] = [];
  const grown = new Set<Socket>();
  const take = createOutsideBuffers({
    places,
    cappable: (socket) => !grown.has(socket),
    cap: (socket) => void capped.push(socket),
  });
  const tunnel = () => {
    const upstream = new EventEmitter() as Socket;
    const client = new EventEmitter() as Socket;
    take(upstream, client);
    return { upstream, client };
  };
  return { capped, grown, tunnel };
}

// DAIL-3591: a capped socket has no autotuning, and a download from far away then goes many times slower.
describe('the uncapped sockets to the outside', () => {
  it('are as many as there are places, and a further one is capped', () => {
    const { capped, tunnel } = setup(2);
    tunnel();
    tunnel();
    expect(capped).toEqual([]);
    const third = tunnel();
    expect(capped).toEqual([third.upstream]);
  });

  it('pass a place on from the tunnel that has carried nothing for longest, which is capped then', () => {
    const { capped, tunnel } = setup(2);
    const first = tunnel();
    const second = tunnel();
    vi.advanceTimersByTime(IDLE_PLACE_MS);
    // Either direction counts.
    first.client.emit('data', Buffer.from('x'));
    vi.advanceTimersByTime(IDLE_PLACE_MS);
    tunnel();
    expect(capped).toEqual([second.upstream]);
    tunnel();
    expect(capped).toEqual([second.upstream, first.upstream]);
  });

  it('leave the place with a tunnel that is busy, and with one whose socket may not be capped any more', () => {
    const { capped, grown, tunnel } = setup(1);
    const first = tunnel();
    vi.advanceTimersByTime(IDLE_PLACE_MS - 1);
    const busy = tunnel();
    grown.add(first.upstream);
    vi.advanceTimersByTime(IDLE_PLACE_MS);
    const late = tunnel();
    expect(capped).toEqual([busy.upstream, late.upstream]);
  });

  it('free the place of a tunnel that has closed', () => {
    const { capped, tunnel } = setup(1);
    tunnel().upstream.emit('close');
    tunnel();
    expect(capped).toEqual([]);
  });

  it('are counted from the most the kernel gives a socket, and there are none when that cannot be read', () => {
    const wmem = '4096\t16384\t4194304\n';
    expect(uncappedSockets('4096\t131072\t6291456\n', wmem)).toBe(14);
    expect(uncappedSockets('4096\t131072\t33554432\n', wmem)).toBe(4);
    expect(uncappedSockets('', '')).toBe(0);
    expect(14 * 10 * MiB).toBeLessThanOrEqual(UNCAPPED_SOCKET_BYTES);
  });

  it('may be capped late only while it holds nothing and has offered no more than a capped socket takes', () => {
    const cap = 256 * 1024;
    expect(mayCapLate({ queued: 0, offeredWindow: 64 * 1024 }, cap)).toBe(true);
    expect(mayCapLate({ queued: 0, offeredWindow: 1 * MiB }, cap)).toBe(false);
    expect(mayCapLate({ queued: 1, offeredWindow: 64 * 1024 }, cap)).toBe(false);
    expect(mayCapLate({ queued: -1, offeredWindow: 64 * 1024 }, cap)).toBe(false);
    expect(mayCapLate({ queued: 0, offeredWindow: -1 }, cap)).toBe(false);
  });
});
