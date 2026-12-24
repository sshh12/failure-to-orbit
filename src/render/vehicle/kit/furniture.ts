/**
 * What people sit at, lie on and put things in. Everything stands on the plane z = 0 with the middle of its foot at the origin, but for the
 * seat, whose origin is the middle of its cushion, and the stick, whose origin is its pivot. Whoever uses a piece looks along +y: a console,
 * a locker and a sink have their fronts at -y, a sleeper has the head there.
 */
import type { Vec3Tuple } from '@/core/math';
import { cross3, dot3, sub3, xf, type MeshBuilder } from '../geom/builder';
import { Profile, box, extrude, lathe, rod, tube } from '../geom/prims';
import { plate, roundRect } from './door';
import type { PieceContext, PieceDef } from './schema';
import { STOOD_UP } from './stairs';

const AXES: readonly Vec3Tuple[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/**
 * Closed box with broken edges `r` wide: they are shaded from the one side to the other, so that they look round and catch the light. From
 * level 2 on a plain box.
 */
export function softBox(b: MeshBuilder, level: number, size: Vec3Tuple, at: Vec3Tuple, r: number, tag = 'soft-box'): void {
  if (b.skips) return;
  if (level >= 2 || r <= 0) return box(b, ...size, at, tag);
  b.begin(true, tag);
  const h: Vec3Tuple = [size[0] / 2, size[1] / 2, size[2] / 2];
  const e = Math.min(r, 0.49 * Math.min(...size));
  const points: Vec3Tuple[] = [];
  const ids: number[] = [];
  /** The corner with these signs, of the side across this axis. */
  const corner = (axis: number, s: Vec3Tuple): number => axis * 8 + (s[0] > 0 ? 1 : 0) + (s[1] > 0 ? 2 : 0) + (s[2] > 0 ? 4 : 0);
  for (let axis = 0; axis < 3; axis++) {
    const t = AXES[(axis + 1) % 3]!;
    for (let k = 0; k < 8; k++) {
      const s: Vec3Tuple = [k & 1 ? 1 : -1, k & 2 ? 1 : -1, k & 4 ? 1 : -1];
      const p = s.map((x, i) => x * (h[i]! - (i === axis ? 0 : e))) as Vec3Tuple;
      const n = AXES[axis]!.map((x) => x * s[axis]!) as Vec3Tuple;
      points.push(p);
      ids.push(b.vt([p[0] + at[0], p[1] + at[1], p[2] + at[2]], n, t, dot3(p, t), dot3(p, cross3(n, t))));
    }
  }
  // The box is convex about its middle: a face looks away from there.
  const face = (...c: number[]): void => {
    const [p, q, s] = [points[c[0]!]!, points[c[1]!]!, points[c[2]!]!];
    const out = dot3(cross3(sub3(q, p), sub3(s, p)), p) > 0;
    for (let i = 1; i + 1 < c.length; i++) b.tri(ids[c[0]!]!, ids[c[out ? i : i + 1]!]!, ids[c[out ? i + 1 : i]!]!);
  };
  const sign = (axis: number, x: number, other: number, y: number, third: number): Vec3Tuple => {
    const s: Vec3Tuple = [0, 0, 0];
    s[axis] = x;
    s[other] = y;
    s[3 - axis - other] = third;
    return s;
  };
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3;
    for (const x of [-1, 1]) {
      face(...([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([p, q]) => corner(axis, sign(axis, x, u, p, q))));
      for (const y of [-1, 1]) face(corner(axis, sign(axis, x, u, y, -1)), corner(axis, sign(axis, x, u, y, 1)), corner(u, sign(axis, x, u, y, 1)), corner(u, sign(axis, x, u, y, -1)));
    }
  }
  for (let k = 0; k < 8; k++) face(k, 8 + k, 16 + k);
}

/** A prism along x with the outline [y, z] anticlockwise seen from +x. */
function along(b: MeshBuilder, outline: readonly (readonly [number, number])[], width: number, tag: string): void {
  b.at(xf.fromAxes([0, 0, 0], [0, 1, 0], [1, 0, 0], [0, 0, -1]), () => extrude(b, outline.map(([y, z]) => [y, -z] as const).reverse(), -width / 2, width / 2, false, tag));
}

/** Cushion and back of the seat of every kit: the look lies on these solids. */
const CUSHION = { depth: 0.5, thick: 0.14, z: -0.05 };
const BACKREST = { y: -0.28, thick: 0.1, foot: -0.01 };

type Args = Readonly<Record<string, unknown>>;
const sizeOf = (args: Args): Vec3Tuple => args.size as Vec3Tuple;
const wear = (ctx: PieceContext, b: MeshBuilder, group: string, edge = 0.15, ao = 1): void => {
  ctx.face(group);
  b.masks(edge, ao, 0, 0);
};

function seat(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const { width: w, back, stand, belts } = args as { width: number; back: number; stand: number; belts: boolean };
  const { level } = ctx;
  const under = CUSHION.z - CUSHION.thick / 2;
  wear(ctx, b, 'pad', 0);
  softBox(b, level, [w, CUSHION.depth, CUSHION.thick], [0, 0, CUSHION.z], 0.045, 'cushion');
  // A tall back ends in a rest for the head.
  const head = back > 0.75 ? 0.2 : 0;
  softBox(b, level, [w, BACKREST.thick, back - head - (head > 0 ? 0.03 : 0)], [0, BACKREST.y, BACKREST.foot + (back - head - (head > 0 ? 0.03 : 0)) / 2], 0.04, 'back');
  if (head > 0) softBox(b, level, [0.55 * w, BACKREST.thick, head], [0, BACKREST.y, BACKREST.foot + back - head / 2], 0.04, 'head-rest');
  if (level === 0) {
    for (const s of [-1, 1]) {
      softBox(b, 0, [0.07, 0.42, 0.05], [s * (w / 2 - 0.045), 0, CUSHION.z + CUSHION.thick / 2 + 0.008], 0.02, 'bolster');
      softBox(b, 0, [0.07, 0.04, 0.6 * (back - head)], [s * (w / 2 - 0.045), BACKREST.y + BACKREST.thick / 2 + 0.008, BACKREST.foot + 0.48 * (back - head)], 0.018, 'bolster');
    }
  }
  if (level === 3) return;
  wear(ctx, b, 'frame', 0.35, 0.9);
  box(b, 0.92 * w, 0.46, 0.024, [0, 0, under - 0.012], 'pan');
  box(b, 0.88 * w, 0.016, 0.86 * back, [0, BACKREST.y - BACKREST.thick / 2 - 0.008, BACKREST.foot + 0.45 * back], 'shell');
  if (stand > 0.03) {
    const foot = under - stand;
    for (const s of [-1, 1]) {
      const x = s * (0.42 * w);
      if (level < 2) for (const y of [-0.19, 0.19]) box(b, 0.035, 0.035, stand - 0.05, [x, y, (under - 0.02 + foot + 0.03) / 2], 'leg');
      else box(b, 0.03, 0.4, stand - 0.05, [x, 0, (under - 0.02 + foot + 0.03) / 2], 'leg');
      box(b, 0.05, 0.48, 0.03, [x, 0, foot + 0.015], 'skid');
    }
  }
  if (belts && level < 2) {
    const front = BACKREST.y + BACKREST.thick / 2 + 0.004;
    for (const s of [-1, 1]) box(b, 0.045, 0.006, back - head - 0.06, [s * 0.11, front, BACKREST.foot + (back - head) / 2], 'belt');
    box(b, 0.4, 0.045, 0.006, [0, -0.04, CUSHION.z + CUSHION.thick / 2 + 0.004], 'belt');
    softBox(b, level, [0.06, 0.06, 0.02], [0, -0.04, CUSHION.z + CUSHION.thick / 2 + 0.014], 0.006, 'buckle');
  }
}

function console(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const screens = Math.max(0, Math.round(args.screens as number));
  const { level } = ctx;
  const desk = Math.min(0.74, 0.66 * h);
  const y0 = -0.02 * d;
  if (level === 3) {
    wear(ctx, b, 'frame');
    return along(b, [[-d / 2, 0], [d / 2, 0], [d / 2, h], [0.2 * d, h], [-d / 2, desk]], w, 'console');
  }
  wear(ctx, b, 'frame', 0.25, 0.9);
  // Room for knees in front of the pedestal, and for toes under it.
  along(b, [[-0.06 * d, 0.08], [0, 0.08], [0, 0], [d / 2, 0], [d / 2, desk - 0.04], [-0.06 * d, desk - 0.04]], w - 0.04, 'pedestal');
  if (level < 2) for (const s of [-1, 1]) box(b, 0.03, d - 0.04, desk - 0.04, [s * (w / 2 - 0.015), 0, (desk - 0.04) / 2], 'cheek');
  const lean = Math.tan(0.36);
  const y1 = Math.min(d / 2 - 0.06, y0 + (h - desk) * lean);
  along(b, [[y0, desk], [d / 2, desk], [d / 2, h], [y1, h]], w, 'riser');
  wear(ctx, b, 'top', 0.2);
  softBox(b, level, [w, d, 0.04], [0, 0, desk - 0.02], 0.008, 'desk');
  // Everything on the leaning face is laid out in its own axes: x across, y into it, z up it.
  const l = Math.hypot(y1 - y0, h - desk);
  const [sy, sz] = [(y1 - y0) / l, (h - desk) / l];
  if (screens > 0) {
    b.at(xf.fromAxes([0, y0, desk], [1, 0, 0], [0, sz, -sy], [0, sy, sz]), () => {
      const pitch = (w - 0.04) / screens;
      const [sw, sh] = [pitch - 0.03, l - 0.07];
      const shown = level < 2 ? screens : 1;
      const wide = level < 2 ? sw : w - 0.08;
      for (let i = 0; i < shown; i++) {
        const x = (i - (shown - 1) / 2) * pitch;
        if (level < 2) {
          wear(ctx, b, 'frame', 0.3);
          plate(b, roundRect(wide, sh, 0.012, 1, [x, l / 2]), roundRect(wide - 0.03, sh - 0.03, 0.008, 1, [x, l / 2]), -0.016, 0, {}, 'bezel');
        }
        wear(ctx, b, 'screen', 0);
        box(b, wide - 0.02, 0.012, sh - 0.02, [x, -0.003, l / 2], 'screen');
      }
    });
  }
  if (level > 0) return;
  // Keys and switches within reach of the hands.
  wear(ctx, b, 'frame', 0.3);
  const reach = (y0 - d / 2) / 2 - 0.01;
  const places = Math.max(1, Math.round(w / 0.7));
  for (let i = 0; i < places; i++) {
    const x = (i - (places - 1) / 2) * (w / places);
    softBox(b, 0, [0.36, 0.1, 0.014], [x, reach, desk + 0.007], 0.005, 'keys');
    for (let k = 0; k < 4; k++) box(b, 0.022, 0.022, 0.018, [x - 0.066 + k * 0.044, reach + 0.085, desk + 0.009], 'switch');
  }
}

function stick(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const l = args.length as number;
  const { level } = ctx;
  const segs = [12, 8, 5, 3][level]!;
  const grip = Math.min(0.13, 0.5 * l);
  b.at(STOOD_UP, () => {
    wear(ctx, b, 'frame', 0.3);
    rod(b, [0, 0, 0], [0, l - grip * 0.9, 0], 0.011, segs, 'shaft');
    if (level === 3) return;
    wear(ctx, b, 'pad', 0);
    const foot = l - grip;
    lathe(b, Profile.at(0, foot).corner(0.017, foot).to(0.021, foot + 0.25 * grip).to(0.016, foot + 0.55 * grip).to(0.022, foot + 0.85 * grip).to(0.015, l).to(0, l + 0.004), { segs, tag: 'grip' });
    if (level > 1) return;
    // The boot that keeps things out of the pivot.
    lathe(b, Profile.at(0, -0.004).corner(0.055, -0.004).corner(0.05, 0.012).to(0.03, 0.03).to(0.018, 0.055).corner(0, 0.055), { segs, tag: 'boot' });
  });
}

function bunk(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, l] = args.size as [number, number];
  const { level } = ctx;
  wear(ctx, b, 'frame', 0.2, 0.9);
  box(b, w, l, 0.07, [0, 0, 0.035], 'tray');
  if (level < 2) for (const s of [-1, 1]) softBox(b, level, [0.025, l, 0.16], [s * (w / 2 - 0.0125), 0, 0.08], 0.008, 'board');
  wear(ctx, b, 'pad', 0);
  softBox(b, level, [w - 0.06, l - 0.02, 0.12], [0, 0, 0.13], 0.035, 'mattress');
  if (level === 3) return;
  softBox(b, level, [Math.min(0.6, w - 0.12), 0.34, 0.09], [0, -l / 2 + 0.22, 0.225], 0.04, 'pillow');
  wear(ctx, b, 'cover', 0);
  softBox(b, level, [w - 0.052, 0.62 * l, 0.125], [0, l / 2 - 0.31 * l - 0.006, 0.136], 0.035, 'blanket');
}

