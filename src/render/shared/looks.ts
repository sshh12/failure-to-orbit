/**
 * WHAT THINGS LOOK LIKE, by id and level, from wherever it can be had: a pack that is here, a pack that is fetched, a generator.
 * Whoever draws asks for the level it wants and gets the nearest one that is in; a thing that comes nearer gets finer by itself.
 * No GPU: what is handed out are vertices of the pack's format (core/packs/mesh.ts) and their indices.
 */
import type { QuatTuple } from '@/core/math/quat';
import type { Vec3Tuple } from '@/core/math/vec3';
import { MESH_VERTEX_BYTES, type Level, type MeshEntry, type MeshMaterial, type Pack } from '@/core/packs';

/** What moves together, in the axes of its joint: `MeshPiece` with its numbers at hand. */
export interface LookPiece {
  joint: string | null;
  zone: string | null;
  glass: boolean;
  rest: readonly { p: Vec3Tuple; q: QuatTuple }[];
  /** MESH_VERTEX_BYTES each; positions are min + ext * unorm16. */
  vertices: Uint8Array<ArrayBuffer>;
  indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  /** Indices in front of the first cut-out material. */
  solid: number;
  min: Vec3Tuple;
  ext: number;
}

/** One level of one look. */
export interface LookMesh {
  /** Two meshes of one key are the same bytes. */
  key: string;
  level: Level;
  /** The ball round the thing at rest. */
  centre: Vec3Tuple;
  radius: number;
  materials: readonly MeshMaterial[];
  pieces: readonly LookPiece[];
  /** Of the thing at rest. */
  triangles: number;
}

export interface LookSource {
  /** The level, or the next finer one where a look has none so coarse; null: this source does not know the look. */
  ask(look: string, level: Level): Promise<LookMesh | null>;
}

export function lookMesh(entry: MeshEntry, bytes: Uint8Array<ArrayBuffer>): LookMesh {
  const at = bytes.byteOffset;
  // (The panes of a generated part are glass by the name they move under.)
  const pieces = entry.pieces.map(({ v, i, ...rest }): LookPiece => ({ ...rest, glass: rest.glass || rest.joint === 'glass', vertices: new Uint8Array(bytes.buffer, at + v[0], v[1] * MESH_VERTEX_BYTES), indices: new Uint16Array(bytes.buffer, at + i[0], i[1]) }));
  return { key: entry.hash, level: entry.level, centre: entry.centre, radius: entry.radius, materials: entry.materials, pieces, triangles: trianglesOf(pieces) };
}

export const trianglesOf = (pieces: readonly LookPiece[]): number => pieces.reduce((sum, p) => sum + (p.indices.length / 3) * p.rest.length, 0);

/** The pack a look's levels are in; the coarsest of parts and vehicles lie together in one. */
function packsOf(look: string, level: Level): string[] {
  const structure = /^structure:(.+)\/[^/]+$/.exec(look);
  if (structure) return [`look:structures:${structure[1]}`];
  return level === 3 ? ['far', `look:${look}`] : [`look:${look}`];
}

/** Looks from packs. `open`: a pack by name, null when there is none; `here`: packs the page has already, asked first. */
export function packLooks(open: (of: string) => Promise<Pack | null>, here: () => readonly Pack[] = () => []): LookSource {
  const levelIn = (pack: Pack, look: string, level: Level): MeshEntry | null => {
    for (let l = level; l >= 1; l--) {
      const entry = pack.mesh(look, l as Level);
      if (entry) return entry;
    }
    return null;
  };
  return {
    async ask(look, level) {
      for (const pack of here()) {
        const entry = pack.mesh(look, level);
        if (entry) return lookMesh(entry, pack.bytes(entry));
      }
      for (const of of packsOf(look, level)) {
        const pack = await open(of);
        const entry = pack && levelIn(pack, look, level);
        if (entry) return lookMesh(entry, pack.bytes(entry));
      }
      return null;
    },
  };
}

/** A source knows a look and cannot give it now. `coming`: what it needs for it is on its way. */
export class NotNow extends Error {
  constructor(
    message: string,
    readonly coming: Promise<unknown> | null = null,
  ) {
    super(message);
  }
}

/** What could not be had is asked for again when it is here, and what is not even coming after so many frames, and then ever less often. */
const AGAIN = 120;
const AGAIN_MOST = 600;

