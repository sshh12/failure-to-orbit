/** The other side of src/core/packs: looks into mesh entries, entries into a file. */
import zlib from 'node:zlib';
import { MESH_VERTEX_BYTES, materialWord, PACK_LIMITS, PACK_MAGIC, kindOf, TILE_SPANS, type ListedPack, type MadeFrom, type MeshEntry, type MeshMaterial, type MeshPiece, type PackEntry, type PackHeader, type PackNeed } from '../../src/core/packs';
import { materialDef } from '../../src/render/vehicle/materials';
import type { LookLevel } from './look';
import { contentHashOf } from './packer';
import { isCut, libraryMaterial, MEAN, type Piece } from './piece';
import { trianglesOf, type Shape } from './shape';

type Loose<E> = E extends PackEntry ? Omit<E, 'at' | 'bytes' | 'hash'> : never;
/** An entry and its bytes, before it has a place in a file. */
export interface Content {
  entry: Loose<PackEntry>;
  bytes: Uint8Array;
}

export interface BakedPack extends Omit<ListedPack, 'from' | 'needs'> {
  of: string;
  file: Buffer;
  wire: Buffer;
  header: PackHeader;
}

const padded = (n: number): number => (n + 3) & ~3;

/** Lay the entries out. What is in it twice is there once, under both names. */
export function writePack(of: string, contents: readonly Content[], made: MadeFrom, needs: PackNeed[] = []): BakedPack {
  const kind = kindOf(of);
  const chunks: Uint8Array[] = [];
  const places = new Map<string, number>();
  let at = 0;
  const entries = contents.map(({ entry, bytes }): PackEntry => {
    const hash = contentHashOf(bytes);
    let place = places.get(hash);
    if (place === undefined) {
      place = at;
      places.set(hash, place);
      chunks.push(bytes, new Uint8Array(padded(bytes.length) - bytes.length));
      at += padded(bytes.length);
    }
    return { ...entry, hash, at: place, bytes: bytes.length } as PackEntry;
  });
  const header: PackHeader = { v: 1, of, made, entries, needs };
  const text = Buffer.from(JSON.stringify(header));
  const head = Buffer.alloc(8 + padded(text.length), ' ');
  head.writeUInt32LE(PACK_MAGIC, 0);
  head.writeUInt32LE(padded(text.length), 4);
  text.copy(head, 8);
  const file = Buffer.concat([head, ...chunks]);
  const wire = zlib.brotliCompressSync(file, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 22, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: file.length } });
  if (wire.length > PACK_LIMITS[kind]) throw new Error(`pack "${of}" weighs ${wire.length} bytes on the wire, the limit is ${PACK_LIMITS[kind]}`);
  return { of, file, wire, header, hash: contentHashOf(file), bytes: file.length, br: { hash: contentHashOf(wire), bytes: wire.length } };
}

// ------------------------------------------------------------------------------------------------- meshes

const unorm16 = (x: number): number => Math.round(Math.min(1, Math.max(0, x)) * 65535);
const snorm8 = (x: number): number => Math.round(Math.min(1, Math.max(-1, x)) * 127);
const MOST_VERTICES = 65535;

/** A level of a look as an entry of a pack. */
export function meshContent({ look, level }: LookLevel): Content {
  const materials: MeshMaterial[] = [];
  const numberOf = (id: string, tiles: number): number => {
    const i = materials.findIndex((m) => m.id === id && m.tiles === tiles);
    if (i >= 0) return i;
    if (materials.length > 255) throw new Error(`look "${look.id}" has more than 256 materials`);
    return materials.push({ id, tiles }) - 1;
  };
  const chunks: Buffer[] = [];
  let at = 0;
  const put = (b: Buffer): number => {
    const place = at;
    chunks.push(b, Buffer.alloc(padded(b.length) - b.length));
    at += padded(b.length);
    return place;
  };
  const pieces: MeshPiece[] = [];
  for (const piece of look.pieces) {
    const order = drawOrder(piece.shape, look.materials);
    for (let from = 0; from < order.tris.length; ) {
      const part = packPiece(piece, order, from, look.materials, numberOf);
      from = part.to;
      const { vertices, indices, solid, min, ext } = part;
      pieces.push({ joint: piece.joint, zone: piece.zone, glass: piece.glass, rest: piece.rest.map(rounded), v: [put(vertices), vertices.length / MESH_VERTEX_BYTES], i: [put(indices), indices.length / 2], solid, min, ext });
    }
  }
  const entry: Loose<MeshEntry> = { kind: 'mesh', id: `${look.id}@${level}`, look: look.id, level, centre: look.centre.map(millimetres) as MeshEntry['centre'], radius: millimetres(look.radius), materials, pieces };
  return { entry, bytes: Buffer.concat(chunks) };
}

