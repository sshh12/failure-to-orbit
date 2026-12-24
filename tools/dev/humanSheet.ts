/**
 * A contact sheet of drawn people, made on the processor: gaits on the Earth and the Moon, stairs, a ladder, seats, afloat, in the water, lying
 * down and getting up. For a person to look at after a change to src/render/shared/human; no test can say whether a walk looks right.
 *
 *   npx tsx tools/dev/humanSheet.ts [picture.png]      (without a name: out/human-sheet.png)
 */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { v3, type Vec3 } from '../../src/core/math/vec3';
import { quat } from '../../src/core/math/quat';
import { BODY, HUMAN_SIZE, LADDER_AHEAD, PIECES, PIECE_SIZE, newHuman, poseHuman, type HumanInput, type Piece } from '../../src/render/shared/human';

const WIDTH = 2000;
const ROW = 236;
const SCALE = 100;
const DEG = Math.PI / 180;
type Colour = readonly [number, number, number];
interface View { x: number; y: number; yaw: number }

const rows = 12;
const height = rows * ROW + 40;
const picture = new Float32Array(WIDTH * height * 3).fill(0.93);
const depth = new Float32Array(WIDTH * height).fill(-1e9);
const light = v3.normalize(v3.new(-0.4, -0.6, 0.7));

/** Seen from the right side, looking to the left of the body; `yaw` walks round them. */
function onto(p: Vec3, v: View): Vec3 {
  const c = Math.cos(v.yaw), s = Math.sin(v.yaw);
  return { x: v.x + (p.x * c + p.y * s) * SCALE, y: v.y - p.z * SCALE, z: (p.x * s - p.y * c) * SCALE };
}

/** A round bar with two radii, lit from the front. */
function bar(a: Vec3, b: Vec3, ra: number, rb: number, colour: Colour, v: View): void {
  const p = onto(a, v), q = onto(b, v);
  const dx = q.x - p.x, dy = q.y - p.y, long = dx * dx + dy * dy || 1e-6, r = Math.max(ra, rb) * SCALE;
  for (let y = Math.max(0, Math.floor(Math.min(p.y, q.y) - r)); y <= Math.min(height - 1, Math.max(p.y, q.y) + r); y++) {
    for (let x = Math.max(0, Math.floor(Math.min(p.x, q.x) - r)); x <= Math.min(WIDTH - 1, Math.max(p.x, q.x) + r); x++) {
      const t = Math.min(1, Math.max(0, ((x - p.x) * dx + (y - p.y) * dy) / long));
      const here = (ra + (rb - ra) * t) * SCALE, ex = x - p.x - dx * t, ey = y - p.y - dy * t, off = ex * ex + ey * ey;
      if (off > here * here) continue;
      const up = Math.sqrt(here * here - off), z = p.z + (q.z - p.z) * t + up, k = y * WIDTH + x;
      if (z <= depth[k]!) continue;
      depth[k] = z;
      const lit = 0.38 + 0.62 * Math.max(0, (ex * light.x - up * light.y - ey * light.z) / here);
      for (let c = 0; c < 3; c++) picture[3 * k + c] = colour[c]! * lit;
    }
  }
}

