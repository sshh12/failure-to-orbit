/** Tyre and rim, or a wheel of wire mesh. Turns about x; the outside of the rim looks to -x (a mirrored one to +x). */
import { xf, type MeshBuilder } from '../geom/builder';
import { DEG, Profile, TAU, box, boltCircle, frustum, lathe, ringSolid } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';
import { byLevel } from './shapes';

type Tread = 'road' | 'mud' | 'mesh' | 'slick';

function tyre(b: MeshBuilder, r: number, h: number, ri: number, level: PieceContext['level'], tread: Tread): void {
  const segs = byLevel(level, 40, 18, 9, 6);
  const p = Profile.at(ri, -h * 0.75);
  if (level === 2) p.corner(r, -h * 0.9).corner(r, h * 0.9);
  else if (level === 1) p.to(r * 0.87, -h).to(r, -h * 0.65).to(r, h * 0.65).to(r * 0.87, h);
  else {
    p.to(r * 0.82, -h).to(r * 0.93, -h * 0.97).to(r * 0.985, -h * 0.8).to(r, -h * 0.55);
    if (tread === 'road') for (const y of [-0.3, 0, 0.3]) p.corner(r, (y - 0.05) * h).corner(r * 0.975, (y - 0.035) * h).corner(r * 0.975, (y + 0.035) * h).corner(r, (y + 0.05) * h);
    p.to(r, h * 0.55).to(r * 0.985, h * 0.8).to(r * 0.93, h * 0.97).to(r * 0.82, h);
  }
  p.corner(ri, h * 0.75).close();
  lathe(b, p, { segs, tag: 'tyre', mask: (y, _phi, at, m) => (m.ao = at < r * 0.98 && Math.abs(y) < h * 0.5 && at > ri * 1.01 ? 0.45 : 1) });
  if (level > 0 || tread !== 'mud') return;
  const n = Math.max(8, Math.min(24, Math.round((TAU * r) / 0.09)));
  const lug = ((TAU * r) / n) * 0.45;
  for (let i = 0; i < n * 2; i++) {
    const side = i % 2 ? 1 : -1;
    // Each stands slanted, its inner end ahead.
    b.at(xf.chain(xf.rotY((i / (n * 2)) * TAU), xf.translate(0, side * h * 0.52, r * 1.0), xf.rotZ(side * 24 * DEG)), () => box(b, lug, h * 0.9, r * 0.07, [0, 0, 0], 'lug'));
  }
}

function rim(b: MeshBuilder, ri: number, h: number, level: PieceContext['level']): void {
  const segs = byLevel(level, 32, 14, 9, 6);
  if (level === 2) return frustum(b, ri * 1.02, ri * 1.02, -h * 0.55, h * 0.55, segs, 'rim');
  const face = -h * 0.42;
  const p = Profile.at(0, face);
  if (level === 0) p.corner(ri * 0.34, face).corner(ri * 0.42, face + h * 0.22);
  p.corner(ri * 0.82, face + h * 0.1).corner(ri * 0.9, -h * 0.79).corner(ri * 1.02, -h * 0.79).corner(ri * 1.02, h * 0.79);
  if (level === 0) p.corner(ri * 0.9, h * 0.79);
  p.corner(ri * 0.84, h * 0.15).corner(0, h * 0.15);
  lathe(b, p, { segs, tag: 'rim', mask: (y, _phi, at, m) => (m.ao = at < ri * 0.86 && y > face - 1e-6 && at > ri * 0.35 ? 0.7 : 1) });
  if (level === 0) boltCircle(b, ri * 0.24, face, 5, ri * 0.045, ri * 0.05, true);
}

/** Woven wire on hoops round a disc of spokes, with cleats that carry the load on loose ground. */
function mesh(b: MeshBuilder, r: number, h: number, level: PieceContext['level'], face: (f: 'tyre' | 'rim') => void): void {
  const segs = byLevel(level, 40, 22, 12, 8);
  face('tyre');
  lathe(b, Profile.at(r * 0.9, -h).to(r * 0.975, -h * 0.6).to(r * 0.985, 0).to(r * 0.975, h * 0.6).to(r * 0.9, h), { segs, tag: 'mesh' });
  face('rim');
  if (level < 2) for (const y of [-h, h * 0.94]) ringSolid(b, r * 0.86, r * 0.91, y, y + h * 0.06, segs, 'hoop');
  frustum(b, r * 0.16, r * 0.16, -h * 0.7, h * 0.7, byLevel(level, 20, 12, 8, 6), 'hub');
  const spokes = byLevel(level, 12, 8, 6, 4);
  for (let i = 0; i < spokes; i++) b.at(xf.rotY((i / spokes) * TAU), () => box(b, r * 0.09, h * (level === 0 ? 0.2 : 0.3), r * 0.76, [0, 0, r * 0.5], 'spoke'));
  if (level > 0) return;
  for (let i = 0; i < 24; i++) b.at(xf.chain(xf.rotY((i / 24) * TAU), xf.translate(0, 0, r * 0.99), xf.rotZ((i % 2 ? 1 : -1) * 55 * DEG)), () => box(b, r * 0.05, h * 1.5, r * 0.02, [0, 0, 0], 'cleat'));
}

export const wheelPieces: readonly PieceDef[] = [
  {
    id: 'wheel',
    faces: ['tyre', 'rim'],
    args: { radius: { is: 'number', over: 0 }, width: { is: 'number', over: 0 }, tread: { is: 'word', of: ['road', 'mud', 'mesh', 'slick'], or: 'road' } },
    make(args, ctx, b) {
      const [r, h, tread] = [args['radius'] as number, (args['width'] as number) / 2, args['tread'] as Tread];
      const ri = r * 0.6;
      b.at(xf.rotZ(-Math.PI / 2), () => {
        if (tread === 'mesh' && ctx.level < 3) return mesh(b, r, h, ctx.level, (f) => ctx.face(f));
        ctx.face('tyre');
        if (ctx.level === 3) return frustum(b, r, r, -h, h, 6, 'tyre');
        tyre(b, r, h, ri, ctx.level, tread);
        ctx.face('rim');
        rim(b, ri, h, ctx.level);
      });
    },
  },
];
