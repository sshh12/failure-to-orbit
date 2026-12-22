/**
 * Request core-15 (planet-render round 2, item 4): the rings' shadow in the frame's sun visibility. The lighting's
 * table of a ring's optical depth (its mips average the transmittance) and the CPU twin of the shader's
 * transmittance; and the sphere space of a shaped body in the CPU twins.
 */
import { describe, expect, it } from 'vitest';
import type { BodyDef } from '@/core/contracts/defs';
import type { BodySnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math';
import { bodyToSphere, ringTransmittanceOf } from '@/render/core/frame/math';
import { RING_DEPTH_LEVELS, RING_DEPTH_WIDTH, ringDepthLevels } from '@/render/core/lighting/deferred';

const ringed = (table: number[]): BodyDef =>
  ({
    id: 'ringed',
    radius: 58232e3,
    shape: { equatorialRadius: 60268e3, polarRadius: 54364e3 },
    rings: [{ innerRadius: 74658e3, outerRadius: 136780e3, texture: 's', opticalDepthScale: 1 }],
    render: { rings: { maps: 'm', map: 's', phase: { backwardG: -0.35, forwardG: 0.7, forwardShare: 0.08 }, opticalDepth: table } },
  }) as unknown as BodyDef;
const body = { id: 'ringed', rRoot: { x: 0, y: 0, z: 0 }, qFixedToRoot: quat.identity() } as unknown as BodySnapshot;

describe("the rings' shadow (request core-15)", () => {
  it('the table: resampled to its width, the mips averaging the transmittance (a gap beside an opaque band passes half)', () => {
    const table = new Array<number>(1024).fill(0).map((_, i) => (i % 2 === 0 ? 8 : 0));
    const levels = ringDepthLevels(table);
    expect(levels.length).toBe(RING_DEPTH_LEVELS);
    expect(levels[0]!.length).toBe(RING_DEPTH_WIDTH);
    // Two entries per texel, one opaque and one empty: the texel passes half the light.
    expect(levels[0]![0]).toBeCloseTo(-Math.log(0.5 * (Math.exp(-8) + 1)), 6);
    expect(levels[RING_DEPTH_LEVELS - 1]!.length).toBe(1);
    expect(Math.exp(-levels[RING_DEPTH_LEVELS - 1]![0]!)).toBeCloseTo(0.5 * (Math.exp(-8) + 1), 5);
    // A short table is repeated.
    expect(ringDepthLevels([1, 2])[0]![RING_DEPTH_WIDTH - 1]).toBe(2);
  });

  it('the CPU twin: the sun ray through the plane at the ring, slant optical depth; nothing beyond the annulus or behind the plane', () => {
    const def = ringed([1, 1, 1, 1]);
    // A point under the B ring's radius, the sun 30 degrees over the plane on the far side of it.
    const s = Math.sin(Math.PI / 6);
    const sun = { x: Math.cos(Math.PI / 6), y: 0, z: s };
    const below = { x: 100000e3 - 50000e3 * (sun.x / s), y: 0, z: -50000e3 };
    expect(ringTransmittanceOf(def, body, below, sun)).toBeCloseTo(Math.exp(-1 / s), 9);
    // Above the plane, the sun above: the plane is behind the point.
    expect(ringTransmittanceOf(def, body, { x: 100000e3, y: 0, z: 1000e3 }, sun)).toBe(1);
    // A ray that crosses the plane outside the annulus.
    expect(ringTransmittanceOf(def, body, { x: 200000e3, y: 0, z: -1000e3 }, sun)).toBe(1);
  });

  it('the sphere space of a shaped body (request core-14): the ellipsoid onto the sphere of the radius', () => {
    const def = ringed([0, 0]);
    const eq = bodyToSphere(def, body, { x: 60268e3, y: 0, z: 0 });
    const pole = bodyToSphere(def, body, { x: 0, y: 0, z: 54364e3 });
    expect(eq.x).toBeCloseTo(58232e3, 3);
    expect(pole.z).toBeCloseTo(58232e3, 3);
    const sphere = { ...def, shape: undefined } as BodyDef;
    const v = { x: 1, y: 2, z: 3 };
    expect(bodyToSphere(sphere, body, v)).toBe(v);
  });
});
