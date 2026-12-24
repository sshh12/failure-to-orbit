/**
 * The sixteen rigid pieces of a person, in clothes or in a suit. A piece lies as on somebody who stands upright with hanging arms, in the
 * axes people are posed in: +x ahead, +y to the left, +z up. Its origin is its joint towards the trunk (the ankle of a boot, the root of the
 * neck of a head, the middle of the spine of a chest, the middle of the back of a pack). Two pieces that meet in a joint both have a ball of
 * the same size round it, so however far the joint bends it never opens.
 */
import type { Vec3Tuple } from '@/core/math';
import { cross3, dot3, norm3, scale3, sub3, xf, type MeshBuilder } from '../geom/builder';
import { Profile, TAU, box, extrude, lathe, rod, tube } from '../geom/prims';
import { softBox } from './furniture';
import type { PieceContext, PieceDef } from './schema';
import { STOOD_UP } from './stairs';

const PARTS = ['hips', 'chest', 'head', 'pack', 'armL', 'armR', 'foreL', 'foreR', 'handL', 'handR', 'thighL', 'thighR', 'shinL', 'shinR', 'bootL', 'bootR'] as const;
type Part = (typeof PARTS)[number];
const FACES = ['cloth', 'hard', 'visor', 'skin', 'hair', 'trim'] as const;

/** Metres between the joints of the person that is posed, and where the sole is under the ankle. */
const THIGH = 0.44;
const SHIN = 0.43;
const UPPER = 0.29;
const FORE = 0.26;
const SOLE = 0.09;

/** Radius of the ball in every joint and of the limb between, m, for a body of middle build. */
interface Outfit {
  hip: number;
  thigh: number;
  knee: number;
  calf: number;
  ankle: number;
  shoulder: number;
  upper: number;
  elbow: number;
  fore: number;
  wrist: number;
  /** The joints are bellows: how far their folds stand out, as a share of the radius. */
  folds: number;
}
const OUTFITS = {
  clothes: { hip: 0.088, thigh: 0.08, knee: 0.057, calf: 0.057, ankle: 0.043, shoulder: 0.06, upper: 0.051, elbow: 0.044, fore: 0.043, wrist: 0.031, folds: 0 },
  'soft-suit': { hip: 0.104, thigh: 0.1, knee: 0.077, calf: 0.077, ankle: 0.063, shoulder: 0.084, upper: 0.072, elbow: 0.062, fore: 0.06, wrist: 0.047, folds: 0.05 },
  'hard-suit': { hip: 0.112, thigh: 0.112, knee: 0.092, calf: 0.094, ankle: 0.078, shoulder: 0.1, upper: 0.09, elbow: 0.076, fore: 0.074, wrist: 0.056, folds: 0.065 },
} as const satisfies Record<string, Outfit>;
type Wear = keyof typeof OUTFITS;
/** Girth against the middle build. */
const BUILDS = { slim: 0.92, middle: 1, broad: 1.09, stout: 1.18 } as const;

/** A cross-section: how far along, its middle beside the axis, its half widths. */
type Row = readonly [s: number, x: number, y: number, rx: number, ry: number];
interface Skin {
  /** Corners of the section, 2 = an ellipse, more = squarer. */
  square?: number;
  /** How far the rounded ends reach beyond the first and the last section. */
  ends: readonly [number, number];
  segs?: number;
  /** Steps in the curve of an end from close by; 0 = flat, as that of a band. */
  round?: number;
  tag?: string;
}

const LIMB_SEGS = [12, 7, 5, 3] as const;

/** The rows at even steps between the first and the last. Two alone take the widest of their half, or the piece would wither from afar. */
function resample(rows: readonly Row[], n: number): Row[] {
  if (n === 2) {
    const half = Math.ceil(rows.length / 2);
    return [rows.slice(0, half), rows.slice(-half)].map((some, i): Row => {
      const [z, x, y] = rows[i * (rows.length - 1)]!;
      return [z, x, y, 0.94 * Math.max(...some.map((r) => r[3])), 0.94 * Math.max(...some.map((r) => r[4]))];
    });
  }
  const [s0, s1] = [rows[0]![0], rows[rows.length - 1]![0]];
  return Array.from({ length: n }, (_, i) => {
    const s = s0 + ((s1 - s0) * i) / (n - 1);
    let k = 0;
    while (k + 2 < rows.length && rows[k + 1]![0] < s) k++;
    const [p, q] = [rows[k]!, rows[k + 1]!];
    const t = (s - p[0]) / (q[0] - p[0]);
    return p.map((x, j) => x + (q[j]! - x) * t) as unknown as Row;
  });
}

