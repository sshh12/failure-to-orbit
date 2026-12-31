/** What several pieces share: how fine a level is, flat outlines with holes, solids of an outline. */
import type { MeshBuilder } from '../geom/builder';
import type { PieceContext } from './schema';

export type P2 = readonly [number, number];
type Level = PieceContext['level'];

/** The value of a level: 0, 1, 2, 3. */
export const byLevel = <T>(level: Level, ...of: readonly [T, T, T, T]): T => of[level];

/** What is thinner than this, m, is under a pixel or two wherever the level is drawn. */
const FINEST = [0, 0.01, 0.04, 0.15] as const;
export const tooFine = (level: Level, size: number): boolean => size < FINEST[level];

const area2 = (ring: readonly P2[]): number => ring.reduce((s, a, i) => s + a[0] * ring[(i + 1) % ring.length]![1] - a[1] * ring[(i + 1) % ring.length]![0], 0);
const turnsLeft = (ring: readonly P2[], left: boolean): P2[] => (area2(ring) > 0 === left ? [...ring] : [...ring].reverse());
const cross = (a: P2, b: P2, c: P2): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const same = (a: P2, b: P2): boolean => a[0] === b[0] && a[1] === b[1];

/** A ring without corners that the next repeats, as the first repeats the last where an outline is written closed. */
function corners(ring: readonly P2[]): P2[] {
  const out = ring.filter((p, i) => {
    const q = ring[(i + 1) % ring.length]!;
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-5;
  });
  if (out.length < 3) throw new Error('an outline needs three corners that lie apart');
  return out;
}

/** Whether a ring lies inside another and touches none of its edges. */
export function holds(outer: readonly P2[], inner: readonly P2[]): boolean {
  const [x, y] = inner[0]!;
  let inside = false;
  for (let i = 0; i < outer.length; i++) {
    const [a, b] = [outer[i]!, outer[(i + 1) % outer.length]!];
    if (a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0])) inside = !inside;
    for (let j = 0; j < inner.length; j++) {
      const [c, d] = [inner[j]!, inner[(j + 1) % inner.length]!];
      if (cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0) return false;
    }
  }
  return inside;
}

/** A ring without the corners that stand less than `off` out of the line of the others (Douglas and Peucker). */
export function plainer(ring: readonly P2[], off: number): P2[] {
  if (off <= 0 || ring.length < 5) return [...ring];
  const far = (from: P2, pts: readonly P2[]): number => pts.reduce((best, p, i) => (Math.hypot(p[0] - from[0], p[1] - from[1]) > Math.hypot(pts[best]![0] - from[0], pts[best]![1] - from[1]) ? i : best), 0);
  const cut = far(ring[0]!, ring);
  const run = (pts: readonly P2[]): P2[] => {
    const [a, b] = [pts[0]!, pts[pts.length - 1]!];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let worst = 0;
    let at = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs(cross(a, b, pts[i]!)) / l;
      if (d > worst) [worst, at] = [d, i];
    }
    return worst <= off ? [a] : [...run(pts.slice(0, at + 1)), ...run(pts.slice(at))];
  };
  const out = [...run(ring.slice(0, cut + 1)), ...run([...ring.slice(cut), ring[0]!])];
  return out.length > 2 ? out : [...ring];
}

