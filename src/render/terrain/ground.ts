/**
 * What a placement on the ground (the rock field, the ground cover) may know of the ground under an observer
 * before it asks the height authority for anything.
 *
 * The authority serves bodies lazily: a body that no slot holds has NO HEIGHTS, only bounds, and every
 * synchronous query of it throws `TerrainNotLoadedError` (src/core/contracts/terrain.ts). The terrain itself is
 * drawn from its tiles and needs no height of the authority; what stands on it does. So, in this order:
 *  - an observer further above the TOP of the body's elevation range than the placement reaches has no ground
 *    within reach whatever the heights are: nothing is asked (the menu's orbit, every coast);
 *  - within that distance of the top, a body that is not loaded has nothing placed on it yet: nothing is asked,
 *    and the caller places what belongs there in the frame that finds the body loaded;
 *  - only then is the ground's height under the observer taken, and the reach decided against it.
 * Pure: no GPU, no clock.
 */
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math';

export type GroundUnder =
  /** No ground within reach of the observer. */
  | { readonly state: 'far' }
  /** Ground may be within reach, and the authority does not hold the body: nothing is known of it. */
  | { readonly state: 'unloaded' }
  /** Ground within reach: its height above the reference radius under the observer, m (coarse: for range decisions only). */
  | { readonly state: 'near'; readonly height: number };

const FAR: GroundUnder = { state: 'far' };
const UNLOADED: GroundUnder = { state: 'unloaded' };

/** Wavelength below which the height under an observer is not resolved, m: the answer decides ranges, not placements. */
const RANGE_BAND_M = 20;

/**
 * The ground under an observer of a body. `top` = the top of the body's elevation range (its definition's
 * `maxElevation`: what `TerrainProvider.elevationRange` answers for a body loaded or not), `altitude` = the
 * observer's height above the reference radius, `dir` its unit direction (body-fixed), `reach` = how far above
 * the ground the placement still places anything; all in metres.
 */
export function groundUnder(provider: Pick<TerrainProvider, 'bodyLoaded' | 'heightAt'>, bodyId: string, top: number, altitude: number, dir: Vec3, reach: number): GroundUnder {
  if (altitude - top > reach) return FAR;
  if (!provider.bodyLoaded(bodyId)) return UNLOADED;
  const height = provider.heightAt(bodyId, dir, RANGE_BAND_M);
  return altitude - height > reach ? FAR : { state: 'near', height };
}
