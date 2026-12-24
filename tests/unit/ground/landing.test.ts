/** What comes down on its wheels, or on its side, stays on the ground: no landing is too hard for the numbers. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math';
import { gripOf, newGrip, newPull, rollTread } from '@/sim/ground/tyre';
import { Car, EARTH_G, H, MOON_G, SURFACES, TYRES, VEHICLES } from './car';

const all = Object.entries(VEHICLES);
const cross = <A, B, C, D>(as: A[], bs: B[], cs: C[], ds: D[]): [A, B, C, D][] => as.flatMap((a) => bs.flatMap((b) => cs.flatMap((c) => ds.map((d): [A, B, C, D] => [a, b, c, d]))));

describe('a hard landing', () => {
  it.each(all)('%s dropped from 3 m rises less than half as high again, keeps its wheels out of its body and comes to rest upright', (_name, v) => {
    let down = false;
    let high = 0;
    let travel = 0;
    const c = new Car(v, { ground: SURFACES[v.g < 5 ? 'regolith' : 'concrete']!, drop: 3, body: true }).run(25, {}, (car) => {
      if (car.load > 0) down = true;
      else if (down) high = Math.max(high, car.height - v.comHeight);
      travel = Math.max(travel, ...car.s.travel);
    });
    expect(high).toBeLessThan(1.5);
    expect(travel).toBeLessThan(1.1 * v.strut.stroke);
    expect(v3.len(c.v)).toBeLessThan(0.03);
    expect(c.lean).toBeLessThan(5);
  });

  it.each(['light', 'heavy', 'truck', 'rover', 'cabin'] as const)('%s bounces less after a bump for dampers that hold back harder when the spring lets go', (name) => {
    const v = VEHICLES[name];
    const bounce = (rebound: number): number => {
      let down = false;
      let high = 0;
      new Car({ ...v, strut: { ...v.strut, rebound } }, { ground: SURFACES[v.g < 5 ? 'regolith' : 'concrete']!, drop: 0.3 }).run(5, {}, (c) => {
        down ||= c.load > 0 && c.v.z > 0;
        if (down) high = Math.max(high, c.height - v.comHeight);
      });
      return high;
    };
    expect(bounce(v.strut.rebound)).toBeLessThan(0.8 * bounce(v.strut.compress));
  });

  it.each(['light', 'heavy', 'truck', 'tractor'] as const)('%s comes down on soil without being shaken fore and aft, on the Moon and where it weighs as much as at home', (name) => {
    for (const [g, id, drop, speed] of cross([MOON_G, EARTH_G], ['regolith', 'packed-regolith'], [1, 2, 3], [0, 8])) {
      const v = { ...VEHICLES[name], g };
      const c = new Car(v, { ground: SURFACES[id]!, drop });
      c.v = { x: 0, y: speed, z: 0 };
      let was = speed;
      let last = 0;
      let turns = 0;
      let most = 0;
      c.run(3, {}, () => {
        const kick = c.v.y - was;
        if (Math.abs(kick) > 0.02 && kick * last < 0) turns++;
        last = kick;
        was = c.v.y;
        for (const f of c.forces) most = Math.max(most, Math.hypot(f.force.x, f.force.y) / Math.max(f.load, v.tyre.load));
      });
      expect(turns).toBe(0);
      // The soil's push and the tread's together: each at most about what the wheel carries.
      expect(most).toBeLessThan(1.7);
    }
  });

  it('loaded over its measure, up to a hundred times, a tyre brakes with the grip left to it, on soil with the wave ahead of it, and with no more', () => {
    for (const tyre of Object.values(TYRES)) {
      for (const ground of [SURFACES['concrete']!, SURFACES['regolith']!, SURFACES['packed-regolith']!]) {
        for (const over of [1, 3, 10, 30, 100]) {
          const s = { travel: [0], travelRate: [0], spin: [0], ux: [0], uy: [0] };
          const pull = newPull();
          const load = over * tyre.load;
          const ask = { load, squash: Math.min(tyre.radius, load / tyre.stiffness), ahead: 20, side: 0, drive: 0, brake: 1e9, limit: false, mass: load / EARTH_G };
          for (let i = 0; i < 480; i++) rollTread(tyre, ground, false, s, 0, ask, H, pull);
          expect(-pull.ahead / load).toBeGreaterThan(0.2);
          expect(-pull.ahead / load).toBeLessThan(ground.soft ? 1.7 : ground.dry);
          expect(pull.rut).toBeLessThanOrEqual(tyre.radius);
          expect(Number.isFinite(pull.ahead + s.ux[0]! + s.spin[0]!)).toBe(true);
        }
      }
    }
  });

  it.each(['aero-290', 'aero-168', 'bush-300', 'bush-220'])('%s touching down at 70 m/s drags until it turns with the ground, within half a second, and never pushes', (id) => {
    const tyre = TYRES[id]!;
    const s = { travel: [0], travelRate: [0], spin: [0], ux: [0], uy: [0] };
    const pull = newPull();
    const most = gripOf(tyre, SURFACES['concrete']!, false, tyre.load, tyre.load / tyre.stiffness, newGrip()).most;
    for (let i = 0; i < 240; i++) {
      rollTread(tyre, SURFACES['concrete']!, false, s, 0, { load: tyre.load, squash: tyre.load / tyre.stiffness, ahead: 70, side: 0, drive: 0, brake: 0, limit: true, mass: tyre.load / EARTH_G }, H, pull);
      expect(pull.ahead).toBeLessThan(0);
      expect(-pull.ahead).toBeLessThan(1.06 * most);
    }
    expect((s.spin[0]! * tyre.radius) / 70).toBeGreaterThan(1);
    expect(-pull.ahead / tyre.load).toBeLessThan(0.02);
  });
});

describe('a vehicle that rolls over at speed', () => {
  it.each(all)('%s is not thrown higher than it came from, on hard ground or on soil, and comes to lie still', (_name, v) => {
    for (const id of ['concrete', 'regolith']) {
      const c = new Car(v, { ground: SURFACES[id]!, drop: 1, body: true });
      // As fast on the Moon as makes the same fall of it.
      const pace = Math.sqrt(v.g / EARTH_G);
      c.v = { x: 9 * pace, y: 9 * pace, z: 0 };
      c.w = { x: 0.5 * pace, y: 2.5 * pace, z: pace };
      let lean = 0;
      let down = false;
      let high = 0;
      c.run(20, {}, () => {
        lean = Math.max(lean, c.lean);
        down ||= c.load > 0;
        if (down) high = Math.max(high, c.height);
      });
      expect(lean).toBeGreaterThan(80);
      // It fell a metre; turning over an edge of its body lifts it a little more.
      expect(high).toBeLessThan(v.comHeight + 1.25);
      expect(v3.len(c.v)).toBeLessThan(0.05);
    }
  });
});
