/**
 * createSiteFeature: the launch complexes of the definition library. Every structure of every pad of a site
 * (`padsOf`: the pad list, or the single pad as a list of one) is generated once (generator registry in
 * ./site) and placed in ITS PAD's east / north / up frame on that pad's surface. A pad is a complex of its
 * own: its frame stands at the pad's resolved coordinates, and its arms follow the vessel on that pad.
 *
 *  - Structures are BODY-FIXED shadow casters (drawn into every cascade of their body). An articulated arm
 *    is submitted as a MOVING caster while it swings, so a staggered cascade never holds a stale arm.
 *    Long, low structures (pipe runs) cast only into the cascades that can resolve their shadow; lattice
 *    members cast only into the fine cascades, and a solid stand-in of each lattice casts into the coarse
 *    ones, so the shadow of a mast is a lattice near the camera and a continuous band beyond.
 *  - A structure drawn at LOD 0 casts its shadow from LOD 1 (a shadow map cannot show bolts, treads and
 *    handles, and the every-frame cascades are re-rendered with every caster of the site in them): the
 *    camera's copy casts nothing and a caster copy goes into a shadow-only batch.
 *  - Swing arms and the tail service mast retract when a vessel standing on the pad lights its engines (or
 *    when no vessel stands there); the crew access arm follows the same rule.
 *  - At night the lamp lenses glow and the lamps are registered as local lights.
 */
import type { DefLibrary, LaunchSiteDef, PadDef } from '@/core/contracts/defs';
import type { FrameContext, RenderContext, RenderFeature, ShadowCascadeView } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, quat, v3, type Quat, type Vec3, type Vec3Tuple } from '@/core/math';
import type { InstanceLook, MeshBatch, ModelHandle } from '@/render/core';
import { coreOf, type TemporalFeature } from '@/render/core/coreApi';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { newItemState, rowsMul, stoodBefore, type ItemState } from './instancePose';
import { DEFAULT_LOD_PIXELS, LodSelector } from './lod';
import { registerCoarseTextures } from './materials';
import { hollowStructure, type BuiltModels, type ModelRequest } from './modelBuild';
import { sharedModelSource, type ModelSource } from './modelSource';
import { armFit } from './site/armFit';
import { inGroundTone, regionGravelAlbedo, type MaterialSetRegions } from './site/groundTone';
import { FINE_SHADOW_TEXEL, NEAR_SHADOW_TEXEL, type ArmFit, type SiteState, type SiteVisual } from './site/types';
import { ViewCull } from './viewCull';

export interface SiteFeatureOptions {
  /**
   * Surface height of a pad above the reference radius (default: the pad's resolved `padElevation` when it
   * is a number; a pad whose elevation is 'terrain' needs this resolver, e.g. from the terrain provider).
   */
  padElevation?: (site: LaunchSiteDef, pad: PadDef) => number;
  /**
   * Ground height above the reference radius at a point `east`, `north` metres from the centre of the pad
   * `pad` (e.g. from the terrain provider). With it every structure stands at the height of the ground under
   * its own origin; without it all stand on the pad plane, which is right wherever the terrain is flattened
   * to the pad's elevation across the complex (`PadDef.flatRadius`).
   */
  groundHeight?: (site: LaunchSiteDef, east: number, north: number, pad: PadDef) => number;
  /**
   * Build the earthworks on level ground instead of the site's ground survey (default false): for a caller
   * that draws the site on a level stand-in surface (the vehicle lab's reference sphere), where the real
   * relief the survey describes does not exist.
   */
  levelGround?: boolean;
  /** Camera distance beyond which a site is not drawn, m (default 80 km). */
  drawDistance?: number;
  /**
   * Where the structures' geometry is built (modelSource.ts). Default: the page's worker, shared with the
   * vessel feature (`sharedModelSource`); a unit test or a headless count passes `directModelSource(defs)`.
   */
  models?: ModelSource;
  /**
   * The region tables of a terrain material set (its set.json, as the terrain reads it: ./site/groundTone.ts).
   * Default: the client build's file `<assetsUrl>/terrain/<set>/set.json`; a unit test passes a reader of its own.
   */
  materialSet?: (setId: string) => Promise<MaterialSetRegions>;
  /**
   * The pads this feature has (default every pad of every site). The vehicle lab draws a pad alone with it, to
   * measure what its neighbours cost (vehicle.perf.spec.ts).
   */
  pads?: (site: LaunchSiteDef, pad: PadDef) => boolean;
}

export interface SiteStats {
  /** Sites with at least one pad drawn in the last frame, and the pads drawn. */
  sites: number;
  pads: number;
  /**
   * Pads within the draw distance, whole, and not drawn in the last frame because neither they, their shadows
   * nor their lamps' light can be in the view (nothing of such a pad is posed: `ViewCull`).
   */
  culled: number;
  instances: number;
  triangles: number;
  shadowTriangles: number;
  /** Items drawn with partial (dithered) coverage in the last frame (LOD cross-fades in progress). */
  fading: number;
  /** Instances submitted as moving casters in the last frame (arms in motion). */
  movingInstances: number;
  lights: number;
  updateMs: number;
  /** Pads whose structures were asked for and are still on their way (such a pad is not drawn yet; the feature is not idle). */
  building: number;
  /**
   * Bytes of the structures' geometry written to the GPU in the last frame: what the frame's ONE budget granted
   * the site (`MeshSystem.takeUploadBytes`; with the store's texture writes and every other
   * feature's at most the budget, or one write alone that is larger).
   */
  uploadBytes: number;
}

