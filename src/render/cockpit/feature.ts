/**
 * createCockpitFeature: the capsule interior as ordinary scene geometry in the one scene, drawn wherever a
 * vessel whose vehicle names a cockpit layout carries its command part.
 *
 *  - init: the layouts, the passes' targets and the detail layers' manifest; every pipeline is added to one set
 *    and created from there on, ahead and asynchronously (PipelineSet: none is created synchronously, none in a
 *    frame). NO CABIN IS BUILT HERE: a layout's interior is built in a worker (cabinBuild.ts, cabinWorker.ts)
 *    when a cabin of it is first in the scene or is asked for ahead (`askCabin`), then written to the GPU and
 *    baked (occlusion.ts) a step a frame; the detail textures (public/assets/cockpit, baked by
 *    tools/cockpit/bake-textures.ts) are asked for by the first frame with a cabin. Until its pipelines, its
 *    geometry and its bake are all in, NOTHING of a cabin is drawn and the feature is busy (`isIdle()` false);
 *  - prepare: picks the cockpit vessel, places the interior in the command part's frame (float64 ->
 *    camera-relative), selects the detail level (inside / outside near / outside far), evaluates the
 *    instruments, the cabin light sources and the crew-experience effects, uploads the uniforms;
 *  - compute: paints the MFD pages that are due (15 Hz, staggered) into 'ui.mfd', renders the cabin's sun
 *    map (sunmap.ts), the per-frame ambient pass and the cabin probe (probe.ts: the lit cabin as a cube map
 *    for reflections and bounce light);
 *  - drawShadow: the interior is a MOVING caster in every-frame cascades only (cascade 0 is vessel-anchored
 *    in cockpit view), drawn with its window openings closed: the cockpit lights its cabin itself;
 *  - drawGBuffer: interior, display screens, the attitude ball (all lit by the cockpit, written as emission);
 *  - drawTransparent (order 100, after plumes and plasma): window panes and cover glass;
 *  - drawOverlay: g-induced tunnel vision when the camera is the interior view.
 */
