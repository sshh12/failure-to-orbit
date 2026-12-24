/**
 * Leaves of doors, hatches and roller doors. A leaf stands with its middle at the origin: x across, y through it, z up. Its free edge,
 * where the hand goes, is at -x.
 */
import type { Vec3Tuple } from '@/core/math';
import { xf, type MeshBuilder } from '../geom/builder';
import { TAU, box, extrude, rod, torus, triangulate, tube } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';

type P2 = [x: number, z: number];

/** Anticlockwise from +x towards +z. */
export function roundRect(w: number, h: number, r: number, steps: number, [cx, cz]: P2 = [0, 0]): P2[] {
  const [x, z] = [w / 2 - r, h / 2 - r];
  const out: P2[] = [];
  for (const [k, sx, sz] of [[0, 1, 1], [1, -1, 1], [2, -1, -1], [3, 1, -1]] as const) {
    for (let i = 0; i <= steps; i++) {
      const a = ((k + i / steps) * TAU) / 4;
      out.push([cx + sx * x + r * Math.cos(a), cz + sz * z + r * Math.sin(a)]);
      if (r === 0) break;
    }
  }
  return out;
}

/**
 * The band in one plane between a convex rim and a convex hole in it, wherever in it the hole is. `front`: it looks along +y. The two
 * lists are the vertices of the corners.
 */
export function band(b: MeshBuilder, rim: readonly P2[], rimIds: readonly number[], hole: readonly P2[], holeIds: readonly number[], front: boolean): void {
  if (b.skips) return;
  const [n, m] = [rim.length, hole.length];
  const far = (p: P2, q: P2): number => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const left = (p: P2, q: P2, r: P2): boolean => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]) > 1e-9;
  /** A corner of the hole is in sight from a corner of the rim past one of the two sides that meet in it. */
  const seen = (r: number, h: number): boolean => !left(hole[(h + m - 1) % m]!, hole[h]!, rim[r]!) || !left(hole[h]!, hole[(h + 1) % m]!, rim[r]!);
  /** From a first bridge round both at once: of all the ways the one with the shortest bridges. Null = there is none. */
  const from = (first: number): number[] | null => {
    const cost = new Float64Array((n + 1) * (m + 1)).fill(Infinity);
    const onRim = new Uint8Array(cost.length);
    cost[0] = 0;
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= m; j++) {
        const at = i * (m + 1) + j;
        if (cost[at] === Infinity) continue;
        const [a0, a1] = [i % n, (i + 1) % n];
        const [b0, b1] = [(first + j) % m, (first + j + 1) % m];
        const step = (to: number, long: number, rimward: 0 | 1): void => {
          if (cost[at]! + long >= cost[to]!) return;
          cost[to] = cost[at]! + long;
          onRim[to] = rimward;
        };
        if (i < n && seen(a1, b0) && left(rim[a0]!, rim[a1]!, hole[b0]!)) step(at + m + 1, far(rim[a1]!, hole[b0]!), 1);
        if (j < m && left(rim[a0]!, hole[b1]!, hole[b0]!)) step(at + 1, far(rim[a0]!, hole[b1]!), 0);
      }
    }
    if (cost[cost.length - 1] === Infinity) return null;
    const out: number[] = [];
    for (let i = n, j = m; i > 0 || j > 0; ) {
      if (onRim[i * (m + 1) + j]) out.push(rimIds[--i]!, rimIds[(i + 1) % n]!, holeIds[(first + j) % m]!);
      else out.push(rimIds[i % n]!, holeIds[(first + j) % m]!, holeIds[(first + --j) % m]!);
    }
    return out;
  };
  const starts = hole.map((_, j) => j).filter((j) => seen(0, j)).sort((p, q) => far(rim[0]!, hole[p]!) - far(rim[0]!, hole[q]!));
  for (const first of starts) {
    const tris = from(first);
    if (!tris) continue;
    for (let i = 0; i < tris.length; i += 3) b.tri(tris[i]!, tris[i + (front ? 2 : 1)]!, tris[i + (front ? 1 : 2)]!);
    return;
  }
  throw new Error('a hole reaches over the rim of its plate');
}

/**
 * Closed plate from y0 to y1, `rim` its outline and `hole` what is cut out of it. Both run from +x towards +z
 * and are convex. `soft`: their sides are shaded as one curve.
 */
