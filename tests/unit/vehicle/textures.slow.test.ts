/**
 * WHEN the vehicle's and the launch complex's textures are asked for, and how many megabytes that is.
 * Counted on a mesh store that records what it is asked: the features' models are
 * generated at their start, and no texture is asked for until a vessel with the part, or a pad, is in the
 * scene. The megabytes are the files' sizes on disk (public/assets/vehicle and its coarse/ copies), printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { firstPresentableVehicleId, presentableVehicles } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, ModelData, RenderContext } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, mat4, quat, v3, type Vec3 } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { TEXTURE_UPLOAD_BYTES_PER_FRAME, TextureLoads, type TextureIo, type TextureUploadFrame } from '@/render/core/mesh/textureLoads';
import { buildBodyPoses, buildProjection, buildVesselPoses } from '@/render/core/frame/math';
import { COARSE_TEXTURE_DIVISOR, coarseTextureFile, materialTextureColour, materialTextureFiles } from '@/render/vehicle/materials';
import { createSiteFeature } from '@/render/vehicle/siteFeature';
import type { MaterialSetRegions } from '@/render/vehicle/site/groundTone';
import { directModelSource } from '@/render/vehicle/modelSource';
import { createVesselVisualFeature } from '@/render/vehicle/vesselFeature';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { standsInBatches } from './onCard';

const ASSETS = path.resolve(__dirname, '..', '..', '..', 'public', 'assets');
/** A terrain material set's region tables, read from the client build's file on disk (the site feature's `materialSet`). */
const materialSet = async (setId: string): Promise<MaterialSetRegions> => JSON.parse(fs.readFileSync(path.join(ASSETS, 'terrain', setId, 'set.json'), 'utf8')) as MaterialSetRegions;
const mb = (files: Iterable<string>, of: (f: string) => string = (f) => f): number => {
  let bytes = 0;
  for (const f of files) bytes += fs.statSync(path.join(ASSETS, of(f))).size;
  return bytes / 1e6;
};

/** A mesh store that records which textures it is asked for, and when: asked like the real one's. */
function recordingStore() {
  const asked = new Set<string>();
  const coarse = new Map<string, string>();
  let models = 0;
  /** The maps' reduced copies are on screen: all at once, when the test says so. */
  let show: () => void = () => undefined;
  const shown = new Promise<void>((resolve) => (show = resolve));
  // THE FRAME'S ONE BUDGET OF BYTES, kept as the render core keeps it: the store's own maps
  // written in bands at the frame's beginning (`uploadFrame`, before the features' `prepare`; here when a batch
  // begins a frame of a new index) and every feature's own writes taken from what they left (`takeUploadBytes`).
  // A map is put in its loads by `loadMap`; its pixels are not kept.
  let clock = 0;
  let frameIndex = -1;
  const io: TextureIo<number, number, { url: string }> = {
    fetch: async () => 0,
    decode: async () => ({ image: 0, width: 2048, height: 2048 }),
    label: (url) => `mesh.tex.${url}`,
    create: (url) => ({ url }),
    write() {},
    mip() {},
    release() {},
    destroy() {},
    ready: () => true,
    now: () => clock,
  };
  const loads = new TextureLoads(io, (message) => {
    throw new Error(message);
  });
  const beginFrame = (index: number): void => {
    if (index === frameIndex) return;
    frameIndex = index;
    clock = index;
    loads.upload();
  };
  const meshes = {
    createModel(data: ModelData) {
      models++;
      let done = false;
      const handle = {
        name: data.name,
        lodCount: data.lods.length,
        boundsCenter: [0, 0, 0] as [number, number, number],
        boundsRadius: 1,
        triangles: data.lods.map((l) => l.indices.length / 3),
        requestTextures() {
          if (!done) for (const m of data.materials) for (const f of Object.values(m.textures ?? {})) if (f) asked.add(f);
          done = true;
          return shown;
        },
        destroy() {},
      };
      return handle;
    },
    createBatch: () => ({
      begin(frame: FrameContext) {
        beginFrame(frame.frameIndex);
      },
      add(model: { requestTextures(): Promise<void> }) {
        void model.requestTextures();
      },
      addRows(model: { requestTextures(): Promise<void> }) {
        void model.requestTextures();
      },
      finish() {},
      drawGBuffer() {},
      drawShadow() {},
      drawSpotShadow() {},
      destroy() {},
      stats: { instances: 0, triangles: 0, shadowTriangles: 0 },
    }),
    createStands: standsInBatches((_batch, model) => void model.requestTextures()),
    registerCoarseTexture: (id: string, c: string) => void coarse.set(id, c),
    isIdle: () => true,
    takeUploadBytes: (bytes: number, label: string): boolean => loads.take(bytes, label),
  };
  /** A map of 2048 x 2048 asked of the store's loads (written in bands under the frame's budget, then its mips); resolves when it is shown whole. */
  const loadMap = (url: string): Promise<void> => new Promise((resolve) => loads.request(url, null, false, () => resolve()));
  return { meshes, asked, coarse, models: () => models, loads, loadMap, show: () => show() };
}