export interface SiteFeature extends RenderFeature, TemporalFeature {
  readonly stats: SiteStats;
  /** Ids of the sites of the definition library this feature draws (empty before init). */
  siteIds(): string[];
  /** Ids of the pads of a site, first pad first (empty for an unknown site and before init). */
  padIds(siteId: string): string[];
  /** Presentation state of a pad of a site (night, arm positions); `padId` absent = the site's first pad. */
  state(siteId: string, padId?: string): SiteState | undefined;
  /** Pin parts of the state of a pad (labs and tests), `padId` absent = of every pad of the site; null releases it to the automatic rules. */
  override(siteId: string, patch: Partial<SiteState> | null, padId?: string): void;
  /**
   * Ask AHEAD for the textures of the structures of a site's pads (`padId` absent = of every pad of the site;
   * no argument = of every site). Without it a pad's textures are asked for when the pad is first within the
   * draw distance of the camera or of a vessel of the snapshot (a craft on the pad is in the scene, and so is
   * the pad, while the camera is still far). The page is not idle until what was asked for is in. Resolves when the pads
   * can be seen: their structures placed and every map on screen, as its reduced copy where it has one (or reported as
   * not to be had).
   */
  askTextures(siteId?: string, padId?: string): Promise<void>;
}

/**
 * The models of one structure visual: every LOD as a single-LOD model, and the switch sizes. Only the coarsest LOD
 * of each model is written when the structure comes in; a finer one is written (from `built`) when a frame first
 * picks it, and until then the nearest coarser one that is written is drawn in its place (`pending` holds what
 * was picked and is not written: `<model>#<lod>`).
 */
interface StructureModels {
  visual: SiteVisual;
  lods: Record<string, (ModelHandle | null)[]>;
  lodPixels: Record<string, readonly number[]>;
  /** LOD 0's bounding sphere of every model: the LOD selector's measure, as the mesh system states it for a handle. */
  bounds: Record<string, { center: [number, number, number]; radius: number }>;
  built: BuiltModels;
  pending: Set<string>;
  /** The pad of the structure (its count of LODs on their way, `SiteRuntime.pendingLods`). */
  owner: SiteRuntime;
}

/** Bytes a mesh writes (its arrays). */
const meshBytes = (mesh: object): number => {
  let n = 0;
  for (const a of Object.values(mesh)) if (ArrayBuffer.isView(a)) n += a.byteLength;
  return n;
};

interface Placed {
  visual: SiteVisual;
  models: StructureModels;
  /** What is kept of each item the pose emits, in emit order. */
  lodStates: ItemState[];
  /** Origin and orientation in the body-fixed frame. */
  origin: Vec3;
  q: Quat;
  /** Radius about the origin of everything the structure poses, m. */
  reach: number;
}

/**
 * A structure whose whole extent is under this many pixels across is not posed at all (a neighbouring pad's
 * parked car or camera mast from kilometres away: every pad within the draw distance is in the scene, and the
 * per-item work of 25 dressed pads would be paid for specks). Its lamps at night are posed whatever its size.
 */
const MIN_STRUCTURE_PX = 1;
const ORIGIN: [number, number, number] = [0, 0, 0];

/**
 * The cull of a whole pad (`ViewCull`): its bounds are widened by this much for the light of another feature's
 * shadow-casting spot near it (a lander's lamps reach 40 m: a structure of the pad could shadow that light onto
 * ground in the view), and by the reach of the pad's own lamps at night.
 */
const FOREIGN_SPOT_REACH = 100;

/**
 * How far under the pad's plane a shadow of the pad can still land, m (a coast, a valley: the pads stand at
 * most a few hundred metres over the ground round them). The sweep of a pad's bounds along its shadow is the
 * slant to that depth.
 */
const SHADOW_DROP = 500;

/** Under this sine of the sun's elevation at a pad (3 degrees; and at night) its shadow's sweep is unbounded. */
const LOW_SUN_SIN = Math.sin(3 * DEG);

/**
 * `v3.add(o, quat.rotate(q, v))` written into `out`: the same arithmetic in the same order (an item's place is the
 * same to the bit), without the two objects a frame's every item made.
 */
function rotateAdd(out: Vec3, o: Vec3, q: Quat, vx: number, vy: number, vz: number): Vec3 {
  const tx = 2 * (q.y * vz - q.z * vy);
  const ty = 2 * (q.z * vx - q.x * vz);
  const tz = 2 * (q.x * vy - q.y * vx);
  const rx = vx + q.w * tx + (q.y * tz - q.z * ty);
  const ry = vy + q.w * ty + (q.z * tx - q.x * tz);
  const rz = vz + q.w * tz + (q.x * ty - q.y * tx);
  out.x = o.x + rx;
  out.y = o.y + ry;
  out.z = o.z + rz;
  return out;
}

/** `quat.mul(a, b)` written into `out` (not one of its inputs), the same arithmetic. */
function mulInto(out: Quat, a: Quat, bx: number, by: number, bz: number, bw: number): Quat {
  const x = a.w * bx + a.x * bw + a.y * bz - a.z * by;
  const y = a.w * by - a.x * bz + a.y * bw + a.z * bx;
  const z = a.w * bz + a.x * by - a.y * bx + a.z * bw;
  const w = a.w * bw - a.x * bx - a.y * by - a.z * bz;
  out.x = x;
  out.y = y;
  out.z = z;
  out.w = w;
  return out;
}

/**
 * A structure on its way: the worker's arrays (`built`), the generator's functions from its run without
 * geometry (`visual`), and - both in, the buffers written - its models.
 */
interface BuildingStructure {
  request: Extract<ModelRequest, { kind: 'structure' }>;
  visual: SiteVisual | null;
  built: BuiltModels | null;
  models: StructureModels | null;
}

