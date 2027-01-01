/**
 * Volumetric clouds of the atmosphere feature: noise and coverage resources, the quarter-area march with
 * its temporal checkerboard resolve ('clouds.screen', 'clouds.depth'), and the cloud shadows
 * ('clouds.shadowMap' around the camera, 'clouds.coverageMap' beyond) with their placement handed to the
 * render core every frame through coreOf(ctx).setCloudShadowParams.
 */
import type { BodyDef } from '@/core/contracts/defs';
import type { BodyPose, FrameContext, RenderContext } from '@/core/contracts/render';
import { DEG, mat3, quat, v3, type Mat3, type Vec3 } from '@/core/math';
import { startWorker, type PageWorker } from '@/core/pageWorker';
import { addFullscreenPipeline, cameraBasis, coreOf, f16ToF32, readTexturePixels, taaJitter, type CoreApi, type FullscreenPipelineDesc, type ManagedTarget, PipelineSet, type Tracked } from '@/render/core';
import { resolveCoverageMap, urlCoverageFiles, type CoverageFiles } from './coverageSource';
import type { NoiseAnswer, NoiseVolume, NoiseVolumeRequest } from './noiseVolume';
import type { SheetTileAnswer, SheetTileRequest } from './sheetTile';
import { ATMOSPHERE_QUALITY } from './quality';
import { lowCeiling, sheetPixel, sheetRoom, resolveCloudParams, type CloudParams } from './params';
import { cameraInSphereSpace } from './shape';
import { FAIR_MEAN } from './shaders/cloudField';
import type { MarchBody } from './select';
import { FINE_TILE_SIZE, scissorOf } from './select';
import { CLOUD_DENSITY_WGSL, cloudMarchFsWgsl, CLOUD_NOISE_COMPUTE_WGSL, CLOUD_RESOLVE_FS_WGSL, CLOUD_SHADOW_PLACE_FS_WGSL, CLOUD_SHADOW_FILTER_FS_WGSL, CLOUD_SHADOW_MIP_FS_WGSL, cloudShadowFsWgsl } from './shaders/clouds';
import type { AtmoUniforms } from './uniforms';
import { CloudField } from './cloudField';

/** Equirectangular coverage map: row 0 = north, column 0 = longitude -180 deg; two bytes per texel (coverage, cloud top / 50 m). */
export interface CoverageImage {
  width: number;
  height: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface CloudSystemOptions {
  id: string;
  /**
   * The feature's pipeline set: every pipeline of the clouds is added to it and created ahead and
   * asynchronously; the passes run in frames whose set is ready, and what is done once outside a frame (the
   * noise volumes, a coverage map packed when its file arrives) waits for it.
   */
  pipes: PipelineSet;
  coverageMaps?: Record<string, CoverageImage>;
  /** Where the tile sets' manifests and global maps are read (default: the plain files under `RenderContext.tilesUrl`). */
  files?: CoverageFiles;
}

interface CoverageEntry {
  state: 'loading' | 'ready' | 'absent';
  /**
   * The layer draws from the map's REDUCED COVER and the full map is still on its way (coverageSource.ts):
   * the entry is `ready`, and the system is not idle until the full map has taken its place.
   */
  refining: boolean;
  /** Counts the textures the entry has held: a view made from an earlier one is stale. */
  generation: number;
  view: GPUTextureView | null;
  texture: GPUTexture | null;
  /** The map for pixels larger than its texels: blocks of COVERAGE_WIDE_BLOCK texels (see buildCoverageWide). */
  wide: GPUTexture | null;
  wideView: GPUTextureView | null;
  width: number;
}

/** Texels of the coverage map along one side of a block of its 'wide' texture (a power of two; the shaders skip log2 of it levels). */
const COVERAGE_WIDE_BLOCK = 8;
/** A coverage map as the layer reads it: (cover, cloud top). */
const COVERAGE_FORMAT: GPUTextureFormat = 'rg8unorm';
/** Texels of a coverage map's file written to the GPU in one task (256 rows of the 8192-wide map: sixteen bands). */
const COVERAGE_BAND_TEXELS = 8192 * 256;

const COVERAGE_VERTEX_WGSL = /* wgsl */ `
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
        }`;

/** A map's file packed into rg = (coverage, cloud top): grey + alpha sources carry them in r and a, colour sources in r and g. */
function coveragePackWgsl(greyAlpha: boolean): string {
  return /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        ${COVERAGE_VERTEX_WGSL}
        @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
          let t = textureLoad(src, vec2i(p.xy), 0);
          return vec4f(t.r, ${greyAlpha ? 't.a' : 't.g'}, 0.0, 1.0);
        }`;
}

/**
 * The two passes of a wide coverage map (CloudSystem.buildCoverageWide): level 0 from the map's blocks
 * (`first`), each further level from the one before.
 */
function coverageWideWgsl(first: boolean): string {
  const B = COVERAGE_WIDE_BLOCK;
  return first
    ? /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        ${COVERAGE_VERTEX_WGSL}
        @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
          let size = vec2i(textureDimensions(src));
          let base = vec2i(p.xy) * ${B};
          var sum = vec3f(0.0);
          for (var y = 0; y < ${B}; y++) {
            for (var x = 0; x < ${B}; x++) {
              let t = textureLoad(src, min(base + vec2i(x, y), size - 1), 0);
              sum += vec3f(t.r, t.r * t.r, t.r * t.g);
            }
          }
          return vec4f(sum / ${B * B}.0, 1.0);
        }`
    : /* wgsl */ `
        @group(0) @binding(0) var src: texture_2d<f32>;
        ${COVERAGE_VERTEX_WGSL}
        @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
          let size = vec2i(textureDimensions(src));
          let base = vec2i(p.xy) * 2;
          var sum = vec3f(0.0);
          for (var j = 0; j < 4; j++) {
            sum += textureLoad(src, min(base + vec2i(j & 1, j >> 1), size - 1), 0).rgb;
          }
          return vec4f(sum * 0.25, 1.0);
        }`;
}

export interface CloudShadowPlacement {
  bodyIndex: number;
  originRelCam: Vec3;
  /** Unit +u axis. */
  axisU: Vec3;
  /** +v axis, perpendicular to u and to `dir`; longer than unit by the factor by which the map is narrower along v than along u (see placeShadow). */
  axisV: Vec3;
  /** Unit projection direction (towards the sun). */
  dir: Vec3;
  halfExtent: number;
  opticalDepthScale: number;
}

const BASE_SIZE = 128;
const BILLOW_SIZE = 128;
const WARP_SIZE = 64;
/** The projection of the shadow map is kept at least this far above the horizon of the map centre. */
const SHADOW_MIN_ELEVATION = 3 * DEG;
/** Below this sun elevation at the map centre the near map is switched off (the ground is unlit). */
const SHADOW_OFF_ELEVATION = -2 * DEG;
const SHADOW_MAX_HALF_EXTENT = 2.5e6;
/** Targets of the shadow pass: the map the render core reads, and the moments of the extinction for this package's lookups. */
const SHADOW_TARGETS: GPUColorTargetState[] = [{ format: 'rgba32float' }, { format: 'rgba16float' }];
/**
 * Levels of the moment map: the air and the far side of a cloud read it blurred (a shadow hundreds of
 * metres from the cloud that casts it has a penumbra, and 24 samples of a sight line cannot carry edges: towards the
 * horizon each stands for kilometres).
 */
const MOMENT_MIPS = 7;
/** Most marches of a pixel that its radiance averages: in the game, and in a deterministic still. */
const HISTORY_MARCHES = 8;
const HISTORY_MARCHES_STILL = 32;
/** From a jump of the clouds' time of more than this, s, they count as other clouds: nothing of the last frame's holds. */
const OTHER_CLOUDS_S = 60;
/** Change of the sun's direction over four frames (rad) from which a cloud pixel keeps no history at all. */
const LIGHT_CHANGE_FULL = 0.2 * DEG;

const mod = (x: number, m: number): number => ((x % m) + m) % m;

/**
 * The time whose clouds are shown: the simulation's, so that everyone sees the same cloud in the same place.
 * While it runs more than `maxRate` times faster than real time the clouds of its beginning are held: they would
 * race past, another picture in every frame. That is so in a time warp (`warp` = its factor), also in a frame in which
 * the clock stands, and after a page has hung. `lastUt` = null on the first frame.
 */
export function cloudClock(shown: number, lastUt: number | null, ut: number, realDt: number, maxRate: number, warp: number): number {
  return lastUt !== null && ut >= lastUt && (warp > maxRate || ut - lastUt > realDt * maxRate) ? shown : ut;
}

/**
 * Where a point that drifts with the clouds stood in the previous frame, relative to the eye of then: turn x p +
 * shift, for p relative to the eye now. The clouds turn with the body and, by `blown` (rad) since the previous
 * frame, about its axis with the wind.
 */
export function cloudMotion(pose: Pick<BodyPose, 'centerRelCam' | 'qFixedToRoot' | 'prevCenterRelCam' | 'prevQFixedToRoot'>, blown: number): { turn: Mat3; shift: Vec3 } {
  const back = quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, -blown);
  const turn = mat3.fromQuat(quat.mul(quat.mul(pose.prevQFixedToRoot, back), quat.conj(pose.qFixedToRoot)));
  return { turn, shift: v3.sub(pose.prevCenterRelCam, mat3.mulVec(turn, pose.centerRelCam)) };
}

/**
 * Axes of the cloud shadow map for a projection direction `dir` (unit, towards the sun) at a place whose
 * vertical is `up` (unit), on a body whose spin axis is `spin` (unit); all in the same frame.
 *
 * u is horizontal at the place and across the sun's azimuth; v = dir x u then lies in the vertical plane of
 * the sun and points upwards: it is the axis along which a low sun draws a texel out on the ground, the one
 * the map is made narrower along (see CloudSystem.placeShadow). Any other u - across the spin axis, say, which
 * is nearly vertical for a sun in the east or west away from the equator - puts the narrow axis across the
 * azimuth: texels that are needles a hundred times longer than wide along it, and the shadow of every cloud
 * a comb of hairlines. Under a sun near the zenith the azimuth is undefined and the axis across the spin
 * axis takes over; there the map is square on the ground whatever its axes.
 */
export function cloudShadowAxes(up: Vec3, dir: Vec3, spin: Vec3): { u: Vec3; v: Vec3 } {
  let spinU = v3.cross(spin, dir);
  if (v3.lenSq(spinU) < 1e-6) spinU = v3.cross(v3.anyOrthogonal(spin), dir);
  spinU = v3.normalize(spinU);
  const across = v3.cross(up, dir);
  const level = v3.len(across);
  let u = spinU;
  if (level > 0.2) {
    const t = Math.min(Math.max((level - 0.2) / 0.3, 0), 1);
    const w = t * t * (3 - 2 * t);
    const sign = v3.dot(across, spinU) < 0 ? -1 : 1;
    u = v3.normalize(v3.add(v3.scale(across, w / level), v3.scale(spinU, sign * (1 - w))));
  }
  return { u, v: v3.cross(dir, u) };
}

/** Angle (rad) of a pixel of the half-resolution cloud buffers. */
const halfPixelAngle = (frame: FrameContext): number => (2 * Math.tan(frame.camera.fovY / 2)) / Math.ceil(frame.renderSize[1] / 2);

