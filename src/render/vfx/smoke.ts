/**
 * THE CLOUD OF A LAUNCH OR A LANDING on the screen. What burns over which ground is launchJets.ts, how the gas goes on from
 * there is billows.ts (on the processor, in fixed steps of simulated time), and what is here draws the list of billows it gives:
 *
 *   sim      which billows are in reach of which block of space; how far it is to the skin of all of them, 160 x 96 x 160
 *            cells; the light that comes through, 80 x 48 x 80
 *   march    a ray for every 4 x 4 pixels, inside the screen rectangle of the cloud, by that way to the skin
 *   combine  the half-resolution volume image: the rays with depth-aware weights, composed with the emitters drawn before
 *            them (plumes, fireballs), which stand partly in front of and partly behind the gas
 *   shadow   the cloud's shadow on the opaque scene
 *
 * The cells are small at the site and grow outwards and upwards (x = S a / (1 - c |a|)), and all of them grow with the cloud:
 * that of a small lander and that of a heavy rocket are as many cells wide. Each ray keeps two results, cut at the nearest and
 * at the farthest scene depth of the pixels it stands for, so that a mast in front of the cloud is not painted over.
 */
import { RENDER_FORMATS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import { v3, type Vec3 } from '@/core/math';
import { addFullscreenPipeline, type ManagedTarget, type Tracked } from '@/render/core';
import { BILLOW_FLOATS, CLOUD_STEP, PadCloud } from './billows';
import type { VfxCommon } from './common';
import type { VfxData } from './data';
import { inFrame, LaunchJets, type FlameLine, type PlaceFrame } from './launchJets';
import type { PlacedCluster } from './plumes';
import { VFX_QUALITY } from './quality';
import {
  CLOUD_BIN_WGSL, CLOUD_BLOCKS, CLOUD_COMBINE_WGSL, CLOUD_DRESS_WGSL, CLOUD_LIGHT_WGSL, CLOUD_MARCH_WGSL, CLOUD_SHADOW_WGSL, CLOUD_U_FLOATS, GAS_CELLS, LIGHT_CELLS, LIST_WORDS,
  MOST_BILLOWS,
} from './smokeShaders';
import type { EmitterHint, VolumeCombiner } from './volumes';

/** The volumes for a cloud 900 m wide to each side and 760 m high: scale of the cells at the site, extent (across; up), m. */
const SCALE = [300, 220.8] as const;
const EXTENT = [900, 760] as const;
/** Float of the uniform that is only known when the emitters are drawn. */
const U_EMITTERS = 27;
/** Seconds in which a cloud makes way for one elsewhere, or comes to one who finds it there; no picture takes more than a tenth of them. */
const FADES = 1.5;
/** So near to a flame no gas is counted, m, where the exposure is told of a cloud: what is nearer lies in the flame and its glare, and is burnt out with it, however short the exposure. */
const GLARE = 80;

export class SmokeSystem implements VolumeCombiner {
  private readonly device: GPUDevice;
  private readonly cloud: PadCloud;
  private readonly launch: LaunchJets;
  private readonly u = new Float32Array(CLOUD_U_FLOATS);
  private readonly uniform: GPUBuffer;
  private readonly billows: Float32Array;
  private readonly billowBuffer: GPUBuffer;
  private readonly lists: GPUBuffer;
  private readonly gas: GPUTexture;
  private readonly light: GPUTexture;
  private readonly passes: { pipeline: Tracked<GPUComputePipeline>; group: GPUBindGroup; groups: readonly number[] }[];
  private readonly marchLayout: GPUBindGroupLayout;
  private readonly combineLayout: GPUBindGroupLayout;
  private readonly marchPipeline: Tracked<GPURenderPipeline>;
  private readonly combinePipeline: Tracked<GPURenderPipeline>;
  private readonly shadowPipeline: Tracked<GPURenderPipeline>;
  private readonly shadowGroup: GPUBindGroup;
  /** Quarter-resolution results of the march: gas in front of / behind the emitters at the two depth cuts, and the cuts. */
  private readonly quarter: ManagedTarget[];
  private marchGroup: GPUBindGroup | null = null;
  private combineGroup: GPUBindGroup | null = null;
  private groupVersion = -1;
  /** Billows drawn now (0: nothing to draw). */
  count = 0;
  /** Exhaust gas that comes in now, m^2 of extinction a second (diagnostics). */
  sourceRate = 0;
  /** The volumes are to be made anew: the gas has moved. (Once before there is any: the card clears them then, and not in the picture in which the engines light.) */
  private stale = true;
  /** How far the cloud has come, 0..1. */
  private shown = 1;
  /** How far the volumes reach over what `EXTENT` says. */
  private size = 0;
  /** Share of the volumes' cells in use, along each side. */
  private cells = 1;
  /** Screen rectangle of the cloud in pixels of the quarter-resolution targets (null: not on screen). */
  private rect: [number, number, number, number] | null = null;
  private sunUp = false;
  /**
   * The cloud as the exposure meter should see it while the plume lights it (the feature sends it when the sun does not light
   * the scene): the part of it within a few tens of metres of the flame, at the luminance the flame gives it.
   */
  hint: EmitterHint | null = null;

  constructor(
    private readonly ctx: RenderContext,
    private readonly common: VfxCommon,
    private readonly data: VfxData,
  ) {
    const device = (this.device = ctx.device);
    const S = data.padSmoke;
    const core = common.core;
    this.cloud = new PadCloud({ soot: S.smoke.drying, steam: S.steam.drying });
    this.launch = new LaunchJets(ctx.defs, data);
    this.billows = new Float32Array(MOST_BILLOWS * BILLOW_FLOATS);
    const buffer = (label: string, size: number, usage: number): GPUBuffer => device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
    this.uniform = buffer('vfx.smoke', this.u.byteLength, GPUBufferUsage.UNIFORM);
    this.billowBuffer = buffer('vfx.smoke.billows', this.billows.byteLength, GPUBufferUsage.STORAGE);
    this.lists = buffer('vfx.smoke.lists', 4 * LIST_WORDS * CLOUD_BLOCKS[0] * CLOUD_BLOCKS[1] * CLOUD_BLOCKS[2], GPUBufferUsage.STORAGE);
    // (Also as colour targets, which nothing draws into: any other volume the browser clears by the processor at its first use, 19 MB
    // in one picture. The format allows it in three dimensions.)
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT;
    const volume = (label: string, cells: readonly number[]): GPUTexture => core.createTextureChecked({ label, format: 'rgba16float', dimension: '3d', size: [...cells], usage });
    this.gas = volume('vfx.smoke.gas', GAS_CELLS);
    this.light = volume('vfx.smoke.light', LIGHT_CELLS);
    this.quarter = ['frontNear', 'backNear', 'frontFar', 'backFar', 'aux'].map((n) => core.createTarget(`vfx.smoke.${n}`, 'rgba16float', 0.25));

    // What the shaders take in, by the number of the binding.
    type Entry = Omit<GPUBindGroupLayoutEntry, 'binding' | 'visibility'>;
    const uniform: Entry = { buffer: { type: 'uniform' } };
    const read: Entry = { buffer: { type: 'read-only-storage' } };
    const flat: Entry = { texture: { sampleType: 'float' } };
    const deep: Entry = { texture: { sampleType: 'float', viewDimension: '3d' } };
    const written: Entry = { storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } };
    const layoutOf = (label: string, visibility: number, entries: Entry[]): GPUBindGroupLayout => device.createBindGroupLayout({ label, entries: entries.map((e, binding) => ({ binding, visibility, ...e })) });
    const gasView = this.gas.createView();
    const lightView = this.light.createView();
    const [cu, list, lists] = [{ buffer: this.uniform }, { buffer: this.billowBuffer }, { buffer: this.lists }];
    // (Every pipeline is added to the feature's set and created ahead with it: common.ts.)
    const step = (name: string, wgsl: string, entries: Entry[], resources: GPUBindingResource[], over: readonly number[]): (typeof this.passes)[number] => {
      const label = `vfx.smoke.${name}`;
      const layout = layoutOf(label, GPUShaderStage.COMPUTE, entries);
      const whole = device.createPipelineLayout({ label, bindGroupLayouts: [ctx.frameBindGroupLayout, common.layout, layout] });
      return {
        pipeline: common.pipes.add((moduleOf) => device.createComputePipeline({ label, layout: whole, compute: { module: moduleOf(label, wgsl), entryPoint: name } })),
        group: groupOf(device, label, layout, resources),
        groups: over.map((n) => Math.ceil(n / 4)),
      };
    };
    this.passes = [
      step('bin', CLOUD_BIN_WGSL, [uniform, read, { buffer: { type: 'storage' } }], [cu, list, lists], CLOUD_BLOCKS),
      step('dress', CLOUD_DRESS_WGSL, [uniform, read, read, written, deep], [cu, list, lists, gasView, common.noise.domes], GAS_CELLS),
      step('light', CLOUD_LIGHT_WGSL, [uniform, read, deep, written], [cu, list, gasView, lightView], LIGHT_CELLS),
    ];
    this.marchLayout = layoutOf('vfx.smoke.march', GPUShaderStage.FRAGMENT, [uniform, read, deep, deep, flat, deep]);
    this.combineLayout = layoutOf('vfx.smoke.combine', GPUShaderStage.FRAGMENT, [uniform, flat, flat, flat, flat, flat, flat, flat]);
    const shadowLayout = layoutOf('vfx.smoke.shadow', GPUShaderStage.FRAGMENT, [uniform, deep]);
    this.shadowGroup = groupOf(device, 'vfx.smoke.shadow', shadowLayout, [cu, lightView]);
    const rgba: GPUColorTargetState = { format: 'rgba16float' };
    this.marchPipeline = addFullscreenPipeline(common.pipes.add, ctx, { label: 'vfx.smoke.march', fragment: CLOUD_MARCH_WGSL, layouts: [common.layout, this.marchLayout], targets: [rgba, rgba, rgba, rgba, rgba] });
    this.combinePipeline = addFullscreenPipeline(common.pipes.add, ctx, { label: 'vfx.smoke.combine', fragment: CLOUD_COMBINE_WGSL, layouts: [common.layout, this.combineLayout], targets: [rgba, { format: 'rg16float' }] });
    // Multiplies what is in the HDR target: geometry pixels only (the fullscreen triangle lies at the far plane).
    this.shadowPipeline = addFullscreenPipeline(common.pipes.add, ctx, {
      label: 'vfx.smoke.shadow',
      fragment: CLOUD_SHADOW_WGSL,
      layouts: [common.layout, shadowLayout],
      targets: [{ format: RENDER_FORMATS.hdr, blend: { color: { srcFactor: 'zero', dstFactor: 'src' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }],
      depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'less' },
    });
  }

  active(): boolean {
    return this.count > 0;
  }

  /** Another scene (feature.ts `sceneOf`): the cloud of the scene before is gone. */
  reset(): void {
    this.cloud.clear();
    this.launch.clear();
    this.count = 0;
    this.sourceRate = 0;
    this.size = 0;
    this.shown = 1;
    this.rect = null;
    this.hint = null;
  }

  /**
   * Carry the gas on by `dt` seconds and upload what is to be drawn (prepare). Returns the middle of its place relative to the
   * camera while there is any (for the light probe there), else null.
   */
  update(frame: FrameContext, clusters: readonly PlacedCluster[], dt: number): Vec3 | null {
    const cloud = this.cloud;
    this.rect = null;
    this.hint = null;
    this.sourceRate = 0;
    const at = this.launch.update(frame, clusters, dt, !cloud.empty);
    if (!at) {
      this.count = 0;
      return null;
    }
    if (at.moved || at.since) {
      cloud.clear();
      this.shown = at.since ? 0 : 1;
    }
    // (What is told of the past ends now.)
    if (at.since) cloud.recall(at.since.seconds, at.since.jetsAt, at.air);
    cloud.advance(at.since ? Math.min(dt, CLOUD_STEP) : dt, at.jets, at.air);
    const step = Math.min(dt / FADES, 0.1);
    this.shown = Math.min(1, Math.max(0, this.shown + (at.yields ? -step : cloud.owes ? 0 : step)));
    if (this.shown === 0 && at.yields) cloud.clear();
    // (Half of a dense cloud hides as much as all of it: the last hundredths have to go as slowly as the rest.)
    else cloud.fade = this.shown ** 3;
    this.sourceRate = at.jets.reduce((sum, j) => sum + j.soot, 0);
    const quality = this.common.core.quality.params('effects', VFX_QUALITY);
    const [cells, before] = [this.cells, this.count];
    this.cells = quality['cells']!;
    this.count = cloud.pack(this.billows, Math.min(quality['billows']!, MOST_BILLOWS));
    if (this.count === 0) {
      this.size = 0;
      return null;
    }
    // (While the clock stands still only the setting can change it.)
    if (dt > 0 || this.count !== before || this.cells !== cells) {
      this.stale = true;
      this.device.queue.writeBuffer(this.billowBuffer, 0, this.billows, 0, this.count * BILLOW_FLOATS);
    }
    this.write(frame, at.frame, at.flame, dt);
    if (at.flame && at.foot) {
      // A night launch is exposed for the cloud the flame lights (in every photograph of one the cloud is orange and holds its
      // shape, the flame is burnt out and the ground beyond the pad is nearly black): the luminance of white steam over the
      // part of the cloud about the foot, as far from the flame as the gas of that part lies in the mean, and farther as that
      // climbs away.
      const b = cloud.bounds;
      const { a: low, b: high, intensity: li } = at.flame;
      const f = at.frame;
      const y = 0.25 * b.top;
      const wide = Math.min(0.5 * b.radius, 120);
      const tall = Math.min(0.3 * b.top, 60);
      const [ax, ay, az] = [high.x - low.x, high.y - low.y, high.z - low.z];
      const along = Math.min(1, Math.max(0, ((at.foot.x - low.x) * ax + (y - low.y) * ay + (at.foot.z - low.z) * az) / Math.max(ax * ax + ay * ay + az * az, 1e-3)));
      const d2 = Math.max(wide, GLARE) ** 2 / 2 + tall ** 2 / 3 + (low.x + ax * along - at.foot.x) ** 2 + (low.y + ay * along - y) ** 2 + (low.z + az * along - at.foot.z) ** 2;
      // (The law of the march: smokeShaders.ts.)
      const luminance = (1.8 * (0.2126 * li[0] + 0.7152 * li[1] + 0.0722 * li[2])) / (Math.PI * (d2 + 0.3 * Math.hypot(ax, ay, az) * Math.sqrt(d2)));
      const rel = v3.add(f.origin, v3.add(v3.add(v3.scale(f.east, at.foot.x), v3.scale(f.north, at.foot.z)), v3.scale(f.up, y)));
      this.hint = { rel, a: wide, b: tall, luminance, clipStops: 0, cap: Infinity };
    }
    return at.frame.origin;
  }

  private write(frame: FrameContext, f: PlaceFrame, flame: FlameLine | null, dt: number): void {
    const S = this.data.padSmoke;
    const b = this.cloud.bounds;
    // The volumes hold the cloud: they grow with it at once and shrink slowly, so that no cell jumps when a far wisp is gone.
    const need = Math.max((Math.max(Math.abs(b.x), Math.abs(b.z)) + b.radius) / (0.92 * EXTENT[0]), b.top / (0.92 * EXTENT[1]), 0.01);
    this.size = Math.max(need, this.size + (need - this.size) * Math.min(1, dt / 4));
    const k = this.size;
    const eye = inFrame(f, v3.scale(f.origin, -1));
    const sun = inFrame(f, frame.sun.dirRoot);
    this.sunUp = sun.y > 0;
    // View depth of the far end of the cylinder, from the eye's way to its axis (generous: it has to lie behind all of the
    // cloud and in front of the distant ground).
    const farEnd = 1.25 * (Math.hypot(eye.x - b.x, eye.z - b.z) + b.radius) + Math.abs(eye.y) + b.top;
    const u = this.u;
    u.set([f.origin.x, f.origin.y, f.origin.z, this.count], 0);
    u.set([f.east.x, f.east.y, f.east.z, SCALE[0] * k], 4);
    u.set([f.up.x, f.up.y, f.up.z, 1 - SCALE[0] / EXTENT[0]], 8);
    u.set([f.north.x, f.north.y, f.north.z, SCALE[1] * k], 12);
    u.set([1 - SCALE[1] / EXTENT[1], EXTENT[0] * k, EXTENT[1] * k, Math.min(1, 3 * k)], 16);
    u.set([sun.x, sun.y, sun.z, this.cloud.inside(eye.x, eye.y, eye.z)], 20);
    u.set([flame?.a.x ?? 0, flame?.a.y ?? 0, flame?.a.z ?? 0, 0], 24);
    u.set([flame?.b.x ?? 0, flame?.b.y ?? 0, flame?.b.z ?? 0, S.steps], 28);
    u.set([...(flame?.intensity ?? [0, 0, 0]), S.groundShadow], 32);
    u.set([...S.smoke.albedo, farEnd], 36);
    u.set([...S.steam.albedo, this.cloud.dense], 40);
    u.set([b.x, b.z, b.radius, b.top], 44);
    u.set([this.cloud.sooty, this.cells], 48);
    this.device.queue.writeBuffer(this.uniform, 0, u);
    this.rect = this.onScreen(frame, f);
  }

  /** Screen rectangle of the cylinder that holds the cloud, in pixels of the quarter-resolution targets. */
  private onScreen(frame: FrameContext, f: PlaceFrame): [number, number, number, number] | null {
    const [qw, qh] = this.quarter[0]!.size;
    const b = this.cloud.bounds;
    const vw = frame.view;
    const m = frame.projUnjittered;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (let k = 0; k < 8; k++) {
      const px = b.x + (k & 1 ? b.radius : -b.radius);
      const py = k & 2 ? b.top : -0.2 * b.top;
      const pz = b.z + (k & 4 ? b.radius : -b.radius);
      const rel = v3.add(f.origin, v3.add(v3.add(v3.scale(f.east, px), v3.scale(f.up, py)), v3.scale(f.north, pz)));
      const vx = vw[0]! * rel.x + vw[4]! * rel.y + vw[8]! * rel.z;
      const vy = vw[1]! * rel.x + vw[5]! * rel.y + vw[9]! * rel.z;
      const vz = vw[2]! * rel.x + vw[6]! * rel.y + vw[10]! * rel.z;
      if (vz > -0.5) return [0, 0, qw, qh];
      // Clip x and y with the z column: the lens shift of the projection (zero without one).
      const sx = ((m[0]! * vx + m[8]! * vz) / -vz) * 0.5 + 0.5;
      const sy = 0.5 - ((m[5]! * vy + m[9]! * vz) / -vz) * 0.5;
      x0 = Math.min(x0, sx);
      x1 = Math.max(x1, sx);
      y0 = Math.min(y0, sy);
      y1 = Math.max(y1, sy);
    }
    const rx0 = Math.max(0, Math.floor(x0 * qw) - 2);
    const ry0 = Math.max(0, Math.floor(y0 * qh) - 2);
    const rx1 = Math.min(qw, Math.ceil(x1 * qw) + 2);
    const ry1 = Math.min(qh, Math.ceil(y1 * qh) + 2);
    return rx1 > rx0 && ry1 > ry0 ? [rx0, ry0, rx1 - rx0, ry1 - ry0] : null;
  }

  /** compute hook: the lists, the gas and the light of the billows as they are now. */
  compute(frame: FrameContext, encoder: GPUCommandEncoder): void {
    if (!this.stale) return;
    this.stale = false;
    const pass = encoder.beginComputePass({ label: 'vfx.smoke', timestampWrites: this.ctx.perf.gpuPass('vfx.smoke.sim') as GPUComputePassTimestampWrites | undefined });
    pass.setBindGroup(0, frame.frameBindGroup);
    pass.setBindGroup(1, this.common.bindGroup());
    for (const p of this.passes) {
      pass.setPipeline(p.pipeline.get());
      pass.setBindGroup(2, p.group);
      // (One group more than the cells in use: what lies next to them is read with them.)
      const [x, y, z] = p.groups.map((n) => Math.min(n, Math.ceil(n * this.cells) + 1));
      pass.dispatchWorkgroups(x!, y!, z!);
    }
    pass.end();
  }

  /** The march at quarter resolution, then the gas composed with the emitters into `target` / `targetMoment`. */
  run(frame: FrameContext, encoder: GPUCommandEncoder, emit: ManagedTarget, moment: ManagedTarget, target: ManagedTarget, targetMoment: ManagedTarget, haveEmitters: boolean): void {
    const q = this.quarter;
    const v = emit.version + moment.version + q[0]!.version;
    if (!this.marchGroup || !this.combineGroup || v !== this.groupVersion) {
      this.groupVersion = v;
      const cu = { buffer: this.uniform };
      this.marchGroup = groupOf(this.device, 'vfx.smoke.march', this.marchLayout, [
        cu, { buffer: this.billowBuffer }, this.gas.createView(), this.light.createView(), moment.view, this.common.noise.florets,
      ]);
      this.combineGroup = groupOf(this.device, 'vfx.smoke.combine', this.combineLayout, [cu, emit.view, moment.view, ...q.map((t) => t.view)]);
    }
    this.device.queue.writeBuffer(this.uniform, U_EMITTERS * 4, new Float32Array([haveEmitters ? 1 : 0]));
    const none = { r: 0, g: 0, b: 0, a: 1 };
    const march = encoder.beginRenderPass({
      label: 'vfx.smoke.march',
      colorAttachments: q.map((t, i) => ({ view: t.view, loadOp: 'clear' as const, storeOp: 'store' as const, clearValue: i < 4 ? none : { ...none, a: 0 } })),
      timestampWrites: this.ctx.perf.gpuPass('vfx.smoke.march') as GPURenderPassTimestampWrites | undefined,
    });
    if (this.rect) {
      const [qw, qh] = q[0]!.size;
      // The rectangle was measured in prepare; the targets may have been resized since.
      const x = Math.min(this.rect[0], qw - 1);
      const y = Math.min(this.rect[1], qh - 1);
      march.setScissorRect(x, y, Math.max(1, Math.min(this.rect[2], qw - x)), Math.max(1, Math.min(this.rect[3], qh - y)));
      march.setBindGroup(0, frame.frameBindGroup);
      march.setBindGroup(1, this.common.bindGroup());
      march.setBindGroup(2, this.marchGroup);
      march.setPipeline(this.marchPipeline.get());
      march.draw(3);
    }
    march.end();
    const clear = { loadOp: 'clear' as const, storeOp: 'store' as const, clearValue: { r: 0, g: 0, b: 0, a: 0 } };
    const combine = encoder.beginRenderPass({
      label: 'vfx.smoke.combine',
      colorAttachments: [{ view: target.view, ...clear }, { view: targetMoment.view, ...clear }],
      timestampWrites: this.ctx.perf.gpuPass('vfx.smoke.combine') as GPURenderPassTimestampWrites | undefined,
    });
    combine.setBindGroup(0, frame.frameBindGroup);
    combine.setBindGroup(1, this.common.bindGroup());
    combine.setBindGroup(2, this.combineGroup);
    combine.setPipeline(this.combinePipeline.get());
    combine.draw(3);
    combine.end();
  }

  /** drawTransparent, before the volume image: the cloud's shadow on the opaque scene (by day). */
  drawGroundShadow(pass: GPURenderPassEncoder): void {
    if (!this.active() || !this.sunUp || this.data.padSmoke.groundShadow <= 0) return;
    pass.setPipeline(this.shadowPipeline.get());
    pass.setBindGroup(1, this.common.bindGroup());
    pass.setBindGroup(2, this.shadowGroup);
    pass.draw(3);
  }

  dispose(): void {
    for (const t of [this.gas, this.light, ...this.quarter]) t.destroy();
    for (const b of [this.uniform, this.billowBuffer, this.lists]) b.destroy();
  }
}

function groupOf(device: GPUDevice, label: string, layout: GPUBindGroupLayout, resources: GPUBindingResource[]): GPUBindGroup {
  return device.createBindGroup({ label, layout, entries: resources.map((resource, binding) => ({ binding, resource })) });
}
