/**
 * Walls: outside, inside and the reveals of their openings, made of the very cells their solids are made of, so nobody walks into what
 * is not seen or through what is.
 */
import type { WallDef } from '@/core/contracts/form';
import { add, cross, discColumns, type WallCell } from '@/core/form/cut';
import type { Vec3Tuple } from '@/core/math';
import { DEG } from '@/core/math/scalar';
import type { MeshBuilder } from '../geom/builder';
import { triangulate } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';
import { byLevel, holds, plainer, trianglesOf } from './shapes';

/** A corner in the wall's own two directions, as its cells are given. */
type Corner = readonly [u: number, v: number];

/** How a wall's two directions lie in the form: seen from outside u runs to the right and v up. */
interface Lie {
  /** The place `deep` metres under the outside; a free end lies a hair further in on its inner side. */
  at(c: Corner, deep: number): Vec3Tuple;
  out(u: number): Vec3Tuple;
  along(u: number): Vec3Tuple;
  up: Vec3Tuple;
  /** Metres of u at this depth, for the texture. */
  run(u: number, deep: number): number;
  /** The same corner however it is counted: a drum's angles begin again. */
  key(c: Corner): string;
  corners(cell: WallCell): Corner[];
}

/** A cap or a wall that meets the end of this one lies in the plane of that end: without this the two would flicker. Under what a solid may differ by, m. */
const HAIR = 0.0008;
const EPS = 1e-6;
const inward = (x: number, lo: number, hi: number, deep: number): number => (deep === 0 ? x : x < lo + EPS ? x + HAIR : x > hi - EPS ? x - HAIR : x);
const key = (u: number, v: number): string => `${Math.round(u * 1e5)},${Math.round(v * 1e5)}`;
const square = ([a, b, c, d]: WallCell): Corner[] => [[a, b], [c, b], [c, d], [a, d]];
const turned = (a: Vec3Tuple): Vec3Tuple => [-a[0], -a[1], -a[2]];

function lieOf(w: WallDef): Lie {
  if (w.kind === 'flat') {
    const out = cross(w.u, w.v);
    return {
      at: ([u, v], deep) => add(add(add(w.at, w.u, inward(u, 0, w.size[0], deep)), w.v, inward(v, 0, w.size[1], deep)), out, -deep),
      out: () => out,
      along: () => w.u,
      up: w.v,
      run: (u) => u,
      key: ([u, v]) => key(u, v),
      corners: square,
    };
  }
  if (w.kind === 'drum') {
    const side = cross(w.axis, w.zero);
    const round = (c: number, s: number): Vec3Tuple => add([w.zero[0] * c, w.zero[1] * c, w.zero[2] * c], side, s);
    const out = (deg: number): Vec3Tuple => round(Math.cos(deg * DEG), Math.sin(deg * DEG));
    return {
      at: ([u, v], deep) => add(add(w.at, out(u), w.radius - deep), w.axis, inward(v, -w.length / 2, w.length / 2, deep)),
      out,
      along: (deg) => round(-Math.sin(deg * DEG), Math.cos(deg * DEG)),
      up: w.axis,
      run: (u, deep) => u * DEG * (w.radius - deep),
      key: ([u, v]) => key(u > 360 - EPS ? u - 360 : u, v),
      corners: square,
    };
  }
  const side = cross(w.up, w.out);
  const R = w.radius;
  return {
    at: ([u, v], deep) => add(add(add(w.at, side, u), w.up, v), w.out, -deep),
    out: () => w.out,
    along: () => side,
    up: w.up,
    run: (u) => u,
    key: ([u, v]) => key(u, v),
    corners(cell) {
      const low: Corner[] = [];
      const high: Corner[] = [];
      for (const u of discColumns(R, cell)) {
        const h = Math.sqrt(Math.max(0, R * R - u * u));
        const [v0, v1] = [Math.max(cell[1], -h), Math.min(cell[3], h)];
        low.push([u, v0]);
        if (v1 - v0 > EPS) high.push([u, v1]);
      }
      return [...low, ...high.reverse()];
    },
  };
}

/** The outlines of the cells, anticlockwise from outside, with the corners of their neighbours set into their upright sides: no edge of one ends in the middle of another's. */
function outlines(lie: Lie, cells: readonly WallCell[]): Corner[][] {
  const raw = cells.map((c) => lie.corners(c));
  const heights = new Map<string, Set<number>>();
  const column = (u: number): string => lie.key([u, 0]);
  for (const [u, v] of raw.flat()) {
    const at = heights.get(column(u));
    if (at) at.add(v);
    else heights.set(column(u), new Set([v]));
  }
  return raw.map((loop) =>
    loop.flatMap((p, i): Corner[] => {
      const q = loop[(i + 1) % loop.length]!;
      if (Math.abs(p[0] - q[0]) > EPS) return [p];
      const [lo, hi] = [Math.min(p[1], q[1]) + EPS, Math.max(p[1], q[1]) - EPS];
      const between = [...heights.get(column(p[0]))!].filter((v) => v > lo && v < hi).sort((a, b) => (q[1] > p[1] ? a - b : b - a));
      return [p, ...between.map((v): Corner => [p[0], v])];
    }),
  );
}

/**
 * A flat wall as one outline (turning left) with its openings (turning right), for the levels at which nobody sees whether it is made of
 * its cells: a round one with fewer corners, up to `off` out of the true line. Null where it falls into pieces or two openings meet in a corner.
 */