export function plate(b: MeshBuilder, rim: readonly P2[], hole: readonly P2[] | null, y0: number, y1: number, soft: { rim?: boolean; hole?: boolean } = {}, tag = 'plate'): void {
  if (b.skips) return;
  b.begin(true, tag);
  for (const front of [true, false]) {
    const [y, n] = front ? [y1, 1] : [y0, -1];
    const lay = (loop: readonly P2[]): number[] => loop.map((p) => b.v(p[0], y, p[1], 0, n, 0, 1, 0, 0, p[0], -n * p[1]));
    const a = lay(rim);
    if (hole) band(b, rim, a, hole, lay(hole), front);
    else {
      const tris = triangulate(rim);
      for (let i = 0; i < tris.length; i += 3) b.tri(a[tris[i]!]!, a[tris[i + (front ? 2 : 1)]!]!, a[tris[i + (front ? 1 : 2)]!]!);
    }
  }
  const side = (loop: readonly P2[], curved: boolean, turn: 1 | -1): void => {
    const count = loop.length;
    const normal = (i: number): P2 => {
      const [p, q] = [loop[(i + count) % count]!, loop[(i + 1) % count]!];
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      return [(turn * (q[1] - p[1])) / l, (turn * (p[0] - q[0])) / l];
    };
    const between = (m: P2, n: P2): P2 => {
      const l = Math.hypot(m[0] + n[0], m[1] + n[1]);
      return [(m[0] + n[0]) / l, (m[1] + n[1]) / l];
    };
    let run = 0;
    loop.forEach((p, i) => {
      const q = loop[(i + 1) % count]!;
      const n = normal(i);
      const [np, nq] = curved ? [between(normal(i - 1), n), between(n, normal(i + 1))] : [n, n];
      const next = run + Math.hypot(q[0] - p[0], q[1] - p[1]);
      // Along y the texture runs up: t = y x n.
      const at = (c: P2, m: P2, y: number, s: number): number => b.v(c[0], y, c[1], m[0], 0, m[1], m[1], 0, -m[0], -turn * s, y - y0);
      const [p0, q0, q1, p1] = [at(p, np, y0, run), at(q, nq, y0, next), at(q, nq, y1, next), at(p, np, y1, run)];
      if (turn > 0) b.quad(p0, p1, q1, q0);
      else b.quad(p0, q0, q1, p1);
      run = next;
    });
  };
  side(rim, soft.rim === true, 1);
  if (hole) side(hole, soft.hole === true, -1);
}

/** Half the thickness of a pane, m, and how far it reaches into what holds it. */
const PANE = 0.006;
const HELD = 0.012;
/** How far frames and stiffeners stand out of a leaf, m. */
const PROUD = 0.007;

/** A pane in its hole, with the frame that holds it on both sides of a plate `half` thick each way. */
function glaze(b: MeshBuilder, ctx: PieceContext, outline: (grow: number) => P2[], half: number): void {
  if (ctx.level < 2) {
    ctx.face('frame');
    b.masks(0.3, 1, 0, 0);
    for (const s of [-1, 1]) plate(b, outline(0.03), outline(0), s > 0 ? half : -half - PROUD, s > 0 ? half + PROUD : -half, { rim: true, hole: true }, 'pane-frame');
  }
  ctx.face('pane');
  b.masks(0, 1, 0, 0);
  plate(b, outline(HELD), null, -PANE, PANE, { rim: true }, 'pane');
}

/** A handwheel on both sides, `r` across to its rim, on a shaft through the leaf at height z. */
function handwheel(b: MeshBuilder, ctx: PieceContext, r: number, half: number, z: number): void {
  if (ctx.level > 1) return;
  const [round1, round2] = ctx.level === 0 ? [18, 6] : [10, 4];
  const off = half + 0.05;
  ctx.face('frame');
  b.masks(0.4, 1, 0, 0);
  rod(b, [0, -off, z], [0, off, z], 0.018, ctx.level === 0 ? 8 : 5, 'shaft');
  for (const s of [-1, 1]) {
    b.at(xf.translate(0, s * off, z), () => {
      torus(b, r, 0.011, 0, round1, round2, 'handwheel');
      if (ctx.level === 0) for (let i = 0; i < 3; i++) rod(b, [0, 0, 0], [r * Math.sin((i * TAU) / 3), 0, r * Math.cos((i * TAU) / 3)], 0.008, 5, 'spoke');
    });
  }
}

