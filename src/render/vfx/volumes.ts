/**
 * The half-resolution volume pass and its composite.
 *
 * preTransparent: every analytic volume (plume clusters, reentry plasma, fireballs, trail segments) is drawn
 * back to front into the emitter target with premultiplied "over" blending, each fragment marching its own
 * bounding box against THIS frame's 'scene.depthHalf'. A second target accumulates the opacity-weighted
 * log-distance of what was drawn, so the smoke march (smoke.ts) can place the emitters inside the smoke.
 * drawTransparent: one fullscreen composite with the core's depth-aware upsample.
 */
import { RENDER_FORMATS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import type { Vec3 } from '@/core/math';
import { addFullscreenPipeline, type ManagedTarget, type Tracked } from '@/render/core';
import type { VfxCommon } from './common';
import { SPRAY_RATIO_MARK, SPRAY_VIEWS } from './sprayLight';
import { STABILITY_SHADER_BITS } from './stability';

/**
 * A luminous thing the exposure meter should know about (CoreApi.addEmissiveHint): an ellipse with half-axes
 * `a` x `b` metres facing the camera at `rel` (relative to the camera, ROOT axes), of mean luminance
 * `luminance` (cd/m^2, not pre-exposed).
 */
export interface EmitterHint {
  rel: Vec3;
  a: number;
  b: number;
  luminance: number;
  /** Stops over the meter's white the emitter is meant to sit at (default 3: a flame clips; 0: a faint glow keeps its shape). */
  clipStops?: number;
  /** Largest luminance the meter is told about, cd/m^2 (a flame in daylight must not stop the camera down below the daylight exposure). */
  cap?: number;
  /**
   * Told in daylight too (round picture-stability 2, B09: the entry's sheath). A flame is not told by day (the sun
   * sets the exposure and the flame clips); an emitter that can fill the frame is the
   * scene whatever the sun (METER2 rules 4 and 7), and the meter can expose for it only if it is told of it.
   */
  daylight?: boolean;
  /**
   * The part of the frame its drawing covers (0..1 from the top left: `boxRegion` of its volume's box), round
   * picture-stability 3: the meter measures what is drawn there, and takes the emitter's share of the frame and its
   * level from that where the drawing covers more than the ellipse (CoreApi.addEmissiveHint `region`).
   */
  region?: { x0: number; y0: number; x1: number; y1: number };
  /**
   * The emitter LIGHTS THE SCENE about it (the core's meter rule 11, CoreApi.addEmissiveHint `lights`):
   * a plume's flame, whose light the effects put on the steam, the stack and the ground. Not the steam's glow (it is
   * what the flame lights), not the entry's sheath (the subject, it lights nothing).
   */
  lights?: boolean;
}

/**
 * The part of the frame (0..1 of its width and height from the top left) a box covers: `corners` relative to the eye
 * (ROOT axes), the frame's view matrix and its projection without the jitter (column-major). The whole frame when a
 * corner lies behind the eye; null when the box is outside the frame.
 */
export function boxRegion(corners: readonly Vec3[], view: ArrayLike<number>, proj: ArrayLike<number>): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of corners) {
    const vx = view[0]! * p.x + view[4]! * p.y + view[8]! * p.z;
    const vy = view[1]! * p.x + view[5]! * p.y + view[9]! * p.z;
    const vz = view[2]! * p.x + view[6]! * p.y + view[10]! * p.z;
    if (vz >= -1e-3) return { x0: 0, y0: 0, x1: 1, y1: 1 };
    const nx = (proj[0]! * vx + proj[8]! * vz) / -vz;
    const ny = (proj[5]! * vy + proj[9]! * vz) / -vz;
    x0 = Math.min(x0, 0.5 * (nx + 1));
    x1 = Math.max(x1, 0.5 * (nx + 1));
    y0 = Math.min(y0, 0.5 * (1 - ny));
    y1 = Math.max(y1, 0.5 * (1 - ny));
  }
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(1, x1);
  y1 = Math.min(1, y1);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

