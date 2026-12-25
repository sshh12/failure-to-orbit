/**
 * `Island.outcomePending` MEANS WHAT IT SAYS (the lead's order of 2026-12-03, after the universe's F11 found it
 * true for a member that rests on another and is never told): an `outcome` operation of the member is due, not
 * yet reported, and a pose would not do meanwhile. Three states, on a real pair: TOUCHED THIS TICK (true), THE
 * OUTCOME TAKEN (the step that ended on the control tick has reported it: false), AT REST AFTER THE TELL (two
 * craft lying against each other in free fall; a piece lying awake on a vessel held on the ground, told at every
 * control tick; the same piece asleep; and that held vessel: false). `Island.inContact` says which members are
 * followed through a contact meanwhile.
 */
import { holdHere } from '@/sim/support/hold';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { utOfTick } from '@/sim/clock';
import type { AppliedOp } from '@/sim/island';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { approach, FERRY, STATION } from '../docking/scenes';
import { islandAt, loadLibrary, setup, TICK0, type Setup } from './helpers';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

const outcomesOf = (ops: readonly AppliedOp[]): string[] => ops.filter((o) => o.body.op === 'outcome').map((o) => o.vesselId);

describe('Island.outcomePending: an outcome is due and not yet reported', () => {
  it('in free fall: false before the touch, true from the tick of the touch, false when the control tick has reported the outcome, false while the two lie together', () => {
    // A ferry 2 cm from the station's wall, closing at 5 cm/s: it touches in the fourth tenth of a second and comes to rest against it.
    const { island } = approach(s, 0.05, 0.02);
    island.recordOps = true;
    const ids = ['ferry', 'station'];
    let touchedAt = -1;
    let firstOutcomeAt = -1;
    let dueWithoutOutcome = 0;
    let restTicks = 0;
    let pendingAtRest = 0;
    let outcomesAtRest = 0;
    const before = island.counters.pairSubsteps;
    for (let i = 0; i < 20 * 120; i++) {
      const wasPending = ids.map((id) => island.outcomePending(id));
      const report = island.step();
      const told = outcomesOf(report.ops);
      const inPath = island.counters.pairSubsteps > before;
      if (!inPath) {
        // BEFORE THE TOUCH: nothing is due, nobody is followed.
        for (const id of ids) {
          expect(island.outcomePending(id), `tick +${i}, ${id}`).toBe(false);
          expect(island.inContact(id), `tick +${i}, ${id}`).toBe(false);
        }
        continue;
      }
      if (touchedAt < 0) {
        // TOUCHED THIS TICK (the pair took the sub-stepped path): both are due from this very step, unless it ended on a control tick and reported them.
        touchedAt = i;
        for (const id of ids) expect(island.outcomePending(id) || told.includes(id), `the tick of the touch, ${id}`).toBe(true);
      }
      if (told.length > 0) {
        if (firstOutcomeAt < 0) firstOutcomeAt = i;
        // THE OUTCOME TAKEN: an outcome is written at a control tick, for a member that was due, and it is not due after the step that reported it.
        expect(island.tick % 4).toBe(0);
        for (const id of told) expect(island.outcomePending(id), `tick +${i}, ${id} after its outcome`).toBe(false);
      }
      // A member that was due when a step began on the last tick before a control tick is told by that step.
      if (island.tick % 4 === 0) for (let k = 0; k < ids.length; k++) if (wasPending[k] && !told.includes(ids[k]!)) dueWithoutOutcome++;
      // AT REST AFTER THE TELL: from two seconds after the touch the two lie together (still on the sub-stepped path).
      if (i > touchedAt + 240 && island.inContact('ferry') && i < touchedAt + 15 * 120) {
        restTicks++;
        for (const id of ids) if (island.outcomePending(id)) pendingAtRest++;
        outcomesAtRest += told.length;
      }
    }
    expect(touchedAt).toBeGreaterThan(20);
    expect(firstOutcomeAt - touchedAt).toBeLessThan(4);
    expect(dueWithoutOutcome).toBe(0);
    // They lay together for seconds, followed, and in none of those ticks was an outcome due; told once each at most, when
    // the little that presses them had carried a craft stepped alone out of the tolerances (not at 390 control ticks).
    expect(restTicks).toBeGreaterThan(5 * 120);
    expect(pendingAtRest).toBe(0);
    expect(outcomesAtRest).toBeLessThanOrEqual(2);
  });

  it('on the ground: the held vessel is never due; the piece that lands on it is due while it settles and never again once it sleeps and has been told so', () => {
    const stand = (vehicle: string, id: string, fired: number, clearance: number): Vessel => {
      const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: fired, craft: { craftId: id, ownerId: id, joinedTick: TICK0, ids: seededCraftIds() } });
      applyPose(v, landedPose(s.system, 'earth', 5, -52, v, utOfTick(TICK0), 0, clearance));
      computeMassProps(v);
      return v;
    };
    const base = stand(STATION, 'base', 4, 0);
    base.hold = holdHere('fixed');
    base.surface = 'landed';
    const piece = stand(FERRY, 'piece', 6, 12.1 + 0.2);
    piece.hold = null;
    piece.surface = 'none';
    const island = islandAt(s, 'earth');
    island.recordOps = true;
    island.add(base);
    island.add(piece);
    let asleepAt = -1;
    let toldAsleepAt = -1;
    let pendingWhileSettling = 0;
    let toldWhileSettling = 0;
    let lyingTicks = 0;
    let pendingWhileLying = 0;
    let pendingAfter = 0;
    let outcomesAfter = 0;
    const before = island.counters.pairSubsteps;
    let touchedAt = -1;
    for (let i = 0; i < 12 * 120; i++) {
      const report = island.step();
      // THE HELD VESSEL: the pass does not move it, no outcome is ever written of it for contact, and none is due.
      expect(island.outcomePending('base'), `tick +${i}`).toBe(false);
      expect(outcomesOf(report.ops)).not.toContain('base');
      const sleeping = island.member('piece')!.vessel.hold?.kind === 'asleep';
      if (touchedAt < 0 && island.counters.pairSubsteps > before) touchedAt = i;
      if (!sleeping && touchedAt >= 0) {
        if (island.outcomePending('piece')) pendingWhileSettling++;
        if (outcomesOf(report.ops).includes('piece')) toldWhileSettling++;
        // LYING AWAKE ON ITS SUPPORT (from a second after the touch until it sleeps): told at every control tick
        // (a replica alone lets it fall), and NOT pending: its pose is a correction a replica takes meanwhile.
        if (i > touchedAt + 120) {
          lyingTicks++;
          if (island.outcomePending('piece')) pendingWhileLying++;
        }
      }
      if (sleeping && asleepAt < 0) asleepAt = i;
      if (asleepAt >= 0 && toldAsleepAt < 0) {
        for (const o of report.ops) if (o.body.op === 'outcome' && o.vesselId === 'piece' && o.body.outcomes.includes('asleep')) toldAsleepAt = i;
      } else if (toldAsleepAt >= 0) {
        // ASLEEP AND TOLD SO: not due, not told again, though it lies on the other vessel for good.
        if (island.outcomePending('piece')) pendingAfter++;
        outcomesAfter += outcomesOf(report.ops).length;
      }
    }
    // The touch itself was pending (nothing a replica holds of the piece was known), the settling was told at the
    // control ticks, and while it lay there awake no pose was withheld.
    expect(pendingWhileSettling).toBeGreaterThanOrEqual(1);
    expect(toldWhileSettling).toBeGreaterThan(30);
    expect(lyingTicks).toBeGreaterThan(60);
    expect(pendingWhileLying).toBe(0);
    expect(asleepAt).toBeGreaterThan(120);
    expect(toldAsleepAt).toBeGreaterThanOrEqual(asleepAt);
    expect(toldAsleepAt - asleepAt).toBeLessThan(4);
    expect(pendingAfter).toBe(0);
    expect(outcomesAfter).toBe(0);
  });
});
