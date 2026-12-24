/**
 * Telescopic legs. From its top fastening at the origin along +y: the cylinder, then the `stroke` of the rod that shows, `length`
 * in all, with scissors behind (-z) that keep the rod from turning. Without a stroke a plain brace.
 */
import type { Vec3Tuple } from '@/core/math';
import type { MeshBuilder } from '../geom/builder';
import { beam, frustum } from '../geom/prims';
import type { PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

function scissors(b: MeshBuilder, r: number, from: number, to: number): void {
  const elbow: Vec3Tuple = [0, (from + to) / 2, -(r * 1.3 + (to - from) * 0.4)];
  for (const end of [from, to]) beam(b, [0, end, -r * 0.8], elbow, r * 0.9, r * 0.35, [1, 0, 0], 'scissors');
}

export const strutPieces: readonly PieceDef[] = [
  {
    id: 'strut',
    faces: ['cylinder', 'rod'],
    args: { length: { is: 'number', over: 0 }, radius: { is: 'number', over: 0 }, stroke: { is: 'number', or: 0 } },
    make(args, { level, face }, b) {
      const [l, r, stroke] = [args['length'], args['radius'], args['stroke']] as [number, number, number];
      if (stroke < 0 || stroke >= l) throw new Error('"stroke" must be from 0 and under "length"');
      if (tooFine(level, 2 * r)) return;
      const segs = byLevel(level, 20, 12, 6, 4);
      const end = level === 3 ? l : l - stroke;
      face('cylinder');
      frustum(b, r, r, 0, end, segs, 'cylinder');
      if (end === l) return;
      const collar = Math.min(r * 0.8, end * 0.3);
      if (level < 2) frustum(b, r * 1.16, r * 1.16, end - collar, end + r * 0.05, segs, 'collar');
      if (level < 2 && stroke > r) scissors(b, r, end - collar / 2, l - r * 0.3);
      face('rod');
      frustum(b, r * 0.66, r * 0.66, end - Math.min(r * 0.5, end * 0.5), l, segs, 'rod');
    },
  },
];
