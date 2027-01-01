import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderFeature } from '@/core/contracts/render';
import type { TileManifest, TileSource } from '@/core/contracts/terrain';
import type { GpuHandle } from '@/core/gpu/device';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { holdDevice } from '@/probe/device';
import { codeOf, lines, newReport, shelf, textOf, type Report, type Who } from '@/probe/report';
import { runProbe, type World } from '@/probe/run';
import { salted } from '@/probe/salt';
import { readSwitches } from '@/probe/switches';
import { LITE_PIPELINES, wgslOf } from '@/render/lite';
import { createLiteCraft } from '@/render/lite/craft';
import { directModelSource, type ModelSource } from '@/render/vehicle/modelSource';
import { canvasOf, dawn, OffscreenCanvasStub, phone, PHONES, TileWorkerStub } from '../unit/render-lite/phone';

const D = await dawn();
const APPLE = ['texture-compression-astc', 'texture-compression-etc2', 'depth-clip-control', 'rg11b10ufloat-renderable', 'bgra8unorm-storage', 'float32-blendable', 'timestamp-query', 'indirect-first-instance'];
const DEVICES: typeof PHONES = {
  'an iPhone of 2022': { featureLevel: 'core', features: APPLE },
  'an iPhone of 2025': { featureLevel: 'core', features: [...APPLE, 'texture-compression-bc', 'float32-filterable'] },
  'an Android phone of 2024': { featureLevel: 'core', features: ['texture-compression-astc', 'texture-compression-etc2', 'float32-filterable', 'rg11b10ufloat-renderable', 'timestamp-query', 'indirect-first-instance'] },
  'an Android phone in compatibility mode': { featureLevel: 'compatibility', features: [] },
  'a phone with nothing beside the core': { featureLevel: 'core', features: [] },
};
Object.assign(PHONES, DEVICES);

const WHO: Who = { browser: 'a phone', vendor: 'maker', architecture: 'chip', webgpu: 'core', why: null, features: [], limits: {}, screen: [844, 390], density: 2, insets: [0, 0, 0, 0], cores: 6, memory: null, touch: true, beat: null, awake: true };
const world = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
let defs: DefLibrary;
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
  vi.stubGlobal('Worker', TileWorkerStub);
  vi.stubGlobal('OffscreenCanvas', OffscreenCanvasStub);
  vi.stubGlobal('Path2D', class {});
  vi.stubGlobal('location', { href: 'http://phone.test/' });
  // The pictures of whole bodies arrive, empty; nothing else does.
  vi.stubGlobal('fetch', (url: string) => (url.startsWith('/defs/render/') ? Promise.resolve(new Response(readFileSync(url.slice(1).replace(/^defs/, 'data/defs')))) : Promise.reject(new Error('offline'))));
  vi.stubGlobal('createImageBitmap', (from: { width?: number; height?: number }, o: ImageBitmapOptions = {}) => Promise.resolve({ width: o.resizeWidth ?? from.width, height: o.resizeHeight ?? from.height, close: () => undefined }));
});
afterAll(() => {
  Object.assign(globalThis, world);
  vi.unstubAllGlobals();
});

/** A run on a device; `kept`: what was left in the browser, in order. */
async function run(name: string, search: string, change: (w: World, device: GPUDevice) => Partial<World> = () => ({})): Promise<{ report: Report; errors: string[]; kept: Report[]; told: string[] }> {
  const { device, errors } = await phone(D!, name);
  const kept: Report[] = [];
  const told: string[] = [];
  let clock = 0;
  const w: World = {
    canvas: canvasOf(device, 844, 390),
    size: () => [1688, 780],
    load: () => Promise.resolve({ defs, build: 'b1', tileSource: { kind: 'fetch', baseUrl: '/tiles' }, makeSource: tiles }),
    craft: (r) => Promise.resolve(createLiteCraft(r, defs, { groundHeight: () => null, painter: { pages: ['flight', 'orbit', 'systems'], paint: () => undefined }, models })),
    openGpu(onError) {
      device.addEventListener('uncapturederror', (e) => onError((e as GPUUncapturedErrorEvent).error.message));
      return Promise.resolve({ device, canvasFormat: 'bgra8unorm' } as GpuHandle);
    },
    who: (gpu, why) => ({ ...WHO, webgpu: gpu ? 'core' : null, why }),
    now: () => performance.now(),
    async frame() {
      // (What a picture waits for is made in real time: a slow machine has that long for it as well.)
      for (const from = performance.now(); performance.now() - from < 6; ) await new Promise((r) => setImmediate(r));
      // (The long steps go by in seconds, what is on its way in tenths.)
      return (clock += /^(walking|room)/.test(told.at(-1) ?? '') ? 1000 : 100);
    },
    away: () => 0,
    tell: (_step, text) => void told.push(text),
    keep: (r) => void kept.push(structuredClone(r)),
  };
  const report = await runProbe({ ...w, ...change(w, device) }, readSwitches(search), newReport('ABCDEF', search), 0.4);
  return { report, errors, kept, told };
}

