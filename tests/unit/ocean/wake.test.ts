/** The size of what meets the water, from the definitions of a craft's parts: what its splash, its ring of foam and the quiet water about it are scaled by. */
import { describe, expect, it } from 'vitest';
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { hullRadius, waterlineRadius } from '@/render/ocean/vessels';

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

describe('the hull at the waterline (what scales an impact)', () => {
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
