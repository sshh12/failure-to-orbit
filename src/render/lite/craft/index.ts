/**
 * Craft, sites, flames and the cockpit for the lite renderer. A chunk of its own behind the first one: how every part moves is not
 * needed for a sky, a ground and a sea, which can be on the screen while this arrives.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { PbrMaterialDef, RenderFeature } from '@/core/contracts/render';
import type { MfdPainter } from '@/core/contracts/ui';
import type { Vec3Tuple } from '@/core/math/vec3';
import { LookStore, type LookSource } from '../../shared/looks';
import type { PlaceLimits } from '../../shared/placeThings';
import { registerCoarseTextures } from '../../vehicle/materials';
import { sharedModelSource, type ModelSource } from '../../vehicle/modelSource';
import { coreOf } from '../../core/coreApi';
import type { LiteRenderer } from '../renderer';
import { createLiteCabinFeature, type CabinSource, type LiteCabinFeature } from './cabin';
import { createLiteEffectsFeature, type EffectsOptions, type LiteEffectsFeature } from './effects';
import { GeneratedLooks, materialOf } from './generated';
import { createLitePads, onGround, type LitePads } from './pads';
import { ThingDrawer } from './things';
import { createLiteVessels, type LiteVessels } from './vessels';

/** Of a frame's 0.4 million triangles the ground has the rest. A phone shows no more than a few things as near as one can stand. */
const CRAFT: PlaceLimits = { nearest: 4, triangles: 115_000 };
const PADS: PlaceLimits = { nearest: 3, triangles: 80_000 };

export interface LiteCraftOptions extends EffectsOptions {
  painter: MfdPainter;
  /** Where geometry is built; default: workers. */
  models?: ModelSource;
  cabins?: CabinSource;
  /** Where looks are had before one is made here: packs (`packLooks`). */
  looks?: LookSource;
}

export interface LiteCraft {
  vessels: LiteVessels;
  site: LitePads;
  effects: LiteEffectsFeature;
  cabin: LiteCabinFeature;
  /** In the order they are added. */
  list: RenderFeature[];
}

export function createLiteCraft(renderer: LiteRenderer, defs: DefLibrary, options: LiteCraftOptions): LiteCraft {
  const { meshes } = renderer;
  const report = (message: string): void => coreOf(renderer.context).reportError(message);
  registerCoarseTextures(meshes);
  const generated = new GeneratedLooks(defs, options.models ?? sharedModelSource(defs), report);
  const looks = new LookStore([...(options.looks ? [options.looks] : []), generated], report);
  const tones = new Map<string, Vec3Tuple | null>();
  const onSite = new Map<string, PbrMaterialDef>();
  const material = (id: string, ground: string): PbrMaterialDef => {
    if (ground === '') return materialOf(id);
    const key = `${ground}|${id}`;
    let def = onSite.get(key);
    if (!def) onSite.set(key, (def = onGround(materialOf(id), tones.get(ground) ?? null)));
    return def;
  };
  const drawer = (label: string, limits: PlaceLimits): ThingDrawer => new ThingDrawer(label, meshes, looks, generated, limits, material);
  const vessels = createLiteVessels(defs, looks, generated, drawer('vehicle', CRAFT));
  const site = createLitePads(defs, renderer.context.assetsUrl, looks, generated, drawer('site', PADS), meshes, tones, report);
  const effects = createLiteEffectsFeature(renderer, options);
  const cabin = createLiteCabinFeature(renderer, defs, options.painter, options.cabins);
  return { vessels, site, effects, cabin, list: [vessels, site, effects, cabin] };
}

export { buildLiteCabin, type LiteCabin } from './cabinMesh';
export type { LiteCabinFeature } from './cabin';
export type { LiteEffectsFeature } from './effects';
