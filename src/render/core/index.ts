/**
 * Public API of the render core. Other packages import ONLY from '@/render/core' (this file) and
 * '@/render/core/lab' (lab pages). docs/RENDER_API.md is the manual.
 */
export { createRenderer, EXACT_METER_FRAMES, EXACT_SETTLE_ROUNDS, SEQUENCE_ALIGN, type CoreRenderer, type ExactInfo, type ExposureInfo, type HdrPixels, type RendererOptions } from './renderer';
export { SUN_LIT_FORMAT } from './lighting/deferred';
export { CONTACT_SHADOW_DEFAULT, CONTACT_SHADOW_LEGACY, type ContactShader, type ContactShadowParams } from './lighting/ao';
export { coreOf, type CoreApi, type FullscreenPipelineDesc, type ManagedTarget, type TemporalFeature } from './coreApi';
export { atFloor, CORE_QUALITY, governorBudgetMs, NATIVE_PIXEL_CAP, paramsAt, QUALITY_LEVELS, renderScaleCap, resolutionLimits, type CoreQuality, type GovernorReport, type GovernorRule, type QualityChange, type QualitySetting, type RegisteredSetting, type ResolutionProfile } from './quality';
export type { GpuFrameRecord } from './perf';
export { createSceneBindings, type SceneBindings, type SceneBindingSet } from './sceneBindings';
export { createShaderLibrary, type CoreShaderLibrary, type ShaderLibraryOptions, type Tracked } from './shaders/library';
export { addFullscreenPipeline, PipelineSet, type AddPipeline, type ModuleOf } from './shaders/pipelineSet';
export type { CoreSharedResources } from './resources';
export { SHADOW_UNIFORM_BYTES } from './resources';
export { instanceRows } from './mesh/instanceRows';
export { MAX_BODIES, MAX_LIGHTS, SHINE_PER_RECEIVER, SHINE_RECEIVERS } from './frame/limits';
export { BLUE_NOISE_SIZE, BODY_FLAG, SHADOW_SOFTNESS_MAX_M, SHADOW_SOFTNESS_MIN_M, decodeShadowSoftness, encodeShadowSoftness } from './shaders/chunksFrame';
export { SHADOW_MAX_CASCADES } from './shaders/chunksLighting';
export { BODY_UNIFORM_FLOATS, FRAME_UNIFORM_FLOATS, OFFSET as FRAME_UNIFORM_OFFSET, type CloudShadowFar, type CloudShadowNear, type CloudShadowParams } from './frame/uniforms';
export { LIGHT_GRID_FLOATS, LIGHT_GRID_OFFSET, LIGHT_MASK_WORDS, LIGHT_UNIFORM_FLOATS, chooseLights, lightReach, lightScore, lightSlice, packLightGrid, type GridLight, type LightReach, type LightView } from './frame/lightGrid';
export { focusSystem, frameBodyIds } from './frame/bodies';
export {
  atmosphereTransmittanceAlong,
  buildProjection,
  cameraBasis,
  discVisibleFraction,
  frameShine,
  frustumTangents,
  halton,
  lambertSpherePhase,
  lensShiftOf,
  nearestBody,
  planetshineAt,
  shineVisibleFraction,
  sunAt,
  sunVisibilityAt,
  taaJitter,
  type Projection,
  type ShineLight,
  type SunInfo,
} from './frame/math';
export {
  DEFAULT_LOD_PIXELS,
  INSTANCE_FLOATS,
  LOD_FADE_BAND,
  instanceInFrame,
  type InstanceLook,
  type MeshBatch,
  type MeshInstance,
  type MeshSystem,
  type ModelHandle,
  type ModelOptions,
  type ParentPose,
} from './mesh/meshSystem';
export type { ProceduralTexture } from './mesh/textures';
export type { TextureFrameWrite, TextureUploadFrame, TextureUploadStats } from './mesh/textureLoads';
export { TEXTURE_UPLOAD_BYTES_PER_FRAME } from './mesh/textureLoads';
export { boxMesh, cylinderMesh, planeMesh, sphereMesh, triangleCount } from './mesh/primitives';
export { CASCADE_RADII, MAX_CASCADES } from './shadows/cascadeMath';
export { blackbodyRadiance } from './mesh/blackbody';
export { EV_DARK_FLOOR, EV_MAX, EV_MIN, EXPOSURE_K, MID_GREY, exposureFromEv100, exposureHintOf, ev100ForMidGrey, followExposureHint, sunny16Ev, sunThroughAir } from './post/exposure';
export { BLOOM_CLIP, BLOOM_CLIP_STOPS } from './post/postProcess';
export { DEFAULT_GOVERNOR, governorRetarget, governorRuleOf, governorStep, initialGovernorState, predictAtQuality, predictAtScale, type GovernorConfig, type GovernorRuleConfig, type GovernorState } from './post/governor';
export { SCRIM_LEVELS, packScrimRects, scrimCoverage, scrimLevelIndices, scrimLevelOf, scrimScissors, writeScrimRects, type ScrimScissor, type UiScrimRect } from './post/scrim';
export { MipGenerator, createSolidTexture, createTextureChecked, f16ToF32, f32ToF16, mipCount, readTexturePixels } from './util/gpu';
