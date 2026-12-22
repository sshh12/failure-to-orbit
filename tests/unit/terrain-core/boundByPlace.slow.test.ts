/**
 * The bound of the stable surface by place (src/terrain/surfaceField.ts), on synthetic fields: the cells' text decodes
 * to the bytes it was made of; the envelope is at least the value of the cell a point lies in, spikes at the edges and
 * corners of the cube included; it is continuous, and its change per metre of ground is within `slopeBound`.
 */
import { describe, expect, it } from 'vitest';
import { faceStToDir, type FaceId } from '../../../src/core/geo/cubeSphere';
import type { Vec3 } from '../../../src/core/math/vec3';
import { decodeFieldCells, encodeFieldCells, fieldCode, fieldUnit, FIELD_TOP_CODE, SurfaceField, type SurfaceFieldRecord } from '../../../src/terrain/surfaceField';

/** mulberry32. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / l, y: v.y / l, z: v.z / l };
};
const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
/** The point `angle` radians along the great circle from `a` towards `b` (both unit, not opposite). */
function along(a: Vec3, b: Vec3, angle: number): Vec3 {
  const n = unit(cross(a, b));
  const t = cross(n, a);
  return { x: Math.cos(angle) * a.x + Math.sin(angle) * t.x, y: Math.cos(angle) * a.y + Math.sin(angle) * t.y, z: Math.cos(angle) * a.z + Math.sin(angle) * t.z };
}

function syntheticRecord(level: number, values: Float32Array, max: number): SurfaceFieldRecord {
  const u = fieldUnit(max);
  return { stableLevel: 2, topLevel: 5, level, unit: u, max, allowance: 0, coarse: [[0, 1, 2], [1, 0, 1], [2, 1, 0]], slope: [0.1, 0.2, 0.3], cells: encodeFieldCells(values, u) };
}