/**
 * The part of the frame a flame's box covers (the plume's hint tells its region): the box from `origin`
 * along `axis` for `length` metres, `radius` to either side along `side1` and `side2` (unit vectors, relative to the eye,
 * ROOT axes), through boxRegion.
 */
export function cylinderRegion(origin: Vec3, axis: Vec3, side1: Vec3, side2: Vec3, length: number, radius: number, view: ArrayLike<number>, proj: ArrayLike<number>): { x0: number; y0: number; x1: number; y1: number } | null {
  const corners: Vec3[] = [];
  for (let k = 0; k < 8; k++) {
    const l = k & 1 ? length : 0;
    const s = k & 2 ? radius : -radius;
    const t = k & 4 ? radius : -radius;
    corners.push({ x: origin.x + axis.x * l + side1.x * s + side2.x * t, y: origin.y + axis.y * l + side1.y * s + side2.y * t, z: origin.z + axis.z * l + side1.z * s + side2.z * t });
  }
  return boxRegion(corners, view, proj);
}

/** What is nearer to the eye's plane than this is not in front of it, m. */
const NEAREST_SEEN = 0.1;

/** The stretch of a line from `origin` along `axis` (relative to the eye, ROOT axes) that lies in front of the eye, m along it; null: none does. */
export function aheadOfEye(origin: Vec3, axis: Vec3, length: number, view: ArrayLike<number>): { from: number; to: number } | null {
  const depth = (p: Vec3): number => -(view[2]! * p.x + view[6]! * p.y + view[10]! * p.z);
  const start = depth(origin) - NEAREST_SEEN;
  const slope = depth(axis);
  if (start + Math.max(0, slope * length) <= 0) return null;
  const crossing = -start / slope;
  if (start < 0) return { from: crossing, to: length };
  return { from: 0, to: start + slope * length < 0 ? crossing : length };
}

export interface VolumeItem {
  /** Distance from the eye, m (items are drawn far to near). */
  distance: number;
  draw(pass: GPURenderPassEncoder): void;
}

/** A pass that turns the emitter targets into the final half-resolution image (the pad smoke march). */
export interface VolumeCombiner {
  /** True when it has something to draw this frame. */
  active(): boolean;
  /** Render into `target` (the image) and `targetMoment` (its distances) reading the emitter colour and moment targets. */
  run(frame: FrameContext, encoder: GPUCommandEncoder, emit: ManagedTarget, moment: ManagedTarget, target: ManagedTarget, targetMoment: ManagedTarget, haveEmitters: boolean): void;
}

/**
 * THE CABIN'S REACH (round picture-stability 4, item 2: the cabin a white frame at the tower and fairing jettison). In an
 * interior view the eye is inside the craft, and the volumes - plumes, the sheath, fireballs, smoke - are gas outside
 * it; but a volume is marched from the eye to the surface each pixel shows, so where the eye stands inside a volume's
 * box (the escape tower's motor fires four to six metres over the cabin, its exhaust flowing down past the capsule)
 * the cabin's own walls, console and displays were drawn behind the gas of the metre or two of cabin air in front of
 * them: at the jettison the HDR target's median went to 1.6 pre-exposed at the exposure the cabin had (EV 8.1), every
 * pixel of the cabin under one even veil, while the meter's histogram, taken before the transparent pass, read the
 * cabin as dark as before (log-mean 0.044 pre-exposed). In an interior view the composite draws no volume on a
 * surface within VFX_CABIN_REACH of the eye (the cabin: its walls stand one to two and a half metres from a seat),
 * fading in over VFX_CABIN_FADE beyond it; through a window, where the surface is the world, the gas is drawn as it
 * is (with the metre or so of the march that lies inside the cabin, a small part of what the window shows of it).
 */
export const VFX_CABIN_REACH = 2.5;
export const VFX_CABIN_FADE = 1;

