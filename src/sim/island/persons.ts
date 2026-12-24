/**
 * PEOPLE IN THE ISLAND: on foot, on ladders, in seats, afloat. They are stepped once a control tick, on its last tick, in the order
 * of their accounts, over what the frames they are in have done since the last one.
 */
import type { IslandImpl } from './island';

export function stepPersons(_island: IslandImpl): void {}
