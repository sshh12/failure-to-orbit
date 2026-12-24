/**
 * Dishes, masts, lamps and what lines are made fast to. A mast, a cleat and a bollard stand on the plane z = 0. A dish, a lamp and a
 * fender look along +y: the dish from the point it is held at, the lamp from its lens, the fender from the wall it hangs on.
 */
import type { Vec3Tuple } from '@/core/math';
import type { MeshBuilder } from '../geom/builder';
import { Profile, TAU, box, lathe, rod, tube } from '../geom/prims';
import { softBox } from './furniture';
import type { PieceContext, PieceDef } from './schema';
import { STOOD_UP } from './stairs';

type Args = Readonly<Record<string, unknown>>;
const sizeOf = (args: Args): Vec3Tuple => args.size as Vec3Tuple;
const SEGS = [28, 18, 10, 6] as const;

function dish(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const r = args.radius as number;
  const { level } = ctx;
  const segs = SEGS[level]!;
  const hub = 0.16 * r;
  const deep = 0.34 * r;
  const thick = 0.025 * r;
  // y = r^2 / 4f: what comes in along the axis meets in the feed.
  const focus = (r * r) / (4 * deep);
  const rings = [6, 4, 2, 1][level]!;
  ctx.face('body');
  b.masks(0.15, 1, 0, 0);
  const p = Profile.at(0, hub);
  for (let i = 1; i <= rings; i++) p.to((r * i) / rings, hub + deep * (i / rings) ** 2);
  p.hard().corner(r, hub + deep + thick);
  for (let i = rings - 1; i >= 0; i--) p.to((r * i) / rings, hub + thick + deep * (i / rings) ** 2);
  p.pts[0]!.hard = false;
  lathe(b, p, { segs, tag: 'dish' });
  if (level === 3) return;
  lathe(b, Profile.at(0, 0).corner(0.14 * r, 0).corner(0.22 * r, hub + 0.1 * deep).corner(0, hub + 0.1 * deep), { segs: Math.max(6, segs / 2), tag: 'hub' });
  const feed = hub + focus;
  b.masks(0.2, 1, 0, 0);
  lathe(b, Profile.at(0, feed - 0.07 * r).corner(0.075 * r, feed - 0.07 * r).corner(0.05 * r, feed + 0.06 * r).corner(0, feed + 0.06 * r), { segs: Math.max(5, segs / 3), tag: 'feed' });
  if (level > 1) return;
  for (let i = 0; i < 3; i++) {
    const a = ((i + 0.5) * TAU) / 3;
    const [x, z] = [Math.sin(a), Math.cos(a)];
    rod(b, [0.86 * r * x, hub + deep * 0.74, 0.86 * r * z], [0.05 * r * x, feed, 0.05 * r * z], 0.012 * r, level === 0 ? 6 : 4, 'strut');
  }
}

function mast(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const { height: h, radius: r } = args as { height: number; radius: number };
  const { level } = ctx;
  const segs = [14, 9, 6, 4][level]!;
  ctx.face('body');
  b.masks(0.2, 1, 0, 0);
  b.at(STOOD_UP, () => {
    if (level > 1) return lathe(b, Profile.at(0, 0).corner(r, 0).corner(0.55 * r, h).corner(0, h), { segs, tag: 'mast' });
    const flange = Math.min(0.03, 0.02 * h);
    const p = Profile.at(0, 0).corner(1.9 * r, 0).corner(1.9 * r, flange).corner(r, flange);
    // Three lengths, each let into the one under it.
    for (const [from, to, q] of [[0, 0.4, 1], [0.4, 0.72, 0.78], [0.72, 1, 0.56]] as const) {
      const [y0, y1] = [Math.max(flange, from * h), to * h];
      if (from > 0) p.corner(q * r, y0);
      p.corner(q * r, y1 - 0.8 * r);
      if (to < 1) p.corner(q * r * 1.14, y1 - 0.8 * r).corner(q * r * 1.14, y1);
      else p.corner(q * r, y1);
    }
    lathe(b, p.corner(0, h), { segs, tag: 'mast' });
  });
}

function lampBody(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  const lip = Math.min(0.02, 0.12 * d);
  ctx.face('body');
  b.masks(0.25, 1, 0, 0);
  softBox(b, level, [w, d - lip, h], [0, -lip - (d - lip) / 2, 0], 0.12 * Math.min(w, d, h), 'housing');
  if (level < 2) {
    // A hood round the lens, and fins for its heat.
    const t = 0.05 * Math.min(w, h);
    for (const s of [-1, 1]) {
      box(b, t, 2 * lip, h, [(s * (w - t)) / 2, -lip / 2, 0], 'hood');
      box(b, w - 2 * t, 2 * lip, t, [0, -lip / 2, (s * (h - t)) / 2], 'hood');
    }
    if (level === 0) for (let i = 0; i < 5; i++) box(b, 0.8 * w, 0.12 * d, 0.05 * h, [0, -d - 0.05 * d, (i - 2) * 0.16 * h], 'fin');
  }
  ctx.face('lens');
  b.masks(0, 1, 0, 0);
  box(b, 0.88 * w, lip, 0.88 * h, [0, -lip / 2, 0], 'lens');
}

