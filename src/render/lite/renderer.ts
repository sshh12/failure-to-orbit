/**
 * The lite renderer: the second implementation of the Renderer interface over the same snapshots, for devices the full one asks
 * too much of. One lit pass with four samples a pixel, one shadow map, no compute, nothing that reads depth: thirteen pipelines
 * in WebGPU's compatibility mode, a megapixel, and a memory budget (memory.ts). It knows meshes, places, ground and air; what a
 * craft or a site is made of comes from features added to it, through the interface they were written against.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext, LodObserver, PerfSnapshot, QualityProfile, RenderContext, Renderer, RenderFeature, ShadowCascadeView } from '@/core/contracts/render';
import { UI_SCRIM_BYTES } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TileSource, TileSourceSpec } from '@/core/contracts/terrain';
import type { GpuHandle } from '@/core/gpu/device';
import { mat4, v3, type Vec3 } from '@/core/math';
import { registerCore, type CoreApi } from '../core/coreApi';
import { blackbodyRadiance } from '../core/mesh/blackbody';
import { Perf } from '../core/perf';
import { levelShare, type MemoryOwner } from '@/core/memory';
import { AIR_HEIGHT, AIR_WIDTH, NOISE_SIZE, noiseLevels, type Air } from './air';
import { Backdrop, TILED_PIXELS } from './backdrop';
import { FRAME_FLOATS, LiteFrames, SHADOW_SIZE } from './frame';
import { LiteGround, type GroundStats } from './ground';
import { GroundRocks } from './ground/rocks';
import { LITE_MEMORY_BUDGET, LiteMemory } from './memory';
import { LiteMeshes } from './meshes';
import { createLayouts, DEPTH, FIRST_PIPELINES, FLAME_BYTES, LITE_PIPELINES, LitePipelines, SAMPLES, sceneFormat, SPRITE_BYTES, type LiteLayouts } from './pipelines';
import { LiteRooms } from './rooms';
import type { LitePipelineName } from './shaders';
import { MaterialMaps, MipMaker } from './textures';

/** Pixels the scene is drawn at, and of the canvas it is scaled up to. */
export const SCENE_PIXELS = 1.0e6;
/** The ground's layers and the frame's targets are of one size: with less than this there is no room for a craft in its coarsest form, bytes. */
const LEAST_MEMORY = 144 * 1024 * 1024;
const CANVAS_PIXELS = 2.2e6;
const BLOOM_LEVELS = 4;
/** Triangles of a frame where nothing else is asked for, shadows included, but for a few thousand of what changes between two frames: a phone draws 0.4 million. */
const FRAME_TRIANGLES = 385_000;
/** Flames of one frame, and its puffs, glows and lamps. */
const MAX_PLUMES = 96;
const MAX_SPRITES = 1024;
/** Lit pictures on flat faces in one frame. */
const MAX_SCREENS = 6;
/** Side of the picture every new pipeline is drawn into once before a frame uses it, px. */
const WARM_SIZE = 32;

export interface LiteOptions {
  onError(message: string): void;
  /** Where the tiles come from, how a source is made of it, and when it may be read. */
  tileSource: TileSourceSpec;
  makeSource(spec: TileSourceSpec): TileSource;
  readerReady?: Promise<void>;
  tileWorkers?: number;
  scenePixels?: number;
  /** Triangles of a frame, and the side of the shadow map, texels. */
  triangles?: number;
  shadowSize?: number;
  /** What the page may hold: the renderer takes its share of it, and draws fewer pixels on a page that starts lower. */
  memory?: MemoryOwner;
}

/** What effects hand over in `prepare` (`LiteRenderer.effects`): rows of the `plume` and `sprites` pipelines (shaders.ts). */
export interface LiteEffects {
  plume(row: ArrayLike<number>): void;
  sprite(row: ArrayLike<number>): void;
  /** A picture on a face: a row of `screen`, and the texture on it. */
  screen(row: ArrayLike<number>, picture: GPUTextureView): void;
}

export interface LiteExposure {
  ev100: number;
  targetEv100: number;
  exposure: number;
  /** The value it is held at; null: metered. */
  override: number | null;
}

/** Shared pictures by name: what a page publishes for a feature to show (the navball), and the panels' rectangles. */
export interface LiteResources {
  publish(key: string, value: unknown): void;
  get(key: string): unknown;
  version(key: string): number;
  reset(key: string): void;
}

