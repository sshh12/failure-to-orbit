/**
 * A body whose heights the authority does not hold (request app-integration-30): the height authority serves
 * bodies lazily, and every synchronous query of a body that is not loaded throws (`TerrainNotLoadedError`:
 * an unloaded body has no heights, only bounds). The terrain's tiles need no height of the authority; what
 * stands on them does. These cases run the rock field, the ground cover and the pads' placement against an
 * authority that holds NO body: no frame asks it for anything, nothing is placed, no load is started; and in
 * the frames after the body is in, what belongs on it is placed.
 *
 * The renderers run on a device that only records (recordingGpu.ts): their `prepare` is plain code.
 */
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { BodyDef, LaunchSiteDef } from '@/core/contracts/defs';
import { LANDCOVER_CLASS, TerrainNotLoadedError, type RockInstance, type TileLayerManifest, type TileSource } from '@/core/contracts/terrain';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { encodeFrt1U8 } from '@/core/geo/tileCodec';
import { DEG, v3, type Vec3 } from '@/core/math';
import { CoverRenderer, type CoverBodyInfo, type CoverDef } from '@/render/terrain/cover';
import { groundUnder } from '@/render/terrain/ground';
import type { MaterialSet, SurfaceParams } from '@/render/terrain/materials';
import type { LodObserverFixed } from '@/render/terrain/quadtree';
import { RockRenderer } from '@/render/terrain/rocks';
import { padPlacements, placePads } from '@/render/terrain/sitePlan';
import type { TerrainAuthority } from '@/terrain';
import { frameOf, levelFrustum, observerAt, recordingContext } from './recordingGpu';

const BODY = 'a';
const RADIUS = 1_737_400;
const TOP = 10_790;
const DEF = { id: BODY, radius: RADIUS, terrain: { maxElevation: TOP, minElevation: -9130, maxRenderLevel: 18 }, render: { surface: { brdf: 'hapke' } } } as unknown as BodyDef;
/** Where the observers of these cases stand. */
const PLACE = latLonToDir(18.9 * DEG, -155.6 * DEG);

/** The ground of the fake body: gentle swell around 120 m. */
const groundAt = (d: Vec3): number => 120 + 6 * Math.sin(d.x * 4e4) * Math.cos(d.y * 3e4);

/**
 * An authority that holds the body or not. While it does not, every synchronous query throws as the real one
 * does and is counted as REFUSED (a frame that asks is a frame that fails), and a disc request is counted as
 * a load the renderer started by itself. It has no member besides the ones named here: anything else a
 * renderer asked of it would fail the case.
 */
function authority() {
  let loaded = false;
  const calls = { bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 };
  const need = (query: string): void => {
    if (loaded) return;
    calls.refused++;
    throw new TerrainNotLoadedError(BODY, query);
  };
  const provider = {
    bodyLoaded(): boolean {
      calls.bodyLoaded++;
      return loaded;
    },
    heightAt(_id: string, dir: Vec3): number {
      need('heightAt');
      calls.heightAt++;
      return groundAt(dir);
    },
    rocksNear(_id: string, dir: Vec3, _radius: number, minRadius: number): RockInstance[] {
      need('rocksNear');
      calls.rocksNear++;
      // Six rocks a few metres around the point asked for, largest first.
      const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, dir));
      const north = v3.cross(dir, east);
      return [1.2, 0.8, 0.5, 0.4, 0.3, 0.2]
        .map((radius, i) => {
          const d = v3.normalize(v3.add(v3.scale(dir, RADIUS), v3.add(v3.scale(east, 3 * (i - 2.5)), v3.scale(north, 2 * ((i % 3) - 1)))));
          return { dir: d, baseHeight: groundAt(d), radius, variant: i, seed: 1000 + i };
        })
        .filter((r) => r.radius >= minRadius);
    },
    ensureLoaded(): Promise<void> {
      calls.discs++;
      return Promise.resolve();
    },
  };
  return {
    provider: provider as unknown as TerrainAuthority,
    calls,
    hold(on: boolean): void {
      loaded = on;
    },
  };
}

