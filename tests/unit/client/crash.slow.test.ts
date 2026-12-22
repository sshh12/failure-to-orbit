/**
 * THE PICTURE OF A CRASH AT 150 ms (the lead's decision of 2026-12-03; docs/handoff/netcode-client.md, "The
 * picture of a crash"): three seeded runs of the zero-reversal line (tests/net/client/harness/reversalRuns.ts),
 * one of each kind, held to what a player sees.
 *
 * The replica never decides a threshold outcome. Under the island's threshold watch the session lets its
 * picture fall back to where the server's outcomes arrive (`NetSession.drain`), so a craft that meets the
 * ground or falls back on its pad breaks AS THE PICTURE COMES TO THE TICK IT BROKE AT: it does not stand whole
 * for the lead and the way back, and the wreck is not somewhere else (before: 200 to 250 ms whole, then 5 to
 * 14 m away in one frame). Where the drain has not finished when the event comes (a watch that armed late, a
 * canopy staged into the flow where no watch arms) the picture STANDS before the foreseen outcome of the
 * pilot's own craft until the server has spoken (`NetSession.stand`; tests/unit/client/foresee.test.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { contactFaultsOf, faultsOf, reversalRun, runOf, type RunResult } from '../../net/client/harness/reversalRuns';
import { contactSettings } from '../../net/client/harness/server';
import { library } from '../../net/client/harness/world';

/** The stream these runs fly on: the compact contact outcome with both withheld-pose rules (the harness's default once the servers have it), or every pose stated. */
const COMPACT = contactSettings().compact && contactSettings().withhold;

let defs: DefLibrary;
const runs = new Map<number, RunResult>();

/** Seeds 6, 7, 8: the stack falling back on its pad, the capsule overheating, the hard landing, each at 150 ms. */
const SEEDS = [6, 7, 8] as const;

beforeAll(async () => {
  defs = await library();
  for (const seed of SEEDS) runs.set(seed, await reversalRun(defs, seed));
}, 300_000);

const text = (r: RunResult): string => `seed ${r.seed} (${r.kind} at ${r.profile}): ${JSON.stringify(r.crash)}; ${r.corrections} corrections, largest ${r.maxCorrection.toFixed(3)} m, ${r.resynced} RESYNCED; faults ${JSON.stringify(faultsOf(r))}`;