/**
 * Frames of `frame(i)` from `from` on until the feature is idle: what it asked of its model source arrives a
 * turn later (as a worker's answer would), and is put in a step a frame. Returns the next frame's index.
 */
async function framesUntilIdle(feature: { prepare?(frame: FrameContext): void; isIdle?(): boolean }, frame: (i: number) => FrameContext, from: number, each: (i: number) => void = () => {}): Promise<number> {
  for (let i = from; i < from + 4000; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    feature.prepare!(frame(i));
    each(i);
    if (feature.isIdle!()) return i + 1;
  }
  throw new Error('the feature did not come to rest in 4000 frames');
}

let defs: DefLibrary;
let pad: SimSnapshot;

let vehicleId: string;

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  // The fake's pad scene with its vessel as one launched craft of the library's first presentable vehicle.
  const base = createFakeSim(defs, { scene: 'pad' }).peek();
  vehicleId = firstPresentableVehicleId(defs)!;
  const parts = vesselPartSnapshots(assembleVessel(defs, vehicleId, { craft: { craftId: 'craft-1', ownerId: null, name: 'one', joinedTick: 0 } }));
  const vessel: VesselSnapshot = { ...base.vessels[0]!, parts, crafts: [{ ...base.vessels[0]!.crafts![0]!, id: 'craft-1', parent: null }] };
  pad = { ...base, vessels: [vessel] };
});

function contextFor(store: ReturnType<typeof recordingStore>, library: DefLibrary = defs): RenderContext {
  const ctx = { defs: library, perf: { cpuBegin() {}, cpuEnd() {}, counter() {} } } as unknown as RenderContext;
  registerCore(ctx, { meshes: store.meshes, completeWhen() {} } as unknown as CoreApi);
  return ctx;
}

/** A frame of `snapshot` seen from `eye` (ROOT), as the render core hands it to the features' `prepare`. */
function frameOf(snapshot: SimSnapshot, eye: Vec3, index: number): FrameContext {
  const camera: CameraState = { mode: 'chase', kind: 'external', positionRoot: eye, qViewToRoot: quat.identity(), fovY: 0.8, insideVesselId: null, focusVesselId: null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 };
  const vessels = buildVesselPoses(snapshot, snapshot, camera, camera);
  const projection = buildProjection(camera.fovY, 1280, 720, [0, 0]);
  return {
    frameIndex: index,
    realTime: index / 60,
    realDt: 1 / 60,
    snapshot,
    prevSnapshot: snapshot,
    camera,
    prevCamera: camera,
    renderSize: [1280, 720],
    displaySize: [1280, 720],
    view: mat4.viewRotation(camera.qViewToRoot),
    proj: projection.proj,
    projUnjittered: projection.projUnjittered,
    bodies: buildBodyPoses(snapshot, snapshot, camera, camera, defs),
    vessels,
    vesselPose: (id: string) => vessels.find((v) => v.id === id),
    bodyPose: (id: string) => buildBodyPoses(snapshot, snapshot, camera, camera, defs).find((b) => b.id === id)!,
    sun: { dirRoot: v3.new(1, 0, 0) },
    lights: [],
    animate: true,
  } as unknown as FrameContext;
}

/** The centre of a pad in ROOT of `snapshot`, lifted by `up` metres. */
function overPad(snapshot: SimSnapshot, siteId: string, padId: string, up: number): Vec3 {
  const site = defs.sites[siteId]!;
  const at = padLocationOf(site, padId);
  const body = snapshot.bodies.find((b) => b.id === site.bodyId)!;
  const dir = latLonToDir(at.latDeg * DEG, at.lonDeg * DEG);
  return v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, v3.scale(dir, defs.bodies[site.bodyId]!.radius + up)));
}

