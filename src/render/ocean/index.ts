/**
 * Public API of the ocean package: the render feature, its tunables and its CPU helpers.
 */
export { createOceanFeature, OCEAN_FEATURE_ID, type OceanDebug, type OceanFeature, type OceanSurfaceSample } from './oceanFeature';
export { coxMunkVariance, GGX_KAPPA, oceanRoughnessField, oceanTunables, type OceanTunables } from './params';
export { nearFieldValue, packNearField, type OceanNearFieldValue } from './nearField';
export { physicsWaterHeight } from './vessels';
