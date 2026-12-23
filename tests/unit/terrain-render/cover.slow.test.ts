import { describe, expect, it } from 'vitest';
import { buildCoverMesh, COVER_LODS, COVER_SHAPES, COVER_VARIANTS, COVER_VERTEX_FLOATS } from '@/render/terrain/coverMesh';

describe('ground cover meshes', () => {
  it('are finite, indexed in range, with unit normals, and thin out with the level of detail', () => {
    for (const shape of COVER_SHAPES) {
      for (let variant = 0; variant < COVER_VARIANTS; variant++) {
        const counts: number[] = [];
        for (let lod = 0; lod < COVER_LODS; lod++) {
          const m = buildCoverMesh(shape, variant, lod);
          const n = m.vertices.length / COVER_VERTEX_FLOATS;
          expect(Number.isInteger(n)).toBe(true);
          expect(m.indices.length % 3).toBe(0);
          counts.push(m.indices.length / 3);
          for (const i of m.indices) expect(i).toBeLessThan(n);
          for (let v = 0; v < n; v++) {
            const o = v * COVER_VERTEX_FLOATS;
            for (let k = 0; k < COVER_VERTEX_FLOATS; k++) expect(Number.isFinite(m.vertices[o + k]!)).toBe(true);
            expect(Math.hypot(m.vertices[o + 3]!, m.vertices[o + 4]!, m.vertices[o + 5]!)).toBeCloseTo(1, 3);
          }
        }
        // (A grove's finest level is its middle one.)
        expect(counts[0]!).toBeGreaterThanOrEqual(counts[1]!);
        expect(counts[1]!).toBeGreaterThanOrEqual(counts[2]!);
        expect(counts[0]!).toBeGreaterThan(counts[2]!);
        // The far level is what thousands of instances are drawn with.
        expect(counts[2]!).toBeLessThanOrEqual(shape === 'grove' ? 140 : 100);
        // The finest level is drawn for a handful of instances near the eye (a tree's is its whole frame of
        // limbs, branches and twigs with four leaf sprays at every twig end).
        expect(counts[0]!).toBeLessThanOrEqual(shape === 'tree' ? 12000 : 3600);
      }
    }
  });

  it('plants keep their size across levels of detail: unit footprint and height, base on the ground', () => {
    for (const shape of ['tuft', 'bush', 'tree', 'grove'] as const) {
      for (let variant = 0; variant < COVER_VARIANTS; variant++) {
        for (let lod = 0; lod < COVER_LODS; lod++) {
          const m = buildCoverMesh(shape, variant, lod);
          let reach = 0;
          let top = 0;
          let low = Infinity;
          for (let o = 0; o < m.vertices.length; o += COVER_VERTEX_FLOATS) {
            reach = Math.max(reach, Math.hypot(m.vertices[o]!, m.vertices[o + 1]!));
            top = Math.max(top, m.vertices[o + 2]!);
            low = Math.min(low, m.vertices[o + 2]!);
          }
          // The finest level fills the unit cylinder; coarser levels have fewer, larger pieces of the same build.
          if (lod === 0) {
            expect(reach).toBeGreaterThan(0.9);
            expect(top).toBeGreaterThan(0.9);
          }
          expect(reach).toBeLessThan(1.75);
          expect(top).toBeLessThan(1.6);
          expect(low).toBeGreaterThan(-0.35);
        }
      }
    }
  });
});
