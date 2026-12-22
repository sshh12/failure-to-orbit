/**
 * THE SETTLED SELECTION IS A FUNCTION OF THE CAMERA AND THE BODY (request ocean-15: "a picture is a function of
 * the scene"). One view is loaded many times, each load with a history of its own: the order in which the wanted
 * tiles arrive (children before their parents among them), the share of them that arrives at all, other cameras
 * the loader looked from before (eager descents, prefetch passes) and what those left resident, tiles let go of
 * and loaded again. Every load must settle on the same set of drawn tiles, quadrants and visibility flags, and
 * on the same shadow casters.
 *
 * What the selection depended on besides the scene, and what these cases hold it to:
 *  - the visibility of a quadrant a tile draws itself was decided by the bounds of the CHILD that is not drawn:
 *    the child's own where it happened to be resident, its inherited ones where not (on the real tiles: one
 *    view, thirteen loads, nine sets; tools/terrain/select-states.ts). It is decided by the bound of what the
 *    tile draws there, from the tile's own bake;
 *  - a node's inherited bounds were those of the moment the node was made, and a tile baked before its parent
 *    took the parent's inherited range for its morph: bounds are derived from the bakes that are held;
 *  - a tile whose own range leaves what its parent's range allows it (the slack of its level) was nearer by its
 *    own bounds than by the ones it is asked for with: drawn only where it happened to be resident. The second
 *    body of these cases is made of such tiles.
 */
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/core/math';
import { morphWindow } from '@/render/terrain/lod';
import { BodyQuadtree, quadrantRanges, TILE_EMPTY, TILE_READY, type DrawItem, type LodObserverFixed, type SelectParams, type TileNode, type ViewFrustum } from '@/render/terrain/quadtree';
import { KEEP_PLANE_TOLERANCE, KEEP_TOLERANCE_M } from '@/render/terrain/rest';
import { frameDir, type BoundSphere } from '@/render/terrain/tileMath';
import { heightAt, R } from './cdlodTwin';

const SEA = 0;
const MAX_LEVEL = 13;
const VERTS = 9;

/** Deterministic random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Body = (dir: Vec3, level: number, n: TileNode) => number;

/** The twin's band-limited body, lowered so that it has a sea. */
const smooth: Body = (dir, level) => heightAt(dir, level) - 900;

/**
 * A rough body: from level 6 on, one tile in three stands a fifth of its own size above (or below) its parent's
 * surface: fifteen times the slack the tree allows a level. Its range leaves what its parent's range allows it.
 */
const rough: Body = (dir, level, n) => {
  const h = heightAt(dir, level) - 900;
  if (level < 6) return h;
  const pick = (n.key.x * 7 + n.key.y * 13 + level * 5 + n.key.face) % 6;
  const size = (Math.PI * R) / 2 / 2 ** level;
  return pick === 0 ? h + 0.2 * size : pick === 1 ? h - 0.2 * size : h;
};

interface View {
  observer: LodObserverFixed;
  frustum: ViewFrustum;
}

/** A camera `altitude` metres over the datum at a place, heading and pitch in degrees, 16:9 with a vertical field of 60 degrees. */
function viewOf(latDeg: number, lonDeg: number, altitude: number, headingDeg: number, pitchDeg: number): View {
  const rad = Math.PI / 180;
  const la = latDeg * rad;
  const lo = lonDeg * rad;
  const dir = { x: Math.cos(la) * Math.cos(lo), y: Math.cos(la) * Math.sin(lo), z: Math.sin(la) };
  const el = Math.hypot(dir.x, dir.y);
  const east = { x: -dir.y / el, y: dir.x / el, z: 0 };
  const north = { x: dir.y * east.z - dir.z * east.y, y: dir.z * east.x - dir.x * east.z, z: dir.x * east.y - dir.y * east.x };
  const r = R + altitude;
  const pos = { x: dir.x * r, y: dir.y * r, z: dir.z * r };
  const h = headingDeg * rad;
  const p = pitchDeg * rad;
  const mix = (a: Vec3, sa: number, b: Vec3, sb: number): Vec3 => ({ x: a.x * sa + b.x * sb, y: a.y * sa + b.y * sb, z: a.z * sa + b.z * sb });
  const unit = (v: Vec3): Vec3 => {
    const l = Math.hypot(v.x, v.y, v.z);
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };
  const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  const f = unit(mix(mix(east, Math.sin(h), north, Math.cos(h)), Math.cos(p), dir, Math.sin(p)));
  const right = unit(cross(f, dir));
  const up = cross(right, f);
  const tanY = Math.tan(Math.PI / 6);
  const tanX = (tanY * 16) / 9;
  const plane = (a: Vec3, t: number, sign: number): Vec3 => unit(mix(f, t, a, sign));
  return { observer: { pos, r, dir, bias: 0, vessel: false }, frustum: { eye: pos, planes: [plane(right, tanX, -1), plane(right, tanX, 1), plane(up, tanY, -1), plane(up, tanY, 1)] } };
}

