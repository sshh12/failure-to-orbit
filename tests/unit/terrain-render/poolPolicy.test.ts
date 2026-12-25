/**
 * Who gets a layer of a full pool (poolPolicy.ts): what a view needs now comes first. Tiles of a real tree, with
 * the stamps the selection passes and the streamer leave on them.
 */
import { describe, expect, it } from 'vitest';
import { evictable, fitPools, KEEP_FRAMES, neededNow, pickEviction, STALE_FRAMES } from '@/render/terrain/poolPolicy';
import { BodyQuadtree, TILE_LOADING, TILE_READY, type TileNode } from '@/render/terrain/quadtree';

const FRAME = 10_000;

describe('the pools of a page that starts lower', () => {
  it('are smaller by its share, and still hold what is always resident with room for a view', () => {
    const whole = { tileLayers: 1280, imageLayers: 1024, nightLayers: 1024, workerCacheBytes: 96e6 };
    expect(fitPools(whole, 1, 252)).toEqual(whole);
    expect(fitPools(whole, 0.75, 252)).toEqual({ tileLayers: 960, imageLayers: 768, nightLayers: 768, workerCacheBytes: 72e6 });
    expect(fitPools(whole, 0.1, 252)).toMatchObject({ tileLayers: 504, imageLayers: 504 });
    expect(fitPools(whole, 0.1, 5000)).toMatchObject({ tileLayers: 1280, imageLayers: 1024 });
  });
});

/** A READY tile of level 5 with a tile layer, an image layer and a night layer, as the stamps say. */
function tiles(): { tree: BodyQuadtree; make: (x: number, stamps: Partial<Pick<TileNode, 'lastTouched' | 'neededFrame' | 'pinned' | 'imageLayer' | 'nightLayer'>>) => TileNode } {
  const tree = new BodyQuadtree(1_737_400, -9000, 10_000, null);
  let layer = 0;
  const make = (x: number, stamps: Partial<Pick<TileNode, 'lastTouched' | 'neededFrame' | 'pinned' | 'imageLayer' | 'nightLayer'>>): TileNode => {
    const n = tree.ensureNode({ face: 0, level: 5, x, y: 3 });
    n.state = TILE_READY;
    n.heightLayer = layer++;
    n.imageLayer = 100 + layer;
    n.nightLayer = 200 + layer;
    Object.assign(n, stamps);
    return n;
  };
  return { tree, make };
}

describe('an arrival is needed when a counted pass used it within the frames a request lives for', () => {
  it('a tile the camera asked for a moment ago is needed; one only a pass ahead asked for is not; an always-resident tile is', () => {
    const { make } = tiles();
    expect(neededNow(make(1, { neededFrame: FRAME - 1, lastTouched: FRAME - 1 }), FRAME)).toBe(true);
    expect(neededNow(make(2, { neededFrame: FRAME - STALE_FRAMES, lastTouched: FRAME }), FRAME)).toBe(true);
    expect(neededNow(make(3, { neededFrame: FRAME - STALE_FRAMES - 1, lastTouched: FRAME }), FRAME)).toBe(false);
    expect(neededNow(make(4, { neededFrame: -1, lastTouched: FRAME }), FRAME)).toBe(false);
    expect(neededNow(make(5, { neededFrame: -1, lastTouched: -1, pinned: true }), FRAME)).toBe(true);
  });
});

describe('which tile may give its layers to an arrival', () => {
  const { tree, make } = tiles();
  const drawn = make(1, { neededFrame: FRAME - 1, lastTouched: FRAME - 1 });
  const drawnLately = make(2, { neededFrame: FRAME - KEEP_FRAMES, lastTouched: FRAME - KEEP_FRAMES });
  const heldAhead = make(3, { neededFrame: -1, lastTouched: FRAME - 3 });
  const caster = make(4, { neededFrame: FRAME - KEEP_FRAMES - 400, lastTouched: FRAME - 1 });
  const old = make(5, { neededFrame: FRAME - KEEP_FRAMES - 400, lastTouched: FRAME - KEEP_FRAMES - 400 });
  const older = make(6, { neededFrame: -1, lastTouched: FRAME - KEEP_FRAMES - 900 });
  const pinned = make(7, { neededFrame: -1, lastTouched: -1, pinned: true });
  const parent = make(8, { neededFrame: -1, lastTouched: -1 });
  parent.readyChildren = 1;
  const waited = make(9, { neededFrame: -1, lastTouched: -1 });
  tree.childrenOf(waited)[2]!.state = TILE_LOADING;
  const all = [drawn, drawnLately, heldAhead, caster, old, older, pinned, parent, waited];

  it('never: a tile a counted pass used within KEEP_FRAMES, an always-resident one, one with children resident or on their way', () => {
    for (const forNeeded of [true, false]) {
      expect(evictable(drawn, FRAME, forNeeded)).toBe(false);
      expect(evictable(drawnLately, FRAME, forNeeded)).toBe(false);
      expect(evictable(pinned, FRAME, forNeeded)).toBe(false);
      expect(evictable(parent, FRAME, forNeeded)).toBe(false);
      expect(evictable(waited, FRAME, forNeeded)).toBe(false);
    }
  });

  it('a tile that is only held ahead, or only cast from, goes for an arrival a view needs - and not for one that is itself only held ahead', () => {
    expect(evictable(heldAhead, FRAME, true)).toBe(true);
    expect(evictable(caster, FRAME, true)).toBe(true);
    expect(evictable(heldAhead, FRAME, false)).toBe(false);
    expect(evictable(caster, FRAME, false)).toBe(false);
  });

  it('a tile nothing has touched for KEEP_FRAMES goes for either', () => {
    for (const forNeeded of [true, false]) {
      expect(evictable(old, FRAME, forNeeded)).toBe(true);
      expect(evictable(older, FRAME, forNeeded)).toBe(true);
    }
  });

  it('the least recently touched goes first; an arrival held ahead finds nothing once only held tiles are left', () => {
    const arrival = make(20, {});
    expect(pickEviction(all, FRAME, arrival, false, false, true)).toBe(older);
    expect(pickEviction(all, FRAME, arrival, false, false, false)).toBe(older);
    const left = all.filter((n) => n !== older && n !== old);
    // What a view needs takes the tile that was touched longest ago among those only held: the one held ahead
    // (touched by a pass every eight frames) before the one a cascade casts from (touched in every frame).
    expect(pickEviction(left, FRAME, arrival, false, false, true)).toBe(heldAhead);
    expect(pickEviction(left, FRAME, arrival, false, false, false)).toBeNull();
    // The arrival itself never goes.
    expect(pickEviction([older], FRAME, older, false, false, true)).toBeNull();
  });

  it('an arrival that needs an image layer takes a tile that has one; one that needs a night layer alone, a tile with one', () => {
    const arrival = make(21, {});
    const noImage = make(22, { neededFrame: -1, lastTouched: -5, imageLayer: -1, nightLayer: -1 });
    const noNight = make(23, { neededFrame: -1, lastTouched: -4, nightLayer: -1 });
    const whole = make(24, { neededFrame: -1, lastTouched: -3 });
    const three = [noImage, noNight, whole];
    expect(pickEviction(three, FRAME, arrival, false, false, true)).toBe(noImage);
    expect(pickEviction(three, FRAME, arrival, true, false, true)).toBe(noNight);
    expect(pickEviction(three, FRAME, arrival, true, true, true)).toBe(noNight);
    expect(pickEviction(three, FRAME, arrival, false, true, true)).toBe(whole);
  });
});
