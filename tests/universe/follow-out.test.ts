/**
 * A SESSION FOLLOWS ITS ISLAND OUT WHEN THE ISLAND HAS ENDED ITS PILOT'S VESSEL (request universe-directory-29;
 * `IslandStream.followOut`).
 *
 * A pilot whose craft is destroyed has no vessel from that step on, so no island is hers. The feed let go of the
 * island in that very pass and handed nothing from its cursor on: not the `destroy` that ended the craft, not
 * what the island reported at the control tick that follows (the outcomes of what is left, the removals). Her
 * replica kept her craft and every member that was left, for good.
 *
 *   destroyed, the island ends    the pilot's craft is destroyed whole by a collision and the island closes:
 *                                 everything the island said to its end reaches her session, every operation
 *                                 once and in the island's order, the `destroy` of her craft among them, the
 *                                 removal of what was left after it; then nothing.
 *   destroyed, the island goes on the same with another pilot aboard the craft that hit hers, whose island
 *                                 lives on: her session is handed the island's operations THROUGH THE CONTROL
 *                                 TICK THAT FOLLOWS (the outcome of the other craft, a pass later), and then
 *                                 lets go; the other pilot's session is handed the island's log as before.
 *   a pilot who has left          one who leaves her craft, which lives, is handed nothing more of its island,
 *                                 as before: only a vessel that is GONE is followed out.
 *
 * (A pilot whose vessel is merged into another by a dock is not gone, her row names the vessel that holds her:
 * that case stands with the docking cases.)
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpMessage, ServerMessage } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { JournalRow } from '@/core/contracts/universe';
import type { AppliedOp } from '@/sim/island';
import type { HostMessages } from '@/universe/messages';
import { CAPSULE, FERRY, type HostRig } from './hostRig';
import { rigWithMessages } from './replica';

interface Flown {
  rg: HostRig;
  feed: HostMessages;
  /** THE ISLAND'S LOG as a session aboard is to be handed it: every operation its advances reported and every member the host took out, in order, as `<tick> <kind> <vessel>`. */
  said: string[];
  /** The operations each session was handed by `take`, in order, in the same words. */
  handed: Map<string, string[]>;
  /** The pass in which the pilot was first found without a vessel, the tick her island stood at then (-1: it was closed), and the control tick that follows. */
  gone: { pass: number; tick: number; controlTick: number } | null;
  /** The passes after that in which her session was handed any operation, and what it was handed in all of them besides: an island, a frame. */
  passesAfter: number[];
  entersAfter: number;
  /** The island was closed by the end, and in which pass (-1: not closed). */
  closed: boolean;
  closedPass: number;
}

const words = (tick: number, kind: string, vesselId: string): string => `${tick} ${kind} ${vesselId}`;

/**
 * `alpha` (ann's) coasts; `beta` (bob's when `watcher`, else nobody's) comes at it at `closing` m/s from 60 m.
 * Every pass: the executor, then `take` for each session. `leaves`: ann leaves her craft before that pass.
 */
