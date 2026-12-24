/**
 * The foam a hull churns at its waterline (OceanVessels' wake): by its speed through the water, not by the time it
 * lies in it. The input that made a white patch metres wide around the capsule after the splashdown, and with it
 * the camera's exposure fall: a hull floating at rest, fully wet, under the test pilot's physics warp (0.07 s of
 * simulation per frame).
 */
import { describe, expect, it } from 'vitest';
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { hullRadius, WAKE_FULL_SPEED, wakeChurn, waterlineRadius } from '@/render/ocean/vessels';

describe('wake churn', () => {
  it('a hull at rest churns nothing, whatever the time step', () => {
    for (const dt of [0, 1 / 60, 0.07, 0.25, 4]) {
      expect(wakeChurn(1, dt, 0)).toBe(0);
      expect(wakeChurn(0.5, dt, 0)).toBe(0);
    }
    // Sixty frames of a capsule lying in the swell at warp x4 (the offending input): no foam builds up.
    let ring = 0;
    for (let i = 0; i < 60; i++) ring = Math.min(1, ring * Math.exp(-0.07 / 25) + wakeChurn(1, 0.07, 0));
    expect(ring).toBe(0);
  });

  it('a drifting capsule leaves a thin ring, a moving hull the whole one', () => {
    // Steady state of the ring's foam (decay 25 s) for a capsule drifting at 0.4 m/s and for a hull at 2 m/s.
    const steady = (speed: number): number => {
      let ring = 0;
      for (let i = 0; i < 6000; i++) ring = Math.min(1, ring * Math.exp(-(1 / 60) / 25) + wakeChurn(1, 1 / 60, speed));
      return ring;
    };
    expect(steady(0.4)).toBeGreaterThan(0.3);
    expect(steady(0.4)).toBeLessThan(0.7);
    expect(steady(0.1)).toBeLessThan(0.05);
    expect(steady(WAKE_FULL_SPEED)).toBe(1);
    expect(wakeChurn(1, 1 / 60, WAKE_FULL_SPEED)).toBeCloseTo(0.01, 6);
    expect(wakeChurn(1, 1 / 60, 50)).toBeCloseTo(0.01, 6);
  });

  it('grows with the speed and the wet share, and is nothing for inputs that are not numbers', () => {
    for (let v = 0.1; v < 2; v += 0.1) expect(wakeChurn(1, 0.02, v + 0.1)).toBeGreaterThan(wakeChurn(1, 0.02, v));
    expect(wakeChurn(0.2, 0.02, 1)).toBeLessThan(wakeChurn(0.5, 0.02, 1));
    expect(wakeChurn(0, 0.02, 1)).toBe(0);
    for (const bad of [Number.NaN, -1, Number.NEGATIVE_INFINITY]) {
      expect(wakeChurn(bad, 0.02, 1)).toBe(0);
      expect(wakeChurn(1, bad, 1)).toBe(0);
      expect(wakeChurn(1, 0.02, bad)).toBe(0);
    }
    expect(wakeChurn(1, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(1);
  });
});

const defs = await loadDefs(fsDefSource());

describe('the hull that meets the water', () => {
  // A part of the library with a sizeable envelope (any capsule or tank will do): the widest one that is no ship.
  const [id, def] = Object.entries(defs.parts).filter(([, p]) => !p.form).sort((a, b) => b[1].bounds.radius - a[1].bounds.radius)[0]!;
  const own = Math.hypot(def.bounds.radius, (def.bounds.yMax - def.bounds.yMin) / 2) + Math.abs((def.bounds.yMin + def.bounds.yMax) / 2);
  const part = (at: [number, number, number]): PartSnapshot => ({ def: id, localPos: { x: at[0], y: at[1], z: at[2] }, localRot: { x: 0, y: 0, z: 0, w: 1 } }) as unknown as PartSnapshot;
  const vessel = (boundingRadius: number, parts: PartSnapshot[]): VesselSnapshot => ({ boundingRadius, parts }) as unknown as VesselSnapshot;

  it('is the sphere of the parts\' envelopes about the origin, as the simulation derives the bounding radius', () => {
    expect(hullRadius(vessel(1e3, [part([0, 0, 0])]), defs.parts)).toBeCloseTo(own, 9);
    // A second part 7 m off to the side: its centre's distance and its own envelope.
    const two = hullRadius(vessel(1e3, [part([0, 0, 0]), part([7, 0, 0])]), defs.parts);
    expect(two).toBeCloseTo(Math.hypot(7, (def.bounds.yMin + def.bounds.yMax) / 2) + Math.hypot(def.bounds.radius, (def.bounds.yMax - def.bounds.yMin) / 2), 9);
  });

  it('a stand-in radius of a session does not make the hull larger than its parts (the FakeSim states 55 m for a capsule)', () => {
    expect(hullRadius(vessel(55, [part([0, 0, 0])]), defs.parts)).toBeCloseTo(Math.min(55, own), 9);
    expect(hullRadius(vessel(55, [part([0, 0, 0])]), defs.parts)).toBeLessThan(55);
  });

  it('never more than the snapshot states, and the snapshot\'s radius where the parts say nothing', () => {
    expect(hullRadius(vessel(0.8, [part([0, 0, 0])]), defs.parts)).toBe(Math.min(0.8, own));
    expect(hullRadius(vessel(2.6, []), defs.parts)).toBe(2.6);
    expect(hullRadius(vessel(2.6, [{ ...part([0, 0, 0]), def: 'no-such-part' }]), defs.parts)).toBe(2.6);
    // (Half a metre at least: every length of the water's answer is a multiple of it.)
    expect(hullRadius(vessel(0.1, []), defs.parts)).toBe(0.5);
  });
});

describe('the hull at the waterline (what scales an impact, round terrain-sea 5)', () => {
  const [id, def] = Object.entries(defs.parts).sort((a, b) => b[1].bounds.radius - a[1].bounds.radius)[0]!;
  const half = (def.bounds.yMax - def.bounds.yMin) / 2;
  const sphere = Math.hypot(def.bounds.radius, half) + Math.abs((def.bounds.yMin + def.bounds.yMax) / 2);
  const part = (at: [number, number, number]): PartSnapshot => ({ def: id, localPos: { x: at[0], y: at[1], z: at[2] }, localRot: { x: 0, y: 0, z: 0, w: 1 } }) as unknown as PartSnapshot;
  /** The vessel's y axis turned `tiltDeg` from the local vertical (ROOT +y) about ROOT x. */
  const vessel = (parts: PartSnapshot[], tiltDeg = 0): VesselSnapshot => {
    const a = (tiltDeg * Math.PI) / 360;
    return { boundingRadius: 1e3, parts, q: { x: Math.sin(a), y: 0, z: 0, w: Math.cos(a) } } as unknown as VesselSnapshot;
  };
  const up = { x: 0, y: 1, z: 0 };

  it('an upright hull on its axis meets the water with its own radius, not the sphere about its origin', () => {
    expect(waterlineRadius(vessel([part([0, 0, 0])]), defs.parts, up)).toBeCloseTo(Math.min(def.bounds.radius, sphere), 9);
    expect(waterlineRadius(vessel([part([0, 0, 0])]), defs.parts, up)).toBeLessThan(hullRadius(vessel([part([0, 0, 0])]), defs.parts));
  });

  it('a hull lying over reaches further sideways (its half-length by how far its axis lies over), never past the sphere', () => {
    const over = waterlineRadius(vessel([part([0, 0, 0])], 30), defs.parts, up);
    expect(over).toBeCloseTo(Math.min(sphere, def.bounds.radius + half * Math.sin(Math.PI / 6) + Math.abs((def.bounds.yMin + def.bounds.yMax) / 2) * Math.sin(Math.PI / 6)), 6);
    expect(waterlineRadius(vessel([part([0, 0, 0])], 90), defs.parts, up)).toBeLessThanOrEqual(hullRadius(vessel([part([0, 0, 0])]), defs.parts) + 1e-9);
  });

  it('a part off to the side counts by its horizontal distance; the stated radius and half a metre bound it as the sphere does', () => {
    expect(waterlineRadius(vessel([part([0, 0, 0]), part([3, 0, 0])]), defs.parts, up)).toBeCloseTo(Math.min(3 + def.bounds.radius, hullRadius(vessel([part([0, 0, 0]), part([3, 0, 0])]), defs.parts)), 9);
    expect(waterlineRadius({ ...vessel([]), boundingRadius: 2.6 } as VesselSnapshot, defs.parts, up)).toBe(2.6);
    expect(waterlineRadius({ ...vessel([]), boundingRadius: 0.1 } as VesselSnapshot, defs.parts, up)).toBe(0.5);
  });
});
