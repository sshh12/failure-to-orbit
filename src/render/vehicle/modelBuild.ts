/**
 * The geometry of a part and of a launch-complex structure as one pure function of the definitions - what the
 * vessel and the site features used to generate on the page's main thread at their starts (25 parts in 0.49 s,
 * 34 structures in 0.28 s: a million and a half triangles, 100 MB of arrays, for a menu that shows neither a
 * craft nor a pad). The features now ask for it when a craft or a pad is in the scene or asked for ahead, a
 * worker runs it (modelWorker.ts) and the arrays come back as transferables.
 *
 * A generator returns more than geometry: a part's `pose` and `lights`, a structure's `pose` - functions, which
 * no message can hold. The page gets those by running the same generator WITHOUT ITS GEOMETRY
 * (`hollowPart`, `hollowStructure`: geom/builder.ts `withoutGeometry`, every builder and primitive emitting
 * nothing), and the two halves are put together by the feature. tests/unit/vehicle/modelBuild.test.ts holds the
 * worker's arrays to the bytes generated on the spot and the hollow run's functions to the whole run's.
 */
import type { DefLibrary, LaunchSiteDef, PadDef } from '@/core/contracts/defs';
import type { ModelData } from '@/core/contracts/render';
import { padsOf } from '@/core/defs/sites';
import type { FarItem } from './farModel';
import { withoutGeometry, type BuiltMesh } from './geom/builder';
import { outfitModels } from './outfitModels';
import { generatePart, type PartModel, type PartVisual } from './parts';
import { generateStructure, type SiteVisual } from './site';
import { LEVEL_GROUND } from './site/survey';

/**
 * The models of one part of the library, or of one structure of a pad where it stands (`index` in the pad's
 * structure list; `levelGround`: on the level stand-in surface, SiteFeatureOptions.levelGround).
 */
export type ModelRequest = { kind: 'part'; defId: string } | { kind: 'structure'; siteId: string; padId: string; index: number; levelGround: boolean };
/** Those of the people who wear an outfit of data/defs/render/people.json; `open`: the head alone, its visor up. */
export interface PersonRequest {
  kind: 'person';
  outfit: string;
  open: boolean;
}

/** A generator's models: every LOD's arrays, the materials, the LOD switch sizes. */
export type BuiltModels = Record<string, PartModel>;

/** The worker's answer to request `id`: a generator's models, or a craft's far model (null: nothing of it can be seen). */
export type ModelAnswer = { id: number; ok: true; models: BuiltModels } | { id: number; ok: true; far: ModelData | null } | { id: number; ok: false; error: string };

/** What the worker is sent: the definitions once, then requests. */
export type ModelMessage = { t: 'defs'; defs: DefLibrary } | { t: 'build'; id: number; request: ModelRequest | PersonRequest } | { t: 'far'; id: number; items: FarItem[] };

function structureOf(defs: DefLibrary, req: Extract<ModelRequest, { kind: 'structure' }>): { site: LaunchSiteDef; pad: PadDef; structure: PadDef['structures'][number] } {
  const site = defs.sites[req.siteId];
  if (!site) throw new Error(`vehicle models: unknown site "${req.siteId}"`);
  const pad = padsOf(site).find((p) => p.id === req.padId);
  if (!pad) throw new Error(`vehicle models: site "${req.siteId}" has no pad "${req.padId}"`);
  const structure = pad.structures[req.index];
  if (!structure) throw new Error(`vehicle models: pad "${req.padId}" of site "${req.siteId}" has no structure ${req.index}`);
  return { site, pad, structure };
}

function partVisual(defs: DefLibrary, defId: string): PartVisual {
  const def = defs.parts[defId];
  if (!def) throw new Error(`vehicle: unknown part definition "${defId}"`);
  return generatePart(defs, def);
}

function structureVisual(defs: DefLibrary, req: Extract<ModelRequest, { kind: 'structure' }>): SiteVisual {
  const { site, pad, structure } = structureOf(defs, req);
  return generateStructure(defs, site, structure.model, structure.params ?? {}, structure, req.levelGround ? LEVEL_GROUND : undefined, pad);
}

/** A word for all that a mesh is: two hashes of its arrays, their sizes, and which faces have which material. */
function wordOf({ positions, normals, tangents, uvs, masks, indices, groups, materialIds }: BuiltMesh): string {
  let [a, b] = [0x811c9dc5, 0x9e3779b9];
  for (const array of [positions, normals, tangents, uvs, masks, indices]) {
    if (!array) continue;
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const words = new Uint32Array(array.byteOffset % 4 === 0 ? array.buffer : bytes.slice().buffer, array.byteOffset % 4 === 0 ? array.byteOffset : 0, array.byteLength >> 2);
    for (const w of words) {
      a = Math.imul(a ^ w, 0x01000193);
      b = Math.imul(b ^ (w >>> 15) ^ w, 0x85ebca6b) + 0x27d4eb2f;
      b ^= b >>> 13;
    }
  }
  return [a >>> 0, b >>> 0, positions.length, indices.length, ...groups.map((g) => `${materialIds[g.material]}*${g.count}`)].join('/');
}

/** The whole generator, for its models (the worker's side; also what a page without a worker runs). */
export function buildModels(defs: DefLibrary, request: ModelRequest | PersonRequest): BuiltModels {
  if (request.kind === 'structure') return structureVisual(defs, request).models;
  const models: BuiltModels = request.kind === 'person' ? outfitModels(request.outfit, request.open) : partVisual(defs, request.defId).models;
  // (Looks are made of the same few pieces, and what is on a joint is often one of them alone; people have two arms.)
  for (const model of Object.values(models)) if (model.piece || request.kind === 'person') model.same = model.lods.map(wordOf);
  return models;
}

/** Every array of a generator's models, once each, for the message's transfer list: they move, none is copied. */
export function modelsTransfer(models: Record<string, Pick<ModelData, 'lods'>>): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const walk = (value: unknown): void => {
    if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer);
    else if (Array.isArray(value)) for (const v of value) walk(v);
    else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) walk(v);
  };
  for (const model of Object.values(models)) walk(model.lods);
  return [...buffers];
}

/** A part's visual without its geometry: its `pose`, its `lights`, its soot time; `models` is empty of arrays. */
export function hollowPart(defs: DefLibrary, defId: string): PartVisual {
  return withoutGeometry(() => partVisual(defs, defId));
}

/** A structure's visual without its geometry (its `pose`, its lamps). */
export function hollowStructure(defs: DefLibrary, request: Extract<ModelRequest, { kind: 'structure' }>): SiteVisual {
  return withoutGeometry(() => structureVisual(defs, request));
}