interface Kept {
  mesh: LookMesh | null;
  coming: Promise<LookMesh | null>;
  /** 'none': no source has it, or none could give it when it was asked last. */
  state: 'asked' | 'in' | 'none';
  /** The frame it is asked for again in, and how many frames later once more. */
  againAt: number;
  again: number;
  usedAt: number;
}

/** Vertices and indices kept: beyond this what was not used for longest goes. */
const MOST_BYTES = 48 * 1024 * 1024;

const bytesOf = (mesh: LookMesh): number => mesh.pieces.reduce((sum, p) => sum + p.vertices.byteLength + p.indices.byteLength, 0);

export class LookStore {
  /** Of a look, by level. */
  private readonly kept = new Map<string, (Kept | undefined)[]>();
  private asked = 0;
  private now = -1;
  private bytes = 0;

  /** `sources` in the order they are asked; a look one does not know is asked of the next. */
  constructor(
    private readonly sources: readonly LookSource[],
    private readonly report: (message: string) => void,
    private readonly mostBytes = MOST_BYTES,
  ) {}

  /** Levels on their way. (Not those that could not be had when they were asked for: nobody waits for them.) */
  get pending(): number {
    return this.asked;
  }

  /** A frame begins (all who share the store may say so): what no frame has used for longest is let go where there is too much. */
  begin(frame: number): void {
    if (frame === this.now) return;
    this.now = frame;
    if (this.bytes <= this.mostBytes) return;
    const idle = [...this.kept.values()].flatMap((levels) => levels.flatMap((k, level) => (k?.mesh && k.usedAt < frame - 1 ? [{ levels, level, mesh: k.mesh, usedAt: k.usedAt }] : []))).sort((a, b) => a.usedAt - b.usedAt);
    for (const { levels, level, mesh } of idle) {
      if (this.bytes <= this.mostBytes) return;
      this.bytes -= bytesOf(mesh);
      levels[level] = undefined;
    }
  }

  /** The level itself, when it is in; null: it cannot be had. */
  ask(look: string, level: Level): Promise<LookMesh | null> {
    return this.want(look, level).coming;
  }

  /** The level, asked for if it was not, or what can stand in for it: a coarser one before a finer. Null: nothing of it is in. */
  at(look: string, level: Level): LookMesh | null {
    const own = this.want(look, level);
    if (own.mesh) return own.mesh;
    for (const l of [level + 1, level + 2, level - 1, level - 2]) {
      const other = this.kept.get(look)?.[l];
      if (!other?.mesh) continue;
      other.usedAt = this.now;
      return other.mesh;
    }
    return null;
  }

  /** There is no such look, or it cannot be had for now. */
  missing(look: string, level: Level): boolean {
    return this.kept.get(look)?.[level]?.state === 'none';
  }

  private want(look: string, level: Level): Kept {
    let levels = this.kept.get(look);
    if (!levels) this.kept.set(look, (levels = []));
    let k = levels[level];
    if (!k) {
      k = levels[level] = { mesh: null, coming: Promise.resolve(null), state: 'asked', againAt: Infinity, again: AGAIN, usedAt: this.now };
      this.asked++;
      this.fetch(k, look, level);
    } else if (this.now >= k.againAt) this.fetch(k, look, level);
    k.usedAt = this.now;
    return k;
  }

  private fetch(k: Kept, look: string, level: Level): void {
    const first = k.state === 'asked';
    let refused: NotNow | null = null;
    const from = async (): Promise<LookMesh | null> => {
      for (const source of this.sources) {
        try {
          const mesh = await source.ask(look, level);
          if (mesh) return mesh;
        } catch (e) {
          if (e instanceof NotNow) refused = e;
          if (first) this.report(`the look of "${look}": ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return null;
    };
    k.againAt = Infinity;
    k.coming = from().then((mesh) => {
      if (first) this.asked--;
      k.mesh = mesh;
      k.state = mesh ? 'in' : 'none';
      if (mesh) this.bytes += bytesOf(mesh);
      else if (refused) {
        const later = (): void => {
          k.againAt = this.now + k.again;
          k.again = Math.min(AGAIN_MOST, k.again * 2);
        };
        if (refused.coming) refused.coming.then(() => (k.againAt = this.now), later);
        else later();
      }
      return mesh;
    });
  }
}
