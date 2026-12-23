/**
 * WHAT A COLLISION DESTROYS IS WHAT IT STRUCK, AND WHAT IT SAYS IT DESTROYED IS GONE (the review of 791e4a8d,
 * findings 1 and 2; `collide` of src/sim/island/breakage.ts, `applyPlan`, `findPartOfLineage`).
 *
 *  1. A PART THE DAMAGE RULE DESTROYS, UNDER A JOINT THE SAME COLLISION BREAKS. A ferry comes at the station's wall
 *     docking port first. Its port (crash tolerance 2.5 m/s) hangs on the apex cover, whose joint breaks at 30 g:
 *     from some 20 m/s the cover is cut off WITH the port. The port was then looked for by its part key - and
 *     the piece is a new craft, so the key named nothing: the port flew on whole in the piece while both players'
 *     `collision` events said it was destroyed. THE HARDER THE CRASH, THE MORE SURVIVED. Held here at 12, 20, 30
 *     and 40 m/s: every part a `collision` event names is on no member after the step, and has its
 *     `partDestroyed` event.
 *  2. A VESSEL IN TWO PAIRS IN ONE TICK. Ferry A strikes the station's core at 30 m/s, ferry B strikes the core
 *     from the other side in the same tick, under the core's tolerance. Each pair's plan was made after the
 *     pair before it had been applied: B's impact, recorded on part 0 of the station's list, was judged on
 *     whatever stood at index 0 once A's plan had destroyed the core - a docking port nothing touched. Held
 *     here in the reviewer's five cases: what the two destroy together of the station is what each destroys
 *     alone; and with the fragment rule out of the way, the parts destroyed in the step are exactly the parts
 *     the step's `collision` events name.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createIsland, type Island, type IslandDeps } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { vesselDistance } from '@/sim/vessel/collide/vessels';
import { findPartOfLineage } from '@/sim/vessel/ids';
import { loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { craft, FERRY, FERRY_NOSE, HULL_RADIUS, lowOrbit, NOSE_TO_MINUS_Z, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

type Collision = Extract<SimEvent, { type: 'collision' }>;
type Destroyed = Extract<SimEvent, { type: 'partDestroyed' }>;

/** A part key `craftId/instanceId` taken apart. */
const named = (key: string): { craftId: string; instanceId: string } => ({ craftId: key.slice(0, key.indexOf('/')), instanceId: key.slice(key.indexOf('/') + 1) });
/** The key names the same part: the same instance id, of that craft or of a craft that left it as a piece. */
const same = (key: string, of: string): boolean => {
  const a = named(key);
  const b = named(of);
  return a.instanceId === b.instanceId && (b.craftId === a.craftId || b.craftId.startsWith(`${a.craftId}.`));
};
/** The members that still hold the part a key named before the step. */
const holders = (island: Island, key: string): string[] => {
  const n = named(key);
  return island.members.filter((m) => findPartOfLineage(m.vessel, n.craftId, n.instanceId) >= 0).map((m) => m.vessel.id);
};

/**
 * The station with a ferry on its +z side (`front`: its closing speed) and one on its -z side (`back`), each
 * coming port first at `along` metres up the station's axis, half a tick's travel short of touching: both touch
 * in the first step.
 */
function scene(deps: IslandDeps, front: number | null, back: number | null, alongFront: number, alongBack: number): { island: Island; station: Vessel } {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = createIsland(deps, { id: 'i-1', tick: TICK0, bodyId: 'earth', mode: 'authoritative' });
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  island.add(station);
  const place = (id: string, sign: 1 | -1, along: number, speed: number): void => {
    const q = sign === 1 ? NOSE_TO_MINUS_Z : quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 });
    const f = craft(s.defs, FERRY, id, orbit, { x: 0, y: along, z: sign * (HULL_RADIUS + FERRY_NOSE) }, { x: 0, y: 0, z: -sign * speed }, q);
    const z0 = f.r.z;
    let lo = -1;
    let hi = 4;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      f.r.z = z0 + sign * mid;
      const d = vesselDistance(station, f, 0.5);
      if (d === null || d.distance > 0) hi = mid;
      else lo = mid;
    }
    f.r.z = z0 + sign * (hi + speed / 240);
    island.add(f);
  };
  if (front !== null) place('ferry-a', 1, alongFront, front);
  if (back !== null) place('ferry-b', -1, alongBack, back);
  return { island, station };
}

interface Step {
  collisions: Collision[];
  destroyed: string[];
  broken: string[];
  /** Parts a `collision` event names that a member still holds after the step, with the member. */
  survived: string[];
  /** Parts a `collision` event names that have no `partDestroyed` event in the step. */
  unsaid: string[];
}

function firstStep(island: Island): Step {
  const events = island.step().events;
  const collisions = events.filter((e): e is Collision => e.type === 'collision');
  const destroyed = events.filter((e): e is Destroyed => e.type === 'partDestroyed').map((e) => e.partId);
  const broken = events.filter((e) => e.type === 'jointBroken').map((e) => (e as Extract<SimEvent, { type: 'jointBroken' }>).partId);
  const keys = [...new Set(collisions.flatMap((c) => c.partsDestroyed))];
  return {
    collisions,
    destroyed,
    broken,
    survived: keys.flatMap((k) => holders(island, k).map((m) => `${k} on ${m}`)),
    unsaid: keys.filter((k) => !destroyed.some((d) => same(k, d))),
  };
}