/** One pad of a site: its frame on the body, its structures and its own arm state. */
interface SiteRuntime {
  site: LaunchSiteDef;
  pad: PadDef;
  centre: Vec3;
  up: Vec3;
  east: Vec3;
  north: Vec3;
  /** Height of the pad's surface above the body's radius, m. */
  padHeight: number;
  /** The structures where they stand: null until every one of them is in (a pad is drawn whole or not at all). */
  placed: Placed[] | null;
  /**
   * 'none': nothing of the pad's geometry was asked for (it was never in the scene); 'building': it is on its
   * way; 'ready'; 'failed' (reported once: the pad is not drawn).
   */
  structures: 'none' | 'building' | 'ready' | 'failed';
  /** The pad's structures by `structureKey`, from the asking on. */
  building: Map<string, BuildingStructure>;
  state: SiteState;
  target: { arms: number; crewArm: number };
  seen: boolean;
  override: Partial<SiteState> | null;
  /** The textures of the pad's structures have been asked for (the pad is in the scene): when it can be seen. */
  texturesSeen: Promise<unknown> | null;
  /** Its structures are placed, or could not be built. */
  over: Promise<void>;
  end(): void;
  /** The camera's distance from the pad's centre this frame, m (Infinity: its body is not in the frame). */
  distance: number;
  /**
   * From the placing on: the sphere about `centre` that holds every structure of the pad in any state (`radius`),
   * and the one that holds every place its lamps light (`lampRadius`), m.
   */
  radius: number;
  lampRadius: number;
  /** LODs a frame picked that are not written yet, over every structure of the pad. */
  pendingLods: number;
  /** The pad was culled in the last frame it was within the draw distance (`ViewCull`). */
  culled: boolean;
}

