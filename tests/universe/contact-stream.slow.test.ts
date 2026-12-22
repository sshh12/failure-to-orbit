/**
 * THE STREAM OF AN ISLAND IN WHICH VESSELS TOUCH (contact-docking's pair pass, c6404a10; the lead's order of
 * 2026-12-03; builder F11). Contact is the server's alone: the authoritative island solves it, a replica solves
 * none, steps a touched member as if nothing touched it, and is sent the member WHOLE at the control tick (the
 * `outcome` operation). Between the touch and that operation, and for as long as the member is in contact, the
 * server's pose of the member is not the replica's: by metres a second after a hard touch.
 *
 * `HostMessages` stated such a member's pose in its keys and deltas like any other; a predicting client takes a
 * stated pose that differs from its replica's for a correction, the island refuses a correction beyond its
 * bounds, and the client asks for the island again (the client's reversal line after the pair pass: 33 resyncs
 * in 20 of 34 staging runs, each beginning with a refused pose of a piece the server's contact had just moved).
 *
 * THE RULE (`messages.statesPose`, switch `key.outcomePending`): no pose is sent of a member whose outcome is due
 * (`Island.outcomePending`, as of contact-docking's 40bc1d25: from the step that found it until the step that
 * reports the operation), nor of a member an operation of the frame's own tick sent whole. A key leaves it out,
 * a delta carries no pose of it; the operation states it. A member that rests (held, asleep, lying against
 * another within the tolerances) is not due and IS stated: nothing else says where it is.
 *
 * AN OPTION OF `HostMessages`, ON BY DEFAULT (`MessagesOptions.withholdDuePoses`; the lead's word of 2026-12-03
 * on the contact stream: it belongs with the island's compact outcomes). This suite takes the default.
 */
import { describe, expect } from 'vitest';
import type { IslandOpMessage, KeyVessel } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { dequantizePose, makePose, quantizePose, type IslandPose } from '@/net/codec/quant';
import { decodeIsland } from '@/sim/island';
import type { SessionKey } from '@/universe/messages';
import { TPS } from './fixtures';
import { FERRY } from './hostRig';
import { rule } from './mutation';
import { Replica, rigWithMessages, sameIsland } from './replica';

