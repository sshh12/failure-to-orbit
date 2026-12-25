/**
 * WHO GETS A LAYER OF A FULL POOL (pure: the streamer asks; round 2 of 2026-12-03).
 *
 * The pools are fixed, and after a minute of flight every layer holds a tile. A tile that arrives then takes
 * the layer of a tile that may go. Until this round a tile could go only when NOTHING had touched it for
 * KEEP_FRAMES - and a request-only pass (the view two seconds ahead, the view over the impact point) and the
 * caster walk of the shadow cascades touch hundreds of tiles every few frames that no view draws. On the way
 * down to the Moon (the flight spec, pages b698bbaa) the pools stood full with a live demand of 788 of 1,280:
 * arrivals waited for a layer (240 frames each, then given up for 900: 168 tiles by the end of the descent),
 * the camera selection wanted a tile in every frame of the approach, the terminal descent and the touchdown,
 * and the ground under the landed craft stood at level 17 of 18. And while as many arrivals wait as there are
 * workers, the streamer hands the workers nothing else (streamer.ts `dispatch`).
 *
 * THE RULE: what a view needs now comes first.
 *  - An arrival is NEEDED when a counted selection pass (a camera selection; the parked view under the map)
 *    used it within the frames a request lives for, or it is always resident.
 *  - A needed arrival may take the layer of any tile that no counted pass has used for KEEP_FRAMES, whoever
 *    else touched it since (a pass ahead, a caster walk): the least recently touched first.
 *  - An arrival that is only held ahead may take a free layer or that of a tile nothing has touched for
 *    KEEP_FRAMES, as before; while there is none it waits as before, but it is not counted among the waiters
 *    that hold the workers back, and when it is let go it may be asked for again at once (the camera may be
 *    the one that asks). The pass that asked for it does not run while the pools have no room for what it
 *    asks (`PoolDemand.room`, feature.ts).
 */
import { TILE_LOADING, TILE_READY, TILE_UPLOADING, type TileNode } from './quadtree';

/** Frames a queued request survives without being wanted again (prefetch passes run every few frames). */
export const STALE_FRAMES = 12;
/** Frames a READY tile is protected from eviction after it was last used (see `evictable`). */
export const KEEP_FRAMES = 90;

/**
 * Does a view need this tile now: a counted pass used it within the frames a request lives for, or it is always
 * resident? A tile of a level loaded AHEAD (`preload`: pinned only while it loads) is not needed by being
 * loaded ahead: before request terrain-render-15 it counted as always resident, took the layers of tiles no view
 * had used for KEEP_FRAMES, and with a long lens's view filling the pools it found none, waited and FAILED THE
 * PAGE as an always-resident tile that found no room ("pools too small"); its layers, given up again in the
 * pass that wrote them, were also the frame's duplicate mip attachments.
 */
export function neededNow(n: TileNode, frame: number): boolean {
  return (n.pinned && !n.preload) || n.neededFrame >= frame - STALE_FRAMES;
}

/**
 * May this READY tile give its layers to an arrival? Never: a tile that is always resident, one with resident
 * children or children on their way (they are drawn over it), one a counted pass used within KEEP_FRAMES, one
 * the upload pass of this very frame wrote (TileNode.readyFrame: the pass encodes the mips of what it wrote at
 * its end, and one layer written twice was two attachments of one mip pass). For an arrival that is only held
 * ahead (`forNeeded` false) also not: one that anything touched within KEEP_FRAMES. For an ALWAYS-RESIDENT
 * arrival (`forPin`) a tile a view used lately may go as well: the levels that stand in for everything else come
 * before any view's detail (the streamer keeps their layers free while they are on their
 * way, so this is the case only of pools a view had filled before they were asked for).
 */
export function evictable(n: TileNode, frame: number, forNeeded: boolean, forPin = false): boolean {
  if (n.state !== TILE_READY || n.pinned || n.readyChildren > 0 || n.readyFrame >= frame) return false;
  const limit = frame - KEEP_FRAMES;
  if (!forPin && n.neededFrame >= limit) return false;
  if (!forNeeded && n.lastTouched >= limit) return false;
  if (n.children && n.children.some((c) => c.state === TILE_LOADING || c.state === TILE_UPLOADING)) return false;
  return true;
}

/**
 * The tile that goes for an arrival: among those that may (`evictable`), the least recently touched; with
 * `needImage` only tiles that hold an image layer, with `needNight` (and no image needed) only tiles that
 * hold a night layer. `keep` (the arrival itself) never goes. Null: nothing may go. `forPin`: see `evictable`.
 */
export function pickEviction(nodes: Iterable<TileNode>, frame: number, keep: TileNode, needImage: boolean, needNight: boolean, forNeeded: boolean, forPin = false): TileNode | null {
  let best: TileNode | null = null;
  for (const n of nodes) {
    if (n === keep || !evictable(n, frame, forNeeded, forPin)) continue;
    if (needImage && n.imageLayer < 0) continue;
    if (needNight && !needImage && n.nightLayer < 0) continue;
    if (!best || n.lastTouched < best.lastTouched) best = n;
  }
  return best;
}

/** Tiles of a body in the levels 0..`level`. */
export const tilesTo = (level: number): number => 2 * (4 ** (level + 1) - 1);

/**
 * The pools and the workers' memory at `share` of their size, for a page that has to hold less. Never fewer layers than the tiles
 * that are always resident (`pinned`) and as many again for what a view needs, nor more than there were.
 */
export function fitPools<P extends { tileLayers: number; imageLayers: number; nightLayers: number; workerCacheBytes: number }>(pools: P, share: number, pinned: number): P {
  const fit = (layers: number): number => Math.max(Math.min(layers, 2 * pinned), Math.round(layers * share));
  return { ...pools, tileLayers: fit(pools.tileLayers), imageLayers: fit(pools.imageLayers), nightLayers: fit(pools.nightLayers), workerCacheBytes: Math.round(pools.workerCacheBytes * share) };
}