export class CloudSystem {
  private readonly ctx: RenderContext;
  private readonly core: CoreApi;
  private readonly device: GPUDevice;
  private readonly id: string;
  /** The feature's pipeline set (CloudSystemOptions.pipes). */
  private readonly pipes: PipelineSet;

  // --- noise
  private baseNoise: GPUTextureView;
  /** The billows and the waves that bend the low clouds (shaders/cloudField.ts). */
  private billowNoise: GPUTextureView;
  private readonly noiseTextures: GPUTexture[] = [];
  private warpNoise: GPUTextureView;
  /** The tiles that the far clouds are made of (shaders/cloudSheet.ts) and what samples them. */
  private windTile: GPUTextureView;
  private puffTile: GPUTextureView;
  private readonly sheetSampler: GPUSampler;
  private readonly tileWorkers: PageWorker[] = [];
  private readonly field: CloudField;
  private noiseReady = false;
  private noiseWorker: PageWorker | null = null;
  private disposed = false;
  /** The noise volumes will never be there (their pass could not be built, or their generation failed: reported). No cloud is drawn, and nothing is on its way. */
  private noiseFailed = false;
  private noiseFade: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  /** The pass that generates a noise volume (one of the set) and the layout of its group. */
  private readonly noisePipeline: Tracked<GPUComputePipeline>;
  private readonly noiseLayout: GPUBindGroupLayout;

  // --- coverage
  /** Group of the passes that pack a coverage map and build its wide map: one texture read texel by texel. */
  private readonly coverageLayout: GPUBindGroupLayout;
  /** A map's file packed into (cover, cloud top): from grey + alpha, from colour. Created ahead (the set). */
  private readonly packPipelines: { greyAlpha: Tracked<GPURenderPipeline>; colour: Tracked<GPURenderPipeline> };
  /** The two passes of a wide map (see `buildCoverageWide`). */
  private readonly wideFirst: Tracked<GPURenderPipeline>;
  private readonly wideNext: Tracked<GPURenderPipeline>;
  private readonly coverage = new Map<string, CoverageEntry>();
  private readonly neutralCoverage: GPUTextureView;
  private coverageNow: GPUTextureView;
  private readonly neutralCoverageWide: GPUTextureView;
  private coverageWideNow: GPUTextureView;
  private coverageCore: GPUTextureView;
  private coverageCoreKey = '';
  private files: CoverageFiles | null = null;
  /** Coverage textures that another has replaced (a reduced cover, its wide map): destroyed with the system. */
  private readonly retired: GPUTexture[] = [];

  // --- targets
  private readonly quarterColor: ManagedTarget;
  private readonly quarterGeom: ManagedTarget;
  private readonly screen: ManagedTarget;
  private readonly depth: ManagedTarget;
  private readonly motion: ManagedTarget;
  /** Radiance history and cloud geometry: two targets each, written and read in alternate frames (`cur`). */
  private readonly histories: [ManagedTarget, ManagedTarget];
  private readonly geoms: [ManagedTarget, ManagedTarget];
  private cur = 0;
  private readonly fineColor: GPUTexture;
  private readonly fineGeom: GPUTexture;
  private readonly fineColorTexView: GPUTextureView;
  private readonly fineGeomTexView: GPUTextureView;
  private shadowTex: GPUTexture;
  private shadowScratch: GPUTexture;
  private shadowTexView: GPUTextureView;
  private shadowScratchView: GPUTextureView;
  /** 'clouds.shadowMap': the marched map filtered for the render core's single bilinear lookup. */
  private shadowPub: GPUTexture;
  private shadowPubView: GPUTextureView;
  /** Moments of the extinction along each sun line (what the package's own lookups read), and their scratch target. */
  private momentTex: GPUTexture;
  private momentScratch: GPUTexture;
  private momentTexView: GPUTextureView;
  private momentMipViews: GPUTextureView[] = [];
  private momentScratchView: GPUTextureView;
  private momentMipGroups: GPUBindGroup[] = [];
  private shadowSize = 0;
  /** The shadow map is marched with half the density steps per line (the camera is far away). */
  private shadowCoarse = false;
  /** Angle of the half-resolution pixel that the map was marched for. */
  private shadowPixel = 0;

  // --- pipelines
  private readonly marchLayout: GPUBindGroupLayout;
  private readonly marchFineLayout: GPUBindGroupLayout;
  private readonly resolveLayout: GPUBindGroupLayout;
  private readonly shadowLayout: GPUBindGroupLayout;
  private readonly shadowPlaceLayout: GPUBindGroupLayout;
  private readonly shadowFilterLayout: GPUBindGroupLayout;
  private readonly shadowFilterPipeline: Tracked<GPURenderPipeline>;
  private readonly momentMipLayout: GPUBindGroupLayout;
  private readonly momentMipPipeline: Tracked<GPURenderPipeline>;
  /** The march of the clouds near by, for the fine levels of quality and for the coarse ones, and the clouds so far away that they are sheets. */
  private readonly marchPipelines: Record<'fine' | 'coarse', Tracked<GPURenderPipeline>>;
  private readonly sheetPipeline: Tracked<GPURenderPipeline>;
  /** The march of the level the page starts with is made with everything else; the other one when such a level is first chosen: the first draws until it is there. */
  private readonly firstMarch: 'fine' | 'coarse';
  private readonly otherMarch: PipelineSet;
  private marchLevel: 'fine' | 'coarse';
  /** ... which is so now. */
  private settling = false;
  private readonly marchFinePipeline: Tracked<GPURenderPipeline>;
  private readonly resolvePipeline: Tracked<GPURenderPipeline>;
  private readonly shadowPipeline: Tracked<GPURenderPipeline>;
  private readonly shadowPackedPipeline: Tracked<GPURenderPipeline>;
  private readonly shadowPlacePipeline: Tracked<GPURenderPipeline>;
  private marchGroup: GPUBindGroup | null = null;
  private marchFineGroup: GPUBindGroup | null = null;
  private resolveGroups: GPUBindGroup[] = [];
  private shadowGroup: GPUBindGroup | null = null;
  private shadowPlaceGroup: GPUBindGroup | null = null;
  private shadowFilterGroup: GPUBindGroup | null = null;
  private groupKey = '';
  private resourceVersion = 0;

  // --- per-frame state
  private readonly params = new Map<string, CloudParams>();
  private bodyId: string | null = null;
  private cloudTime = 0;
  private lastUt: number | null = null;
  private lastMarchFrame = -10;
  private lastTargetKey = '';
  private lastExposure = 1;
  private historyValid = false;
  private lastSunFixed: Vec3 | null = null;
  private lastSunIlluminance = 0;
  private readonly lightChange: number[] = [0, 0, 0, 0];
  /** Checkerboard phase of this frame, 0..3. */
  phase = 0;

  // --- shadow map placement
  private anchorFixed: Vec3 | null = null;
  private anchorBody: string | null = null;
  private shadowHalfExtent = 0;
  /** Extent of the map along v as a share of its extent along u (1 = square in its own plane). */
  private shadowVScale = 1;
  private shadowIJ: [number, number] = [0, 0];
  private shadowValid = false;
  private shadowOn = false;
  /** This frame marches the whole map again. */
  private shadowFull = false;
  /** By how many texels its origin has moved since the last frame. */
  private shadowShift: [number, number] = [0, 0];
  /** In how many rounds of 16 turns each of its texels is marched again (a turn is two frames, in a time warp one). */
  private shadowRounds = 1;
  /** Nothing of the shadow map is due this frame. */
  private shadowRests = false;
  /** The body is near, but beside the picture: nothing of its clouds is drawn. */
  private beside = false;
  /** The eye is over the roof of the clouds, where far ones are sheets. */
  private overRoof = true;
  private placement: CloudShadowPlacement | null = null;