/** Triangles of a flat outline (turning left) less its holes (turning right); every corner of either is used, so what is beside it fits. */
export function trianglesOf(outline: readonly P2[], holes: readonly (readonly P2[])[] = []): [P2, P2, P2][] {
  let ring = [...outline];
  const rightmost = (h: readonly P2[]): number => h.reduce((best, p, i) => (p[0] > h[best]![0] ? i : best), 0);
  for (const hole of [...holes].sort((a, b) => b[rightmost(b)]![0] - a[rightmost(a)]![0])) {
    // A cut from the hole's rightmost corner to a corner of the ring that sees it makes one ring of the two.
    const m = rightmost(hole);
    const M = hole[m]!;
    let hit = Infinity;
    let to = -1;
    for (let i = 0; i < ring.length; i++) {
      const [a, b] = [ring[i]!, ring[(i + 1) % ring.length]!];
      if (a[1] > M[1] || b[1] < M[1] || a[1] === b[1]) continue;
      const x = a[0] + ((M[1] - a[1]) / (b[1] - a[1])) * (b[0] - a[0]);
      if (x < M[0] || x >= hit) continue;
      hit = x;
      to = a[0] > b[0] ? i : (i + 1) % ring.length;
    }
    if (to < 0) throw new Error('a hole or a mark lies outside the outline');
    const I: P2 = [hit, M[1]];
    let P = ring[to]!;
    const slope = (p: P2): number => Math.abs(p[1] - M[1]) / Math.max(p[0] - M[0], 1e-12);
    const [lo, hi] = P[1] < M[1] ? [P, I] : [I, P];
    let best = slope(P);
    for (let i = 0; i < ring.length; i++) {
      const q = ring[i]!;
      if (q[0] < M[0] || same(q, P) || cross(M, lo, q) < 0 || cross(lo, hi, q) < 0 || cross(hi, M, q) < 0) continue;
      const s = slope(q);
      const [before, after] = [ring[(i + ring.length - 1) % ring.length]!, ring[(i + 1) % ring.length]!];
      const reflex = cross(before, q, after) <= 0;
      if (reflex && (s < best || (s === best && q[0] < P[0]))) [best, to, P] = [s, i, q];
    }
    ring = [...ring.slice(0, to + 1), ...hole.slice(m), ...hole.slice(0, m + 1), ...ring.slice(to)];
  }

  const out: [P2, P2, P2][] = [];
  const count = ring.length;
  const next = Int32Array.from({ length: count }, (_, i) => (i + 1) % count);
  const prev = Int32Array.from({ length: count }, (_, i) => (i + count - 1) % count);
  // Why a corner is no ear, so that a deck with hundreds of corners does not ask of all of them again for every ear that is cut
  // off: another corner that lies in it, which holds until that one or a neighbour goes; or that it is too thin.
  const [UNKNOWN, THIN] = [-1, -2];
  const why = new Int32Array(count).fill(UNKNOWN);
  let [first, left] = [0, count];
  // Well shaped ears first: a needle left for later often is part of a better one by then.
  let least = 0.2;
  const look = (i: number): number => {
    const [a, b, c] = [ring[prev[i]!]!, ring[i]!, ring[next[i]!]!];
    const size = cross(a, b, c);
    const longest = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1]), Math.hypot(a[0] - c[0], a[1] - c[1]));
    if (size <= least * longest * longest) return THIN;
    for (let k = 0, j = first; k < left; k++, j = next[j]!) {
      const p = ring[j]!;
      if (cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9 && !same(p, a) && !same(p, b) && !same(p, c)) return j;
    }
    return UNKNOWN;
  };
  while (left > 3) {
    let ear = -1;
    for (let k = 0, i = first; k < left && ear < 0; k++, i = next[i]!) if (why[i] === UNKNOWN && (why[i] = look(i)) === UNKNOWN) ear = i;
    if (ear < 0) {
      if (least < 1e-9) throw new Error('an outline crosses itself, or a hole or a mark touches another line');
      least = least > 1e-3 ? least / 10 : 0;
      if (least === 0) least = 1e-10;
      for (let i = 0; i < count; i++) if (why[i] === THIN) why[i] = UNKNOWN;
      continue;
    }
    const [before, after] = [prev[ear]!, next[ear]!];
    out.push([ring[before]!, ring[ear]!, ring[after]!]);
    [next[before], prev[after]] = [after, before];
    if (ear === first) first = after;
    left--;
    why[before] = why[after] = UNKNOWN;
    for (let i = 0; i < count; i++) if (why[i] === ear) why[i] = UNKNOWN;
  }
  out.push([ring[first]!, ring[next[first]!]!, ring[prev[first]!]!]);
  return out;
}

const near = (x: number): number => Math.round(x * 1e5) / 1e5;
/** A corner a hair beside a tile's line stands on it: no needle between the two. */
const onLine = (x: number, tile: number): number => (Math.abs(x - Math.round(x / tile) * tile) < 0.002 ? Math.round(x / tile) * tile : x);

/** A convex outline cut along x or y = k * tile. Cuts are the same whichever neighbour makes them. */
function tiles(poly: readonly P2[], tile: number): P2[][] {
  let done: P2[][] = [[...poly]];
  for (const axis of [0, 1] as const) {
    done = done.flatMap((p) => {
      const out: P2[][] = [];
      let rest = p;
      const lo = Math.min(...p.map((q) => q[axis]));
      const hi = Math.max(...p.map((q) => q[axis]));
      for (let k = Math.floor(lo / tile) + 1; k * tile < hi - 1e-4; k++) {
        const line = k * tile;
        if (line < lo + 1e-4) continue;
        const [below, above]: [P2[], P2[]] = [[], []];
        rest.forEach((a, i) => {
          const b = rest[(i + 1) % rest.length]!;
          const [da, db] = [a[axis] - line, b[axis] - line].map((d) => (Math.abs(d) < 1e-4 ? 0 : d)) as [number, number];
          if (da <= 0) below.push(a);
          if (da >= 0) above.push(a);
          if (da * db < 0) {
            const q = between(a, b, axis, line);
            below.push(q);
            above.push(q);
          }
        });
        if (below.length > 2) out.push(below);
        rest = above;
      }
      if (rest.length > 2) out.push(rest);
      return out;
    });
  }
  return done;
}

