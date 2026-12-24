/**
 * Bodies from sections: hulls, fuselages, car bodies, limbs, helmets. A section is [place on the axis, half width, bottom,
 * top, corners]: a round squared off by `corners` (2 = an ellipse, 12 = nearly a box). Along x or y bottom and top are
 * heights (z), along z they are y. `smooth`: 0 = straight from section to section with an edge at each, 1 = one curve through all.
 */
import { cross3, dot3, len3, norm3, sub3, xf, type MeshBuilder, type Xf } from '../geom/builder';
import type { Vec3Tuple } from '@/core/math';
import type { PieceContext, PieceDef } from './schema';
import { byLevel } from './shapes';

/** Half width, middle, half height, corners. */
type Shape = [w: number, c: number, h: number, n: number];
interface Row {
  a: number;
  shape: Shape;
  /** The same along the axis: change per metre. */
  slope: Shape;
}

/** Thinner than this a body ends in a flat end no eye finds. */
const THIN = 0.004;

const shapeOf = (s: readonly number[], arch: boolean): Shape => {
  const [, w, lo, hi, n] = s as [number, number, number, number, number];
  return arch ? [Math.max(w, THIN), lo, Math.max(hi - lo, THIN), Math.max(n, 1.2)] : [Math.max(w, THIN), (lo + hi) / 2, Math.max((hi - lo) / 2, THIN), Math.max(n, 1.2)];
};

/** Slopes of a curve through the points that never swings past one (Fritsch and Carlson). */
function slopesOf(a: readonly number[], v: readonly number[]): number[] {
  const d = v.slice(1).map((x, i) => (x - v[i]!) / (a[i + 1]! - a[i]!));
  return v.map((_, i) => {
    if (i === 0) return d[0]!;
    if (i === v.length - 1) return d[i - 1]!;
    const [p, q] = [d[i - 1]!, d[i]!];
    if (p * q <= 0) return 0;
    const [h0, h1] = [a[i]! - a[i - 1]!, a[i + 1]! - a[i]!];
    return (3 * (h0 + h1)) / ((2 * h1 + h0) / p + (h1 + 2 * h0) / q);
  });
}

/** The sections of a level: a curve is cut finely and thinned to what the level shows; a crease is two rows at one place. */
export function rowsOf(sections: readonly (readonly number[])[], smooth: number, level: PieceContext['level'], arch = false): Row[] {
  const secs = sections[0]![0]! > sections[sections.length - 1]![0]! ? [...sections].reverse() : sections;
  if (secs.length < 2) throw new Error('"sections" needs two sections');
  for (let i = 1; i < secs.length; i++) if (secs[i]![0]! - secs[i - 1]![0]! < 1e-3) throw new Error(`"sections" must go on along the axis by 1 mm or more, and ${secs[i]![0]} follows ${secs[i - 1]![0]}`);
  const a = secs.map((s) => s[0]!);
  const shapes = secs.map((s) => shapeOf(s, arch));
  const curves = [0, 1, 2, 3].map((k) => slopesOf(a, shapes.map((s) => s[k]!)));
  const rows: Row[] = [];
  const steps = smooth > 0 ? 8 : 1;
  for (let i = 0; i + 1 < secs.length; i++) {
    const h = a[i + 1]! - a[i]!;
    for (let j = 0; j <= steps; j++) {
      if (j === 0 && i > 0 && smooth >= 1) continue;
      const t = j / steps;
      const shape = [0, 0, 0, 0] as Shape;
      const slope = [0, 0, 0, 0] as Shape;
      for (let k = 0; k < 4; k++) {
        const [p, q, m, n] = [shapes[i]![k]!, shapes[i + 1]![k]!, curves[k]![i]! * h, curves[k]![i + 1]! * h];
        const curve = p + t * (m + t * (3 * (q - p) - 2 * m - n + t * (2 * (p - q) + m + n)));
        const rise = m + t * (2 * (3 * (q - p) - 2 * m - n) + 3 * t * (2 * (p - q) + m + n));
        shape[k] = p + (q - p) * t + (curve - p - (q - p) * t) * smooth;
        slope[k] = (q - p + (rise - q + p) * smooth) / h;
      }
      rows.push({ a: a[i]! + h * t, shape, slope });
    }
  }
  const size = Math.max(...shapes.map((s) => Math.max(s[0], s[2])));
  return thinned(rows, size * byLevel(level, 0.003, 0.012, 0.05, 0.15));
}

