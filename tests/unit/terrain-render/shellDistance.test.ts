/**
 * The selection's distance to a tile (quadtree.ts `shellDistanceRaw`) takes ONE arcsine for the nearest of its
 * candidates where it took one per candidate (a camera in motion walks some two thousand
 * nodes a frame). The arcsine and 2 arcsin(c / 2) are increasing, so the answer is the very same number: held to the
 * bit here against the form before (its twin, below) over tiles of every level and points near and far, above and
 * below, inside and outside the footprints.
 */
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/core/math';
import { shellDistanceRaw } from '@/render/terrain/quadtree';
import { tileFrame, type TileFrame } from '@/render/terrain/tileMath';

/** The form before request terrain-render-13, as it was. */
function twin(fr: TileFrame, p: Vec3, rEye: number, r1: number, r2: number): number {
  const m = fr.edgeNormals;
  const c = fr.corners;
  let inside = p.x * fr.cHat.x + p.y * fr.cHat.y + p.z * fr.cHat.z > 0;
  let best = Math.PI;
  for (let i = 0; i < 4; i++) {
    const mi = m[i]!;
    const s = p.x * mi.x + p.y * mi.y + p.z * mi.z;
    if (s >= 0) continue;
    inside = false;
    const A = c[i]!;
    const B = c[(i + 1) & 3]!;
    let qx = p.x - s * mi.x;
    let qy = p.y - s * mi.y;
    let qz = p.z - s * mi.z;
    const ql = Math.sqrt(qx * qx + qy * qy + qz * qz);
    let ang = -1;
    if (ql > 1e-12) {
      qx /= ql;
      qy /= ql;
      qz /= ql;
      const t1 = (A.y * qz - A.z * qy) * mi.x + (A.z * qx - A.x * qz) * mi.y + (A.x * qy - A.y * qx) * mi.z;
      const t2 = (qy * B.z - qz * B.y) * mi.x + (qz * B.x - qx * B.z) * mi.y + (qx * B.y - qy * B.x) * mi.z;
      if (t1 >= 0 && t2 >= 0) ang = Math.asin(Math.min(1, -s));
    }
    if (ang < 0) {
      const ca = Math.sqrt((p.x - A.x) * (p.x - A.x) + (p.y - A.y) * (p.y - A.y) + (p.z - A.z) * (p.z - A.z));
      const cb = Math.sqrt((p.x - B.x) * (p.x - B.x) + (p.y - B.y) * (p.y - B.y) + (p.z - B.z) * (p.z - B.z));
      const ch = Math.min(ca, cb);
      ang = ch >= 2 ? Math.PI : 2 * Math.asin(ch / 2);
    }
    if (ang < best) best = ang;
  }
  if (inside) return Math.max(0, rEye - r2, r1 - rEye);
  const rs = Math.min(r2, Math.max(r1, rEye * Math.cos(best)));
  const sh = Math.sin(best / 2);
  const dr = rEye - rs;
  return Math.sqrt(dr * dr + 4 * rEye * rs * sh * sh);
}

/** Deterministic random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the selection\'s distance to a tile: one arcsine, the same number', () => {
  it('equals the form before to the bit over 200,000 tiles and points', () => {
    const rand = rng(11);
    const R = 6_371_000;
    let differ = 0;
    let insideCases = 0;
    for (let k = 0; k < 200_000; k++) {
      const level = Math.floor(rand() * 21);
      const n = 2 ** level;
      const fr = tileFrame({ face: Math.floor(rand() * 6) as 0 | 1 | 2 | 3 | 4 | 5, level, x: Math.floor(rand() * n), y: Math.floor(rand() * n) });
      // A point near the tile (a few tile sizes off its centre) or anywhere on the sphere.
      const spread = rand() < 0.8 ? (4 * Math.PI) / (2 * n) : Math.PI;
      const d = { x: fr.cHat.x + spread * (rand() - 0.5), y: fr.cHat.y + spread * (rand() - 0.5), z: fr.cHat.z + spread * (rand() - 0.5) };
      const l = Math.hypot(d.x, d.y, d.z);
      const p = { x: d.x / l, y: d.y / l, z: d.z / l };
      const rEye = R + (rand() - 0.3) * 2e4 * (rand() < 0.1 ? 100 : 1);
      const r1 = R - 500 + rand() * 300;
      const r2 = r1 + rand() * 4000;
      const a = shellDistanceRaw(fr, p, rEye, r1, r2);
      const b = twin(fr, p, rEye, r1, r2);
      if (!Object.is(a, b)) differ++;
      if (a === Math.max(0, rEye - r2, r1 - rEye)) insideCases++;
    }
    expect(differ).toBe(0);
    // (Both kinds of case were met: points over a footprint and points beside it.)
    expect(insideCases).toBeGreaterThan(1000);
    expect(insideCases).toBeLessThan(199_000);
  });
});