/** Closed skin over sections along +z, round at both ends. */
function body(b: MeshBuilder, level: number, rows: readonly Row[], o: Skin): void {
  if (b.skips) return;
  b.begin(true, o.tag ?? 'body');
  const segs = o.segs ?? LIMB_SEGS[level]!;
  const kept = level === 0 || rows.length <= 2 ? rows : resample(rows, [0, 4, 3, 2][level]!);
  const round = Math.min(o.round ?? 3, [3, 1, 0, 0][level]!);
  const power = 2 / (o.square ?? 2);
  const end = (row: Row, reach: number, k: number): Row => {
    const a = ((k / (round + 1)) * Math.PI) / 2;
    return [row[0] + reach * Math.sin(a), row[1], row[2], row[3] * Math.cos(a), row[4] * Math.cos(a)];
  };
  const [first, last] = [kept[0]!, kept[kept.length - 1]!];
  const all: Row[] = [...Array.from({ length: round }, (_, i) => end(first, -o.ends[0], round - i)), ...kept, ...Array.from({ length: round }, (_, i) => end(last, o.ends[1], i + 1))];
  const bend = (x: number): number => Math.sign(x) * Math.abs(x) ** power;
  const at = (r: Row, a: number): Vec3Tuple => [r[1] + r[3] * bend(Math.cos(a)), r[2] + r[4] * bend(Math.sin(a)), r[0]];
  // From afar the ends are points: a little nearer, or the piece would look longer.
  const blunt = round > 0 || o.round === 0 ? 1 : 0.75;
  const poles: [Vec3Tuple, Vec3Tuple] = [[first[1], first[2], first[0] - blunt * o.ends[0]], [last[1], last[2], last[0] + blunt * o.ends[1]]];
  const rings = all.map((r, i) =>
    Array.from({ length: segs + 1 }, (_, j) => {
      const a = (j / segs) * TAU;
      const around = sub3(at(r, a + 0.04), at(r, a - 0.04));
      const up = sub3(i + 1 < all.length ? at(all[i + 1]!, a) : poles[1], i > 0 ? at(all[i - 1]!, a) : poles[0]);
      const n = norm3(cross3(around, up));
      return b.vt(at(r, a), n, norm3(sub3(around, scale3(n, dot3(around, n)))), a * (r[3] + r[4]) * 0.5, r[0]);
    }),
  );
  for (let i = 0; i + 1 < rings.length; i++) for (let j = 0; j < segs; j++) b.quad(rings[i]![j]!, rings[i]![j + 1]!, rings[i + 1]![j + 1]!, rings[i + 1]![j]!);
  const [low, high] = [b.vt(poles[0], [0, 0, -1], [1, 0, 0], 0, 0), b.vt(poles[1], [0, 0, 1], [1, 0, 0], 0, 0)];
  const top = rings[rings.length - 1]!;
  for (let j = 0; j < segs; j++) {
    b.tri(low, rings[0]![j + 1]!, rings[0]![j]!);
    b.tri(high, top[j]!, top[j + 1]!);
  }
}

/** A limb from the joint at z = 0 to the one `long` metres under it; `swell` sits a share `at` of the way, `x` ahead. Returns its sections. */
function limb(b: MeshBuilder, level: number, long: number, upper: number, swell: number, lower: number, at: number, x: number, folds: number, tag: string): Row[] {
  const rows: Row[] = [];
  const ring = (z: number, r: number, dx = 0): void => void rows.push([z, dx, 0, r, r]);
  const fold = 0.026;
  // The folds of a bellows begin outside the ball, which must stay round.
  const pleats = level === 0 && folds > 0 ? 2 : 0;
  ring(-long, lower);
  for (let k = 0; k < pleats; k++) {
    ring(-long + (k + 0.5) * fold, lower * (1 + folds));
    ring(-long + (k + 1) * fold, lower * (1 - 0.4 * folds));
  }
  if (pleats === 0) ring(-long + 0.18 * long, lower * 1.03, 0.3 * x);
  ring(-long * at - 0.13 * long, swell * 0.98, x);
  ring(-long * at + 0.05 * long, swell, x);
  for (let k = pleats; k > 0; k--) {
    ring(-k * fold, upper * (1 - 0.4 * folds));
    ring(-(k - 0.5) * fold, upper * (1 + folds));
  }
  if (pleats === 0) ring(-0.1 * long, (swell + upper) / 2, 0.3 * x);
  ring(0, upper);
  // Its ends in steps as long as those round it.
  body(b, level, rows, { ends: [lower, upper], round: 2, tag });
  return rows;
}

interface Doing {
  b: MeshBuilder;
  ctx: PieceContext;
  level: number;
  wear: Wear;
  o: Outfit;
  /** Girth of the trunk. */
  g: number;
  /** 1 on the left, -1 on the right. */
  side: number;
  open: boolean;
}
const paint = (d: Doing, group: (typeof FACES)[number], edge = 0, ao = 1): void => {
  d.ctx.face(group);
  d.b.masks(edge, ao, 0, 0);
};

/** A band round a limb at height z, `over` metres out of its skin: it has the limb's own sections, so the skin never comes through it. */
function cuff(d: Doing, rows: readonly Row[], z: number, tall: number, over: number): void {
  const skin = d.level === 0 ? rows : resample(rows, 4);
  const at = (q: number): Row => {
    const k = Math.max(1, skin.findIndex((r) => r[0] >= q));
    const [p, n] = [skin[k - 1]!, skin[k]!];
    const t = (q - p[0]) / (n[0] - p[0]);
    return [q, p[1] + (n[1] - p[1]) * t, 0, p[3] + (n[3] - p[3]) * t + over, p[4] + (n[4] - p[4]) * t + over];
  };
  body(d.b, d.level, [at(z - tall / 2), at(z + tall / 2)], { ends: [0.002, 0.002], round: 0, tag: 'cuff' });
}

