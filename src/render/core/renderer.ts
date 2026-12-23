/**
 * createRenderer: the frame graph of ARCHITECTURE section 10.0 and the implementations of the Renderer,
 * RenderContext, FrameContext, SharedResources, ShaderLibrary and PerfRecorder contracts.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import {
  NEAR_PLANE,
  RENDER_FORMATS,
  type BodyPose,
  type CameraState,
  type FrameContext,
  type LocalLight,
  type LodObserver,
  type PerfSnapshot,
  type QualityProfile,
  type QualitySettings,
  type RenderContext,
  type RenderFeature,
  type Renderer,
  type VesselPose,
} from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { ExactFrame } from '@/core/contracts/testApi';
import { observeFrame, rebaseHeldAt, rebaseSnapshot } from '@/core/access/frameAccess';
import type { GpuHandle } from '@/core/gpu/device';
import { FrameEpochTracker, rebasePoint } from '@/core/math/frame';
import { HASH_WGSL, mat4, v3, type Mat4 } from '@/core/math';
import { registerCore, type CoreApi, type FullscreenPipelineDesc, type ManagedTarget, type TemporalFeature } from './coreApi';
import { frameBodyIds } from './frame/bodies';
import { chooseLights, LIGHT_GRID_FLOATS, packLightGrid } from './frame/lightGrid';
import { RestTracker } from './frame/rest';
import { atmosphereTransmittanceAlong, buildBodyPoses, buildProjection, buildVesselPoses, cameraBasis, frameShine, frustumTangents, jitterSequenceLength, lensShiftOf, nearestBody, sunAt, sunVisibilityAt, taaJitter } from './frame/math';
import { FRAME_UNIFORM_FLOATS, packFrameUniforms, type CloudShadowParams } from './frame/uniforms';
import { AmbientOcclusion, type ContactShader, type ContactShadowParams } from './lighting/ao';
import { DeferredLighting, LIGHTING_FORM_DEFAULT, RINGS_WGSL, SUN_LIT_FORMAT, type LightingForm } from './lighting/deferred';
import { createMeshSystem, SHADOW_PASS_WGSL } from './mesh/meshSystem';
import { TextureManager } from './mesh/textures';
import { Perf, type GpuFrameRecord } from './perf';
import { ExposureMeter, type DrawnRegion, type MeterReadback } from './post/exposureMeter';
import { FarExposure } from './post/farExposure';
import { CUT_ADAPT_SECONDS, CUT_ADAPT_TAU, EV_DARK_FLOOR, exposureFromEv100, exposureHintOf, followExposureHint, incidentBoundAsked, interiorFarGain, sunThroughAir, type EmissiveHint, type LitHint, type MeterInput } from './post/exposure';
import { FrameIntervals } from './post/frameIntervals';
import { DEFAULT_GOVERNOR, governorRetarget, governorRuleOf, governorStep, initialGovernorState, type GovernorConfig, type GovernorState } from './post/governor';
import { PostProcess } from './post/postProcess';
import { atFloor, CORE_QUALITY, governorBudgetMs, legacyQualityView, QualityState, resolutionLimits, type GovernorReport, type ResolutionProfile } from './quality';
import { DEFAULT_LOOK, displayLinear, srgbEncode, Tonemap, type Look } from './post/tonemap';
import { createSharedResources, type CoreSharedResources } from './resources';
import { createSceneBindings } from './sceneBindings';
import { BLUE_NOISE_SIZE, FRAME_WGSL, FULLSCREEN_WGSL, GBUFFER_WGSL, NOISE_WGSL } from './shaders/chunksFrame';
import { ATMOSPHERE_COMMON_WGSL, BRDF_REGOLITH_WGSL, BRDF_TERRAIN_WGSL, BRDF_WATER_WGSL, BRDF_WGSL, CLOUD_SHADOW_WGSL, LOAD_LINEAR_WGSL, ECLIPSE_WGSL, FAR_ATMOSPHERE_WGSL, LOCAL_LIGHTS_WGSL, SHADOWS_WGSL, TRANSPARENCY_WGSL, UPSAMPLE_WGSL } from './shaders/chunksLighting';
import { createShaderLibrary, type CoreShaderLibrary, type Tracked } from './shaders/library';
import { SPOT_SHADOW_MAX, SpotShadowChooser, SpotShadows } from './shadows/spotShadows';
import { ShadowSystem } from './shadows/shadowSystem';
import { createTextureChecked, f16ToF32, generateBlueNoise, MipGenerator, readTexturePixels } from './util/gpu';

export interface RendererOptions {
  /**
   * A pinned internal resolution scale (the labs' and the app's `scale=`): it wins over the pixel cap and
   * the floor of a quality profile. Everything else of the quality is `Renderer.setQuality`.
   */
  quality?: Partial<Pick<QualitySettings, 'renderScaleMin' | 'renderScaleMax'>>;
  tilesUrl?: string;
  skyUrl?: string;
  assetsUrl?: string;
  /** Error sink (shader compile errors, allocation failures). Default: window.__test.errors + console.error. */
  onError?: (message: string) => void;
  /**
   * Perf attribution mode: every feature hook inside a core-owned pass (shadow, gbuffer, water, background,
   * transparent, overlay) runs in its own pass with loadOp 'load', so PerfSnapshot.features is exact.
   */
  perfFeatures?: boolean;
  governor?: Partial<GovernorConfig>;
  /**
   * Create pipelines ahead on the browser's worker threads (`shaders.warm`, `CoreRenderer.warm`).
   * False: every pipeline is compiled synchronously where it is first needed, as before the
   * request app-integration-11 (for comparison, and to rule the asynchronous compiles out when a driver
   * misbehaves). Default: true, unless the page's address carries `warm=0`.
   */
  pipelineWarm?: boolean;
  /**
   * TEST ONLY (`&norebase=core`): do NOT read the previous
   * frame's snapshot and camera in the new frame when the origin of ROOT positions is replaced.
   * The origin test shows with it that it sees a missing rebase. Default false; nothing else sets it.
   */
  debugNoFrameRebase?: boolean;
  /**
   * The shader of the contact shadow (lighting/ao.ts): 'near' (the
   * default: the rules for the near field) or 'first' (the first rule alone, the pass as it was: for A/B).
   * Also by the page's address, `contact=first`, and by the env of the page's server, VITE_CORE_CONTACT=first
   * (a test run that exercises a whole suite with it).
   */
  contactShader?: ContactShader;
  /**
   * The one switch of the display curve and the meter's bounds.
   * 11 (the default since the lead's choice in round picture-stability 7, DEFAULT_LOOK: the family's member
   * 10b, post/tonemap.ts FAMILY_10B; look 4, the default before it, on a measurement page only, `corelook=4&coredebug=1`) =
   * look 3 under a knee at 0.7 pre-exposed and above it the brightest channel's shoulder and the saturation's schedule
   * along OKLab's hue (look 4: the hue-true shoulder, HUE_SHOULDER), with the meter's bounds on
   * small bright subjects and under a low sun (post/exposure.ts); 3 = the camera curve above mid-grey with a long
   * shoulder per channel above sunlit white (the default from 2026-12-01 to 2026-12-15), on a measurement page only
   * (`corelook=3&coredebug=1`); 2 = the camera curve without a long shoulder; 1 = curve and meter as they were
   * before 2026-11-24. Also by the page's address, `corelook=2|1` (`look` is taken by two labs' cameras; any other
   * value is the default), and by the env of the page's server, VITE_CORE_LOOK (a run that exercises a whole suite
   * with it).
   */
  look?: Look;
  /**
   * The meter's bound by the incident light, DEFAULT TRUE since 2026-12-02 (lead decision): by day the
   * exposure is never darker than the incident-light exposure for the sun at the camera (post/exposure.ts,
   * INCIDENT_MARGIN_EV, INCIDENT_BOUND_DEFAULT). `false` turns it off: the meter as it was
   * until then, kept for one round. So do `coreincident=0` in the page's address and VITE_CORE_INCIDENT=0
   * in the env of the page's server.
   */
  incidentBound?: boolean;
  /**
   * TWO EXPOSURES IN AN INTERIOR VIEW (round picture-stability 9; off by default until the lead turns it
   * on in the game): the frame is exposed for the outside - the exterior meter over the samples that are not the cabin's
   * (G-buffer MATERIAL_ID.interior) - and the cabin for itself, by the interior rules over its own samples
   * (`FrameContext.cabinExposure`). Exterior and map views do not change. Also by the page's address, `coretwo=1|0`, by
   * the env of the page's server, VITE_CORE_TWO, and on a measurement page by the stage `meterTwoExposures`.
   */
  twoExposures?: boolean;
  /**
   * How the deferred lighting's fragment shader is written (lighting/deferred.ts `LightingForm`):
   * the same terms from the same expressions, with the direct BRDF called at three sites ('sites')
   * or once in a loop over the lights ('loop'), or at two: the sun's own as at the sites, the other lights at one
   * ('sun-loop'). Default LIGHTING_FORM_DEFAULT. Also by the page's address,
   * `corelighting=sites|loop|sun-loop`, and by the env of the page's server, VITE_CORE_LIGHTING (a run that exercises
   * a whole suite with it).
   */
  lightingForm?: LightingForm;
}

/** The env of the page's Vite server (undefined where the module is not served by Vite). */
const VITE_ENV: Record<string, string | undefined> | undefined = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;

/**
 * The sun-shadow chunk with switches for A/B pictures of its filter, read from ShadowUniforms.count.y
 * (ShadowSystem.debugFlags): 1 = the kernel is not turned per pixel, 2 = no dithered cross-fade between
 * cascades, 8 = no cascade shadow at all (what of a picture's grain is the shadow's), 16 = every lookup is
 * the one-tap sampleSunShadowHard (what it draws, on any page). Only pages that ask for it
 * (`shadowdebug=1`, VITE_CORE_SHADOW_DEBUG=1) compile this text.
 */
function shadowsWithSwitches(wgsl: string, reportError: (m: string) => void): string {
  const edits: [string, string][] = [
    [
      'let phi = noise.x * TWO_PI * (1.0 - smoothstep(SHADOW_SPIN_FULL, SHADOW_SPIN_NONE, perTexel));',
      'let phi = noise.x * TWO_PI * (1.0 - smoothstep(SHADOW_SPIN_FULL, SHADOW_SPIN_NONE, perTexel)) * select(1.0, 0.0, (shadowU.count.y & 1u) != 0u);',
    ],
    ['if (fade < 1.0 && noise.b >= fade) { continue; }', 'if (fade < 1.0 && noise.b >= fade && (shadowU.count.y & 2u) == 0u) { continue; }'],
    ['if (blockers == 0.0) { return 1.0; }', 'if (blockers == 0.0 || (shadowU.count.y & 8u) != 0u) { return 1.0; }'],
    ['let noise = blueNoise(pixel);', 'if ((shadowU.count.y & 16u) != 0u) { return sampleSunShadowHard(posRelCam, n); } let noise = blueNoise(pixel);'],
  ];
  let out = wgsl;
  for (const [from, to] of edits) {
    if (out.split(from).length !== 2) {
      reportError(`render core: the shadow chunk's debug switch has nothing to replace ("${from.slice(0, 40)}...")`);
      return wgsl;
    }
    out = out.replace(from, to);
  }
  return out;
}

/**
 * The measurement stage `meterLightsAssumed` (round picture-stability 7, item 3): the frame's hints with the brightest
 * exterior one taken for an emitter that lights the scene (rule 11, `EmissiveHint.lights`) - on the night lift-off's pages
 * the plume's flame, as request vfx-17 asks the effects to say; the steam's glow, what the flame lights, is not.
 */
function assumeLights(hints: readonly EmissiveHint[]): EmissiveHint[] {
  let top = -1;
  hints.forEach((h, i) => {
    if (!h.inside && (top < 0 || h.luminance > hints[top]!.luminance)) top = i;
  });
  return hints.map((h, i) => (i === top ? { ...h, lights: true } : h));
}

/**
 * The standard BRDF without its specular terms (the sun's and the lights' lobe and the probe's reflection), for the
 * picture-stability experiments (which stage makes a single-frame glint). Only a page that asks for it
 * (`coredebug=1&corespec=0`) compiles this text.
 */
function brdfWithoutSpecular(wgsl: string, reportError: (m: string) => void): string {
  const edits: [string, string][] = [
    ['let spec = dv * F_Schlick(f0, LoH) * energyCompensation(f0, s.roughness, NoV);', 'let spec = vec3f(0.0) * dv;'],
    ['let spec = a.envSpecular * (f0 * dfg.x + vec3f(dfg.y)) * energyCompensation(f0, s.roughness, NoV) * a.specularOcclusion;', 'let spec = vec3f(0.0) * dfg.x;'],
  ];
  let out = wgsl;
  for (const [from, to] of edits) {
    if (out.split(from).length !== 2) {
      reportError(`render core: the BRDF's debug switch has nothing to replace ("${from.slice(0, 40)}...")`);
      return wgsl;
    }
    out = out.replace(from, to);
  }
  return out;
}

/**
 * Stages of the frame a measurement page may switch off (`CoreDebugHandle.setStages`; the picture-stability
 * experiments): the bloom's share in the display (`bloom`), the temporal resolve's history (`temporal`: every frame
 * resolves from itself alone, with the jitter as it is), the bloom's own history (`bloomHistory`: the bloom of each
 * frame alone, as it was until the round picture-stability), the bloom's clip in exposed units (`bloomClip`: what
 * enters the bloom clipped at HDR_MAX only, as until round picture-stability 2; post/postProcess.ts BLOOM_CLIP), the
 * meter's sun as the picture shows it where the disc is in the frame (`meterSunFromPicture`: off, the larger of the
 * picture's share and the spheres', as until round picture-stability 2). All on in the game; nothing but the handle
 * sets them.
 */
