/**
 * The vertex of a pack, 16 bytes:
 *
 *   0  unorm16 x3  position: min + ext * p
 *   6  u16         material of the mesh (8 bits), how much soot (4) and how much frost (4) it takes
 *   8  snorm8 x3   normal
 *  11  snorm8      ambient occlusion, 0..1
 *  12  unorm16 x2  texture coordinates, over `MeshMaterial.tiles` repeats of the maps
 */
import type { MeshEntry, MeshPiece } from './format';

export const MESH_VERTEX_BYTES = 16;

/** Repeats the texture coordinates of a material may span: letters need the fine one, long walls a wide one, the side of a large ship the widest. */
export const TILE_SPANS = [2, 16, 128, 1024, 4096] as const;

export const materialOf = (word: number): number => word & 0xff;
/** 0..1 */
export const sootOf = (word: number): number => ((word >> 8) & 15) / 15;
export const frostOf = (word: number): number => (word >> 12) / 15;
export const materialWord = (material: number, soot: number, frost: number): number => material | (Math.round(soot * 15) << 8) | (Math.round(frost * 15) << 12);

/** A piece as arrays of numbers: metres, unit normals, repeats of the maps. */
export interface OpenPiece {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Per vertex: number in the entry's `materials`; soot, frost, occlusion 0..1. */
  material: Uint8Array;
  soot: Float32Array;
  frost: Float32Array;
  occlusion: Float32Array;
  indices: Uint16Array;
}

/** Unpack a piece: for whoever needs another vertex than the pack's. `bytes` are the entry's. */
export function openPiece(entry: MeshEntry, piece: MeshPiece, bytes: Uint8Array<ArrayBuffer>): OpenPiece {
  const [at, count] = piece.v;
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset + at, count * 8);
  const i8 = new Int8Array(bytes.buffer, bytes.byteOffset + at, count * 16);
  const out: OpenPiece = {
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    uvs: new Float32Array(count * 2),
    material: new Uint8Array(count),
    soot: new Float32Array(count),
    frost: new Float32Array(count),
    occlusion: new Float32Array(count),
    indices: new Uint16Array(bytes.buffer, bytes.byteOffset + piece.i[0], piece.i[1]),
  };
  for (let v = 0; v < count; v++) {
    const word = u16[v * 8 + 3]!;
    const material = materialOf(word);
    const { tiles } = entry.materials[material]!;
    let l = 0;
    for (let k = 0; k < 3; k++) {
      out.positions[v * 3 + k] = piece.min[k]! + (piece.ext * u16[v * 8 + k]!) / 65535;
      l += i8[v * 16 + 8 + k]! ** 2;
    }
    l = Math.sqrt(l) || 1;
    for (let k = 0; k < 3; k++) out.normals[v * 3 + k] = i8[v * 16 + 8 + k]! / l;
    for (let k = 0; k < 2; k++) out.uvs[v * 2 + k] = (u16[v * 8 + 6 + k]! / 65535) * tiles;
    out.material[v] = material;
    out.soot[v] = sootOf(word);
    out.frost[v] = frostOf(word);
    out.occlusion[v] = i8[v * 16 + 11]! / 127;
  }
  return out;
}