describe('the material library and its reduced copies', () => {
  it('every texture has its reduced copy on disk, a quarter of the side, and the features tell the store of each', () => {
    const files = materialTextureFiles();
    expect(files.length).toBe(materialTextureColour().size);
    const size = (f: string): [number, number] => {
      const b = fs.readFileSync(path.join(ASSETS, f));
      return [b.readUInt32BE(16), b.readUInt32BE(20)];
    };
    for (const f of files) {
      const [w, h] = size(f);
      expect(size(coarseTextureFile(f)), coarseTextureFile(f)).toEqual([w / COARSE_TEXTURE_DIVISOR, h / COARSE_TEXTURE_DIVISOR]);
    }
    const store = recordingStore();
    createVesselVisualFeature().init!(contextFor(store));
    expect([...store.coarse.keys()].sort()).toEqual(files);
    for (const [f, c] of store.coarse) expect(c).toBe(coarseTextureFile(f));
    console.log(`the material library: ${files.length} maps, ${mb(files).toFixed(2)} MB; their reduced copies ${mb(files, coarseTextureFile).toFixed(2)} MB`);
  });
});

describe('when the vehicle feature asks for textures', () => {
  it('NOTHING at its start and nothing for a scene without a craft - no model, no map; a craft in the scene asks for its parts, is drawn when all of them are in and never before, and asks for the maps of every model of them', async () => {
    const store = recordingStore();
    const feature = createVesselVisualFeature({ models: directModelSource(defs) });
    feature.init!(contextFor(store));
    // No geometry at the start (it generated every part of every presentable vehicle there: half a second).
    expect([store.models(), store.asked.size]).toEqual([0, 0]);
    // The menu's universe: no vessel.
    const eye = overPad(pad, Object.keys(defs.sites)[0]!, padsOf(Object.values(defs.sites)[0]!)[0]!.id, 800_000);
    feature.prepare!(frameOf({ ...pad, vessels: [] }, eye, 0));
    expect([store.models(), store.asked.size, feature.isIdle!()]).toEqual([0, 0, true]);
    // The craft enters the scene: its parts are asked for, the feature is busy, and nothing of the craft is
    // drawn - not the parts that are in already - until every part of it is in.
    const near = v3.addScaled(pad.vessels[0]!.rRoot, v3.normalize(pad.vessels[0]!.r), 400);
    feature.prepare!(frameOf(pad, near, 1));
    expect([feature.stats.vessels, feature.stats.waiting, feature.isIdle!()]).toEqual([0, 1, false]);
    let waited = 0;
    let stepped = 0;
    await framesUntilIdle(feature, (i) => frameOf(pad, near, i), 2, () => {
      if (feature.stats.waiting === 0) return;
      waited++;
      if (store.models() > 0) stepped++;
      // (The maps of a part are asked for as it comes in: they cross while the others are still being built.)
      expect([feature.stats.vessels, feature.stats.instances], 'nothing is drawn of a craft that is not whole').toEqual([0, 0]);
    });
    expect(waited, 'the parts arrive over frames').toBeGreaterThan(0);
    expect(stepped, 'some parts were in while the craft still waited for the others').toBeGreaterThan(0);
    expect(feature.stats.building).toBe(0);
    const want = new Set<string>();
    for (const p of pad.vessels[0]!.parts) {
      const visual = feature.partVisual(p.def)!;
      for (const model of Object.values(visual.models)) for (const m of model.materials) for (const f of Object.values(m.textures ?? {})) if (f) want.add(f);
    }
    expect(want.size).toBeGreaterThan(0);
    expect(feature.stats.vessels).toBe(1);
    expect([...store.asked].sort()).toEqual([...want].sort());
    // Not the launch complex's: no map of the ground or the pad's deck is among them.
    const library = materialTextureFiles();
    expect(store.asked.size).toBeLessThan(library.length);
    console.log(
      `megabytes of textures before a first frame with a craft in it: BEFORE ${mb(library).toFixed(2)} MB in ${library.length} files, asked at the features' start, craft or no craft; ` +
        `AFTER nothing until a craft is in the scene, then for "${vehicleId}" ${mb(store.asked, coarseTextureFile).toFixed(2)} MB of reduced copies in ${store.asked.size} files first, ` +
        `and its ${mb(store.asked).toFixed(2)} MB of full maps behind them, replaced in place`,
    );
    // A later frame asks for nothing more, and builds nothing more.
    const before = [store.asked.size, store.models()];
    feature.prepare!(frameOf(pad, near, 5000));
    expect([store.asked.size, store.models()]).toEqual(before);
  });

  it('askTextures asks ahead, for the geometry and the maps: one vehicle, or every presentable one', async () => {
    const store = recordingStore();
    const feature = createVesselVisualFeature({ models: directModelSource(defs) });
    feature.init!(contextFor(store));
    const vehicles = presentableVehicles(defs);
    const empty = { ...pad, vessels: [] };
    const eye = overPad(pad, Object.keys(defs.sites)[0]!, padsOf(Object.values(defs.sites)[0]!)[0]!.id, 800_000);
    let seen = false;
    const ahead = feature.askTextures(vehicles[0]!.id).then(() => (seen = true));
    // (Asked: busy until the parts are in; their maps are asked for as each part comes in.)
    expect([store.models(), feature.isIdle!()]).toEqual([0, false]);
    let next = await framesUntilIdle(feature, (i) => frameOf(empty, eye, i), 0);
    const one = store.asked.size;
    const oneModels = store.models();
    expect([one > 0, oneModels > 0]).toEqual([true, true]);
    for (const p of vehicles[0]!.parts) expect(feature.partVisual(p.def), `the part ${p.def} is in`).toBeDefined();
    // It answers when the craft can be seen: the parts in AND their maps on screen, not when both are asked for.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toBe(false);
    store.show();
    await ahead;
    void feature.askTextures();
    next = await framesUntilIdle(feature, (i) => frameOf(empty, eye, i), next);
    expect(store.asked.size).toBeGreaterThanOrEqual(one);
    expect(store.models()).toBeGreaterThanOrEqual(oneModels);
    // Asking again asks for nothing.
    void feature.askTextures();
    expect(feature.isIdle!()).toBe(true);
    for (const v of vehicles) {
      const s = recordingStore();
      const f = createVesselVisualFeature({ models: directModelSource(defs) });
      f.init!(contextFor(s));
      void f.askTextures(v.id);
      await framesUntilIdle(f, (i) => frameOf(empty, eye, i), 0);
      console.log(`  vehicle "${v.id}": ${s.asked.size} maps, ${mb(s.asked, coarseTextureFile).toFixed(2)} MB reduced, ${mb(s.asked).toFixed(2)} MB full`);
    }
  }, 120_000);

  it('what is asked for ahead and behind keeps nobody waiting, until the craft is there', async () => {
    const store = recordingStore();
    const feature = createVesselVisualFeature({ models: directModelSource(defs) });
    feature.init!(contextFor(store));
    const vehicle = defs.vehicles[vehicleId]!;
    void feature.askTextures(vehicle.id, true);
    const far = overPad(pad, Object.keys(defs.sites)[0]!, padsOf(Object.values(defs.sites)[0]!)[0]!.id, 800_000);
    const near = v3.addScaled(pad.vessels[0]!.rRoot, v3.normalize(pad.vessels[0]!.r), 400);
    feature.prepare!(frameOf({ ...pad, vessels: [] }, far, 0));
    expect([feature.isIdle!(), feature.stats.building]).toEqual([true, 0]);
    feature.prepare!(frameOf(pad, near, 1));
    expect(feature.isIdle!()).toBe(false);
    await framesUntilIdle(feature, (i) => frameOf(pad, near, i), 2);
    for (const p of vehicle.parts) expect(feature.partVisual(p.def), `the part ${p.def} is in`).toBeDefined();
  }, 120_000);
});