describe.skipIf(!D)('the probe', () => {
  for (const name of Object.keys(DEVICES)) {
    it(`goes through its five steps on ${name}, and the device has nothing to say`, async () => {
      const { report, errors, told } = await run(name, '?minutes=0.5');
      expect(errors.map((e) => e.split('\n')[0])).toEqual([]);
      // (No network in this test: what is said is about files that did not come.)
      expect(report.said.filter((s) => !s.includes('offline'))).toEqual([]);
      expect(report.cold!.first[0]).toBe(7);
      expect(report.cold!.all[0]).toBe(15);
      expect(report.pictures.map((p) => p.id)).toEqual(['deck', 'pad', 'town', 'inside', 'orbit', 'people']);
      for (const p of report.pictures) {
        expect(p.loaded).not.toBeNull();
        expect(p.draws).toBeGreaterThan(4);
        expect(p.triangles).toBeGreaterThan(50_000);
      }
      expect(report.long!.rows).toHaveLength(3);
      expect(report.room).toMatchObject({ held: 512, ended: 'all taken' });
      expect(told.at(-1)).toBe('room to spare: 512 of 512 MB');
      const text = textOf(report);
      expect(text).toContain('DONE');
      expect(text.length).toBeLessThan(6000);
      expect(JSON.parse(text.trimEnd().split('\n').at(-1)!)).toEqual(report);
    }, 60_000);
  }

  it('finds what is wrong with a picture and says it in the report', async () => {
    const { report } = await run('an iPhone of 2022', '?step=5', () => ({
      craft: (r) => {
        const craft = createLiteCraft(r, defs, { groundHeight: () => null, painter: { pages: ['flight', 'orbit', 'systems'], paint: () => undefined }, models });
        // A vertex buffer that is not one, as a driver would see it: only the device can tell.
        const planted = r.context.device.createBuffer({ label: 'planted', size: 64, usage: GPUBufferUsage.COPY_DST });
        let frames = 0;
        const broken: RenderFeature = { id: 'broken', init: () => undefined, drawGBuffer: (_f, pass) => void (++frames === 1 && pass.setVertexBuffer(0, planted)) };
        return Promise.resolve({ ...craft, effects: Object.assign(broken, { stats: craft.effects.stats }) });
      },
    }));
    expect(report.said.some((s) => s.includes('planted'))).toBe(true);
    expect(textOf(report)).toMatch(/^! .*planted/m);
  }, 60_000);

  it('leaves word of how much memory was held when the system takes the page away', async () => {
    const stored = new Map<string, string>();
    const phoneStorage = shelf(() => ({ getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v), removeItem: (k) => void stored.delete(k) }));
    // The page is gone while the seventh piece is taken: nothing after that is kept.
    let gone = false;
    await run('an iPhone of 2022', '?step=5', (_w, device) => {
      let pieces = 0;
      const create = device.createTexture.bind(device);
      device.createTexture = (d) => {
        if (d.label === 'probe.room' && ++pieces > 12) gone = true;
        return create(d);
      };
      return { keep: (r) => (gone ? undefined : phoneStorage.keep(r)) };
    });
    const found = phoneStorage.last()!;
    expect(found.room!.held).toBe(192);
    expect(lines(found)[0]).toBe('Failure to Orbit, probe ABCDEF: the page ended while holding 192 MB more and taking 32');
  }, 60_000);

  it('does not hold it against the device when its page was away for a minute', async () => {
    const { report } = await run('an iPhone of 2022', '?step=4&minutes=0.5', (w) => {
      let [frames, gone] = [0, 0];
      const told: string[] = [];
      return {
        tell: (step, text) => {
          told.push(text);
          w.tell(step, text);
        },
        frame: async () => {
          const t = await w.frame();
          if (told.at(-1)?.startsWith('walking') && ++frames === 5) gone = 60_000;
          return t + gone;
        },
        away: () => gone,
      };
    });
    expect(report.away).toBe(60);
    expect(report.long!.rows).toHaveLength(3);
    expect(Math.max(...report.long!.rows.map((r) => r[2]))).toBe(1000);
  }, 60_000);

  it('comes to its end when the graphics device is lost, with what it had', async () => {
    const { report } = await run('an iPhone of 2022', '?step=5', (w, device) => ({
      tell: (step, text) => {
        w.tell(step, text);
        if (text.includes('96 of')) device.destroy();
      },
    }));
    expect(report.at).toBeNull();
    expect(report.room).toMatchObject({ held: 64, ended: 'graphics lost' });
  }, 60_000);
});

