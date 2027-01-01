/**
 * GPU side of auto-exposure: a compute pass builds three 256-bin log-luminance histograms of the HDR scene
 * (every 4th pixel in x and y, luminance above the absolute floor): geometry (depth != 0), geometry within
 * INTERIOR_RANGE of the eye, and the sky pixels up to SKY_METER_MAX (what an interior view sees of the
 * daylight sky through its windows). The bins are read back asynchronously and evaluated
 * on the CPU by the rules in exposure.ts.
 *
 * THE SOLAR DISC AS THE PICTURE SHOWS IT (round picture-stability, request core-12, B07). The same pass tests
 * DISC_SAMPLES points of the solar disc (a Vogel disc, as the flare's visibility test) against the frame's own
 * depth ('scene.depth', with the frame's jittered projection, as it was rasterised). The depth settles a point where it
 * is the sky's (seen) or a far terrain's (hidden). It settles nothing where the point is outside the frame or behind
 * something nearer than DISC_NEAR_OCCLUDER: a craft, a tower, a cabin hide the disc from the eye and not the sun from
 * the scene, and the ground underfoot is as near as they are, with the sun up as with the sun far under it. With no
 * point settled the share is the one the reference spheres leave (`sunVisibilityAt`, frame/math.ts), less what far ground
 * keeps from the eye in the shadow maps (`starBehindGround`): the two that light a craft there. (Mountains at the limb stand
 * kilometres over their body's sphere, and a craft in a low orbit is dark for as long as they hide the star.)
 * The counts ride with the histograms and `discVisibility()` gives the share seen, for the meter only: where a body's
 * terrain is lower than its mean sphere the picture shows the disc before the sphere test lets it rise, and the meter
 * sat at the dark floor while the disc and its glare were drawn (a white frame at a lunar sunrise from orbit, 13 EV
 * in a second when the sphere let the sun up).
 *
 * THE SUNLIT SHARE OF THE FRAME (round picture-stability 3; METER2 rule 8 (b) weighs by it): every geometry pixel the
 * histogram counts also adds the share of its light that the sun's beam gives it, as the lighting wrote it
 * ('scene.sunLit'). Not derived from luminance: city lights, lamps and the ground a flame lights are as bright as
 * sunlit ground at night and count nothing here (`MeterInput.sunLitFraction`).
 *
 * WHAT THE EFFECTS DRAW (round picture-stability 3, B09 by day): each sampled pixel's luminance is kept from this
 * pass, and after the transparent pass a second dispatch (`afterTransparent`, 'core.histogramDrawn') bins the
 * samples of the told emitter's region that the transparents made DRAWN_GAIN times as bright and more, by their
 * luminance as shown (`MeterInput.histogramDrawn`): METER2 rules 4 and 7 take an emitter's share and level from it.
 * The readback is copied after that dispatch, with the rest of the frame's counts (one read, as before).
 */
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import type { Perf } from '../perf';
import type { CoreShaderLibrary, Tracked } from '../shaders/library';
import { MATERIAL_ID } from '@/core/contracts/render';
import { createSceneBindings, type SceneBindings } from '../sceneBindings';
import { adaptEv100, adaptEv100StoppingDownSlowly, CUT_HOLD_SECONDS, CUT_SECONDS, EV_DARK_FLOOR, METER2_STOP_DOWN_GAP_EV, starRises, lightRises, HISTOGRAM_BINS, HISTOGRAM_MIN_LOG2, HISTOGRAM_RANGE_LOG2, INTERIOR_RANGE, LUMINANCE_FLOOR, meterExposure, outsideHints, panesHints, panesLevel, SKY_METER_MAX, smallEmitterInFrame, type MeterInput, type MeterResult } from './exposure';
import { DEFAULT_LOOK } from './tonemap';

/** Histograms in the buffer: geometry, near geometry, sky. */
const SECTIONS = 3;
/** After them, the solar disc's counts: the points the frame's depth settled, those of them seen, and 1 where far ground keeps the star from the eye. */
const DISC_WORDS = 3;
/**
 * Then one word: the metered geometry pixels' sunlit shares summed, in 1/SUN_LIT_UNIT (round picture-stability 3).
 * Each pixel the histogram counts adds the share of its light that the sun's beam gives it, as the lighting wrote it
 * ('scene.sunLit', lighting/deferred.ts SUN_LIT_FORMAT); summed in the workgroup first (one global add a workgroup).
 */
const SUN_LIT_WORDS = 1;
export const SUN_LIT_UNIT = 255;
/**
 * Then one word: THE CABIN's SAMPLES (round picture-stability 9): with the two exposures on, the sampled
 * pixels whose G-buffer material is MATERIAL_ID.interior, every one (those under the luminance floor too), so that the
 * outside's samples are the sampled pixels less these. Such a sample is binned at the cabin's true luminance (the HDR
 * value over the frame's exposure times the cabin's gain, `MeterMode`), into the geometry histogram and the near one
 * (which is then the cabin's: the depth test against INTERIOR_RANGE is not used), and adds no sunlit share. 0 with them off.
 */