function table(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  const thick = 0.035;
  wear(ctx, b, 'top', 0.1);
  softBox(b, level, [w, d, thick], [0, 0, h - thick / 2], 0.012, 'top');
  if (level === 3) return;
  wear(ctx, b, 'frame', 0.25, 0.85);
  // Columns in the middle leave the knees of everybody round it free.
  const columns = w > 1.4 ? [-0.3 * w, 0.3 * w] : [0];
  for (const x of columns) {
    box(b, 0.09, 0.09, h - thick - 0.025, [x, 0, (h - thick - 0.025) / 2 + 0.025], 'column');
    softBox(b, level, [0.12, 0.72 * d, 0.03], [x, 0, 0.015], 0.008, 'foot');
    if (level < 2) box(b, 0.07, 0.8 * d, 0.03, [x, 0, h - thick - 0.015], 'arm');
  }
}

function locker(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  const door = 0.02;
  wear(ctx, b, 'frame', 0.2, 0.9);
  if (level === 3) return box(b, w, d, h, [0, 0, h / 2], 'locker');
  const plinth = Math.min(0.08, 0.1 * h);
  box(b, w - 0.03, d - 0.05, plinth, [0, 0.02, plinth / 2], 'plinth');
  box(b, w, d - door, h - plinth, [0, door / 2, plinth + (h - plinth) / 2], 'carcass');
  wear(ctx, b, 'top', 0.2);
  const doors = Math.max(1, Math.round(w / 0.5));
  const pitch = w / doors;
  for (let i = 0; i < doors; i++) softBox(b, level, [pitch - 0.012, door, h - plinth - 0.02], [(i - (doors - 1) / 2) * pitch, -d / 2 + door / 2, plinth + (h - plinth) / 2], 0.006, 'door');
  if (level > 0) return;
  wear(ctx, b, 'frame', 0.4);
  for (let i = 0; i < doors; i++) {
    const x = (i - (doors - 1) / 2) * pitch;
    const free = i % 2 === 0 ? 1 : -1;
    box(b, 0.018, 0.02, 0.14, [x + free * (pitch / 2 - 0.05), -d / 2 - 0.01, Math.min(1.05, plinth + 0.6 * (h - plinth))], 'handle');
    if (h > 1) for (let k = 0; k < 3; k++) box(b, 0.45 * pitch, 0.006, 0.014, [x, -d / 2 - 0.003, h - 0.16 - k * 0.035], 'louvre');
  }
}

