/**
 * The terrain feature's quality setting (frontend-ux 9.4), live:
 *  - terrain: the on-screen size of a terrain quad that the level-of-detail selection aims at, px (the
 *    feature's `lodK`): larger quads, fewer triangles and tiles. Ultra = 8, the value before the setting.
 * Cost model measured on the reference GPU (RTX 5090, 2560 x 1440, attribution mode, every other setting at Ultra), in the lift-off: the terrain follows the internal resolution almost linearly (its
 * level of detail is chosen per pixel of the render height as well).
 *
 * The brief's second parameter of this row, "rock density", was built as a factor on the smallest rock drawn,
 * measured and TAKEN OUT (second fix round, 2026-12-01): in the densest rock field near the launch site, at
 * eye height, the WHOLE rock field costs 0.235 ms of a 5.21 ms frame (42,841 instances; 2.1 % of the
 * governor's budget), so a level that still drew 60 % of them could save 0.09 ms at most, and a rock is a
 * collision body that a lower level would then not show. The numbers are in the hand-off (section 11).
 */
import type { FeatureQualityDecl } from '@/core/contracts/render';

export const TERRAIN_QUALITY: FeatureQualityDecl = {
  featureId: 'terrain',
  settings: [
    {
      id: 'terrain',
      label: 'Terrain detail',
      levels: [
        { name: 'low', params: { pxPerQuad: 14 } },
        { name: 'medium', params: { pxPerQuad: 11 } },
        { name: 'high', params: { pxPerQuad: 9 } },
        { name: 'ultra', params: { pxPerQuad: 8 } },
      ],
      apply: 'live',
      costModel: { exponent: 0.93, ratios: { low: 0.83, medium: 0.88, high: 0.98, ultra: 1 }, constantMs: 0 },
      weight: 3,
    },
  ],
};
