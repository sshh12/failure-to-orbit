/** Cages, rails, pipes, handwheels. A `path` that ends where it began is a closed one; `bend` rounds its corners by that radius. */
import type { Vec3Tuple } from '@/core/math';
import { add3, len3, norm3, sub3, xf } from '../geom/builder';
import { pipe, rod, torus, tube } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

const sides = (level: PieceContext['level'], r: number): number => (r < 0.02 ? byLevel(level, 8, 5, 3, 3) : byLevel(level, 12, 8, 5, 4));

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
      const segs = sides(level, r);
      if (loop) tube(b, path, r, { segs, loop });
      else pipe(b, path, r, level < 3 ? (args['bend'] as number) : 0, { segs });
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
