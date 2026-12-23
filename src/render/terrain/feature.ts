/**
 * createTerrainFeature: the terrain RenderFeature. For every body with BodyDef.terrain and a baked tile set
 * it runs the quadtree selection per LOD observer, streams tiles through the worker pool, and draws the
 * terrain, the far sea-level sheet and (rocks.ts) the rock field into the G-buffer and the sun shadow
 * cascades.
 */
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import { MATERIAL_ID, RENDER_FORMATS, type BodyPose, type FrameContext, type RenderContext, type RenderFeature, type ShadowCascadeView } from '@/core/contracts/render';
import { TILE_LAYER, type TileManifest, type TileSource, type TileSourceSpec } from '@/core/contracts/terrain';
import { dirToTile, latLonToDir, type TileKey } from '@/core/geo/cubeSphere';
import { DEG, mat3, quat, v3, type Mat3, type Vec3 } from '@/core/math';
import { coreOf, frustumTangents, lensShiftOf, MAX_BODIES, PipelineSet, type SceneBindings, type TemporalFeature, type Tracked } from '@/render/core';
import { TERRAIN_QUALITY } from './quality';
import type { TerrainAuthority } from '@/terrain';
import { createTileSource } from '@/terrain/tileSource';
import { createGridMesh, GRID_VERTEX_LAYOUT, type GridMesh } from './gridMesh';
import { loadLowResAlbedo, srgbToLinear } from './lowResAlbedo';
import { capMaxLevel, capMorph, capRise, fitLensScale, GRID_QUADS, GRID_VERTS, GroundSpeed, LENS_SETTLED_WANTS, levelRange, lodK, morphWindow, POOL_LOW, selectionK, smooth01, warpLevelCap, type ReliefFloor } from './lod';
import { buildMaterialUniform, createNoiseTexture, loadMaterialSet, MATERIAL_SCALES_FLOAT, materialRegions, materialScalesFor, readSurfaceParams, regionTableOf, type GroundTable, type MaterialSet, type SiteGroundPlan, type SurfaceParams } from './materials';
import { BodyQuadtree, TILE_READY, type DrawItem, type LodObserverFixed, type SelectParams, type TileNode, type ViewFrustum } from './quadtree';
import { CoverRenderer, loadLeafAtlas, type CoverBodyInfo, type CoverOptions, type CoverPipelines, type CoverSite } from './cover';
import { buildRecordConstants, type RecordContext, type SiteDisc } from './records';
import { prefetchRests, PREFETCH_REST_STEP, sameView, WALK_WHY, type KeptView, type PrefetchRest } from './rest';
import { RockRenderer, type RockPipelines } from './rocks';
import { BODY_UNIFORM_BYTES, MAX_OBSERVERS, RECORD_BYTES, RECORD_FLOATS, TERRAIN_SHADOW_WGSL, TILE_FRAME_BYTES, TILE_FRAME_FLOATS } from './shaders/common';
import { regolithBrdfWgsl, TERRAIN_BRDF_WGSL } from './shaders/lighting';
import { padPlacements, placePads, type PadPlacement } from './sitePlan';
import { DETAIL_SCALES, MATERIAL_UNIFORM_FLOATS, TERRAIN_GBUFFER_WGSL, TERRAIN_WATER_WGSL } from './shaders/surface';
import { DEFAULT_STREAMER_OPTIONS, TileStreamer, type PoolDemand, type StreamBody, type StreamerOptions, type StreamStats } from './streamer';
import { fetchTileSourceSpec, listTileSets } from './tileSourceSpec';
import type { BoundSphere } from './tileMath';

/** Supplies the main-thread height authority (the one the simulation uses, so rocks and collision agree). */
export type TerrainProviderFactory = (ctx: RenderContext) => TerrainAuthority | Promise<TerrainAuthority>;

export interface TerrainFeatureOptions {
  id?: string;
  order?: number;
  streamer?: Partial<StreamerOptions>;
  /**
   * Where the feature reads tiles from, on the main thread and in its workers alike (`createTileSource` of
   * src/terrain). Default: the plain files of `RenderContext.tilesUrl`
   * (`{ kind: 'fetch', baseUrl: ctx.tilesUrl }`). A `pack` spec streams from packs; give the height
   * authority of `terrainProviderFactory` a source of the same spec, so that what is drawn and what is
   * collided with are the same bytes.
   */
  tileSource?: TileSourceSpec;
  /**
   * THE PAGE'S READER HAS WHAT IT IS TO ANSWER FROM (the app: the boot pack is with the reader). The start waits
   * for it IN FRONT OF ITS FIRST READ THROUGH THE READER and not earlier: the manifests, the bodies' colour
   * maps, the workers' first reads (level 0 of each body) and the root tiles come behind it; the BRDF chunks,
   * the layouts and every pipeline, the pools, the mip pipelines, the workers' script, the buffers, the meshes,
   * the noise volume, the list of the sets the source serves and the material sets (plain files of the page's
   * assets) are made or asked for beside it. The height authority is asked for at the start's first step and
   * waited for at the same place: a factory that itself waits for the reader holds nothing else either.
   * Default: no wait.
   */
  readerReady?: Promise<void>;
  /** Levels 0..pinLevel of every body are always resident (default 2). */
  pinLevel?: number;
  /** Levels up to this one are loaded ahead for a body the camera is within 16 radii of (default 3). */
  preloadLevel?: number;
  /** Draw the rock field (default true). */
  rocks?: boolean;
  /** Draw the ground cover: tussocks, shrubs, trees, loose stones (default true). */
  cover?: boolean;
  /**
   * Leave the rock draws to the companion feature `TerrainFeature.rocks` (default false: the terrain feature
   * draws them in its own hooks). Performance attribution times every feature's hooks in passes of their
   * own, so a lab that adds the companion gets the rocks' G-buffer and shadow cost as measured lines
   * (`<id>-rocks.gbuffer`, `<id>-rocks.shadow`). The ground cover is then left to `TerrainFeature.cover` in
   * the same way (`<id>-cover.gbuffer`, `<id>-cover.shadow`).
   */
  rocksSeparate?: boolean;
}

export interface TerrainBodyStats {
  /** Tiles (whole or by quadrants) of the last camera selection, and how many of them are in view. */
  selected: number;
  visible: number;
  waterTiles: number;
  /** Tiles drawn into shadow cascades this frame. */
  casters: number;
  deepestLevel: number;
  /** Fractional warp cap and the ground speed per wall-clock second it follows (m/s). */
  cap: number;
  groundSpeed: number;
  fading: number;
  nodes: number;
  K: number;
}

/** The last settled view of a surface with a vessel on it, kept resident while the camera is in the map view. */
interface ParkedView {
  /** The camera of that view (body-fixed), its frustum and its K. */
  eye: LodObserverFixed;
  frustum: ViewFrustum;
  K: number;
  /** Where the vessel observer nearest to the eye stood (body-fixed): the view is dropped when it has left. */
  anchor: Vec3;
}

export interface TerrainDebug {
  /**
   * selectMs = CPU time of the frame's LOD selection (every body, what is drawn); prefetchMs = time of the
   * request-only passes that ran in the same frame (two frames in eight: 2 s ahead, predicted impact).
   */
  stats(): {
    stream: StreamStats;
    bodies: Record<string, TerrainBodyStats>;
    records: number;
    instances: number;
    selectMs: number;
    prefetchMs: number;
    /**
     * Factor on the split distances that fits the view into the tile pools (1 = the full ranges of the
     * render height, lod.ts `fitLodScale`) and the live demand it is fitted to.
     */
    lodScale: number;
    demand: PoolDemand;
    /**
     * Main-thread time of the last frame, ms: `hooks` = everything the feature did (prepare and every draw
     * hook); its parts: `stream` (requests, dispatch, uploads; `upload` of it is the tile uploads), `build`
     * (records, instance lists, uniforms), `rocks` (rock lists of prepare and of the shadow hooks), `shadow`
     * (caster walks and draws of the terrain), `gbuffer`. `hooks - upload` is what the budget line
     * "quadtree + cascades" covers; uploads have their own line.
     *
     * THE PREPARE HOOK'S OWN BREAKDOWN (what the app's timer books as
     * `terrain.prepare`): `prepare` = the whole hook, and its parts, which add up to it: `select` (the camera
     * selections of every body), `prefetch` (the request-only passes), `stream` (as above, `upload` of it),
     * `records` (the tiles' records and camera rows), `lists` (the draw lists nearest first, the body
     * uniforms, the buffer writes), `rocksPrepare`, `coverPrepare`. `shadow` is the casters of every cascade
     * drawn in the frame. `uploads` = tiles uploaded in the frame (a count, not a time). `walked` = bodies
     * whose camera selection was walked in the frame (the others' stood: a view at rest keeps its selection),
     * and `walkWhy` = why the body nearest to the camera was walked (`WALK_WHY`; 0 = it was not). `upFind`,
     * `upWrite`, `upImage`, `upTile`, `upMips`, `upSubmit` = the frame's upload pass by part (they add up to
     * `upload`; streamer.ts `StreamStats.lastUpload...Ms`) and `upLooked` = the arrivals it looked at (a count).
     * `pending` = the tiles the camera selection of the body nearest to the camera wanted and did not hold.
     */
    cpu: { hooks: number; stream: number; upload: number; build: number; rocks: number; cover: number; shadow: number; gbuffer: number; prepare: number; select: number; prefetch: number; records: number; lists: number; rocksPrepare: number; coverPrepare: number; uploads: number; walked: number; walkWhy: number; upFind: number; upWrite: number; upImage: number; upTile: number; upMips: number; upSubmit: number; upLooked: number; pending: number };
    /** Bytes of the detail material arrays of every body. */
    materialBytes: number;
    /** Rock field: instances listed, chunks held, triangles; `unbuilt` = chunks within the camera's range still being gathered (they draw what they held). */
    rocks: { instances: number; chunks: number; triangles: number; unbuilt: number };
    /**
     * Ground cover: instances in this frame's lists (shadow lists included), chunks held, triangles of the
     * G-buffer lists; `unbuilt` = chunks of the view not built yet, `fading` = chunks still fading in.
     */
    cover: { instances: number; chunks: number; triangles: number; unbuilt: number; fading: number };
  };
  /** Delay every tile by `ms` between the worker and the upload (tests of late streaming). */
  setStreamDelay(ms: number): void;
  /**
   * Upload budget per frame: tiles and milliseconds (default 8 tiles, 2 ms: StreamerOptions). A loading screen
   * may raise it while nobody watches the frames and must set it back.
   */
  setUploadBudget(tiles: number, ms: number): void;
  /**
   * Switch geomorphing and fade-ins off (tiles then pop in and out): the control experiment that shows the
   * pop detector of the browser specs is not blind. Never used by the app.
   */
  setMorphEnabled(on: boolean): void;
  /** Draw the rock field or not (performance attribution: the rocks' share is the difference). */
  setRocksEnabled(on: boolean): void;
  /** Draw the ground cover or not. */
  setCoverEnabled(on: boolean): void;
  /**
   * Measurement switches of the ground cover (what each part costs): the kinds that are drawn (ids of the
   * set's `cover.kinds`; null = all), whether the cover casts shadows, whether leaf sprays are tested for
   * coverage (off: the cards are drawn whole).
   */
  setCoverOptions(o: Partial<CoverOptions>): void;
  /** Cast sun shadows (terrain, rocks and cover) or not: which shadow in a picture is the terrain's own. */
  setShadowCasting(on: boolean): void;
  /**
   * The instance of a kind of ground cover (id of the set's `cover.kinds`) nearest to a point of the ground,
   * among the chunks built around the camera: its place, footprint radius, height, the height of the ground
   * at its foot above the reference radius, and its distance from the point (m). Null when none is built.
   */
  nearestCover(bodyId: string, kindId: string, latDeg: number, lonDeg: number): { latDeg: number; lonDeg: number; radiusM: number; heightM: number; groundM: number; distanceM: number } | null;
  /** The main-thread height authority. */
  provider(): TerrainAuthority;
  /** READY tiles of a level, nearest to a point first (at most `limit`). */
  readyTiles(bodyId: string, level: number, latDeg: number, lonDeg: number, limit: number): TileKey[];
  /** Deepest READY tile containing a point, or null. */
  readyTileAt(bodyId: string, latDeg: number, lonDeg: number, maxLevel?: number): TileKey | null;
  /** Is the ground at a body-fixed direction drawn as fine as the latest camera selection wants it there? */
  settledAt(bodyId: string, dir: Vec3): boolean;
  /** Read back a READY tile's GPU data: 65 x 65 heights; and for tiles with image data the albedo (sRGB bytes, rgba) and aux (rg) texels. */
  readTile(bodyId: string, key: TileKey): Promise<{ heights: Float32Array; albedo: Uint8Array | null; aux: Uint8Array | null; normal: Uint8Array }>;
  /** Ids of the bodies drawn. */
  bodies(): string[];
  /**
   * What the latest camera selection of a body wants and has, per level
   * 0..maxRenderLevel: `wanted[l]` = tiles of level l the selection uses (drawn, parents of drawn tiles, and
   * tiles it asked for), `resident[l]` = those of them that are READY; `wantedLevel` = the deepest level
   * wanted, `residentLevel` = the deepest level down to which every wanted tile is resident. A tile that was
   * given up for want of a pool layer is not wanted until it is retried. Null for a body that is not drawn.
   * One walk over the body's nodes: cheap enough for every frame of a loading screen.
   */
  residency(bodyId: string): { wantedLevel: number; residentLevel: number; wanted: number[]; resident: number[] } | null;
  /** Ground plans the body's material holds: one per pad of its sites, at most MAX_SITES (sitePlan.ts). For tests. */
  groundPlans(bodyId: string): number;
  /**
   * The material set of every body: how many detail scales (from the coarsest) the last frame's camera could
   * show (`needed`), were asked for, are in the textures and are shown; the leaf atlas of its ground cover
   * ('none' = the set has none); and what was read of the set so far (files, bytes; `set.json` included).
   */
  materials(): Record<string, { needed: number; asked: number; in: number; shown: number; leaves: 'none' | 'waiting' | 'asked' | 'in'; files: number; bytes: number }>;
}