async function meet(closing: number, watcher: boolean, passes: number, leaves: number | null = null, asBefore = false): Promise<Flown> {
  // (The rule is an option of the assembler, on by default: `MessagesOptions.followOut`. `asBefore`: a gateway that states `false`.)
  // (PROTOCOL 9's STREAM, stated since the carrier is the default (F20): these cases count the island's operations, and on
  // protocol 10's an input the island took for beta at +3, before anything here happens, is an operation too.)
  const { rg, feed } = await rigWithMessages(undefined, asBefore ? { followOut: false, carryInputs: false } : { carryInputs: false });
  rg.parked('alpha', 'ann', 0, undefined, CAPSULE);
  rg.parked('beta', watcher ? 'bob' : null, 60, undefined, FERRY, -closing);
  const { islandId } = rg.seat('ann', 'alpha');
  if (watcher) rg.seat('bob', 'beta');
  const out: Flown = { rg, feed, said: [], handed: new Map(), gone: null, passesAfter: [], entersAfter: 0, closed: false, closedPass: -1 };
  let current = -1;
  rg.host.taps.push({
    ops: (id: string, ops: readonly AppliedOp[]) => {
      if (id === islandId) for (const op of ops) out.said.push(words(op.tick, op.body.op, op.vesselId));
    },
    journal: (id: string, row: JournalRow) => {
      if (id !== islandId || row.kind !== 'remove') return;
      const island = rg.host.islands.get(id)!.island;
      const vesselId = (row.input as { vesselId: string }).vesselId;
      if (island.member(vesselId)) out.said.push(words(island.tick, 'remove', vesselId));
    },
    islandClosed: (id: string) => {
      if (id !== islandId) return;
      out.closed = true;
      out.closedPass = current;
    },
  });
  const sessions = watcher ? ['ann', 'bob'] : ['ann'];
  const take = (pass: number): void => {
    for (const accountId of sessions) {
      if (!rg.u.pilots.has(accountId)) continue;
      const messages: ServerMessage[] = feed.take(accountId);
      // (The operations; the records of the step schedule, protocol 9, are no operation of the island's report: ./step-schedule.test.ts.)
      const ops = messages.filter((m): m is IslandOpMessage => m.type === 'islandOp' && m.body.op !== 'stepped').map((m) => words(m.tick, m.body.op, m.vesselId));
      let list = out.handed.get(accountId);
      if (!list) out.handed.set(accountId, (list = []));
      list.push(...ops);
      if (accountId !== 'ann' || out.gone === null) continue;
      if (ops.length > 0) out.passesAfter.push(pass);
      // (No island and no frame for a session that is in none.)
      if (messages.some((m) => m.type === 'islandEnter') || feed.key('ann') !== null) out.entersAfter++;
    }
  };
  take(-1);
  for (let pass = 0; pass < passes; pass++) {
    current = pass;
    if (leaves === pass) rg.u.leave('ann');
    rg.time.advance(pass % 3 === 2 ? 34 : 33);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    if (out.gone === null && rg.u.pilots.get('ann')?.vesselId === null) {
      const tick = rg.host.islands.get(islandId)?.island.tick ?? -1;
      out.gone = { pass, tick, controlTick: tick < 0 ? -1 : Math.ceil(tick / CONTROL_TICK_STEPS) * CONTROL_TICK_STEPS };
    }
    take(pass);
  }
  return out;
}

