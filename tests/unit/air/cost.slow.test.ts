/** Every craft in the air asks for this 120 times a second, and its pilot's law some ten times more at each of its 30 looks. */
import { expect } from 'vitest';
import { AIR_OUT, airframeForces, type AirMotion } from '@/sim/air/airframe';
import { buildAirframe } from '@/sim/air/build';
import { timed } from '../../support/speed';
import { jet, setControls, standardAir, still, utilityPlane } from './craft';

timed.each([
  ['jet', jet, { flap: 0.5, lef: 1, pitch: 0.1, roll: 0.1, yaw: 0.1, gear: 1 }],
  ['utility plane', utilityPlane(), { flap: 0.5, pitch: 0.1, roll: 0.1, yaw: 0.1 }],
])('the air on the %s takes less than 2 us, flying, landing and stalled', (_, craft, controls) => {
  const frame = buildAirframe(craft.parts)!;
  const values = setControls(frame, controls);
  const slip = Float64Array.of(10);
  const out = new Float64Array(AIR_OUT);
  const motions: AirMotion[] = [
    { vy: 100, vz: -8, height: 500 },
    { vy: 70, vz: -9, height: 4 },
    { vy: 40, vz: -30, height: 500 },
  ].map((m) => ({ ...still, ...standardAir(1000), wx: 0.01, wy: 0.02, wz: 0.01, ...m }));
  // The best of many short runs is the cost; the rest is what else the machine was doing.
  const best = Math.min(
    ...Array.from({ length: 60 }, () => {
      const t = performance.now();
      for (let i = 0; i < 6000; i++) airframeForces(frame, motions[i % 3]!, values, slip, out);
      return (performance.now() - t) / 6;
    }),
  );
  expect(best).toBeLessThan(2);
});
