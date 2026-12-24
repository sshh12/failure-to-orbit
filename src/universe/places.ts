/**
 * WHO COMES IN STANDS WHERE: the first free spot of a place, else of the place that stands in for it, else of the place where everybody
 * begins. Nobody comes in on top of somebody else, inside a crate, or on ground that is not there yet.
 */
import type { PlaceDef, WorldDefs } from '@/core/contracts/things';
import { ELBOW_ROOM } from '@/core/defs/world';
import type { Vec3 } from '@/core/math/vec3';
import type { Spot, WorldRoster } from '@/sim/world/roster';

/** What only the host knows of a spot, and of who comes. */
export interface Arriving {
  /** May they begin at this place (`PlaceDef.for`)? */
  may(place: PlaceDef): boolean;
  /** Does anybody stand within `reach` metres of the spot? */
  crowded(spot: Spot, reach: number): boolean;
  /** Is there room for a person who stands on it? */
  clear(spot: Spot): boolean;
}

export type Arrival =
  /** They stand on `spot` and look along its `ahead`. */
  | { place: string; i: number; spot: Spot }
  /** The ground of the place has to be loaded first. */
  | { wait: 'ground'; body: string; dir: Vec3 };

/** Null: every spot is taken, at the place where everybody begins as well. */
export function arriveAt(world: WorldDefs, roster: WorldRoster, id: string, start: string, who: Arriving): Arrival | null {
  const tried = new Set<string>();
  for (const from of [id, start]) {
    // The loader has seen to it that such a line of places is short and comes to an end.
    for (let at: string | null = from; at !== null && !tried.has(at); ) {
      tried.add(at);
      // The first name is a link's: anything may be written there.
      const place: PlaceDef | undefined = Object.hasOwn(world.places, at) ? world.places[at] : undefined;
      if (!place) break;
      if (who.may(place)) {
        for (let i = 0; i < place.spots.count; i++) {
          const spot = roster.spot(place, i);
          if ('unloaded' in spot) return { wait: 'ground', ...spot.unloaded };
          if ('away' in spot) break;
          if (!who.crowded(spot, ELBOW_ROOM) && who.clear(spot)) return { place: place.id, i, spot };
        }
      }
      at = place.fallback;
    }
  }
  return null;
}