const CABIN_WORDS = 1;
/**
 * Then a fourth histogram: WHAT THE EFFECTS DRAW (round picture-stability 3, B09 by day; the lead's word: an emitter's
 * extent and luminance for the meter are those of what is drawn). After the transparent pass the sampled pixels of the
 * frame's region of the largest emitter told to the meter (EmissiveHint.region) are binned by their luminance as shown
 * where the transparent pass made them DRAWN_GAIN times as bright as the histogram pass found them, or more: the
 * emitter as the frame draws it - its shock layer, its glow and envelope, its flame - over whatever lies behind it.
 * In an interior view the region is the frame, and what stands within INTERIOR_RANGE is left out: the cabin itself.
 */
const DRAWN_OFFSET = HISTOGRAM_BINS * SECTIONS + DISC_WORDS + SUN_LIT_WORDS + CABIN_WORDS;
export const DRAWN_GAIN = 1.25;
/** Then a fifth: the geometry once more, water without what it mirrors of the sun and the moons (`MeterInput.histogramScene`). */
const SCENE_OFFSET = DRAWN_OFFSET + HISTOGRAM_BINS;
const BUFFER_BYTES = (SCENE_OFFSET + HISTOGRAM_BINS) * 4;

/**
 * THE READBACK OF THE COUNTS (round picture-stability 4, item 4). Round 3 found the tonemap and exposure line's
 * excess over its 0.2 ms (0.31 at p99, the tonemap's p50 0.041) to be a stall of the canvas pass in about one frame
 * in a hundred while the meter reads its counts back, not the GPU work of either pass. How the frame's counts come
 * back, in the live loop (a frame-exact capture, in deterministic mode, reads every frame at once as before, so that
 * the reference images' metering is the same to the bit):
 *   on        the copy and the read at all (off: the histogram pass runs and the meter keeps what it last read; the
 *             perf A/B's switch `meterReadback`);
 *   every     the counts of one frame in `every` are copied for the read (the pass runs every frame);
 *   mapDelay  frames between a copy's submission and its `mapAsync`: a map asked for later is asked for work the GPU
 *             has finished, and waits on no frame.
 */
export interface MeterReadback {
  on: boolean;
  every: number;
  mapDelay: number;
}
/**
 * The live loop's readback (round picture-stability 5, item 3; the lead's word: the default if it meets the line): ONE
 * FRAME IN THREE COPIED, ITS MAP ASKED FOR TWO FRAMES LATE. Measured on one page on a quiet machine (core.perf.spec.ts,
 * class gpu-quiet, the ballast on, off/on/off/on): the tonemap + exposure line 0.060 ms p99 reading every frame and 0.059
 * with this cadence, both under its 0.2 ms (the 0.31 of rounds 2 and 3 was measured in class gpu on a loaded machine).
 * Replayed on recorded flights (the meter's input of every frame, the histograms as the cadence has them): the one-second
 * changes of the exposure within 0.016 EV of reading every frame, the exposure within 0.10 EV frame by frame.
 */
export const METER_READBACK_DEFAULT: Readonly<MeterReadback> = { on: true, every: 3, mapDelay: 2 };
/** Deterministic mode (a frame-exact capture, the reference images): every frame's counts copied and mapped at once. */
export const METER_READBACK_EXACT: Readonly<MeterReadback> = { on: true, every: 1, mapDelay: 0 };
/** Reads copied and not yet arrived, at most, beyond the delay's: the staging buffers of the ring. */
const READS_IN_FLIGHT = 3;

/** Over how long an emitter's level in a cabin's windows is judged: a pulse, or a train of them, that leaves a quarter of it free passes unheard, and a glow that rises is followed a second late. */
const PANES_SECONDS = 1.5;
/**
 * How the pass sorts its samples: `twoExposures` - a sample whose G-buffer material is
 * MATERIAL_ID.interior is the cabin's (CABIN_WORDS); `cabinGain` - the cabin's exposure over the frame's, with which the
 * cabin's light is pre-exposed (FrameContext.cabinExposure / exposure).
 */
export interface MeterMode {
  twoExposures: boolean;
  cabinGain: number;
}
/** The frame's region (0..1 of its width and height, from the top left) of the emitter whose drawing is measured. */
export interface DrawnRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** Points of the solar disc the meter tests. */
export const DISC_SAMPLES = 64;
/** What stands nearer than this (m) in front of the disc says nothing about the sun (the craft, a tower, the cabin, the ground underfoot). */
export const DISC_NEAR_OCCLUDER = 4000;
/**
 * Readbacks of the disc's counts summed for its share (round picture-stability 2): the jitter's cycle. Where the disc
 * grazes a skyline a point of it falls on one side or the other by the jitter's phase, and since the meter's sun is
 * the picture's share (renderer.ts) a lunar sunrise from orbit flipped the target between 8.9 and 11.3 on every
 * other frame while the disc came out of the terrain (one point of 64 seen, then none). Summed over the cycle the
 * share is the cycle's.
 */
export const DISC_CYCLE = 8;

const STRIDE = 4;

