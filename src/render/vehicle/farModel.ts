/**
 * The far level of a whole craft: one model of at most FAR_TRIANGLES triangles in the vessel's frame, made from
 * the craft's own posed parts, drawn when the craft is some forty pixels across.
 *
 *  - Only what can be seen is kept: the coarsest LODs of the parts are rasterised from fourteen directions and a
 *    triangle no direction sees (a tank's dome in its skirt) takes no share of the budget.
 *  - The rest is simplified by vertex clustering: the corners in a cell become the point nearest to their
 *    planes (the least squares of a quadric), so a cylinder keeps its radius and a cone its tip.
 *  - A material's map becomes its mean, and the materials seen least become the nearest of FAR_MATERIALS others.
 *    Markings are left out: at this size they are under a pixel.
 *  - Soot and frost are written into the vertices with the levels the parts had: `farKey` changes with them.
 */
import type { MeshData, ModelData, PbrMaterialDef } from '@/core/contracts/render';
import type { Vec3Tuple } from '@/core/math';
import { isLaid } from '../shared/paint';
import { decalMatKind, meanMaterialDef, type MatId } from './materials';

export const FAR_TRIANGLES = 500;
/** Materials of a far model: one draw each for all the craft of a design. */
export const FAR_MATERIALS = 8;

/** rgb (linear) and strength of a livery (`MeshInstance.tint`). */
export type Tint = readonly [r: number, g: number, b: number, strength: number];

/** One posed model of the craft. */
export interface FarItem {
  mesh: Pick<MeshData, 'positions' | 'normals' | 'masks' | 'indices' | 'groups'> & { materialIds: MatId[] };
  /** Model -> vessel frame, 3x4 row by row (scale included). */
  rows: Float64Array;
  soot: number;
  frost: number;
  /** A livery of its own, where the craft of a vessel do not share one. */
  tint: Tint | null;
}

/** Side of the square the craft is rasterised into, px, for what can be seen. */
const SIGHT_PIXELS = 160;
const SIGHT_DIRECTIONS: readonly Vec3Tuple[] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 1], [1, 1, -1], [1, -1, 1], [1, -1, -1], [-1, 1, 1], [-1, 1, -1], [-1, -1, 1], [-1, -1, -1],
];

/** The craft as one list of triangles in the vessel's frame. */
interface Soup {
  count: number;
  /** Nine numbers a triangle: its corners; and their normals. */
  p: Float64Array;
  n: Float64Array;
  /** Twelve numbers a triangle: wear, occlusion, soot, frost of each corner, 0..1. */
  mask: Float32Array;
  material: Uint16Array;
  materials: PbrMaterialDef[];
}

function soupOf(items: readonly FarItem[]): Soup {
  let max = 0;
  for (const it of items) max += it.mesh.indices.length / 3;
  const s: Soup = { count: 0, p: new Float64Array(max * 9), n: new Float64Array(max * 9), mask: new Float32Array(max * 12), material: new Uint16Array(max), materials: [] };
  const known = new Map<string, number>();
  for (const it of items) {
    const { positions, normals, masks, indices, groups, materialIds } = it.mesh;
    const m = it.rows;
    for (const g of groups) {
      const id = materialIds[g.material]!;
      if (decalMatKind(id) || isLaid(id)) continue;
      const key = `${id}|${it.tint?.join() ?? ''}`;
      let mat = known.get(key);
      if (mat === undefined) {
        known.set(key, (mat = s.materials.length));
        s.materials.push(tinted(meanMaterialDef(id), it.tint));
      }
      for (let i = g.start; i < g.start + g.count; i += 3) {
        const t = s.count++;
        s.material[t] = mat;
        for (let c = 0; c < 3; c++) {
          const v = indices[i + c]!;
          const o = t * 9 + c * 3;
          const x = positions[v * 3]!;
          const y = positions[v * 3 + 1]!;
          const z = positions[v * 3 + 2]!;
          const nx = normals[v * 3]!;
          const ny = normals[v * 3 + 1]!;
          const nz = normals[v * 3 + 2]!;
          for (let k = 0; k < 3; k++) {
            s.p[o + k] = m[k * 4]! * x + m[k * 4 + 1]! * y + m[k * 4 + 2]! * z + m[k * 4 + 3]!;
            s.n[o + k] = m[k * 4]! * nx + m[k * 4 + 1]! * ny + m[k * 4 + 2]! * nz;
          }
          const w = t * 12 + c * 4;
          s.mask[w] = masks ? masks[v * 4]! / 255 : 0;
          s.mask[w + 1] = masks ? masks[v * 4 + 1]! / 255 : 1;
          s.mask[w + 2] = (masks ? masks[v * 4 + 2]! / 255 : 1) * it.soot;
          s.mask[w + 3] = (masks ? masks[v * 4 + 3]! / 255 : 1) * it.frost;
        }
      }
    }
  }
  return s;
}

