/** Where the lamps of a runway and its taxiway stand, and the colours a pilot sees. */
import { describe, expect, it } from 'vitest';
import type { BodyDef, EarthworkDef } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math';
import { LAMP_FLOATS, lampsOf } from '@/render/terrain/edgeLights';
import { locate, stripPoint, type Strip } from '@/terrain/earthworks';
import { GroundWorks } from '@/terrain/groundWorks';

const R = 6_371_000;
const works: EarthworkDef[] = [
  { kind: 'ribbon', id: 'taxiway', width: 18, surface: 'asphalt', bend: 40, lights: { spacing: 30, colour: [0.05, 0.2, 1], candela: 3 }, points: [[400, 0], [400, 120], [-400, 120], [-400, 0]] },
  { kind: 'area', id: 'runway', east: 0, north: 0, length: 1200, width: 45, headingDeg: 90, surface: 'asphalt', lights: { spacing: 60, colour: [1, 0.9, 0.7], candela: 60, ends: { count: 8, approach: [0.05, 1, 0.2], over: [1, 0.04, 0.02] } } },
];
const body = { id: 'b', radius: R, terrain: { modifiers: [{ kind: 'earthworks', latDeg: 10, lonDeg: 20, works }] } } as unknown as BodyDef;
const strips = new GroundWorks(body, []).strips;
const strip = (id: string): Strip => strips.find((s) => s.def.id === id)!;

interface Lamp {
  along: number;
  across: number;
  height: number;
  facing: Vec3;
  front: number[];
  back: number[];
}
function read(id: string, on: Strip): Lamp[] {
  const row = lampsOf(strip(id), strips, R, () => 25);
  return Array.from({ length: row.count }, (_, i) => {
    const f = Array.from(row.lamps.subarray(i * LAMP_FLOATS, (i + 1) * LAMP_FLOATS));
    const p = v3.add(row.anchor, { x: f[0]!, y: f[1]!, z: f[2]! });
    const d = v3.normalize(p);
    const at = stripPoint();
    locate(on, null, R * v3.dot(d, on.frame.east), R * v3.dot(d, on.frame.north), at);
    return { along: at.along, across: at.across, height: v3.dot(p, d) - R, facing: { x: f[4]!, y: f[5]!, z: f[6]! }, front: f.slice(8, 11), back: f.slice(12, 15) };
  });
}

describe('the lamps of a field', () => {
  it('line both edges of the runway just off the paving, on the ground, at the stated spacing', () => {
    const runway = strip('runway');
    const edge = read('runway', runway).filter((l) => Math.hypot(l.facing.x, l.facing.y, l.facing.z) < 0.5);
    expect(edge).toHaveLength(2 * 21);
    for (const l of edge) {
      expect(Math.abs(l.across) - runway.half).toBeGreaterThan(0.5);
      expect(Math.abs(l.across) - runway.half).toBeLessThan(3);
      expect(l.height).toBeCloseTo(25.35, 1);
    }
  });

  it('show green to a pilot coming in over an end and red to one rolling towards it', () => {
    const runway = strip('runway');
    const ends = read('runway', runway).filter((l) => Math.hypot(l.facing.x, l.facing.y, l.facing.z) > 0.5);
    expect(ends).toHaveLength(16);
    for (const l of ends) {
      const outward = l.along < 600 ? -1 : 1;
      expect(outward * v3.dot(l.facing, runway.frame.east)).toBeGreaterThan(0.99);
      expect(l.front[1]!).toBeGreaterThan(4 * l.front[0]!);
      expect(l.back[0]!).toBeGreaterThan(4 * l.back[1]!);
    }
  });

  it('leave none of the taxiway standing on the runway', () => {
    const runway = strip('runway');
    const lamps = read('taxiway', runway);
    expect(lamps.length).toBeGreaterThan(40);
    for (const l of lamps) expect(Math.abs(l.across)).toBeGreaterThanOrEqual(runway.half - 1e-6);
  });
});
