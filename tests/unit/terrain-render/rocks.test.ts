/**
 * THE ROCK FIELD'S MAIN-THREAD WORK, on a device that only records and an
 * authority whose rocks lie on a lattice of the ground:
 *  - a chunk is GATHERED OVER FRAMES: the authority is asked sub-cell by sub-cell, never for a whole chunk, and
 *    a frame with a small budget asks for one cell; the field it arrives at is the field a large budget builds
 *    at once;
 *  - a chunk's rocks are APPENDED to the GPU buffer: a build sends its own records, not every rock again;
 *  - AT REST THE LISTS ARE KEPT, also while a second body is in the frame whose fixed frame turns under the
 *    camera (its scan ran every frame and the near body's lists were made again with it);
 *  - A CRAFT THE CAMERA IS FAR FROM has no rock listed and none asked for; what was built around it while the
 *    camera was there is kept for the camera's return (the map view and back).
 * Counts only: no time is asserted.
 */
import { describe, expect, it } from 'vitest';
import type { BodyDef } from '@/core/contracts/defs';
import type { RockInstance } from '@/core/contracts/terrain';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, v3, type Vec3 } from '@/core/math';
import type { MaterialSet, SurfaceParams } from '@/render/terrain/materials';
import type { LodObserverFixed } from '@/render/terrain/quadtree';
import { RockRenderer } from '@/render/terrain/rocks';
import type { TerrainAuthority } from '@/terrain';
import { frameOf, observerAt, recordingContext } from './recordingGpu';

const RADIUS = 1_737_400;
const def = (id: string): BodyDef => ({ id, radius: RADIUS, terrain: { maxElevation: 10_790, minElevation: -9130, maxRenderLevel: 18 }, render: { surface: { brdf: 'hapke' } } }) as unknown as BodyDef;
const PLACE = latLonToDir(0.66 * DEG, 23.43 * DEG);
const EAST = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, PLACE));
const NORTH = v3.cross(PLACE, EAST);
const GROUND = 80;
const SET = { manifest: { id: 'set', rockMaterial: 'rock', materials: [{ id: 'rock', layers: [{ meanAlbedo: [0.2, 0.2, 0.2] }] }], anchorAlbedo: {} }, index: new Map([['rock', 0]]), viewNearA: {}, viewNearB: {} } as unknown as MaterialSet;
const PARAMS = { rockRangeM: 250, rockMinPixels: 3, rockMinRadiusM: 0.05, rockAlbedoScale: 0.9, anchorNear: 0, rockRoughness: 0.9, detailScale0M: 2 } as unknown as SurfaceParams;

/** A point of the ground `e` metres east and `n` metres north of the place. */
const at = (e: number, n: number): Vec3 => v3.normalize(v3.add(v3.scale(PLACE, RADIUS), v3.add(v3.scale(EAST, e), v3.scale(NORTH, n))));

/**
 * An authority whose rocks lie on a lattice of 6 m around the place (radius from the lattice point: a few
 * large ones, many small ones), and which says what it was asked: how many queries, and the largest disc.
 */
function authority() {
  const asked = { queries: 0, largestDisc: 0, discs: 0, heights: 0 };
  const STEP = 6;
  const radiusOf = (i: number, j: number): number => {
    const h = Math.abs(Math.sin(i * 12.9898 + j * 78.233) * 43758.5453) % 1;
    return 0.06 + 1.4 * h * h * h;
  };
  const provider = {
    bodyLoaded: () => true,
    heightAt: () => {
      asked.heights++;
      return GROUND;
    },
    ensureLoaded: () => {
      asked.discs++;
      return Promise.resolve();
    },
    rocksNear(_id: string, dir: Vec3, radius: number, minRadius: number): RockInstance[] {
      asked.queries++;
      asked.largestDisc = Math.max(asked.largestDisc, radius);
      const p = v3.scale(dir, RADIUS);
      const e0 = v3.dot(v3.sub(p, v3.scale(PLACE, RADIUS)), EAST);
      const n0 = v3.dot(v3.sub(p, v3.scale(PLACE, RADIUS)), NORTH);
      const out: RockInstance[] = [];
      for (let j = Math.floor((n0 - radius) / STEP); j <= Math.ceil((n0 + radius) / STEP); j++) {
        for (let i = Math.floor((e0 - radius) / STEP); i <= Math.ceil((e0 + radius) / STEP); i++) {
          const r = radiusOf(i, j);
          if (r < minRadius || Math.hypot(i * STEP - e0, j * STEP - n0) > radius) continue;
          out.push({ dir: at(i * STEP, j * STEP), baseHeight: GROUND, radius: r, variant: (i * 7 + j * 3 + 600) % 6, seed: i * 1000 + j + 500_000 });
        }
      }
      return out;
    },
  };
  return { provider: provider as unknown as TerrainAuthority, asked };
}

