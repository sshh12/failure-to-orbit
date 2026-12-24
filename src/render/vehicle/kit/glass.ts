/** Panes, canopies and domes with their frames. */
import type { Vec3Tuple } from '@/core/math';
import { xf, type Xf } from '../geom/builder';
import { DEG, Profile, box, lathe, torus, tube } from '../geom/prims';
import { roundOf, rowsOf, segmentsOf, skin } from './loft';
import type { PieceDef } from './schema';
import { byLevel } from './shapes';

/** Axes of a pane whose thinnest side is x, y or z: its face looks along the last. */
const FACING: readonly Xf[] = [xf.fromAxes([0, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0, 0]), xf.fromAxes([0, 0, 0], [0, 0, 1], [1, 0, 0], [0, 1, 0]), xf.identity()];

export const glassPieces: readonly PieceDef[] = [
  {
    // Round its middle; the thinnest side is through the glass.
    id: 'pane',
    faces: ['glass', 'frame'],
    args: { size: { is: 'numbers', size: 3 } },
    make(args, { level, face }, b) {
      const size = args['size'] as Vec3Tuple;
      const thick = Math.min(...size);
      if (thick <= 0) throw new Error('"size" must be three lengths over 0');
      const k = size.indexOf(thick);
      const [w, h] = [size[(k + 1) % 3]!, size[(k + 2) % 3]!];
      b.at(FACING[k]!, () => {
        const f = level < 2 ? Math.min(Math.max(Math.min(w, h) * 0.06, 0.015), 0.05) : 0;
        face('glass');
        box(b, w - f, h - f, thick * (f > 0 ? 0.4 : 1), [0, 0, 0], 'glass');
        if (f === 0) return;
        face('frame');
        for (const s of [-1, 1]) {
          box(b, w, f, thick, [0, (s * (h - f)) / 2, 0], 'frame');
          box(b, f, h - 2 * f, thick, [(s * (w - f)) / 2, 0, 0], 'frame');
        }
      });
    },
  },
  {
    // An arch over a sill: the sections of a loft whose bottom is the sill, with a bow at every section and a rail along both sides.
    id: 'canopy',
    faces: ['glass', 'frame'],
    args: { sections: { is: 'rows', size: 5 } },
    make(args, { level, face }, b) {
      const sections = args['sections'] as number[][];
      const rows = rowsOf(sections, 1, level, true);
      const segs = segmentsOf(rows, level);
      const glass = (): void => face('glass');
      skin(b, rows, segs, { side: glass, top: glass, cap: null }, true, 'canopy');
      if (level > 1) return;
      face('frame');
      const r = Math.min(Math.max(Math.max(...sections.map((s) => s[1]!)) * 0.035, 0.01), 0.04);
      const sides = byLevel(level, 8, 5, 3, 3);
      for (const s of [-1, 1]) tube(b, rows.map((q): Vec3Tuple => [s * q.shape[0], q.a, q.shape[1]]), r, { segs: sides, tag: 'sill' });
      for (const sec of sections.slice(1, -1)) {
        const row = rows.reduce((best, q) => (Math.abs(q.a - sec[0]!) < Math.abs(best.a - sec[0]!) ? q : best));
        const [w, c, h] = row.shape;
        tube(b, roundOf(row.shape, byLevel(level, 24, 12, 8, 8), true).map(([x, z]): Vec3Tuple => [x * w, row.a, c + z * h]), r, { segs: sides, tag: 'bow' });
      }
    },
  },
  {
    // Half a sphere over z = 0 with `ribs` from the rim to the top.
    id: 'dome',
    faces: ['glass', 'frame'],
    args: { radius: { is: 'number', over: 0 }, ribs: { is: 'number', or: 0 } },
    make(args, { level, face }, b) {
      const R = args['radius'] as number;
      const ribs = Math.round(args['ribs'] as number);
      const segs = byLevel(level, 48, 24, 12, 8);
      const steps = byLevel(level, 12, 6, 3, 2);
      b.at(xf.rotX(Math.PI / 2), () => {
        face('glass');
        lathe(b, Profile.at(R, 0).ellipse(0, 0, R, R, 0, Math.PI / 2, steps), { segs, tag: 'dome', closed: false });
        if (level > 1) return;
        face('frame');
        const r = Math.min(Math.max(R * 0.018, 0.012), 0.05);
        const sides = byLevel(level, 8, 5, 3, 3);
        torus(b, R, r * 1.4, 0, segs, sides, 'rim');
        if (ribs < 1) return;
        const top = 80 * DEG;
        for (let i = 0; i < ribs; i++) {
          b.at(xf.rotY((i / ribs) * 2 * Math.PI), () => tube(b, Array.from({ length: steps + 1 }, (_, k): Vec3Tuple => [0, R * Math.sin((k / steps) * top), R * Math.cos((k / steps) * top)]), r, { segs: sides, tag: 'rib' }));
        }
        torus(b, R * Math.cos(top), r, R * Math.sin(top), byLevel(level, 20, 12, 8, 8), sides, 'crown');
      });
    },
  },
];
