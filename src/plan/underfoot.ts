/**
 * WHAT LIES UNDER THE WHEELS OF A WAY THAT HAS BEEN FOUND. The lie of the land is felt every few metres: a crater, a bank or a boulder
 * may hide between two such places. So the ground is gone over once more, a wheel's step at a time, where the wheels will come, and what
 * nobody gets over is looked at all round, to be led round as one is led round a wall.
 */
import { away, type Xy } from './country';
import { type Lie, STEP } from './lie';
import type { Point } from './turn';

/** A cell is two steps wide: about what a vehicle stands on. */
const CELL = 2 * STEP;
/** How steep and how rough a cell may be beside what the whole way may: with a run it comes over something short. rad, and m. */
const STEEPER = { firm: 1.7, loose: 1.4 } as const;
const ROUGHER = 1.8;
/** Cells of one obstacle that are looked at, at the most: what is larger is felt from afar. */
const MOST = 200;
/** Nobody can lead it round what it stands on already, m. */
const BEGINS = 6;

export interface Underfoot {
  /** From each point to the next, m, as `Lie.rough`. */
  rough: number[];
  loose: boolean[];
  /** What it does not get over, as rings. */
  bad: Xy[][];
  /** Such ground is where it is to stand. */
  atEnd: boolean;
}

interface Most {
  /** m across. */
  width: number;
  grade: number;
  rough: number;
}

export function underfoot(lie: Lie, points: readonly Point[], most: Most): Underfoot {
  const cells = new Map<string, { rough: number; bad: boolean }>();
  const cellAt = (i: number, k: number): { rough: number; bad: boolean } => {
    const key = `${i},${k}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      const middle: Xy = [(i + 0.5) * CELL, (k + 0.5) * CELL];
      cells.set(key, (cell = lie.whole(middle) ? feel(lie, i, k, Math.min(most.grade, STEEPER[lie.loose(middle) ? 'loose' : 'firm'] * lie.holds(middle)), ROUGHER * most.rough) : { rough: 0, bad: false }));
    }
    return cell;
  };
  const found = new Set<string>();
  const out: Underfoot = { rough: points.map(() => 0), loose: points.map(() => false), bad: [], atEnd: false };
  const [first, last] = [points[0]!.at, points[points.length - 1]!.at];
  // (Whatever side it comes from: the same place is always as good.)
  const [i0, k0] = [Math.round(last[0] / CELL - 0.5), Math.round(last[1] / CELL - 0.5)];
  const holds = lie.holds(last);
  for (let i = -1; i <= 1; i++) for (let k = -1; k <= 1; k++) out.atEnd ||= lie.whole(last) && feel(lie, i0 + i, k0 + k, holds, ROUGHER * most.rough).bad;
  const half = most.width / 2;
  for (let n = 0; n + 1 < points.length; n++) {
    const [a, b] = [points[n]!, points[n + 1]!];
    const l = away(a.at, b.at);
    if ((a.width > 0 && b.width > 0) || l === 0) continue;
    out.loose[n] = lie.loose(a.at);
    const [ue, un] = [(b.at[0] - a.at[0]) / l, (b.at[1] - a.at[1]) / l];
    const under = new Set<{ rough: number; bad: boolean }>();
    for (let s = 0; s <= l; s += STEP) {
      for (const side of [-half, 0, half]) {
        const p: Xy = [a.at[0] + ue * s - un * side, a.at[1] + un * s + ue * side];
        const [i, k] = [Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)];
        const cell = cellAt(i, k);
        under.add(cell);
        if (!cell.bad || away(p, first) < BEGINS) continue;
        if (!found.has(`${i},${k}`)) out.bad.push(...allOf(i, k, found, (x, y) => cellAt(x, y).bad));
      }
    }
    let sum = 0;
    for (const { rough } of under) sum += rough ** 2;
    out.rough[n] = Math.sqrt(sum / under.size);
  }
  return out;
}

/** How steep a cell is over all, and by how much three steps in a row are off one line. */
function feel(lie: Lie, i: number, k: number, grade: number, rough: number): { rough: number; bad: boolean } {
  let [east, north, off] = [0, 0, 0];
  const h = (x: number, y: number): number => lie.under(2 * i + x, 2 * k + y);
  for (let j = 0; j <= 2; j++) {
    east += h(2, j) - h(0, j);
    north += h(j, 2) - h(j, 0);
    off += (h(0, j) - 2 * h(1, j) + h(2, j)) ** 2 + (h(j, 0) - 2 * h(j, 1) + h(j, 2)) ** 2;
  }
  const is = Math.sqrt(off / 6);
  return { rough: is, bad: is > rough || Math.atan(Math.hypot(east, north) / (3 * CELL)) > grade };
}

/** The bad cells that hang together with one, a ring round each row of them. */
function allOf(i: number, k: number, found: Set<string>, bad: (i: number, k: number) => boolean): Xy[][] {
  const rows = new Map<number, number[]>();
  const queue: [number, number][] = [[i, k]];
  found.add(`${i},${k}`);
  for (let n = 0; n < queue.length; n++) {
    const [x, y] = queue[n]!;
    rows.set(y, [...(rows.get(y) ?? []), x]);
    if (queue.length > MOST) continue;
    for (const [u, v] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const key = `${x + u},${y + v}`;
      if (found.has(key) || !bad(x + u, y + v)) continue;
      found.add(key);
      queue.push([x + u, y + v]);
    }
  }
  const rings: Xy[][] = [];
  for (const [y, xs] of rows) {
    xs.sort((a, b) => a - b);
    for (let from = 0; from < xs.length; ) {
      let to = from;
      while (xs[to + 1] === xs[to]! + 1) to++;
      const [w, e, s, n] = [xs[from]! * CELL, (xs[to]! + 1) * CELL, y * CELL, (y + 1) * CELL];
      rings.push([[w, s], [e, s], [e, n], [w, n]]);
      from = to + 1;
    }
  }
  return rings;
}