const histogramWgsl = (shadowBindings: string): string => /* wgsl */ `
#include "frame"
#include "shadows"
${shadowBindings}
struct Histogram { bins: array<atomic<u32>, ${SCENE_OFFSET + HISTOGRAM_BINS}> }
@group(1) @binding(0) var<storage, read_write> histogram: Histogram;
@group(1) @binding(1) var hdrTex: texture_2d<f32>;
@group(1) @binding(2) var depthTex: texture_depth_2d;
@group(1) @binding(3) var sunLitTex: texture_2d<f32>;
/// Each sampled pixel's luminance as the histogram pass found it (cd/m^2), row by row of samples: the drawn pass's 'before'.
@group(1) @binding(4) var<storage, read_write> before: array<f32>;
/// The drawn pass's region of samples: x0, y0, width, height.
@group(1) @binding(5) var<uniform> drawnRegion: vec4u;
/// The G-buffer's material (RT2: b = id / 255), for the two exposures' cabin samples.
@group(1) @binding(6) var materialTex: texture_2d<f32>;
/// x = 1 with the two exposures on, y = the cabin's exposure over the frame's, z = 1 in an interior view.
@group(1) @binding(7) var<uniform> meterMode: vec4f;
const DISC = ${HISTOGRAM_BINS * SECTIONS}u;
const SUN_LIT = DISC + ${DISC_WORDS}u;
const CABIN = SUN_LIT + ${SUN_LIT_WORDS}u;
const DRAWN = ${DRAWN_OFFSET}u;
const SCENE = ${SCENE_OFFSET}u;
var<workgroup> sunLitLocal: atomic<u32>;
var<workgroup> cabinLocal: atomic<u32>;

/// Samples a row (the pitch of 'before').
fn samplePitch(size: vec2u) -> u32 { return (size.x + ${STRIDE - 1}u) / ${STRIDE}u; }
fn binOf(lum: f32) -> u32 {
  return u32(clamp((log2(lum) - (${HISTOGRAM_MIN_LOG2}.0)) / ${HISTOGRAM_RANGE_LOG2}.0 * ${HISTOGRAM_BINS}.0, 0.0, ${HISTOGRAM_BINS - 1}.0));
}

/// The solar disc against the frame's depth: one point a thread (a Vogel disc of ${DISC_SAMPLES}).
@compute @workgroup_size(${DISC_SAMPLES})
fn disc(@builtin(local_invocation_index) li: u32) {
  let s = frame.sunDir.xyz;
  let rs = frame.sunDir.w;
  if (rs <= 0.0 || frame.counts.w == 0xffffffffu) { return; }
  if (li == 0u && starBehindGround(vec3f(0.0))) { atomicStore(&histogram.bins[DISC + 2u], 1u); }
  let a = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(s.z) > 0.9);
  let e1 = normalize(cross(s, a));
  let e2 = cross(s, e1);
  let r = sqrt((f32(li) + 0.5) / ${DISC_SAMPLES}.0) * rs;
  let phi = f32(li) * 2.39996323;
  let d = normalize(s + (e1 * cos(phi) + e2 * sin(phi)) * tan(r));
  let c = frame.viewProj * vec4f(d, 0.0);
  if (c.w <= 0.0) { return; }
  let ndc = c.xy / c.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) { return; }
  let depth = textureLoad(depthTex, vec2i(uv * vec2f(textureDimensions(depthTex))), 0);
  // (The distance along the ray, from the depth's view distance.)
  if (depth != 0.0 && viewZFromDepth(depth) / max(dot(d, frame.cameraForward.xyz), 1e-4) < ${DISC_NEAR_OCCLUDER}.0) { return; }
  atomicAdd(&histogram.bins[DISC], 1u);
  if (depth == 0.0) { atomicAdd(&histogram.bins[DISC + 1u], 1u); }
}

/// One sampled pixel (sample s, pixel p) into the histograms; returns its sunlit share in 1/${SUN_LIT_UNIT} (metered
/// geometry only, else 0) and 1 for a cabin sample (the two exposures; else 0).
fn meterPixel(s: vec2u, p: vec2u, size: vec2u) -> vec2u {
  let d = textureLoad(depthTex, p, 0);
  // A cabin sample: with the two exposures on, geometry whose material is MATERIAL_ID.interior. Its
  // light is pre-exposed by the cabin's exposure, the frame's times meterMode.y.
  var cabin = false;
  if (meterMode.x > 0.5 && d != 0.0) { cabin = u32(textureLoad(materialTex, p, 0).b * 255.0 + 0.5) == ${MATERIAL_ID.interior}u; }
  // Absolute luminance in cd/m^2 (the target is pre-exposed).
  let lum = luminance(writeHdr(textureLoad(hdrTex, p, 0).rgb)) / (frame.exposure.x * select(1.0, meterMode.y, cabin));
  before[s.y * samplePitch(size) + s.x] = lum;
  let isCabin = select(0u, 1u, cabin);
  if (!(lum >= ${LUMINANCE_FLOOR})) { return vec2u(0u, isCabin); }
  let b = binOf(lum);
  if (d == 0.0) {
    // Sky: never metered as lit geometry. Counted apart for what a cabin's windows show of a daylight sky
    // (black space is under the floor; the solar disc and its glare are over the limit).
    if (lum <= ${SKY_METER_MAX}.0) { atomicAdd(&histogram.bins[${2 * HISTOGRAM_BINS}u + b], 1u); }
    return vec2u(0u);
  }
  atomicAdd(&histogram.bins[b], 1u);
  let light = textureLoad(sunLitTex, p, 0).rg;
  let scene = lum * (1.0 - light.g);
  if (scene >= ${LUMINANCE_FLOOR}) { atomicAdd(&histogram.bins[SCENE + binOf(scene)], 1u); }
  // The near histogram: the geometry within INTERIOR_RANGE, or with the two exposures on the cabin's samples.
  if (select(viewZFromDepth(d) < ${INTERIOR_RANGE}.0, cabin, meterMode.x > 0.5)) { atomicAdd(&histogram.bins[${HISTOGRAM_BINS}u + b], 1u); }
  if (cabin) { return vec2u(0u, 1u); }
  return vec2u(u32(round(saturate(light.r) * ${SUN_LIT_UNIT}.0)), 0u);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32) {
  let size = textureDimensions(hdrTex);
  let p = id.xy * ${STRIDE}u + vec2u(${STRIDE >> 1}u);
  var counts = vec2u(0u);
  if (p.x < size.x && p.y < size.y) { counts = meterPixel(id.xy, p, size); }
  if (counts.x > 0u) { atomicAdd(&sunLitLocal, counts.x); }
  if (counts.y > 0u) { atomicAdd(&cabinLocal, counts.y); }
  workgroupBarrier();
  if (li == 0u) {
    let n = atomicLoad(&sunLitLocal);
    if (n > 0u) { atomicAdd(&histogram.bins[SUN_LIT], n); }
    let c = atomicLoad(&cabinLocal);
    if (c > 0u) { atomicAdd(&histogram.bins[CABIN], c); }
  }
}

/// After the transparent pass: the samples of the region that it made ${DRAWN_GAIN} times as bright and more, by their luminance as shown.
@compute @workgroup_size(8, 8)
fn drawn(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= drawnRegion.z || id.y >= drawnRegion.w) { return; }
  let s = drawnRegion.xy + id.xy;
  let size = textureDimensions(hdrTex);
  let p = s * ${STRIDE}u + vec2u(${STRIDE >> 1}u);
  if (p.x >= size.x || p.y >= size.y) { return; }
  // From a cabin: what its windows show, not what the glass of its instruments and screens mirrors.
  let d = textureLoad(depthTex, p, 0);
  if (meterMode.z > 0.5 && d != 0.0 && viewZFromDepth(d) < ${INTERIOR_RANGE}.0) { return; }
  let lum = luminance(writeHdr(textureLoad(hdrTex, p, 0).rgb)) / frame.exposure.x;
  if (!(lum >= ${LUMINANCE_FLOOR}) || !(lum > before[s.y * samplePitch(size) + s.x] * ${DRAWN_GAIN})) { return; }
  atomicAdd(&histogram.bins[DRAWN + binOf(lum)], 1u);
}
`;

