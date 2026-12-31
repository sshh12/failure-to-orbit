/**
 * `linkedTo` on a large island (second review, N9): the members that hang together with one of them, found in
 * a grid above 48 members. The answer is the rule's, pair by pair (`pairReach(...).parted`), whatever finds the
 * pairs: seeded clouds of chains, clusters, stragglers and members that cross at kilometres a second are
 * compared with the plain closure of the rule over every pair; and a chain of 1,000 is timed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Prng } from '@/core/math/hash';
import { v3, type Vec3 } from '@/core/math/vec3';
import { pairReach, type Island } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import { timed } from '../../support/speed';
import { islandAt, loadLibrary, orbiter, setup, type Setup } from './helpers';

describe('linkedTo on a large island', () => {
  let s: Setup;
  let mu: number;
  let leo: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    leo = s.system.body('earth').radius + 400_000;
  });

  /** The closure of the rule over every pair: the definition, in the test's own words. */
  const closure = (island: Island, from: string): Set<string> => {
    const claim = s.deps.rules.claim;
    const all = island.members.map((m) => ({ id: m.vessel.id, ...island.stateOf(m.vessel.id)!, radius: structureOf(m.vessel).boundingRadius }));
    const linked = new Set<string>([from]);
    const open = [all.find((x) => x.id === from)!];
    while (open.length > 0) {
      const x = open.pop()!;
      for (const y of all) {
        if (linked.has(y.id) || pairReach(claim, x, y).parted) continue;
        linked.add(y.id);
        open.push(y);
      }
    }
    return linked;
  };

  it('seeded islands of 150 to 400 members: chains, clusters, stragglers and fast crossers; the linked set from any member is the closure of the rule over every pair', () => {
    let sets = 0;
    let partial = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const rng = new Prng(seed);
      const island = islandAt(s, 'earth');
      let n = 0;
      const put = (offset: Vec3, dv: Vec3): void => {
        island.add(orbiter(s.defs, `m${String(n++).padStart(4, '0')}`, 7, mu, leo, offset, dv));
      };
      // Chains with links of 0.5 to 2.6 km (the parting distance is 2 km at rest: some links hold, some do not).
      for (let c = 0; c < 4; c++) {
        const dir = v3.normalize({ x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5 });
        let at = { x: 60_000 * (rng.next() - 0.5), y: 60_000 * (rng.next() - 0.5), z: 60_000 * (rng.next() - 0.5) };
        for (let k = 0; k < 20 + Math.floor(40 * rng.next()); k++) {
          at = v3.addScaled(at, dir, 500 + 2100 * rng.next());
          put(at, { x: 2 * (rng.next() - 0.5), y: 2 * (rng.next() - 0.5), z: 0 });
        }
      }
      // Clusters, and members that close on them at up to 4 km/s (their join distance reaches kilometres).
      for (let c = 0; c < 3; c++) {
        const centre = { x: 80_000 * (rng.next() - 0.5), y: 80_000 * (rng.next() - 0.5), z: 20_000 * (rng.next() - 0.5) };
        for (let k = 0; k < 15 + Math.floor(20 * rng.next()); k++) put(v3.add(centre, { x: 3000 * (rng.next() - 0.5), y: 3000 * (rng.next() - 0.5), z: 3000 * (rng.next() - 0.5) }), v3.zero());
        const away = v3.normalize({ x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5 });
        const speed = 200 + 3800 * rng.next();
        put(v3.addScaled(centre, away, 3000 + 14_000 * rng.next()), v3.scale(away, -speed));
      }
      for (let k = 0; k < 20; k++) put({ x: 200_000 * (rng.next() - 0.5), y: 200_000 * (rng.next() - 0.5), z: 200_000 * (rng.next() - 0.5) }, { x: 50 * (rng.next() - 0.5), y: 0, z: 0 });
      expect(n).toBeGreaterThan(150);
      const ids = island.members.map((m) => m.vessel.id);
      for (let q = 0; q < 12; q++) {
        const from = ids[Math.floor(ids.length * rng.next())]!;
        const want = closure(island, from);
        const got = island.linkedTo(from);
        expect([...got].sort(), `seed ${seed}, from ${from}`).toEqual([...want].sort());
        sets++;
        if (want.size > 1 && want.size < n) partial++;
      }
    }
    expect(sets).toBe(96);
    // Islands that hang together in part: the grid is asked what matters.
    expect(partial).toBeGreaterThan(40);
  }, 120_000);

  /** A train of 1,000 on one circular orbit. */
  const train = () => {
    const island = islandAt(s, 'earth');
    // (400 km of it, the velocity turning with the track: 455 m/s between its two ends.)
    const speed = Math.sqrt(mu / leo);
    for (let k = 0; k < 1000; k++) {
      const vessel = orbiter(s.defs, `c${String(k).padStart(4, '0')}`, 7, mu, leo);
      const a = (400 * k) / leo;
      vessel.r = { x: leo * Math.cos(a), y: leo * Math.sin(a), z: 0 };
      vessel.v = { x: -speed * Math.sin(a), y: speed * Math.cos(a), z: 0 };
      island.add(vessel);
    }
    return island;
  };

  it('1,000 members in a chain 400 m apart are one set', () => {
    expect(train().linkedTo('c0500').size).toBe(1000);
  }, 120_000);

  timed('a chain of 1,000 members is found in a few milliseconds', () => {
    const island = train();
    let best = Infinity;
    for (let k = 0; k < 7; k++) {
      const t0 = process.hrtime.bigint();
      island.linkedTo('c0000');
      best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    console.log(`linkedTo, 1,000 chained members: ${best.toFixed(2)} ms (the best of 7)`);
    // (Every pair of the thousand, as it was, is 500,000 evaluations of the rule: 10 ms and more.)
    expect(best).toBeLessThan(6);
  }, 120_000);
});
