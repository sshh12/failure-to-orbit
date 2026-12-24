/**
 * A MESSAGE TO A SESSION IS ENCODED WHATEVER ITS CONTENT, AND THE SHARD'S PASS NEVER THROWS FOR IT (server/shard/
 * wireBound.ts; builder 17 of server-persistence, the lead's item 6, on request universe-directory-42's second part: a
 * clock whose `limitedBy` named the 201 vessels of a behind island, the wire's `TimeLimit` holding 64, threw
 * `WireEncodeError` from `DirectoryCore.frame` through `ShardCore.passOnce`). The universe's 95d260b8 names no vessel
 * for an island's own situation; the sender's half holds for ANY content: a list longer than the wire carries is
 * cut to its bound (the first ones kept), a message the wire cannot carry otherwise is left out and named. Held on
 * the bounded encoder alone, and through a shard: a clock of 201 vessels told to a session in the frame of a pass
 * (without the cure that pass throws: the twin is this file on the parent of the commit that brings it).
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/wireBound.test.ts
 */
import { describe, expect, it } from 'vitest';
import type { ClockMessage } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame, encodeMessage, HandleTableIn, HandleTableOut } from '@/net';
import { encodeBounded } from '../../../server/shard/wireBound';
import { makeRig } from './rig';

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `pile-${String(i).padStart(3, '0')}`);

/** A session's own clock as the shard told it, with a limit that names `n` vessels. */
function clockNaming(base: ClockMessage, n: number): ClockMessage {
  return { ...base, clock: { ...base.clock, limitedBy: { kind: 'physics', text: 'Behind: this island cannot hold real time', vesselIds: ids(n), accountIds: [] } } };
}

describe('a message to a session is encoded whatever its content', () => {
  it('THE BOUNDED ENCODER: a clock naming 201 vessels is carried with the first 64 (the wire\'s bound) and said so; the message handed in is not changed; a message the wire cannot carry otherwise is left out with the wire\'s own words', async () => {
    const a = await makeRig(null, { rules: 'default' });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'PILOT1', token: 'tok-1', resume: false });
    await a.run(0.2);
    const told = a.messages.get(1)!.find((m): m is ClockMessage => m.type === 'clock')!;
    expect(told).toBeDefined();
    const over = clockNaming(told, 201);
    const table = new HandleTableOut();
    const r = encodeBounded(over, table);
    expect(r.error).toBeNull();
    expect(r.cut).toEqual(['clock: clock: limitedBy: vesselIds: to 64']);
    const handles = table.takePending();
    const decoded = decodeFrame(assembleFrame(handles ? [encodeMessage(handles), r.record!] : [r.record!]), { source: 'server', handles: new HandleTableIn() });
    expect(decoded.ok).toBe(true);
    const back = (decoded as { messages: ServerMessage[] }).messages.find((m): m is ClockMessage => m.type === 'clock')!;
    expect(back.clock.limitedBy!.vesselIds).toEqual(ids(64));
    expect({ ...back, clock: { ...back.clock, limitedBy: null } }).toEqual({ ...over, clock: { ...over.clock, limitedBy: null } });
    // (The message handed in is the shard's: not changed.)
    expect(over.clock.limitedBy!.vesselIds).toHaveLength(201);
    // A list within its bound: nothing cut.
    expect(encodeBounded(clockNaming(told, 64), new HandleTableOut()).cut).toEqual([]);
    // What the wire cannot carry for another reason (a rate that is no number): left out, with the wire's words.
    const bad = encodeBounded({ ...told, maxRate: Number.NaN }, new HandleTableOut());
    expect(bad.record).toBeNull();
    expect(bad.error).toMatch(/^clock: maxRate: /);
  });

  it('THROUGH A SHARD: a clock naming 201 vessels in a session\'s frame - the pass does not throw, the session is told the clock with the wire\'s 64, and the shard says so in its log', async () => {
    const a = await makeRig(null, { rules: 'default' });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'PILOT1', token: 'tok-1', resume: false });
    await a.run(0.2);
    const told = a.messages.get(1)!.find((m): m is ClockMessage => m.type === 'clock')!;
    // (The directory's half of the shard, in this isolate: the clock waits for the session's next frame there.)
    const local = (a.core as unknown as { dir: { seats: Map<number, { out: ServerMessage[] }>; wireBound: { cut: number; leftOut: number } } }).dir;
    local.seats.get(1)!.out.push(clockNaming(told, 201));
    const before = a.messages.get(1)!.length;
    await a.run(1 / 30);
    const after = a.messages.get(1)!.slice(before).filter((m): m is ClockMessage => m.type === 'clock' && m.clock.limitedBy !== null && m.clock.limitedBy.vesselIds.length > 0);
    expect(after).toHaveLength(1);
    expect(after[0]!.clock.limitedBy!.vesselIds).toEqual(ids(64));
    expect(local.wireBound).toEqual({ cut: 1, leftOut: 0 });
    expect(a.logged.filter((l) => l['event'] === 'wire-bound')).toEqual([{ event: 'wire-bound', session: 1, type: 'clock', cut: ['clock: clock: limitedBy: vesselIds: to 64'], leftOut: null }]);
  });
});
