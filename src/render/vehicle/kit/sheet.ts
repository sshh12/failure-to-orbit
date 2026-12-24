/**
 * Solar sheets, radiators, fabric between ribs: `size` [x, y] round the middle, the front to +z. `folds` = panels along y that
 * stand a little to and fro, `sag` = how far the cloth of each hangs back between its ribs, m.
 */
import type { MeshBuilder } from '../geom/builder';
import { gridPatch, rod } from '../geom/prims';
import type { PieceDef } from './schema';
import { byLevel, tooFine } from './shapes';

/** Half the thickness between front and back, m. */
const HALF = 0.003;

function face(b: MeshBuilder, w: number, l: number, panels: number, steps: number, height: (t: number) => number, side: 1 | -1): void {
  const slope = (t: number, d: number): number => (height(t + d) - height(t)) / (d * l);
  b.begin(false, side > 0 ? 'front' : 'back');
  for (let p = 0; p < panels; p++) {
    gridPatch(b, 1, steps, (s, u) => {
      const t = (p + u) / panels;
      const dz = slope(t, (u > 0.5 ? -1e-4 : 1e-4) / panels);
      return { p: [side * (s - 0.5) * w, (t - 0.5) * l, height(t) + side * HALF], n: [0, -dz * side, side], t: [side, 0, 0], u: s * w, v: t * l };
    });
  }
}

export const sheetPieces: readonly PieceDef[] = [
  {
    id: 'sheet',
    faces: ['front', 'back', 'frame'],
    args: { size: { is: 'numbers', size: 2 }, folds: { is: 'number', or: 0 }, sag: { is: 'number', or: 0 } },
    make(args, ctx, b) {
      const [w, l] = args['size'] as [number, number];
      if (w <= 0 || l <= 0) throw new Error('"size" must be two lengths over 0');
      const folds = Math.max(0, Math.round(args['folds'] as number));
      const panels = ctx.level === 3 ? 1 : Math.max(1, folds);
      const sag = args['sag'] as number;
      // A stretched sheet keeps a tenth of its folds' depth.
      const depth = folds > 1 && ctx.level < 2 ? (l / folds) * 0.05 : 0;
      const height = (t: number): number => {
        const x = Math.min(Math.max(t, 0), 1) * panels;
        const i = Math.min(Math.floor(x), panels - 1);
        const u = x - i;
        return depth * ((i % 2 ? 1 - u : u) - 0.5) - sag * 4 * u * (1 - u);
      };
      const steps = sag === 0 ? 1 : byLevel(ctx.level, 8, 4, 2, 1);
      ctx.face('front');
      face(b, w, l, panels, steps, height, 1);
      ctx.face('back');
      face(b, w, l, panels, steps, height, -1);
      const r = Math.min(Math.max(Math.min(w, l / panels) * 0.012, 0.008), 0.04);
      if (tooFine(ctx.level, 2 * r)) return;
      ctx.face('frame');
      const sides = byLevel(ctx.level, 8, 5, 3, 3);
      const y = (t: number): number => (t - 0.5) * l;
      for (let p = 0; p <= panels; p++) rod(b, [-w / 2, y(p / panels), height(p / panels)], [w / 2, y(p / panels), height(p / panels)], r, sides, 'rib');
      for (const s of [-1, 1]) for (let p = 0; p < panels; p++) rod(b, [(s * w) / 2, y(p / panels), height(p / panels)], [(s * w) / 2, y((p + 1) / panels), height((p + 1) / panels)], r, sides, 'edge');
    },
  },
];
