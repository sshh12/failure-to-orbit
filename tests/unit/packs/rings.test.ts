import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/core/math/vec3';
import { encodeRings, GroundRings, placeAxes, RING_POINTS, ringDirection, ringSpacing, type RingsEntry } from '@/core/packs';

const RADIUS = 6_371_000;
const HALF = 48;
const RINGS = 7;
const unit = (x: number, y: number, z: number): Vec3 => {
  const l = Math.hypot(x, y, z);
  return { x: x / l, y: y / l, z: z / l };
};

/** Hills of 900 m and bumps of 2 m, and a cliff. */
const land = (e: number, n: number): number => 900 * Math.sin(e / 7000) * Math.cos(n / 9000) + 2 * Math.sin(e / 11) + (e > 300 ? 220 : 0) - 40;

function ringsAt(up: Vec3): GroundRings {
  const rings = Array.from({ length: RINGS }, (_, k) => {
    const heights = new Float64Array(RING_POINTS ** 2);
    const classes = new Uint8Array(RING_POINTS ** 2);
    const [cell, half] = [ringSpacing(HALF, k), HALF * 3 ** k];
    for (let i = 0; i < heights.length; i++) {
      const [e, n] = [(i % RING_POINTS) * cell - half, Math.floor(i / RING_POINTS) * cell - half];
      heights[i] = land(e, n);
      classes[i] = e > 20 ? 1 : 0;
    }
    return { heights, classes };
  });
  const entry: RingsEntry = { kind: 'rings', id: 'ground', hash: '', at: 0, bytes: 0, body: 'somewhere', radius: RADIUS, centre: [up.x, up.y, up.z], rings: RINGS, n: 97, half: HALF, classes: ['sand', 'concrete'] };
  return new GroundRings(entry, encodeRings(rings));
}

describe.each([
  ['in the tropics', unit(-0.86, -0.39, 0.32)],
  ['at a pole', unit(0, 0, 1)],
])('the ground of a place pack %s', (_, up) => {
  const ground = ringsAt(up);
  const axes = placeAxes(up);
  const dir = (e: number, n: number): Vec3 => ringDirection(up, axes, RADIUS, e, n);

  it('is at every point of its grids what was measured there, to 3 cm', () => {
    let worst = 0;
    for (let k = 0; k < RINGS; k++) {
      const [cell, half] = [ringSpacing(HALF, k), HALF * 3 ** k];
      for (let i = 0; i < RING_POINTS ** 2; i++) worst = Math.max(worst, Math.abs(ground.heights[k]![i]! - land((i % RING_POINTS) * cell - half, Math.floor(i / RING_POINTS) * cell - half)));
    }
    expect(worst).toBeLessThan(0.03);
  });

  it('holds one up where one stands: 10 cm of the true ground nearby, metres far out, and no ground beyond the last ring', () => {
    for (const [e, n, within] of [[0, 0, 0.03], [13.3, -31.7, 0.1], [47.9, 47.9, 0.1], [-120, 90, 0.3], [2000, 1500, 5], [-20_000, 30_000, 30]] as const) {
      expect(Math.abs(ground.heightAt(dir(e, n))! - land(e, n)), `${e} m east, ${n} m north`).toBeLessThan(within);
    }
    expect(ground.heightAt(dir(36_000, 0))).toBeNull();
    expect(ground.heightAt({ x: -up.x, y: -up.y, z: -up.z })).toBeNull();
  });

  it('has no steps between two of its squares', () => {
    for (let e = -47; e < 47; e += 3.7) {
      const [a, b] = [ground.heightAt(dir(e - 1e-3, 5.21))!, ground.heightAt(dir(e + 1e-3, 5.21))!];
      expect(Math.abs(a - b)).toBeLessThan(5e-3);
    }
  });

  it('knows what one stands on', () => {
    expect(ground.classAt(dir(10, 0))).toBe('sand');
    expect(ground.classAt(dir(30, 0))).toBe('concrete');
    expect(ground.classAt(dir(90_000, 0))).toBeNull();
  });
});
