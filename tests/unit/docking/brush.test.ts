/**
 * WHAT A SHIP STANDS WITHOUT LOSING ANYTHING: ships that fly side by side touch thruster to thruster at a walking pace, and a
 * ship near somebody else's crash is pushed by its explosions.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { vesselDistance } from '@/sim/vessel/collide/vessels';
import { islandAt, loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { craft, lowOrbit } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const SHIPS = [
  { vehicle: 'solstice-kestrel', fired: 4 },
  { vehicle: 'solstice-pelican', fired: 4 },
  { vehicle: 'meridian-egret', fired: 6 },
] as const;

describe('two ships of a kind side by side, turned so that their thruster quads meet first', () => {
  for (const { vehicle, fired } of SHIPS) {
    it(`${vehicle}: at 1.5, 2 and 3 m/s both stay whole`, () => {
      const turned = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 4);
      for (const speed of [1.5, 2, 3]) {
        const orbit = lowOrbit(s.defs, 'earth', 400e3);
        const island = islandAt(s, 'earth');
        const a = craft(s.defs, vehicle, 'a', orbit, v3.zero(), v3.zero(), turned, fired);
        const b = craft(s.defs, vehicle, 'b', orbit, v3.zero(), { x: 0, y: 0, z: -speed }, turned, fired);
        // 5 cm short of touching.
        let lo = 0;
        let hi = 15;
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          b.r.z = a.r.z + mid;
          const d = vesselDistance(a, b, 0.5);
          if (d === null || d.distance > 0) hi = mid;
          else lo = mid;
        }
        b.r.z = a.r.z + hi + 0.05;
        const parts = a.parts.length;
        island.add(a);
        island.add(b);
        const events: SimEvent[] = [];
        for (let i = 0; i < 120; i++) events.push(...island.step().events);
        const said = `${speed} m/s: ${events.map((e) => e.type).join(', ')}`;
        expect(events.some((e) => e.type === 'collision'), said).toBe(true);
        expect(events.filter((e) => e.type === 'jointBroken' || e.type === 'partDestroyed'), said).toEqual([]);
        expect(island.members.map((m) => m.vessel.parts.length), said).toEqual([parts, parts]);
      }
    });
  }
});

describe('a ship 12 m from a crash whose tanks explode', () => {
  for (const { vehicle, fired } of SHIPS) {
    it(`${vehicle}: she is pushed and keeps every part, her thrusters too`, () => {
      const orbit = lowOrbit(s.defs, 'earth', 400e3);
      const island = islandAt(s, 'earth');
      island.add(craft(s.defs, 'solstice-kestrel', 'a', orbit, v3.zero()));
      island.add(craft(s.defs, 'solstice-kestrel', 'b', orbit, { x: 0, y: 0, z: 8 }, { x: 0, y: 0, z: -80 }));
      const near = craft(s.defs, vehicle, 'near', orbit, { x: 12, y: 0, z: 2 }, v3.zero(), quat.identity(), fired);
      const parts = near.parts.length;
      island.add(near);
      let explosions = 0;
      let push = 0;
      let before = v3.clone(near.v);
      for (let i = 0; i < 60 && explosions === 0; i++) {
        before = v3.clone(island.member('near')!.vessel.v);
        explosions += island.step().events.filter((e) => e.type === 'explosion').length;
        push = v3.dist(island.member('near')!.vessel.v, before);
      }
      expect(explosions).toBeGreaterThan(0);
      expect(push).toBeGreaterThan(0.5);
      expect(island.member('near')!.vessel.parts.length).toBe(parts);
    });
  }
});