describe('a session follows its island out when the island has ended its pilot\'s vessel (request universe-directory-29)', () => {
  it('the pilot\'s craft is destroyed whole and the island ends: her session is handed everything the island said to its end, once and in its order, the destroy of her craft and the removal of what was left; then nothing', async () => {
    const f = await meet(300, false, 60);
    // The scene: her craft is gone for good, the other is the directory's again, the island is closed.
    expect(f.gone).not.toBeNull();
    expect(f.rg.u.vessels.has('alpha')).toBe(false);
    expect(f.rg.u.vessels.get('beta')?.status).toBe('passive');
    expect(f.closed).toBe(true);
    expect(f.said.some((s) => / destroy alpha$/.test(s))).toBe(true);
    expect(f.said.at(-1)).toMatch(/ remove beta$/);
    // HANDED: the island's log whole, entry for entry.
    expect(f.handed.get('ann')).toEqual(f.said);
    // From the pass in which her vessel was found gone TO THE PASS IN WHICH THE ISLAND ENDED, with no island and no
    // frame; and nothing after it. (Since the first-touch commit, 17933958, the craft that hit hers is the island's
    // vessel from the touch: with hers gone it leaves the island at the next look, and the island ends a pass later
    // than when it stayed a copy. Her session is handed the island's log to its end all the same.)
    expect(f.rg.storage.writes('reservation').some((w) => w.vesselId === 'beta' && w.result === 'committed'), 'beta committed at the touch').toBe(true);
    expect(f.passesAfter[0]).toBe(f.gone!.pass);
    expect(f.closedPass).toBeGreaterThanOrEqual(f.gone!.pass);
    expect(f.passesAfter.every((p) => p <= f.closedPass)).toBe(true);
    expect(f.entersAfter).toBe(0);
    f.rg.host.dispose();
  }, 120_000);

  // RESTATED BY universe F24 (2026-12-15; request universe-directory-53) TO THE LAW OF contact-docking's 06b35ea5 (request
  // contact-docking-23 item C): AN OUTCOME IS TOLD AT THE TICK IT HAPPENS. WHAT THE CASE DEPENDED ON: the one operation of the
  // island that fell on the control tick after her craft's destroy was the OUTCOME OF THE OTHER CRAFT IN THAT STEP ('beta', of
  // the family 06b35ea5 moved) - stamped with the control tick (..016) until 06b35ea5, with the destroy's own tick (..015) from
  // it; nothing else of this flight falls on the control tick. So the case asked for an operation AT the control tick and for
  // two passes of handing (red on 06b35ea5's and fb907dd0's exports); it did NOT come back green by itself on eea6fa04's and
  // 7d197a60's gates - those exports hold c8e418f1, F24's first restatement of it. It now holds the law and what follows from it.
  it('the pilot\'s craft is destroyed and the island goes on with the pilot of the other: AN OUTCOME IS TOLD AT THE TICK IT HAPPENS - the outcome of the step that destroyed her craft is stamped with that step\'s tick, so her session is handed the island\'s log through the control tick that follows in the pass her craft was found gone, and then lets go; the other pilot is handed the log as before', async () => {
    const f = await meet(300, true, 60);
    expect(f.gone).not.toBeNull();
    expect(f.rg.u.vessels.has('alpha')).toBe(false);
    expect(f.rg.u.vessels.get('beta')?.status).toBe('attended');
    expect(f.closed).toBe(false);
    // Her vessel was found gone between two control ticks.
    const { tick, controlTick } = f.gone!;
    expect(controlTick).toBeGreaterThan(tick);
    const through = f.said.filter((s) => Number(s.split(' ')[0]) <= controlTick);
    expect(through).toContain(`${tick} destroy alpha`);
    // THE LAW: the outcome of the step that destroyed her craft is told at that step's tick, not at the control tick after it.
    expect(f.said, 'an outcome is told at the tick it happens').toContain(`${tick} outcome beta`);
    expect(f.said.filter((s) => / outcome beta$/.test(s) && Number(s.split(' ')[0]) > tick && Number(s.split(' ')[0]) <= controlTick), 'and not again at the control tick').toEqual([]);
    // HANDED: the island's log through that control tick, entry for entry, IN THE PASS HER CRAFT WAS FOUND GONE (nothing of this
    // flight waits for the control tick any more); then she is in no island.
    expect(f.handed.get('ann')).toEqual(through);
    expect(f.passesAfter).toEqual([f.gone!.pass]);
    expect(f.entersAfter).toBe(0);
    // The pilot who has a vessel is handed the island's log, whole and in order, as before.
    expect(f.handed.get('bob')).toEqual(f.said);
    f.rg.host.dispose();
  }, 120_000);

  it('a pilot who leaves her craft, which lives, is handed nothing more of its island: only a vessel that is gone is followed out', async () => {
    const f = await meet(0, false, 30, 10);
    // She has no vessel, her craft lives as the directory's, and the island said something after she left (the host took her craft out).
    expect(f.gone).toEqual({ pass: 10, tick: -1, controlTick: -1 });
    expect(f.rg.u.vessels.get('alpha')?.status).toBe('passive');
    expect(f.closed).toBe(true);
    expect(f.said.some((s) => / remove alpha$/.test(s))).toBe(true);
    expect(f.handed.get('ann')).toEqual([]);
    expect(f.passesAfter).toEqual([]);
    f.rg.host.dispose();
  }, 120_000);

  it('the rule is an option of the assembler, on unless a gateway states `followOut: false`: with it off the session of a pilot whose craft is destroyed is handed what it was handed before, nothing from the pass in which the craft is gone', async () => {
    const f = await meet(300, true, 60, null, true);
    expect(f.gone).not.toBeNull();
    expect(f.said.some((s) => / destroy alpha$/.test(s))).toBe(true);
    expect(f.handed.get('ann')).toEqual([]);
    expect(f.handed.get('bob')).toEqual(f.said);
    f.rg.host.dispose();
  }, 120_000);
});
