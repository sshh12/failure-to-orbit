/**
 * CDLOD ranges, the morph window and the warp-aware level cap (rendering-design 4.2 / 4.3).
 * Pure float64 maths shared by the CPU selection and (through per-tile uniforms) the vertex shader.
 *
 * Levels: 0 = one tile per cube face; `faceSize` = mean edge of a level-0 tile = pi R / 2.
 *   size(l)  = faceSize / 2^l                          mean tile edge (the same for every tile of a level)
 *   range(l) = 2 K size(l) = splitDist(l - 1)          tiles of level l are used within this distance
 * A node of level l is replaced by its children where a child's shell patch comes within range(l + 1) of
 * an observer (tested per child, so the L / L+1 border always lies at a distance >= range(l + 1)).
 *
 * Morph factor of a vertex of a level-l tile at distance d:  k = clamp((d / range(l) - m0) / (m1 - m0), 0, 1).
 * Crack-freedom needs (a) k = 1 wherever a level-l tile borders level l-1 geometry: every such border is at
 * d >= range(l) > m1 range(l); and (b) k = 0 on the coarser side there: border points are at most one tile
 * diagonal beyond range(l), so the coarser level (range twice as long) must not start morphing before
 * 0.5 + diag / (4 K size) of ITS range. With the gnomonic cube a tile is up to 1.27 x the mean size, so
 * m0 >= 0.5 + 0.5 / K covers it with margin; at the default K = 2.44 that is the 0.70 of the design.
 */

/** Quads per tile edge. */
export const GRID_QUADS = 64;
/** Vertices per tile edge. */
export const GRID_VERTS = GRID_QUADS + 1;

/** Smallest K the selection runs with (very wide fields of view would otherwise break the morph window). */
export const LOD_K_MIN = 1.25;
export const LOD_K_MAX = 64;

/**
 * Split-distance factor K: a tile at distance K x size shows its quads at `pxPerQuad` pixels.
 * `renderHeightPx` is the INTERNAL render height, so dynamic resolution relieves geometry too.
 */
export function lodK(renderHeightPx: number, fovY: number, pxPerQuad: number): number {
  const k = renderHeightPx / (2 * Math.tan(fovY / 2) * GRID_QUADS * pxPerQuad);
  return Math.min(LOD_K_MAX, Math.max(LOD_K_MIN, k));
}

export interface MorphWindow {
  /** Morph starts at m0 x range(l) and is complete at m1 x range(l). */
  m0: number;
  m1: number;
}

export function morphWindow(K: number): MorphWindow {
  const m0 = Math.min(0.9, Math.max(0.7, 0.5 + 0.5 / K));
  return { m0, m1: Math.max(0.95, m0 + 0.08) };
}

/**
 * A floor under the level ranges: tiles of `level` are used within `range` of an observer however small
 * they are on screen, and each coarser level within twice the range of the next. It keeps the relief of a
 * body in its geometry while the body is a small disc: the whole-body shadow cascade casts from the tiles
 * that are drawn, and a level-0 mesh has no craters to cast a shadow at the terminator.
 */
export interface ReliefFloor {
  level: number;
  range: number;
}

/** Distance within which tiles of `level` are used (= split distance of their parent). Infinite for level 0. */
export function levelRange(level: number, K: number, faceSize: number, relief?: ReliefFloor | null): number {
  if (level <= 0) return Infinity;
  const range = (2 * K * faceSize) / 2 ** level;
  return relief && level <= relief.level ? Math.max(range, relief.range * 2 ** (relief.level - level)) : range;
}

/** Distance-based morph factor of a level-`level` vertex at distance `d` (0 for level 0: nothing to morph to). */
export function morphFactor(level: number, d: number, K: number, faceSize: number, w: MorphWindow, relief?: ReliefFloor | null): number {
  if (level <= 0) return 0;
  const x = (d / levelRange(level, K, faceSize, relief) - w.m0) / (w.m1 - w.m0);
  return x <= 0 ? 0 : x >= 1 ? 1 : x;
}

