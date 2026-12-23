import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TileManifest, TileSource } from '@/core/contracts/terrain';
import type { GpuHandle } from '@/core/gpu/device';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3, type Vec3 } from '@/core/math';
import { createMapView } from '@/map';
import { coreOf } from '@/render/core/coreApi';
import { boxMesh } from '@/render/core/mesh/primitives';
import { createLiteRenderer, LITE_MEMORY_BUDGET, type LiteRenderer } from '@/render/lite';
import { buildLiteCabin, createLiteCraft } from '@/render/lite/craft';
import { loadCockpitLayout } from '@/render/cockpit/layout';
import { directModelSource, type ModelSource } from '@/render/vehicle/modelSource';
import { createSession } from '@/session';
import { createNavballRenderer } from '@/ui';
import { fleetTerrain } from '../fleet/flights';
import { canvasOf, dawn, OffscreenCanvasStub, phone, PHONES, TileWorkerStub } from './phone';

const D = await dawn();
let defs: DefLibrary;
let pad: SimSnapshot;
let session: ReturnType<typeof createSession>;
const world = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
  const scenario = Object.values(defs.scenarios).find((s) => s.start.kind === 'pad')!;
  session = createSession(defs, scenario.id, { terrain: fleetTerrain(defs) });
  await session.ready;
  pad = session.snapshot();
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

const layer = { encoding: 'image', ext: 'webp', globalMaxLevel: 4, coverage: {} };
const covers = (): object => Object.fromEntries(Object.values(defs.bodies).flatMap((b) => (b.render.clouds ? [[b.render.clouds.coverageMap, { path: 'cover.webp', format: 'webp' }]] : [])));
const tiles: TileSource = {
  manifest: (tileset) => Promise.resolve({ formatVersion: 1, tileset, layers: { height: layer, albedo: layer, night: layer }, globals: { albedoLowRes: { path: 'whole.webp', format: 'webp' }, ...covers() } } as unknown as TileManifest),
  tile: () => Promise.resolve(null),
  file: () => Promise.resolve(new Uint8Array(4)),
};

/** A camera `out` metres from a point, looking at it. */
function lookAt(at: Vec3, from: Vec3, kind: CameraState['kind'] = 'external', focus: Partial<CameraState> = {}): CameraState {
  const forward = v3.normalize(v3.sub(at, from));
  const right = v3.normalize(v3.cross(forward, Math.abs(forward.z) > 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 }));
  const up = v3.cross(right, forward);
  return { mode: 'chase', kind, positionRoot: from, qViewToRoot: quat.fromBasis(right, up, v3.scale(forward, -1)), fovY: 0.9, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0, ...focus };
}

/** A feature that draws one crate and hands over a flame, a puff and a lamp: what a craft in flight asks of the renderer. */
function crate(r: LiteRenderer): RenderFeature {
  let batch: ReturnType<LiteRenderer['meshes']['createBatch']>;
  let model: ReturnType<LiteRenderer['meshes']['createModel']>;
  return {
    id: 'crate',
    init(ctx) {
      const meshes = coreOf(ctx).meshes;
      batch = meshes.createBatch('crate') as typeof batch;
      model = meshes.createModel({ name: 'crate', lods: [boxMesh(2, 2, 2)], materials: [{ name: 'steel', shading: 'standard', baseColor: [0.5, 0.5, 0.5], metallic: 1, roughness: 0.4 }] }) as typeof model;
    },
    prepare(f: FrameContext) {
      const at = f.vessels[0]!.originRelCam;
      batch.begin(f);
      batch.add(model, { originRelCam: at, q: { x: 0, y: 0, z: 0, w: 1 }, bodyFixed: false });
      batch.finish();
      f.lights.push({ kind: 'spot', posRelCam: at, dirRelCam: { x: 0, y: 0, z: 1 }, intensity: [1e5, 1e5, 1e5], range: 300 });
      r.effects.plume([at.x, at.y, at.z, 1, 0, 0, -30, 1, 1, 1, 1, 10, 1, 1, 1, 20, 2, 1, 0.1, 4]);
      r.effects.sprite([at.x, at.y, at.z, 10, 1, 1, 1, 0.5, 1, 0, 0, 0]);
    },
    drawShadow: (_f, pass) => batch.drawShadow(pass),
    drawGBuffer: (_f, pass) => batch.drawGBuffer(pass),
  };
}