function whole(lie: Lie, loops: readonly Corner[][], off: number): Corner[][] | null {
  const edges = new Map<string, readonly [Corner, Corner]>();
  for (const loop of loops) loop.forEach((p, i) => edges.set(`${lie.key(p)}>${lie.key(loop[(i + 1) % loop.length]!)}`, [p, loop[(i + 1) % loop.length]!]));
  const next = new Map<string, readonly [Corner, Corner]>();
  for (const [p, q] of edges.values()) {
    if (edges.has(`${lie.key(q)}>${lie.key(p)}`)) continue;
    if (next.has(lie.key(p))) return null;
    next.set(lie.key(p), [p, q]);
  }
  const rings: Corner[][] = [];
  while (next.size > 0) {
    const ring: Corner[] = [];
    for (let edge = next.values().next().value; edge; edge = next.get(lie.key(edge[1]))) {
      next.delete(lie.key(edge[0]));
      ring.push(edge[0]);
    }
    rings.push(
      ring.filter((q, i) => {
        const [p, r] = [ring[(i + ring.length - 1) % ring.length]!, ring[(i + 1) % ring.length]!];
        return Math.abs((q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0])) > EPS;
      }),
    );
  }
  const area = (ring: readonly Corner[]): number => ring.reduce((s, p, i) => s + p[0] * ring[(i + 1) % ring.length]![1] - p[1] * ring[(i + 1) % ring.length]![0], 0);
  rings.sort((a, b) => area(b) - area(a));
  if (rings.filter((r) => area(r) > 0).length !== 1) return null;
  const [outline, ...openings] = rings as [Corner[], ...Corner[][]];
  const plain = plainer(outline, off);
  return [openings.every((o) => holds(plain, o)) ? plain : outline, ...openings];
}

export function layWall(def: WallDef, cells: readonly WallCell[], ctx: PieceContext, b: MeshBuilder): void {
  if (b.skips) return;
  const lie = lieOf(def);
  const parts = outlines(lie, cells);
  const plain = ctx.level > 1 && def.kind !== 'drum' ? whole(lie, parts, byLevel(ctx.level, 0, 0, 0.04, 0.12)) : null;
  const loops = plain ?? parts;
  const far = ctx.level === 3;
  b.begin(!far, 'wall');

  const face = (group: 'out' | 'in', deep: number, ao: number): void => {
    ctx.face(group);
    b.masks(0, ao, 0, 0);
    const inner = group === 'in';
    const corner = (c: Corner): number => {
      const [n, t] = [lie.out(c[0]), lie.along(c[0])];
      const u = lie.run(c[0], deep);
      return b.vt(lie.at(c, deep), inner ? turned(n) : n, inner ? turned(t) : t, inner ? -u : u, c[1]);
    };
    if (plain) {
      const ids = new Map(plain.flat().map((c) => [lie.key(c), corner(c)]));
      for (const t of trianglesOf(plain[0]!, plain.slice(1))) {
        const [p, q, r] = t.map((c) => ids.get(lie.key(c))!) as [number, number, number];
        if (inner) b.tri(p, r, q);
        else b.tri(p, q, r);
      }
      return;
    }
    for (const loop of loops) {
      const ids = loop.map(corner);
      const tris = triangulate(loop);
      for (let i = 0; i < tris.length; i += 3) b.tri(ids[tris[i]!]!, ids[tris[i + (inner ? 2 : 1)]!]!, ids[tris[i + (inner ? 1 : 2)]!]!);
    }
  };
  face('out', 0, 1);
  // At the horizon nobody looks in, and through a doorway less than a pixel shows.
  if (far) return;
  face('in', def.thick, 0.9);

  // A side that is no neighbour's is an opening's or an end of the wall.
  const sides = new Set(loops.flatMap((l) => l.map((p, i) => `${lie.key(p)}>${lie.key(l[(i + 1) % l.length]!)}`)));
  ctx.face('reveal');
  b.masks(0.15, 0.85, 0, 0);
  const rim = def.kind === 'disc' ? def.radius : Infinity;
  loops.forEach((loop, k) => {
    const cell = plain ? null : cells[k]!;
    loop.forEach((p, i) => {
      const q = loop[(i + 1) % loop.length]!;
      if (sides.has(`${lie.key(q)}>${lie.key(p)}`)) return;
      const [du, dv] = [lie.run(q[0], 0) - lie.run(p[0], 0), q[1] - p[1]];
      const l = Math.hypot(du, dv);
      const onRim = (c: Corner): boolean => Math.hypot(c[0], c[1]) > rim - EPS;
      const level = cell !== null && p[1] === q[1] && (p[1] === cell[1] || p[1] === cell[3]);
      const curved = !level && p[0] !== q[0] && onRim(p) && onRim(q);
      const row = [p, q].map((c) => {
        const [nu, nv] = curved ? [c[0] / rim, c[1] / rim] : [dv / l, -du / l];
        const a = lie.along(c[0]);
        const n: Vec3Tuple = add([a[0] * nu, a[1] * nu, a[2] * nu], lie.up, nv);
        const s = (lie.run(c[0], 0) * du + c[1] * dv) / l;
        const t = turned(lie.out(c[0]));
        return [0, def.thick].map((deep) => b.vt(lie.at(c, deep), n, t, deep, s));
      });
      b.quad(row[0]![0]!, row[0]![1]!, row[1]![1]!, row[1]![0]!);
    });
  });
}

export const wallPieces: readonly PieceDef[] = [
  {
    id: 'wall',
    faces: ['out', 'in', 'reveal'],
    args: {},
    make(_args, ctx, b) {
      if (!ctx.wall) throw new Error('piece "wall" is the skin of a wall of the form and is not put into a look by hand');
      layWall(ctx.wall.def, ctx.wall.cells as readonly WallCell[], ctx, b);
    },
  },
];