export interface TerrainFeature extends RenderFeature, TemporalFeature {
  readonly debug: TerrainDebug;
  /** With `rocksSeparate`: the feature that draws the rock field (add it after this one); else null. */
  readonly rocks: RenderFeature | null;
  /** With `rocksSeparate`: the feature that draws the ground cover (add it after this one); else null. */
  readonly cover: RenderFeature | null;
  /**
   * A VIEW OF A BODY'S GROUND IS COMING (the menu's transit to a pad, a launch, a seat on a landed craft): ask
   * for its material set now, ahead of the camera: the whole of it, or its `scales` coarsest detail scales. The feature starts with a set's `set.json`
   * alone and reads its layers (12 and 17 MB for the two bodies of the game) by scale, coarse first, when the
   * camera comes within the distance at which a scale begins to show; without this call a cut to the ground
   * finds the feature busy (`isIdle()` false) until they are in. Resolves when what was asked for is in its
   * textures and shown; frames must be running (layers go into their arrays a few a frame). Rejects when a
   * file of the set cannot be read, or for a body the feature does not draw.
   */
  requestMaterials(bodyId: string, scales?: number): Promise<void>;
  /**
   * The camera goes down to a craft whose pilot waits for it (true from frame to frame while it does): the view is asked
   * for several levels at once, not one per round trip, and the ground by the craft before everything else.
   */
  setArriving(on: boolean): void;
}

interface BodyState {
  id: string;
  def: BodyDef;
  tree: BodyQuadtree;
  stream: StreamBody;
  recordCtx: RecordContext;
  params: SurfaceParams;
  set: MaterialSet;
  albedoAt: (dir: Vec3) => [number, number, number];
  /** The set's region table and its region (the ground of another place: its rocks' albedo, its cover), or null. */
  groundTable: GroundTable | null;
  /**
   * The pads of the body whose centre is placed, by slot: as the tiles' records see them (`pads`, the array of
   * `recordCtx`) and as the ground cover does (`sites`: nothing of it stands on a plan). `padsWaiting` are the
   * pads that stand at the natural height of their centre while the authority does not hold the body
   * (placeBodyPads); `groundPlans` counts the plans in the material uniform, placed or waiting.
   */
  pads: SiteDisc[];
  sites: CoverSite[];
  padsWaiting: PadPlacement[];
  groundPlans: number;
  landcover: TileManifest['layers'][string] | undefined;
  /**
   * THE SET'S LAYERS ARRIVE WHEN A VIEW NEEDS THEM (materials.ts: the set is made from its `set.json` alone).
   * `scalesNeeded` = how many detail scales (from the coarsest) the camera of the last frame could show of
   * this body; `scalesShown` = how many the material uniform lets in (it follows `set.scalesIn`, half a second
   * a scale; the feature is busy until it has reached what is needed). `groundReach` = within which distance
   * of the ground something else carries a scale: the rock field the near layers, the ground cover the leaf
   * atlas (read with the far layers). `leaves`: the atlas of the set's ground cover: 'none' = the set has
   * none; else not asked for, on its way, in.
   */
  scalesNeeded: number;
  scalesShown: number;
  groundReach: number[];
  leaves: 'none' | 'waiting' | 'asked' | 'in';
  materialBuffer: GPUBuffer;
  uniform: GPUBuffer;
  uniformData: Float32Array<ArrayBuffer>;
  tileGroup: GPUBindGroup;
  surfaceGroup: GPUBindGroup | null;
  surfaceVersion: number;
  hasOcean: boolean;
  seaLevel: number;
  /** Levels up to the preload level are drawn within RELIEF_RADII radii, whatever their size on screen. */
  relief: ReliefFloor;
  /** Per frame. */
  frameIndex: number;
  bodyIndex: number;
  rot: Mat3;
  centre: Vec3;
  prevRot: Mat3;
  prevCentre: Vec3;
  prevCamFixed: Vec3 | null;
  /** Ground speed of the camera and of the frame's other observers (by their place in the list), for their warp caps. */
  speedTrack: GroundSpeed;
  observerTracks: { prev: Vec3 | null; track: GroundSpeed }[];
  speed: number;
  velFixed: Vec3;
  /** Warp cap of the camera (the other observers carry their own). */
  cap: number;
  /** Per level, for this frame: the morph floor of the warp cap and 1 / range(level). */
  capMorph: Float32Array;
  invRange: Float32Array;
  K: number;
  /** K the smoothed `K` is heading for (full K of the render height times the pool fit). */
  targetK: number;
  pinNear: boolean | null;
  /** After a cut (and at the start): ask for the whole chain of tiles under the view until one selection wants nothing. */
  eager: boolean;
  /** Prefetch passes that are due (bit 1: two seconds ahead, bit 2: the impact point), and for how many frames the next one has been moved. */
  prefetchDue: number;
  prefetchLate: number;
  /** By kind of pass (0: ahead of the camera, 1: over the impact point): the pass that last asked for nothing, else null. */
  prefetchRest: [PrefetchRest | null, PrefetchRest | null];
  /** The view the camera selection was last walked for, when it can stand for the next frame; else null. */
  kept: KeptView | null;
  /** Why the last walk could not be kept (WALK_WHY: wanted, eager, fading), and why this frame's selection was walked (or `kept`). */
  unkept: number;
  walkWhy: number;
  /** Tiles the last camera selection wanted that were not resident (0 for a kept selection): lod.ts `selectionK`. */
  pending: number;
  parked: ParkedView | null;
  observers: LodObserverFixed[];
  lists: { full: [number, number]; quad: [number, number]; waterFull: [number, number]; waterQuad: [number, number] };
  stats: TerrainBodyStats;
}

const MAX_INSTANCES = 1 << 16;
/** The second selection pass (prefetch) runs every this many frames. */
const PREFETCH_EVERY = 8;
/** A prefetch pass that falls on a frame with tiles to upload is moved by at most this many frames. */
const PREFETCH_LATE_FRAMES = 3;
/** A request-only pass runs only while the pools have this many layers a tile held ahead could take (PoolDemand.room). */
const AHEAD_ROOM = 32;
/** A frame that uploaded tiles copies no layer of a material set, for at most this many frames in a row. */
const MATERIAL_WAIT_FRAMES = 8;
/** A camera that moved less than this share of its distance to the vessel in a frame is a settled view (worth parking). */
const PARK_STEP = 0.02;
/** The parked view is dropped when its vessel has moved this far, m. */
const PARK_REACH = 150;
/** Distance (in body radii) within which the preload level is resident and drawn: the whole-body shadow cascade then casts from tiles with quads of about three of its texels. */
const RELIEF_RADII = 16;
/** Fade-in used for a few seconds after a camera cut, s (there is no continuity to protect right after a cut). */
const FAST_FADE_SECONDS = 0.12;
const FAST_FADE_WINDOW = 3;
const FADE_SECONDS = 0.35;
/** A detail scale whose layers have arrived is let in over this long, s (at once right after a camera cut). */
const SCALE_FADE_SECONDS = 0.5;
/** Layers of a material set copied into their arrays per frame at the default upload budget (they scale with it). */
const MATERIAL_LAYERS_PER_FRAME = 2;

/** The start gives the thread away when it has held it for this long, ms: no task of the start is a long one (50 ms). */
const START_SLICE_MS = 8;

/** A turn of the event loop: the rest of the caller runs in a task of its own (a message, not a timer: no clamp of 4 ms). */
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });

const mat3Columns = (m: Readonly<Mat3>, out: Float32Array, o: number): void => {
  out[o] = m[0];
  out[o + 1] = m[3];
  out[o + 2] = m[6];
  out[o + 4] = m[1];
  out[o + 5] = m[4];
  out[o + 6] = m[7];
  out[o + 8] = m[2];
  out[o + 9] = m[5];
  out[o + 10] = m[8];
};