function rack(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const shelves = Math.max(1, Math.round(args.shelves as number));
  const { level } = ctx;
  wear(ctx, b, 'top', 0.25, 0.9);
  for (let i = 0; i < shelves; i++) {
    const z = shelves === 1 ? h - 0.02 : 0.1 + ((h - 0.12) * i) / (shelves - 1);
    softBox(b, level, [w - 0.02, d - 0.02, 0.03], [0, 0, z], 0.006, 'shelf');
  }
  wear(ctx, b, 'frame', 0.3);
  for (const x of [-1, 1]) {
    if (level > 1) {
      box(b, 0.03, d, h, [x * (w / 2 - 0.015), 0, h / 2], 'side');
      continue;
    }
    for (const y of [-1, 1]) box(b, 0.04, 0.04, h, [x * (w / 2 - 0.02), y * (d / 2 - 0.02), h / 2], 'post');
  }
  if (level === 0) for (const s of [-1, 1]) rod(b, [-s * (w / 2 - 0.03), d / 2 - 0.02, 0.12], [s * (w / 2 - 0.03), d / 2 - 0.02, h - 0.05], 0.008, 5, 'brace');
}

function sink(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const [w, d, h] = sizeOf(args);
  const { level } = ctx;
  wear(ctx, b, 'frame', 0.2, 0.9);
  if (level === 3) return box(b, w, d, h, [0, 0, h / 2], 'sink');
  const deep = Math.min(0.17, 0.4 * h);
  const floor = h - deep;
  box(b, w - 0.02, d - 0.02, floor, [0, 0, floor / 2], 'cabinet');
  wear(ctx, b, 'top', 0.35);
  const [bw, bd] = [Math.min(0.5, 0.68 * w), 0.6 * d];
  // In the axes of a plate laid flat y runs away from whoever stands before it as -z.
  const bowl = roundRect(bw, bd, 0.3 * Math.min(bw, bd), [4, 2, 1][level]!, [0, 0.06 * d]);
  b.at(STOOD_UP, () => {
    plate(b, roundRect(w, d, 0, 1), bowl, floor, h, { hole: true }, 'basin');
    plate(b, bowl, null, floor - 0.005, floor + 0.004, {}, 'drain');
  });
  if (level > 1) return;
  wear(ctx, b, 'frame', 0.4);
  const y = d / 2 - 0.05;
  const path: Vec3Tuple[] = [[0, y, h - 0.01], [0, y, h + 0.17], [0, y - 0.03, h + 0.215], [0, y - 0.08, h + 0.22], [0, y - 0.13, h + 0.2]];
  tube(b, path, 0.012, { segs: level === 0 ? 8 : 5, tag: 'tap' });
  if (level === 0) box(b, 0.012, 0.06, 0.012, [0.05, y, h + 0.03], 'tap-lever');
}

