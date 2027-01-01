/**
 * The streamer reads nothing until it is told to (the terrain's start is made
 * beside the boot pack's download and waits for the page's reader in front of its first read): `new TileStreamer`
 * makes what needs no data - the pools, the mip pipelines (asked for with the asynchronous call) and the workers,
 * whose script loads from then on - and posts nothing to a worker; `start(bodyIds)` posts each worker its one
 * init message, which is what makes a worker's height authority read. On a device and workers that record.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderContext } from '@/core/contracts/render';
import { dirToTile } from '@/core/geo/cubeSphere';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { createShaderLibrary } from '@/render/core/shaders/library';
import { morphWindow } from '@/render/terrain/lod';
import { BodyQuadtree } from '@/render/terrain/quadtree';
import { TileStreamer, type StreamBody } from '@/render/terrain/streamer';
import type { TileJob, TileResult, WorkerInit } from '@/render/terrain/workerProtocol';

vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
vi.stubGlobal('GPUBufferUsage', { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 });
vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
vi.stubGlobal('location', { href: 'http://page.test/labs/shell/index.html' });

/** A worker that records what it is posted and when it is terminated. */
class RecordingWorker {
  static made: RecordingWorker[] = [];
  readonly posted: unknown[] = [];
  terminated = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  constructor(
    readonly url: URL,
    readonly options: { type?: string; name?: string },
  ) {
    RecordingWorker.made.push(this);
  }
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
}
vi.stubGlobal('Worker', RecordingWorker);

function setUp() {
  RecordingWorker.made = [];
  const calls: { kind: string; label: string }[] = [];
  const device = {
    createSampler: () => ({}),
    createBindGroupLayout: (d: { label?: string }) => ({ label: d.label ?? '' }),
    createBindGroup: (d: object) => d,
    createPipelineLayout: (d: object) => d,
    createBuffer: (d: { label?: string }) => ({ label: d.label ?? '', destroy() {} }),
    createShaderModule: (d: { label: string; code: string }) => {
      calls.push({ kind: 'ShaderModule', label: d.label });
      return { label: d.label, code: d.code, getCompilationInfo: () => Promise.resolve({ messages: [] }) };
    },
    createRenderPipeline: (d: { label: string }) => {
      calls.push({ kind: 'RenderPipeline', label: d.label });
      return { label: d.label };
    },
    // Never answered in these cases: the mip pipelines stay on their way.
    createRenderPipelineAsync: (d: { label: string }) => {
      calls.push({ kind: 'RenderPipelineAsync', label: d.label });
      return new Promise(() => undefined);
    },
    createTexture: (d: { label: string }) => {
      calls.push({ kind: 'Texture', label: d.label });
      return { label: d.label, destroy() {}, createView: () => ({}) };
    },
    queue: { writeBuffer() {} },
  } as unknown as GPUDevice;
  const errors: string[] = [];
  const lib = createShaderLibrary(device, (m) => errors.push(m));
  const ctx = { device, shaders: lib, tilesUrl: '/tiles', perf: { gpuPass: () => undefined } } as unknown as RenderContext;
  registerCore(ctx, { shaders: lib, reportError: (m: string) => errors.push(m), createTextureChecked: (d: GPUTextureDescriptor) => device.createTexture(d) } as unknown as CoreApi);
  const defs = { bodies: { earth: { id: 'earth' }, moon: { id: 'moon' } }, rootBodyId: 'earth', sites: { ksc: { id: 'ksc' } }, resources: {}, parts: { tank: {} }, vehicles: {}, scenarios: {}, sections: {} } as unknown as DefLibrary;
  return { ctx, defs, calls, errors };
}