/** Every piece in its own axes: from, to, the two radii. */
const SHAPES: Record<Piece, readonly (readonly [Vec3, Vec3, number, number])[]> = (() => {
  const p = v3.new;
  const both = <T>(make: () => T): [T, T] => [make(), make()];
  const [armL, armR] = both(() => [[p(), p(0, 0, -BODY.upper), 0.056, 0.044]] as const);
  const [foreL, foreR] = both(() => [[p(), p(0, 0, -BODY.fore), 0.043, 0.033]] as const);
  // A thumb ahead shows whether a hand is turned the wrong way round.
  const [handL, handR] = both(() => [[p(0, 0, -0.02), p(0, 0, -0.1), 0.034, 0.026], [p(0.01, 0, -0.04), p(0.05, 0, -0.08), 0.014, 0.011]] as const);
  const [thighL, thighR] = both(() => [[p(), p(0, 0, -BODY.thigh), 0.086, 0.06]] as const);
  const [shinL, shinR] = both(() => [[p(), p(0, 0, -BODY.shin), 0.059, 0.042], [p(0.02, 0, -0.1), p(0.01, 0, -0.3), 0.03, 0.02]] as const);
  const [bootL, bootR] = both(() => [[p(-BODY.heel + 0.03, 0, -BODY.ankle + 0.045), p(BODY.toe - 0.03, 0, -BODY.ankle + 0.036), 0.045, 0.036], [p(), p(0, 0, -0.05), 0.045, 0.045]] as const);
  return {
    hips: [[p(0, BODY.hipY, 0), p(0, -BODY.hipY, 0), 0.1, 0.1], [p(), p(0, 0, 0.14), 0.115, 0.11]],
    chest: [[p(0, 0, -0.16), p(0, 0, 0.05), 0.112, 0.13], [p(0, 0, 0.05), p(0, 0, 0.16), 0.13, 0.085], [p(BODY.shoulderX, BODY.shoulderY, BODY.shoulderZ), p(BODY.shoulderX, -BODY.shoulderY, BODY.shoulderZ), 0.062, 0.062]],
    head: [[p(0, 0, -0.02), p(0, 0, 0.1), 0.05, 0.055], [p(0.02, 0, BODY.head - 0.02), p(0.02, 0, BODY.head + 0.06), 0.09, 0.098], [p(0.1, 0, BODY.head), p(0.13, 0, BODY.head - 0.02), 0.02, 0.015]],
    pack: [[p(-0.12, 0.1, -0.2), p(-0.12, 0.1, 0.2), 0.11, 0.11], [p(-0.12, -0.1, -0.2), p(-0.12, -0.1, 0.2), 0.11, 0.11]],
    armL, armR, foreL, foreR, handL, handR, thighL, thighR, shinL, shinR, bootL, bootR,
  };
})();

function figure(out: Float32Array, v: View, suited: boolean): void {
  const wide = suited ? 1.45 : 1;
  PIECES.forEach((piece, n) => {
    if (piece === 'pack' && !suited) return;
    const k = n * PIECE_SIZE;
    const at = v3.new(out[k], out[k + 1], out[k + 2]);
    const q = { x: out[k + 3]!, y: out[k + 4]!, z: out[k + 5]!, w: out[k + 6]! };
    const far = piece.endsWith('L') ? 0.72 : 1;
    const base: Colour = suited ? (piece === 'head' ? [0.85, 0.7, 0.35] : [0.95, 0.95, 0.93]) : piece === 'head' || piece.startsWith('hand') ? [0.85, 0.66, 0.54] : piece.startsWith('boot') ? [0.2, 0.18, 0.17] : [0.35, 0.42, 0.55];
    for (const [a, b, ra, rb] of SHAPES[piece]) bar(v3.add(at, quat.rotate(q, a)), v3.add(at, quat.rotate(q, b)), ra * wide, rb * wide, [base[0] * far, base[1] * far, base[2] * far], v);
  });
}
const line = (a: Vec3, b: Vec3, v: View, colour: Colour = [0.6, 0.6, 0.6], r = 0.011): void => bar(a, b, r, r, colour, v);

const calm = (over: Partial<HumanInput> = {}): HumanInput => ({
  mode: 'stand', suited: false, v: v3.zero(), moved: v3.zero(), turned: 0, g: 9.81, down: v3.new(0, 0, -1), look: { yaw: 0, pitch: 0 },
  hold: null, path: null, seat: null, reach: null, floor: [0, 0], seed: 3, t: 0, dt: 1 / 60, ...over,
});

/** Lives through `seconds` at sixty pictures a second and shows the ones asked for. */
function live(seconds: number, at: (t: number) => Partial<HumanInput>, show: (t: number, n: number, out: Float32Array, i: HumanInput) => void): void {
  const m = newHuman();
  const out = new Float32Array(HUMAN_SIZE);
  for (let n = 0; n <= seconds * 60; n++) {
    const t = n / 60;
    const i = calm({ t, ...at(t) });
    if (!i.moved.x && !i.moved.y) i.moved = v3.scale(v3.new(i.v.x, i.v.y, 0), i.dt);
    poseHuman(i, m, out);
    show(t, n, out, i);
  }
}