/** Let the promises of a frame settle (a disc request resolves, a land-cover tile decodes). */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe('the ground under an observer, before anything is asked of the authority', () => {
  it('asks nothing far above the top of the range, nothing but "is it loaded" of an unloaded body, and the height only of a loaded one', () => {
    const a = authority();
    // The menu's orbit, a coast: no ground within reach whatever the heights are. Not even "is it loaded".
    expect(groundUnder(a.provider, BODY, TOP, 800_000, PLACE, 7000)).toEqual({ state: 'far' });
    expect(groundUnder(a.provider, BODY, TOP, TOP + 7000.5, PLACE, 7000)).toEqual({ state: 'far' });
    expect(a.calls).toEqual({ bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    // Within reach of the top: an unloaded body has no heights, and none is asked for.
    expect(groundUnder(a.provider, BODY, TOP, TOP + 6999, PLACE, 7000)).toEqual({ state: 'unloaded' });
    expect(groundUnder(a.provider, BODY, TOP, 122, PLACE, 250)).toEqual({ state: 'unloaded' });
    expect(a.calls).toEqual({ bodyLoaded: 2, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    // Loaded: the reach is decided against the ground itself.
    a.hold(true);
    expect(groundUnder(a.provider, BODY, TOP, groundAt(PLACE) + 2, PLACE, 250)).toEqual({ state: 'near', height: groundAt(PLACE) });
    expect(groundUnder(a.provider, BODY, TOP, groundAt(PLACE) + 251, PLACE, 250)).toEqual({ state: 'far' });
    expect(a.calls.heightAt).toBe(2);
    expect(a.calls.refused).toBe(0);
  });
});

describe('the pads of a body', () => {
  const structure = { model: 'slab', offsetEnu: [0, 0, 0], headingDeg: 0, params: { halfX: 40, halfZ: 40 } };
  const pad = (id: string) => ({ id, flatRadius: 300, structures: [structure] });
  const site = (id: string, bodyId: string, pads: string[], location: object): LaunchSiteDef => ({ id, name: id, bodyId, pads: pads.map(pad), location }) as unknown as LaunchSiteDef;
  const sites = [
    site('first', BODY, ['m', 'n'], { latDeg: 18.9, lonDeg: -155.6, padElevation: 21.5, pads: { n: { latDeg: 19.0, lonDeg: -155.5, padElevation: 'terrain' } } }),
    site('elsewhere', 'b', ['x'], { latDeg: 0, lonDeg: 0, padElevation: 5 }),
    site('second', BODY, ['p'], { latDeg: 5, lonDeg: 10, padElevation: 'terrain' }),
  ];
  const tunables = { apronRadiusM: 140, apronMarginM: 6, apronShoulderM: 14 };

  it('get their plans and slots without the authority; a centre at the natural height waits for the body', () => {
    const a = authority();
    const waiting = padPlacements(sites, BODY, tunables);
    // The slots are the library's order on this body, whatever is known of the heights.
    expect(waiting.map((p) => [p.index, p.elevation])).toEqual([
      [0, 21.5],
      [1, null],
      [2, null],
    ]);
    expect(waiting.every((p) => p.plan.shapes.length > 0 && Math.abs(v3.dot(p.east, p.dir)) < 1e-12 && Math.abs(v3.dot(p.north, p.dir)) < 1e-12)).toBe(true);
    // The body is not loaded: the pad with a stated elevation is placed, the two others wait, and nothing was asked.
    expect(placePads(waiting, a.provider, BODY).map((p) => p.index)).toEqual([0]);
    expect(waiting.map((p) => p.index)).toEqual([1, 2]);
    expect(placePads(waiting, a.provider, BODY)).toEqual([]);
    expect(a.calls.refused + a.calls.heightAt + a.calls.discs).toBe(0);
    // The body is in: they are placed at the ground's height at their centres, in the order of their slots.
    a.hold(true);
    const placed = placePads(waiting, a.provider, BODY);
    expect(placed.map((p) => p.index)).toEqual([1, 2]);
    expect(placed.map((p) => p.elevation)).toEqual(placed.map((p) => groundAt(p.dir)));
    expect(waiting).toEqual([]);
    expect(a.calls.refused).toBe(0);
  });

  it('are none on a body that draws no site ground, and at most as many as the material holds', () => {
    expect(padPlacements(sites, BODY, { ...tunables, apronRadiusM: 0 })).toEqual([]);
    const many = [site('row', BODY, ['a', 'b', 'c', 'd', 'e', 'f'], { latDeg: 1, lonDeg: 2, padElevation: 3, pads: Object.fromEntries(['b', 'c', 'd', 'e', 'f'].map((id, i) => [id, { latDeg: 1 + 0.01 * i, lonDeg: 2, padElevation: 3 }])) })];
    expect(padPlacements(many, BODY, tunables).map((p) => p.index)).toEqual([0, 1, 2, 3]);
  });
});

describe('the rock field of a body the authority does not hold', () => {
  const set = { manifest: { id: 'set', rockMaterial: 'rock', materials: [{ id: 'rock', layers: [{ meanAlbedo: [0.2, 0.2, 0.2] }] }], anchorAlbedo: {} }, index: new Map([['rock', 0]]), viewNearA: {}, viewNearB: {} } as unknown as MaterialSet;
  const params = { rockRangeM: 250, rockMinPixels: 3, rockMinRadiusM: 0.15, rockAlbedoScale: 0.9, anchorNear: 0, rockRoughness: 0.9, detailScale0M: 2 } as unknown as SurfaceParams;
  const stand = () => {
    const gpu = recordingContext();
    const a = authority();
    const rocks = new RockRenderer(gpu.ctx, a.provider, [{ id: BODY, def: DEF, params, set, albedoAt: () => [0.2, 0.2, 0.2] }]);
    let frameIndex = 0;
    const frame = async (altitude: number): Promise<void> => {
      const o = observerAt(RADIUS, PLACE, altitude);
      const observer: LodObserverFixed = { ...o, bias: 0, vessel: false };
      rocks.prepare(frameOf(++frameIndex, BODY, o.pos, RADIUS), [{ id: BODY, bodyIndex: 0, observers: [observer] }]);
      await settle();
    };
    /** Frames at a height until the field has its chunks and is at rest (its disc resident, every chunk in range built). */
    const rest = async (altitude: number): Promise<void> => {
      for (let i = 0; i < 400; i++) {
        await frame(altitude);
        if (rocks.isIdle() && rocks.stats().chunks > 0) return;
      }
      throw new Error('the rock field did not come to rest in 400 frames');
    };
    return { gpu, a, rocks, frame, rest };
  };

  it('asks nothing and places nothing, from orbit and from eye height; places its rocks once the body is in', async () => {
    const { gpu, a, rocks, frame, rest } = stand();
    // From the menu's orbit: nothing of the authority is touched at all.
    for (let i = 0; i < 3; i++) await frame(800_000);
    expect(a.calls).toEqual({ bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    // From eye height over ground that is not loaded: no height asked, no disc (a load of the body) started.
    for (let i = 0; i < 5; i++) await frame(groundAt(PLACE) + 1.7);
    expect(a.calls.bodyLoaded).toBeGreaterThan(0);
    expect({ ...a.calls, bodyLoaded: 0 }).toEqual({ bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    expect(rocks.stats()).toEqual({ instances: 0, chunks: 0, triangles: 0, unbuilt: 0 });
    expect(rocks.isIdle()).toBe(true);
    // The body is in: the disc under the observer is asked for, the chunks are built, the rocks are listed.
    a.hold(true);
    await rest(groundAt(PLACE) + 1.7);
    await frame(groundAt(PLACE) + 1.7);
    const placed = rocks.stats();
    expect(a.calls.discs).toBe(1);
    expect(placed.chunks).toBeGreaterThan(50);
    expect(placed.instances).toBeGreaterThan(200);
    expect(a.calls.refused).toBe(0);
    expect(gpu.errors).toEqual([]);

    // The authority lets go of the body while the observer stands still: nothing is asked, the rocks are gone.
    a.hold(false);
    const before = { ...a.calls };
    for (let i = 0; i < 3; i++) await frame(groundAt(PLACE) + 1.7);
    expect({ ...a.calls, bodyLoaded: 0 }).toEqual({ ...before, bodyLoaded: 0 });
    expect(rocks.stats().instances).toBe(0);
    expect(rocks.isIdle()).toBe(true);
    // And back: the same field (a second disc request: the first went with the body).
    a.hold(true);
    await rest(groundAt(PLACE) + 1.7);
    await frame(groundAt(PLACE) + 1.7);
    expect(rocks.stats().instances).toBe(placed.instances);
    expect(a.calls.discs).toBe(2);
    expect(a.calls.refused).toBe(0);
    expect(gpu.errors).toEqual([]);
  });
});

describe('the ground cover of a body the authority does not hold', () => {
  const cover: CoverDef = {
    kinds: [{ id: 'tussock', shape: 'tuft', radiusM: [0.2, 0.5], heightPerRadius: [1, 2], rangeM: 60, minPixels: 2, nearM: 0, chunkM: 20, tint: [0.1, 0.12, 0.05], tintDry: [0.2, 0.18, 0.1], clump: 0, clumpM: 10 }],
    classDensity: { grass: { tussock: 0.05 } },
    windToDeg: 250,
    windLean: 0.2,
    foliage: null,
  };
  const landcover = { encoding: 'frt1-u8', ext: 'frt', globalMaxLevel: 2, coverage: {} } as unknown as TileLayerManifest;
  // Grass everywhere: every land-cover tile is the same 256 x 256 raster.
  const grass = deflateSync(encodeFrt1U8(new Uint8Array(256 * 256).fill(LANDCOVER_CLASS.grass), 256, 256));
  let tilesRead = 0;
  const source = {
    tile: () => {
      tilesRead++;
      return Promise.resolve(new Uint8Array(grass));
    },
  } as unknown as TileSource;

  it('asks nothing and places nothing; builds its chunks once the body is in', async () => {
    const gpu = recordingContext();
    const a = authority();
    const info: CoverBodyInfo = { id: BODY, def: DEF, cover, tileset: 'set', landcover, sites: [], seaLevel: null, leaves: {} as GPUTextureView };
    const renderer = new CoverRenderer(gpu.ctx, a.provider, source, {} as GPUTextureView, [info]);
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, PLACE));
    const north = v3.cross(PLACE, east);
    let frameIndex = 0;
    const frame = async (altitude: number): Promise<void> => {
      const o = observerAt(RADIUS, PLACE, altitude);
      renderer.prepare(frameOf(++frameIndex, BODY, o.pos, RADIUS), [{ id: BODY, bodyIndex: 0, eye: o.pos, r: o.r, dir: o.dir, frustum: levelFrustum(o.pos, PLACE, north) }]);
      await settle();
    };
    for (let i = 0; i < 3; i++) await frame(800_000);
    expect(a.calls).toEqual({ bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    for (let i = 0; i < 5; i++) await frame(groundAt(PLACE) + 1.7);
    expect({ ...a.calls, bodyLoaded: 0 }).toEqual({ bodyLoaded: 0, heightAt: 0, rocksNear: 0, discs: 0, refused: 0 });
    expect(renderer.stats()).toEqual({ instances: 0, chunks: 0, triangles: 0, unbuilt: 0, fading: 0 });
    expect(renderer.isIdle()).toBe(true);
    expect(tilesRead).toBe(0);

    a.hold(true);
    let rested = false;
    for (let i = 0; i < 600 && !rested; i++) {
      await frame(groundAt(PLACE) + 1.7);
      rested = renderer.isIdle() && renderer.stats().instances > 0;
    }
    expect(rested).toBe(true);
    const placed = renderer.stats();
    expect(a.calls.discs).toBe(1);
    expect(placed.chunks).toBeGreaterThan(10);
    expect(placed.instances).toBeGreaterThan(100);
    expect(a.calls.refused).toBe(0);

    // Let go of: nothing asked, nothing drawn; back: the same cover.
    a.hold(false);
    const before = { ...a.calls };
    for (let i = 0; i < 3; i++) await frame(groundAt(PLACE) + 1.7);
    expect({ ...a.calls, bodyLoaded: 0 }).toEqual({ ...before, bodyLoaded: 0 });
    expect(renderer.stats().instances).toBe(0);
    a.hold(true);
    rested = false;
    for (let i = 0; i < 600 && !rested; i++) {
      await frame(groundAt(PLACE) + 1.7);
      rested = renderer.isIdle() && renderer.stats().instances > 0;
    }
    expect(renderer.stats().instances).toBe(placed.instances);
    expect(a.calls.refused).toBe(0);
    expect(gpu.errors).toEqual([]);
  });

  // Request terrain-render-13 (second-site builder 3): a chunk's scatter is walked in parts within the build budget. A
  // clock that runs fast (every look at it 0.05 ms later) cuts every dense chunk into parts; a clock that stands builds
  // each chunk at once. The chunks of the two are the same, instance for instance, to the bit.
  it('a chunk scattered in parts is the chunk scattered at once, to the bit', async () => {
    const dense: CoverDef = { ...cover, classDensity: { grass: { tussock: 2 } } };
    const run = async (step: number): Promise<{ chunks: Map<number, Float32Array>; partial: number }> => {
      let now = 0;
      const spy = vi.spyOn(performance, 'now').mockImplementation(() => (now += step));
      try {
        const gpu = recordingContext();
        const a = authority();
        a.hold(true);
        const info: CoverBodyInfo = { id: BODY, def: DEF, cover: dense, tileset: 'set', landcover, sites: [], seaLevel: null, leaves: {} as GPUTextureView };
        const renderer = new CoverRenderer(gpu.ctx, a.provider, source, {} as GPUTextureView, [info]);
        const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, PLACE));
        const north = v3.cross(PLACE, east);
        type Inner = { bodies: { tiers: { chunks: Map<number, { built: boolean; data: Float32Array; scatter: unknown }> }[] }[] };
        const chunksOf = () => (renderer as unknown as Inner).bodies[0]!.tiers[0]!.chunks;
        let partial = 0;
        let rested = false;
        for (let i = 1; i <= 3000 && !rested; i++) {
          const o = observerAt(RADIUS, PLACE, groundAt(PLACE) + 1.7);
          renderer.prepare(frameOf(i, BODY, o.pos, RADIUS), [{ id: BODY, bodyIndex: 0, eye: o.pos, r: o.r, dir: o.dir, frustum: levelFrustum(o.pos, PLACE, north) }]);
          await settle();
          for (const c of chunksOf().values()) if (c.scatter !== null) partial++;
          rested = renderer.isIdle() && renderer.stats().instances > 0;
        }
        expect(rested).toBe(true);
        expect(gpu.errors).toEqual([]);
        const chunks = new Map<number, Float32Array>();
        for (const [id, c] of chunksOf()) if (c.built) chunks.set(id, c.data);
        return { chunks, partial };
      } finally {
        spy.mockRestore();
      }
    };
    const once = await run(0);
    const parts = await run(0.05);
    expect(once.partial).toBe(0);
    expect(parts.partial).toBeGreaterThan(10);
    expect([...parts.chunks.keys()].sort()).toEqual([...once.chunks.keys()].sort());
    let instances = 0;
    for (const [id, data] of once.chunks) {
      expect(Array.from(parts.chunks.get(id)!)).toEqual(Array.from(data));
      instances += data.length;
    }
    expect(instances).toBeGreaterThan(1000);
  });
});
