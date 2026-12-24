/**
 * THE TIMERS OF THE DIRECTORY ARE DATA (review 1, finding 3): an armed timer is its key, its up-time, its
 * place among timers of the same up-time, the KIND of what is done when it is due and the arguments of that
 * (ids and numbers, never an object of the directory). That is what a store keeps (`timer/<key>`) and what a
 * restart arms again, to the same up-time and the same order.
 *
 * A kind is named once, by the module whose rule it is, when that module is loaded (`timerKind`); `Universe`
 * imports every rule module, so every kind a stored timer can have is known before a restore reads one.
 */
import type { UniverseCore } from './core';

export type TimerArg = string | number | null;

type Handler = (u: UniverseCore, ...args: never[]) => void;

const kinds = new Map<string, { due: Handler; wakes: boolean }>();

/**
 * Name what a timer of `kind` does when it is due. Returns the kind (the argument of `UniverseCore.arm`).
 *
 * `wakes`: WHETHER A SERVER THAT SLEEPS GETS UP FOR IT. Something flies, or a clock with somebody on it turns, at that
 * instant: yes. What only has to be so before anybody is told of it (a booking, a grace of a pad, the restocking of one,
 * an invitation) runs at its own instant when the server wakes for something else: no. There is no default: a kind that
 * says nothing would either keep the server up all night or be found out by a ship that nobody flew.
 */
export function timerKind<A extends TimerArg[]>(kind: string, due: (u: UniverseCore, ...args: A) => void, wakes: boolean): string {
  kinds.set(kind, { due: due as unknown as Handler, wakes });
  return kind;
}

/** Whether a sleeping server gets up for a timer of `kind`: every kind has said so itself. */
export function timerWakes(kind: string): boolean {
  const known = kinds.get(kind);
  if (!known) throw new Error(`universe: a timer of the unknown kind "${kind}"`);
  return known.wakes;
}

/** Do what a timer of `kind` does. Throws for a kind no loaded module named (a store written by another build). */
export function timerDue(u: UniverseCore, kind: string, args: readonly TimerArg[]): void {
  const due = kinds.get(kind)?.due;
  if (!due) throw new Error(`universe: a timer of the unknown kind "${kind}"`);
  (due as unknown as (u: UniverseCore, ...args: readonly TimerArg[]) => void)(u, ...args);
}