export interface CoreStages {
  bloom: boolean;
  temporal: boolean;
  bloomHistory: boolean;
  bloomClip: boolean;
  meterSunFromPicture: boolean;
  /**
   * For the perf A/B only (round picture-stability 3, item 4; the picture changes with either off): the meter's test
   * of the solar disc (its second dispatch in the histogram pass), and the histogram pass itself (off: the meter keeps
   * what it last read back).
   */
  meterDisc: boolean;
  meterHistogram: boolean;
  /** The meter's measure of what the effects draw (round picture-stability 3, B09 by day): off = the emitters as their hints say, for the A/B on one page. */
  meterDrawn: boolean;
  /**
   * For the perf A/B only (round picture-stability 4, item 4): the copy and the read back of the meter's counts (off:
   * the histogram pass runs every frame and the meter keeps what it last read; MeterReadback.on).
   */
  meterReadback: boolean;
  /**
   * Rule 7 AIMS a large emitter's drawn light at the hue-true shoulder's top by night (round picture-stability 4, item 3;
   * post/exposure.ts EMITTER_AIM_*). ON in the game since round picture-stability 5 (the lead's acceptance of the night
   * entry under look 4 with the aim, 2026-12-15); off for the A/B on one page. It acts only on an emitter whose region the
   * meter measures (EmissiveHint.region: today the entry's sheath alone) and only as far as the sun does not light the scene.
   */
  meterEmitterAim: boolean;
  /**
   * Rule 9: the cabin's brightest tenth held at or under 0.6 pre-exposed (round picture-stability 5; post/exposure.ts
   * INTERIOR_TENTH_*). On in the game; off for the A/B on one page (the cabin metered as before the rule).
   */
  meterCabinTenth: boolean;
  /**
   * Rule 11: an emitter that lights the scene (EmissiveHint.lights) may clip by two stops by night (round picture-stability
   * 7; post/exposure.ts EMITTER_LIGHTS_STOPS). On in the game; off for the A/B on one page (the meter as before the rule).
   */
  meterEmitterLights: boolean;
  /**
   * For measurement pages only (round picture-stability 7, item 3's before | after): every exterior emitter hint is taken
   * for one that lights the scene, as the effects will say of the plume once request vfx-17 is built. Off in the game.
   */
  meterLightsAssumed: boolean;
  /** The rings' light on their own body's deck (lighting/ringshine.ts). On in the game; off for the A/B on one page. */
  ringshine: boolean;
  /**
   * Two exposures in an interior view (RendererOptions.twoExposures): the outside's for the frame, the
   * cabin's for MATERIAL_ID.interior pixels. OFF by default until the lead turns it on in the game.
   */
  meterTwoExposures: boolean;
  /**
   * Rule 12 of the meter (round picture-stability 9, item 4; post/exposure.ts `MeterInput.shadowOpens`): with nothing in the
   * sun's beam in the frame, a hull in its own shadow opens the exposure. On in the game; off for the A/B on one page.
   */
  meterShadowOpens: boolean;
}

export interface HdrPixels {
  width: number;
  height: number;
  /** rgba float32, row 0 = top. Pre-exposed values as stored in the target. */
  data: Float32Array;
}

/** What a page opened with `coredebug=1` finds at `globalThis.__core` (measurement specs; nothing in the game reads it). */
export interface CoreDebugHandle {
  renderer: CoreRenderer;
  look: Look;
  /** Display level, 0..255, that the curve in use gives a grey of this pre-exposed scene value. */
  displayLevel(preExposed: number): number;
  /** The tonemap pass under another display curve from the next frame on (the A/B of a curve on one frame); the meter keeps its rules. */
  setLook(look: Look): void;
  /** The meter's bound by the incident light on or off from the next frame on (the A/B on one page; RendererOptions.incidentBound). */
  setIncidentBound(on: boolean): void;
  readonly incidentBound: boolean;
  /** Stages of the frame switched off from the next frame on (what is not given stays); returns those in force. */
  setStages(stages: Partial<CoreStages>): CoreStages;
  /** The meter's readback in the live loop (post/exposureMeter.ts MeterReadback: its cadence and the delay of its map), from the next frame on; returns the knobs. */
  setMeterReadback(r: Partial<MeterReadback>): MeterReadback;
  /**
   * The errors of a module of `wgsl` with the library's `#include`s expanded, compiled on this page's device and not used
   * (round picture-stability 7: a chunk that no pipeline of the game includes yet - 'far_atmosphere' - checked on a page).
   */
  compileErrors(wgsl: string): Promise<string[]>;
}

export interface ExposureInfo {
  ev100: number;
  targetEv100: number;
  exposure: number;
  litFraction: number;
  histogramWeight: number;
  evPrior: number;
  evHistogram: number;
  /** Interior views: share of the frame that is lit geometry beyond the cabin, its exterior EV100, its weight. */
  outsideFraction: number;
  evOutside: number;
  outsideWeight: number;
  /** Weight of the bound from below under the sun: 1 = held at sunny 16 - 0.5 EV or above. */
  sunlitFloor: number;
  /** The candidate bound by the incident light (RendererOptions.incidentBound): its weight in the last frame, 0..1, and what it took off the target, EV (0 or negative). Both 0 with the switch off. */
  incident: number;
  incidentEv: number;
  /** Interior views: the gain on what lies beyond the cabin (1 = none) and what it follows. */
  farGain: number;
  farLevel: number;
  farWeight: number;
  /**
   * Two exposures: on for this view (an interior view with the switch on), the cabin's exposure and its
   * target, and the outside's share of the sampled pixels. With one exposure the cabin's is the frame's and the share 1.
   */
  twoExposures: boolean;
  cabinEv100: number;
  cabinTargetEv100: number;
  outsideShare: number;
  cabinOverride: number | null;
  sunVisibility: number;
  override: number | null;
  /** The camera's exposure hint the last frame followed (CameraState.exposureHint), or null when it metered the scene. */
  hint: { targetEv100: number; rateEvPerS: number } | null;
}

/** The Renderer contract plus what labs, tests and the app shell need from the core. */
export interface CoreRenderer extends Renderer {
  readonly core: CoreApi;
  readonly resources: CoreSharedResources;
  readonly canvas: HTMLCanvasElement;
  /**
   * Freeze presentation-only animation: `frame.animate` false, the blue-noise offset fixed at [0, 0],
   * qualityScale 1, maximum render scale. With `cycleNoise` the blue-noise offset (`frame.misc.zw`, what
   * `blueNoise()` and a jittered march read) keeps cycling, from the count of frames rendered since this
   * call: a ray-marched volume then gets a new jitter every frame and the temporal resolve averages it, as
   * in the running game, and two runs that render the same number of frames after the call still produce
   * identical pictures. `frame.animate` stays false (features keep their own animated noise frozen).
   */
  setDeterministic(on: boolean, opts?: { cycleNoise?: boolean }): void;
  /** Switch the sub-pixel TAA jitter off / on (off: consecutive frames are pixel-identical, for A/B readbacks). */
  setJitter(enabled: boolean): void;
  /**
   * Frame-exact rendering, what a page's `window.__test.renderExact` calls
   * ("Frame-exact capture"). Needs deterministic mode; the caller has frozen its presentation
   * time and found the page idle. `renderFrame` is the page's own frame function at the fixed deterministic
   * step: every call must end in exactly one `render`. In this order:
   *  1. every temporal sequence starts again at its origin (the TAA jitter and history, the frame index of
   *     the frame uniforms, the blue-noise offset, the presentation time, the shadow cascades' captures and
   *     stagger, the emitter hints; every feature's `resetTemporal`), and `frame.frameIndex` steps ONCE, to
   *     EXACT_METER_FRAMES short of a multiple of SEQUENCE_ALIGN; from there on the frames are consecutive;
   *  2. the exposure is metered from nothing over EXACT_METER_FRAMES frames, each of which waits for the
   *     histogram of the one before, and then held (an exposure override stays). If the step of 1 has set a
   *     feature to work (it is not idle after these frames), the frames up to the next such place are
   *     rendered and the metering is done again, EXACT_SETTLE_ROUNDS times at most;
   *  3. the sequences start again (no step: the frame index stands at a multiple of SEQUENCE_ALIGN) and
   *     exactly `frames` frames are rendered at that exposure in one task, so nothing that arrives (a tile,
   *     a decoded texture, a compiled module) is taken in between them;
   *  4. the last frame is held: `render` draws nothing until `renderExact` is called again or deterministic
   *     mode is switched off (`holding`). Resolves two animation frames after the last submit, when the held
   *     frame is on screen.
   * `idle` is false when the renderer was not idle before or after the frames of step 3 (the frames
   * themselves started work, or work was under way): the frame is then not the reference frame, and it is
   * NOT held: the page renders on, so that the work can finish and the caller can wait for idle and ask
   * again. `exactInfo()` says who was busy.
   */
  renderExact(frames: number, renderFrame: () => void): Promise<ExactFrame>;
  /** True from the start of a `renderExact` until its hold ends: `render` draws nothing (the page's loop may skip its frame). */
  readonly holding: boolean;
  /**
   * Of the last `renderExact`: the ids of the features that were not idle before and after its frames
   * ('core' = a shader, pipeline or texture of the core's), how many times the exposure was metered
   * (`rounds`; 1 = the step in the frame index set nobody to work) and who was not idle after the first
   * metering (`busyLeadIn`): for finding the feature that a restart of the temporal sequences sets to work.
   * Null before the first capture.
   */
  exactInfo(): ExactInfo | null;
  /** Force EV100 (null = automatic): the frame's (with two exposures, the outside's). */
  setExposureOverride(ev100: number | null): void;
  /** Force the cabin's EV100 with two exposures (null = metered). Nothing in any other view. */
  setCabinExposureOverride(ev100: number | null): void;
  /**
   * The rules of the screen-space contact shadow (lighting/ao.ts: `ContactShadowParams`; what is not given
   * stays). For tuning and for A/B pictures: `CONTACT_SHADOW_LEGACY` is the march as it was, `{ enabled: false }`
   * none at all. The game runs with `CONTACT_SHADOW_DEFAULT`.
   */
  setContactShadow(params: Partial<ContactShadowParams>): void;
  contactShadow(): ContactShadowParams;
  /** The shader the contact shadow runs (`RendererOptions.contactShader`); with 'first' `setContactShadow` changes nothing. */
  readonly contactShader: ContactShader;
  /** The display curve and meter rules in use (RendererOptions.look). */
  readonly look: Look;
  /** Switches of the sun-shadow filter for A/B pictures (ShadowSystem.debugFlags: 1 = no per-pixel turn of the kernel, 2 = no dithered cross-fade between cascades). 0 in the game. */
  setShadowDebug(flags: number): void;
  exposureInfo(): ExposureInfo;
  /**
   * What the meter evaluated in the last frame, copied (histograms as arrays; null before the first frame):
   * a recorded scene's metering can be replayed with `meterExposure` outside the page. A debug read-out.
   */
  meterInput(): MeterInput | null;
  /**
   * The spots that cast a shadow in the last frame (the budget of shadows/spotShadows.ts): for each, its
   * position in that frame's `frame.lights` and its layer of the map array. A debug read-out.
   */
  spotShadowChoice(): { light: number; slot: number }[];
  /**
   * For A/B pictures: the spots at these positions of `frame.lights` cast (in this order, layer 0 first; at
   * most SPOT_SHADOW_MAX, others ignored) instead of the budget's choice; null gives the choice back. Not
   * for the game: the positions are those of the frame the caller looked at.
   */
  setSpotShadowOverride(lights: readonly number[] | null): void;
  /** Read back a rectangle of the HDR scene target ('hdr', before TAA) or of the resolved TAA output ('resolved'). */
  readHdrPixels(target?: 'hdr' | 'resolved', rect?: { x: number; y: number; width: number; height: number }): Promise<HdrPixels>;
  readHdrStats(target?: 'hdr' | 'resolved'): Promise<{ maxLuminance: number; meanLuminance: number; nanPixels: number }>;
  /** Read back the reversed-Z scene depth copy ('scene.depth'), row 0 = top. */
  readDepth(): Promise<{ width: number; height: number; data: Float32Array }>;
  /** Read back the velocity target of the last frame (RT3: UV-space velocity, current - previous; two floats per pixel, row 0 = top). For tests. */
  readVelocity(): Promise<{ width: number; height: number; data: Float32Array }>;
  /**
   * Resolves when every pipeline that is being created ahead exists: the core's own (started when the
   * renderer is created; the lighting pipeline after every `addFeature`, because features replace chunks it
   * includes) and those the features started with `shaders.warm` in their `init`. Call it once after the
   * last `addFeature`, before the first frame: that frame then compiles nothing. Without the call nothing
   * breaks: a frame that comes earlier builds what is missing synchronously, as it always did, and
   * `isIdle()` is false while pipelines are being created. RENDER_API section 5 and recipe 17.8.
   * It also ends a stage that the host began and did not end (`stageRegistered`).
   *
   * `first`: A HOST THAT DRAWS ITS FIRST PICTURE WITH SOME OF WHAT HAS BEEN BEGUN names those pipelines by
   * the labels of their descriptors (`<package>.<name>`: `(label) => label.startsWith('terrain.')`). The call
   * then resolves when the core's own pipelines exist (the frame's: always) and those the host names; every
   * other pipeline that is being created ahead goes on behind the first frame, is not waited for, and is
   * built when it is there (`CoreShaderLibrary.warmedOnly` has the fine print; the cold start's run c14: the
   * first frame waited for `ocean.surface`, 6.4 s, which the menu's orbit never draws). `isIdle()` stays false
   * while anything is being created, as before.
   */
  warm(options?: { first?: (label: string) => boolean }): Promise<void>;
  /**
   * FOR A HOST THAT STARTS FEATURES SIDE BY SIDE. Call `stageBegins()` before the stage's
   * first `addFeature`, and `stageRegistered()` when every feature of the stage that replaces a default chunk
   * of the core has registered its own (the land's, the regolith's and the water's BRDF, which the deferred
   * lighting includes: the terrain's and the ocean's features, in their `init`). Between the two calls a
   * pipeline that includes such a chunk - the core's lighting, and any feature's - is only noted, not
   * created; `stageRegistered()` begins its creation at once, from the sources of the stage, on the
   * browser's worker threads. So the lighting, which takes the browser seconds, is created ONCE and from the
   * first moment its sources are known, not first from a default that a start of the same stage replaces a
   * second later. `stageRegistered()` does not wait: `warm()` does, as before.
   *
   * Without the calls nothing changes: the lighting is created ahead when the first feature's start has
   * ended and again whenever a chunk it includes is replaced (the new source at once, beside the stale one:
   * `CoreShaderLibrary.warm`). A chunk registered after `stageRegistered()` is followed the same way. A
   * frame that comes before a pipeline exists builds it on the spot, as always.
   */
  stageBegins(): void;
  stageRegistered(): void;
  /** The form of the deferred lighting's shader in use (RendererOptions.lightingForm). */
  readonly lightingForm: LightingForm;
  /**
   * For measurements of the lighting's creation: the source of its module in a form
   * (default: the one in use), before the library expands its `#include`s, and the descriptor its pipeline is
   * created with from a module. A debug read-out.
   */
  lightingProbe(form?: LightingForm): { label: string; wgsl: string; descriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor };
  resetPerf(): void;
  /**
   * Perf attribution mode from now on (RendererOptions.perfFeatures at creation): every feature hook in a
   * pass of its own, so every pass name is `<featureId>.<pass>` and a feature's cost is exact. For the
   * calibration's shots (src/bench); it adds a few passes' cost, so the game runs without it.
   */
  setPerfAttribution(on: boolean): void;
  /**
   * The quality governor on (the default) or off: off pins the quality scale at 1 and the internal
   * resolution at the profile's cap, as a lab's `governor=off&scale=1` does (the calibration's shots).
   */
  setGovernor(on: boolean): void;
  /** What the governor is doing now: its scales, the limits in force, and whether it is AT THE FLOOR (quality.ts `atFloor`). */
  governorState(): GovernorReport;
  /** Receive every frame's GPU pass timings as they are read back (the calibration's frame log); null stops. */
  onGpuFrame(fn: ((frame: GpuFrameRecord) => void) | null): void;
  /** p50 / p99 / mean (amortised over all frames) of every GPU pass over the measurement window, ms. */
  passStats(): Record<string, { p50: number; p99: number; mean: number }>;
  /** Ids of registered features in call order of a hook. */
  featureOrder(): string[];
  readonly frameContext: FrameContext | null;
  dispose(): void;
}

