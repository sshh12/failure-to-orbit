/**
 * WHAT STANDS FROM FRAME TO FRAME WHILE NOTHING IT DEPENDS ON HAS CHANGED (core-2
 * part 3): the camera selection of a view at rest (`sameView`: the feature then restamps the tiles of the
 * frame before instead of walking the tree, quadtree.ts `restamp`), and a request-only pass that asked for
 * nothing (`prefetchRests`). Pure: the feature holds the records and asks.
 */
import type { Vec3 } from '@/core/math';
import type { LodObserverFixed, ViewFrustum } from './quadtree';

/** The view a body's camera selection was last walked for, while it wanted and faded nothing. */
export interface KeptView {
  /** The last frame the selection stood for, and the tree's version at the walk. */
  frame: number;
  version: number;
  K: number;
  cap: number;
  observers: LodObserverFixed[];
  planes: Vec3[];
}

/**
 * An observer may stand this far (m, per axis) from where it stood at the walk, and its bias differ by as
 * much, before the selection is walked again; a side plane of the frustum may have turned by this much (per
 * component of its unit normal).
 *
 * What a selection that stands for a view this close to its own can get wrong is the visibility flag of a
 * tile whose bound touches a side plane: a sliver of at most KEEP_TOLERANCE_M / (distance x pixel angle) of a
 * pixel at the frame's edge - a twelfth of a pixel for ground 1.7 m from the eye at 1440 lines, less further
 * away - and KEEP_PLANE_TOLERANCE / pixel angle = a seventieth of a pixel from a turn. Which tiles are split
 * is decided by distances of metres. A frame-exact capture walks in any case (`resume`).
 *
 * The bias and the planes were compared EXACTLY and to 1e-9 until the round of 2026-12-03 (section 16.3 of
 * the hand-off has what the flight spec's read-out of `WALK_WHY` found).
 */
export const KEEP_TOLERANCE_M = 1e-4;
export const KEEP_PLANE_TOLERANCE = 1e-5;

/**
 * WHY A BODY'S CAMERA SELECTION WAS WALKED IN A FRAME (`TerrainDebug.stats().cpu.walkWhy`, of the body nearest
 * to the camera), or that it was not: the first of these that applied. A view at rest is expected to read
 * `kept` in nearly every frame; any other value names what moved.
 */
export const WALK_WHY = {
  /** Not walked: the selection of the frame before stood. */
  kept: 0,
  /** The last walk asked for a tile, was still asking for its view whole, or drew a tile that was fading in. */
  wanted: 1,
  eager: 2,
  fading: 3,
  /** A camera cut; a restart of the temporal sequences; the body was not selected in the frame before. */
  cut: 4,
  resume: 5,
  gap: 6,
  /** A tile arrived or went; a tile that was given up for want of room may be asked for again. */
  tiles: 7,
  deferred: 8,
  /** The level ranges (K) or the camera's warp cap changed. */
  K: 9,
  cap: 10,
  /** Another number of observers; an observer's bias, kind or cap; the camera moved; another observer moved. */
  observers: 11,
  observerKind: 12,
  cameraMoved: 13,
  observerMoved: 14,
  /** The camera turned (its frustum's planes in the body's frame). */
  frustum: 15,
} as const;

/** Is the view of this frame the one a kept selection was walked for? `WALK_WHY.kept`, or what differs. */
export function sameView(kept: KeptView, observers: readonly LodObserverFixed[], frustum: ViewFrustum, K: number, cap: number): number {
  if (kept.K !== K) return WALK_WHY.K;
  if (kept.cap !== cap) return WALK_WHY.cap;
  if (kept.observers.length !== observers.length) return WALK_WHY.observers;
  for (let i = 0; i < observers.length; i++) {
    const o = observers[i]!;
    const k = kept.observers[i]!;
    if (Math.abs(o.bias - k.bias) > KEEP_TOLERANCE_M || o.vessel !== k.vessel || o.cap !== k.cap) return WALK_WHY.observerKind;
    if (Math.abs(o.pos.x - k.pos.x) > KEEP_TOLERANCE_M || Math.abs(o.pos.y - k.pos.y) > KEEP_TOLERANCE_M || Math.abs(o.pos.z - k.pos.z) > KEEP_TOLERANCE_M) return i === 0 ? WALK_WHY.cameraMoved : WALK_WHY.observerMoved;
  }
  for (let i = 0; i < 4; i++) {
    const pl = frustum.planes[i]!;
    const k = kept.planes[i]!;
    if (Math.abs(pl.x - k.x) > KEEP_PLANE_TOLERANCE || Math.abs(pl.y - k.y) > KEEP_PLANE_TOLERANCE || Math.abs(pl.z - k.z) > KEEP_PLANE_TOLERANCE) return WALK_WHY.frustum;
  }
  return WALK_WHY.kept;
}

/**
 * A prefetch pass that asked for nothing is not walked again while the tiles held, the ranges and its viewpoint
 * are what they were: for at most this many frames (a walk also keeps what it uses from being evicted: fewer
 * than the 90 frames a touched tile is protected for), and while the viewpoint has moved less than this share
 * of its height over the ground.
 */
export const PREFETCH_REST_FRAMES = 64;
export const PREFETCH_REST_STEP = 0.05;
/** The side planes of a resting pass may have turned by this much (per component of a unit normal: half a degree). */
export const PREFETCH_REST_TURN = 0.01;

/**
 * A request-only pass that asked for nothing (every tile its viewpoint would use is resident): what it was
 * walked for.
 */
export interface PrefetchRest {
  frame: number;
  version: number;
  K: number;
  cap: number;
  eye: Vec3;
  /** The viewpoint may have moved this far, m. */
  reach: number;
  /** The side planes the pass culled by (the camera's, for the pass ahead of it); null: its own, fixed by `eye`. */
  planes: Vec3[] | null;
}

/**
 * A REQUEST-ONLY PASS IS WORK ONLY WHILE IT HAS SOMETHING TO ASK FOR. A pass that asked for nothing walked a
 * whole view (0.5 to 2 ms near the ground) to find every tile of it resident; the next one, eight frames on,
 * found the same. Does the pass that last asked for nothing (`rest`) stand for the pass that is due now?
 */
export function prefetchRests(rest: PrefetchRest | null, frame: number, version: number, K: number, cap: number, eye: Vec3, planes: readonly Vec3[] | null): boolean {
  if (!rest || rest.version !== version || rest.K !== K || rest.cap !== cap || frame < rest.frame || frame - rest.frame > PREFETCH_REST_FRAMES) return false;
  const dx = rest.eye.x - eye.x;
  const dy = rest.eye.y - eye.y;
  const dz = rest.eye.z - eye.z;
  if (dx * dx + dy * dy + dz * dz > rest.reach * rest.reach) return false;
  if ((planes === null) !== (rest.planes === null)) return false;
  if (planes && rest.planes) {
    for (let i = 0; i < 4; i++) {
      const p = planes[i]!;
      const q = rest.planes[i]!;
      if (Math.abs(p.x - q.x) > PREFETCH_REST_TURN || Math.abs(p.y - q.y) > PREFETCH_REST_TURN || Math.abs(p.z - q.z) > PREFETCH_REST_TURN) return false;
    }
  }
  return true;
}
