/**
 * `Island.outcomePending`: an `outcome` operation of the member is due, not yet reported, and a pose would not do meanwhile. On real
 * pairs: touched this tick (true), the outcome taken (the step that ended on the control tick has reported it: false), at rest after the
 * tell (two craft lying against each other in free fall; a piece awake on another that stands on the ground; the same piece
 * asleep: false), and on one that is held on the ground (never). `Island.inContact` says which members are followed
 * through a contact meanwhile.
 */
import { holdHere } from '@/sim/support/hold';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { utOfTick } from '@/sim/clock';
import type { AppliedOp } from '@/sim/island';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { approach, FERRY, STATION } from '../docking/scenes';
import { box, yardSetup } from '../docking/stacks';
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

  it('on a vessel held on the ground: nothing of the piece that lands on it is due or told, as a page has the same wall, but that it sleeps', () => {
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
    const told: string[] = [];
    let asleepAt = -1;
    for (let i = 0; i < 12 * 120; i++) {
      for (const o of island.step().ops) told.push(`${o.vesselId} ${o.body.op === 'outcome' ? o.body.outcomes.join() : o.body.op}`);
      expect(['base', 'piece'].map((id) => island.outcomePending(id)), `tick +${i}`).toEqual([false, false]);
      if (asleepAt < 0 && piece.hold !== null) asleepAt = i;
    }
    expect(asleepAt).toBeGreaterThan(120);
    expect(told).toEqual(['piece asleep']);
    expect(base.hold?.kind).toBe('fixed');
  });

  it('on one that stands there free: the piece that lands on it is told as it touches, no pose of it is withheld while it lies awake, and nothing is due once it sleeps', () => {
    const yard = yardSetup(defs);
    const land = { ...yard, deps: { ...yard.deps, terrain: s.deps.terrain } };
    const island = islandAt(land, 'earth');
    island.recordOps = true;
    island.add(box(land, 'earth', 'container', 'base', 1.42));
    for (let i = 0; i < 60; i++) island.step();
    const piece = box(land, 'earth', 'container', 'piece', 1.42 + 2.5 + 0.2);
    island.add(piece);
    let touchedAt = -1;
    let asleepAt = -1;
    let toldSettling = 0;
    let dueSettling = 0;
    let pendingLying = 0;
    let pendingAsleep = 0;
    let toldAsleep = 0;
    for (let i = 0; i < 12 * 120; i++) {
      const told = outcomesOf(island.step().ops).includes('piece');
      const due = island.outcomePending('piece');
      if (touchedAt < 0 && piece.contact.anyContact) touchedAt = i;
      if (asleepAt < 0 && piece.hold !== null) asleepAt = i;
      if (touchedAt < 0) {
        expect([told, due], `tick +${i}`).toEqual([false, false]);
      } else if (asleepAt < 0) {
        if (told) toldSettling++;
        if (due) dueSettling++;
        if (i > touchedAt + 60 && due) pendingLying++;
      } else if (i > asleepAt + 4) {
        if (due) pendingAsleep++;
        if (told) toldAsleep++;
      }
    }
    // (Told of the touch at the control tick, or due until it.)
    expect(toldSettling).toBeGreaterThanOrEqual(1);
    expect(dueSettling).toBeLessThan(4);
    expect(asleepAt).toBeGreaterThan(touchedAt + 120);
    expect([pendingLying, pendingAsleep, toldAsleep]).toEqual([0, 0, 0]);
  });
});