const K = 1.25;

function paramsOf(tree: BodyQuadtree, view: View, frameIndex: number, extra: Partial<SelectParams> = {}): SelectParams {
  return {
    frameIndex,
    time: frameIndex,
    observers: [view.observer],
    K,
    window: morphWindow(K),
    cap: MAX_LEVEL + 1,
    maxLevel: MAX_LEVEL,
    frustum: view.frustum,
    occluderRadius: tree.radius + SEA - 100,
    fadeSeconds: 0,
    prefetch: 0,
    relief: { level: 3, range: 16 * tree.radius },
    ...extra,
  };
}

/** The stand-in for the streamer: bakes of a body, kept per tile (a tile's bake is the same whenever it arrives). */
function stand(body: Body) {
  const bakes = new Map<number, { lo: number; hi: number; quads: Float32Array }>();
  const bakeOf = (n: TileNode): { lo: number; hi: number; quads: Float32Array } => {
    let b = bakes.get(n.id);
    if (!b) {
      const heights = new Float64Array(VERTS * VERTS);
      let lo = Infinity;
      let hi = -Infinity;
      for (let j = 0; j < VERTS; j++) {
        for (let i = 0; i < VERTS; i++) {
          const h = body(frameDir(n.frame, i / (VERTS - 1), j / (VERTS - 1)), n.level, n);
          heights[j * VERTS + i] = h;
          lo = Math.min(lo, h);
          hi = Math.max(hi, h);
        }
      }
      bakes.set(n.id, (b = { lo, hi, quads: quadrantRanges(heights, VERTS) }));
    }
    return b;
  };
  const arrive = (tree: BodyQuadtree, n: TileNode): void => {
    if (n.state === TILE_READY) return;
    const b = bakeOf(n);
    tree.applyBake(n, b.lo, b.hi, b.quads);
    n.state = TILE_READY;
  };
  const evict = (tree: BodyQuadtree, n: TileNode): void => {
    tree.dropChildren(n);
    n.state = TILE_EMPTY;
    n.lastCovered = -2;
    tree.release(n);
  };
  return { arrive, evict };
}

const signature = (items: readonly DrawItem[]): string[] => items.map((it) => `${it.node.key.face}/${it.node.key.level}/${it.node.key.x}/${it.node.key.y}${it.quadrant >= 0 ? `:q${it.quadrant}` : ''}${it.visible ? ' seen' : ''}`).sort();

interface Settled {
  drawn: string[];
  casters: string[];
  ready: number;
  /** READY tiles whose own range leaves what their parent's range allows them. */
  beyond: number;
  tree: BodyQuadtree;
  frame: number;
}