/** The disc's counts of one or more readbacks: the points the frame's depth settled, and of those seen. */
export interface DiscCounts {
  settled: number;
  seen: number;
  /** The share of these readbacks, 0..1, in which far ground kept the star from the eye. */
  hidden: number;
}

/**
 * The share of the solar disc the picture shows, from the meter's counts: the points the depth settled speak for those a
 * craft or the frame's edge hides; with none, what lights a craft at the eye (`starShareOf`).
 */
export function discVisibilityOf(c: DiscCounts | null, spheres: number): number {
  return c && c.settled > 0 ? c.seen / c.settled : starShareOf(c, spheres);
}

/** How much of the star's disc lights what stands at the eye: `spheres`, the share the bodies' reference spheres leave, and nothing in the shadow of far ground. */
export function starShareOf(c: DiscCounts | null, spheres: number): number {
  return c ? spheres * (1 - c.hidden) : spheres;
}

/** The disc's counts of several readbacks, summed (null for none). */
export function sumDiscCounts(ring: readonly DiscCounts[]): DiscCounts | null {
  if (ring.length === 0) return null;
  const s: DiscCounts = { settled: 0, seen: 0, hidden: 0 };
  for (const c of ring) {
    s.settled += c.settled;
    s.seen += c.seen;
    s.hidden += c.hidden / ring.length;
  }
  return s;
}

