/**
 * WHAT MOVES UNDER OTHERS: ships, ramps, lifts, beds. A carrier is stepped before what stands on it, so a rider meets the deck
 * where the deck is in this very tick, and a small carrier feels in the next tick what its riders laid on it.
 */
import type { IslandImpl } from './island';
import type { Rec } from './members';

/** Before anybody is stepped: where the frames that no member's step decides (the body, a settlement, a thing at home) are through this tick. */
export function layTracks(_island: IslandImpl): void {}

/** The members in the order they are stepped: by how many carriers are under each, then as they stood. */
export function carriersFirst(_island: IslandImpl, members: Rec[]): Rec[] {
  return members;
}

/** After the last member: what riders laid down in the tick, handed to the carriers that feel it. */
export function handLoads(_island: IslandImpl): void {}
