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

/** Samples along a tile of heights, as a power of two. */
const SAMPLES = 8;

interface Patch {
  /** m over the reference radius; NaN: not asked for yet. */
  heights: Float32Array;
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
  /** Whether the ground at a point is in; elsewhere only the coarse map speaks. */
  whole(p: Xy): boolean;
}

/** `worked`: where somebody may have shaped the ground, within so many metres of a point; the coarse map is felt closely there. */
export function lieOf(terrain: TerrainProvider, body: string, radius: number, plane: TangentFrame, pitch: number, worked: (p: Xy, reach: number) => boolean): Lie {
  const side = SIDE * pitch;
  const kept = new Map<number, Patch>();
  const passing = new Map<number, Patch>();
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
        there = { heights: new Float32Array(SIDE * SIDE).fill(NaN), whole, step, way };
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
    at: (p) => (whole(p) ? fine : coarse)(...p),
    exact: (p) => (whole(p) ? terrain.heightAt(body, over(...p)) : coarse(...p)),
  };
}
