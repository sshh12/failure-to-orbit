/**
 * The rows of an instance's transform written into a kept array (src/render/core/mesh/instanceRows.ts) are, TO
 * THE BIT, the rows the mesh batch built from mat3.fromQuat (no array an instance).
 */
import { describe, expect, it } from 'vitest';
import { mat3, quat, type Quat, type Vec3 } from '@/core/math';
import { instanceRows } from '@/render/core/mesh/instanceRows';

/** The rows as the batch wrote them before. */
function reference(out: Float64Array, origin: Vec3, q: Quat, sx: number, sy: number, sz: number): void {
  const r = mat3.fromQuat(q);
  out[0] = r[0] * sx;
  out[1] = r[1] * sy;
  out[2] = r[2] * sz;
  out[3] = origin.x;
  out[4] = r[3] * sx;
  out[5] = r[4] * sy;
  out[6] = r[5] * sz;
  out[7] = origin.y;
  out[8] = r[6] * sx;
  out[9] = r[7] * sy;
  out[10] = r[8] * sz;
  out[11] = origin.z;
}

describe('the rows of an instance', () => {
  it('are the same to the bit as the rows from mat3.fromQuat, with one scale and with a scale per axis', () => {
    let s = 987654321;
    const r = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const a = new Float64Array(12);
    const b = new Float64Array(12);
    for (let i = 0; i < 20_000; i++) {
      const q = quat.normalize({ x: r() - 0.5, y: r() - 0.5, z: r() - 0.5, w: r() - 0.5 });
      const origin = { x: (r() - 0.5) * 1e7, y: (r() - 0.5) * 1e7, z: (r() - 0.5) * 1e7 };
      const uniform = r() < 0.5;
      const sx = uniform ? 1 : 0.2 + 3 * r();
      const sy = uniform ? sx : -(0.2 + 3 * r());
      const sz = uniform ? sx : 0.2 + 3 * r();
      instanceRows(a, origin, q, sx, sy, sz);
      reference(b, origin, q, sx, sy, sz);
      for (let k = 0; k < 12; k++) expect(Object.is(a[k], b[k]), `case ${i}, row entry ${k}`).toBe(true);
    }
  });
});