describe('the field by place and its envelope', () => {
  it('the cells are stored as bytes rounded up, runs coded, and decode to what they were made of', () => {
    const rand = generator(7);
    const values = new Float32Array(6 * 16 * 16);
    for (let k = 0; k < values.length; k++) values[k] = k % 97 < 60 ? 0 : k % 5 === 0 ? 300 : rand() * 5000;
    values[11] = 4070;
    const u = fieldUnit(5000);
    expect(u).toBe(16);
    expect(fieldUnit(99)).toBe(1);
    expect(fieldUnit(255)).toBe(2);
    expect(fieldUnit(1e6)).toBe(16);
    const text = encodeFieldCells(values, u);
    const codes = decodeFieldCells(text, values.length);
    for (let k = 0; k < values.length; k++) {
      expect(codes[k]).toBe(fieldCode(values[k]!, u));
      // rounded UP, and the top code beyond 254 counts
      if (codes[k]! < FIELD_TOP_CODE) expect(codes[k]! * u).toBeGreaterThanOrEqual(values[k]!);
      else expect(values[k]!).toBeGreaterThan(254 * u);
    }
    // the runs of zeros cost next to nothing
    expect(text.length).toBeLessThan(values.length);
    expect(() => decodeFieldCells(text, values.length + 1)).toThrow();
    const field = new SurfaceField(syntheticRecord(4, values, 5000));
    // a cell beyond 254 counts is answered by the body's greatest value
    expect(field.cell(0, 11, 0)).toBe(5000);
    expect(field.top).toBe(5000);
  });

  it('the envelope is at least the cell a point lies in, everywhere, with spikes at the edges and the corners of the cube', () => {
    const level = 3;
    const n = 2 ** level;
    const rand = generator(99);
    const values = new Float32Array(6 * n * n);
    for (let k = 0; k < values.length; k++) values[k] = rand() < 0.5 ? 0 : rand() * 900;
    // spikes: a corner cell of every face, and cells in the middle of an edge
    for (let face = 0; face < 6; face++) {
      values[(face * n + 0) * n + 0] = 3000 + face;
      values[(face * n + (n - 1)) * n + 3] = 2500 + face;
      values[(face * n + 4) * n + (n - 1)] = 2000 + face;
    }
    const field = new SurfaceField(syntheticRecord(level, values, 3005));
    let checked = 0;
    for (let face = 0; face < 6; face++) {
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const cell = field.cell(face, x, y);
          expect(cell).toBeGreaterThanOrEqual(values[(face * n + y) * n + x]!);
          for (let b = 0; b <= 8; b++) {
            for (let a = 0; a <= 8; a++) {
              // the closed cell, its edges and corners included (a hair inside, so that the face is this one)
              const s = -1 + (2 * (x + Math.min(Math.max(a / 8, 1e-9), 1 - 1e-9))) / n;
              const t = -1 + (2 * (y + Math.min(Math.max(b / 8, 1e-9), 1 - 1e-9))) / n;
              expect(field.at(faceStToDir(face as FaceId, s, t))).toBeGreaterThanOrEqual(cell - 1e-6);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBe(6 * n * n * 81);
    // a node is the greatest of the cells that touch it, whichever face names it: the three faces of a corner agree
    // (the corner of cell (0, 0) of face 0, where its spike stands: seen from face 0, from face 3 and from face 5)
    const atCorner = field.at({ x: 1, y: -1, z: -1 });
    expect(atCorner).toBeGreaterThanOrEqual(3000);
    expect(Math.abs(field.at({ x: 1 + 1e-9, y: -1, z: -1 }) - atCorner)).toBeLessThan(1e-3);
    expect(Math.abs(field.at({ x: 1, y: -1 - 1e-9, z: -1 }) - atCorner)).toBeLessThan(1e-3);
    expect(Math.abs(field.at({ x: 1, y: -1, z: -1 - 1e-9 }) - atCorner)).toBeLessThan(1e-3);
    // and the middle of an edge: the spike of cell (n - 1, 4) of face 0 stands on the edge it shares with face 2
    const onEdge = faceStToDir(0, 1, -1 + (2 * 4.5) / n);
    const atEdge = field.at(onEdge);
    expect(atEdge).toBeGreaterThanOrEqual(2000);
    expect(Math.abs(field.at({ x: onEdge.x, y: onEdge.y * (1 + 1e-9), z: onEdge.z }) - atEdge)).toBeLessThan(1e-3);
    expect(Math.abs(field.at({ x: onEdge.x * (1 + 1e-9), y: onEdge.y, z: onEdge.z }) - atEdge)).toBeLessThan(1e-3);
  });

  it('the envelope has no step: its change per metre of ground is within slopeBound on tracks across cells, edges and corners', () => {
    const level = 4;
    const n = 2 ** level;
    const rand = generator(1234);
    const values = new Float32Array(6 * n * n);
    for (let k = 0; k < values.length; k++) values[k] = rand() < 0.7 ? rand() * 300 : rand() * 4000;
    const field = new SurfaceField(syntheticRecord(level, values, 4000));
    const radius = 1_000_000;
    const g = field.slopeBound(radius);
    expect(g).toBeGreaterThan(0);
    const starts: Vec3[] = [unit({ x: 1, y: 1, z: 1 }), unit({ x: 1, y: 1, z: 0 }), unit({ x: 1, y: 0.3, z: 1 }), { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }];
    for (let k = 0; k < 12; k++) starts.push(unit({ x: rand() - 0.5, y: rand() - 0.5, z: rand() - 0.5 }));
    let steepest = 0;
    for (const a of starts) {
      const b = unit({ x: rand() - 0.5, y: rand() - 0.5, z: rand() - 0.5 });
      const count = 40_000;
      const d = (2 * Math.PI) / count;
      let last = field.at(a);
      for (let k = 1; k <= count; k++) {
        const v = field.at(along(a, b, k * d));
        const per = Math.abs(v - last) / (radius * d);
        if (per > steepest) steepest = per;
        last = v;
      }
    }
    expect(steepest).toBeLessThanOrEqual(g * (1 + 1e-9));
    // and the bound is no empty one: the tracks come within a factor of it
    expect(steepest).toBeGreaterThan(0.1 * g);
  });
});