interface Targets {
  width: number;
  height: number;
  color: GPUTextureView;
  depth: GPUTextureView;
  scene: GPUTextureView;
  sceneTexture: GPUTexture | null;
  bloom: GPUTextureView[];
  sceneGroup: GPUBindGroup;
  bloomGroups: GPUBindGroup[];
}

export interface LiteRenderer extends Renderer {
  readonly core: CoreApi;
  readonly resources: LiteResources;
  readonly canvas: HTMLCanvasElement;
  readonly meshes: LiteMeshes;
  /** The rooms of the frame, known once the craft of it are prepared. */
  readonly rooms: LiteRooms;
  readonly effects: LiteEffects;
  readonly memory: LiteMemory;
  readonly pipelines: LitePipelines;
  readonly frameContext: FrameContext | null;
  readonly groundStats: GroundStats;
  /** How far to lift a foot or a wheel on natural ground, so that it stands on what is drawn (LiteGround). */
  liftAt(bodyId: string, dir: Vec3, height: number): number;
  /** Every pipeline exists and has been drawn once; with a `first` picture named: those of one (this renderer knows its own). */
  warm(options?: { first?: unknown }): Promise<void>;
  exposureInfo(): LiteExposure;
  resetPerf(): void;
  passStats(): ReturnType<Perf['passStats']>;
  featureOrder(): string[];
  setDeterministic(on: boolean): void;
  setExposureOverride(ev100: number | null): void;
  /** What the next frames are drawn with: pixels of the scene, and the lamps that light it. */
  setLoad(load: { scenePixels: number; lamps: number }): void;
  /** Ground tiles: the view has those it wants, those under a direction, the level of the finest there; stars and cloud maps: loaded. */
  groundIdle(): boolean;
  groundReadyAt(bodyId: string, dir: Vec3): boolean;
  groundLevelAt(bodyId: string, dir: Vec3): number | null;
  skyIdle(): boolean;
  busy(): string[];
  dispose(): void;
}

