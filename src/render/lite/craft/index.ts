/**
 * Craft, sites, flames and the cockpit for the lite renderer. A chunk of its own behind the first one: the generators of every part
 * are not needed for a sky, a ground and a sea, which can be on the screen while this arrives.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderFeature } from '@/core/contracts/render';
import type { MfdPainter } from '@/core/contracts/ui';
import { createSiteFeature, type SiteFeature } from '../../vehicle/siteFeature';
import { createVesselVisualFeature, type VesselVisualFeature } from '../../vehicle/vesselFeature';
import type { LiteRenderer } from '../renderer';
import { createLiteCabinFeature, type CabinSource, type LiteCabinFeature } from './cabin';
import { createLiteEffectsFeature, type EffectsOptions, type LiteEffectsFeature } from './effects';
import { liteModelSource } from './models';
import type { ModelSource } from '../../vehicle/modelSource';

export interface LiteCraftOptions extends EffectsOptions {
  painter: MfdPainter;
  /** Where geometry is built; default: workers. */
  models?: ModelSource;
  cabins?: CabinSource;
}

export interface LiteCraft {
  vessels: VesselVisualFeature;
  site: SiteFeature;
  effects: LiteEffectsFeature;
  cabin: LiteCabinFeature;
  /** In the order they are added. */
  list: RenderFeature[];
}

export function createLiteCraft(renderer: LiteRenderer, defs: DefLibrary, options: LiteCraftOptions): LiteCraft {
  const models = liteModelSource(defs, options.models);
  const vessels = createVesselVisualFeature({ models });
  const site = createSiteFeature({ models });
  const effects = createLiteEffectsFeature(renderer, options);
  const cabin = createLiteCabinFeature(renderer, defs, options.painter, options.cabins);
  return { vessels, site, effects, cabin, list: [vessels, site, effects, cabin] };
}

export { buildLiteCabin, type LiteCabin } from './cabinMesh';
export type { LiteCabinFeature } from './cabin';
export type { LiteEffectsFeature } from './effects';
