/**
 * ANY LENS, NO ERROR AND NO FAILED PAGE. A long lens (the camera's field of view 8
 * degrees at 2560 x 1440; 16 from a ground camera at night) made the terrain's uploads fail validation and, at 8
 * degrees, the page fail on an always-resident tile that found no layer. What holds now, and the cases:
 *
 *  1. THE SELECTION'S BUDGET FOLLOWS THE LENS. K grows as 1 / tan(fov / 2), and a view low over the ground asks
 *     for more tiles the longer its ranges are. The fit of the ranges into the pools may shrink a long lens's K
 *     down to K's own floor (lod.ts `lodScaleFloor`: a fixed floor of 0.4 left the view at 8 and 4 degrees over
 *     the pools), and a K that rises - a lens drawn in - rises no faster than the pools have room for
 *     (`lensGrowthCap`). Counted on a synthetic Earth with a sea, the views of the request's scenes: the
 *     selection's demand at 55, 25, 16, 8 and 4 degrees, settled and on the way from 55 degrees, never over the
 *     pool; the twins (the floor of 0.4; no growth cap) are over it.
 *  2. A FULL POOL REFUSES, IT DOES NOT FAIL: an always-resident tile finds a layer whatever a view has asked for
 *     (its layers are kept free while it is on its way), and a tile of a level loaded ahead is not taken for one.
 *  3. ONE LAYER IS NEVER TWO ATTACHMENTS OF A MIP PASS: a tile uploaded in a pass is not given up in that pass.
 *     The device of these cases validates a render pass as the browser does ("read-write or write-write
 *     conflict with another attachment").
 */
import { describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderContext } from '@/core/contracts/render';
import type { TileLayerManifest } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { createShaderLibrary } from '@/render/core/shaders/library';
import { fitLensScale, fitLodScale, LOD_K_MIN, LOD_SCALE_MIN, lodK, morphWindow, POOL_HIGH, selectionK } from '@/render/terrain/lod';
import { evictable } from '@/render/terrain/poolPolicy';
import { BodyQuadtree, TILE_READY, type LodObserverFixed, type TileNode, type ViewFrustum } from '@/render/terrain/quadtree';
import { TileStreamer, type StreamBody } from '@/render/terrain/streamer';
import { frameDir } from '@/render/terrain/tileMath';
import type { TileResult } from '@/render/terrain/workerProtocol';

const R = 6_371_000;
const MAX_LEVEL = 20;
const POOL = 1280;
const W = 2560;
const H = 1440;
/** The quality setting's quad size at Ultra (quality.ts). */
const PX_PER_QUAD = 8;
const LENSES = [55, 25, 16, 8, 4];

/** A coast: land rising to 600 m to the north-east of the place, the sea floor falling away to the south-west. */
function heightAt(d: Vec3): number {
  const base = 3000 * (d.x * 0.6 + d.y * 0.3 + d.z * 0.74 - 0.0009);
  return Math.max(-4000, Math.min(600, base)) + 40 * Math.sin(d.x * 4000) * Math.cos(d.y * 3100) + 8 * Math.sin(d.z * 90000);
}

function makeReady(tree: BodyQuadtree, n: TileNode): void {
  let lo = Infinity;
  let hi = -Infinity;
  for (let j = 0; j <= 4; j++) {
    for (let i = 0; i <= 4; i++) {
      const h = heightAt(frameDir(n.frame, i / 4, j / 4));
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
    }
  }
  tree.applyBake(n, lo - 60, hi + 60);
  n.state = TILE_READY;
}

interface View {
  observer: LodObserverFixed;
  frustum: ViewFrustum;
}

const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / l, y: v.y / l, z: v.z / l };
};
const mix = (a: Vec3, sa: number, b: Vec3, sb: number): Vec3 => ({ x: a.x * sa + b.x * sb, y: a.y * sa + b.y * sb, z: a.z * sa + b.z * sb });
const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

