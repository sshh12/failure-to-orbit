/**
 * Two aircraft held in the wind at every angle, clean and ready to land, with each control over, turning, near the ground and
 * past the speed of sound. `polars.json` is what the prototype gave for them, which was fitted to published flight data, with
 * one change to its input: the fins stall at the same angle to both sides (`clmin` = `clmax`), because a symmetric craft must
 * not be pushed sideways at a high angle. A row is [craft, m/s, alpha, beta, altitude, height, rates, controls, [lift, drag,
 * side, pitch, roll, yaw]].
 */
import { expect, it } from 'vitest';
import { jet, tunnel, utilityPlane } from './craft';
import polars from './polars.json';

type Row = [string, number, number, number, number, number, [number, number, number], Record<string, number>, number[]];

it.each([
  ['jet', tunnel(jet)],
  ['plane', tunnel(utilityPlane())],
])('the %s lifts, drags and turns as the prototype did, within 1 %%, nose first, flat and backwards', (name, craft) => {
  const wrong: string[] = [];
  for (const [who, V, alpha, beta, alt, height, rate, controls, reference] of polars as unknown as Row[]) {
    if (who !== name) continue;
    const c = craft.coefficients({ V, alpha, beta, alt, height, rate, controls });
    [c.lift, c.drag, c.side, c.pitch, c.roll, c.yaw].forEach((x, i) => {
      if (!(Math.abs(x - reference[i]!) <= 0.01 * Math.abs(reference[i]!) + 1e-6)) {
        wrong.push(`${V} m/s, ${alpha}/${beta} deg, ${JSON.stringify(controls)}: number ${i} is ${x}, not ${reference[i]}`);
      }
    });
  }
  expect(wrong).toEqual([]);
});