export function createSiteFeature(options: SiteFeatureOptions = {}): SiteFeature {
  const drawDistance = options.drawDistance ?? 80_000;
  let ctx: RenderContext;
  let defs: DefLibrary;
  let batch: MeshBatch;
  /** Shadow casters of the structures in `batch` (never drawn into the G-buffer). */
  let casterBatch: MeshBatch;
  /** Items whose shadow is drawn in the near cascades only. */
  let nearBatch: MeshBatch;
  /** Items whose shadow is drawn in the fine cascades only, and the stand-ins that cast into the coarse ones. */
  let fineBatch: MeshBatch;
  let proxyBatch: MeshBatch;
  /** Stand-ins of low, thin structures: cast only into the coarse cascades that can still resolve them. */
  let proxyNearBatch: MeshBatch;
  /** Simplified casters of dense lattices for the fine cascades (never drawn into the G-buffer). */
  let fineCasterBatch: MeshBatch;
  const sites: SiteRuntime[] = [];
  /** Where the structures' geometry is built (SiteFeatureOptions.models; the page's shared worker from `init` on). */
  let source: ModelSource;
  let lastUt = Number.NaN;
  const lodSelector = new LodSelector();
  const viewCull = new ViewCull();
  /** The kept objects of `prepare`'s every item (a frame's hundreds of items made a dozen objects each). */
  const itemAt: Vec3 = { x: 0, y: 0, z: 0 };
  const itemQ: Quat = { x: 0, y: 0, z: 0, w: 1 };
  const own = new Float64Array(12);
  const rows = new Float64Array(12);
  const prevRows = new Float64Array(12);
  const bodyRows = new Float64Array(12);
  const prevBodyRows = new Float64Array(12);
  const item0: InstanceLook & { fade: number } = {
    // A moving arm too: a cascade captured in turn shows its shadow a few frames late, and as a moving caster not at all.
    bodyFixed: true,
    castShadow: true,
    emissiveScale: 1,
    soot: 0,
    fade: 1,
  };
  const stats: SiteStats = { sites: 0, pads: 0, culled: 0, instances: 0, triangles: 0, shadowTriangles: 0, fading: 0, movingInstances: 0, lights: 0, updateMs: 0, building: 0, uploadBytes: 0 };

  const elevationOf = (site: LaunchSiteDef, pad: PadDef): number => {
    if (options.padElevation) return options.padElevation(site, pad);
    const stated = padLocationOf(site, pad.id).padElevation;
    if (typeof stated === 'number') return stated;
    throw new Error(`site "${site.id}", pad "${pad.id}": padElevation is 'terrain'; pass SiteFeatureOptions.padElevation to resolve it`);
  };

  const buildPad = (site: LaunchSiteDef, pad: PadDef): SiteRuntime => {
    const body = defs.bodies[site.bodyId];
    if (!body) throw new Error(`site "${site.id}": unknown body "${site.bodyId}"`);
    const at = padLocationOf(site, pad.id);
    const up = latLonToDir(at.latDeg * DEG, at.lonDeg * DEG);
    let east = v3.cross({ x: 0, y: 0, z: 1 }, up);
    east = v3.lenSq(east) < 1e-12 ? { x: 0, y: 1, z: 0 } : v3.normalize(east);
    const north = v3.cross(up, east);
    const padHeight = elevationOf(site, pad);
    const centre = v3.scale(up, body.radius + padHeight);
    let end: () => void = () => undefined;
    const over = new Promise<void>((resolve) => (end = resolve));
    return { site, pad, centre, up, east, north, padHeight, placed: null, structures: 'none', building: new Map(), state: { night: 0, arms: 1, crewArm: 1 }, target: { arms: 1, crewArm: 1 }, seen: false, override: null, texturesSeen: null, over, end, distance: Infinity, radius: 0, lampRadius: 0, pendingLods: 0, culled: false };
  };

  /** (A structure is built on the ground where it stands: the placement is part of what it is. Two alike are one.) */
  const structureKey = (s: PadDef['structures'][number]): string => `${s.model}|${JSON.stringify(s.params ?? {})}|${s.offsetEnu.join(',')}|${s.headingDeg}`;

  /**
   * The pad is in the scene, or was asked for: its structures' geometry is asked for (once). NOTHING IS
   * GENERATED ON THE SPOT - the arrays are the worker's (modelBuild.ts), each structure's functions come from
   * its generator run without its geometry, a step of a later frame (`stepPads`).
   */
  /**
   * The ground's tone of each site (./site/groundTone.ts): its region's gravel albedo by the region tables of its
   * body's terrain material set (the set's set.json, the file the terrain reads), or null (the body's own ground,
   * or a body without terrain). Undefined until read; nothing of a site is written before.
   */
  let tones: Map<string, Vec3Tuple | null> | undefined;
  const readTones = async (): Promise<Map<string, Vec3Tuple | null>> => {
    const manifests = new Map<string, Promise<MaterialSetRegions>>();
    const read =
      options.materialSet ??
      (async (setId: string): Promise<MaterialSetRegions> => {
        const r = await fetch(`${ctx.assetsUrl}/terrain/${setId}/set.json`);
        if (!r.ok) throw new Error(`terrain material set "${setId}": set.json HTTP ${r.status}`);
        return (await r.json()) as MaterialSetRegions;
      });
    const manifestOf = (setId: string): Promise<MaterialSetRegions> => {
      let m = manifests.get(setId);
      if (!m) {
        m = read(setId);
        manifests.set(setId, m);
      }
      return m;
    };
    const out = new Map<string, Vec3Tuple | null>();
    for (const site of new Set(sites.map((rt) => rt.site))) {
      const setId = defs.bodies[site.bodyId]?.render.surface?.materialSet;
      const pad = padsOf(site)[0];
      if (!setId || !pad) {
        out.set(site.id, null);
        continue;
      }
      const where = padLocationOf(site, pad.id);
      out.set(site.id, regionGravelAlbedo(await manifestOf(setId), where.latDeg, where.lonDeg));
    }
    return out;
  };

  const askStructures = (rt: SiteRuntime): void => {
    if (rt.structures !== 'none') return;
    rt.structures = 'building';
    rt.pad.structures.forEach((s, index) => {
      const key = structureKey(s);
      if (rt.building.has(key)) return;
      const request = { kind: 'structure' as const, siteId: rt.site.id, padId: rt.pad.id, index, levelGround: options.levelGround === true };
      const structure: BuildingStructure = { request, visual: null, built: null, models: null };
      rt.building.set(key, structure);
      source.build(request).then(
        (models) => {
          structure.built = models;
        },
        (e: unknown) => failed(rt, e),
      );
    });
    if (rt.building.size === 0) place(rt);
  };

  const failed = (rt: SiteRuntime, e: unknown): void => {
    if (rt.structures !== 'building') return;
    rt.structures = 'failed';
    rt.end();
    coreOf(ctx).reportError(`site "${rt.site.id}", pad "${rt.pad.id}": ${e instanceof Error ? e.message : String(e)}`);
  };

  /** A pad with work to do: structures on their way, or LODs a frame picked that are not written yet. */
  const wanted = (rt: SiteRuntime): boolean => rt.structures === 'building' || (rt.structures === 'ready' && rt.pendingLods > 0);

  /**
   * The handle to draw for LOD `lod` of a structure's model: that LOD's once written; until then it is asked for
   * (written by `stepPads` in a later frame) and the nearest coarser written one stands in (the coarsest always is).
   */
  const handleFor = (m: StructureModels, name: string, lod: number): ModelHandle => {
    const list = m.lods[name]!;
    const own = list[lod];
    if (own) return own;
    const key = `${name}#${lod}`;
    if (!m.pending.has(key)) {
      m.pending.add(key);
      m.owner.pendingLods++;
    }
    for (let i = lod + 1; i < list.length; i++) if (list[i]) return list[i]!;
    throw new Error(`site: model "${name}" has no LOD written`);
  };

  /**
   * Once a frame: the next steps of the pads on their way, nearest to the camera first (the pad it looks at), in
   * the frame's share of the page's main thread (ModelSource.step, shared with the vessel feature) and in THE
   * FRAME'S ONE BUDGET OF BYTES HANDED TO THE GPU: the mesh store writes
   * its textures' bands at the frame's beginning, and the site takes what they left (`takeUploadBytes`; the
   * frame's first write always goes, so a mesh larger than the budget is written alone in a frame of its own -
   * the largest, a tower's gratings at LOD 0, 5.2 MB). The GPU process decodes every byte a frame writes
   * (LC-1's 47 MB taken in at once stood half a second in it). In that budget: every structure's
   * functions, then, as the worker's arrays arrive, the coarsest LOD of each of its models - a pad whose
   * structures are all in is placed, and drawn from then on, whole or not at all - and then every finer LOD a
   * frame has picked, one mesh at a time. While a pad's maps are being written the frames are full and its next
   * geometry waits (the nearest pad's textures, asked when it is placed, before a farther pad's structures).
   * The bytes are taken in the step that writes them, so the frame's budget counts exactly what was written (a
   * take refused there ends the site's writes for the frame; the step it ran in counts its least, 0.25 ms).
   */
  /** Bytes written by this frame's `stepPads` (what the frame's budget granted the site, every byte written). */
  let written = 0;
  const stepPads = (frameIndex: number): void => {
    written = 0;
    const meshes = coreOf(ctx).meshes;
    /** Set in a step whose take the frame's budget refused: nothing more of the site's this frame. */
    let full = false;
    /** Take `bytes` of the frame's one budget under `label` (granted bytes are counted in it), or note it is full. */
    const take = (bytes: number, label: string): boolean => {
      if (meshes.takeUploadBytes(bytes, label)) {
        written += bytes;
        return true;
      }
      full = true;
      return false;
    };
    // (Nothing is written before the ground's tone of every site is known: a pad is drawn in its region's tone
    // from its first frame.)
    if (tones === undefined) return;
    const write = (model: BuiltModels[string], lod: number, rt: SiteRuntime): ModelHandle => {
      const tone = tones!.get(rt.site.id) ?? null;
      return meshes.createModel({ name: `${model.name}.lod${lod}`, lods: [model.lods[lod]!], materials: model.materials.map((m) => inGroundTone(m, tone)) });
    };
    for (const rt of sites.filter(wanted).sort((a, b) => a.distance - b.distance)) {
      if (rt.structures === 'ready') {
        // The finer LODs its frames picked, one mesh at a time.
        for (const pl of rt.placed!) {
          const m = pl.models;
          for (const key of [...m.pending]) {
            const [name, lod] = [key.slice(0, key.lastIndexOf('#')), Number(key.slice(key.lastIndexOf('#') + 1))];
            const model = m.built[name]!;
            if (!source.step(frameIndex, () => {
              if (!take(meshBytes(model.lods[lod]!), `site.${model.name}.lod${lod}`)) return;
              const h = write(model, lod, rt);
              if (rt.texturesSeen) void h.requestTextures();
              m.lods[name]![lod] = h;
              m.pending.delete(key);
              rt.pendingLods--;
            }) || full) return;
          }
        }
        continue;
      }
      for (const structure of rt.building.values()) {
        if (structure.visual) continue;
        if (!source.step(frameIndex, () => {
          try {
            structure.visual = hollowStructure(defs, structure.request);
          } catch (e) {
            failed(rt, e);
          }
        })) return;
        if (rt.structures !== 'building') break;
      }
      if (rt.structures !== 'building') continue;
      let whole = true;
      for (const structure of rt.building.values()) {
        if (structure.models) continue;
        const built = structure.built;
        const hollow = structure.visual;
        if (!built || !hollow) {
          whole = false;
          continue;
        }
        let bytes = 0;
        for (const model of Object.values(built)) bytes += meshBytes(model.lods[model.lods.length - 1]!);
        if (!source.step(frameIndex, () => {
          if (!take(bytes, `site.${rt.site.id}.${rt.pad.id}.structure${structure.request.index}`)) return;
          const lods: Record<string, (ModelHandle | null)[]> = {};
          const lodPixels: Record<string, readonly number[]> = {};
          const bounds: StructureModels['bounds'] = {};
          for (const [name, model] of Object.entries(built)) {
            const n = model.lods.length;
            // The coarsest LOD now, the finer ones when a frame picks them.
            lods[name] = model.lods.map((_, i) => (i === n - 1 ? write(model, i, rt) : null));
            lodPixels[name] = model.lodPixels ?? DEFAULT_LOD_PIXELS;
            const b = model.lods[0]!.bounds;
            bounds[name] = { center: [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2], radius: Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2 };
          }
          // (The structure's visual whole again: the functions of the hollow run with the models of the worker's.)
          hollow.models = built;
          structure.models = { visual: hollow, lods, lodPixels, bounds, built, pending: new Set(), owner: rt };
        }) || full) return;
      }
      if (whole) place(rt);
    }
  };

  /** Every structure of the pad is in: each is placed where it stands, and the pad is drawn from the next frame on. */
  const place = (rt: SiteRuntime): void => {
    const { site, pad, centre, up, east, north, padHeight } = rt;
    rt.placed = pad.structures.map((s) => {
      const entry = rt.building.get(structureKey(s))!.models!;
      const h = s.headingDeg * DEG;
      // Model +X = east turned clockwise by the heading, +Y = up, +Z = -(the heading direction).
      const x = v3.sub(v3.scale(east, Math.cos(h)), v3.scale(north, Math.sin(h)));
      const z = v3.neg(v3.add(v3.scale(east, Math.sin(h)), v3.scale(north, Math.cos(h))));
      // On the ground under its own origin (structures on the pad's hardstand share the pad plane).
      const lift = options.groundHeight ? options.groundHeight(site, s.offsetEnu[0], s.offsetEnu[1], pad) - padHeight : 0;
      const origin = v3.add(v3.add(v3.add(centre, v3.scale(east, s.offsetEnu[0])), v3.scale(north, s.offsetEnu[1])), v3.scale(up, s.offsetEnu[2] + lift));
      // The sphere about the origin that holds everything the structure poses, in any state (an arm swings
      // about its hinge: the distance to the hinge plus the model's own reach).
      let reach = 0;
      entry.visual.pose(
        { night: 0, arms: 0, crewArm: 0 },
        (model, pos) => {
          const b = entry.bounds[model];
          if (!b) return;
          reach = Math.max(reach, Math.hypot(pos?.[0] ?? 0, pos?.[1] ?? 0, pos?.[2] ?? 0) + Math.hypot(b.center[0], b.center[1], b.center[2]) + b.radius);
        },
        { arms: false, crewArm: false },
      );
      return { visual: entry.visual, models: entry, lodStates: [], origin, q: quat.fromBasis(x, up, z), reach };
    });
    // The pad's bounds, for its cull: every structure in any state, and every place its lamps light.
    rt.radius = 0;
    rt.lampRadius = 0;
    for (const pl of rt.placed) {
      rt.radius = Math.max(rt.radius, v3.dist(pl.origin, centre) + pl.reach);
      for (const l of pl.visual.lights ?? []) {
        for (const p of l.end ? [l.pos, l.end] : [l.pos]) rt.lampRadius = Math.max(rt.lampRadius, v3.dist(v3.add(pl.origin, quat.rotate(pl.q, v3.fromTuple(p))), centre) + l.range);
      }
    }
    rt.structures = 'ready';
    if (rt.texturesSeen) void requestTextures(rt);
    rt.end();
  };

  const requestTextures = (rt: SiteRuntime): Promise<unknown> => Promise.all((rt.placed ?? []).flatMap((pl) => Object.values(pl.models.lods).flat().map((h) => h?.requestTextures())));

  /**
   * The pad is in the scene (or is asked for ahead): its structures' geometry is asked for, and the textures of
   * every model of them, also of the models that only another state draws - when the geometry is in. Neither
   * is touched at the feature's start (request vehicle-pad-14 for the textures, cold-start for the geometry:
   * from the menu's orbit no pad is in the scene, and nothing is asked for).
   */
  const askTextures = (rt: SiteRuntime): Promise<unknown> => {
    if (!rt.texturesSeen) {
      rt.texturesSeen = rt.over.then(() => requestTextures(rt));
      askStructures(rt);
    }
    return rt.texturesSeen;
  };

  /**
   * Is a vessel of the snapshot within the draw distance of this pad? (Its craft will be looked at from close
   * by.) `fixed` holds the vessels' body-fixed positions of this frame by body, filled on the first question.
   */
  const vesselNear = (rt: SiteRuntime, snapshot: SimSnapshot, fixed: Map<string, Vec3[]>): boolean => {
    let at = fixed.get(rt.site.bodyId);
    if (!at) {
      at = [];
      const body = snapshot.bodies.find((b) => b.id === rt.site.bodyId);
      if (body) for (const v of snapshot.vessels) if (v.bodyId === rt.site.bodyId) at.push(quat.rotateInv(body.qFixedToRoot, v3.sub(v.rRoot, body.rRoot)));
      fixed.set(rt.site.bodyId, at);
    }
    for (const p of at) if (v3.dist(p, rt.centre) <= drawDistance) return true;
    return false;
  };

  /** Is a vessel standing on this pad, is it firing, and what do the pad's arms meet on it? */
  const padActivity = (rt: SiteRuntime, snapshot: SimSnapshot): { occupied: boolean; firing: boolean; fit: ArmFit | null } => {
    const body = snapshot.bodies.find((b) => b.id === rt.site.bodyId);
    if (!body) return { occupied: false, firing: false, fit: null };
    let occupied = false;
    let firing = false;
    let fit: ArmFit | null = null;
    for (const v of snapshot.vessels) {
      if (v.bodyId !== rt.site.bodyId || v.situation !== 'prelaunch') continue;
      const rel = quat.rotateInv(body.qFixedToRoot, v3.sub(v.rRoot, body.rRoot));
      const d = v3.sub(rel, rt.centre);
      const height = v3.dot(d, rt.up);
      if (v3.len(v3.addScaled(d, rt.up, -height)) > rt.pad.flatRadius * 0.25) continue;
      occupied = true;
      // (The vessel's nose up the pad's vertical: a stack standing on its mount.)
      if (!fit && v3.dot(quat.rotateInv(body.qFixedToRoot, quat.rotate(v.q, v3.unitY())), rt.up) > 0.99) fit = armFit(defs, v, height);
      for (const p of v.parts) for (const m of p.modules) if (m.type === 'engine' && (m.thrust > 0 || (m.active && m.throttleActual > 0.01))) firing = true;
    }
    return { occupied, firing, fit };
  };

  const feature: SiteFeature = {
    id: 'site',
    order: 0,
    stats,
    siteIds: () => [...new Set(sites.map((s) => s.site.id))],
    padIds: (id) => sites.filter((s) => s.site.id === id).map((s) => s.pad.id),
    state: (id, padId) => sites.find((s) => s.site.id === id && (padId === undefined || s.pad.id === padId))?.state,
    override(id, patch, padId) {
      const pads = sites.filter((s) => s.site.id === id && (padId === undefined || s.pad.id === padId));
      if (pads.length === 0) throw new Error(padId === undefined ? `site feature: unknown site "${id}"` : `site feature: unknown pad "${padId}" of site "${id}"`);
      for (const rt of pads) rt.override = patch;
    },
    async askTextures(id, padId) {
      await Promise.all(sites.filter((rt) => (id === undefined || rt.site.id === id) && (padId === undefined || rt.pad.id === padId)).map(askTextures));
    },

    init(c) {
      ctx = c;
      defs = c.defs;
      batch = coreOf(c).meshes.createBatch('site');
      casterBatch = coreOf(c).meshes.createBatch('site-casters');
      nearBatch = coreOf(c).meshes.createBatch('site-near');
      fineBatch = coreOf(c).meshes.createBatch('site-fine');
      proxyBatch = coreOf(c).meshes.createBatch('site-shadow-proxies');
      proxyNearBatch = coreOf(c).meshes.createBatch('site-shadow-proxies-near');
      fineCasterBatch = coreOf(c).meshes.createBatch('site-casters-fine');
      registerCoarseTextures(coreOf(c).meshes);
      // Every pad's frame on its body, and NOTHING OF ITS STRUCTURES (the start generated them all on the main
      // thread: 34 structures in 0.28 s for a menu that shows no pad): a pad's geometry and textures are asked
      // for when it is in the scene, or ahead (`askTextures`).
      source = options.models ?? sharedModelSource(defs);
      for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) if (!options.pads || options.pads(site, pad)) sites.push(buildPad(site, pad));
      readTones().then(
        (t) => {
          tones = t;
        },
        (e: unknown) => {
          // (Reported, and the sites drawn in the materials as they are.)
          tones = new Map();
          coreOf(c).reportError(`site: the ground's tone of the sites' regions: ${e instanceof Error ? e.message : String(e)}`);
        },
      );
    },

    prepare(frame: FrameContext) {
      const t0 = performance.now();
      ctx.perf.cpuBegin('site.instances');
      const snapshot = frame.snapshot;
      const dt = Number.isFinite(lastUt) ? Math.max(0, Math.min(60, snapshot.ut - lastUt)) : 0;
      lastUt = snapshot.ut;
      lodSelector.begin(frame);
      viewCull.begin(frame);
      batch.begin(frame);
      casterBatch.begin(frame);
      nearBatch.begin(frame);
      fineBatch.begin(frame);
      proxyBatch.begin(frame);
      proxyNearBatch.begin(frame);
      fineCasterBatch.begin(frame);
      stats.sites = 0;
      stats.pads = 0;
      stats.culled = 0;
      stats.instances = 0;
      // (The pads of one site follow each other in the list.)
      let lastSite: LaunchSiteDef | null = null;
      stats.fading = 0;
      stats.movingInstances = 0;
      const lamps: { pos: Vec3; end: Vec3 | null; dir: Vec3 | null; cone: [number, number] | null; radius: number; castShadow: boolean; intensity: [number, number, number]; range: number }[] = [];
      const vesselsFixed = new Map<string, Vec3[]>();
      for (const rt of sites) {
        const pose = frame.bodies.find((b) => b.id === rt.site.bodyId);
        rt.distance = pose ? v3.dist(pose.cameraFixed, rt.centre) : Infinity;
      }
      stepPads(frame.frameIndex);
      stats.uploadBytes = written;
      for (const rt of sites) {
        const pose = frame.bodies.find((b) => b.id === rt.site.bodyId);
        if (!pose) continue;
        const drawn = v3.dist(pose.cameraFixed, rt.centre) <= drawDistance;
        // In the scene: in the camera's reach, or a vessel is at it while the camera is still on its way.
        if (!rt.texturesSeen && (drawn || vesselNear(rt, snapshot, vesselsFixed))) void askTextures(rt);
        // (A pad whose structures are not all in yet is not drawn: whole or not at all.)
        if (!drawn || !rt.placed) continue;
        // ---- the pad's cull, once for the whole pad: can it, its shadow or its lamps' light be in the view?
        const sinEl = Math.max(-1, Math.min(1, v3.dot(quat.rotate(pose.qFixedToRoot, rt.up), pose.sunDir)));
        const sunEl = Math.asin(sinEl) / DEG;
        const night = rt.override?.night ?? Math.max(0, Math.min(1, (3 - sunEl) / 4));
        const reach = Math.max(rt.radius + FOREIGN_SPOT_REACH, night > 0.05 ? rt.lampRadius : 0);
        const centreRel = v3.add(pose.centerRelCam, quat.rotate(pose.qFixedToRoot, rt.centre));
        const light = frame.shadowDirRoot ?? pose.sunDir;
        const sinLight = v3.dot(quat.rotate(pose.qFixedToRoot, rt.up), light);
        if (!viewCull.visible(centreRel, reach, v3.neg(light), sinLight > LOW_SUN_SIN ? (reach + SHADOW_DROP) / sinLight : Infinity)) {
          stats.culled++;
          if (!rt.culled) {
            // Seen again, it stands as a pad seen for the first time: its arms at their targets, every LOD
            // picked afresh (nothing eases or cross-fades from where it was when it left the view).
            rt.culled = true;
            rt.seen = false;
            for (const pl of rt.placed) pl.lodStates.length = 0;
          }
          continue;
        }
        rt.culled = false;
        stats.pads++;
        if (rt.site !== lastSite) stats.sites++;
        lastSite = rt.site;
        // ---- state
        const act = padActivity(rt, snapshot);
        const st = rt.state;
        st.night = night;
        rt.target.arms = !act.occupied || act.firing ? 1 : 0;
        rt.target.crewArm = rt.target.arms;
        st.fit = act.fit;
        if (!rt.seen) {
          st.arms = rt.target.arms;
          st.crewArm = rt.target.crewArm;
          rt.seen = true;
        }
        const ease = (cur: number, target: number, seconds: number): number => (target > cur ? Math.min(target, cur + dt / seconds) : Math.max(target, cur - dt / seconds));
        st.arms = ease(st.arms, rt.target.arms, 3.5);
        st.crewArm = ease(st.crewArm, rt.target.crewArm, 6);
        if (rt.override) Object.assign(st, rt.override);
        const moving = { arms: rt.override?.arms === undefined && st.arms !== rt.target.arms, crewArm: rt.override?.crewArm === undefined && st.crewArm !== rt.target.crewArm };
        // ---- instances
        const parent = { originRelCam: pose.centerRelCam, q: pose.qFixedToRoot };
        instanceRows(bodyRows, pose.centerRelCam, pose.qFixedToRoot, 1, 1, 1);
        instanceRows(prevBodyRows, pose.prevCenterRelCam, pose.prevQFixedToRoot, 1, 1, 1);
        for (const pl of rt.placed) {
          const lit = st.night > 0.05 && (pl.visual.lights?.length ?? 0) > 0;
          if (!lit && lodSelector.sizePx(rotateAdd(itemAt, parent.originRelCam, parent.q, pl.origin.x, pl.origin.y, pl.origin.z), parent.q, ORIGIN, pl.reach) < MIN_STRUCTURE_PX) continue;
          let item = 0;
          pl.visual.pose(
            st,
            (model, pos, rot, opts) => {
              const state = (pl.lodStates[item++] ??= newItemState());
              const lods = pl.models.lods[model];
              if (!lods) throw new Error(`site: structure posed an unknown model "${model}"`);
              // (Into kept objects: a mesh batch copies what it is given in `add`, and nothing of an item outlives it.)
              const p = pos ? rotateAdd(itemAt, pl.origin, pl.q, pos[0], pos[1], pos[2]) : pl.origin;
              const q = rot ? mulInto(itemQ, pl.q, rot[0], rot[1], rot[2], rot[3]) : pl.q;
              const inst = item0;
              instanceRows(own, p, q, 1, 1, 1);
              rowsMul(rows, bodyRows, own);
              rowsMul(prevRows, prevBodyRows, stoodBefore(state, frame.frameIndex, model, own));
              // (Each field as the batch reads an absent one: casting, emissive x1, no soot, whole.)
              inst.castShadow = opts?.castShadow !== false;
              inst.emissiveScale = opts?.emissive ?? 1;
              inst.soot = opts?.grime || 0;
              inst.fade = 1;
              const target = opts?.shadowProxy ? (opts.fineShadowOnly ? fineCasterBatch : opts.nearShadowOnly ? proxyNearBatch : proxyBatch) : opts?.fineShadowOnly ? fineBatch : opts?.nearShadowOnly ? nearBatch : batch;
              const b0 = pl.models.bounds[model]!;
              const draw = lodSelector.pick(state, lodSelector.sizePxAt(rows[0]! * b0.center[0] + rows[1]! * b0.center[1] + rows[2]! * b0.center[2] + rows[3]!, rows[4]! * b0.center[0] + rows[5]! * b0.center[1] + rows[6]! * b0.center[2] + rows[7]!, rows[8]! * b0.center[0] + rows[9]! * b0.center[1] + rows[10]! * b0.center[2] + rows[11]!, b0.radius), pl.models.lodPixels[model]!, lods.length);
              // (A LOD not written yet is asked for, and the nearest coarser one is drawn until it is in.)
              const solid = handleFor(pl.models, model, draw.solid);
              const crossFading = draw.fading >= 0 && draw.fade > 0.01;
              // An ordinary structure casts from a coarser copy; the thin-structure classes cast what is drawn.
              if (target === batch && inst.castShadow) {
                const caster = handleFor(pl.models, model, Math.min(Math.max(draw.solid, 1), lods.length - 1));
                if (caster === solid && !crossFading) {
                  // The LOD drawn is the LOD that casts: one item, drawn and casting (the batch draws its casters
                  // into the shadow maps as the casters' batch does: the same triangles where they were).
                  batch.addRows(solid, rows, prevRows, 1, inst);
                } else {
                  inst.castShadow = false;
                  batch.addRows(solid, rows, prevRows, 1, inst);
                  inst.castShadow = true;
                  casterBatch.addRows(caster, rows, prevRows, 1, inst);
                }
              } else target.addRows(solid, rows, prevRows, 1, inst);
              if (draw.fading >= 0) stats.fading++;
              if (crossFading) {
                // The LOD that dithers in or out casts nothing: the solid one carries the shadow.
                const fading = handleFor(pl.models, model, draw.fading);
                inst.fade = draw.fade;
                inst.castShadow = false;
                if (fading !== solid) target.addRows(fading, rows, prevRows, 1, inst);
              }
              stats.instances++;
              if (opts?.moving) stats.movingInstances++;
            },
            moving,
          );
          if (st.night > 0.05 && pl.visual.lights) {
            for (const l of pl.visual.lights) {
              const toCam = (p: readonly [number, number, number]): Vec3 => v3.add(parent.originRelCam, quat.rotate(parent.q, v3.add(pl.origin, quat.rotate(pl.q, v3.fromTuple(p)))));
              const rel = toCam(l.pos);
              const end = l.end ? toCam(l.end) : null;
              const dir = l.dir ? v3.normalize(quat.rotate(parent.q, quat.rotate(pl.q, v3.fromTuple(l.dir)))) : null;
              lamps.push({ pos: rel, end, dir, cone: l.cone ?? null, radius: l.radius ?? 0, castShadow: !!l.castShadow, intensity: [l.intensity[0] * st.night, l.intensity[1] * st.night, l.intensity[2] * st.night], range: l.range });
            }
          }
        }
      }
      batch.finish();
      casterBatch.finish();
      nearBatch.finish();
      fineBatch.finish();
      proxyBatch.finish();
      proxyNearBatch.finish();
      fineCasterBatch.finish();
      stats.lights = 0;
      for (const l of lamps) {
        if (l.end) frame.lights.push({ kind: 'capsule', posRelCam: l.pos, endRelCam: l.end, intensity: l.intensity, range: l.range, radius: l.radius });
        else if (l.dir) frame.lights.push({ kind: 'spot', posRelCam: l.pos, dirRelCam: l.dir, cone: l.cone ?? [0, Math.PI / 4], intensity: l.intensity, range: l.range, radius: l.radius, ...(l.castShadow ? { castShadow: true } : {}) });
        else frame.lights.push({ kind: 'point', posRelCam: l.pos, intensity: l.intensity, range: l.range, radius: l.radius });
        stats.lights++;
      }
      ctx.perf.cpuEnd('site.instances');
      stats.building = sites.reduce((n, rt) => n + (rt.structures === 'building' ? 1 : 0), 0);
      stats.updateMs = performance.now() - t0;
    },

    drawGBuffer(_frame, pass) {
      // (The shadow stand-ins are never drawn here.)
      batch.drawGBuffer(pass);
      nearBatch.drawGBuffer(pass);
      fineBatch.drawGBuffer(pass);
      stats.triangles = batch.stats.triangles + nearBatch.stats.triangles + fineBatch.stats.triangles;
    },

    drawShadow(_frame, pass, cascade: ShadowCascadeView) {
      // (`batch` holds the items whose drawn LOD is the one that casts.)
      batch.drawShadow(pass, cascade);
      casterBatch.drawShadow(pass, cascade);
      if (cascade.texelSize <= NEAR_SHADOW_TEXEL) nearBatch.drawShadow(pass, cascade);
      if (cascade.texelSize <= FINE_SHADOW_TEXEL) {
        fineBatch.drawShadow(pass, cascade);
        fineCasterBatch.drawShadow(pass, cascade);
      } else {
        proxyBatch.drawShadow(pass, cascade);
        if (cascade.texelSize <= NEAR_SHADOW_TEXEL) proxyNearBatch.drawShadow(pass, cascade);
      }
      stats.shadowTriangles = batch.stats.shadowTriangles + casterBatch.stats.shadowTriangles + nearBatch.stats.shadowTriangles + fineBatch.stats.shadowTriangles + fineCasterBatch.stats.shadowTriangles + proxyBatch.stats.shadowTriangles + proxyNearBatch.stats.shadowTriangles;
    },

    // (Busy while a pad that was asked for is on its way: a picture is not taken of a scene whose pad is not in.)
    // (Also while a pad near the camera has its finer LODs on their way.)
    isIdle: () => !sites.some(wanted) && coreOf(ctx).meshes.isIdle(),

    /**
     * Frame-exact capture: every LOD is chosen afresh from where the camera stands (no
     * hysteresis, no cross-fade in progress), and arms that were easing stand at their targets.
     */
    resetTemporal() {
      for (const rt of sites) {
        for (const pl of rt.placed ?? []) pl.lodStates.length = 0;
        rt.state.arms = rt.target.arms;
        rt.state.crewArm = rt.target.crewArm;
      }
    },

    dispose() {
      batch.destroy();
      casterBatch.destroy();
      nearBatch.destroy();
      fineBatch.destroy();
      proxyBatch.destroy();
      proxyNearBatch.destroy();
      fineCasterBatch.destroy();
      // (Every structure whose buffers were written, placed or not.)
      for (const rt of sites) {
        // (The LODs never picked were never written.)
        for (const structure of rt.building.values()) if (structure.models) for (const h of Object.values(structure.models.lods).flat()) h?.destroy();
        rt.structures = 'failed';
      }
      sites.length = 0;
    },
  };
  return feature;
}