const millimetres = (x: number): number => Math.round(x * 1000) / 1000 + 0;
const rounded = (r: Piece['rest'][number]): Piece['rest'][number] => ({ p: r.p.map((c) => Math.round(c * 1e4) / 1e4 + 0), q: r.q.map((c) => Math.round(c * 1e6) / 1e6 + 0) }) as Piece['rest'][number];

/** Has it maps at all? Without them the texture coordinates say nothing. */
const isBare = (id: string): boolean => {
  if (id.endsWith(MEAN)) return true;
  const { textures } = materialDef(libraryMaterial(id));
  return !textures?.baseColor && !textures?.normal && !textures?.orm;
};

/** Cut-outs behind what is solid; otherwise as they were made: neighbours follow each other, which is good for the wire and for the GPU. */
function drawOrder(s: Shape, materials: readonly string[]): { tris: number[]; solid: number } {
  const cut = materials.map((id) => !id.endsWith(MEAN) && isCut(id));
  const all = Array.from({ length: trianglesOf(s) }, (_, t) => t);
  const solid = all.filter((t) => !cut[s.material[t]!]);
  return { tris: [...solid, ...all.filter((t) => cut[s.material[t]!])], solid: solid.length };
}

function packPiece(piece: Piece, order: { tris: number[]; solid: number }, from: number, names: readonly string[], numberOf: (id: string, tiles: number) => number): { to: number; vertices: Buffer; indices: Buffer; solid: number; min: [number, number, number]; ext: number } {
  const s = piece.shape;
  // The span of each material's texture coordinates, whole repeats taken off.
  const spans = new Map<number, { lo: [number, number]; hi: [number, number] }>();
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const place = new Map<string, number>();
  const source: { v: number; m: number }[] = [];
  const index: number[] = [];
  let to = from;
  for (; to < order.tris.length && source.length + 3 <= MOST_VERTICES; to++) {
    const t = order.tris[to]!;
    const m = s.material[t]!;
    const span = spans.get(m) ?? { lo: [Infinity, Infinity], hi: [-Infinity, -Infinity] };
    spans.set(m, span);
    for (let c = 0; c < 3; c++) {
      const v = s.index[t * 3 + c]!;
      for (let a = 0; a < 2; a++) {
        span.lo[a] = Math.min(span.lo[a]!, s.uv[v * 2 + a]!);
        span.hi[a] = Math.max(span.hi[a]!, s.uv[v * 2 + a]!);
      }
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a]!, s.p[v * 3 + a]!);
        hi[a] = Math.max(hi[a]!, s.p[v * 3 + a]!);
      }
      const key = `${v},${m}`;
      let i = place.get(key);
      if (i === undefined) {
        place.set(key, (i = source.length));
        source.push({ v, m });
      }
      index.push(i);
    }
  }
  const rows = new Map<number, { row: number; u: readonly [number, number] | null; tiles: number }>(
    [...spans].map(([m, span]) => {
      const id = names[m]!;
      if (isBare(id)) return [m, { row: numberOf(id, TILE_SPANS[0]), u: null, tiles: 1 }] as const;
      const u = [Math.floor(span.lo[0]!), Math.floor(span.lo[1]!)] as const;
      const wide = Math.max(span.hi[0]! - u[0], span.hi[1]! - u[1]);
      const tiles = TILE_SPANS.find((k) => wide <= k);
      if (tiles === undefined) throw new Error(`the maps of "${id}" repeat ${Math.round(wide)} times over one piece`);
      return [m, { row: numberOf(id, tiles), u, tiles }] as const;
    }),
  );
  const min = lo.map((x) => Math.floor(x * 1e4) / 1e4 + 0) as [number, number, number];
  const ext = Math.max(...hi.map((x, a) => Math.ceil((x - min[a]!) * 1e4) / 1e4), 1e-3);
  const vertices = Buffer.alloc(source.length * MESH_VERTEX_BYTES);
  source.forEach(({ v, m }, i) => {
    const o = i * MESH_VERTEX_BYTES;
    const { row, u, tiles } = rows.get(m)!;
    for (let a = 0; a < 3; a++) {
      vertices.writeUInt16LE(unorm16((s.p[v * 3 + a]! - min[a]!) / ext), o + a * 2);
      vertices.writeInt8(snorm8(s.n[v * 3 + a]!), o + 8 + a);
    }
    vertices.writeUInt16LE(materialWord(row, s.mask[v * 3 + 1]!, s.mask[v * 3 + 2]!), o + 6);
    vertices.writeInt8(snorm8(s.mask[v * 3]!), o + 11);
    for (let a = 0; a < 2 && u; a++) vertices.writeUInt16LE(unorm16((s.uv[v * 2 + a]! - u[a]!) / tiles), o + 12 + a * 2);
  });
  const indices = Buffer.from(Uint16Array.from(index).buffer);
  return { to, vertices, indices, solid: Math.max(0, Math.min(to, order.solid) - from) * 3, min, ext: Math.round(ext * 1e4) / 1e4 };
}