/** Seconds a tile must stay useful under time warp. */
export const WARP_TILE_SECONDS = 2;

/**
 * Continuous level cap under fast ground motion: c = log2(faceSize / (groundSpeedPerWallSecond x 2 s)).
 * The deepest level requested is floor(c); a tile of level l is drawn with a morph factor of at least
 * clamp(l + 1 - c, 0, 1), so the finest allowed level has always faded into its parent before it is
 * dropped and nothing pops at any warp factor.
 */
export function warpLevelCap(faceSize: number, groundSpeed: number, maxLevel: number): number {
  if (!(groundSpeed > 0)) return maxLevel + 1;
  const c = Math.log2(faceSize / (groundSpeed * WARP_TILE_SECONDS));
  return Math.min(maxLevel + 1, Math.max(0, c));
}

/** Levels the camera's warp cap may rise in one frame (`capRise`). */
export const CAP_RISE_PER_FRAME = 1;

/**
 * The camera's cap of this frame: the cap its ground speed gives (`warpLevelCap`), but no more than
 * CAP_RISE_PER_FRAME levels above the cap of the frame before. A ground speed that falls is taken at once
 * (GroundSpeed), and the cap with it: when the clock rate drops from 50x to 10x the cap rises 2.3 levels in
 * one frame, and the selection of that frame refines the whole view by as many levels - hundreds of nodes
 * made, measured and asked for in one walk (3.2 ms of a frame of 6.3 at the end of the 50x coast before the
 * powered descent, the same frame in three runs of the flight spec). Level by level the same nodes are made
 * over two or three frames; a camera that comes to rest from a thousandfold clock (no level allowed) has its
 * full depth after as many frames as the body has levels, a third of a second, and each level still fades in
 * tile by tile; the ground under a craft has its own observer and its own cap, which is not held back. A cap
 * that falls is never held back.
 */
export function capRise(previous: number, target: number): number {
  return target > previous + CAP_RISE_PER_FRAME ? previous + CAP_RISE_PER_FRAME : target;
}

/** Seconds of frames whose slowest one is an observer's ground speed (GroundSpeed). */
export const SPEED_WINDOW_SECONDS = 0.25;
/** Doublings per second by which a ground speed may rise: the warp cap falls by at most this many levels a second. */
export const SPEED_RISE_LEVELS = 8;
/** Speed from which a rise is counted, m/s (below it no level of any body is capped). */
export const SPEED_FLOOR = 1;

/**
 * Ground speed of one LOD observer per wall-clock second, for its warp cap. The slowest frame of the last
 * SPEED_WINDOW_SECONDS is taken, so a camera cut, a view blend (0.6 s of a camera flying between two rigs)
 * and a single long frame are not flight; a speed that rises is followed by SPEED_RISE_LEVELS doublings a
 * second (the cap falls level by level, an eighth of a second each, and every level has faded into its parent
 * before it is dropped, whatever the jump: a smoothing of the speed itself let the cap fall six levels in the
 * first frame of a thousandfold warp), one that falls at once (the cap rises, and what comes back fades in
 * tile by tile anyway). The moment a camera comes to rest the ground under it
 * has its full detail again: after a return from the map view that used to take one to five seconds.
 */
export class GroundSpeed {
  speed = 0;
  private readonly speeds: number[] = [];
  private readonly spans: number[] = [];
  private total = 0;

  /** One frame in which the observer moved `step` metres over the ground in `dt` seconds. */
  update(step: number, dt: number): number {
    const span = Math.max(dt, 1e-4);
    this.speeds.push(step / span);
    this.spans.push(span);
    this.total += span;
    // Keep the shortest run of frames that covers the window, and never fewer than three (one long frame
    // with a cut in it is not flight either).
    while (this.spans.length > 3 && this.total - this.spans[0]! >= SPEED_WINDOW_SECONDS) {
      this.total -= this.spans.shift()!;
      this.speeds.shift();
    }
    let slowest = Infinity;
    for (const s of this.speeds) if (s < slowest) slowest = s;
    if (slowest <= this.speed) this.speed = slowest;
    else this.speed = Math.min(slowest, Math.max(this.speed, SPEED_FLOOR) * 2 ** (SPEED_RISE_LEVELS * span));
    return this.speed;
  }