export class ExposureMeter {
  private readonly layout: GPUBindGroupLayout;
  private readonly shadows: SceneBindings;
  private shadowsVersion = -1;
  private readonly pipeline: Tracked<{ histogram: GPUComputePipeline; disc: GPUComputePipeline; drawn: GPUComputePipeline }>;
  private readonly buffer: GPUBuffer;
  /** Each sampled pixel's luminance from the histogram pass (the drawn pass's 'before'), and the drawn pass's region of samples. */
  private before: GPUBuffer | null = null;
  private readonly region: GPUBuffer;
  /** MeterMode for the pass: x = two exposures, y = the cabin's gain; z = an interior view. */
  private readonly mode: GPUBuffer;
  private material: GPUTextureView | null = null;
  /** The cabin's samples in the last read back (CABIN_WORDS; 0 with the two exposures off). */
  private cabinSamples = 0;
  /** What the effects drew in the last read back (the fourth histogram). */
  private histogramDrawn = new Uint32Array(HISTOGRAM_BINS);
  /** The histogram pass ran this frame and the readback is still to be copied (afterTransparent). */
  private ranThisFrame = false;
  private disc: DiscCounts | null = null;
  /** The last DISC_CYCLE readbacks of the disc's counts (summed into `disc`). */
  private discRing: DiscCounts[] = [];
  private readonly free: GPUBuffer[] = [];
  private inFlight = 0;
  private group: GPUBindGroup | null = null;
  private hdr: GPUTextureView | null = null;
  private depth: GPUTextureView | null = null;
  private sunLitView: GPUTextureView | null = null;
  /** The share of the frame that is sunlit geometry, as the last histogram read back counted it (round picture-stability 3). */
  private sunLitFraction = 0;
  private pendingRead: PendingRead | null = null;
  /** Reads copied and submitted whose map is not asked for yet (MeterReadback.mapDelay), oldest first. */
  private readonly waiting: (PendingRead & { age: number })[] = [];
  private readback: MeterReadback = { ...METER_READBACK_DEFAULT };
  /** False in deterministic mode: every frame's counts are read at once. */
  private live = true;
  private readFrame = 0;
  /** Reads under way, and the count of restarts: a read started before a restart is dropped when it arrives. */
  private readonly reads = new Set<Promise<void>>();
  private generation = 0;
  private histogram = new Uint32Array(HISTOGRAM_BINS);
  private histogramNear = new Uint32Array(HISTOGRAM_BINS);
  private histogramScene = new Uint32Array(HISTOGRAM_BINS);
  private histogramSky = new Uint32Array(HISTOGRAM_BINS);
  private sampleCount = 1;
  private input: MeterInput | null = null;
  private emitterHeld = 0;
  /** METER2, rule 5: the meter's prior of about a second ago, and whether the light itself is rising. */
  private lightSlow: number | null = null;
  private lightRising = false;
  /** The same of the star alone, in EV: its first light over a limb or a ridge (`starRises`). */
  private starSlow: number | null = null;
  private starRising = false;
  /** Far ground keeps the star from the eye: its first light is over twenty stops brighter, and every frame is read for it. */
  private starHeld = false;
  /** The kind of the view metered last, how many cuts there have been, and at which of them the last counts were taken. */
  private kind: MeterInput['kind'] | null = null;
  private view = 0;
  private countedView = 0;
  /** Seconds left of a cut (CUT_SECONDS), and of the wait for its first counts. */
  private cutLeft = 0;
  private holdLeft = 0;
  /** The levels of an emitter in a cabin's windows over the last PANES_SECONDS, cd/m^2, each with its age. */
  private panes: { level: number; age: number }[] = [];
  private result: MeterResult = { targetEv100: 0, litFraction: 0, histogramWeight: 0, evHistogram: 0, evPrior: 0, outsideFraction: 0, evOutside: 0, outsideWeight: 0, sunlitFloor: 0, farLevel: 0, farWeight: 0, incident: 0, incidentEv: 0 };
  private sunVis = 1;

