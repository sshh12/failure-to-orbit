/** The ring of a port: its face the plane y = 0, looking along +y, its body behind it, +z up. */
import { xf, type MeshBuilder } from '../geom/builder';
import { Profile, TAU, box, lathe } from '../geom/prims';
import { band, plate, roundRect } from './door';
import type { PieceDef } from './schema';

type P2 = [x: number, z: number];

/** The face between a port's round edge and its doorway: `y` its plane, `n` the way it looks. */
function web(b: MeshBuilder, r: number, segs: number, hole: readonly P2[], y: number, n: 1 | -1): void {
  const lay = (loop: readonly P2[]): number[] => loop.map((p) => b.v(p[0], y, p[1], 0, n, 0, 1, 0, 0, p[0], -n * p[1]));
  // The corners of the lathe that turned the edge: they are counted from +z.
  const edge = Array.from({ length: segs }, (_, i): P2 => [r * Math.sin((-i / segs) * TAU), r * Math.cos((-i / segs) * TAU)]);
  band(b, edge, lay(edge), hole, lay(hole), n > 0);
}

export const ringPieces: readonly PieceDef[] = [
  {
    // `door`: width and height of the doorway in its middle. Without one it is open from edge to edge. `sleeve`: it only fills the gap round
    // what it is put over, which nobody sees from afar.
    id: 'ring',
    faces: ['body', 'seal', 'mark'],
    args: { radius: { is: 'number', over: 0 }, depth: { is: 'number', over: 0 }, door: { is: 'numbers', size: 2, or: [0, 0] }, sleeve: { is: 'flag', or: false } },
    make(args, ctx, b) {
      if (args['sleeve'] === true && ctx.level > 1) return;
      const { radius: R, depth, door } = args as { radius: number; depth: number; door: P2 };
      const walled = door[0] > 0 && door[1] > 0;
      const corner = Math.hypot(door[0], door[1]) / 2;
      if (walled && corner > 0.94 * R) throw new Error(`a doorway of ${door[0]} x ${door[1]} m does not fit into a ring of ${R} m`);
      const wide = walled ? R - corner : 0.17 * R;
      const step = Math.min(0.03, depth / 4);
      const lip = Math.min(0.02, 0.1 * wide);
      // From the outer edge inwards: the rim the latches bite, the seal in its groove, the coloured band, the web round the doorway.
      const r1 = R - 0.4 * wide;
      const r2 = R - 0.56 * wide;
      const r3 = R - 0.75 * wide;
      const inner = walled ? r3 : R - wide;
      // However coarse the round edge of the web is, the corners of the doorway stay inside it.
      const segs = [12, 20, 32, 48].slice(3 - ctx.level).find((n) => !walled || r3 * Math.cos(Math.PI / n) > corner) ?? 48;
      const paint = (group: 'body' | 'seal' | 'mark', edge: number, ao = 1): void => {
        ctx.face(group);
        b.masks(edge, ao, 0, 0);
      };
      const turn = (group: 'body' | 'seal' | 'mark', points: P2[]): void => {
        paint(group, 0.25);
        const p = Profile.at(...points[0]!);
        for (const q of points.slice(1)) p.corner(...q);
        lathe(b, p, { segs, join: true });
      };
      b.begin(true, 'ring');
      const back: P2 = [inner, -depth];
      // (Its broken edges are seen from near by alone.)
      const outside: P2[] = ctx.level === 0 ? [back, [R - lip, -depth], [R, -depth + lip], [R, -lip], [R - lip, 0]] : [back, [R, -depth], [R, 0]];
      const inside: P2[] = walled ? [] : [[inner, -step], back];
      if (ctx.level < 2) {
        turn('body', [...outside, [r1, 0], [r1, -step / 2]]);
        turn('seal', [[r1, -step / 2], [r2, -step / 2]]);
        turn('body', [[r2, -step / 2], [r2, -step]]);
        turn('mark', [[r2, -step], [r3, -step]]);
        if (!walled) turn('body', [[r3, -step], ...inside]);
      } else {
        turn('body', [...outside, [r1, 0]]);
        turn('mark', [[r1, 0], [r3, -step]]);
        if (!walled) turn('body', [[r3, -step], ...inside]);
      }
      if (!walled) return;
      paint('body', 0.25);
      const [x, z] = [door[0] / 2, door[1] / 2];
      const hole = roundRect(door[0], door[1], 0, 1);
      web(b, r3, segs, hole, -step, 1);
      web(b, r3, segs, hole, -depth, -1);
      // The doorway through it.
      paint('body', 0.4, 0.9);
      for (const [p, q, n] of [[[x, z], [-x, z], [0, -1]], [[-x, z], [-x, -z], [1, 0]], [[-x, -z], [x, -z], [0, 1]], [[x, -z], [x, z], [-1, 0]]] as [P2, P2, P2][]) {
        const t: [number, number, number] = [-n[1], 0, n[0]];
        const at = (c: P2, y: number): number => b.v(c[0], y, c[1], n[0], 0, n[1], t[0], 0, t[2], c[0] * t[0] + c[1] * t[2], -y);
        b.quad(at(p, -depth), at(q, -depth), at(q, -step), at(p, -step));
      }
      if (ctx.level > 1) return;

      paint('body', 0.4);
      const frame = Math.min(0.03, 0.12 * wide);
      plate(b, hole.map(([a, c]): P2 => [a + Math.sign(a) * frame, c + Math.sign(c) * frame]), hole, -step, -step / 3, {}, 'door-frame');
      // An arrow over the door says which way is up: a ring mates upright only.
      const over = r3 - z;
      if (over > 0.1) {
        paint('mark', 0.4);
        const m = z + over / 2;
        plate(b, [[0.3 * over, m - 0.14 * over], [0, m + 0.2 * over], [-0.3 * over, m - 0.14 * over]], null, -step, -step + 0.003, {}, 'up');
      }
      if (ctx.level > 0) return;
      paint('body', 0.4);
      const latch = 0.24 * wide;
      for (let i = 0; i < 12; i++) b.at(xf.rotY(((i + 0.5) / 12) * TAU), () => box(b, 1.7 * latch, 0.008, latch, [0, 0.002, R - 0.2 * wide], 'latch'));
    },
  },
];
