/**
 * THE ORDER OF THE STREAM (builder F11, 2026-12-03; the lead's question after contact-docking's pair pass):
 *
 *   A FRAME OF TICK T DESCRIBES THE ISLAND AFTER EVERY OPERATION STAMPED T OR EARLIER, AND THOSE OPERATIONS ARE
 *   HANDED TO THE SESSION BEFORE THE FRAME.
 *
 * A key names members by their slot in the member list as it stands when the key is made: after the `split` and
 * the `destroy` of its tick. Until the pass, a client met operations at control ticks; a collision's `split` and
 * `destroy` are stamped at whatever tick it happens, and can carry the tick of a key or a delta. A replica that
 * reads such a key against a member list one of those operations has still to change puts a neighbour's pose on
 * a member: the client's reversal line, seed 0, where a piece that lived three ticks was "corrected" by
 * 45.68 m/s, the speed of the neighbour that had destroyed it.
 *
 * `HostMessages` held the first half by construction (an operation is in the island's log the moment its advance
 * reports it) and left the second to its caller (`take`, then `key` or `delta`). It is the stream's now
 * (`HostMessages.operationsTaken`): no frame for a session that has operations still to
 * take.
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpMessage } from '@/core/contracts/net';
import { quantizePose } from '@/net/codec/quant';
import { crashToleranceOf } from '@/sim/contact/damage';
import type { SessionKey } from '@/universe/messages';
import { TPS } from './fixtures';
import { FERRY } from './hostRig';
import { Replica, rigWithMessages } from './replica';

/** The speed the two craft meet at, m/s: above the crash tolerance of every part of both (asserted in the scene). */
const CLOSING = 15;

describe('the order of the stream: a frame of tick T is made after, and handed after, every operation stamped T or earlier', () => {
  it(`two piloted craft of one island meet at ${CLOSING} m/s, ABOVE THE CRASH TOLERANCE OF EVERY PART OF BOTH, and break up (a \`split\` and a \`destroy\` at the tick of the collision), a frame asked at every tick: a session that has operations still to take is given NO key and no delta; once it has taken them, the key of that same tick names, slot by slot, the members its replica holds after those operations`, async () => {
    const { rg, feed } = await rigWithMessages();
    const alpha = rg.parked('alpha', 'ann', 0, undefined, FERRY);
    const beta = rg.parked('beta', 'bob', 80, undefined, FERRY, -CLOSING);
    // THE SCENE IS A MEETING THAT DESTROYS (request universe-directory-27). A part's crash tolerance is a floor since
    // the simulation's 8ce4b333: no contact destroys a part while the normal closing speed at it is at or under its
    // own tolerance. At 5 m/s, which this scene had, joints still broke (a `split`) and no part was destroyed; the
    // operation a key must never run ahead of is the one that takes parts, and members with them, out of the list.
    const tolerances = [...alpha.vessel.parts, ...beta.vessel.parts].map((p) => crashToleranceOf(p, rg.u.rules));
    expect(Math.max(...tolerances)).toBeLessThan(CLOSING);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await rg.fly(0.5);
    const ann = new Replica(rg, feed, 'ann');
    ann.sync('none');
    let key: SessionKey | null = feed.key('ann');
    expect(key).not.toBeNull();
    let withheld = 0;
    let keysAtAnOperationsTick = 0;
    const kinds = new Set<string>();
    for (let k = 0; k < 14 * TPS; k++) {
      rg.time.advance(k % 3 === 2 ? 9 : 8);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      const hosted = ann.hosted();
      if (!hosted) break;
      const island = hosted.island;
      // THE ISLAND REPORTED OPERATIONS IN THIS SLICE (its journal's members changed: pieces were born, parts destroyed)?
      const before = ann.operations;
      // ASKED FOR A FRAME BEFORE TAKING: nothing is given while an operation waits.
      const early = { key: feed.key('ann'), delta: key ? feed.delta('ann', key, quantizePose) : null };
      const batch = ann.sync('none');
      // (The operations; the records of the step schedule, protocol 9, are counted apart by the replica: ./step-schedule.test.ts.)
      const ops = batch.filter((m): m is IslandOpMessage => m.type === 'islandOp' && m.body.op !== 'stepped');
      expect(ann.operations - before).toBe(ops.length);
      if (ops.length > 0) {
        for (const op of ops) kinds.add(op.body.op);
        expect(early.key, `a key was given at tick ${island.tick} before the ${ops.length} operation(s) of the island were taken (${ops.map((o) => `${o.body.op}@${o.tick}`).join(', ')})`).toBeNull();
        expect(early.delta, `a delta was given at tick ${island.tick} before its operations were taken`).toBeNull();
        withheld++;
      }
      // TAKEN: the frame of this tick, and the replica (which has applied every operation stamped up to its tick).
      const now = feed.key('ann');
      expect(now, `a key at tick ${island.tick} once the operations are taken`).not.toBeNull();
      key = now;
      expect(now!.message.tick).toBe(island.tick);
      expect(ann.island!.tick).toBe(island.tick);
      // (No operation the session was handed is stamped after the frame's tick, and none of the frame's tick is still to come.)
      for (const op of ops) expect(op.tick).toBeLessThanOrEqual(now!.message.tick);
      if (ops.some((op) => op.body.op === 'split' || op.body.op === 'destroy')) keysAtAnOperationsTick++;
      // SLOT BY SLOT: the member the key names is the member the replica holds at that slot.
      now!.message.vessels.forEach((v, i) => {
        expect(ann.island!.members[v.slot]?.vessel.id, `slot ${v.slot} of the key of tick ${island.tick}`).toBe(now!.vesselIds[i]);
      });
    }
    // The craft broke up, the operations came at the tick of a frame, and no frame went out ahead of them.
    expect([...kinds]).toEqual(expect.arrayContaining(['split', 'destroy']));
    expect(withheld).toBeGreaterThan(0);
    expect(keysAtAnOperationsTick, 'keys made in the slice of a `split` or a `destroy`, each read against the replica that had applied it').toBeGreaterThan(0);
    rg.host.dispose();
  }, 300_000);
});
