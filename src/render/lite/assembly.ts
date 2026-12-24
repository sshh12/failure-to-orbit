/**
 * Many pieces as one mesh. A thing that is in the picture once costs a draw for every mesh it is made of, and a phone has a hundred
 * and fifty for a frame: so what stands still against each other (a craft's parts, a pad's structures) is put together here,
 * each piece's indices in one run, so that a part that begins to move is left out of the draw and drawn by itself.
 */
import { MESH_VERTEX_BYTES } from '@/core/packs';
import type { LookPiece } from '../shared/looks';
import type { PackedMesh, Span } from './meshes';

export interface AssemblyItem {
  piece: LookPiece;
  /** Row of the material table for each material of its look. */
  materials: Uint8Array;
  /** Piece -> thing, 3x4 row by row. */
  rows: Float64Array;
  /** 0..1, of what the vertices take. */
  soot: number;
  frost: number;
}

export interface Assembled {
  packed: PackedMesh;
  /** Of each item, in their order. */
  spans: Span[];
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

const WORDS = MESH_VERTEX_BYTES / 2;

/** `casters`: only what throws a solid shadow. */
export function assemble(items: readonly AssemblyItem[], casters = false): Assembled {
  let vertexCount = 0;
  let indexCount = 0;
  const taken = (p: LookPiece): number => (casters ? p.solid : p.indices.length);
  for (const { piece } of items) {
    vertexCount += piece.vertices.byteLength / MESH_VERTEX_BYTES;
    indexCount += taken(piece);
  }
  const vertices = new ArrayBuffer(vertexCount * MESH_VERTEX_BYTES);
  const u16 = new Uint16Array(vertices);
  const i8 = new Int8Array(vertices);
  const at = new Float32Array(vertexCount * 3);
  const indices = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  const spans: Span[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let v = 0;
  let n = 0;
  for (const { piece, materials, rows: r, soot, frost } of items) {
    const { vertices: from, min: lo, ext } = piece;
    const count = from.byteLength / MESH_VERTEX_BYTES;
    const w = new Uint16Array(from.buffer, from.byteOffset, count * WORDS);
    const b = new Int8Array(from.buffer, from.byteOffset, count * MESH_VERTEX_BYTES);
    const k = ext / 65535;
    for (let i = 0; i < count; i++) {
      const s = i * WORDS;
      const o = (v + i) * WORDS;
      const x = lo[0] + w[s]! * k;
      const y = lo[1] + w[s + 1]! * k;
      const z = lo[2] + w[s + 2]! * k;
      const nx = b[s * 2 + 8]!;
      const ny = b[s * 2 + 9]!;
      const nz = b[s * 2 + 10]!;
      let mx = r[0]! * nx + r[1]! * ny + r[2]! * nz;
      let my = r[4]! * nx + r[5]! * ny + r[6]! * nz;
      let mz = r[8]! * nx + r[9]! * ny + r[10]! * nz;
      const l = 127 / (Math.sqrt(mx * mx + my * my + mz * mz) || 1);
      mx *= l;
      my *= l;
      mz *= l;
      for (let a = 0; a < 3; a++) {
        const p = r[a * 4]! * x + r[a * 4 + 1]! * y + r[a * 4 + 2]! * z + r[a * 4 + 3]!;
        at[(v + i) * 3 + a] = p;
        if (p < min[a]!) min[a] = p;
        if (p > max[a]!) max[a] = p;
      }
      const word = w[s + 3]!;
      u16[o + 3] = materials[word & 255]! | (Math.round(((word >> 8) & 15) * soot) << 8) | (Math.round((word >> 12) * frost) << 12);
      i8[o * 2 + 8] = Math.round(mx);
      i8[o * 2 + 9] = Math.round(my);
      i8[o * 2 + 10] = Math.round(mz);
      i8[o * 2 + 11] = b[s * 2 + 11]!;
      u16[o + 6] = w[s + 6]!;
      u16[o + 7] = w[s + 7]!;
    }
    const m = taken(piece);
    for (let i = 0; i < m; i++) indices[n + i] = piece.indices[i]! + v;
    spans.push([n, m]);
    v += count;
    n += m;
  }
  if (vertexCount === 0) min.fill(0), max.fill(0);
  const side = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-4);
  const unit = 65535 / side;
  for (let i = 0; i < vertexCount; i++) for (let a = 0; a < 3; a++) u16[i * WORDS + a] = Math.min(65535, Math.max(0, Math.round((at[i * 3 + a]! - min[a]!) * unit)));
  return { packed: { vertices, indices, solid: indexCount, box: [...min, side] }, spans, bounds: { min, max } };
}