const COMPOSITE_WGSL = /* wgsl */ `
#include "vfx_common"
#include "upsample"
@group(2) @binding(0) var volumeTex: texture_2d<f32>;
@group(2) @binding(1) var momentTex: texture_2d<f32>;
/// A scene depth as the upsample counts it: beyond 'zCap' it is 'zCap', by the share 'capped' (0..1).
fn volumeZ(z: f32, zCap: f32, capped: f32) -> f32 { return mix(z, min(z, zCap), capped); }
/// The core's depth-aware 4-tap upsample, with every scene depth beyond 'zCap' counted as 'zCap' (by 'capped').
/// EVERY WEIGHT IS A CONTINUOUS FUNCTION OF THE DEPTHS IT READS (B11, vfx round 2 of 2026-12-15): the full- and the
/// half-resolution depths are drawn under the frame's jitter, and a tap cut off at a fixed difference (it was
/// step(diff, 0.25)) or a fall-back to the single nearest tap where no tap passed can flip with the jitter's phase.
/// (Measured: not what made the night lift-off blink - the arm with this upsample plain bilinear counted as many - but
/// what is drawn must not hang on such a flip.) The weights fall off as steeply as before.
fn volumeUpsample(uv: vec2f, fullDepth: f32, zCap: f32, capped: f32) -> vec4f {
  let size = vec2i(textureDimensions(volumeTex));
  let st = uv * vec2f(size) - 0.5;
  let base = floor(st);
  let f = st - base;
  let zFull = volumeZ(viewZFromDepth(fullDepth), zCap, capped);
  var sum = vec4f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let ip = clamp(vec2i(base) + o, vec2i(0), size - 1);
    let z = volumeZ(viewZFromDepth(textureLoad(sceneDepthHalfTex, ip, 0).r), zCap, capped);
    let diff = min(abs(z - zFull) / max(min(z, zFull), 1e-3), 1000.0);
    let bil = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1);
    // (The measure's switch 'updepth', stability.ts: plain bilinear, no depth read.)
    let w = select((bil + 0.01) / (1.0 + diff * 200.0), bil, (u32(vfx.misc.w) & ${STABILITY_SHADER_BITS.updepth}u) != 0u);
    sum += textureLoad(volumeTex, ip, 0) * w;
    wsum += w;
  }
  return sum / max(wsum, 1e-30);
}
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let d = textureLoad(sceneDepthTex, vec2i(in.position.xy), 0);
  let m = textureSampleLevel(momentTex, linearClamp, in.uv, 0.0).rg;
  let rayLen = length(viewRay(in.uv));
  // The image knows how far away what it shows is. Surfaces well behind that are all one background to it:
  // the ground next to the horizon (whose depth doubles from one row of pixels to the next) and the sky above
  // it are no edge for a cloud that stands in front of both, and treating them as one would draw the cloud in
  // rows of half-resolution pixels there. (By a share that grows smoothly with the image's weight: it was on or off
  // at a weight of 0.001, which the jitter moved across the cloud's rim from frame to frame.)
  let capped = smoothstep(2e-4, 2e-3, m.g);
  let zCap = 1.5 * exp2(m.r / max(m.g, 1e-6)) / rayLen;
  var v = volumeUpsample(in.uv, d, zCap, capped);
  // Along the edge of a hull the half-resolution depth is the hull's in one pixel and the background's in the
  // next: a volume that lies BEHIND the hull would be drawn over its edge (scallops at a separation, steps
  // beside a thruster): what lies behind this pixel's own surface is not drawn on it.
  if (d > 0.0) {
    if (m.g > 1e-6) {
      let surface = viewZFromDepth(d) * rayLen;
      // (Only what is clearly behind: a volume that hugs the ground is as far away as the ground is.)
      v *= 1.0 - capped * smoothstep(1.1, 1.35, exp2(m.r / m.g) / surface);
    }
    // The eye in a cabin (vfx.misc.z > 0: an interior view; round picture-stability 4, item 2): every volume is gas
    // outside the craft, and on a surface of the cabin what it would add is what it holds between the eye and that
    // surface - the cabin's air. None there; through the windows, where the surface is the world, the gas as it is.
    if (vfx.misc.z > 0.0) {
      v *= smoothstep(vfx.misc.z, vfx.misc.z + ${VFX_CABIN_FADE.toFixed(1)}, viewZFromDepth(d) * rayLen);
    }
  }
  // THE SPRAY's 'ratio' VIEW IS THE SPRAY's ALONE (sprayLight.ts): where the image holds the spray's
  // mark, its values over its own coverage of the taps, opaque. Blended as a picture (v + scene x (1 - a)), a pixel whose
  // taps held the spray all but a few ten-thousandths let the scene under it through - the sun's glitter on the sea at
  // sunset, thousands of times the card, read as the crown's own (+1 s: 1.51 of the card at 10 px).
  if (u32(vfx.spray.x + 0.5) == ${SPRAY_VIEWS.ratio}u && v.a > 1e-3 && abs(v.b / v.a - ${SPRAY_RATIO_MARK}.0) < ${(0.01 * SPRAY_RATIO_MARK).toFixed(1)}) {
    return vec4f(writeHdr(v.rgb / v.a), 1.0);
  }
  return vec4f(writeHdr(v.rgb), saturate(v.a));
}
`;