describe('the page of the probe', () => {
  it('says so where a browser has no WebGPU, and is done', async () => {
    const who = (_gpu: GpuHandle | null, why: string | null): Who => ({ ...WHO, webgpu: null, why });
    const w = { openGpu: () => Promise.reject(new Error('WebGPU is not available in this browser.')), who, away: () => 0, tell: () => undefined, keep: () => undefined } as Partial<World> as World;
    const report = await runProbe(w, readSwitches(''), newReport('ABCDEF', ''), 0);
    expect(lines(report)).toEqual(['Failure to Orbit, probe ABCDEF: DONE', '1 This device: no WebGPU (WebGPU is not available in this browser.), 844x390 at 2, 6 cores, a frame every ? ms']);
  });

  it('gives a phone shaders it has not compiled before, for the same picture', () => {
    for (const name of LITE_PIPELINES) {
      const code = wgslOf(name, false);
      const [one, other] = [salted(code, 0.1), salted(code, 0.9)];
      expect(one).not.toBe(other);
      const numbers = (text: string): number[] => (text.match(/(?<![\w.])\d+\.\d*(?:e-?\d+)?/g) ?? []).map(Number);
      const [was, is] = [numbers(code), numbers(one)];
      expect(is).toHaveLength(was.length);
      expect(Math.max(...was.map((v, i) => Math.abs(v - is[i]!)))).toBeLessThan(2e-4);
    }
  });

  it('is held to less than the device has by the switches in its address', async () => {
    const asked = readSwitches('?step=4&mp=0.7&nohdr&compat&minutes=2&auto');
    expect(asked).toEqual({ step: 4, megapixels: 0.7, minutes: 2, hdr: false, compat: true, auto: true });
    expect(readSwitches('?step=x&mp=-1')).toEqual({ step: null, megapixels: 0.9, minutes: 10, hdr: true, compat: false, auto: false });
    const got: unknown[] = [];
    const gpu = {
      requestAdapter: (o: unknown) => {
        got.push(o);
        return Promise.resolve({ requestDevice: (d: GPUDeviceDescriptor) => Promise.resolve(got.push(d.requiredFeatures)) });
      },
    } as unknown as GPU;
    const level = holdDevice(gpu, asked);
    await (await gpu.requestAdapter())!.requestDevice({ requiredFeatures: ['rg11b10ufloat-renderable', 'timestamp-query'] });
    expect(got).toEqual([{ featureLevel: 'compatibility' }, ['timestamp-query']]);
    expect(level()).toBe('compatibility');
  });

  it('names a run by six letters that can be read out, and keeps nothing where the browser does not', () => {
    expect(codeOf([0, 7, 8, 13, 14, 23, 99])).toBe('AHJPQZ');
    const none = shelf(() => {
      throw new Error('storage is blocked');
    });
    none.keep(newReport('ABCDEF', ''));
    expect(none.last()).toBeNull();
  });
});