/** A camera `altitude` metres over the ground at Ka Lae's latitude and longitude, heading and pitch in degrees, at the lens `fovDeg` of a 2560 x 1440 frame. */
function viewOf(altitude: number, headingDeg: number, pitchDeg: number, fovDeg: number): View {
  const rad = Math.PI / 180;
  const la = 18.91 * rad;
  const lo = -155.68 * rad;
  const dir = { x: Math.cos(la) * Math.cos(lo), y: Math.cos(la) * Math.sin(lo), z: Math.sin(la) };
  const east = unit({ x: -dir.y, y: dir.x, z: 0 });
  const north = cross(dir, east);
  const r = R + Math.max(0, heightAt(dir)) + altitude;
  const pos = { x: dir.x * r, y: dir.y * r, z: dir.z * r };
  const f = unit(mix(mix(east, Math.sin(headingDeg * rad), north, Math.cos(headingDeg * rad)), Math.cos(pitchDeg * rad), dir, Math.sin(pitchDeg * rad)));
  const right = unit(cross(f, dir));
  const up = cross(right, f);
  const tanY = Math.tan((fovDeg * rad) / 2);
  const tanX = (tanY * W) / H;
  const plane = (a: Vec3, t: number, sign: number): Vec3 => unit(mix(f, t, a, sign));
  return { observer: { pos, r, dir, bias: 0, vessel: false }, frustum: { eye: pos, planes: [plane(right, tanX, -1), plane(right, tanX, 1), plane(up, tanY, -1), plane(up, tanY, 1)] } };
}

/** The request's scenes: a chase camera low over the pad's coast looking out to sea, a ground camera 20 m up looking at a pad 10 km off, a climb's view 300 m up. */
const SCENES = [
  { name: 'eye height over the sea', altitude: 2, heading: 200, pitch: -1 },
  { name: 'a ground camera 20 m up', altitude: 20, heading: 45, pitch: 0 },
  { name: '300 m up, looking down 10 degrees', altitude: 300, heading: 200, pitch: -10 },
];

interface Fit {
  /** Each K the selection ran with, and the demand of its view once streamed in (tiles a counted pass used: drawn and their parents). */
  steps: { K: number; demand: number }[];
  K: number;
  scale: number;
  ratio: number;
}

/**
 * The feature's fit (feature.ts `selectBody` and `prepare`), step by step: the K of the selection (`selectionK`),
 * the selection run until its view has streamed in (every wanted tile arrives), its demand, the factor after it
 * (`fitLensScale`); until K stands. `rules` = 'old' runs the rules before the request: the factor's fixed floor
 * (LOD_SCALE_MIN) and K taken at once.
 */
function fly(tree: BodyQuadtree, view: (fov: number) => View, fov: number, rules: 'now' | 'old', start: { K: number; scale: number; ratio: number } | null = null): Fit {
  let K = start?.K ?? 0;
  let scale = start?.scale ?? 1;
  let ratio = start?.ratio ?? 0;
  let frame = 1_000_000 * (1 + tree.version);
  const steps: { K: number; demand: number }[] = [];
  const lensK = lodK(H, (fov * Math.PI) / 180, PX_PER_QUAD);
  const v = view(fov);
  for (let step = 0; step < 80; step++) {
    const target = rules === 'now' ? selectionK(lensK, scale, K, ratio, true) : Math.max(LOD_K_MIN, lensK * scale);
    if (target === K && step > 0) break;
    K = target;
    for (let pass = 0; pass < 80; pass++) {
      frame++;
      tree.select({ frameIndex: frame, time: frame, observers: [v.observer], K, window: morphWindow(K), cap: MAX_LEVEL + 1, maxLevel: MAX_LEVEL, frustum: v.frustum, occluderRadius: R - 100, fadeSeconds: 0, prefetch: 0 });
      const wanted = tree.wanted.splice(0);
      if (wanted.length === 0) break;
      for (const n of wanted) makeReady(tree, n);
    }
    let demand = 0;
    for (const n of tree.allNodes()) if (n.neededFrame === frame) demand++;
    steps.push({ K, demand });
    ratio = demand / POOL;
    scale = rules === 'now' ? fitLensScale(scale, K, lensK, ratio, 1 / 60) : Math.max(Math.min(1, LOD_K_MIN / lensK), fitLodScale(scale, Math.min(1, K / lensK), ratio, 1 / 60));
  }
  return { steps, K, scale, ratio };
}

function freshTree(): BodyQuadtree {
  const tree = new BodyQuadtree(R, -11000, 9000, 0);
  for (const root of tree.roots) makeReady(tree, root);
  return tree;
}

