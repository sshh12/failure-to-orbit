/**
 * When the ground of a place is in (BodyQuadtree.settledAt): what a flight down to a pad, and the craft's screen, wait
 * for. A craft on the pad wants its own ground far finer than the camera wants the ground around it.
 */
import { describe, expect, it } from 'vitest';
import { dirToTile, latLonToDir } from '@/core/geo/cubeSphere';
import type { Vec3 } from '@/core/math';
import { lodK, morphWindow } from '@/render/terrain/lod';
import { BodyQuadtree, TILE_EMPTY, type SelectParams, type TileNode } from '@/render/terrain/quadtree';
import { makeReady, observer, R } from './cdlodTwin';

const DEG = Math.PI / 180;
const K = lodK(1080, Math.PI / 3, 8);
const pad = latLonToDir(5 * DEG, 10 * DEG);
const around = latLonToDir(5 * DEG + 1000 / R, 10 * DEG);
const view: SelectParams = { frameIndex: 0, time: 0, observers: [observer(4.95, 10, 600), observer(5, 10, 3, 0, true)], K, window: morphWindow(K), cap: 17, maxLevel: 16, frustum: null, occluderRadius: 0, fadeSeconds: 0.1, prefetch: 0 };

/** The finest tile the view of frame `frame` draws at a place. */
const drawnAt = (tree: BodyQuadtree, dir: Vec3, frame: number): TileNode | null => {
  let best: TileNode | null = null;
  for (let level = 0; level <= view.maxLevel; level++) {
    const n = tree.node(dirToTile(dir, level).key);
    if (n && n.lastCovered === frame) best = n;
  }
  return best;
};

/** The view from its first frame until nothing is missing or fading, every tile coming in one frame after it was asked for. */
const streamIn = (tree: BodyQuadtree, each: (frame: number) => void): number => {
  for (const root of tree.roots) makeReady(tree, root);
  for (let frame = 1; frame < 1000; frame++) {
    tree.select({ ...view, frameIndex: frame, time: frame / 60 });
    each(frame);
    if (tree.wanted.length === 0 && tree.fading === 0) return frame;
    for (const n of tree.wanted) makeReady(tree, n);
    tree.wanted.length = 0;
  }
  throw new Error('the view did not come in');
};

describe('the ground of a place is in', () => {
  it('when it is drawn as fine as it will be there, not before, and however much finer the ground under the craft is', () => {
    const tree = new BodyQuadtree(R, -9130, 10790);
    expect(tree.settledAt(pad, 0), 'before the first view').toBe(false);
    const saidAt = new Map<Vec3, number>();
    const last = streamIn(tree, (frame) => {
      for (const place of [pad, around]) if (!saidAt.has(place) && tree.settledAt(place, frame)) saidAt.set(place, drawnAt(tree, place, frame)!.level);
    });
    const [atPad, atAround] = [drawnAt(tree, pad, last)!.level, drawnAt(tree, around, last)!.level];
    expect(atPad, 'the two places differ by more than a level').toBeGreaterThan(atAround + 1);
    expect(saidAt.get(pad)).toBe(atPad);
    expect(saidAt.get(around)).toBe(atAround);
  });

  it('no longer when its tile was let go: that place waits, the ground beside it does not', () => {
    const tree = new BodyQuadtree(R, -9130, 10790);
    const last = streamIn(tree, () => undefined);
    const gone = drawnAt(tree, pad, last)!;
    gone.state = TILE_EMPTY;
    tree.release(gone);
    tree.select({ ...view, frameIndex: last + 1, time: (last + 1) / 60 });
    expect(tree.settledAt(pad, last + 1)).toBe(false);
    expect(tree.settledAt(around, last + 1)).toBe(true);
  });
});