/** One load of a view: a history out of the load's own random numbers, then the view until nothing more is wanted. */
function load(body: Body, view: View, index: number, seed: number): Settled {
  const random = rng(seed * 7919 + index);
  const { arrive, evict } = stand(body);
  const tree = new BodyQuadtree(R, -9130, 10790, SEA);
  let frame = 1;
  for (const root of tree.roots) arrive(tree, root);
  // What the streamer does with a frame's wanted tiles: a share of them arrives, in an order of the load's own.
  const deliver = (share: number): number => {
    const wanted = tree.wanted.slice();
    tree.wanted.length = 0;
    for (let i = wanted.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [wanted[i], wanted[j]] = [wanted[j]!, wanted[i]!];
    }
    const count = Math.max(1, Math.ceil(wanted.length * share));
    for (const n of wanted.slice(0, count)) arrive(tree, n);
    return wanted.length;
  };
  if (index > 0) {
    // Other cameras before the view: eager descents ask for tiles under tiles that are not resident, so children
    // arrive before their parents; some of what they ask for never arrives.
    const looks = Math.floor(random() * 4);
    for (let k = 0; k < looks; k++) {
      const o = view.observer;
      const lat = (Math.asin(o.dir.z) * 180) / Math.PI + (random() - 0.5) * 0.4;
      const lon = (Math.atan2(o.dir.y, o.dir.x) * 180) / Math.PI + (random() - 0.5) * 0.4;
      const other = viewOf(lat, lon, 200 + 3000 * random(), 360 * random(), -5 - 60 * random());
      const eager = random() < 0.6;
      for (let p = 0, passes = 1 + Math.floor(random() * 6); p < passes; p++) {
        tree.select(paramsOf(tree, other, frame++, eager ? { eager: true } : {}));
        deliver(0.3 + 0.7 * random());
      }
    }
  }
  const settle = (share: number): void => {
    let eager = true;
    for (let pass = 0; pass < 4000; pass++) {
      tree.select(paramsOf(tree, view, frame++, eager ? { eager: true } : {}));
      if (deliver(share) === 0) {
        if (!eager) return;
        eager = false;
      }
    }
    throw new Error('the selection did not settle');
  };
  settle(index === 0 ? 1 : 0.2 + 0.8 * random());
  if (index > 0 && random() < 0.5) {
    // Let go of a share of the tiles that are resident and not drawn (the pools' eviction), and settle again.
    tree.select(paramsOf(tree, view, frame++));
    const idle = [...tree.allNodes()].filter((n) => n.state === TILE_READY && n.level > 3 && n.lastTouched < frame - 1 && !(n.children ?? []).some((c) => c.state === TILE_READY));
    for (const n of idle) if (random() < 0.5 && tree.node(n.key) === n) evict(tree, n);
    settle(0.5);
  }
  tree.select(paramsOf(tree, view, frame));
  expect(tree.wanted.length, `load ${index}: nothing is wanted by the settled view`).toBe(0);
  // The casters of a cascade around the camera, at the level of its texels.
  const eye = view.observer.pos;
  const inside = (s: BoundSphere): boolean => Math.hypot(s.cx - eye.x, s.cy - eye.y, s.cz - eye.z) - s.r < 20_000;
  const casters: DrawItem[] = [];
  tree.selectCasters(frame, 9, inside, casters);
  let ready = 0;
  let beyond = 0;
  for (const n of tree.allNodes()) {
    if (n.state !== TILE_READY) continue;
    ready++;
    if (n.dMin > n.hMin || n.dMax < n.hMax) beyond++;
  }
  return { drawn: signature(tree.items), casters: signature(casters), ready, beyond, tree, frame };
}

describe('one view, loaded many times', () => {
  const views: [string, View][] = [
    ['low over a coast, towards the horizon', viewOf(3.1, 7.3, 350, 120, -18)],
    ['eye height', viewOf(-22.4, 141.7, 2500, 40, -4)],
    ['from 30 km, looking down', viewOf(48.2, -75.9, 30_000, 300, -55)],
  ];
  for (const [bodyName, body] of [
    ['a smooth body', smooth],
    ['a rough body, one tile in three beyond what its parent allows it', rough],
  ] as [string, Body][]) {
    for (const [name, view] of views) {
      it(`${bodyName}, ${name}: every load settles on the same drawn set and the same casters`, () => {
        const first = load(body, view, 0, 11);
        expect(first.drawn.length).toBeGreaterThan(60);
        expect(first.drawn.some((x) => x.endsWith(' seen'))).toBe(true);
        expect(first.casters.length).toBeGreaterThan(6);
        // On the rough body the tiles of the hard kind are in the view.
        if (body === rough) expect(first.beyond).toBeGreaterThan(10);
        else expect(first.beyond).toBe(0);
        const residents = new Set<number>([first.ready]);
        for (let i = 1; i < 16; i++) {
          const next = load(body, view, i, 11);
          expect(next.drawn, `load ${i}: the drawn tiles, quadrants and their visibility`).toEqual(first.drawn);
          expect(next.casters, `load ${i}: the shadow casters`).toEqual(first.casters);
          residents.add(next.ready);
        }
        // The loads did differ in what they left resident: it is the drawn set that does not.
        expect(residents.size).toBeGreaterThan(3);

        // And with EVERYTHING resident that the view does not draw: every child of every drawn tile, and theirs.
        const { arrive } = stand(body);
        let frame = first.frame + 1;
        let extra = 0;
        for (let depth = 0; depth < 2; depth++) {
          for (const n of [...first.tree.allNodes()]) {
            if (n.state !== TILE_READY || n.level >= MAX_LEVEL) continue;
            for (const c of first.tree.childrenOf(n)) {
              if (c.state === TILE_READY) continue;
              arrive(first.tree, c);
              extra++;
            }
          }
        }
        expect(extra).toBeGreaterThan(first.drawn.length);
        first.tree.select(paramsOf(first.tree, view, frame++));
        first.tree.wanted.length = 0;
        first.tree.select(paramsOf(first.tree, view, frame));
        expect(signature(first.tree.items), 'with every child of the drawn tiles resident').toEqual(first.drawn);
      });
    }
  }
});

