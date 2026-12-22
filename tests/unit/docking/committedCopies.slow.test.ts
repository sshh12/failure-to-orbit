/**
 * REQUEST contact-docking-5: THE WELD RULE TELLS A COMMITTED COPY FROM ONE THAT WAS ADMITTED AND NEVER RESERVED (island
 * codec version 4: a reservation state 'committed'). An admitted copy (`admittedFromHead` set) is a copy of a PASSIVE
 * vessel until the directory commits it (U4): its parts are the directory's row, and a weld that ends it puts them into
 * another vessel of the island, which the directory refuses to follow. So the weld rule (`Island.weldable`, the cost
 * backstop `weldTouching` and the vessel budget's `mergeFragments`) takes a copy only once it is 'committed'.
 *
 * THE SCENE is the shared pile (`pileTheWeldRuleTakes`, tests/unit/docking/wreckScenes.ts): three pieces of one wreck in
 * contact (two pairs from the first step) and a 12 t piece coming at them, under a pair budget of 1 - IN THE FULL TIER
 * (every piece is integrated: they touch). Entered by `Island.add` the panel is welded into the tower at the first
 * control tick. Here its pieces enter as ADMITTED COPIES:
 *  - admitted and never reserved ('none'): NOTHING IS WELDED, in the whole flight;
 *  - reserved and then COMMITTED ('granted', then 'committed'): welded as the pile entered by `Island.add` is, the same
 *    welds at the same ticks (the island's hash at the end is the other's but for the copies' two states);
 *  - 'granted' and not committed: nothing is welded (as before: a reserved member is never welded);
 *  - the tower committed and the panel and the cover not: nothing is welded (both pieces of a weld must be weldable).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createIsland, decodeIsland, type Island, type MergedFragment, type ReservationState } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { input, loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { pileTheWeldRuleTakes, shedPieces, type SharedScene } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

const DIRECTORY = 'directory';

/** The pile's island: the capsule by `Island.add`, piloted; each other member as an admitted copy (when `copies`) told the reservations `told(id)` names, in order, at the start. */
function pile(copies: boolean, told: (vesselId: string) => ReservationState[]): Island {
  const scene: SharedScene = pileTheWeldRuleTakes(s, pieces);
  const island = createIsland({ ...s.deps, rules: scene.rules }, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  let head = 100;
  for (const m of scene.members) {
    if (m.pilot) island.add(m.vessel, { pilot: m.pilot, attended: true });
    else island.add(m.vessel, copies ? { admittedFromHead: head++ } : {});
  }
  for (const m of scene.members) {
    if (m.pilot) continue;
    for (const state of told(m.vessel.id)) expect(island.applyInput(input(island.tick, { kind: 'reservation', vesselId: m.vessel.id, state }, DIRECTORY)).accepted).toBe(true);
  }
  return island;
}

/** Fly `ticks`: the welds with the tick of each, and the island. */
function fly(island: Island, ticks: number): { welds: (MergedFragment & { at: number })[]; island: Island } {
  island.recordOps = true;
  const welds: (MergedFragment & { at: number })[] = [];
  for (let k = 0; k < ticks; k++) for (const w of island.step().merged ?? []) welds.push({ ...w, at: k });
  return { welds, island };
}

const SECONDS = 2;
const TICKS = SECONDS * 120;
const PIECES = ['pile~les', 'pile~fairing#panel0', 'pile~apex-cover', 'striker~capsule-adapter'];

describe('request contact-docking-5: an admitted copy is welded only once the directory has committed it (pair budget 1, the Full tier)', () => {
  it('the pile entered by Island.add (no copies): the panel is welded into the tower at the first control tick (the shared scene, as it is)', () => {
    const f = fly(pile(false, () => []), TICKS);
    expect(f.welds.length).toBeGreaterThanOrEqual(1);
    expect(f.welds[0]).toMatchObject({ vesselId: 'pile~fairing#panel0', intoVesselId: 'pile~les', rule: 'contact' });
  });

  it("ADMITTED AND NEVER RESERVED ('none'): no piece is weldable and NOTHING IS WELDED in the flight, though the step's pairs are over the budget", () => {
    const island = pile(true, () => []);
    const present = island.members.filter((m) => m.admittedFromHead !== null).map((m) => m.vessel.id);
    expect(present.sort()).toEqual([...PIECES].sort());
    for (const id of present) {
      expect(island.member(id)!.reservation).toBe('none');
      expect(island.weldable(id)).toBe(false);
    }
    const f = fly(island, TICKS);
    expect(f.welds).toEqual([]);
    expect(f.island.retiredIds()).toEqual([]);
    expect(f.island.member('pile~fairing#panel0')).not.toBeNull();
  });

  it("RESERVED, THEN COMMITTED ('granted', 'committed'): welded as the pile that entered by Island.add is - the same welds at the same ticks", () => {
    const plain = fly(pile(false, () => []), TICKS);
    const island = pile(true, () => ['granted', 'committed']);
    for (const id of PIECES) {
      expect(island.member(id)!.reservation).toBe('committed');
      expect(island.weldable(id)).toBe(true);
    }
    const f = fly(island, TICKS);
    expect(f.welds).toEqual(plain.welds);
    expect(f.welds[0]).toMatchObject({ vesselId: 'pile~fairing#panel0', intoVesselId: 'pile~les', rule: 'contact', at: plain.welds[0]!.at });
    expect(f.island.retiredIds()).toEqual(plain.island.retiredIds());
    expect(f.island.members.map((m) => m.vessel.id)).toEqual(plain.island.members.map((m) => m.vessel.id));
  });

  it("'granted' and not committed: nothing is welded; the tower committed and the panel and the cover not: nothing is welded (both pieces of a weld must be weldable)", () => {
    expect(fly(pile(true, () => ['granted']), TICKS).welds).toEqual([]);
    const half = pile(true, (id) => (id === 'pile~les' ? ['granted', 'committed'] : []));
    expect(PIECES.map((id) => half.weldable(id))).toEqual([true, false, false, false]);
    expect(fly(half, TICKS).welds).toEqual([]);
  });

  it("a committed copy is 'committed' in the island's bytes (version 4) and in its state copy; released to 'none' it is weldable no more", () => {
    const island = pile(true, () => ['granted', 'committed']);
    const bytes = island.encode();
    // (Version 4 and every later one: 'committed' came with 4.)
    expect(bytes[4]).toBeGreaterThanOrEqual(4);
    const decoded = decodeIsland({ ...s.deps, rules: pileTheWeldRuleTakes(s, pieces).rules }, bytes);
    expect(decoded.member('pile~les')!.reservation).toBe('committed');
    expect(decoded.hash()).toBe(island.hash());
    const state = island.saveState();
    expect(island.applyInput(input(island.tick, { kind: 'reservation', vesselId: 'pile~les', state: 'none' }, DIRECTORY)).accepted).toBe(true);
    expect(island.weldable('pile~les')).toBe(false);
    island.restoreState(state);
    expect(island.member('pile~les')!.reservation).toBe('committed');
    expect(island.weldable('pile~les')).toBe(true);
  });
});
