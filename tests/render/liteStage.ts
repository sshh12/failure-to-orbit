/** The lite renderer on a phone's device in Node, with the game's craft and sites and ground that is a few metres up and down. */
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TileManifest, TileSource } from '@/core/contracts/terrain';
import type { GpuHandle } from '@/core/gpu/device';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { readPack, type Pack } from '@/core/packs';
import { createLiteRenderer, type LiteRenderer } from '@/render/lite';
import { createLiteCraft, type LiteCraft } from '@/render/lite/craft';
import { packLooks, type LookSource } from '@/render/shared/looks';
import { directModelSource, type ModelSource } from '@/render/vehicle/modelSource';
import { canvasOf, dawn, OffscreenCanvasStub, phone, PHONES, TileWorkerStub } from '../unit/render-lite/phone';
import { SCENES, sceneOf, type Scene } from './liteScenes';

/** What a frame may cost a phone. */
export const MOST_DRAWS = 150;
export const MOST_TRIANGLES = 400_000;
const MOST_PIPELINES = 15;

export const D = await dawn();
const APPLE = ['texture-compression-astc', 'texture-compression-etc2', 'depth-clip-control', 'rg11b10ufloat-renderable', 'bgra8unorm-storage', 'float32-blendable', 'timestamp-query', 'indirect-first-instance'];
export const DEVICES: typeof PHONES = {
  'an iPhone of 2022': { featureLevel: 'core', features: APPLE },
  'an iPhone of 2025': { featureLevel: 'core', features: [...APPLE, 'texture-compression-bc', 'float32-filterable'] },
  'an Android phone of 2024': { featureLevel: 'core', features: ['texture-compression-astc', 'texture-compression-etc2', 'float32-filterable', 'rg11b10ufloat-renderable', 'timestamp-query', 'indirect-first-instance'] },
  'an Android phone in compatibility mode': { featureLevel: 'compatibility', features: [] },
  'a phone with nothing beside the core': { featureLevel: 'core', features: [] },
};
Object.assign(PHONES, DEVICES);
export const PLAIN = 'a phone with nothing beside the core';

/** The packs of this tree, where they have been baked (tools/pack/cli.ts places). */
const LIST = JSON.parse(readFileSync('deploy/place-packs.json', 'utf8')) as { packs: Record<string, { hash: string }> };
const fileOf = (of: string): string | null => (LIST.packs[of] ? `out/bake/packs/${LIST.packs[of].hash}.pack` : null);
export const baked = existsSync(fileOf('far')!);
const opened = new Map<string, Pack | null>();
export const packs: LookSource = packLooks((of) => {
  let pack = opened.get(of);
  if (pack === undefined) {
    const file = fileOf(of);
    opened.set(of, (pack = file && existsSync(file) ? readPack(new Uint8Array(readFileSync(file)).buffer) : null));
  }
  return Promise.resolve(pack);
});

/** Ground as it lies round a pad: a few metres up and down about the height the scenes stand on. */
export const GROUND = 60;
class GentleGround extends TileWorkerStub {
  override postMessage(m: Parameters<TileWorkerStub['postMessage']>[0]): void {
    const tell = this.onmessage;
    this.onmessage = (ev) => {
      if (ev.data.type === 'tile') Object.assign(ev.data, { heights: ev.data.heights!.map((h) => GROUND + (h - 50) / 100), hMin: GROUND - 2.5, hMax: GROUND + 2.5 });
      tell?.(ev);
    };
    super.postMessage(m);
    queueMicrotask(() => (this.onmessage = tell));
  }
}

const world = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
export let defs: DefLibrary;
let models: ModelSource;

const layer = { encoding: 'image', ext: 'webp', globalMaxLevel: 4, coverage: {} };
const tiles = (): TileSource => {
  const covers = Object.fromEntries(Object.values(defs.bodies).flatMap((b) => (b.render.clouds ? [[b.render.clouds.coverageMap, { path: 'cover.webp', format: 'webp' }]] : [])));
  return {
    manifest: (tileset) => Promise.resolve({ formatVersion: 1, tileset, layers: { height: layer, albedo: layer, night: layer }, globals: { albedoLowRes: { path: 'whole.webp', format: 'webp' }, ...covers } } as unknown as TileManifest),
    tile: () => Promise.resolve(null),
    file: () => Promise.resolve(new Uint8Array(4)),
  };
};

beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
  const source = directModelSource(defs);
  const made = new Map<string, ReturnType<ModelSource['build']>>();
  models = {
    ...source,
    build(request) {
      const key = JSON.stringify(request);
      const known = made.get(key) ?? source.build(request);
      made.set(key, known);
      return known;
    },
  };
  vi.stubGlobal('Worker', GentleGround);
  vi.stubGlobal('OffscreenCanvas', OffscreenCanvasStub);
  vi.stubGlobal('Path2D', class {});
  vi.stubGlobal('location', { href: 'http://phone.test/' });
  // The numbers of the definitions arrive; no picture does.
  vi.stubGlobal('fetch', (url: string) => (url.startsWith('/defs/render/') ? Promise.resolve(new Response(readFileSync(url.slice(1).replace(/^defs/, 'data/defs')))) : Promise.reject(new Error('offline'))));
  vi.stubGlobal('createImageBitmap', (from: { width?: number; height?: number }, o: ImageBitmapOptions = {}) => Promise.resolve({ width: o.resizeWidth ?? from.width, height: o.resizeHeight ?? from.height, close: () => undefined }));
});
afterAll(() => {
  Object.assign(globalThis, world);
  vi.unstubAllGlobals();
});

export interface Stage {
  r: LiteRenderer;
  craft: LiteCraft;
  errors: string[];
  made: string[];
  said(): string[];
  /** Frames of a scene until nothing of it is on its way. */
  settle(scene: Scene): Promise<void>;
  frame(scene: Scene, dt?: number): Promise<void>;
  /** The most any frame has cost since it was asked last. */
  most(): { draws: number; triangles: number };
}

export async function stage(device: string, looks?: LookSource): Promise<Stage> {
  const p = await phone(D!, device);
  const said: string[] = [];
  const r = await createLiteRenderer(canvasOf(p.device, 1688, 780), { device: p.device, canvasFormat: 'bgra8unorm' } as GpuHandle, defs, { onError: (m) => said.push(m), tileSource: { kind: 'fetch', baseUrl: '/tiles' }, makeSource: tiles });
  await r.warm();
  r.resize(1688, 780);
  const craft = createLiteCraft(r, defs, { groundHeight: () => null, painter: { pages: ['flight', 'orbit', 'systems'], paint: () => undefined }, models, ...(looks ? { looks } : {}) });
  for (const f of [craft.vessels, craft.site, craft.effects]) await r.addFeature(f);
  const cost = { draws: 0, triangles: 0 };
  const frame: Stage['frame'] = async ({ snapshot, camera }, dt = 1 / 30) => {
    r.render(snapshot, camera, [], dt);
    cost.draws = Math.max(cost.draws, r.meshes.draws);
    cost.triangles = Math.max(cost.triangles, r.meshes.triangles);
    for (let k = 0; k < 3; k++) await new Promise((done) => setImmediate(done));
  };
  return {
    r,
    craft,
    errors: p.errors,
    made: p.made,
    // (No network in this test: that a file did not come is no fault.)
    said: () => [...new Set(said)].filter((m) => !m.includes('offline')),
    frame,
    async settle(scene) {
      for (let i = 0, calm = 0; i < 3000 && calm < 60; i++) {
        await frame(scene);
        calm = r.isIdle() ? calm + 1 : 0;
      }
      expect(r.busy()).toEqual([]);
    },
    most() {
      const was = { ...cost };
      cost.draws = cost.triangles = 0;
      return was;
    },
  };
}

/** Each scene drawn on a device until all of it is there, inside what a frame may cost and without a word from the device. */
export async function fourScenes(device: string, looks?: LookSource): Promise<void> {
  const s = await stage(device, looks);
  for (const id of SCENES) {
    const scene = sceneOf(defs, id, () => GROUND);
    await s.settle(scene);
    s.most();
    await s.frame(scene);
    const { draws, triangles } = s.most();
    expect.soft(draws, id).toBeLessThan(MOST_DRAWS);
    expect.soft(triangles, id).toBeLessThan(MOST_TRIANGLES);
    expect.soft(s.craft.vessels.stats.things, id).toBeGreaterThan(id === 'forty' ? 30 : 0);
  }
  expect(new Set(s.made).size).toBeLessThanOrEqual(MOST_PIPELINES);
  expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
  expect(s.said()).toEqual([]);
}
