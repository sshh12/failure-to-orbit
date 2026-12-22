/**
 * THE SECOND REVIEW'S FINDINGS THAT HAVE NO SUITE OF THEIR OWN (docs/qa/v2/universe-directory.review-2.md, section
 * 2; builder F6). N1 is in carry-replan.test.ts, N2 in rules-u1-u5.test.ts and clearing.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { structureOf } from '@/sim/vessel';
import { rowRadius } from '@/universe/host';
import { circular, rig, ship } from './fixtures';
import { CAPSULE, FERRY, hostRig } from './hostRig';

// N4 (builder F7). `host.rowRadius` was the island's bounding radius about the vessel's ORIGIN plus the distance of
// the centre of mass from the origin: a sphere about the centre of mass that contains the island's sphere, sound
// and about 2.5 times the vessel. It is the vessel's extent about its centre of mass itself: the largest distance
// of a part's bound from it. The reviewer's numbers and its scenario (two ferries at rest 60 m apart, 17 m between
// the island's spheres: `setRate 2x` was refused for a "contact predicted").
describe('review 2, finding N4: the radius of a row is the vessel\'s extent about its centre of mass itself', () => {
  /** The whole stack: no stage gone. */
  const STACK = 0;

  it('the capsule, the ferry and the whole stack: every part\'s bound lies inside the sphere about the centre of mass and the farthest point of a bound is ON it (5.0, 14.7 and 74.0 m); the row held 6.8, 32.9 and 164.7 m: 1.35, 2.24 and 2.23 times as much', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    const seen: number[] = [];
    for (const [id, stages, was] of [['capsule', CAPSULE, 6.8], ['ferry', FERRY, 32.9], ['stack', STACK, 164.7]] as const) {
      const { rec, vessel } = rg.parked(id, 'own', 2000 * seen.length, rg.u.liveTick(), stages);
      // What the row held before (the reviewer's numbers), and what it holds now: the one measure.
      expect(structureOf(vessel).boundingRadius + v3.len(vessel.mp.com)).toBeCloseTo(was, 1);
      expect(rec.radius).toBe(rowRadius(vessel));
      // The farthest point of any part's bound (a cylinder about the part's own axis) from the centre of mass, sampled on both rims.
      let farthest = 0;
      for (const p of vessel.parts) {
        const b = p.def.bounds;
        for (const y of [b.yMin, b.yMax]) {
          for (let k = 0; k < 360; k++) {
            const a = (k / 360) * 2 * Math.PI;
            const point = v3.add(quat.rotate(p.rot, { x: b.radius * Math.cos(a), y, z: b.radius * Math.sin(a) }), p.pos);
            farthest = Math.max(farthest, v3.dist(point, vessel.mp.com));
          }
        }
      }
      expect(rec.radius).toBeGreaterThanOrEqual(farthest);
      expect(rec.radius).toBeLessThan(farthest + 0.001);
      seen.push(rec.radius);
    }
    expect(seen[0]).toBeCloseTo(5.03, 1);
    expect(seen[1]).toBeCloseTo(14.69, 1);
    expect(seen[2]).toBeCloseTo(73.95, 1);
  }, 120_000);

  it('ON REAL ISLANDS, the reviewer\'s scenario: two ferries at rest 60 m apart, both piloted, in one island: no U5 pair is opened between them and `setRate 2x` is allowed (U11: proximity alone never blocks); what refuses is a miss inside Ra + Rb + 10 m, which is 39.4 m for two ferries and was 75.8 m', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    rg.parked('alpha', 'ann', 0, rg.u.liveTick(), FERRY);
    rg.parked('beta', 'bob', 60, rg.u.liveTick(), FERRY);
    const a = rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.run(2);
    const [alpha, beta] = [rg.u.vessel('alpha')!, rg.u.vessel('beta')!];
    expect(beta.islandId).toBe(alpha.islandId);
    const sep = rg.u.separation(alpha, beta, rg.u.liveTick())!;
    expect(sep.distance).toBeGreaterThan(59);
    expect(sep.distance).toBeLessThan(61);
    expect(Math.abs(sep.closingSpeed)).toBeLessThan(0.01);
    // A U5 pair opened within 65.8 m of a ferry; the two extents together are 29.4 m.
    expect([...rg.u.islands.get(alpha.islandId!)!.clearing.keys()]).toEqual([]);
    expect(a.island.clearingPairs).toEqual([]);
    expect(alpha.radius + beta.radius + rg.u.rules.time.encounterMargin).toBeLessThan(40);
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) })).toMatchObject({ ok: true, rate: 2 });
    expect(rg.u.pilots.get('bob')!.clockId).not.toBe('live');
  }, 120_000);

  it('two ferries at rest 34 m apart (the two extents 4.6 m from each other, inside the encounter margin of U11): no U5 pair either, and the departure IS refused for the predicted contact', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    rg.parked('alpha', 'ann', 0, rg.u.liveTick(), FERRY);
    rg.parked('beta', 'bob', 34, rg.u.liveTick(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.run(2);
    const alpha = rg.u.vessel('alpha')!;
    expect([...rg.u.islands.get(alpha.islandId!)!.clearing.keys()]).toEqual([]);
    const answer = rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) });
    expect(answer).toMatchObject({ ok: false });
    expect(answer.reason).toMatch(/Cannot leave: contact with alpha predicted within 30 s/);
  }, 120_000);
});

describe('review 2, finding N3: a pilot\'s last input time and last stamped tick are written with the decision that sets them', () => {
  it('the batch of a seat holds the row: after `attach` and its batch the store has what the pilot has, and a later read of the pilot writes nothing', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    rg.u.connect('ann', 'ANN');
    rg.u.flush();
    rg.wait(50);
    // THE DECISION: Ann takes her seat, 50 s after she connected (nothing else reads her session in this batch).
    expect(rg.u.attach('ann', 'a').ok).toBe(true);
    rg.u.flush();
    const pilot = rg.u.pilots.get('ann')!;
    expect(pilot.lastInputUpMs).toBe(rg.time.upMs());
    expect(pilot.lastStampedTick).toBeGreaterThan(0);
    const stored = (): unknown => rg.storage.read()!.rows.get('input')?.get('ann');
    expect(stored()).toEqual([pilot.lastInputUpMs, pilot.lastStampedTick]);
    // A mere read of the pilot, and a batch: nothing is left to write.
    const batches = rg.storage.batches.length;
    expect(rg.u.pilot('ann')).toBe(pilot);
    rg.u.flush();
    expect(rg.storage.batches.length).toBe(batches);
    expect(stored()).toEqual([pilot.lastInputUpMs, pilot.lastStampedTick]);
  });
});
