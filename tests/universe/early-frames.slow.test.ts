/**
 * A WATCHER IS TOLD OF ANOTHER PILOT'S INPUT WHEN IT IS JOURNALED
 * (the near tier "with inputs"). A client predicts ahead of the server, so its inputs reach the server one
 * input margin BEFORE the tick they are stamped for and wait in the island's queue. The control frame of such an
 * input used to be made when the island had left that tick: a watcher (itself ahead of the server) drew the
 * other craft without the input for its lead, the margin and the way back. The frame now leaves with the
 * session's first `take` after the journal row, stamped with the tick the input will be applied at.
 *
 * THE TWO-PILOT PROOF OF `replica-rule.test.ts`, WITH EVERY INPUT STAMPED AHEAD: the watcher is sent no
 * `islandEnter` after the first, its replica holds the server's hash at every control tick, and its bytes by
 * message type are inside the budget. And what the telling ahead needs beside it: a key that falls on an
 * input's tick states the state the input leaves; an island sent in between holds the queued input; a slot that
 * moved between the row and the tick is a resync.
 */
import { describe, expect, it } from 'vitest';
import type { IslandDeltaMessage, ServerMessage } from '@/core/contracts/wire';
import { wireLimits } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import type { SeatInput } from '@/universe/host';
import { FERRY } from './hostRig';
import { Replica, ServerHashes, flyControlTicks, rigWithMessages, wireExact } from './replica';
import { NARROW_LIMITS } from '../unit/net/helpers/narrow';

/** The control frames of a batch `take` handed out: deltas of one vessel with the controls group alone. */
const framesOf = (batch: readonly ServerMessage[]): IslandDeltaMessage[] => batch.filter((m): m is IslandDeltaMessage => m.type === 'islandDelta');

async function twoPilots() {
  const { rg, feed } = await rigWithMessages();
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
  rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  await rg.fly(3);
  expect(rg.host.islandOfMember('alpha')!.id).toBe(rg.host.islandOfMember('beta')!.id);
  // (Where nothing waits in the island's queue: `ServerHashes`, `settled`.)
  const server = new ServerHashes(rg, true);
  const ann = new Replica(rg, feed, 'ann');
  const bob = new Replica(rg, feed, 'bob');
  ann.hashes = new Map();
  bob.hashes = new Map();
  ann.sync('keysAndDeltas');
  bob.sync('keysAndDeltas');
  return { rg, feed, server, ann, bob };
}

const SECONDS = 30;

