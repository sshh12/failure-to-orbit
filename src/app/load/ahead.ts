/**
 * THE NEXT PLACE OF THE JOURNEY is asked for by the time it takes to get there: twice what its bytes need on the line that is
 * left for them, before it can be seen. What the way has turned from is let go again.
 */

/** What the rest of the game leaves of the line. */
const SHARE = 0.6;
/** Who stands still still gets there at a walk, m/s. */
const SLOWEST = 1.5;
/** So many lead times away it is no longer near. */
const TURNED_AWAY = 4;

export interface Candidate {
  key: string;
  bytes: number;
  /** How far it is, from how far it is seen, m, and how fast one comes closer, m/s. */
  distance: number;
  sight: number;
  closing: number;
  /** The way leads there for certain (a goal, a jump that is offered): asked for however far it is. */
  announced?: boolean;
}

/** How long before it is seen it is asked for, s. `rate`: the line's goodput, bit/s. */
export const leadSeconds = (bytes: number, rate: number): number => (2 * bytes * 8) / (SHARE * Math.max(rate, 1)) + 2;
export const secondsToSight = (c: Pick<Candidate, 'distance' | 'sight' | 'closing'>): number => Math.max(0, c.distance - c.sight) / Math.max(c.closing, SLOWEST);

export interface Ahead<C extends Candidate> {
  /** About once a second: what lies round the player. What is no longer in the list is left behind. */
  step(rate: number, candidates: readonly C[]): void;
}

/** `ask` is called once for what comes near, with the seconds left; `forget` once for what was asked for and is near no longer. */
export function createAhead<C extends Candidate>(ask: (c: C, by: number) => void, forget: (key: string) => void): Ahead<C> {
  const asked = new Set<string>();
  return {
    step(rate, candidates) {
      const listed = new Set<string>();
      for (const c of candidates) {
        listed.add(c.key);
        const lead = leadSeconds(c.bytes, rate);
        const seen = c.announced ? 0 : secondsToSight(c);
        if (!asked.has(c.key) && seen < lead) {
          asked.add(c.key);
          ask(c, seen);
        } else if (seen > TURNED_AWAY * lead && asked.delete(c.key)) forget(c.key);
      }
      for (const key of asked) if (!listed.has(key) && asked.delete(key)) forget(key);
    },
  };
}
