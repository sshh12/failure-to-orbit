/**
 * THE LIE OF THE LAND under a way, felt at the corners of one grid: a search comes by the same ground many times, and the next way there by
 * most of it again. What is felt at a place is asked for once, and kept where the ground is in as fine as it gets. Whoever knows the ground
 * may be on another thread: so it is asked for by numbers, many places at once, and is the same whoever asks.
 */
import type { TerrainProvider } from '@/core/contracts/terrain';
import { overPlane, type TangentFrame } from '@/core/geo/tangentPlane';
import { clamp } from '@/core/math/scalar';
import type { Xy } from './country';

/** Corners along a side of a patch, and patches that are kept. */
const SIDE = 32;
const KEPT = 1024;
/** Where in a patch it is asked whether the ground is in, as shares of its side. */
const ASKED = [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]] as const;

/** Cells along a side of a patch in which one number says how rough the ground is, and where it is felt for that, m from its middle: a wheel apart. */
const CELLS = 8;
const ROW = [-2.4, -1.2, 0, 1.2, 2.4] as const;
const FINE = 1;
/** m between two places that are felt under the wheels; and so many of them are kept. */
export const STEP = 1.2;
const FELT = 50_000;
/** Of what holds a tyre on firm ground, and of what shears under it on loose ground: as steep as something heavy on wheels still gets up, rad. */
const HOLDS = 0.8;
const DIGS_IN = 0.25;

/** Samples along a tile of heights, as a power of two. */
const SAMPLES = 8;

/**
 * What is felt, by places of a grid. square: of a patch, 0 where the ground is in as fine as it gets, else m between two samples of what
 * is; fine, coarse: height of a corner, where the ground is in and by the coarse map; stones, holds: of a cell, as in `Patch`; step: height
 * of a place of the grid of `STEP`, as a wheel finds it. Heights in m over the reference radius.
 */
export type Felt = 'square' | 'fine' | 'coarse' | 'stones' | 'holds' | 'step';
/** A number for each of some places, given as i, k, i, k and so on. */
export type Feeler = (what: Felt, at: readonly number[]) => ArrayLike<number>;
/** Places that are asked for at once: what one answer takes of whoever steps a universe is a small part of a pass. */
const AT_ONCE = 200;

/** Who knows the ground feels it. */
export function feelerOf(terrain: TerrainProvider, body: string, radius: number, plane: TangentFrame, pitch: number): Feeler {
  const [side, size] = [SIDE * pitch, (SIDE * pitch) / CELLS];
  const over = (e: number, n: number): ReturnType<typeof overPlane> => overPlane(plane, radius, e, n);
  const felt: Record<Felt, (i: number, k: number) => number> = {
    square: (x, y) => {
      let detail = Infinity;
      for (const [a, b] of ASKED) {
        const { complete, residentLevel } = terrain.residency(body, over((x + a) * side, (y + b) * side));
        detail = Math.min(detail, ((Math.PI / 2) * radius) / 2 ** (residentLevel + SAMPLES));
        if (!complete) return detail;
      }
      return 0;
    },
    fine: (i, k) => terrain.heightAt(body, over(i * pitch, k * pitch), 2 * pitch),
    coarse: (i, k) => terrain.stableHeightAt(body, over(i * pitch, k * pitch), 0),
    // (Along one line; along the other in the cells beside it.)
    stones: (x, y) => {
      const [e, n] = [(x + 0.5) * size, (y + 0.5) * size];
      const row = ROW.map((k) => terrain.heightAt(body, (x + y) % 2 === 0 ? over(e + k, n) : over(e, n + k), FINE));
      let sum = 0;
      for (let k = 1; k < row.length - 1; k++) sum += (row[k - 1]! - 2 * row[k]! + row[k + 1]!) ** 2;
      return Math.sqrt(sum / (row.length - 2));
    },
    holds: (x, y) => {
      const { friction, rollingResistance, soft } = terrain.surfaceAt(body, over((x + 0.5) * size, (y + 0.5) * size));
      return soft ? -DIGS_IN * Math.tan(soft.phi) : HOLDS * (friction - rollingResistance);
    },
    step: (i, k) => terrain.heightAt(body, over(i * STEP, k * STEP), FINE),
  };
  return (what, at) => Array.from({ length: at.length / 2 }, (_, j) => felt[what](at[2 * j]!, at[2 * j + 1]!));
}

