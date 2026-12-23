/**
 * Request vfx-17: the plume's flame tells the meter its region - the flame's box as the frame shows it
 * (volumes.ts cylinderRegion, through boxRegion as the entry's sheath tells its own).
 */
import { describe, expect, it } from 'vitest';
import { aheadOfEye, cylinderRegion } from '../../../src/render/vfx/volumes';

/** The eye at the origin looking down -Z (ROOT axes), y up; a 90 degree vertical field, square frame (column-major). */
const VIEW = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const PROJ = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0];
const X = { x: 1, y: 0, z: 0 };
const Y = { x: 0, y: 1, z: 0 };
const Z = { x: 0, y: 0, z: 1 };

describe('the flame\'s region (request vfx-17)', () => {
  it('is the box of the flame as projected: a flame 100 m ahead, 40 m long to the right and 5 m round', () => {
    const r = cylinderRegion({ x: 0, y: 0, z: -100 }, X, Y, Z, 40, 5, VIEW, PROJ)!;
    // x from 0 to 40 m at 95..105 m: 0.5 + 0.5 * x / depth; y +-5 m likewise (y down in the region).
    expect(r.x0).toBeCloseTo(0.5, 2);
    expect(r.x1).toBeCloseTo(0.5 + 0.5 * (40 / 95), 3);
    expect(r.y0).toBeCloseTo(0.5 - 0.5 * (5 / 95), 3);
    expect(r.y1).toBeCloseTo(0.5 + 0.5 * (5 / 95), 3);
  });

  it('is the whole frame when a corner lies behind the eye, and nothing when the flame is out of the frame', () => {
    expect(cylinderRegion({ x: 0, y: 0, z: 10 }, { x: 0, y: 0, z: -1 }, X, Y, 40, 5, VIEW, PROJ)).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
    expect(cylinderRegion({ x: 500, y: 0, z: -100 }, X, Y, Z, 40, 5, VIEW, PROJ)).toBeNull();
  });
});

describe('a flame the eye stands beside', () => {
  const back = { x: 0, y: 0, z: 1 };
  it('counts with the part in front of the eye, however far it reaches behind', () => {
    // The nozzle 8 m ahead, 60 m of flame towards the eye and past it: its middle is behind, its light fills the picture.
    const seen = aheadOfEye({ x: 1, y: 0, z: -8 }, back, 60, VIEW)!;
    expect(seen.from).toBe(0);
    expect(seen.to).toBeGreaterThan(7);
    expect(seen.to).toBeLessThan(8);
  });

  it('counts whole when it is all ahead, and not at all when the eye looks away from it', () => {
    expect(aheadOfEye({ x: 0, y: 0, z: -100 }, back, 60, VIEW)).toEqual({ from: 0, to: 60 });
    expect(aheadOfEye({ x: 0, y: 0, z: 5 }, back, 60, VIEW)).toBeNull();
    const coming = aheadOfEye({ x: 0, y: 0, z: 20 }, { x: 0, y: 0, z: -1 }, 60, VIEW)!;
    expect(coming.from).toBeGreaterThan(20);
    expect(coming.to).toBe(60);
  });
});
