/** Who jumps on a ship under way lands where physics puts them, and nobody feels the change from one floor to another. */
import { describe, expect, it } from 'vitest';
import type { FrameState, Motion, Pose } from '@/core/contracts/frames';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { between, carried, feltPull, freeFlight, fromIsland, pointFromIsland, pointToIsland, stateOfPoses, toIsland, velocityToIsland } from '@/sim/frames/ref';
import { makeOrbit, propagate } from '@/sim/orbit/kepler';
import { sailing } from './scene';

const MU = 3.986004418e14;
const DT = 1 / 30;
const at = (pose: (t: number) => Pose, t: number): FrameState => stateOfPoses(pose(t - 1e-3), pose(t), pose(t + 1e-3), 1e-3);
const pull = (x: Vec3): Vec3 => v3.scale(x, -MU / v3.len(x) ** 3);

/** Steps of a thirtieth of a second in the frame's own axes, as a person is stepped. */
function fly(pose: (t: number) => Pose, p: Vec3, v: Vec3, steps: number, tide = false): { p: Vec3; v: Vec3 } {
  let s = { p, v };
  for (let k = 0; k < steps; k++) {
    const f0 = at(pose, k * DT);
    const f1 = at(pose, (k + 1) * DT);
    s = freeFlight(f0, f1, s.p, s.v, { g0: pull(f0.o), g1: pull(f1.o), ...(tide ? { tide: { mu: MU, centre: v3.zero() } } : {}) }, DT);
  }
  return s;
}

describe('free flight in a frame that moves', () => {
  it('lands a jump on a turning, rolling deck within 1 mm of the conic it flew', () => {
    for (const p of [v3.new(3, 40, 0), v3.new(-20, -120, 4)]) {
      const v = v3.new(1.4, 0.6, 2.7);
      const f = at(sailing, 0);
      const orbit = makeOrbit('planet', MU, pointToIsland(f, p), velocityToIsland(f, p, v), 0);
      const steps = 17;
      const end = fly(sailing, p, v, steps);
      const truth = pointFromIsland(at(sailing, steps * DT), propagate(orbit, steps * DT).r);
      expect(v3.dist(end.p, truth)).toBeLessThan(1e-3);
      // The deck did move away under it: a jump that knew nothing of it lands elsewhere.
      expect(v3.dist(end.p, v3.new(p.x + v.x * steps * DT, p.y + v.y * steps * DT, end.p.z))).toBeGreaterThan(0.02);
    }
  });

  it('keeps what floats in a coasting ship where it was let go, and lets the tide draw what is far out', () => {
    const a = 6.778e6;
    const n = Math.sqrt(MU / a ** 3);
    const coast = (t: number): Pose => ({ p: v3.new(a * Math.cos(n * t), a * Math.sin(n * t), 0), q: quat.fromAxisAngle(v3.new(1, 1, 0), 0.02 * t) });
    const steps = 1800;
    const near = fly(coast, v3.zero(), v3.zero(), steps);
    expect(v3.len(near.p)).toBeLessThan(0.01);
    const far = v3.new(500, 0, 0);
    const f = at(coast, 0);
    const truth = pointFromIsland(at(coast, steps * DT), propagate(makeOrbit('planet', MU, pointToIsland(f, far), velocityToIsland(f, far, v3.zero()), 0), steps * DT).r);
    expect(v3.dist(fly(coast, far, v3.zero(), steps, true).p, truth)).toBeLessThan(0.02);
    expect(v3.dist(fly(coast, far, v3.zero(), steps).p, truth)).toBeGreaterThan(1);
  });

  it('tells who stands on the deck how the turn pulls at them', () => {
    const quay = (): Pose => ({ p: sailing(0).p, q: sailing(0).q });
    const felt = (pose: (t: number) => Pose): Vec3 => {
      const f0 = at(pose, 0);
      const f1 = at(pose, DT);
      return feltPull(f0, f1, v3.zero(), { g0: pull(f0.o), g1: pull(f1.o) }, DT);
    };
    expect(v3.len(felt(quay))).toBeCloseTo(MU / v3.lenSq(sailing(0).p), 3);
    // 15.4 m/s round 700 m: a third of a metre a second squared, to the outside.
    const level = (t: number): Pose => ({ p: v3.new(700 * Math.cos(0.022 * t), 700 * Math.sin(0.022 * t), 6.371e6), q: quat.fromAxisAngle(v3.unitZ(), 0.022 * t) });
    expect(felt(level).x - felt(() => level(0)).x).toBeCloseTo(0.022 ** 2 * 700, 3);
  });
});

describe('the change from one frame to another', () => {
  const deck = at(sailing, 2);
  const lift = carried(deck, { p: v3.new(0, 12, 2), q: quat.fromAxisAngle(v3.unitZ(), 0.4), v: v3.new(0, 0, 0.8), w: v3.new(0, 0, 0.1) });
  const m: Motion = { p: v3.new(1, -2, 0.1), q: quat.fromAxisAngle(v3.new(1, 0, 3), 0.7), v: v3.new(1.4, 0.2, 0), w: v3.new(0.1, 0.2, 0.3) };

  it('moves nothing: place, attitude, speed and turning are the same seen from outside', () => {
    const before = toIsland(deck, m);
    const after = toIsland(lift, between(deck, lift, m));
    expect(v3.dist(before.x, after.x)).toBeLessThan(1e-8);
    expect(v3.dist(before.u, after.u)).toBeLessThan(1e-9);
    expect(v3.dist(before.w, after.w)).toBeLessThan(1e-9);
    expect(quat.angleBetween(before.q, after.q)).toBeLessThan(1e-7);
  });

  it('comes back as it was, by the island and straight', () => {
    for (const back of [between(lift, deck, between(deck, lift, m)), fromIsland(deck, toIsland(deck, m))]) {
      expect(v3.dist(back.p, m.p)).toBeLessThan(1e-8);
      expect(v3.dist(back.v, m.v)).toBeLessThan(1e-9);
      expect(v3.dist(back.w, m.w)).toBeLessThan(1e-9);
    }
  });
});