/**
 * A small depth-aware filter over the half-resolution image before it is composited: every volume is marched
 * with one jittered offset per half-resolution pixel, and what is left of that jitter after the march is a
 * sand-grain stipple on rims and in thin gas that the temporal filter does not take out (it lies inside the
 * neighbourhood it clamps to). Gas is smooth at the scale of a pixel in every photograph. A 3 x 3 binomial
 * kernel whose taps are weighted by how close their scene depth is to the centre's: across the edge of a hull
 * nothing is mixed.
 */
const DENOISE_WGSL = /* wgsl */ `
#include "vfx_common"
@group(2) @binding(0) var volumeTex: texture_2d<f32>;
@group(2) @binding(1) var momentTex: texture_2d<f32>;
fn denoiseZ(p: vec2i, zCap: f32) -> f32 {
  let d = textureLoad(sceneDepthHalfTex, p, 0).r;
  return min(select(1e7, clamp(viewZFromDepth(d), 1e-3, 1e7), d > 0.0), zCap);
}
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(volumeTex)) - 1;
  let dsize = vec2i(textureDimensions(sceneDepthHalfTex)) - 1;
  let c = vec2i(in.position.xy);
  // (Surfaces well behind what the image shows here are one background, as in the composite.)
  let mc = textureLoad(momentTex, min(c, vec2i(textureDimensions(momentTex)) - 1), 0).rg;
  var zCap = 1e7;
  if (mc.g > 1e-3) { zCap = 1.5 * exp2(mc.r / mc.g) / length(viewRay((vec2f(c) + 0.5) * vfx.half.zw)); }
  let zc = denoiseZ(min(c, dsize), zCap);
  var sum = vec4f(0.0);
  var wsum = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let p = clamp(c + vec2i(x, y), vec2i(0), size);
      let z = denoiseZ(min(p, dsize), zCap);
      let w = f32((2 - abs(x)) * (2 - abs(y))) * exp(-6.0 * abs(log2(z / zc)));
      sum += textureLoad(volumeTex, p, 0) * w;
      wsum += w;
    }
  }
  return sum / wsum;
}
`;