describe('a watcher is told of another pilot\'s input when it is journaled (request universe-directory-13)', () => {
  it('two sessions in one island, every input stamped one to three control ticks ahead: each is told to the watcher at once, as a frame of the tick it will be applied at; no islandEnter, the server\'s hash at every control tick, the bytes inside the budget',
    async () => {
      const { rg, server, ann, bob } = await twoPilots();
      const limits = wireLimits(rg.u.rules);
      const before = new Map(bob.bytes);
      /** What ann pressed since the last sync: the stamp of each input that changes her vessel's control state. */
      let stamps: number[] = [];
      let inputs = 0;
      let told = 0;
      let leadTicks = 0;
      let onKey = 0;
      const follow = new Map<number, Parameters<typeof wireExact>[0]>();
      const alpha = () => rg.host.islandOfMember('alpha')!.island.member('alpha')!.vessel;
      /** `changes`: the input leaves another control state than it finds (one that does not is no frame). */
      const press = (input: SeatInput, ahead: number, changes = true): void => {
        const stamp = ann.press(input, ahead);
        if (changes) stamps.push(stamp);
        inputs++;
      };
      let levers = '';
      const lever = (k: number, c: Parameters<typeof wireExact>[0], ahead: number, changes: boolean | null = null): void => {
        // (A lever sample that is the last one on the wire's grid changes nothing and is no frame.)
        const now = JSON.stringify(wireExact(c));
        press({ kind: 'controls', vesselId: 'alpha', controls: wireExact(c), sasHold: null }, ahead, changes ?? now !== levers);
        levers = now;
        follow.set(k + 1, c);
      };
      const work = (k: number): void => {
        const s = k / 30;
        // (One control tick ahead is an input that came on time; two and three, the margin a stall leaves behind.)
        const ahead = 4 * (1 + (k % 3));
        const mine = follow.get(k);
        if (mine) bob.press({ kind: 'controls', vesselId: 'beta', controls: wireExact(mine), sasHold: null }, 4);
        // The stick eight times a second, the throttle coming up; then the switches; then a throttle trimmed at
        // EVERY control tick for three seconds (a key falls on some of those ticks); the cut-off.
        if (s < 10 && k % 4 === 0) lever(k, { pitch: Math.sin(s * 1.7) * 0.6, yaw: Math.cos(s * 1.1) * 0.4, roll: Math.sin(s * 0.6) * 0.3, throttle: (1 + (k % 3)) / 255 }, ahead);
        if (k === 30 * 10) lever(k, {}, 4);
        if (k === 30 * 11) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: !alpha().sas.enabled } }, 4);
        if (k === 30 * 12) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: !alpha().sas.enabled } }, 8);
        if (k === 30 * 13) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: alpha().sas.mode === 'prograde' ? 'stability' : 'prograde' } }, 4);
        if (k === 30 * 14) press({ kind: 'reference', vesselId: 'alpha', reference: rg.host.islandOfMember('alpha')!.island.seatOf('ann')!.reference === 'surface' ? 'orbit' : 'surface' }, 12);
        if (k === 30 * 15) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: !alpha().rcsEnabled } }, 4);
        if (k === 30 * 16) press({ kind: 'command', vesselId: 'alpha', command: { kind: 'fineControl', on: !alpha().fineControl } }, 4);
        // A switch and a lever of ONE tick, and a lever stamped for a tick BEFORE one that already waits.
        if (k === 30 * 17) {
          press({ kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: alpha().sas.mode === 'prograde' ? 'stability' : 'prograde' } }, 8);
          lever(k, { throttle: 0.01, yaw: 0.2 }, 8, true);
          lever(k, { throttle: 0.02 }, 4, true);
          levers = JSON.stringify(wireExact({ throttle: 0.01, yaw: 0.2 }));
        }
        if (s >= 20 && s < 23) lever(k, { throttle: 0.02 + 0.015 * Math.sin(k * 0.3) }, 4);
        if (k === 30 * 23) lever(k, {}, 4);
        if (k === 30 * 27) lever(k, { throttle: 0.03, pitch: 0.2 }, 12);
        if (k === 30 * 29) lever(k, { throttle: 0 }, 4);
      };
      await flyControlTicks(rg, SECONDS, (k) => {
        ann.sync('keysAndDeltas');
        // WHAT ANN PRESSED AFTER THE LAST SYNC IS IN THIS ONE: a frame of each stamp, and the island is not there yet.
        const at = rg.host.islandOfMember('alpha')!.island.tick;
        const batch = bob.sync('keysAndDeltas');
        if (process.env.EARLY_TRACE && stamps.length > 0) process.stderr.write(`k=${k} at=${at} stamps=${stamps.join(',')} batch=${batch.map((m) => (m.type === 'islandDelta' ? `delta@${m.tick}` : m.type)).join(',')} key=${bob.key?.message.tick}\n`);
        const frames = framesOf(batch);
        for (const f of frames) expect(f.vessels.map((v) => [v.pose, v.supported, v.fast, v.stations !== null]), `a control frame of tick ${f.tick}`).toEqual([[null, null, null, true]]);
        // (A lever is told as a frame of its tick; a button, which is no lever, by the operation that carries it alone.)
        const ticks = batch.flatMap((m) => (m.type === 'islandOp' || m.type === 'islandDelta' ? [m.tick] : []));
        for (const stamp of stamps) expect(ticks, `the input ann stamped for ${stamp} (the island stood at ${at - 4} when she gave it, and stands at ${at})`).toContain(stamp);
        for (const tick of ticks) {
          if (!stamps.includes(tick)) continue;
          told++;
          leadTicks += tick - at;
          // (The island stands at the input's tick, the input still queued: the key or the delta of this sync is made there.)
          if (tick === at) onKey++;
        }
        stamps = [];
        expect(rg.host.islandOfMember('beta')!.id).toBe(rg.host.islandOfMember('alpha')!.id);
        work(k);
      });
      ann.sync('keysAndDeltas');
      bob.sync('keysAndDeltas');
      // TOLD AHEAD: every input that was stamped past the next control tick was in the watcher's hands before the
      // island stood at its tick (one stamped a control tick ahead: at the tick itself, before the island left it).
      expect(told).toBeGreaterThan(150);
      expect(leadTicks / told).toBeGreaterThan(1);
      // (1) No islandEnter after the first, for either; (2) the server's hash at every control tick, for both.
      expect(bob.reasons()).toEqual([['entered', 1]]);
      expect(ann.reasons()).toEqual([['entered', 1]]);
      // (At every control tick at which no input waits in the island's queue: the hash of an island holds its queue.)
      const compared = server.compare(bob);
      expect(compared + server.unsettled).toBeGreaterThanOrEqual(SECONDS * 30 - 2);
      expect(compared).toBeGreaterThan(SECONDS * 30 * 0.6);
      expect(server.compare(ann)).toBe(compared);
      // (Keys and deltas were made at the tick of an input that was still queued: they stated the state it leaves.)
      expect(onKey).toBeGreaterThan(20);
      // (3) The bytes, by message type.
      const perSecond = new Map<string, number>();
      let total = 0;
      for (const [type, n] of bob.bytes) {
        const rate = (n - (before.get(type) ?? 0)) / SECONDS;
        if (rate > 0) perSecond.set(type, rate);
        total += rate;
      }
      expect(perSecond.has('islandEnter')).toBe(false);
      expect(total).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond);
      expect(perSecond.get('controlFrame')!).toBeLessThan(NARROW_LIMITS.downstreamBytesPerSecond / 10);
      console.info(
        `two pilots, one island, ${SECONDS} s, every input stamped ahead: ${inputs} inputs of the pilot, ${told} told ahead by ${(leadTicks / told).toFixed(1)} ticks in the mean (${onKey} with a key or a delta made at their tick), ${compared} control ticks compared and ${server.unsettled} with an input waiting in the island's queue; ` +
          `the watcher is sent ${total.toFixed(0)} B/s of ${NARROW_LIMITS.downstreamBytesPerSecond} (${[...perSecond].map(([t, r]) => `${t} ${r.toFixed(0)}`).join(', ')})`,
      );
      rg.host.dispose();
    },
    600_000,
  );

  it('an island sent between the row and the tick (the watcher asked) holds the queued input: its replica applies it there itself, and holds the server\'s hash', async () => {
    const { rg, feed, server, ann, bob } = await twoPilots();
    let asked = -1;
    await flyControlTicks(rg, 4, (k) => {
      ann.sync('keysAndDeltas');
      bob.sync('keysAndDeltas');
      if (k === 20) {
        ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.05, pitch: 0.3 }), sasHold: null }, 12);
        // Before bob's next take: he is sent the island, which stands before the input's tick, in place of the frame.
        feed.resync('bob');
        asked = k;
      }
      if (k === 60) ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({}), sasHold: null }, 4);
    });
    expect(asked).toBe(20);
    expect(bob.reasons()).toEqual([['entered', 1], ['asked', 1]]);
    expect(server.compare(bob)).toBeGreaterThan(110);
    expect(server.compare(ann)).toBeGreaterThan(110);
    rg.host.dispose();
  }, 600_000);

  it('a member order that moved between the row and the tick: the frame named a slot that is another vessel\'s by then, the watcher is sent the island (input unplaced) and holds the server\'s hash',
    async () => {
      const { rg, feed } = await rigWithMessages();
      // (Three in one island, the unattended one first in the member order: when it goes, the slots behind it move.)
      rg.ship('aaa', null, { x: 0, y: -150, z: 0 }, v3.zero(), FERRY);
      rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
      rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
      rg.seat('ann', 'alpha');
      rg.seat('bob', 'beta');
      await rg.fly(3);
      const island = rg.host.islandOfMember('alpha')!;
      expect(rg.host.islandOfMember('beta')!.id).toBe(island.id);
      expect(rg.host.islandOfMember('aaa')?.id).toBe(island.id);
      // THE PILOT WHOSE VESSEL STANDS BEHIND THE UNATTENDED ONE in the member order presses; the other watches.
      const slotOf = (id: string): number => rg.host.islandOfMember(id)!.island.member(id)!.slot;
      const [mine, presser, watcher] = slotOf('alpha') > slotOf('aaa') ? (['alpha', 'ann', 'bob'] as const) : (['beta', 'bob', 'ann'] as const);
      expect(slotOf(mine)).toBeGreaterThan(slotOf('aaa'));
      const server = new ServerHashes(rg, true);
      const replicas = { ann: new Replica(rg, feed, 'ann'), bob: new Replica(rg, feed, 'bob') };
      for (const r of Object.values(replicas)) {
        r.hashes = new Map();
        r.sync('keysAndDeltas');
      }
      let slots: [number, number] | null = null;
      await flyControlTicks(rg, 3, (k) => {
        replicas.ann.sync('keysAndDeltas');
        replicas.bob.sync('keysAndDeltas');
        if (k === 20) {
          const before = slotOf(mine);
          replicas[presser].press({ kind: 'controls', vesselId: mine, controls: wireExact({ throttle: 0.05, yaw: 0.4 }), sasHold: null }, 12);
          // The directory removes the member before it while the input waits: an operation of the island, at its tick.
          expect(rg.u.remove('aaa', 'expired', true)).toBe('removed');
          rg.host.settle();
          slots = [before, slotOf(mine)];
        }
      });
      expect(slots).not.toBeNull();
      expect(slots![1]).not.toBe(slots![0]);
      expect(server.compare(replicas[watcher])).toBeGreaterThan(80);
      // (The directory's removal is an input of the island: protocol 10's `input` operation, the stream's default since
      // F20 - on protocol 9's stream the watcher was sent the island for it, 'input remove'. For the frame it was told
      // before, a slot that is not that member's, it is sent the island: 'input unplaced', which nothing carries.)
      expect(replicas[watcher].reasons()).toEqual([['entered', 1], ['input unplaced', 1]]);
      rg.host.dispose();
    },
    600_000,
  );
});