function suitStand(args: Args, ctx: PieceContext, b: MeshBuilder): void {
  const h = args.height as number;
  const { level } = ctx;
  const y = 0.2;
  wear(ctx, b, 'frame', 0.3, 0.9);
  box(b, 0.6, 0.5, 0.03, [0, 0, 0.015], 'base');
  box(b, 0.07, 0.05, h - 0.03, [0, y, 0.03 + (h - 0.03) / 2], 'post');
  if (level === 3) return;
  const shoulders = 0.76 * h;
  box(b, 0.05, 0.16, 0.04, [0, y - 0.09, shoulders - 0.06], 'bracket');
  if (level < 2) {
    // Heels stand in a tray.
    for (const s of [-1, 1]) softBox(b, level, [0.02, 0.36, 0.05], [s * 0.25, -0.04, 0.05], 0.006, 'tray');
    rod(b, [0, y, h - 0.06], [0, y - 0.13, h - 0.03], 0.012, level === 0 ? 8 : 5, 'hook');
  }
  wear(ctx, b, 'pad', 0);
  softBox(b, level, [0.4, 0.1, 0.06], [0, y - 0.18, shoulders], 0.025, 'yoke');
  if (level < 2) softBox(b, level, [0.24, 0.05, 0.12], [0, y - 0.05, 0.5 * h], 0.02, 'hip-pad');
}