/** WGSL chunk "vfx_volume": the box proxy and the two outputs shared by the analytic volumes. */
const VOLUME_WGSL = /* wgsl */ `
const VOLUME_CUBE = array<u32, 36>(0u, 2u, 3u, 0u, 3u, 1u, 4u, 5u, 7u, 4u, 7u, 6u, 0u, 1u, 5u, 0u, 5u, 4u, 2u, 6u, 7u, 2u, 7u, 3u, 0u, 4u, 6u, 0u, 6u, 2u, 1u, 3u, 7u, 1u, 7u, 5u);
/// Clip position of vertex 'vi' (0..35) of the box [bmin, bmax] in the frame (origin, X, Y, Z); draw with cull mode 'front'.
fn volumeBoxVertex(vi: u32, origin: vec3f, X: vec3f, Y: vec3f, Z: vec3f, bmin: vec3f, bmax: vec3f) -> vec4f {
  let ci = VOLUME_CUBE[vi];
  let l = mix(bmin, bmax, vec3f(f32(ci & 1u), f32((ci >> 1u) & 1u), f32((ci >> 2u) & 1u)));
  return frame.viewProjUnjittered * vec4f(origin + X * l.x + Y * l.y + Z * l.z, 1.0);
}
struct VolumeRay {
  ro: vec3f,       // ray origin in the volume frame
  rd: vec3f,       // unit ray direction in the volume frame
  t0: f32,         // entry and exit distance along the ray (m); t1 <= t0: nothing to march
  t1: f32,
  uv: vec2f,       // screen UV of the fragment
}
/// The view ray of a fragment of the half-resolution volume pass, cut by the box and by this frame's scene depth.
fn volumeRay(fragPos: vec4f, origin: vec3f, X: vec3f, Y: vec3f, Z: vec3f, bmin: vec3f, bmax: vec3f) -> VolumeRay {
  var r: VolumeRay;
  r.uv = fragPos.xy * vfx.half.zw;
  let ray = viewRay(r.uv);
  let rayLen = length(ray);
  let dW = ray / rayLen;
  let tScene = viewZFromDepth(textureLoad(sceneDepthHalfTex, vec2i(fragPos.xy), 0).r) * rayLen;
  r.ro = -vec3f(dot(origin, X), dot(origin, Y), dot(origin, Z));
  r.rd = vec3f(dot(dW, X), dot(dW, Y), dot(dW, Z));
  r.rd = select(r.rd, vec3f(1e-7), abs(r.rd) < vec3f(1e-7));
  let ta = (bmin - r.ro) / r.rd;
  let tb = (bmax - r.ro) / r.rd;
  let tmn = min(ta, tb);
  let tmx = max(ta, tb);
  r.t0 = max(max(tmn.x, max(tmn.y, tmn.z)), 0.0);
  r.t1 = min(min(tmx.x, min(tmx.y, tmx.z)), tScene);
  return r;
}
struct VolumeOut {
  @location(0) color: vec4f,    // premultiplied pre-exposed radiance, a = opacity
  @location(1) moment: vec4f,   // r = weight x log2(distance), g = weight
}
fn volumeNone() -> VolumeOut { return VolumeOut(vec4f(0.0), vec4f(0.0)); }
/// Pack a marched result: 'radiance' in cd/m^2 (not pre-exposed), 'transmittance' of the volume, mean distance of what was seen.
fn volumeOut(uv: vec2f, radiance: vec3f, transmittance: f32, tMean: f32) -> VolumeOut {
  let rgb = min(radiance * frame.exposure.x, vec3f(HDR_MAX * 0.25));
  let c = vfxAtmosphere(uv, tMean, rgb, 1.0 - transmittance);
  var o: VolumeOut;
  o.color = vec4f(writeHdr(c.rgb), saturate(c.a));
  let lum = luminance(o.color.rgb);
  let mw = saturate(max(o.color.a, lum / (lum + 1.0)));
  o.moment = vec4f(mw * log2(max(tMean, 1e-3)), mw, 0.0, 0.0);
  return o;
}
`;

/**
 * Render pipeline of an analytic volume: box proxy (36 vertices per instance), drawn into the two volume targets.
 * Added to the feature's set (common.ts): created ahead with the others, used by frames that asked `drawable()`.
 */
export function createVolumePipeline(ctx: RenderContext, common: VfxCommon, label: string, wgsl: string, layout: GPUBindGroupLayout): Tracked<GPURenderPipeline> {
  const over: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
  const add: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
  return common.pipes.add((moduleOf) => {
    const module = moduleOf(label, wgsl);
    return ctx.device.createRenderPipeline({
      label,
      layout: ctx.device.createPipelineLayout({ label, bindGroupLayouts: [ctx.frameBindGroupLayout, common.layout, layout] }),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float', blend: over }, { format: 'rg16float', blend: add }] },
      primitive: { topology: 'triangle-list', cullMode: 'front' },
    });
  });
}

