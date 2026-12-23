/**
 * Which docked links of a vessel hold it together alone, and what hangs on each of them.
 *
 * The parts are the nodes of a graph, their joints and the docked links its edges. One walk of it numbers the parts so
 * that everything beyond an edge of the walk stands in one run of the numbering, and finds the edges no other way leads
 * around (the bridges). A link that is one divides the vessel into a run of parts and the rest; any other is a link of a
 * ring. The walk is made once for a part set and its links; the masses of all sides are then sums over one pass.
 */
import { partMass } from './massProps';
import { structureOf } from './structure';
import type { Vessel } from './types';

/** The lighter side of a link: its mass, kg, and its moment as point masses about its own centre of mass, kg m^2. */
export interface LinkSide {
  mass: number;
  inertia: number;
}

interface Walk {
  /** Part `a` and part `b` of every link the walk was made of. */
  links: number[];
  /** The parts in the order of the walk. */
  order: Int32Array;
  /** Per link: the run of `order` beyond it (from, to), or -1 for a link of a ring; and whether port part `a` is in the run. */
  from: Int32Array;
  to: Int32Array;
  aInside: boolean[];
}

const walks = new WeakMap<object, Walk>();

function walkOf(v: Vessel): Walk {
  const key = structureOf(v);
  const links = v.links;
  const had = walks.get(key);
  // (A ring that is closed or opened changes the links and not the structure.)
  if (had !== undefined && had.links.length === 2 * links.length && links.every((l, k) => had.links[2 * k] === l.a && had.links[2 * k + 1] === l.b)) return had;
  const n = v.parts.length;
  // The edges: joints 0..n-1 (a part to its parent), then the links.
  const edges: number[][] = Array.from({ length: n }, () => []);
  const other = (e: number, i: number): number => {
    const a = e < n ? e : links[e - n]!.a;
    return a === i ? (e < n ? v.parts[e]!.parent : links[e - n]!.b) : a;
  };
  for (let i = 0; i < n; i++) {
    const p = v.parts[i]!.parent;
    if (p < 0) continue;
    edges[i]!.push(i);
    edges[p]!.push(i);
  }
  links.forEach((l, k) => {
    edges[l.a]!.push(n + k);
    edges[l.b]!.push(n + k);
  });
  const order = new Int32Array(n);
  const at = new Int32Array(n).fill(-1);
  // The lowest number a part's run reaches by an edge the walk did not take.
  const low = new Int32Array(n);
  const next = new Int32Array(n);
  const by = new Int32Array(n).fill(-1);
  const from = new Int32Array(links.length).fill(-1);
  const to = new Int32Array(links.length).fill(-1);
  const aInside: boolean[] = links.map(() => false);
  let count = 0;
  const enter = (i: number): void => {
    at[i] = low[i] = count;
    order[count++] = i;
  };
  for (let root = 0; root < n; root++) {
    if (at[root] !== -1) continue;
    enter(root);
    const stack = [root];
    while (stack.length > 0) {
      const i = stack[stack.length - 1]!;
      if (next[i]! < edges[i]!.length) {
        const e = edges[i]![next[i]!++]!;
        if (e === by[i]) continue;
        const j = other(e, i);
        if (at[j] === -1) {
          by[j] = e;
          enter(j);
          stack.push(j);
        } else low[i] = Math.min(low[i]!, at[j]!);
        continue;
      }
      stack.pop();
      if (stack.length === 0) continue;
      const up = stack[stack.length - 1]!;
      low[up] = Math.min(low[up]!, low[i]!);
      const k = by[i]! - n;
      if (k >= 0 && low[i]! > at[up]!) {
        from[k] = at[i]!;
        to[k] = count;
        aInside[k] = links[k]!.a === i;
      }
    }
  }
  const walk: Walk = { links: links.flatMap((l) => [l.a, l.b]), order, from, to, aInside };
  walks.set(key, walk);
  return walk;
}

/** The lighter side of every docked link, by the masses the parts have now; null where the link's removal divides nothing (a ring). */
export function lighterSides(v: Vessel): (LinkSide | null)[] {
  const w = walkOf(v);
  const n = w.order.length;
  // Sums of mass, first and second moment over the parts before each place of the order, about the vessel's origin.
  const sum = new Float64Array(5 * (n + 1));
  for (let i = 0, o = 0; i < n; i++, o += 5) {
    const p = v.parts[w.order[i]!]!;
    const m = partMass(p);
    const { x, y, z } = p.pos;
    sum[o + 5] = sum[o]! + m;
    sum[o + 6] = sum[o + 1]! + m * x;
    sum[o + 7] = sum[o + 2]! + m * y;
    sum[o + 8] = sum[o + 3]! + m * z;
    sum[o + 9] = sum[o + 4]! + m * (x * x + y * y + z * z);
  }
  return v.links.map((_, k) => {
    if (w.from[k] === -1) return null;
    const inside = [0, 1, 2, 3, 4].map((q) => sum[5 * w.to[k]! + q]! - sum[5 * w.from[k]! + q]!);
    const beyond = inside.map((x, q) => sum[5 * n + q]! - x);
    const [sideA, sideB] = w.aInside[k] ? [inside, beyond] : [beyond, inside];
    const s = sideA![0]! <= sideB![0]! ? sideA! : sideB!;
    const mass = s[0]!;
    if (!(mass > 0)) return null;
    return { mass, inertia: Math.max(0, s[4]! - (s[1]! * s[1]! + s[2]! * s[2]! + s[3]! * s[3]!) / mass) };
  });
}