export const furniturePieces: readonly PieceDef[] = [
  {
    // `stand`: from under the cushion down to the floor; without it the seat is let into what carries it.
    id: 'seat',
    faces: ['pad', 'frame'],
    args: { width: { is: 'number', over: 0 }, back: { is: 'number', over: 0 }, stand: { is: 'number', or: 0 }, belts: { is: 'flag', or: false } },
    make: seat,
  },
  { id: 'console', faces: ['frame', 'top', 'screen'], args: { size: { is: 'numbers', size: 3 }, screens: { is: 'number', or: 1 } }, make: console },
  { id: 'stick', faces: ['frame', 'pad'], args: { length: { is: 'number', over: 0 } }, make: stick },
  { id: 'bunk', faces: ['pad', 'frame', 'cover'], args: { size: { is: 'numbers', size: 2 } }, make: bunk },
  { id: 'table', faces: ['top', 'frame'], args: { size: { is: 'numbers', size: 3 } }, make: table },
  { id: 'locker', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 } }, make: locker },
  { id: 'rack', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 }, shelves: { is: 'number', over: 0, or: 4 } }, make: rack },
  { id: 'sink', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 } }, make: sink },
  { id: 'suit-stand', faces: ['frame', 'pad'], args: { height: { is: 'number', over: 0 } }, make: suitStand },
];