function tinted(def: PbrMaterialDef, tint: Tint | null): PbrMaterialDef {
  if (!tint || def.shading !== 'standard') return def;
  const k = tint[3] * (1 - def.metallic);
  return { ...def, baseColor: def.baseColor.map((c, i) => c * (1 - k + k * tint[i]!)) as Vec3Tuple };
}

/** How many pixels of the fourteen pictures each triangle is seen in. */
function sight(s: Soup, centre: Vec3Tuple, radius: number): Uint32Array {
  const seen = new Uint32Array(s.count);
  const N = SIGHT_PIXELS;
  const scale = N / (2 * radius);
  const depth = new Float64Array(N * N);
  const nearest = new Int32Array(N * N);
  for (const d of SIGHT_DIRECTIONS) {
    const l = Math.hypot(...d);
    const [wx, wy, wz] = [d[0] / l, d[1] / l, d[2] / l];
    const h = Math.abs(wy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let [ux, uy, uz] = [h[1]! * wz - h[2]! * wy, h[2]! * wx - h[0]! * wz, h[0]! * wy - h[1]! * wx];
    const ul = Math.hypot(ux, uy, uz);
    [ux, uy, uz] = [ux / ul, uy / ul, uz / ul];
    const [vx, vy, vz] = [wy * uz - wz * uy, wz * ux - wx * uz, wx * uy - wy * ux];
    depth.fill(-Infinity);
    nearest.fill(-1);
    const q = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let t = 0; t < s.count; t++) {
      for (let c = 0; c < 3; c++) {
        const x = s.p[t * 9 + c * 3]! - centre[0];
        const y = s.p[t * 9 + c * 3 + 1]! - centre[1];
        const z = s.p[t * 9 + c * 3 + 2]! - centre[2];
        q[c * 3] = (ux * x + uy * y + uz * z) * scale + N / 2;
        q[c * 3 + 1] = (vx * x + vy * y + vz * z) * scale + N / 2;
        q[c * 3 + 2] = wx * x + wy * y + wz * z;
      }
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = q as [number, number, number, number, number, number, number, number, number];
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      // (Faces are single-sided: one seen from behind is not seen.)
      if (area <= 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
      const x1 = Math.min(N - 1, Math.floor(Math.max(ax, bx, cx)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
      const y1 = Math.min(N - 1, Math.floor(Math.max(ay, by, cy)));
      let any = false;
      const put = (px: number, py: number, z: number): void => {
        any = true;
        const i = py * N + px;
        if (z > depth[i]!) {
          depth[i] = z;
          nearest[i] = t;
        }
      };
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const x = px + 0.5;
          const y = py + 0.5;
          const wa = (bx - x) * (cy - y) - (by - y) * (cx - x);
          const wb = (cx - x) * (ay - y) - (cy - y) * (ax - x);
          const wc = area - wa - wb;
          if (wa >= 0 && wb >= 0 && wc >= 0) put(px, py, (wa * az + wb * bz + wc * cz) / area);
        }
      }
      // A sliver between the pixels' centres stands where its middle is.
      if (!any) put(Math.max(0, Math.min(N - 1, Math.floor((ax + bx + cx) / 3))), Math.max(0, Math.min(N - 1, Math.floor((ay + by + cy) / 3))), (az + bz + cz) / 3);
    }
    for (let i = 0; i < nearest.length; i++) if (nearest[i]! >= 0) seen[nearest[i]!]!++;
  }
  return seen;
}

/** The FAR_MATERIALS seen most, and for every material the kept one it is drawn with. */
function fewMaterials(s: Soup, seen: Uint32Array): { kept: PbrMaterialDef[]; to: Uint16Array } {
  const area = new Float64Array(s.materials.length);
  for (let t = 0; t < s.count; t++) area[s.material[t]!]! += seen[t]!;
  const order = [...area.keys()].filter((i) => area[i]! > 0).sort((a, b) => area[b]! - area[a]! || a - b).slice(0, FAR_MATERIALS);
  const kept = order.map((i) => s.materials[i]!);
  const apart = (a: PbrMaterialDef, b: PbrMaterialDef): number =>
    (a.shading === b.shading ? 0 : 10) + a.baseColor.reduce((sum, c, k) => sum + Math.abs(Math.cbrt(c) - Math.cbrt(b.baseColor[k]!)), 0) + Math.abs(a.metallic - b.metallic) + 0.5 * Math.abs(a.roughness - b.roughness);
  const to = new Uint16Array(s.materials.length);
  s.materials.forEach((def, i) => {
    let best = 0;
    kept.forEach((k, j) => {
      if (apart(def, k) < apart(def, kept[best]!)) best = j;
    });
    to[i] = best;
  });
  return { kept, to };
}

/** The cell of each corner on a grid of `size`, as numbers 0.. in the order first met. */
function cellsOf(s: Soup, tris: Uint32Array, min: Vec3Tuple, size: number): { cell: Uint32Array; count: number } {
  const cell = new Uint32Array(tris.length * 3);
  const known = new Map<number, number>();
  for (let i = 0; i < tris.length; i++) {
    for (let c = 0; c < 3; c++) {
      const o = tris[i]! * 9 + c * 3;
      const key = (Math.floor((s.p[o]! - min[0]) / size) * 4096 + Math.floor((s.p[o + 1]! - min[1]) / size)) * 4096 + Math.floor((s.p[o + 2]! - min[2]) / size);
      let id = known.get(key);
      if (id === undefined) known.set(key, (id = known.size));
      cell[i * 3 + c] = id;
    }
  }
  return { cell, count: known.size };
}

/** The triangles that are left when every corner is its cell, each once, with the source triangle seen most among those that fall on it. */
function facesOf(cells: { cell: Uint32Array; count: number }, tris: Uint32Array, seen: Uint32Array): { a: number; b: number; c: number; tri: number }[] {
  const out = new Map<number, { a: number; b: number; c: number; tri: number }>();
  const n = cells.count;
  for (let i = 0; i < tris.length; i++) {
    let a = cells.cell[i * 3]!;
    let b = cells.cell[i * 3 + 1]!;
    let c = cells.cell[i * 3 + 2]!;
    if (a === b || b === c || c === a) continue;
    // The smallest first, the winding kept: the two sides of a thin plate are two triangles.
    while (a > b || a > c) [a, b, c] = [b, c, a];
    const key = (a * n + b) * n + c;
    const face = out.get(key);
    if (!face) out.set(key, { a, b, c, tri: tris[i]! });
    else if (seen[tris[i]!]! > seen[face.tri]!) face.tri = tris[i]!;
  }
  return [...out.values()];
}

/** The point of each cell nearest to the planes of its triangles, kept near the mean of its corners. */
function placesOf(s: Soup, tris: Uint32Array, cells: { cell: Uint32Array; count: number }, size: number): Float64Array {
  // Per cell: the quadric about the mean (six of A, three of b), the corners' weight and their sum.
  const Q = new Float64Array(cells.count * 9);
  const mean = new Float64Array(cells.count * 4);
  const e = new Float64Array(tris.length * 3);
  tris.forEach((t, i) => {
    const o = t * 9;
    const p = s.p;
    const [x1, y1, z1] = [p[o + 3]! - p[o]!, p[o + 4]! - p[o + 1]!, p[o + 5]! - p[o + 2]!];
    const [x2, y2, z2] = [p[o + 6]! - p[o]!, p[o + 7]! - p[o + 1]!, p[o + 8]! - p[o + 2]!];
    e.set([y1 * z2 - z1 * y2, z1 * x2 - x1 * z2, x1 * y2 - y1 * x2], i * 3);
    const w = Math.hypot(e[i * 3]!, e[i * 3 + 1]!, e[i * 3 + 2]!) + 1e-12;
    for (let c = 0; c < 3; c++) {
      const k = cells.cell[i * 3 + c]! * 4;
      for (let a = 0; a < 3; a++) mean[k + a]! += w * p[o + c * 3 + a]!;
      mean[k + 3]! += w;
    }
  });
  for (let k = 0; k < cells.count; k++) for (let a = 0; a < 3; a++) mean[k * 4 + a]! /= mean[k * 4 + 3]!;
  tris.forEach((t, i) => {
    const [x, y, z] = [e[i * 3]!, e[i * 3 + 1]!, e[i * 3 + 2]!];
    for (let c = 0; c < 3; c++) {
      const cell = cells.cell[i * 3 + c]!;
      const o = t * 9 + c * 3;
      const d = x * (s.p[o]! - mean[cell * 4]!) + y * (s.p[o + 1]! - mean[cell * 4 + 1]!) + z * (s.p[o + 2]! - mean[cell * 4 + 2]!);
      const q = cell * 9;
      const add = [x * x, x * y, x * z, y * y, y * z, z * z, x * d, y * d, z * d];
      for (let k = 0; k < 9; k++) Q[q + k]! += add[k]!;
    }
  });
  const out = new Float64Array(cells.count * 3);
  for (let k = 0; k < cells.count; k++) {
    const q = Q.subarray(k * 9, k * 9 + 9);
    // A small pull to the mean decides what the planes leave open (along a flat face, along an edge).
    const pull = 0.02 * (q[0]! + q[3]! + q[5]!) + 1e-18;
    const [a, b, c, d, f, g] = [q[0]! + pull, q[1]!, q[2]!, q[3]! + pull, q[4]!, q[5]! + pull];
    const det = a * (d * g - f * f) - b * (b * g - f * c) + c * (b * f - d * c);
    const [r0, r1, r2] = [q[6]!, q[7]!, q[8]!];
    const x = [
      (r0 * (d * g - f * f) - b * (r1 * g - f * r2) + c * (r1 * f - d * r2)) / det,
      (a * (r1 * g - f * r2) - r0 * (b * g - f * c) + c * (b * r2 - r1 * c)) / det,
      (a * (d * r2 - r1 * f) - b * (b * r2 - r1 * c) + r0 * (b * f - d * c)) / det,
    ];
    const l = Math.hypot(x[0]!, x[1]!, x[2]!);
    const keep = Number.isFinite(l) ? Math.min(1, (0.75 * size) / Math.max(l, 1e-12)) : 0;
    for (let i = 0; i < 3; i++) out[k * 3 + i] = mean[k * 4 + i]! + (keep > 0 ? x[i]! * keep : 0);
  }
  return out;
}

/** The far model of a craft, or null when nothing of it can be seen. */
export function buildFarModel(items: readonly FarItem[]): ModelData | null {
  const s = soupOf(items);
  if (s.count === 0) return null;
  const min: Vec3Tuple = [Infinity, Infinity, Infinity];
  const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < s.count * 9; i++) {
    const v = s.p[i]!;
    const a = i % 3;
    if (v < min[a]!) min[a] = v;
    if (v > max[a]!) max[a] = v;
  }
  const centre: Vec3Tuple = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = Math.max(1e-3, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  const seen = sight(s, centre, radius);
  const tris = Uint32Array.from({ length: s.count }, (_, t) => t).filter((t) => seen[t]! > 0);
  if (tris.length === 0) return null;
  const { kept, to } = fewMaterials(s, seen);

  // The finest grid that keeps the budget: the triangles fall with the square of the cell.
  let fine = radius / 128;
  let coarse = radius / 2;
  let cells = cellsOf(s, tris, min, coarse);
  let faces = facesOf(cells, tris, seen);
  let size = coarse;
  for (let i = 0; i < 9; i++) {
    const mid = Math.sqrt(fine * coarse);
    const c = cellsOf(s, tris, min, mid);
    const f = facesOf(c, tris, seen);
    if (f.length > FAR_TRIANGLES) fine = mid;
    else {
      coarse = mid;
      [cells, faces, size] = [c, f, mid];
    }
  }
  if (faces.length === 0) return null;
  const place = placesOf(s, tris, cells, size);

  // Vertices: one a cell, a material and a facing (the largest component of the face's normal), so that the two
  // sides of a thin plate and a craft's end keep their own normals.
  const facing = (x: number, y: number, z: number): number => {
    const [ax, ay, az] = [Math.abs(x), Math.abs(y), Math.abs(z)];
    return ax >= ay && ax >= az ? (x > 0 ? 0 : 1) : ay >= az ? (y > 0 ? 2 : 3) : z > 0 ? 4 : 5;
  };
  const normals = new Float64Array(cells.count * 6 * 3);
  const masks = new Float64Array(cells.count * 5);
  tris.forEach((t, i) => {
    const w = seen[t]!;
    for (let c = 0; c < 3; c++) {
      const cell = cells.cell[i * 3 + c]!;
      const o = t * 9 + c * 3;
      const n = (cell * 6 + facing(s.n[o]!, s.n[o + 1]!, s.n[o + 2]!)) * 3;
      for (let a = 0; a < 3; a++) normals[n + a]! += w * s.n[o + a]!;
      for (let a = 0; a < 4; a++) masks[cell * 5 + a]! += w * s.mask[t * 12 + c * 4 + a]!;
      masks[cell * 5 + 4]! += w;
    }
  });
  const vertices = new Map<number, number>();
  const P: number[] = [];
  const N: number[] = [];
  const T: number[] = [];
  const M: number[] = [];
  const byMaterial: number[][] = kept.map(() => []);
  for (const f of faces) {
    const mat = to[s.material[f.tri]!]!;
    const at = [f.a, f.b, f.c];
    const p = at.map((k) => [place[k * 3]!, place[k * 3 + 1]!, place[k * 3 + 2]!]) as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
    const e1 = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]] as const;
    const e2 = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]] as const;
    const g: Vec3Tuple = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const gl = Math.hypot(...g);
    if (!(gl > 1e-12)) continue;
    const side = facing(...g);
    for (const cell of at) {
      const key = (cell * 6 + side) * kept.length + mat;
      let v = vertices.get(key);
      if (v === undefined) {
        vertices.set(key, (v = vertices.size));
        P.push(place[cell * 3]!, place[cell * 3 + 1]!, place[cell * 3 + 2]!);
        const o = (cell * 6 + side) * 3;
        let n: Vec3Tuple = [normals[o]!, normals[o + 1]!, normals[o + 2]!];
        let l = Math.hypot(...n);
        // (No corner of the cell faced this way before it was simplified: the face's own normal.)
        if (!(l > 1e-9)) [n, l] = [g, gl];
        n = [n[0] / l, n[1] / l, n[2] / l];
        N.push(...n);
        const across: Vec3Tuple = Math.abs(n[1]) < 0.9 ? [n[2], 0, -n[0]] : [0, -n[2], n[1]];
        const al = Math.hypot(...across);
        T.push(across[0] / al, across[1] / al, across[2] / al, 1);
        const w = masks[cell * 5 + 4]!;
        for (let a = 0; a < 4; a++) M.push(Math.round(255 * Math.min(1, masks[cell * 5 + a]! / w)));
      }
      byMaterial[mat]!.push(v);
    }
  }
  const indices = byMaterial.flat();
  if (indices.length === 0) return null;
  let start = 0;
  const groups = byMaterial.map((list, material) => {
    const g = { material, start, count: list.length };
    start += list.length;
    return g;
  });
  return {
    name: 'far',
    lods: [{ positions: Float32Array.from(P), normals: Float32Array.from(N), tangents: Float32Array.from(T), uvs: new Float32Array((P.length / 3) * 2), masks: Uint8Array.from(M), indices: Uint32Array.from(indices), groups: groups.filter((g) => g.count > 0), bounds: { min, max } }],
    materials: kept,
  };
}
