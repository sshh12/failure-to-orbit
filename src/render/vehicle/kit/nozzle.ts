/** The bell of a small engine: `throat` and `exit` are radii. The throat is at the origin, the bell opens to -y. */
import { Profile, frustum, lathe } from '../geom/prims';
import type { PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

export const nozzlePieces: readonly PieceDef[] = [
  {
    id: 'nozzle',
    faces: ['in', 'out'],
    args: { throat: { is: 'number', over: 0 }, exit: { is: 'number', over: 0 }, length: { is: 'number', over: 0 } },
    make(args, { level, face }, b) {
      const [throat, exit, l] = [args['throat'], args['exit'], args['length']] as [number, number, number];
      if (tooFine(level, 2 * exit)) return;
      const wall = exit * 0.02 + 0.002;
      if (level === 3) {
        face('out');
        return frustum(b, exit, throat, -l, 0, 6, 'nozzle');
      }
      const n = byLevel(level, 9, 4, 2, 1);
      const bell = (t: number): [number, number] => [throat + (exit - throat) * (1 - (1 - t) ** 1.8), -l * t];
      face('in');
      const inside = b.material;
      face('out');
      const outside = b.material;
      // Walked down the inside and up the outside: one closed wall.
      const p = Profile.at(0, 0).mat(inside).corner(throat, 0).fn(n, bell).hard().mat(outside).corner(exit + wall, -l);
      p.fn(n, (t) => {
        const [r, y] = bell(1 - t);
        return [r + wall, y];
      });
      p.hard().corner(throat + wall, wall).corner(0, wall);
      lathe(b, p, { segs: byLevel(level, 28, 16, 9, 6), tag: 'nozzle', mask: (y, _phi, r, m) => (m.ao = r <= bell(Math.min(Math.max(-y / l, 0), 1))[0] + wall * 0.5 && y <= 0 ? 0.35 + (0.65 * -y) / l : 1) });
    },
  },
];