function between(a: P2, b: P2, axis: 0 | 1, line: number): P2 {
  const [p, q] = a[axis] < b[axis] ? [a, b] : [b, a];
  const other = near(p[1 - axis]! + ((line - p[axis]) / (q[axis] - p[axis])) * (q[1 - axis]! - p[1 - axis]!));
  return axis === 0 ? [line, other] : [other, line];
}

/** A ring with a corner wherever the tiles' lines cross it. */
function cutRing(ring: readonly P2[], tile: number): P2[] {
  return ring.flatMap((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    let run: P2[] = [a, b];
    for (const axis of [0, 1] as const) {
      const lo = Math.min(a[axis], b[axis]);
      const hi = Math.max(a[axis], b[axis]);
      for (let k = Math.floor(lo / tile) + 1; k * tile < hi - 1e-4; k++) {
        const line = k * tile;
        if (line < lo + 1e-4) continue;
        const at = run.findIndex((p, j) => j + 1 < run.length && (p[axis] - line) * (run[j + 1]![axis] - line) < 0 && Math.min(Math.abs(p[axis] - line), Math.abs(run[j + 1]![axis] - line)) >= 1e-4);
        if (at >= 0) run = [...run.slice(0, at + 1), between(run[at]!, run[at + 1]!, axis, line), ...run.slice(at + 1)];
      }
    }
    return run.slice(0, -1);
  });
}

/** A ring moved `by` to its left at every edge. */
function inset(ring: readonly P2[], by: number): P2[] {
  return ring.map((p, i) => {
    const [a, c] = [ring[(i + ring.length - 1) % ring.length]!, ring[(i + 1) % ring.length]!];
    const [l1, l2] = [Math.hypot(p[0] - a[0], p[1] - a[1]), Math.hypot(c[0] - p[0], c[1] - p[1])];
    const [n1, n2]: [P2, P2] = [[-(p[1] - a[1]) / l1, (p[0] - a[0]) / l1], [-(c[1] - p[1]) / l2, (c[0] - p[0]) / l2]];
    const k = by / Math.max(1 + n1[0] * n2[0] + n1[1] * n2[1], 0.25);
    return [p[0] + (n1[0] + n2[0]) * k, p[1] + (n1[1] + n2[1]) * k];
  });
}

export interface Slab {
  outline: readonly P2[];
  holes?: readonly (readonly P2[])[];
  /** Outlines let into the top in a face of their own, or laid `over` it: then with their measures (PbrMaterialDef.laid). */
  marks?: readonly (readonly P2[])[];
  over?: boolean;
  z: readonly [from: number, to: number];
  /** Width of the broken edge at top and bottom. */
  chamfer?: number;
  /** Top and underside in squares of this side at most, m; not together with a chamfer. */
  tile?: number;
  face: { side(): void; top(): void; under(): void; mark?(): void };
}

/** What is painted over a face stands off it by this, m: less than anybody sees, more than depth is rounded by near the eye. */
const PAINT = 0.002;

/** The measures of a mark: its longest side, half its length and width, and where a point is from its middle, along and across. */
function measured(ring: readonly P2[]): { along: P2; half: P2; at(p: P2): P2 } {
  let [longest, along]: [number, P2] = [0, [1, 0]];
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > longest) [longest, along] = [l, [(b[0] - a[0]) / l, (b[1] - a[1]) / l]];
  });
  const on = (p: P2): P2 => [p[0] * along[0] + p[1] * along[1], p[1] * along[0] - p[0] * along[1]];
  const all = ring.map(on);
  const end = (most: (...x: number[]) => number): P2 => [most(...all.map((q) => q[0])), most(...all.map((q) => q[1]))];
  const [lo, hi] = [end(Math.min), end(Math.max)];
  return {
    along,
    half: [(hi[0] - lo[0]) / 2, (hi[1] - lo[1]) / 2],
    at: (p) => {
      const q = on(p);
      return [q[0] - (lo[0] + hi[0]) / 2, q[1] - (lo[1] + hi[1]) / 2];
    },
  };
}