function thigh(d: Doing): void {
  const { o } = d;
  paint(d, 'cloth');
  const rows = limb(d.b, d.level, THIGH, o.hip, o.thigh, o.knee, 0.4, 0.008, o.folds, 'thigh');
  if (d.level > 0) return;
  if (d.wear === 'clothes') softBox(d.b, 0, [0.11, 0.02, 0.13], [0.005, d.side * (o.thigh - 0.002), -0.21], 0.006, 'pocket');
  else {
    paint(d, d.wear === 'hard-suit' ? 'trim' : 'cloth');
    if (d.wear === 'hard-suit') cuff(d, rows, -0.24, 0.05, 0.004);
    else softBox(d.b, 0, [0.1, 0.03, 0.15], [0.02, d.side * o.thigh, -0.2], 0.01, 'pocket');
  }
}

function shin(d: Doing): void {
  const { o } = d;
  paint(d, 'cloth');
  limb(d.b, d.level, SHIN, o.knee, o.calf, o.ankle, 0.3, -0.012, o.folds, 'shin');
}

function boot(d: Doing): void {
  const { o, level } = d;
  const suited = d.wear !== 'clothes';
  const half = suited ? 0.056 : 0.046;
  const [heel, toe] = suited ? [-0.075, 0.215] : [-0.065, 0.205];
  const top = suited ? 0.02 : 0.005;
  paint(d, suited ? 'cloth' : 'hard', 0.1);
  // The foot along +x: across it is x, up it is y.
  d.b.at(xf.fromAxes([0, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0, 0]), () => {
    const foot = (x: number, w: number, high: number): Row => [x, 0, (high - SOLE + 0.014) / 2, w, (high + SOLE - 0.014) / 2];
    body(d.b, level, [foot(heel + 0.02, 0.72 * half, 0), foot(-0.02, 0.8 * half, top), foot(0.05, 0.85 * half, top - 0.012), foot(0.11, half, -0.028), foot(0.165, 0.97 * half, -0.04), foot(toe - 0.02, 0.75 * half, -0.047)], { square: 2.8, ends: [0.02, 0.018], round: 1, tag: 'foot' });
  });
  if (level < 2) {
    const shaft = suited ? 0.13 : 0.08;
    const ankle = o.ankle * 1.05;
    body(d.b, level, [[-0.02, 0, 0, ankle, ankle], [shaft, -0.004, 0, 1.08 * ankle, 1.08 * ankle]], { ends: [0.03, 0.012], round: 1, tag: 'shaft' });
  }
  if (level > 1) return;
  paint(d, 'hard', 0.2, 0.85);
  const bends = level === 0 ? [[heel, 0.45], [heel + 0.03, 0.8], [0.03, 0.78], [0.1, 1], [0.16, 0.98], [toe - 0.022, 0.62], [toe, 0.25]] : [[heel, 0.6], [0.02, 0.8], [0.13, 1], [toe, 0.4]];
  const outline: [number, number][] = bends.map(([x, w]) => [x!, w! * (half + 0.003)]);
  const sole = [...outline, ...outline.map(([x, y]): [number, number] => [x, -y]).reverse()];
  d.b.at(STOOD_UP, () => extrude(d.b, sole.reverse(), -SOLE, -SOLE + 0.018, false, 'sole'));
}

function hand(d: Doing): void {
  if (d.level === 3) return;
  const { b, level, o, side } = d;
  const suited = d.wear !== 'clothes';
  const k = suited ? 1.28 : 1;
  paint(d, suited ? 'cloth' : 'skin');
  // The palm looks inwards, the thumb ahead; the fingers hang half bent.
  const inwards = -side;
  const wrist = o.wrist * 1.04;
  if (level === 2) return body(b, level, [[-0.15, 0.002, inwards * 0.016, 0.034 * k, 0.012 * k], [-0.06, 0.002, 0, 0.042 * k, 0.02 * k], [0, 0, 0, wrist, wrist]], { ends: [0.015, wrist], tag: 'palm' });
  body(b, level, [[-0.095, 0.002, inwards * 0.004, 0.041 * k, 0.015 * k], [-0.055, 0.002, 0, 0.041 * k, 0.018 * k], [-0.02, 0, 0, Math.max(wrist, 0.032 * k), 0.022 * k], [0, 0, 0, wrist, wrist]], { ends: [0.012, wrist], round: 2, segs: level === 0 ? 12 : 5, tag: 'palm' });
  const finger = (from: Vec3Tuple, mid: Vec3Tuple, to: Vec3Tuple, r: number, tag: string): void => tube(b, [from, mid, to], (i) => r * (1 - 0.12 * i), { segs: level === 0 ? 5 : 3, tag });
  if (level === 0) {
    for (let i = 0; i < 4; i++) {
      const x = 0.031 * k * (1 - (2 * i) / 3);
      const long = [0.92, 1, 0.94, 0.76][i]!;
      finger([x, inwards * 0.004, -0.09], [1.03 * x, inwards * 0.012, -0.09 - 0.042 * long], [1.03 * x, inwards * 0.034, -0.09 - 0.075 * long], 0.0098 * k, 'finger');
    }
  } else softBox(b, 2, [0.076 * k, 0.022 * k, 0.07], [0.002, inwards * 0.014, -0.125], 0, 'fingers');
  finger([0.026 * k, inwards * 0.006, -0.035], [0.052 * k, inwards * 0.016, -0.068], [0.054 * k, inwards * 0.026, -0.097], 0.0112 * k, 'thumb');
}