/** Rows left out where the straight body between their neighbours is as good. */
function thinned(rows: readonly Row[], off: number): Row[] {
  const keep = new Set([0, rows.length - 1]);
  const run = (i: number, k: number): void => {
    const [p, q] = [rows[i]!, rows[k]!];
    let worst = off;
    let at = -1;
    for (let j = i + 1; j < k; j++) {
      const r = rows[j]!;
      const t = (r.a - p.a) / Math.max(q.a - p.a, 1e-9);
      const miss = [0, 1, 2].map((c) => Math.abs(r.shape[c]! - p.shape[c]! - (q.shape[c]! - p.shape[c]!) * t));
      const d = Math.max(miss[0]!, miss[1]! + miss[2]!);
      if (d > worst) [worst, at] = [d, j];
    }
    if (at < 0) return;
    keep.add(at);
    // Both rows of a crease, or its edge would be rounded.
    for (const j of [at - 1, at + 1]) if (j > i && j < k && rows[j]!.a - rows[at]!.a === 0) keep.add(j);
    run(i, at);
    run(at, k);
  };
  run(0, rows.length - 1);
  return rows.filter((_, i) => keep.has(i));
}

/** `k` + 1 points of a quarter of a squared round, from the side to the top, close together where it bends. */
function quarter([w, , h, n]: Shape, k: number): [number, number][] {
  const D = 32;
  const pts: [number, number][] = [];
  for (let i = 0; i <= D; i++) {
    const t = (i / D) * (Math.PI / 2);
    const [c, s] = i === D ? [0, 1] : [Math.cos(t), Math.sin(t)];
    const r = (c ** n + s ** n) ** (-1 / n);
    pts.push([c * r, s * r]);
  }
  const step = pts.slice(1).map(([x, z], i): [number, number] => [(x - pts[i]![0]) * w, (z - pts[i]![1]) * h]);
  const long = step.map(([x, z]) => Math.hypot(x, z));
  const total = long.reduce((s, l) => s + l, 0);
  const turn = step.map(([x, z], i) => (i === 0 ? 0 : Math.abs(Math.atan2(step[i - 1]![0] * z - step[i - 1]![1] * x, step[i - 1]![0] * x + step[i - 1]![1] * z))));
  const bend = turn.reduce((s, t) => s + t, 0) || 1;
  const run = [0];
  for (let i = 0; i < D; i++) run.push(run[i]! + (0.5 * long[i]!) / total + (0.25 * (turn[i]! + (turn[i + 1] ?? 0))) / bend);
  const out: [number, number][] = [];
  let i = 0;
  for (let j = 0; j <= k; j++) {
    const want = (j / k) * run[D]!;
    while (i < D - 1 && run[i + 1]! < want) i++;
    const f = j === k ? 1 : (want - run[i]!) / (run[i + 1]! - run[i]!);
    out.push([pts[i]![0] + (pts[i + 1]![0] - pts[i]![0]) * f, pts[i]![1] + (pts[i + 1]![1] - pts[i]![1]) * f]);
  }
  return out;
}

/** Points of a row in units of its half width and half height, from the bottom by the left over the top (an arch: from the left to the right). */
export function roundOf(shape: Shape, segs: number, arch = false): [number, number][] {
  const q = quarter(shape, segs / 4);
  const back = q.slice(0, -1).reverse();
  const over = [...q.map(([x, z]): [number, number] => [-x, z]), ...back];
  if (arch) return over;
  const under = [...back].reverse();
  return [[0, -1], ...back.map(([x, z]): [number, number] => [-x, -z]), ...over.slice(1), ...under.slice(1).map(([x, z]): [number, number] => [x, -z]), [0, -1]];
}

export const segmentsOf = (rows: readonly Row[], level: PieceContext['level']): number => {
  const size = Math.max(...rows.map((r) => Math.max(r.shape[0], r.shape[2])));
  return size < 0.2 ? byLevel(level, 24, 12, 8, 4) : byLevel(level, 48, 24, 12, 8);
};

