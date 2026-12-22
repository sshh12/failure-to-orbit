/**
 * The atmosphere feature's quality settings, both live (read every frame):
 *  - clouds: the step budget of a cloud ray (clouds.ts `stepBudget`), before the governor's quality scale; the
 *    steps of a lower level are longer by as much as its budget is smaller;
 *  - atmosphere: the samples of a shell that fills the view (select.ts `baseSteps`).
 * Cost models measured on the reference GPU (RTX 5090, 2560 x 1440, every other setting at Ultra), in the
 * lift-off: the cloud march barely follows the internal resolution (its fresh samples are a quarter of the
 * pixels, its shadow maps have sizes of their own).
 */
import type { FeatureQualityDecl } from '@/core/contracts/render';

export const ATMOSPHERE_QUALITY: FeatureQualityDecl = {
  featureId: 'atmosphere',
  settings: [
    {
      id: 'clouds',
      label: 'Clouds',
      levels: [
        { name: 'low', params: { steps: 40 } },
        { name: 'medium', params: { steps: 56 } },
        { name: 'high', params: { steps: 72 } },
        { name: 'ultra', params: { steps: 96 } },
      ],
      apply: 'live',
      costModel: { exponent: 0.1, ratios: { low: 0.75, medium: 0.84, high: 0.91, ultra: 1 }, constantMs: 0 },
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