function arm(d: Doing): void {
  const { o, level } = d;
  paint(d, 'cloth');
  const rows = limb(d.b, level, UPPER, o.shoulder, o.upper, o.elbow, 0.42, 0, o.folds, 'arm');
  if (level > 1 || d.wear === 'clothes') return;
  paint(d, 'trim');
  cuff(d, rows, -0.145, 0.045, 0.004);
}

function fore(d: Doing): void {
  const { o, level } = d;
  paint(d, 'cloth');
  const rows = limb(d.b, level, FORE, o.elbow, o.fore, o.wrist, 0.3, 0, o.folds, 'fore');
  if (level > 0) return;
  if (d.wear === 'clothes') return cuff(d, rows, -FORE + 0.02, 0.034, 0.005);
  // Where a glove is locked on.
  paint(d, 'hard', 0.3);
  cuff(d, rows, -FORE + 0.045, 0.034, 0.01);
}

/**
 * A closed patch on the front of the trunk with these sections, from `y[0]` to `y[1]` across and `z[0]` to `z[1]` up, `over` metres thick: it
 * bends with what it lies on, so that it neither hangs in the air nor sinks in.
 */
function laid(d: Doing, rows: readonly Row[], square: number, y: readonly [number, number], z: readonly [number, number], across: number, over: number, tag: string): void {
  const { b } = d;
  if (b.skips) return;
  b.begin(true, tag);
  const front = (v: number, h: number): number => {
    const k = Math.min(rows.length - 1, Math.max(1, rows.findIndex((r) => r[0] >= h)));
    const [p, q] = [rows[k - 1]!, rows[k]!];
    const t = (h - p[0]) / (q[0] - p[0]);
    const mix = (i: number): number => p[i]! + (q[i]! - p[i]!) * t;
    return mix(1) + mix(3) * (1 - Math.abs(v / mix(4)) ** square) ** (1 / square);
  };
  // A step at every section: the trunk is flat in between.
  const heights = [z[0], ...rows.map((r) => r[0]).filter((h) => h > z[0] + 0.004 && h < z[1] - 0.004), z[1]];
  const widths = Array.from({ length: across + 1 }, (_, i) => y[0] + ((y[1] - y[0]) * i) / across);
  const e = 0.003;
  const spots = heights.map((h) =>
    widths.map((v) => {
      const n = norm3([1, (front(v - e, h) - front(v + e, h)) / (2 * e), (front(v, h - e) - front(v, h + e)) / (2 * e)]);
      const at = (off: number): Vec3Tuple => [front(v, h) + n[0] * off, v + n[1] * off, h + n[2] * off];
      return { n, out: at(over), in: at(-0.004), v, h };
    }),
  );
  const up = heights.length - 1;
  for (const f of [1, -1]) {
    const ids = spots.map((row) =>
      row.map((q) => {
        const n = scale3(q.n, f);
        const t: Vec3Tuple = [0, f, 0];
        return b.vt(f > 0 ? q.out : q.in, n, norm3(sub3(t, scale3(n, dot3(t, n)))), f * q.v, q.h);
      }),
    );
    for (let j = 0; j < up; j++) for (let i = 0; i < across; i++) {
      const [p, q, r, s] = [ids[j]![i]!, ids[j]![i + 1]!, ids[j + 1]![i + 1]!, ids[j + 1]![i]!];
      if (f > 0) b.quad(p, q, r, s);
      else b.quad(p, s, r, q);
    }
  }
  // Its edge, once round, anticlockwise seen from ahead.
  const edge = [...spots[0]!.slice(0, -1), ...spots.slice(0, -1).map((row) => row[across]!), ...spots[up]!.slice(1).reverse(), ...spots.slice(1).map((row) => row[0]!).reverse()];
  edge.forEach((p, i) => {
    const q = edge[(i + 1) % edge.length]!;
    const t = norm3(sub3(q.in, p.in));
    const n = norm3(cross3(t, sub3(p.out, p.in)));
    const flat = norm3(sub3(t, scale3(n, dot3(t, n))));
    const at = (c: Vec3Tuple): number => b.vt(c, n, flat, dot3(c, flat), dot3(c, cross3(n, flat)));
    b.quad(at(p.in), at(q.in), at(q.out), at(p.out));
  });
}

/** Half widths front to back and across, scaled by the girth of the trunk. */
const wide = (g: number, rows: readonly (readonly [number, number, number, number])[]): Row[] => rows.map(([z, x, rx, ry]): Row => [z, x, 0, rx * g, ry * g]);

function hips(d: Doing): void {
  const { b, level, g } = d;
  const fat = { clothes: 1, 'soft-suit': 1.14, 'hard-suit': 1.22 }[d.wear] * g;
  paint(d, 'cloth');
  body(b, level, wide(fat, [[-0.085, -0.004, 0.08, 0.1], [-0.03, -0.012, 0.104, 0.146], [0.05, -0.008, 0.102, 0.143], [0.13, 0, 0.09, 0.125]]), { square: 2.3, ends: [0.045, 0.1], round: 2, segs: [18, 10, 6, 4][level]!, tag: 'hips' });
  if (level > (d.wear === 'hard-suit' ? 0 : 1)) return;
  paint(d, 'hard', 0.3);
  const belt = d.wear === 'hard-suit' ? 0.05 : 0.036;
  body(b, level, wide(fat, [[0.1 - belt / 2, -0.003, 0.101, 0.138], [0.1 + belt / 2, -0.002, 0.098, 0.134]]), { square: 2.3, ends: [0.002, 0.002], round: 0, segs: level === 0 ? 18 : 10, tag: 'belt' });
  if (level === 0) softBox(b, 0, [0.014, 0.055, 0.042], [0.1 * fat, 0, 0.1], 0.005, 'buckle');
}