export async function createLiteRenderer(canvas: HTMLCanvasElement, gpu: GpuHandle, defs: DefLibrary, options: LiteOptions): Promise<LiteRenderer> {
  const { device } = gpu;
  const report = options.onError;
  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('lite renderer: this canvas gives no WebGPU context');
  const configure = (): void => context.configure({ device, format: gpu.canvasFormat, alphaMode: 'opaque' });
  configure();
  const owner = options.memory;
  const held = owner?.claim('other', 0, { gpu: true, keep: 'must' });
  const memory = new LiteMemory(device, report, Math.min(LITE_MEMORY_BUDGET, Math.max(LEAST_MEMORY, owner?.limits.gpu ?? Infinity)), (change) => void held?.grow(change));
  const safety = levelShare(owner?.level ?? 0);
  let scenePixels = (options.scenePixels ?? SCENE_PIXELS) * safety;
  const trianglesMost = options.triangles ?? FRAME_TRIANGLES;
  const shadowSize = options.shadowSize ?? SHADOW_SIZE;
  const layouts: LiteLayouts = createLayouts(device);
  const pipelines = new LitePipelines(device, layouts, gpu.canvasFormat);
  const { format } = sceneFormat(device);
  const perf = new Perf(device, device.features.has('timestamp-query'));

  // --------------------------------------------------------------------------------- what every frame has
  const linear: GPUSamplerDescriptor = { magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' };
  const repeat = device.createSampler({ ...linear, addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 4 });
  const clamp = device.createSampler({ ...linear, maxAnisotropy: 4 });
  const compare = device.createSampler({ magFilter: 'linear', minFilter: 'linear', compare: 'less-equal' });
  const SAMPLED = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const TARGET = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT;
  const uniforms = memory.buffer('frame', FRAME_FLOATS * 4, GPUBufferUsage.UNIFORM);
  const transmittance = memory.texture('air', { size: [AIR_WIDTH, AIR_HEIGHT], format: 'rgba16float', usage: SAMPLED });
  const sky = memory.texture('sky', { size: [128, 64], format: 'rgba16float', usage: TARGET }).createView();
  const shadow = memory.texture('shadow', { size: [shadowSize, shadowSize], format: DEPTH, usage: TARGET }).createView();
  const noShadow = memory.texture('noShadow', { size: [1, 1], format: DEPTH, usage: TARGET }).createView();
  const noise = memory.texture('noise', { size: [NOISE_SIZE, NOISE_SIZE], format: 'r8unorm', mipLevelCount: Math.log2(NOISE_SIZE) + 1, usage: SAMPLED });
  noiseLevels().forEach((level, i) => {
    const w = NOISE_SIZE >> i;
    const padded = new Uint8Array(256 * w);
    for (let y = 0; y < w; y++) padded.set(level.subarray(y * w, (y + 1) * w), y * 256);
    device.queue.writeTexture({ texture: noise, mipLevel: i }, padded, { bytesPerRow: 256 }, [w, w]);
  });
  const solid = (name: string, value: number): GPUTextureView => {
    const t = memory.texture(name, { size: [1, 1], format: 'rgba8unorm', usage: SAMPLED });
    device.queue.writeTexture({ texture: t }, new Uint8Array(4).fill(value), { bytesPerRow: 4 }, [1, 1]);
    return t.createView();
  };
  const white = solid('white', 255);
  const black = solid('black', 0);
  const frameGroup = (skyView: GPUTextureView, shadowView: GPUTextureView, cover: GPUTextureView): GPUBindGroup =>
    device.createBindGroup({
      label: 'lite.frame',
      layout: layouts.frame,
      entries: [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: repeat },
        { binding: 2, resource: clamp },
        { binding: 3, resource: transmittance.createView() },
        { binding: 4, resource: skyView },
        { binding: 5, resource: noise.createView() },
        { binding: 6, resource: cover },
        { binding: 7, resource: shadowView },
        { binding: 8, resource: compare },
      ],
    });
  // The passes that draw the sky's table and the shadow map cannot have them bound.
  const before = frameGroup(black, noShadow, black);
  let lit = frameGroup(sky, shadow, black);
  let litCover: GPUTextureView | null = null;

  const mips = new MipMaker(device, layouts.mip, clamp, () => (warmed.has('mip') ? pipelines.made.mip : undefined));
  const maps = new MaterialMaps(memory, mips, '/assets', report);
  const radiance = (kelvin: number): number => blackbodyRadiance(kelvin).luminance;
  const meshes = new LiteMeshes(memory, maps, radiance, report);
  const rooms = new LiteRooms(memory);
  const meshGroup = device.createBindGroup({
    label: 'lite.mesh',
    layout: layouts.mesh,
    entries: [{ binding: 0, resource: { buffer: meshes.materials } }, { binding: 1, resource: maps.colour.createView({ dimension: '2d-array' }) }, { binding: 2, resource: maps.relief.createView({ dimension: '2d-array' }) }, { binding: 3, resource: { buffer: rooms.buffer } }],
  });
  const ground = new LiteGround(memory, mips, defs, options.tileSource, options.makeSource, options.readerReady ?? Promise.resolve(), options.tileWorkers ?? 2, report);
  const rocks = new GroundRocks(meshes);
  const array = (t: GPUTexture): GPUTextureView => t.createView({ dimension: '2d-array' });
  const groundGroup = device.createBindGroup({ label: 'lite.ground', layout: layouts.ground, entries: [...[ground.albedo, ground.relief, ground.water, ground.night].map((t, binding) => ({ binding, resource: array(t) })), { binding: 4, resource: ground.paint.createView() }, { binding: 5, resource: ground.vertices.createView() }] });
  const backdrop = new Backdrop(memory, defs, () => ground.files(), '/sky', layouts.pair, white, report);
  backdrop.loadStars();
  const frames = new LiteFrames(defs, before, shadowSize);

  const plumeRows = new Float32Array((MAX_PLUMES * FLAME_BYTES) / 4);
  const spriteRows = new Float32Array(((MAX_SPRITES + MAX_SCREENS) * SPRITE_BYTES) / 4);
  const plumeBuffer = memory.buffer('plumes', plumeRows.byteLength, GPUBufferUsage.VERTEX);
  const spriteBuffer = memory.buffer('sprites', spriteRows.byteLength, GPUBufferUsage.VERTEX);
  let plumes = 0;
  let sprites = 0;
  let screens: GPUBindGroup[] = [];
  const pictureGroups = new WeakMap<GPUTextureView, GPUBindGroup>();
  const pictureGroup = (view: GPUTextureView): GPUBindGroup => {
    let group = pictureGroups.get(view);
    if (!group) {
      group = device.createBindGroup({ label: 'lite.picture', layout: layouts.one, entries: [{ binding: 0, resource: view }] });
      pictureGroups.set(view, group);
    }
    return group;
  };
  const effects: LiteEffects = {
    plume(row) {
      if (plumes < MAX_PLUMES) plumeRows.set(row, (plumes++ * FLAME_BYTES) / 4);
    },
    sprite(row) {
      if (sprites < MAX_SPRITES) spriteRows.set(row, (sprites++ * SPRITE_BYTES) / 4);
    },
    screen(row, picture) {
      if (screens.length >= MAX_SCREENS) return;
      // The pictures' rows lie behind the puffs': one buffer.
      spriteRows.set(row, ((MAX_SPRITES + screens.length) * SPRITE_BYTES) / 4);
      screens.push(pictureGroup(picture));
    },
  };

  // ---------------------------------------------------------------------------------- what features ask for
  const shared = new Map<string, { value: unknown; version: number }>();
  const noPanels = memory.buffer('panels', UI_SCRIM_BYTES, GPUBufferUsage.UNIFORM);
  const resources: LiteResources = {
    publish: (key, value) => void shared.set(key, { value, version: (shared.get(key)?.version ?? 0) + 1 }),
    get: (key) => shared.get(key)?.value,
    version: (key) => shared.get(key)?.version ?? 0,
    reset(key) {
      const s = shared.get(key);
      if (s) shared.set(key, { value: undefined, version: s.version + 1 });
    },
  };
  // The parts of the core's helpers that mean something here; a feature that asks for another is not one of this renderer's.
  const core = {
    meshes,
    reportError: report,
    addEmissiveHint: (luminance: number, coverage: number, inside?: boolean) => {
      if (!inside) frames.hints.push({ luminance, coverage });
    },
    addLitHint: () => undefined,
    sequenceIndex: () => frame?.frameIndex ?? 0,
  } as unknown as CoreApi;
  const ctx = {
    device,
    canvasFormat: gpu.canvasFormat,
    defs,
    resources,
    perf,
    frameBindGroupLayout: layouts.frame,
    tilesUrl: '/tiles',
    skyUrl: '/sky',
    assetsUrl: '/assets',
  } as unknown as RenderContext;
  registerCore(ctx, core);

  // ------------------------------------------------------------------------------------------------ targets
  const targetsOf = (width: number, height: number, texture: (name: string, d: { size: [number, number]; format: GPUTextureFormat; usage: number; sampleCount?: number }) => GPUTexture): Targets => {
    const sceneTexture = texture('scene', { size: [width, height], format, usage: TARGET | GPUTextureUsage.COPY_SRC });
    const scene = sceneTexture.createView();
    const bloom = Array.from({ length: BLOOM_LEVELS }, (_, i) => texture(`bloom.${i}`, { size: [Math.max(width >> (i + 2), 1), Math.max(height >> (i + 2), 1)], format, usage: TARGET }).createView());
    return {
      width,
      height,
      color: texture('samples', { size: [width, height], format, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT }).createView(),
      depth: texture('depth', { size: [width, height], format: DEPTH, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT }).createView(),
      scene,
      sceneTexture,
      bloom,
      sceneGroup: pictureGroup(scene),
      bloomGroups: bloom.map(pictureGroup),
    };
  };
  let targets: Targets | null = null;
  let finalGroup: { group: GPUBindGroup; targets: Targets; panels: unknown } | null = null;
  let display: [number, number] = [Math.max(canvas.width, 1), Math.max(canvas.height, 1)];
  const sceneSize = (): [number, number] => {
    const k = Math.min(1, Math.sqrt(scenePixels / (display[0] * display[1])));
    return [Math.max(8, Math.round(display[0] * k)), Math.max(8, Math.round(display[1] * k))];
  };

  // ------------------------------------------------------------------------------------------------- warming
  const warmed = new Set<LitePipelineName>();
  /** Draw every pipeline that came to exist into a tiny picture: here a phone's driver finishes it, not in a frame of the flight. */
  const warmNew = (): void => {
    const fresh = LITE_PIPELINES.filter((n) => pipelines.has(n) && !warmed.has(n));
    if (fresh.length === 0) return;
    const made: GPUTexture[] = [];
    const small = targetsOf(WARM_SIZE, WARM_SIZE, (label, d) => {
      const t = device.createTexture({ label: `lite.warm.${label}`, ...d });
      made.push(t);
      return t;
    });
    const plain = (label: string, f: GPUTextureFormat): GPUTextureView => {
      const t = device.createTexture({ label: `lite.warm.${label}`, size: [WARM_SIZE, WARM_SIZE], format: f, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      made.push(t);
      return t.createView();
    };
    const encoder = device.createCommandEncoder({ label: 'lite.warm' });
    const vertex: Partial<Record<LitePipelineName, GPUBuffer[]>> = {
      mesh: [meshes.instances, meshes.instances],
      'mesh.shadow': [meshes.instances, meshes.instances],
      ground: [ground.instances],
      sprites: [spriteBuffer],
      screen: [spriteBuffer],
      plume: [plumeBuffer],
      globe: [backdrop.globes],
    };
    const groupOne: Partial<Record<LitePipelineName, GPUBindGroup>> = {
      mesh: meshGroup,
      ground: groundGroup,
      globe: device.createBindGroup({ layout: layouts.pair, entries: [{ binding: 0, resource: white }, { binding: 1, resource: white }] }),
      bloom: small.sceneGroup,
      screen: pictureGroup(white),
      final: device.createBindGroup({ layout: layouts.final, entries: [{ binding: 0, resource: small.scene }, { binding: 1, resource: small.bloom[0]! }, { binding: 2, resource: small.bloom[1]! }, { binding: 3, resource: { buffer: noPanels } }] }),
    };
    for (const name of fresh) {
      const samples = !['sky.lut', 'mesh.shadow', 'bloom', 'final', 'mip'].includes(name);
      const color = name === 'mesh.shadow' ? null : name === 'sky.lut' ? plain('half', 'rgba16float') : name === 'final' ? plain('canvas', gpu.canvasFormat) : name === 'mip' ? plain('colour', 'rgba8unorm-srgb') : name === 'bloom' ? plain('scene', format) : null;
      const pass = encoder.beginRenderPass({
        label: `lite.warm.${name}`,
        colorAttachments: samples ? [{ view: small.color, resolveTarget: small.scene, loadOp: 'clear', storeOp: 'discard' }] : color ? [{ view: color, loadOp: 'clear', storeOp: 'store' }] : [],
        ...(samples ? { depthStencilAttachment: { view: small.depth, depthClearValue: 0, depthLoadOp: 'clear' as const, depthStoreOp: 'discard' as const } } : {}),
        ...(name === 'mesh.shadow' ? { depthStencilAttachment: { view: shadow, depthClearValue: 1, depthLoadOp: 'clear' as const, depthStoreOp: 'store' as const } } : {}),
      });
      pass.setPipeline(pipelines.made[name]!);
      if (name === 'mip') {
        pass.setBindGroup(0, device.createBindGroup({ layout: layouts.mip, entries: [{ binding: 0, resource: maps.colour.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1 }) }, { binding: 1, resource: clamp }] }));
      } else pass.setBindGroup(0, samples ? lit : before);
      if (groupOne[name]) pass.setBindGroup(1, groupOne[name]);
      vertex[name]?.forEach((b, i) => pass.setVertexBuffer(i, b));
      pass.draw(3);
      pass.end();
      warmed.add(name);
    }
    device.queue.submit([encoder.finish()]);
    // (Destroyed when the queue has let go of them: a destroyed texture in a submitted pass is legal, an open encoder's is not.)
    for (const t of made) t.destroy();
  };

  // ------------------------------------------------------------------------------------------------ features
  const features: { feature: RenderFeature; order: number }[] = [];
  let frame: FrameContext | null = null;
  let deterministic = false;
  let override: number | null = null;
  let airShown: Air | null = null;
  let disposed = false;
  const cascade: ShadowCascadeView = { index: 0, viewProj: mat4.identity(), texelSize: 1, texelSizeV: 1, farDistance: 1e4, anchor: { kind: 'body', id: defs.rootBodyId }, everyFrame: true, fit: 'camera' };

  const each = (hook: string, run: (f: RenderFeature) => void): void => {
    for (const { feature } of features) {
      const name = `${feature.id}.${hook}`;
      perf.cpuBegin(name);
      try {
        run(feature);
      } finally {
        perf.cpuEnd(name);
      }
    }
  };

  const busy = (): string[] => [
    ...(pipelines.pending > 0 || LITE_PIPELINES.some((n) => !warmed.has(n)) ? ['pipelines'] : []),
    ...(ground.isIdle() ? [] : ['ground']),
    ...(meshes.isIdle() && mips.idle ? [] : ['maps']),
    ...(backdrop.isIdle() ? [] : ['backdrop']),
    ...features.filter(({ feature }) => feature.isIdle && !feature.isIdle()).map(({ feature }) => feature.id),
  ];

  const render = (snapshot: SimSnapshot, camera: CameraState, observers: LodObserver[], realDt: number): void => {
    if (disposed) return;
    perf.beginFrame(performance.now());
    perf.cpuBegin('core.render');
    warmNew();
    if (canvas.width !== display[0]) canvas.width = display[0];
    if (canvas.height !== display[1]) canvas.height = display[1];
    const [w, h] = sceneSize();
    if (!targets || targets.width !== w || targets.height !== h) targets = targetsOf(w, h, (name, d) => memory.texture(name, d));
    const T = targets;

    plumes = 0;
    sprites = 0;
    screens = [];
    frame = frames.begin(snapshot, camera, observers, realDt, [w, h], display, !deterministic, override);
    const f = frame;
    const light = frames.light;
    meshes.begin(frames.view, f.exposure);
    rooms.begin();
    each('prepare', (x) => x.prepare?.(f));
    rooms.finish(f, light.out, frames.eye.ev, frames.lamps);
    frames.room = rooms.eyeEv;
    frames.lights(f);

    // The bodies near enough to be ground, the nearest first; every other one is a disc or a point.
    const scale = frames.view.scale;
    const near = f.snapshot.bodies
      .map((b) => f.bodyPose(b.id))
      .filter((p) => {
        const def = defs.bodies[p.id];
        return def?.terrain && def.render.surface && (def.radius / v3.len(p.centerRelCam)) * scale > TILED_PIXELS;
      })
      .sort((a, b) => v3.len(a.centerRelCam) / defs.bodies[a.id]!.radius - v3.len(b.centerRelCam) / defs.bodies[b.id]!.radius)
      .slice(0, 2);
    ground.prepare(f, near, light.air?.def.id ?? null);
    rocks.prepare(f, ground.rocky);
    backdrop.prepare(f, scale, light.air?.def ?? null, (id) => ground.covers(id));
    if (light.air && light.air.air !== airShown) {
      airShown = light.air.air;
      device.queue.writeTexture({ texture: transmittance }, airShown.halves(), { bytesPerRow: AIR_WIDTH * 8 }, [AIR_WIDTH, AIR_HEIGHT]);
    }
    if (backdrop.cover !== litCover) {
      litCover = backdrop.cover;
      lit = frameGroup(sky, shadow, litCover ?? black);
    }
    device.queue.writeBuffer(uniforms, 0, frames.data);
    meshes.flush();
    if (plumes > 0) device.queue.writeBuffer(plumeBuffer, 0, plumeRows, 0, (plumes * FLAME_BYTES) / 4);
    if (sprites > 0) device.queue.writeBuffer(spriteBuffer, 0, spriteRows, 0, (sprites * SPRITE_BYTES) / 4);
    if (screens.length > 0) device.queue.writeBuffer(spriteBuffer, MAX_SPRITES * SPRITE_BYTES, spriteRows, (MAX_SPRITES * SPRITE_BYTES) / 4, (screens.length * SPRITE_BYTES) / 4);

    const encoder = device.createCommandEncoder({ label: 'lite.frame' });
    const use = (name: LitePipelineName): GPURenderPipeline | null => (warmed.has(name) ? pipelines.made[name]! : null);
    const stamp = (name: string): { timestampWrites?: GPURenderPassTimestampWrites } => {
      const t = perf.gpuPass(name);
      return t ? { timestampWrites: t } : {};
    };
    mips.encode(encoder);
    const lut = use('sky.lut');
    if (lut && light.air) {
      const pass = encoder.beginRenderPass({ label: 'lite.sky', colorAttachments: [{ view: sky, loadOp: 'clear', storeOp: 'store' }], ...stamp('core.sky') });
      pass.setPipeline(lut);
      pass.setBindGroup(0, before);
      pass.draw(3);
      meshes.draws++;
      pass.end();
    }
    {
      const pass = encoder.beginRenderPass({ label: 'lite.shadow', colorAttachments: [], depthStencilAttachment: { view: shadow, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' }, ...stamp('core.shadow') });
      const cast = use('mesh.shadow');
      if (cast) {
        pass.setPipeline(cast);
        pass.setBindGroup(0, before);
        pass.setVertexBuffer(1, meshes.instances);
        each('drawShadow', (x) => x.drawShadow?.(f, pass, cascade));
        rocks.batch.drawShadow(pass);
      }
      pass.end();
    }
    {
      const pass = encoder.beginRenderPass({
        label: 'lite.scene',
        colorAttachments: [{ view: T.color, resolveTarget: T.scene, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: T.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        ...stamp('core.scene'),
      });
      pass.setBindGroup(0, lit);
      const mesh = use('mesh');
      if (mesh) {
        pass.setPipeline(mesh);
        pass.setBindGroup(1, meshGroup);
        pass.setVertexBuffer(1, meshes.instances);
        each('drawGBuffer', (x) => x.drawGBuffer?.(f, pass));
        rocks.batch.drawGBuffer(pass);
      }
      const face = use('screen');
      if (face && screens.length > 0) {
        pass.setPipeline(face);
        pass.setVertexBuffer(0, spriteBuffer);
        screens.forEach((group, i) => {
          pass.setBindGroup(1, group);
          pass.draw(4, 1, 0, MAX_SPRITES + i);
          meshes.draws++;
        });
      }
      const land = use('ground');
      if (land && ground.drawCount > 0) {
        pass.setPipeline(land);
        pass.setBindGroup(1, groundGroup);
        ground.draw(pass);
        meshes.triangles += ground.triangles;
        meshes.draws += ground.drawCalls;
      }
      const above = use('sky');
      if (above) {
        pass.setPipeline(above);
        pass.draw(3);
        meshes.draws++;
      }
      const dot = use('sprites');
      if (dot && (backdrop.starCount > 0 || backdrop.pointCount > 0)) {
        pass.setPipeline(dot);
        if (backdrop.starCount > 0) {
          pass.setVertexBuffer(0, backdrop.stars);
          pass.draw(4, backdrop.starCount);
          meshes.draws++;
        }
        if (backdrop.pointCount > 0) {
          pass.setVertexBuffer(0, backdrop.points);
          pass.draw(4, backdrop.pointCount);
          meshes.draws++;
        }
      }
      const globe = use('globe');
      if (globe && backdrop.globeCount > 0) {
        pass.setPipeline(globe);
        backdrop.drawGlobes(pass);
        meshes.draws += backdrop.globeCount;
      }
      const cloud = use('clouds');
      if (cloud && litCover && light.air?.def.render.clouds) {
        pass.setPipeline(cloud);
        pass.draw(3);
        meshes.draws++;
      }
      if (dot && sprites > 0) {
        pass.setPipeline(dot);
        pass.setVertexBuffer(0, spriteBuffer);
        pass.draw(4, sprites);
        meshes.draws++;
      }
      const plume = use('plume');
      if (plume && plumes > 0) {
        pass.setPipeline(plume);
        pass.setVertexBuffer(0, plumeBuffer);
        pass.draw(4, plumes);
        meshes.draws++;
      }
      pass.end();
    }
    // (For the next frame: things are chosen before the ground is, and what the rocks took is known when they are drawn.)
    meshes.room = trianglesMost - ground.triangles - rocks.triangles;
    const glow = use('bloom');
    if (glow) {
      const step = (view: GPUTextureView, group: GPUBindGroup, back: number): void => {
        const pass = encoder.beginRenderPass({ label: 'lite.bloom', colorAttachments: [{ view, loadOp: back ? 'load' : 'clear', storeOp: 'store' }] });
        pass.setPipeline(glow);
        pass.setBindGroup(0, before);
        pass.setBindGroup(1, group);
        pass.draw(3, 1, 0, back);
        meshes.draws++;
        pass.end();
      };
      for (let i = 0; i < BLOOM_LEVELS; i++) step(T.bloom[i]!, i === 0 ? T.sceneGroup : T.bloomGroups[i - 1]!, 0);
      for (let i = BLOOM_LEVELS - 2; i >= 0; i--) step(T.bloom[i]!, T.bloomGroups[i + 1]!, 1);
    }
    if (context.getConfiguration?.()?.device !== device) configure();
    const panels = (resources.get('ui.scrimRects') as GPUBuffer | undefined) ?? noPanels;
    if (!finalGroup || finalGroup.targets !== T || finalGroup.panels !== panels) {
      finalGroup = { targets: T, panels, group: device.createBindGroup({ label: 'lite.final', layout: layouts.final, entries: [{ binding: 0, resource: T.scene }, { binding: 1, resource: T.bloom[0]! }, { binding: 2, resource: T.bloom[1]! }, { binding: 3, resource: { buffer: panels } }] }) };
    }
    const pass = encoder.beginRenderPass({ label: 'lite.final', colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }], ...stamp('core.final') });
    const last = use('final');
    if (last) {
      pass.setPipeline(last);
      pass.setBindGroup(0, before);
      pass.setBindGroup(1, finalGroup.group);
      pass.draw(3);
      meshes.draws++;
      each('drawOverlay', (x) => x.drawOverlay?.(f, pass));
    }
    pass.end();
    perf.counter('draws', meshes.draws);
    perf.counter('triangles', meshes.triangles);
    perf.counter('tiles', ground.drawCount);
    perf.counter('memoryMB', memory.bytes / 1048576);
    perf.cpuEnd('core.render');
    const after = perf.resolve(encoder);
    device.queue.submit([encoder.finish()]);
    after?.();
  };

  const start = async (names: readonly LitePipelineName[]): Promise<void> => {
    await pipelines.create(names);
    if (!disposed) warmNew();
  };

  const renderer: LiteRenderer = {
    context: ctx,
    core,
    resources,
    canvas,
    meshes,
    rooms,
    effects,
    memory,
    pipelines,
    get frameContext() {
      return frame;
    },
    get groundStats() {
      return ground.stats;
    },
    liftAt: (bodyId, dir, height) => ground.liftAt(bodyId, dir, height),
    async addFeature(feature) {
      const order = feature.order ?? 0;
      await feature.init(ctx);
      features.push({ feature, order });
      features.sort((a, b) => a.order - b.order);
      perf.setFeatureIds(features.map((x) => x.feature.id));
    },
    resize(width, height) {
      const k = Math.min(1, Math.sqrt(CANVAS_PIXELS / Math.max(width * height, 1)));
      frames.canvasScale = k;
      display = [Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k))];
    },
    render,
    isIdle: () => busy().length === 0,
    busy,
    perfSnapshot: (): PerfSnapshot => perf.snapshot(1, targets ? targets.height / display[1] : 1),
    async readHdrStats() {
      const T = targets;
      if (!T?.sceneTexture) return { maxLuminance: 0, meanLuminance: 0, nanPixels: 0 };
      const stride = (T.width * 4 + 255) & ~255;
      const read = device.createBuffer({ size: stride * T.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: T.sceneTexture }, { buffer: read, bytesPerRow: stride }, [T.width, T.height]);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange());
      const { exposure } = frames.light;
      const small = (bits: number, mantissa: number): number => {
        const e = bits >> mantissa;
        const m = bits & ((1 << mantissa) - 1);
        if (e === 31) return NaN;
        return e === 0 ? (m / (1 << mantissa)) * 2 ** -14 : (1 + m / (1 << mantissa)) * 2 ** (e - 15);
      };
      let max = 0;
      let sum = 0;
      let nan = 0;
      for (let y = 0; y < T.height; y++) {
        for (let x = 0; x < T.width; x++) {
          const v = words[(y * stride) / 4 + x]!;
          const c = format === 'rgb10a2unorm' ? [v & 1023, (v >> 10) & 1023, (v >> 20) & 1023].map((i) => (i / 1023) ** 2 * 4) : [small(v & 2047, 6), small((v >>> 11) & 2047, 6), small(v >>> 22, 5)];
          const l = (0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!) / exposure;
          if (Number.isNaN(l)) nan++;
          else {
            max = Math.max(max, l);
            sum += l;
          }
        }
      }
      read.destroy();
      return { maxLuminance: max, meanLuminance: sum / (T.width * T.height), nanPixels: nan };
    },
    async setQuality(_profile: QualityProfile) {
      // One set of numbers: what this renderer draws is what the lowest setting is.
    },
    async warm(o = {}) {
      await start(FIRST_PIPELINES);
      const rest = start(LITE_PIPELINES);
      if (o.first) rest.catch((e: unknown) => report(`lite renderer: ${e instanceof Error ? e.message : String(e)}`));
      else await rest;
    },
    exposureInfo: () => ({ ev100: frames.eye.ev, targetEv100: frames.eye.target, exposure: frames.light.exposure, override }),
    resetPerf: () => perf.reset(),
    passStats: () => perf.passStats(),
    featureOrder: () => features.map((x) => x.feature.id),
    setDeterministic(on) {
      deterministic = on;
    },
    setExposureOverride(ev100) {
      override = ev100;
    },
    setLoad(load) {
      scenePixels = load.scenePixels * safety;
      frames.lamps = load.lamps;
    },
    groundIdle: () => ground.isIdle(),
    groundReadyAt: (bodyId, dir) => ground.settledAt(bodyId, dir),
    groundLevelAt: (bodyId, dir) => ground.readyTileAt(bodyId, dir)?.level ?? null,
    skyIdle: () => backdrop.isIdle(),
    dispose() {
      disposed = true;
      for (const { feature } of features) feature.dispose?.();
      ground.dispose();
      backdrop.dispose();
      memory.dispose();
      context.unconfigure();
    },
  };
  return renderer;
}
