/** A craft that lies across the edge of the sea: the end of it over the water is in the water. */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, structureOf, type Vessel } from '@/sim/vessel';
import { controls, earthAir, loadLibrary, makeEnv, run, VEHICLE } from './helpers';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

it('is wet by the points over the water, wherever its middle is', () => {
  // A beach that falls toward +X and meets the sea at x = 0.
  const slope = 0.35;
  const env = makeEnv({ atmosphere: earthAir, terrain: (d) => -slope * 6371000 * d.x, ocean: { density: 1025 }, friction: 0.9 });
  const lying = (x: number): Vessel => {
    const v = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 4 });
    for (const m of v.parts.flatMap((p) => p.modules)) if (m.type === 'parachute') m.state = 'cut';
    // On its side along the slope, its tail toward the sea and the lowest of it a hand over the sand.
    v.q = quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2 - Math.atan(slope));
    const low = Math.min(
      ...structureOf(v).probes.map((p) => {
        const at = quat.rotate(v.q, p);
        return at.y + slope * at.x - p.radius * Math.hypot(1, slope);
      }),
    );
    v.r = v3.add({ x: 0, y: env.radius, z: 0 }, { x, y: -slope * x - low + 0.05, z: 0 });
    run(v, env, 1 / 60, controls());
    return v;
  };
  const across = lying(-1.5);
  expect(across.r.x).toBeLessThan(0);
  expect(across.contact.waterSubmersion).toBeGreaterThan(0);
  expect(lying(-40).contact.waterSubmersion).toBe(0);
});