function chest(d: Doing): void {
  const { b, level, g } = d;
  const segs = [20, 10, 6, 4][level]!;
  if (d.wear === 'hard-suit') {
    // A shell from the waist to the neck, and the soft waist under it.
    paint(d, 'cloth');
    if (level < 3) body(b, level, wide(1.2 * g, [[-0.19, 0, 0.095, 0.13], [-0.08, 0, 0.1, 0.138]]), { square: 2.4, ends: [0.09, 0.03], round: level === 0 ? 2 : 0, segs, tag: 'waist' });
    paint(d, 'hard', 0.25);
    body(b, level, wide(g, [[-0.12, 0.004, 0.13, 0.168], [-0.02, 0.012, 0.15, 0.192], [0.1, 0.008, 0.15, 0.2], [0.17, 0, 0.132, 0.17]]), { square: 2.9, ends: [0.02, 0.055], round: 2, segs, tag: 'shell' });
    if (level > 1) return;
    softBox(b, 2 * level, [0.07, 0.2, 0.13], [0.165 * g, 0, -0.03], 0.012, 'controls');
    if (level > 0) return;
    const panel = 0.165 * g + 0.035;
    paint(d, 'trim', 0.2);
    for (let i = 0; i < 3; i++) box(b, 0.012, 0.03, 0.02, [panel + 0.003, (i - 1) * 0.052, 0.005], 'switch');
    box(b, 0.006, 0.15, 0.035, [panel + 0.001, 0, -0.05], 'readout');
    paint(d, 'hard', 0.3);
    for (const s of [-1, 1]) {
      tube(b, [[0.165 * g, s * 0.075, -0.07], [0.19 * g, s * 0.13, -0.1], [0.12 * g, s * 0.2 * g, -0.07], [-0.06 * g, s * 0.2 * g, -0.02]], 0.013, { segs: 7, tag: 'hose' });
      rod(b, [0, s * 0.165 * g, 0.15], [0, s * 0.2 * g, 0.15], d.o.shoulder * 1.1, 14, 'arm-ring');
    }
    return;
  }
  const suited = d.wear === 'soft-suit';
  const fat = (suited ? 1.12 : 1) * g;
  paint(d, 'cloth');
  const rows = wide(fat, [[-0.19, 0.002, 0.092, 0.127], [-0.08, 0.006, 0.1, 0.136], [0.03, 0.012, 0.114, 0.16], [0.1, 0.008, 0.112, 0.18], [0.15, -0.002, 0.098, 0.19], [0.2, -0.008, 0.074, 0.176], [0.222, -0.01, 0.06, 0.11]]);
  const square = 2.3;
  body(b, level, rows, { square, ends: [0.09, 0.014], round: 2, segs, tag: 'chest' });
  if (level > 0) return;
  if (suited) {
    paint(d, 'hard', 0.3);
    for (const s of [-1, 1]) b.at(xf.along([0.108 * fat, s * 0.065, 0.02], [1, s * 0.25, -0.1]), () => lathe(b, Profile.at(0, 0).corner(0.024, 0).corner(0.024, 0.02).corner(0.016, 0.026).corner(0, 0.026), { segs: 10, tag: 'connector' }));
    paint(d, 'trim');
    for (const s of [-1, 1]) laid(d, rows, square, [s * 0.115 * g - 0.014, s * 0.115 * g + 0.014], [-0.13, 0.19], 1, 0.007, 'strap');
    return;
  }
  // Collar, zip and breast pockets.
  const [r, tall] = [0.064, 0.034];
  const collar = Profile.at(0.84 * r, 0).corner(r, 0).corner(r, tall).corner(0.84 * r, tall).corner(0.84 * r, 0).close();
  b.at(xf.mul(xf.translate(-0.01, 0, 0.209), STOOD_UP), () => lathe(b, collar, { segs: 20, tag: 'collar' }));
  for (const s of [-1, 1]) laid(d, rows, square, [s * 0.07 * g - 0.0375, s * 0.07 * g + 0.0375], [-0.005, 0.08], 2, 0.005, 'pocket');
  paint(d, 'hard', 0.2);
  laid(d, rows, square, [-0.004, 0.004], [-0.17, 0.205], 1, 0.003, 'zip');
}

/** What a helmet is locked on by. It reaches into what is worn under it. */
function neckRing(d: Doing, x: number, r: number, low: number, high: number): void {
  paint(d, 'hard', 0.3);
  body(d.b, d.level, [[low, x, 0, r, r], [high, x, 0, r, r]], { ends: [0.002, 0.002], round: 0, segs: [20, 8, 6, 4][d.level]!, tag: 'neck-ring' });
}

/** Longitudes from straight ahead and heights a visor covers, rad. */
interface Window {
  half: number;
  low: number;
  high: number;
  /** From so far that its neck ring is gone a helmet reaches this much deeper, m. */
  neck?: number;
}