describe('the picture of a crash at 150 ms', () => {
  it('the seeds are the three kinds at 150 ms, and none has a fault of the zero-reversal line', () => {
    expect(SEEDS.map((s) => `${runOf(s).kind}/${runOf(s).profile}`)).toEqual(['staging/rtt150', 'overheat/rtt150', 'landing/rtt150']);
    for (const r of runs.values()) expect(faultsOf(r), text(r)).toEqual([]);
  });

  it('seed 8, the hard landing: the craft breaks as the picture comes to the tick it broke at: it neither stands nor jumps, and nothing reads RESYNCED', () => {
    const r = runs.get(8)!;
    console.log(text(r));
    expect(r.crash, text(r)).not.toBeNull();
    // Within two frames either way of the frame that first drew the tick of the break.
    expect(Math.abs(r.crash!.heldMs), text(r)).toBeLessThanOrEqual(34);
    // Nothing on screen moved by more than half a metre in the frame of the outcome, or in the break-up after it.
    expect(r.crash!.jump, text(r)).toBeLessThan(0.5);
    expect(r.crash!.later, text(r)).toBe(0);
    expect(r.resynced, text(r)).toBe(0);
  });

  /**
   * RESTATED BY BUILDER 6 (the lead's word of 2026-12-03 on request netcode-client-2). With vessel contact in the
   * island this scene is no longer a contact-free flight: the stack strikes the clamps it left on the pad, and
   * the pieces of the wreck then lie on each other. CONTACT IS THE SERVER'S ALONE: a replica steps a member as
   * if no other were there and is told the `outcome` of every member that touched another, so a piece that
   * rests in contact moves on the replica between two of its outcomes and is put back by the next (measured on
   * the tree with the pair pass: one such move of 2.2 m, of a piece of the wreck). What the line holds of the
   * scene is what a pilot must not see: the craft standing whole after it broke, HER OWN craft moving, a move
   * of the size that reads RESYNCED, a reversal. How a piece that the server holds at rest in contact is drawn
   * is the "at rest" tell the lead asked the island's builder for (not built: the hand-off, "what is left").
   */
  it('seed 6, the stack falling back on its pad: it breaks as the picture comes to the tick it broke at, the pilot\'s own craft is never put back whole by half a metre, no piece is put back by more than its speed and the link explain', () => {
    const r = runs.get(6)!;
    console.log(text(r));
    expect(r.crash, text(r)).not.toBeNull();
    expect(Math.abs(r.crash!.heldMs), text(r)).toBeLessThanOrEqual(34);
    // In the frame of the first outcome nothing on screen moves by half a metre.
    expect(r.crash!.jump, text(r)).toBeLessThan(0.5);
    expect(r.crash!.ownJump, text(r)).toBeLessThan(0.5);
    // A PIECE OF THE WRECK MAY BE PUT BACK WHERE THE SERVER HAS IT (contact is the server's), BY WHAT ITS SPEED AND
    // THE LINK EXPLAIN AND NO MORE (the line as the lead restated it on 2026-12-03, `ContactBound`): outside a
    // stall's second never by more than the larger of 5 m and (the speed the correction changed it by) x 0.3 s;
    // the pilot's own craft, whole, never by more than half a metre. Nothing reads RESYNCED.
    console.log(`seed 6, the restated line: ${JSON.stringify(r.contact)}`);
    expect(contactFaultsOf(r), text(r)).toEqual([]);
    expect(r.contact!.ownBeyond, text(r)).toBe(0);
    expect(r.contact!.pieceBeyond, text(r)).toBe(0);
    expect(r.resynced, text(r)).toBe(0);
  });

  /**
   * THE SERVER'S RULE FOR THE OWN CRAFT'S RECORDS (the lead's word of 2026-12-03; the server's 61474d91, "the own
   * craft's records wait no pump"): the pilot's own craft's outcomes leave in the pump of the control tick that
   * made them, ahead of everything. THE CASE IT WAS MADE FOR, on the compact stream before that commit (traced:
   * `out/scratch/netcode-client/b7-own6.ts`; the watch was armed and the lead drained): the stack's second
   * strike, 4.6 s after the first, breaks the pilot's own craft; its state forms of the second before were let
   * out in bunches, 1 to 9 ticks past their stamps, and its `destroy` behind them reached the picture 8 ticks
   * past its stamp, so the craft stood whole for four frames after it broke and what was left of it was 3.3 m
   * from where the whole craft was drawn. With the rule the break meets the picture (the largest correction of
   * the run 0.03 m), as it does on the stream with every pose stated. It was this suite's expected fail on the
   * compact stream until the rule landed.
   */
  it("seed 6, THE SERVER'S RULE: the pilot's own craft's own break is shown within two frames of the picture reaching the tick it broke at, and what is left of it is where the craft was drawn", () => {
    const r = runs.get(6)!;
    expect(r.contact!.ownBreaksLate, text(r)).toBe(0);
    expect(r.crash!.ownLargest, text(r)).toBeLessThan(0.5);
  });

  /**
   * A FRAME AFTER A CONTACT WHOSE OUTCOME IS UNSENT (builder 7; the cause of the staging resyncs since vessel
   * contact is real: the hand-off's first section). Contact is the server's alone, and a member that touched
   * another is told whole by its `outcome`. The session's downstream budget lets the thirty-odd outcomes of
   * this break-up out over tens of ticks while the frames go on, so a frame states a member where the contact
   * left it BEFORE the session has been sent the outcome that says so: taken as a pose correction it is
   * beyond the island's bounds, and the island is asked for again. THE LINE IS THE STREAM OF THE COMPACT CONTACT
   * OUTCOME WITH THE WITHHELD POSES (the session layer offers no pose of a member to a session while an outcome
   * of that member is queued and unsent for it, and the host none of a member whose outcome is due): no frame
   * names such a member, and the run asks for no island. IT HOLDS ON THAT STREAM AND IS EXPECTED TO FAIL ON THE
   * STREAM WITH EVERY POSE STATED (`NET_CONTACT=stated`; counted at the replica's door, `watchOutcomeOrder`).
   * The client is not adapted to either: the outcome wait that tried (3efbd328) is taken out (94200e6c).
   */
  /**
   * ONE ASSERTION PER STREAM, EACH ABLE TO FAIL (builder 8; review 1, finding 11: on the stream with every pose
   * stated this case stood under `it.fails`, which any throw satisfies: the unit suite was green BECAUSE the
   * line was missed, and the marker guarded nothing). ON THE COMPACT STREAM the line holds. ON THE STATED-POSE
   * STREAM the line is NOT that stream's, and what is asserted is what the stream does: it states members of
   * which an outcome is unsent (counted) and the island is asked for again, WHILE THE ZERO-REVERSAL LINE HOLDS
   * ALL THE SAME (asserted above for every seed). Should the stated-pose stream stop overtaking its outcomes,
   * this case fails and says so: the line then holds there too, and the case is the compact one.
   * RESTATED BY BUILDER 12: the island asked for again is STATED, no longer held. Under the canonical cut (request
   * netcode-client-9, a4b47578) seed 6's flight on the stated-pose stream still overtakes its outcomes (8 of 91,
   * by up to 25 ticks) and asks for no island: the replica held the members the overtaken frames stated within its
   * bounds there. What makes the stream's known fault is the overtaking, and that stays held.
   *
   * THE LINE IS ABOUT AN OUTCOME THAT IS DUE (contact-docking's 4565507d, the lead's word): a piece of debris that
   * grinds inside its tolerance (a quarter of a metre against what a replica predicts of it) has no outcome due,
   * its poses arrive in the frames while it grinds, and such a pose is ahead of nothing. What is counted is an
   * outcome that exists and arrives after a frame of its own tick or a later one had stated its member
   * (`watchOutcomeOrder`): unchanged by that commit.
   *
   * RESTATED BY BUILDER 16 (request netcode-client-13; the crash law of contact-docking's 9fbf205a, ONE LAW BY THE WHOLE SPEED A
   * PART MEETS). THE STATED-POSE STREAM NO LONGER OVERTAKES THIS SEED'S OUTCOMES, AS THIS CASE SAID IT WOULD FAIL AND SAY: by the
   * law the stack falling back on its pad breaks at once into fewer pieces (40 outcomes heard where there were 91; 16 collisions
   * where there were 44; 2 staging events of 3), and no frame states a member whose outcome is unsent; the replica's agreement
   * holds (its tick-by-tick check of the seed, builder 16's probe: none unexplained). THE LINE HOLDS ON BOTH STREAMS, AND THE CASE
   * IS THE COMPACT ONE ON EACH. The stated stream's known fault is not gone: the seeded line counts it (seeds 0 to 99 on the law:
   * 32 of 2,038 outcomes overtaken, 6 islands asked for in 5 staging runs; `tests/net/client/reversals.test.ts`).
   */
  it(`seed 6 on the ${COMPACT ? 'COMPACT' : 'STATED-POSE'} stream: no frame states a member of which an outcome stamped at or before the frame has not been sent, the island is never asked for again, and nothing is reversed`, () => {
    const r = runs.get(6)!;
    const order = r.outcomeOrder!;
    console.log(`seed 6: ${order.outcomes} outcomes heard, ${order.overtaken} of a member that a frame of the outcome's tick or a later one had stated first (by up to ${order.overtakenByTicks} ticks); ${r.resyncsAsked} resyncs asked: ${r.resyncReasons.join('; ').slice(0, 300)}`);
    expect(order.outcomes).toBeGreaterThan(10);
    expect(order.overtaken, text(r)).toBe(0);
    expect(r.resyncsAsked, text(r)).toBe(0);
    expect(r.reversals, text(r)).toBe(0);
    expect(faultsOf(r), text(r)).toEqual([]);
  });

  /**
   * RESTATED BY BUILDER 8 (review 1, finding 2; the lead's rule: a foreseeable event of the own craft is not flown
   * through). This was "the fallback": no watch arms before a canopy that is staged into the flow, so nothing
   * was drained, and the canopy stood open on screen for a lead and a way after the server had failed it (100
   * to 300 ms; at 300 ms the craft was then put back by up to 1.3 m). The replica now LOOKS AHEAD at the step
   * that opens it (`PredictingReplica.standsBefore`) and the picture stands before it until the server's frame
   * of that tick is heard: the canopy fails as the picture comes to the tick it failed at.
   */
  it('seed 7, a canopy staged into the flow: the picture stands before the step that opens it, and it fails as the picture comes to the tick the server failed it at; nothing moves', () => {
    const r = runs.get(7)!;
    console.log(text(r));
    expect(r.crash, text(r)).not.toBeNull();
    expect(r.crash!.type, text(r)).toBe('chuteFailed');
    expect(Math.abs(r.crash!.heldMs), text(r)).toBeLessThanOrEqual(34);
    expect(r.crash!.jump, text(r)).toBeLessThan(0.5);
    expect(r.contact!.ownBeyond, text(r)).toBe(0);
    expect(r.resynced, text(r)).toBe(0);
  });
});