  reset(): void {
    this.speed = 0;
    this.speeds.length = 0;
    this.spans.length = 0;
    this.total = 0;
  }
}

/**
 * Share of the largest pool that the live demand may take before the level ranges are shrunk (POOL_HIGH), the
 * share they are shrunk or grown to (POOL_TARGET) and the share below which they grow again (POOL_LOW).
 */
export const POOL_HIGH = 0.92;
export const POOL_TARGET = 0.86;
export const POOL_LOW = 0.78;
/**
 * The fixed floor of the factor on K until request terrain-render-15 (`fitLodScale`'s default). The feature held
 * the factor to the larger of this and what keeps K at LOD_K_MIN; at 1440 lines and a field of view of 48 degrees
 * or more the second is the larger, and it is the floor the feature passes now at every lens (`lodScaleFloor`).
 */
export const LOD_SCALE_MIN = 0.4;
/** Largest growth of the factor per second. */
export const LOD_SCALE_GROWTH = 0.5;

/**
 * THE FLOOR OF THE FACTOR ON K FOLLOWS THE LENS. `fullK` = the K of the frame's lens
 * and render height (`lodK`). The ranges of a narrow lens are long - K grows as 1 / tan(fov / 2) - and the tiles a
 * view asks for grow with them, level by level, the more so the lower the view runs over the ground (counted
 * headless on a synthetic coast, tests/unit/terrain-render/lens.test.ts: a view at eye height over the sea at its
 * full K asks for 0.3 pools at 55 degrees, 3.8 at 8 and 11 at 4). A fixed floor of LOD_SCALE_MIN left a long
 * lens's view at the pool's edge or over it (8 degrees: 1.0 pools at the floor; 4: 2.6), so the floor is the share
 * of the full K that keeps K at LOD_K_MIN: what the feature held already wherever that is above 0.4 (the game's
 * lenses at 1440 lines), lower for a long lens, which then draws what the pools hold, its quads larger on the
 * screen than the setting asks.
 */
export function lodScaleFloor(fullK: number): number {
  return Math.min(1, LOD_K_MIN / fullK);
}

/**
 * THE RANGES GROW NO FASTER THAN THE POOLS HAVE ROOM FOR: the largest K the next
 * selection may use when the one it wants is larger than the one in use. A lens drawn in from 55 to 8 degrees
 * multiplies K by 7.4 in one frame, and the first selection at the new K asked for 3.7 pools before the fit could
 * answer (it measures what a selection used). A view's demand grows at most with the area of its rings, K^2, so
 * from `usedK` at `ratio` of the fullest pool (the demand of the view at `usedK`, streamed in: `selectionK`) the
 * next selection may go to usedK sqrt(POOL_HIGH / ratio) and stay inside the fit's band; never below `usedK`
 * (shrinking is the fit's: `fitLodScale`); nothing measured caps nothing. A view whose K does not rise is never
 * capped: at a fixed lens and render height nothing changes, and a view that the fit would leave at its full K
 * (its demand there inside the band) still reaches it, in steps.
 */
export function lensGrowthCap(usedK: number, ratio: number): number {
  return ratio > 0 ? usedK * Math.max(1, Math.sqrt(POOL_HIGH / ratio)) : Infinity;
}