/** A helmet: a hollow globe with a window ahead, and the visor in it. From afar a full globe with the visor set on it. */
function helmet(d: Doing, group: 'cloth' | 'hard', mid: Vec3Tuple, r: Vec3Tuple, w: Window): void {
  const { b, level, open } = d;
  const at = (a: number, h: number, k: number): Vec3Tuple => [mid[0] + k * r[0] * Math.cos(a) * Math.cos(h), mid[1] + k * r[1] * Math.sin(a) * Math.cos(h), mid[2] + k * r[2] * Math.sin(h)];
  const vertex = (a: number, h: number, k: number, inside: boolean): number => {
    const f = inside ? -1 : 1;
    const n = norm3([(f * Math.cos(a) * Math.cos(h)) / r[0], (f * Math.sin(a) * Math.cos(h)) / r[1], (f * Math.sin(h)) / r[2]]);
    const t0: Vec3Tuple = [-f * Math.sin(a) * r[0], f * Math.cos(a) * r[1], 0];
    return b.vt(at(a, h, k), n, norm3(sub3(t0, scale3(n, dot3(t0, n)))), f * a * r[1], h * r[2]);
  };
  const steps = (from: number, to: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / n);
  // An open one is seen from inside too, and has a face in it: it makes do with fewer steps where nobody looks for its outline.
  const [ahead, behind, middle, cap] = ([open ? [8, 8, 5, 3] : [8, 10, 5, 4], open ? [4, 4, 3, 2] : [4, 5, 3, 2], [2, 4, 1, 1], [1, 3, 1, 1]] as const)[level]!;
  const az = [...steps(-w.half, w.half, ahead), ...steps(w.half, TAU - w.half, behind)];
  // The poles are left out of the grid: a ring close to them is closed by a fan.
  const deeper = level === 3 ? (w.neck ?? 0) : 0;
  const el = [...steps(deeper > 0 ? -1 : -1.35, w.low, cap), ...steps(w.low, w.high, middle), ...steps(w.high, 1.35, cap), 1.35];
  const inWindow = (i: number, j: number): boolean => i < ahead && j >= cap && j < cap + middle;
  // Behind a shut visor that is not clear there is nothing to see.
  const hollow = level < 2 && (open || group === 'cloth');
  paint(d, group, 0.1);
  // From some metres off nobody sees that the far side of a shut helmet has no inner skin.
  const lined = hollow && (open || level === 0);
  b.begin(lined || !hollow, 'helmet');
  const sheet = (k: number, inside: boolean): number[][] => {
    const rows = el.map((h) => [...az, TAU - w.half].map((a) => vertex(a, h, k, inside)));
    for (let j = 0; j + 1 < el.length; j++) {
      for (let i = 0; i < az.length; i++) {
        if (hollow && inWindow(i, j)) continue;
        const [p, q, s, t] = [rows[j]![i]!, rows[j]![i + 1]!, rows[j + 1]![i + 1]!, rows[j + 1]![i]!];
        if (inside) b.quad(p, t, s, q);
        else b.quad(p, q, s, t);
      }
    }
    for (const top of [false, true]) {
      const pole = b.vt([mid[0], mid[1], mid[2] + (top ? k * r[2] : -k * r[2] - deeper)], [0, 0, top !== inside ? 1 : -1], [1, 0, 0], 0, 0);
      const row = rows[top ? el.length - 1 : 0]!;
      for (let i = 0; i < az.length; i++) b.tri(pole, row[top !== inside ? i : i + 1]!, row[top !== inside ? i + 1 : i]!);
    }
    return rows;
  };
  sheet(1, false);
  if (lined) {
    const thin = 0.95;
    b.ao = 0.7;
    sheet(thin, true);
    // The rim of the window, between the outer and the inner sheet.
    b.ao = 1;
    const corner = (i: number, j: number): [number, number] => [az[i] ?? TAU - w.half, el[j]!];
    const loop: [number, number][] = [
      ...Array.from({ length: ahead }, (_, i) => corner(i, cap)),
      ...Array.from({ length: middle }, (_, j) => corner(ahead, cap + j)),
      ...Array.from({ length: ahead }, (_, i) => corner(ahead - i, cap + middle)),
      ...Array.from({ length: middle }, (_, j) => corner(0, cap + middle - j)),
    ];
    const centre = at(0, (w.low + w.high) / 2, 1);
    loop.forEach((p, i) => {
      const q = loop[(i + 1) % loop.length]!;
      const c = [at(...p, 1), at(...q, 1), at(...q, thin), at(...p, thin)];
      let n = norm3(cross3(sub3(c[1]!, c[0]!), sub3(c[2]!, c[0]!)));
      const facing = dot3(n, sub3(centre, c[0]!)) > 0;
      if (!facing) n = scale3(n, -1);
      const t = norm3(sub3(c[1]!, c[0]!));
      const flat = norm3(sub3(t, scale3(n, dot3(t, n))));
      const ids = c.map((v) => b.vt(v, n, flat, dot3(v, flat), dot3(v, cross3(n, flat))));
      if (facing) b.quad(ids[0]!, ids[1]!, ids[2]!, ids[3]!);
      else b.quad(ids[0]!, ids[3]!, ids[2]!, ids[1]!);
    });
  }
  // Pushed up over the crown, or shut in its window.
  paint(d, 'visor');
  const lift = open ? w.high - w.low + 0.12 : 0;
  const k = open || level >= 2 ? 1.025 : hollow ? 0.985 : 1.012;
  b.begin(false, 'visor');
  const rows = steps(w.low, w.high, middle).concat(w.high).map((h) => steps(-w.half, w.half, ahead).concat(w.half).map((a) => [a, h] as const));
  const tilt = (v: Vec3Tuple): Vec3Tuple => {
    const [x, z] = [(v[0] - mid[0]) / r[0], (v[2] - mid[2]) / r[2]];
    return [mid[0] + r[0] * (x * Math.cos(lift) - z * Math.sin(lift)), v[1], mid[2] + r[2] * (x * Math.sin(lift) + z * Math.cos(lift))];
  };
  for (const inside of open ? [false, true] : [false]) {
    const ids = rows.map((row) =>
      row.map(([a, h]) => {
        const v = tilt(at(a, h, inside ? k - 0.012 : k));
        const f = inside ? -1 : 1;
        const n = norm3([(f * (v[0] - mid[0])) / r[0] ** 2, (f * (v[1] - mid[1])) / r[1] ** 2, (f * (v[2] - mid[2])) / r[2] ** 2]);
        const t0: Vec3Tuple = [-f * Math.sin(a), f * Math.cos(a), 0];
        return b.vt(v, n, norm3(sub3(t0, scale3(n, dot3(t0, n)))), f * a * r[1], h * r[2]);
      }),
    );
    for (let j = 0; j < middle; j++) for (let i = 0; i < ahead; i++) {
      const [p, q, s, t] = [ids[j]![i]!, ids[j]![i + 1]!, ids[j + 1]![i + 1]!, ids[j + 1]![i]!];
      if (inside) b.quad(p, t, s, q);
      else b.quad(p, q, s, t);
    }
  }
}

