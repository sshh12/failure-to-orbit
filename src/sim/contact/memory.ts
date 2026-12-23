/**
 * What the pair pass remembers of a pair from one tick to the next, as state of the island: the points that carried load
 * at the end of the tick, each with its impulse and the two material points its friction holds together, and the last
 * collision that was told. A solve that begins from it has a pile at rest solved before its first sweep, and what sticks
 * stays where it stood instead of creeping by what each solve leaves.
 *
 * It is kept in single precision, by the running island as by one read from bytes, so both go on alike.
 */

/** A point that carried load: its pieces, the impulse on the second vessel and the two held points, in the vessels' own VES but for the impulse, which is in the first's. */
export interface HeldPoint {
  pieceA: number;
  pieceB: number;
  /** Normal impulse of the last sub-step, N s. */
  ln: number;
  /** Friction impulse of the last sub-step. */
  fx: number;
  fy: number;
  fz: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
}

/** The numbers of a held point in the order they are written. */
export const HELD_POINT_NUMBERS = ['ln', 'fx', 'fy', 'fz', 'ax', 'ay', 'az', 'bx', 'by', 'bz'] as const satisfies readonly (keyof HeldPoint)[];

export interface PairMemory<P extends HeldPoint = HeldPoint> {
  /** The two vessels, in the island's pair order. */
  a: string;
  b: string;
  points: P[];
  /** Tick and speed of the last collision of the two that was told; -Infinity and 0 when none is remembered. */
  toldTick: number;
  toldSpeed: number;
}

export const pairKey = (a: string, b: string): string => `${a}\n${b}`;

/** The memory in a fixed order (by the pairs' ids): the order pairs met in is no state. */
export function sortedMemory<P extends HeldPoint>(memory: Iterable<PairMemory<P>>): PairMemory<P>[] {
  return [...memory].sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
}

/** Round a point to what is kept of it. */
export function roundPoint(p: HeldPoint): void {
  for (const k of HELD_POINT_NUMBERS) p[k] = Math.fround(p[k]);
}