let base = ROW - 12;
const floorLine = (): void => line(v3.new(-0.7, 0, -0.012), v3.new(19, 0, -0.012), { x: 70, y: base, yaw: 0 });
const next = (): void => { base += ROW; };

/** Nine moments of two steps, then two of them from the front and from behind. */
function gaitRow(speed: number, aside: number, g: number, suited: boolean): void {
  floorLine();
  const v = v3.new(speed, aside, 0);
  live(6, () => ({ v, g, suited }), (_t, n, out) => {
    const k = n - 240;
    if (k < 0) return;
    if (k % 7 === 0 && k / 7 < 9) figure(out, { x: 100 + (k / 7) * 158, y: base, yaw: 0 }, suited);
    if (k === 14) figure(out, { x: 1530, y: base, yaw: 70 * DEG }, suited);
    if (k === 35) figure(out, { x: 1690, y: base, yaw: -70 * DEG }, suited);
    if (k === 50) figure(out, { x: 1860, y: base, yaw: 35 * DEG }, suited);
  });
  next();
}

gaitRow(1.4, 0, 9.81, false);
gaitRow(3.3, 0, 9.81, false);
gaitRow(1.2, 0, 1.62, true);
gaitRow(3.3, 0, 1.62, false);
gaitRow(0, 1.4, 9.81, false);
gaitRow(-1.1, 0, 9.81, false);

// Setting off, stopping, a turn on the spot.
floorLine();
live(4.2, (t) => ({ v: v3.new(t < 0.5 ? 0 : t < 1.6 ? Math.min(1.5, (t - 0.5) * 7) : Math.max(0, 1.5 - (t - 1.6) * 7), 0, 0), turned: t > 2.8 && t < 3.6 ? 2.4 / 60 : 0 }), (t, n, out) => {
  const k = (n - 28) / 14;
  if (Number.isInteger(k) && k >= 0 && k < 15) figure(out, { x: 80 + k * 128, y: base, yaw: t > 2.7 ? 40 * DEG : 0 }, false);
});
next();

// A run, a jump, the landing; then thrown to the floor and up again.
floorLine();
live(5.2, (t) => {
  if (t < 1) return { v: v3.new(3.3, 0, 0) };
  if (t < 1.55) return { mode: 'air', floor: null, v: v3.new(3.3, 0, 2.7 - 9.81 * (t - 1)) };
  if (t < 2.4) return { v: v3.new(1.2, 0, 0) };
  if (t < 3.6) return { mode: 'down', v: v3.zero() };
  if (t < 4.8) return { mode: 'path', path: { u: (t - 3.6) / 1.2 } };
  return {};
}, (t, n, out) => {
  const air = t >= 1 && t < 1.55 ? 2.7 * (t - 1) - 4.9 * (t - 1) ** 2 : 0;
  const k = [58, 66, 78, 90, 94, 99, 140, 150, 160, 215, 235, 250, 262, 276, 300].indexOf(n);
  if (k >= 0) figure(out, { x: 90 + k * 128, y: base - air * SCALE, yaw: 0 }, false);
});
next();

