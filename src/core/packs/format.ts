/**
 * THE PACK: one file with everything a picture of one place or thing needs, ready to go to the GPU. A page asks for few of
 * them and unpacks nothing: what is in a pack is drawn, or sampled, as it lies there.
 *
 *   u32 "FPL1" | u32 length of the header n | n bytes of JSON, padded with blanks to 4 | the entries, each at a multiple of 4
 *
 * Little-endian. On the wire the whole file is brotli. A pack is named by the hash of its bytes; its entries by the hash of
 * theirs, so what two packs hold is kept once.
 */
import type { QuatTuple } from '../math/quat';
import type { Vec3Tuple } from '../math/vec3';

/** "FPL1" */
export const PACK_MAGIC = 0x314c5046;

/** How coarse a thing is drawn: 0 as near as one can stand .. 3 a shape at the horizon. */
export type Level = 0 | 1 | 2 | 3;

/**
 * Pixels across: a thing smaller than `LEVEL_PIXELS[n]` is drawn at level n + 1, and one smaller than the last not at all.
 * A level is made to be within `LEVEL_ERROR_PIXELS` of the near one at the largest size it is used for.
 */
export const LEVEL_PIXELS: readonly [number, number, number, number] = [400, 120, 30, 2];
export const LEVEL_ERROR_PIXELS = 1.5;

/** Triangles of a whole thing, at most: at level 2 (no larger than a finger's width: many of them are in one picture) and at level 3. */
export const MID_TRIANGLES = 5000;
export const FAR_TRIANGLES = 300;

/** What a pack may weigh on the wire (brotli), bytes. */
export const PACK_LIMITS: Readonly<Record<PackKind, number>> = { kit: 500_000, ground: 120_000, place: 1_000_000, look: 600_000, far: 500_000 };

/**
 * 'kit': materials, their maps, stars. 'ground:<id>': the heights round a place alone, to stand on. 'place:<id>': the ground and what stands round a place. 'look:<id>': one thing at levels 1 to 3,
 * or what stands round a pad ('look:structures:<site>/<pad>'). 'far': level 3 of every part and vehicle.
 */
export type PackKind = 'kit' | 'ground' | 'place' | 'look' | 'far';
export const kindOf = (of: string): PackKind => {
  const kind = of.split(':', 1)[0]!;
  if (kind === 'kit' || kind === 'ground' || kind === 'place' || kind === 'look' || kind === 'far') return kind;
  throw new Error(`pack: "${of}" is no kind of pack`);
};

export interface PackHeader {
  v: 1;
  /** What it stands for (`PackKind`). */
  of: string;
  /** What it was made from: a page that has something else draws it all the same, says so, and stands on none of its ground. */
  made: MadeFrom;
  entries: PackEntry[];
  /** Packs that a complete picture also needs. */
  needs: PackNeed[];
}

export interface PackNeed {
  of: string;
  hash: string;
  /** On the wire. */
  bytes: number;
}

export interface MadeFrom {
  /** Look -> print of its near level: shape and materials. */
  looks: Record<string, string>;
  /** `groundPrint` (./groundPrint.ts) of the body whose ground is in it; null = no ground. */
  ground: string | null;
}

/** `at`: from the end of the header. */
interface EntryBase {
  id: string;
  hash: string;
  at: number;
  bytes: number;
}

export interface MeshEntry extends EntryBase {
  kind: 'mesh';
  /** A part or thing by its id, 'vehicle:<id>' for a whole one as it stands on its pad, 'structure:<site>/<pad>/<number>'. */
  look: string;
  level: Level;
  /** The ball round the thing at rest: what its size on the screen is judged by. */
  centre: Vec3Tuple;
  radius: number;
  materials: MeshMaterial[];
  pieces: MeshPiece[];
}

/** What a vertex's material number means. */
export interface MeshMaterial {
  /** An entry of the kit's materials, or '@slot': the owner's paint. */
  id: string;
  /** How many times the maps repeat over the span of the texture coordinates. */
  tiles: number;
}

export interface MeshPiece {
  /** What it moves with: a joint of the form, or the name a generated part's pose gives out. Null = the thing itself. */
  joint: string | null;
  /** Room it is the inside of; null = outside. */
  zone: string | null;
  glass: boolean;
  /** Where the joint stands in the thing at rest; more than one where the piece is drawn more than once. */
  rest: { p: Vec3Tuple; q: QuatTuple }[];
  /** Vertices of MESH_VERTEX_BYTES (./mesh.ts). Indices u16. Offsets are bytes inside the entry. */
  v: [offset: number, count: number];
  i: [offset: number, count: number];
  /** Indices in front of the first cut-out material: a fence casts no solid shadow. */
  solid: number;
  /** Positions are min + ext * unorm16, m. */
  min: Vec3Tuple;
  ext: number;
}

/** Layers of one picture stand side by side, `columns` in a row, each w x h. */
export interface ImageEntry extends EntryBase {
  kind: 'image';
  w: number;
  h: number;
  layers: number;
  columns: number;
  space: 'srgb' | 'linear';
  codec: 'avif' | 'webp';
}