  constructor(
    ctx: RenderContext,
    private readonly uniformBuffer: GPUBuffer,
    private readonly options: CloudSystemOptions,
  ) {
    this.ctx = ctx;
    this.core = coreOf(ctx);
    const device = (this.device = ctx.device);
    const id = (this.id = options.id);
    ctx.shaders.register('atmosphere_cloud_density', CLOUD_DENSITY_WGSL);

    const neutral3d = (label: string): GPUTextureView => {
      const t = device.createTexture({ label, format: 'rgba8unorm', dimension: '3d', size: [1, 1, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture: t }, new Uint8Array([128, 128, 128, 128]), {}, [1, 1, 1]);
      return t.createView();
    };
    this.baseNoise = neutral3d(`${id}.cloudNoise.pending`);
    this.billowNoise = this.warpNoise = this.baseNoise;
    const cov = device.createTexture({ label: `${id}.coverage.neutral`, format: 'rg8unorm', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: cov }, new Uint8Array([0, 0, 0, 0]), {}, [1, 1]);
    this.neutralCoverage = this.coverageNow = this.coverageCore = this.windTile = this.puffTile = cov.createView();
    this.sheetSampler = device.createSampler({ label: `${id}.cloudTile`, addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 });
    const covWide = device.createTexture({ label: `${id}.coverage.wide.neutral`, format: 'rgba8unorm', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: covWide }, new Uint8Array([0, 0, 0, 0]), {}, [1, 1]);
    this.neutralCoverageWide = this.coverageWideNow = covWide.createView();

    const RT = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    this.quarterColor = this.core.createTarget(`${id}.cloud.fresh`, 'rgba16float', 0.25);
    this.quarterGeom = this.core.createTarget(`${id}.cloud.freshGeom`, 'rgba32float', 0.25);
    this.screen = this.core.createTarget(`${id}.cloud.screen`, 'rgba16float', 0.5, RT | GPUTextureUsage.COPY_SRC);
    this.depth = this.core.createTarget(`${id}.cloud.depth`, 'rg32float', 0.5);
    this.motion = this.core.createTarget(`${id}.cloud.motion`, 'rgba16float', 0.5);
    this.geoms = [0, 1].map((i) => this.core.createTarget(`${id}.cloud.geom${i}`, 'rgba32float', 0.5, RT | GPUTextureUsage.COPY_SRC)) as [ManagedTarget, ManagedTarget];
    this.histories = [0, 1].map((i) => this.core.createTarget(`${id}.cloud.history${i}`, 'rgba16float', 0.5)) as [ManagedTarget, ManagedTarget];
    const tile = (label: string, format: GPUTextureFormat): GPUTexture => this.core.createTextureChecked({ label, format, size: [FINE_TILE_SIZE, FINE_TILE_SIZE], usage: RT | GPUTextureUsage.COPY_SRC });
    this.fineColor = tile(`${id}.cloud.fine`, 'rgba16float');
    this.fineGeom = tile(`${id}.cloud.fineGeom`, 'rgba32float');
    this.fineColorTexView = this.fineColor.createView();
    this.fineGeomTexView = this.fineGeom.createView();
    this.shadowTex = this.shadowScratch = this.shadowPub = this.momentTex = this.momentScratch = null as unknown as GPUTexture;
    this.shadowTexView = this.shadowScratchView = this.shadowPubView = this.momentTexView = this.momentScratchView = null as unknown as GPUTextureView;
    this.allocateShadow(1024);

    const F = GPUShaderStage.FRAGMENT;
    const tex = (binding: number, sampleType: GPUTextureSampleType = 'float', viewDimension: GPUTextureViewDimension = '2d'): GPUBindGroupLayoutEntry => ({ binding, visibility: F, texture: { sampleType, viewDimension } });
    const uniform: GPUBindGroupLayoutEntry = { binding: 0, visibility: F, buffer: { type: 'uniform' } };
    this.marchLayout = device.createBindGroupLayout({
      label: `${id}.cloudMarch`,
      entries: [uniform, tex(1), tex(2, 'float', '3d'), tex(4, 'float', '2d-array'), tex(5, 'float', '2d-array'), tex(6), tex(7, 'unfilterable-float'), tex(9), tex(15), { binding: 16, visibility: F, sampler: {} }, tex(17), ...CloudField.layoutEntries(F)],
    });
    this.marchFineLayout = device.createBindGroupLayout({
      label: `${id}.cloudMarchFine`,
      entries: [uniform, tex(1), tex(2, 'float', '3d'), tex(4, 'float', '2d-array'), tex(5, 'float', '2d-array'), tex(7, 'depth'), tex(9), tex(15), { binding: 16, visibility: F, sampler: {} }, tex(17), ...CloudField.layoutEntries(F)],
    });
    this.resolveLayout = device.createBindGroupLayout({
      label: `${id}.cloudResolve`,
      entries: [uniform, tex(1, 'unfilterable-float'), tex(2, 'unfilterable-float'), tex(3), tex(4, 'unfilterable-float'), tex(5, 'unfilterable-float')],
    });
    this.shadowLayout = device.createBindGroupLayout({
      label: `${id}.cloudShadow`,
      entries: [uniform, tex(1), tex(2, 'float', '3d'), tex(9), tex(15), { binding: 16, visibility: F, sampler: {} }, tex(17), ...CloudField.layoutEntries(F)],
    });
    // Every pipeline of the clouds is added to the feature's set (created ahead, asynchronously; none in a
    // frame, none when a map arrives): the passes over a whole target as the core's fullscreenPipeline builds them.
    const pipes = (this.pipes = options.pipes);
    this.field = new CloudField(ctx, this.core, id, pipes);
    const fullscreenPipeline = (desc: FullscreenPipelineDesc): Tracked<GPURenderPipeline> => addFullscreenPipeline(pipes.add, ctx, desc);
    this.otherMarch = new PipelineSet(this.core.shaders, `${id}, the clouds of another level`, this.core.reportError);
    this.firstMarch = this.marchLevel = this.marchWanted();
    const march = (level: 'fine' | 'coarse'): Tracked<GPURenderPipeline> =>
      addFullscreenPipeline((level === this.firstMarch ? pipes : this.otherMarch).add, ctx, {
        label: `${id}.cloudMarch${level === 'coarse' ? '.coarse' : ''}`,
        fragment: cloudMarchFsWgsl('bodies', level === 'coarse'),
        layouts: [this.marchLayout],
        // (Over the sheets: what they send comes through as far as the cloud in front lets it. The distances are those of the cloud in front.)
        targets: [{ format: 'rgba16float', blend: { color: { srcFactor: 'one', dstFactor: 'src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'src-alpha' } } }, { format: 'rgba32float' }],
      });
    this.marchPipelines = { fine: march('fine'), coarse: march('coarse') };
    this.sheetPipeline = fullscreenPipeline({ label: `${id}.cloudSheets`, fragment: cloudMarchFsWgsl('sheets'), layouts: [this.marchLayout], targets: [{ format: 'rgba16float' }, { format: 'rgba32float' }] });
    this.marchFinePipeline = fullscreenPipeline({ label: `${id}.cloudMarchFine`, fragment: cloudMarchFsWgsl('far'), layouts: [this.marchFineLayout], targets: [{ format: 'rgba16float' }, { format: 'rgba32float' }] });
    this.shadowPlaceLayout = device.createBindGroupLayout({ label: `${id}.cloudShadowPlace`, entries: [uniform, tex(1, 'unfilterable-float'), tex(2, 'unfilterable-float')] });
    this.resolvePipeline = fullscreenPipeline({
      label: `${id}.cloudResolve`,
      fragment: CLOUD_RESOLVE_FS_WGSL,
      layouts: [this.resolveLayout],
      targets: [{ format: 'rgba16float' }, { format: 'rg32float' }, { format: 'rgba32float' }, { format: 'rgba16float' }, { format: 'rgba16float' }],
    });
    this.shadowPipeline = fullscreenPipeline({ label: `${id}.cloudShadow`, fragment: cloudShadowFsWgsl(false), layouts: [this.shadowLayout], targets: SHADOW_TARGETS });
    this.shadowPackedPipeline = fullscreenPipeline({ label: `${id}.cloudShadowPacked`, fragment: cloudShadowFsWgsl(true), layouts: [this.shadowLayout], targets: SHADOW_TARGETS });
    this.shadowPlacePipeline = fullscreenPipeline({ label: `${id}.cloudShadowPlace`, fragment: CLOUD_SHADOW_PLACE_FS_WGSL, layouts: [this.shadowPlaceLayout], targets: SHADOW_TARGETS });
    this.shadowFilterLayout = device.createBindGroupLayout({ label: `${id}.cloudShadowFilter`, entries: [uniform, tex(1, 'unfilterable-float')] });
    this.shadowFilterPipeline = fullscreenPipeline({ label: `${id}.cloudShadowFilter`, fragment: CLOUD_SHADOW_FILTER_FS_WGSL, layouts: [this.shadowFilterLayout], targets: [{ format: 'rgba32float' }] });
    this.momentMipLayout = device.createBindGroupLayout({ label: `${id}.cloudShadowMips`, entries: [tex(0)] });
    this.momentMipPipeline = fullscreenPipeline({ label: `${id}.cloudShadowMips`, fragment: CLOUD_SHADOW_MIP_FS_WGSL, layouts: [this.momentMipLayout], targets: [{ format: 'rgba16float' }] });

    // What is made once, outside a frame, has its pipelines in the set too: none is created synchronously.
    this.noiseLayout = device.createBindGroupLayout({
      label: `${id}.cloudNoise`,
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      ],
    });
    this.noisePipeline = pipes.add((module) =>
      device.createComputePipeline({
        label: `${id}.cloudNoise`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.noiseLayout] }),
        compute: { module: module(`${id}.cloudNoise`, CLOUD_NOISE_COMPUTE_WGSL), entryPoint: 'main' },
      }),
    );
    this.coverageLayout = device.createBindGroupLayout({ label: `${id}.coverage`, entries: [tex(0)] });
    const pack = (greyAlpha: boolean): Tracked<GPURenderPipeline> => this.coveragePipeline(`${id}.coverage.pack`, coveragePackWgsl(greyAlpha), 'rg8unorm');
    this.packPipelines = { greyAlpha: pack(true), colour: pack(false) };
    this.wideFirst = this.coveragePipeline(`${id}.coverage.wide`, coverageWideWgsl(true), 'rgba8unorm');
    this.wideNext = this.coveragePipeline(`${id}.coverage.wide.mip`, coverageWideWgsl(false), 'rgba8unorm');
    // The mip chain of a coverage map is the core's: its pipeline for the maps' format, ahead as well.
    void this.core.mips.prepare(COVERAGE_FORMAT);

    this.generateNoise().catch((e: unknown) => {
      this.noiseFailed = true;
      this.core.reportError(`${id}: cloud noise generation failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /** A pass that reads one texture texel by texel into a target of `format` (a coverage map packed, a wide map's level), added to the set. */
  private coveragePipeline(label: string, wgsl: string, format: GPUTextureFormat): Tracked<GPURenderPipeline> {
    return this.pipes.add((module) => {
      const m = module(label, wgsl);
      return this.device.createRenderPipeline({
        label,
        layout: this.device.createPipelineLayout({ label, bindGroupLayouts: [this.coverageLayout] }),
        vertex: { module: m, entryPoint: 'vs' },
        fragment: { module: m, entryPoint: 'fs', targets: [{ format }] },
      });
    });
  }

  // ------------------------------------------------------------------------------------------ resources

  /** Changes whenever a view handed out by this object was replaced (target sizes, coverage, noise). */
  get version(): number {
    return this.resourceVersion + this.screen.version + this.depth.version + this.motion.version + this.geoms[0].version + this.geoms[1].version;
  }
  /** Which of the two geometry targets this frame writes: `geomView` alternates between two views with it. */
  get parity(): number {
    return this.cur;
  }
  get screenView(): GPUTextureView {
    return this.screen.view;
  }
  get depthView(): GPUTextureView {
    return this.depth.view;
  }
  /** Motion of the clouds over the screen ('clouds.motion'). */
  get motionView(): GPUTextureView {
    return this.motion.view;
  }
  /** Half-resolution cloud geometry along each ray (begin, end, mean distance; mean 3.0e38 = no cloud), for the atmosphere march. */
  get geomView(): GPUTextureView {
    return this.geoms[this.cur]!.view;
  }
  /** Tile targets of the full-resolution cloud march (radiance / transmittance, geometry), texel (0, 0) = `atmo.tile.xy`. */
  get fineColorView(): GPUTextureView {
    return this.fineColorTexView;
  }
  get fineGeomView(): GPUTextureView {
    return this.fineGeomTexView;
  }
  /** 'clouds.shadowMap': the map the render core's lighting reads. */
  get shadowView(): GPUTextureView {
    return this.shadowPubView;
  }
  /** Moments of the extinction along each sun line: what the passes of this package read (chunk "atmosphere_cloud_shadow"). */
  get shadowMomentView(): GPUTextureView {
    return this.momentTexView;
  }
  get coverageView(): GPUTextureView {
    return this.coverageNow;
  }
  /** The coverage map for pixels larger than its texels (see buildCoverageWide): what the far shadow term of this package reads. */
  get coverageWideView(): GPUTextureView {
    return this.coverageWideNow;
  }
  /**
   * 'clouds.coverageMap' for the render core's far shadow term, which reads level 0 of what it is given: a
   * view that starts at the level whose texels are as large as a screen pixel on the body (a pixel that
   * spans twenty kilometres must not take the shadow of one five-kilometre texel).
   */
  get coverageCoreView(): GPUTextureView {
    return this.coverageCore;
  }

  private allocateShadow(size: number): void {
    if (size === this.shadowSize) return;
    if (this.shadowSize > 0) {
      this.shadowTex.destroy();
      this.shadowScratch.destroy();
      this.shadowPub.destroy();
      this.momentTex.destroy();
      this.momentScratch.destroy();
    }
    this.shadowSize = size;
    // (The copies: a map that moves; `readShadowMaps`, for tests and diagnosis.)
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    const make = (label: string): GPUTexture => this.core.createTextureChecked({ label, format: 'rgba32float', size: [size, size], usage });
    this.shadowTex = make(`${this.id}.cloudShadow`);
    this.shadowScratch = make(`${this.id}.cloudShadow.scratch`);
    this.shadowTexView = this.shadowTex.createView();
    this.shadowScratchView = this.shadowScratch.createView();
    this.shadowPub = make(`${this.id}.cloudShadow.filtered`);
    this.shadowPubView = this.shadowPub.createView();
    const moments = (label: string, mipLevelCount: number): GPUTexture => this.core.createTextureChecked({ label, format: 'rgba16float', size: [size, size], mipLevelCount, usage });
    this.momentTex = moments(`${this.id}.cloudShadow.moments`, MOMENT_MIPS);
    this.momentScratch = moments(`${this.id}.cloudShadow.moments.scratch`, 1);
    this.momentTexView = this.momentTex.createView();
    this.momentMipViews = Array.from({ length: MOMENT_MIPS }, (_, baseMipLevel) => this.momentTex.createView({ baseMipLevel, mipLevelCount: 1 }));
    this.momentScratchView = this.momentScratch.createView();
    this.shadowValid = false;
    this.resourceVersion++;
  }

  /** Generate the three noise volumes on the GPU, equalise the histogram of the first on the CPU and upload them with mips. */
  private async generateNoise(): Promise<void> {
    const device = this.device;
    const tiles = Promise.all([this.sheetTile('wind'), this.sheetTile('puffs')]);
    tiles.catch(() => undefined);   // (Heard below, when the volumes are there.)
    // The pass's pipeline is one of the set's, and it is asked for by itself here: the volumes are generated as
    // soon as this one small pipeline exists, beside the compilation of the march's. A pass that cannot be built
    // ends this in an error.
    await this.core.shaders.warm([this.noisePipeline]);
    if (this.disposed) return;
    const layout = this.noiseLayout;
    const pipeline = this.noisePipeline.get();
    const f16 = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) f16[i] = f16ToF32(i);
    // What follows a volume's generation - the half floats decoded, the channels equalised, the mip levels,
    // their bytes - is done off the page's main thread (noiseVolume.ts: two tasks of about 90 ms were here).
    const worker = startWorker((Worker) => new Worker(new URL('./noiseWorker.ts', import.meta.url), { type: 'module', name: `${this.id}-cloud-noise` }));
    this.noiseWorker = worker;
    const finish = (raw: Uint16Array<ArrayBuffer>, size: number, equalised: number): Promise<NoiseVolume> =>
      new Promise((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent<NoiseAnswer>): void => (ev.data.ok ? resolve(ev.data.volume) : reject(new Error(ev.data.error)));
        worker.onerror = (ev): void => reject(new Error(`the noise worker failed${ev.message ? `: ${ev.message}` : ''}`));
        const request: NoiseVolumeRequest = { raw, size, equalised, f16 };
        worker.postMessage(request, [raw.buffer]);
      });

    const generate = async (size: number, kind: number): Promise<Uint16Array<ArrayBuffer>> => {
      const tex = this.core.createTextureChecked({ label: `${this.id}.cloudNoise.gen${kind}`, format: 'rgba16float', dimension: '3d', size: [size, size, size], usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
      const u = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(u, 0, new Uint32Array([size, kind, 0, 0]));
      const group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: tex.createView() }, { binding: 1, resource: { buffer: u } }] });
      const bytesPerRow = size * 8;
      const buffer = device.createBuffer({ size: bytesPerRow * size * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder({ label: `${this.id}.cloudNoise` });
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(size / 4, size / 4, size / 4);
      pass.end();
      encoder.copyTextureToBuffer({ texture: tex }, { buffer, bytesPerRow, rowsPerImage: size }, [size, size, size]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      // (A copy out of the mapped range: it goes to the worker, the range goes back to the device.)
      const raw = new Uint16Array(buffer.getMappedRange()).slice();
      buffer.unmap();
      buffer.destroy();
      tex.destroy();
      u.destroy();
      return raw;
    };

    const upload = (label: string, levels: Uint8Array<ArrayBuffer>[], size: number): GPUTextureView => {
      const tex = this.core.createTextureChecked({ label, format: 'rgba8unorm', dimension: '3d', size: [size, size, size], mipLevelCount: levels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      let n = size;
      levels.forEach((bytes, mipLevel) => {
        device.queue.writeTexture({ texture: tex, mipLevel }, bytes, { bytesPerRow: n * 4, rowsPerImage: n }, [n, n, n]);
        n >>= 1;
      });
      this.noiseTextures.push(tex);
      return tex.createView();
    };

    try {
      // The base volume: every channel equalised (shape, cells, smooth, fine cells). The other two are lengths, not thresholds.
      const base = await finish(await generate(BASE_SIZE, 0), BASE_SIZE, 4);
      const billow = await finish(await generate(BILLOW_SIZE, 1), BILLOW_SIZE, 0);
      const warp = await finish(await generate(WARP_SIZE, 2), WARP_SIZE, 0);
      this.noiseFade = base.fade;
      this.baseNoise = upload(`${this.id}.cloudNoise.base`, base.levels, BASE_SIZE);
      this.billowNoise = upload(`${this.id}.cloudNoise.billow`, billow.levels, BILLOW_SIZE);
      this.warpNoise = upload(`${this.id}.cloudNoise.warp`, warp.levels, WARP_SIZE);
      [this.windTile, this.puffTile] = await tiles;
      this.noiseReady = true;
      this.resourceVersion++;
    } finally {
      worker.terminate();
    }
  }

  /** A tile of the far clouds (sheetTile.ts), made in a worker of its own. */
  private async sheetTile(kind: SheetTileRequest['kind']): Promise<GPUTextureView> {
    const worker = startWorker((Worker) => new Worker(new URL('./sheetWorker.ts', import.meta.url), { type: 'module', name: `${this.id}-cloud-${kind}` }));
    this.tileWorkers.push(worker);
    try {
      const levels = await new Promise<Uint8Array<ArrayBuffer>[]>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent<SheetTileAnswer>): void => (ev.data.ok ? resolve(ev.data.levels) : reject(new Error(ev.data.error)));
        worker.onerror = (ev): void => reject(new Error(`the worker of the cloud tiles failed${ev.message ? `: ${ev.message}` : ''}`));
        const request: SheetTileRequest = { kind };
        worker.postMessage(request);
      });
      const size = 1 << (levels.length - 1);
      const tex = this.core.createTextureChecked({ label: `${this.id}.cloudTile.${kind}`, format: 'rgba8unorm', size: [size, size, 1], mipLevelCount: levels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      levels.forEach((bytes, mipLevel) => this.device.queue.writeTexture({ texture: tex, mipLevel }, bytes, { bytesPerRow: (size >> mipLevel) * 4 }, [size >> mipLevel, size >> mipLevel, 1]));
      this.noiseTextures.push(tex);
      return tex.createView();
    } finally {
      worker.terminate();
    }
  }

  private paramsFor(def: BodyDef): CloudParams {
    let p = this.params.get(def.id);
    if (!p) {
      const r = resolveCloudParams(def.render.clouds!);
      for (const problem of r.problems) this.core.reportError(`${this.id}: ${def.id}.clouds: ${problem}`);
      p = r.params;
      this.params.set(def.id, p);
    }
    return p;
  }

  private coverageFor(def: BodyDef, params: CloudParams): CoverageEntry {
    let e = this.coverage.get(def.id);
    if (e) return e;
    e = { state: 'loading', refining: false, generation: 0, view: null, texture: null, wide: null, wideView: null, width: 1 };
    this.coverage.set(def.id, e);
    const entry = e;
    const supplied = this.options.coverageMaps?.[def.id];
    /**
     * The entry's map from now on (null: the body has none). A map that replaces another (the full map after
     * its reduced cover) takes its place in the same entry: texture, wide map and width; the next frame that
     * draws the body's clouds sees the new view and rebinds (`prepare`). The textures it replaced are kept
     * until `dispose` (6 MB of a reduced cover): a group that was bound before may be drawn once more.
     */
    const show = async (texture: GPUTexture | null): Promise<void> => {
      // The wide map first (its passes are created ahead with the feature's other pipelines; a map that comes
      // before them waits for them): the entry then changes all at once, in one turn.
      const wide = texture ? await this.buildCoverageWide(def.id, texture) : null;
      if (entry.texture) this.retired.push(entry.texture);
      if (entry.wide) this.retired.push(entry.wide);
      entry.texture = texture;
      entry.view = texture ? texture.createView() : null;
      entry.wide = wide;
      entry.wideView = wide ? wide.createView() : null;
      entry.width = texture ? texture.width : 1;
      entry.state = texture ? 'ready' : 'absent';
      entry.generation++;
    };
    const failed = (err: unknown): void => {
      this.reportCoverageError(def.id, err);
      // What is on screen stays (a reduced cover whose full map failed keeps drawing); nothing is on its way.
      entry.refining = false;
      if (entry.state === 'loading') void show(null);
    };
    if (supplied) {
      this.coverageFromBytes(def.id, supplied).then(show).catch(failed);
    } else {
      this.loadCoverage(def, params, async (texture, refining) => {
        // (Refining from the reduced cover on, until the full map has taken its place.)
        if (refining) entry.refining = true;
        await show(texture);
        entry.refining = refining;
      }).catch(failed);
    }
    return entry;
  }

  private createCoverageTexture(bodyId: string, width: number, height: number): GPUTexture {
    return this.core.createTextureChecked({
      label: `${this.id}.coverage.${bodyId}`,
      format: COVERAGE_FORMAT,
      size: [width, height],
      mipLevelCount: Math.floor(Math.log2(Math.max(width, height))) + 1,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  /**
   * The coverage map for pixels that are larger than its texels ('wide'): per block of COVERAGE_WIDE_BLOCK x
   * COVERAGE_WIDE_BLOCK texels, with mips, rgba8unorm:
   *   r = mean cover (this package's far shadow term reads it);
   *   g = mean of cover^2,  b = mean of cover x cloud top: their ratios to the mean cover are the cover and
   *       the cloud top OF THE CLOUDY PART of what a large pixel sees (sheetMap in shaders/cloudSheet.ts).
   * The map of a planet is clear skies and closed weather systems. Its mean over hundreds of kilometres is a
   * middling cover that exists nowhere: clouds made from that mean alone are thin and grey where the systems
   * they stand for are thick and white, on a planet that dims by a third as it recedes.
   */
  private async buildCoverageWide(bodyId: string, map: GPUTexture): Promise<GPUTexture> {
    const device = this.device;
    await this.coveragePassesReady();
    const B = COVERAGE_WIDE_BLOCK;
    const width = Math.max(1, Math.ceil(map.width / B));
    const height = Math.max(1, Math.ceil(map.height / B));
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const wide = this.core.createTextureChecked({
      label: `${this.id}.coverage.wide.${bodyId}`,
      format: 'rgba8unorm',
      size: [width, height],
      mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const encoder = device.createCommandEncoder({ label: `${this.id}.coverage.wide` });
    for (let level = 0; level < levels; level++) {
      const p = level === 0 ? this.wideFirst.get() : this.wideNext.get();
      const source = level === 0 ? map.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : wide.createView({ baseMipLevel: level - 1, mipLevelCount: 1 });
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: wide.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store' }] });
      pass.setPipeline(p);
      pass.setBindGroup(0, device.createBindGroup({ layout: this.coverageLayout, entries: [{ binding: 0, resource: source }] }));
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
    return wide;
  }

  /**
   * The passes that make a coverage map are there: the set's pipelines and the core's mip pipeline of the maps'
   * format (all created ahead; a map that arrives before them waits here, outside any frame).
   */
  private async coveragePassesReady(): Promise<void> {
    if (!(await this.pipes.whenReady())) throw new Error('the pipelines that pack a coverage map could not be built');
    await this.core.mips.prepare(COVERAGE_FORMAT);
  }

  private async coverageFromBytes(bodyId: string, image: CoverageImage): Promise<GPUTexture> {
    await this.coveragePassesReady();
    const tex = this.createCoverageTexture(bodyId, image.width, image.height);
    this.device.queue.writeTexture({ texture: tex }, image.data, { bytesPerRow: image.width * 2 }, [image.width, image.height]);
    this.core.mips.generate(tex);
    return tex;
  }

  private reportCoverageError(bodyId: string, err: unknown): void {
    this.core.reportError(`${this.id}: cloud coverage map of ${bodyId}: ${err instanceof Error ? err.message : String(err)}`);
  }

  /**
   * The coverage map named by the body's CloudRenderDef, from the globals of its tile set. A tile set that
   * is not baked, or one without that map, means no clouds for the body (`show(null)`); a manifest that does
   * not answer (a 404 included) and a map the manifest promises but that cannot be loaded are errors
   * (coverageSource.ts: the one place that tells the two apart).
   *
   * COARSE FIRST: `show(texture, refining)` is called once for a set without a reduced cover, and twice for a
   * set whose manifest names one: with the reduced cover and `refining` true (the layer draws, the system is
   * not idle), then with the full map, which takes its place. A reduced cover that cannot be read is reported
   * and the full map still comes.
   */
  private async loadCoverage(def: BodyDef, params: CloudParams, show: (texture: GPUTexture | null, refining: boolean) => Promise<void>): Promise<void> {
    const tileset = def.terrain?.tileset;
    if (!tileset) return show(null, false);
    this.files ??= this.options.files ?? urlCoverageFiles(this.ctx.tilesUrl);
    const at = await resolveCoverageMap(this.files, tileset, params.coverageMap);
    if (!at) return show(null, false);
    if (at.coarse) {
      try {
        await show(await this.coverageFromFile(def.id, tileset, at.coarse.path, at.coarse.global.channels.length), true);
      } catch (err) {
        this.reportCoverageError(def.id, err);
      }
    }
    await show(await this.coverageFromFile(def.id, tileset, at.path, at.global.channels.length), false);
  }

  /** A coverage texture (with mips) from an image file of a tile set: `channels` 2 = grey + alpha, else colour. */
  private async coverageFromFile(bodyId: string, tileset: string, path: string, channels: number): Promise<GPUTexture> {
    const bytes = await this.files!.file(tileset, path);
    // Two channels arrive as grey + alpha: never let the decoder premultiply (row 5).
    const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    await this.coveragePassesReady();
    const device = this.device;
    const staging = this.core.createTextureChecked({
      label: `${this.id}.coverage.staging`,
      format: 'rgba8unorm',
      size: [bitmap.width, bitmap.height],
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    // The image goes to the staging texture in BANDS OF ROWS, a task each: the full map (8192 x 4096) in one copy
    // was a task of 66 ms on the page's main thread when it arrived. A band written with an origin in the source
    // and in the texture is, to the byte, the whole copy's rows (the same call as the mesh store's).
    const bandRows = Math.max(1, Math.floor(COVERAGE_BAND_TEXELS / bitmap.width));
    for (let row = 0; row < bitmap.height; row += bandRows) {
      const rows = Math.min(bandRows, bitmap.height - row);
      device.queue.copyExternalImageToTexture({ source: bitmap, origin: [0, row] }, { texture: staging, origin: [0, row], premultipliedAlpha: false }, [bitmap.width, rows]);
      if (row + rows < bitmap.height) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const tex = this.createCoverageTexture(bodyId, bitmap.width, bitmap.height);
    bitmap.close();
    // rg = (coverage, cloud top): grey + alpha sources carry them in r and a, colour sources in r and g.
    const pipeline = (channels === 2 ? this.packPipelines.greyAlpha : this.packPipelines.colour).get();
    const encoder = device.createCommandEncoder({ label: `${this.id}.coverage.pack` });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: this.coverageLayout, entries: [{ binding: 0, resource: staging.createView() }] }));
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    staging.destroy();
    this.core.mips.generate(tex);
    return tex;
  }

  /** Nothing is being built or is on its way: a layer that draws from a reduced cover is NOT idle (its full map is coming). */
  isIdle(): boolean {
    if ((!this.noiseReady && !this.noiseFailed) || (this.settling && !this.otherMarch.settled())) return false;
    for (const e of this.coverage.values()) if (e.state === 'loading' || e.refining) return false;
    return true;
  }

  /**
   * What the clouds build or load once, for a loading screen: the noise volumes, and the coverage maps of
   * the bodies whose clouds a frame has asked for so far (`loaded` counts those the layer draws from, their
   * reduced cover included, and those that have turned out not to exist; `refining` those of them that are
   * drawn from the reduced cover while the full map is on its way; a map is first asked for in the first frame
   * that has its body in range).
   */
  status(): { noiseReady: boolean; coverage: { loaded: number; total: number; refining: number } } {
    let loaded = 0;
    let refining = 0;
    for (const e of this.coverage.values()) {
      if (e.state !== 'loading') loaded++;
      if (e.refining) refining++;
    }
    return { noiseReady: this.noiseReady, coverage: { loaded, total: this.coverage.size, refining } };
  }

  // ------------------------------------------------------------------------------------------- per frame

  /**
   * March steps of a cloud ray this frame: the quality setting times the governor's quality scale (the
   * long rays, towards the horizon and over a deck, are the ones that use the whole budget; what is left of
   * a ray then is marched in longer and longer steps).
   */
  stepBudget(frame: FrameContext): number {
    return Math.max(12, Math.round(this.level('steps')[0]! * frame.qualityScale));
  }
  private marchWanted(): 'fine' | 'coarse' {
    return this.level('stride')[0]! > 1.5 ? 'coarse' : 'fine';
  }

  /** Values of the quality setting 'clouds'. */
  private level(...names: string[]): number[] {
    const params = coreOf(this.ctx).quality.params('clouds', ATMOSPHERE_QUALITY);
    return names.map((name) => params[name]!);
  }

  /** Switch the cloud terms of the uniform block and of the deferred lighting off. */
  disable(u: AtmoUniforms): void {
    u.set('shadowOrigin', 0, 0, 0, 0);
    u.set('far', 0, 0, 0, 0);
    u.set('cloudShell', 0, 0, 0, 0);
    this.core.setCloudShadowParams({ near: null, far: null });
    this.shadowOn = false;
    this.shadowValid = false;
    // (Clouds that come back into view are those of that moment.)
    this.lastUt = null;
    this.placement = null;
    this.bodyId = null;
  }

  /**
   * Pick the body whose clouds are drawn (the nearest marched atmosphere body that has clouds, a loaded
   * coverage map and ready noise), advance the cloud clock, fill the cloud fields of the uniform block and
   * hand the shadow placement to the render core. Returns its frame body index, or -1.
   */
  prepare(frame: FrameContext, u: AtmoUniforms, marched: readonly MarchBody[]): number {
    this.phase = frame.frameIndex & 3;
    this.cur = frame.frameIndex & 1;
    const ut = frame.snapshot.ut;
    let picked: { body: MarchBody; def: BodyDef; params: CloudParams; entry: CoverageEntry } | null = null;
    for (const body of marched) {
      const def = this.ctx.defs.bodies[body.bodyId]!;
      if (!def.render.clouds) continue;
      const params = this.paramsFor(def);
      const entry = this.coverageFor(def, params);
      if (entry.state === 'ready' && this.noiseReady) {
        picked = { body, def, params, entry };
        break;
      }
    }
    if (!picked) return -1;
    const { body, def, params, entry } = picked;
    const pose = frame.bodies[body.bodyIndex]!;

    const before = this.cloudTime;
    this.cloudTime = cloudClock(this.cloudTime, this.lastUt, ut, frame.realDt, params.maxTimeRate, frame.snapshot.warp.factor);
    this.lastUt = ut;
    const R = def.radius;
    const drift = params.noiseDriftMps / R;
    // How far (rad) the wind has carried the clouds since the last frame. (The end of a time warp, or another
    // moment altogether: these are other clouds, and nothing of the last frame's holds.)
    let blown = drift * (this.cloudTime - before);
    if (Math.abs(this.cloudTime - before) > OTHER_CLOUDS_S) {
      blown = 0;
      this.lastMarchFrame = -10;
      this.shadowValid = false;
      this.field.forget();
    }
    // (The shadow map goes with the clouds: what it holds stays true while the wind blows, and time warps.)
    if (this.anchorFixed) this.anchorFixed = quat.rotate(quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, blown), this.anchorFixed);

    if (this.bodyId !== def.id) {
      this.bodyId = def.id;
      this.shadowValid = false;
      this.lastMarchFrame = -10;
    }
    if (this.coverageNow !== entry.view) {
      // Another map from this frame on (the first, or the full map in the place of its reduced cover): every
      // group that binds it is rebuilt, and the shadow map, which was marched through the old one, is marched whole.
      this.coverageNow = entry.view!;
      this.coverageWideNow = entry.wideView ?? this.neutralCoverageWide;
      this.resourceVersion++;
      this.shadowValid = false;
    }
    this.allocateShadow(params.shadowMapSize);

    // (The map stays where it is on the ground; the clouds that it calls up drift through it.)
    const noiseAngle = mod(drift * this.cloudTime, 2 * Math.PI);
    const cosN = Math.cos(noiseAngle);
    const sinN = Math.sin(noiseAngle);
    // Camera in the noise frame (body-fixed axes turned by the drift), float64, then modulo each tile.
    const cf = pose.cameraFixed;
    const camNoise = { x: cosN * cf.x + sinN * cf.y, y: cosN * cf.y - sinN * cf.x, z: cf.z };
    const tile = (name: 'noiseHigh' | 'noiseMeso' | 'noiseLarge', size: number): void => u.set(name, mod(camNoise.x, size), mod(camNoise.y, size), mod(camNoise.z, size), 1 / size);
    tile('noiseHigh', params.highNoiseScaleM);
    tile('noiseMeso', params.mesoscaleScaleM);
    tile('noiseLarge', params.weatherScaleM);
    u.set('noiseRot', cosN, sinN, 0, entry.width);
    u.set('noiseFadeA', this.noiseFade[0]!, this.noiseFade[1]!, this.noiseFade[2]!, this.noiseFade[3]!);
    u.set('noiseFadeB', this.noiseFade[4]!, this.noiseFade[5]!, this.noiseFade[6]!, this.noiseFade[7]!);
    u.set('cloudWind', params.windShear);

    u.set('cloudShell', R + params.bottomAltitude, R + params.topAltitude, params.bottomAltitude, params.topAltitude);
    u.set('cloudLow', params.lowThicknessM, params.lowExtinction, params.lowEdgeSoftness, params.lowCoverageGain);
    u.set('cloudLow2', params.fairWeatherCoverage, 0, params.detailErosion, params.detailFadeFootprintM);
    // A lower quality level takes longer steps, so that a ray gets as far with its smaller budget. (Not the governor's
    // scale, which changes in flight: longer steps find a little less cloud.)
    u.set('cloudLow3', params.lowThinDensity, params.lowDensityVariation, this.level('stride')[0]!, lowCeiling(params));
    // Each half-resolution pixel is marched every fourth frame, through a different point of its area and at
    // a different step phase each time (a function of the march index alone, so it also runs while the
    // frame's noise is frozen): the resolve averages the marches of a pixel into an edge as wide as the
    // pixel, and into a picture without a step pattern.
    // (The march index runs on the core's sequence index: the frames since the temporal sequences last
    // started, which is the frame index until a frame-exact capture restarts them. A golden-ratio phase taken
    // from the absolute frame index stands somewhere else in every capture.)
    const marchIndex = this.core.sequenceIndex() >> 2;
    const sub = taaJitter(marchIndex, 8);
    u.set('cloudJitter', sub[0], sub[1], (marchIndex * 0.6180339887498949) % 1);
    u.set('cloudHigh', params.highThicknessMinM, params.highThicknessMaxM, params.highOpticalDepth, params.highCoverage);
    const eye = cameraInSphereSpace(pose, def)?.altitude ?? pose.cameraAltitude;
    const sheets = this.level('sheetPixelM', 'sheetRiseM');
    u.set('cloudHigh2', params.deepCoverageStart, params.deepCoverageFull, sheetPixel(params, eye - params.topAltitude, sheets[0]!, sheets[1]!), 0);
    u.set('cloudDeep', params.groundAlbedo, params.ambientScale, params.multiScatterGain, 0);
    u.set('cloudLight', params.diffuseScatter, 0.75 * (1 - params.diffusionG), params.topReliefM, frame.qualityScale);
    u.set('cloudPhase', params.phaseG1, params.phaseG2, params.phaseMix, params.sunReachM);
    const pixelAngle = halfPixelAngle(frame);
    u.set('cloudMarch', params.stepFactor, params.stepMinM, params.stepMaxM, pixelAngle);
    const rings = this.level('ringSize', 'ringTexelM', 'rings');
    this.field.configure(rings[0]!, rings[1]!, rings[2]!, params.lowScale);
    this.field.place(camNoise, R, params, params.detailRiseMps * this.cloudTime);

    // Motion of a point of the clouds since the previous frame, less the identity.
    // (With the wind: without it a cloud a kilometre away is looked for up to half a pixel beside where it stood.)
    const { turn, shift } = cloudMotion(pose, blown);
    u.set('reproj0', turn[0] - 1, turn[1], turn[2], 0);
    u.set('reproj1', turn[3], turn[4] - 1, turn[5], 0);
    u.set('reproj2', turn[6], turn[7], turn[8] - 1, 0);
    u.set('reprojT', shift.x, shift.y, shift.z, 0);

    const targetKey = `${this.screen.version}:${this.histories[0].version}:${this.histories[1].version}:${this.quarterColor.version}`;
    this.historyValid = this.lastMarchFrame === frame.frameIndex - 1 && targetKey === this.lastTargetKey;
    this.lastTargetKey = targetKey;
    // A change of the light: the sun's direction in the body's own frame (it moves with the hour, fast under
    // time warp) and its illuminance (an eclipse), summed over the four frames in which every pixel is
    // marched once. The history of a pixel is then worth that much less (see the resolve).
    const sunFixed = quat.rotate(quat.conj(pose.qFixedToRoot), pose.sunDir);
    let change = 0;
    if (this.lastSunFixed && this.lastSunIlluminance > 0) {
      change = Math.acos(Math.min(1, v3.dot(sunFixed, this.lastSunFixed))) / LIGHT_CHANGE_FULL + Math.abs(Math.log(Math.max(frame.sun.illuminance, 1e-9) / this.lastSunIlluminance)) / 0.2;
    }
    this.lastSunFixed = sunFixed;
    this.lastSunIlluminance = Math.max(frame.sun.illuminance, 1e-9);
    this.lightChange[frame.frameIndex & 3] = change;
    const lightFloor = Math.min(1, this.lightChange[0]! + this.lightChange[1]! + this.lightChange[2]! + this.lightChange[3]!);
    u.set('misc', frame.exposure / this.lastExposure, this.historyValid ? 1 : 0, frame.animate ? HISTORY_MARCHES : HISTORY_MARCHES_STILL, lightFloor);

    // The coverage map as the render core's far shadow term reads it (level 0 of the view it is given).
    const pixelOnBody = (Math.max(pose.cameraAltitude, 0) * 2 * Math.tan(frame.camera.fovY / 2)) / Math.max(frame.renderSize[1], 1);
    const coreLevel = entry.texture ? Math.min(Math.max(Math.floor(Math.log2(Math.max(pixelOnBody / ((2 * Math.PI * R) / entry.width), 1))), 0), entry.texture.mipLevelCount - 1) : 0;
    const coreKey = `${def.id}:${entry.generation}:${coreLevel}`;
    if (coreKey !== this.coverageCoreKey) {
      this.coverageCoreKey = coreKey;
      this.coverageCore = entry.texture!.createView({ baseMipLevel: coreLevel });
    }

    // Cloud shadows for the deferred lighting, the atmosphere march and the clouds themselves.
    // (Where no shadow map reaches a closed deck of the low clouds counts by its depth to the light that it passes on: of a high sun's
    // light the ground gets 1 / (1 + depth / 2) + 0.08, of its beam exp(-4 depth); tall systems fitted to the sheets under closed cover.)
    const far = {
      bodyIndex: body.bodyIndex,
      layerRadius: R + params.bottomAltitude + 0.5 * params.lowThicknessM,
      opticalDepth: 0.015 * params.lowExtinction * params.lowThicknessM,
      coverageGain: params.lowCoverageGain,
      fairWeather: FAIR_MEAN * params.fairWeatherCoverage,
      tallFrom: params.deepCoverageStart,
      tallDepth: 0.225 * params.highOpticalDepth * sheetRoom(params),
    };
    u.set('far', far.layerRadius);
    // (Of a body beside the picture nothing is drawn that its near shadow could fall on; the far law stays, for the light probe asks it.)
    this.beside = body.bounds === null;
    this.overRoof = eye > params.topAltitude;
    const march = this.marchWanted();
    this.marchLevel = march === this.firstMarch || this.otherMarch.ready() ? march : this.firstMarch;
    this.settling = this.marchLevel !== march;
    if (this.beside) this.dropShadow(u);
    this.placement = this.beside ? null : this.placeShadow(frame, pose, def, params, body.bodyIndex, u);
    this.shadowOn = this.placement !== null;
    const p = this.placement;
    this.core.setCloudShadowParams({
      near: p ? { bodyIndex: p.bodyIndex, originRelCam: p.originRelCam, axisU: p.axisU, axisV: p.axisV, halfExtent: p.halfExtent, opticalDepthScale: p.opticalDepthScale } : null,
      far,
    });
    return body.bodyIndex;
  }

  /** No near shadow map this frame, and nothing kept of the last one. */
  private dropShadow(u: AtmoUniforms): void {
    u.set('shadowOrigin', 0, 0, 0, 0);
    this.shadowValid = false;
  }

  /**
   * Place the near shadow map. Its texel lattice is anchored at a point near the camera that drifts with the clouds
   * (so they do not move through it and incremental refresh stays valid), its plane is perpendicular to the
   * projection direction, and its origin follows the camera in whole texels.
   */
  private placeShadow(frame: FrameContext, pose: BodyPose, def: BodyDef, params: CloudParams, bodyIndex: number, u: AtmoUniforms): CloudShadowPlacement | null {
    const R = def.radius;
    const q = pose.qFixedToRoot;
    const camFixed = pose.cameraFixed;
    const upFixed = v3.normalize(camFixed);
    // Centre the map under the camera, at the cloud base (or at the camera when it is below that). From
    // above the layer: where the view axis meets the cloud base (the point of the base nearest to the axis
    // when it passes over the limb), so that the map's texels are spent on what the frame shows.
    let centreFixed = v3.scale(upFixed, R + Math.min(pose.cameraAltitude, params.bottomAltitude));
    let reach = Math.max(pose.cameraAltitude - params.topAltitude, 0);
    if (pose.cameraAltitude > params.topAltitude) {
      const forward = quat.rotate(quat.conj(q), cameraBasis(frame.camera).forward);
      const rs = R + params.bottomAltitude;
      const b = v3.dot(camFixed, forward);
      const disc = b * b - (v3.lenSq(camFixed) - rs * rs);
      const along = disc > 0 && -b - Math.sqrt(disc) > 0 ? -b - Math.sqrt(disc) : Math.max(-b, 0);
      centreFixed = v3.scale(v3.normalize(v3.addScaled(camFixed, forward, along)), rs);
      reach = Math.max(v3.dist(camFixed, centreFixed) - (params.topAltitude - params.bottomAltitude), 0);
    }

    // (Wide enough for the pixels around the centre: the extent grows with the distance to it.)
    const target = Math.min(params.shadowHalfExtentM + params.shadowAltitudeGain * reach, SHADOW_MAX_HALF_EXTENT);
    let full = !this.shadowValid || this.anchorBody !== def.id || !this.anchorFixed;
    if (this.shadowHalfExtent <= 0 || Math.abs(Math.log2(target / this.shadowHalfExtent)) > 0.4) {
      // Extents in steps of sqrt(2) with hysteresis: the texel size changes rarely, and then everything is re-marched.
      this.shadowHalfExtent = params.shadowHalfExtentM * 2 ** (Math.round(2 * Math.log2(target / params.shadowHalfExtentM)) / 2);
      full = true;
    }
    const he = this.shadowHalfExtent;
    const n = params.shadowMapSize;
    const texel = (2 * he) / n;
    if (full || v3.dist(centreFixed, this.anchorFixed!) > 0.5 * he) {
      this.anchorFixed = centreFixed;
      this.anchorBody = def.id;
      this.shadowIJ = [0, 0];
      full = true;
    }
    const anchor = this.anchorFixed!;
    const upA = quat.rotate(q, v3.normalize(anchor));
    const sinE = v3.dot(upA, pose.sunDir);
    if (sinE < Math.sin(SHADOW_OFF_ELEVATION)) {
      this.dropShadow(u);
      return null;
    }
    let dir = pose.sunDir;
    if (sinE < Math.sin(SHADOW_MIN_ELEVATION)) {
      let hor = v3.reject(pose.sunDir, upA);
      hor = v3.lenSq(hor) > 1e-12 ? v3.normalize(hor) : v3.anyOrthogonal(upA);
      dir = v3.normalize(v3.add(v3.scale(hor, Math.cos(SHADOW_MIN_ELEVATION)), v3.scale(upA, Math.sin(SHADOW_MIN_ELEVATION))));
    }
    // (u horizontal and across the sun's azimuth, v upwards in the sun's vertical plane: v is the axis the
    // map is narrower along under a low sun.)
    const { u: axisU, v: axisV } = cloudShadowAxes(upA, dir, quat.rotate(q, { x: 0, y: 0, z: 1 }));
    // Under a low sun the map's plane stands nearly upright, and a square texel in it is drawn out along
    // the ground by 1 / sin(elevation): a shadow's edge would show the texel rows as saw teeth. The map is
    // therefore narrower along v than along u: just the band of the plane that the ground window and the
    // cloud layer above it project into (half extent = he sin(e) + half the layer's height times cos(e),
    // centred that much above the centre point), with the same number of texels. On the ground its texels
    // are then nearly square at any sun elevation. The ratio moves in steps of sqrt(2) (the lattice changes
    // with it, and everything is re-marched).
    const sinDir = Math.max(v3.dot(dir, upA), 0);
    const cosDir = Math.sqrt(Math.max(1 - sinDir * sinDir, 0));
    const lift = 0.5 * params.topAltitude * cosDir;
    const want = Math.min(1, sinDir + lift / he);
    if (want > this.shadowVScale || want < this.shadowVScale / 1.7) {
      this.shadowVScale = Math.min(1, 2 ** (Math.ceil(2 * Math.log2(want)) / 2));
      this.shadowIJ = [0, 0];
      full = true;
    }
    const vScale = this.shadowVScale;
    const texelV = texel * vScale;
    const anchorRelCam = v3.add(pose.centerRelCam, quat.rotate(q, anchor));
    const rel = quat.rotate(q, v3.sub(centreFixed, anchor));
    const i0 = Math.round(v3.dot(rel, axisU) / texel);
    const j0 = Math.round((v3.dot(rel, axisV) + lift) / texelV);
    const shift: [number, number] = [i0 - this.shadowIJ[0], j0 - this.shadowIJ[1]];
    if (Math.abs(shift[0]) >= n / 2 || Math.abs(shift[1]) >= n / 2) full = true;
    this.shadowIJ = [i0, j0];
    const originRelCam = v3.add(anchorRelCam, v3.add(v3.scale(axisU, i0 * texel), v3.scale(axisV, j0 * texelV)));
    const scale = Math.max(v3.dot(dir, upA), 0.05);
    // What one half-resolution pixel covers on the ground under the camera, once and a half: the finest
    // cloud shadow the frame can show.
    const pixelOnGround = (1.5 * Math.max(pose.cameraAltitude, 0) * 2 * Math.tan(frame.camera.fovY / 2)) / Math.ceil(frame.renderSize[1] / 2);
    // A low sun crosses the layer on a long slant: more steps per line. (Of a map whose texels were marched with two counts
    // the refresh pattern shows: a frame that marches all of it uses the same.)
    let steps = Math.min(Math.max(Math.round(params.shadowSteps / Math.max(scale, 1 / 2)), params.shadowSteps), 2 * params.shadowSteps);
    // (Every second frame, unless the map moved: a second goes by until every line has been marched again, for the weather
    // moves over the clouds and the sun over the sky, both slowly. A third of the lines per frame with the long count: the
    // cost of a frame stays that of a high sun. And half of that again while the governor has lowered the quality scale.
    // In a time warp the sun moves.)
    const quick = frame.snapshot.warp.factor > 1;
    const rounds = (quick ? 1 : 2) * (steps > 1.5 * params.shadowSteps ? 3 : 1) * (frame.qualityScale < 0.85 ? 2 : 1);
    // From so far away that a pixel covers several texels of the map the density is read as wide as the pixel
    // and has no detail that half the steps would miss. (With hysteresis; the switch re-marches the whole
    // map: a map whose texels were marched with two counts shows the refresh pattern.)
    const coarse = pixelOnGround > (this.shadowCoarse ? 3 : 4) * texel;
    if (coarse !== this.shadowCoarse) {
      this.shadowCoarse = coarse;
      full = true;
    }
    if (coarse) steps = Math.max(8, Math.round(steps / 2));
    // (Nor may a zoom leave it with the shade of both kinds of cloud, those that are marched and those that are sheets, in one place.)
    const pixelAngle = halfPixelAngle(frame);
    if (!(Math.abs(Math.log2(pixelAngle / this.shadowPixel)) < 0.3)) {
      this.shadowPixel = pixelAngle;
      full = true;
    }
    u.set('shadowOrigin', originRelCam.x, originRelCam.y, originRelCam.z, he);
    u.set('shadowU', axisU.x, axisU.y, axisU.z, steps);
    u.set('shadowV', axisV.x, axisV.y, axisV.z, scale);
    u.set('shadowL', dir.x, dir.y, dir.z, this.shadowPixel);
    this.shadowFull = full;
    this.shadowShift = shift;
    this.shadowRounds = rounds;
    // (The refresh phase on the sequence index as well: its rounds are not all powers of two.)
    const turn = this.core.sequenceIndex();
    this.shadowRests = !full && !quick && turn % 2 === 1 && shift[0] === 0 && shift[1] === 0;
    // (Whose turn it is goes by the place on the lattice: by the texel of the map, one that slides under the eye could miss
    // its turn for ever.)
    u.set('shadowMap', (quick ? turn : turn >> 1) % (16 * rounds), rounds, n, mod(i0, 4 * rounds) + 64 * mod(j0, 4 * rounds));
    u.set('shadowFilter', pixelOnGround, vScale, 0, vScale / Math.max(sinDir, 0.02));
    // The tent of the map the core reads: a texel either way, and up to three across the sun's azimuth as
    // the sun gets low (the shadows of single cloudlets then run tens of kilometres along it: hairlines of
    // one texel's width without it).
    u.set('shadowBlur', 1 + Math.round(2 * Math.min(Math.max((0.45 - sinDir) / 0.3, 0), 1)), 1, 0, 0);
    this.shadowValid = true;
    // (For the render core the narrower extent along v is a longer v axis: its lookup divides the offset
    // along each axis by the one half extent. The front distance in the map is in the same stretched units.)
    return { bodyIndex, originRelCam, axisU, axisV: v3.scale(axisV, 1 / vScale), dir, halfExtent: he, opticalDepthScale: scale };
  }

  /** The simulation time whose clouds are shown, s. */
  time(): number {
    return this.cloudTime;
  }

  /**
   * Start the temporal state again: the next frame has no cloud history and re-marches the whole shadow
   * map and the whole field. For captures that have to repeat exactly: the picture then depends on the
   * scene and on the number of frames rendered since, not on what the page showed before.
   */
  resetTemporal(): void {
    this.lastMarchFrame = -10;
    this.shadowValid = false;
    // (What has hysteresis starts from nothing: the extent of the shadow map, its ratio along v, its coarse
    // step count, the pixel it was marched for. After this they are functions of the scene, as on a fresh page.)
    this.shadowHalfExtent = 0;
    this.shadowVScale = 1;
    this.shadowCoarse = false;
    this.shadowPixel = 0;
    this.anchorFixed = null;
    this.lightChange.fill(0);
    this.lastSunFixed = null;
    this.lastUt = null;
    this.field.reset();
  }

  private ensureGroups(tables: { transmittance: GPUTextureView; irradiance: GPUTextureView }): void {
    const key = [
      this.resourceVersion,
      this.field.version,
      this.quarterColor.version,
      this.screen.version,
      this.depth.version,
      this.histories[0].version,
      this.histories[1].version,
      this.geoms[0].version,
      this.geoms[1].version,
      this.ctx.resources.version('scene.depthHalf'),
      this.ctx.resources.version('scene.depth'),
      this.ctx.resources.version('atmosphere.transmittanceLut'),
      this.ctx.resources.version('atmosphere.skyIrradianceLut'),
    ].join(':');
    if (key === this.groupKey && this.marchGroup) return;
    this.groupKey = key;
    const u: GPUBindGroupEntry = { binding: 0, resource: { buffer: this.uniformBuffer } };
    const field = this.field.entries(this.billowNoise, this.warpNoise);
    this.marchGroup = this.device.createBindGroup({
      label: `${this.id}.cloudMarch`,
      layout: this.marchLayout,
      entries: [
        u,
        { binding: 1, resource: this.coverageNow },
        { binding: 2, resource: this.baseNoise },
        { binding: 4, resource: tables.transmittance },
        { binding: 5, resource: tables.irradiance },
        { binding: 6, resource: this.momentTexView },
        { binding: 7, resource: this.ctx.resources.get('scene.depthHalf') },
        { binding: 9, resource: this.coverageWideNow },
        { binding: 15, resource: this.windTile },
        { binding: 16, resource: this.sheetSampler },
        { binding: 17, resource: this.puffTile },
        ...field,
      ],
    });
    this.marchFineGroup = this.device.createBindGroup({
      label: `${this.id}.cloudMarchFine`,
      layout: this.marchFineLayout,
      entries: [
        u,
        { binding: 1, resource: this.coverageNow },
        { binding: 2, resource: this.baseNoise },
        { binding: 4, resource: tables.transmittance },
        { binding: 5, resource: tables.irradiance },
        { binding: 7, resource: this.ctx.resources.get('scene.depth') },
        { binding: 9, resource: this.coverageWideNow },
        { binding: 15, resource: this.windTile },
        { binding: 16, resource: this.sheetSampler },
        { binding: 17, resource: this.puffTile },
        ...field,
      ],
    });
    // The frame that writes history / geometry target i reads the other one.
    this.resolveGroups = [0, 1].map((i) =>
      this.device.createBindGroup({
        label: `${this.id}.cloudResolve${i}`,
        layout: this.resolveLayout,
        entries: [
          u,
          { binding: 1, resource: this.quarterColor.view },
          { binding: 2, resource: this.quarterGeom.view },
          { binding: 3, resource: this.histories[1 - i]!.view },
          { binding: 4, resource: this.geoms[1 - i]!.view },
          { binding: 5, resource: this.ctx.resources.get('scene.depthHalf') },
        ],
      }),
    );
    const shadowInputs: GPUBindGroupEntry[] = [u, { binding: 1, resource: this.coverageNow }, { binding: 2, resource: this.baseNoise }, { binding: 9, resource: this.coverageWideNow }, { binding: 15, resource: this.windTile }, { binding: 16, resource: this.sheetSampler }, { binding: 17, resource: this.puffTile }, ...field];
    this.shadowGroup = this.device.createBindGroup({ label: `${this.id}.cloudShadow`, layout: this.shadowLayout, entries: shadowInputs });
    this.momentMipGroups = this.momentMipViews.slice(0, -1).map((view, i) => this.device.createBindGroup({ label: `${this.id}.cloudShadowMips${i}`, layout: this.momentMipLayout, entries: [{ binding: 0, resource: view }] }));
    this.shadowFilterGroup = this.device.createBindGroup({ label: `${this.id}.cloudShadowFilter`, layout: this.shadowFilterLayout, entries: [u, { binding: 1, resource: this.shadowTexView }] });
    this.shadowPlaceGroup = this.device.createBindGroup({
      label: `${this.id}.cloudShadowPlace`,
      layout: this.shadowPlaceLayout,
      entries: [u, { binding: 1, resource: this.shadowScratchView }, { binding: 2, resource: this.momentScratchView }],
    });
  }

  /**
   * Compute hook: what has come into reach of the field of the low clouds, then the near shadow map (a
   * few of its texels, or all of them after a re-anchor). In a frame in which the map's origin has moved by whole
   * texels the map is moved first, by way of the scratch targets, and what has come into reach is marched.
   */
  compute(frame: FrameContext, encoder: GPUCommandEncoder, on: boolean): void {
    if (!on) return;
    if (this.beside) {
      this.field.forget();
      return;
    }
    this.field.render(frame, encoder, { version: this.resourceVersion, atmo: this.uniformBuffer, coverage: this.coverageNow, coverageWide: this.coverageWideNow, base: this.baseNoise, windTile: this.windTile, sheetSampler: this.sheetSampler, billow: this.billowNoise, warp: this.warpNoise });
    if (!this.shadowOn || this.shadowRests) return;
    this.ensureGroups({ transmittance: this.ctx.resources.get('atmosphere.transmittanceLut'), irradiance: this.ctx.resources.get('atmosphere.skyIrradianceLut') });
    const n = this.shadowSize;
    const draw = (label: string, views: [GPUTextureView, GPUTextureView], loadOp: GPULoadOp, pipeline: GPURenderPipeline, group: GPUBindGroup, rects: [number, number, number, number][] = [[0, 0, n, n]]): void => {
      const pass = encoder.beginRenderPass({
        label,
        colorAttachments: views.map((view) => ({ view, loadOp, storeOp: 'store' as const })),
        timestampWrites: this.ctx.perf.gpuPass(label) as GPURenderPassTimestampWrites | undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setPipeline(pipeline);
      pass.setBindGroup(1, group);
      for (const [x, y, w, h] of rects) {
        pass.setScissorRect(x, y, w, h);
        pass.draw(3);
      }
      pass.end();
    };
    const maps: [GPUTextureView, GPUTextureView] = [this.shadowTexView, this.momentMipViews[0]!];
    if (this.shadowFull) {
      draw(`${this.id}.cloudShadow`, maps, 'clear', this.shadowPipeline.get(), this.shadowGroup!);
    } else {
      const [dx, dy] = this.shadowShift;
      if (dx !== 0 || dy !== 0) {
        const size = [n - Math.abs(dx), n - Math.abs(dy)];
        const from = [Math.max(dx, 0), Math.max(dy, 0)];
        const to = [Math.max(-dx, 0), Math.max(-dy, 0)];
        for (const [map, scratch] of [
          [this.shadowTex, this.shadowScratch],
          [this.momentTex, this.momentScratch],
        ] as const) {
          encoder.copyTextureToTexture({ texture: map, origin: from }, { texture: scratch, origin: to }, size);
          encoder.copyTextureToTexture({ texture: scratch, origin: to }, { texture: map, origin: to }, size);
        }
        const strips: [number, number, number, number][] = [];
        if (dx !== 0) strips.push([dx > 0 ? n - dx : 0, 0, Math.abs(dx), n]);
        if (dy !== 0) strips.push([0, dy > 0 ? n - dy : 0, n, Math.abs(dy)]);
        draw(`${this.id}.cloudShadowNew`, maps, 'load', this.shadowPipeline.get(), this.shadowGroup!, strips);
      }
      draw(`${this.id}.cloudShadow`, [this.shadowScratchView, this.momentScratchView], 'clear', this.shadowPackedPipeline.get(), this.shadowGroup!, [[0, 0, Math.ceil(n / 4 / this.shadowRounds) + 1, n / 4 + 1]]);
      draw(`${this.id}.cloudShadowPlace`, maps, 'load', this.shadowPlacePipeline.get(), this.shadowPlaceGroup!);
    }
    {
      const pass = encoder.beginRenderPass({
        label: `${this.id}.cloudShadowFilter`,
        colorAttachments: [{ view: this.shadowPubView, loadOp: 'clear', storeOp: 'store' }],
        timestampWrites: this.ctx.perf.gpuPass(`${this.id}.cloudShadowFilter`) as GPURenderPassTimestampWrites | undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setPipeline(this.shadowFilterPipeline.get());
      pass.setBindGroup(1, this.shadowFilterGroup!);
      pass.draw(3);
      pass.end();
    }
    // The blurred levels of the moment map (each from the one before).
    for (let level = 1; level < MOMENT_MIPS; level++) {
      const pass = encoder.beginRenderPass({
        label: `${this.id}.cloudShadowMips`,
        colorAttachments: [{ view: this.momentMipViews[level]!, loadOp: 'clear', storeOp: 'store' }],
        timestampWrites: level === 1 ? (this.ctx.perf.gpuPass(`${this.id}.cloudShadowMips`) as GPURenderPassTimestampWrites | undefined) : undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setPipeline(this.momentMipPipeline.get());
      pass.setBindGroup(1, this.momentMipGroups[level - 1]!);
      pass.draw(3);
      pass.end();
    }
  }

  /** Cloud march (one pixel of every 2 x 2 block of the half-resolution buffers) and the temporal resolve. */
  march(frame: FrameContext, encoder: GPUCommandEncoder, bounds: readonly [number, number, number, number]): void {
    this.ensureGroups({ transmittance: this.ctx.resources.get('atmosphere.transmittanceLut'), irradiance: this.ctx.resources.get('atmosphere.skyIrradianceLut') });
    const neutral: GPUColor = { r: 0, g: 0, b: 0, a: 1 };
    const none: GPUColor = { r: 3.0e38, g: 3.0e38, b: 3.0e38, a: 0 };
    {
      const pass = encoder.beginRenderPass({
        label: `${this.id}.cloudMarch`,
        colorAttachments: [
          { view: this.quarterColor.view, clearValue: neutral, loadOp: 'clear', storeOp: 'store' },
          { view: this.quarterGeom.view, clearValue: none, loadOp: 'clear', storeOp: 'store' },
        ],
        timestampWrites: this.ctx.perf.gpuPass(`${this.id}.cloudMarch`) as GPURenderPassTimestampWrites | undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setBindGroup(1, this.marchGroup!);
      pass.setScissorRect(...scissorOf(bounds, this.quarterColor.size[0], this.quarterColor.size[1], 3));
      for (const pipeline of [...(this.overRoof ? [this.sheetPipeline] : []), this.marchPipelines[this.marchLevel]]) {
        pass.setPipeline(pipeline.get());
        pass.draw(3);
      }
      pass.end();
    }
    {
      const pass = encoder.beginRenderPass({
        label: `${this.id}.cloudResolve`,
        colorAttachments: [
          { view: this.screen.view, clearValue: neutral, loadOp: 'clear', storeOp: 'store' },
          { view: this.depth.view, clearValue: none, loadOp: 'clear', storeOp: 'store' },
          { view: this.geoms[this.cur]!.view, clearValue: none, loadOp: 'clear', storeOp: 'store' },
          { view: this.histories[this.cur]!.view, clearValue: neutral, loadOp: 'clear', storeOp: 'store' },
          { view: this.motion.view, clearValue: { r: 0, g: 0, b: 1000, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        ],
        timestampWrites: this.ctx.perf.gpuPass(`${this.id}.cloudResolve`) as GPURenderPassTimestampWrites | undefined,
      });
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setPipeline(this.resolvePipeline.get());
      pass.setBindGroup(1, this.resolveGroups[this.cur]!);
      pass.setScissorRect(...scissorOf(bounds, this.screen.size[0], this.screen.size[1], 2));
      pass.draw(3);
      pass.end();
    }
  }

  /**
   * Full-resolution cloud march of the rectangle `atmo.tile` (width x height px) into the tile targets:
   * what the atmosphere march composites while the shells in view fit into the tile. The half-resolution
   * buffers of `march` are still rendered: they are what transparents read.
   */
  marchFine(frame: FrameContext, encoder: GPUCommandEncoder, width: number, height: number): void {
    const pass = encoder.beginRenderPass({
      label: `${this.id}.cloudMarchFine`,
      colorAttachments: [
        { view: this.fineColorTexView, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.fineGeomTexView, clearValue: { r: 3.0e38, g: 3.0e38, b: 3.0e38, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      ],
      timestampWrites: this.ctx.perf.gpuPass(`${this.id}.cloudMarchFine`) as GPURenderPassTimestampWrites | undefined,
    });
    pass.setBindGroup(0, frame.frameBindGroup);
    pass.setPipeline(this.marchFinePipeline.get());
    pass.setBindGroup(1, this.marchFineGroup!);
    pass.setScissorRect(0, 0, width, height);
    pass.draw(3);
    pass.end();
  }

  /** This frame's cloud buffers are the history of the next one (they were written to the alternate targets by the resolve). */
  endFrame(frame: FrameContext): void {
    this.lastMarchFrame = frame.frameIndex;
    this.lastExposure = frame.exposure;
  }

  /**
   * Read the resolved cloud buffers back (tests and diagnosis), half resolution, row 0 first:
   * `radiance` = rgba (pre-exposed, premultiplied radiance; a = transmittance), `geometry` = rgba (distance
   * where the cloud begins, where it ends, its opacity-weighted mean, marches averaged). Without a cloud the
   * end and the mean are 3.0e38 and the begin is the distance of the scene.
   */
  async readBuffers(): Promise<{ width: number; height: number; radiance: Float32Array; geometry: Float32Array }> {
    const [width, height] = this.screen.size;
    const rect = { x: 0, y: 0, width, height };
    const half = new Uint16Array(await readTexturePixels(this.device, this.screen.texture, rect, 8));
    const radiance = new Float32Array(half.length);
    for (let i = 0; i < half.length; i++) radiance[i] = f16ToF32(half[i]!);
    const geometry = new Float32Array(await readTexturePixels(this.device, this.geoms[this.cur]!.texture, rect, 16));
    return { width, height, radiance, geometry };
  }

  /**
   * Read a rectangle of the tile targets of the full-resolution march back (tests and diagnosis), row 0
   * first: `radiance` and `geometry` as in `readBuffers` (without a cloud the begin is 3.0e38 as well). Tile
   * texel (0, 0) is the render-target pixel `atmo.tile.xy` (the origin of the scissor rectangle that
   * `AtmosphereDebug.selection()` reports).
   */
  async readFineBuffers(rect: { x: number; y: number; width: number; height: number }): Promise<{ width: number; height: number; radiance: Float32Array; geometry: Float32Array }> {
    const half = new Uint16Array(await readTexturePixels(this.device, this.fineColor, rect, 8));
    const radiance = new Float32Array(half.length);
    for (let i = 0; i < half.length; i++) radiance[i] = f16ToF32(half[i]!);
    const geometry = new Float32Array(await readTexturePixels(this.device, this.fineGeom, rect, 16));
    return { width: rect.width, height: rect.height, radiance, geometry };
  }

  /**
   * Read back what a frame's cloud passes worked with (tests and diagnosis), row 0 first: the shadow map as
   * marched (`map`: total optical depth as the ground sees it, front distance, extinction, beam share) and the
   * map the render core reads (`published`: the same after the tent filter).
   */
  async readShadowMaps(): Promise<{ size: number; map: Float32Array; published: Float32Array }> {
    const size = this.shadowSize;
    const rect = { x: 0, y: 0, width: size, height: size };
    const map = new Float32Array(await readTexturePixels(this.device, this.shadowTex, rect, 16));
    const published = new Float32Array(await readTexturePixels(this.device, this.shadowPub, rect, 16));
    return { size, map, published };
  }

  dispose(): void {
    this.disposed = true;
    for (const w of [this.noiseWorker, ...this.tileWorkers]) w?.terminate();
    this.field.dispose();
    for (const t of [this.quarterColor, this.quarterGeom, this.screen, this.depth, this.motion, ...this.geoms, ...this.histories]) t.destroy();
    this.fineColor.destroy();
    this.fineGeom.destroy();
    this.shadowTex.destroy();
    this.shadowScratch.destroy();
    this.shadowPub.destroy();
    this.momentTex.destroy();
    this.momentScratch.destroy();
    for (const e of this.coverage.values()) {
      e.texture?.destroy();
      e.wide?.destroy();
    }
    for (const t of [...this.retired, ...this.noiseTextures]) t.destroy();
  }
}