// Stairs of 0.19 by 0.25 m, a rolling deck, a hand on a rail, a hand to a button, a look aside.
{
  const v = { x: 80, y: base, yaw: 0 };
  const start = 0.4, rise = 0.19, run = 0.25;
  const stair = (x: number): number => Math.max(0, Math.min(5, Math.floor((x - start) / run) + 1)) * rise;
  for (let k = 0; k < 5; k++) { line(v3.new(start + k * run, 0, k * rise), v3.new(start + k * run, 0, (k + 1) * rise), v); line(v3.new(start + k * run, 0, (k + 1) * rise), v3.new(start + (k + 1) * run, 0, (k + 1) * rise), v); }
  line(v3.new(-0.7, 0, 0), v3.new(start, 0, 0), v);
  line(v3.new(start + 5 * run, 0, 5 * rise), v3.new(3.4, 0, 5 * rise), v);
  const m = newHuman(), out = new Float32Array(HUMAN_SIZE);
  let x = -2, z = 0;
  for (let n = 0; n < 380; n++) {
    x += 1 / 60;
    const now = stair(x), up = now - z;
    z = now;
    poseHuman(calm({ t: n / 60, v: v3.new(1, 0, 0), moved: v3.new(1 / 60, 0, up), floor: [stair(x + m.probe[0]!) - z, stair(x + m.probe[2]!) - z] }), m, out);
    if (n % 34 === 0 && x > -0.5 && x < 3) figure(out, { x: 80 + x * SCALE, y: base - z * SCALE, yaw: 0 }, false);
  }
  live(1, () => ({ down: v3.normalize(v3.new(-0.2, 0, -1)) }), (_t, n, o) => { if (n === 60) figure(o, { x: 560, y: base, yaw: 0 }, false); });
  live(1, () => ({ down: v3.normalize(v3.new(0, 0.2, -1)) }), (_t, n, o) => { if (n === 60) figure(o, { x: 700, y: base, yaw: 90 * DEG }, false); });
  const rail = { at: v3.new(0, 0.38, 1.0), along: v3.new(1, 0, 0) };
  for (const [k, s] of [0.1, 0.35, 0.5].entries()) live(1, () => ({ hold: { rung: 0.35, s, rail } }), (_t, n, o) => { if (n === 60) { const w = { x: 860 + k * 130, y: base, yaw: 200 * DEG }; figure(o, w, false); line(v3.new(-0.5, 0.38, 1), v3.new(0.5, 0.38, 1), w, [0.75, 0.7, 0.2]); } });
  live(1, () => ({ reach: v3.new(0.5, -0.2, 1.3) }), (_t, n, o) => { if (n === 60) figure(o, { x: 1290, y: base, yaw: 0 }, false); });
  live(1, () => ({ look: { yaw: 1.2, pitch: 0.2 } }), (_t, n, o) => { if (n === 60) figure(o, { x: 1420, y: base, yaw: 40 * DEG }, false); });
  live(1, () => ({ look: { yaw: 0, pitch: -1 } }), (_t, n, o) => { if (n === 60) figure(o, { x: 1550, y: base, yaw: 0 }, false); });
  live(3, () => ({}), (_t, n, o) => { if (n === 180) figure(o, { x: 1690, y: base, yaw: 60 * DEG }, false); });
  live(3, () => ({ suited: true, g: 1.62 }), (_t, n, o) => { if (n === 180) figure(o, { x: 1850, y: base, yaw: 60 * DEG }, true); });
  next();
}

// A ladder, from the side and from behind.
for (let k = 0; k < 13; k++) {
  const s = 1.2 + k * 0.1, v = { x: 80 + k * 145, y: base - 20, yaw: k < 9 ? 0 : 65 * DEG };
  live(0.5, (t) => ({ mode: 'ladder', floor: null, hold: { rung: 0.3, s: s - 0.45 + 0.9 * t, rail: null } }), (_t, n, out) => { if (n === 30) figure(out, v, k === 12); });
  for (const side of [-0.24, 0.24]) line(v3.new(LADDER_AHEAD, side, -0.2), v3.new(LADDER_AHEAD, side, 2.1), v, [0.75, 0.7, 0.2], 0.018);
  for (let r = 0; r < 14; r++) { const z = r * 0.3 - s; if (z > -0.2 && z < 2.1) line(v3.new(LADDER_AHEAD, -0.24, z), v3.new(LADDER_AHEAD, 0.24, z), v, [0.75, 0.7, 0.2], 0.013); }
}
next();