type RasterHook = 'drawShadow' | 'drawGBuffer' | 'drawWater' | 'drawBackground' | 'drawTransparent' | 'drawOverlay';

interface Targets {
  width: number;
  height: number;
  albedo: GPUTexture;
  normal: GPUTexture;
  material: GPUTexture;
  velocity: GPUTexture;
  extra: GPUTexture;
  hdr: GPUTexture;
  hdrAux: GPUTexture;
  /** The lighting's share of each pixel that the sun's beam lights (SUN_LIT_FORMAT; read by the exposure meter). */
  sunLit: GPUTexture;
  depth: GPUTexture;
  depthOpaque: GPUTexture;
  depthCopy: GPUTexture;
  depthHalf: GPUTexture;
  colorCopy: GPUTexture | null;
  colorCopyTransparent: GPUTexture | null;
  views: Record<'albedo' | 'normal' | 'material' | 'velocity' | 'extra' | 'hdr' | 'hdrAux' | 'sunLit' | 'depth' | 'depthOpaque' | 'depthCopy' | 'depthHalf', GPUTextureView>;
}

const DEFAULT_QUALITY: QualitySettings = {
  renderScaleMin: 0.5,
  renderScaleMax: 1,
  terrainPxPerQuad: 8,
  shadowResolution: 2048,
  cloudSteps: 96,
  atmosphereSteps: 24,
};

const DEPTH_HALF_FS = /* wgsl */ `
@group(1) @binding(0) var depthTex: texture_depth_2d;
struct Out { @location(0) minMax: vec4f }
@fragment fn fs(in: FullscreenOut) -> Out {
  let size = vec2i(textureDimensions(depthTex));
  let p = vec2i(in.position.xy) * 2;
  let a = textureLoad(depthTex, min(p, size - 1), 0);
  let b = textureLoad(depthTex, min(p + vec2i(1, 0), size - 1), 0);
  let c = textureLoad(depthTex, min(p + vec2i(0, 1), size - 1), 0);
  let d = textureLoad(depthTex, min(p + vec2i(1, 1), size - 1), 0);
  // r = farthest (smallest reversed-Z), g = nearest (largest).
  return Out(vec4f(min(min(a, b), min(c, d)), max(max(a, b), max(c, d)), 0.0, 0.0));
}
`;

/**
 * The frames of a frame-exact capture (renderExact) start at a `frame.frameIndex` that is a multiple of this:
 * a phase a feature takes from the frame index by a power of two up to this starts at 0. The frame index
 * steps once per capture, before the lead-in (2 to 65 frames, to EXACT_METER_FRAMES short of a multiple): it
 * stays monotonic for the features that stamp caches with it, and "the frame after my last one" is false
 * once, which is how a feature without a `resetTemporal` drops its history (the clouds). A step is also
 * time passing for everything that ages by frames, and work for whoever takes it for a cut (the terrain
 * fades every tile in again), so there is one step only, the frames after it are consecutive, and the
 * lead-in is repeated until nobody is busy (EXACT_SETTLE_ROUNDS). Measured with two steps per capture (one
 * before the metering, one before the frames) on the low-orbit page with every package: the terrain was not
 * idle before and after the 64 frames at every one of five attempts, with a step to a multiple of 4096 and
 * with one to a multiple of 64.
 */
export const SEQUENCE_ALIGN = 64;
/** Frames over which the exposure of a frame-exact capture is metered before it is held. */
export const EXACT_METER_FRAMES = 16;
/** Meterings of a frame-exact capture at most: after one that ends with a feature at work, a block of SEQUENCE_ALIGN frames passes and the exposure is metered again. */
export const EXACT_SETTLE_ROUNDS = 8;

/** What `CoreRenderer.exactInfo()` reports of the last frame-exact capture. */
export interface ExactInfo {
  /**
   * Who was not idle before and after the frames of the capture (feature ids; 'core' = the core's own shaders,
   * pipelines, textures). "Before" is the end of the lead-in, before the sequences restart for the capture's
   * frames: a feature is not asked between its `resetTemporal` and its next frame.
   */
  busyBefore: string[];
  busyAfter: string[];
  /** Meterings it took (1 = the restart set nobody to work). */
  rounds: number;
  /** Who was not idle after the first metering: the features that the step in the frame index sets to work. */
  busyLeadIn: string[];
}
/** The fade a 'rebuild' quality setting is applied under (Renderer.setQuality): out, then in, s; 1 s in all. */
const FADE_OUT_S = 0.35;
const FADE_IN_S = 0.65;
/** Time constant with which the gain on the outside of an interior view follows its target, s. */
const FAR_GAIN_TAU = 0.25;

