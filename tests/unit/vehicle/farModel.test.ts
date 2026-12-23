/** The far level of a whole craft (src/render/vehicle/farModel.ts), on shapes whose outline and colours are known. */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import type { ModelData } from '@/core/contracts/render';
import { FAR_MATERIALS, FAR_TRIANGLES, buildFarModel, type FarItem } from '@/render/vehicle/farModel';
import { MAP_MEANS, MATERIAL_IDS, coarseTextureFile, isMatId, materialDef, meanMaterialDef, type MatId } from '@/render/vehicle/materials';

/** A tube of radius `r` from y0 to y1 with `sides` sides and `rings` rings, capped at both ends. */
function tube(r: number, y0: number, y1: number, material: MatId, sides = 48, rings = 30, soot = 255): FarItem {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const put = (x: number, y: number, z: number, nx: number, ny: number, nz: number): number => {
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    return positions.length / 3 - 1;
  };
  for (let j = 0; j <= rings; j++)
    for (let i = 0; i < sides; i++) {
      const a = (2 * Math.PI * i) / sides;
      put(r * Math.sin(a), y0 + ((y1 - y0) * j) / rings, r * Math.cos(a), Math.sin(a), 0, Math.cos(a));
    }
  for (let j = 0; j < rings; j++)
    for (let i = 0; i < sides; i++) {
      const [a, b] = [j * sides + i, j * sides + ((i + 1) % sides)];
      indices.push(a, b, b + sides, a, b + sides, a + sides);
    }
  for (const [y, n] of [[y0, -1], [y1, 1]] as const) {
    const c = put(0, y, 0, 0, n, 0);
    const rim = Array.from({ length: sides }, (_, i) => put(r * Math.sin((2 * Math.PI * i) / sides), y, r * Math.cos((2 * Math.PI * i) / sides), 0, n, 0));
    for (let i = 0; i < sides; i++) indices.push(c, ...(n > 0 ? [rim[i]!, rim[(i + 1) % sides]!] : [rim[(i + 1) % sides]!, rim[i]!]));
  }
  const masks = new Uint8Array((positions.length / 3) * 4).map((_, i) => [0, 255, soot, 0][i % 4]!);
  return {
    mesh: { positions: Float32Array.from(positions), normals: Float32Array.from(normals), masks, indices: Uint32Array.from(indices), groups: [{ material: 0, start: 0, count: indices.length }], materialIds: [material] },
    rows: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]),
    soot: 0,
    frost: 0,
    tint: null,
  };
}

const trianglesOf = (m: ModelData): number => m.lods[0]!.indices.length / 3;
/** Material names with the heights they are drawn at. */
function heights(m: ModelData): Map<string, [number, number]> {
  const { positions, indices, groups } = m.lods[0]!;
  const out = new Map<string, [number, number]>();
  for (const g of groups) {
    const ys = [...indices.slice(g.start, g.start + g.count)].map((v) => positions[v * 3 + 1]!);
    out.set(m.materials[g.material]!.name, [Math.min(...ys), Math.max(...ys)]);
  }
  return out;
}

