/**
 * Cages, rails, pipes, handwheels. A `path` that ends where it began is a closed one; `bend` rounds its corners by that radius,
 * and a sharp corner is rounded as tightly as a tube can be bent even without it.
 */
import type { Vec3Tuple } from '@/core/math';
import { add3, dot3, len3, norm3, sub3, xf } from '../geom/builder';
import { fillet, rod, torus, tube } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

const sides = (level: PieceContext['level'], r: number): number => (r < 0.02 ? byLevel(level, 8, 5, 3, 3) : byLevel(level, 12, 8, 5, 4));

/** Cosine of the turn from which a corner is sharp: a tube mitred there would be pinched. */
const SHARP = Math.SQRT1_2;

/** The path with its corners rounded; a closed one without its last point, which is its first. */
function rounded(path: readonly Vec3Tuple[], loop: boolean, r: number, bend: number, steps: number): Vec3Tuple[] {
  const points = path.filter((p, i) => i === 0 || len3(sub3(p, path[i - 1]!)) > 1e-5);
  if (loop) points.pop();
  const n = points.length;
  return points.flatMap((p, i) => {
    if (!loop && (i === 0 || i === n - 1)) return [p];
    const [a, c] = [points[(i + n - 1) % n]!, points[(i + 1) % n]!];
    const turn = dot3(norm3(sub3(p, a)), norm3(sub3(c, p)));
    if (bend <= 0 && turn > SHARP) return [p];
    // Bent more tightly than this its inside would fold.
    const round = Math.max(bend, r * 1.5);
    const room = 0.49 * Math.min(len3(sub3(p, a)), len3(sub3(c, p))) * Math.sqrt((1 + turn) / Math.max(1 - turn, 1e-12));
    return room < r * 1.1 ? [p] : fillet([a, p, c], round, steps).slice(1, -1);
  });
}

export const tubePieces: readonly PieceDef[] = [
  {
    id: 'tube',
    faces: ['body'],
    args: { path: { is: 'rows', size: 3 }, radius: { is: 'number', over: 0 }, bend: { is: 'number', or: 0 } },
    make(args, { level, face }, b) {
      const [path, r] = [args['path'] as Vec3Tuple[], args['radius'] as number];
      if (path.length < 2) throw new Error('"path" needs two points');
      if (tooFine(level, 2 * r)) return;
      face('body');
      const loop = path.length > 3 && len3(sub3(path[0]!, path[path.length - 1]!)) < 1e-6;
      tube(b, rounded(path, loop, r, args['bend'] as number, byLevel(level, 5, 3, 1, 1)), r, { segs: sides(level, r), loop });
    },
  },
  {
    id: 'ring-tube',
    faces: ['body'],
    args: { radius: { is: 'number', over: 0 }, tube: { is: 'number', over: 0 }, axis: { is: 'numbers', size: 3, or: [0, 1, 0] } },
    make(args, { level, face }, b) {
      const [R, r, axis] = [args['radius'] as number, args['tube'] as number, args['axis'] as Vec3Tuple];
      if (tooFine(level, 2 * r)) return;
      face('body');
      b.at(xf.along([0, 0, 0], norm3(axis)), () => torus(b, R, r, 0, byLevel(level, 32, 20, 12, 8), sides(level, r)));
    },
  },
  {
    id: 'rod',
    faces: ['body'],
    args: { from: { is: 'numbers', size: 3 }, to: { is: 'numbers', size: 3 }, radius: { is: 'number', over: 0 } },
    make(args, { level, face }, b) {
      const [from, to, r] = [args['from'] as Vec3Tuple, args['to'] as Vec3Tuple, args['radius'] as number];
      if (len3(sub3(to, from)) < 1e-3) throw new Error('"from" and "to" must lie apart');
      if (tooFine(level, 2 * r)) return;
      face('body');
      b.at(xf.translate(...from), () => rod(b, [0, 0, 0], add3(to, [-from[0], -from[1], -from[2]]), r, sides(level, r)));
    },
  },
];
