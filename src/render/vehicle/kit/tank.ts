/** Tanks and spheres. A tank's cylinder stands from the origin along +y, `length` long; its ends bulge beyond by `dome` radii. */
import { ball, bottle, lathe, Profile, ringSolid } from '../geom/prims';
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
      // Tanks stand in groups: a level has to pay for six of them.
      const segs = byLevel(level, 32, 14, 8, 4);
      const dome = r * Math.max(args['dome'] as number, 0.05);
      face('skin');
      if (level > 1) return lathe(b, Profile.at(0, -dome).to(r, 0).to(r, l).to(0, l + dome), { segs, tag: 'tank' });
      bottle(b, r, l, dome, segs, 'tank');
      if (level > 0) return;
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
