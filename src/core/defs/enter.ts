/** HOW PEOPLE COME IN (rules/enter.json): one table that every rules document gets, checked against the places of the library. */
import type { EnterRules, PlaceDef, WorldDefs } from '../contracts/things';

/** Farther than this nobody reaches for a station, m; a wait longer than this is a fault, s. */
const FAR = 50;
const LONG = 600;

/** `places` as their files state them: a start that waits for something is passed by like any other place that does. */
export function enterRules(stated: unknown, places: Readonly<Record<string, Pick<PlaceDef, 'fallback'>>>, world: WorldDefs, refuse: (what: string) => never): EnterRules {
  const { start, again, reach } = (typeof stated === 'object' && stated !== null ? stated : refuse('must be an object')) as Partial<Record<keyof EnterRules, unknown>>;
  if (typeof start !== 'string' || !Object.hasOwn(places, start)) return refuse('"start" must be a place of data/defs/places');
  if (typeof again !== 'number' || !(again >= 0 && again <= LONG)) return refuse(`"again" must be 0 to ${LONG} s`);
  if (typeof reach !== 'number' || !(reach > 0 && reach <= FAR)) return refuse(`"reach" must be more than 0 and at most ${FAR} m`);
  let at: string | null = start;
  while (at !== null && world.places[at] === undefined) at = places[at]!.fallback;
  return at === null ? refuse(`nobody can begin at "${start}": it waits for ${world.waiting[start]}, and so does every place that stands in for it`) : { start: at, again, reach };
}