describe('the bounds of a tile follow the bakes that are held, not the order of their arrival', () => {
  it('a child baked before its parent has the bounds of one baked after it; a tile let go of has what its parent allows again', () => {
    const { arrive, evict } = stand(smooth);
    const snapshot = (n: TileNode): number[] => [n.hMin, n.hMax, n.dMin, n.dMax, n.cullTop, n.askTop, n.standInTop, n.sphere.r, n.cull.r, n.ask.r, n.standIn.r];
    const key = { face: 2 as const, level: 6, x: 37, y: 21 };
    const a = new BodyQuadtree(R, -9130, 10790, SEA);
    const b = new BodyQuadtree(R, -9130, 10790, SEA);
    // Tree a: from the root down. Tree b: the deepest first, then its ancestors from the tile's parent up.
    const chain = (tree: BodyQuadtree): TileNode[] => {
      const out: TileNode[] = [];
      for (let n: TileNode | null = tree.ensureNode(key); n; n = n.parent) out.unshift(n);
      return out;
    };
    for (const n of chain(a)) arrive(a, n);
    for (const n of chain(b).reverse()) arrive(b, n);
    const na = chain(a);
    const nb = chain(b);
    for (let i = 0; i < na.length; i++) expect(snapshot(nb[i]!), `level ${i}`).toEqual(snapshot(na[i]!));
    // Children made before and after their parent's bake inherit the same bounds.
    const made = new BodyQuadtree(R, -9130, 10790, SEA);
    const early = made.ensureNode({ ...key, level: 7, x: 74, y: 42 });
    for (const n of chain(made)) arrive(made, n);
    const late = a.ensureNode({ ...key, level: 7, x: 74, y: 42 });
    expect(snapshot(early)).toEqual(snapshot(late));
    // Let go of: inherited again, exactly as a tile that was never loaded.
    const leaf = na[na.length - 1]!;
    const own = snapshot(leaf);
    evict(a, leaf);
    const never = new BodyQuadtree(R, -9130, 10790, SEA);
    for (const n of chain(never).slice(0, -1)) arrive(never, n);
    expect(snapshot(leaf)).toEqual(snapshot(never.ensureNode(key)));
    arrive(a, leaf);
    expect(snapshot(leaf)).toEqual(own);
  });

  it('a quadrant is seen by what the tile draws there, whatever the child under it holds', () => {
    // A tile whose north-east quadrant stands 3 km high and whose other quadrants lie 4 km under the sea.
    const tree = new BodyQuadtree(R, -9130, 10790, SEA);
    const n = tree.ensureNode({ face: 0, level: 5, x: 9, y: 22 });
    for (let p: TileNode | null = n.parent; p; p = p.parent) {
      tree.applyBake(p, -4200, 3200);
      p.state = TILE_READY;
    }
    tree.applyBake(n, -4100, 3000, Float32Array.of(-4100, -3900, -4100, -3900, -4100, -3900, 2800, 3000));
    n.state = TILE_READY;
    const [sw, , , ne] = tree.childrenOf(n);
    // The stand-in bound of a quadrant is the tile's own range there with its morph towards the parent's
    // surface (never beyond the parent's range), and the sea surface over the deep quadrants.
    expect(ne!.standInTop).toBeGreaterThanOrEqual(3000);
    expect(ne!.standInTop).toBeLessThanOrEqual(3200);
    expect(sw!.standInTop).toBe(SEA);
    expect(sw!.standIn.r).toBeLessThan(ne!.ask.r);
    const before = [sw!.standIn.r, sw!.standInTop, ne!.standIn.r, ne!.standInTop];
    // The children arrive with ranges of their own: what the tile draws in their place is unchanged.
    tree.applyBake(ne!, 2500, 2600);
    ne!.state = TILE_READY;
    tree.applyBake(sw!, -3950, -3940);
    sw!.state = TILE_READY;
    expect([sw!.standIn.r, sw!.standInTop, ne!.standIn.r, ne!.standInTop]).toEqual(before);
    // Their own bounds are theirs: their vertices and the morph towards the tile above, inside its range.
    expect(ne!.bakeMax).toBe(2600);
    expect(ne!.hMin).toBeLessThanOrEqual(2500);
    expect(ne!.hMin).toBeGreaterThanOrEqual(2500 - tree.heightSlack(6));
    expect(ne!.hMax).toBeLessThanOrEqual(n.hMax);
    expect([ne!.dMin, ne!.dMax]).toEqual([ne!.hMin, ne!.hMax]);
    expect(sw!.hMax).toBeLessThan(-3000);
    expect(sw!.cullTop).toBe(SEA);
  });

  it('a selection that is kept stands for the frames it is not walked in: nothing fades again, is let go of or loses its casters', () => {
    const view = viewOf(3.1, 7.3, 350, 120, -18);
    const walked = load(smooth, view, 0, 5);
    const kept = load(smooth, view, 0, 5);
    expect(kept.drawn).toEqual(walked.drawn);
    const eye = view.observer.pos;
    const inside = (s: BoundSphere): boolean => Math.hypot(s.cx - eye.x, s.cy - eye.y, s.cz - eye.z) - s.r < 20_000;
    const version = kept.tree.version;
    // Five frames: one tree is walked in each (with fades for anything that enters), the other is stamped.
    for (let f = walked.frame + 1; f <= walked.frame + 5; f++) {
      walked.tree.select(paramsOf(walked.tree, view, f, { fadeSeconds: 0.35 }));
      kept.tree.restamp(f);
      const a: DrawItem[] = [];
      const b: DrawItem[] = [];
      walked.tree.selectCasters(f, 9, inside, a);
      kept.tree.selectCasters(f, 9, inside, b);
      expect(signature(b), `frame ${f}: the casters of the kept selection`).toEqual(signature(a));
      expect(b.length).toBeGreaterThan(6);
    }
    expect(kept.tree.version).toBe(version);
    expect(signature(kept.tree.items)).toEqual(walked.drawn);
    // Every drawn tile and every ancestor of one carries the last frame, as in the tree that was walked.
    const last = walked.frame + 5;
    const stamps = (tree: BodyQuadtree): string[] =>
      [...tree.allNodes()]
        .filter((n) => n.lastCovered === last)
        .map((n) => `${n.id}:${n.lastTouched}:${n.neededFrame}:${n.capFrame}:${n.selectedFrame === last}`)
        .sort();
    expect(stamps(kept.tree).length).toBeGreaterThan(walked.drawn.length / 2);
    expect(stamps(kept.tree)).toEqual(stamps(walked.tree));
    // The next walk finds every tile covered the frame before: nothing takes the gap for a cut and fades in.
    kept.tree.select(paramsOf(kept.tree, view, last + 1, { fadeSeconds: 0.35 }));
    expect(kept.tree.fading).toBe(0);
    expect(kept.tree.wanted.length).toBe(0);
    expect(signature(kept.tree.items)).toEqual(walked.drawn);
    // A bake that arrives is what makes a walk due.
    const spare = [...kept.tree.allNodes()].find((n) => n.state !== TILE_READY)!;
    stand(smooth).arrive(kept.tree, spare);
    expect(kept.tree.version).toBe(version + 1);
  });

  it('a selection kept for a view within the tolerances of rest.ts: a walk for the view as it is would have drawn the same tiles (counted over 1,200 views)', () => {
    // The feature keeps a selection while the observers stand within KEEP_TOLERANCE_M of where they stood at the
    // walk and the frustum's planes within KEEP_PLANE_TOLERANCE (rest.ts). What a walk for the view as it is
    // would have drawn instead is counted here: three views of two bodies, 200 views each at the corners and
    // inside of the tolerance, each walked on the settled tree.
    const views = [viewOf(3.1, 7.3, 350, 120, -18), viewOf(-22.4, 141.7, 2500, 40, -4), viewOf(48.2, -75.9, 30_000, 300, -55)];
    let walks = 0;
    let other = 0;
    let wanted = 0;
    for (const body of [smooth, rough]) {
      for (const [v, view] of views.entries()) {
        const s = load(body, view, 0, 3);
        const random = rng(1000 + v);
        let frame = s.frame;
        for (let i = 0; i < 200; i++) {
          // Half of them at the corners of the tolerance (every axis at its limit), half anywhere inside.
          const d = (limit: number): number => (i % 2 === 0 ? (random() < 0.5 ? -limit : limit) : (2 * random() - 1) * limit);
          const o = view.observer;
          const pos = { x: o.pos.x + d(KEEP_TOLERANCE_M), y: o.pos.y + d(KEEP_TOLERANCE_M), z: o.pos.z + d(KEEP_TOLERANCE_M) };
          const r = Math.hypot(pos.x, pos.y, pos.z);
          const planes = view.frustum.planes.map((p) => {
            const q = { x: p.x + d(KEEP_PLANE_TOLERANCE), y: p.y + d(KEEP_PLANE_TOLERANCE), z: p.z + d(KEEP_PLANE_TOLERANCE) };
            const l = Math.hypot(q.x, q.y, q.z);
            return { x: q.x / l, y: q.y / l, z: q.z / l };
          }) as ViewFrustum['planes'];
          const near: View = { observer: { ...o, pos, r, dir: { x: pos.x / r, y: pos.y / r, z: pos.z / r } }, frustum: { eye: pos, planes } };
          s.tree.wanted.length = 0;
          s.tree.select(paramsOf(s.tree, near, ++frame));
          walks++;
          if (s.tree.wanted.length > 0) wanted++;
          const drawn = signature(s.tree.items);
          if (drawn.length !== s.drawn.length || drawn.some((x, k) => x !== s.drawn[k])) other++;
        }
      }
    }
    expect(walks).toBe(1200);
    // In none of them: the same tiles, the same quadrants, the same visibility flags, and nothing more to ask for.
    expect(other, 'views within the tolerance whose walk draws another set than the kept one').toBe(0);
    expect(wanted, 'views within the tolerance whose walk asks for a tile').toBe(0);
    // The count is not blind: a view a hundredth of its height further on, or turned by a hundredth of a
    // radian, draws another set in most cases.
    let moved = 0;
    let movedOther = 0;
    for (const [v, view] of views.entries()) {
      const s = load(smooth, view, 0, 3);
      let frame = s.frame;
      const o = view.observer;
      const height = o.r - R;
      for (let i = 1; i <= 8; i++) {
        const step = (0.01 * height * i) / o.r;
        const pos = { x: o.pos.x * (1 + step), y: o.pos.y * (1 + step), z: o.pos.z * (1 + step) };
        const r = Math.hypot(pos.x, pos.y, pos.z);
        const turn = 0.01 * i;
        const planes = view.frustum.planes.map((p) => {
          const q = { x: p.x + turn, y: p.y - turn, z: p.z + turn };
          const l = Math.hypot(q.x, q.y, q.z);
          return { x: q.x / l, y: q.y / l, z: q.z / l };
        }) as ViewFrustum['planes'];
        s.tree.wanted.length = 0;
        s.tree.select(paramsOf(s.tree, { observer: { ...o, pos, r }, frustum: { eye: pos, planes } }, ++frame));
        moved++;
        const drawn = signature(s.tree.items);
        if (drawn.length !== s.drawn.length || drawn.some((x, k) => x !== s.drawn[k])) movedOther++;
      }
      expect(v).toBeLessThan(3);
    }
    expect(moved).toBe(24);
    expect(movedOther, 'views well beyond the tolerance that draw another set').toBeGreaterThan(12);
  });

  it('quadrant ranges hold the row and the column the quadrants share', () => {
    const heights = Float64Array.from({ length: 25 }, (_, k) => k);
    expect([...quadrantRanges(heights, 5)]).toEqual([0, 12, 2, 14, 10, 22, 12, 24]);
  });
});