// The driver of a car, a helm to stand at, a couch, a bunk, hands in the lap; then into the seat of a car.
{
  const grips = (x: number, y: number, z: number): [Vec3, Vec3] => [v3.new(x, y, z), v3.new(x, -y, z)];
  const seats: [HumanInput['seat'], number, number][] = [
    [{ pose: 'sit', back: 0.3, hands: grips(0.42, 0.16, 0.38), feet: grips(0.78, 0.12, -0.2) }, 60, 0],
    [{ pose: 'stand', back: 0, hands: grips(0.38, 0.28, 0.12), feet: null }, 100, 0],
    [{ pose: 'sit', back: 1.45, hands: null, feet: null }, 40, 0],
    [{ pose: 'lie', back: 1.5, hands: null, feet: null }, 30, 0],
    [{ pose: 'sit', back: 0.1, hands: null, feet: null }, 60, 35 * DEG],
    [{ pose: 'sit', back: 0.5, hands: grips(0.2, 0.32, 0.12), feet: grips(0.75, 0.12, -0.1) }, 60, 0],
  ];
  seats.forEach(([seat, up, yaw], k) => live(1, () => ({ mode: 'station', floor: null, seat }), (_t, n, out) => {
    if (n !== 60) return;
    const v = { x: 110 + k * 175 + (k > 2 ? 60 : 0), y: base - up, yaw };
    figure(out, v, k === 5);
    for (const p of [...(seat!.hands ?? []), ...(seat!.feet ?? [])]) line(p, v3.add(p, v3.new(0.001, 0, 0)), v, [0.9, 0.2, 0.1], 0.025);
  }));
  const seat = seats[0]![0];
  live(2.4, (t) => (t < 0.3 ? {} : t < 1.9 ? { mode: 'path', seat, path: { u: (t - 0.3) / 1.6 }, v: v3.new(0.5, 0, 0) } : { mode: 'station', seat, floor: null }), (t, n, out) => {
    const k = [30, 60, 76, 88, 98, 120].indexOf(n);
    const u = Math.min(1, Math.max(0, (t - 0.3) / 1.6));
    if (k >= 0) figure(out, { x: 1250 + k * 130, y: base - 60 * u * u * u, yaw: 0 }, false);
  });
  next();
}

// Afloat, along a rail, with a pack; in the water, slow and with way on; lying where they fell.
for (const [k, seed] of [3, 8, 21].entries()) live(2, () => ({ mode: 'float', floor: null, g: 0, seed }), (_t, n, out) => { if (n === 120) figure(out, { x: 90 + k * 135, y: base - 95, yaw: k * 35 * DEG }, k === 2); });
for (const [k, s] of [0.2, 0.55].entries()) live(1, () => ({ mode: 'ladder', floor: null, g: 0, hold: { rung: 0.35, s, rail: { at: v3.new(0.42, 0, 0.35), along: v3.new(0, 0, 1) } } }), (_t, n, out) => { if (n === 60) { const v = { x: 520 + k * 150, y: base - 95, yaw: 0 }; figure(out, v, false); line(v3.new(0.42, 0, -0.5), v3.new(0.42, 0, 1), v, [0.75, 0.7, 0.2]); } });
for (const [k, speed] of [0, 0, 1, 1, 1].entries()) live(4, () => ({ mode: 'swim', floor: null, v: v3.new(speed, 0, 0) }), (_t, n, out) => { if (n === 130 + k * 17) { const v = { x: 830 + k * 185, y: base, yaw: 0 }; figure(out, v, false); line(v3.new(-0.7, 0, 1.62), v3.new(0.7, 0, 1.62), v, [0.3, 0.5, 0.8]); } });
for (const [k, way] of [1, -1].entries()) live(1, (t) => (t < 0.1 ? {} : { mode: 'down', down: v3.normalize(v3.new(way, 0, -0.5)) }), (_t, n, out) => { if (n === 60) figure(out, { x: 1700 + k * 130, y: base - (k ? 0 : 60), yaw: 0 }, false); });

const png = new PNG({ width: WIDTH, height });
for (let k = 0; k < WIDTH * height; k++) {
  for (let c = 0; c < 3; c++) png.data[4 * k + c] = Math.round(255 * Math.pow(Math.min(1, picture[3 * k + c]!), 1 / 1.4));
  png.data[4 * k + 3] = 255;
}
const file = path.resolve(process.argv[2] ?? 'out/human-sheet.png');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, PNG.sync.write(png));

// What one pose costs, for a crowd on a slow machine.
{
  const m = newHuman(), out = new Float32Array(HUMAN_SIZE), i = calm({ v: v3.new(1.4, 0, 0), moved: v3.new(1.4 / 60, 0, 0) });
  for (let n = 0; n < 20_000; n++) poseHuman(i, m, out);
  const from = performance.now();
  for (let n = 0; n < 100_000; n++) poseHuman(i, m, out);
  console.log(`${file}\n${((performance.now() - from) / 100).toFixed(2)} us a pose`);
}