/** Let the promises of a frame settle (the authority of these cases answers a disc request at once). */
const tick = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await Promise.resolve();
};

function stand(bodies: string[] = ['a']) {
  const gpu = recordingContext();
  const a = authority();
  const rocks = new RockRenderer(
    gpu.ctx,
    a.provider,
    bodies.map((id) => ({ id, def: def(id), params: PARAMS, set: SET, albedoAt: () => [0.2, 0.2, 0.2] as [number, number, number] })),
  );
  let frameIndex = 0;
  const observer = (pos: { pos: Vec3; r: number; dir: Vec3 }, vessel = false): LodObserverFixed => ({ ...pos, bias: 0, vessel });
  /** One frame: per body the observers (the camera first). */
  const frame = async (views: Record<string, LodObserverFixed[]>): Promise<void> => {
    const first = Object.values(views)[0]![0]!;
    rocks.prepare(
      frameOf(++frameIndex, bodies[0]!, first.pos, RADIUS),
      Object.entries(views).map(([id, observers]) => ({ id, bodyIndex: 0, observers })),
    );
    await tick();
  };
  const rest = async (views: Record<string, LodObserverFixed[]>, limit = 20_000): Promise<number> => {
    for (let i = 1; i <= limit; i++) {
      await frame(views);
      if (rocks.isIdle() && rocks.stats().chunks > 0) return i;
    }
    throw new Error(`the rock field did not come to rest in ${limit} frames`);
  };
  return { gpu, a, rocks, frame, rest, observer };
}

const eye = (e = 0, n = 0, height = 1.7): { pos: Vec3; r: number; dir: Vec3 } => observerAt(RADIUS, at(e, n), GROUND + height);

describe('the rock field is gathered over frames', () => {
  it('asks the authority cell by cell, a cell a frame under a small budget, and arrives at the field a large budget builds', async () => {
    const slow = stand();
    slow.rocks.setBuildBudget(0);
    const fast = stand();
    fast.rocks.setBuildBudget(10_000);
    const view = { a: [slow.observer(eye())] };

    // The large budget: at rest within a handful of frames (the disc, the scan, the builds).
    const fastFrames = await fast.rest(view);
    await fast.frame(view);
    const whole = fast.rocks.stats();
    expect(fastFrames).toBeLessThan(8);
    expect(whole.chunks).toBeGreaterThan(100);
    expect(whole.instances).toBeGreaterThan(300);

    // No budget at all: one step a frame (a cell asked of the authority, or a chunk's records put in order).
    // The same field, over as many frames as it has steps.
    let frames = 0;
    let mostQueriesInAFrame = 0;
    for (; frames < 40_000; frames++) {
      const before = slow.a.asked.queries;
      await slow.frame(view);
      mostQueriesInAFrame = Math.max(mostQueriesInAFrame, slow.a.asked.queries - before);
      if (slow.rocks.isIdle() && slow.rocks.stats().chunks > 0) break;
    }
    await slow.frame(view);
    expect(slow.rocks.stats()).toEqual(whole);
    expect(slow.a.asked.queries).toBe(fast.a.asked.queries);
    expect(mostQueriesInAFrame).toBe(1);
    // (Every query is a frame, and every chunk one frame more for its order.)
    expect(frames).toBeGreaterThan(slow.a.asked.queries);
    expect(frames).toBeLessThan(slow.a.asked.queries + 2 * whole.chunks + 8);
    // No query is a whole chunk's: the largest disc asked for is a quarter of a chunk's reach (4 x 4 cells).
    const chunkSize = (Math.PI * RADIUS) / 2 / 2 ** Math.round(Math.log2((Math.PI * RADIUS) / 2 / 40));
    expect(slow.a.asked.largestDisc).toBeLessThan(0.3 * chunkSize);
    expect(fast.a.asked.largestDisc).toBe(slow.a.asked.largestDisc);
  });

  it('a build sends its own rocks to the GPU, not every rock again', async () => {
    const s = stand();
    s.rocks.setBuildBudget(10_000);
    const view = { a: [s.observer(eye())] };
    await s.rest(view);
    await s.frame(view);
    const chunksWithRocks = s.gpu.writes.get('terrain.rocks') ?? 0;
    // One write per chunk that holds rocks, at most (no chunk was built twice at this standstill).
    expect(chunksWithRocks).toBeGreaterThan(20);
    expect(chunksWithRocks).toBeLessThanOrEqual(s.rocks.stats().chunks);
  });
});

