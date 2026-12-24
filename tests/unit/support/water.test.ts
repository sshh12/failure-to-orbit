/** A ship lies afloat at a pier although land is beside her, and the pier keeps the swell off. */
import { describe, expect, it } from 'vitest';
import type { FrameSource } from '@/core/contracts/frames';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { calmsOf, newSeaSample, oceanSwellHeight, seaHeight, seaSample, type SwellComponent } from '@/core/geo/oceanSwell';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { newFathom, seaOf, waterUnder } from '@/sim/support/water';
import { StepSupport, type Ground } from '@/sim/support/world';
import { LEAN, newHit, query } from './scene';

const R = 6_371_000;
const MU = 3.986004418e14;
const SPIN = 7.292e-5;
const swell: SwellComponent[] = [
  { dir: [0.176164367263, -0.574250460737, -0.799501422169], wavelength: 200, amplitude: 0.35, phase: 0.7 },
  { dir: [0.390797901856, -0.735738649651, -0.553141608736], wavelength: 120, amplitude: 0.2, phase: 2 },
];
const berth = latLonToDir(18.9 * DEG, -155.7 * DEG);
const calms = calmsOf([{}, { calms: [{ latDeg: 18.9, lonDeg: -155.7, inner: 700, outer: 1200, factor: 0.1 }] }]);
const sea = seaOf({ density: 1025, seaLevel: 0, swell }, MU, R, calms);
const east = v3.normalize(v3.cross(v3.unitZ(), berth));
const north = v3.cross(berth, east);
/** A place so many metres from the berth. */
const place = (e: number, n = 0): Vec3 => v3.normalize(v3.addScaled(v3.addScaled(berth, east, e / R), north, n / R));
const eastOf = (d: Vec3): number => v3.dot(d, east) * R;
/** The quay's edge runs north and south through the berth: land 2 m high to its east, a basin 14 m deep to its west. */
const bottom = (d: Vec3): number => (eastOf(d) > 0 ? 2 : -14);

describe('water under a point', () => {
  it('is there on the one side of the quay and not on the other, a metre apart', () => {
    const ask = (e: number): number => waterUnder(sea, bottom, newFathom(), place(e), R, 0, 1000);
    expect(ask(0.5)).toBe(-Infinity);
    expect(ask(-0.5)).toBeCloseTo(sea.height(place(-0.5), 1000), 9);
    expect(Math.abs(ask(-0.5))).toBeLessThan(0.06);
  });

  it('asks for the bottom once in four ticks, and at once where the hull has moved on', () => {
    let asked = 0;
    const count = (d: Vec3): number => (asked++, bottom(d));
    const at = newFathom();
    for (let tick = 0; tick < 40; tick++) waterUnder(sea, count, at, place(-20 - tick / 100), R, tick, tick / 120);
    expect(asked).toBe(10);
    expect(waterUnder(sea, count, at, place(3), R, 39, 39 / 120)).toBe(-Infinity);
    expect(asked).toBe(11);
  });
});

describe('the swell behind a pier', () => {
  const g = MU / R ** 2;
  it('is a tenth at the berth, whole outside, and grows between without a step', () => {
    const share = (e: number): number => seaHeight(swell, calms, g, R, place(-e), 50) / oceanSwellHeight(swell, g, R, place(-e), 50);
    expect(share(0)).toBeCloseTo(0.1, 9);
    expect(share(690)).toBeCloseTo(0.1, 9);
    expect(share(1210)).toBeCloseTo(1, 9);
    for (let e = 600; e < 1300; e += 5) {
      expect(share(e + 5)).toBeGreaterThanOrEqual(share(e) - 1e-9);
      expect(share(e + 5) - share(e)).toBeLessThan(0.02);
    }
  });

  it('leans and rises as its height says', () => {
    const s = newSeaSample();
    const height = (d: Vec3, t: number): number => seaHeight(swell, calms, g, R, d, t);
    for (const e of [100, 850, 1000, 1150, 5000]) {
      seaSample(swell, calms, g, R, place(-e, 40), 77, s);
      expect(s.height).toBeCloseTo(height(place(-e, 40), 77), 9);
      expect(v3.dot(s.slope, east)).toBeCloseTo((height(place(-e + 0.5, 40), 77) - height(place(-e - 0.5, 40), 77)), 5);
      expect(v3.dot(s.slope, north)).toBeCloseTo((height(place(-e, 40.5), 77) - height(place(-e, 39.5), 77)), 5);
      expect(s.rise).toBeCloseTo((height(place(-e, 40), 77.01) - height(place(-e, 40), 76.99)) / 0.02, 4);
    }
  });
});

describe('what a hull and a wheel find at the quay', () => {
  const ground: Ground = { frame: { kind: 'body', body: 'planet' }, radius: R, top: 4000, height: bottom, normal: (d) => d, surface: (d) => (eastOf(d) > 0 ? 3 : 0), sea };
  const spin = (t: number) => quat.mul(LEAN, quat.fromAxisAngle(v3.unitZ(), SPIN * t));
  const frames: FrameSource = { at: (ref, sub) => (ref.kind === 'body' ? { o: v3.zero(), r: spin(sub / 480), v: v3.zero(), w: v3.new(0, 0, SPIN) } : null) };
  const world = new StepSupport(frames, 1000);
  world.begin(1000, ground);
  const hit = newHit();
  const ask = (e: number, over: number, probe: 'hull' | 'wheel', sub = 0): boolean => {
    const d = place(e);
    return world.cast(query({ probe, from: quat.rotate(spin(sub / 480), v3.scale(d, R + over)), dir: quat.rotate(spin(sub / 480), v3.neg(d)), reach: 20, sub }), hit);
  };

  it('the hull floats on the swell, the wheel stands on what is under it', () => {
    expect(ask(-30, 1, 'hull')).toBe(true);
    expect(hit).toMatchObject({ surface: -1, wet: true, carrier: -1 });
    expect(hit.gap).toBeCloseTo(1 - sea.height(place(-30), 1000), 6);
    expect(ask(-30, 1, 'wheel')).toBe(true);
    expect(hit).toMatchObject({ surface: 0, wet: true });
    expect(hit.gap).toBeCloseTo(15, 6);
    for (const probe of ['hull', 'wheel'] as const) {
      expect(ask(30, 2.5, probe)).toBe(true);
      expect(hit).toMatchObject({ surface: 3, wet: false, frame: { kind: 'body', body: 'planet' } });
      expect(hit.gap).toBeCloseTo(0.5, 6);
    }
  });

  it('both go with the planet, and the water rises as well', () => {
    ask(30, 2.5, 'wheel', 3);
    const carried = v3.len(v3.cross(v3.new(0, 0, SPIN), v3.scale(place(30), R)));
    expect(v3.len(hit.v)).toBeCloseTo(carried, 3);
    ask(-3000, 1, 'hull', 0);
    const up = quat.rotate(spin(0), place(-3000));
    expect(v3.dot(hit.v, up)).toBeCloseTo((sea.height(place(-3000), 1000.01) - sea.height(place(-3000), 999.99)) / 0.02, 4);
  });

  it('nobody in orbit asks for a height', () => {
    let asked = 0;
    const high = new StepSupport(frames, 1000);
    high.begin(1000, { ...ground, height: (d) => (asked++, bottom(d)) });
    const d = place(0);
    expect(high.cast(query({ from: quat.rotate(LEAN, v3.scale(d, R + 400_000)), dir: quat.rotate(LEAN, v3.neg(d)), reach: 50 }), hit)).toBe(false);
    expect(asked).toBe(0);
  });
});