describe('when the site feature asks for textures', () => {
  it('NOTHING at its start and nothing from the menu orbit - no model, no map; a pad asks for its structures and their maps when the camera or a vessel is within its draw distance, and is drawn when all of them are in', async () => {
    const store = recordingStore();
    const feature = createSiteFeature({ padElevation: () => 0, models: directModelSource(defs), materialSet });
    feature.init!(contextFor(store));
    // No geometry at the start (it generated every structure of every pad there: a quarter of a second).
    expect([store.models(), store.asked.size]).toEqual([0, 0]);
    const site = Object.values(defs.sites).find((s) => s.bodyId === pad.vessels[0]!.bodyId)!;
    const first = padsOf(site)[0]!;
    // From 800 km over the pad, the scene without a vessel: nothing.
    const far = overPad(pad, site.id, first.id, 800_000);
    feature.prepare!(frameOf({ ...pad, vessels: [] }, far, 0));
    expect([feature.stats.pads, store.models(), store.asked.size, feature.isIdle!()]).toEqual([0, 0, 0, true]);
    // A craft stands on a pad of the site and the camera is still 800 km up: the pad is not drawn, and its
    // structures and their maps are asked for (the transit's gate waits for them with the craft's).
    feature.prepare!(frameOf(pad, far, 1));
    expect([feature.stats.pads, feature.isIdle!()]).toEqual([0, false]);
    let next = await framesUntilIdle(feature, (i) => frameOf(pad, far, i), 2, () => expect(feature.stats.pads).toBe(0));
    const withCraft = store.asked.size;
    expect([withCraft > 0, store.models() > 0]).toEqual([true, true]);
    console.log(`the launch complex with a craft on it: ${withCraft} maps, ${mb(store.asked, coarseTextureFile).toFixed(2)} MB reduced, ${mb(store.asked).toFixed(2)} MB full`);
    // From 800 km the pad was taken in with the coarsest LOD of every structure only. The camera at the pad: it
    // is drawn at once, and its finer LODs are written over the next frames, no frame writing more than 1 MiB
    // unless one structure alone is larger.
    const near = overPad(pad, site.id, first.id, 300);
    const models = store.models();
    feature.prepare!(frameOf(pad, near, next++));
    expect(feature.stats.pads).toBeGreaterThan(0);
    let frames = 0;
    let most = 0;
    await framesUntilIdle(feature, (i) => frameOf(pad, near, next + i), 2, () => {
      frames++;
      most = Math.max(most, feature.stats.uploadBytes);
      expect(feature.stats.pads, 'the pad stays drawn while its finer LODs come in').toBeGreaterThan(0);
    });
    console.log(`the pad's finer LODs: ${store.models() - models} models in ${frames} frames, at most ${(most / 1e6).toFixed(2)} MB a frame`);
    expect(store.models()).toBeGreaterThan(models);
    expect(frames).toBeGreaterThan(3);
    expect(most).toBeLessThanOrEqual(6e6);
  }, 120_000);

  it("THE FRAME'S ONE BUDGET (request vehicle-pad-17): the site's geometry takes what the store's texture writes leave - no frame hands the GPU more than the budget but a single write larger than it alone, and the pad stands whole from the frame it is placed", async () => {
    const store = recordingStore();
    const site = Object.values(defs.sites)[0]!;
    const first = padsOf(site)[0]!;
    const onePad: DefLibrary = { ...defs, sites: { [site.id]: { ...site, pads: [first] } } };
    const feature = createSiteFeature({ padElevation: () => 0, models: directModelSource(onePad), materialSet });
    feature.init!(contextFor(store, onePad));
    // Two of the store's maps on their way while the pad comes in: 2048 squares, 16 MiB of bands each and their mips.
    let shown = 0;
    void store.loadMap('a.png').then(() => shown++);
    void store.loadMap('b.png').then(() => shown++);
    const snapshot = { ...pad, vessels: [] };
    const near = overPad(pad, site.id, first.id, 300);
    const frames: { i: number; f: TextureUploadFrame | null; site: number; building: number; pads: number; instances: number }[] = [];
    const each = (i: number): void => {
      const f = store.loads.writesSince(i).find((x) => x.at === i) ?? null;
      frames.push({ i, f: f && (JSON.parse(JSON.stringify(f)) as TextureUploadFrame), site: feature.stats.uploadBytes, building: feature.stats.building, pads: feature.stats.pads, instances: feature.stats.instances });
    };
    let next = await framesUntilIdle(feature, (i) => frameOf(snapshot, near, i), 0, each);
    // (On until the store's maps are shown too.)
    while (shown < 2) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      feature.prepare!(frameOf(snapshot, near, next));
      each(next++);
    }
    const budget = TEXTURE_UPLOAD_BYTES_PER_FRAME;
    const wrote = frames.filter((r) => r.f !== null);
    let shared = 0;
    let waited = 0;
    let alone = 0;
    for (const r of wrote) {
      const f = r.f!;
      const siteBytes = f.features.filter((x) => x.label.startsWith('site.')).reduce((a, x) => a + x.bytes, 0);
      const texBytes = f.textures.reduce((a, x) => a + x.bytes, 0);
      // The frame's bytes are the store's and the site's, and the site's count is what it took.
      expect(f.bytes, `frame ${r.i}: its bytes are its writes`).toBe(siteBytes + texBytes);
      expect(r.site, `frame ${r.i}: SiteStats.uploadBytes is what the budget granted the site`).toBe(siteBytes);
      const writes = f.features.length + f.textures.reduce((a, x) => a + x.bands + x.mips, 0);
      if (f.bytes > budget) {
        // Over the budget only by a single write, alone in its frame (a mip level of 4 MiB, a tower's gratings).
        expect(writes, `frame ${r.i}: ${f.bytes} bytes over the budget of ${budget} by more than one write`).toBe(1);
        alone++;
      }
      if (siteBytes > 0 && texBytes > 0) shared++;
      if (texBytes >= budget && siteBytes === 0 && r.building > 0) waited++;
    }
    // The pad: nothing of it drawn while a structure is on its way; drawn from the frame it is placed on, whole.
    const placed = frames.find((r) => r.building === 0)!.i;
    for (const r of frames) {
      if (r.i < placed) expect(r.instances, `frame ${r.i}: nothing of a pad that is not whole`).toBe(0);
      else expect(r.pads, `frame ${r.i}: the pad stands from frame ${placed} on`).toBe(1);
    }
    const most = Math.max(...wrote.map((r) => r.f!.bytes));
    console.log(
      `the one budget (${budget} bytes a frame): ${frames.length} frames, ${wrote.length} wrote; the site and the store's maps in the same frame ${shared} times, ` +
        `the site's next structure waiting behind a frame the maps filled ${waited} times, ${alone} frame(s) over the budget by a single write alone; at most ${most} bytes a frame; the pad placed in frame ${placed}`,
    );
    expect([shared > 0, waited > 0]).toEqual([true, true]);
  }, 120_000);

  it('the camera alone brings a pad into the scene: asked for in that frame, drawn whole when its structures are in and not before', async () => {
    const store = recordingStore();
    // (A library of the site's first pad alone: every pad is drawn whole or not at all, and the pads near it - its
    // neighbours within the draw distance - come in each at its own time.)
    const site = Object.values(defs.sites)[0]!;
    const onePad: DefLibrary = { ...defs, sites: { [site.id]: { ...site, pads: [padsOf(site)[0]!] } } };
    const feature = createSiteFeature({ padElevation: () => 0, models: directModelSource(onePad), materialSet });
    feature.init!(contextFor(store, onePad));
    const snapshot = { ...pad, vessels: [] };
    const near = overPad(pad, site.id, padsOf(site)[0]!.id, 300);
    feature.prepare!(frameOf(snapshot, near, 0));
    expect([feature.stats.instances, store.models(), feature.isIdle!()]).toEqual([0, 0, false]);
    // Frame by frame: while the feature is busy with the pad nothing of it is drawn, though some of its
    // structures are in already; when it is idle the pad stands whole.
    let undrawn = 0;
    let stepped = 0;
    // (Once placed the pad is drawn - its coarsest LODs at first - while the finer LODs its frames pick come in.)
    await framesUntilIdle(feature, (i) => frameOf(snapshot, near, i), 1, () => {
      if (feature.stats.building === 0) return;
      undrawn++;
      if (store.models() > 0) stepped++;
      expect(feature.stats.instances, 'nothing is drawn of a pad that is not whole').toBe(0);
    });
    expect([undrawn > 0, stepped > 0]).toEqual([true, true]);
    // (The frame after the last structure came in draws it.)
    feature.prepare!(frameOf(snapshot, near, 5000));
    expect(feature.stats.pads).toBeGreaterThan(0);
    expect(feature.stats.instances).toBeGreaterThan(0);
    expect(store.asked.size).toBeGreaterThan(0);
  }, 120_000);

  it('askTextures asks ahead for a site: its structures and their maps', async () => {
    const store = recordingStore();
    const feature = createSiteFeature({ padElevation: () => 0, models: directModelSource(defs), materialSet });
    feature.init!(contextFor(store));
    let seen = false;
    const ahead = feature.askTextures(Object.keys(defs.sites)[0]!).then(() => (seen = true));
    expect([store.models(), feature.isIdle!()]).toEqual([0, false]);
    await framesUntilIdle(feature, (i) => frameOf({ ...pad, vessels: [] }, overPad(pad, Object.keys(defs.sites)[0]!, padsOf(Object.values(defs.sites)[0]!)[0]!.id, 800_000), i), 0);
    expect([store.models() > 0, store.asked.size > 0]).toEqual([true, true]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toBe(false);
    store.show();
    await ahead;
  }, 120_000);
});