const HANDLES = ['none', 'grip', 'lever'] as const;

/** What one opens the leaf by, on both sides at height z, no taller than `room`: a plate flush with it where it slides behind a wall, a lever where it swings. */
function handle(b: MeshBuilder, ctx: PieceContext, kind: (typeof HANDLES)[number], x: number, half: number, z: number, room: number): void {
  if (kind === 'none' || ctx.level > 1) return;
  ctx.face('frame');
  b.masks(0.4, 1, 0, 0);
  const up = Math.min(0.03, room / 4);
  for (const s of [-1, 1]) {
    if (kind === 'grip') {
      box(b, 0.05, PROUD, Math.min(0.34, room), [x + 0.09, s * (half + PROUD / 2), z], 'grip');
      continue;
    }
    box(b, 0.045, 0.01, Math.min(0.16, room), [x + 0.07, s * (half + 0.005), z], 'rose');
    const off = s * (half + 0.055);
    const path: Vec3Tuple[] = [[x + 0.07, s * half, z + up], [x + 0.07, off, z + up], [x + 0.2, off, z + up]];
    tube(b, path, 0.01, { segs: ctx.level === 0 ? 8 : 4, tag: 'lever' });
  }
}

/** Leaves carry their window at the height of a standing person's eyes, as a share of the leaf's height over its middle. */
const EYES = 0.23;

const FACES = ['skin', 'frame', 'pane'] as const;