interface Patch {
  /** m over the reference radius; NaN: not asked for yet. */
  heights: Float32Array;
  /** How rough it is in the middle of each cell, m; null: nobody has asked. */
  roughs: Float32Array | null;
  /** As steep as a tyre holds there, rad, below 0 on loose ground; null: nobody has asked. */
  holds: Float32Array | null;
  /** The ground is in, as fine as it gets. */
  whole: boolean;
  /** m from one point of it to the next at which nothing on it is missed. */
  step: number;
  /** The way for which this was asked last. */
  way: number;
}

export interface Lie {
  /** m between two corners of the grid. */
  readonly pitch: number;
  /** Before every way: what ground is in by now, or no longer, is asked again. */
  begin(): void;
  /** m from a point to the next at which nothing is missed: ground that is in has more to be missed than the coarse map. */
  step(p: Xy): number;
  /** At a corner of the grid. */
  corner(i: number, k: number): number;
  /** At any point, without the smallest bumps. */
  at(p: Xy): number;
  /** At any point, as a wheel finds it. */
  exact(p: Xy): number;
  /** The stones and the hollows about a point, m: by how much three places a wheel apart are off one line, as the root of the mean square. 0 where the ground is not in. */
  rough(p: Xy): number;
  /** The steepest ground about a point that a tyre holds on, by what it is made of, rad. Infinity where the ground is not in. */
  holds(p: Xy): number;
  /** The ground gives way under a wheel there. */
  loose(p: Xy): boolean;
  /** The height at a corner of the grid of `STEP`, as a wheel finds it. */
  under(i: number, k: number): number;
  /** All of these corners of the grid of `STEP` (i, k, i, k and so on) are asked for next: they are fetched in one go. */
  expect(at: readonly number[]): void;
  /** Whether the ground at a point is in; elsewhere only the coarse map speaks. */
  whole(p: Xy): boolean;
}

const keyOf = (x: number, y: number): number => x * 0x1000000 + y;
/** Between the corners of a square. */
const among = (at: (i: number, k: number) => number, x: number, y: number): number => {
  const i = Math.floor(x);
  const k = Math.floor(y);
  const a = x - i;
  const b = y - k;
  return (1 - b) * ((1 - a) * at(i, k) + a * at(i + 1, k)) + b * ((1 - a) * at(i, k + 1) + a * at(i + 1, k + 1));
};

/**
 * `worked`: where somebody may have shaped the ground, within so many metres of a point; the coarse map is felt closely there.
 * `together`: whoever asks for a corner asks for the others in a square of so many along each side: the way to whoever knows is long.
 */