function face(d: Doing): void {
  const { b, level } = d;
  const capped = d.wear === 'clothes';
  paint(d, 'skin');
  if (level < 3 && capped) body(b, level, [[-0.03, -0.012, 0, 0.056, 0.058], [0.04, -0.004, 0, 0.05, 0.052], [0.1, 0.004, 0, 0.05, 0.052]], { ends: [0.02, 0.01], segs: [12, 7, 4][level]!, tag: 'neck' });
  const skull: Row[] = [[0.072, 0.036, 0, 0.044, 0.036], [0.1, 0.024, 0, 0.068, 0.055], [0.135, 0.014, 0, 0.084, 0.067], [0.18, 0.006, 0, 0.092, 0.073]];
  // Under a cap it ends below the crown, or its corners would come through from afar. There it runs down to a neck as well.
  if (capped) body(b, level, [...skull, [0.217, 0, 0, 0.091, 0.073]], { square: 2.1, ends: [level === 3 ? 0.15 : 0.018, 0.006], round: 2, segs: [16, 8, 6, 4][level]!, tag: 'skull' });
  else body(b, level, [...skull, [0.225, 0, 0, 0.095, 0.076], [0.262, -0.004, 0, 0.083, 0.067]], { square: 2.1, ends: [0.018, 0.052], round: 1 - level, segs: level === 0 ? 14 : 6, tag: 'skull' });
  if (capped ? level < 3 : level === 0) {
    paint(d, 'hair');
    const hair: Row[] = [[0.15, -0.014, 0, 0.07, 0.0745], [0.217, -0.014, 0, 0.08, 0.077]];
    if (!capped) hair.push([0.265, -0.016, 0, 0.075, 0.071]);
    body(b, level, hair, { ends: [0.02, capped ? 0.004 : 0.056], round: 1, segs: [14, 8, 6][level]!, tag: 'hair' });
  }
  if (level > 0) return;
  paint(d, 'skin');
  body(b, 1, [[0.128, 0.102, 0, 0.014, 0.014], [0.165, 0.094, 0, 0.007, 0.007]], { ends: [0.007, 0.01], segs: 6, tag: 'nose' });
  if (capped) for (const s of [-1, 1]) softBox(b, 0, [0.036, 0.014, 0.052], [-0.002, s * 0.074, 0.165], 0.006, 'ear');
  // Lips are skin in its own shade.
  paint(d, 'skin', 0, 0.6);
  box(b, 0.01, 0.036, 0.006, [0.0885, 0, 0.099], 'mouth');
  paint(d, 'hard');
  for (const s of [-1, 1]) box(b, 0.01, 0.022, 0.009, [0.089, s * 0.031, 0.182], 'eye');
}

