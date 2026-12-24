/**
 * THE ORDER OF THE NEAR TIER (no wire change). A `near` sample is an offset
 * from its island's reference orbit and names the orbit by the island's number alone, so a sample must be read
 * against the `nearOrigin` it was made against: an older sample must not arrive after the origin that replaced
 * its orbit (the client measured a clamp drawn 166 km underground for one frame), and a sample made against a
 * new origin must not arrive before that origin (which no rule of the client's can cure). The gateway's two
 * queues guarantee both: the downstream budget and the socket's send queue.
 */
import { describe, expect, it } from 'vitest';
import type { NearOriginMessage } from '@/core/contracts/net';
import type { NearMessage, NearSample, ServerMessage } from '@/core/contracts/wire';
import { HandleTableIn, HandleTableOut } from '@/net';
import { decodeFrame, encodeMessage } from '@/net/codec/framing';
import { supersedeKey } from '@/net/codec/messages';
import { budgetClassOf, DownstreamBudget } from '@/net/session/budget';
import { Sender } from '@/net/transport/sender';
import type { Transport } from '@/net/transport/types';
import { NARROW } from './helpers/narrow';

const vessel = (island: number): NearSample => ({ id: `v${island}`, arc: { island, px: 1, py: 2, pz: 3, vx: 0, vy: 0, vz: 0, attLargest: 3, qa: 0, qb: 0, qc: 0, ax: 0, ay: 0, az: 0, thrust: [] }, supported: null, flameout: false, piloted: false, channels: null });
const near = (band: 'near' | 'far', tick: number, islands: number[] = [7]): NearMessage => ({ type: 'near', band, tick, vessels: islands.map(vessel) });
const origin = (island: number, tick: number): NearOriginMessage => ({ type: 'nearOrigin', island, bodyId: 'home', tick, r: { x: 7e6, y: 0, z: 0 }, v: { x: 0, y: 7500, z: 0 } });
const name = (m: ServerMessage): string => (m.type === 'near' ? `near:${m.band}@${m.tick}` : m.type === 'nearOrigin' ? `origin:${m.island}@${m.tick}` : m.type);

describe('the order of the near tier', () => {
  it('in the downstream budget: a sample that waits when an origin is offered is dropped, a sample offered after it leaves after it, and neither band takes a place before it', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0 });
    const table = new HandleTableOut();
    const named = new WeakMap<Uint8Array, string>();
    const offer = (m: ServerMessage, at: number): void => {
      const record = encodeMessage(m, table);
      named.set(record, name(m));
      b.offer(record, budgetClassOf(m), supersedeKey(m), at, { nearOrigin: m.type === 'nearOrigin' });
    };
    const names = (list: { record: Uint8Array }[]): string[] => list.map((x) => named.get(x.record) ?? 'other');
    b.take(0);
    // In debt: nothing of the near tier can be paid for a while.
    b.offer(new Uint8Array(13_000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    // Both bands wait, made against the orbit of tick 100.
    offer(near('near', 200), 1);
    offer(near('far', 200), 1);
    expect(names(b.take(2))).toEqual([]);
    // The island's orbit is rebased at tick 240: what waits was made against the old one.
    offer(origin(7, 240), 3);
    expect(b.stats.nearDropped).toBe(2);
    // Samples made against the new orbit, and a newer one of each band replacing them where they wait.
    offer(near('near', 244), 4);
    offer(near('far', 244), 4);
    offer(near('near', 256), 5);
    offer(near('far', 268), 6);
    const out = names(b.take(60_000));
    expect(out).toEqual(['origin:7@240', 'near:near@256', 'near:far@268']);
    // Without an origin between them a newer sample replaces the waiting one in place, as before.
    const dropped = b.stats.nearDropped;
    offer(near('near', 300), 60_001);
    offer(near('near', 312), 60_002);
    expect(b.stats.nearDropped).toBe(dropped);
  });

  it('in the socket\'s send queue: a newer sample takes no place before an origin queued after the older one', () => {
    let buffered = 1 << 20;
    const frames: Uint8Array[] = [];
    const transport: Transport = { kind: 'test', state: 'open', get bufferedAmount() { return buffered; }, setHandler: () => undefined, send: (f) => void frames.push(f.slice()), close: () => undefined };
    const sender = new Sender(transport);
    const table = new HandleTableOut();
    // (The strings of the vessels' ids travel once, ahead of everything: the mapping of the session's handles.)
    encodeMessage(near('near', 0), table);
    encodeMessage(origin(7, 0), table);
    sender.pushRecord(encodeMessage(table.takePending()!), null, 0);
    const push = (m: ServerMessage, at: number): void => sender.pushRecord(encodeMessage(m, table), supersedeKey(m), at);
    // The socket is backed up. A sample of each band is queued, then the origin that replaces their orbit.
    push(near('near', 200), 0);
    push(near('far', 200), 0);
    push(origin(7, 240), 1);
    // Newer samples, made against the new orbit: the older ones go, the newer are queued BEHIND the origin.
    push(near('near', 244), 2);
    push(near('far', 244), 2);
    // With nothing reliable behind it a sample is replaced in place.
    push(near('near', 256), 3);
    buffered = 0;
    sender.flush();
    const handles = new HandleTableIn();
    const got = frames.flatMap((f) => decodeFrame(f, { source: 'server', handles }).messages as ServerMessage[]).map(name);
    expect(got).toEqual(['handles', 'origin:7@240', 'near:near@256', 'near:far@244']);
  });
});
