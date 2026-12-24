/** Trusses of square or triangular section, `side` between the chords, from the origin along +y in `bays` equal bays. */
import type { Vec3Tuple } from '@/core/math';
import { rod } from '../geom/prims';
import type { PieceDef } from './schema';
import { byLevel } from './shapes';

export const trussPieces: readonly PieceDef[] = [
  {
    id: 'truss',
    faces: ['body'],
    args: { length: { is: 'number', over: 0 }, side: { is: 'number', over: 0 }, bays: { is: 'number', over: 0 }, section: { is: 'word', of: ['square', 'triangle'], or: 'square' } },
    make(args, { level, face }, b) {
      const [l, side] = [args['length'], args['side']] as [number, number];
      const bays = Math.max(1, Math.round(args['bays'] as number));
      const n = args['section'] === 'square' ? 4 : 3;
      const R = side / 2 / Math.sin(Math.PI / n);
      const at = (i: number, y: number): Vec3Tuple => {
        const a = ((i + 0.5) / n) * 2 * Math.PI;
        return [R * Math.sin(a), y, R * Math.cos(a)];
      };
      face('body');
      const chord = Math.max(side * 0.035, 0.008);
      const brace = chord * 0.6;
      for (let i = 0; i < n; i++) rod(b, at(i, 0), at(i, l), chord, byLevel(level, 10, 6, 4, 3), 'chord');
      if (level === 3) return;
      const sides = byLevel(level, 6, 4, 3, 3);
      for (let k = 0; k <= bays; k++) {
        const y = (l * k) / bays;
        for (let i = 0; i < n; i++) {
          // From afar the diagonals alone make the pattern.
          if (level < 2 || k === 0 || k === bays) rod(b, at(i, y), at(i + 1, y), brace, sides, 'batten');
          if (k < bays) rod(b, at(i + (k % 2), y), at(i + 1 - (k % 2), y + l / bays), brace, sides, 'diagonal');
        }
      }
    },
  },
];
