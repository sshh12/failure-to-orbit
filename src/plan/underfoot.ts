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
/** Cells round one in which the next are looked for at once: whoever is led round it comes by there. */
const ROUND = 4;
/** Nobody can lead it round what it stands on already, m. */
const BEGINS = 6;

export interface Underfoot {
  /** From each point to the next, m, as `Lie.rough`. */
  rough: number[];
  loose: boolean[];
  /** What it does not get over, as rings. */
  bad: Xy[][];
}

interface Most {
  /** m across. */
  width: number;
  grade: number;
  rough: number;
}

export function underfoot(lie: Lie, points: readonly Point[], most: Most): Underfoot {
  const half = most.width / 2;
  const cells = new Map<string, { rough: number; bad: boolean }>();
  const cellAt = (i: number, k: number): { rough: number; bad: boolean } => {
    const key = `${i},${k}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      const middle = middleOf(i, k);
      cells.set(key, (cell = lie.whole(middle) ? feel(lie, i, k, Math.min(most.grade, STEEPER[lie.loose(middle) ? 'loose' : 'firm'] * lie.holds(middle)), ROUGHER * most.rough) : { rough: 0, bad: false }));
    }
    return cell;
  };
  const beneath: number[] = [];
  across(points, half, (_n, [e, n]) => {
    const [i, k] = [Math.floor(e / CELL), Math.floor(n / CELL)];
    if (lie.whole(middleOf(i, k))) cornersOf(i, k, i, k, beneath);
  });
  lie.expect(beneath);
  const found = new Set<string>();
  const out: Underfoot = { rough: points.map(() => 0), loose: points.map(() => false), bad: [] };
  const first = points[0]!.at;
  const met: [number, number][] = [];
  const under = points.map(() => new Set<{ rough: number; bad: boolean }>());
  across(points, half, (n, p) => {
    const [i, k] = [Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)];
    const cell = cellAt(i, k);
    under[n]!.add(cell);
    if (!cell.bad || away(p, first) < BEGINS || found.has(`${i},${k}`)) return;
    met.push([i, k]);
    out.bad.push(...allOf(i, k, found, (x, y) => cellAt(x, y).bad));
  });
  under.forEach((cells, n) => {
    if (cells.size === 0) return;
    out.loose[n] = lie.loose(points[n]!.at);
    let sum = 0;
    for (const { rough } of cells) sum += rough ** 2;
    out.rough[n] = Math.sqrt(sum / cells.size);
  });
  for (const [x, y] of met) {
    const round: number[] = [];
    cornersOf(x - ROUND, y - ROUND, x + ROUND, y + ROUND, round);
    lie.expect(round);
    for (let i = x - ROUND; i <= x + ROUND; i++) {
      for (let k = y - ROUND; k <= y + ROUND; k++) if (!found.has(`${i},${k}`) && cellAt(i, k).bad) out.bad.push(...allOf(i, k, found, (u, v) => cellAt(u, v).bad));
    }
  }
  return out;
}

/** Every place where the wheels come, a step at a time: of which stretch it is, and where. What is paved is not looked at. */
function across(points: readonly Point[], half: number, each: (n: number, p: Xy) => void): void {
  for (let n = 0; n + 1 < points.length; n++) {
    const [a, b] = [points[n]!, points[n + 1]!];
    const l = away(a.at, b.at);
    if ((a.width > 0 && b.width > 0) || l === 0) continue;
    const [ue, un] = [(b.at[0] - a.at[0]) / l, (b.at[1] - a.at[1]) / l];
    for (let s = 0; s <= l; s += STEP) for (const side of [-half, 0, half]) each(n, [a.at[0] + ue * s - un * side, a.at[1] + un * s + ue * side]);
  }
}

const middleOf = (i: number, k: number): Xy => [(i + 0.5) * CELL, (k + 0.5) * CELL];

/** The corners of the fine grid that the cells from one to another lie between. */
function cornersOf(i: number, k: number, toI: number, toK: number, out: number[]): void {
  for (let y = 2 * k; y <= 2 * toK + 2; y++) for (let x = 2 * i; x <= 2 * toI + 2; x++) out.push(x, y);
}

/** Whether one stands well with these points under it: nowhere is it steeper than what holds it, or rougher than what it gets over. */
export function standsOn(lie: Lie, under: readonly Xy[], rough: number): boolean {
  const cells = under.filter(lie.whole).map((p) => [p, Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)] as const);
  const corners: number[] = [];
  for (const [, i, k] of cells) cornersOf(i, k, i, k, corners);
  lie.expect(corners);
  return cells.every(([p, i, k]) => !feel(lie, i, k, lie.holds(p), ROUGHER * rough).bad);
}

/** How steep a cell is over all, and by how much three steps in a row are off one line. */
function feel(lie: Lie, i: number, k: number, grade: number, rough: number): { rough: number; bad: boolean } {
  let [east, north, off] = [0, 0, 0];
  const corners: number[] = [];
  cornersOf(i, k, i, k, corners);
  lie.expect(corners);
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