export function createTerrainFeature(ctx: RenderContext, terrainProviderFactory: TerrainProviderFactory, options: TerrainFeatureOptions = {}): TerrainFeature {
  const device = ctx.device;
  const pinLevel = options.pinLevel ?? 2;
  const preloadLevel = options.preloadLevel ?? 3;
  const bodies: BodyState[] = [];
  let streamer: TileStreamer;
  let provider: TerrainAuthority;
  // One description of the tile source for the main thread and the workers; the main thread's source reads
  // what the feature itself needs (manifests, the low-resolution colour map, the cover's land-cover tiles).
  const sourceSpec = options.tileSource ?? fetchTileSourceSpec(ctx.tilesUrl);
  let tiles: TileSource;
  let rocks: RockRenderer | null = null;
  let cover: CoverRenderer | null = null;
  // THE PIPELINES ARE A SET OF THE CORE'S (`PipelineSet`, src/render/core/shaders/pipelineSet.ts): added in
  // `init`, created ahead and asynchronously, never built by a frame. A frame asks `ready()`; when it says
  // yes the frame takes the pipelines (`get()` creates nothing then) and KEEPS them, and a frame that is told
  // no draws with the ones it kept: nothing of the terrain before the first build, the ground in its look of
  // a moment ago while a pipeline is created again for a replaced chunk (another feature's start, a change of
  // the quality level). The feature is busy until the set has settled.
  let pipes: PipelineSet;
  let gbufferPipeline: Tracked<GPURenderPipeline>;
  let waterPipeline: Tracked<GPURenderPipeline>;
  let shadowPipeline: Tracked<GPURenderPipeline>;
  let groundNow: GPURenderPipeline | null = null;
  let waterNow: GPURenderPipeline | null = null;
  let casterNow: GPURenderPipeline | null = null;
  /** Once a frame: take the pipelines when every one of the set is current (and start what is missing when not). */
  const takePipelines = (): void => {
    if (!pipes.ready()) return;
    groundNow = gbufferPipeline.get();
    waterNow = waterPipeline.get();
    casterNow = shadowPipeline.get();
    rocks?.takePipelines();
    cover?.takePipelines();
  };
  let tileLayout: GPUBindGroupLayout;
  let surfaceLayout: GPUBindGroupLayout;
  let emptyGroup: GPUBindGroup;
  let nearField: SceneBindings;
  let fullMesh: GridMesh;
  let quadMesh: GridMesh;
  let recordBuffer: GPUBuffer;
  let instanceBuffer: GPUBuffer;
  let tileSampler: GPUSampler;
  let noiseView: GPUTextureView;
  // A resident tile has one slot in both record buffers: its layer in the height pool. The constants go up
  // once, when the tile is first drawn; the two camera-dependent rows of the tiles in use go up every frame.
  let slots = 0;
  let records: Float32Array<ArrayBuffer>;
  let tileFrames: Float32Array<ArrayBuffer>;
  let tileFrameBuffer: GPUBuffer;
  let recordDirty: [number, number] = [Infinity, -1];
  let frameDirty: [number, number] = [Infinity, -1];
  let recordsUsed = 0;
  const instances = new Uint32Array(MAX_INSTANCES);
  // Scratch lists of buildBody: whole tiles, quadrants, and the same for the sea sheet.
  const listScratch = [new Uint32Array(MAX_INSTANCES >> 2), new Uint32Array(MAX_INSTANCES >> 2), new Uint32Array(MAX_INSTANCES >> 2), new Uint32Array(MAX_INSTANCES >> 2)];
  const listCount = [0, 0, 0, 0];
  // The visible tiles of a body, to be drawn nearest first: instance word, list (0 whole, 1 quadrant; + 2 with a sea sheet), distance.
  const visWord = new Uint32Array(MAX_INSTANCES >> 2);
  const visList = new Uint8Array(MAX_INSTANCES >> 2);
  // Sort keys: the distance in eighths of a metre, times 65,536, plus the index (a plain numeric sort then orders by distance).
  const visKey = new Float64Array(MAX_INSTANCES >> 2);
  let instanceCount = 0;
  let frameIndex = 0;
  // After resetTemporal: the frame index of the last selection before it (SelectParams.resume), for one frame.
  let resumeFrame: number | undefined;
  let initialised = false;
  let overflowReported = false;
  let fastFadeUntil = -1;
  /** The camera is on its way down to a craft (setArriving). */
  let arriving = false;
  // After resetTemporal: a detail scale that is in is shown at once (settleMaterials), for one frame.
  let snapMaterials = false;
  // Seconds of rendered frames: the clock of the fade-ins. (FrameContext.realTime stands still while a
  // deterministic screenshot is taken; a tile that arrives then must still relax.)
  let clock = 0;
  let morphEnabled = true;
  let rocksEnabled = true;
  let coverEnabled = true;
  let castEnabled = true;
  let selectMs = 0;
  let prefetchMs = 0;
  // Fit of the view into the tile pools (lod.ts fitLodScale): factor on K, and the demand it was fitted to.
  let lodScale = 1;
  let demand: PoolDemand = { tiles: 0, images: 0, ratio: 0, room: 0 };
  const cpu = { hooks: 0, stream: 0, upload: 0, build: 0, rocks: 0, cover: 0, shadow: 0, gbuffer: 0, prepare: 0, select: 0, prefetch: 0, records: 0, lists: 0, rocksPrepare: 0, coverPrepare: 0, uploads: 0, walked: 0, walkWhy: 0, upFind: 0, upWrite: 0, upImage: 0, upTile: 0, upMips: 0, upSubmit: 0, upLooked: 0, pending: 0 };
  // Time of the frame's tile records (the first pass of buildBody over every body), ms.
  let recordsMs = 0;
  let uploadedBefore = 0;
  // Time of the frame's prepare and of all its draw hooks so far, ms.
  let prepareMs = 0;
  let drawMs = 0;
  const casterScratch: DrawItem[] = [];
  const cascadeA = new Float64Array(9);
  const cascadeB = new Float64Array(3);

  // NO TASK OF THE START IS A LONG ONE: between two pieces of its own work (a pool, a mesh, a slab of the noise
  // volume, rows of a body's colour map, a body) the start gives the thread away once it has held it for
  // START_SLICE_MS.
  let sliceFrom = 0;
  const between = async (): Promise<void> => {
    if (performance.now() - sliceFrom < START_SLICE_MS) return;
    await nextTurn();
    sliceFrom = performance.now();
  };

  const reportOverflow = (what: string): void => {
    if (overflowReported) return;
    overflowReported = true;
    coreOf(ctx).reportError(`terrain: ${what} buffer is full; some tiles are not drawn this frame`);
  };

  /** Record slot of a tile, with its camera-dependent rows written for this frame (once per frame per tile). */
  const recordOf = (b: BodyState, n: TileNode, time: number): number => {
    const slot = n.heightLayer;
    if (n.recordFrame === frameIndex) return slot;
    if (!n.constants) {
      n.constants = buildRecordConstants(n, b.recordCtx);
      records.set(n.constants, slot * RECORD_FLOATS);
      if (slot < recordDirty[0]) recordDirty[0] = slot;
      if (slot > recordDirty[1]) recordDirty[1] = slot;
    }
    let force = 0;
    let invRange = 0;
    if (n.level > 0 && morphEnabled) {
      const age = time - n.activatedAt;
      const fade = n.fadeSeconds > 0 && age < n.fadeSeconds ? 1 - smooth01(age / n.fadeSeconds) : 0;
      // The cap of the observers the tile is drawn for (quadtree.ts); the camera's for a tile only a shadow cascade draws.
      force = Math.max(fade, n.capFrame === frameIndex && n.cap !== b.cap ? capMorph(n.level, n.cap) : b.capMorph[n.level]!);
      invRange = b.invRange[n.level]!;
    }
    const m = b.rot;
    const q = b.prevRot;
    const g = n.origin;
    const f = tileFrames;
    const o = slot * TILE_FRAME_FLOATS;
    f[o] = m[0] * g.x + m[1] * g.y + m[2] * g.z + b.centre.x;
    f[o + 1] = m[3] * g.x + m[4] * g.y + m[5] * g.z + b.centre.y;
    f[o + 2] = m[6] * g.x + m[7] * g.y + m[8] * g.z + b.centre.z;
    f[o + 3] = force;
    f[o + 4] = q[0] * g.x + q[1] * g.y + q[2] * g.z + b.prevCentre.x;
    f[o + 5] = q[3] * g.x + q[4] * g.y + q[5] * g.z + b.prevCentre.y;
    f[o + 6] = q[6] * g.x + q[7] * g.y + q[8] * g.z + b.prevCentre.z;
    f[o + 7] = invRange;
    if (slot < frameDirty[0]) frameDirty[0] = slot;
    if (slot > frameDirty[1]) frameDirty[1] = slot;
    n.recordIndex = slot;
    n.recordFrame = frameIndex;
    recordsUsed++;
    return slot;
  };

  const pushInstance = (record: number, quadrant: number): void => {
    if (instanceCount >= MAX_INSTANCES) {
      reportOverflow('tile instance');
      return;
    }
    instances[instanceCount++] = record | ((quadrant + 1) << 20);
  };

  /** Send the rows written since the last call: one contiguous range of each buffer. */
  const uploadRecords = (): void => {
    if (recordDirty[1] >= recordDirty[0]) {
      device.queue.writeBuffer(recordBuffer, recordDirty[0] * RECORD_BYTES, records, recordDirty[0] * RECORD_FLOATS, (recordDirty[1] - recordDirty[0] + 1) * RECORD_FLOATS);
      recordDirty = [Infinity, -1];
    }
    if (frameDirty[1] >= frameDirty[0]) {
      device.queue.writeBuffer(tileFrameBuffer, frameDirty[0] * TILE_FRAME_BYTES, tileFrames, frameDirty[0] * TILE_FRAME_FLOATS, (frameDirty[1] - frameDirty[0] + 1) * TILE_FRAME_FLOATS);
      frameDirty = [Infinity, -1];
    }
  };

  /**
   * `ahead`: the body's material set and its colour map, asked for before the body's turn in the start (the set
   * beside the reader's wait, the colour maps of all bodies together when the manifests are in): the parts
   * `set` and `colour` of the body's step are what was left to wait for.
   */
  const createBody = async (def: BodyDef, manifest: TileManifest, ahead: { set: Promise<MaterialSet>; colour: ReturnType<typeof loadLowResAlbedo> }): Promise<BodyState> => {
    const surface = def.render.surface!;
    const terrain = def.terrain!;
    const params = readSurfaceParams(def.id, surface);
    // (The parts of a body's step as measures of their own: `terrain.init.body.<id>.set`, `.colour`, `.rest`.)
    const part = (name: string, from: number): number => {
      const now = performance.now();
      performance.measure(`terrain.init.body.${def.id}.${name}`, { start: from, end: now });
      return now;
    };
    let partFrom = performance.now();
    const set = await ahead.set;
    partFrom = part('set', partFrom);
    const albedoAt = await ahead.colour;
    partFrom = part('colour', partFrom);
    await between();
    partFrom = performance.now();
    const albedoLayer = manifest.layers[TILE_LAYER.albedo];
    if (!albedoLayer) throw new Error(`tile set "${terrain.tileset}" has no albedo layer`);
    const tree = new BodyQuadtree(def.radius, terrain.minElevation, terrain.maxElevation, def.ocean ? def.ocean.seaLevel : null);
    // One ground plan per pad, in the pad's own frame; the material uniform holds MAX_SITES of them, so the
    // pads beyond that (in the order of the library: site by site, first pad first) are drawn without a plan.
    // The uniform holds the plans and their axes, which need no height. A pad's CENTRE (the tiles' records,
    // the ground cover) is placed by placeBodyPads: at once where the pad states its elevation or the
    // authority holds the body, else in the frame that finds the body loaded.
    const padsWaiting = padPlacements(Object.values(ctx.defs.sites), def.id, params);
    const sitePlans: SiteGroundPlan[] = padsWaiting.map((p) => ({ plan: p.plan, east: [p.east.x, p.east.y, p.east.z], north: [p.north.x, p.north.y, p.north.z] }));
    const pads: SiteDisc[] = [];
    const sites: CoverSite[] = [];
    // Night lights are read `nightMinMip` levels above the layer's deepest level: its source cells are
    // coarser than its texels (the layer is baked at the imagery's resolution), and sampling whole tiles of
    // the coarser level instead of low mips of the finer one gives every drawn tile the same ground
    // resolution, 16 times fewer images per level skipped and as many fewer tile edges in the glow.
    const nightSource = surface.nightLights ? manifest.layers[TILE_LAYER.night] : undefined;
    const nightLayer = nightSource ? { ...nightSource, globalMaxLevel: Math.max(0, nightSource.globalMaxLevel - Math.round(params.nightMinMip)), coverage: {} } : undefined;
    const stream: StreamBody = { id: def.id, tileset: terrain.tileset, tree, albedoLayer, nightLayer };
    const recordCtx: RecordContext = { tree, detailScales: [params.detailScale0M, params.detailScale1M, params.detailScale2M, params.detailScale3M], orbitalWavelength: params.orbitalWavelengthM, pads, albedoLayer, nightLayer };
    const regions = materialRegions(albedoLayer, params.imageryCalibrationLevel);
    // (Null where this bake holds no imagery of the table's region: the ground there takes the set's own table.)
    const regionTable = regionTableOf(set.manifest, regions);
    const materialData = buildMaterialUniform(set, params, sitePlans, regions, regionTable);
    const materialBuffer = device.createBuffer({ label: `terrain.material.${def.id}`, size: MATERIAL_UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(materialBuffer, 0, materialData);
    const uniform = device.createBuffer({ label: `terrain.body.${def.id}`, size: BODY_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const tileGroup = device.createBindGroup({
      label: `terrain.tiles.${def.id}`,
      layout: tileLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: recordBuffer } },
        { binding: 2, resource: { buffer: instanceBuffer } },
        { binding: 3, resource: streamer.heights.view },
        { binding: 4, resource: { buffer: tileFrameBuffer } },
      ],
    });
    const zero: [number, number] = [0, 0];
    const b: BodyState = {
      id: def.id,
      def,
      tree,
      stream,
      recordCtx,
      params,
      set,
      albedoAt,
      groundTable: regionTable ? { table: regionTable.table, region: regions[regionTable.region]! } : null,
      pads,
      sites,
      padsWaiting,
      groundPlans: sitePlans.length,
      landcover: manifest.layers[TILE_LAYER.landcover],
      scalesNeeded: 0,
      scalesShown: 0,
      // By scale: the rocks carry the near layers as far as they are drawn; the cover's reach is set with the cover.
      groundReach: [options.rocks !== false ? params.rockRangeM : 0, 0, 0, 0],
      leaves: 'none',
      materialBuffer,
      uniform,
      uniformData: new Float32Array(BODY_UNIFORM_BYTES / 4),
      tileGroup,
      surfaceGroup: null,
      surfaceVersion: -1,
      relief: { level: preloadLevel, range: RELIEF_RADII * def.radius },
      hasOcean: def.ocean !== null,
      seaLevel: def.ocean?.seaLevel ?? 0,
      frameIndex: -1,
      bodyIndex: 0,
      rot: mat3.identity(),
      centre: v3.zero(),
      prevRot: mat3.identity(),
      prevCentre: v3.zero(),
      prevCamFixed: null,
      speedTrack: new GroundSpeed(),
      observerTracks: [],
      speed: 0,
      velFixed: v3.zero(),
      cap: terrain.maxRenderLevel + 1,
      capMorph: new Float32Array(terrain.maxRenderLevel + 2),
      invRange: new Float32Array(terrain.maxRenderLevel + 2),
      K: 0,
      targetK: 0,
      pinNear: null,
      eager: true,
      prefetchDue: 0,
      prefetchLate: 0,
      prefetchRest: [null, null],
      kept: null,
      unkept: WALK_WHY.eager,
      walkWhy: WALK_WHY.eager,
      pending: 0,
      parked: null,
      observers: [],
      lists: { full: zero, quad: zero, waterFull: zero, waterQuad: zero },
      stats: { selected: 0, visible: 0, waterTiles: 0, casters: 0, deepestLevel: 0, cap: 0, groundSpeed: 0, fading: 0, nodes: 0, K: 0 },
    };
    placeBodyPads(b);
    part('rest', partFrom);
    return b;
  };

  // ------------------------------------------------------------------------------------ material sets
  // A set is made from its set.json alone; its layers (29 MB over the two sets) are read by scale, coarse
  // first, when a camera comes within the distance at which a scale begins to show (materialScalesFor), and
  // the ground cover's leaf atlas with the far layers. From orbit nothing is read and the picture is the same.
  const materialScale = new Float32Array(1);
  /** Frames in a row in which a material set's layers waited for a frame without tile uploads (settleMaterials). */
  let materialWait = 0;
  const materialWaiters: { body: BodyState; scales: number; resolve: () => void; reject: (e: Error) => void }[] = [];
  const failedSets = new Set<string>();
  /** The `scales` coarsest detail scales of a body's set, and the leaf atlas that goes with the far layers, are in and shown. */
  const materialsShown = (b: BodyState, scales: number): boolean => b.scalesShown >= scales && (scales < 2 || (b.leaves !== 'waiting' && b.leaves !== 'asked'));

  /** Ask for the `scales` coarsest detail scales of a body's set (and, from the far layers on, its leaf atlas). */
  const askMaterials = (b: BodyState, scales: number): void => {
    if (scales > b.set.scalesAsked) b.set.request(scales);
    if (scales >= 2 && b.leaves === 'waiting') {
      b.leaves = 'asked';
      loadLeafAtlas(ctx, b.set.manifest.id, b.set.manifest.cover!.foliage).then(
        (view) => {
          cover?.setLeaves(b.id, view);
          b.leaves = 'in';
        },
        (e: unknown) => coreOf(ctx).reportError(e instanceof Error ? e.message : String(e)),
      );
    }
  };

  /** What the camera of this frame can show of a body's detail scales: asked for ahead, needed within reach. */
  const materialsFor = (b: BodyState, frame: FrameContext, pose: BodyPose): void => {
    const pixelAngle = (2 * Math.tan(frame.camera.fovY / 2)) / frame.renderSize[1];
    // (A lower bound of the distance to any ground of the body: the camera's height over the top of its range.)
    const nearest = Math.max(0, pose.cameraAltitude - b.def.terrain!.maxElevation);
    const { needed, asked } = materialScalesFor(nearest, pixelAngle, b.params, b.groundReach);
    b.scalesNeeded = needed;
    askMaterials(b, asked);
  };

  /**
   * Once a frame: layers that have arrived go into their arrays (a few a frame: a copy of a 1024 x 1024 image
   * is main-thread time), and the material uniform lets a scale that is in show: at once within the seconds
   * after a camera cut or a restart of the temporal sequences, else over SCALE_FADE_SECONDS.
   */
  const settleMaterials = (dt: number, snap: boolean): void => {
    // ONE KIND OF UPLOAD A FRAME: a frame that uploaded tiles copies no layer of a material set (a 1024 x 1024
    // copy is half a millisecond, and the mips of a scale that has just come in are a millisecond more: on
    // the way down they fell into frames that had tiles to upload). Tiles arrive in one frame in four or five
    // of a descent; a set waits MATERIAL_WAIT_FRAMES at most. Not under a raised budget (a loading screen).
    const tilesFirst = streamer.uploaded > 0 && streamer.options.uploadMs <= DEFAULT_STREAMER_OPTIONS.uploadMs && materialWait < MATERIAL_WAIT_FRAMES;
    let waited = false;
    for (const b of bodies) {
      if (b.set.scalesAsked > b.set.scalesIn) {
        if (tilesFirst) waited = true;
        else b.set.pump(MATERIAL_LAYERS_PER_FRAME);
        const failure = b.set.failure;
        if (failure && !failedSets.has(b.id)) {
          failedSets.add(b.id);
          coreOf(ctx).reportError(failure);
        }
      }
      const target = b.set.scalesIn;
      if (b.scalesShown !== target) {
        b.scalesShown = snap ? target : Math.min(target, b.scalesShown + dt / SCALE_FADE_SECONDS);
        materialScale[0] = b.scalesShown;
        device.queue.writeBuffer(b.materialBuffer, MATERIAL_SCALES_FLOAT * 4, materialScale);
      }
    }
    materialWait = waited ? materialWait + 1 : 0;
    for (let i = materialWaiters.length - 1; i >= 0; i--) {
      const w = materialWaiters[i]!;
      const failure = w.body.set.failure;
      if (!failure && !materialsShown(w.body, w.scales)) continue;
      materialWaiters.splice(i, 1);
      if (failure) w.reject(new Error(failure));
      else w.resolve();
    }
  };

  /**
   * Place the pads of a body whose centre can be placed now (sitePlan.ts `placePads`: a pad with a stated
   * elevation at once, one at the natural height of its centre when the authority holds the body), where the
   * tiles' records and the ground cover read them. A record built before a pad was placed does not name it:
   * the body's records are built again when they are next drawn.
   */
  const placeBodyPads = (b: BodyState): void => {
    const placed = placePads(b.padsWaiting, provider, b.id);
    if (placed.length === 0) return;
    for (const p of placed) {
      const centre = v3.scale(p.dir, b.def.radius + p.elevation!);
      b.pads.push({ centre, radius: p.plan.reach, index: p.index });
      b.sites.push({ centre, east: p.east, north: p.north, plan: p.plan });
    }
    b.pads.sort((p, q) => p.index - q.index);
    for (const n of b.tree.allNodes()) n.constants = null;
  };

  const surfaceGroupOf = (b: BodyState): GPUBindGroup => {
    const version = nearField.version();
    if (!b.surfaceGroup || b.surfaceVersion !== version) {
      b.surfaceVersion = version;
      b.surfaceGroup = device.createBindGroup({
        label: `terrain.surface.${b.id}`,
        layout: surfaceLayout,
        entries: [
          { binding: 0, resource: streamer.normals.view },
          { binding: 1, resource: streamer.albedo.view },
          { binding: 2, resource: streamer.aux.view },
          { binding: 3, resource: streamer.night.view },
          { binding: 4, resource: tileSampler },
          { binding: 5, resource: b.set.viewNearA },
          { binding: 6, resource: b.set.viewNearB },
          { binding: 7, resource: b.set.viewWideA },
          { binding: 8, resource: b.set.viewWideB },
          { binding: 9, resource: noiseView },
          { binding: 10, resource: { buffer: b.materialBuffer } },
          ...nearField.entries(),
        ],
      });
    }
    return b.surfaceGroup;
  };

  /** Frustum of the camera in a body's fixed frame. */
  const frustumOf = (frame: FrameContext, pose: BodyPose): ViewFrustum => {
    const q = frame.camera.qViewToRoot;
    const f = quat.rotate(q, { x: 0, y: 0, z: -1 });
    const r = quat.rotate(q, { x: 1, y: 0, z: 0 });
    const u = quat.rotate(q, { x: 0, y: 1, z: 0 });
    const tanY = Math.tan(frame.camera.fovY / 2);
    const tanX = (tanY * frame.renderSize[0]) / frame.renderSize[1];
    const plane = (a: Vec3, t: number, sign: number): Vec3 => quat.rotateInv(pose.qFixedToRoot, v3.normalize(v3.addScaled(v3.scale(f, t), a, sign)));
    // The four side planes; under a lens shift the view axis is off the centre of the frame and they differ.
    const side = frustumTangents(tanX, tanY, lensShiftOf(frame.camera));
    return { eye: pose.cameraFixed, planes: [plane(r, side.right, -1), plane(r, side.left, 1), plane(u, side.top, -1), plane(u, side.bottom, 1)] };
  };

  const selectBody = (b: BodyState, frame: FrameContext, pose: BodyPose): void => {
    const terrain = b.def.terrain!;
    const dt = Math.max(frame.realDt, 1e-4);
    const cam = pose.cameraFixed;
    const camR = v3.len(cam);
    const camDir = v3.scale(cam, 1 / camR);

    // Ground speed per wall-clock second in the body-fixed frame (time warp included), with camera cuts and
    // view blends rejected (lod.ts GroundSpeed).
    const horizontalStep = (from: Vec3, to: Vec3, dir: Vec3): number => {
      const d = v3.sub(to, from);
      const radial = v3.dot(d, dir);
      return Math.sqrt(Math.max(0, v3.lenSq(d) - radial * radial));
    };
    let cut = b.prevCamFixed === null;
    let moved = 0;
    if (b.prevCamFixed) {
      b.speed = b.speedTrack.update(horizontalStep(b.prevCamFixed, cam, camDir), dt);
      const d = v3.sub(cam, b.prevCamFixed);
      moved = v3.len(d);
      cut = moved > Math.max(50, 0.25 * Math.max(pose.cameraAltitude, 0));
      if (!cut) b.velFixed = v3.scale(d, 1 / dt);
    }
    b.prevCamFixed = v3.clone(cam);
    if (cut) fastFadeUntil = clock + FAST_FADE_WINDOW;
    // (A cap that rises does so level by level, lod.ts `capRise`; after a cut the view is new anyway.)
    const capNow = warpLevelCap(b.tree.faceSize, b.speed, terrain.maxRenderLevel);
    b.cap = cut ? capNow : capRise(b.cap, capNow);

    // The full K of the render height, shrunk where the view would not fit into the tile pools.
    // A K that rises (a lens drawn in, a larger render height) rises when the view at the K in use has streamed
    // in, and no further than the pools have room for (lod.ts `selectionK`, `lensGrowthCap`).
    const targetK = selectionK(lodK(frame.renderSize[1], frame.camera.fovY, coreOf(ctx).quality.params('terrain', TERRAIN_QUALITY)['pxPerQuad']!), lodScale, b.K, demand.ratio, b.pending <= LENS_SETTLED_WANTS);
    b.targetK = targetK;
    b.K = b.K === 0 || cut ? targetK : b.K + (targetK - b.K) * (1 - Math.exp(-dt / 0.25));
    // (Arrived, to a millionth: the ease is over, and a view at rest has the same K from frame to frame.)
    if (Math.abs(targetK - b.K) <= 1e-6 * targetK) b.K = targetK;
    for (let level = 1; level < b.invRange.length; level++) {
      b.invRange[level] = 1 / levelRange(level, b.K, b.tree.faceSize, b.relief);
      b.capMorph[level] = capMorph(level, b.cap);
    }

    // Observers: the camera first, then the frame's LOD observers that are not the camera itself. Each has
    // the warp cap of its own ground speed: a vessel standing on the pad keeps its ground at full depth under
    // a map camera that sweeps the turning planet at two kilometres per second.
    const obs: LodObserverFixed[] = [{ pos: cam, r: camR, dir: camDir, bias: 0, vessel: false, cap: b.cap }];
    for (const o of frame.observers) {
      if (obs.length >= MAX_OBSERVERS) break;
      const rel = v3.sub(o.positionRoot, frame.camera.positionRoot);
      if (v3.lenSq(rel) < 1 && o.radiusBias === 0) continue;
      const pos = v3.add(cam, quat.rotateInv(pose.qFixedToRoot, rel));
      const r = v3.len(pos);
      const dir = v3.scale(pos, 1 / r);
      const i = obs.length - 1;
      const t = (b.observerTracks[i] ??= { prev: null, track: new GroundSpeed() });
      const speed = t.prev ? t.track.update(horizontalStep(t.prev, pos, dir), dt) : 0;
      t.prev = pos;
      let cap = warpLevelCap(b.tree.faceSize, speed, terrain.maxRenderLevel);
      // Riding with the camera (a chase or cockpit view): one cap, and the cheaper selection that goes with it.
      if (Math.abs(cap - b.cap) < 0.05) cap = b.cap;
      obs.push({ pos, r, dir, bias: o.radiusBias, vessel: true, cap });
    }
    for (let i = obs.length - 1; i < b.observerTracks.length; i++) {
      b.observerTracks[i]!.prev = null;
      b.observerTracks[i]!.track.reset();
    }
    b.observers = obs;

    // Coarse levels: 0..pinLevel always resident; one more level is loaded ahead once the camera is near
    // the body (within RELIEF_RADII radii): a cut to anywhere on it starts from 64 tiles per face, and
    // within that distance the level is drawn (the relief floor), so the terminator has shadows to show.
    const near = pose.cameraAltitude < RELIEF_RADII * b.def.radius;
    if (b.pinNear !== near) {
      b.pinNear = near;
      streamer.setResidentLevels(b.stream, pinLevel, near ? preloadLevel : pinLevel);
    }

    const window = morphWindow(b.K);
    const occluder = b.hasOcean ? b.def.radius + b.seaLevel - 100 : b.def.radius + terrain.minElevation;
    const frustum = frustumOf(frame, pose);
    const base: SelectParams = {
      frameIndex,
      resume: resumeFrame,
      time: clock,
      observers: obs,
      K: b.K,
      window,
      cap: b.cap,
      maxLevel: terrain.maxRenderLevel,
      frustum,
      occluderRadius: occluder,
      fadeSeconds: cut || !morphEnabled ? 0 : arriving || clock < fastFadeUntil ? FAST_FADE_SECONDS : FADE_SECONDS,
      prefetch: 0,
      relief: b.relief,
    };
    // After a cut, and on the way to a craft, the view is asked for whole, not one level per round trip, until it is complete.
    if (cut || arriving) b.eager = true;
    // A VIEW AT REST KEEPS ITS SELECTION (core-2 part 3): the tree is walked again
    // only when something the selection depends on has changed - the observers (beyond a tenth of a
    // millimetre of where they stood at the walk), the frustum, K, the caps, a tile that arrived or went, a
    // tile that may be asked for again - or when the last walk still wanted or faded something.
    const kept = b.kept;
    const why = cut
      ? WALK_WHY.cut
      : resumeFrame !== undefined
        ? WALK_WHY.resume
        : kept === null
          ? b.unkept
          : kept.frame !== frameIndex - 1
            ? WALK_WHY.gap
            : kept.version !== b.tree.version
              ? WALK_WHY.tiles
              : frameIndex >= b.tree.deferWake
                ? WALK_WHY.deferred
                : sameView(kept, obs, frustum, b.K, b.cap);
    b.walkWhy = why;
    if (kept !== null && why === WALK_WHY.kept) {
      b.tree.restamp(frameIndex);
      kept.frame = frameIndex;
      b.pending = 0;
    } else {
      const wantedBefore = b.tree.wanted.length;
      b.tree.select(b.eager ? { ...base, eager: true } : base);
      b.pending = b.tree.wanted.length - wantedBefore;
      const wantedNothing = b.pending === 0;
      if (b.eager && wantedNothing) b.eager = false;
      b.unkept = !wantedNothing ? WALK_WHY.wanted : b.eager ? WALK_WHY.eager : b.tree.fading !== 0 ? WALK_WHY.fading : WALK_WHY.kept;
      b.kept = b.unkept === WALK_WHY.kept ? { frame: frameIndex, version: b.tree.version, K: b.K, cap: b.cap, observers: obs.map((o) => ({ ...o })), planes: frustum.planes.map((pl) => ({ ...pl })) } : null;
    }

    // The view a vessel on the surface was last looked at from stays resident while the camera is in the map:
    // leaving the map shows the ground as it was left.
    const map = frame.camera.kind === 'map';
    if (!map) {
      let nearest = Infinity;
      let anchor: Vec3 | null = null;
      for (let i = 1; i < obs.length; i++) {
        const d = v3.dist(obs[i]!.pos, cam);
        if (d < nearest) {
          nearest = d;
          anchor = obs[i]!.pos;
        }
      }
      if (!anchor) b.parked = null;
      else if (!cut && moved <= PARK_STEP * Math.max(1, nearest)) b.parked = { eye: { pos: cam, r: camR, dir: camDir, bias: 0, vessel: false, cap: terrain.maxRenderLevel + 1 }, frustum, K: b.K, anchor: v3.clone(anchor) };
    } else if (b.parked) {
      const anchor = b.parked.anchor;
      if (!obs.some((o, i) => i > 0 && v3.dist(o.pos, anchor) < PARK_REACH)) b.parked = null;
      else if (frameIndex % PREFETCH_EVERY === 2) {
        const tPark = performance.now();
        b.tree.select({ ...base, observers: [b.parked.eye, ...obs.slice(1)], frustum: b.parked.frustum, K: b.parked.K, window: morphWindow(b.parked.K), prefetch: 1, counted: true });
        prefetchMs += performance.now() - tPark;
      }
    }

    // Predictive prefetch (request only): where the camera will be in two seconds, and the predicted
    // impact point of the active vessel on this body. Only with room to spare in the pools: what it asks for
    // is not needed yet.
    if (frameIndex % PREFETCH_EVERY === 0) b.prefetchDue |= 1;
    else if (frameIndex % PREFETCH_EVERY === 4) b.prefetchDue |= 2;
    if (b.prefetchDue === 0) return;
    // (And only while a tile that is merely held ahead could take a layer: free ones, and those of tiles nothing
    // has touched for a while. In full pools what such a pass asks for arrives and is let go again, and what it
    // touches is held against nobody's need: poolPolicy.ts.)
    if (lodScale < 1 || demand.ratio >= POOL_LOW || demand.room < AHEAD_ROOM) {
      b.prefetchDue = 0;
      return;
    }
    // (And only while the view at hand is nearly streamed in. While the camera's own
    // selection wants two rounds of the workers' bakes or more, what a pass ahead asks for queues behind them and is
    // let go again, and its walk of a whole view - 2.5 to 5 ms in single frames of the ascent at 4x, where the camera's
    // own view wanted tiles in 212 frames of 236 - is spent for nothing. It runs again in the first frame that wants less.)
    if (b.pending >= 2 * streamer.options.workers) {
      b.prefetchDue = 0;
      return;
    }
    // A frame that has tiles to upload is full already (nothing of the hook that
    // can wait runs beside the uploads): the pass moves to the next frame, PREFETCH_LATE_FRAMES at most (what
    // it asked for last time is kept for twelve frames).
    if (streamer.waiting > 0 && b.prefetchLate < PREFETCH_LATE_FRAMES) {
      b.prefetchLate++;
      return;
    }
    b.prefetchLate = 0;
    const kind = (b.prefetchDue & 1) !== 0 ? 1 : 2;
    b.prefetchDue &= ~kind;
    const tPrefetch = performance.now();
    prefetchBody(b, frame, base, frustum, cut, kind, Math.max(1, pose.cameraAltitude));
    prefetchMs += performance.now() - tPrefetch;
  };

  /**
   * `kind` 1: where the camera will be in two seconds; 2: over the predicted impact point. `altitude`: the
   * camera's, m. A pass that asked for nothing rests while the tiles held, the ranges and its viewpoint are
   * what they were (rest.ts `prefetchRests`): on the last metres of a descent the pass over the impact point
   * was 2.06 ms of a frame of 5.49, to find every tile resident as eight frames before.
   */
  const prefetchBody = (b: BodyState, frame: FrameContext, base: SelectParams, frustum: ViewFrustum, cut: boolean, kind: 1 | 2, altitude: number): void => {
    const cam = base.observers[0]!.pos;
    /** Walk the pass unless it rests; note whether it asked for anything. */
    const pass = (eye: Vec3, reach: number, planes: Vec3[] | null, params: SelectParams): void => {
      if (prefetchRests(b.prefetchRest[kind - 1] ?? null, frameIndex, b.tree.version, base.K, base.cap, eye, planes)) return;
      const before = b.tree.wanted.length;
      b.tree.select(params);
      b.prefetchRest[kind - 1] =
        b.tree.wanted.length > before ? null : { frame: frameIndex, version: b.tree.version, K: base.K, cap: base.cap, eye: v3.clone(eye), reach, planes: planes ? planes.map((p) => ({ ...p })) : null };
    };
    if (kind === 1 && !cut) {
      const ahead = v3.addScaled(cam, b.velFixed, 2);
      if (v3.dist(ahead, cam) > 1) {
        const r = v3.len(ahead);
        pass(ahead, PREFETCH_REST_STEP * altitude, frustum.planes, { ...base, observers: [{ pos: ahead, r, dir: v3.scale(ahead, 1 / r), bias: 0, vessel: false, cap: base.cap }], frustum: { eye: ahead, planes: frustum.planes }, prefetch: 0.3 });
      }
    } else if (kind === 2) {
      const impact = frame.snapshot.patches.current.flatMap((p) => p.markers).find((m) => m.kind === 'impact' && m.bodyId === b.id && m.latitude !== undefined && m.longitude !== undefined);
      if (impact) {
        const dir = latLonToDir(impact.latitude!, impact.longitude!);
        const ground = v3.scale(dir, b.def.radius + (impact.altitude ?? 0));
        const height = Math.max(3000, 0.3 * v3.dist(ground, cam));
        const eye = v3.addScaled(ground, dir, height);
        // A camera hanging over the impact point, looking straight down with a 90 degree field of view.
        const east = v3.normalize(v3.cross(Math.abs(dir.z) < 0.99 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 }, dir));
        const north = v3.cross(dir, east);
        const side = (a: Vec3, sign: number): Vec3 => v3.normalize(v3.addScaled(v3.neg(dir), a, sign));
        const r = v3.len(eye);
        pass(eye, PREFETCH_REST_STEP * height, null, {
          ...base,
          observers: [{ pos: eye, r, dir: v3.scale(eye, 1 / r), bias: 0, vessel: true, cap: base.cap }],
          frustum: { eye, planes: [side(east, -1), side(east, 1), side(north, -1), side(north, 1)] },
          occluderRadius: 0,
          prefetch: 0.2,
        });
      }
    }
  };

  /** Records and instance lists of a body's camera selection; body uniform. */
  const buildBody = (b: BodyState, _frame: FrameContext, pose: BodyPose): void => {
    const time = clock;
    const items = b.tree.items;
    const sea = b.seaLevel;
    const ocean = b.hasOcean;
    listCount.fill(0);
    let visible = 0;
    let deepest = 0;
    // One pass: the record of every selected tile (those outside the view too: shadow cascades draw them),
    // and what is in view with its distance.
    const eye = pose.cameraFixed;
    const tRecords = performance.now();
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const n = it.node;
      const rec = recordOf(b, n, time);
      if (n.level > deepest) deepest = n.level;
      if (!it.visible || visible >= visWord.length) continue;
      const s = n.sphere;
      visWord[visible] = rec | ((it.quadrant + 1) << 20);
      visList[visible] = (it.quadrant >= 0 ? 1 : 0) | (ocean && n.hMin < sea ? 2 : 0);
      const ex = s.cx - eye.x;
      const ey = s.cy - eye.y;
      const ez = s.cz - eye.z;
      visKey[visible] = Math.round(8 * Math.max(0, Math.sqrt(ex * ex + ey * ey + ez * ez) - s.r)) * 65536 + visible;
      visible++;
    }
    recordsMs += performance.now() - tRecords;
    // The four lists, nearest tile first: on broken ground seen from eye height a pixel is covered by
    // several hills, and the depth test spares the fragment shader all but the first.
    const order = visKey.subarray(0, visible).sort();
    for (let j = 0; j < visible; j++) {
      const v = order[j]! % 65536;
      const k = visList[v]! & 1;
      listScratch[k]![listCount[k]!++] = visWord[v]!;
      if (visList[v]! & 2) listScratch[k + 2]![listCount[k + 2]!++] = visWord[v]!;
    }
    const lists: [number, number][] = [];
    for (let k = 0; k < 4; k++) {
      const count = Math.min(listCount[k]!, MAX_INSTANCES - instanceCount);
      if (count < listCount[k]!) reportOverflow('tile instance');
      instances.set(listScratch[k]!.subarray(0, count), instanceCount);
      lists.push([instanceCount, count]);
      instanceCount += count;
    }
    b.lists.full = lists[0]!;
    b.lists.quad = lists[1]!;
    b.lists.waterFull = lists[2]!;
    b.lists.waterQuad = lists[3]!;

    const u = b.uniformData;
    u.fill(0);
    mat3Columns(b.rot, u, 0);
    mat3Columns(b.prevRot, u, 12);
    b.observers.forEach((o, i) => {
      const rel = mat3.mulVec(b.rot, v3.sub(o.pos, pose.cameraFixed));
      u.set([rel.x, rel.y, rel.z, o.bias], 24 + i * 4);
    });
    const p = b.params;
    const w = morphWindow(b.K);
    u.set([b.def.radius, sea, b.observers.length, b.bodyIndex], 40);
    u.set([w.m0, 1 / (w.m1 - w.m0), p.detailFadeDistanceM, 0], 44);
    u.set([1 / p.detailScale0M, 1 / p.detailScale1M, 1 / p.detailScale2M, 1 / p.detailScale3M], 48);
    u.set([p.orbitalWavelengthM, p.orbitalAlbedoStrength, p.orbitalReliefStrength, p.orbitalOctaves], 52);
    u.set([p.nightLuminance, p.nightOnCos, p.nightOffCos, b.stream.nightLayer ? 1 : 0], 56);
    u.set([b.def.render.surface!.brdf === 'hapke' ? MATERIAL_ID.regolith : MATERIAL_ID.terrain, b.hasOcean ? 1 : 0, b.tree.faceSize, p.nightClusterM], 60);
    u.set([p.nightTintR, p.nightTintG, p.nightTintB, p.nightClusterStrength], 64);
    u.set([srgbToLinear(p.deepWaterSrgbR / 255), srgbToLinear(p.deepWaterSrgbG / 255), srgbToLinear(p.deepWaterSrgbB / 255), p.deepWaterDepthM], 68);
    device.queue.writeBuffer(b.uniform, 0, u);

    const s = b.stats;
    s.selected = items.length;
    s.visible = visible;
    s.deepestLevel = deepest;
    s.waterTiles = b.lists.waterFull[1] + b.lists.waterQuad[1];
    s.casters = 0;
    s.cap = b.cap;
    s.groundSpeed = b.speed;
    s.fading = b.tree.fading;
    s.nodes = b.tree.nodeCount;
    s.K = b.K;
  };

  const drawLists = (pass: GPURenderPassEncoder, full: [number, number], quad: [number, number]): void => {
    if (full[1] > 0) {
      pass.setVertexBuffer(0, fullMesh.vertexBuffer);
      pass.setIndexBuffer(fullMesh.indexBuffer, 'uint16');
      pass.drawIndexed(fullMesh.indexCount, full[1], 0, 0, full[0]);
    }
    if (quad[1] > 0) {
      pass.setVertexBuffer(0, quadMesh.vertexBuffer);
      pass.setIndexBuffer(quadMesh.indexBuffer, 'uint16');
      pass.drawIndexed(quadMesh.indexCount, quad[1], 0, 0, quad[0]);
    }
  };

  const active: BodyState[] = [];

  /** The body whose ground a shadow cascade holds. */
  const cascadeBody = (frame: FrameContext, cascade: ShadowCascadeView): BodyState | undefined => {
    if (cascade.anchor.kind === 'body') return active.find((b) => b.id === cascade.anchor.id);
    // A vessel-anchored cascade is re-rendered every frame, so the ground under the vessel may be in it.
    let target: BodyState | undefined;
    let best = Infinity;
    for (const b of active) {
      const alt = frame.bodies[b.bodyIndex]!.cameraAltitude;
      if (alt < best) {
        best = alt;
        target = b;
      }
    }
    return target;
  };

  const rocksSeparate = options.rocksSeparate === true && options.rocks !== false;
  const coverSeparate = options.rocksSeparate === true && options.cover !== false;
  const coverFeature: RenderFeature | null = coverSeparate
    ? {
        id: `${options.id ?? 'terrain'}-cover`,
        order: (options.order ?? -50) + 2,
        // The ground cover belongs to the terrain feature, which builds it in its own init and prepare.
        init() {},
        drawGBuffer(_frame, pass) {
          if (!initialised) return;
          const t0 = performance.now();
          cover?.drawGBuffer(pass);
          const dt = performance.now() - t0;
          cpu.cover += dt;
          drawMs += dt;
        },
        drawShadow(frame, pass, cascade: ShadowCascadeView) {
          if (!initialised) return;
          const t0 = performance.now();
          const b = cascadeBody(frame, cascade);
          if (b && castEnabled) cover?.drawShadow(pass, cascade, b.id);
          const dt = performance.now() - t0;
          cpu.cover += dt;
          drawMs += dt;
        },
      }
    : null;
  const rocksFeature: RenderFeature | null = rocksSeparate
    ? {
        id: `${options.id ?? 'terrain'}-rocks`,
        order: (options.order ?? -50) + 1,
        // The rock field belongs to the terrain feature, which builds it in its own init and prepare.
        init() {},
        drawGBuffer(_frame, pass) {
          if (!initialised) return;
          const t0 = performance.now();
          rocks?.drawGBuffer(pass);
          const dt = performance.now() - t0;
          cpu.rocks += dt;
          drawMs += dt;
        },
        drawShadow(frame, pass, cascade: ShadowCascadeView) {
          if (!initialised) return;
          const t0 = performance.now();
          const b = cascadeBody(frame, cascade);
          if (b && castEnabled) rocks?.drawShadow(pass, cascade, b.id);
          const dt = performance.now() - t0;
          cpu.rocks += dt;
          drawMs += dt;
        },
      }
    : null;

  /**
   * THE SYNCHRONOUS HEAD OF THE START (called by `init` before its first wait): everything that needs no data.
   * The two BRDF chunks are source text: registered here, from the definitions (a body with terrain and a
   * surface of that kind is defined, whether or not this page's source serves its set), every feature of the
   * first stage has registered its chunks when the first start ends and the core's deferred lighting is
   * compiled once on them (registered behind the boot pack's wait, the lighting had already been compiled on
   * the default chunks and was compiled again: the app's staged cold start, runs c12 and c13).
   * And EVERY PIPELINE OF THE PACKAGE BEGINS HERE, ahead of the tile sets, the manifests,
   * the material sets and the bakes: the layouts, the set, the feature's three pipelines, the rock field's two
   * and the ground cover's three, then `ready()` - the browser compiles them on its worker threads while the
   * start reads its data.
   */
  const begin = (): { rocks: RockPipelines | null; cover: CoverPipelines | null } => {
    const core = coreOf(ctx);
    const surfaces = Object.values(ctx.defs.bodies).filter((d) => d.terrain && d.render.surface);
    // Regolith surfaces are lit by this package's version of the regolith BRDF (shaders/lighting.ts).
    if (surfaces.some((d) => d.render.surface!.brdf === 'hapke')) ctx.shaders.register('brdf_regolith', regolithBrdfWgsl());
    // Land is lit by this package's version of the terrain BRDF (the shadows of relief below the mesh).
    if (surfaces.some((d) => d.render.surface!.brdf !== 'hapke')) ctx.shaders.register('brdf_terrain', TERRAIN_BRDF_WGSL);

    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    tileLayout = device.createBindGroupLayout({
      label: 'terrain.tiles',
      entries: [
        { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
        { binding: 1, visibility: VF, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    nearField = core.createSceneBindings(3, 11, ['oceanNearField']);
    const F = GPUShaderStage.FRAGMENT;
    const arr = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } });
    surfaceLayout = device.createBindGroupLayout({
      label: 'terrain.surface',
      entries: [
        arr(0),
        arr(1),
        arr(2),
        arr(3),
        { binding: 4, visibility: F, sampler: { type: 'filtering' } },
        arr(5),
        arr(6),
        arr(7),
        arr(8),
        { binding: 9, visibility: F, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 10, visibility: F, buffer: { type: 'uniform' } },
        ...nearField.layoutEntries,
      ],
    });
    const emptyLayout = device.createBindGroupLayout({ label: 'terrain.empty', entries: [] });
    emptyGroup = device.createBindGroup({ label: 'terrain.empty', layout: emptyLayout, entries: [] });
    const gbufferLayout = device.createPipelineLayout({ label: 'terrain.gbuffer', bindGroupLayouts: [ctx.frameBindGroupLayout, emptyLayout, tileLayout, surfaceLayout] });
    const targets: GPUColorTargetState[] = [
      { format: RENDER_FORMATS.gbufferAlbedo },
      { format: RENDER_FORMATS.gbufferNormal },
      { format: RENDER_FORMATS.gbufferMaterial },
      { format: RENDER_FORMATS.gbufferVelocity },
      { format: RENDER_FORMATS.gbufferExtra },
      { format: RENDER_FORMATS.hdr },
    ];
    // THE PIPELINES ARE CREATED AHEAD AND ASYNCHRONOUSLY, AND THE START DOES NOT WAIT FOR THEM: on the
    // browser's worker threads, beside the start's own reads and the other features' starts. `renderer.warm()`
    // and `isIdle()` wait for them; a frame that comes first draws no terrain.
    pipes = new PipelineSet(core.shaders, 'terrain', (m) => core.reportError(m));
    const gbuffer = (label: string, wgsl: string): Tracked<GPURenderPipeline> =>
      pipes.add((moduleOf) => {
        const module = moduleOf(label, wgsl);
        return device.createRenderPipeline({
          label,
          layout: gbufferLayout,
          vertex: { module, entryPoint: 'vs', buffers: [GRID_VERTEX_LAYOUT] },
          fragment: { module, entryPoint: 'fs', targets },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: true, depthCompare: 'greater' },
        });
      });
    gbufferPipeline = gbuffer('terrain.gbuffer', TERRAIN_GBUFFER_WGSL.replace('OCEAN_NEAR_FIELD_BINDINGS', nearField.wgsl));
    waterPipeline = gbuffer('terrain.water', TERRAIN_WATER_WGSL.replace('OCEAN_NEAR_FIELD_BINDINGS', nearField.wgsl));
    shadowPipeline = pipes.add((moduleOf) => {
      const module = moduleOf('terrain.shadow', TERRAIN_SHADOW_WGSL);
      return device.createRenderPipeline({
        label: 'terrain.shadow',
        layout: device.createPipelineLayout({ label: 'terrain.shadow', bindGroupLayouts: [ctx.frameBindGroupLayout, core.shadowPassLayout, tileLayout] }),
        vertex: { module, entryPoint: 'vs', buffers: [GRID_VERTEX_LAYOUT] },
        primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
        depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
      });
    });
    const made = {
      rocks: options.rocks !== false ? RockRenderer.pipelines(ctx, pipes.add) : null,
      cover: options.cover !== false ? CoverRenderer.pipelines(ctx, pipes.add) : null,
    };
    // Every pipeline of the package is in the set: their creation ahead begins here, all at once.
    pipes.ready();
    return made;
  };

  const feature: TerrainFeature = {
    id: options.id ?? 'terrain',
    // Its setting 'terrain' (quality.ts).
    quality: TERRAIN_QUALITY,
    order: options.order ?? -50,

    async init(c: RenderContext) {
      if (c !== ctx) throw new Error('createTerrainFeature: init called with a different RenderContext');
      // The start's steps as user-timing measures (`terrain.init.<step>`: read by the start spec and by any
      // profile of a page): where the start's time goes, and which step a long task of the start falls into.
      let stepFrom = performance.now();
      const stepDone = (name: string): void => {
        const now = performance.now();
        performance.measure(`terrain.init.${name}`, { start: stepFrom, end: now });
        stepFrom = now;
      };
      const initFrom = stepFrom;
      sliceFrom = stepFrom;
      // BEFORE THE FIRST WAIT: the chunks and every pipeline (`begin`).
      const { rocks: rockPipelines, cover: coverPipelines } = begin();
      stepDone('pipelinesBegun');
      // A promise asked for ahead fails where the start waits for it; until then its failure is nobody's.
      const ahead = <T>(p: Promise<T>): Promise<T> => {
        p.catch(() => undefined);
        return p;
      };
      // ASKED FOR AT ONCE, WAITED FOR IN FRONT OF THE FIRST READ THROUGH THE READER: the height authority (the
      // app's factory answers when the page's reader has the boot pack). And the list of the sets the source
      // serves: a plain request of the page, not the reader's.
      const authority = ahead(Promise.resolve(terrainProviderFactory(ctx)));
      const listed = ahead(listTileSets(sourceSpec));
      const defs: DefLibrary = ctx.defs;
      await between();

      // WHAT NEEDS NO DATA IS MADE BESIDE THE READER'S WAIT (`TerrainFeatureOptions.readerReady`; in the app the
      // boot pack's download): the pools, the mip pipelines and the workers, whose script loads from here on
      // (they are told what to read by `streamer.start`, behind the wait), then the buffers, the grid meshes, the
      // noise volume and the rock field's and the cover's meshes.
      streamer = new TileStreamer(ctx, defs, options.streamer, sourceSpec);
      // A tile's record is built with its upload (inside the upload's time), not in the frame that first draws
      // it. It names layers of the tile's ancestors (its parent's, its image owners'): a tile that arrived
      // before one of them keeps to the old way, and recordOf builds its record when it is first drawn (a tile
      // is drawn only under resident ancestors).
      streamer.onReady = (body, n) => {
        const b = bodies.find((x) => x.stream === body);
        if (!b) return;
        for (let p = n.parent; p; p = p.parent) if (p.state !== TILE_READY) return;
        n.constants = buildRecordConstants(n, b.recordCtx);
        const slot = n.heightLayer;
        records.set(n.constants, slot * RECORD_FLOATS);
        if (slot < recordDirty[0]) recordDirty[0] = slot;
        if (slot > recordDirty[1]) recordDirty[1] = slot;
      };
      stepDone('streamer');
      await between();
      slots = streamer.options.tileLayers;
      records = new Float32Array(slots * RECORD_FLOATS);
      tileFrames = new Float32Array(slots * TILE_FRAME_FLOATS);
      recordBuffer = device.createBuffer({ label: 'terrain.records', size: slots * RECORD_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      tileFrameBuffer = device.createBuffer({ label: 'terrain.tileFrames', size: slots * TILE_FRAME_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      instanceBuffer = device.createBuffer({ label: 'terrain.instances', size: MAX_INSTANCES * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      fullMesh = createGridMesh(device, GRID_QUADS, 'terrain.grid');
      quadMesh = createGridMesh(device, GRID_QUADS / 2, 'terrain.gridQuadrant');
      tileSampler = device.createSampler({ label: 'terrain.tiles', minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8, addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
      stepDone('buffers');
      await between();
      // Bodies with terrain whose tile set the source serves (the dev server lists the baked sets, a pack
      // list its sets; a missing manifest would log a 404). Their material sets are plain files of the page's
      // assets, not the reader's: asked for here, they are read and uploaded beside the noise volume, the
      // meshes and the reader's wait.
      // (The slice's clock is not set anew behind a wait: left stale it makes the next `between` give the thread
      // away once more, and a wait that was already answered begins no new task.)
      const baked = await listed;
      stepDone('tileSets');
      const candidates = Object.values(defs.bodies).filter((d) => d.terrain && d.render.surface && (!baked || baked.includes(d.terrain.tileset)));
      const setsAhead = candidates.map((d) => ahead(loadMaterialSet(ctx, d.render.surface!.materialSet)));
      noiseView = (await createNoiseTexture(ctx, between)).createView({ dimension: '3d' });
      stepDone('noise');
      await between();
      const rockMeshes = rockPipelines ? await RockRenderer.meshes(between) : null;
      const coverMeshes = coverPipelines ? await CoverRenderer.meshes(between) : null;
      stepDone('meshes');

      // THE FIRST READ THROUGH THE READER IS BEHIND THESE TWO LINES: the manifests, the bodies' colour maps, the
      // workers' first reads and the root tiles.
      if (options.readerReady) await options.readerReady;
      provider = await authority;
      stepDone('provider');
      tiles = createTileSource(sourceSpec);
      const source = tiles;
      streamer.start(candidates.map((d) => d.id));
      // Asked for together: a pack source reads the indexes of the sets it is asked for in one turn side by
      // side, and the colour maps of all the bodies are read side by side behind them.
      const manifests = await Promise.all(candidates.map((d) => source.manifest(d.terrain!.tileset)));
      const coloursAhead = candidates.map((d, i) => ahead(loadLowResAlbedo(source, manifests[i]!, d.render.meanColor, between)));
      stepDone('manifests');
      for (const [i, def] of candidates.entries()) {
        const b = await createBody(def, manifests[i]!, { set: setsAhead[i]!, colour: coloursAhead[i]! });
        bodies.push(b);
        streamer.addBody(b.stream);
        // The always-resident levels are on their way from here on: they bake while the other features start.
        streamer.setResidentLevels(b.stream, pinLevel, pinLevel);
        stepDone(`body.${def.id}`);
        await between();
      }
      if (rockPipelines && rockMeshes) {
        rocks = new RockRenderer(ctx, provider, bodies.map((b) => ({ id: b.id, def: b.def, params: b.params, set: b.set, albedoAt: b.albedoAt, groundTable: b.groundTable })), rockPipelines, rockMeshes);
      }
      stepDone('rocks');
      await between();
      if (coverPipelines) {
        const covered: CoverBodyInfo[] = [];
        for (const b of bodies) {
          const def = b.set.manifest.cover;
          if (def && b.landcover) {
            // The renderer is made with the one-texel stand-in of a set without leaves; the set's own atlas is
            // read when a view comes within the cover's reach (materialsFor), and no cover is drawn before.
            covered.push({ id: b.id, def: b.def, cover: def, tileset: b.def.terrain!.tileset, landcover: b.landcover, sites: b.sites, seaLevel: b.hasOcean ? b.seaLevel : null, leaves: await loadLeafAtlas(ctx, b.set.manifest.id, null), groundTable: b.groundTable });
            if (def.foliage) b.leaves = 'waiting';
            b.groundReach[DETAIL_SCALES - 2] = def.kinds.reduce((m, k) => Math.max(m, k.rangeM), 0);
          }
        }
        if (covered.length > 0 && coverMeshes) cover = new CoverRenderer(ctx, provider, source, noiseView, covered, coverPipelines, coverMeshes);
      }
      stepDone('cover');
      await between();

      // The six root tiles of every body are there before the first frame: there is always something to draw.
      await new Promise<void>((resolve, reject) => {
        const t0 = performance.now();
        const poll = (): void => {
          streamer.update(0);
          if (bodies.every((b) => b.tree.roots.every((r) => r.state === TILE_READY))) resolve();
          else if (performance.now() - t0 > 60_000) reject(new Error('terrain: the root tiles did not load within 60 s'));
          else setTimeout(poll, 4);
        };
        poll();
      });
      stepDone('roots');
      performance.measure('terrain.init', { start: initFrom, end: stepFrom });
      initialised = true;
    },

    prepare(frame: FrameContext) {
      if (!initialised) return;
      const t0 = performance.now();
      // (Whatever pipeline is not current - a chunk replaced by another feature's start or by a change of the
      // quality level - is on its way from here on; the frame draws with the ones it kept.)
      takePipelines();
      frameIndex = frame.frameIndex;
      clock += frame.realDt;
      recordsUsed = 0;
      instanceCount = 0;
      prefetchMs = 0;
      recordsMs = 0;
      active.length = 0;
      ctx.perf.cpuBegin('terrain.select');
      for (const b of bodies) {
        const bodyIndex = frame.bodies.findIndex((p) => p.id === b.id);
        if (bodyIndex < 0 || bodyIndex >= MAX_BODIES) continue;
        const pose = frame.bodies[bodyIndex]!;
        b.frameIndex = frameIndex;
        b.bodyIndex = bodyIndex;
        b.rot = mat3.fromQuat(pose.qFixedToRoot);
        b.prevRot = mat3.fromQuat(pose.prevQFixedToRoot);
        b.centre = pose.centerRelCam;
        b.prevCentre = pose.prevCenterRelCam;
        active.push(b);
        // (A pad that stands at the natural height of its centre: placed in the frame that finds its body loaded.)
        if (b.padsWaiting.length > 0) placeBodyPads(b);
        selectBody(b, frame, pose);
        materialsFor(b, frame, pose);
      }
      ctx.perf.cpuEnd('terrain.select');
      resumeFrame = undefined;
      const t1 = performance.now();
      selectMs = t1 - t0 - prefetchMs;
      ctx.perf.cpuBegin('terrain.stream');
      // Fit the view into the pools: the live demand of the last passes against the capacity, and the factor
      // on K that the next selection runs with (the body nearest to the camera carries almost all of it).
      demand = streamer.demand(frameIndex, PREFETCH_EVERY - 1);
      let lead: BodyState | null = null;
      for (const b of active) if (!lead || frame.bodies[b.bodyIndex]!.cameraAltitude < frame.bodies[lead.bodyIndex]!.cameraAltitude) lead = b;
      if (lead) {
        const fullK = lodK(frame.renderSize[1], frame.camera.fovY, coreOf(ctx).quality.params('terrain', TERRAIN_QUALITY)['pxPerQuad']!);
        // (Never below what K's own floor lets take effect: the way back up would be idle time. That floor is the
        // only one: a long lens shrinks its ranges until its view fits, lod.ts `lodScaleFloor`.)
        lodScale = fitLensScale(lodScale, lead.K, fullK, demand.ratio, frame.realDt);
      }
      streamer.noteFit(lodScale, demand);
      streamer.update(frameIndex);
      settleMaterials(frame.realDt, snapMaterials || clock < fastFadeUntil);
      snapMaterials = false;
      ctx.perf.cpuEnd('terrain.stream');
      const t2 = performance.now();
      for (const b of active) buildBody(b, frame, frame.bodies[b.bodyIndex]!);
      uploadRecords();
      if (instanceCount > 0) device.queue.writeBuffer(instanceBuffer, 0, instances, 0, instanceCount);
      const t3 = performance.now();
      // (Rocks carry the near layers of their body's set, the ground cover its leaf atlas: neither is placed
      // before those are in. Both are needed, and awaited by isIdle, wherever either could be drawn.)
      rocks?.prepare(frame, rocksEnabled ? active.filter((b) => b.set.scalesIn >= DETAIL_SCALES).map((b) => ({ id: b.id, bodyIndex: b.bodyIndex, observers: b.observers })) : []);
      const t3b = performance.now();
      cover?.prepare(
        frame,
        coverEnabled
          ? active
              .filter((b) => b.set.manifest.cover !== null && b.landcover !== undefined && (b.leaves === 'in' || b.leaves === 'none'))
              .map((b) => {
                const pose = frame.bodies[b.bodyIndex]!;
                const o = b.observers[0]!;
                return { id: b.id, bodyIndex: b.bodyIndex, eye: o.pos, r: o.r, dir: o.dir, frustum: frustumOf(frame, pose) };
              })
          : [],
      );
      const streamed = streamer.stats();
      ctx.perf.counter('terrain.tiles', bodies.reduce((a, b) => a + b.stats.visible, 0));
      ctx.perf.counter('terrain.queue', streamed.queued + streamed.loading);
      const t4 = performance.now();
      cpu.stream = t2 - t1;
      cpu.upload = streamed.lastUploadMs;
      // (The frame's upload pass by part, streamer.ts `lastUpload...Ms`: where a slow pass spends its time.)
      cpu.upFind = streamed.lastUploadFindMs;
      cpu.upWrite = streamed.lastUploadWriteMs;
      cpu.upImage = streamed.lastUploadImageMs;
      cpu.upTile = streamed.lastUploadTileMs;
      cpu.upMips = streamed.lastUploadMipsMs;
      cpu.upSubmit = streamed.lastUploadSubmitMs;
      cpu.upLooked = streamed.lastUploadLooked;
      cpu.uploads = streamed.uploadedTotal - uploadedBefore;
      uploadedBefore = streamed.uploadedTotal;
      cpu.build = t3 - t2;
      cpu.rocks = t3b - t3;
      cpu.cover = t4 - t3b;
      cpu.shadow = 0;
      cpu.gbuffer = 0;
      prepareMs = t4 - t0;
      drawMs = 0;
      // The hook's own breakdown: these add up to `prepare`.
      cpu.prepare = prepareMs;
      cpu.select = selectMs;
      cpu.prefetch = prefetchMs;
      cpu.records = recordsMs;
      cpu.lists = t3 - t2 - recordsMs;
      cpu.rocksPrepare = t3b - t3;
      cpu.coverPrepare = t4 - t3b;
      cpu.walked = active.reduce((n, b) => n + (b.walkWhy === WALK_WHY.kept ? 0 : 1), 0);
      cpu.walkWhy = lead ? lead.walkWhy : WALK_WHY.kept;
      cpu.pending = lead ? lead.pending : 0;
    },

    drawGBuffer(_frame, pass) {
      if (!initialised) return;
      const t0 = performance.now();
      // The pipelines the frames have kept (takePipelines). The ground and its sea sheet are drawn together or
      // not at all: before their first build the frame has no terrain, and the feature is not idle.
      const ground = groundNow;
      const water = waterNow;
      if (ground && water) {
        pass.setBindGroup(1, emptyGroup);
        // The sea-level sheet first: the seabed under it then fails the depth test.
        let pipelineSet = false;
        for (const b of active) {
          const l = b.lists;
          if (!b.hasOcean || l.waterFull[1] + l.waterQuad[1] === 0) continue;
          if (!pipelineSet) {
            pass.setPipeline(water);
            pipelineSet = true;
          }
          pass.setBindGroup(2, b.tileGroup);
          pass.setBindGroup(3, surfaceGroupOf(b));
          drawLists(pass, l.waterFull, l.waterQuad);
        }
        pass.setPipeline(ground);
        for (const b of active) {
          const l = b.lists;
          if (l.full[1] + l.quad[1] === 0) continue;
          pass.setBindGroup(2, b.tileGroup);
          pass.setBindGroup(3, surfaceGroupOf(b));
          drawLists(pass, l.full, l.quad);
        }
      }
      if (!rocksSeparate) rocks?.drawGBuffer(pass);
      if (!coverSeparate) cover?.drawGBuffer(pass);
      const dt = performance.now() - t0;
      cpu.gbuffer += dt;
      drawMs += dt;
    },

    drawShadow(frame, pass, cascade: ShadowCascadeView) {
      if (!initialised) return;
      const t0 = performance.now();
      const b = cascadeBody(frame, cascade);
      // (No caster pipeline yet - the first moments after the start: nothing is cast, and the feature is not idle.)
      const casterPipeline = casterNow;
      if (!b || !castEnabled || !casterPipeline) return;
      // Cascade clip coordinates of a body-fixed point: clip_r = A_r . p + B_r (orthographic, w = 1).
      const m = cascade.viewProj;
      const A = cascadeA;
      const B = cascadeB;
      for (let r = 0; r < 3; r++) {
        for (let j = 0; j < 3; j++) A[r * 3 + j] = m[r]! * b.rot[j]! + m[4 + r]! * b.rot[3 + j]! + m[8 + r]! * b.rot[6 + j]!;
        B[r] = m[r]! * b.centre.x + m[4 + r]! * b.centre.y + m[8 + r]! * b.centre.z + m[12 + r]!;
      }
      const sx = Math.hypot(A[0]!, A[1]!, A[2]!);
      const sy = Math.hypot(A[3]!, A[4]!, A[5]!);
      const inside = (s: BoundSphere): boolean => {
        const cx = A[0]! * s.cx + A[1]! * s.cy + A[2]! * s.cz + B[0]!;
        if (Math.abs(cx) > 1 + s.r * sx) return false;
        const cy = A[3]! * s.cx + A[4]! * s.cy + A[5]! * s.cz + B[1]!;
        return Math.abs(cy) <= 1 + s.r * sy;
      };
      // Caster level: quads of about two shadow texels.
      const quadsWanted = 2 * cascade.texelSize * GRID_QUADS;
      const targetLevel = Math.max(0, Math.min(capMaxLevel(b.cap, b.def.terrain!.maxRenderLevel), Math.ceil(Math.log2(b.tree.faceSize / quadsWanted))));
      casterScratch.length = 0;
      b.tree.selectCasters(frameIndex, targetLevel, inside, casterScratch);
      if (casterScratch.length > 0) {
        const time = clock;
        const fullStart = instanceCount;
        for (const it of casterScratch) {
          if (it.quadrant >= 0) continue;
          pushInstance(recordOf(b, it.node, time), -1);
        }
        const quadStart = instanceCount;
        for (const it of casterScratch) {
          if (it.quadrant < 0) continue;
          pushInstance(recordOf(b, it.node, time), it.quadrant);
        }
        const end = instanceCount;
        uploadRecords();
        if (end > fullStart) device.queue.writeBuffer(instanceBuffer, fullStart * 4, instances, fullStart, end - fullStart);
        b.stats.casters += end - fullStart;
        pass.setPipeline(casterPipeline);
        pass.setBindGroup(2, b.tileGroup);
        drawLists(pass, [fullStart, quadStart - fullStart], [quadStart, end - quadStart]);
      }
      const t1 = performance.now();
      cpu.shadow += t1 - t0;
      if (!rocksSeparate && casterScratch.length > 0) {
        rocks?.drawShadow(pass, cascade, b.id);
        cpu.rocks += performance.now() - t1;
      }
      if (!coverSeparate && casterScratch.length > 0) {
        const t2 = performance.now();
        cover?.drawShadow(pass, cascade, b.id);
        cpu.cover += performance.now() - t2;
      }
      drawMs += performance.now() - t0;
    },

    /**
     * The temporal sequences start again (before a frame-exact capture, with a step in
     * the frame index). What the terrain carries from frame to frame and what a restart does with it:
     *  - the level ranges ease towards their target (K): snapped by the next selection;
     *  - a tile fades in when it was not drawn the frame before: the frame before is, once, the last frame
     *    before the restart (SelectParams.resume), and fades that were running are done;
     *  - chunks of ground cover fade in by the feature's clock: done as well.
     * Everything else that is stamped with a frame index is an age that a step only shortens (requests,
     * eviction, retries) or a phase of eight frames (the request-only passes). After the call the feature is
     * idle when nothing is streaming.
     */
    resetTemporal() {
      if (!initialised) return;
      resumeFrame = frameIndex;
      snapMaterials = true;
      for (const b of bodies) {
        b.K = 0;
        for (const n of b.tree.allNodes()) n.fadeSeconds = 0;
      }
      cover?.resetTemporal();
    },

    isIdle() {
      if (!initialised) return false;
      // (A pipeline that is not built from the chunks as they are now: the picture is not the scene's yet.)
      if (!pipes.settled()) return false;
      if (!streamer.isIdle()) return false;
      if (rocks && !rocks.isIdle()) return false;
      if (cover && !cover.isIdle()) return false;
      // A tile still relaxing from its fade-in changes the image, and so do level ranges that are still moving.
      // And so does a detail scale the view can show whose layers are not in yet, or are still being let in
      // (with the far layers: the ground cover's leaf atlas).
      return bodies.every(
        (b) => b.frameIndex !== frameIndex || (b.tree.fading === 0 && Math.abs(b.K - b.targetK) <= 0.002 * b.targetK && b.scalesShown >= b.scalesNeeded && (b.scalesNeeded < 2 || (b.leaves !== 'waiting' && b.leaves !== 'asked'))),
      );
    },

    requestMaterials(bodyId: string, scales = DETAIL_SCALES): Promise<void> {
      const b = bodies.find((x) => x.id === bodyId);
      if (!b) return Promise.reject(new Error(`terrain: no body "${bodyId}" is drawn`));
      askMaterials(b, scales);
      if (materialsShown(b, scales)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => materialWaiters.push({ body: b, scales, resolve, reject }));
    },

    setArriving(on: boolean): void {
      arriving = on;
    },

    rocks: rocksFeature,
    cover: coverFeature,

    dispose() {
      streamer?.dispose();
      rocks?.dispose();
      cover?.dispose();
    },

    debug: {
      stats() {
        return {
          stream: streamer.stats(),
          bodies: Object.fromEntries(bodies.map((b) => [b.id, { ...b.stats }])),
          records: recordsUsed,
          instances: instanceCount,
          selectMs,
          prefetchMs,
          lodScale,
          demand: { ...demand },
          cpu: { ...cpu, hooks: prepareMs + drawMs },
          materialBytes: bodies.reduce((a, b) => a + b.set.bytes, 0),
          rocks: rocks ? rocks.stats() : { instances: 0, chunks: 0, triangles: 0, unbuilt: 0 },
          cover: cover ? cover.stats() : { instances: 0, chunks: 0, triangles: 0, unbuilt: 0, fading: 0 },
        };
      },
      setStreamDelay(ms: number) {
        streamer.setDelay(ms);
      },
      setUploadBudget(tiles: number, ms: number) {
        streamer.setUploadBudget(tiles, ms);
        // The rock field gathers its chunks inside a share of the same time (0.6 ms of the default 2).
        rocks?.setBuildBudget(0.3 * streamer.options.uploadMs);
      },
      setMorphEnabled(on: boolean) {
        morphEnabled = on;
      },
      setRocksEnabled(on: boolean) {
        rocksEnabled = on;
      },
      setCoverEnabled(on: boolean) {
        coverEnabled = on;
      },
      setCoverOptions(o: Partial<CoverOptions>) {
        cover?.setOptions(o);
      },
      setShadowCasting(on: boolean) {
        castEnabled = on;
      },
      nearestCover(bodyId: string, kindId: string, latDeg: number, lonDeg: number) {
        const b = bodies.find((x) => x.id === bodyId);
        // (A body the authority does not hold has no heights and no cover built.)
        if (!b || !cover || !provider.bodyLoaded(bodyId)) return null;
        const dir = latLonToDir(latDeg * DEG, lonDeg * DEG);
        const point = v3.scale(dir, b.def.radius + provider.heightAt(bodyId, dir));
        const hit = cover.nearest(bodyId, kindId, point);
        if (!hit) return null;
        const r = v3.len(hit.position);
        return { latDeg: Math.asin(hit.position.z / r) / DEG, lonDeg: Math.atan2(hit.position.y, hit.position.x) / DEG, radiusM: hit.radius, heightM: hit.height, groundM: r - b.def.radius, distanceM: hit.distance };
      },
      provider: () => provider,
      bodies: () => bodies.map((b) => b.id),
      groundPlans: (bodyId) => bodies.find((x) => x.id === bodyId)?.groundPlans ?? 0,
      materials: () => Object.fromEntries(bodies.map((b) => [b.id, { needed: b.scalesNeeded, asked: b.set.scalesAsked, in: b.set.scalesIn, shown: b.scalesShown, leaves: b.leaves, ...b.set.read }])),
      residency(bodyId) {
        const b = bodies.find((x) => x.id === bodyId);
        if (!b || b.frameIndex < 0) return null;
        const levels = b.def.terrain!.maxRenderLevel + 1;
        const wanted = new Array<number>(levels).fill(0);
        const resident = new Array<number>(levels).fill(0);
        for (const n of b.tree.allNodes()) {
          if (n.neededFrame !== b.frameIndex || n.level >= levels) continue;
          wanted[n.level]!++;
          if (n.state === TILE_READY) resident[n.level]!++;
        }
        let wantedLevel = 0;
        let residentLevel = -1;
        let complete = true;
        for (let l = 0; l < levels; l++) {
          if (wanted[l]! > 0) wantedLevel = l;
          if (complete && resident[l] === wanted[l]) residentLevel = l;
          else complete = false;
        }
        return { wantedLevel, residentLevel: Math.min(residentLevel, wantedLevel), wanted, resident };
      },
      readyTiles(bodyId, level, latDeg, lonDeg, limit) {
        const b = bodies.find((x) => x.id === bodyId);
        if (!b) return [];
        const dir = latLonToDir(latDeg * DEG, lonDeg * DEG);
        const found: { key: TileKey; d: number }[] = [];
        for (const n of b.tree.allNodes()) {
          if (n.level !== level || n.state !== TILE_READY) continue;
          found.push({ key: n.key, d: Math.hypot(n.frame.cHat.x - dir.x, n.frame.cHat.y - dir.y, n.frame.cHat.z - dir.z) });
        }
        return found
          .sort((p, q) => p.d - q.d)
          .slice(0, limit)
          .map((f) => f.key);
      },
      readyTileAt(bodyId, latDeg, lonDeg, maxLevel = 99) {
        const b = bodies.find((x) => x.id === bodyId);
        if (!b) return null;
        const dir = latLonToDir(latDeg * DEG, lonDeg * DEG);
        let best: TileKey | null = null;
        for (let level = 0; level <= Math.min(maxLevel, b.def.terrain!.maxRenderLevel); level++) {
          const n = b.tree.node(dirToTile(dir, level).key);
          if (!n || n.state !== TILE_READY) break;
          best = n.key;
        }
        return best;
      },
      settledAt(bodyId, dir) {
        const b = bodies.find((x) => x.id === bodyId);
        return b !== undefined && b.tree.settledAt(dir, b.frameIndex);
      },
      async readTile(bodyId, key) {
        const b = bodies.find((x) => x.id === bodyId);
        const n = b?.tree.node(key);
        if (!b || !n || n.state !== TILE_READY) throw new Error(`terrain: tile ${key.face}/${key.level}/${key.x}/${key.y} of "${bodyId}" is not ready`);
        const read = async (texture: GPUTexture, layer: number, size: number, bytesPerTexel: number): Promise<ArrayBuffer> => {
          const rowBytes = Math.ceil((size * bytesPerTexel) / 256) * 256;
          const buffer = device.createBuffer({ size: rowBytes * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const encoder = device.createCommandEncoder();
          encoder.copyTextureToBuffer({ texture, origin: [0, 0, layer] }, { buffer, bytesPerRow: rowBytes, rowsPerImage: size }, [size, size, 1]);
          device.queue.submit([encoder.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          const src = new Uint8Array(buffer.getMappedRange());
          const out = new Uint8Array(size * size * bytesPerTexel);
          for (let y = 0; y < size; y++) out.set(src.subarray(y * rowBytes, y * rowBytes + size * bytesPerTexel), y * size * bytesPerTexel);
          buffer.unmap();
          buffer.destroy();
          return out.buffer;
        };
        const heights = new Float32Array(await read(streamer.heights.texture, n.heightLayer, GRID_VERTS, 4));
        const normal = new Uint8Array(await read(streamer.normals.texture, n.normalLayer, 256, 4));
        const albedo = n.imageLayer >= 0 ? new Uint8Array(await read(streamer.albedo.texture, n.imageLayer, 256, 4)) : null;
        const aux = n.imageLayer >= 0 ? new Uint8Array(await read(streamer.aux.texture, n.imageLayer, 256, 2)) : null;
        return { heights, albedo, aux, normal };
      },
    },
  };
  return feature;
}