/** The solid over a flat outline of the xy plane, facing +z. */
export function slab(b: MeshBuilder, s: Slab, tag = 'slab'): void {
  if (b.skips) return;
  const [z0, z1] = s.z;
  const c = s.chamfer ?? 0;
  const tile = s.tile ?? Infinity;
  const cut = Number.isFinite(tile);
  const ringOf = (r: readonly P2[], left: boolean): P2[] => turnsLeft(corners(cut ? r.map((p): P2 => [onLine(p[0], tile), onLine(p[1], tile)]) : r), left);
  const rings = [ringOf(s.outline, true), ...(s.holes ?? []).map((h) => ringOf(h, false))];
  const marks = (s.marks ?? []).map((m) => ringOf(m, true));
  b.begin(true, tag);

  s.face.side();
  const k = Math.SQRT1_2;
  for (const whole of rings) {
    const ring = cut ? cutRing(whole, tile) : whole;
    const inner = c > 0 ? inset(ring, c) : ring;
    let run = 0;
    ring.forEach((p, i) => {
      const j = (i + 1) % ring.length;
      const q = ring[j]!;
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const t: P2 = [(q[0] - p[0]) / l, (q[1] - p[1]) / l];
      const band = (a: P2, d: P2, za: number, e: P2, f: P2, zb: number, flat: number, up: number, v: number, dv: number): void => {
        const at = (r: P2, z: number, u: number, w: number): number => b.v(r[0], r[1], z, t[1] * flat, -t[0] * flat, up, t[0], t[1], 0, u, w);
        b.quad(at(a, za, run, v), at(d, za, run + l, v), at(e, zb, run + l, v + dv), at(f, zb, run, v + dv));
      };
      band(p, q, z0 + c, q, p, z1 - c, 1, 0, c * 1.4, z1 - z0 - 2 * c);
      if (c > 0) {
        band(inner[i]!, inner[j]!, z0, q, p, z0 + c, k, -k, 0, c * 1.4);
        band(p, q, z1 - c, inner[j]!, inner[i]!, z1, k, k, z1 - z0, c * 1.4);
      }
      run += l;
    });
  }

  const sheet = (tris: readonly [P2, P2, P2][], z: number, up: boolean, mark?: ReturnType<typeof measured>): void => {
    const known = new Map<string, number>();
    const corner = (p: P2): number => {
      const key = `${p[0]},${p[1]}`;
      let i = known.get(key);
      if (i !== undefined) return i;
      if (mark) {
        const [[tx, ty], [length, width], [u, v]] = [mark.along, mark.half, mark.at(p)];
        i = b.v(p[0], p[1], z, 0, 0, 1, tx * width, ty * width, 0, u, v, length);
      } else i = b.v(p[0], p[1], z, 0, 0, up ? 1 : -1, 1, 0, 0, p[0], up ? p[1] : -p[1]);
      known.set(key, i);
      return i;
    };
    for (const tri of tris) {
      for (const poly of cut ? tiles(tri, tile) : [tri]) {
        // The fan whose smallest triangle is largest: a corner may lie on the line of its neighbours.
        let from = 0;
        let best = -1;
        for (let i = 0; i < poly.length && poly.length > 3; i++) {
          let least = Infinity;
          for (let j = 1; j < poly.length - 1; j++) least = Math.min(least, cross(poly[i]!, poly[(i + j) % poly.length]!, poly[(i + j + 1) % poly.length]!));
          if (least > best) [best, from] = [least, i];
        }
        for (let j = 1; j < poly.length - 1; j++) {
          const [p, q, r] = [corner(poly[from]!), corner(poly[(from + j) % poly.length]!), corner(poly[(from + j + 1) % poly.length]!)];
          if (up) b.tri(p, q, r);
          else b.tri(p, r, q);
        }
      }
    }
  };
  const capped = c > 0 ? rings.map((r) => inset(r, c)) : rings;
  s.face.top();
  sheet(trianglesOf(capped[0]!, [...capped.slice(1), ...(s.over ? [] : marks.map((m) => [...m].reverse()))]), z1, true);
  if (marks.length > 0 && !s.over) {
    s.face.mark?.();
    for (const m of marks) sheet(trianglesOf(m), z1, true);
  }
  s.face.under();
  sheet(trianglesOf(capped[0]!, capped.slice(1)), z0, false);
  if (marks.length > 0 && s.over) {
    b.begin(false, 'marks');
    s.face.mark?.();
    for (const m of marks) sheet(trianglesOf(m), z1 + PAINT, true, measured(m));
  }
}