function cleat(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [l, w, h] = sizeOf(args);
  const { level } = ctx;
  ctx.face('body');
  b.masks(0.5, 1, 0, 0);
  const r = Math.min(0.42 * w, 0.2 * h);
  if (level === 3) return box(b, l, w, h, [0, 0, h / 2], 'cleat');
  softBox(b, level, [0.62 * l, w, 0.16 * h], [0, 0, 0.08 * h], 0.05 * h, 'base');
  for (const s of [-1, 1]) softBox(b, level, [0.14 * l, 0.7 * w, 0.76 * h], [s * 0.16 * l, 0, 0.16 * h + 0.33 * h], 0.05 * h, 'leg');
  // The horns rise a little to their ends: a turn of line slides to the middle.
  const n = [8, 4, 2][level]!;
  const path = Array.from({ length: n + 1 }, (_, i): Vec3Tuple => {
    const t = (2 * i) / n - 1;
    return [t * (l / 2 - 0.4 * r), 0, h - r - 0.1 * h * (1 - t * t)];
  });
  tube(b, path, (i) => r * (1 - 0.45 * Math.abs((2 * i) / n - 1) ** 2), { segs: [10, 6, 4][level]!, tag: 'horns' });
}

function bollard(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  ctx.face('body');
  b.masks(0.4, 0.95, 0, 0);
  const plate = Math.min(0.06, 0.08 * h);
  softBox(b, level, [w, d, plate], [0, 0, plate / 2], 0.3 * plate, 'base');
  // Two posts on a long plate: a line is laid round them in eights.
  const posts = w > 1.7 * d ? [-0.28 * w, 0.28 * w] : [0];
  const r = 0.3 * Math.min(posts.length > 1 ? 0.44 * w : w, d);
  const segs = [20, 12, 8, 5][level]!;
  b.at(STOOD_UP, () => {
    for (const x of posts) {
      const p = Profile.at(0, plate / 2).corner(1.15 * r, plate / 2);
      if (level < 2) p.corner(1.15 * r, plate).to(r, plate + 0.1 * h).to(0.94 * r, 0.62 * h).to(1.02 * r, 0.78 * h).to(1.4 * r, 0.86 * h).to(1.44 * r, 0.93 * h).to(1.2 * r, 0.985 * h).to(0, h);
      else p.corner(r, 0.8 * h).corner(1.4 * r, 0.88 * h).corner(1.2 * r, h).corner(0, h);
      b.at(new Float64Array([1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0]), () => lathe(b, p, { segs, tag: 'post' }));
    }
  });
}

function fender(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  ctx.face('body');
  b.masks(0.2, 0.95, 0, 0);
  const n = Math.max(1, Math.round(w / d));
  const r = d / 2;
  const segs = [16, 10, 7, 4][level]!;
  const end = Math.min(0.5 * r, 0.2 * h);
  b.at(STOOD_UP, () => {
    for (let i = 0; i < n; i++) {
      const x = (i - (n - 1) / 2) * (w / n);
      const p = Profile.at(0, -h / 2).corner(0.6 * r, -h / 2);
      if (level < 2) p.to(0.9 * r, -h / 2 + 0.4 * end).to(r, -h / 2 + end).to(r, h / 2 - end).to(0.9 * r, h / 2 - 0.4 * end);
      else p.corner(r, -h / 2 + end).corner(r, h / 2 - end);
      b.at(new Float64Array([1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, -r]), () => lathe(b, p.corner(0.6 * r, h / 2).corner(0, h / 2), { segs, tag: 'fender' }));
      if (level < 2) for (const s of [-1, 1]) rod(b, [x + s * 0.35 * r, h / 2 - 0.05, -r], [x + s * 0.7 * r, h / 2 + 0.5 * r, -0.02], 0.05 * r, level === 0 ? 6 : 4, 'chain');
    }
  });
}

export const fittingsPieces: readonly PieceDef[] = [
  { id: 'dish', faces: ['body'], args: { radius: { is: 'number', over: 0 } }, make: dish },
  { id: 'mast', faces: ['body'], args: { height: { is: 'number', over: 0 }, radius: { is: 'number', over: 0 } }, make: mast },
  { id: 'lamp-body', faces: ['body', 'lens'], args: { size: { is: 'numbers', size: 3 } }, make: lampBody },
  { id: 'cleat', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: cleat },
  { id: 'bollard', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: bollard },
  { id: 'fender', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: fender },
];
