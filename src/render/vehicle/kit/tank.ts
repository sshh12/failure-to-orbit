/** Tanks and spheres. A tank's cylinder stands from the origin along +y, `length` long; its ends bulge beyond by `dome` radii. */
import { ball, bottle, ringSolid } from '../geom/prims';
import type { MeshBuilder } from '../geom/builder';
import type { PieceContext, PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

function strap(b: MeshBuilder, r: number, y: number, level: PieceContext['level'], segs: number): void {
  const [wide, proud] = [Math.max(r * 0.12, 0.03), r * 0.012 + 0.004];
  if (!tooFine(level, wide)) ringSolid(b, r * 0.985, r + proud, y - wide / 2, y + wide / 2, segs, 'strap');
}

export const tankPieces: readonly PieceDef[] = [
  {
    id: 'tank',
    faces: ['skin', 'strap'],
    args: { radius: { is: 'number', over: 0 }, length: { is: 'number', over: 0 }, dome: { is: 'number', or: 0.7 } },
    make(args, { level, face }, b) {
      const [r, l] = [args['radius'], args['length']] as [number, number];
      const segs = byLevel(level, 40, 24, 12, 8);
      face('skin');
      bottle(b, r, l, r * Math.max(args['dome'] as number, 0.05), segs, 'tank');
      if (level > 1) return;
      face('strap');
      for (const t of [0.18, 0.82]) strap(b, r, l * t, level, segs);
    },
  },
  {
    id: 'sphere',
    faces: ['skin', 'strap'],
    args: { radius: { is: 'number', over: 0 } },
    make(args, { level, face }, b) {
      const r = args['radius'] as number;
      if (tooFine(level, 2 * r)) return;
      const segs = byLevel(level, 36, 20, 10, 6);
      face('skin');
      ball(b, r, 0, segs, segs / 2, r, 'sphere');
      if (level > 1) return;
      face('strap');
      strap(b, r, 0, level, segs);
    },
  },
];
