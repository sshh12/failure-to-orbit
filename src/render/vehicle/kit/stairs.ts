/**
 * Stairs, ladders, rails and gratings. The three makers below serve launch sites too, whose models stand with +y up; the pieces stand
 * with +z up. Whoever uses a stair or a ladder looks along +y at it.
 */
import type { Vec3Tuple } from '@/core/math';
import { xf, type MeshBuilder } from '../geom/builder';
import { beam, box, rod } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';

/** What a stair is made of: open treads, the steel that carries them, and what hands hold. */
export type StairGroup = 'tread' | 'frame' | 'rail';
export interface StairSkin {
  /** 0 every bar and tread, 1 the larger members, 2 and beyond what is left at a distance. */
  level: number;
  face(group: StairGroup): void;
}

/** Models with +y up, stood up in axes with +z up: x stays, y goes up, z comes towards whoever looks along +y. */
export const STOOD_UP = xf.fromAxes([0, 0, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0]);

/** Rise of one step, m: what a flight's height is divided by. */
const STEP = 0.2;

/** Handrail along a polyline at foot height: posts about every `spacing` and two rails. */
export function layRail(b: MeshBuilder, s: StairSkin, pts: readonly Vec3Tuple[], height: number, spacing: number): void {
  if (s.level >= 2) return;
  s.face('rail');
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const c = pts[i + 1]!;
    for (const h of [height, height * 0.55]) rod(b, [a[0], a[1] + h, a[2]], [c[0], c[1] + h, c[2]], 0.025, s.level === 0 ? 6 : 4, 'rail');
    if (s.level === 0) {
      const l = Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
      const n = Math.max(1, Math.round(l / spacing));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const p: Vec3Tuple = [a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t, a[2] + (c[2] - a[2]) * t];
        rod(b, p, [p[0], p[1] + height, p[2]], 0.022, 5, 'rail-post');
      }
    }
  }
}

/** Thickness of a tread, m. */
const TREAD = 0.03;

/**
 * One flight of an industrial stair from `from` to `to` (the centre line of its going): two stringers, open-grating treads and a
 * handrail on both sides.
 */
export function layFlight(b: MeshBuilder, s: StairSkin, from: Vec3Tuple, to: Vec3Tuple, width: number, rails = true): void {
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  const run = Math.hypot(dx, dz);
  // Across the flight, horizontal.
  const ax: Vec3Tuple = [dz / run, 0, -dx / run];
  const off = (p: Vec3Tuple, by: number, up = 0): Vec3Tuple => [p[0] + ax[0] * by, p[1] + up, p[2] + ax[2] * by];
  s.face('frame');
  for (const side of [-1, 1]) beam(b, off(from, (side * width) / 2, -0.12), off(to, (side * width) / 2, -0.12), 0.05, 0.26, ax, 'stringer');
  if (s.level >= 2) return;
  const n = Math.max(2, Math.round((to[1] - from[1]) / STEP));
  s.face('tread');
  for (let i = 1; i < n; i += s.level === 0 ? 1 : 2) {
    const t = i / n;
    const c: Vec3Tuple = [from[0] + dx * t, from[1] + (to[1] - from[1]) * t, from[2] + dz * t];
    b.at(xf.along(off(c, -width / 2 + 0.03), off(c, width / 2 - 0.03), [0, 1, 0]), () => box(b, TREAD, width - 0.06, 0.27, [0, (width - 0.06) / 2, 0], 'tread'));
  }
  if (rails) for (const side of [-1, 1]) layRail(b, s, [off(from, (side * width) / 2), off(to, (side * width) / 2)], 1.0, 1.3);
}

/**
 * Open bar grating in the plane y, centred at (cx, cz), `sx` by `sz`: bearing bars on edge along X (or Z), cross bars, and a banding
 * bar round the panel. Close by every bearing bar (60 mm pitch) is there. Beyond, the bars are a cut-out texture (open where the steel
 * is not) on a thin plate, with the banding and the cross bars still there at level 1; from afar the plate is alone. What is behind it
 * shows through at every distance, as through the real thing. `plate: false` leaves a bare frame at level 1 and nothing beyond.
 */