describe('a part the damage rule destroys is destroyed, in whichever piece the same collision left it', () => {
  for (const speed of [12, 20, 30, 40]) {
    it(`a ferry into the station's wall at ${speed} m/s, docking port first: the port its collision event names is on no member afterwards`, () => {
      const { island } = scene(s.deps, speed, null, 4, 0);
      const r = firstStep(island);
      console.log(`${speed} m/s: collision names [${r.collisions[0]?.partsDestroyed.join(', ')}]; joints broken [${r.broken.join(', ')}]; partDestroyed [${r.destroyed.join(', ')}]; members after: ${island.members.map((m) => `${m.vessel.id}(${m.vessel.parts.length})`).join(' ')}`);
      expect(r.collisions.length).toBe(2);
      // Both parties are told the same, and the port is among it.
      expect(r.collisions[1]!.partsDestroyed).toEqual(r.collisions[0]!.partsDestroyed);
      expect(r.collisions[0]!.partsDestroyed).toContain('ferry-a/sc-port');
      // WHAT THE EVENT SAYS DESTROYED IS DESTROYED.
      expect(r.survived).toEqual([]);
      expect(r.unsaid).toEqual([]);
      // (From 20 m/s the scene is the finding's: the joint above the port breaks in the same collision.)
      if (speed >= 20) expect(r.broken.length).toBeGreaterThan(0);
    });
  }
});

describe('a vessel in two pairs in one tick: each pair destroys what it struck', () => {
  const cases = [
    [30, 5, 4, 0],
    [30, 5, 4, 4],
    [30, 5.9, 2, -2],
    [40, 3, 4, 0],
    [30, 30, 4, 0],
  ] as const;
  const ofStation = (keys: readonly string[]): string[] => [...new Set(keys.filter((k) => named(k).craftId.split('.')[0] === 'station').map((k) => named(k).instanceId))].sort();

  for (const [fa, fb, af, ab] of cases) {
    it(`ferry A at ${fa} m/s (${af} m up the axis) and ferry B at ${fb} m/s (${ab} m) on the other side, in one tick: the port nothing touched stands${fb < 6 ? '; of the station, the two destroy together what each destroys alone' : ''}`, () => {
      const a = firstStep(scene(s.deps, fa, null, af, ab).island);
      const b = firstStep(scene(s.deps, null, fb, af, ab).island);
      const both = scene(s.deps, fa, fb, af, ab);
      const t = firstStep(both.island);
      const alone = new Set([...ofStation(a.destroyed), ...ofStation(b.destroyed)]);
      const extra = ofStation(t.destroyed).filter((k) => !alone.has(k));
      console.log(`A ${fa} / B ${fb} along ${af}/${ab}: A alone [${ofStation(a.destroyed)}], B alone [${ofStation(b.destroyed)}], together [${ofStation(t.destroyed)}]; destroyed together and by neither alone [${extra}]; collisions ${t.collisions.map((c) => `${c.vesselId}x${c.otherVesselId}@${c.relSpeed.toFixed(1)}[${c.partsDestroyed.join(',')}]`).join(' ; ')}`);
      // Both ferries met the station in this step (the scene is the finding's: two pairs of one vessel in one tick).
      expect(new Set(t.collisions.map((c) => [c.vesselId, c.otherVesselId].sort().join(' x '))).size).toBe(2);
      // THE PORT ON THE STATION'S FORWARD END, WHICH NEITHER FERRY TOUCHED (the part at index 0 once the core is gone).
      expect(t.destroyed.some((d) => same('station/sc-fwd-port', d))).toBe(false);
      expect(holders(both.island, 'station/sc-fwd-port').length).toBe(1);
      // B UNDER THE TOLERANCE OF THE CORE IT STRIKES (6 m/s) adds nothing to what A destroys of the station. (With both
      // at 30 m/s the station cannot give way and ferry A goes deeper than it does alone: its capsule's rim reaches
      // the aft port, and A's own event names both - what is held there is the port nothing touched, and the case below.)
      if (fb < 6) expect(extra).toEqual([]);
      expect(t.survived).toEqual([]);
      expect(t.unsaid).toEqual([]);
    });
  }

  it('with the fragment rule out of the way (no piece becomes an effect), the parts destroyed in the step ARE the parts its collision events name: nothing else, nothing less', () => {
    const deps: IslandDeps = { ...s.deps, rules: { ...s.deps.rules, contact: { ...s.deps.rules.contact, maxFragmentsPerCollision: 1000 } } };
    for (const [fa, fb, af, ab] of cases) {
      const t = firstStep(scene(deps, fa, fb, af, ab).island);
      const keys = [...new Set(t.collisions.flatMap((c) => c.partsDestroyed))];
      const unnamed = t.destroyed.filter((d) => !keys.some((k) => same(k, d)));
      expect(unnamed, `A ${fa} / B ${fb}: destroyed and named by no collision event`).toEqual([]);
      expect(t.unsaid, `A ${fa} / B ${fb}`).toEqual([]);
      expect(t.survived, `A ${fa} / B ${fb}`).toEqual([]);
    }
  });
});