describe('TileStreamer: what needs no data is made by the constructor; the workers read from `start` on', () => {
  afterEach(() => {
    RecordingWorker.made = [];
  });

  it('the constructor makes the pools, asks for the four mip pipelines and makes the workers, and posts nothing to a worker', () => {
    const { ctx, defs, calls, errors } = setUp();
    const streamer = new TileStreamer(ctx, defs, { workers: 3, tileLayers: 16, imageLayers: 16, nightLayers: 16 }, { kind: 'fetch', baseUrl: '/tiles' });
    const pools = calls.filter((c) => c.kind === 'Texture' && !c.label.includes('scratch')).map((c) => c.label);
    expect(pools).toEqual(['terrain.heights', 'terrain.normals', 'terrain.albedo', 'terrain.aux', 'terrain.night']);
    expect(
      calls
        .filter((c) => c.kind === 'RenderPipelineAsync')
        .map((c) => c.label)
        .sort(),
    ).toEqual(['terrain.mipgen.r8unorm', 'terrain.mipgen.rg8unorm', 'terrain.mipgen.rgba8unorm', 'terrain.mipgen.rgba8unorm-srgb']);
    expect(calls.filter((c) => c.kind === 'RenderPipeline')).toEqual([]);
    expect(RecordingWorker.made.map((w) => w.options.name)).toEqual(['terrain-tiles-0', 'terrain-tiles-1', 'terrain-tiles-2']);
    expect(RecordingWorker.made.every((w) => w.options.type === 'module')).toBe(true);
    // Nothing is read yet: no worker has been told what to read, and none is ready for a job.
    expect(RecordingWorker.made.map((w) => w.posted.length)).toEqual([0, 0, 0]);
    expect(streamer.workersReady).toBe(false);
    expect(errors).toEqual([]);
    streamer.dispose();
    expect(RecordingWorker.made.every((w) => w.terminated)).toBe(true);
  });

  it('start posts every worker its one init: the bodies it was given, the source with its address made absolute, the body and site definitions only', () => {
    const { ctx, defs } = setUp();
    const streamer = new TileStreamer(ctx, defs, { workers: 2, tileLayers: 16, imageLayers: 16, nightLayers: 16, workerCacheBytes: 12345 }, { kind: 'fetch', baseUrl: '/tiles' });
    streamer.start(['earth', 'moon']);
    for (const w of RecordingWorker.made) {
      expect(w.posted).toHaveLength(1);
      const init = w.posted[0] as WorkerInit;
      expect(init.type).toBe('init');
      expect(init.bodies).toEqual(['earth', 'moon']);
      expect(init.source).toEqual({ kind: 'fetch', baseUrl: 'http://page.test/tiles' });
      expect(init.cacheBytes).toBe(12345);
      expect(Object.keys(init.defs.bodies)).toEqual(['earth', 'moon']);
      expect(Object.keys(init.defs.sites)).toEqual(['ksc']);
      expect(init.defs.parts).toEqual({});
    }
    // A worker is ready when it has answered, not when it was told.
    expect(streamer.workersReady).toBe(false);
    for (const w of RecordingWorker.made) w.onmessage!({ data: { type: 'ready' } });
    expect(streamer.workersReady).toBe(true);
    streamer.dispose();
  });

  it('the workers are told once: a second start is an error and posts nothing', () => {
    const { ctx, defs } = setUp();
    const streamer = new TileStreamer(ctx, defs, { workers: 2, tileLayers: 16, imageLayers: 16, nightLayers: 16 }, { kind: 'fetch', baseUrl: '/tiles' });
    streamer.start(['earth']);
    expect(() => streamer.start(['moon'])).toThrow(/already told/);
    expect(RecordingWorker.made.map((w) => w.posted.length)).toEqual([1, 1]);
    streamer.dispose();
  });
});

