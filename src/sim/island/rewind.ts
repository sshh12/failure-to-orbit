/**
 * A LATE INPUT AT ITS STAMP. A pilot alone on a deck or a road, whose input came a little late over the net, gets what they did when
 * they did it: their craft alone goes back to the stamp and is stepped again to now. Then their page has nothing to correct.
 */
import type { IslandInput } from './api';
import type { IslandImpl } from './island';
import type { Rec } from './members';

/** At control ticks: the motion of every member that could be taken back, and since when nothing else has touched it. */
export function keepForRewind(_island: IslandImpl): void {}

/** Apply an input at its own tick, behind the island's, to `rec` alone. False = it cannot be, nothing was changed, and it is applied now like any other. */
export function tryRewind(_island: IslandImpl, _rec: Rec, _input: IslandInput): boolean {
  return false;
}