/** The skin over the rows along +y: x is the width, z the height. Closed by its ends unless `cap` is null. */
export function skin(b: MeshBuilder, rows: readonly Row[], segs: number, face: { side(): void; top(): void; cap: (() => void) | null }, arch = false, tag = 'loft'): void {
  b.begin(!arch && face.cap !== null, tag);
  face.side();
  let along = 0;
  const ends: Vec3Tuple[][] = [];
  const first = b.vertexCount;
  const normals: Vec3Tuple[] = [];
  const grid = rows.map((row, r) => {
    const { a, slope } = row;
    const [w, c, h, n] = row.shape;
    if (r > 0) along += a - rows[r - 1]!.a;
    const units = roundOf(row.shape, segs, arch);
    const ring = units.map(([x, z]): Vec3Tuple => [x * w, a, c + z * h]);
    const step = ring.map((p, j) => (j > 0 ? len3(sub3(p, ring[j - 1]!)) : 0));
    // Maps are laid from the ridge down both sides: where the body swells, they are sheared least and alike left and right.
    let around = -step.slice(0, (ring.length + 1) / 2).reduce((s, l) => s + l, 0);
    const ids = units.map(([x, z], j) => {
      const p = ring[j]!;
      const [ax, az] = [Math.abs(x), Math.abs(z)];
      // The slope of |x/w|^n + |(z-c)/h|^n, which is 1 on the skin.
      const gx = (Math.sign(x) * ax ** (n - 1)) / w;
      const gz = (Math.sign(z) * az ** (n - 1)) / h;
      const change = (v: number): number => (v > 1e-6 ? v ** n * Math.log(v) : 0);
      const ga = -gx * x * slope[0] - gz * (slope[1] + z * slope[2]) + ((change(ax) + change(az)) * slope[3]) / n;
      const l = Math.hypot(gx, ga, gz);
      const g = Math.hypot(gx, gz);
      around += step[j]!;
      b.ao = gz < 0 ? 1 + (0.25 * gz) / l : 1;
      normals.push([gx / l, ga / l, gz / l]);
      return b.v(p[0], p[1], p[2], gx / l, ga / l, gz / l, gz / g, 0, -gx / g, around, along);
    });
    if (r === 0 || r === rows.length - 1) ends.push(ring);
    return { ids, ring };
  });
  // Where sections change so wildly that the smooth normals of a triangle look away from it, it is flat.
  const tri = (corners: readonly [number, Vec3Tuple][]): void => {
    const [[i, A], [j, B], [k, C]] = corners as [[number, Vec3Tuple], [number, Vec3Tuple], [number, Vec3Tuple]];
    const n = cross3(sub3(B, A), sub3(C, A));
    if (dot3(n, normals[i - first]!) + dot3(n, normals[j - first]!) + dot3(n, normals[k - first]!) > 0) return b.tri(i, j, k);
    const flat = norm3(n);
    const along = norm3(sub3(B, A));
    const side = cross3(flat, along);
    b.tri(b.vt(A, flat, along, 0, 0), b.vt(B, flat, along, dot3(sub3(B, A), along), 0), b.vt(C, flat, along, dot3(sub3(C, A), along), dot3(sub3(C, A), side)));
  };
  let onTop = false;
  for (let r = 0; r + 1 < grid.length; r++) {
    const [p, q] = [grid[r]!, grid[r + 1]!];
    if (rows[r + 1]!.a - rows[r]!.a < 1e-6) continue;
    for (let j = 0; j + 1 < p.ids.length; j++) {
      const [A, B, C, D] = [p.ring[j]!, p.ring[j + 1]!, q.ring[j + 1]!, q.ring[j]!];
      const [d, e] = [sub3(C, A), sub3(D, B)];
      const n = cross3(d, e);
      const up = n[2] > 0.7 * len3(n);
      if (up !== onTop) {
        onTop = up;
        if (up) face.top();
        else face.side();
      }
      // A twisted quad folds outward along its shorter way across.
      const [a, c, f, g]: [number, Vec3Tuple][] = [[p.ids[j]!, A], [p.ids[j + 1]!, B], [q.ids[j + 1]!, C], [q.ids[j]!, D]];
      if (len3(d) <= len3(e)) [[a!, c!, f!], [a!, f!, g!]].forEach(tri);
      else [[c!, f!, g!], [c!, g!, a!]].forEach(tri);
    }
  }
  if (arch || !face.cap) return;
  face.cap();
  ends.forEach((ring, e) => {
    const out = e === 0 ? -1 : 1;
    const { a, shape } = rows[e === 0 ? 0 : rows.length - 1]!;
    const at = (x: number, z: number): number => b.v(x, a, z, 0, out, 0, 1, 0, 0, x, -out * z);
    const mid = at(0, shape[1]);
    const ids = ring.map((p) => at(p[0], p[2]));
    for (let j = 0; j + 1 < ids.length; j++) {
      if (e === 0) b.tri(mid, ids[j + 1]!, ids[j]!);
      else b.tri(mid, ids[j]!, ids[j + 1]!);
    }
  });
}

/** Width, axis and height of the skin in the piece's own axes. */
const ALONG: Readonly<Record<string, Xf>> = {
  x: xf.fromAxes([0, 0, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1]),
  y: xf.identity(),
  z: xf.fromAxes([0, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 1, 0]),
};

export const loftPieces: readonly PieceDef[] = [
  {
    id: 'loft',
    faces: ['side', 'top', 'cap'],
    args: { sections: { is: 'rows', size: 5 }, axis: { is: 'word', of: ['x', 'y', 'z'], or: 'y' }, caps: { is: 'flag', or: true }, smooth: { is: 'number', or: 0 } },
    make(args, ctx, b) {
      const rows = rowsOf(args['sections'] as number[][], Math.min(Math.max(args['smooth'] as number, 0), 1), ctx.level);
      b.at(ALONG[args['axis'] as string]!, () =>
        skin(b, rows, segmentsOf(rows, ctx.level), { side: () => ctx.face('side'), top: () => ctx.face('top'), cap: args['caps'] ? () => ctx.face('cap') : null }),
      );
    },
  },
];
