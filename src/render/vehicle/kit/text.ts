/**
 * Letters and numbers cut out as flat shapes, so that they are sharp at any distance, take any material and need no picture. The
 * text lies in the xy plane round its middle, reads along +x with +y up and faces +z, a little proud of what it is put on. A
 * mirrored one still reads the right way.
 */
import type { MeshBuilder } from '../geom/builder';
import type { PieceDef } from './schema';
import { tooFine, type P2 } from './shapes';

/** Strokes of each sign on a field 4 wide and 6 high, two digits a point; a stroke that ends where it began is closed. */
const SIGNS: Readonly<Record<string, string>> = {
  A: '00 04 16 36 44 40|02 42', B: '00 06 36 45 44 33 03|33 42 41 30 00', C: '45 36 16 05 01 10 30 41', D: '00 06 26 44 42 20 00', E: '46 06 00 40|03 33', F: '46 06 00|03 33',
  G: '45 36 16 05 01 10 30 41 43 23', H: '00 06|40 46|03 43', I: '20 26', J: '46 41 30 10 01', K: '00 06|46 02|13 40', L: '06 00 40', M: '00 06|46 40|05 23 45', N: '00 06|46 40|05 41',
  O: '10 01 05 16 36 45 41 30 10', P: '00 06 36 45 44 33 03', Q: '10 01 05 16 36 45 41 30 10|22 40', R: '00 06 36 45 44 33 03|23 40', S: '45 36 16 05 04 13 33 42 41 30 10 01', T: '06 46|26 20',
  U: '06 01 10 30 41 46', V: '06 04 20 44 46', W: '06 00|46 40|01 23 41', X: '00 46|06 40', Y: '06 23 46|23 20', Z: '06 46 00 40',
  0: '10 01 05 16 36 45 41 30 10', 1: '04 26 20', 2: '05 16 36 45 44 00 40', 3: '05 16 36 45 44 33 42 41 30 10 01|13 33', 4: '30 36|35 02 42', 5: '46 06 03 33 42 41 30 10 01', 6: '45 36 16 05 01 10 30 41 42 33 03',
  7: '06 46 10', 8: '13 04 05 16 36 45 44 33 42 41 30 10 01 02 13 33', 9: '01 10 30 41 45 36 16 05 04 13 43', '-': '03 43', '.': '20 21', '/': '00 46', '+': '03 43|21 25', ':': '21 22|24 25', ' ': '',
};
/** Width of a stroke and room of a sign, in the field's units. */
const STROKE = 0.95;
const ADVANCE = 5.6;
const NARROW: Readonly<Record<string, number>> = { I: 2, '.': 2, ':': 2, ' ': 3.4 };
/** Off the surface it is put on, m, and the more the larger: large letters are read from further away. */
const proud = (height: number): number => Math.max(0.002, height * 0.002);

/** The two sides of a stroke with mitred corners. */
function sidesOf(pts: readonly P2[], closed: boolean): [P2, P2][] {
  const n = pts.length;
  const dir = (i: number): P2 => {
    const [a, b] = [pts[i]!, pts[(i + 1) % n]!];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  };
  return pts.map((p, i) => {
    const before = dir(i > 0 ? i - 1 : closed ? n - 1 : 0);
    const after = dir(i < n - 1 || closed ? i : n - 2);
    const k = STROKE / 2 / Math.max(1 + before[0] * after[0] + before[1] * after[1], 0.4);
    const m: P2 = [-(before[1] + after[1]) * k, (before[0] + after[0]) * k];
    // A free end reaches half a stroke further, as a corner does.
    const [ex, ey] = closed || (i > 0 && i < n - 1) ? [0, 0] : i === 0 ? [-after[0] * STROKE * 0.5, -after[1] * STROKE * 0.5] : [before[0] * STROKE * 0.5, before[1] * STROKE * 0.5];
    return [[p[0] + m[0] + ex, p[1] + m[1] + ey], [p[0] - m[0] + ex, p[1] - m[1] + ey]];
  });
}

function write(b: MeshBuilder, text: string, height: number, mirrored: boolean): void {
  const signs = [...text.toUpperCase()];
  const k = height / (6 + STROKE);
  const z = proud(height);
  const wide = (c: string): number => NARROW[c] ?? ADVANCE;
  let x = -signs.reduce((s, c) => s + wide(c), 0) / 2;
  for (const c of signs) {
    const strokes = SIGNS[c];
    if (strokes === undefined) throw new Error(`no sign "${c}" to write "${text}" with`);
    const from = x + (wide(c) - 4) / 2;
    x += wide(c);
    for (const stroke of strokes.split('|').filter((s) => s !== '')) {
      const pts = stroke.split(' ').map((d): P2 => [Number(d[0]), Number(d[1])]);
      const closed = pts.length > 2 && pts[0]![0] === pts[pts.length - 1]![0] && pts[0]![1] === pts[pts.length - 1]![1];
      if (closed) pts.pop();
      const sides = sidesOf(pts, closed);
      b.begin(false, 'text');
      // What is seen in a mirror is written for a mirror.
      const sign = mirrored ? -1 : 1;
      const ids = sides.map((pair) => pair.map((p) => b.v(sign * (from + p[0]) * k, (p[1] - 3) * k, z, 0, 0, 1, 1, 0, 0, sign * (from + p[0]) * k, p[1] * k)) as [number, number]);
      for (let i = 0; i < ids.length - (closed ? 0 : 1); i++) {
        const [p, q] = [ids[i]!, ids[(i + 1) % ids.length]!];
        if (mirrored) b.quad(p[0], q[0], q[1], p[1]);
        else b.quad(p[1], q[1], q[0], p[0]);
      }
    }
  }
}

export const textPieces: readonly PieceDef[] = [
  {
    id: 'text',
    faces: ['mark'],
    args: { text: { is: 'text' }, height: { is: 'number', over: 0 } },
    make(args, ctx, b) {
      const height = args['height'] as number;
      if (tooFine(ctx.level, (height * STROKE) / 6)) return;
      ctx.face('mark');
      write(b, args['text'] as string, height, ctx.mirrored);
    },
  },
];
