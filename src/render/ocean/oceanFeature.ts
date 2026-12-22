/**
 * createOceanFeature: how water is shaded everywhere (the shared `brdf_water` chunk), the FFT wind waves, the
 * near-field forward surface and its hand-over with the terrain's far sheet, refraction
 * and foam, vessel interaction, and the 'ocean.wetness' slots. Per-body data only: bodies without an ocean
 * cost nothing, and with the camera higher than fadeEnd above the sea no compute or draw runs at all.
 */
import { RENDER_FORMATS, type FrameContext, type RenderContext, type RenderFeature } from '@/core/contracts/render';
import { oceanSwellHeight } from '@/core/geo/oceanSwell';
import { quat, v3, type Vec3 } from '@/core/math';
import { coreOf, createSceneBindings, f32ToF16, lensShiftOf, MAX_BODIES, type SceneBindings, type TemporalFeature, type Tracked } from '@/render/core';
import { longSlopeVariance, type OceanCascadeSet } from './cascades';
import { buildFarWaves } from './farWaves';
import { OceanFft } from './fft';
import { FINGERPRINT_INPUTS, OceanFingerprinter, type FingerprintEntry } from './fingerprint';
import { LACE_SIZE } from './foamLace';
import { OceanFoamMap, type FoamLevelFrame } from './foamMap';
import {
  ChartKeeper,
  chartCoords,
  chartReference,
  nearFieldValue,
  packNearField,
  PATCH_CELLS,
  selectPatches,
  sphereOffset,
  type ChartReference,
  type OceanChart,
  type OceanNearFieldValue,
  type SurfacePatch,
} from './nearField';
import { coxMunkVariance, oceanTunables, type OceanTunables } from './params';
import { OceanPipelines } from './pipelines';
import { FFT_SIZE } from './spectrum';
import { MAX_SWELL, prepareSwell, swellAmplitudeBound, swellSlopeVariance, type PreparedSwell } from './swell';
import { FOAM_STREAK_PERIOD, OCEAN_UNIFORM_BYTES, OCEAN_UNIFORM_VEC4, OCEAN_WAVES_WGSL } from './shaders/waves';
import { buildWaterBrdfWgsl, whitecapCoverage, type WaterBody } from './shaders/waterBrdf';
import { CLOUD_GRID_H, CLOUD_GRID_W, CLOUD_GRID_WGSL } from './shaders/cloudGridWgsl';
import { FIELD_BAKE_WGSL, FIELD_MIP_WGSL, FIELD_MIPS, FIELD_SIZE } from './shaders/fieldWgsl';
import { REACTIVE_WGSL } from './shaders/reactiveWgsl';
import { OCEAN_LOD_CUT, READBACK_WGSL, SURFACE_PIPELINE_WGSL } from './shaders/surfaceWgsl';
import type { OceanTables, OceanTablesAnswer, OceanTablesRequest } from './tables';
import { packOceanUniforms, type OceanFrameData } from './uniforms';
import { OceanVessels, type OceanImpactInfo, type VesselFrame } from './vessels';

export const OCEAN_FEATURE_ID = 'ocean';
/** Debug views of the near-field surface: one shading term each (lab diagnostics). */
/**
 * The near field's debug views (surfaceWgsl.ts, the end of the fragment). whiteCard: the lit white reference of each
 * pixel, a white Lambertian card square to the sun in the sun under that pixel's air, cloud and sky (cd/m^2, through
 * the exposure as the picture is); foamRadiance: what the pixel would show wholly covered by its foam; surfAge: the
 * surf's fresh band, its coverage and its mean age; impact: where an impact acts - its foam's
 * density, the rebound's height over the hull radius, the aerated water (round terrain-sea 5: the splashdown's measure);
 * wall: where the swell's run-up against a steep face fires (the rule's weight, the band's geometry, the foam it makes).
 * The five last are the measuring pipeline's alone.
 */
export const OCEAN_DEBUG_VIEWS = { none: 0, skyReflection: 1, body: 2, sunSpecular: 3, foam: 4, normal: 5, roughness: 6, foamMap: 7, refraction: 8, surf: 9, whiteCard: 10, foamRadiance: 11, surfAge: 12, impact: 13, wall: 14 } as const;
/**
 * Profiling of the near pass (debug.setProfileSkip): each bit switches one term of the forward water pass off, so
 * a perf run can measure what the term costs (tests/browser/ocean/ocean.perf.spec.ts, "profile"). 0 = the pass
 * as shipped; the picture with a bit set is wrong by that term.
 */
export const OCEAN_PROFILE_SKIP = {
  glitter: 1,
  foam: 2,
  refraction: 4,
  vesselImage: 8,
  seabedDepth: 16,
  waveLayers: 32,
  swell: 64,
  sunShadow: 128,
  cloudLight: 256,
  ambient: 512,
  directSun: 1024,
  everything: 2048,
  vertexSeabed: 4096,
  // THE FOAM's TERMS, one by one (round terrain-sea 6: the splashdown's sheet and blobs found by switching each term
  // of the coverage off, and on alone, on one commit's pages - never by reading frames). Each leaves out what that term
  // adds to the foam's density, its thick white and its film: the whitecaps of the foam map with the statistical
  // coverage beyond them; the surf (and the wash against rock); the wake texture (the ring a hull churns); an impact's
  // patch, the rebound's rim (its line), the churn at the hull's foot; the lap at a hull; and the aerated water under an
  // impact (not coverage: the pale water the foam's holes show). (262144 was the lace the rim threw - the splash's five
  // white blobs, job b6-t3 - removed in the same round.)
  whitecaps: 8192,
  surf: 16384,
  wake: 32768,
  impactPatch: 65536,
  impactRim: 131072,
  impactFoot: 524288,
  hullLap: 1048576,
  aerated: 2097152,
  // The surf's own terms (with `surf` all of them): the wash against a rock face, the crest that breaks over the shallows.
  surfWash: 4194304,
  surfCrest: 8388608,
} as const;
/** Seed of the foam lace texture (one texture for every body). */
const LACE_SEED = 7;
const MAX_PATCHES = 4096;
const DEPTH_READ_WGSL = /* wgsl */ `
@group(0) @binding(0) var d: texture_depth_2d;
@group(0) @binding(1) var<storage, read> px: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&px)) { return; }
  out[id.x] = textureLoad(d, px[id.x], 0);
}
`;
const GRID = PATCH_CELLS + 1;

export interface OceanSurfaceSample {
  /** Total height of the drawn surface above sea level at the query's horizontal position, m. */
  total: number;
  /** Its parts: the shared swell (GPU), the FFT chop, the splash ripples. */
  swell: number;
  fft: number;
  ripple: number;
  /** oceanSwellHeight at the same position and time, float64 on the CPU (the physics surface). */
  swellCpu: number;
  /** Distance between the query and where the solved Lagrangian point lands, m (should be ~0). */
  residual: number;
}

export interface OceanDebug {
  /** The near-field value published this frame. */
  nearField(): OceanNearFieldValue;
  /** Force the near field off (deferred water only) or back to automatic. */
  forceNearFieldOff(off: boolean): void;
  /** Scale the FFT chop (1 = the data; 0 shows the shared swell alone). Debug hook for labs and specs. */
  setChopScale(scale: number): void;
  /** Show one shading term of the near field (OCEAN_DEBUG_VIEWS); 'none' = normal shading. */
  setDebugView(view: keyof typeof OCEAN_DEBUG_VIEWS): void;
  /**
   * The sea's clock this many seconds after the snapshot's (0 = the snapshot's own). Debug hook: a sequence of the
   * sea in motion on a page whose session is held (the surf's foam judged in motion).
   */
  setTimeOffset(seconds: number): void;
  /** Scale the refraction offset (1 = the data). Debug hook for the refraction check. */
  setRefractionScale(scale: number): void;
  /** Scale the values written to the TAA reactive mask (1 = the data, 0 = none). Debug hook for the stability check. */
  setReactiveScale(scale: number): void;
  /**
   * Switch terms of the near pass off (a sum of OCEAN_PROFILE_SKIP values; 0 = the pass as shipped). For perf runs, and
   * for finding which term of the foam draws what (the foam's terms: tests/browser/ocean/splashdown.spec.ts, terms).
   */
  setProfileSkip(mask: number): void;
  /** Threshold of the whitecaps' breaking criterion (sigmas) instead of the data's foamSigma; null = the data. For the calibration sweep of foam.spec. */
  setFoamSigma(sigma: number | null): void;
  /** Switch the direct specular of brdf_water (sun glint) off to isolate it in tests; true restores it. */
  setDirectSpecular(on: boolean): void;
  /**
   * false re-registers brdf_water with the sky reflection as it was before visual round 3 (the published sky tables
   * mirrored as they are, whatever cloud stands over the water); true restores the shipped shading. For the A/B of
   * tests/browser/ocean/overcast.spec.ts.
   */
  setCloudMirror(on: boolean): void;
  /**
   * Perf probe: true re-registers the forward pass's variant of brdf_water without the paths a near pixel with its
   * waves at full strength never takes (the evaluated roughness field, the far-wave bank), to measure what their
   * presence costs (ocean.perf.spec.ts, profile). The picture towards fadeStart is wrong while it is on.
   */
  setForwardProbe(on: boolean): void;
  /**
   * Perf probe: false re-registers brdf_water (both variants) with the slick filaments on their bare streamlines,
   * without the meander, to measure what its two noise lookups cost a pass (ocean.perf.spec.ts, profile). The
   * baked field keeps it; the picture towards fadeStart and on the far sheet is another while it is off.
   */
  setFieldMeander(on: boolean): void;
  /** false: resetTemporal does nothing (the histories are kept through a frame-exact capture). For the A/B of tests/browser/ocean/exact.spec.ts. */
  setTemporalReset(on: boolean): void;
  /**
   * The near sea's surface pipeline as its build makes it: its label, its source before the library's expansion,
   * and its descriptor around a module. For a measurement of its creation from a source the device has not seen
   * (labs/render-core/start: `ocean.surface` alone and beside the core's lighting), as `CoreRenderer.lightingProbe`.
   */
  surfaceProbe(): { label: string; wgsl: string; descriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor };

  /**
   * What the latest frame's sea was made from, as hashes (fingerprint.ts): the frame (camera,
   * time, exposure, render size), the ocean's own state (the uniform block as uploaded, the patch list, the chart
   * and the baked field's place, every level of the baked field, the foam map, the wave fields with their mips,
   * the wake, the lace) and each shared resource its passes read (FINGERPRINT_INPUTS, with the count of its
   * publications as `<key>#`). `withRows`: also the per-row hashes (a texture) or the words (a buffer, a list).
   */
  fingerprint(withRows?: boolean): Promise<Record<string, FingerprintEntry>>;
  /** Reversed-Z values of 'scene.depthOpaque' (this frame's opaque depth: the seabed inside fadeStart) at render pixels. */
  readOpaqueDepth(pixels: readonly [number, number][]): Promise<number[]>;
  /** Heights of the displaced surface (what the vertex shader draws, unfiltered) at body-fixed unit directions. */
  sampleSurface(dirsFixed: readonly Vec3[]): Promise<{ ut: number; samples: OceanSurfaceSample[] }>;
  /** Spectrum statistics and frame state for tests and the hand-off. */
  state(): {
    active: boolean;
    bodyId: string | null;
    patches: number;
    cameraHeight: number;
    chartAnchor: Vec3 | null;
    coxMunk: number;
    swellSlopeVariance: number;
    cascades: { length: number; kLow: number; kHigh: number; heightRms: number; slopeVariance: number; residual: number }[];
    subCascadeVariance: number;
    capillaryAmplitude: number;
    /** The long-wave normals layer (render-only slopes): patch length, highest wavenumber, height RMS, slope variance, gain on the spectrum. */
    longWave: { length: number; kHigh: number; heightRms: number; slopeVariance: number; gain: number } | null;
    windSpeed: number;
    /** Wave layers updated this frame (bit c = cascade c, bit 4 = the long-wave layer); 0 when no waves are drawn. */
    layerMask: number;
    vesselZones: number;
    ripples: number;
    wetSlots: number;
    /** The impacts the water answers now: age, the hull radius that scales them, strength, entry speed. */
    impacts: OceanImpactInfo[];
  };
}

export type OceanFeature = RenderFeature &
  TemporalFeature & {
    readonly debug: OceanDebug;
    /**
     * Begin the near sea now (its pipelines, created ahead and asynchronously, and its tables, built in a worker),
     * for a host that wants it before the feature would begin it itself - a task after the first frame it prepares.
     * Called before `init`, it is begun at the end of `init`, so that the host's `renderer.warm()` waits for its
     * pipelines as it did when every start began them. Asking twice costs nothing. Never from a frame.
     */
    beginNearSea(): void;
  };

/** What a body's near sea is drawn from, known once the near sea's tables are in (tables.ts). */
interface BodyWaves {
  cascades: OceanCascadeSet;
  residual: number[];
  fftHeightRms: number;
  /** Capillary detail layers (the finest cascade compressed and rotated). */
  detail: { scale: number; angle: number; amplitude: number }[];
}

interface BodyOcean {
  tunables: OceanTunables;
  /** Null until the near sea's tables are in: the near field is published inactive meanwhile. */
  waves: BodyWaves | null;
  fft: OceanFft | null;
  /** Whitecaps of the combined surface around the camera (foamMap.ts). */
  foam: OceanFoamMap | null;
  swellVariance: number;
  /** The long-wave layer's slope variance (cascades.ts `longSlopeVariance`: the tables' own number, known before them). */
  longVariance: number;
  /** What brdf_water compiles in for this body: field normalisation, far-wave bank. */
  water: WaterBody;
}

/** A turn of the event loop outside any frame: the next piece of work is a task of its own. */
const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (): void => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });

export function createOceanFeature(options: { id?: string; order?: number } = {}): OceanFeature {
  let ctx: RenderContext;
  let device: GPUDevice;
  const bodies = new Map<string, BodyOcean>();
  const keeper = new ChartKeeper();
  let vessels: OceanVessels;
  let nearFieldBuffer: GPUBuffer;
  const nearFieldData = new ArrayBuffer(16);
  let nearField: OceanNearFieldValue = { bodyIndex: -1, fadeStart: 0, fadeEnd: 0 };
  let forcedOff = false;
  let chopScale = 1;
  let debugView = 0;
  let timeOffset = 0;
  /** The time offset the foam map's last update ran with (its history runs on the sea's clock). */
  let foamOffset = 0;
  let refractionScale = 1;
  let reactiveScale = 1;
  let profileSkip = 0;
  let foamSigmaOverride: number | null = null;
  let directSpecular = true;
  let cloudMirror = true;
  let forwardProbe = false;
  let fieldMeander = true;
  // Between resetTemporal and the frame that rebuilds what it dropped.
  let rebuilding = false;
  let temporalReset = true;
  let lastFrame: FrameContext | null = null;
  let depthReadLayout: GPUBindGroupLayout;
  let depthReadPipeline: Tracked<GPUComputePipeline>;
  let fingerprinter: OceanFingerprinter | null = null;
  let brdfKey = '';
  let uniformBuffer: GPUBuffer;
  const uniformData = new ArrayBuffer(OCEAN_UNIFORM_BYTES);
  const uniformF = new Float32Array(uniformData);
  const uniformU = new Uint32Array(uniformData);
  let patchBuffer: GPUBuffer;
  const patchData = new Float32Array(MAX_PATCHES * 4);
  let patchCount = 0;
  const patches: SurfacePatch[] = [];
  let gridBuffer: GPUBuffer;
  let indexBuffer: GPUBuffer;
  let indexCount = 0;
  let scene: SceneBindings;
  let sceneLayout: GPUBindGroupLayout;
  let sceneGroup: GPUBindGroup | null = null;
  let sceneVersion = -1;
  let oceanLayout: GPUBindGroupLayout;
  let oceanSampler: GPUSampler;
  const oceanGroups = new Map<string, GPUBindGroup>();
  /**
   * Every pipeline of the package (pipelines.ts): created ahead and asynchronously from `init` on, never in a frame.
   * A frame whose `pipes.ready()` does not hold draws the far form of the sea.
   */
  let pipes: OceanPipelines;
  let pipeline: Tracked<GPURenderPipeline>;
  /** The descriptor of `ocean.surface` around its module (the build's, and `debug.surfaceProbe`'s). */
  let surfaceDescriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor;
  let surfaceMade = false;
  /** The pipeline of the foam's measure (debug views whiteCard, foamRadiance, surfAge), made when first asked for. */
  let measurePipeline: Tracked<GPURenderPipeline> | null = null;
  let measureReady = false;
  let reactiveScene: SceneBindings;
  let reactiveSceneLayout: GPUBindGroupLayout;
  let reactiveSceneGroup: GPUBindGroup | null = null;
  let reactiveSceneVersion = -1;
  let reactiveGroup: GPUBindGroup;
  let reactivePipeline: Tracked<GPURenderPipeline>;
  let reactiveValue = 0;
  // Roughness field of brdf_water baked over the near field (shaders/fieldWgsl.ts): planet-fixed texels on the
  // current chart, re-baked when the chart or the body changes or the reference drifts a quarter of the margin.
  let fieldTex: GPUTexture;
  let fieldView: GPUTextureView;
  // The foam lace (foamLace.ts): E[T], E[T^2] and the gradient of T, with a mip chain.
  let laceTex: GPUTexture;
  let laceView: GPUTextureView;
  let fieldBakeBuffer: GPUBuffer;
  let fieldBakeGroup: GPUBindGroup;
  let fieldPipeline: Tracked<GPURenderPipeline>;
  let fieldMipPipeline: Tracked<GPURenderPipeline>;
  /** Per mip level: the view rendered into, and (from level 1) the bind group reading the level above. */
  const fieldLevels: { view: GPUTextureView; src: GPUBindGroup | null }[] = [];
  const fieldBakeData = new Float32Array(12);
  const field = { chart: null as OceanChart | null, bodyId: '', cx: 0, cy: 0, extent: 0, bake: false };
  // The mirror's cloud terms per screen cell (shaders/cloudGridWgsl.ts): written by a compute pass in every frame
  // that draws the near sea, read by the forward pass with one bilinear tap.
  let cloudGridTex: GPUTexture;
  let cloudGridView: GPUTextureView;
  let cloudGridBuffer: GPUBuffer;
  const cloudGridData = new Float32Array(4);
  let cloudGridScene: SceneBindings;
  let cloudGridSceneLayout: GPUBindGroupLayout;
  let cloudGridSceneGroup: GPUBindGroup | null = null;
  let cloudGridSceneVersion = -1;
  let cloudGridGroup: GPUBindGroup;
  let cloudGridPipeline: Tracked<GPUComputePipeline>;
  let readbackLayout: GPUBindGroupLayout;
  let readbackPipeline: Tracked<GPUComputePipeline>;
  /**
   * The near field of this frame. `near` = some water lies within fadeStart of the camera: only then do the FFT,
   * the forward surface and the reactive mask run. From higher up every water pixel is in the band, where the
   * forward surface would only repeat the deferred sheet's radiance (surfaceWgsl.ts), so nothing is drawn.
   */
  let active: { body: BodyOcean; chart: OceanChart; ref: ChartReference; vf: VesselFrame; tau: number; dt: number; cameraHeight: number; near: boolean; waves: boolean; layerMask: number; foamLevels: FoamLevelFrame[] } | null = null;
  let wasNear = false;
  let lastUt = 0;
  /** Height of the camera above the sea of the nearest ocean body in the latest frame (NaN: none). */
  let lastCameraHeight = Number.NaN;
  let lastWetSlots = 0;
  const swellNow: PreparedSwell = { count: 0, dirK: new Float32Array(MAX_SWELL * 4), ampPhase: new Float32Array(MAX_SWELL * 4) };
  const swellPrev: PreparedSwell = { count: 0, dirK: new Float32Array(MAX_SWELL * 4), ampPhase: new Float32Array(MAX_SWELL * 4) };
  const swellPrevPhase = new Float32Array(MAX_SWELL);
  let disposed = false;
  /**
   * THE NEAR SEA IS BEGUN BEHIND THE FIRST FRAME, NOT IN THE START (the cold start's run c14: the
   * title's first frame waited 6.4 s for `ocean.surface`, of which the menu's orbit draws nothing - the host's
   * `renderer.warm()` waits for every creation begun, and `init` began all of the package's; request ocean-20: the
   * start built the near sea's tables on the main thread, one task of 539 to 706 ms). What a first picture needs
   * of the sea is its chunk `brdf_water`, which `init` registers from two numbers that need no table (tables.ts).
   * The near sea - every pipeline of the package and its tables (the wave cascades and the foam's lace, built in a
   * worker: tablesWorker.ts) - is begun
   *   - when the host asks (`beginNearSea()`; before `init` it is remembered and begun at the end of `init`),
   *   - and otherwise in a task after the first frame this feature prepares, outside any frame.
   * Never inside a frame, and so never at the first sight of the low sea (tests/browser/ocean/ahead.perf.spec.ts).
   * Until it is in, a frame draws the far form of the sea (the near field published inactive) and the feature is
   * busy, as it was while its pipelines were being created: no picture is taken of a half-made sea.
   */
  let nearAsked = false;
  let nearBegun = false;
  let firstFrameSeen = false;
  /** The near sea's tables: not asked for, on their way from the worker, in (uploaded), or failed (reported: the far form for good). */
  let tables: 'none' | 'building' | 'in' | 'failed' = 'none';
  let tablesWorker: Worker | null = null;

  const frac = (x: number): number => x - Math.floor(x);
  const mod = (x: number, p: number): number => x - Math.floor(x / p) * p;

  const ensureFft = (b: BodyOcean): OceanFft => {
    if (!b.fft) b.fft = new OceanFft(ctx, pipes, b.tunables);
    if (!b.foam) b.foam = new OceanFoamMap(ctx, pipes, b.tunables, uniformBuffer, b.fft.derivView);
    return b.fft;
  };

  /** The tables have arrived from the worker: what each body's near sea is drawn from, and the uploads, a task each. */
  const takeTables = async (built: OceanTables): Promise<void> => {
    const core = coreOf(ctx);
    for (const entry of built.bodies) {
      const b = bodies.get(entry.bodyId);
      if (!b || disposed) continue;
      const t = b.tunables;
      const cascades = entry.cascades;
      const sigma = cascades.spectra.map((s) => Math.sqrt(s.heightVariance));
      // Inside a damping zone the two long cascades vanish and the short ones keep a 3-sigma height under 4 cm.
      const shortSigma = Math.hypot(sigma[2] ?? 0, sigma[3] ?? 0);
      const keep = Math.min(1, 0.04 / Math.max(3 * shortSigma, 1e-9));
      const fftVariance = cascades.spectra.reduce((s, x) => s + x.slopeVariance, 0) + cascades.long.slopeVariance;
      // The capillary layers carry what Cox-Munk has beyond swell + cascades + long waves, less a remainder below any pixel.
      const layerVariance = Math.max(0, coxMunkVariance(t.windSpeed) - b.swellVariance - fftVariance - t.unresolvedFloor);
      const v3 = cascades.spectra[3]!.slopeVariance;
      const amplitude = v3 > 0 ? Math.sqrt(layerVariance / (2 * v3)) : 0;
      b.waves = {
        cascades,
        residual: [0, 0, keep, keep],
        fftHeightRms: Math.hypot(...sigma),
        detail: [
          { scale: t.capillaryScale, angle: 0.6435, amplitude },
          { scale: t.capillaryScale * t.capillaryScale, angle: 2.2143, amplitude },
        ],
      };
      // The two numbers `brdf_water` was built from in the start are the tables' own (tests/unit/ocean/tables.test.ts
      // holds both to the bit; here a record that no longer fits its parameters is caught - a change of a parameter
      // moves the mean by far more than the 1e-12 a page's arithmetic might differ from the test's).
      if (cascades.long.slopeVariance !== b.longVariance) core.reportError(`ocean: the long-wave layer's slope variance of ${t.bodyId} is ${cascades.long.slopeVariance} in its table and ${b.longVariance} in brdf_water`);
      if (Math.abs(entry.fieldMean - t.roughnessFieldMean) > 1e-12 * entry.fieldMean) {
        core.reportError(`ocean: data/defs/render/${t.bodyId}.ocean.json records roughnessFieldMean ${t.roughnessFieldMean}, the field's mean with its parameters is ${entry.fieldMean}: record that (tests/unit/ocean/tables.test.ts)`);
      }
      ensureFft(b).setSpectra(cascades);
      ensureFoam(b).setSpectrum(cascades);
      await nextTask();
    }
    // The lace: r = E[T], g = E[T^2], ba = the gradient of T per unit of the tile coordinate. The two largest
    // levels a task each, the rest in one.
    for (const [m, lv] of built.lace.levels.entries()) {
      if (disposed) return;
      const gr = built.lace.gradients[m]!;
      const half = new Uint16Array(lv.length * 2);
      for (let k = 0; k < lv.length / 2; k++) {
        half[k * 4] = f32ToF16(lv[k * 2]!);
        half[k * 4 + 1] = f32ToF16(lv[k * 2 + 1]!);
        half[k * 4 + 2] = f32ToF16(gr[k * 2]!);
        half[k * 4 + 3] = f32ToF16(gr[k * 2 + 1]!);
      }
      const w = built.lace.size >> m;
      device.queue.writeTexture({ texture: laceTex, mipLevel: m }, half, { bytesPerRow: w * 8 }, [w, w]);
      if (m < 2) await nextTask();
    }
    if (!disposed) tables = 'in';
  };

  /** Begin the near sea (once): its pipelines, created ahead and asynchronously, and its tables, in a worker. */
  const beginNearSea = (): void => {
    if (nearBegun || disposed) return;
    nearBegun = true;
    pipes.ready();
    tables = 'building';
    const failed = (why: string): void => {
      tables = 'failed';
      coreOf(ctx).reportError(`ocean: the near sea's tables could not be built: ${why}`);
    };
    const worker = new Worker(new URL('./tablesWorker.ts', import.meta.url), { type: 'module', name: 'ocean-tables' });
    tablesWorker = worker;
    const end = (): void => {
      worker.terminate();
      tablesWorker = null;
    };
    worker.onmessage = (ev: MessageEvent<OceanTablesAnswer>): void => {
      end();
      if (disposed) return;
      if (!ev.data.ok) failed(ev.data.error);
      else takeTables(ev.data.tables).catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    };
    worker.onerror = (ev): void => {
      end();
      if (!disposed) failed(`the worker failed${ev.message ? `: ${ev.message}` : ''}`);
    };
    const request: OceanTablesRequest = { bodies: [...bodies.values()].map((b) => b.tunables), laceSeed: LACE_SEED };
    worker.postMessage(request);
  };

  /** The near sea can be drawn in this frame: begun, its tables in, every pipeline built from the chunks as they are. */
  const nearReady = (): boolean => nearBegun && tables === 'in' && pipes.ready();
  /** Nothing of the near sea is under way: it is in (or it failed, reported), and its pipelines are settled. */
  const nearSettled = (): boolean => nearBegun && (tables === 'in' || tables === 'failed') && pipes.settled();

  const ensureFoam = (b: BodyOcean): OceanFoamMap => {
    ensureFft(b);
    return b.foam!;
  };

  /**
   * The shared chunk with the per-body constants (re-registered only when they change). A library with ONE ocean
   * (the Earth's) gives every place of the frame's body list that ocean's constants: a water surface is that
   * body's wherever it stands in the list, so the chunk is the library's from `init` on and no frame replaces it
   * (it was registered for no body in `init` and again for the first frame's list, and again whenever the focus
   * system put the Earth at another place or left it out: each time the core's lighting pipeline and the near
   * field's were built anew, the latter at its first use - request app-integration-25). With several oceans the
   * constants go by the frame's list as before, and the pipelines of a new list are created ahead while the far
   * form is drawn (pipelines.ts).
   */
  const registerBrdf = (frame: FrameContext | null): void => {
    const list: (WaterBody | null)[] = [];
    const only = bodies.size === 1 ? [...bodies.values()][0]!.water : null;
    for (let i = 0; i < MAX_BODIES; i++) {
      const id = frame?.bodies[i]?.id;
      list.push(only ?? (id ? (bodies.get(id)?.water ?? null) : null));
    }
    const key = `${list.map((w) => w?.tunables.bodyId ?? '-').join(',')}:${directSpecular}:${cloudMirror}:${forwardProbe}:${fieldMeander}`;
    if (key === brdfKey) return;
    brdfKey = key;
    ctx.shaders.register('brdf_water', buildWaterBrdfWgsl(list, { directSpecular, cloudMirror, meander: fieldMeander }));
    ctx.shaders.register('ocean_water_forward', buildWaterBrdfWgsl(list, { directSpecular, cloudMirror, fieldFromPass: true, probeLean: forwardProbe, meander: fieldMeander }));
  };

  const oceanGroup = (fft: OceanFft, foam: OceanFoamMap): GPUBindGroup => {
    const key = `${fft.disp.label}:${foam.current}:${vessels.wakeCurrent}`;
    let g = oceanGroups.get(key);
    if (!g) {
      g = device.createBindGroup({
        label: 'ocean.surface',
        layout: oceanLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: { buffer: patchBuffer } },
          { binding: 2, resource: fft.dispView },
          { binding: 3, resource: fft.dispPrevView },
          { binding: 4, resource: fft.derivView },
          { binding: 5, resource: foam.views[foam.current]! },
          { binding: 6, resource: vessels.wakeViews[vessels.wakeCurrent]! },
          { binding: 7, resource: oceanSampler },
          { binding: 8, resource: fieldView },
          { binding: 9, resource: laceView },
          { binding: 10, resource: cloudGridView },
        ],
      });
      oceanGroups.set(key, g);
    }
    return g;
  };

  const debug: OceanDebug = {
    nearField: () => ({ ...nearField }),
    forceNearFieldOff(off) {
      forcedOff = off;
    },
    setChopScale(scale) {
      chopScale = scale;
    },
    setDebugView(view) {
      debugView = OCEAN_DEBUG_VIEWS[view];
      // The foam's measure (whiteCard, foamRadiance, surfAge) is drawn by a pipeline of its own, made the first time one
      // of its views is asked for (SURFACE_PIPELINE_WGSL `measure`: not in the pass that is drawn); the feature is busy
      // (isIdle) until it exists.
      if (debugView >= OCEAN_DEBUG_VIEWS.whiteCard && measurePipeline === null && surfaceMade) {
        const lib = coreOf(ctx).shaders;
        const describe = surfaceDescriptor;
        const sceneWgsl = scene.wgsl;
        const item = lib.tracked(() => ctx.device.createRenderPipeline(describe(lib.createModule('ocean.surfaceMeasure', SURFACE_PIPELINE_WGSL(sceneWgsl, true)))));
        measurePipeline = item;
        lib.warm([item]).then(
          () => (measureReady = true),
          (e: unknown) => coreOf(ctx).reportError(`ocean: the measuring pipeline could not be built: ${e instanceof Error ? e.message : String(e)}`),
        );
      }
    },
    setTimeOffset(seconds) {
      if (!Number.isFinite(seconds)) throw new Error(`ocean: setTimeOffset(${seconds}): a finite number of seconds`);
      timeOffset = seconds;
    },
    setRefractionScale(scale) {
      refractionScale = scale;
    },
    setReactiveScale(scale) {
      reactiveScale = scale;
    },
    setProfileSkip(mask) {
      profileSkip = mask;
    },
    setFoamSigma(sigma) {
      foamSigmaOverride = sigma;
    },
    setDirectSpecular(on) {
      directSpecular = on;
      brdfKey = '';
      registerBrdf(lastFrame);
      pipes.buildNow();
    },
    setCloudMirror(on) {
      cloudMirror = on;
      brdfKey = '';
      registerBrdf(lastFrame);
      pipes.buildNow();
    },
    setTemporalReset(on) {
      temporalReset = on;
    },
    surfaceProbe: () => ({ label: 'ocean.surface', wgsl: SURFACE_PIPELINE_WGSL(scene.wgsl), descriptor: surfaceDescriptor }),
    setFieldMeander(on) {
      fieldMeander = on;
      brdfKey = '';
      registerBrdf(lastFrame);
      pipes.buildNow();
    },
    setForwardProbe(on) {
      forwardProbe = on;
      brdfKey = '';
      registerBrdf(lastFrame);
      pipes.buildNow();
    },
    async fingerprint(withRows = false) {
      fingerprinter ??= new OceanFingerprinter(ctx);
      const fp = fingerprinter;
      const out: Record<string, FingerprintEntry> = {};
      const f64 = (values: number[]): Uint32Array => new Uint32Array(new Float64Array(values).buffer);
      const fr = lastFrame;
      if (fr) {
        const c = fr.camera as unknown as Record<string, unknown>;
        const camera = Object.keys(c)
          .sort()
          .flatMap((k) => {
            const v = c[k];
            if (typeof v === 'number') return [v];
            if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).filter((x): x is number => typeof x === 'number');
            return [];
          });
        out['frame.camera'] = fp.words(f64(camera), withRows);
        out['frame.view'] = fp.words(f64([...fr.view, ...fr.proj, ...fr.projUnjittered, ...fr.jitterPx]), withRows);
        out['frame.time'] = fp.words(f64([fr.frameIndex, fr.realTime, fr.realDt, fr.snapshot.ut, fr.prevSnapshot.ut]), withRows);
        out['frame.exposure'] = fp.words(f64([fr.exposure, fr.ev100, fr.qualityScale]), withRows);
        out['frame.size'] = fp.words(f64([...fr.renderSize, ...fr.displaySize]), withRows);
        out['frame.sun'] = fp.words(f64([fr.sun.dirRoot.x, fr.sun.dirRoot.y, fr.sun.dirRoot.z, fr.sun.illuminance, ...fr.sun.color, fr.sun.angularRadius]), withRows);
        out['frame.bodies'] = fp.words(f64(fr.bodies.flatMap((b) => [b.cameraAltitude, b.cameraFixed.x, b.cameraFixed.y, b.cameraFixed.z, b.qFixedToRoot.x, b.qFixedToRoot.y, b.qFixedToRoot.z, b.qFixedToRoot.w])), withRows);
      }
      out['ocean.uniforms'] = fp.words(uniformU, withRows);
      out['ocean.patches'] = fp.words(new Uint32Array(patchData.buffer, 0, patchCount * 4), withRows);
      const a = active;
      if (a) {
        out['ocean.chart'] = fp.words(
          f64([a.chart.a.x, a.chart.a.y, a.chart.a.z, a.ref.x, a.ref.y, field.cx, field.cy, field.extent, field.bake ? 1 : 0, a.layerMask, a.tau, a.dt, a.cameraHeight, a.near ? 1 : 0, a.waves ? 1 : 0, ...a.foamLevels.flatMap((l) => [l.x, l.y, l.texel, l.valid ? 1 : 0])]),
          withRows,
        );
        const fft = a.body.fft;
        if (fft) {
          out['ocean.waves'] = await fp.texture(fft.dispView, '2d-array', 0, withRows);
          out['ocean.wavesPrev'] = await fp.texture(fft.dispPrevView, '2d-array', 0, withRows);
          out['ocean.derivatives'] = await fp.texture(fft.derivView, '2d-array', 0, withRows);
          const mips: string[] = [];
          for (let m = 1; m < 9; m++) mips.push((await fp.texture(fft.dispView, '2d-array', m, false)).hash, (await fp.texture(fft.derivView, '2d-array', m, false)).hash);
          out['ocean.waves.mips'] = { hash: mips.join(' '), size: [mips.length] };
        }
        if (a.body.foam) out['ocean.foamMap'] = await fp.texture(a.body.foam.views[a.body.foam.current]!, '2d-array', 0, withRows);
      }
      out['ocean.field'] = await fp.texture(fieldLevels[0]!.view, '2d', 0, withRows);
      const fieldMips: string[] = [];
      for (let m = 1; m < FIELD_MIPS; m++) fieldMips.push((await fp.texture(fieldLevels[m]!.view, '2d', 0, false)).hash);
      out['ocean.field.mips'] = { hash: fieldMips.join(' '), size: [fieldMips.length] };
      out['ocean.wake'] = await fp.texture(vessels.wakeViews[vessels.wakeCurrent]!, '2d', 0, withRows);
      out['ocean.lace'] = await fp.texture(laceView, '2d', 0, false);
      for (const input of FINGERPRINT_INPUTS) {
        const key = input.key as Parameters<typeof ctx.resources.get>[0];
        const value = ctx.resources.get(key) as unknown;
        out[`${input.key}#`] = { hash: String(ctx.resources.version(key)), size: [] };
        if (input.kind === 'buffer') out[input.key] = value instanceof GPUBuffer ? await fp.buffer(value, withRows) : { hash: '-', size: [] };
        else out[input.key] = value instanceof GPUTextureView ? await fp.texture(value, input.kind, 0, withRows) : { hash: '-', size: [] };
      }
      return out;
    },
    async readOpaqueDepth(pixels) {
      const n = Math.max(pixels.length, 1);
      const q = new Uint32Array(n * 2);
      pixels.forEach(([x, y], i) => q.set([x, y], i * 2));
      const qb = device.createBuffer({ size: q.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(qb, 0, q);
      const out = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const map = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        layout: depthReadLayout,
        entries: [
          { binding: 0, resource: ctx.resources.get('scene.depthOpaque') },
          { binding: 1, resource: { buffer: qb } },
          { binding: 2, resource: { buffer: out } },
        ],
      });
      const enc = device.createCommandEncoder({ label: 'ocean.depthRead' });
      const pass = enc.beginComputePass();
      pass.setPipeline(depthReadPipeline.get());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(n / 64));
      pass.end();
      enc.copyBufferToBuffer(out, 0, map, 0, n * 4);
      device.queue.submit([enc.finish()]);
      await map.mapAsync(GPUMapMode.READ);
      const r = Array.from(new Float32Array(map.getMappedRange().slice(0)));
      for (const b of [qb, out, map]) b.destroy();
      return r.slice(0, pixels.length);
    },
    async sampleSurface(dirsFixed) {
      const a = active;
      if (!a) throw new Error('ocean.sampleSurface: the near field is not active');
      const fft = ensureFft(a.body);
      const n = dirsFixed.length;
      const q = new Float32Array(Math.max(n, 1) * 4);
      dirsFixed.forEach((d, i) => {
        const xy = chartCoords(a.chart, v3.normalize(d));
        if (!xy) throw new Error('ocean.sampleSurface: point outside the chart');
        q[i * 4] = xy.x - a.ref.x;
        q[i * 4 + 1] = xy.y - a.ref.y;
      });
      const qb = device.createBuffer({ size: q.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(qb, 0, q);
      const rb = device.createBuffer({ size: q.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const resB = device.createBuffer({ size: Math.max(n, 1) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const map1 = device.createBuffer({ size: q.byteLength, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const map2 = device.createBuffer({ size: Math.max(n, 1) * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        layout: readbackLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: { buffer: qb } },
          { binding: 2, resource: { buffer: rb } },
          { binding: 3, resource: { buffer: resB } },
          { binding: 4, resource: fft.dispView },
          { binding: 5, resource: fft.dispPrevView },
        ],
      });
      const frame = (coreOfFrame as { frameBindGroup: GPUBindGroup | null }).frameBindGroup;
      if (!frame) throw new Error('ocean.sampleSurface: no frame rendered yet');
      const enc = device.createCommandEncoder({ label: 'ocean.readback' });
      const pass = enc.beginComputePass({ label: 'ocean.readback' });
      pass.setPipeline(readbackPipeline.get());
      pass.setBindGroup(0, frame);
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(Math.ceil(n / 64));
      pass.end();
      enc.copyBufferToBuffer(rb, 0, map1, 0, q.byteLength);
      enc.copyBufferToBuffer(resB, 0, map2, 0, Math.max(n, 1) * 4);
      device.queue.submit([enc.finish()]);
      await Promise.all([map1.mapAsync(GPUMapMode.READ), map2.mapAsync(GPUMapMode.READ)]);
      const r = new Float32Array(map1.getMappedRange().slice(0));
      const res = new Float32Array(map2.getMappedRange().slice(0));
      for (const b of [qb, rb, resB, map1, map2]) b.destroy();
      const t = a.body.tunables;
      const ut = lastUt;
      const samples = dirsFixed.map((d, i) => ({
        total: r[i * 4]!,
        swell: r[i * 4 + 1]!,
        fft: r[i * 4 + 2]!,
        ripple: r[i * 4 + 3]!,
        swellCpu: oceanSwellHeight(t.swell, t.gravity, t.seaRadius, v3.normalize(d), ut),
        residual: res[i]!,
      }));
      return { ut, samples };
    },
    state() {
      const a = active;
      const b = a?.body ?? [...bodies.values()][0] ?? null;
      const t = b?.tunables;
      // (The wave statistics are the tables': empty until the near sea's tables are in.)
      const w = b?.waves ?? null;
      const cm = t ? coxMunkVariance(t.windSpeed) : 0;
      const fftVar = w ? w.cascades.spectra.reduce((s, c) => s + c.slopeVariance, 0) + w.cascades.long.slopeVariance : 0;
      return {
        active: a !== null,
        bodyId: a?.body.tunables.bodyId ?? null,
        patches: patchCount,
        cameraHeight: lastCameraHeight,
        chartAnchor: a ? { ...a.chart.a } : null,
        coxMunk: cm,
        swellSlopeVariance: b?.swellVariance ?? 0,
        cascades: w
          ? w.cascades.spectra.map((c, i) => ({ length: c.band.length, kLow: c.band.kLow, kHigh: c.band.kHigh, heightRms: Math.sqrt(c.heightVariance), slopeVariance: c.slopeVariance, residual: w.residual[i]! }))
          : [],
        subCascadeVariance: Math.max(0, cm - (b?.swellVariance ?? 0) - fftVar),
        capillaryAmplitude: w?.detail[0]?.amplitude ?? 0,
        longWave: w ? { length: w.cascades.long.band.length, kHigh: w.cascades.long.band.kHigh, heightRms: Math.sqrt(w.cascades.long.heightVariance), slopeVariance: w.cascades.long.slopeVariance, gain: w.cascades.long.gain } : null,
        windSpeed: t?.windSpeed ?? 0,
        layerMask: a?.waves ? a.layerMask : 0,
        vesselZones: a?.vf.zones.length ?? 0,
        ripples: a?.vf.ripples.length ?? 0,
        wetSlots: lastWetSlots,
        impacts: vessels ? vessels.impacts(lastUt) : [],
      };
    },
  };
  // The frame bind group of the latest frame (the readback runs outside the frame graph).
  const coreOfFrame: { frameBindGroup: GPUBindGroup | null } = { frameBindGroup: null };

  /** Frustum test of a patch box (chart corner relative to the anchor, size) in camera-relative ROOT space. */
  const makeVisible = (frame: FrameContext, chart: OceanChart, ref: ChartReference, q: (v: Vec3) => Vec3, refRel: Vec3): ((x0: number, y0: number, size: number, zMin: number, zMax: number) => boolean) => {
    const scales = [frame.projUnjittered[0]!, frame.projUnjittered[5]!];
    const shift = lensShiftOf(frame.camera);
    const view = frame.view;
    return (x0, y0, size, _zMin, zMax) => {
      const off = sphereOffset(chart, ref, x0 + size / 2 - ref.x, y0 + size / 2 - ref.y);
      const c = v3.add(refRel, q(off));
      const vx = view[0]! * c.x + view[4]! * c.y + view[8]! * c.z;
      const vy = view[1]! * c.x + view[5]! * c.y + view[9]! * c.z;
      const vz = view[2]! * c.x + view[6]! * c.y + view[10]! * c.z;
      // Bounding sphere: half diagonal + wave margin + the sphere's sag below the chart plane + a metre.
      const radius = size * 0.7072 + zMax + (size * size) / (8 * chart.radius) + 1;
      const depth = -vz;
      if (depth < -radius) return false;
      // Side planes of the frustum (-(1 + shift) depth <= x s <= (1 - shift) depth: symmetric without a lens
      // shift), distances normalised.
      for (let k = 0; k < 2; k++) {
        const s = scales[k]!;
        const coord = k === 0 ? vx : vy;
        const far = 1 - shift[k]!;
        const near = 1 + shift[k]!;
        if ((s * coord - depth * far) / Math.hypot(far, s) > radius || (-s * coord - depth * near) / Math.hypot(near, s) > radius) return false;
      }
      return true;
    };
  };

  const feature: OceanFeature = {
    id: options.id ?? OCEAN_FEATURE_ID,
    // After the features of order 0 in every hook (the atmosphere and its clouds among them, which the app and the
    // labs register after the water): the cloud grid of `compute` reads the cloud maps the clouds render in THEIR
    // `compute`, and must read this frame's. With the default 0 it ran before them and held the maps of the frame
    // before: in the first frame of a frame-exact capture, those of before the capture - the first capture of a
    // page under a deck was metered on another sea than the next (exact.spec.ts `splashdown`, capture 1 against 2).
    // Nothing else of this feature depends on its place: it alone draws in the water pass, its compute passes read
    // no other feature's output, and the reactive mask is blended with max.
    order: options.order ?? 1,
    requires: ['scene.colorCopy', 'post.reactive'],
    debug,

    beginNearSea() {
      nearAsked = true;
      // (Before `init` the end of `init` begins it.)
      if (pipes) beginNearSea();
    },

    init(c) {
      ctx = c;
      device = c.device;
      const core = coreOf(c);
      // What `brdf_water` is built from needs no table (tables.ts): the roughness field's mean is the definition's
      // record of it, the long-wave layer's slope variance takes a couple of milliseconds without the layer.
      for (const def of Object.values(c.defs.bodies)) {
        const t = oceanTunables(def);
        if (!t) continue;
        const swellVariance = swellSlopeVariance(t.swell);
        const longVariance = longSlopeVariance(t);
        bodies.set(def.id, {
          tunables: t,
          waves: null,
          fft: null,
          foam: null,
          swellVariance,
          longVariance,
          water: {
            tunables: t,
            fieldMean: t.roughnessFieldMean,
            // The far sheet's long waves carry what the near field resolves in long waves: swell + long-wave layer.
            farWaves: buildFarWaves(t, swellVariance + longVariance),
          },
        });
      }
      c.shaders.register('ocean_waves', OCEAN_WAVES_WGSL);
      registerBrdf(null);
      pipes = new OceanPipelines(core.shaders, core.reportError);
      // A pass over a whole target, as the core's fullscreenPipeline builds it (group 0 = the frame).
      const fullscreen = (label: string, fragment: string, targets: GPUColorTargetState[], layouts: GPUBindGroupLayout[]): Tracked<GPURenderPipeline> =>
        pipes.add((module) => {
          const m = module(label, `#include "frame"\n#include "fullscreen"\n${fragment}`);
          return device.createRenderPipeline({
            label,
            layout: device.createPipelineLayout({ label, bindGroupLayouts: [c.frameBindGroupLayout, ...layouts] }),
            vertex: { module: m, entryPoint: 'fullscreenVs' },
            fragment: { module: m, entryPoint: 'fs', targets },
            primitive: { topology: 'triangle-list' },
          });
        });

      nearFieldBuffer = device.createBuffer({ label: 'ocean.nearField', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(nearFieldBuffer, 0, packNearField(nearField, nearFieldData));
      c.resources.publish('ocean.nearField', nearFieldBuffer);
      vessels = new OceanVessels(c, pipes);
      c.resources.publish('ocean.wetness', vessels.wetness);

      uniformBuffer = device.createBuffer({ label: 'ocean.uniforms', size: OCEAN_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      patchBuffer = device.createBuffer({ label: 'ocean.patches', size: patchData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const grid = new Float32Array(GRID * GRID * 2);
      for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) grid.set([i, j], (j * GRID + i) * 2);
      gridBuffer = device.createBuffer({ label: 'ocean.grid', size: grid.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(gridBuffer, 0, grid);
      const idx = new Uint16Array(PATCH_CELLS * PATCH_CELLS * 6);
      let k = 0;
      for (let j = 0; j < PATCH_CELLS; j++) {
        for (let i = 0; i < PATCH_CELLS; i++) {
          const a = j * GRID + i;
          // One diagonal orientation everywhere: required for the CDLOD morph to reproduce the parent grid.
          idx.set([a, a + 1, a + GRID + 1, a, a + GRID + 1, a + GRID], k);
          k += 6;
        }
      }
      indexCount = idx.length;
      indexBuffer = device.createBuffer({ label: 'ocean.gridIndex', size: idx.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(indexBuffer, 0, idx);

      scene = core.createSceneBindings(1, 0, ['shadow', 'atmosphereLuts', 'env', 'cloudShadow', 'sceneDepthOpaque', 'sceneColor', 'gbuffer']);
      // The vertex stage reads the seabed depth (TMA attenuation) from 'scene.depthOpaque' and the G-buffer material.
      const entries = scene.layoutEntries.map((e) => (e.texture ? { ...e, visibility: e.visibility | GPUShaderStage.VERTEX } : e));
      sceneLayout = device.createBindGroupLayout({ label: 'ocean.scene', entries });
      const F = GPUShaderStage.FRAGMENT;
      const V = GPUShaderStage.VERTEX;
      const arr = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { sampleType: 'float', viewDimension: '2d-array' } });
      oceanLayout = device.createBindGroupLayout({
        label: 'ocean.surface',
        entries: [
          { binding: 0, visibility: V | F, buffer: { type: 'uniform' } },
          { binding: 1, visibility: V, buffer: { type: 'read-only-storage' } },
          arr(2, V | F),
          arr(3, V | F),
          arr(4, F),
          arr(5, F),
          { binding: 6, visibility: F, texture: { sampleType: 'float' } },
          { binding: 7, visibility: F, sampler: { type: 'filtering' } },
          { binding: 8, visibility: F, texture: { sampleType: 'float' } },
          { binding: 9, visibility: F, texture: { sampleType: 'float' } },
          { binding: 10, visibility: F, texture: { sampleType: 'float' } },
        ],
      });
      // The foam lace (foamLace.ts, a mip chain down to one texel): its levels arrive with the near sea's tables.
      laceTex = core.createTextureChecked({
        label: 'ocean.foamLace',
        size: [LACE_SIZE, LACE_SIZE],
        format: 'rgba16float',
        mipLevelCount: Math.log2(LACE_SIZE) + 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      laceView = laceTex.createView();
      fieldTex = core.createTextureChecked({
        label: 'ocean.roughnessField',
        size: [FIELD_SIZE, FIELD_SIZE],
        format: 'r16float',
        mipLevelCount: FIELD_MIPS,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      fieldView = fieldTex.createView();
      fieldBakeBuffer = device.createBuffer({ label: 'ocean.fieldBake', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const fieldLayout = device.createBindGroupLayout({
        label: 'ocean.fieldBake',
        entries: [
          { binding: 0, visibility: F, buffer: { type: 'uniform' } },
          { binding: 1, visibility: F, buffer: { type: 'uniform' } },
        ],
      });
      fieldBakeGroup = device.createBindGroup({
        label: 'ocean.fieldBake',
        layout: fieldLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: { buffer: fieldBakeBuffer } },
        ],
      });
      fieldPipeline = fullscreen('ocean.fieldBake', FIELD_BAKE_WGSL, [{ format: 'r16float' }], [fieldLayout]);
      // Mip chain of the baked field (the forward pass samples it with the pixel's footprint).
      const mipLayout = device.createBindGroupLayout({ label: 'ocean.fieldMip', entries: [{ binding: 0, visibility: F, texture: { sampleType: 'unfilterable-float' } }] });
      fieldMipPipeline = fullscreen('ocean.fieldMip', FIELD_MIP_WGSL, [{ format: 'r16float' }], [mipLayout]);
      for (let m = 0; m < FIELD_MIPS; m++) {
        const view = fieldTex.createView({ baseMipLevel: m, mipLevelCount: 1 });
        const src = m === 0 ? null : device.createBindGroup({ label: `ocean.fieldMip${m}`, layout: mipLayout, entries: [{ binding: 0, resource: fieldLevels[m - 1]!.view }] });
        fieldLevels.push({ view, src });
      }
      oceanSampler = device.createSampler({ label: 'ocean.sampler', addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 });
      const layout = device.createPipelineLayout({ label: 'ocean.surface', bindGroupLayouts: [c.frameBindGroupLayout, sceneLayout, oceanLayout] });
      const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
      surfaceDescriptor = (module) => ({
        label: 'ocean.surface',
        layout,
        vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }] },
        fragment: { module, entryPoint: 'fs', targets: [{ format: RENDER_FORMATS.hdr, blend }, { format: RENDER_FORMATS.gbufferVelocity }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: true, depthCompare: 'greater-equal' },
      });
      pipeline = pipes.add((moduleOf) => device.createRenderPipeline(surfaceDescriptor(moduleOf('ocean.surface', SURFACE_PIPELINE_WGSL(scene.wgsl)))));
      surfaceMade = true;
      // Reactive mask of the temporal resolve (shaders/reactiveWgsl.ts), drawn in preTransparent.
      reactiveScene = core.createSceneBindings(1, 0, ['sceneDepth', 'sceneDepthOpaque']);
      reactiveSceneLayout = device.createBindGroupLayout({ label: 'ocean.reactiveScene', entries: reactiveScene.layoutEntries });
      const reactiveLayout = device.createBindGroupLayout({
        label: 'ocean.reactive',
        entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
      });
      reactiveGroup = device.createBindGroup({ label: 'ocean.reactive', layout: reactiveLayout, entries: [{ binding: 0, resource: { buffer: uniformBuffer } }] });
      const maxBlend: GPUBlendComponent = { operation: 'max', srcFactor: 'one', dstFactor: 'one' };
      reactivePipeline = fullscreen('ocean.reactive', REACTIVE_WGSL(reactiveScene.wgsl), [{ format: 'r8unorm', blend: { color: maxBlend, alpha: maxBlend } }], [reactiveSceneLayout, reactiveLayout]);
      cloudGridTex = core.createTextureChecked({
        label: 'ocean.cloudGrid',
        size: [CLOUD_GRID_W, CLOUD_GRID_H],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      cloudGridView = cloudGridTex.createView();
      cloudGridBuffer = device.createBuffer({ label: 'ocean.cloudGrid', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      cloudGridScene = core.createSceneBindings(1, 0, ['cloudShadow']);
      cloudGridSceneLayout = device.createBindGroupLayout({ label: 'ocean.cloudGridScene', entries: cloudGridScene.layoutEntries });
      const cloudGridLayout = device.createBindGroupLayout({
        label: 'ocean.cloudGrid',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        ],
      });
      cloudGridGroup = device.createBindGroup({
        label: 'ocean.cloudGrid',
        layout: cloudGridLayout,
        entries: [
          { binding: 0, resource: { buffer: cloudGridBuffer } },
          { binding: 1, resource: cloudGridView },
        ],
      });
      cloudGridPipeline = pipes.add((module) =>
        device.createComputePipeline({
          label: 'ocean.cloudGrid',
          layout: device.createPipelineLayout({ label: 'ocean.cloudGrid', bindGroupLayouts: [c.frameBindGroupLayout, cloudGridSceneLayout, cloudGridLayout] }),
          compute: { module: module('ocean.cloudGrid', CLOUD_GRID_WGSL(cloudGridScene.wgsl)), entryPoint: 'cloudGrid' },
        }),
      );
      readbackLayout = device.createBindGroupLayout({
        label: 'ocean.readback',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        ],
      });
      readbackPipeline = pipes.add((module) =>
        device.createComputePipeline({
          label: 'ocean.readback',
          layout: device.createPipelineLayout({ bindGroupLayouts: [c.frameBindGroupLayout, readbackLayout] }),
          compute: { module: module('ocean.readback', READBACK_WGSL), entryPoint: 'readback' },
        }),
      );
      depthReadLayout = device.createBindGroupLayout({
        label: 'ocean.depthRead',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      depthReadPipeline = pipes.add((module) =>
        device.createComputePipeline({
          label: 'ocean.depthRead',
          layout: device.createPipelineLayout({ bindGroupLayouts: [depthReadLayout] }),
          compute: { module: module('ocean.depthRead', DEPTH_READ_WGSL), entryPoint: 'main' },
        }),
      );
      // Build the FFT resources of every ocean body up front (no allocation or compile hitch at activation).
      for (const b of bodies.values()) ensureFft(b);
      const first = [...bodies.values()][0];
      if (first?.fft) {
        c.resources.publish('ocean.displacement', first.fft.dispView);
        c.resources.publish('ocean.derivatives', first.fft.derivView);
      }
      // The near sea is NOT begun here (see `nearAsked`): its pipelines and tables would hold up a first picture that
      // draws nothing of it. A host that asked for it before the start has it begun now (its `renderer.warm()` then
      // waits for the pipelines as before).
      if (nearAsked) beginNearSea();
    },

    prepare(frame) {
      if (disposed) return;
      // Behind the first frame at the latest, in a task of its own outside any frame.
      if (!firstFrameSeen) {
        firstFrameSeen = true;
        if (!nearBegun) void nextTask().then(beginNearSea);
      }
      // (This frame rebuilds whatever a restart dropped: the chart, the field, the FFT's and the foam's history.)
      rebuilding = false;
      coreOfFrame.frameBindGroup = frame.frameBindGroup;
      lastFrame = frame;
      registerBrdf(frame);
      lastUt = frame.snapshot.ut + timeOffset;
      // The ocean body: the nearest non-star body, when it has an ocean.
      let bi = -1;
      let best = Infinity;
      const count = Math.min(MAX_BODIES, frame.bodies.length);
      for (let i = 0; i < count; i++) {
        const pose = frame.bodies[i]!;
        if (pose.id === frame.sun.bodyId) continue;
        if (pose.cameraAltitude < best) {
          best = pose.cameraAltitude;
          bi = i;
        }
      }
      const pose = bi >= 0 ? frame.bodies[bi]! : null;
      const body = pose ? (bodies.get(pose.id) ?? null) : null;
      const t = body?.tunables ?? null;
      const camAboveSea = pose && t ? v3.len(pose.cameraFixed) - t.seaRadius : Infinity;
      lastCameraHeight = Number.isFinite(camAboveSea) ? camAboveSea : Number.NaN;
      // Without the near sea (not begun yet, its tables not in, or its pipelines not created - their creation ahead is
      // not done, or a chunk of theirs has just been replaced: pipelines.ts) the near field is published inactive
      // like a forced one: the terrain keeps its sheet, the deferred lighting shades it, and nothing of this package
      // is drawn or computed, so nothing is created here.
      const tablesOf = body?.waves ?? null;
      const off = forcedOff || !nearReady() || !tablesOf;
      nearField = off ? { bodyIndex: -1, fadeStart: t?.fadeStart ?? 0, fadeEnd: t?.fadeEnd ?? 0 } : nearFieldValue(bi, body !== null, camAboveSea, t?.fadeStart ?? 0, t?.fadeEnd ?? 0);
      // From the height where the wave detail is gone (detailAltitudeEnd, below fadeEnd) the near field would be the
      // flat sea-level surface shaded with brdf_water from the sheet's own inputs: exactly what the deferred pass
      // makes of the terrain's far sheet. So the near field is published inactive from there, the terrain keeps its
      // sheet, and this package draws and computes nothing.
      if (t && nearField.bodyIndex >= 0 && camAboveSea >= t.detailAltitudeEnd) nearField = { bodyIndex: -1, fadeStart: t.fadeStart, fadeEnd: t.fadeEnd };
      device.queue.writeBuffer(nearFieldBuffer, 0, packNearField(nearField, nearFieldData));

      if (nearField.bodyIndex < 0 || !pose || !body || !t || !tablesOf) {
        // Wetness is published for vessels at the water even without a near field (the mesh system applies it at any distance).
        if (body && t && pose) vessels.update(frame, t, t.seaRadius - t.radius, pose.id, null, null);
        else vessels.clearWetness();
        lastWetSlots = vessels.wetSlots;
        if (wasNear) {
          for (const b of bodies.values()) {
            b.fft?.reset();
            b.foam?.reset();
          }
        }
        wasNear = false;
        active = null;
        patchCount = 0;
        return;
      }

      // Chart and reference point (float64).
      const nadir = v3.normalize(pose.cameraFixed);
      const chart = keeper.update(pose.id, nadir, t.seaRadius, true);
      const ref = chartReference(chart, nadir);
      const cFixed = v3.scale(ref.cHat, t.seaRadius);
      const q = pose.qFixedToRoot;
      const qp = pose.prevQFixedToRoot;
      const refRel = quat.rotate(q, v3.sub(cFixed, pose.cameraFixed));
      const prevCamFixed = quat.rotateInv(qp, v3.neg(pose.prevCenterRelCam));
      const refRelPrev = quat.rotate(qp, v3.sub(cFixed, prevCamFixed));
      const rotCols = (qq: typeof q): number[] => {
        const x = quat.rotate(qq, { x: 1, y: 0, z: 0 });
        const y = quat.rotate(qq, { x: 0, y: 1, z: 0 });
        const z = quat.rotate(qq, { x: 0, y: 0, z: 1 });
        return [x.x, x.y, x.z, y.x, y.y, y.z, z.x, z.y, z.z];
      };

      const ut = frame.snapshot.ut + timeOffset;
      const prevUt = frame.prevSnapshot.ut + timeOffset;
      const dt = Math.max(0, ut - prevUt);
      prepareSwell(t.swell, t.gravity, t.seaRadius, ref.cHat, ut, swellNow);
      prepareSwell(t.swell, t.gravity, t.seaRadius, ref.cHat, prevUt, swellPrev);
      for (let i = 0; i < MAX_SWELL; i++) swellPrevPhase[i] = swellPrev.ampPhase[i * 4 + 1]!;

      const vf = vessels.update(frame, t, t.seaRadius - t.radius, pose.id, chart, ref);
      lastWetSlots = vessels.wetSlots;
      const rip = OceanVessels.rippleConstants(t);
      const cm = coxMunkVariance(t.windSpeed);
      const fftVar = tablesOf.cascades.spectra.reduce((s, c) => s + c.slopeVariance, 0) + tablesOf.cascades.long.slopeVariance;
      // (1.5 m: the rebound of an impact - its ring 0.35 of the hull's radius at the waterline - for a hull of up to 4 m.)
      const waveBound = swellAmplitudeBound(t.swell) + 3 * tablesOf.fftHeightRms + 1.5;
      // Water within fadeStart of the camera (the nearest water point is the nadir, at most waveBound above sea level).
      const near = camAboveSea - waveBound < t.fadeStart;
      // The wave detail fades out with the camera's height: from detailAltitudeEnd no pixel resolves more of the sea
      // than the far-wave bank of brdf_water draws, the near field is the flat surface shaded with that bank, and
      // neither the FFT nor the foam map runs.
      const ramp = Math.min(1, Math.max(0, (camAboveSea - t.detailAltitudeStart) / (t.detailAltitudeEnd - t.detailAltitudeStart)));
      const detailScale = 1 - ramp * ramp * (3 - 2 * ramp);
      const waves = near && detailScale > 0;
      // A new FFT history (no stale previous frame or foam) whenever the waves start being drawn again.
      if (waves && !wasNear) {
        body.fft?.reset();
        body.foam?.reset();
      }
      wasNear = waves;
      const tau = frac(ut / t.repeatPeriod);
      reactiveValue = t.taaReactive * reactiveScale;
      // Wave layers worth updating: no water is nearer than the nadir, so no pixel sees a layer sharper than the nadir
      // footprint does; a layer filtered beyond OCEAN_LOD_CUT there (+ 0.75 mip of margin) is sampled nowhere.
      const pixelAngle = 2 / (frame.projUnjittered[5]! * frame.renderSize[1]);
      const nadirFootprint = Math.max(camAboveSea - waveBound, 0.05) * pixelAngle;
      let layerMask = 0;
      if (waves) {
        [...tablesOf.cascades.spectra, tablesOf.cascades.long].forEach((sp, c) => {
          if (Math.log2((nadirFootprint * FFT_SIZE) / sp.band.length) < OCEAN_LOD_CUT + 0.75) layerMask |= 1 << c;
        });
      }
      // The foam map follows the camera's nadir; a level no pixel resolves is not updated.
      // (Its history runs on the sea's clock: a time offset moved on a held page - debug.setTimeOffset, the sequence of
      // pictures - ages the whitecaps by as much. Until round terrain-sea 4 it did not, and a whitecap that broke in such
      // a sequence stood where it broke for the rest of it.)
      const foamDt = dt + Math.max(0, timeOffset - foamOffset);
      foamOffset = timeOffset;
      const foamLevels = waves ? ensureFoam(body).prepare(ref.x, ref.y, chart, nadirFootprint, foamDt, foamSigmaOverride ?? t.foamSigma) : [];
      // Field texture: covers fadeEnd plus a margin around the reference; re-centred when the reference has
      // moved a quarter of the margin (every few km of flight), or the chart or the body changed.
      const margin = 0.25 * t.fadeEnd;
      if (field.chart !== chart || field.bodyId !== pose.id || Math.hypot(ref.x - field.cx, ref.y - field.cy) > margin / 4) {
        field.chart = chart;
        field.bodyId = pose.id;
        field.cx = ref.x;
        field.cy = ref.y;
        field.extent = 2 * (t.fadeEnd + margin);
        field.bake = true;
        // Wind axes, normalisation and strengths of the field (waterBrdf.ts); the footprint of the bake is its texel.
        fieldBakeData.set([0, 0, field.extent, field.extent / FIELD_SIZE, Math.sin(t.windDir), Math.cos(t.windDir), 1 / body.water.fieldMean, 0, t.windVariability, t.slickStrength, t.gustVariability, t.filamentStrength]);
        device.queue.writeBuffer(fieldBakeBuffer, 0, fieldBakeData);
      }
      const data: OceanFrameData = {
        cHat: ref.cHat,
        seaRadius: t.seaRadius,
        e: chart.e,
        f: chart.f,
        invQR: 1 / (t.seaRadius * ref.qLen),
        cameraHeight: camAboveSea,
        rot: rotCols(q),
        prevRot: rotCols(qp),
        refRel,
        refRelPrev,
        prevValid: true,
        bodyIndex: bi,
        fadeStart: t.fadeStart,
        fadeEnd: t.fadeEnd,
        detailRadius: t.detailFadeFraction * t.fadeStart,
        detailScale,
        profileSkip,
        // The flat band surface sits this much above the sheet: covers the chord sag of the coarsest cells and
        // depth rounding, so the coplanar surfaces never z-fight under 'greater-equal'.
        bandLift: 0.05 + (t.fadeEnd / 48) ** 2 / (8 * t.seaRadius),
        windSpeed: t.windSpeed,
        coxMunk: cm,
        subVariance: Math.max(0, cm - body.swellVariance - fftVar),
        choppiness: t.choppiness,
        tau,
        tauPrev: frac(prevUt / t.repeatPeriod),
        repeatPeriod: t.repeatPeriod,
        dt,
        glintReactive: t.glintReactive * reactiveScale,
        unresolvedFloor: t.unresolvedFloor,
        shoreFoamDepth: t.shoreFoamDepth,
        refractionDistortion: t.refractionDistortion * refractionScale,
        chromaticOffset: t.chromaticOffset,
        whitecaps: whitecapCoverage(t.windSpeed),
        swell: swellNow,
        swellPrevPhase,
        cascadeOrigin: tablesOf.cascades.spectra.map((c) => [frac(ref.x / c.band.length), frac(ref.y / c.band.length)]),
        cascades: tablesOf.cascades.spectra,
        cascadeResidual: tablesOf.residual,
        vessels: vf.zones,
        ripples: vf.ripples,
        ripple: rip,
        rippleAmplitude: t.rippleAmplitude,
        splashFoamTime: t.splashFoamTime,
        splashFoamSpread: t.splashFoamSpread,
        wake: vf.wake,
        seaLevel: t.seaRadius - t.radius,
        waveBound,
        chopScale,
        taaReactive: reactiveValue,
        field: { x: field.cx - ref.x, y: field.cy - ref.y, extent: field.extent },
        debugView,
        layerMask,
        detail: tablesOf.detail.map((l) => {
          // Planet-fixed: rotate and compress the reference's chart coordinates in float64, keep the fraction.
          const c = Math.cos(l.angle);
          const sn = Math.sin(l.angle);
          const L = tablesOf.cascades.spectra[3]!.band.length / l.scale;
          return { ...l, origin: [frac((c * ref.x - sn * ref.y) / L), frac((sn * ref.x + c * ref.y) / L)] as [number, number] };
        }),
        foamResidualDensity: t.foamResidualDensity,
        foamLaceAlbedo: t.foamLaceAlbedo,
        // Planet-fixed: the reference point along and across the wind in float64, modulo the streaks' period.
        streak: {
          sin: Math.sin(t.windDir),
          cos: Math.cos(t.windDir),
          along: mod(ref.x * Math.sin(t.windDir) + ref.y * Math.cos(t.windDir), FOAM_STREAK_PERIOD),
          across: mod(ref.x * Math.cos(t.windDir) - ref.y * Math.sin(t.windDir), FOAM_STREAK_PERIOD),
        },
        surf: {
          breakDepth: t.surfBreakDepth,
          // Travel time from depth h to the shore over a bed of constant slope: 2 sqrt(h) / (slope sqrt(g)).
          phasePerSqrtDepth: 2 / (t.surfBedSlope * Math.sqrt(t.gravity) * (t.repeatPeriod / Math.max(1, Math.round(t.repeatPeriod / t.surfPeriod)))),
          boresPerPeriod: Math.max(1, Math.round(t.repeatPeriod / t.surfPeriod)),
        },
        foamLevels,
        long: {
          spectrum: tablesOf.cascades.long,
          // Two copies rotated by -spread / +spread: each wave of the layer turns with its copy (and travels that
          // way), the two lattices are incommensurate, so their sum does not repeat.
          copies: [-t.longWaveSpread, t.longWaveSpread].map((angle) => {
            const c = Math.cos(angle);
            const sn = Math.sin(angle);
            const L = tablesOf.cascades.long.band.length;
            return { angle, origin: [frac((c * ref.x - sn * ref.y) / L), frac((sn * ref.x + c * ref.y) / L)] as [number, number] };
          }),
        },
      };
      if (uniformF.length !== OCEAN_UNIFORM_VEC4 * 4) throw new Error('ocean: uniform size mismatch');
      packOceanUniforms(data, uniformF, uniformU);
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      // Surface patches out to fadeEnd, culled against the view and the horizon.
      const visible = makeVisible(frame, chart, ref, (v) => quat.rotate(q, v), refRel);
      if (near) selectPatches({ camX: ref.x, camY: ref.y, camH: camAboveSea, maxDistance: t.fadeEnd, waveMargin: waveBound, seaRadius: t.seaRadius, visible }, patches);
      else patches.length = 0;
      patchCount = Math.min(patches.length, MAX_PATCHES);
      if (patches.length > MAX_PATCHES) coreOf(ctx).reportError(`ocean: ${patches.length} surface patches exceed the instance buffer (${MAX_PATCHES})`);
      for (let i = 0; i < patchCount; i++) {
        const p = patches[i]!;
        patchData[i * 4] = p.x0 - ref.x;
        patchData[i * 4 + 1] = p.y0 - ref.y;
        patchData[i * 4 + 2] = p.cell;
        patchData[i * 4 + 3] = p.level;
      }
      if (patchCount > 0) {
        device.queue.writeBuffer(patchBuffer, 0, patchData, 0, patchCount * 4);
        cloudGridData.set([bi, t.seaRadius, camAboveSea, 0]);
        device.queue.writeBuffer(cloudGridBuffer, 0, cloudGridData);
      }
      ctx.perf.counter('ocean.patches', patchCount);
      active = { body, chart, ref, vf, tau, dt, cameraHeight: camAboveSea, near, waves, layerMask, foamLevels };
      const fft = ensureFft(body);
      ctx.resources.publish('ocean.displacement', fft.dispView);
      ctx.resources.publish('ocean.derivatives', fft.derivView);
    },

    compute(_frame, encoder) {
      const a = active;
      if (!a) return;
      // The splash wake accumulates whenever a vessel is at the water; the waves only when they are drawn.
      vessels.updateWake(encoder, a.vf, a.dt, ctx.perf.gpuPass('ocean.wake') as GPUComputePassTimestampWrites | undefined);
      if (patchCount > 0) {
        // The mirror's cloud terms for this frame's view, per screen cell (the forward pass draws after this).
        const v = cloudGridScene.version();
        if (!cloudGridSceneGroup || v !== cloudGridSceneVersion) {
          cloudGridSceneVersion = v;
          cloudGridSceneGroup = device.createBindGroup({ label: 'ocean.cloudGridScene', layout: cloudGridSceneLayout, entries: cloudGridScene.entries() });
        }
        const pass = encoder.beginComputePass({ label: 'ocean.cloudGrid', timestampWrites: ctx.perf.gpuPass('ocean.cloudGrid') as GPUComputePassTimestampWrites | undefined });
        pass.setPipeline(cloudGridPipeline.get());
        pass.setBindGroup(0, _frame.frameBindGroup);
        pass.setBindGroup(1, cloudGridSceneGroup);
        pass.setBindGroup(2, cloudGridGroup);
        pass.dispatchWorkgroups(Math.ceil(CLOUD_GRID_W / 8), Math.ceil(CLOUD_GRID_H / 8));
        pass.end();
      }
      if (!a.waves) return;
      const fft = ensureFft(a.body);
      fft.update(encoder, a.tau, a.layerMask, ctx.perf.gpuPass('ocean.fft') as GPUComputePassTimestampWrites | undefined);
      ensureFoam(a.body).update(encoder, _frame.frameBindGroup, ctx.perf.gpuPass('ocean.foam') as GPUComputePassTimestampWrites | undefined);
      if (field.bake) {
        // This frame's uniforms hold the reference the bake area is relative to (offset 0: centred on it).
        field.bake = false;
        const pass = encoder.beginRenderPass({
          label: 'ocean.fieldBake',
          colorAttachments: [{ view: fieldLevels[0]!.view, loadOp: 'clear', clearValue: [1, 0, 0, 1], storeOp: 'store' }],
          timestampWrites: ctx.perf.gpuPass('ocean.fieldBake') as GPURenderPassTimestampWrites | undefined,
        });
        pass.setPipeline(fieldPipeline.get());
        pass.setBindGroup(0, _frame.frameBindGroup);
        pass.setBindGroup(1, fieldBakeGroup);
        pass.draw(3);
        pass.end();
        for (let m = 1; m < FIELD_MIPS; m++) {
          const mp = encoder.beginRenderPass({ label: 'ocean.fieldMip', colorAttachments: [{ view: fieldLevels[m]!.view, loadOp: 'clear', clearValue: [1, 0, 0, 1], storeOp: 'store' }] });
          mp.setPipeline(fieldMipPipeline.get());
          mp.setBindGroup(0, _frame.frameBindGroup);
          mp.setBindGroup(1, fieldLevels[m]!.src!);
          mp.draw(3);
          mp.end();
        }
      }
    },

    drawWater(_frame, pass) {
      const a = active;
      if (!a || patchCount === 0) return;
      const v = scene.version();
      if (!sceneGroup || v !== sceneVersion) {
        sceneVersion = v;
        sceneGroup = device.createBindGroup({ label: 'ocean.scene', layout: sceneLayout, entries: scene.entries() });
      }
      pass.setPipeline((debugView >= OCEAN_DEBUG_VIEWS.whiteCard && measureReady ? measurePipeline! : pipeline).get());
      pass.setBindGroup(1, sceneGroup);
      pass.setBindGroup(2, oceanGroup(ensureFft(a.body), ensureFoam(a.body)));
      pass.setVertexBuffer(0, gridBuffer);
      pass.setIndexBuffer(indexBuffer, 'uint16');
      pass.drawIndexed(indexCount, patchCount);
    },

    preTransparent(frame, encoder) {
      const a = active;
      if (!a || patchCount === 0 || reactiveValue <= 0) return;
      const v = reactiveScene.version();
      if (!reactiveSceneGroup || v !== reactiveSceneVersion) {
        reactiveSceneVersion = v;
        reactiveSceneGroup = device.createBindGroup({ label: 'ocean.reactiveScene', layout: reactiveSceneLayout, entries: reactiveScene.entries() });
      }
      const pass = encoder.beginRenderPass({
        label: 'ocean.reactive',
        colorAttachments: [{ view: ctx.resources.get('post.reactive'), loadOp: 'load', storeOp: 'store' }],
        timestampWrites: ctx.perf.gpuPass('ocean.reactive') as GPURenderPassTimestampWrites | undefined,
      });
      pass.setPipeline(reactivePipeline.get());
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setBindGroup(1, reactiveSceneGroup);
      pass.setBindGroup(2, reactiveGroup);
      pass.draw(3);
      pass.end();
    },

    /**
     * Every temporal sequence starts again (frame-exact capture): after this
     * the sea of the next frames is a function of the snapshot, the camera and the count of frames alone. Dropped:
     * the foam map's history (whitecaps and what they left: the next frame starts it from the wave field of the
     * snapshot, as a level that comes into view does), the FFT's previous frame, the impacts gathered from earlier
     * snapshots, the wet lines and the wake's foam, the chart's anchor (kept by hysteresis while the camera moves:
     * re-anchored where the nadir is) and with it the baked roughness field's centre. The waves themselves need
     * nothing: the swell, the FFT, the ripples and the surf are functions of the snapshot's time. All of it is
     * rebuilt by the next frame; until that frame the feature reports busy.
     */
    resetTemporal() {
      if (!temporalReset) return;
      for (const b of bodies.values()) {
        b.fft?.reset();
        b.foam?.reset();
      }
      vessels.resetTemporal();
      keeper.reset();
      field.chart = null;
      wasNear = false;
      rebuilding = true;
    },

    // (Busy until the near sea is in, as it was until its pipelines existed when the start began them: whoever waits
    // for idle - the harness before a capture, the app before it reveals a view - sees the sea whole.)
    isIdle: () => !rebuilding && nearSettled() && coreOf(ctx).shaders.pendingCompilations() === 0 && !(debugView >= OCEAN_DEBUG_VIEWS.whiteCard && !measureReady),

    dispose() {
      disposed = true;
      tablesWorker?.terminate();
      tablesWorker = null;
      for (const b of bodies.values()) {
        b.fft?.dispose();
        b.foam?.dispose();
      }
      vessels.dispose();
      fingerprinter?.dispose();
      for (const b of [nearFieldBuffer, uniformBuffer, patchBuffer, gridBuffer, indexBuffer, fieldBakeBuffer, cloudGridBuffer]) b.destroy();
      fieldTex.destroy();
      laceTex.destroy();
      cloudGridTex.destroy();
    },
  };
  return feature;
}