export class VolumePass {
  readonly emit: ManagedTarget;
  readonly moment: ManagedTarget;
  readonly combined: ManagedTarget;
  readonly combinedMoment: ManagedTarget;
  /** The image after the depth-aware filter (what is composited and what the particles read). */
  readonly filtered: ManagedTarget;
  private readonly denoise: Tracked<GPURenderPipeline>;
  /** 1 x 1 stand-in for the image and its distances in frames without volumes. */
  private readonly empty: GPUTextureView;
  private readonly compositeLayout: GPUBindGroupLayout;
  private readonly composite: Tracked<GPURenderPipeline>;
  private groups: { emit: GPUBindGroup; combined: GPUBindGroup; filteredEmit: GPUBindGroup; filteredCombined: GPUBindGroup } | null = null;
  private groupVersion = -1;
  private result: 'none' | 'emit' | 'combined' = 'none';
  private readonly ceiling: Tracked<GPURenderPipeline>;
  /** Volumes drawn in the last frame. */
  drawn = 0;

  constructor(
    private readonly ctx: RenderContext,
    private readonly common: VfxCommon,
  ) {
    const core = common.core;
    ctx.shaders.register('vfx_volume', VOLUME_WGSL);
    this.emit = core.createTarget('vfx.volume.emit', 'rgba16float', 0.5);
    this.moment = core.createTarget('vfx.volume.moment', 'rg16float', 0.5);
    this.combined = core.createTarget('vfx.volume.combined', 'rgba16float', 0.5);
    this.combinedMoment = core.createTarget('vfx.volume.combinedMoment', 'rg16float', 0.5);
    this.filtered = core.createTarget('vfx.volume.filtered', 'rgba16float', 0.5);
    this.empty = core.createTextureChecked({ label: 'vfx.volume.empty', format: 'rgba16float', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }).createView();
    this.compositeLayout = ctx.device.createBindGroupLayout({
      label: 'vfx.composite',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.composite = addFullscreenPipeline(common.pipes.add, ctx, {
      label: 'vfx.composite',
      fragment: COMPOSITE_WGSL,
      layouts: [common.layout, this.compositeLayout],
      targets: [{ format: RENDER_FORMATS.hdr, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }],
      depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'always' },
    });
    this.denoise = addFullscreenPipeline(common.pipes.add, ctx, { label: 'vfx.volume.denoise', fragment: DENOISE_WGSL, layouts: [common.layout, this.compositeLayout], targets: [{ format: 'rgba16float' }] });
    // Blending adds to what is already in the HDR target, and the sum of two values below HDR_MAX can exceed
    // it. A fullscreen 'min' blend against HDR_MAX after the feature's last transparent draw restores the limit.
    this.ceiling = addFullscreenPipeline(common.pipes.add, ctx, {
      label: 'vfx.ceiling',
      fragment: /* wgsl */ `@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f { return vec4f(HDR_MAX, HDR_MAX, HDR_MAX, 1.0); }`,
      targets: [
        {
          format: RENDER_FORMATS.hdr,
          blend: { color: { operation: 'min', srcFactor: 'one', dstFactor: 'one' }, alpha: { operation: 'min', srcFactor: 'one', dstFactor: 'one' } },
          writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
        },
      ],
      depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'always' },
    });
  }

  /** Clamp the HDR target to HDR_MAX (after the last blended draw of the feature). */
  drawCeiling(pass: GPURenderPassEncoder): void {
    pass.setPipeline(this.ceiling.get());
    pass.draw(3);
  }

  /** True when the half-resolution image holds something this frame. */
  get hasImage(): boolean {
    return this.result !== 'none';
  }