import { RENDER_FORMATS, type FrameContext, type RenderContext, type RenderFeature, type ShadowCascadeView } from '@/core/contracts/render';
import type { PartSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { CockpitControls, MfdPainter, NavballRenderer } from '@/core/contracts/ui';
import { isPresentableVessel } from '@/core/access/presentable';
import { cabinOf } from '@/core/access/snapshotAccess';
import { mat3, mat4, quat, v3, type Quat, type Vec3 } from '@/core/math';
import { startWorker } from '@/core/pageWorker';
import { coreOf, createSceneBindings, MAX_BODIES, mipCount, nearestBody, PipelineSet, sunVisibilityAt, type SceneBindings, type TemporalFeature, type Tracked } from '@/render/core';
import { BALL_RADIUS_FRACTION } from '@/ui';
import { displayVertices, sunRange, type CockpitModel, type LodName } from './build';
import { cabinModel, type CabinAnswer, type CabinBuild, type CabinRequest } from './cabinBuild';
import { ATLAS_HEIGHT, ATLAS_WIDTH, seatFrames } from './cabin/context';
import { visibleRuns, type Chunk } from './chunks';
import { createCockpitControls, type CockpitControlsImpl } from './controls';
import { DISPLAY_CPU_BUDGET, MfdDisplays } from './displays';
import { controlStates, instrumentSource, updateMemory, type ControlState, type InstrumentMemory } from './instruments';
import { CabinLampMaps, LAMP_NEAR, lampMatrix } from './lampmap';
import { cockpitLayouts, DETAIL_KINDS, loadCockpitLayout, MAX_WINDOWS } from './layout';
import { CabinProbe, PROBE_DEPTH_FORMAT, PROBE_FORMAT } from './probe';
import { cabinSources, castCabinRay, coveredWindows, floodLevel, floodLuminance, frameCoverage, glassTransmittance, MAX_CABIN_POLYS, sheathLuminance, type CabinPoly } from './lighting';
import { VERTEX_STRIDE } from './mesh';
import { insideDistance, mouldOf } from './mould';
import { bakeOcclusion, OCC_STRIDE, occlusionAt, occlusionBake, occlusionSources, type OcclusionBake, type VertexOcclusion } from './occlusion';
import {
  AMBIENT_SCENE_BINDING,
  AMBIENT_VEC4S,
  AMBIENT_WGSL,
  BALL_WGSL,
  CABIN,
  CABIN_CHUNK,
  CABIN_DECLS,
  CABIN_HEADER_FLOATS,
  CABIN_POLY_FLOATS,
  CABIN_SCENE_BINDING,
  CABIN_UNIFORM_FLOATS,
  CONTROL_FLOATS,
  DISPLAY_WGSL,
  GLASS_ALL,
  GLASS_WGSL,
  INTERIOR_DECAL_ENTRY,
  INTERIOR_DEPTH_ENTRY,
  INTERIOR_WGSL,
  MATERIAL_FLOATS,
  MAX_MATERIALS,
  PROBE_SCALE,
  PROBE_WINDOW_WGSL,
  SHADOW_WGSL,
  TUNNEL_WGSL,
} from './shaders';
import { boundingRadius, CabinSunMap, sunMapLayout, sunTileUniform, type SunMapLayout } from './sunmap';
import { atlasBands, PAINTED_TEXEL_BYTES, UploadAccount, writeSliced, type UploadStep } from './upload';
import { shakeAxis, shakePlan } from './shake';

export interface CockpitFeatureOptions {
  /** The shared navball renderer; its view is published as 'ui.navball' when nobody else has. */
  navball: NavballRenderer;
  mfdPainter: MfdPainter;
  /** Feature id (default 'cockpit') and transparent order (default 100: after plumes and plasma). */
  id?: string;
  order?: number;
}

export interface CockpitFrameStats {
  /**
   * The cabin of the vessel a frame would draw: 'none' (no such vessel yet, or nothing asked), 'building' (its
   * geometry is in the worker), 'uploading' (its buffers are being written and its occlusion baked, a step a
   * frame), 'ready', or 'failed' (reported). Nothing of a cabin is drawn before 'ready', and the feature is
   * not idle while one is on its way.
   */
  cabin: 'none' | 'building' | 'uploading' | 'ready' | 'failed';
  /** Every pipeline of the feature exists (they are created ahead from `init` on; a frame before that draws no cabin). */
  pipelines: boolean;
  /**
   * The cabin's detail maps (two strips, 8 MB): 'none' until a cabin is first drawn (nothing of them is asked
   * for before, the menu's title included), 'loading' while they are on the link, being decoded or being
   * written to the GPU (the cabin is drawn without its fine relief meanwhile, and the feature is not idle),
   * 'ready', or 'failed' (reported).
   */
  detailMaps: 'none' | 'loading' | 'ready' | 'failed';
  active: boolean;
  layout: string | null;
  vesselId: string | null;
  /** Whether that vessel is the active one (else lamps and readouts that only the HUD's values carry are dark). */
  vesselActive: boolean;
  lod: LodName | null;
  inside: boolean;
  triangles: number;
  shadowTriangles: number;
  /** Triangles of the interior's opaque draw after frustum culling (the full detail level is drawn in chunks). */
  drawnTriangles: number;
  polys: number;
  patches: number;
  /** Whether the sun reaches the cabin this frame (the cabin sun map was rendered). */
  sunLit: boolean;
  /** Windows another part of the vessel covers this frame (they let nothing in). */
  covered: string[];
  tunnel: number;
  /** The shake's amplitude as the layout asks for it at this vessel's thrust and dynamic pressure, m (0: none). */
  vibration: number;
  /**
   * How the shake is shown this frame (shake.ts): the frame rate it is shown for, each
   * component's weight (0: above the band), the pixel bound's scale and the frame-to-frame turn in pixels at the
   * layout's reference distance; null when the cabin does not shake.
   */
  shake: { fps: number; weights: number[]; scale: number; turnPixels: number } | null;
  displayBrightness: number;
  /** The cabin's gain this frame (cabin exposure / frame exposure; 1: the cabin at the frame's exposure). */
  cabinGain: number;
  prepareMs: number;
  /**
   * The steps of the last cabin's upload so far, a frame each (upload.ts): what each did,
   * the bytes it handed the GPU process (never over UPLOAD_STEP_BYTES), the label atlas's rows it copied (never
   * over ATLAS_BAND_ROWS) and its main-thread time.
   */
  upload: UploadStep[];
}

export interface CockpitFeature extends RenderFeature, TemporalFeature {
  /** The interior of a layout, once its geometry is in (a cabin of it was in the scene, or `askCabin`). */
  model(layout: string): CockpitModel | undefined;
  /**
   * Ask for a layout's cabin ahead of the first frame that would draw it (the app: behind the title's key, on
   * the way to a craft): its geometry is built in a worker, then written to the GPU and baked a step a frame.
   * Resolves with the interior when its geometry is in (`model(layout)` answers from then on; it is drawn
   * once `stats().cabin` is 'ready'); rejects, and reports once, when it cannot be built. Asking twice costs
   * nothing; a frame with a cabin of the layout in the scene asks by itself.
   */
  askCabin(layout: string): Promise<CockpitModel>;
  /** What the last prepared frame drew. */
  stats(): CockpitFrameStats;
  readonly displays: MfdDisplays | null;
  /** Per-control state of the last frame (tests). */
  controlStates(): readonly ControlState[];
  /** The baked occlusion stream of a layout (tests read it back). */
  occlusion(layout: string): GPUBuffer | undefined;
  /** The label atlas of a layout once its cabin is ready (tests read its first level back). */
  labelAtlas(layout: string): GPUTexture | undefined;
  /**
   * Diagnostic view of the interior (0 = the picture): 1 material ids, 2 the sun through the window
   * apertures, 3 that times the cabin sun map, 4 probe reflection, 5 direct light of the polygon sources,
   * 6 bounce light, 7 sunlight, 8 emission, 9 face normals, 10 baked ambient occlusion, 11 albedo.
   */
  setDebugView(view: number): void;
  /**
   * Cost attribution: switches
   * single terms of the interior's shading and single draws off (ABLATE), and leaves out the assemblies of the
   * named families (the part of MeshBuilder.group names before the first ':'). 0 and no families = the picture.
   */
  setAblation(mask: number, families?: readonly string[]): void;
  /**
   * The layers the WINDOW panes draw (GLASS bits of shaders.ts: transmit, reflection, film, hideOutside; the
   * picture is GLASS_ALL; 0 = no window glass, the outside alone): for looking at what a window shows one layer
   * at a time. The cover glasses of the displays and of the attitude indicator are not affected.
   */
  setGlassLayers(mask: number): void;
  /**
   * THE CABIN AT ITS OWN EXPOSURE (a lab switch until the core's side lands). With an EV100 the
   * cabin's own light - every interior surface, the screens, the attitude ball and the panes' image of the
   * cabin - is written at that exposure, by the gain 2^(frame EV100 - this) on the frame's; the sun's light on
   * the panes' film stays at the frame's. null (the default, the game) = gain 1: the cabin at the frame's
   * exposure, as before. A stand-in for the cabin's exposure the core will state with the frame.
   */
  setCabinExposure(ev100: number | null): void;
  /**
   * The windows shut in the G-buffer (their openings drawn at the inner wall as depth with the G-buffer's
   * clear record: black, unlit): what is outside is neither drawn nor metered, so the core's interior meter
   * meters the cabin alone (the stand-in's cabin EV100). The picture: false.
   */
  setWindowsShut(on: boolean): void;
}

/** Bits of CockpitFeature.setAblation: the low eight are read by the interior's shader (cabin.tint.w). */
export const ABLATE = {
  polygonSources: 1,
  sun: 2,
  reflections: 4,
  detailTextures: 8,
  patterns: 16,
  bounce: 32,
  /** The whole fragment: a constant written to the G-buffer (what the pass costs without any shading). */
  shading: 64,
  /** The lamps' shadow maps (the floods then light through their baked visibility alone). */
  lampShadows: 128,
  /** Draws: the shading draw (depth pre-pass only), the label decals, the screens and the attitude ball. */
  shadeDraw: 256,
  decals: 512,
  screens: 1024,
  /** Every chunk drawn, in view or not. */
  frustumCulling: 2048,
  /** The depth pre-pass: the interior shaded in one draw that tests and writes depth (hidden surfaces drawn before their occluders are shaded and overwritten). */
  depthPrepass: 4096,
  /** The displays' painting and uploads (the screens keep their last image). */
  displayPaint: 8192,
  /**
   * The cabin sun map's cache: the map is rendered in every frame, as it is while the vessel turns (the sun
   * then moves in the part frame). The perf spec holds the interior's line in this state as well as at rest.
   */
  sunMapCache: 16384,
} as const;

/**
 * One layout's cabin on its way to the screen. 'building': its geometry is in the worker; 'uploading': the
 * geometry is in and `upload` writes its buffers, bakes its occlusion and paints its labels, a step a frame;
 * 'ready': `gm` can be drawn; 'failed': reported once, never asked again.
 */
interface Cabin {
  state: 'building' | 'uploading' | 'ready' | 'failed';
  model: CockpitModel | null;
  upload: Generator<void, GpuModel> | null;
  /** What the upload's step under way has done (upload.ts): read and closed after each step. */
  acct: UploadAccount;
  gm: GpuModel | null;
  /** The worker that builds it, then what the upload has created so far: given back by a feature disposed before the last step. */
  made: { destroy(): void }[];
  /** Resolves with the interior when its geometry is in. */
  geometry: Promise<CockpitModel>;
}

interface GpuModel {
  model: CockpitModel;
  vertex: GPUBuffer;
  index: GPUBuffer;
  occlusion: GPUBuffer;
  display: GPUBuffer;
  displayCount: number;
  ball: GPUBuffer;
  ballCount: number;
  glass: GPUBuffer;
  panes: { first: number; count: number; centre: Vec3 }[];
  cabin: GPUBuffer;
  controls: GPUBuffer;
  materials: GPUBuffer;
  atlas: GPUTexture;
  /** The window openings as the cabin probe draws them (pane layout; the pane index is the window's). */
  probeWindows: GPUBuffer;
  probeWindowCount: number;
  group: GPUBindGroup | null;
  /** The same group with a black cube in the probe's place: bound while the probe itself is rendered. */
  probeGroup: GPUBindGroup | null;
  /** The probe's coefficient pass writing into the ambient buffer. */
  shGroup: GPUBindGroup | null;
  /** The probe's centre (part frame) and the cabin's parallax proxy (CabinFrame.proxy). */
  probeCentre: Vec3;
  proxy: [number, number, number, number];
  groupVersion: number;
  /** The ambient pass's group (cabin uniform, displays, output, scene sets) and its resource version. */
  ambientGroup: GPUBindGroup | null;
  ambientVersion: number;
  shadowGroup: GPUBindGroup;
  sunGroup: GPUBindGroup;
  /** The flood lights' shadow maps (lampmap.ts): this model's group and matrices, and how many layers are still to be rendered again after a control moved. */
  lampGroup: GPUBindGroup;
  lampMatrices: Float64Array[];
  lampStale: number;
  lampCursor: number;
  /** What the cabin's sun map was last rendered for (the sun's direction in the part frame, its tiles, the detail level), and whether a control has moved since. */
  sunKey: string;
  sunStale: boolean;
  /** Sphere the cabin sun map covers (part frame). */
  sunCentre: Vec3;
  sunRadius: number;
  /** Occlusion record at the front of the attitude ball, and the windows' apertures (4 vec4 each). */
  ballOcc: Float32Array;
  apertures: Float32Array;
  cabinData: Float32Array<ArrayBuffer>;
  controlData: Float32Array<ArrayBuffer>;
  prevControls: ControlState[] | null;
  memory: InstrumentMemory;
  /** The full detail level in chunks (drawn only where the camera's frustum reaches them). */
  chunks: Chunk[];
}

/** The detail texture arrays and their layers (public/assets/cockpit/detail.json). */
interface DetailTextures {
  n: GPUTexture;
  m: GPUTexture;
  layers: Record<string, { index: number; tile: number }>;
}

const PANE_FLOATS = 10;
/** The cabin's light passes (sun map, ambient, probe) run every this many frames while the cabin is drawn at a far detail level. */
const FAR_LIGHT_INTERVAL = 8;
/** Seconds of the cabin's clock per frame while time is frozen (deterministic screenshots, frame-exact captures). */
const EXACT_STEP = 1 / 60;

export function createCockpitFeature(ctx0: RenderContext, opts: CockpitFeatureOptions): { feature: CockpitFeature; controls: CockpitControls } {
  const defs = ctx0.defs;
  const layoutIds = Object.keys(cockpitLayouts(defs));
  const first = layoutIds[0] ? cockpitLayouts(defs)[layoutIds[0]]! : null;
  const pages = opts.mfdPainter.pages;
  const controls: CockpitControlsImpl = createCockpitControls(pages, first ? first.displays.pages : [pages[0]!, pages[1 % pages.length]!, pages[2 % pages.length]!]);

  let ctx: RenderContext;
  /** The cabins asked for so far, by layout id. */
  const cabins = new Map<string, Cabin>();
  /** Every pipeline of the feature: created ahead from `init` on; a frame asks `pipes.ready()` before it uses one. */
  let pipes: PipelineSet;
  /** The occlusion bake's pipeline (one of the set) and its layout. */
  let bake: OcclusionBake;
  /** The core's mip pipelines for the label atlas and the detail arrays exist (created ahead from `init` on). */
  let mipsIn = false;
  let layout: GPUBindGroupLayout;
  let shadowLayout: GPUBindGroupLayout;
  let tunnelLayout: GPUBindGroupLayout;
  let scene: SceneBindings;
  let ambientScene: SceneBindings;
  let ambientLayout: GPUBindGroupLayout;
  let ambientPipe: Tracked<GPUComputePipeline>;
  /** Output of the ambient pass, read by every cabin pixel (shared by the layouts: one interior is drawn). */
  let ambientBuf: GPUBuffer;
  let interior: Tracked<GPURenderPipeline>;
  let interiorDepth: Tracked<GPURenderPipeline>;
  /** The interior shaded in one draw, without the depth pre-pass (cost attribution only: ABLATE.depthPrepass). */
  let interiorSingle: Tracked<GPURenderPipeline>;
  let decals: Tracked<GPURenderPipeline>;
  let shadow: Tracked<GPURenderPipeline>;
  let display: Tracked<GPURenderPipeline>;
  let ballPipe: Tracked<GPURenderPipeline>;
  let glassMul: Tracked<GPURenderPipeline>;
  let glassAdd: Tracked<GPURenderPipeline>;
  let tunnelPipe: Tracked<GPURenderPipeline>;
  let tunnelBuffer: GPUBuffer;
  let tunnelGroup: GPUBindGroup;
  let sunMap: CabinSunMap;
  let lampMaps: CabinLampMaps;
  /** The model whose lamps the shadow maps hold. */
  let lampModel: GpuModel | null = null;
  /** The model whose casters the cabin's sun map holds. */
  let sunMapModel: GpuModel | null = null;
  let probe: CabinProbe;
  let interiorProbe: Tracked<GPURenderPipeline>;
  let displayProbe: Tracked<GPURenderPipeline>;
  let windowProbe: Tracked<GPURenderPipeline>;
  let lastProbeModel: GpuModel | null = null;
  /**
   * The detail arrays the cabin binds. From the feature's start: the layers of the manifest (478 bytes) and
   * NEUTRAL arrays; the two maps (8 MB) are asked for when a cabin is first drawn (`askDetail`), written a
   * layer a frame (`writeDetail`), and then take the neutral arrays' place. Until then the cabin is shaded
   * with its detail layers switched off, the state the shader has for it (ABLATE.detailTextures).
   */
  let detail: DetailTextures;
  let detailManifest: DetailManifest;
  let detailUpload: DetailUpload | null = null;
  /** Changes when the arrays are replaced: the cabin's bind groups are made again. */
  let detailVersion = 0;
  /** The neutral arrays, kept until dispose (a group bound before may be drawn once more). */
  const detailRetired: GPUTexture[] = [];
  let displays: MfdDisplays | null = null;
  let navballVersion = -1;

  // Per-frame state.
  let active: { gm: GpuModel; lod: LodName; vessel: VesselSnapshot; interiorView: boolean; centre: Vec3; sun: SunMapLayout | null; runs: { start: number; count: number }[] } | null = null;
  let ablation = 0;
  let ablatedFamilies: readonly string[] = [];
  let clock = 0;
  /** Frames since the cabin's light passes last ran while the cabin is drawn at a far detail level. */
  let farFrames = 0;
  let gFiltered = 1;
  /** The next frame takes every smoothed value at its target (after resetTemporal). */
  let snapSmoothed = false;
  let tunnel = 0;
  let prevVib: Vec3 = v3.zero();
  /** The frame interval the shake is shown for, smoothed (s). */
  let shakeDt = 1 / 60;
  let lastLod: LodName | null = null;
  let lastStates: ControlState[] = [];
  let debugView = 0;
  let glassLayers: number = GLASS_ALL;
  /** The stand-in for the cabin's exposure (setCabinExposure), EV100; null: the frame's. */
  let cabinEv: number | null = null;
  let windowsShut = false;
  const st: CockpitFrameStats = { cabin: 'none', pipelines: false, detailMaps: 'none', active: false, layout: null, vesselId: null, vesselActive: false, lod: null, inside: false, triangles: 0, shadowTriangles: 0, drawnTriangles: 0, polys: 0, patches: 0, sunLit: false, covered: [], tunnel: 0, vibration: 0, shake: null, displayBrightness: 0, cabinGain: 1, prepareMs: 0, upload: [] };
  /** The layout whose upload `st.upload` records. */
  let uploadOf: string | null = null;

  /**
   * A layout's cabin, asked for once: the page validates the layout, a worker builds the interior from it
   * (0.7 to 1.2 s that were one task of the feature's start), and the arrays come back transferred.
   */
  const cabinOfLayout = (layoutId: string): Cabin => {
    const known = cabins.get(layoutId);
    if (known) return known;
    const cabin: Cabin = { state: 'building', model: null, upload: null, acct: new UploadAccount(), gm: null, made: [], geometry: null as unknown as Promise<CockpitModel> };
    cabins.set(layoutId, cabin);
    cabin.geometry = (async (): Promise<CockpitModel> => {
      const { layout: def, mould } = loadCockpitLayout(defs, layoutId);
      const { build, atlas } = await requestCabin({ layoutId, layout: def, mould }, cabin.made);
      // (The painted atlas is held until its last band is copied; a feature disposed before that closes it.)
      cabin.made.push({ destroy: () => atlas.close() });
      const model = cabinModel(build, def, mould);
      cabin.model = model;
      cabin.upload = uploadModel(ctx, model, build, atlas, detail, sunMap, lampMaps, bake, cabin.made, cabin.acct);
      cabin.state = 'uploading';
      return model;
    })();
    cabin.geometry.catch((e: unknown) => {
      cabin.state = 'failed';
      coreOf(ctx).reportError(`cockpit ${layoutId}: ${e instanceof Error ? e.message : String(e)}`);
    });
    return cabin;
  };

  /**
   * Once a frame whose pipelines are in: ONE step of the upload of a cabin whose geometry has arrived, under
   * the step's budget (upload.ts: the vertex and index buffers in slices; the occlusion bake a detail level a
   * step; the small buffers; the label atlas in bands of rows, then its mips; the groups). Each step's account
   * and main-thread time go to `stats().upload`. A cabin is drawn when its last step is done, never before.
   */
  const stepCabins = (): void => {
    for (const [layoutId, cabin] of cabins) {
      if (cabin.state !== 'uploading' || !cabin.upload) continue;
      try {
        // (The record is the last cabin's: a cabin of another layout begins a new one.)
        if (uploadOf !== layoutId) {
          st.upload = [];
          uploadOf = layoutId;
        }
        const t0 = performance.now();
        const step = cabin.upload.next();
        st.upload.push(cabin.acct.close(performance.now() - t0));
        if (step.done) {
          cabin.gm = step.value;
          cabin.upload = null;
          cabin.state = 'ready';
        }
      } catch (e) {
        cabin.upload = null;
        cabin.state = 'failed';
        coreOf(ctx).reportError(`cockpit ${layoutId}: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
  };

  /**
   * The cabin to draw: the vessel the camera is inside, else the active vessel, else the first vessel with a
   * cabin whose layout is in the library. The cabin is the craft's own (its command part and the layout id it
   * states, `cabinOf`): no vehicle definition is read, and there may be no active vessel. A vessel that is not
   * presentable (src/core/access/presentable.ts) is not drawn by the vessel feature, and its cabin is not
   * drawn here: a cabin without the vehicle around it is half a vessel.
   */
  const pick = (frame: FrameContext): { layoutId: string; vessel: VesselSnapshot; part: PartSnapshot } | null => {
    const s = frame.snapshot;
    // (After the vessel the camera is inside: the vessel the view follows, `followedVesselId`: the craft the viewer sits in, or the one it watches.)
    const followed: string | null = s.followedVesselId;
    const order = [frame.camera.insideVesselId, followed, ...s.vessels.map((v) => v.id)];
    for (const id of order) {
      if (!id) continue;
      const vessel = s.vessels.find((v) => v.id === id);
      if (!vessel || !isPresentableVessel(defs, vessel)) continue;
      const cabin = cabinOf(vessel);
      if (!cabin) continue;
      // (A layout the library does not have, or one whose cabin could not be built, is no cabin to draw.)
      if (!layoutIds.includes(cabin.cockpitId) || cabins.get(cabin.cockpitId)?.state === 'failed') continue;
      return { layoutId: cabin.cockpitId, vessel, part: cabin.part };
    }
    return null;
  };

  /** A cabin is drawn for the first time: its detail maps are asked for (once). */
  const askDetail = (): void => {
    if (st.detailMaps !== 'none') return;
    st.detailMaps = 'loading';
    fetchDetailMaps(ctx, detailManifest).then(
      (upload) => {
        detailUpload = upload;
      },
      (e: unknown) => {
        st.detailMaps = 'failed';
        coreOf(ctx).reportError(e instanceof Error ? e.message : String(e));
      },
    );
  };

  /**
   * Once a frame: the decoded strips go to the GPU a few layers at a time (a layer is 512 x 512 texels; all
   * sixteen at once were a frame of their own), then their mip chains, then they take the neutral arrays' place.
   */
  const writeDetail = (): void => {
    const u = detailUpload;
    if (!u) return;
    const S = detailManifest.size;
    const layers = detailManifest.layers.length;
    for (let k = 0; k < DETAIL_COPIES_PER_FRAME && u.next < 2 * layers; k++, u.next++) {
      const strip = u.next < layers ? u.n : u.m;
      const layer = u.next % layers;
      ctx.device.queue.copyExternalImageToTexture({ source: strip.bitmap, origin: [0, layer * S] }, { texture: strip.texture, origin: [0, 0, layer], premultipliedAlpha: false }, [S, S]);
    }
    // (The mip chains once the core's mip pipeline of the arrays' format exists: it is created ahead, not here.)
    if (u.next < 2 * layers || !mipsIn) return;
    for (const strip of [u.n, u.m]) {
      strip.bitmap.close();
      coreOf(ctx).mips.generate(strip.texture);
    }
    detailRetired.push(detail.n, detail.m);
    detail = { n: u.n.texture, m: u.m.texture, layers: detail.layers };
    detailUpload = null;
    detailVersion++;
    st.detailMaps = 'ready';
  };

  const feature: CockpitFeature = {
    id: opts.id ?? 'cockpit',
    order: opts.order ?? 100,
    get displays() {
      return displays;
    },
    model: (id) => cabins.get(id)?.model ?? undefined,
    askCabin: (id) => (layoutIds.includes(id) ? cabinOfLayout(id).geometry : Promise.reject(new Error(`cockpit: the library has no layout "${id}"`))),
    occlusion: (id) => cabins.get(id)?.gm?.occlusion,
    labelAtlas: (id) => cabins.get(id)?.gm?.atlas,
    stats: () => ({ ...st, upload: st.upload.slice() }),
    controlStates: () => lastStates,
    setDebugView(view) {
      debugView = view;
    },
    setAblation(mask, families = []) {
      ablation = mask;
      ablatedFamilies = families;
    },
    setGlassLayers(mask) {
      glassLayers = mask;
    },
    setCabinExposure(ev100) {
      cabinEv = ev100;
    },
    setWindowsShut(on) {
      windowsShut = on;
    },

    async init(c) {
      ctx = c;
      const device = c.device;
      const core = coreOf(c);
      core.shaders.register('cockpit_cabin', CABIN_CHUNK);
      // Every pipeline below is added to this set and created ahead, asynchronously, from the end of this
      // start on (twenty-one were created synchronously here, 0.7 s with the cabin's geometry: cold-start).
      pipes = new PipelineSet(core.shaders, 'cockpit', core.reportError);
      scene = createSceneBindings(c, 1, CABIN_SCENE_BINDING, ['env', 'atmosphereLuts', 'transparency', 'plasmaWindow']);
      ambientScene = createSceneBindings(c, 1, AMBIENT_SCENE_BINDING, ['env', 'atmosphereLuts', 'cloudShadow', 'plasmaWindow']);
      // (COPY_DST: resetTemporal zeroes the probe's bounce coefficients in it.)
      ambientBuf = device.createBuffer({ label: 'cockpit.ambient', size: AMBIENT_VEC4S * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      ambientLayout = device.createBindGroupLayout({
        label: 'cockpit.ambient',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          ...ambientScene.layoutEntries,
        ],
      });
      ambientPipe = pipes.add((module) =>
        device.createComputePipeline({
          label: 'cockpit.ambient',
          layout: device.createPipelineLayout({ label: 'cockpit.ambient', bindGroupLayouts: [c.frameBindGroupLayout, ambientLayout] }),
          compute: { module: module('cockpit.ambient', AMBIENT_WGSL(ambientScene.wgsl)), entryPoint: 'main' },
        }),
      );
      const FV = GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX;
      layout = device.createBindGroupLayout({
        label: 'cockpit.cabin',
        entries: [
          { binding: 0, visibility: FV, buffer: { type: 'uniform' } },
          { binding: 1, visibility: FV, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: 6, visibility: FV, buffer: { type: 'read-only-storage' } },
          { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
          { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
          { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
          ...scene.layoutEntries,
        ],
      });
      shadowLayout = shadowLayoutFor(c);
      tunnelLayout = device.createBindGroupLayout({ label: 'cockpit.tunnel', entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
      const decls = CABIN_DECLS(scene.wgsl);
      const gbufferTargets: GPUColorTargetState[] = [
        { format: RENDER_FORMATS.gbufferAlbedo },
        { format: RENDER_FORMATS.gbufferNormal },
        { format: RENDER_FORMATS.gbufferMaterial },
        { format: RENDER_FORMATS.gbufferVelocity },
        { format: RENDER_FORMATS.gbufferExtra },
        { format: RENDER_FORMATS.hdr },
      ];
      const gbufferDepth: GPUDepthStencilState = { format: RENDER_FORMATS.depth, depthWriteEnabled: true, depthCompare: 'greater' };
      const plLayout = device.createPipelineLayout({ label: 'cockpit', bindGroupLayouts: [c.frameBindGroupLayout, layout] });
      const vtx = (attrs: [number, GPUVertexFormat, number][], stride: number): GPUVertexBufferLayout => ({ arrayStride: stride, attributes: attrs.map(([shaderLocation, format, offset]) => ({ shaderLocation, format, offset })) });
      const interiorLayout: GPUVertexBufferLayout[] = [
        vtx(
          [
            [0, 'float32x3', 0],
            [1, 'snorm16x4', 12],
            [2, 'snorm16x4', 20],
            [3, 'float32x2', 28],
            [4, 'unorm16x2', 36],
            [5, 'uint8x4', 40],
            [6, 'uint16x2', 44],
          ],
          VERTEX_STRIDE,
        ),
        // The baked occlusion stream (occlusion.ts): six records of four bytes.
        vtx(
          [
            [7, 'unorm8x4', 0],
            [8, 'unorm8x4', 4],
            [9, 'unorm8x4', 8],
            [10, 'unorm8x4', 12],
            [11, 'unorm8x4', 16],
            [12, 'unorm8x4', 20],
          ],
          OCC_STRIDE,
        ),
      ];
      // Label decals blend into RT0 and RT5 by their ink (alpha), keeping the face's alpha (AO) and the other targets.
      const decalBlend: GPUBlendState = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } };
      const decalTargets = gbufferTargets.map((t, i): GPUColorTargetState => (i === 0 || i === 5 ? { ...t, blend: decalBlend } : { ...t, writeMask: 0 }));
      const gpipe = (label: string, code: string, buffers: GPUVertexBufferLayout[], pass: 'single' | 'depth' | 'shade' | 'decal' = 'single'): Tracked<GPURenderPipeline> =>
        pipes.add((moduleOf) => {
          const module = moduleOf(label, code);
          return device.createRenderPipeline({
            label,
            layout: plLayout,
            // The depth pre-pass reads positions and controls only.
            vertex: pass === 'depth' ? { module, entryPoint: 'vsDepth', buffers: [vtx([[0, 'float32x3', 0], [6, 'uint16x2', 44]], VERTEX_STRIDE)] } : { module, entryPoint: 'vs', buffers },
            fragment:
              pass === 'depth'
                ? { module, entryPoint: INTERIOR_DEPTH_ENTRY, targets: gbufferTargets.map((x) => ({ ...x, writeMask: 0 })) }
                : pass === 'decal'
                  ? { module, entryPoint: INTERIOR_DECAL_ENTRY, targets: decalTargets }
                  : { module, entryPoint: 'fs', targets: gbufferTargets },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            // The interior is drawn twice: depth first, then shaded where its depth won (no overdraw shading);
            // the labels last, over their faces (lifted off them), without writing depth.
            depthStencil:
              pass === 'shade'
                ? { ...gbufferDepth, depthWriteEnabled: false, depthCompare: 'equal' }
                : pass === 'decal'
                  ? { ...gbufferDepth, depthWriteEnabled: false, depthCompare: 'greater-equal' }
                  : gbufferDepth,
          });
        });
      interiorDepth = gpipe('cockpit.interiorDepth', INTERIOR_WGSL(decls), interiorLayout, 'depth');
      interior = gpipe('cockpit.interior', INTERIOR_WGSL(decls), interiorLayout, 'shade');
      interiorSingle = gpipe('cockpit.interiorSingle', INTERIOR_WGSL(decls), interiorLayout, 'single');
      decals = gpipe('cockpit.labels', INTERIOR_WGSL(decls), interiorLayout, 'decal');
      display = gpipe('cockpit.display', DISPLAY_WGSL(decls), [vtx([[0, 'float32x3', 0], [1, 'float32x3', 12], [2, 'float32x2', 24], [3, 'float32', 32]], 36)]);
      ballPipe = gpipe('cockpit.ball', BALL_WGSL(decls), [vtx([[0, 'float32x3', 0], [1, 'float32x3', 12], [2, 'float32x2', 24]], 32)]);
      shadow = pipes.add((moduleOf) => {
        const module = moduleOf('cockpit.shadow', SHADOW_WGSL);
        return device.createRenderPipeline({
          label: 'cockpit.shadow',
          layout: device.createPipelineLayout({ label: 'cockpit.shadow', bindGroupLayouts: [c.frameBindGroupLayout, core.shadowPassLayout, shadowLayout] }),
          vertex: { module, entryPoint: 'vs', buffers: [vtx([[0, 'float32x3', 0], [6, 'uint16x2', 44]], VERTEX_STRIDE)] },
          primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
          depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
        });
      });
      const glassBuffers = [vtx([[0, 'float32x3', 0], [1, 'float32x3', 12], [2, 'float32x2', 24], [3, 'float32x2', 32]], PANE_FLOATS * 4)];
      // The cabin probe: the interior, the displays and the window openings into one face of the cube.
      probe = new CabinProbe(device, Math.max(32, ...layoutIds.map((id) => cockpitLayouts(defs)[id]!.transport.probeSize)), pipes.add, (desc) => core.createTextureChecked(desc));
      const probeLayout = device.createPipelineLayout({ label: 'cockpit.probe', bindGroupLayouts: [c.frameBindGroupLayout, layout, probe.faceLayout] });
      const probePipe = (label: string, code: string, vertexEntry: string, fragmentEntry: string, buffers: GPUVertexBufferLayout[]): Tracked<GPURenderPipeline> =>
        pipes.add((moduleOf) => {
          const module = moduleOf(label, code);
          return device.createRenderPipeline({
            label,
            layout: probeLayout,
            vertex: { module, entryPoint: vertexEntry, buffers },
            fragment: { module, entryPoint: fragmentEntry, targets: [{ format: PROBE_FORMAT }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: PROBE_DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less' },
          });
        });
      interiorProbe = probePipe('cockpit.probe.interior', INTERIOR_WGSL(decls), 'vsProbe', 'fsProbe', interiorLayout);
      displayProbe = probePipe('cockpit.probe.display', DISPLAY_WGSL(decls), 'vsProbe', 'fsProbe', [vtx([[0, 'float32x3', 0], [1, 'float32x3', 12], [2, 'float32x2', 24], [3, 'float32', 32]], 36)]);
      windowProbe = probePipe('cockpit.probe.window', PROBE_WINDOW_WGSL(decls), 'vs', 'fs', [vtx([[0, 'float32x3', 0], [3, 'float32x2', 32]], PANE_FLOATS * 4)]);
      const glassPipe = (entry: 'fsMultiply' | 'fsAdd'): Tracked<GPURenderPipeline> =>
        pipes.add((moduleOf) => {
          const module = moduleOf('cockpit.glass', GLASS_WGSL(decls));
          const blend: GPUBlendState =
            entry === 'fsMultiply'
              ? { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } }
              : { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
          return device.createRenderPipeline({
            label: `cockpit.glass.${entry}`,
            layout: plLayout,
            vertex: { module, entryPoint: 'vs', buffers: glassBuffers },
            fragment: { module, entryPoint: entry, targets: [{ format: RENDER_FORMATS.hdr, blend }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'greater-equal' },
          });
        });
      glassMul = glassPipe('fsMultiply');
      glassAdd = glassPipe('fsAdd');
      // (A pass over the whole target, as the core's fullscreenPipeline builds it: group 0 = the frame.)
      tunnelPipe = pipes.add((moduleOf) => {
        const module = moduleOf('cockpit.tunnel', `#include "frame"\n#include "fullscreen"\n${TUNNEL_WGSL}`);
        return device.createRenderPipeline({
          label: 'cockpit.tunnel',
          layout: device.createPipelineLayout({ label: 'cockpit.tunnel', bindGroupLayouts: [c.frameBindGroupLayout, tunnelLayout] }),
          vertex: { module, entryPoint: 'fullscreenVs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: c.canvasFormat, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } } }] },
          primitive: { topology: 'triangle-list' },
        });
      });
      tunnelBuffer = device.createBuffer({ label: 'cockpit.tunnel', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      tunnelGroup = device.createBindGroup({ label: 'cockpit.tunnel', layout: tunnelLayout, entries: [{ binding: 0, resource: { buffer: tunnelBuffer } }] });

      // Displays: one array for every layout (the largest display count).
      const all = layoutIds.map((id) => cockpitLayouts(defs)[id]!);
      if (first) {
        displays = new MfdDisplays(device, pipes.add, Math.max(1, ...all.map((l) => l.console.displays.length)), first.displays.width, first.displays.height, { rateHz: first.displays.rateHz, fastPages: first.displays.fastPages, cpuBudget: DISPLAY_CPU_BUDGET, slowMinHz: first.displays.slowMinHz }, opts.mfdPainter, defs, c.perf);
        c.resources.publish('ui.mfd', displays.view);
        controls.onChange((d) => displays?.markDirty(d));
      }
      if (c.resources.version('ui.navball') === 0) c.resources.publish('ui.navball', opts.navball.view);
      sunMap = new CabinSunMap(device, Math.max(256, ...all.map((l) => l.transport.sunMapSize)), pipes.add, (desc) => core.createTextureChecked(desc));
      lampMaps = new CabinLampMaps(device, Math.max(256, ...all.map((l) => l.transport.lampMapSize)), pipes.add, (desc) => core.createTextureChecked(desc));
      bake = occlusionBake(device, pipes.add);
      // The detail layers' names and tiles now (478 bytes: the materials are packed with them); the maps
      // themselves when a cabin is first drawn.
      detailManifest = await loadDetailManifest(c);
      detail = neutralDetail(c, detailManifest);
      // From here on every pipeline is being created, off the main thread (shader errors surface as they
      // always did, through the library's reports, when the compilations end); the core's mip pipelines for
      // the label atlas and the detail arrays with them. No cabin is built here: `cabinOfLayout`.
      pipes.ready();
      void Promise.all([core.mips.prepare(LABEL_ATLAS_FORMAT), core.mips.prepare(DETAIL_FORMAT)]).then(() => (mipsIn = true));
    },

    prepare(frame) {
      const t0 = performance.now();
      active = null;
      st.active = false;
      // The cabin's clock (lamps that blink, the plasma's wander, the displays' slots): wall time while the
      // picture animates; with frozen time (a deterministic screenshot, a frame-exact capture) the frames since
      // the sequences last started at the fixed step, so the picture after N frames depends on the scene and N.
      clock = frame.animate ? clock + frame.realDt : coreOf(ctx).sequenceIndex() * EXACT_STEP;
      writeDetail();
      // The pipelines: all of them exist, or what is missing is being created (asynchronously) and this frame
      // draws no cabin. With them, one step of a cabin whose geometry has arrived.
      const pipelines = pipes.ready();
      st.pipelines = pipelines;
      if (pipelines && mipsIn) stepCabins();
      const p = pick(frame);
      if (!p) {
        st.cabin = 'none';
        st.layout = null;
        st.vesselId = null;
        st.prepareMs = performance.now() - t0;
        return;
      }
      const { vessel, part } = p;
      const vp = frame.vesselPose(vessel.id);
      if (!vp) return;
      // A cabin is in the scene (a pilot is seated in a craft, a capsule stands on the turntable): from this
      // frame its geometry and its detail maps are on their way.
      askDetail();
      const cabin = cabinOfLayout(p.layoutId);
      st.cabin = cabin.state;
      const gm = cabin.gm;
      // NOTHING OF A CABIN IS DRAWN BEFORE ALL OF IT IS IN (its pipelines, its geometry, its occlusion): the
      // feature is busy until then (`isIdle`).
      if (!pipelines || !gm) {
        st.layout = null;
        st.vesselId = null;
        st.prepareMs = performance.now() - t0;
        return;
      }
      const model = gm.model;
      const src = instrumentSource(frame.snapshot, vessel);
      const origin0 = v3.add(vp.originRelCam, quat.rotate(vp.q, part.localPos));
      const q = quat.mul(vp.q, part.localRot);
      const prevOrigin0 = v3.add(vp.prevOriginRelCam, quat.rotate(vp.prevQ, part.localPos));
      const prevQ = quat.mul(vp.prevQ, part.localRot);
      const camPart = quat.rotateInv(q, v3.neg(origin0));
      const inside = insideDistance(model.mould, camPart) > model.mould.wallThickness * 0.5;
      const interiorView = frame.camera.kind === 'interior' && frame.camera.insideVesselId === vessel.id;

      // ---- crew experience: structure-borne vibration (cabin relative to the head) and tunnel vision
      const exp = model.layout.experience;
      let vib = v3.zero();
      if (interiorView && frame.animate) {
        const accel = vessel.thrust / Math.max(vessel.mass, 1);
        const bf = exp.vibration.buffet;
        const buffet = 1 + bf.peak * Math.exp(-(((vessel.aero.mach - bf.mach) / bf.width) ** 2));
        const amp = Math.min(exp.vibration.maxAmplitude, exp.vibration.perAccel * accel + exp.vibration.perKpa * (vessel.aero.q / 1000) * buffet);
        // The frame rate the frames are drawn at, smoothed over some ten frames: the shake is shown band-limited
        // under its Nyquist rate and with its frame-to-frame turn bounded in the frame's pixels (shake.ts).
        // Its velocity is the resolve's through the previous offset (`prevOrigin` below).
        shakeDt += (Math.min(1 / 15, Math.max(1 / 240, frame.realDt)) - shakeDt) * 0.1;
        if (amp > 1e-6) {
          const fs = exp.vibration.frequencies;
          const pixelsPerMetre = frame.renderSize[1] / (2 * Math.tan(frame.camera.fovY / 2)) / exp.vibration.display.referenceDistance;
          const plan = shakePlan(fs, amp, 1 / shakeDt, pixelsPerMetre, exp.vibration.display);
          vib = { x: shakeAxis(fs, plan, amp, clock, 1), y: shakeAxis(fs, plan, amp, clock, 2) * 0.6, z: shakeAxis(fs, plan, amp, clock, 3) };
          st.shake = { fps: 1 / shakeDt, weights: plan.weights, scale: plan.scale, turnPixels: plan.turnPixels };
        } else st.shake = null;
        st.vibration = amp;
      } else {
        st.vibration = 0;
        st.shake = null;
      }
      const origin = v3.add(origin0, quat.rotate(q, vib));
      const prevOrigin = v3.add(prevOrigin0, quat.rotate(prevQ, prevVib));
      prevVib = vib;
      const tn = exp.tunnel;
      // The g the crew of THIS vessel feels: the HUD's value when it is the active vessel.
      const g = src.active ? frame.snapshot.readouts.gLoad : vessel.gLoad;
      if (snapSmoothed) gFiltered = g;
      snapSmoothed = false;
      gFiltered += (g - gFiltered) * Math.min(1, frame.realDt / Math.max(tn.tau, 1e-3));
      const target = interiorView ? Math.max(0, Math.min(1, (gFiltered - tn.onsetG) / Math.max(tn.fullG - tn.onsetG, 1e-3))) : 0;
      tunnel = interiorView ? target * target * (3 - 2 * target) : 0;
      st.tunnel = tunnel;

      // ---- detail level: full inside and close by, reduced outside, far beyond the projected-size threshold
      const dist = v3.len(origin);
      const pxScale = frame.renderSize[1] / (2 * Math.tan(frame.camera.fovY / 2));
      const sizePx = (2 * model.mould.heatShield.maxDiameter) / Math.max(dist, 1e-3) * pxScale * 0.5;
      let lod: LodName = inside || dist < 6 ? 'lod0' : sizePx > model.layout.farLodPixels ? 'lod1' : 'lod2';
      if (lastLod === 'lod0' && !inside && dist < 7) lod = 'lod0';
      lastLod = lod;

      // ---- instruments
      updateMemory(gm.memory, frame.snapshot, vessel.id);
      const seats = new Map(seatFrames(model.mould).map((s) => [s.id, { R: s.R, U: s.U, L: s.L }]));
      // The floods: full with the lights command of the active vessel, at their standby level otherwise.
      const floods = floodLevel(model, src.active && frame.snapshot.readouts.lightsOn);
      const states = controlStates(model.controls, src, defs, model.layout.alarms, clock, gm.memory, (id) => seats.get(id)!, (i) => floodLuminance(model, i, floods));
      if (writeControls(ctx, gm, states)) {
        gm.lampStale = gm.lampMatrices.length;
        gm.sunStale = true;
      }
      lastStates = states;

      // ---- cabin light
      const vesselPos = v3.add(vessel.rRoot, quat.rotate(vessel.q, part.localPos));
      const sunVis = frame.sun.illuminance > 0 ? sunVisibilityAt(vesselPos, frame.snapshot, defs) : 0;
      const sunPart = quat.rotateInv(q, frame.sun.dirRoot);
      // Windows another part of this vessel covers (the boost cover on the pad): they let nothing in.
      const covered = coveredWindows(
        model.windows.map((w) => w.id),
        vessel.parts.filter((x) => x.instanceId !== part.instanceId).map((x) => x.def),
        defs as unknown as Parameters<typeof coveredWindows>[2],
      );
      st.covered = model.windows.filter((_, i) => covered[i]).map((w) => w.id);
      const sources = cabinSources(model, sunVis > 0 ? { dirPart: sunPart, illuminance: frame.sun.illuminance * sunVis, color: frame.sun.color } : null, floods, covered);
      st.polys = sources.polys.length;
      st.patches = sources.polys.filter((x) => x.kind === 1).length;
      // The sun reaches the cabin when it shines and some open window faces it: then the cabin's sun map is drawn.
      const sun = sunVis > 0 ? sunMapLayout(sunPart, model.windows.map((w) => w.aperture), gm.sunCentre, gm.sunRadius, covered) : null;
      const sunLit = sun !== null;
      st.sunLit = sunLit;
      const near = nearestBody(vesselPos, frame.snapshot, defs);
      let bodyIndex = -1;
      let rBody = 0;
      let mu = 1;
      if (near && near.def.atmosphere) {
        const idx = frame.bodies.findIndex((b) => b.id === near.body.id);
        if (idx >= 0 && idx < MAX_BODIES) {
          bodyIndex = idx;
          const rel = v3.sub(vesselPos, near.body.rRoot);
          rBody = v3.len(rel);
          mu = v3.dot(v3.scale(rel, 1 / rBody), frame.sun.dirRoot);
        }
      }
      // The cabin at its own exposure: its light written at the cabin's exposure, the frame's
      // times this gain. Until the core states the cabin's exposure, a lab's stand-in (setCabinExposure) or 1.
      const cabinGain = cabinEv !== null && interiorView ? 2 ** (frame.ev100 - cabinEv) : 1;
      st.cabinGain = cabinGain;
      writeCabin(gm, {
        origin,
        q,
        prevOrigin,
        prevQ,
        sources: sources.polys,
        sunDirRoot: frame.sun.dirRoot,
        sunPart,
        sunAngularRadius: frame.sun.angularRadius,
        sunIllum: frame.sun.illuminance * sunVis,
        sunColor: frame.sun.color,
        sun,
        sunMapSize: sunMap.size,
        sunTileUv: sun ? sunMap.tileUv(sun.perSide) : 1,
        bodyIndex,
        rBody,
        mu,
        sunFlux: sources.sunFlux,
        lampFlux: sources.lampFlux,
        plasma: vessel.aero.plasmaIntensity,
        time: clock,
        camPart,
        inside,
        debugView,
        cabinGain,
        glassLayers,
        // (Until the detail maps are in, the cabin is shaded with its detail layers off.)
        ablation: st.detailMaps === 'ready' ? ablation : ablation | ABLATE.detailTextures,
        covered,
      });
      ctx.device.queue.writeBuffer(gm.cabin, 0, gm.cabinData);
      if (tunnel > 0.001) ctx.device.queue.writeBuffer(tunnelBuffer, 0, new Float32Array([tunnel, frame.displaySize[0] / frame.displaySize[1], tn.maxDarken, 0]));

      // ---- the lit cabin seen from outside: its light spills through the panes onto the window wells and the
      // hull around them (a local light in each well; the cabin itself is lit by the cockpit's own shader).
      if (!inside && sources.lampFlux > 0) {
        const rho = model.layout.lighting.cabinAlbedo;
        const area = model.layout.lighting.cabinArea;
        // Mean cabin luminance under the lamps (integrating sphere), and what a pane sends outward.
        const cabinL = ((sources.lampFlux / area) * (1 + rho / (1 - rho)) * rho) / Math.PI;
        const T = glassTransmittance(model);
        const tint = model.floods[0]?.color ?? [1, 1, 1];
        const r = mat3.fromQuat(q);
        const rel = (p: Vec3): Vec3 => ({ x: r[0] * p.x + r[1] * p.y + r[2] * p.z + origin.x, y: r[3] * p.x + r[4] * p.y + r[5] * p.z + origin.y, z: r[6] * p.x + r[7] * p.y + r[8] * p.z + origin.z });
        model.windows.forEach((w, i) => {
          if (covered[i]) return;
          const I = cabinL * w.area;
          // In the well: its walls. Then a weaker point a hand's width outside the pane: the glow on the hull
          // plate round the window, falling off over a metre, so the lit window sits in a silhouette.
          const pWell = v3.addScaled(w.centre, w.inward, -model.mould.wallThickness * 0.45);
          frame.lights.push({ kind: 'point', posRelCam: rel(pWell), intensity: [I * T[0] * tint[0], I * T[1] * tint[1], I * T[2] * tint[2]], range: 0.7 });
          const pOut = v3.addScaled(w.centre, w.inward, -(model.mould.wallThickness + 0.09));
          frame.lights.push({ kind: 'point', posRelCam: rel(pOut), intensity: [0.35 * I * T[0] * tint[0], 0.35 * I * T[1] * tint[1], 0.35 * I * T[2] * tint[2]], range: 1.4 });
        });
      }

      // ---- bind group (rebuilt when a shared resource is re-published)
      const nv = ctx.resources.version('ui.navball');
      const ver = scene.version() + nv * 7919 + ctx.resources.version('ui.mfd') * 104729 + detailVersion * 15485863;
      if (!gm.group || gm.groupVersion !== ver || nv !== navballVersion) {
        navballVersion = nv;
        gm.groupVersion = ver;
        const cabinGroup = (cube: GPUTextureView): GPUBindGroup =>
          ctx.device.createBindGroup({
            label: 'cockpit.cabin',
            layout,
            entries: [
              { binding: 0, resource: { buffer: gm.cabin } },
              { binding: 1, resource: { buffer: gm.controls } },
              { binding: 2, resource: { buffer: gm.materials } },
              { binding: 3, resource: gm.atlas.createView() },
              { binding: 4, resource: ctx.resources.get('ui.mfd') },
              { binding: 5, resource: ctx.resources.get('ui.navball') },
              { binding: 6, resource: { buffer: ambientBuf } },
              { binding: 7, resource: sunMap.view },
              { binding: 8, resource: detail.n.createView({ dimension: '2d-array' }) },
              { binding: 9, resource: detail.m.createView({ dimension: '2d-array' }) },
              { binding: 10, resource: cube },
              { binding: 11, resource: lampMaps.view },
              ...scene.entries(),
            ],
          });
        gm.group = cabinGroup(probe.view);
        gm.probeGroup = cabinGroup(probe.blackView);
      }
      gm.shGroup ??= probe.shGroup(ambientBuf);
      const av = ambientScene.version() + ctx.resources.version('ui.mfd') * 104729;
      if (!gm.ambientGroup || gm.ambientVersion !== av) {
        gm.ambientVersion = av;
        gm.ambientGroup = ctx.device.createBindGroup({
          label: 'cockpit.ambient',
          layout: ambientLayout,
          entries: [
            { binding: 0, resource: { buffer: gm.cabin } },
            { binding: 1, resource: ctx.resources.get('ui.mfd') },
            { binding: 2, resource: { buffer: ambientBuf } },
            ...ambientScene.entries(),
          ],
        });
      }
      const centre = v3.add(origin, quat.rotate(q, { x: 0, y: 1.1, z: 0 }));
      // ---- what is drawn: the full detail level in the chunks the camera's frustum reaches (from a couch
      // four fifths of the cabin's triangles lie beside or behind the view), the reduced levels whole.
      const whole = model.mesh.ranges[lod]!;
      const viewProj = mat4.mul(frame.proj, frame.view);
      // ---- the entry sheath in the panes, for the exposure meter (it cannot see the sheath, which is drawn in
      // the transparent pass): what the panes show of it and the share of the frame they cover.
      // (Not while the windows are shut: then nothing of the outside is seen.)
      if (interiorView && vessel.aero.plasmaIntensity > 0 && !windowsShut) {
        const rm = mat3.fromQuat(q);
        const toRootP = (p: Vec3): Vec3 => ({ x: rm[0] * p.x + rm[1] * p.y + rm[2] * p.z + origin.x, y: rm[3] * p.x + rm[4] * p.y + rm[5] * p.z + origin.y, z: rm[6] * p.x + rm[7] * p.y + rm[8] * p.z + origin.z });
        const open = model.windows.filter((_, i) => !covered[i]).map((w) => w.outline.map(toRootP));
        const cover = frameCoverage(open, viewProj);
        const T = glassTransmittance(model);
        const L = sheathLuminance(model.layout.lighting.sheathHint, vessel.aero.plasmaIntensity) * ((T[0] + T[1] + T[2]) / 3);
        if (cover > 0 && L > 0) coreOf(ctx).addEmissiveHint(L, cover, true);
      }
      const runs = lod === 'lod0' ? visibleRuns(gm.chunks, viewProj, mat3.fromQuat(q), origin, (ablation & ABLATE.frustumCulling) === 0, ablatedFamilies) : [{ start: whole.start, count: whole.count }];
      active = { gm, lod, vessel, interiorView, centre, sun, runs };
      st.drawnTriangles = runs.reduce((n, r) => n + r.count, 0) / 3;
      st.active = true;
      st.layout = model.layoutId;
      st.vesselId = vessel.id;
      st.vesselActive = src.active;
      st.lod = lod;
      st.inside = inside;
      st.triangles = model.mesh.ranges[lod]!.count / 3;
      st.shadowTriangles = 0;
      st.prepareMs = performance.now() - t0;
    },

    compute(frame, encoder) {
      if (!displays || !active) return;
      const t0 = performance.now();
      // The screens are painted only while a camera can see them: from inside, or close enough outside for
      // the full detail level (not in the chase view, not in the map).
      displays.update(clock, frame.snapshot, (i) => controls.page(Math.min(i, controls.displayCount - 1)), encoder, active.lod === 'lod0' && frame.camera.kind !== 'map' && (ablation & ABLATE.displayPaint) === 0, !frame.animate);
      const gm = active.gm;
      // The flood lights' shadow maps: every layer when this model's lamps are not the ones in the maps (the
      // first frame), then one layer a frame while a lever, a guard or a hand controller has moved.
      const lamps = gm.lampMatrices.length;
      const casters = [gm.model.mesh.ranges[sunRange('lod0')]!];
      if (lampModel !== gm) {
        lampModel = gm;
        lampMaps.setLamps(gm.lampMatrices);
        for (let i = 0; i < lamps; i++) lampMaps.render(encoder, i, gm.lampGroup, gm.vertex, gm.index, casters, ctx.perf.gpuPass('cockpit.lampMap') as GPURenderPassTimestampWrites | undefined);
        gm.lampStale = 0;
      } else if (gm.lampStale > 0 && lamps > 0) {
        gm.lampCursor = (gm.lampCursor + 1) % lamps;
        lampMaps.render(encoder, gm.lampCursor, gm.lampGroup, gm.vertex, gm.index, casters, ctx.perf.gpuPass('cockpit.lampMap') as GPURenderPassTimestampWrites | undefined);
        gm.lampStale--;
      }
      // Seen from outside at a far detail level the cabin is a few lit pixels behind its windows: its sun map,
      // ambient pass and probe run every FAR_LIGHT_INTERVAL-th frame there.
      if (active.lod !== 'lod0' && farFrames++ % FAR_LIGHT_INTERVAL !== 0) {
        st.prepareMs += performance.now() - t0;
        return;
      }
      if (active.lod === 'lod0') farFrames = 0;
      if (active.sun) {
        // The cabin's sun map: the interior's occluders at the drawn detail level (not the enclosure), into
        // the tile of every window the sun enters. The map is in the part frame: it stays valid while the sun
        // stands still in that frame (a vessel holding its attitude), no control moves and the detail level
        // and the lit windows are the same; it is rendered again as soon as any of them changes.
        const key = `${gm.model.layoutId}|${active.lod}|${active.sun.perSide}|${active.sun.l.map((x) => x.toFixed(6)).join(',')}|${active.sun.tiles.map((t) => `${t.window}:${t.col}:${t.row}:${t.u.map((x) => x.toFixed(5)).join(',')}:${t.v.map((x) => x.toFixed(5)).join(',')}`).join(';')}`;
        if (key !== gm.sunKey || gm.sunStale || sunMapModel !== gm || (ablation & ABLATE.sunMapCache) !== 0) {
          gm.sunKey = key;
          gm.sunStale = false;
          sunMapModel = gm;
          const ranges = [gm.model.mesh.ranges[sunRange(active.lod)]!];
          sunMap.render(encoder, active.sun, gm.sunGroup, gm.vertex, gm.index, ranges, ctx.perf.gpuPass('cockpit.sunMap') as GPURenderPassTimestampWrites | undefined);
        }
      }
      // After the display mips: the ambient pass reads their means.
      const ts = ctx.perf.gpuPass('cockpit.ambient') as GPUComputePassTimestampWrites | undefined;
      const pass = encoder.beginComputePass({ label: 'cockpit.ambient', ...(ts ? { timestampWrites: ts } : {}) });
      pass.setPipeline(ambientPipe.get());
      pass.setBindGroup(0, frame.frameBindGroup);
      pass.setBindGroup(1, gm.ambientGroup!);
      pass.dispatchWorkgroups(1);
      pass.end();
      // The cabin probe, after the sources of this frame are known: the reduced detail level from the
      // cabin's centre (the far level when that is what is drawn).
      if (gm.probeGroup && gm.shGroup) {
        if (lastProbeModel !== gm) probe.reset();
        lastProbeModel = gm;
        const range = gm.model.mesh.ranges[active.lod === 'lod0' ? 'lod1' : active.lod]!;
        probe.render(encoder, {
          frameGroup: frame.frameBindGroup,
          cabinGroup: gm.probeGroup,
          centre: gm.probeCentre,
          shGroup: gm.shGroup,
          timestamps: { render: ctx.perf.gpuPass('cockpit.probe') as GPURenderPassTimestampWrites | undefined, filter: ctx.perf.gpuPass('cockpit.probeFilter') as GPUComputePassTimestampWrites | undefined },
          draw: (p) => {
            p.setPipeline(interiorProbe.get());
            p.setVertexBuffer(0, gm.vertex);
            p.setVertexBuffer(1, gm.occlusion);
            p.setIndexBuffer(gm.index, 'uint32');
            p.drawIndexed(range.count, 1, range.start);
            p.setPipeline(displayProbe.get());
            p.setVertexBuffer(0, gm.display);
            p.draw(gm.displayCount);
            p.setPipeline(windowProbe.get());
            p.setVertexBuffer(0, gm.probeWindows);
            p.draw(gm.probeWindowCount);
          },
        });
      }
      st.prepareMs += performance.now() - t0;
    },

    drawShadow(_frame, pass, cascade: ShadowCascadeView) {
      if (!active || !cascade.everyFrame) return;
      const m = cascade.viewProj;
      const c = active.centre;
      const r = 2.2;
      const scaleU = Math.hypot(m[0]!, m[4]!, m[8]!);
      const scaleV = Math.hypot(m[1]!, m[5]!, m[9]!);
      if (Math.abs(m[0]! * c.x + m[4]! * c.y + m[8]! * c.z + m[12]!) > 1 + r * scaleU) return;
      if (Math.abs(m[1]! * c.x + m[5]! * c.y + m[9]! * c.z + m[13]!) > 1 + r * scaleV) return;
      const gm = active.gm;
      // The closed shell (the far detail level with its window openings plugged): nothing of the core's sun
      // enters the cabin, whose light is the cockpit's own; exterior receivers see a solid capsule.
      pass.setPipeline(shadow.get());
      pass.setBindGroup(2, gm.shadowGroup);
      pass.setVertexBuffer(0, gm.vertex);
      pass.setIndexBuffer(gm.index, 'uint32');
      for (const range of [gm.model.mesh.ranges.lod2!, gm.model.mesh.ranges.plugs!]) {
        pass.drawIndexed(range.count, 1, range.start);
        st.shadowTriangles += range.count / 3;
      }
    },

    drawGBuffer(_frame, pass) {
      if (!active?.gm.group) return;
      const gm = active.gm;
      pass.setBindGroup(1, gm.group);
      pass.setVertexBuffer(0, gm.vertex);
      pass.setIndexBuffer(gm.index, 'uint32');
      const prepass = (ablation & ABLATE.depthPrepass) === 0;
      if (prepass) {
        pass.setPipeline(interiorDepth.get());
        for (const r of active.runs) pass.drawIndexed(r.count, 1, r.start);
      }
      pass.setVertexBuffer(1, gm.occlusion);
      if ((ablation & ABLATE.shadeDraw) === 0) {
        pass.setPipeline(prepass ? interior.get() : interiorSingle.get());
        for (const r of active.runs) pass.drawIndexed(r.count, 1, r.start);
      }
      if (windowsShut) {
        // (The openings plugged at the inner wall, as depth alone: the G-buffer's clear record there, black and
        // unlit, in front of whatever is outside.)
        const plugs = gm.model.mesh.ranges.plugs!;
        pass.setPipeline(interiorDepth.get());
        pass.drawIndexed(plugs.count, 1, plugs.start);
      }
      const labels = gm.model.mesh.ranges.labels!;
      if (active.lod === 'lod0' && labels.count > 0 && (ablation & (ABLATE.decals | ABLATE.shadeDraw)) === 0) {
        pass.setPipeline(decals.get());
        pass.drawIndexed(labels.count, 1, labels.start);
      }
      if ((ablation & (ABLATE.screens | ABLATE.shadeDraw)) !== 0) return;
      pass.setPipeline(display.get());
      pass.setVertexBuffer(0, gm.display);
      pass.draw(gm.displayCount);
      pass.setPipeline(ballPipe.get());
      pass.setVertexBuffer(0, gm.ball);
      pass.draw(gm.ballCount);
    },

    drawTransparent(_frame, pass) {
      if (!active?.gm.group) return;
      const gm = active.gm;
      pass.setBindGroup(1, gm.group);
      pass.setVertexBuffer(0, gm.glass);
      // Back to front: the farthest pane first.
      const order = gm.panes.map((pn, i) => ({ i, d: v3.dist(toRootPoint(gm, pn.centre), v3.zero()) })).sort((a, b) => b.d - a.d);
      for (const { i } of order) {
        const pn = gm.panes[i]!;
        pass.setPipeline(glassMul.get());
        pass.draw(pn.count, 1, pn.first);
        pass.setPipeline(glassAdd.get());
        pass.draw(pn.count, 1, pn.first);
      }
    },

    drawOverlay(_frame, pass) {
      if (!active?.interiorView || tunnel <= 0.001) return;
      pass.setPipeline(tunnelPipe.get());
      pass.setBindGroup(1, tunnelGroup);
      pass.draw(3);
    },

    /**
     * Frame-exact capture: everything the cabin integrates over frames
     * starts over, so the picture after N frames depends on the scene and N alone. The clock (it runs on the
     * sequence index while time is frozen), the far level's light interval, the smoothed g, the vibration's
     * previous offset; the displays' pacing back to "nothing painted"; the lamps' shadow maps rendered again in
     * whole; the probe built from nothing in the next frame (its bounce coefficients zeroed here).
     */
    resetTemporal() {
      clock = 0;
      farFrames = 0;
      snapSmoothed = true;
      prevVib = v3.zero();
      shakeDt = 1 / 60;
      displays?.resetTemporal();
      // (The shadow maps of the lamps and of the sun are rendered again in the next frame, from the scene as it
      // is: a map kept from the frames before is a history, even where its key says it still fits.)
      lampModel = null;
      sunMapModel = null;
      probe?.restart();
      if (ambientBuf) ctx.device.queue.writeBuffer(ambientBuf, (2 + MAX_CABIN_POLYS) * 16, new Float32Array(9 * 4));
    },

    // Busy while the pipelines are being created, while a cabin that was asked for is being built, written or
    // baked, while the detail maps are on their way (asked for by the first cabin in the scene), while a camera
    // can read the screens and one is not painted yet, while the lamps' shadow maps are being rendered again,
    // and until the probe's inter-reflection has had its frames.
    isIdle: () => {
      if (st.detailMaps === 'loading') return false;
      if (!pipes.settled()) return false;
      // (A set that could not be built is settled and never current: reported, no cabin will be drawn, and
      // none is on its way.)
      if (pipes.current()) for (const cabin of cabins.values()) if (cabin.state === 'building' || cabin.state === 'uploading') return false;
      if (!active) return true;
      const gm = active.gm;
      if (displays?.pending()) return false;
      if (lampModel !== gm || gm.lampStale > 0) return false;
      return !(gm.probeGroup && gm.shGroup) || probe.settled;
    },

    dispose() {
      // (Every buffer and the label atlas of every cabin, written whole or not.)
      for (const cabin of cabins.values()) {
        cabin.upload = null;
        for (const made of cabin.made) made.destroy();
      }
      displays?.dispose();
      sunMap?.dispose();
      lampMaps?.dispose();
      probe?.dispose();
      detail?.n.destroy();
      detail?.m.destroy();
      for (const t of detailRetired) t.destroy();
      if (detailUpload) {
        for (const strip of [detailUpload.n, detailUpload.m]) {
          strip.bitmap.close();
          strip.texture.destroy();
        }
        detailUpload = null;
      }
      tunnelBuffer?.destroy();
      ambientBuf?.destroy();
    },
  };
  return { feature, controls };
}

/** The formats of the label atlas and of the detail arrays (the core's mip pipelines for them are created ahead). */
const LABEL_ATLAS_FORMAT: GPUTextureFormat = 'r8unorm';
const DETAIL_FORMAT: GPUTextureFormat = 'rgba8unorm';

/**
 * A cabin's geometry and its painted label atlas from a worker of its own (cabinWorker.ts): one request, one
 * answer whose arrays and atlas are transferred; the worker is ended with its answer.
 */
function requestCabin(request: CabinRequest, made: Cabin['made']): Promise<{ build: CabinBuild; atlas: ImageBitmap }> {
  return new Promise((resolve, reject) => {
    const worker = startWorker((Worker) => new Worker(new URL('./cabinWorker.ts', import.meta.url), { type: 'module', name: `cockpit-cabin-${request.layoutId}` }));
    made.push({ destroy: () => worker.terminate() });
    worker.onmessage = (ev: MessageEvent<CabinAnswer>): void => {
      worker.terminate();
      if (ev.data.ok) resolve({ build: ev.data.build, atlas: ev.data.atlas });
      else reject(new Error(`the cabin could not be built: ${ev.data.error}`));
    };
    worker.onerror = (ev): void => {
      worker.terminate();
      reject(new Error(`the cabin's worker failed${ev.message ? `: ${ev.message}` : ''}`));
    };
    worker.postMessage(request);
  });
}

/** Camera-relative ROOT position of a part-frame point with this frame's cabin transform. */
function toRootPoint(gm: GpuModel, p: Vec3): Vec3 {
  const d = gm.cabinData;
  return { x: d[0]! * p.x + d[1]! * p.y + d[2]! * p.z + d[3]!, y: d[4]! * p.x + d[5]! * p.y + d[6]! * p.z + d[7]!, z: d[8]! * p.x + d[9]! * p.y + d[10]! * p.z + d[11]! };
}

/** The detail layers of public/assets/cockpit/detail.json: the side of a layer and each layer's name and tile. */
interface DetailManifest {
  size: number;
  layers: { name: string; tile: number }[];
}

/** A decoded strip of square layers and the array texture it is being written into. */
interface DetailStrip {
  bitmap: ImageBitmap;
  texture: GPUTexture;
}

/** The two strips on their way to the GPU; `next` counts the layer copies made (first the normals', then the materials'). */
interface DetailUpload {
  n: DetailStrip;
  m: DetailStrip;
  next: number;
}

/** Layer copies written in one frame (a layer is 512 x 512 texels). */
const DETAIL_COPIES_PER_FRAME = 1;

const fetchCockpitFile = async (ctx: RenderContext, file: string): Promise<Response> => {
  const url = `${ctx.assetsUrl}/cockpit/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cockpit: ${url}: HTTP ${res.status}`);
  return res;
};

/** The manifest of the detail layers (the feature's start reads it: the materials are packed with its layers). */
async function loadDetailManifest(ctx: RenderContext): Promise<DetailManifest> {
  return (await (await fetchCockpitFile(ctx, 'detail.json')).json()) as DetailManifest;
}

/**
 * The arrays the cabin binds before its detail maps are in: one texel a layer. They are never sampled for a
 * picture: until the maps are in the shader's detail layers are switched off (ABLATE.detailTextures).
 */
function neutralDetail(ctx: RenderContext, manifest: DetailManifest): DetailTextures {
  const make = (label: string): GPUTexture => ctx.device.createTexture({ label, format: DETAIL_FORMAT, size: [1, 1, manifest.layers.length], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const layers: DetailTextures['layers'] = {};
  manifest.layers.forEach((l, index) => (layers[l.name] = { index, tile: l.tile }));
  return { n: make('cockpit.detail-n.neutral'), m: make('cockpit.detail-m.neutral'), layers };
}

/** The two detail strips (two vertical strips of square layers), decoded, each with its empty array texture. */
async function fetchDetailMaps(ctx: RenderContext, manifest: DetailManifest): Promise<DetailUpload> {
  const core = coreOf(ctx);
  const S = manifest.size;
  const load = async (file: string): Promise<DetailStrip> => {
    const bitmap = await createImageBitmap(await (await fetchCockpitFile(ctx, file)).blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    if (bitmap.width !== S || bitmap.height !== S * manifest.layers.length) throw new Error(`cockpit: ${file} is ${bitmap.width} x ${bitmap.height}, expected ${S} x ${S * manifest.layers.length}`);
    const texture = core.createTextureChecked({
      label: `cockpit.${file}`,
      format: DETAIL_FORMAT,
      size: [S, S, manifest.layers.length],
      mipLevelCount: mipCount(S, S),
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    return { bitmap, texture };
  };
  const [n, m] = await Promise.all([load('detail-n.png'), load('detail-m.png')]);
  return { n, m, next: 0 };
}

/** Pack an occlusion record as the shader's occUnpack reads it (four vec4). */
function packOcclusion(o: VertexOcclusion): Float32Array {
  const w = (i: number): number => o.windows[i] ?? 0;
  const d = (i: number): number => o.displays[i] ?? 0;
  const f = (i: number): number => o.floods[i] ?? 0;
  return new Float32Array([o.ao, o.flood, w(0), w(1), w(2), w(3), w(4), w(5), w(6), w(7), d(0), d(1), d(2), d(3), 0, 0, f(0), f(1), f(2), f(3), f(4), f(5), f(6), f(7)]);
}

/**
 * A cabin's geometry onto the GPU, A STEP A FRAME (the feature calls `next()` once a frame; each `yield` ends
 * a step) UNDER THE STEP'S BUDGET (upload.ts: no step hands the GPU process more than
 * UPLOAD_STEP_BYTES): the vertex and index buffers (16 and 5 MB for the Kestrel) in slices; the occlusion bake,
 * its BVHs in slices and a detail level's dispatch a step; the small buffers; the label atlas, painted in the
 * cabin's worker, copied in bands of ATLAS_BAND_ROWS rows, then its mip chain; the groups. What comes out is
 * what one call made when the feature built every cabin at its start: the same buffers holding the same bytes,
 * written from the same arrays in the same order, and the same atlas. `extra` is what the worker computed beside
 * the interior (cabinBuild.ts), `painted` its atlas (closed after the last band); `made` collects what was
 * created, for a feature disposed before the last step; `acct` is told what each step did. Exported for the
 * unit test's counts (tests/unit/cockpit/upload.test.ts).
 */
export function* uploadModel(ctx: RenderContext, model: CockpitModel, extra: Pick<CabinBuild, 'bvhLod1' | 'bvhLod2' | 'chunks'>, painted: ImageBitmap, detail: DetailTextures, sunMap: CabinSunMap, lampMaps: CabinLampMaps, bake: OcclusionBake, made: { destroy(): void }[], acct: UploadAccount): Generator<void, GpuModel> {
  const device = ctx.device;
  const core = coreOf(ctx);
  const id = model.layoutId;
  const mesh = model.mesh;
  /** A buffer holding `data` from its start, written under the step's budget (writeSliced). */
  const buffer = function* (label: string, data: ArrayBufferView<ArrayBuffer>, usage: GPUBufferUsageFlags): Generator<void, GPUBuffer> {
    const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage: usage | GPUBufferUsage.COPY_DST });
    made.push(b);
    yield* writeSliced(device.queue, b, data, acct, label);
    return b;
  };
  // STORAGE: the occlusion bake reads the vertices.
  const vertex = yield* buffer(`cockpit.${id}.vertices`, new Uint8Array(mesh.vertices), GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE);
  const index = yield* buffer(`cockpit.${id}.indices`, mesh.indices as Uint32Array<ArrayBuffer>, GPUBufferUsage.INDEX);
  const occlusion = yield* bakeOcclusion(device, bake, model, vertex, { lod0: model.bvh, lod1: extra.bvhLod1, lod2: extra.bvhLod2 }, acct, made);

  // Display screens: two triangles each, uv (0,0) top-left.
  const dv = displayVertices(model);
  const display = yield* buffer(`cockpit.${id}.displays`, dv, GPUBufferUsage.VERTEX);

  // Attitude ball: the front hemisphere, uv = orthographic projection onto the instrument face.
  const bv: number[] = [];
  const nb = model.navball;
  const R = nb.radius;
  const rings = 24;
  const segs = 48;
  const ballPoint = (i: number, j: number): number[] => {
    const theta = (i / rings) * (Math.PI / 2);
    const phi = (j / segs) * 2 * Math.PI;
    const lx = Math.sin(theta) * Math.cos(phi);
    const ly = Math.sin(theta) * Math.sin(phi);
    const lz = Math.cos(theta);
    const f = nb.frame;
    const n = v3.add(v3.add(v3.scale(f.x, lx), v3.scale(f.y, ly)), v3.scale(f.n, lz));
    const p = v3.addScaled(f.o, n, R);
    return [p.x, p.y, p.z, n.x, n.y, n.z, 0.5 + 0.5 * BALL_RADIUS_FRACTION * lx, 0.5 - 0.5 * BALL_RADIUS_FRACTION * ly];
  };
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segs; j++) {
      const a = ballPoint(i, j);
      const b = ballPoint(i + 1, j);
      const c = ballPoint(i + 1, j + 1);
      const d = ballPoint(i, j + 1);
      bv.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  }
  const ball = yield* buffer(`cockpit.${id}.ball`, new Float32Array(bv), GPUBufferUsage.VERTEX);
  acct.did('the displays and the attitude ball');
  yield;
  // (Rays against the full detail level's BVH on the main thread: a step of its own.)
  const sources = occlusionSources(model);
  const ballOcc = packOcclusion(occlusionAt(model, model.bvh, sources, v3.addScaled(nb.frame.o, nb.frame.n, R + 0.003), nb.frame.n, 0));
  acct.did("the attitude ball's occlusion");
  yield;

  // Glass: every window pane, the display cover glasses and the attitude indicator's cover glass.
  const gv: number[] = [];
  const panes: { first: number; count: number; centre: Vec3 }[] = [];
  // Last vertex attribute: (pane index, reflectance relative to bare glass): 1 for the windows and the
  // attitude indicator, the coated cover glass's for the displays.
  const fan = (out: number[], centre: Vec3, outline: Vec3[], n: Vec3, ux: Vec3, uy: Vec3, index: number, reflectance: number): void => {
    const uvOf = (p: Vec3): [number, number] => [v3.dot(v3.sub(p, centre), ux), v3.dot(v3.sub(p, centre), uy)];
    for (let i = 0; i < outline.length; i++) {
      for (const p of [centre, outline[i]!, outline[(i + 1) % outline.length]!]) {
        const [u, w] = uvOf(p);
        out.push(p.x, p.y, p.z, n.x, n.y, n.z, u, w, index, reflectance);
      }
    }
  };
  const pushPane = (centre: Vec3, outline: Vec3[], n: Vec3, ux: Vec3, uy: Vec3, reflectance = 1): void => {
    const firstV = gv.length / PANE_FLOATS;
    fan(gv, centre, outline, n, ux, uy, panes.length, reflectance);
    panes.push({ first: firstV, count: gv.length / PANE_FLOATS - firstV, centre });
  };
  // The window openings for the cabin probe: each window's cabin-side pane, tagged with the window's index.
  const pw: number[] = [];
  model.windows.forEach((w, wi) => {
    w.panes.forEach((pane, k) => {
      const centre = pane.outline.reduce((s, p) => v3.add(s, v3.scale(p, 1 / pane.outline.length)), v3.zero());
      pushPane(centre, pane.outline, pane.frame.n, pane.frame.x, pane.frame.y);
      if (k === w.panes.length - 1) fan(pw, centre, pane.outline, pane.frame.n, pane.frame.x, pane.frame.y, wi, 1);
    });
  });
  const probeWindows = yield* buffer(`cockpit.${id}.probeWindows`, new Float32Array(pw), GPUBufferUsage.VERTEX);
  for (const d of model.displays) {
    const f = d.frame;
    const c = v3.addScaled(f.o, f.n, 0.0025);
    const hw = d.width / 2 + 0.002;
    const hh = d.height / 2 + 0.002;
    const pts = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([a, b]) => v3.add(c, v3.add(v3.scale(f.x, a!), v3.scale(f.y, b!))));
    pushPane(c, pts, f.n, f.x, f.y, model.layout.windows.coverGlass.reflectance);
  }
  {
    const f = nb.frame;
    // A domed cover glass (a cap of a sphere over the window): its image of the cabin slides and stretches
    // as the eye moves, which a flat pane's does not.
    const c = v3.addScaled(f.o, f.n, R + 0.004);
    const rim = R * 1.12;
    const Rc = rim * 3.2;
    const zRim = Math.sqrt(Rc * Rc - rim * rim);
    const rings = 5;
    const segs = 36;
    const vert = (k: number, i: number): number[] => {
      const r = (rim * k) / rings;
      const a = (i / segs) * 2 * Math.PI;
      const z = Math.sqrt(Rc * Rc - r * r);
      const radial = v3.add(v3.scale(f.x, Math.cos(a)), v3.scale(f.y, Math.sin(a)));
      const p = v3.add(c, v3.add(v3.scale(radial, r), v3.scale(f.n, z - zRim)));
      const n = v3.normalize(v3.add(v3.scale(radial, r), v3.scale(f.n, z)));
      return [p.x, p.y, p.z, n.x, n.y, n.z, Math.cos(a) * r, Math.sin(a) * r, panes.length, 0.95];
    };
    const firstV = gv.length / PANE_FLOATS;
    for (let k = 0; k < rings; k++) {
      for (let i = 0; i < segs; i++) {
        gv.push(...vert(k, i), ...vert(k + 1, i), ...vert(k + 1, i + 1));
        if (k > 0) gv.push(...vert(k, i), ...vert(k + 1, i + 1), ...vert(k, i + 1));
      }
    }
    panes.push({ first: firstV, count: gv.length / PANE_FLOATS - firstV, centre: c });
  }
  const glass = yield* buffer(`cockpit.${id}.glass`, new Float32Array(gv), GPUBufferUsage.VERTEX);

  // Materials (MATERIAL_FLOATS each; Material in CABIN_CHUNK).
  const mats = new Float32Array(MAX_MATERIALS * MATERIAL_FLOATS);
  model.materialNames.forEach((name, i) => {
    const m = model.layout.materials[name]!;
    const kind = m.detail && m.detail !== 'none' ? DETAIL_KINDS[m.detail] : null;
    const layer = kind ? detail.layers[kind.layer] : undefined;
    if (kind && !layer) throw new Error(`cockpit ${id}: material "${name}": no detail layer "${kind.layer}" in public/assets/cockpit/detail.json`);
    const wear = m.wear ?? { amount: 0, albedo: m.albedo, metallic: m.metallic ?? 0 };
    mats.set(
      [
        m.albedo[0], m.albedo[1], m.albedo[2], m.roughness,
        m.metallic ?? 0, m.shading === 'cloth' ? 1 : 0, m.anisotropy ?? 0, m.clearcoat ?? 0,
        kind?.pattern ?? 0, m.detailStrength ?? 1, m.translucency ?? 0, layer ? layer.index + 1 : 0,
        layer?.tile ?? 1, wear.amount, m.grime ?? 0, m.variation ?? 0,
        wear.albedo[0], wear.albedo[1], wear.albedo[2], wear.metallic,
      ],
      i * MATERIAL_FLOATS,
    );
  });
  const materials = yield* buffer(`cockpit.${id}.materials`, mats, GPUBufferUsage.UNIFORM);
  acct.did('the glass, the probe windows and the materials');
  yield;

  // Label atlas: painted in the cabin's worker (cabinWorker.ts), single channel, mip-mapped. Copied in bands
  // of rows, a band a step (four bytes a texel of the painted canvas: a band of ATLAS_BAND_ROWS is the step's
  // budget), the painted image kept until the last band; the mip chain after it.
  if (painted.width !== ATLAS_WIDTH || painted.height !== ATLAS_HEIGHT) throw new Error(`cockpit ${id}: the painted label atlas is ${painted.width} x ${painted.height}, not ${ATLAS_WIDTH} x ${ATLAS_HEIGHT}`);
  const atlas = core.createTextureChecked({
    label: `cockpit.${id}.labels`,
    format: LABEL_ATLAS_FORMAT,
    size: [ATLAS_WIDTH, ATLAS_HEIGHT],
    mipLevelCount: mipCount(ATLAS_WIDTH, ATLAS_HEIGHT),
    // COPY_SRC: a check can read its first level back.
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  made.push(atlas);
  for (const band of atlasBands(ATLAS_HEIGHT)) {
    const bytes = ATLAS_WIDTH * band.rows * PAINTED_TEXEL_BYTES;
    if (acct.bytes > 0 && acct.room() < bytes) yield;
    device.queue.copyExternalImageToTexture({ source: painted, origin: [0, band.y] }, { texture: atlas, origin: [0, band.y] }, [ATLAS_WIDTH, band.rows]);
    acct.did(`label atlas rows ${band.y}-${band.y + band.rows - 1}`);
    acct.bytes += bytes;
    acct.rows += band.rows;
  }
  yield;
  painted.close();
  core.mips.generate(atlas);
  acct.did('label atlas mips');
  yield;

  const cabin = device.createBuffer({ label: `cockpit.${id}.cabin`, size: CABIN_UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const controlCount = Math.max(1, model.controls.length);
  const controls = device.createBuffer({ label: `cockpit.${id}.controls`, size: controlCount * CONTROL_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  made.push(cabin, controls);
  const shadowGroup = device.createBindGroup({
    label: `cockpit.${id}.shadow`,
    layout: shadowLayoutOf.get(ctx) ?? shadowLayoutFor(ctx),
    entries: [
      { binding: 0, resource: { buffer: cabin, offset: 0, size: (CABIN.probe + 1) * 16 } },
      { binding: 1, resource: { buffer: controls } },
    ],
  });

  // The windows' apertures for the sun (WindowMeta.aperture): four vec4 per window.
  const apertures = new Float32Array(16 * MAX_WINDOWS);
  model.windows.forEach((w, i) => {
    const a = w.aperture;
    apertures.set([a.centre.x, a.centre.y, a.centre.z, a.hw, a.inward.x, a.inward.y, a.inward.z, a.hh, a.t.x, a.t.y, a.t.z, a.rc, a.g.x, a.g.y, a.g.z, a.innerDepth], i * 16);
  });
  const b = mesh.bounds;
  const sunCentre = v3.scale(v3.add(b.min, b.max), 0.5);
  // The probe sits in the open middle of the cabin: between the crew's heads and the console.
  const seats = seatFrames(model.mould);
  const probeCentre = seats.reduce((s, x) => v3.add(s, v3.scale(v3.addScaled(x.eye, x.L, 0.28), 1 / seats.length)), v3.zero());
  // Its parallax proxy: the inner cone (radius = a - b y) between the floor and the tunnel joint.
  const mo = mouldOf(model.mould);
  const yTop = mo.tunnelJoinY - 1e-3;
  const slope = (mo.innerRadius(mo.floorY) - mo.innerRadius(yTop)) / (yTop - mo.floorY);
  const proxy: [number, number, number, number] = [mo.innerRadius(mo.floorY) + slope * mo.floorY, slope, mo.floorY, mo.tunnelJoinY];
  // The flood lights' shadow-map matrices: static in the part frame, written into the cabin uniform once.
  const cabinData = new Float32Array(CABIN_UNIFORM_FLOATS);
  const lampMatrices = model.floods.map((f) => lampMatrix(f));
  lampMatrices.forEach((m, i) => cabinData.set(m, (CABIN.lamps + 4 * i) * 4));
  // Each lamp's pool: the first surface along its lens normal, that surface's normal toward the lamp and what
  // it reflects (the source of the lamp's first bounce: shaders.ts cabinVertexLight). Static in the part frame.
  model.floods.forEach((f, i) => {
    const eye = v3.scale(v3.add(f.p0, f.p1), 0.5);
    const n = v3.normalize(f.n);
    const hit = castCabinRay(model, v3.addScaled(eye, n, LAMP_NEAR), n);
    const q = v3.addScaled(eye, n, hit ? hit.t + LAMP_NEAR : 1.5);
    let qn = hit ? hit.n : v3.neg(n);
    if (v3.dot(qn, n) > 0) qn = v3.neg(qn);
    const rho = Math.max(0.1, Math.min(0.8, hit ? hit.albedo : 0.4));
    cabinData.set([q.x, q.y, q.z, rho, qn.x, qn.y, qn.z, 0], (CABIN.pools + 2 * i) * 4);
  });
  acct.did('the uniforms, the groups and the lamps (ready)');
  return {
    model,
    vertex,
    index,
    occlusion,
    display,
    displayCount: dv.length / 9,
    ball,
    ballCount: bv.length / 8,
    glass,
    panes,
    probeWindows,
    probeWindowCount: pw.length / PANE_FLOATS,
    probeGroup: null,
    shGroup: null,
    probeCentre,
    proxy,
    cabin,
    controls,
    materials,
    atlas,
    group: null,
    groupVersion: -1,
    ambientGroup: null,
    ambientVersion: -1,
    shadowGroup,
    sunGroup: sunMap.group(controls),
    lampGroup: lampMaps.group(controls),
    lampMatrices,
    lampStale: 0,
    lampCursor: 0,
    sunKey: '',
    sunStale: true,
    sunCentre,
    sunRadius: boundingRadius(mesh.vertices, mesh.vertexCount, sunCentre) + model.layout.transport.sunMapMargin,
    ballOcc,
    apertures,
    cabinData,
    controlData: new Float32Array(controlCount * CONTROL_FLOATS),
    prevControls: null,
    memory: { lastStageUt: null },
    chunks: extra.chunks,
  };
}

/** The shadow group layout must be the one the shadow pipeline was built with: shared per context. */
const shadowLayoutOf = new WeakMap<RenderContext, GPUBindGroupLayout>();
function shadowLayoutFor(ctx: RenderContext): GPUBindGroupLayout {
  const l = ctx.device.createBindGroupLayout({
    label: 'cockpit.shadow',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  shadowLayoutOf.set(ctx, l);
  return l;
}

/** Control kinds whose parts are large enough to throw a shadow worth re-rendering the lamps' maps for. */
const SHADOW_CONTROLS: readonly string[] = ['toggle', 'guard', 'rotary', 'rhc', 'thc', 'throttle'];

/** Upload the controls' poses and lights; returns whether a shadow-casting control moved since the last frame. */
function writeControls(ctx: RenderContext, gm: GpuModel, states: ControlState[]): boolean {
  const d = gm.controlData;
  const u = new Uint32Array(d.buffer);
  const prev = gm.prevControls ?? states;
  let moved = false;
  gm.model.controls.forEach((c, i) => {
    const s = states[i]!;
    const p = prev[i]!;
    if (SHADOW_CONTROLS.includes(c.kind) && (s.rot.x !== p.rot.x || s.rot.y !== p.rot.y || s.rot.z !== p.rot.z || s.rot.w !== p.rot.w || s.offset.x !== p.offset.x || s.offset.y !== p.offset.y || s.offset.z !== p.offset.z)) moved = true;
    const o = i * CONTROL_FLOATS;
    d.set([c.pivot.x, c.pivot.y, c.pivot.z, 0, s.rot.x, s.rot.y, s.rot.z, s.rot.w, s.offset.x, s.offset.y, s.offset.z, 0], o);
    u[o + 11] = s.mask >>> 0;
    // (prevOffset.w: 1 = an instrument's light - a lamp's cap, a readout's segments - dimmed to the panel's light;
    // 0 = a light source of the cabin, the floods.)
    d.set([p.rot.x, p.rot.y, p.rot.z, p.rot.w, p.offset.x, p.offset.y, p.offset.z, c.kind === 'lamp' || c.kind === 'digit' ? 1 : 0, s.emit[0], s.emit[1], s.emit[2], s.lit], o + 12);
  });
  gm.prevControls = states;
  if (gm.model.controls.length > 0) ctx.device.queue.writeBuffer(gm.controls, 0, d);
  return moved;
}

interface CabinFrameInput {
  origin: Vec3;
  q: Quat;
  prevOrigin: Vec3;
  prevQ: Quat;
  sources: CabinPoly[];
  sunDirRoot: Vec3;
  sunPart: Vec3;
  sunAngularRadius: number;
  sunIllum: number;
  sunColor: [number, number, number];
  /** The cabin sun map's transform this frame (null: the sun does not reach the cabin). */
  sun: SunMapLayout | null;
  sunMapSize: number;
  /** Size of one tile of the sun map in atlas uv. */
  sunTileUv: number;
  bodyIndex: number;
  rBody: number;
  mu: number;
  sunFlux: number;
  lampFlux: number;
  plasma: number;
  time: number;
  camPart: Vec3;
  inside: boolean;
  debugView: number;
  /** The cabin's gain (cabin exposure / frame exposure). */
  cabinGain: number;
  /** The window panes' layers (GLASS bits). */
  glassLayers: number;
  /** CockpitFeature.setAblation's mask (its low eight bits reach the shader). */
  ablation: number;
  /** Per window: covered by another part of the vessel (lets nothing in). */
  covered: readonly boolean[];
}

function writeCabin(gm: GpuModel, f: CabinFrameInput): void {
  const d = gm.cabinData;
  const u = new Uint32Array(d.buffer);
  const L = gm.model.layout;
  const at = (slot: number, values: ArrayLike<number>): void => d.set(values, slot * 4);
  const rows = (q: Quat, o: Vec3, slot: number): void => {
    const r = mat3.fromQuat(q);
    at(slot, [r[0], r[1], r[2], o.x, r[3], r[4], r[5], o.y, r[6], r[7], r[8], o.z]);
  };
  rows(f.q, f.origin, CABIN.m);
  rows(f.prevQ, f.prevOrigin, CABIN.q);
  at(CABIN.sun, [f.sunDirRoot.x, f.sunDirRoot.y, f.sunDirRoot.z, f.sunIllum]);
  at(CABIN.sunColor, [f.sunColor[0], f.sunColor[1], f.sunColor[2], f.bodyIndex]);
  at(CABIN.atmo, [f.rBody, f.mu, L.lighting.fdaiLighting, f.sunAngularRadius]);
  const rho = L.lighting.cabinAlbedo;
  at(CABIN.bounce, [rho / (L.lighting.cabinArea * (1 - rho)), rho * f.sunFlux, f.lampFlux, rho]);
  const lc = L.lighting.legendColor;
  at(CABIN.legend, [lc[0] * L.lighting.legendLuminance, lc[1] * L.lighting.legendLuminance, lc[2] * L.lighting.legendLuminance, f.time]);
  const pl = L.lighting.plasmaLuminance * Math.max(0, f.plasma) ** 1.5;
  // The shock layer's glow wanders between the layout's lavender-pink and a salmon (the air's nitrogen and
  // oxygen lines against the ablator's sodium and carbon).
  const salmon = 0.35 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 1.7 * f.time));
  const pc = [L.lighting.plasmaColor[0] * (1 - salmon) + 1.0 * salmon, L.lighting.plasmaColor[1] * (1 - salmon) + 0.5 * salmon, L.lighting.plasmaColor[2] * (1 - salmon) + 0.4 * salmon];
  at(CABIN.plasma, [pc[0]! * pl, pc[1]! * pl, pc[2]! * pl, f.plasma]);
  at(CABIN.display, [L.lighting.displayLuminance, L.lighting.displayMinBrightness, L.lighting.displayFullAmbient, L.displays.pixelStructure[0]]);
  const windows = gm.model.windows.length;
  const polys = Math.min(MAX_CABIN_POLYS, f.sources.length);
  u.set([polys, windows, gm.model.displays.length, f.inside ? 1 : 0], CABIN.counts * 4);
  d.fill(0, CABIN.sunTiles * 4, (CABIN.sunTiles + 3 * MAX_WINDOWS) * 4);
  if (f.sun) {
    at(CABIN.sunL, f.sun.l);
    at(CABIN.sunMap, [f.sunTileUv, f.sun.range, f.sunMapSize, 1]);
    for (const t of f.sun.tiles) at(CABIN.sunTiles + 3 * t.window, sunTileUniform(t, f.sunTileUv));
  } else at(CABIN.sunMap, [1, 1, f.sunMapSize, 0]);
  at(CABIN.probe, [gm.probeCentre.x, gm.probeCentre.y, gm.probeCentre.z, 1 / PROBE_SCALE]);
  at(CABIN.proxy, gm.proxy);
  at(CABIN.sunPart, [f.sunPart.x, f.sunPart.y, f.sunPart.z, 2 * Math.tan(f.sunAngularRadius)]);
  const T = glassTransmittance(gm.model);
  const n = L.windows.panes.length;
  const per = T.map((x) => x ** (1 / n));
  at(CABIN.misc, [(T[0] + T[1] + T[2]) / 3, L.windows.dust, L.windows.scratches, L.windows.ior]);
  at(CABIN.tint, [per[0]!, per[1]!, per[2]!, f.ablation & 255]);
  at(CABIN.view, [f.camPart.x, f.camPart.y, f.camPart.z, f.inside ? 1 : 0]);
  at(CABIN.glare, [L.windows.coverGlass.reflectance, L.windows.coverGlass.roughness, L.displays.pixelStructure[1], f.debugView]);
  at(CABIN.ballOcc, gm.ballOcc);
  at(CABIN.glassSun, [T[0], T[1], T[2], n]);
  at(CABIN.expo, [f.cabinGain, f.glassLayers, L.windows.coating, 0]);
  at(CABIN.apertures, gm.apertures);
  // A covered window's aperture is shut (half height 0: the shaders skip it).
  f.covered.forEach((c, i) => {
    if (c) d[CABIN.apertures * 4 + 16 * i + 7] = 0;
  });
  const r = mat3.fromQuat(f.q);
  const toRoot = (p: Vec3): Vec3 => ({ x: r[0] * p.x + r[1] * p.y + r[2] * p.z + f.origin.x, y: r[3] * p.x + r[4] * p.y + r[5] * p.z + f.origin.y, z: r[6] * p.x + r[7] * p.y + r[8] * p.z + f.origin.z });
  const dirRoot = (p: Vec3): Vec3 => ({ x: r[0] * p.x + r[1] * p.y + r[2] * p.z, y: r[3] * p.x + r[4] * p.y + r[5] * p.z, z: r[6] * p.x + r[7] * p.y + r[8] * p.z });
  for (let k = 0; k < polys; k++) {
    const P = f.sources[k]!;
    const o = CABIN_HEADER_FLOATS + k * CABIN_POLY_FLOATS;
    const c = P.corners.map(toRoot);
    // A window's share of the entry plasma: the shock layer streams and flickers (a few to some fifteen
    // hertz), each window sees its own part of it.
    const t = f.time;
    // A window's well: its depth (outer mould line to the bezel's inner edge) over the opening's mean width.
    const ap = P.kind === 0 ? gm.model.windows[P.index]?.aperture : undefined;
    const wellRatio = ap ? ap.innerDepth / Math.sqrt(4 * ap.hw * ap.hh) : 0;
    const share = P.kind === 0 ? 0.62 + 0.14 * Math.sin(2 * Math.PI * 4.1 * t + 0.6 * k) + 0.14 * Math.sin(2 * Math.PI * 7.3 * t + 1.7 * k) + 0.1 * Math.sin(2 * Math.PI * 11.9 * t + 2.9 * k) : 0;
    d.set([c[0]!.x, c[0]!.y, c[0]!.z, P.kind, c[1]!.x, c[1]!.y, c[1]!.z, P.index, c[2]!.x, c[2]!.y, c[2]!.z, share, c[3]!.x, c[3]!.y, c[3]!.z, wellRatio], o);
    const nn = dirRoot(P.normal);
    d.set([P.radiance[0], P.radiance[1], P.radiance[2], P.area, nn.x, nn.y, nn.z, P.on ? 1 : 0], o + 16);
  }
}