describe('the stream of an island in which vessels touch', () => {
  rule('key.outcomePending', 'two piloted craft of one island meet at 1 m/s and touch (a bounce, nothing broken; the touch falls between two control ticks): no key and no delta of the stream states a pose of a member whose outcome is pending; every pose the stream does state is the replica\'s own at that tick (nothing to correct, nothing the island must refuse), and a replica fed that stream holds the host\'s hash at every control tick through the touch and after', async () => {
    const { rg, feed } = await rigWithMessages();
    // Beta 80 m ahead on alpha's orbit, 1 m/s slower: alpha runs into it some 56 s on. (At 5 m/s the two break up,
    // and the step of the touch ends on a control tick: the outcomes are out with it and nothing is pending at a frame.)
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 80, undefined, FERRY, -1);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await rg.fly(0.5);
    const h = rg.host.islandOfMember('alpha')!;
    expect(rg.host.islandOfMember('beta')!.id).toBe(h.id);
    const ann = new Replica(rg, feed, 'ann');
    let key: SessionKey | null = null;
    let statedPoses = 0;
    let withheld = 0;
    let pendingTicks = 0;
    let wholeTicks = 0;
    let worst = 0;
    let compared = 0;
    let touched = false;
    /** A pose the stream states of the member at `slot`, against the replica as it stands at the frame's tick. */
    const check = (slot: number, pose: IslandPose, what: string): void => {
      const m = ann.island!.members[slot]!;
      statedPoses++;
      const off = Math.max(v3.dist(pose.pos, m.vessel.r), v3.dist(pose.vel, m.vessel.v));
      // (A member the island follows THROUGH A CONTACT, `Island.inContact`, is held by a replica within the
      // reconciliation tolerances, not to the bit: its stated pose must be one the island takes, no more.)
      if (!ann.hosted()!.island.inContact(m.vessel.id)) worst = Math.max(worst, off);
      if (off < 1e-4) return;
      // (What a client does with a stated pose that differs: the island's own `pose` operation. It must not be refused.)
      const probe = decodeIsland(rg.host.islandDeps, ann.island!.encode(), { mode: 'predict' });
      expect(() => probe.applyOp({ op: 'pose', slot, r: pose.pos, v: pose.vel, q: pose.att, w: pose.rate }), `${what}: the pose stated of "${m.vessel.id}" is one its island refuses`).not.toThrow();
    };
    // A FRAME AT EVERY TICK (a gateway frames at up to 60 Hz, on no grid of the island's): 8, 8 and 9 ms of up-time are three ticks.
    for (let k = 0; k < 70 * TPS; k++) {
      rg.time.advance(k % 3 === 2 ? 9 : 8);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      const hosted = ann.hosted();
      if (!hosted) break;
      // The session's messages (the operations, with the outcomes among them), and the replica brought to the host's tick.
      const batch = ann.sync('none');
      const island = hosted.island;
      // (By hash where no member is followed through a contact: there a replica is within the tolerances, not at the bit.)
      if (!island.members.some((m) => island.inContact(m.vessel.id)) && sameIsland(ann)) compared++;
      // WHOSE POSE THIS FRAME MAY NOT STATE: every member whose outcome is due (the operation is still to come),
      // and every member an operation of this very tick sent whole.
      const whole = new Set(batch.filter((m): m is IslandOpMessage => m.type === 'islandOp' && (m.body.op === 'outcome' || m.body.op === 'replace') && m.tick === island.tick).map((m) => m.vesselId));
      const pending = island.members.filter((m) => whole.has(m.vessel.id) || island.outcomePending(m.vessel.id)).map((m) => m.vessel.id);
      if (pending.length > 0) pendingTicks++;
      if (whole.size > 0) wholeTicks++;
      if (rg.events.some((e) => e.type === 'collision')) touched = true;
      // THE GATEWAY'S FRAME OF THIS SLICE: a key a second (and when a delta cannot be made), a delta otherwise.
      const delta = key !== null && island.tick - key.message.tick < TPS ? feed.delta('ann', key, quantizePose) : null;
      if (delta === null) {
        key = feed.key('ann');
        if (!key) continue;
        const stated = key.message.vessels.map((v) => island.members[v.slot]!.vessel.id);
        for (const id of pending) {
          expect(stated, `the key of tick ${key.message.tick} states "${id}", whose outcome is pending`).not.toContain(id);
          withheld++;
        }
        for (const v of key.message.vessels) check(v.slot, v, `key at ${key.message.tick}`);
      } else {
        for (const id of pending) {
          const d = delta.vessels.find((x) => island.members[x.slot]!.vessel.id === id);
          expect(d?.pose ?? null, `the delta of tick ${delta.tick} carries a pose of "${id}", whose outcome is pending`).toBeNull();
          withheld++;
        }
        for (const d of delta.vessels) {
          if (d.pose === null) continue;
          const of = key!.message.vessels.find((v: KeyVessel) => v.slot === d.slot)!;
          const pose = makePose();
          expect(dequantizePose(of, delta.tick - key!.message.tick, d.pose, pose)).toBe(true);
          check(d.slot, pose, `delta at ${delta.tick}`);
        }
      }
    }
    // THE PIECES TOUCHED, outcomes were pending at frames of the stream, and the stream withheld those poses.
    expect(touched, 'the two craft touched').toBe(true);
    expect(pendingTicks, 'frames at which a member\'s outcome was pending, or an operation of the frame\'s tick had sent it whole').toBeGreaterThan(1);
    expect(wholeTicks, 'control ticks at which an outcome sent a member whole').toBeGreaterThan(0);
    expect(withheld).toBeGreaterThan(1);
    expect(statedPoses).toBeGreaterThan(100);
    // EVERY POSE THE STREAM STATED IS THE REPLICA'S OWN (to the delta's grid: 7.8 um, 0.5 um/s): nothing to correct.
    expect(worst, 'the largest difference between a stated pose and the replica at its tick, m and m/s').toBeLessThan(1e-4);
    // AND THE REPLICA IS THE HOST'S ISLAND at every control tick it was compared at, through the touch and after.
    expect(compared).toBeGreaterThan(300);
    expect(ann.enters, `islandEnter ${JSON.stringify(ann.reasons())}`).toBe(1);
    rg.host.dispose();
  }, 300_000);
});