export interface MaterialsEntry extends EntryBase {
  kind: 'materials';
  list: LiteMaterial[];
}

/** Heights round a place: see ./rings.ts. */
export interface RingsEntry extends EntryBase {
  kind: 'rings';
  body: string;
  /** Radius the heights stand on, m. */
  radius: number;
  /** Body-fixed direction of the middle; the grids lie in its tangent plane, along east and north. */
  centre: Vec3Tuple;
  rings: number;
  n: 97;
  /** Half the width of the innermost, m; each further one is three times as wide. */
  half: number;
  /** Surface classes, by the numbers in the rings. */
  classes: string[];
  /** So far from the middle, m, the heights were found to be those of the ground itself, to FIRM_WITHIN. Absent: they are for looking at. */
  firm?: number;
}

export interface StandEntry extends EntryBase {
  kind: 'stand';
  /** Body-fixed direction and height of the point `StandRef.p` is counted from. */
  centre: Vec3Tuple;
  height: number;
  list: StandRef[];
}

/** Brightest first, STAR_BYTES each: direction snorm16 x3 (J2000 equator), illuminance half float (microlux), colour unorm8 x3, 0. */
export interface StarsEntry extends EntryBase {
  kind: 'stars';
  count: number;
}
export const STAR_BYTES = 12;

export type PackEntry = MeshEntry | ImageEntry | MaterialsEntry | RingsEntry | StandEntry | StarsEntry;

export interface LiteMaterial {
  id: string;
  color: Vec3Tuple;
  metallic: number;
  roughness: number;
  coat: number;
  /** Light it gives, cd/m^2. */
  emissive: Vec3Tuple;
  /** Layers of the kit's pictures 'colour' and 'relief' (normal x, y, roughness), -1 = none. */
  map: number;
  normal: number;
  /** Share of the colour that the owner's paint replaces. */
  paint: number;
  /** Alpha is a cut-out (fences, grids). */
  cut: boolean;
}

/** A thing that stands there for the picture until the server has spoken: +x east, +y up, +z south of the entry's `centre`, m. */
export interface StandRef {
  look: string;
  p: Vec3Tuple;
  q: QuatTuple;
}

// -------------------------------------------------------------------------------------------------- the list

/** deploy/place-packs.json: the packs in force. */
export interface PackList {
  v: 1;
  packs: Record<string, ListedPack>;
}
export interface ListedPack {
  /** Of the file as it is read; `br` its compressed form, an object of its own with its own name. */
  hash: string;
  bytes: number;
  br: { hash: string; bytes: number };
  /** What it was made from and with, in a word: a deployment does not go out with packs of other definitions or tiles. */
  from: string;
  /** Its header's `needs`: name -> hash. They must be the ones on this list, or a page asks for a pack that nobody has. */
  needs: Record<string, string>;
}

// ------------------------------------------------------------------------------------------------- reading

/** A pack that is not one: cut short, of another format, or with an entry outside it. */
export class PackError extends Error {
  constructor(what: string) {
    super(`pack: ${what}`);
    this.name = 'PackError';
  }
}

export class Pack {
  constructor(
    readonly header: PackHeader,
    private readonly file: ArrayBuffer,
    private readonly base: number,
  ) {}

  /** The bytes of an entry, not copied. They begin at a multiple of 4. */
  bytes(e: PackEntry): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.file, this.base + e.at, e.bytes);
  }

  all<K extends PackEntry['kind']>(kind: K): Extract<PackEntry, { kind: K }>[] {
    return this.header.entries.filter((e): e is Extract<PackEntry, { kind: K }> => e.kind === kind);
  }

  one<K extends PackEntry['kind']>(kind: K, id?: string): Extract<PackEntry, { kind: K }> | null {
    return this.all(kind).find((e) => id === undefined || e.id === id) ?? null;
  }

  mesh(look: string, level: Level): MeshEntry | null {
    return this.all('mesh').find((e) => e.look === look && e.level === level) ?? null;
  }
}

/** Open a pack. `file` is kept: the pack's bytes are views of it. */
export function readPack(file: ArrayBuffer): Pack {
  if (file.byteLength < 8) throw new PackError(`${file.byteLength} bytes`);
  const words = new DataView(file);
  if (words.getUint32(0, true) !== PACK_MAGIC) throw new PackError('the file does not begin as one');
  const n = words.getUint32(4, true);
  const base = 8 + n;
  if (n % 4 !== 0 || base > file.byteLength) throw new PackError(`a header of ${n} bytes in a file of ${file.byteLength}`);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 8, n))) as PackHeader;
  if (header.v !== 1) throw new PackError(`version ${String(header.v)} of "${header.of}"`);
  for (const e of header.entries) {
    if (e.at % 4 !== 0 || e.at < 0 || e.bytes < 0 || base + e.at + e.bytes > file.byteLength) throw new PackError(`"${header.of}": the entry ${e.id} lies outside the file`);
  }
  return new Pack(header, file, base);
}