  /**
   * The half-resolution image of this frame and the distances of what it shows (r = weight x log2(distance),
   * g = weight), for what is drawn after it (particles). Valid after `run`; `version` changes when a view does.
   */
  get image(): { color: GPUTextureView; moment: GPUTextureView; version: number } {
    if (this.result === 'combined') return { color: this.filtered.view, moment: this.combinedMoment.view, version: 4 * (this.filtered.version + this.combinedMoment.version) + 1 };
    if (this.result === 'emit') return { color: this.filtered.view, moment: this.moment.view, version: 4 * (this.filtered.version + this.moment.version) + 2 };
    return { color: this.empty, moment: this.empty, version: 0 };
  }

  /** Size of the half-resolution targets in this frame (valid from prepare on). */
  get size(): [number, number] {
    return this.emit.size;
  }

  /** preTransparent: draw the volumes, then let the combiner (smoke) finish the image. */
  run(frame: FrameContext, encoder: GPUCommandEncoder, items: VolumeItem[], combiner: VolumeCombiner | null): void {
    this.drawn = items.length;
    const combine = combiner !== null && combiner.active();
    if (items.length === 0 && !combine) {
      this.result = 'none';
      return;
    }
    if (items.length > 0) {
      items.sort((a, b) => b.distance - a.distance);
      const pass = encoder.beginRenderPass({
        label: 'vfx.volumes',
        colorAttachments: [
          { view: this.emit.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          { view: this.moment.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
        ],
        timestampWrites: this.ctx.perf.gpuPass('vfx.volumes') as GPURenderPassTimestampWrites | undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setBindGroup(1, this.common.bindGroup());
      for (const item of items) item.draw(pass);
      pass.end();
    }
    if (combine) {
      combiner.run(frame, encoder, this.emit, this.moment, this.combined, this.combinedMoment, items.length > 0);
      this.result = 'combined';
    } else {
      this.result = 'emit';
    }
    const groups = this.bindGroups();
    const pass = encoder.beginRenderPass({
      label: 'vfx.volume.denoise',
      colorAttachments: [{ view: this.filtered.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      timestampWrites: this.ctx.perf.gpuPass('vfx.volume.denoise') as GPURenderPassTimestampWrites | undefined,
    });
    pass.setPipeline(this.denoise.get());
    pass.setBindGroup(0, frame.frameBindGroup);
    pass.setBindGroup(1, this.common.bindGroup());
    pass.setBindGroup(2, this.result === 'emit' ? groups.emit : groups.combined);
    pass.draw(3);
    pass.end();
  }

  private bindGroups(): NonNullable<VolumePass['groups']> {
    const v = this.emit.version + this.combined.version + this.moment.version + this.combinedMoment.version + this.filtered.version;
    if (!this.groups || v !== this.groupVersion) {
      this.groupVersion = v;
      const mk = (view: GPUTextureView, moment: GPUTextureView): GPUBindGroup =>
        this.ctx.device.createBindGroup({ label: 'vfx.composite', layout: this.compositeLayout, entries: [{ binding: 0, resource: view }, { binding: 1, resource: moment }] });
      this.groups = {
        emit: mk(this.emit.view, this.moment.view),
        combined: mk(this.combined.view, this.combinedMoment.view),
        filteredEmit: mk(this.filtered.view, this.moment.view),
        filteredCombined: mk(this.filtered.view, this.combinedMoment.view),
      };
    }
    return this.groups;
  }

  /** The composite reads the filtered image (the game) or, false, the image before the filter (VfxDebug.setVolumeDenoise: the A/B of B11). */
  denoised = true;

  /** drawTransparent: blend the half-resolution image into the HDR target. */
  draw(pass: GPURenderPassEncoder): void {
    if (this.result === 'none') return;
    const groups = this.bindGroups();
    pass.setPipeline(this.composite.get());
    pass.setBindGroup(1, this.common.bindGroup());
    if (this.denoised) pass.setBindGroup(2, this.result === 'emit' ? groups.filteredEmit : groups.filteredCombined);
    else pass.setBindGroup(2, this.result === 'emit' ? groups.emit : groups.combined);
    pass.draw(3);
  }

  dispose(): void {
    this.emit.destroy();
    this.moment.destroy();
    this.combined.destroy();
    this.combinedMoment.destroy();
    this.filtered.destroy();
  }
}
