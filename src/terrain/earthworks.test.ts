/** Earthworks over plain ground: where the level, the blend and the surface of a road, a runway and a channel are. */
import { describe, expect, it } from 'vitest';
import type { BodyDef, EarthworkDef } from '../core/contracts/defs';
import { latLonToDir } from '../core/geo/cubeSphere';
import { DEG } from '../core/math/scalar';
import { locate, stripPoint, stripWeight, tangentFrame } from './earthworks';
import { GroundWorks } from './groundWorks';

const R = 6_371_000;
const LAT = 19;
const LON = -155.6;
const frame = tangentFrame(latLonToDir(LAT * DEG, LON * DEG));
const body = (works: EarthworkDef[], radius = R): BodyDef => ({ id: 'b', radius, terrain: { modifiers: [{ kind: 'earthworks', latDeg: LAT, lonDeg: LON, works }] } }) as unknown as BodyDef;

/** The unit direction over (east, north) of the works' origin. */
function dir(e: number, n: number, radius = R): { x: number; y: number; z: number } {
  const u = e / radius;
  const v = n / radius;
  const w = Math.sqrt(1 - u * u - v * v);
  const { origin: o, east, north } = frame;
  return { x: o.x * w + east.x * u + north.x * v, y: o.y * w + east.y * u + north.y * v, z: o.z * w + east.z * u + north.z * v };
}
const ground = (w: GroundWorks, e: number, n: number, natural: number, radius = R): number => {
  const d = dir(e, n, radius);
  return w.aim(d.x, d.y, d.z) ? w.level(natural) : natural;
};
const surface = (w: GroundWorks, e: number, n: number): string | null => {
  const d = dir(e, n);
  return w.surfaceAt(d.x, d.y, d.z);
};

const road: EarthworkDef = {
  kind: 'ribbon',
  id: 'road',
  points: [
    [0, 0, 10],
    [400, 0, 14],
    [400, 500, 30],
    [900, 800, 22],
  ],
  width: 7,
  bend: 60,
  shoulder: { width: 2, surface: 'gravel' },
  surface: 'asphalt',
  blend: 12,
};
const runway: EarthworkDef = { kind: 'area', id: 'runway', east: 2000, north: 100, length: 1800, width: 60, headingDeg: 50, heights: [6, 9], blend: 40, surface: 'concrete' };