describe('the far model of a craft', () => {
  const stack = [tube(2, 0, 30, 'skin-white'), tube(1.98, 30, 44, 'foam-orange'), tube(2, 44, 50, 'paint-black')];

  it('keeps the budget, the length, the width and the colours where they were', () => {
    expect(stack.reduce((n, s) => n + s.mesh.indices.length / 3, 0)).toBeGreaterThan(8000);
    const far = buildFarModel(stack)!;
    expect(trianglesOf(far)).toBeLessThanOrEqual(FAR_TRIANGLES);
    expect(trianglesOf(far)).toBeGreaterThan(FAR_TRIANGLES / 3);
    const p = far.lods[0]!.positions;
    let widest = 0;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      widest = Math.max(widest, Math.hypot(p[i]!, p[i + 2]!));
      low = Math.min(low, p[i + 1]!);
      high = Math.max(high, p[i + 1]!);
    }
    expect(Math.abs(widest - 2)).toBeLessThan(0.3);
    expect(Math.abs(low)).toBeLessThan(0.5);
    expect(Math.abs(high - 50)).toBeLessThan(0.5);
    const at = heights(far);
    for (const [name, [a, b]] of [['skin-white', [0, 30]], ['foam-orange', [30, 44]], ['paint-black', [44, 50]]] as const) {
      const [y0, y1] = at.get(`${name}.mean`)!;
      expect(Math.abs(y0 - a), name).toBeLessThan(2.5);
      expect(Math.abs(y1 - b), name).toBeLessThan(2.5);
    }
  });

  it('every face looks outward: its winding and its normals agree with the hull', () => {
    const { positions: p, normals: n, indices } = buildFarModel(stack)!.lods[0]!;
    let area = 0;
    let wrong = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i]! * 3, indices[i + 1]! * 3, indices[i + 2]! * 3];
      const e = [0, 1, 2].map((k) => [p[b + k]! - p[a + k]!, p[c + k]! - p[a + k]!]) as [number, number][];
      const g = [e[1]![0] * e[2]![1] - e[2]![0] * e[1]![1], e[2]![0] * e[0]![1] - e[0]![0] * e[2]![1], e[0]![0] * e[1]![1] - e[1]![0] * e[0]![1]];
      const size = Math.hypot(...g);
      area += size;
      if (g[0]! * n[a]! + g[1]! * n[a + 1]! + g[2]! * n[a + 2]! <= 0) wrong += size;
    }
    expect(wrong / area).toBeLessThan(0.01);
  });

  it('what is inside the hull takes nothing of the budget and no material', () => {
    const far = buildFarModel([...stack, tube(1.2, 5, 25, 'steel-bare')])!;
    expect(far.materials.map((m) => m.name)).not.toContain('steel-bare.mean');
  });

  it('names a few materials however many the craft has, holds a part\'s soot in its vertices, and is the same model for the same craft', () => {
    const ids = MATERIAL_IDS.filter((id) => !id.startsWith('decal') && materialDef(id).shading === 'standard').slice(0, 20);
    const many = ids.map((id, i) => ({ ...tube(2, i * 3, i * 3 + 3, id, 24, 3), soot: i === 0 ? 1 : 0 }));
    const far = buildFarModel(many)!;
    expect(far.materials.length).toBeLessThanOrEqual(FAR_MATERIALS);
    const { positions, masks } = far.lods[0]!;
    const soot = (from: number, to: number): number[] => [...masks!].filter((_, i) => i % 4 === 2 && positions[((i - 2) / 4) * 3 + 1]! >= from && positions[((i - 2) / 4) * 3 + 1]! <= to);
    expect(Math.min(...soot(-1, 1))).toBeGreaterThan(200);
    expect(Math.max(...soot(12, 60))).toBe(0);
    expect(buildFarModel(many)).toEqual(far);
  });

  it('a livery of one craft of a docked pair colours its paint alone', () => {
    const far = buildFarModel([{ ...tube(2, 0, 20, 'paint-white'), tint: [0.2, 0.4, 1, 1] }, tube(2, 20, 40, 'paint-white')])!;
    const colours = far.materials.map((m) => m.baseColor);
    const plain = meanMaterialDef('paint-white').baseColor;
    expect(colours).toContainEqual(plain);
    expect(colours).toContainEqual([plain[0] * 0.2, plain[1] * 0.4, plain[2]]);
  });

  it('a craft of nothing has none', () => {
    expect(buildFarModel([])).toBeNull();
  });

  it('a material without its maps has the mean of the maps as they are on disk', () => {
    const assets = path.resolve(__dirname, '..', '..', '..', 'public', 'assets');
    const linear = Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
    for (const [name, mean] of Object.entries(MAP_MEANS)) {
      const png = PNG.sync.read(fs.readFileSync(path.join(assets, coarseTextureFile(`vehicle/${name}.png`))));
      const n = png.width * png.height;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let i = 0; i < n; i++) sum += name.endsWith('_orm') ? png.data[i * 4 + c]! / 255 : linear[png.data[i * 4 + c]!]!;
        expect(Math.abs(sum / n - mean[c]!), `${name}[${c}]`).toBeLessThan(0.02);
      }
    }
    for (const id of MATERIAL_IDS) if (isMatId(id) && !id.startsWith('decal')) expect(meanMaterialDef(id).textures).toBeUndefined();
  });
});