  constructor(
    private readonly ctx: RenderContext,
    shaders: CoreShaderLibrary,
  ) {
    const device = ctx.device;
    this.shadows = createSceneBindings(ctx, 1, 8, ['shadow']);
    this.layout = device.createBindGroupLayout({
      label: 'core.histogram',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        ...this.shadows.layoutEntries,
      ],
    });
    this.region = device.createBuffer({ label: 'core.histogramDrawnRegion', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.mode = device.createBuffer({ label: 'core.histogramMode', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.buffer = device.createBuffer({ label: 'core.histogram', size: BUFFER_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    // One module, two entry points: the histograms and the solar disc (both created ahead with the core's).
    this.pipeline = shaders.tracked(() => {
      const module = shaders.createModule('core.histogram', histogramWgsl(this.shadows.wgsl));
      const layout = device.createPipelineLayout({ bindGroupLayouts: [ctx.frameBindGroupLayout, this.layout] });
      return {
        histogram: device.createComputePipeline({ label: 'core.histogram', layout, compute: { module, entryPoint: 'main' } }),
        disc: device.createComputePipeline({ label: 'core.histogramDisc', layout, compute: { module, entryPoint: 'disc' } }),
        drawn: device.createComputePipeline({ label: 'core.histogramDrawn', layout, compute: { module, entryPoint: 'drawn' } }),
      };
    });
  }

  /** The share of the solar disc the last metered picture shows; `spheres`: the share the bodies' reference spheres leave. */
  discVisibility(spheres: number): number {
    return discVisibilityOf(this.disc, spheres);
  }

  /** `FrameContext.sunShare`: how much of the disc lights what stands at the eye. */
  starShare(spheres: number): number {
    const share = starShareOf(this.disc, spheres);
    this.starHeld = share < spheres;
    return share;
  }

  /** The stage's tracked pipelines, for `shaders.warm`. */
  pipelines(): Tracked<unknown>[] {
    return [this.pipeline];
  }

  /**
   * Target EV100 for this frame from the most recent histogram that has been read back. `twoExposures`:
   * an interior view is metered as two - the outside (the result) and the cabin (`MeterResult.cabin`), from the pass's
   * cabin samples (`MeterInput.cabinSamples`).
   */
  evaluate(input: Omit<MeterInput, 'histogram' | 'histogramNear' | 'histogramScene' | 'histogramSky' | 'histogramDrawn' | 'sampleCount' | 'emitterHeldSeconds' | 'sunLitFraction' | 'cabinSamples'>, dt = 0, twoExposures = false): MeterResult {
    this.sunVis = input.sunVisibility;
    this.cutLeft = Math.max(0, this.cutLeft - dt);
    this.holdLeft = this.countedView === this.view ? 0 : Math.max(0, this.holdLeft - dt);
    if (this.kind !== null && this.kind !== input.kind) {
      this.view++;
      this.cutLeft = CUT_SECONDS;
      this.holdLeft = this.kind === 'interior' || input.kind === 'interior' ? CUT_HOLD_SECONDS : 0;
    }
    this.kind = input.kind;
    const inside = input.kind === 'interior';
    const two = twoExposures && inside;
    // (An emitter in a cabin's windows is what the frame drew there.)
    const emissive = inside ? [...(input.emissive ?? []), ...panesHints(this.histogramDrawn, this.sampleCount, this.lastingInPanes(panesLevel(this.histogramDrawn, this.sampleCount), dt))] : input.emissive;
    // How long a small emitter has stood in the frame (METER2, rule 3): it earns the exposure by lasting, and
    // loses what it earned at the same rate while it is gone (a train of pulses earns nothing). (With two exposures the
    // outside's hints: those the panes tell, over the outside's samples.)
    const outsideScale = this.sampleCount / Math.max(1, this.sampleCount - Math.min(this.sampleCount, this.cabinSamples));
    const small = smallEmitterInFrame(two ? outsideHints(emissive, outsideScale) : emissive);
    this.emitterHeld = small ? this.emitterHeld + Math.max(0, dt) : Math.max(0, this.emitterHeld - Math.max(0, dt));
    this.input = { ...input, emissive, emitterHeldSeconds: this.emitterHeld, histogram: this.histogram, histogramNear: this.histogramNear, histogramScene: this.histogramScene, histogramSky: this.histogramSky, histogramDrawn: this.histogramDrawn, sampleCount: this.sampleCount, sunLitFraction: this.sunLitFraction, ...(two ? { cabinSamples: this.cabinSamples } : {}) };
    this.result = meterExposure(this.input);
    // Whether the light itself is rising (METER2, rule 5): then the exposure follows it as it always did.
    const light = lightRises(this.lightSlow, this.result.evPrior, dt);
    this.lightSlow = light.slow;
    this.lightRising = light.rising;
    const star = starRises(this.starSlow, input.sunIlluminance * input.sunVisibility, dt);
    this.starSlow = star.slow;
    this.starRising = star.rising;
    return this.result;
  }

  /**
   * A copy of what the last evaluation metered (the three histograms as plain arrays): with it the meter's
   * rules can be replayed outside the page (`meterExposure(input)`), on a recorded scene.
   */
  inputSnapshot(): MeterInput | null {
    const m = this.input;
    if (!m) return null;
    return { ...m, emissive: m.emissive ? m.emissive.map((e) => ({ ...e })) : undefined, ...(m.lit ? { lit: m.lit.map((h) => ({ ...h })) } : {}), histogram: Array.from(m.histogram), histogramNear: Array.from(m.histogramNear), ...(m.histogramScene ? { histogramScene: Array.from(m.histogramScene) } : {}), ...(m.histogramSky ? { histogramSky: Array.from(m.histogramSky) } : {}), ...(m.histogramDrawn ? { histogramDrawn: Array.from(m.histogramDrawn) } : {}) } as MeterInput;
  }

  /** The view has just been cut to: the exposure stands on the target. */
  get cutting(): boolean {
    return this.cutLeft > 0;
  }

  /** The counts are still those of another view, so the exposure of this one is not known: its picture is not to be shown yet. */
  get uncounted(): boolean {
    return this.holdLeft > 0;
  }

  /** The temporal sequences start again (a frame-exact capture): what a small emitter has earned by lasting is forgotten, and the next view is no cut. */
  restartSequence(): void {
    this.kind = null;
    this.cutLeft = 0;
    this.holdLeft = 0;
    this.panes = [];
    this.emitterHeld = 0;
    this.lightSlow = null;
    this.lightRising = false;
    this.starSlow = null;
    this.starRising = false;
  }

  /**
   * The level that an emitter in a cabin's windows has kept over PANES_SECONDS but for the lowest quarter of the time: the glow
   * of an entry flickers, a thruster fires past a pane, and the whole cabin would pulse with them. The first one seen, after a
   * change of view or a look away from the windows, is taken as it is.
   */
  private lastingInPanes(drawn: number, dt: number): number {
    if (this.countedView !== this.view) {
      this.panes = [];
      return drawn;
    }
    for (const p of this.panes) p.age += dt;
    this.panes = this.panes.filter((p) => p.age > 0 && p.age < PANES_SECONDS);
    // (Where no window is in view, nothing drawn says nothing of an emitter.)
    if (drawn > 0 || this.histogram.some((n, i) => n > this.histogramNear[i]!)) this.panes.push({ level: drawn, age: 0 });
    const levels = this.panes.map((p) => p.level).sort((a, b) => a - b);
    return levels[(levels.length - 1) >> 2] ?? 0;
  }

  /**
   * The exposure a step on: with look 2, in exterior and map views, it stops down slowly unless the light itself rises
   * (METER2, rule 5). With two exposures the frame's exposure is the outside's and follows the exterior law.
   */
  adapt(current: number, target: number, dt: number): number {
    if (this.cutting) return this.cutTo(current, target);
    const m = this.input;
    if (!m || (m.look ?? DEFAULT_LOOK) === 1 || (m.kind === 'interior' && m.cabinSamples === undefined)) return adaptEv100(current, target, dt);
    // The star's first light comes in a frame or two over as many as twenty stops: what is more than the gap over white is no picture, and is not waited for.
    if (this.starRising) return Math.max(adaptEv100(current, target, dt), target - METER2_STOP_DOWN_GAP_EV);
    return this.lightRising ? adaptEv100(current, target, dt) : adaptEv100StoppingDownSlowly(current, target, dt);
  }

  /** The cabin's exposure a step on (two exposures): the interior law. */
  adaptCabin(current: number, target: number, dt: number): number {
    if (this.cutting) return this.cutTo(current, target);
    return adaptEv100(current, target, dt);
  }

  /** The counts fall in steps of a bin, and a picture that stands on the target would flicker with them. */
  private cutTo(current: number, target: number): number {
    return this.uncounted || Math.abs(target - current) < (1.2 * HISTOGRAM_RANGE_LOG2) / HISTOGRAM_BINS ? current : target;
  }

  last(): MeterResult {
    return this.result;
  }

  lastSunVisibility(): number {
    return this.sunVis;
  }

  /**
   * `sunLit`: the lighting's sunlit share of each pixel ('scene.sunLit', lighting/deferred.ts SUN_LIT_FORMAT); `disc`
   * false leaves the test of the solar disc out (the perf A/B's switch `meterDisc`: nothing is settled then, and the spheres decide).
   */
  run(encoder: GPUCommandEncoder, frame: FrameContext, perf: Perf, frameGroup: GPUBindGroup, hdr: GPUTextureView, depth: GPUTextureView, sunLit: GPUTextureView, material: GPUTextureView, mode: MeterMode, disc = true): void {
    const device = this.ctx.device;
    const gx = Math.ceil(frame.renderSize[0] / STRIDE);
    const gy = Math.ceil(frame.renderSize[1] / STRIDE);
    const beforeBytes = gx * gy * 4;
    if (!this.before || this.before.size < beforeBytes) {
      this.before?.destroy();
      this.before = device.createBuffer({ label: 'core.histogramBefore', size: beforeBytes, usage: GPUBufferUsage.STORAGE });
      this.group = null;
    }
    device.queue.writeBuffer(this.mode, 0, new Float32Array([mode.twoExposures ? 1 : 0, mode.cabinGain, frame.camera.kind === 'interior' ? 1 : 0, 0]));
    if (!this.group || hdr !== this.hdr || depth !== this.depth || sunLit !== this.sunLitView || material !== this.material || this.shadows.version() !== this.shadowsVersion) {
      this.hdr = hdr;
      this.depth = depth;
      this.sunLitView = sunLit;
      this.material = material;
      this.shadowsVersion = this.shadows.version();
      this.group = device.createBindGroup({
        label: 'core.histogram',
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.buffer } },
          { binding: 1, resource: hdr },
          { binding: 2, resource: depth },
          { binding: 3, resource: sunLit },
          { binding: 4, resource: { buffer: this.before } },
          { binding: 5, resource: { buffer: this.region } },
          { binding: 6, resource: material },
          { binding: 7, resource: { buffer: this.mode } },
          ...this.shadows.entries(),
        ],
      });
    }
    encoder.clearBuffer(this.buffer);
    const pipelines = this.pipeline.get();
    const pass = encoder.beginComputePass({ label: 'histogram', timestampWrites: perf.gpuPass('core.histogram') });
    pass.setPipeline(pipelines.histogram);
    pass.setBindGroup(0, frameGroup);
    pass.setBindGroup(1, this.group);
    pass.dispatchWorkgroups(Math.ceil(gx / 8), Math.ceil(gy / 8));
    if (disc) {
      pass.setPipeline(pipelines.disc);
      pass.dispatchWorkgroups(1);
    }
    pass.end();
    this.ranThisFrame = true;
  }

  /**
   * After the transparent pass (and before anything else draws into the HDR target): what the effects drew in
   * `region` (the frame's region of the largest emitter told to the meter, the whole frame from a cabin; null: none),
   * then the copy of this frame's counts for the readback. Nothing when the histogram pass did not run this frame.
   */
  afterTransparent(encoder: GPUCommandEncoder, frame: FrameContext, perf: Perf, frameGroup: GPUBindGroup, region: DrawnRegion | null): void {
    if (!this.ranThisFrame || !this.group) return;
    this.ranThisFrame = false;
    const [rw, rh] = frame.renderSize;
    const gx = Math.ceil(rw / STRIDE);
    const gy = Math.ceil(rh / STRIDE);
    if (region) {
      const x0 = Math.max(0, Math.min(gx, Math.floor(region.x0 * gx)));
      const y0 = Math.max(0, Math.min(gy, Math.floor(region.y0 * gy)));
      const x1 = Math.max(x0, Math.min(gx, Math.ceil(region.x1 * gx)));
      const y1 = Math.max(y0, Math.min(gy, Math.ceil(region.y1 * gy)));
      if (x1 > x0 && y1 > y0) {
        this.ctx.device.queue.writeBuffer(this.region, 0, new Uint32Array([x0, y0, x1 - x0, y1 - y0]));
        const pass = encoder.beginComputePass({ label: 'histogramDrawn', timestampWrites: perf.gpuPass('core.histogramDrawn') });
        pass.setPipeline(this.pipeline.get().drawn);
        pass.setBindGroup(0, frameGroup);
        pass.setBindGroup(1, this.group);
        pass.dispatchWorkgroups(Math.ceil((x1 - x0) / 8), Math.ceil((y1 - y0) / 8));
        pass.end();
      }
    }
    const r = this.readbackInForce();
    const taken = r.on && this.readFrame++ % r.every === 0;
    if (taken && this.inFlight + this.waiting.length < READS_IN_FLIGHT + r.mapDelay) {
      const buffer = this.free.pop() ?? this.ctx.device.createBuffer({ label: 'core.histogramRead', size: BUFFER_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyBufferToBuffer(this.buffer, 0, buffer, 0, BUFFER_BYTES);
      this.pendingRead = { buffer, samples: Math.floor((rw + STRIDE - (STRIDE >> 1) - 1) / STRIDE) * Math.floor((rh + STRIDE - (STRIDE >> 1) - 1) / STRIDE), generation: this.generation, view: this.view };
    }
  }

  /** How the counts come back now: the knobs in the live loop, every frame at once in deterministic mode and after a cut. */
  private readbackInForce(): MeterReadback {
    if (!this.live || (this.cutting && this.readback.on)) return METER_READBACK_EXACT;
    return { on: this.readback.on, every: this.starHeld ? 1 : Math.max(1, Math.round(this.readback.every)), mapDelay: Math.max(0, Math.round(this.readback.mapDelay)) };
  }

  /** The readback's knobs (measurement pages; MeterReadback), from the next frame on; returns those in force in the live loop. */
  setReadback(r: Partial<MeterReadback>): MeterReadback {
    this.readback = { ...this.readback, ...r };
    return { ...this.readback };
  }

  /** In deterministic mode (`live` false) every frame's counts are copied and read at once, whatever the knobs say. */
  setLive(live: boolean): void {
    if (live === this.live) return;
    this.live = live;
    if (!live) this.flushWaiting();
  }

  /** Call after queue.submit(): this frame's copy joins the reads waiting for their map, and those that have waited `mapDelay` frames are mapped. */
  afterSubmit(): void {
    const read = this.pendingRead;
    this.pendingRead = null;
    if (read) this.waiting.push({ ...read, age: 0 });
    const delay = this.readbackInForce().mapDelay;
    while (this.waiting.length > 0 && this.waiting[0]!.age >= delay) this.map(this.waiting.shift()!);
    for (const w of this.waiting) w.age++;
  }

  private flushWaiting(): void {
    while (this.waiting.length > 0) this.map(this.waiting.shift()!);
  }

  /** Starts the asynchronous read of a copy's counts. */
  private map(read: PendingRead): void {
    this.inFlight++;
    const generation = read.generation;
    const done = read.buffer.mapAsync(GPUMapMode.READ).then(
      () => {
        const data = new Uint32Array(read.buffer.getMappedRange().slice(0));
        read.buffer.unmap();
        this.free.push(read.buffer);
        this.inFlight--;
        if (generation !== this.generation) return;
        this.countedView = read.view;
        this.histogram = data.subarray(0, HISTOGRAM_BINS);
        this.histogramNear = data.subarray(HISTOGRAM_BINS, 2 * HISTOGRAM_BINS);
        this.histogramSky = data.subarray(2 * HISTOGRAM_BINS, 3 * HISTOGRAM_BINS);
        this.sampleCount = Math.max(1, read.samples);
        const d = SECTIONS * HISTOGRAM_BINS;
        this.discRing.push({ settled: data[d]!, seen: data[d + 1]!, hidden: data[d + 2]! });
        if (this.discRing.length > DISC_CYCLE) this.discRing.shift();
        this.disc = sumDiscCounts(this.discRing);
        this.sunLitFraction = data[d + DISC_WORDS]! / SUN_LIT_UNIT / this.sampleCount;
        this.cabinSamples = data[d + DISC_WORDS + SUN_LIT_WORDS]!;
        this.histogramDrawn = data.subarray(DRAWN_OFFSET, DRAWN_OFFSET + HISTOGRAM_BINS);
        this.histogramScene = data.subarray(SCENE_OFFSET, SCENE_OFFSET + HISTOGRAM_BINS);
      },
      () => {
        this.inFlight--;
      },
    );
    this.reads.add(done);
    void done.then(() => this.reads.delete(done));
  }

  /**
   * Forget what was metered (frame-exact capture, CoreRenderer.renderExact): the next evaluation has no
   * histogram, which is the prior alone, and a read that is still under way is dropped when it arrives.
   */
  restart(): void {
    this.generation++;
    this.histogram = new Uint32Array(HISTOGRAM_BINS);
    this.histogramNear = new Uint32Array(HISTOGRAM_BINS);
    this.histogramScene = new Uint32Array(HISTOGRAM_BINS);
    this.histogramSky = new Uint32Array(HISTOGRAM_BINS);
    this.sampleCount = 1;
    this.sunLitFraction = 0;
    this.cabinSamples = 0;
    this.histogramDrawn = new Uint32Array(HISTOGRAM_BINS);
    this.disc = null;
    this.discRing = [];
  }

  /** Resolves when every read started so far has arrived (those waiting for their map are mapped now): the next evaluation sees the last submitted frame. */
  settled(): Promise<void> {
    this.flushWaiting();
    return Promise.all([...this.reads]).then(() => undefined);
  }
}

interface PendingRead {
  buffer: GPUBuffer;
  samples: number;
  /** The meter's generation when the counts were copied: a read of an older one is dropped when it arrives. */
  generation: number;
  /** The cut (ExposureMeter.view) after which they were taken. */
  view: number;
}
