/**
 * Looks made on the page: what the generators of parts and structures build in their worker, as the levels a pack would have held.
 * They are asked where no pack has the look, and always for how a part moves: a pack holds its pieces, the generator their pose.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { PbrMaterialDef } from '@/core/contracts/render';
import { frostOf, materialOf as materialAt, MESH_VERTEX_BYTES, sootOf, type Level, type MeshMaterial } from '@/core/packs';
import type { LookMesh, LookPiece, LookSource } from '../../shared/looks';
import type { FarItem } from '../../vehicle/farModel';
import { materialDef, meanMaterialDef } from '../../vehicle/materials';
import { hollowPart, hollowStructure, type BuiltModels, type ModelRequest } from '../../vehicle/modelBuild';
import { sharedModelSource, type ModelSource } from '../../vehicle/modelSource';
import type { PartVisual } from '../../vehicle/parts/types';
import type { SiteVisual } from '../../vehicle/site';
import { packMesh } from '../meshes';

/** A form with more triangles is left out where the model has a coarser one: the picture has no room for it. */
const FINEST_TRIANGLES = 7000;
const LEVELS = [1, 2, 3] as const;
const HERE = [{ p: [0, 0, 0], q: [0, 0, 0, 1] }] as LookPiece['rest'];

/** One posed piece of a thing, for its far look. */
export interface FarPiece {
  mesh: LookMesh;
  piece: LookPiece;
  /** Piece -> thing, 3x4 row by row. */
  rows: Float64Array;
  soot: number;
  frost: number;
}

/** Offers kept: a look is asked for within a frame or two of its offer. */
const MOST_OFFERS = 128;

/** The material a look names. */
export function materialOf(id: string): PbrMaterialDef {
  if (id === OWN_PAINT) return (ownPaint ??= { ...materialDef(LIBRARY_PAINT), name: OWN_PAINT });
  return id.endsWith(MEAN) ? meanMaterialDef(id.slice(0, -MEAN.length)) : materialDef(id);
}
/** The paint its owner chooses; the library's shows until one is chosen. */
const OWN_PAINT = '@slot';
const LIBRARY_PAINT = 'paint';
const MEAN = '.mean';
let ownPaint: PbrMaterialDef | null = null;

const kept = new WeakMap<ModelSource, GeneratedLooks>();
/**
 * What a source has built for the page. It outlives a renderer: the one that takes the place of a renderer whose graphics card
 * is gone has the craft from its first frame on, not when a worker has built every part of it once more.
 */
export function keptLooks(defs: DefLibrary, report: (message: string) => void, models = sharedModelSource(defs)): GeneratedLooks {
  let looks = kept.get(models);
  if (!looks) kept.set(models, (looks = new GeneratedLooks(defs, models, report)));
  return looks;
}

export class GeneratedLooks implements LookSource {
  private readonly built = new Map<string, Promise<LookMesh[]>>();
  private readonly offers = new Map<string, readonly FarPiece[]>();
  private readonly visuals = new Map<string, PartVisual | SiteVisual | null>();
  /** Work of the page's own thread, a step a frame (`ModelSource.step`). */
  private readonly todo: (() => void)[] = [];

  constructor(
    private readonly defs: DefLibrary,
    private readonly models: ModelSource,
    private readonly report: (message: string) => void,
  ) {}

  get idle(): boolean {
    return this.todo.length === 0;
  }

  async ask(look: string, level: Level): Promise<LookMesh | null> {
    if (look.startsWith('far:')) return this.far(look);
    const request = this.requestOf(look);
    if (!request) return null;
    let built = this.built.get(look);
    if (!built) {
      this.built.set(look, (built = this.build(look, request)));
      // (Not for good: a worker that failed may do better for the next renderer.)
      built.catch(() => this.built.delete(look));
    }
    return (await built)[level - 1] ?? null;
  }