export function lieOf(feel: Feeler, pitch: number, worked: (p: Xy, reach: number) => boolean, together = 1): Lie {
  const side = SIDE * pitch;
  const size = side / CELLS;
  const ofCells = Math.max(1, (together * CELLS) / SIDE);
  const kept = new Map<number, Patch>();
  const passing = new Map<number, Patch>();
  const steps = new Map<number, number>();
  let [way, lastKey, last]: [number, number, Patch | null] = [0, 0, null];

  const patch = (x: number, y: number): Patch => {
    const key = keyOf(x, y);
    if (last !== null && key === lastKey) return last;
    let there = kept.get(key) ?? passing.get(key);
    if (there === undefined || there.way !== way) {
      const detail = feel('square', [x, y])[0]!;
      const whole = detail === 0;
      // (Ground that has gone out again is no ground to add to.)
      if (there === undefined || !whole) {
        const step = whole || worked([(x + 0.5) * side, (y + 0.5) * side], side) ? pitch / 2 : clamp(detail / 4, pitch / 2, side / 2);
        there = { heights: new Float32Array(SIDE * SIDE).fill(NaN), roughs: null, holds: null, whole, step, way };
        kept.delete(key);
        (whole ? kept : passing).set(key, there);
        if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
      }
      there.way = way;
    }
    lastKey = key;
    last = there;
    return there;
  };
  const patchAt = ([e, n]: Xy): Patch => patch(Math.floor(e / side), Math.floor(n / side));
  const whole = (p: Xy): boolean => patchAt(p).whole;

  /** Where a place of a grid is kept, `along` of them (a power of two) to a side of a patch. */
  const slotOf = (i: number, k: number, along: number): number => (k & (along - 1)) * along + (i & (along - 1));
  /** What was felt at a place of a grid; with it, where nobody has asked yet, its neighbours. */
  const known = (into: Float32Array, along: number, what: Felt, i: number, k: number, n: number): number => {
    const is = into[slotOf(i, k, along)]!;
    return Number.isNaN(is) ? ask(into, along, what, i, k, n) : is;
  };
  const ask = (into: Float32Array, along: number, what: Felt, i: number, k: number, n: number): number => {
    const at: number[] = [];
    const slots: number[] = [];
    for (let j = 0; j < n * n; j++) {
      const [a, b] = [i - (i & (n - 1)) + (j % n), k - (k & (n - 1)) + Math.floor(j / n)];
      const slot = slotOf(a, b, along);
      if (Number.isNaN(into[slot]!)) at.push(a, b), slots.push(slot);
    }
    const felt = feel(what, at);
    slots.forEach((slot, j) => (into[slot] = felt[j]!));
    return into[slotOf(i, k, along)]!;
  };
  const corner = (i: number, k: number): number => {
    const there = patch(Math.floor(i / SIDE), Math.floor(k / SIDE));
    return known(there.heights, SIDE, there.whole ? 'fine' : 'coarse', i, k, together);
  };
  const empty = (): Float32Array => new Float32Array(CELLS * CELLS).fill(NaN);
  const patchOf = (x: number, y: number): Patch => patch(Math.floor(x / CELLS), Math.floor(y / CELLS));
  const stones = (x: number, y: number): number => {
    const there = patchOf(x, y);
    return there.whole ? known((there.roughs ??= empty()), CELLS, 'stones', x, y, ofCells) : 0;
  };
  /** What a cell is made of, as `Patch.holds`. */
  const madeOf = ([e, n]: Xy): number => {
    const [x, y] = [Math.floor(e / size), Math.floor(n / size)];
    const there = patchOf(x, y);
    return there.whole ? known((there.holds ??= empty()), CELLS, 'holds', x, y, ofCells) : Infinity;
  };
  const expect = (at: readonly number[]): void => {
    const unknown: number[] = [];
    let asked: Set<number> | null = null;
    for (let j = 0; j < at.length; j += 2) {
      const key = keyOf(at[j]!, at[j + 1]!);
      if (steps.has(key) || asked?.has(key)) continue;
      (asked ??= new Set()).add(key);
      unknown.push(at[j]!, at[j + 1]!);
    }
    if (asked === null) return;
    if (steps.size + asked.size > FELT) steps.clear();
    for (let j = 0; j < unknown.length; j += 2 * AT_ONCE) {
      const some = unknown.slice(j, j + 2 * AT_ONCE);
      const felt = feel('step', some);
      for (let m = 0; 2 * m < some.length; m++) steps.set(keyOf(some[2 * m]!, some[2 * m + 1]!), felt[m]!);
    }
  };
  const under = (i: number, k: number): number => {
    const key = keyOf(i, k);
    if (!steps.has(key)) expect([i, k]);
    return steps.get(key)!;
  };

  return {
    pitch, whole, corner, under, expect,
    step: (p) => patchAt(p).step,
    begin: () => {
      way++;
      passing.clear();
      last = null;
    },
    rough: ([e, n]) => among(stones, e / size - 0.5, n / size - 0.5),
    holds: (p) => Math.abs(madeOf(p)),
    loose: (p) => madeOf(p) < 0,
    at: ([e, n]) => among(corner, e / pitch, n / pitch),
    exact: ([e, n]) => {
      if (!whole([e, n])) return among(corner, e / pitch, n / pitch);
      const [x, y] = [e / STEP, n / STEP];
      const [i, k] = [Math.floor(x), Math.floor(y)];
      expect([i, k, i + 1, k, i, k + 1, i + 1, k + 1]);
      return among(under, x, y);
    },
  };
}