function head(d: Doing): void {
  const { b, level } = d;
  if (d.wear === 'hard-suit') {
    helmet(d, 'hard', [0.006, 0, 0.255], [0.205, 0.19, 0.215], { half: 1.2, low: -0.62, high: 0.62, neck: 0.07 });
    // In a globe this large the head sits higher, or the rim would hide the mouth.
    if (d.open && level < 2) b.at(xf.translate(0, 0, 0.05), () => face(d));
    if (level < 3) neckRing(d, 0, 0.142, -0.005, 0.08);
    if (level > 0) return;
    paint(d, 'hard', 0.3);
    for (const s of [-1, 1]) softBox(b, 0, [0.09, 0.04, 0.05], [0.03, s * 0.2, 0.32], 0.01, 'lamp');
    paint(d, 'trim');
    b.at(xf.translate(-0.02, 0, 0.255), () => tube(b, Array.from({ length: 13 }, (_, i): Vec3Tuple => [0, 0.194 * Math.cos((i * Math.PI) / 12), 0.219 * Math.sin((i * Math.PI) / 12)]), 0.007, { segs: 5, tag: 'band' }));
    return;
  }
  if (d.wear === 'soft-suit') {
    helmet(d, 'cloth', [0.012, 0, 0.18], [0.16, 0.148, 0.19], { half: 1.1, low: -0.45, high: 0.55 });
    // A clear visor shows who is behind it.
    if (level < 2) {
      face(d);
      neckRing(d, -0.004, 0.118, -0.01, 0.04);
    }
    return;
  }
  face(d);
  // Cap with its peak, over the hair.
  paint(d, 'trim');
  body(b, level, [[0.213, -0.004, 0, 0.101, 0.082], [0.248, -0.005, 0, 0.097, 0.078]], { ends: [0.004, 0.076], segs: [16, 8, 6, 4][level]!, tag: 'cap' });
  if (level > 1) return;
  const peak = Array.from({ length: 7 }, (_, i): [number, number] => [0.075 + 0.075 * Math.sin((i * Math.PI) / 6), 0.066 * Math.cos((i * Math.PI) / 6)]);
  b.at(xf.mul(xf.translate(0, 0, 0.221), STOOD_UP), () => extrude(b, peak.reverse(), -0.003, 0.003, false, 'peak'));
  if (level > 0) return;
  paint(d, 'hard', 0.1);
  for (const s of [-1, 1]) softBox(b, 0, [0.056, 0.022, 0.066], [-0.002, s * 0.085, 0.168], 0.012, 'ear-pad');
  tube(b, [[0.01, 0.092, 0.15], [0.07, 0.084, 0.115], [0.108, 0.035, 0.1]], 0.0035, { segs: 5, tag: 'boom' });
}

function pack(d: Doing): void {
  const { b, level } = d;
  if (d.wear === 'clothes') return;
  const soft = d.wear === 'soft-suit';
  paint(d, 'hard', 0.25);
  const [size, x, z]: [Vec3Tuple, number, number] = soft ? [[0.1, 0.3, 0.34], -0.045, -0.03] : [[0.2, 0.44, 0.58], -0.115, 0];
  // What it is strapped on by reaches into the back of the slimmest, and stays clear of the arms. From afar the pack itself does.
  const front = x + size[0] / 2;
  const reach = 0.08;
  if (level === 3) return box(b, reach - x + size[0] / 2, size[1], size[2], [(reach + x - size[0] / 2) / 2, 0, z], 'pack');
  softBox(b, level, size, [x, 0, z], 0.03, 'pack');
  paint(d, 'hard', 0.1, 0.7);
  box(b, reach - front + 0.02, soft ? 0.2 : 0.24, 0.3, [(reach + front - 0.02) / 2, 0, -0.03], 'harness');
  if (soft) return;
  paint(d, 'hard', 0.25);
  if (level > 1) return;
  softBox(b, 2 * level, [0.17, 0.34, 0.12], [-0.12, 0, 0.33], 0.03, 'pack-top');
  paint(d, 'trim', 0.2);
  box(b, 0.008, 0.446, 0.05, [-0.215, 0, 0.2], 'band');
  if (level > 0) return;
  paint(d, 'hard', 0.3);
  for (const s of [-1, 1]) {
    softBox(b, 0, [0.05, 0.05, 0.07], [0.0, s * 0.19, 0.33], 0.01, 'lamp');
    b.at(xf.mul(xf.translate(-0.12, s * 0.225, -0.1), STOOD_UP), () => lathe(b, Profile.at(0, -0.15).to(0.03, -0.14).to(0.045, -0.11).to(0.045, 0.11).to(0.03, 0.14).to(0, 0.15), { segs: 10, tag: 'bottle' }));
  }
  rod(b, [-0.17, 0.12, 0.38], [-0.17, 0.12, 0.52], 0.004, 5, 'aerial');
}

const MAKERS: Record<string, (d: Doing) => void> = { hips, chest, head, pack, arm, fore, hand, thigh, shin, boot };

function personPart(args: Readonly<Record<string, unknown>>, ctx: PieceContext, b: MeshBuilder): void {
  const { part, build, wear, open } = args as { part: Part; build: keyof typeof BUILDS; wear: Wear; open: boolean };
  const g = BUILDS[build];
  // Limbs grow with the build by half: a stout person has stouter arms, not logs.
  const o = Object.fromEntries(Object.entries(OUTFITS[wear]).map(([k, r]) => [k, k === 'folds' ? r : r * (1 + (g - 1) / 2)])) as unknown as Outfit;
  const side = part.endsWith('L') ? 1 : part.endsWith('R') ? -1 : 0;
  MAKERS[side === 0 ? part : part.slice(0, -1)]!({ b, ctx, level: ctx.level, wear, o, g, side, open });
}

export const personPieces: readonly PieceDef[] = [
  {
    // `open`: the visor is up. Skin is seen where nothing covers it; `trim` is the cap in clothes, the band of a suit.
    id: 'person-part',
    faces: FACES,
    args: { part: { is: 'word', of: PARTS }, wear: { is: 'word', of: Object.keys(OUTFITS) }, build: { is: 'word', of: Object.keys(BUILDS), or: 'middle' }, open: { is: 'flag', or: false } },
    make: personPart,
  },
];