describe('the selection follows the lens: no pool over its size at any field of view (request terrain-render-15)', () => {
  for (const scene of SCENES) {
    it(`${scene.name}: settled at 55, 25, 16, 8 and 4 degrees inside the fit's band; the fixed floor of 0.4 left 8 and 4 degrees over the pool`, () => {
      const view = (fov: number): View => viewOf(scene.altitude, scene.heading, scene.pitch, fov);
      const rows: string[] = [];
      for (const fov of LENSES) {
        const now = fly(freshTree(), view, fov, 'now');
        const old = fly(freshTree(), view, fov, 'old');
        const settled = now.steps[now.steps.length - 1]!.demand;
        const settledOld = old.steps[old.steps.length - 1]!.demand;
        rows.push(`${fov} deg: K ${now.K.toFixed(2)} of ${lodK(H, (fov * Math.PI) / 180, PX_PER_QUAD).toFixed(2)}, ${settled} tiles (the fixed floor: K ${old.K.toFixed(2)}, ${settledOld})`);
        expect(settled, `${scene.name}, ${fov} degrees`).toBeLessThanOrEqual(POOL_HIGH * POOL);
        expect(now.K).toBeGreaterThanOrEqual(LOD_K_MIN);
      }
      console.log(`${scene.name}:\n  ${rows.join('\n  ')}`);
    });
  }

  it('the twin: under the rules before the request the view at eye height over the sea stays over the fit\'s band at 8 and 4 degrees (the floor of 0.4 binds)', () => {
    const view = (fov: number): View => viewOf(2, 200, -1, fov);
    for (const fov of [8, 4]) {
      const old = fly(freshTree(), view, fov, 'old');
      expect(old.scale).toBe(LOD_SCALE_MIN);
      expect(old.steps[old.steps.length - 1]!.demand).toBeGreaterThan(POOL_HIGH * POOL);
    }
  });

  it('a lens drawn in from 55 to 8 and to 4 degrees in one frame: the view refines in steps that each fit the pool; K taken at once asked for more than the pool', () => {
    const rows: string[] = [];
    for (const scene of SCENES) {
      const view = (fov: number): View => viewOf(scene.altitude, scene.heading, scene.pitch, fov);
      for (const fov of [8, 4]) {
        const tree = freshTree();
        const wide = fly(tree, view, 55, 'now');
        const now = fly(tree, view, fov, 'now', wide);
        const worst = Math.max(...now.steps.map((s) => s.demand));
        expect(worst, `${scene.name}, 55 -> ${fov} degrees`).toBeLessThanOrEqual(POOL);
        expect(now.steps[now.steps.length - 1]!.demand).toBeLessThanOrEqual(POOL_HIGH * POOL);
        // The twin: the same zoom with K taken at once, as before the request (the factor of the wide view kept).
        const twinTree = freshTree();
        const twinWide = fly(twinTree, view, 55, 'now');
        const twin = fly(twinTree, view, fov, 'old', { K: twinWide.K, scale: twinWide.scale, ratio: twinWide.ratio });
        rows.push(`${scene.name}, 55 -> ${fov}: K ${now.steps.map((s) => s.K.toFixed(1)).join(' ')}; worst ${worst} tiles (K at once: ${twin.steps[0]!.demand})`);
        if (scene.altitude < 100) expect(twin.steps[0]!.demand, `${scene.name}, 55 -> ${fov} degrees, K at once`).toBeGreaterThan(POOL);
      }
    }
    console.log(rows.join('\n'));
  });
});

// ------------------------------------------------------------------------------------------------------------
// The streamer on a device that validates its render passes, with workers that answer when the case says so.

vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
vi.stubGlobal('GPUBufferUsage', { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 });
vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
vi.stubGlobal('location', { href: 'http://page.test/labs/shell/index.html' });