/** The generators' work, done once for every phone. */
function kept<K, V>(make: (key: K) => Promise<V>): (key: K) => Promise<V> {
  const made = new Map<string, Promise<V>>();
  return (key) => {
    const name = JSON.stringify(key);
    let v = made.get(name);
    if (!v) made.set(name, (v = make(key)));
    return v;
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
};

describe.skipIf(!D)('the lite renderer on a phone', () => {
  let models: ModelSource;
  const cabins = kept((id: string) => Promise.resolve(buildLiteCabin(loadCockpitLayout(defs, id))));
  beforeAll(() => {
    const source = directModelSource(defs);
    models = { ...source, build: kept((request) => source.build(request)) };
  });
  for (const name of Object.keys(PHONES)) {
    it(`draws the pad, the planet from orbit, the cockpit and the far planets on ${name} without a word from the device`, async () => {
      const { device, errors, made } = await phone(D!, name);
      const said: string[] = [];
      let painted = 0;
      const r = await createLiteRenderer(canvasOf(device, 1688, 780), { device, canvasFormat: 'bgra8unorm' } as Parameters<typeof createLiteRenderer>[1], defs, { onError: (m) => said.push(m), tileSource: { kind: 'fetch', baseUrl: '/tiles' }, makeSource: () => tiles });
      await r.warm();
      await r.addFeature(crate(r));
      const craftsAndSites = createLiteCraft(r, defs, {
        groundHeight: () => 0,
        painter: { pages: ['flight', 'orbit', 'systems'], paint: () => void painted++ },
        models,
        cabins,
      });
      for (const f of craftsAndSites.list) await r.addFeature(f);
      const gpu = { device, canvasFormat: 'bgra8unorm' } as GpuHandle;
      const navball = createNavballRenderer(gpu, { format: gpu.canvasFormat, asyncPipelines: true, memory: r.memory.beside, textureScale: 0.5 });
      r.resources.publish('ui.navball', navball.view);
      const encoder = device.createCommandEncoder();
      const ballNow = (): void => {
        navball.renderState(encoder, pad.navball);
        navball.renderTo(encoder, pad.navball, navball.view, gpu.canvasFormat, 512, { instrument: true });
      };
      ballNow();
      await settle();
      ballNow();
      device.queue.submit([encoder.finish()]);
      const map = createMapView(gpu, defs, { onDemand: true, memory: r.memory.beside, pipelineHost: { reportError: (m) => said.push(m) } });
      await r.addFeature(map.feature);
      const craft = pad.vessels[0]!;
      const body = pad.bodies.find((b) => b.id === craft.bodyId)!;
      const R = defs.bodies[body.id]!.radius;
      const up = v3.normalize(v3.sub(craft.rRoot, body.rRoot));
      const aside = v3.normalize(v3.cross(up, { x: 0.3, y: 0.5, z: 0.8 }));
      const views: CameraState[] = [
        lookAt(craft.rRoot, v3.addScaled(v3.addScaled(craft.rRoot, up, 20), aside, 120), 'external', { focusVesselId: craft.id }),
        lookAt(v3.addScaled(craft.rRoot, aside, 100), craft.rRoot, 'interior', { insideVesselId: craft.id }),
        lookAt(body.rRoot, v3.addScaled(body.rRoot, up, R + 4e5)),
        lookAt(body.rRoot, v3.addScaled(body.rRoot, up, R * 6), 'map', { fillLight: 0.02 }),
        ...pad.bodies.filter((b) => defs.bodies[b.id]!.render.deck).map((b) => lookAt(b.rRoot, v3.addScaled(b.rRoot, up, defs.bodies[b.id]!.radius * 3))),
      ];
      r.resize(1688, 780);
      let tilesDrawn = 0;
      let craftTriangles = 0;
      let siteTriangles = 0;
      // (Parts are built one or two a frame; the craft is drawn when it has them all.)
      for (let i = 0; i < 400 && (craftTriangles === 0 || siteTriangles === 0); i++) {
        r.render(pad, views[0]!, [], 1 / 30);
        await settle();
        craftTriangles = craftsAndSites.vessels.stats.triangles;
        siteTriangles = craftsAndSites.site.stats.triangles;
      }
      for (const view of views) {
        for (let i = 0; i < 8; i++) {
          r.render(pad, view, [], 1 / 30);
          await settle();
          tilesDrawn = Math.max(tilesDrawn, r.groundStats.drawn);
        }
      }
      // A ship can be flown now: this is all a phone had to compile for it, and no frame waited for any of it.
      expect(made.length).toBeLessThanOrEqual(15);
      expect(made.filter((label) => label.endsWith('in a frame'))).toEqual([]);
      if (name === Object.keys(PHONES)[0]) {
        // Every view comes to rest: what it wants fits in the layers there are, whatever the views before it left there.
        for (const view of views.slice(0, 3)) {
          for (let i = 0; i < 2000 && (i < 4 || !r.groundIdle()); i++) {
            r.render(pad, view, [], 1 / 60);
            await settle();
          }
          expect(r.groundIdle()).toBe(true);
          // The pad's concrete and its roads are on the ground it stands on.
          if (view === views[0]) expect(r.groundStats.paved).toBeGreaterThan(0);
        }
      }
      const still = { x: 0, y: 0, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false };
      map.view.setActive(true);
      for (let i = 0; i < 20 && !map.view.stats().drawn; i++) {
        map.view.update(pad, views[3]!, session.commands, still, [844, 390]);
        r.render(pad, views[3]!, [], 1 / 30);
        await settle();
      }
      expect(map.view.stats().drawn).toBe(true);
      expect(map.view.stats().gpu!.points).toBeGreaterThan(100);
      await device.queue.onSubmittedWorkDone();
      expect(errors.map((e) => e.split('\n')[0])).toEqual([]);
      // (No network in this test: what the renderer says is about files, never about itself.)
      expect(said.filter((m) => !m.includes('offline'))).toEqual([]);
      expect(tilesDrawn).toBeGreaterThan(5);
      expect(craftTriangles).toBeGreaterThan(1000);
      expect(siteTriangles).toBeGreaterThan(1000);
      expect(painted).toBeGreaterThanOrEqual(3);
      expect(r.memory.bytes).toBeLessThan(LITE_MEMORY_BUDGET);
      r.dispose();
      // The listener does hear a fault.
      device.createBuffer({ size: 4, usage: 0 });
      await device.queue.onSubmittedWorkDone();
      expect(errors.length).toBeGreaterThan(0);
    });
  }
});