describe('the rock lists at rest', () => {
  it('are kept from frame to frame, also while a second body turns under the camera', async () => {
    const s = stand(['a', 'b']);
    s.rocks.setBuildBudget(10_000);
    // Body a: the camera at eye height. Body b: the same camera seen from a frame that turns (a far body's).
    const views = (k: number): Record<string, LodObserverFixed[]> => ({
      a: [s.observer(eye())],
      b: [s.observer(observerAt(RADIUS, latLonToDir(10 * DEG, (40 + 0.01 * k) * DEG), 380_000_000))],
    });
    await s.rest(views(0));
    await s.frame(views(1));
    const instances = s.rocks.stats().instances;
    expect(instances).toBeGreaterThan(300);
    const listWrites = s.gpu.writes.get('terrain.rockInstances') ?? 0;
    const queries = s.a.asked.queries;
    const heights = s.a.asked.heights;
    for (let k = 2; k < 62; k++) await s.frame(views(k));
    // Sixty frames with the far body's observer moving in every one: no list made again, nothing asked.
    expect(s.gpu.writes.get('terrain.rockInstances') ?? 0).toBe(listWrites);
    expect(s.rocks.stats().instances).toBe(instances);
    expect(s.a.asked.queries).toBe(queries);
    expect(s.a.asked.heights).toBe(heights);
    // The camera moves a metre: the lists are made again, once.
    const moved = { ...views(62), a: [s.observer(eye(1, 0))] };
    await s.frame(moved);
    await s.frame({ ...views(63), a: moved.a });
    expect(s.gpu.writes.get('terrain.rockInstances') ?? 0).toBe(listWrites + 1);
  });
});

describe('a craft the camera is far from', () => {
  it('has no rock listed and none asked for; what was built around it is kept for the camera to come back to', async () => {
    const s = stand();
    s.rocks.setBuildBudget(10_000);
    const craft = s.observer(eye(30, 10, 3), true);
    const orbit = s.observer(observerAt(RADIUS, at(4000, 0), 100_000));
    // From orbit, the craft on the ground: nothing is looked for around it, no disc is asked for.
    for (let i = 0; i < 20; i++) await s.frame({ a: [orbit, craft] });
    expect(s.rocks.stats()).toEqual({ instances: 0, chunks: 0, triangles: 0, unbuilt: 0 });
    expect(s.a.asked).toEqual({ queries: 0, largestDisc: 0, discs: 0, heights: 0 });
    expect(s.rocks.isIdle()).toBe(true);

    // The camera at the craft (the chunks within its range are the ones within the craft's): the field is built.
    const beside = s.observer(eye(30, 10));
    await s.rest({ a: [beside, craft] });
    await s.frame({ a: [beside, craft] });
    const built = s.rocks.stats();
    expect(built.instances).toBeGreaterThan(300);
    const queries = s.a.asked.queries;

    // Away for 800 frames (the map view), the craft standing: no rock is listed, nothing is asked, and the
    // chunks are kept.
    for (let i = 0; i < 800; i++) await s.frame({ a: [orbit, craft] });
    expect(s.rocks.stats().instances).toBe(0);
    expect(s.rocks.stats().chunks).toBeGreaterThanOrEqual(built.chunks);
    expect(s.a.asked.queries).toBe(queries);

    // And back: the same field in the first frame, with nothing asked of the authority.
    await s.frame({ a: [beside, craft] });
    expect(s.rocks.stats().instances).toBe(built.instances);
    expect(s.rocks.isIdle()).toBe(true);
    expect(s.a.asked.queries).toBe(queries);
  });
});
