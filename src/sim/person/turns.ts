/**
 * Angles as whole steps of 2 pi/65536. Sine, cosine and their inverse are made of + - * / and sqrt only: the engines' own Math.sin
 * and Math.atan2 differ in the last bits, and a look is worked out on both sides.
 */

/** Steps in a full turn. */
export const TURN = 65536;
/** Radians of one step. */
export const STEP_ANGLE = (2 * 3.141592653589793) / TURN;

/** The table has one entry in so many steps. */
const EVERY = 64;
const ENTRIES = TURN / EVERY;

/** Sine and cosine up to an eighth of a turn by their series, to the last bits of a double. */
function series(x: number): [sin: number, cos: number] {
  const y = x * x;
  let s = 1;
  let c = 1;
  for (let k = 9; k >= 1; k--) {
    s = 1 - (y * s) / (2 * k * (2 * k + 1));
    c = 1 - (y * c) / (2 * k * (2 * k - 1));
  }
  return [x * s, c];
}

const SIN = new Float64Array(ENTRIES);
const COS = new Float64Array(ENTRIES);
for (let i = 0; i < ENTRIES; i++) {
  // The nearest quarter turn, and what is left of the angle: at most an eighth either way.
  const quarter = Math.floor((i * EVERY + TURN / 8) / (TURN / 4));
  const [s, c] = series((i * EVERY - quarter * (TURN / 4)) * STEP_ANGLE);
  const q = quarter & 3;
  SIN[i] = q === 0 ? s : q === 1 ? c : q === 2 ? -s : -c;
  COS[i] = q === 0 ? c : q === 1 ? -s : q === 2 ? -c : s;
}

export interface SinCos {
  s: number;
  c: number;
}

/** Sine and cosine of a whole number of steps, any size and sign, into `out`. */
export function sinCos(steps: number, out: SinCos): SinCos {
  const h = steps & (TURN - 1);
  const i = (h + EVERY / 2) >> 6;
  const d = (h - i * EVERY) * STEP_ANGLE;
  const s = SIN[i & (ENTRIES - 1)]!;
  const c = COS[i & (ENTRIES - 1)]!;
  const half = 1 - (d * d) / 2;
  out.s = s * half + c * d;
  out.c = c * half - s * d;
  return out;
}

const near: SinCos = { s: 0, c: 1 };

/** The whole step, 0..65535, whose direction (cos, sin) is nearest to (x, y). (0, 0) gives 0. */
export function stepsOf(y: number, x: number): number {
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const l = Math.sqrt(x * x + y * y);
  if (!(l > 0)) return 0;
  // An arc tangent good to 0.005, then once more against the exact direction of the step it named.
  const t = Math.min(ax, ay) / Math.max(ax, ay);
  let a = t * (0.7853981633974483 + 0.273 * (1 - t));
  if (ay > ax) a = 1.5707963267948966 - a;
  if (x < 0) a = 3.141592653589793 - a;
  if (y < 0) a = -a;
  const h = Math.round(a / STEP_ANGLE);
  sinCos(h, near);
  const off = (near.c * y - near.s * x) / l;
  return (h + Math.round(off / STEP_ANGLE)) & (TURN - 1);
}

/** The shortest way from one running total of 16 bits to the next: -32768..32767. */
export function turned(from: number, to: number): number {
  return ((to - from + TURN / 2) & (TURN - 1)) - TURN / 2;
}
