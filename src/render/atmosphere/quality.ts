/**
 * The atmosphere feature's quality settings, both live (read every frame):
 *  - clouds: the samples a cloud ray may take before its steps grow (clouds.ts `stepBudget`), before the governor's
 *    quality scale; how many times longer than the definition says its steps are (from 1.5 on the march also lights
 *    clouds with fewer samples and trusts its distances further: `cloudCoarse` of the shaders); and the rings of the low clouds round
 *    the eye (cloudField.ts `configure`): texels along a side, size of the finest (m), how many;
 *  - atmosphere: the samples of a shell that fills the view (select.ts `baseSteps`).
 * Cost models measured on the reference GPU (RTX 5090, 2560 x 1440, every other setting at Ultra), the
 * clouds' in the mean of sixteen views from the sea to orbit, the air's in the lift-off. The cloud march barely
 * follows the internal resolution (its fresh samples are a quarter of the pixels, its shadow maps have sizes of their own).
 */
import type { FeatureQualityDecl } from '@/core/contracts/render';

export const ATMOSPHERE_QUALITY: FeatureQualityDecl = {
  featureId: 'atmosphere',
  settings: [
    {
      id: 'clouds',
      label: 'Clouds',
      levels: [
        { name: 'low', params: { steps: 18, stride: 2.15, sheetPixelM: 77, sheetRiseM: 24000, ringSize: 256, ringTexelM: 50, rings: 4 } },
        { name: 'medium', params: { steps: 18, stride: 1.55, sheetPixelM: 77, sheetRiseM: 24000, ringSize: 352, ringTexelM: 50, rings: 4 } },
        { name: 'high', params: { steps: 70, stride: 1.2, sheetPixelM: 77, sheetRiseM: 24000, ringSize: 1024, ringTexelM: 25, rings: 5 } },
        { name: 'ultra', params: { steps: 100, stride: 1, sheetPixelM: 220, sheetRiseM: 40000, ringSize: 1024, ringTexelM: 25, rings: 5 } },
      ],
      apply: 'live',
      costModel: { exponent: 0.1, ratios: { low: 0.57, medium: 0.59, high: 0.9, ultra: 1 }, constantMs: 0 },
      weight: 5,
    },
    {
      id: 'atmosphere',
      label: 'Atmosphere',
      levels: [
        { name: 'low', params: { steps: 12 } },
        { name: 'medium', params: { steps: 16 } },
        { name: 'high', params: { steps: 20 } },
        { name: 'ultra', params: { steps: 24 } },
      ],
      apply: 'live',
      costModel: { exponent: 0.55, ratios: { low: 0.77, medium: 0.85, high: 0.92, ultra: 1 }, constantMs: 0 },
      weight: 3,
    },
  ],
};
