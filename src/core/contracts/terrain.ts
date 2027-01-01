/**
 * Terrain data contracts: tile manifests, tile access, and the height authority that both the renderer
 * and the physics use. Implemented by src/terrain (CPU, no DOM/GPU); consumed by src/sim and src/render.
 */
import type { FaceId, TileKey } from '../geo/cubeSphere';
import type { Vec3 } from '../math/vec3';
import type { SurfaceDef } from './defs';

/** Inclusive rectangle of tiles at one level on one face. */
export interface TileRect {
  face: FaceId;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type TileLayerEncoding =
  /** FRT1 kind 1, zlib-compressed, 259 x 259 samples (extension "hgt"). Metres above the reference radius. */
  | 'frt1-height'
  /** FRT1 kind 2, zlib-compressed, 256 x 256 (extension "u8"). */
  | 'frt1-u8'
  /**
   * WebP image, 256 x 256, OPAQUE sRGB colour (extension "webp"). Image tiles never carry alpha: lossy WebP
   * rewrites colour under transparent pixels and browsers premultiply on decode, so masks are separate
   * frt1-u8 layers. Decode with createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).
   */
  | 'webp';

export interface TileLayerManifest {
  encoding: TileLayerEncoding;
  /** File extension without the dot. */
  ext: string;
  /** Every tile of levels 0..globalMaxLevel exists on all six faces. */
  globalMaxLevel: number;
  /**
   * Sparse deeper coverage. Key = level (as a decimal string); value = rectangles of existing tiles at that
   * level. The pyramid is complete: every listed tile's parent exists (via a rect one level up or the global
   * levels). A tile is fetchable iff level <= globalMaxLevel or it lies in a rect of its level.
   */
  coverage: Record<string, TileRect[]>;
  /**
   * `height` layer only, optional: where each sparse level holds data GENUINELY FINER than its parent level.
   * Key = level (decimal string, a sparse level); value = rectangles of tiles, every one of them inside
   * `coverage` of that level (a manifest that lists a source tile outside the coverage, or at a global
   * level, is rejected). Bakes extend `coverage` one tile or more beyond the area their source data covers
   * and fill that margin with parent-identical (upsampled) data, so that the run-time blend ring lies on
   * data that equals the parent; `sourceCoverage` lists the tiles touching the area where the level's
   * source has a non-zero weight AND resolves wavelengths below the parent level's (a source coarser than
   * the parent level's posting adds nothing: such a level lists `[]`, or is left out).
   *
   * The height authority keys the effective level E on these rectangles (see SOURCE_BLEND_TILES), so
   * procedural amplification is replaced exactly where real detail begins; the data blend D,
   * `layerHasTile` and residency keep using `coverage`. Absent field = every sparse level is finer than its
   * parent over its whole coverage (E keys on `coverage`, the COVERAGE_BLEND_TILES recursion). When the
   * field is present, a sparse level without a key, or with an empty list, has no finer data anywhere.
   */
  sourceCoverage?: Record<string, TileRect[]>;
  /** frt1-height only: preferred metres-per-count per level (index = level); tiles may use a coarser power of two. */
  heightScales?: number[];
  /** frt1-u8 only: meaning of the byte values, e.g. land-cover class ids, or { land: 0, water: 255 }. */
  classes?: Record<string, number>;
  /** Data provenance for the credits screen. */
  sources: string[];
}

/** Whole-body rasters that are not tiled (equirectangular, row 0 = north, column 0 = lon -180). */
export interface GlobalMapManifest {
  /** Path relative to the tile set root. */
  path: string;
  width: number;
  height: number;
  /** Channel meaning, e.g. ["coverage", "cloudTop"] or ["r", "g", "b"]. */
  channels: string[];
  format: 'png' | 'webp';
}

/** /tiles/{tileset}/manifest.json */
export interface TileManifest {
  formatVersion: 1;
  tileset: string;
  /** Reference radius the heights are relative to, m. */
  radius: number;
  mapping: 'gnomonic-cube';
  /** Layer name -> description. Standard names: height, albedo, watermask, night, landcover. */
  layers: Record<string, TileLayerManifest>;
  globals: Record<string, GlobalMapManifest>;
  /** Coarse height pyramid level that is small enough to keep resident for the whole body (impact prediction). */
  residentHeightLevel: number;
  attribution: string[];
  /** Changes whenever tiles are re-baked (cache busting). */
  contentHash: string;
}

/**
 * Class ids of the standard `landcover` layer (frt1-u8, one channel). Bakes map their sources (ESA
 * WorldCover regionally, a documented colour/height heuristic globally) onto these ids; the terrain
 * amplification and the detail-material selection key off them.
 */
export const LANDCOVER_CLASS = {
  unknown: 0,
  water: 1,
  bareRock: 2,
  sand: 3,
  sparseScrub: 4,
  grass: 5,
  shrub: 6,
  trees: 7,
  crop: 8,
  builtUp: 9,
  snowIce: 10,
  wetland: 11,
} as const;
export type LandcoverClassName = keyof typeof LANDCOVER_CLASS;

/**
 * Standard layer names. A tile set may omit layers that make no sense for the body.
 * `watermask` (frt1-u8, 256 x 256, same coverage as `albedo`): 0 = land, 255 = open water, values between
 * for anti-aliased shorelines. Render-only (physics decides water from the height).
 */
export const TILE_LAYER = { height: 'height', albedo: 'albedo', watermask: 'watermask', night: 'night', landcover: 'landcover' } as const;

/**
 * Width, in tiles of the level in question, of the ring along the edge of SPARSE coverage over which that
 * level's data is blended into its parent level (64 samples of a 256-cell tile).
 *
 * Coverage weight w_L(p) of level L at a point p (a pure function of the manifest, never of residency):
 *   - L <= globalMaxLevel: 1.   No level-L tile contains p: 0.
 *   - otherwise, with (u, v) in [0,1]^2 the coordinates of p in its level-L tile T:
 *       d = the smallest Euclidean distance, in tile units, from (u, v) to the unit square of any of the 8
 *           neighbouring level-L tile positions that the manifest does NOT contain (neighbours across a cube
 *           edge are found by mapping a point just beyond T's edge through dirToTile); Infinity if none;
 *       w_L = smootherstep(min(1, d / COVERAGE_BLEND_TILES)),  smootherstep(x) = x^3 (6 x^2 - 15 x + 10).
 * w_L is C2-continuous, 0 on the coverage boundary and 1 from a quarter tile inside it.
 *
 * Data height:      D_g = bicubic(level g = globalMaxLevel),  D_L = D_(L-1) + w_L (bicubic_L - D_(L-1)).
 * Effective level:  E_g = g,                                  E_L = E_(L-1) + s_L (L - E_(L-1)),
 *                   s_L = w_L when the height layer has no `sourceCoverage`; otherwise the SOURCE weight of
 *                   SOURCE_BLEND_TILES below.
 * So the surface is exactly the parent-level surface on a coverage boundary: no wall where high-resolution
 * regions end, whatever the two sources disagree by. The effective level (fractional) is what procedural
 * amplification keys its octave and crater-size weights on, so synthetic detail also fades smoothly there.
 * Bakes keep regions of interest at least COVERAGE_BLEND_TILES inside their coverage rectangles.
 */
export const COVERAGE_BLEND_TILES = 0.25;

/**
 * Width, in tiles of the level in question, of the ring inside a `TileLayerManifest.sourceCoverage` boundary
 * over which the effective level E rises to that level.
 *
 * Source weight s_L(p): computed exactly like the coverage weight w_L above, but on the rectangles of
 * `sourceCoverage[L]` instead of `coverage[L]` (0 where no source tile of level L contains p, and for a
 * level with no source tiles) and rising over SOURCE_BLEND_TILES instead of COVERAGE_BLEND_TILES:
 *   s_L = smootherstep(min(1, d / SOURCE_BLEND_TILES)).
 * Like w_L it is a pure function of the manifest. One tile, not a quarter: source rectangles are
 * tile-granular, so the real detail begins anywhere in the outermost source tile and fades in over the
 * bake's feather (measured on the Moon: 0.1-0.3 of its full value 0.2-0.3 tile inside the source boundary,
 * about 0.5 at half a tile, 0.8-1 at one tile); a quarter-tile ring switched the procedural detail off half
 * a tile before the real detail arrived.
 *
 * Consequences: inside a coverage margin (covered, but outside the source rectangles) the data equals the
 * parent's and E stays at the parent level, so the parent's procedural detail continues unchanged up to
 * where real data replaces it. Regions of interest (landing sites, the pad) lie at least SOURCE_BLEND_TILES
 * inside the source rectangles of every level they rely on.
 */
export const SOURCE_BLEND_TILES = 1;

/** Does `layer` contain tile `key`? Pure function of the manifest. */
export function layerHasTile(layer: TileLayerManifest, key: TileKey): boolean {
  if (key.level <= layer.globalMaxLevel) return true;
  const rects = layer.coverage[String(key.level)];
  if (!rects) return false;
  for (const r of rects) {
    if (r.face === key.face && key.x >= r.x0 && key.x <= r.x1 && key.y >= r.y0 && key.y <= r.y1) return true;
  }
  return false;
}

/** Deepest level <= maxLevel at which `layer` has a tile containing the given tile (walks up the pyramid). */
export function deepestAvailable(layer: TileLayerManifest, key: TileKey): TileKey {
  let k = key;
  while (k.level > 0 && !layerHasTile(layer, k)) k = { face: k.face, level: k.level - 1, x: k.x >> 1, y: k.y >> 1 };
  return k;
}

/**
 * Byte-level access to a tile root. Implementations: fetch-based (browser, workers) and fs-based (vitest,
 * tools). Returns the file exactly as stored (still zlib-compressed for FRT1 layers).
 */
export interface TileSource {
  manifest(tileset: string): Promise<TileManifest>;
  /**
   * Resolves null when the manifest says the tile does not exist; rejects on I/O errors for tiles that should.
   * `first`: a player can do nothing until it is here. A source that lets only a few reads out at a time sends it
   * before all others that wait.
   */
  tile(tileset: string, layer: string, key: TileKey, first?: boolean): Promise<Uint8Array | null>;
  /** Raw bytes of a global map or other file under the tile set root. */
  file(tileset: string, relPath: string): Promise<Uint8Array>;
}

/**
 * Where tile bytes come from (v2). Plain data, so a tile worker receives it in its
 * init message and the same worker code streams from any source. `createTileSource(spec)` in src/terrain
 * turns it into a `TileSource`.
 *   fs     a directory of plain tile files (Node only: vitest and tools)
 *   fetch  plain files over HTTP (the dev server's /tiles)
 *   pack   content-addressed, range-readable packs from an ordered mirror list (production and the local
 *          stack). `packListUrl` answers with the pack list: the mirrors in order, their addressing mode and
 *          slice size, and per tile set the index location; nothing of it is compiled into the client.
 *          `cache` adds the OPFS cache in front of the network (absent or null = none).
 * `TilePackIndex` (the index format) and `PackList` (what `packListUrl` serves) are at the end of this
 * file: `platform-delivery` defined them in src/terrain/packIndex.ts, the lead lifted them here at the
 * lead step of sub-wave 3.2 (2026-11-16), and that module re-exports them and keeps the codec.
 */
export type TileSourceSpec =
  | { kind: 'fs'; root: string }
  | { kind: 'fetch'; baseUrl: string }
  /** `memoryBytes`: recent reads the page's reader keeps (default: the reader's choice). */
  | { kind: 'pack'; packListUrl: string; cache?: { kind: 'opfs'; maxBytes: number } | null; memoryBytes?: number };

export type SurfaceKind = 'land' | 'water';

/** Where the terrain under a point currently stands in terms of loaded detail. */
export interface TerrainResidency {
  /** Deepest data level resident at the point, and the deepest level the manifest offers there. */
  residentLevel: number;
  availableLevel: number;
  /**
   * Fractional effective data level E at the point (see COVERAGE_BLEND_TILES and SOURCE_BLEND_TILES): the
   * level whose real detail the surface carries there. It equals `availableLevel` well inside the source
   * rectangles of every level (at least SOURCE_BLEND_TILES from their boundary; without `sourceCoverage`,
   * COVERAGE_BLEND_TILES inside the coverage). It is LOWER, by design, in a coverage margin and at a level
   * whose source is no finer than its parent: tiles of `availableLevel` exist and are loaded there, but
   * they hold parent-identical data, and procedural amplification fills in from E down.
   */
  effectiveLevel: number;
  /** True when every level that contributes at the point is resident (collision uses final data). */
  complete: boolean;
}

/**
 * THE height authority. One implementation (src/terrain) serves physics (collision, radar altitude, impact
 * prediction), tile baking for the renderer (in workers) and rock/crater placement. Requirements:
 *  - Deterministic and pure given the same resident data; on a loaded body it never throws for a valid
 *    direction.
 *  - height = data height D (Catmull-Rom bicubic of the data tiles, blended across the edges of sparse
 *    coverage exactly as specified at COVERAGE_BLEND_TILES) + site/terrain modifiers + band-limited
 *    procedural amplification with wavelengths >= lambdaMin. The function is continuous everywhere:
 *    across tiles, cube faces, coverage edges, and in lambdaMin.
 *  - With `lambdaMin` omitted the COLLISION SURFACE is returned: the bilinear interpolation of the height
 *    function sampled on the vertex grid of the body's max-render-level tiles (65 x 65 vertices per tile,
 *    band limit = 2 quads). That is exactly the mesh the renderer draws at full detail, so legs, wheels and
 *    boots touch what is drawn (difference < 3 cm). Collision vertices are evaluated LAZILY, one at a
 *    time, and memoised: a collision query evaluates at most the 4 vertices of the quad it falls in (well
 *    under 0.1 ms the first time, a table lookup afterwards). No query ever builds a whole 65 x 65 grid.
 *  - With `lambdaMin` given, the height function is evaluated analytically with amplification wavelengths
 *    >= lambdaMin only (cost falls as lambdaMin grows); used for altimetry, prediction and tile baking.
 *  - Amplification starts below the data resolution that the MANIFEST offers at the point (its fractional
 *    effective level E, which varies smoothly across coverage edges), not below the level that happens to
 *    be resident, so detail never doubles up while finer data is streaming and never ends at a wall.
 *  - Synchronous: queries never wait for I/O. If finer data is still loading, the best resident ancestor
 *    is used (see residency()); callers that need final data await loadDisc() first.
 * All directions are unit vectors in the body-fixed frame; heights are metres above the reference radius
 * (the sphere of `BodyDef.radius`, also on a body with a `shape`: the ground stands at radius + height).
 *
 * AN UNLOADED BODY HAS NO HEIGHTS, ONLY BOUNDS (review 1 of solar-system-sim, finding 1). A provider may
 * serve bodies LAZILY: nothing of such a body is in memory until a slot holds it (`loadBody`, `loadDisc`),
 * and everything of it is dropped when its last slot is released. `bodyLoaded` says which it is now. On a
 * body that is not loaded:
 *  - `heightAt`, `stableHeightAt`, `normalAt`, `surfaceKind`, `surfaceAt` and `prewarmCollision` THROW a
 *    `TerrainNotLoadedError`. They never answer 0, the datum or any other plausible value: a number that is
 *    not the ground must not reach a step, an event search or a read-out.
 *  - `elevationRange` ANSWERS: it comes from the body's definition alone. Every conservative decision about
 *    a body that is not loaded is made against it: above its `max` (the TOP: radius + max) there is no
 *    ground and nothing need be loaded; a path that comes below the top needs the body loaded FIRST
 *    (`loadBody`, awaited through the session's `terrainPending`) and only then asks for heights.
 *  - `residency` answers that nothing is resident (`residentLevel` -1, `complete` false).
 * Synchronous queries never start a load: a load whose completion no step awaits would make the simulation
 * depend on I/O timing.
 *
 * MEMORY IS BOUNDED AND RELEASED (finding 3). Everything a provider holds is held by a SLOT, a name its
 * requester chooses ("vessel:<id>", "impact:<id>", "body:<island>"): a slot holds ONE body at a time (the
 * body of its latest request) and, after `loadDisc`, the tiles of that disc. A new request of the same slot
 * replaces what it held; `release(slot)` lets go of it. A load that does not fit the provider's byte budget
 * is not an exception: `loadBody` and `loadDisc` resolve to a `TerrainLoadResult` whose `ok` is false, with
 * what is held and by whom, and leave the provider as it was before the call.
 */
export interface TerrainProvider {
  /** Throws `TerrainNotLoadedError` on a body that is not loaded. */
  heightAt(bodyId: string, dir: Vec3, lambdaMin?: number): number;
  /**
   * THE STABLE SURFACE: the band-limited height at no finer a band than the body's resident pyramid resolves
   * everywhere (`heightAt(bodyId, dir, max(lambdaMin, that band))`). It is a function of the body, the
   * direction and `lambdaMin` ALONE: the same answer whenever it answers at all, whatever finer tiles other
   * requests left resident, before and after a release and a reload, in every provider over the same
   * library and data. It is what a read-out, the trigger of the terrain regime and the events of a conic
   * take (invariant 12). Throws `TerrainNotLoadedError` on a body that is not
   * loaded: "throws before, the value after", never a value that moves with a load.
   */
  stableHeightAt(bodyId: string, dir: Vec3, lambdaMin: number): number;
  /** Unit outward surface normal in the body-fixed frame, by central differences over `baseline` metres. Throws `TerrainNotLoadedError` on a body that is not loaded. */
  normalAt(bodyId: string, dir: Vec3, baseline: number): Vec3;
  /** 'water' where the body has an ocean and the solid surface is below sea level. Throws `TerrainNotLoadedError` on a body that is not loaded. */
  surfaceKind(bodyId: string, dir: Vec3): SurfaceKind;
  /**
   * What the solid ground is made of: the paving of an earthwork, else the sea floor below sea level, else the
   * land cover's class, else the body's default. Throws `TerrainNotLoadedError` on a body that is not loaded.
   */
  surfaceAt(bodyId: string, dir: Vec3): SurfaceDef;
  /**
   * True when the body's resident pyramid is in memory now: its synchronous queries answer. Always true for a body the provider does not serve lazily.
   * With a direction: a height is known there. The two differ only where the small file of a place stands in for the body
   * (src/terrain/region.ts): beyond what that one reaches the queries answer with the top of the elevation range, which is no height.
   */
  bodyLoaded(bodyId: string, dir?: Vec3): boolean;
  /**
   * Hold the body under `slot` and load it if it is not loaded: its manifest and its resident pyramid (the
   * coarse levels of the whole body, which the stable surface is made of). Resolves `{ ok: true }` when the
   * synchronous queries of the body answer; `{ ok: false, reason: 'overBudget' }` when the pyramid does not
   * fit the byte budget beside what other slots hold (nothing is held or changed by the call then; the
   * caller releases a slot it can do without, or keeps its vessel above the top of the body's range); and
   * `{ ok: false, reason: 'released' }` when the slot was released or pointed at another body before the
   * load completed. Rejects only on an I/O error of the tile source. A body that is loaded already
   * (preloaded, or held by another slot) resolves `{ ok: true }` without any I/O.
   */
  loadBody(bodyId: string, slot: string): Promise<TerrainLoadResult>;
  /**
   * Load, and keep resident under `slot`, every data tile the height function reads within `radius` metres
   * of the point, at all contributing levels, so that the full-detail surface there is final; the slot then
   * holds the body as `loadBody` does (a body that is not loaded is loaded first). A moving vessel names the
   * same slot again and replaces its own disc instead of accumulating discs. Results as `loadBody`: an
   * over-budget disc leaves the slot holding what it held before the call. `only`: a part of the levels, and the
   * full-detail surface there is NOT final then. A number: those whose samples stand at least that many metres apart
   * (a surface good to metres). 'stable': those the stable surface is made of (a wide disc of them is a few tiles, one
   * of half the body's circumference the whole body).
   */
  loadDisc(bodyId: string, dir: Vec3, radius: number, slot: string, only?: number | 'stable'): Promise<TerrainLoadResult>;
  /**
   * Promise `owner` the memory a disc of `radius` metres takes at the most, wherever on the body it lies, for what `slots` come
   * to pin: within it they are not refused, whatever others ask for. Decided at once; a refusal changes nothing. The
   * body is loaded. Absent: the provider is not bounded.
   */
  book?(owner: string, bodyId: string, radius: number, slots: readonly string[]): TerrainLoadResult;
  unbook?(owner: string): void;
  /**
   * True for a body this provider holds whole only in its coarsest levels: its stable surface is the one every other
   * provider has only inside the discs that are in (`loadDisc`), and a coarser one elsewhere. Never so on a server.
   * Absent: of no body.
   */
  regional?(bodyId: string): boolean;
  /**
   * True where the ground at a direction is that of a place whose small file stands in for the tiles (src/terrain/region.ts):
   * it is firm, and nobody waits there for the surface round it. Absent: nowhere.
   */
  standsIn?(bodyId: string, dir: Vec3): boolean;
  /**
   * Let go of a slot: the tiles it pinned become evictable, and a lazily served body that no slot holds any
   * more is RELEASED (every tile of it and its collision memo dropped; its synchronous queries throw again
   * until it is loaded again, and then answer exactly what they answered before). Releasing a slot that
   * holds nothing does nothing. Whoever requested under a slot releases it when its purpose ends (a vessel
   * removed, an impact marker gone, an island that left the body).
   */
  release(slot: string): void;
  /**
   * The v1 form of `loadDisc` (slot 'default' when none is named): the same request, but an over-budget
   * load REJECTS instead of resolving to a result. Kept only until the island's round of review 1 has moved
   * its terrain policy to `loadDisc`; that round removes this member.
   */
  ensureLoaded(bodyId: string, dir: Vec3, radius: number, slot?: string): Promise<void>;
  /**
   * Evaluate up to `maxVertices` not-yet-memoised collision-surface vertices within `radius` metres of the
   * point, nearest first, and return how many are still missing. Deterministic (a count budget, no clock).
   * Lets the sim spread the cost of warming the touchdown area over many steps before contact. Throws
   * `TerrainNotLoadedError` on a body that is not loaded.
   */
  prewarmCollision(bodyId: string, dir: Vec3, radius: number, maxVertices: number): number;
  /** Never throws for a served body: on one that is not loaded it reports nothing resident and `complete` false. */
  residency(bodyId: string, dir: Vec3): TerrainResidency;
  /**
   * The body's ELEVATION RANGE: the lowest and the highest ground anywhere on it, metres above the reference
   * radius, as its definition declares them (`BodyTerrainDef.minElevation` / `maxElevation`). ALWAYS
   * AVAILABLE: it needs no data, so it answers for a body that is not loaded exactly as for a loaded one.
   * `max` is the TOP every conservative decision is made against (the interface comment). The range bounds
   * the ground itself (every height this interface answers); what stands ON the ground (rocks, structures)
   * is the consumer's margin.
   */
  elevationRange(bodyId: string): { min: number; max: number };
  /**
   * HOW FAR THE GROUND CAN STAND ABOVE THE STABLE SURFACE, m: a PROVEN upper bound, over every direction of
   * the body, of (ground - `stableHeightAt(bodyId, dir, lambdaMin)`), for the resident pyramid this provider
   * holds of the body. The ground is every height this interface answers at a band no coarser than the stable
   * surface's: the collision surface and `heightAt` at any `lambdaMin` up to it. Proven means no sampling: the
   * data part comes from an exhaustive pass over every baked tile of the body, the procedural part from the
   * amplification's bound by construction (src/terrain/surfaceBounds.ts says how; docs/handoff/
   * solar-system-sim.md has the number per body).
   *
   * IT IS WHAT THE TRIGGER OF THE TERRAIN REGIME MUST EXCEED. A consumer that decides on the stable surface
   * that a vessel is clear of the ground (the island: the terrain regime begins at a radar altitude above the
   * stable surface, docs/handoff/island-core.md invariant 12) is right only while that altitude is greater
   * than this bound: real ground may stand this far above the surface it measured from. Where the bound
   * exceeds the trigger of the rules, the trigger must be raised to it on that body.
   *
   * NULL when nothing is proven for the body's data at the resident level in use (a tile set with neither proof
   * nor field: it was baked again since the pass over it): nothing may then be concluded from the stable
   * surface about the ground above it. It is the greatest value of `stableSurfaceBoundAt` over the body. Throws `TerrainNotLoadedError` on a body that is not loaded (the bound belongs
   * to the pyramid in memory, like the stable surface itself).
   */
  stableSurfaceBound(bodyId: string, lambdaMin: number): number | null;
  /**
   * THE SAME BOUND AT A PLACE, m: a PROVEN upper bound of (ground - `stableHeightAt(bodyId, dir, lambdaMin)`) at
   * the direction `dir` (body-fixed; it need not be unit), from the same exhaustive pass kept per cell of a grid
   * over the body (src/terrain/surfaceField.ts). Two properties a consumer may rely on:
   *  - IT IS NEVER BELOW THE TRUTH AT THE PLACE: the ground at `dir` stands no higher above the stable surface
   *    at `dir` than this (it is an upper envelope of the cells: at least the bound of every cell the point lies
   *    in), and it is never above `stableSurfaceBound(bodyId, lambdaMin)`, which is its greatest value.
   *  - IT HAS NO STEP: it is continuous in `dir` over the whole body, across the cells, the faces and the corners
   *    of the grid, and changes by a bounded amount per metre of ground. A consumer may therefore make a trigger
   *    of it that follows a moving vessel (the island's terrain regime: the altitude at which the regime begins
   *    under each member) without anything it derives from the trigger jumping.
   * Like the stable surface it is a function of the body, the direction and the band alone, the same in every
   * provider over the same library and data. NULL as `stableSurfaceBound` (nothing proven for the body's data);
   * where a body has a bound but no field for the level it is held at, the body's own bound at every place.
   * Throws `TerrainNotLoadedError` on a body that is not loaded.
   */
  stableSurfaceBoundAt(bodyId: string, dir: Vec3, lambdaMin: number): number | null;
}

/**
 * A synchronous surface query named a body that is not loaded (`TerrainProvider`: an unloaded body has no
 * heights, only bounds). The remedy is the caller's: hold the body (`loadBody`, awaited) before a path can
 * come below the top of `elevationRange`.
 */
export class TerrainNotLoadedError extends Error {
  readonly bodyId: string;
  /** The member that was called. */
  readonly query: string;
  constructor(bodyId: string, query: string) {
    super(
      `terrain: body "${bodyId}" is not loaded, so ${query} has no answer for it (an unloaded body has no heights, only its elevationRange): ` +
        `hold it first with loadBody("${bodyId}", slot) and await the result (the session's terrainPending) before any query below the top of its range`,
    );
    this.name = 'TerrainNotLoadedError';
    this.bodyId = bodyId;
    this.query = query;
  }
}

/** A lazily served body in memory now, as an over-budget `TerrainLoadResult` lists it. */
export interface TerrainHolding {
  bodyId: string;
  /** Bytes it holds of the budget: its resident pyramid, the discs pinned on it and its collision memo. */
  bytes: number;
  /** The slots holding it, sorted: releasing all of them releases the body. */
  slots: string[];
}

/** What `TerrainProvider.loadBody` and `loadDisc` resolve to. */
export type TerrainLoadResult =
  | { ok: true }
  | {
      ok: false;
      /** The load does not fit the provider's byte budget beside what is pinned now. Nothing was changed. */
      reason: 'overBudget';
      bodyId: string;
      slot: string;
      /** Bytes the request needed beyond what is in memory, the budget, the bytes in use and how many of them no slot pins (evictable). */
      neededBytes: number;
      budgetBytes: number;
      usedBytes: number;
      evictableBytes: number;
      /** The lazily served bodies in memory, largest first: what releasing a slot would free. */
      held: TerrainHolding[];
    }
  | {
      ok: false;
      /** The slot was released, or pointed at another body, before the load completed: it holds nothing of this request. */
      reason: 'released';
      bodyId: string;
      slot: string;
    };

/**
 * THE REFUSAL: the authority's answer to a load that does not fit its byte budget. It is what a session
 * holds its clock for when ground it needs cannot come into memory (`LocalSession.terrainRefusal`,
 * session.ts): the body, what the load needed, the budget, and what is held and by whom.
 */
export type TerrainRefusal = Extract<TerrainLoadResult, { ok: false; reason: 'overBudget' }>;

/** What a session says that stands for ground which is on its way. */
export const TERRAIN_LOADING = 'Terrain data loading';

const MIB = 1024 * 1024;

/**
 * A refusal in ONE sentence: what a session shows a player (`TimeView.limitedBy`, kind 'held') and what a
 * headless run ends with. One statement of it, for every session and every runner.
 */
export function terrainRefusalText(r: TerrainRefusal): string {
  const held = r.held.map((h) => h.bodyId).join(', ');
  return `Terrain memory is full: ${r.bodyId} needs ${(r.neededBytes / MIB).toFixed(1)} MiB more, ${(r.usedBytes / MIB).toFixed(0)} of ${(r.budgetBytes / MIB).toFixed(0)} MiB are in use${held ? ` (held: ${held})` : ''}`;
}

/** A collidable rock placed by the shared hash (same instances are drawn by the renderer). */
export interface RockInstance {
  /** Unit body-fixed direction of the rock's base point and its height above the reference radius. */
  dir: Vec3;
  baseHeight: number;
  /** Bounding radius, m. */
  radius: number;
  /** Mesh variant index and deterministic orientation/scale seed. */
  variant: number;
  seed: number;
}

/** Optional extension of the terrain authority for scattered surface objects. */
export interface RockField {
  /** All rocks with radius >= minRadius whose base lies within `radius` metres of `dir`. Deterministic. Throws `TerrainNotLoadedError` on a body that is not loaded. */
  rocksNear(bodyId: string, dir: Vec3, radius: number, minRadius: number): RockInstance[];
}

// ------------------------------------------------------------------------------------------------- packs
// The delivery format of baked data: the JSON header of a pack index object and the
// pack list. Types only: the binary records, the Morton order, the boot pack and the validation are in
// src/terrain/packIndex.ts, which re-exports everything below. A client reads the pack list from
// `TileSourceSpec.packListUrl`, and the tile source reads the index of each set it names.

/** Version of the pack index and of the pack list (`v` of both). */
export const PACK_FORMAT_VERSION = 1;

/** One pack an index refers to. */
export interface PackRef {
  hash: string;
  bytes: number;
}

/** A kind of group: the layers stored together, in this order. `files` is the plain-file kind. */
export interface PackKind {
  name: string;
  layers: string[];
}

/** One section of records: ordinals [first, first + count) of (kind, level, face), at [offset, offset + bytes) of the index object. */
export interface PackSection {
  k: number;
  l: number;
  f: number;
  first: number;
  count: number;
  offset: number;
  bytes: number;
}

/** A plain file of a set: [pack number, offset, length, sha256 of the file (32 hex)]. */
export type PackFileEntry = [number, number, number, string];

/** The JSON header of a `.idx` object. */
export interface TilePackIndex {
  v: typeof PACK_FORMAT_VERSION;
  /** Set name: a tile set (`earth`) or a file set (`sky`, `assets`). */
  set: string;
  /** `tiles` when the set has a manifest.json (a TileManifest), `files` for a plain file set. */
  type: 'tiles' | 'files';
  /** The manifest's contentHash at packing time (tile sets). */
  contentHash: string | null;
  packs: PackRef[];
  kinds: PackKind[];
  sections: PackSection[];
  /** Path relative to the set root (forward slashes) -> location. Tile sets list manifest.json here. */
  files: Record<string, PackFileEntry>;
}

/**
 * The pack list: what a client reads from `TileSourceSpec.packListUrl`. Signed once per
 * UTC day by the role that holds the packs credential; never compiled into the client.
 *   mirrors   ordered candidates. `objects` maps a content hash to its own (presigned) URL; otherwise the URL
 *             is `base + hash` (mode `ranges`) or `base + hash + '/' + n` (mode `slices`, slice n of
 *             `sliceBytes`). Relative URLs resolve against the pack list's own URL.
 *   sets      per set the index object (hash and bytes) and, of a tile set, its manifest's contentHash: THE GROUND
 *             IN FORCE. The server's height authority reads the same list, so a client that holds bytes of another
 *             contentHash (an old boot pack, a page older than the server) stands on other ground.
 */
export interface PackListMirror {
  id: string;
  mode: 'ranges' | 'slices';
  sliceBytes?: number;
  base?: string;
  objects?: Record<string, string>;
}

export interface PackList {
  v: typeof PACK_FORMAT_VERSION;
  /** UTC day the bucket URLs were signed for (YYYY-MM-DD). */
  signedDay: string | null;
  /** Seconds after which a client fetches the list again (it also does on a 403). */
  refreshAfterS: number;
  mirrors: PackListMirror[];
  sets: Record<string, { index: string; indexBytes: number; contentHash: string | null }>;
}