export async function createRenderer(canvas: HTMLCanvasElement, gpu: GpuHandle, defs: DefLibrary, opts: RendererOptions = {}): Promise<CoreRenderer> {
  const createdFrom = performance.now();
  const device = gpu.device;
  const reportError =
    opts.onError ??
    ((message: string): void => {
      window.__test?.errors.push(message);
      console.error(`[render-core] ${message}`);
    });
  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('render core: the canvas has no WebGPU context');
  context.configure({ device, format: gpu.canvasFormat, alphaMode: 'opaque' });

  // ----------------------------------------------------------------------------------- shader library
  const pageQuery = new URLSearchParams(globalThis.location?.search ?? '');
  const pipelineWarm = opts.pipelineWarm ?? pageQuery.get('warm') !== '0';
  const contactAsked = pageQuery.get('contact') ?? VITE_ENV?.VITE_CORE_CONTACT;
  const contactShader: ContactShader = opts.contactShader ?? (contactAsked === 'first' ? 'first' : 'near');
  const lookAsked = pageQuery.get('corelook') ?? VITE_ENV?.VITE_CORE_LOOK;
  // (Looks 3 and 4, the game's until rounds picture-stability 4 and 7, only on a page with the measurement handle.)
  const measuring = pageQuery.get('coredebug') === '1';
  // (Round 7's flip: look 11, the member 10b, is the game's; look 4, the game's before it, is the BEFORE of a pair on a
  // measurement page, as look 3; the other members and looks 7 to 9 are gone.)
  const look: Look = opts.look ?? (lookAsked === '1' ? 1 : lookAsked === '2' ? 2 : measuring && lookAsked === '3' ? 3 : measuring && lookAsked === '4' ? 4 : DEFAULT_LOOK);
  // The meter's incident-light bound, on by default (post/exposure.ts, INCIDENT_BOUND_DEFAULT): never darker than the
  // incident-light exposure. `coreincident=0` / VITE_CORE_INCIDENT=0 turn it off.
  let incidentBound = incidentBoundAsked(opts.incidentBound, pageQuery.get('coreincident') ?? VITE_ENV?.VITE_CORE_INCIDENT);
  const shadowSwitches = (pageQuery.get('shadowdebug') ?? VITE_ENV?.VITE_CORE_SHADOW_DEBUG) === '1';
  const shaders: CoreShaderLibrary = createShaderLibrary(device, reportError, { warm: pipelineWarm });
  shaders.register('hash', HASH_WGSL);
  shaders.register('frame', FRAME_WGSL);
  shaders.register('fullscreen', FULLSCREEN_WGSL);
  shaders.register('noise', NOISE_WGSL);
  shaders.register('gbuffer', GBUFFER_WGSL);
  shaders.register('brdf', pageQuery.get('coredebug') === '1' && pageQuery.get('corespec') === '0' ? brdfWithoutSpecular(BRDF_WGSL, reportError) : BRDF_WGSL);
  shaders.register('brdf_terrain', BRDF_TERRAIN_WGSL);
  shaders.register('brdf_regolith', BRDF_REGOLITH_WGSL);
  shaders.register('brdf_water', BRDF_WATER_WGSL);
  // Those three are defaults: the terrain's and the ocean's features replace them in their `init`
  // (CoreRenderer.stageBegins).
  shaders.declareDefaults(['brdf_terrain', 'brdf_regolith', 'brdf_water']);
  shaders.register('eclipse', ECLIPSE_WGSL);
  // The rings' shadow for any pass that binds the set 'rings' (request core-15's second half).
  shaders.register('rings', RINGS_WGSL);
  shaders.register('local_lights', LOCAL_LIGHTS_WGSL);
  shaders.register('atmosphere_common', ATMOSPHERE_COMMON_WGSL);
  // The shell between the eye and a point beyond the aerial volume: for a transparent of your own.
  shaders.register('far_atmosphere', FAR_ATMOSPHERE_WGSL);
  shaders.register('shadows', shadowSwitches ? shadowsWithSwitches(SHADOWS_WGSL, reportError) : SHADOWS_WGSL);
  shaders.register('shadow_pass', SHADOW_PASS_WGSL);
  shaders.register('load_linear', LOAD_LINEAR_WGSL);
  shaders.register('cloud_shadow', CLOUD_SHADOW_WGSL);
  shaders.register('transparency', TRANSPARENCY_WGSL);
  shaders.register('upsample', UPSAMPLE_WGSL);

  // -------------------------------------------------------------------------------------- bind group 0
  const frameBindGroupLayout = device.createBindGroupLayout({
    label: 'frame',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX, sampler: { type: 'non-filtering' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, sampler: { type: 'comparison' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ],
  });
  const frameUniformData = new ArrayBuffer(FRAME_UNIFORM_FLOATS * 4);
  const frameF32 = new Float32Array(frameUniformData);
  const frameU32 = new Uint32Array(frameUniformData);
  const frameUniformBuffer = device.createBuffer({ label: 'frame.uniforms', size: frameUniformData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const lightGridData = new ArrayBuffer(LIGHT_GRID_FLOATS * 4);
  const lightGridF32 = new Float32Array(lightGridData);
  const lightGridU32 = new Uint32Array(lightGridData);
  const lightGridBuffer = device.createBuffer({ label: 'frame.lightGrid', size: lightGridData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const blueNoise = device.createTexture({ label: 'frame.blueNoise', format: 'rgba8unorm', size: [BLUE_NOISE_SIZE, BLUE_NOISE_SIZE], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: blueNoise }, generateBlueNoise(BLUE_NOISE_SIZE, 0x5eed1234), { bytesPerRow: BLUE_NOISE_SIZE * 4 }, [BLUE_NOISE_SIZE, BLUE_NOISE_SIZE]);
  const frameBindGroup = device.createBindGroup({
    label: 'frame',
    layout: frameBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: frameUniformBuffer } },
      { binding: 1, resource: device.createSampler({ label: 'linearClamp', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }) },
      { binding: 2, resource: device.createSampler({ label: 'linearRepeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat' }) },
      { binding: 3, resource: device.createSampler({ label: 'nearestClamp' }) },
      { binding: 4, resource: device.createSampler({ label: 'shadowCompare', magFilter: 'linear', minFilter: 'linear', compare: 'less-equal' }) },
      { binding: 5, resource: blueNoise.createView() },
      { binding: 6, resource: device.createSampler({ label: 'anisoRepeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 8 }) },
      { binding: 7, resource: { buffer: lightGridBuffer } },
    ],
  });

  // ------------------------------------------------------------------------------------------ context
  const resources = createSharedResources(device);
  const perf = new Perf(device, gpu.hasFeature('timestamp-query'));
  const quality: QualitySettings = { ...DEFAULT_QUALITY, ...opts.quality };
  // The quality levels in force: every setting at 'ultra' and no pixel cap until setQuality (quality.ts).
  const qualityState = new QualityState(CORE_QUALITY);
  const pinnedScale = opts.quality?.renderScaleMin !== undefined || opts.quality?.renderScaleMax !== undefined;
  const ctx: RenderContext = {
    device,
    canvasFormat: gpu.canvasFormat,
    defs,
    resources,
    shaders,
    perf,
    quality,
    frameBindGroupLayout,
    tilesUrl: opts.tilesUrl ?? '/tiles',
    skyUrl: opts.skyUrl ?? '/sky',
    assetsUrl: opts.assetsUrl ?? '/assets',
  };

  const mips = new MipGenerator(device);
  const shadows = new ShadowSystem(device, resources, quality.shadowResolution, reportError);
  // Shadow maps of up to SPOT_SHADOW_MAX spot lights with castShadow.
  const spotShadows = new SpotShadows(device, shadows.passLayout, reportError);
  // Which of them cast: a budget with a stable choice (shadows/spotShadows.ts).
  const spotChooser = new SpotShadowChooser();
  let spotChoice: { light: number; slot: number }[] = [];
  let spotOverride: number[] | null = null;
  const textures = new TextureManager(device, ctx.assetsUrl, reportError, mips);
  const meshes = createMeshSystem({
    device,
    shaders,
    frameLayout: frameBindGroupLayout,
    shadowPassLayout: shadows.passLayout,
    textures,
    resources,
    reportError,
  });

  const managed: { make: () => void; target: { texture: GPUTexture; view: GPUTextureView; size: [number, number]; version: number; alive: boolean } }[] = [];
  let cloudShadow: CloudShadowParams = { near: null, far: null };
  /** Emitters over sky pixels reported by the features in `prepare` (CoreApi.addEmissiveHint), for the next metering. */
  let emissiveHints: EmissiveHint[] = [];
  /** Sunlit transparents reported by the features in `prepare` (CoreApi.addLitHint), for the next metering. */
  let litHints: LitHint[] = [];
  let targets: Targets | null = null;

  const fullscreenPipeline = (desc: FullscreenPipelineDesc): ReturnType<CoreApi['fullscreenPipeline']> =>
    shaders.tracked(() => {
      const module = shaders.createModule(desc.label, `#include "frame"\n#include "fullscreen"\n${desc.fragment}`);
      return device.createRenderPipeline({
        label: desc.label,
        layout: device.createPipelineLayout({ label: desc.label, bindGroupLayouts: [frameBindGroupLayout, ...(desc.layouts ?? [])] }),
        vertex: { module, entryPoint: 'fullscreenVs' },
        fragment: { module, entryPoint: 'fs', targets: desc.targets },
        primitive: { topology: 'triangle-list' },
        depthStencil: desc.depthStencil,
      });
    });

  const core: CoreApi = {
    meshes,
    shaders,
    mips,
    shadowPassLayout: shadows.passLayout,
    reportError,
    createSceneBindings: (group, first, sets) => createSceneBindings(ctx, group, first, sets),
    fullscreenPipeline,
    createTarget(label, format, scale, usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING): ManagedTarget {
      const t = { texture: null as unknown as GPUTexture, view: null as unknown as GPUTextureView, size: [1, 1] as [number, number], version: 0, alive: true };
      const make = (): void => {
        if (!t.alive) return;
        if (t.version > 0) t.texture.destroy();
        const w = Math.max(1, Math.ceil((targets?.width ?? 1) * scale));
        const h = Math.max(1, Math.ceil((targets?.height ?? 1) * scale));
        t.texture = createTextureChecked(device, { label, format, size: [w, h], usage }, reportError);
        t.view = t.texture.createView();
        t.size = [w, h];
        t.version++;
      };
      make();
      const entry = { make, target: t };
      managed.push(entry);
      return Object.assign(t, {
        destroy(): void {
          t.alive = false;
          t.texture.destroy();
          managed.splice(managed.indexOf(entry), 1);
        },
      });
    },
    setCloudShadowParams(p) {
      cloudShadow = { ...cloudShadow, ...p };
    },
    addEmissiveHint(luminance, coverage, inside = false, region, lights = false) {
      if (Number.isFinite(luminance) && Number.isFinite(coverage) && luminance > 0 && coverage > 0) {
        // (Rule 11: an exterior hint may say that its emitter lights the scene.)
        emissiveHints.push({ luminance, coverage, ...(inside ? { inside } : {}), ...(region && !inside ? { region } : {}), ...(lights && !inside ? { lights: true } : {}) });
      }
    },
    addLitHint(luminance, coverage, geometry) {
      if (Number.isFinite(luminance) && Number.isFinite(coverage) && luminance > 0 && coverage > 0) litHints.push(geometry === true ? { luminance, coverage, geometry: true } : { luminance, coverage });
    },
    createTextureChecked: (desc) => createTextureChecked(device, desc, reportError),
    sequenceIndex: () => frameIndex - sequenceStart,
    quality: qualityState,
  };
  registerCore(ctx, core);

  // ------------------------------------------------------------------------------------ core passes
  /** The ids of the frame's bodies as the Hapke table was last written for them (null before the first frame). */
  let hapkeBodyIds: string[] | null = null;
  const lightingAsked = pageQuery.get('corelighting') ?? VITE_ENV?.VITE_CORE_LIGHTING;
  const lighting = new DeferredLighting(ctx, shaders, opts.lightingForm ?? (lightingAsked === 'loop' || lightingAsked === 'sun-loop' || lightingAsked === 'sites' ? lightingAsked : LIGHTING_FORM_DEFAULT));
  lighting.setSpotShadows(spotShadows.arrayView, spotShadows.uniform);
  const ao = new AmbientOcclusion(ctx, shaders, core, contactShader, CORE_QUALITY.settings.find((s) => s.id === 'ambientOcclusion')!.levels.map((l) => l.params));
  qualityState.onRebuild('shadows', (p) => shadows.setMapSize(p['mapSize']!));
  // The fade a 'rebuild' setting is applied under (setQuality): the canvas darkened by a constant, after the overlay.
  const fadePipeline = fullscreenPipeline({
    label: 'core.fade',
    fragment: '@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }',
    targets: [{ format: gpu.canvasFormat, blend: { color: { srcFactor: 'zero', dstFactor: 'one-minus-constant', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } }],
  });
  const tonemap = new Tonemap(ctx, shaders, look);
  const post = new PostProcess(ctx, shaders, core, gpu.hasFeature('rg11b10ufloat-renderable'));
  const meter = new ExposureMeter(ctx, shaders);
  const farExposure = new FarExposure(ctx, shaders);
  const depthHalfLayout = device.createBindGroupLayout({ label: 'core.depthHalf', entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } }] });
  const depthHalfPipeline = fullscreenPipeline({ label: 'core.depthHalf', fragment: DEPTH_HALF_FS, targets: [{ format: 'rg32float' }], layouts: [depthHalfLayout] });
  let depthHalfGroup: GPUBindGroup | null = null;
  let depthHalfSource: GPUTextureView | null = null;

  /**
   * The core's pipelines created ahead (shaders.warm; one that is built costs nothing), in two lines that do
   * not wait for each other: the lighting, and everything else. The lighting joins once a feature has been
   * added or the host has said that a stage begins: it includes defaults that features replace in their
   * `init`, so before that it would be created for nothing; and it has a line of its own because its creation
   * must begin the moment its sources are there (it is the longest of the core's by far), not when the others
   * exist. In each line one run at a time, at most one waiting: a chunk replaced while a run is under way is
   * followed by the library at once, one replaced later by the next run.
   */
  let lightingAhead = false;
  const warmLine = (items: () => Tracked<unknown>[]): (() => Promise<void>) => {
    let line: Promise<void> = Promise.resolve();
    let waiting = false;
    return () => {
      if (waiting) return line;
      waiting = true;
      line = line
        .catch(() => {})
        .then(() => {
          waiting = false;
          return shaders.warm(items());
        });
      return line;
    };
  };
  const warmOthers = warmLine(() => [...tonemap.pipelines(), ...ao.pipelines(), ...post.pipelines(), ...meter.pipelines(), ...farExposure.pipelines(), depthHalfPipeline, fadePipeline, ...meshes.pipelines()]);
  const warmLighting = warmLine(() => lighting.pipelines());
  const warmCore = (): Promise<void> => {
    if (!pipelineWarm) return Promise.resolve();
    return Promise.all([warmOthers(), lightingAhead ? warmLighting() : undefined]).then(() => undefined);
  };

  // ----------------------------------------------------------------------------------------- features
  const features: RenderFeature[] = [];
  const featureSeq = new Map<RenderFeature, number>();
  let seq = 0;
  const sortFeatures = (): void => {
    features.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || featureSeq.get(a)! - featureSeq.get(b)!);
    perf.setFeatureIds(features.map((f) => f.id));
  };
  const requires = (key: 'scene.colorCopy' | 'scene.colorCopyTransparent' | 'post.reactive'): boolean => features.some((f) => f.requires?.includes(key));

  // ------------------------------------------------------------------------------------------ targets
  let displayW = Math.max(1, canvas.width);
  let displayH = Math.max(1, canvas.height);
  let governorCfg: GovernorConfig = { ...DEFAULT_GOVERNOR, renderScaleMin: quality.renderScaleMin, renderScaleMax: quality.renderScaleMax, ...opts.governor };
  let governor: GovernorState = initialGovernorState(governorCfg);
  const frameIntervals = perf.timed ? null : new FrameIntervals();
  /**
   * The governor's limits from the profile in force (quality.ts): the resolution cap of its pixel cap on this
   * display, its floor, the budget of its target frame rate. A pinned scale (RendererOptions.quality) and a
   * budget given in RendererOptions.governor win. Without a profile the limits are the renderer's options.
   * The profile's governor rule (the solver's share, the pressure line, the cost model's exponents) is taken
   * with them; a profile WITHOUT a rule runs on the defaults (governorRuleOf), not on the rule of the profile
   * before it. `byPlayer`: the call is a setQuality; a cap it RAISED takes effect at once (governorRetarget).
   */
  const applyQualityLimits = (byPlayer = false): void => {
    const p = qualityState.profile();
    if (!p) return;
    const limits = resolutionLimits(p, displayW, displayH, limitsInterior);
    const scaleMax = pinnedScale ? quality.renderScaleMax : limits.scaleMax;
    const scaleMin = pinnedScale ? quality.renderScaleMin : limits.scaleMin;
    const capRaised = byPlayer && scaleMax > governorCfg.renderScaleMax + 1e-9;
    governorCfg = { ...governorCfg, ...governorRuleOf(p.governor), ...opts.governor, renderScaleMin: scaleMin, renderScaleMax: scaleMax, budgetMs: opts.governor?.budgetMs ?? governorBudgetMs(p.targetFps) };
    Object.assign(quality, legacyQualityView(qualityState, scaleMin, scaleMax, DEFAULT_QUALITY));
    governor = governorRetarget(governor, governorCfg, capRaised);
  };
  /** The fade of a rebuild (setQuality): its opacity over the canvas now, 0 = none. Wall-clock driven, so it ends even without frames. */
  let fade: { start: number; outS: number; inFrom: number | null; inS: number } | null = null;
  const fadeAlpha = (now: number): number => {
    if (!fade || deterministic) return 0;
    if (fade.inFrom === null) return Math.min(1, (now - fade.start) / (1000 * fade.outS));
    return Math.max(0, 1 - (now - fade.inFrom) / (1000 * fade.inS));
  };
  /** The view the limits were last taken for: an interior view has a resolution minimum of its own (quality.ts). */
  let limitsInterior = false;
  /** setQuality calls run one after the other; `qualityPending` counts those not yet finished (queued, fading, rebuilding). */
  let qualityQueue: Promise<void> = Promise.resolve();
  let qualityPending = 0;
  let deterministic = false;
  let cycleNoise = false;
  /** The governor acts (setGovernor); off = quality scale 1 and the resolution at its cap, as in deterministic mode. */
  let governorOn = true;
  /** Every feature hook in a pass of its own (RendererOptions.perfFeatures; setPerfAttribution). */
  let perfAttribution = Boolean(opts.perfFeatures);

  const tex = (label: string, format: GPUTextureFormat, w: number, h: number, usage: GPUTextureUsageFlags): GPUTexture =>
    createTextureChecked(device, { label, format, size: [w, h], usage }, reportError);

  const allocateTargets = (w: number, h: number): void => {
    if (targets && targets.width === w && targets.height === h) return;
    if (targets) {
      for (const t of [targets.albedo, targets.normal, targets.material, targets.velocity, targets.extra, targets.hdr, targets.hdrAux, targets.sunLit, targets.depth, targets.depthOpaque, targets.depthCopy, targets.depthHalf, targets.colorCopy, targets.colorCopyTransparent]) t?.destroy();
    }
    const RT = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const COPY = GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    const t = {
      width: w,
      height: h,
      albedo: tex('gbuffer.albedo', RENDER_FORMATS.gbufferAlbedo, w, h, RT),
      normal: tex('gbuffer.normal', RENDER_FORMATS.gbufferNormal, w, h, RT),
      material: tex('gbuffer.material', RENDER_FORMATS.gbufferMaterial, w, h, RT),
      velocity: tex('gbuffer.velocity', RENDER_FORMATS.gbufferVelocity, w, h, RT | COPY),
      extra: tex('gbuffer.extra', RENDER_FORMATS.gbufferExtra, w, h, RT),
      hdr: tex('scene.hdr', RENDER_FORMATS.hdr, w, h, RT | COPY),
      hdrAux: tex('scene.emissive', RENDER_FORMATS.hdr, w, h, RT | COPY),
      sunLit: tex('scene.sunLit', SUN_LIT_FORMAT, w, h, RT),
      depth: tex('scene.depthAttachment', RENDER_FORMATS.depth, w, h, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC),
      depthOpaque: tex('scene.depthOpaque', RENDER_FORMATS.depth, w, h, GPUTextureUsage.TEXTURE_BINDING | COPY),
      depthCopy: tex('scene.depth', RENDER_FORMATS.depth, w, h, GPUTextureUsage.TEXTURE_BINDING | COPY),
      depthHalf: tex('scene.depthHalf', 'rg32float', Math.ceil(w / 2), Math.ceil(h / 2), RT),
      colorCopy: null,
      colorCopyTransparent: null,
    };
    const views = {} as Targets['views'];
    for (const k of ['albedo', 'normal', 'material', 'velocity', 'extra', 'hdr', 'hdrAux', 'sunLit', 'depth', 'depthOpaque', 'depthCopy', 'depthHalf'] as const) views[k] = t[k].createView({ label: t[k].label });
    targets = { ...t, views };
    resources.publish('scene.depthOpaque', views.depthOpaque);
    resources.publish('scene.depth', views.depthCopy);
    resources.publish('scene.depthHalf', views.depthHalf);
    // The G-buffer targets no later pass attaches, read-only for features from drawWater on (the forward
    // water reads the far sheet's inputs here). RT3 is an attachment of the water pass and is not published.
    resources.publish('gbuffer.albedo', views.albedo);
    resources.publish('gbuffer.normal', views.normal);
    resources.publish('gbuffer.material', views.material);
    resources.reset('scene.colorCopy');
    resources.reset('scene.colorCopyTransparent');
    reactive?.destroy();
    reactive = null;
    resources.reset('post.reactive');
    for (const m of managed) m.make();
    ao.resize(w, h);
    lighting.setInputs({ albedo: views.albedo, normal: views.normal, material: views.material, extra: views.extra, emissive: views.hdrAux, ao: ao.view, aoDepth: ao.depthView });
    depthHalfGroup = null;
  };
  const ensureColorCopy = (which: 'colorCopy' | 'colorCopyTransparent'): GPUTexture => {
    const t = targets!;
    if (!t[which]) {
      t[which] = tex(`scene.${which}`, RENDER_FORMATS.hdr, t.width, t.height, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
      resources.publish(which === 'colorCopy' ? 'scene.colorCopy' : 'scene.colorCopyTransparent', t[which].createView());
    }
    return t[which];
  };
  // 'post.reactive': exists only while a feature requires it; cleared at the start of every frame.
  let reactive: GPUTexture | null = null;
  const ensureReactive = (): GPUTextureView => {
    if (!reactive) {
      reactive = tex('post.reactive', 'r8unorm', targets!.width, targets!.height, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
      resources.publish('post.reactive', reactive.createView({ label: 'post.reactive' }));
    }
    return resources.get('post.reactive');
  };
  const renderSizeFor = (scale: number): [number, number] => [Math.max(8, Math.round(displayW * scale)), Math.max(8, Math.round(displayH * scale))];

  // ------------------------------------------------------------------------------------------- state
  let frameIndex = 0;
  let jitterIndex = 0;
  let realTime = 0;
  let prevSnapshot: SimSnapshot | null = null;
  let prevCamera: CameraState | null = null;
  /** The epoch of the ROOT frame the previous frame's snapshot and camera are held in. */
  const frameEpochs = new FrameEpochTracker();
  let prevViewProj: Mat4 = mat4.identity();
  let frameContext: FrameContext | null = null;
  let ev100 = EV_DARK_FLOOR;
  /** Exposure the TAA history was written with (0 = none yet). */
  let historyExposure = 0;
  let evInitialised = false;
  // Kind of the view the exposure was last metered for, and the seconds left of the fast adaptation after a cut.
  let meteredKind: string | null = null;
  let cutAdapt = 0;
  let evOverride: number | null = null;
  /** The exposure hint the last frame followed (exposureInfo). */
  let evHint: { targetEv100: number; rateEvPerS: number } | null = null;
  let disposed = false;
  let historyReset = true;
  // Stages a measurement page has switched off (CoreDebugHandle.setStages); all on in the game (but the two exposures,
  // request core-22: off until the lead turns them on).
  const twoAsked = pageQuery.get('coretwo') ?? VITE_ENV?.VITE_CORE_TWO;
  const stages: CoreStages = { bloom: true, temporal: true, bloomHistory: true, bloomClip: true, meterSunFromPicture: true, meterDisc: true, meterHistogram: true, meterDrawn: true, meterReadback: true, meterEmitterAim: true, meterCabinTenth: true, meterEmitterLights: true, meterLightsAssumed: false, ringshine: true, meterTwoExposures: opts.twoExposures ?? twoAsked === '1', meterShadowOpens: true };
  let jitterEnabled = true;
  const rest = new RestTracker();
  /** The gain on what an interior view shows beyond its cabin (1 = none), following its target as the exposure does. */
  let farGain = 1;
  // Two exposures: the cabin's EV100 (the frame's in every view that is not an interior view with the
  // switch on), its target, its override, what a frame-exact capture holds of it, the exposure its history was written with.
  let cabinEv100 = EV_DARK_FLOOR;
  let cabinTarget = EV_DARK_FLOOR;
  let cabinOverride: number | null = null;
  let cabinHeld: number | null = null;
  let cabinHoldNext = false;
  let historyCabinExposure = 0;
  let outsideShare = 1;
  let twoNow = false;
  // Frame-exact capture (renderExact): the frame index at which the temporal sequences last started, the
  // exposure held for the capture (and the order to take it from the next metering), whether `render` is
  // refused (a held frame, or the lead-in of a capture) unless the capture itself calls, and the capture's
  // number (a newer one takes over).
  let sequenceStart = 0;
  let evHeld: number | null = null;
  let holdNext = false;
  let holding = false;
  let inExact = false;
  let exactRun = 0;
  let exactBusy: ExactInfo | null = null;
  /** Who is not idle: feature ids, and 'core' for the core's own compilations and texture loads. */
  const busy = (): string[] => [...(shaders.pendingCompilations() > 0 || !meshes.isIdle() ? ['core'] : []), ...(qualityPending > 0 ? ['core.quality'] : []), ...features.filter((f) => f.isIdle !== undefined && !f.isIdle()).map((f) => f.id)];

  const runCpu = <T>(name: string, fn: () => T): T => {
    perf.cpuBegin(name);
    try {
      return fn();
    } finally {
      perf.cpuEnd(name);
    }
  };

  /**
   * Run one raster hook over all features inside a core-owned pass. Normal mode: one pass. Attribution
   * mode: a clearing pass, then one pass per feature with loadOp 'load'.
   */
  const runRasterHook = (
    encoder: GPUCommandEncoder,
    name: string,
    hook: RasterHook,
    makeDesc: (load: boolean, timestampName: string) => GPURenderPassDescriptor,
    call: (f: RenderFeature, pass: GPURenderPassEncoder) => void,
    attribution: boolean,
    coreDraw?: (pass: GPURenderPassEncoder) => void,
  ): void => {
    const list = features.filter((f) => typeof f[hook] === 'function');
    if (!attribution || list.length === 0) {
      const pass = encoder.beginRenderPass(makeDesc(false, `core.${name}`));
      pass.setBindGroup(0, frameBindGroup);
      coreDraw?.(pass);
      for (const f of list) runCpu(`${f.id}.${name}`, () => call(f, pass));
      pass.end();
      perf.setHookFeatures(name === 'overlay' ? 'core.tonemap' : `core.${name}`, list.map((f) => f.id), Boolean(coreDraw));
      return;
    }
    const first = encoder.beginRenderPass(makeDesc(false, `core.${name}.clear`));
    first.setBindGroup(0, frameBindGroup);
    coreDraw?.(first);
    first.end();
    for (const f of list) {
      const pass = encoder.beginRenderPass(makeDesc(true, `${f.id}.${name}`));
      pass.setBindGroup(0, frameBindGroup);
      runCpu(`${f.id}.${name}`, () => call(f, pass));
      pass.end();
    }
  };

  /** A sunlit body or vessel in the frustum (with no vessels given: a sunlit body - rule 12's `litBodyInView`). */
  const litObjectInView = (snapshot: SimSnapshot, camera: CameraState, bodies: BodyPose[], vessels: VesselPose[], renderH: number, aspect: number): boolean => {
    const basis = cameraBasis(camera);
    const tanY = Math.tan(camera.fovY / 2);
    const side = frustumTangents(tanY * aspect, tanY, lensShiftOf(camera));
    const pxPerRad = renderH / camera.fovY;
    const inFrustum = (c: { x: number; y: number; z: number }, r: number): boolean => {
      const z = v3.dot(c, basis.forward);
      const x = v3.dot(c, basis.right);
      const y = v3.dot(c, basis.up);
      return (
        z > -r &&
        x < z * side.right + r * Math.hypot(1, side.right) &&
        -x < z * side.left + r * Math.hypot(1, side.left) &&
        y < z * side.top + r * Math.hypot(1, side.top) &&
        -y < z * side.bottom + r * Math.hypot(1, side.bottom)
      );
    };
    for (const b of bodies) {
      if (b.id === snapshot.starId) continue;
      const def = defs.bodies[b.id];
      if (!def) continue;
      const d = v3.len(b.centerRelCam);
      if (!inFrustum(b.centerRelCam, def.radius)) continue;
      if (b.cameraAltitude < 0.1 * def.radius) {
        // Standing on or flying low over the body: lit when the sun is above (or just below) the local horizon.
        if (v3.dot(v3.scale(b.centerRelCam, -1 / d), b.sunDir) > -0.1) return true;
        continue;
      }
      if (Math.asin(Math.min(1, def.radius / d)) * pxPerRad < 4) continue;
      // Fraction of the visible disc that is sunlit: (1 + cos(phase)) / 2.
      const cosPhase = v3.dot(v3.scale(b.centerRelCam, -1 / d), b.sunDir);
      if ((1 + cosPhase) / 2 > 0.002) return true;
    }
    for (let i = 0; i < vessels.length; i++) {
      const v = vessels[i]!;
      const s = snapshot.vessels[i];
      if (!s || s.sunVisibility <= 0) continue;
      const d = Math.max(v3.len(v.originRelCam), 1e-3);
      if ((s.boundingRadius / d) * pxPerRad >= 2 && inFrustum(v.originRelCam, s.boundingRadius)) return true;
    }
    return false;
  };

  /** True when the point is outside the atmosphere shell of every body (in space). */
  const aboveEveryAtmosphere = (point: { x: number; y: number; z: number }, snapshot: SimSnapshot, d: DefLibrary): boolean => {
    for (const b of snapshot.bodies) {
      const def = d.bodies[b.id];
      if (def?.render.atmosphere && v3.dist(point, b.rRoot) < def.radius + def.render.atmosphere.topAltitude) return false;
    }
    return true;
  };

  /** How deep the point is in an atmosphere: 0 at its top and above every one, 1 from half its top altitude down (MeterInput.skyInAir). */
  const depthInAir = (point: { x: number; y: number; z: number }, snapshot: SimSnapshot, d: DefLibrary): number => {
    let depth = 0;
    for (const b of snapshot.bodies) {
      const def = d.bodies[b.id];
      const top = def?.render.atmosphere?.topAltitude;
      if (!def || !top) continue;
      const t = Math.max(0, Math.min(1, (def.radius + top - v3.dist(point, b.rRoot)) / (0.5 * top)));
      depth = Math.max(depth, t * t * (3 - 2 * t));
    }
    return depth;
  };

  const sunInView = (camera: CameraState, dir: { x: number; y: number; z: number }, angularRadius: number, aspect: number): boolean => {
    const basis = cameraBasis(camera);
    const z = v3.dot(dir, basis.forward);
    if (z <= 0) return false;
    const tanY = Math.tan(camera.fovY / 2);
    const side = frustumTangents(tanY * aspect, tanY, lensShiftOf(camera));
    const m = Math.tan(angularRadius);
    const x = v3.dot(dir, basis.right) / z;
    const y = v3.dot(dir, basis.up) / z;
    return x < side.right + m && -x < side.left + m && y < side.top + m && -y < side.bottom + m;
  };

  /**
   * Every temporal sequence of the core back at its origin, and the features told (renderExact). With `step`
   * the frame index moves on by 2 to SEQUENCE_ALIGN + 1 frames, to EXACT_METER_FRAMES short of a multiple of
   * SEQUENCE_ALIGN (the start of a capture's lead-in; see SEQUENCE_ALIGN); without, the frames stay
   * consecutive. With `meterToo` false the exposure meter keeps what it has read: the frames of the capture
   * are rendered with the exposure metered over the lead-in.
   */
  const restartTemporal = (step: boolean, meterToo: boolean): void => {
    if (step) frameIndex = (Math.floor((frameIndex + 1 + EXACT_METER_FRAMES) / SEQUENCE_ALIGN) + 1) * SEQUENCE_ALIGN - EXACT_METER_FRAMES;
    sequenceStart = frameIndex;
    jitterIndex = 0;
    realTime = 0;
    historyReset = true;
    historyExposure = 0;
    historyCabinExposure = 0;
    // The first frame is its own predecessor, as the first frame of a session is.
    prevSnapshot = null;
    prevCamera = null;
    frameEpochs.reset();
    emissiveHints = [];
    litHints = [];
    meter.restartEmitterHold();
    meteredKind = null;
    cutAdapt = 0;
    shadows.restart();
    spotChooser.restart();
    if (meterToo) {
      meter.restart();
      evInitialised = false;
    }
    for (const f of features) (f as RenderFeature & TemporalFeature).resetTemporal?.();
  };

  // ------------------------------------------------------------------------------------------ render
  const render = (snapshot: SimSnapshot, camera: CameraState, observers: LodObserver[], realDt: number): void => {
    if (disposed) return;
    // A frame-exact capture is on screen, or being made: only its own frames are rendered.
    if (holding && !inExact) return;
    const now = performance.now();
    perf.beginFrame(now);
    perf.cpuBegin('core.render');
    perf.cpuBegin('core.frame');
    if (!prevSnapshot || !prevCamera) {
      prevSnapshot = snapshot;
      prevCamera = camera;
      historyReset = true;
    }
    // The origin of ROOT positions was replaced since the previous frame (a sphere-of-influence change of the
    // focus, another focus): the previous frame's snapshot and camera are read in the new frame, each as of
    // its own time, so that what is formed from the two frames (prevEyeOffset, the poses of one frame ago,
    // what a feature takes from frame.prevSnapshot) is what it would be had the origin always been the new
    // one: no step, no motion-vector spike. A frame that cannot be reached from the one last drawn (another
    // session) is the first frame of a new history.
    const frameChange = observeFrame(frameEpochs, snapshot.frame);
    if (frameChange.kind === 'drop') {
      prevSnapshot = snapshot;
      prevCamera = camera;
      historyReset = true;
    } else if (frameChange.kind === 'rebase' && prevSnapshot !== snapshot && !opts.debugNoFrameRebase) {
      const held = rebaseHeldAt(frameChange.rebase, snapshot.ut - prevSnapshot.ut);
      prevSnapshot = rebaseSnapshot(prevSnapshot, held);
      prevCamera = { ...prevCamera, positionRoot: rebasePoint(prevCamera.positionRoot, held) };
    }
    // The frame's bodies, by role (frame/bodies.ts): the focus system of the snapshot in id order, never "the
    // first bodies of the snapshot". The Hapke table has one row per frame body: written when the first
    // snapshot says which they are, and again whenever they are others (another system, another choice).
    const frameIds = frameBodyIds(snapshot, defs, camera.positionRoot);
    if (hapkeBodyIds === null || hapkeBodyIds.length !== frameIds.length || hapkeBodyIds.some((id, i) => id !== frameIds[i])) {
      hapkeBodyIds = frameIds;
      lighting.setBodies(defs, frameIds);
    }
    // The rings' light on their body's deck: each ringed frame body's table, computed again when the sun's
    // elevation over its ring plane has moved (lighting/ringshine.ts). Nothing for a frame without a ringed body.
    lighting.updateRingshine(defs, frameIds, snapshot, stages.ringshine);

    // The resolution limits follow the view: the cockpit has a minimum of its own (quality.ts resolutionLimits).
    if ((camera.kind === 'interior') !== limitsInterior) {
      limitsInterior = camera.kind === 'interior';
      applyQualityLimits();
    }
    // Governor and dynamic resolution (off while deterministic).
    if (deterministic || !governorOn) governor = { ...governor, qualityScale: 1, renderScale: governorCfg.renderScaleMax, cooldown: 0 };
    else if (frameIntervals) {
      const { intervalMs, cpuMs } = perf.lastFrame();
      governor = frameIntervals.step(governor, intervalMs, cpuMs, governorCfg);
    } else governor = governorStep(governor, perf.takeGpuMs(), governorCfg);
    const [rw, rh] = renderSizeFor(governor.renderScale);
    allocateTargets(rw, rh);
    post.resize(displayW, displayH);
    const T = targets!;
    if (context.getConfiguration()?.device !== device) context.configure({ device, format: gpu.canvasFormat, alphaMode: 'opaque' });

    // Camera, jitter, projection.
    const animate = !deterministic;
    if (animate) realTime += realDt;
    const jitterPx: [number, number] = post.temporal && jitterEnabled ? taaJitter(jitterIndex, jitterSequenceLength(rw / displayW)) : [0, 0];
    const projection = buildProjection(camera.fovY, rw, rh, jitterPx, lensShiftOf(camera));
    const view = mat4.viewRotation(camera.qViewToRoot);
    const basis = cameraBasis(camera);
    const prevEyeOffset = v3.sub(prevCamera.positionRoot, camera.positionRoot);
    // A pose for every body of the snapshot (bodyPose(id) serves them all: the sky's far images, a site's
    // body); `bodies`, the frame's own, are the chosen ones in the frame's order.
    const bodyById = new Map(buildBodyPoses(snapshot, prevSnapshot, camera, prevCamera, defs).map((b) => [b.id, b]));
    const bodies = frameIds.map((id) => bodyById.get(id)!);
    const vessels = buildVesselPoses(snapshot, prevSnapshot, camera, prevCamera);
    const resting = rest.update(snapshot);
    for (const v of vessels) v.atRest = resting.has(v.id);
    const sun = sunAt(camera.positionRoot, snapshot, defs);
    const sunVisibility = sunVisibilityAt(camera.positionRoot, snapshot, defs, sun);

    // Exposure: meter (histogram from a few frames ago), adapt, or take the override. The meter's sun is up as
    // far as the picture shows it where the disc is in the frame (the meter's own test against the depth, read
    // back with the histogram: request core-12, B07 - a terrain lower than the body's mean sphere shows the disc
    // before the sphere lets it up, a terrain higher than it hides the disc after), else by the spheres' exact
    // fraction. (Round picture-stability 1 took the larger of the two: where the terrain stands higher than the
    // sphere the sunlit ground beyond it was in the frame before the disc, and metered without a sun the frame
    // stayed at the dark floor and white. Since METER2 rule 8 that ground pulls the exposure by its own share; the
    // sphere's sun, which the picture does not show, put the frame near black for 13 s of a lunar sunrise from
    // orbit and moved the exposure 13 EV in a second as it crossed the sphere's limb.)
    const meterSunVisibility = stages.meterSunFromPicture ? (meter.discVisibility() ?? sunVisibility) : Math.max(sunVisibility, meter.discVisibility() ?? 0);
    const sunDiscInView = meterSunVisibility > 0 && sunInView(camera, sun.dirRoot, sun.angularRadius, rw / rh);
    // A camera in space meters with the sun's illuminance AFTER the air between it and the sun
    // (just over the limb that air leaves a few per cent; what is near the camera is lit by
    // the same light); with the disc in the frame that light is also a floor of the exposure. A camera inside
    // an atmosphere has the sun through its air as well, less what clear air under a high sun takes
    // (exposure.ts sunThroughAir: noon is unchanged, dawn is no longer exposed as noon).
    const inSpace = aboveEveryAtmosphere(camera.positionRoot, snapshot, defs);
    const air = atmosphereTransmittanceAlong(camera.positionRoot, sun.dirRoot, snapshot, defs);
    const sunAtCamera = sunThroughAir(sun.illuminance, 0.2126 * air[0] + 0.7152 * air[1] + 0.0722 * air[2], inSpace);
    const sunInFrame: number | undefined = inSpace && sunDiscInView ? sunAtCamera * meterSunVisibility : undefined;
    // Elevation of the sun over the ground under the camera (the bound from below under the sun).
    const below = nearestBody(camera.positionRoot, snapshot, defs);
    const sunElevationSin = below ? v3.dot(v3.normalize(v3.sub(camera.positionRoot, below.body.rRoot)), sun.dirRoot) : undefined;
    // (Rule 12, round picture-stability 9: a sunlit body, the disc or a told surface - what is lit whichever side the camera sees.)
    const litBodyInView = litObjectInView(snapshot, camera, bodies, [], rh, rw / rh) || sunDiscInView || litHints.length > 0;
    const metering = meter.evaluate({
      sunIlluminance: sunAtCamera,
      sunVisibility: meterSunVisibility,
      // The solar disc itself counts: a camera pointed at the unoccluded sun stops down to the daylight exposure.
      litObjectInView: litObjectInView(snapshot, camera, bodies, vessels, rh, rw / rh) || sunDiscInView,
      ...(stages.meterShadowOpens ? { shadowOpens: true, litBodyInView } : {}),
      // (Look 3 is look 2's meter: the long shoulder is a curve, not a rule of the exposure.)
      look: look === 1 ? 1 : 2,
      incidentBound,
      // (Rule 7's aim by night under the hue-true shoulder: round picture-stability 4, item 3; on in the game since round 5.)
      ...(stages.meterEmitterAim ? { emitterAim: true } : {}),
      // (Rule 9, the cabin's brightest tenth: round picture-stability 5.)
      ...(stages.meterCabinTenth ? { cabinTenth: true } : {}),
      // (Rule 11, an emitter that lights the scene may clip by two stops by night: round picture-stability 7.)
      ...(stages.meterEmitterLights ? { emitterLights: true } : {}),
      ...(sunInFrame !== undefined ? { sunInFrame } : {}),
      ...(sunElevationSin !== undefined ? { sunElevationSin } : {}),
      // Where the direct sun is nearly gone the sky is what lights the frame.
      skyInAir: inSpace ? 0 : depthInAir(camera.positionRoot, snapshot, defs),
      sunDirectShare: meterSunVisibility * (0.2126 * air[0] + 0.7152 * air[1] + 0.0722 * air[2]),
      kind: camera.kind,
      exposureCompensation: camera.exposureCompensation,
      minEv100: camera.minEv100,
      // What the features reported in the previous frame's prepare (this frame's hooks have not run yet). (The measurement
      // stage `meterLightsAssumed`, round picture-stability 7: the brightest exterior hint is taken for one that lights
      // the scene - the plume's flame on the night lift-off's pages, as request vfx-17 asks the effects to say.)
      emissive: stages.meterLightsAssumed ? assumeLights(emissiveHints) : emissiveHints,
      // A told sunlit surface (rule 10) and the sun that lights it: the star at the camera's distance with nothing in the way
      // (round picture-stability 8: `sunAtCamera` is 0 lux in a planet's shadow).
      ...(litHints.length > 0 ? { lit: litHints, sunUnoccluded: sun.illuminance } : {}),
    }, Math.min(realDt, 0.1), stages.meterTwoExposures);
    emissiveHints = [];
    litHints = [];
    // A change of view kind is a cut: the new shot's exposure, not an eye that adapts.
    const stepDt = Math.min(realDt, 0.1);
    if (meteredKind !== null && meteredKind !== camera.kind) cutAdapt = CUT_ADAPT_SECONDS;
    meteredKind = camera.kind;
    // A rig's exposure hint (CameraState.exposureHint) takes the place of the meter's target: the exposure
    // heads for the hint's target at the hint's rate, linearly in EV, and the meter keeps reading (its target
    // is where the exposure goes from when the hint ends). In the first frame it is on the hint's target.
    const hint = exposureHintOf(camera);
    evHint = hint;
    // A frame-exact capture holds what its lead-in frames metered (renderExact), or the hint's target.
    if (holdNext) {
      holdNext = false;
      evHeld = hint ? hint.targetEv100 : metering.targetEv100;
    }
    if (evOverride !== null) ev100 = evOverride;
    else if (evHeld !== null) ev100 = evHeld;
    else if (hint) ev100 = evInitialised ? followExposureHint(ev100, hint.targetEv100, hint.rateEvPerS, stepDt) : hint.targetEv100;
    else if (!evInitialised) ev100 = metering.targetEv100;
    else if (cutAdapt > 0) ev100 = meter.adaptAfterCut(ev100, metering.targetEv100, stepDt);
    else ev100 = meter.adapt(ev100, metering.targetEv100, stepDt);
    // Two exposures: in an interior view with the switch on the frame's exposure above is the
    // outside's, and the cabin's follows its own target by the interior law (a cut cuts both; a capture meters and holds
    // both). Everywhere else the cabin's exposure is the frame's, so a cut into the cockpit starts it where the frame's stood.
    twoNow = stages.meterTwoExposures && camera.kind === 'interior' && metering.cabin !== undefined;
    cabinTarget = twoNow ? metering.cabin!.targetEv100 : metering.targetEv100;
    outsideShare = twoNow ? (metering.outsideShare ?? 1) : 1;
    if (cabinHoldNext) {
      cabinHoldNext = false;
      cabinHeld = cabinTarget;
    }
    if (!twoNow) cabinEv100 = ev100;
    else if (cabinOverride !== null) cabinEv100 = cabinOverride;
    else if (cabinHeld !== null) cabinEv100 = cabinHeld;
    else if (!evInitialised) cabinEv100 = cabinTarget;
    else if (cutAdapt > 0) cabinEv100 = meter.adaptAfterCut(cabinEv100, cabinTarget, stepDt);
    else cabinEv100 = meter.adaptCabin(cabinEv100, cabinTarget, stepDt);
    // The outside of an interior view at its own exposure: at once in the first frame
    // and after a cut, with the cut's time constant while its window lasts, else over a quarter of a second.
    // (Not with two exposures: the outside has the frame's own.)
    const farTarget = camera.kind === 'interior' && !twoNow ? interiorFarGain(metering.farLevel, ev100, metering.farWeight) : 1;
    if (!evInitialised || evHeld !== null || camera.kind !== 'interior') farGain = farTarget;
    else farGain *= (farTarget / farGain) ** (1 - Math.exp(-stepDt / (cutAdapt > 0 ? CUT_ADAPT_TAU : FAR_GAIN_TAU)));
    cutAdapt = Math.max(0, cutAdapt - stepDt);
    evInitialised = true;
    const exposure = exposureFromEv100(ev100);
    const cabinExposure = twoNow ? exposureFromEv100(cabinEv100) : exposure;

    const vesselById = new Map(vessels.map((v) => [v.id, v]));
    const frame: FrameContext = {
      frameIndex,
      realTime,
      realDt,
      snapshot,
      prevSnapshot,
      camera,
      prevCamera,
      renderSize: [rw, rh],
      displaySize: [displayW, displayH],
      view,
      proj: projection.proj,
      projUnjittered: projection.projUnjittered,
      prevViewProj,
      prevEyeOffset,
      jitterPx,
      bodies,
      vessels,
      bodyPose(id) {
        const p = bodyById.get(id);
        if (!p) throw new Error(`FrameContext.bodyPose: unknown body "${id}"`);
        return p;
      },
      vesselPose: (id) => vesselById.get(id),
      sun: { dirRoot: sun.dirRoot, illuminance: sun.illuminance, color: sun.color, angularRadius: sun.angularRadius, bodyId: sun.bodyId },
      exposure,
      ev100,
      cabinExposure,
      cabinEv100: twoNow ? cabinEv100 : ev100,
      qualityScale: governor.qualityScale,
      observers,
      lights: [],
      frameBindGroup,
      animate,
    };
    frameContext = frame;
    perf.cpuEnd('core.frame');

    // Shadow cascades are planned before prepare so features can cull against them.
    const shadowTargets = runCpu('core.shadowPlan', () => shadows.update(frame, snapshot, camera, defs));

    // Material textures that have arrived are written here, a few pieces a frame (mesh/textureLoads.ts).
    runCpu('core.textures', () => textures.uploadFrame());

    for (const f of features) if (f.prepare) runCpu(`${f.id}.prepare`, () => f.prepare!(frame));

    // Frame uniforms are written after prepare (lights and cloud-shadow placement are registered there).
    perf.cpuBegin('core.uniforms');
    const shine = frameShine(frameIds, snapshot, defs, camera.positionRoot);
    // Spot lights that get a shadow map this frame (after prepare: the features have registered their lights).
    const spotTanY = Math.tan(camera.fovY / 2);
    const spotChosen = spotChooser.choose(frame.lights, { view, side: frustumTangents(spotTanY * (rw / rh), spotTanY, lensShiftOf(camera)) });
    const spotPasses = spotShadows.update(
      spotOverride
        ? spotOverride
            .map((i) => frame.lights[i])
            .filter((l): l is LocalLight => l !== undefined && l.kind === 'spot' && l.dirRelCam !== undefined)
            .slice(0, SPOT_SHADOW_MAX)
            .map((light, slot) => ({ light, slot }))
        : spotChosen,
    );
    const spotShadowIndex = new Map(spotPasses.map((p) => [p.light, p.index] as const));
    spotChoice = spotPasses.map((p) => ({ light: frame.lights.indexOf(p.light), slot: p.index }));
    const gridLights = chooseLights(frame.lights, { view, projection });
    const gridUnits = packLightGrid(lightGridF32, lightGridU32, gridLights, spotShadowIndex);
    if (gridUnits > 0) device.queue.writeBuffer(lightGridBuffer, 0, lightGridData, 0, gridUnits * 4);
    packFrameUniforms(frameF32, frameU32, frame, {
      lightCount: gridLights.length,
      projection,
      prevEyeOffset,
      basis,
      renderScale: governor.renderScale,
      sunVisibility,
      noiseOffset: animate ? [(frameIndex * 37) % BLUE_NOISE_SIZE, (frameIndex * 23) % BLUE_NOISE_SIZE] : cycleNoise ? [(jitterIndex * 37) % BLUE_NOISE_SIZE, (jitterIndex * 23) % BLUE_NOISE_SIZE] : [0, 0],
      cloudShadow,
      shine,
      defs,
      near: NEAR_PLANE,
      sequenceIndex: frameIndex - sequenceStart,
    });
    device.queue.writeBuffer(frameUniformBuffer, 0, frameUniformData);
    perf.cpuEnd('core.uniforms');

    const attribution = perfAttribution || (!deterministic && frameIndex % 64 === 32);
    const encoder = device.createCommandEncoder({ label: `frame ${frameIndex}` });

    // The reactive mask starts every frame at 0 (features draw into it in compositeAtmosphere / preTransparent).
    if (requires('post.reactive')) {
      encoder.beginRenderPass({ label: 'reactive.clear', colorAttachments: [{ view: ensureReactive(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }], timestampWrites: perf.gpuPass('core.reactive.clear') }).end();
    } else if (reactive) {
      reactive.destroy();
      reactive = null;
      resources.reset('post.reactive');
    }

    // 1. compute
    for (const f of features) if (f.compute) runCpu(`${f.id}.compute`, () => f.compute!(frame, encoder));

    // 2. sun shadow cascades (only those re-rendered this frame)
    for (const st of shadowTargets) {
      runRasterHook(
        encoder,
        'shadow',
        'drawShadow',
        (load, ts) => ({
          label: `shadow.layer${st.view.index}`,
          colorAttachments: [],
          depthStencilAttachment: { view: st.attachment, depthClearValue: 1, depthLoadOp: load ? 'load' : 'clear', depthStoreOp: 'store' },
          timestampWrites: perf.gpuPass(ts),
        }),
        (f, pass) => {
          pass.setBindGroup(1, st.bindGroup);
          f.drawShadow!(frame, pass, st.view);
        },
        attribution,
      );
    }
    // 2a. spot-light shadow maps: the core mesh system's casters
    for (const sp of spotPasses) {
      const pass = encoder.beginRenderPass({
        label: `shadow.spot${sp.index}`,
        colorAttachments: [],
        depthStencilAttachment: { view: sp.attachment, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
        timestampWrites: perf.gpuPass('core.spotShadows'),
      });
      pass.setBindGroup(0, frameBindGroup);
      pass.setBindGroup(1, sp.bindGroup);
      meshes.drawSpotShadows(pass, sp.viewProj, frameIndex);
      pass.end();
    }
    perf.counter('spotShadows', spotPasses.length);
    perf.counter('shadowCascades', shadows.current().length);
    perf.counter('shadowCascadesRendered', shadowTargets.length);

    // 3. G-buffer
    const color = (view_: GPUTextureView, load: boolean, clear: GPUColor = { r: 0, g: 0, b: 0, a: 0 }): GPURenderPassColorAttachment => ({ view: view_, clearValue: clear, loadOp: load ? 'load' : 'clear', storeOp: 'store' });
    runRasterHook(
      encoder,
      'gbuffer',
      'drawGBuffer',
      (load, ts) => ({
        label: 'gbuffer',
        colorAttachments: [color(T.views.albedo, load), color(T.views.normal, load), color(T.views.material, load), color(T.views.velocity, load), color(T.views.extra, load, { r: 0, g: 0.5, b: 0, a: 0 }), color(T.views.hdrAux, load)],
        depthStencilAttachment: { view: T.views.depth, depthClearValue: 0, depthLoadOp: load ? 'load' : 'clear', depthStoreOp: 'store' },
        timestampWrites: perf.gpuPass(ts),
      }),
      (f, pass) => f.drawGBuffer!(frame, pass),
      attribution,
    );

    // 3a. depth -> 'scene.depthOpaque'. Copies run between passes: perf.gpuGap times each as the gap between its
    // neighbours; the frame's sum is reported as 'core.copies'.
    encoder.copyTextureToTexture({ texture: T.depth }, { texture: T.depthOpaque }, [rw, rh]);
    perf.gpuGap('core.copies');

    // 4. AO + contact shadows, deferred lighting
    ao.run(encoder, frame, perf, frameBindGroup, T.views.normal, shadows.current()[0]?.capture.texelSize ?? 0, camera.kind === 'interior', qualityState.params('ambientOcclusion'));
    {
      const pass = encoder.beginRenderPass({
        label: 'lighting',
        colorAttachments: [color(T.views.hdr, false), color(T.views.sunLit, false)],
        depthStencilAttachment: { view: T.views.depth, depthReadOnly: true },
        timestampWrites: perf.gpuPass('core.lighting'),
      });
      pass.setBindGroup(0, frameBindGroup);
      lighting.draw(pass);
      pass.end();
    }

    // 4a. HDR -> 'scene.colorCopy' (only when a feature requires it)
    if (requires('scene.colorCopy')) {
      encoder.copyTextureToTexture({ texture: T.hdr }, { texture: ensureColorCopy('colorCopy') }, [rw, rh]);
      perf.gpuGap('core.copies');
    }

    // 5. forward water (no pass where no water is in the view: it would load and store two full-size targets for nothing)
    const hasWater = features.some((f) => f.drawWater && (f.hasWater?.() ?? true));
    if (hasWater) {
      runRasterHook(
        encoder,
        'water',
        'drawWater',
        (_load, ts) => ({
          label: 'water',
          colorAttachments: [color(T.views.hdr, true), color(T.views.velocity, true)],
          depthStencilAttachment: { view: T.views.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
          timestampWrites: perf.gpuPass(ts),
        }),
        (f, pass) => f.drawWater!(frame, pass),
        attribution,
      );
    }

    // 5a. depth -> 'scene.depth', min/max downsample -> 'scene.depthHalf'
    encoder.copyTextureToTexture({ texture: T.depth }, { texture: T.depthCopy }, [rw, rh]);
    perf.gpuGap('core.copies');
    {
      if (!depthHalfGroup || depthHalfSource !== T.views.depthCopy) {
        depthHalfSource = T.views.depthCopy;
        depthHalfGroup = device.createBindGroup({ label: 'core.depthHalf', layout: depthHalfLayout, entries: [{ binding: 0, resource: T.views.depthCopy }] });
      }
      const pass = encoder.beginRenderPass({ label: 'depthHalf', colorAttachments: [color(T.views.depthHalf, false)], timestampWrites: perf.gpuPass('core.depthHalf') });
      pass.setBindGroup(0, frameBindGroup);
      pass.setPipeline(depthHalfPipeline.get());
      pass.setBindGroup(1, depthHalfGroup);
      pass.draw(3);
      pass.end();
    }

    // 6. background where depth == 0
    if (features.some((f) => f.drawBackground)) {
      runRasterHook(
        encoder,
        'background',
        'drawBackground',
        (_load, ts) => ({
          label: 'background',
          colorAttachments: [color(T.views.hdr, true)],
          depthStencilAttachment: { view: T.views.depth, depthReadOnly: true },
          timestampWrites: perf.gpuPass(ts),
        }),
        (f, pass) => f.drawBackground!(frame, pass),
        attribution,
      );
    }

    // 7. atmosphere + clouds, 8. offscreen transparents (features create their own passes)
    for (const f of features) if (f.compositeAtmosphere) runCpu(`${f.id}.compositeAtmosphere`, () => f.compositeAtmosphere!(frame, encoder, T.views.hdr));
    for (const f of features) if (f.preTransparent) runCpu(`${f.id}.preTransparent`, () => f.preTransparent!(frame, encoder));

    // 8a. HDR -> 'scene.colorCopyTransparent' (only when required)
    if (requires('scene.colorCopyTransparent')) {
      encoder.copyTextureToTexture({ texture: T.hdr }, { texture: ensureColorCopy('colorCopyTransparent') }, [rw, rh]);
      perf.gpuGap('core.copies');
    }

    // 8b. exposure histogram of what is LIT: opaque geometry, water, atmosphere and clouds, before anything
    // that emits in front of them is drawn (a flame over the pad must not stop the camera down).
    // (Two exposures, request core-22: while the switch is on the pass sorts the cabin's samples by the material id, in
    // every view - an exterior view holds none - and takes their light at the cabin's exposure.)
    if (stages.meterHistogram) meter.run(encoder, frame, perf, frameBindGroup, T.views.hdr, T.views.depthCopy, T.views.sunLit, T.views.material, { twoExposures: stages.meterTwoExposures, cabinGain: cabinExposure / exposure }, stages.meterDisc);

    // 9. transparents
    if (features.some((f) => f.drawTransparent)) {
      runRasterHook(
        encoder,
        'transparent',
        'drawTransparent',
        (_load, ts) => ({
          label: 'transparent',
          colorAttachments: [color(T.views.hdr, true)],
          depthStencilAttachment: { view: T.views.depth, depthReadOnly: true },
          timestampWrites: perf.gpuPass(ts),
        }),
        (f, pass) => f.drawTransparent!(frame, pass),
        attribution,
      );
    }

    // 9a. what the effects drew, in the region of the largest emitter told to the meter this frame (round
    // picture-stability 3: METER2 rules 4 and 7 take an emitter's share and level from what is drawn), and the copy
    // of the frame's counts for the meter's readback.
    {
      let drawnRegion: DrawnRegion | null = null;
      let largest = 0;
      if (camera.kind !== 'interior' && stages.meterDrawn) {
        for (const h of emissiveHints) {
          if (h.region && h.coverage > largest) {
            largest = h.coverage;
            drawnRegion = h.region;
          }
        }
      }
      meter.afterTransparent(encoder, frame, perf, frameBindGroup, drawnRegion);
    }

    // 9b. the outside of an interior view at its own exposure (what lies beyond the cabin, the sky included).
    if (farGain < 0.999) {
      const pass = encoder.beginRenderPass({
        label: 'interiorFar',
        colorAttachments: [color(T.views.hdr, true)],
        depthStencilAttachment: { view: T.views.depth, depthReadOnly: true },
        timestampWrites: perf.gpuPass('core.interiorFar'),
      });
      farExposure.draw(pass, farGain);
      pass.end();
    }

    // 10. TAA / TAAU, bloom, tonemap; 11. LDR overlay
    const warp = snapshot.warp.factor;
    const viewTurn = 2 * Math.acos(Math.min(1, Math.abs(camera.qViewToRoot.x * prevCamera.qViewToRoot.x + camera.qViewToRoot.y * prevCamera.qViewToRoot.y + camera.qViewToRoot.z * prevCamera.qViewToRoot.z + camera.qViewToRoot.w * prevCamera.qViewToRoot.w)));
    const resolved = post.run(encoder, frame, perf, frameBindGroup, {
      hdr: T.views.hdr,
      velocity: T.views.velocity,
      depth: T.views.depthCopy,
      reset: historyReset || !stages.temporal,
      // rendering-design 2.4: fast view rotation or high warp halves the history weight.
      historyScale: viewTurn > (2 * Math.PI) / 180 || warp >= 50 ? 0.5 : 1,
      exposureRatio: historyExposure > 0 ? exposure / historyExposure : 1,
      cabinExposureRatio: historyCabinExposure > 0 ? cabinExposure / historyCabinExposure : historyExposure > 0 ? exposure / historyExposure : 1,
      material: T.views.material,
      reactive: resources.get('post.reactive'),
      cloudMotion: resources.get('clouds.motion'),
      bloomHistory: stages.bloomHistory,
      bloomClip: stages.bloomClip,
    });
    historyExposure = exposure;
    historyCabinExposure = cabinExposure;
    historyReset = false;
    const canvasView = context.getCurrentTexture().createView({ label: 'canvas' });
    runRasterHook(
      encoder,
      'overlay',
      'drawOverlay',
      (load, ts) => ({ label: 'tonemap+overlay', colorAttachments: [color(canvasView, load, { r: 0, g: 0, b: 0, a: 1 })], timestampWrites: perf.gpuPass(ts.replace('core.overlay', 'core.tonemap')) }),
      (f, pass) => f.drawOverlay!(frame, pass),
      attribution,
      (pass) => tonemap.draw(pass, resolved.color, resolved.bloom, { bloomMix: stages.bloom ? resolved.bloomMix : 0, sharpness: resolved.sharpness, dither: 1 }, { rects: resources.get('ui.scrimRects'), levels: resolved.scrimLevels }),
    );
    // The fade of a quality rebuild, over everything (setQuality).
    const fadeNow = fadeAlpha(now);
    if (fadeNow > 0) {
      const pass = encoder.beginRenderPass({ label: 'fade', colorAttachments: [color(canvasView, true)], timestampWrites: perf.gpuPass('core.fade') });
      pass.setBindGroup(0, frameBindGroup);
      pass.setPipeline(fadePipeline.get());
      pass.setBlendConstant({ r: fadeNow, g: fadeNow, b: fadeNow, a: fadeNow });
      pass.draw(3);
      pass.end();
    }

    perf.cpuEnd('core.render');
    perf.counter('renderWidth', rw);
    perf.counter('renderHeight', rh);
    perf.counter('ev100', ev100);
    const after = perf.resolve(encoder);
    device.queue.submit([encoder.finish()]);
    after?.();
    meter.afterSubmit();

    // History for the next frame's motion vectors: unjittered proj * view of this frame.
    prevViewProj = mat4.mul(projection.projUnjittered, view);
    prevSnapshot = snapshot;
    prevCamera = camera;
    frameIndex++;
    jitterIndex = deterministic ? jitterIndex + 1 : frameIndex;
  };

  const perfSnapshot = (): PerfSnapshot => perf.snapshot(governor.qualityScale, governor.renderScale);
  // window.__perf is computed on access (percentiles over the window are not free).
  Object.defineProperty(window, '__perf', { get: perfSnapshot, configurable: true });

  const readHdrPixels: CoreRenderer['readHdrPixels'] = async (target = 'hdr', rect) => {
    const texture = target === 'hdr' ? targets?.hdr : post.resolvedTexture();
    if (!texture) throw new Error('readHdrPixels: nothing has been rendered yet');
    const r = rect ?? { x: 0, y: 0, width: texture.width, height: texture.height };
    const raw = new Uint16Array(await readTexturePixels(device, texture, r, 8));
    const data = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = f16ToF32(raw[i]!);
    return { width: r.width, height: r.height, data };
  };

  const renderer: CoreRenderer = {
    context: ctx,
    core,
    resources,
    canvas,
    get frameContext() {
      return frameContext;
    },
    async addFeature(feature) {
      if (features.some((f) => f.id === feature.id)) throw new Error(`render core: duplicate feature id "${feature.id}"`);
      // Its settings are known before its init, so the init may register a rebuild and read its parameters.
      if (feature.quality) qualityState.register(feature.quality);
      await feature.init(ctx);
      featureSeq.set(feature, seq++);
      features.push(feature);
      sortFeatures();
      // From the first feature on the lighting pipeline is worth creating ahead, and again whenever a
      // feature has replaced a chunk it includes (a pipeline that is current costs nothing).
      lightingAhead = true;
      void warmCore().catch(() => {});
    },
    resize(w, h) {
      displayW = Math.max(1, Math.floor(w));
      displayH = Math.max(1, Math.floor(h));
      if (canvas.width !== displayW) canvas.width = displayW;
      if (canvas.height !== displayH) canvas.height = displayH;
      historyReset = true;
      applyQualityLimits();
    },
    setQuality(profile: ResolutionProfile): Promise<void> {
      const run = async (): Promise<void> => {
        const change = qualityState.set(profile);
        applyQualityLimits(true);
        if (change.rebuild.length === 0) return;
        if (deterministic) {
          await qualityState.rebuild(change.rebuild);
          return;
        }
        // Out over FADE_OUT_S, the rebuilds while the frame is dark, in over FADE_IN_S: 1 s in all.
        const f = { start: performance.now(), outS: FADE_OUT_S, inFrom: null as number | null, inS: FADE_IN_S };
        fade = f;
        await new Promise<void>((resolve) => setTimeout(resolve, 1000 * FADE_OUT_S));
        try {
          await qualityState.rebuild(change.rebuild);
        } finally {
          f.inFrom = performance.now();
          await new Promise<void>((resolve) => setTimeout(resolve, 1000 * FADE_IN_S));
          if (fade === f) fade = null;
        }
      };
      // Pending from the call to the end of its fade: a capture that asks isIdle() meanwhile is told to wait.
      qualityPending++;
      const done = (): void => void qualityPending--;
      qualityQueue = qualityQueue.then(run, run);
      qualityQueue.then(done, done);
      return qualityQueue;
    },
    governorState(): GovernorReport {
      const g = { on: governorOn && !deterministic, qualityScale: governor.qualityScale, renderScale: governor.renderScale, renderScaleMin: governorCfg.renderScaleMin, renderScaleMax: governorCfg.renderScaleMax, budgetMs: governorCfg.budgetMs, gpuMs: governor.smoothedMs };
      return { ...g, atFloor: g.on && atFloor({ ...g, qualityMin: governorCfg.qualityMin }) };
    },
    render,
    isIdle() {
      // (Pipelines that are being created ahead count as compilations: shaders.warm.) A quality change that
      // has not finished (queued, fading out or in, rebuilding) is work in progress too.
      if (shaders.pendingCompilations() > 0 || !meshes.isIdle() || qualityPending > 0) return false;
      return features.every((f) => (f.isIdle ? f.isIdle() : true));
    },
    perfSnapshot,
    readHdrPixels,
    async readHdrStats(target = 'hdr') {
      const px = await readHdrPixels(target);
      let max = 0;
      let sum = 0;
      let nan = 0;
      const d = px.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i]!;
        const g = d[i + 1]!;
        const b = d[i + 2]!;
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nan++;
          continue;
        }
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (l > max) max = l;
        sum += l;
      }
      return { maxLuminance: max, meanLuminance: sum / Math.max(1, d.length / 4 - nan), nanPixels: nan };
    },
    async readDepth() {
      if (!targets) throw new Error('readDepth: nothing has been rendered yet');
      const { width, height } = targets;
      return { width, height, data: new Float32Array(await readTexturePixels(device, targets.depthCopy, { x: 0, y: 0, width, height }, 4)) };
    },
    async readVelocity() {
      if (!targets) throw new Error('readVelocity: nothing has been rendered yet');
      const { width, height } = targets;
      const raw = new Uint16Array(await readTexturePixels(device, targets.velocity, { x: 0, y: 0, width, height }, 4));
      const data = new Float32Array(raw.length);
      for (let i = 0; i < raw.length; i++) data[i] = f16ToF32(raw[i]!);
      return { width, height, data };
    },
    setDeterministic(on, o) {
      const cycle = on && Boolean(o?.cycleNoise);
      if (deterministic === on && cycleNoise === cycle) return;
      deterministic = on;
      cycleNoise = cycle;
      jitterIndex = 0;
      historyReset = true;
      // (In deterministic mode the meter reads every frame's counts at once, whatever its readback's knobs: round picture-stability 4.)
      meter.setLive(!on);
      if (!on) {
        // The hold of a frame-exact capture ends with deterministic mode; the exposure adapts again.
        exactRun++;
        holding = false;
        holdNext = false;
        evHeld = null;
        cabinHoldNext = false;
        cabinHeld = null;
      }
    },
    setExposureOverride(ev) {
      evOverride = ev;
    },
    setCabinExposureOverride(ev) {
      cabinOverride = ev;
    },
    setContactShadow(params) {
      ao.setContact(params);
    },
    contactShadow: () => ({ ...ao.contact }),
    contactShader: ao.shader,
    look,
    setShadowDebug(flags) {
      shadows.debugFlags = flags >>> 0;
    },
    setJitter(enabled) {
      jitterEnabled = enabled;
    },
    get holding() {
      return holding;
    },
    exactInfo: () => exactBusy,
    async renderExact(frames, renderFrame) {
      if (!deterministic) throw new Error('render core: renderExact needs deterministic mode (setDeterministic(true)) with the presentation time frozen');
      if (!Number.isInteger(frames) || frames < 1) throw new Error(`render core: renderExact(${frames}): a whole number of frames, at least 1`);
      const run = ++exactRun;
      holding = true;
      holdNext = false;
      evHeld = null;
      cabinHoldNext = false;
      cabinHeld = null;
      const exact = (): void => {
        inExact = true;
        try {
          renderFrame();
        } finally {
          inExact = false;
        }
      };
      const taken = (): ExactFrame => ({ frames: 0, idle: false, renderScale: governor.renderScale });
      try {
        // Reads of frames before the capture arrive first (the meter takes three at a time).
        await meter.settled();
        if (run !== exactRun) return taken();
        // 1. The exposure of the capture: from nothing, each frame metered with the histogram of the one
        // before and applied at once, which is the value the scene settles at; then held. The first round
        // follows the one step in the frame index; a round that ends with a feature at work (the step is a
        // cut to some: the terrain fades its tiles in again) is followed by the rest of its block of
        // SEQUENCE_ALIGN frames and another round, the frames consecutive from here on.
        let rounds = 0;
        let busyLeadIn: string[] = [];
        for (;;) {
          restartTemporal(rounds === 0, true);
          for (let i = 0; i < EXACT_METER_FRAMES; i++) {
            evInitialised = false;
            exact();
            await meter.settled();
            if (run !== exactRun) return taken();
          }
          rounds++;
          const b = busy();
          if (rounds === 1) busyLeadIn = b;
          if (b.length === 0 || rounds >= EXACT_SETTLE_ROUNDS) break;
          while ((frameIndex + EXACT_METER_FRAMES) % SEQUENCE_ALIGN !== 0) {
            exact();
            await meter.settled();
            if (run !== exactRun) return taken();
          }
        }
        if (evOverride === null) holdNext = true;
        // (Two exposures: the cabin's is metered and held as well, unless it is pinned.)
        if (cabinOverride === null) cabinHoldNext = true;
        // 2. Exactly `frames` frames from the origin of every sequence, in this task. No step: the frame
        // index stands at a multiple of SEQUENCE_ALIGN. Who is at work is asked BEFORE the restart: between
        // its `resetTemporal` and its next frame a feature may stand at an origin that its own `isIdle`
        // calls busy (the terrain's level ranges are at 0 until the next selection snaps them), and that is
        // the restart, not work the capture would cut short. (Seen once the integration lab's wrapper let
        // `resetTemporal` through, request atmosphere-clouds-12: every capture there was "busy before".)
        const busyBefore = busy();
        restartTemporal(false, false);
        const first = frameIndex;
        for (let i = 0; i < frames; i++) exact();
        const rendered = frameIndex - first;
        const busyAfter = busy();
        exactBusy = { busyBefore, busyAfter, rounds, busyLeadIn };
        const idle = busyBefore.length === 0 && busyAfter.length === 0;
        if (!idle) {
          // Not the reference frame: the page renders on (held, the work that makes it busy could not finish).
          holding = false;
          holdNext = false;
          evHeld = null;
          cabinHoldNext = false;
          cabinHeld = null;
          return { frames: rendered, idle, renderScale: governor.renderScale };
        }
        // 3. The held frame is on screen after the frame that follows its submission has been composited.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        if (run !== exactRun) return taken();
        return { frames: rendered, idle, renderScale: governor.renderScale };
      } catch (e) {
        if (run === exactRun) {
          holding = false;
          holdNext = false;
          evHeld = null;
          cabinHoldNext = false;
          cabinHeld = null;
        }
        throw e;
      }
    },
    meterInput: () => meter.inputSnapshot(),
    spotShadowChoice: () => spotChoice.map((c) => ({ ...c })),
    setSpotShadowOverride(lights) {
      spotOverride = lights ? [...lights] : null;
    },
    exposureInfo() {
      const m = meter.last();
      return { ev100, targetEv100: m.targetEv100, exposure: exposureFromEv100(ev100), litFraction: m.litFraction, histogramWeight: m.histogramWeight, evPrior: m.evPrior, evHistogram: m.evHistogram, outsideFraction: m.outsideFraction, evOutside: m.evOutside, outsideWeight: m.outsideWeight, sunlitFloor: m.sunlitFloor, incident: m.incident, incidentEv: m.incidentEv, farGain, farLevel: m.farLevel, farWeight: m.farWeight, twoExposures: twoNow, cabinEv100: twoNow ? cabinEv100 : ev100, cabinTargetEv100: cabinTarget, outsideShare, cabinOverride, sunVisibility: meter.lastSunVisibility(), override: evOverride, hint: evHint };
    },
    async warm(options) {
      // (A stage the host did not end ends here: what was noted is created now.)
      shaders.release();
      if (!pipelineWarm) return;
      lightingAhead = true;
      await warmCore();
      if (options?.first) await shaders.warmedOnly(options.first);
      else await shaders.warmed();
    },
    stageBegins() {
      shaders.hold();
      // The lighting is noted from now on: its creation begins with the host's word, not behind a start.
      lightingAhead = true;
      void warmCore().catch(() => {});
    },
    stageRegistered() {
      shaders.release();
    },
    lightingForm: lighting.form,
    lightingProbe: (form) => lighting.probe(form),
    resetPerf: () => perf.reset(),
    setPerfAttribution(on) {
      perfAttribution = on;
    },
    setGovernor(on) {
      governorOn = on;
    },
    onGpuFrame(fn) {
      perf.setFrameListener(fn);
    },
    passStats: () => perf.passStats(),
    featureOrder: () => features.map((f) => f.id),
    dispose() {
      disposed = true;
      for (const f of features) f.dispose?.();
    },
  };

  if (pipelineWarm) {
    // The core's pipelines are created from here on, all at once, on the browser's worker threads
    // (they were compiled one after the other on the main thread, the mesh and lighting
    // pipelines inside the first frame). Not awaited: the features start meanwhile, `renderer.warm()` waits
    // for all of it, and a frame that comes first builds what is missing as before.
    void warmCore().catch(() => {});
  } else {
    // As before: the post pipelines now (shader errors surface before the first frame), the rest on first use.
    for (const t of [...tonemap.pipelines(), ...ao.pipelines(), ...post.pipelines(), ...meter.pipelines()]) t.get();
  }
  // How long the renderer took to create, in the page's performance timeline (the load timeline reads it).
  performance.measure('render-core.create', { start: createdFrom, end: performance.now() });
  // A handle for measurements on any page, the app's included (`coredebug=1` in the page's address): the
  // renderer's read-outs and the display level (0..255) of a pre-exposed grey under the curve in use.
  if (pageQuery.get('coredebug') === '1') {
    const handle: CoreDebugHandle = {
      renderer,
      look,
      displayLevel: (preExposed) => 255 * srgbEncode(Math.min(Math.max(displayLinear([preExposed, preExposed, preExposed], handle.look)[1], 0), 1)),
      setLook: (l) => {
        tonemap.setLook(l);
        handle.look = l;
      },
      setIncidentBound: (on) => {
        incidentBound = on;
      },
      get incidentBound() {
        return incidentBound;
      },
      setStages: (s) => {
        if (s.bloom !== undefined) stages.bloom = s.bloom;
        if (s.temporal !== undefined) stages.temporal = s.temporal;
        if (s.bloomHistory !== undefined) stages.bloomHistory = s.bloomHistory;
        if (s.bloomClip !== undefined) stages.bloomClip = s.bloomClip;
        if (s.meterSunFromPicture !== undefined) stages.meterSunFromPicture = s.meterSunFromPicture;
        if (s.meterDisc !== undefined) stages.meterDisc = s.meterDisc;
        if (s.meterHistogram !== undefined) stages.meterHistogram = s.meterHistogram;
        if (s.meterDrawn !== undefined) stages.meterDrawn = s.meterDrawn;
        if (s.meterEmitterAim !== undefined) stages.meterEmitterAim = s.meterEmitterAim;
        if (s.meterCabinTenth !== undefined) stages.meterCabinTenth = s.meterCabinTenth;
        if (s.meterEmitterLights !== undefined) stages.meterEmitterLights = s.meterEmitterLights;
        if (s.meterLightsAssumed !== undefined) stages.meterLightsAssumed = s.meterLightsAssumed;
        if (s.ringshine !== undefined) stages.ringshine = s.ringshine;
        if (s.meterTwoExposures !== undefined) stages.meterTwoExposures = s.meterTwoExposures;
        if (s.meterShadowOpens !== undefined) stages.meterShadowOpens = s.meterShadowOpens;
        if (s.meterReadback !== undefined) {
          stages.meterReadback = s.meterReadback;
          meter.setReadback({ on: s.meterReadback });
        }
        return { ...stages };
      },
      setMeterReadback: (r) => meter.setReadback(r),
      compileErrors: async (wgsl) => {
        const info = await device.createShaderModule({ label: 'core.compileCheck', code: shaders.expand('core.compileCheck', wgsl).code }).getCompilationInfo();
        return info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`);
      },
    };
    (globalThis as unknown as { __core?: CoreDebugHandle }).__core = handle;
  }
  return renderer;
}
