/**
 * THE LIE OF THE LAND under a way, felt at the corners of one grid: a search comes by the same ground many times, and the next way there by
 * most of it again. A height is asked for once, and kept where the ground is in as fine as it gets.
 */
import type { TerrainProvider } from '@/core/contracts/terrain';
import { overPlane, type TangentFrame } from '@/core/geo/tangentPlane';
import { clamp } from '@/core/math/scalar';
import type { Xy } from './country';

/** Corners along a side of a patch, and patches that are kept. */
const SIDE = 32;
const KEPT = 2048;
/** Where in a patch it is asked whether the ground is in, as shares of its side. */
const ASKED = [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]] as const;

/** Cells along a side of a patch in which one number says how rough the ground is, and where it is felt for that, m from its middle: a wheel apart. */
const CELLS = 8;
const ROW = [-2.4, -1.2, 0, 1.2, 2.4] as const;
const FINE = 1;
/** m between two places that are felt under the wheels; and so many of them are kept. */
export const STEP = 1.2;
const FELT = 200_000;
/** Of what holds a tyre on firm ground, and of what shears under it on loose ground: as steep as something heavy on wheels still gets up, rad. */
const HOLDS = 0.8;
const DIGS_IN = 0.25;

/** Samples along a tile of heights, as a power of two. */
const SAMPLES = 8;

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
  /** Whether the ground at a point is in; elsewhere only the coarse map speaks. */
  whole(p: Xy): boolean;
}

/** `worked`: where somebody may have shaped the ground, within so many metres of a point; the coarse map is felt closely there. */
export function lieOf(terrain: TerrainProvider, body: string, radius: number, plane: TangentFrame, pitch: number, worked: (p: Xy, reach: number) => boolean): Lie {
  const side = SIDE * pitch;
  const kept = new Map<number, Patch>();
  const passing = new Map<number, Patch>();
  const steps = new Map<number, number>();
  let [way, lastKey, last]: [number, number, Patch | null] = [0, 0, null];
  const over = (e: number, n: number): ReturnType<typeof overPlane> => overPlane(plane, radius, e, n);
  const coarse = (e: number, n: number): number => terrain.stableHeightAt(body, over(e, n), 0);
  const fine = (e: number, n: number): number => terrain.heightAt(body, over(e, n), 2 * pitch);

  /** Whether the ground of a patch is in, and m between the samples of what is. */
  const askedOf = (x: number, y: number): [whole: boolean, detail: number] => {
    let detail = Infinity;
    for (const [a, b] of ASKED) {
      const { complete, residentLevel } = terrain.residency(body, over((x + a) * side, (y + b) * side));
      detail = Math.min(detail, ((Math.PI / 2) * radius) / 2 ** (residentLevel + SAMPLES));
      if (!complete) return [false, detail];
    }
    return [true, detail];
  };

  const patch = (x: number, y: number): Patch => {
    const key = x * 0x1000000 + y;
    if (last !== null && key === lastKey) return last;
    let there = kept.get(key) ?? passing.get(key);
    if (there === undefined || there.way !== way) {
      const [whole, detail] = askedOf(x, y);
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
    [lastKey, last] = [key, there];
    return there;
  };
  const under = ([e, n]: Xy): Patch => patch(Math.floor(e / side), Math.floor(n / side));
  const whole = (p: Xy): boolean => under(p).whole;

  const size = side / CELLS;
  /** The patch of a cell, and which one it is there. */
  const cell = (x: number, y: number): [Patch, number] => [patch(Math.floor(x / CELLS), Math.floor(y / CELLS)), (y - Math.floor(y / CELLS) * CELLS) * CELLS + x - Math.floor(x / CELLS) * CELLS];

  /** In the middle of a cell: what it is over its slope, along one line; along the other in the cells beside it. */
  const stones = (x: number, y: number): number => {
    const [there, i] = cell(x, y);
    if (!there.whole) return 0;
    const roughs = (there.roughs ??= new Float32Array(CELLS * CELLS).fill(NaN));
    if (Number.isNaN(roughs[i]!)) {
      const [e, n] = [(x + 0.5) * size, (y + 0.5) * size];
      const across = (x + y) % 2 === 0;
      const row = ROW.map((k) => terrain.heightAt(body, across ? over(e + k, n) : over(e, n + k), FINE));
      let sum = 0;
      for (let k = 1; k < row.length - 1; k++) sum += (row[k - 1]! - 2 * row[k]! + row[k + 1]!) ** 2;
      roughs[i] = Math.sqrt(sum / (row.length - 2));
    }
    return roughs[i]!;
  };

  /** What a cell is made of, as `Patch.holds`. */
  const madeOf = ([e, n]: Xy): number => {
    const [x, y] = [Math.floor(e / size), Math.floor(n / size)];
    const [there, i] = cell(x, y);
    if (!there.whole) return Infinity;
    const holds = (there.holds ??= new Float32Array(CELLS * CELLS).fill(NaN));
    if (Number.isNaN(holds[i]!)) {
      const { friction, rollingResistance, soft } = terrain.surfaceAt(body, over((x + 0.5) * size, (y + 0.5) * size));
      holds[i] = soft ? -DIGS_IN * Math.tan(soft.phi) : HOLDS * (friction - rollingResistance);
    }
    return holds[i]!;
  };

  return {
    pitch, whole,
    step: (p) => under(p).step,
    begin: () => {
      way++;
      passing.clear();
      last = null;
    },
    corner: (i, k) => {
      const [x, y] = [Math.floor(i / SIDE), Math.floor(k / SIDE)];
      const [a, b] = [i - x * SIDE, k - y * SIDE];
      const there = patch(x, y);
      const { heights } = there;
      if (Number.isNaN(heights[b * SIDE + a]!)) heights[b * SIDE + a] = (there.whole ? fine : coarse)(i * pitch, k * pitch);
      return heights[b * SIDE + a]!;
    },
    rough: ([e, n]) => {
      const [x, y] = [(e * CELLS) / side - 0.5, (n * CELLS) / side - 0.5];
      const [i, k] = [Math.floor(x), Math.floor(y)];
      const [a, b] = [x - i, y - k];
      return (1 - b) * ((1 - a) * stones(i, k) + a * stones(i + 1, k)) + b * ((1 - a) * stones(i, k + 1) + a * stones(i + 1, k + 1));
    },
    holds: (p) => Math.abs(madeOf(p)),
    loose: (p) => madeOf(p) < 0,
    under: (i, k) => {
      const key = i * 0x1000000 + k;
      let h = steps.get(key);
      if (h === undefined) {
        if (steps.size > FELT) steps.clear();
        steps.set(key, (h = terrain.heightAt(body, over(i * STEP, k * STEP), FINE)));
      }
      return h;
    },
    at: (p) => (whole(p) ? fine : coarse)(...p),
    exact: (p) => (whole(p) ? terrain.heightAt(body, over(...p)) : coarse(...p)),
  };
}
