/**
 * Wings, tails, control surfaces, blades. `root` and `tip` are the leading edge at both ends, the chord runs from there to -y:
 * `cr` and `ct` long, `tc` = thickness over chord. `sweep` (degrees) sets the tip back further. `cut` keeps a part of the
 * chord, 0 the leading and 1 the trailing edge: a wing with [0, 0.74] and its flap with [0.75, 1] fit each other.
 */
import type { Vec3Tuple } from '@/core/math';
import { add3, cross3, dot3, norm3, scale3, sub3, type MeshBuilder } from '../geom/builder';
import { DEG } from '../geom/prims';
import type { PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

/** Half thickness of a NACA four-digit section, share of chord at a thickness of 1, and its slope. */
const half = (c: number): number => 5 * (0.2969 * Math.sqrt(c) - 0.126 * c - 0.3516 * c * c + 0.2843 * c ** 3 - 0.1015 * c ** 4);
const rise = (c: number): number => 5 * (0.14845 / Math.sqrt(c) - 0.126 - 0.7032 * c + 0.8529 * c * c - 0.406 * c ** 3);
/** An edge is no thinner than this, m; far off a wing is one wedge, and its back edge this share of the greatest thickness. */
const THIN = 0.0008;
const WEDGE = 0.6;

function wing(b: MeshBuilder, root: Vec3Tuple, tip: Vec3Tuple, chords: [number, number], tc: number, [from, to]: [number, number], steps: number, skin: () => void, edge: () => void): void {
  const span = norm3([tip[0] - root[0], 0, tip[2] - root[2]]);
  const up = cross3(span, [0, 1, 0]);
  const lead = [root, tip] as const;
  const sharp = from <= 0;
  const at = (end: 0 | 1, c: number, side: 1 | -1): Vec3Tuple => {
    const C = chords[end];
    const t = c <= 0 ? 0 : Math.max(half(c) * tc * C, sharp && steps === 1 ? (WEDGE * tc * C) / 2 : THIN);
    return add3(lead[end], [up[0] * t * side, -c * C, up[2] * t * side]);
  };
  const lean = (n: Vec3Tuple, c: number, side: 1 | -1): Vec3Tuple => {
    const run = sub3(at(1, c, side), at(0, c, side));
    return norm3(sub3(n, scale3(span, dot3(n, run) / dot3(span, run))));
  };
  // Close together at the leading edge, where it bends.
  const cs = Array.from({ length: steps + 1 }, (_, i) => from + (to - from) * (sharp ? (i / steps) ** 2 : i / steps));
  b.begin(true, 'wing');
  /** A band between two lines across the span; `a` first when one walks round the section from the top forward to the bottom. */
  const band = (p: readonly [Vec3Tuple, Vec3Tuple], n: Vec3Tuple, u: number, q: readonly [Vec3Tuple, Vec3Tuple], m: Vec3Tuple, v: number): void => {
    const wide = Math.hypot(...sub3(p[1], p[0]));
    const put = (x: Vec3Tuple, k: Vec3Tuple, s: number, t: number): number => {
      const tangent = norm3(sub3(span, scale3(k, dot3(span, k))));
      return b.vt(x, k, tangent, s, t);
    };
    b.quad(put(p[0], n, 0, u), put(p[1], n, wide, u), put(q[1], m, wide, v), put(q[0], m, 0, v));
  };
  const line = (c: number, side: 1 | -1): readonly [Vec3Tuple, Vec3Tuple] => [at(0, c, side), at(1, c, side)];
  skin();
  for (const side of [1, -1] as const) {
    const normal = (c: number): Vec3Tuple => (c <= 0 ? lean([0, 1, 0], 0, side) : lean(norm3([up[0] * side, rise(c) * tc, up[2] * side]), c, side));
    for (let i = 0; i < steps; i++) {
      const [c, d] = [cs[i]!, cs[i + 1]!];
      const [u, v] = [-c * chords[0], -d * chords[0]];
      // The upper side is walked from behind, the lower one from the front: both turn left seen from outside.
      if (side > 0) band(line(d, side), normal(d), v, line(c, side), normal(c), u);
      else band(line(c, side), normal(c), -u, line(d, side), normal(d), -v);
    }
  }
  edge();
  const flat = (c: number, n: Vec3Tuple, first: 1 | -1): void => band(line(c, first), lean(n, c, 1), 0, line(c, first === 1 ? -1 : 1), lean(n, c, 1), 2 * half(c) * tc * chords[0]);
  if (!sharp) flat(from, [0, 1, 0], 1);
  flat(to, [0, -1, 0], -1);
  for (const end of [0, 1] as const) {
    const n = scale3(span, end === 0 ? -1 : 1);
    const put = (c: number, side: 1 | -1): number => b.vt(at(end, c, side), n, [0, 1, 0], -c * chords[end], dot3(at(end, c, side), cross3(n, [0, 1, 0])));
    for (let i = 0; i < steps; i++) {
      const [c, d] = [cs[i]!, cs[i + 1]!];
      const [A, B, C, D] = [put(c, 1), put(d, 1), put(d, -1), put(c, -1)];
      if (c <= 0) {
        if (end === 0) b.tri(A, C, B);
        else b.tri(A, B, C);
      } else if (end === 0) b.quad(A, D, C, B);
      else b.quad(A, B, C, D);
    }
  }
}

export const wingPieces: readonly PieceDef[] = [
  {
    id: 'wing',
    faces: ['skin', 'edge'],
    args: { root: { is: 'numbers', size: 3 }, tip: { is: 'numbers', size: 3 }, cr: { is: 'number', over: 0 }, ct: { is: 'number', over: 0 }, tc: { is: 'number', over: 0 }, sweep: { is: 'number', or: 0 }, cut: { is: 'numbers', size: 2, or: [0, 1] } },
    make(args, ctx, b) {
      const [root, tip] = [args['root'], args['tip']] as [Vec3Tuple, Vec3Tuple];
      const [cr, ct, tc] = [args['cr'], args['ct'], args['tc']] as [number, number, number];
      const [from, to] = args['cut'] as [number, number];
      if (from < 0 || to > 1 || to - from < 0.01) throw new Error('"cut" must be two shares of the chord, the smaller first');
      const wide = Math.hypot(tip[0] - root[0], tip[2] - root[2]);
      if (wide < 1e-3) throw new Error('"root" and "tip" must lie apart across the chord');
      if (tooFine(ctx.level, Math.max(cr, ct) * (to - from))) return;
      const back = wide * Math.tan((args['sweep'] as number) * DEG);
      wing(b, root, [tip[0], tip[1] - back, tip[2]], [cr, ct], tc, [from, to], from > 0.5 ? byLevel(ctx.level, 4, 2, 1, 1) : byLevel(ctx.level, 14, 6, 2, 1), () => ctx.face('skin'), () => ctx.face('edge'));
    },
  },
];