export const doorPieces: readonly PieceDef[] = [
  {
    id: 'door-leaf',
    faces: FACES,
    args: {
      size: { is: 'numbers', size: 2 },
      pane: { is: 'numbers', size: 2, or: [0, 0] },
      thick: { is: 'number', over: 0, or: 0.06 },
      handle: { is: 'word', of: HANDLES, or: 'grip' },
    },
    make(args, ctx, b) {
      const [w, h] = args.size as P2;
      const [pw, ph] = args.pane as P2;
      const half = (args.thick as number) / 2;
      const glazed = pw > 0 && ph > 0 && ctx.level < 3;
      const zp = Math.min(h * EYES, h / 2 - ph / 2 - 0.12);
      const steps = [4, 2, 1][ctx.level] ?? 1;
      const window = (grow: number): P2[] => roundRect(pw + 2 * grow, ph + 2 * grow, 0.06 + grow, steps, [0, zp]);
      ctx.face('skin');
      b.masks(0.1, 1, 0, 0);
      plate(b, roundRect(w, h, 0, 1), glazed ? window(0) : null, -half, half, { hole: true }, 'leaf');
      if (ctx.level === 0) {
        // Pressed panels: they stiffen the sheet and catch the light.
        const top = glazed ? zp - ph / 2 - 0.12 : h / 2 - 0.14;
        const low = -h / 2 + 0.14;
        const split = (top + low) / 2;
        const x0 = -w / 2 + (args.handle === 'none' ? 0.12 : 0.3);
        const broad = w / 2 - 0.12 - x0;
        for (const [z0, z1] of [[low, split - 0.05], [split + 0.05, top]] as P2[]) {
          if (broad < 0.1 || z1 - z0 < 0.1) continue;
          for (const s of [-1, 1]) box(b, broad, PROUD, z1 - z0, [x0 + broad / 2, s * (half + PROUD / 2), (z0 + z1) / 2], 'panel');
        }
      }
      if (glazed) glaze(b, ctx, window, half);
      handle(b, ctx, args.handle as (typeof HANDLES)[number], -w / 2, half, -h / 2 + Math.min(1.05, h / 2), 0.6 * h);
    },
  },
  {
    // Rounded, with a handwheel: what holds pressure and is climbed through.
    id: 'hatch-leaf',
    faces: FACES,
    args: { size: { is: 'numbers', size: 2 }, pane: { is: 'numbers', size: 2, or: [0, 0] }, thick: { is: 'number', over: 0, or: 0.06 } },
    make(args, ctx, b) {
      const [w, h] = args.size as P2;
      const [pw, ph] = args.pane as P2;
      const half = (args.thick as number) / 2;
      const steps = [6, 3, 2, 1][ctx.level]!;
      const r = 0.32 * Math.min(w, h);
      const glazed = pw > 0 && ph > 0 && ctx.level < 3;
      const zp = glazed ? h / 2 - ph / 2 - 0.1 : 0;
      const window = (grow: number): P2[] => roundRect(pw + 2 * grow, ph + 2 * grow, 0.45 * Math.min(pw, ph) + grow, steps, [0, zp]);
      ctx.face('skin');
      b.masks(0.15, 1, 0, 0);
      plate(b, roundRect(w, h, r, steps), glazed ? window(0) : null, -half, half, { rim: true, hole: true }, 'leaf');
      if (ctx.level === 0) {
        // The dogs that press it onto its seal.
        ctx.face('frame');
        b.masks(0.4, 1, 0, 0);
        for (const [x, z] of [[-1, -0.45], [-1, 0.45], [1, -0.45], [1, 0.45], [-0.45, 1], [0.45, 1], [-0.45, -1], [0.45, -1]] as P2[]) {
          const upright = Math.abs(x) === 1;
          const [px, pz] = upright ? [x * (w / 2 - 0.05), z * (h / 2 - r)] : [x * (w / 2 - r), z * (h / 2 - 0.05)];
          for (const s of [-1, 1]) box(b, upright ? 0.07 : 0.035, 0.014, upright ? 0.035 : 0.07, [px, s * (half + 0.007), pz], 'dog');
        }
      }
      if (glazed) glaze(b, ctx, window, half);
      const room = glazed ? zp - ph / 2 + h / 2 : h;
      const size = Math.min(0.13, 0.3 * Math.min(w, room));
      if (size > 0.05) handwheel(b, ctx, size, half, glazed ? -h / 2 + room / 2 : 0);
    },
  },
  {
    // Slats, with a row of panes at eye height where it has any.
    id: 'roller-door',
    faces: FACES,
    args: { size: { is: 'numbers', size: 2 }, pane: { is: 'numbers', size: 2, or: [0, 0] }, thick: { is: 'number', over: 0, or: 0.07 } },
    make(args, ctx, b) {
      const [w, h] = args.size as P2;
      const [pw, ph] = args.pane as P2;
      const half = (args.thick as number) / 2;
      const slat = [0.14, 0.42][ctx.level];
      const slats = (z0: number, z1: number): void => {
        ctx.face('skin');
        b.masks(0.2, 1, 0, 0);
        if (slat === undefined) return void box(b, w, 2 * half, z1 - z0, [0, 0, (z0 + z1) / 2], 'slats');
        const n = Math.max(1, Math.round((z1 - z0) / slat));
        const edge = Array.from({ length: n }, (_, i) => [i, i + 0.82]).flat().map((k) => z0 + ((z1 - z0) * k) / n);
        const front = [...edge, z1].map((z, i, all): P2 => [i % 2 === 0 && i < all.length - 1 ? half * 0.55 : half, z]);
        // Extruded along x: the prism's own axes are (y, x, z) of the leaf.
        b.at(xf.fromAxes([0, 0, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1]), () => extrude(b, [...front, ...front.map(([y, z]): P2 => [-y, z]).reverse()], -w / 2, w / 2, false, 'slats'));
      };
      const foot = 0.12;
      ctx.face('frame');
      b.masks(0.4, 0.95, 0, 0);
      box(b, w, 2 * half + 0.02, foot, [0, 0, -h / 2 + foot / 2], 'foot');
      const from = -h / 2 + foot;
      const zp = -h / 2 + 1.6;
      if (pw <= 0 || ph <= 0 || ctx.level > 1 || zp + ph / 2 > h / 2 - 0.1) return slats(from, h / 2);
      slats(from, zp - ph / 2);
      slats(zp + ph / 2, h / 2);
      const n = Math.max(1, Math.floor(w / (pw + 0.08)));
      const pitch = w / n;
      ctx.face('frame');
      b.masks(0.3, 1, 0, 0);
      for (let i = 0; i <= n; i++) {
        const [x0, x1] = [Math.max(-w / 2, -w / 2 + i * pitch - (pitch - pw) / 2), Math.min(w / 2, -w / 2 + i * pitch + (pitch - pw) / 2)];
        box(b, x1 - x0, 2 * half, ph, [(x0 + x1) / 2, 0, zp], 'mullion');
      }
      ctx.face('pane');
      b.masks(0, 1, 0, 0);
      for (let i = 0; i < n; i++) box(b, pw, 2 * PANE, ph, [-w / 2 + (i + 0.5) * pitch, 0, zp], 'pane');
    },
  },
];