describe('TileStreamer: the order of what is streamed', () => {
  it('what a view wants leaves before the coarse tiles nobody looks at, and no worker waits idle for one answer', () => {
    const { ctx, defs, errors } = setUp();
    const streamer = new TileStreamer(ctx, defs, { workers: 2, tileLayers: 256, imageLayers: 256, nightLayers: 16 }, { kind: 'fetch', baseUrl: '/tiles' });
    const noImages = { format: 'webp', globalMaxLevel: -1, coverage: {} } as unknown as StreamBody['albedoLayer'];
    const body = (id: string): StreamBody => ({ id, tileset: id, tree: new BodyQuadtree(1e6, -1e3, 1e3), albedoLayer: noImages, nightLayer: undefined });
    const [far, seen] = [body('far'), body('seen')];
    streamer.start(['far', 'seen']);
    for (const b of [far, seen]) streamer.addBody(b);
    for (const w of RecordingWorker.made) w.onmessage!({ data: { type: 'ready' } });
    streamer.setResidentLevels(far, 2, 2);
    streamer.setResidentLevels(seen, 2, 3);
    // The view of frame 1: a tile of the planet at hand on each level down to 5.
    const view = [1, 2, 3, 4, 5].map((level) => seen.tree.ensureNode({ face: 2, level, x: 0, y: 0 }));
    const sent: string[] = [];
    let frame = 1;
    const answerAll = (): void => {
      for (const w of RecordingWorker.made) {
        const jobs = (w.posted.splice(0) as (TileJob | WorkerInit)[]).filter((m): m is TileJob => m.type === 'tile');
        for (const j of jobs) sent.push(`${j.bodyId}/${j.key.level}/${j.key.face}/${j.key.x}/${j.key.y}`);
        for (const j of jobs) w.onmessage!({ data: { type: 'tile', id: j.id, complete: true, bakeMs: 1, imageMs: 1, albedo: null, night: null } as unknown as TileResult });
      }
    };
    for (; frame < 100; frame++) {
      for (const [i, n] of view.entries()) {
        n.wantedFrame = n.neededFrame = n.lastTouched = frame;
        n.priority = 10 - i;
        seen.tree.wanted.push(n);
      }
      streamer.update(frame);
      if (frame === 1) for (const w of RecordingWorker.made) expect(w.posted.filter((m) => (m as TileJob).type === 'tile').length).toBeGreaterThan(1);
      answerAll();
    }
    const roots = 12;
    expect(sent.slice(roots, roots + view.length)).toEqual(view.map((n) => `seen/${n.key.level}/2/0/0`));
    // Nothing is left out for it: every always-resident tile and the level loaded ahead follow.
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent.length).toBe(2 * (6 + 24 + 96) + 384 + 2);
    expect(errors).toEqual([]);
    streamer.dispose();
  });

  it('of a view that is asked for whole, the ground by a craft is read before the rest', () => {
    const R = 1e6;
    const camera = { pos: { x: 2 * R, y: 0, z: 0 }, r: 2 * R, dir: { x: 1, y: 0, z: 0 }, bias: 0, vessel: false, cap: 99 };
    const craft = { ...camera, pos: { x: R + 10, y: 0, z: 0 }, r: R + 10, vessel: true };
    const noImages = { format: 'webp', globalMaxLevel: -1, coverage: {} } as unknown as StreamBody['albedoLayer'];
    const readFirst = (eager: boolean): { asked: number; first: number[] } => {
      const { ctx, defs } = setUp();
      const streamer = new TileStreamer(ctx, defs, { workers: 2, tileLayers: 64, imageLayers: 64, nightLayers: 16 }, { kind: 'fetch', baseUrl: '/tiles' });
      const body: StreamBody = { id: 'seen', tileset: 'seen', tree: new BodyQuadtree(R, -1e3, 1e3), albedoLayer: noImages, nightLayer: undefined };
      streamer.start(['seen']);
      streamer.addBody(body);
      for (const w of RecordingWorker.made) w.onmessage!({ data: { type: 'ready' } });
      body.tree.select({ frameIndex: 1, time: 0, observers: [camera, craft], K: 100, window: morphWindow(100), cap: 99, maxLevel: 6, frustum: null, occluderRadius: 0, fadeSeconds: 0, prefetch: 0, relief: { level: 3, range: 16 * R }, eager });
      streamer.update(1);
      const jobs = RecordingWorker.made.flatMap((w) => w.posted as (TileJob | WorkerInit)[]).filter((m): m is TileJob => m.type === 'tile');
      streamer.dispose();
      return { asked: jobs.length, first: jobs.filter((j) => j.first).map((j) => j.key.face) };
    };
    expect(readFirst(true)).toEqual({ asked: 6, first: [dirToTile(craft.dir, 0).key.face] });
    expect(readFirst(false)).toEqual({ asked: 6, first: [] });
  });

  it('of a view somebody waits for at a place, the ground over that place is read before the rest', () => {
    const R = 1e6;
    const camera = { pos: { x: 2 * R, y: 0, z: 0 }, r: 2 * R, dir: { x: 1, y: 0, z: 0 }, bias: 0, vessel: false, cap: 99 };
    const place = { x: -0.8, y: 0.6, z: 0 };
    const noImages = { format: 'webp', globalMaxLevel: -1, coverage: {} } as unknown as StreamBody['albedoLayer'];
    const readFirst = (asked: boolean): number[] => {
      const { ctx, defs } = setUp();
      const streamer = new TileStreamer(ctx, defs, { workers: 2, tileLayers: 64, imageLayers: 64, nightLayers: 16 }, { kind: 'fetch', baseUrl: '/tiles' });
      const body: StreamBody = { id: 'seen', tileset: 'seen', tree: new BodyQuadtree(R, -1e3, 1e3), albedoLayer: noImages, nightLayer: undefined };
      streamer.start(['seen']);
      streamer.addBody(body);
      for (const w of RecordingWorker.made) w.onmessage!({ data: { type: 'ready' } });
      for (const frame of [1, 2]) {
        body.tree.wanted.length = 0;
        body.tree.select({ frameIndex: frame, time: frame / 60, observers: [camera], K: 100, window: morphWindow(100), cap: 99, maxLevel: 6, frustum: null, occluderRadius: 0, fadeSeconds: 0, prefetch: 0, relief: { level: 3, range: 16 * R } });
        if (asked) expect(body.tree.settledAt(place, frame)).toBe(false);
      }
      streamer.update(2);
      const jobs = RecordingWorker.made.flatMap((w) => w.posted as (TileJob | WorkerInit)[]).filter((m): m is TileJob => m.type === 'tile');
      streamer.dispose();
      return jobs.filter((j) => j.first).map((j) => j.key.face);
    };
    expect(readFirst(true)).toEqual([dirToTile(place, 0).key.face]);
    expect(readFirst(false)).toEqual([]);
  });
});