export function layGrating(b: MeshBuilder, s: StairSkin, cx: number, y: number, cz: number, sx: number, sz: number, alongX: boolean, plate: boolean): void {
  if (s.level >= 2 && !plate) return;
  const d = 0.035;
  if (s.level > 0 && plate) {
    s.face('tread');
    box(b, sx - 0.02, 0.006, sz - 0.02, [cx, y + d / 2 - 0.004, cz], 'grating-plate');
  }
  if (s.level >= 2) return;
  s.face('frame');
  for (const e of [-1, 1]) {
    box(b, sx, d, 0.012, [cx, y, cz + e * (sz / 2 - 0.006)], 'grating');
    box(b, 0.012, d, sz - 0.024, [cx + e * (sx / 2 - 0.006), y, cz], 'grating');
  }
  const L = alongX ? sx : sz;
  const W = alongX ? sz : sx;
  const nc = Math.max(1, Math.round(L / (s.level === 0 ? 0.6 : 1.2)));
  for (let i = 1; i < nc; i++) {
    const t = -L / 2 + (L * i) / nc;
    if (alongX) box(b, 0.022, d * 0.6, W - 0.024, [cx + t, y - d * 0.15, cz], 'grating');
    else box(b, W - 0.024, d * 0.6, 0.022, [cx, y - d * 0.15, cz + t], 'grating');
  }
  if (s.level > 0) return;
  const nb = Math.max(2, Math.round(W / 0.06));
  for (let i = 1; i < nb; i++) {
    const t = -W / 2 + (W * i) / nb;
    if (alongX) box(b, L - 0.024, d, 0.008, [cx, y, cz + t], 'grating');
    else box(b, 0.008, d, L - 0.024, [cx + t, y, cz], 'grating');
  }
}

// -------------------------------------------------------------------------------------------------- the pieces

const FACES = ['tread', 'frame', 'rail'] as const;
/** Steel worn this much at its edges, whatever part of it is made next. */
const skin = (ctx: PieceContext, b: MeshBuilder, edge: number, ao = 1): StairSkin => ({
  level: ctx.level,
  face: (group) => {
    ctx.face(group);
    b.masks(edge, ao, 0, 0);
  },
});
/** Metres between the stiles of a ladder: two boots side by side. */
const LADDER_WIDTH = 0.42;

export const stairsPieces: readonly PieceDef[] = [
  {
    // From the origin, the foot of the flight, up and ahead.
    id: 'stairs',
    faces: FACES,
    args: { rise: { is: 'number', over: 0 }, run: { is: 'number', over: 0 }, width: { is: 'number', over: 0 }, rails: { is: 'flag', or: true } },
    make(args, ctx, b) {
      const { rise, run, width, rails } = args as { rise: number; run: number; width: number; rails: boolean };
      const s = skin(ctx, b, 0.2, 0.95);
      // A flight lies with the middle of its treads on its line; what is stepped on is their upper side.
      const [foot, head]: [Vec3Tuple, Vec3Tuple] = [[0, -TREAD / 2, 0], [0, rise - TREAD / 2, -run]];
      b.at(STOOD_UP, () => {
        layFlight(b, s, foot, head, width, rails);
        if (s.level < 2) return;
        // From afar the treads run together.
        s.face('tread');
        beam(b, [0, -0.06, 0], [0, rise - 0.06, -run], width - 0.05, 0.1, [1, 0, 0], 'treads');
      });
    },
  },
  {
    // From the origin straight up. A hand finds a rung at every whole `rung`.
    id: 'ladder',
    faces: FACES,
    args: { length: { is: 'number', over: 0 }, rung: { is: 'number', over: 0, or: 0.3 } },
    make(args, ctx, b) {
      const { length, rung } = args as { length: number; rung: number };
      const s = skin(ctx, b, 0.3);
      b.at(STOOD_UP, () => {
        s.face('frame');
        for (const side of [-1, 1]) rod(b, [(side * LADDER_WIDTH) / 2, 0, 0], [(side * LADDER_WIDTH) / 2, length, 0], 0.024, [8, 5, 3, 3][ctx.level]!, 'stile');
        if (ctx.level === 3) return;
        s.face('tread');
        for (let i = 1; i * rung < length + 1e-6; i++) rod(b, [-LADDER_WIDTH / 2, i * rung, 0], [LADDER_WIDTH / 2, i * rung, 0], 0.016, [7, 4, 3][ctx.level]!, 'rung');
      });
    },
  },
  {
    // Along a path of the feet's height.
    id: 'rail',
    faces: FACES,
    args: { path: { is: 'rows', size: 3 }, height: { is: 'number', over: 0, or: 1.1 } },
    make(args, ctx, b) {
      const { path, height } = args as { path: Vec3Tuple[]; height: number };
      const pts = path.map(([x, y, z]): Vec3Tuple => [x, z, -y]);
      b.at(STOOD_UP, () => layRail(b, skin(ctx, b, 0.3), pts, height, 1.3));
    },
  },
  {
    // Its middle at the origin, its top the plane z = 0.
    id: 'grating',
    faces: FACES,
    args: { size: { is: 'numbers', size: 2 } },
    make(args, ctx, b) {
      const [sx, sy] = args.size as [number, number];
      b.at(STOOD_UP, () => layGrating(b, skin(ctx, b, 0.2), 0, -0.0175, 0, sx, sy, sx >= sy, true));
    },
  },
];