describe('earthworks', () => {
  it('a runway has its stated height at each end, a straight grade between, and natural ground beyond its blend', () => {
    const w = new GroundWorks(body([runway]), []);
    const a = 50 * DEG;
    const on = (along: number, right: number): [number, number] => [2000 + along * Math.sin(a) + right * Math.cos(a), 100 + along * Math.cos(a) - right * Math.sin(a)];
    expect(ground(w, ...on(-900, 0), 50)).toBeCloseTo(6, 6);
    expect(ground(w, ...on(899.99, 29.9), 50)).toBeCloseTo(9, 3);
    expect(ground(w, ...on(0, -29.9), 50)).toBeCloseTo(7.5, 6);
    expect(ground(w, ...on(450, 10), -50)).toBeCloseTo(8.25, 6);
    // The blend: half way at half its width, gone at its end.
    expect(ground(w, ...on(0, 50), 50)).toBeCloseTo((7.5 + 50) / 2, 4);
    expect(ground(w, ...on(0, 70.01), 50)).toBe(50);
    expect(ground(w, ...on(945, 0), 50)).toBe(50);
  });

  it('a road is level across, keeps every stated height, and has no step along it, its bends included', () => {
    const w = new GroundWorks(body([road]), []);
    expect(ground(w, 0, 0, 100)).toBeCloseTo(10, 6);
    expect(ground(w, 900, 800, 100)).toBeCloseTo(22, 6);
    const s = w.strips[0]!;
    const at = stripPoint();
    // Along both wheel tracks and both edges, in steps of a quarter metre.
    for (const side of [-3.4, -1, 1, 3.4]) {
      let last: number | null = null;
      let n = 0;
      for (let i = 0; i < s.count; i++) {
        const q = s.segs.subarray(i * 14, i * 14 + 14);
        const L = q[9]! - q[8]!;
        const tx = (q[2]! - q[0]!) / L;
        const ty = (q[3]! - q[1]!) / L;
        for (let d = 0; d < L; d += 0.25) {
          const e = q[0]! + tx * d - ty * side;
          const no = q[1]! + ty * d + tx * side;
          const h = ground(w, e, no, 100);
          if (last !== null) expect(Math.abs(h - last)).toBeLessThan(0.05);
          last = h;
          n++;
        }
      }
      expect(n).toBeGreaterThan(4000);
    }
    expect(locate(s, null, 200, 3.4, at)).toBe(true);
    const left = at.height;
    locate(s, null, 200, -3.4, at);
    expect(at.height).toBeCloseTo(left, 2);
  });

  it('the ground has no step anywhere about a bend: neighbouring points differ by no more than the steepest batter', () => {
    const w = new GroundWorks(body([road]), []);
    for (let e = 340; e < 430; e += 1.7) {
      for (let n = -30; n < 70; n += 1.3) {
        const h = ground(w, e, n, 20);
        expect(Math.abs(ground(w, e + 0.05, n, 20) - h)).toBeLessThan(0.08);
        expect(Math.abs(ground(w, e, n + 0.05, 20) - h)).toBeLessThan(0.08);
      }
    }
  });

  it('the index answers as laying every work in turn does, on a planet and on a small moon', () => {
    const works: EarthworkDef[] = [
      road,
      runway,
      { ...runway, id: 'cross', headingDeg: 140, heights: [4, 12], mode: 'fill' },
      { kind: 'ribbon', id: 'channel', points: [[1500, 600, -15], [2600, -500, -15]], width: 120, bend: 0, blend: 60, surface: 'sea', mode: 'cut' },
    ];
    for (const radius of [R, 9_000]) {
      const w = new GroundWorks(body(works, radius), []);
      const at = stripPoint();
      let touched = 0;
      for (let i = 0; i < 20_000; i++) {
        const e = -100 + ((i * 7919) % 3500);
        const n = -900 + ((i * 104_729) % 2000) + 0.37;
        const natural = 5 + 4 * Math.sin(e / 90) * Math.cos(n / 70);
        const d = dir(e, n, radius);
        let h = natural;
        for (const s of w.strips) {
          const x = radius * (d.x * s.frame.east.x + d.y * s.frame.east.y + d.z * s.frame.east.z);
          const y = radius * (d.x * s.frame.north.x + d.y * s.frame.north.y + d.z * s.frame.north.z);
          if (!locate(s, null, x, y, at)) continue;
          const mixed = h + stripWeight(s, at.out) * (at.height - h);
          h = s.mode === 'cut' ? Math.min(h, mixed) : s.mode === 'fill' ? Math.max(h, mixed) : mixed;
        }
        const got = ground(w, e, n, natural, radius);
        if (got !== natural) touched++;
        expect(Math.abs(got - h)).toBeLessThan(1e-9);
      }
      expect(touched).toBeGreaterThan(1000);
    }
  });

  it('a dredged channel lowers what stands above it and leaves deeper water alone', () => {
    const w = new GroundWorks(body([{ kind: 'ribbon', id: 'c', points: [[0, 0, -15], [500, 0, -15]], width: 100, bend: 0, blend: 45, surface: 'sea', mode: 'cut' }]), []);
    expect(ground(w, 250, 0, -4)).toBe(-15);
    expect(ground(w, 250, 0, -22)).toBe(-22);
    const d = dir(250, 0);
    w.aim(d.x, d.y, d.z);
    expect(w.cover()).toBe(1);
  });

  it('answers the surface of the last work laid: paving, then shoulder, then the ground itself', () => {
    const slab: EarthworkDef = { kind: 'area', id: 'slab', east: 200, north: 0, length: 20, width: 20, headingDeg: 0, surface: 'concrete' };
    const w = new GroundWorks(body([road, slab]), []);
    expect(surface(w, 100, 3)).toBe('asphalt');
    expect(surface(w, 100, 4.5)).toBe('gravel');
    expect(surface(w, 100, 6)).toBe(null);
    expect(surface(w, 200, 0)).toBe('concrete');
    // A surface alone leaves the ground's height as it is.
    expect(ground(w, 200, 9, 77)).toBe(ground(new GroundWorks(body([road]), []), 200, 9, 77));
  });
});
