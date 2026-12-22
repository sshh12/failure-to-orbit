/**
 * THE PAIR PASS'S OWN WORK IS COUNTED (request contact-docking-18; builder 24). The universe bounds an island's work a tick by
 * the counts the island reports (`Island.counters`; src/universe/host.ts `workOf`), fitted to what a step costs; the four it had
 * (free vessel steps, probe sub-steps, pair sub-steps, pairs in the contact regime) do not name what a PILE'S step spends its
 * time on - the pass's distance queries between members that stand within each other's reach, in the contact regime or not.
 * `PairWorkCounters` names it: the pairs of members the pass swept and advanced over the tick, THE PAIRS OF PART PIECES the
 * step's distance queries took within reach of each other (the unit a pile's step grows in: hand-off 29.2 has the measure and
 * the fit), and the contact points the solver took.
 *
 * WHAT IS HELD HERE: the counts are DETERMINISTIC - a function of the island's states and the code alone: the same flight
 * counts the same, and an island decoded from its bytes at a tick and stepped on counts, from that tick, what the island that
 * was not decoded counts (the pass keeps nothing between ticks); they are NOT STATE (the bytes and the hash do not hold them);
 * and they name the pile: a member of the review's lattice costs tens of piece tests a step where a ferry docking costs a few.
 * (The costs themselves are measured by tools/sim/pileCost.ts `PILE_SCENES=work`, never asserted.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type Island, type PairWorkCounters } from '@/sim/island';
import { islandAt, loadLibrary, PILOT, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';
import { debrisOf, shedPieces } from './wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const KEYS: readonly (keyof PairWorkCounters)[] = ['pairSweeps', 'pairAdvances', 'pieceTests', 'pieceMeasures', 'contactPoints'];
const NONE: PairWorkCounters = { pairSweeps: 0, pairAdvances: 0, pieceTests: 0, pieceMeasures: 0, contactPoints: 0 };
const combine = (a: PairWorkCounters, b: PairWorkCounters, sign: 1 | -1): PairWorkCounters => {
  const out = { ...NONE };
  for (const k of KEYS) out[k] = a[k] + sign * b[k];
  return out;
};
const workOf = (island: Island): PairWorkCounters => combine(NONE, island.counters, 1);
const minus = (a: PairWorkCounters, b: PairWorkCounters): PairWorkCounters => combine(a, b, -1);

/** The review's lattice (the universe's F20 scene, `pile of N craft`): `count` light pieces 8 m apart, each launched as a craft, with a drift and a spin. */
function lattice(count: number): Island {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const light = shedPieces(s).filter((p) => p.mp.mass <= 5000);
  const rng = new Prng(2026);
  for (let k = 0; k < count; k++) {
    const at = { x: 8 * (k % 10), y: 60 + 8 * (Math.floor(k / 10) % 10), z: 8 * Math.floor(k / 100) };
    const dv = { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) };
    const spin = { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) };
    const v = debrisOf(light[k % light.length]!, `ship${k}`, v3.zero(), dv, spin);
    v.r = v3.add(orbit.r, at);
    v.v = v3.add(orbit.v, dv);
    v.crafts[0]!.parent = null;
    v.crafts[0]!.craftId = `ship${k}`;
    island.add(v);
  }
  return island;
}

/** One ferry closing on a station's port (the universe's `docking 1 at one station`), flown to its dock. */
function docking(): Island {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const st = craft(s.defs, STATION, 'station', orbit, v3.zero());
  island.add(st);
  const f = craft(s.defs, FERRY, 'ferry-0', orbit, { x: 0, y: 0, z: 60 });
  const sp = arm(st, 'sc-c-port-1');
  const fp = arm(f, 'sc-port');
  meet(st, sp, f, fp, middle(sp, fp));
  island.add(f, { pilot: PILOT, attended: true });
  return island;
}

describe("the pair pass's own work, counted", () => {
  it('is deterministic and no state: a flight counts what it counts again, and an island decoded at a tick counts from there what the live one counts', () => {
    const fly = (decodeAt: number | null): { work: PairWorkCounters; hash: string } => {
      let island = lattice(20);
      let work: PairWorkCounters = { ...NONE };
      for (let k = 0; k < 120; k++) {
        if (k === decodeAt) {
          // (The bytes do not hold the counts: the decoded island begins at nought and counts on.)
          island = decodeIsland(s.deps, island.encode());
          for (const key of KEYS) expect(island.counters[key], key).toBe(0);
        }
        const before = workOf(island);
        island.step();
        work = combine(work, minus(workOf(island), before), 1);
      }
      return { work, hash: island.hash() };
    };
    const a = fly(null);
    const b = fly(null);
    const c = fly(57);
    expect(b).toEqual(a);
    expect(c.work).toEqual(a.work);
    expect(c.hash).toBe(a.hash);
    // A pile works: pieces within each other's reach were tested, pairs were advanced and solved.
    expect(a.work.pieceTests).toBeGreaterThan(0);
    expect(a.work.pairAdvances).toBeGreaterThan(0);
    expect(a.work.contactPoints).toBeGreaterThan(0);
  }, 120_000);

  it("names the pile: a member of the review's lattice is tested against tens of pieces a step, a ferry docking at a station a few", () => {
    const perMemberStep = (island: Island, steps: number, until: (r: { events: readonly SimEvent[] }) => boolean = () => false): number => {
      const w0 = workOf(island);
      let n = 0;
      let memberSteps = 0;
      for (; n < steps; n++) {
        const r = island.step();
        memberSteps += island.members.length;
        if (until(r)) break;
      }
      return (workOf(island).pieceTests - w0.pieceTests) / Math.max(1, memberSteps);
    };
    const pile = perMemberStep(lattice(30), 240);
    const dock = perMemberStep(docking(), 12 * 120, (r) => r.events.some((e) => e.type === 'docked'));
    expect(pile).toBeGreaterThan(5 * dock);
    console.log(`piece tests a member a step: the review's lattice of 30 ${pile.toFixed(1)}, a ferry docking at a station ${dock.toFixed(2)}`);
  }, 120_000);
});