  /** How the pieces of a look stand for a state, null while the generator has not been run for it (a step of a later frame). */
  poser(look: string): PartVisual | SiteVisual | null {
    const known = this.visuals.get(look);
    if (known !== undefined) return known;
    this.visuals.set(look, null);
    const request = this.requestOf(look);
    if (request) {
      this.todo.unshift(() => {
        try {
          this.visuals.set(look, request.kind === 'part' ? hollowPart(this.defs, request.defId) : hollowStructure(this.defs, request));
        } catch (e) {
          this.visuals.set(look, NOTHING);
          this.report(`"${look}" cannot be posed: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    }
    return null;
  }

  /** All of a thing in one piece of few triangles, as a look to ask for. `key` says what it is made of. */
  offer(key: string, pieces: () => readonly FarPiece[]): string | null {
    const look = `far:${key}`;
    if (this.offers.has(look)) return look;
    const list = pieces();
    if (list.length === 0) return null;
    this.offers.set(look, list);
    for (const old of this.offers.keys()) {
      if (this.offers.size <= MOST_OFFERS) break;
      this.offers.delete(old);
    }
    return look;
  }

  /** Nothing is on the screen that this could hold up: all of the page's own part of the work that is there to do. */
  finish(): void {
    for (let work = this.todo.shift(); work; work = this.todo.shift()) work();
  }

  step(frameIndex: number): void {
    while (this.todo.length > 0 && this.models.step(frameIndex, this.todo[0]!)) this.todo.shift();
  }

  private requestOf(look: string): ModelRequest | null {
    const structure = /^structure:([^/]+)\/([^/]+)\/(\d+)$/.exec(look);
    if (structure) return { kind: 'structure', siteId: structure[1]!, padId: structure[2]!, index: Number(structure[3]), levelGround: false };
    return this.defs.parts[look]?.visual ? { kind: 'part', defId: look } : null;
  }

  private async build(look: string, request: ModelRequest): Promise<LookMesh[]> {
    const models = await this.models.build(request);
    return new Promise((resolve, reject) => {
      this.todo.push(() => {
        try {
          resolve(levelsOf(look, models));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  }

  private async far(look: string): Promise<LookMesh | null> {
    const pieces = this.offers.get(look);
    if (!pieces) return null;
    const open = new Map<LookPiece, FarItem['mesh']>();
    const meshOfPiece = (p: FarPiece): FarItem['mesh'] => {
      let mesh = open.get(p.piece);
      if (!mesh) open.set(p.piece, (mesh = opened(p.mesh, p.piece)));
      return mesh;
    };
    const model = await this.models.buildFar(pieces.map((p): FarItem => ({ mesh: meshOfPiece(p), rows: p.rows, soot: p.soot, frost: p.frost, tint: null })));
    if (!model) return null;
    const { list, rowOf } = numbering();
    return meshOf(look, 3, list, [{ ...pieceOf(packMesh(model.lods[0]!, model.materials, rowOf)), joint: null }]);
  }
}

/** What stands in for a generator that cannot be run: nothing of the look is posed. */
const NOTHING: PartVisual & SiteVisual = { models: {}, pose: () => undefined };

/** A piece's numbers as the simplifier of far looks reads them. */
function opened(mesh: LookMesh, piece: LookPiece): FarItem['mesh'] {
  const count = piece.vertices.byteLength / MESH_VERTEX_BYTES;
  const u16 = new Uint16Array(piece.vertices.buffer, piece.vertices.byteOffset, count * 8);
  const i8 = new Int8Array(piece.vertices.buffer, piece.vertices.byteOffset, count * MESH_VERTEX_BYTES);
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const masks = new Uint8Array(count * 4);
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 3; k++) {
      positions[v * 3 + k] = piece.min[k]! + (piece.ext * u16[v * 8 + k]!) / 65535;
      normals[v * 3 + k] = i8[v * 16 + 8 + k]! / 127;
    }
    const word = u16[v * 8 + 3]!;
    masks.set([0, Math.max(i8[v * 16 + 11]!, 0) * 2, Math.round(sootOf(word) * 255), Math.round(frostOf(word) * 255)], v * 4);
  }
  const by: number[][] = mesh.materials.map(() => []);
  for (let i = 0; i < piece.indices.length; i += 3) by[materialAt(u16[piece.indices[i]! * 8 + 3]!)]!.push(piece.indices[i]!, piece.indices[i + 1]!, piece.indices[i + 2]!);
  let start = 0;
  const groups = by.map((list, material) => {
    const g = { material, start, count: list.length };
    start += list.length;
    return g;
  });
  const library = (id: string): string => (id === OWN_PAINT ? LIBRARY_PAINT : id.endsWith(MEAN) ? id.slice(0, -MEAN.length) : id);
  return { positions, normals, masks, indices: Uint32Array.from(by.flat()), groups: groups.filter((g) => g.count > 0), materialIds: mesh.materials.map((m) => library(m.id)) };
}

/** Materials as a look numbers them. */
function numbering(): { list: MeshMaterial[]; rowOf: (def: PbrMaterialDef, tiles: number) => number } {
  const list: MeshMaterial[] = [];
  return {
    list,
    rowOf(def, tiles) {
      const i = list.findIndex((m) => m.id === def.name && m.tiles === tiles);
      return i >= 0 ? i : list.push({ id: def.name, tiles }) - 1;
    },
  };
}

const pieceOf = ({ vertices, indices, solid, box }: ReturnType<typeof packMesh>): Omit<LookPiece, 'joint'> => ({ zone: null, glass: false, rest: HERE, vertices: new Uint8Array(vertices), indices, solid, min: [box[0], box[1], box[2]], ext: box[3] });

function meshOf(key: string, level: Level, materials: MeshMaterial[], pieces: LookPiece[]): LookMesh {
  const lo = [0, 1, 2].map((a) => Math.min(...pieces.map((p) => p.min[a]!)));
  const hi = [0, 1, 2].map((a) => Math.max(...pieces.map((p) => p.min[a]! + p.ext)));
  return { key, level, centre: [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2], radius: Math.hypot(...hi.map((h, a) => h - lo[a]!)) / 2, materials, pieces, triangles: pieces.reduce((sum, p) => sum + p.indices.length / 3, 0) };
}

function levelsOf(look: string, models: BuiltModels): LookMesh[] {
  const { list, rowOf } = numbering();
  const chains = Object.entries(models)
    .filter(([, m]) => m.lods[0]!.indices.length > 0)
    .map(([name, m]) => {
      let finest = 0;
      while (finest < m.lods.length - 1 && m.lods[finest]!.indices.length / 3 > FINEST_TRIANGLES) finest++;
      return m.lods.slice(finest).map((mesh): LookPiece => ({ ...pieceOf(packMesh(mesh, m.materials, rowOf)), joint: name, glass: name === 'glass' }));
    });
  return LEVELS.map((level) => meshOf(`${look}@${level}`, level, list, chains.map((c) => c[Math.min(level, c.length) - 1]!)));
}