/**
 * The factor on K that fits a view into the tile pools. `ratio` = live demand /
 * capacity of the fullest pool, measured with the ranges at `usedScale` of their full size. The demand of a
 * view goes with the area of its rings, K^2, so the factor that brings it to POOL_TARGET is
 * usedScale sqrt(POOL_TARGET / ratio). It only moves when the demand leaves the band POOL_LOW..POOL_HIGH (a
 * tenth of K of hysteresis), down at once (K itself follows smoothly), up by LOD_SCALE_GROWTH per second.
 * `floor`: the smallest factor (`lodScaleFloor` of the lens; LOD_SCALE_MIN by default).
 */
export function fitLodScale(scale: number, usedScale: number, ratio: number, dt: number, floor = LOD_SCALE_MIN): number {
  if (ratio > POOL_HIGH) return Math.max(floor, Math.min(scale, usedScale * Math.sqrt(POOL_TARGET / ratio)));
  if (scale < 1 && ratio < POOL_LOW) {
    const fit = usedScale * Math.sqrt(POOL_TARGET / Math.max(ratio, 0.01));
    return Math.min(1, Math.max(scale, Math.min(fit, scale * (1 + LOD_SCALE_GROWTH * Math.max(0, dt)))));
  }
  return scale;
}

/**
 * Tiles the camera selection of a body may still want (not resident) for its view to count as streamed in: a K
 * above the one in use is taken only then (`selectionK`), so that the demand it grows from is the view's whole.
 * A view in motion wants a few tiles at its edges in most frames; a view at a new K wants a level of them.
 */
export const LENS_SETTLED_WANTS = 32;

/**
 * The K a body's next selection aims at (the feature eases its K towards it): the lens's K (`lodK` of the render
 * height, the field of view and the quality setting) times the fit's factor, held to K's own bounds. Above
 * `usedK` (the K of the selection before; 0 = none yet) it goes only when the view at `usedK` has streamed in
 * (`settled`: its camera selection wanted at most LENS_SETTLED_WANTS tiles) and no further than `lensGrowthCap`
 * allows from the demand `ratio` that view made: a lens drawn in from 55 to 8 degrees refines the view in steps
 * that each fit, where the first selection at the new K asked for several pools at once.
 */
export function selectionK(lensK: number, scale: number, usedK: number, ratio: number, settled: boolean): number {
  const k = Math.min(LOD_K_MAX, Math.max(LOD_K_MIN, lensK * scale));
  if (usedK <= 0 || k <= usedK) return k;
  return settled ? Math.min(k, lensGrowthCap(usedK, ratio)) : usedK;
}

/**
 * The fit's factor on K after a selection at `usedK` whose demand was `ratio` of the fullest pool: `fitLodScale`
 * with the floor of the lens (`lodScaleFloor`), and never under that floor.
 */
export function fitLensScale(scale: number, usedK: number, lensK: number, ratio: number, dt: number): number {
  const floor = lodScaleFloor(lensK);
  return Math.max(floor, fitLodScale(scale, Math.min(1, usedK / lensK), ratio, dt, floor));
}

/** Morph floor the cap imposes on tiles of `level` (see warpLevelCap). */
export function capMorph(level: number, cap: number): number {
  const k = level + 1 - cap;
  return k <= 0 ? 0 : k >= 1 ? 1 : k;
}

/** Deepest level the cap allows to be requested and drawn. */
export function capMaxLevel(cap: number, maxLevel: number): number {
  return Math.max(0, Math.min(maxLevel, Math.floor(cap)));
}

/** smoothstep(0, 1, x). */
export const smooth01 = (x: number): number => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

/** Seconds a newly drawn tile takes to relax from the fully morphed state (rendering-design 4.7). */
export const FADE_IN_SECONDS = 0.35;
/** The same in the first seconds after a camera cut, and how long those are: nothing on the screen goes on that a step would break. */
export const FAST_FADE_SECONDS = 0.12;
export const FAST_FADE_WINDOW = 3;

/** Forced morph of a tile `age` seconds after it was first drawn: 1 at 0, 0 from FADE_IN_SECONDS on. */
export function fadeMorph(age: number): number {
  return 1 - smooth01(age / FADE_IN_SECONDS);
}