class AnsweringWorker {
  static made: AnsweringWorker[] = [];
  readonly jobs: { id: number; key: { face: number; level: number; x: number; y: number } }[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  constructor() {
    AnsweringWorker.made.push(this);
  }
  postMessage(message: { type: string; id?: number; key?: { face: number; level: number; x: number; y: number } }): void {
    if (message.type === 'init') queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
    else if (message.type === 'tile') this.jobs.push({ id: message.id!, key: message.key! });
  }
  terminate(): void {}
}
vi.stubGlobal('Worker', AnsweringWorker);

interface FakeView {
  texture: string;
  layer: number;
  mip: number;
}

function validatingDevice() {
  const errors: string[] = [];
  let passes = 0;
  const device = {
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createBindGroup: () => ({}),
    createPipelineLayout: () => ({}),
    createBuffer: () => ({ destroy() {} }),
    createShaderModule: () => ({ getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createRenderPipeline: (d: { label: string }) => ({ label: d.label }),
    createRenderPipelineAsync: (d: { label: string }) => Promise.resolve({ label: d.label }),
    createTexture: (d: { label: string }) => ({
      label: d.label,
      destroy() {},
      createView: (v: { baseArrayLayer?: number; baseMipLevel?: number } = {}): FakeView => ({ texture: d.label, layer: v.baseArrayLayer ?? -1, mip: v.baseMipLevel ?? -1 }),
    }),
    createCommandEncoder: (d: { label?: string } = {}) => ({
      beginRenderPass: (p: { label: string; colorAttachments: { view: FakeView }[] }) => {
        passes++;
        // The browser's validation: two colour attachments of one pass may not be one subresource of one texture.
        const seen = new Set<string>();
        p.colorAttachments.forEach((a, i) => {
          const key = `${a.view.texture}/${a.view.layer}/${a.view.mip}`;
          if (seen.has(key)) errors.push(`The color attachment [TextureView of Texture "${a.view.texture}"] has read-write or write-write conflict with another attachment. While validating colorAttachments[${i}]. While encoding [CommandEncoder "${d.label ?? ''}"].BeginRenderPass(${p.label})`);
          seen.add(key);
        });
        return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
      },
      finish: () => ({}),
    }),
    queue: { writeBuffer() {}, writeTexture() {}, copyExternalImageToTexture() {}, submit() {} },
  } as unknown as GPUDevice;
  const reported: string[] = [];
  const lib = createShaderLibrary(device, (m) => reported.push(m));
  const ctx = { device, shaders: lib, tilesUrl: '/tiles', perf: { gpuPass: () => undefined } } as unknown as RenderContext;
  registerCore(ctx, { shaders: lib, reportError: (m: string) => reported.push(m), createTextureChecked: (desc: GPUTextureDescriptor) => device.createTexture(desc) } as unknown as CoreApi);
  return { ctx, errors, reported, passes: () => passes };
}

const NO_IMAGES: TileLayerManifest = { encoding: 'png', ext: 'png', globalMaxLevel: -1, coverage: {} } as unknown as TileLayerManifest;
const DEFS = { bodies: { earth: { id: 'earth' } }, rootBodyId: 'earth', sites: {}, resources: {}, parts: {}, vehicles: {}, scenarios: {}, sections: {} } as unknown as DefLibrary;

/** A streamer of `layers` tile layers over a real quadtree, its workers answering every job they hold when `answer` is called. */
async function streamerOf(layers: number) {
  AnsweringWorker.made = [];
  const gpu = validatingDevice();
  const streamer = new TileStreamer(gpu.ctx, DEFS, { workers: 8, tileLayers: layers, imageLayers: layers, nightLayers: layers, uploadTiles: 16, uploadMs: 1e6 }, { kind: 'fetch', baseUrl: '/tiles' });
  const tree = new BodyQuadtree(R, -11000, 9000, 0);
  const body: StreamBody = { id: 'earth', tileset: 'earth', tree, albedoLayer: NO_IMAGES, nightLayer: undefined };
  streamer.addBody(body);
  streamer.start(['earth']);
  for (let i = 0; i < 40; i++) await Promise.resolve();
  const answer = (order: (keys: string[]) => string[] = (k) => k): void => {
    const held = AnsweringWorker.made.flatMap((w) => w.jobs.splice(0).map((j) => ({ w, j })));
    const byKey = new Map(held.map((h) => [`${h.j.key.face}/${h.j.key.level}/${h.j.key.x}/${h.j.key.y}`, h]));
    for (const key of order([...byKey.keys()])) {
      const { w, j } = byKey.get(key)!;
      const result: TileResult = { type: 'tile', id: j.id, heights: new Float32Array(65 * 65), hMin: 0, hMax: 1, normal: new Uint8Array(256 * 256 * 4), slopeScale: 1, complete: true, albedo: null, aux: null, night: null, nightDark: true, bakeMs: 1, imageMs: 0 };
      w.onmessage!({ data: result });
    }
  };
  /** A counted selection pass wants these tiles (or uses them, when resident) in this frame. */
  const use = (frame: number, nodes: TileNode[]): void => {
    for (const n of nodes) {
      n.lastTouched = frame;
      n.neededFrame = frame;
      if (n.state !== TILE_READY) {
        n.wantedFrame = frame;
        n.priority = 1;
        tree.wanted.push(n);
      }
    }
  };
  return { gpu, streamer, tree, body, answer, use };
}

describe('a full pool refuses, it never fails the page (request terrain-render-15)', () => {
  it('a tile of a level loaded ahead and a tile a view needs arrive in one pass with one free layer: the view takes it, nothing is written twice; on the rules before, the tile loaded ahead took the layer and was given up again in the same pass - two attachments of one mip pass', async () => {
    const s = await streamerOf(8);
    const roots = s.tree.roots;
    const kids = s.tree.childrenOf(roots[0]!);
    // (Frames from 1000 on: a page some seconds old, where a tile no view has used is not among the last ones used.)
    const F = 1000;
    // Frames F+1, F+2: the view holds seven tiles (the six roots and a child of the first), one layer is free.
    s.use(F + 1, [...roots, kids[0]!]);
    s.streamer.update(F + 1);
    s.answer();
    s.use(F + 2, [...roots, kids[0]!]);
    s.streamer.update(F + 2);
    expect(s.streamer.stats().ready).toBe(7);
    expect(s.streamer.stats().freeTileLayers).toBe(1);
    // Frame F+3: a tile of a level loaded ahead (pinned while it loads, as setResidentLevels asks for it) and a tile
    // the view needs are asked for; they arrive in that order.
    const ahead = kids[1]!;
    const needed = kids[2]!;
    ahead.pinned = true;
    ahead.preload = true;
    ahead.wantedFrame = F + 3;
    ahead.priority = -4;
    s.tree.wanted.push(ahead);
    s.use(F + 3, [...roots, kids[0]!, needed]);
    s.streamer.update(F + 3);
    s.answer((keys) => keys.sort((a, b) => (a.endsWith('/1/1/0') ? -1 : b.endsWith('/1/1/0') ? 1 : 0)));
    s.use(F + 4, [...roots, kids[0]!, needed]);
    s.streamer.update(F + 4);
    expect(s.gpu.errors, 'validation errors of the frame\'s upload').toEqual([]);
    expect(needed.state).toBe(TILE_READY);
    expect(ahead.state).not.toBe(TILE_READY);
    expect(s.gpu.reported).toEqual([]);
    s.streamer.dispose();
  });

  it('a pool a view has filled before the always-resident level is asked for: every always-resident tile still finds a layer, the view is refused what is left, nothing is reported however long it waits', async () => {
    const s = await streamerOf(10);
    // A view of eight tiles (children of two roots, which a real view would stand on: the case is the pools') fills
    // eight of the ten layers; then the always-resident level 0, six tiles, is asked for.
    const view = [...s.tree.childrenOf(s.tree.roots[0]!), ...s.tree.childrenOf(s.tree.roots[1]!)];
    for (let frame = 1001; frame <= 1003; frame++) {
      s.use(frame, view);
      s.streamer.update(frame);
      s.answer();
    }
    expect(view.filter((n) => n.state === TILE_READY).length).toBe(8);
    s.streamer.setResidentLevels(s.body, 0, 0);
    for (let frame = 1004; frame <= 1400; frame++) {
      s.use(frame, view);
      s.streamer.update(frame);
      s.answer();
    }
    const st = s.streamer.stats();
    expect(s.tree.roots.every((r) => r.state === TILE_READY), 'every always-resident tile resident').toBe(true);
    // Ten layers: six for the always-resident tiles, four of the view's eight; the view is refused the other four
    // (given up after their wait, and asked for again later), its parents standing in.
    expect(view.filter((n) => n.state === TILE_READY).length).toBe(4);
    expect(st.freeTileLayers).toBe(0);
    expect(st.droppedTotal).toBeGreaterThan(0);
    expect(s.gpu.reported, 'nothing reported: no failed page').toEqual([]);
    expect(s.gpu.errors).toEqual([]);
    s.streamer.dispose();
  });

  it('pools smaller than the always-resident levels are said at once, before any view, whatever the lens', async () => {
    const s = await streamerOf(20);
    s.streamer.setResidentLevels(s.body, 1, 1);
    expect(s.gpu.reported).toEqual(['terrain: the always-resident levels need 30 tile and 0 image layers; the pools hold 20 and 20 (pools too small)']);
    s.streamer.dispose();
  });
});

describe('tiles that cannot be read for a while', () => {
  /** A still camera 300 m up; the reads fail for `outage` frames soon after the view began to stream, then the longest pause that can follow goes by. */
  const seenAfter = async (outage: number): Promise<{ finest: number; settled: boolean; ready: number; asked: number; reported: string[] }> => {
    const s = await streamerOf(1280);
    const v = viewOf(300, 200, -10, 55);
    const K = lodK(H, (55 * Math.PI) / 180, PX_PER_QUAD);
    s.streamer.setResidentLevels(s.body, 1, 1);
    let f = 1000;
    let asked = 0;
    const frame = (): void => {
      f++;
      s.tree.select({ frameIndex: f, time: f / 60, observers: [v.observer], K, window: morphWindow(K), cap: MAX_LEVEL + 1, maxLevel: MAX_LEVEL, frustum: v.frustum, occluderRadius: R - 100, prefetch: 0, fadeSeconds: 0.2 });
      s.streamer.update(f);
    };
    frame();
    for (let n = 0; n < outage; n++) {
      for (const w of AnsweringWorker.made)
        for (const j of w.jobs.splice(0)) {
          asked++;
          w.onmessage!({ data: { type: 'error', id: j.id, message: 'failed on every mirror' } });
        }
      frame();
    }
    for (let n = 0; n < 60 * 10 + 8 * outage; n++) {
      frame();
      s.answer();
    }
    const out = { finest: Math.max(...s.tree.items.map((i) => i.node.level)), settled: s.tree.settledAt(v.observer.dir, f), ready: s.streamer.stats().ready, asked, reported: s.gpu.reported };
    s.streamer.dispose();
    return out;
  };

  it('the ground is as fine afterwards as if nothing had happened, and nobody was asked in every frame', async () => {
    const calm = await seenAfter(0);
    for (const outage of [1, 60, 1200]) {
      const o = await seenAfter(outage);
      expect(o, `${outage} frames`).toMatchObject({ finest: calm.finest, settled: true, ready: calm.ready });
      expect(o.asked).toBeLessThan(400);
    }
  });

  it('a tile that came in is asked for again as soon in the next outage as in the first, and that one is reported too', async () => {
    const s = await streamerOf(8);
    const [a, b, c] = s.tree.childrenOf(s.tree.roots[0]!);
    let f = 1000;
    /** Three minutes of a view of these tiles; the frames in which a read failed. */
    const view = (tiles: TileNode[], away: boolean): number[] => {
      const failed: number[] = [];
      for (const end = f + 60 * 180; f < end; ) {
        s.use(++f, [...s.tree.roots, ...tiles]);
        s.streamer.update(f);
        if (!away) s.answer();
        else for (const w of AnsweringWorker.made) for (const j of w.jobs.splice(0)) w.onmessage!({ data: { type: 'error', id: j.id, message: 'failed on every mirror' } }), failed.push(f);
      }
      return failed;
    };
    // (The pool holds the roots and two more: `a` gives way to the other two and has to be read again.)
    view([b!, c!], false);
    const first = view([a!, b!], true);
    view([a!, b!], false);
    expect(a!.state).toBe(TILE_READY);
    view([b!, c!], false);
    expect(a!.state).not.toBe(TILE_READY);
    const second = view([a!, b!], true);
    expect(second[1]! - second[0]!).toBe(first[1]! - first[0]!);
    expect(s.gpu.reported).toHaveLength(2);
    s.streamer.dispose();
  });
});

describe('a layer written in a pass is not given up in that pass', () => {
  it('evictable: a READY tile that nothing needs may go, but not in the frame its upload pass wrote it', () => {
    const tree = new BodyQuadtree(R, -11000, 9000, 0);
    const n = tree.childrenOf(tree.roots[0]!)[0]!;
    n.state = TILE_READY;
    n.readyFrame = 500;
    expect(evictable(n, 500, true)).toBe(false);
    expect(evictable(n, 501, true)).toBe(true);
  });
});
