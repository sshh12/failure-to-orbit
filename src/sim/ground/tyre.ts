/**
 * THE TREAD OF A WHEEL. One bristle, bent along and across the wheel, carries every force between tyre and ground: at rest it is a
 * spring, so a parked vehicle stands and does not creep; rolling, it settles at the force of the slip curve, after the way the tyre
 * needs for it; sliding, it slides at that curve's end. There is no speed at which one law hands over to another.
 *
 * Slip is the speed of the tread over the ground, over the speed of the tread round the wheel. NOTHING MAY BE ADDED to that divisor to
 * keep it from zero: a wheel that stands would seem to roll, its bristle would relax, and the vehicle would creep downhill.
 *
 * Hard ground: force rises with slip to friction times load, and falls to what a sliding tyre keeps. Ground that gives way: the soil
 * under the tread shears (Bekker, Janosi and Hanamoto), and the wheel sinks and pushes a wave of it ahead.
 *
 * Bend, spin and brake are solved together for the END of the sub-step. No allocation; all in the axes of the contact.
 */
import type { SurfaceDef, TyreDef } from '@/core/contracts/defs';
import { clamp } from '@/core/math/scalar';

/** A surface as the tread meets it. */
export interface Ground {
  dry: number;
  wet: number;
  slide: number;
  roll: number;
  soft: { c: number; tanPhi: number; k: number; kEq: number } | null;
}

export const groundOf = (s: SurfaceDef): Ground => ({
  dry: s.friction,
  wet: s.frictionWet,
  slide: s.slide,
  roll: s.rollingResistance,
  soft: s.soft ? { c: s.soft.c, tanPhi: Math.tan(s.soft.phi), k: s.soft.k, kEq: s.soft.kEq } : null,
});

/** Per wheel, by its index: compression of the strut m and its rate, spin rad/s, bend of the tread along and across m (`WheelsModuleState`). */
export interface WheelRows {
  travel: Row;
  travelRate: Row;
  spin: Row;
  ux: Row;
  uy: Row;
}
type Row = number[] | Float64Array;

/** What grip a tyre has under a load, on a ground. */
export interface Grip {
  /** Greatest force, N, and force over slip while slip is small. */
  most: number;
  rise: number;
  /** Slip that is held for the greatest use when driving and when braking. */
  drive: number;
  brake: number;
  /** Hard ground: slip of the greatest force. */
  peak: number;
  /** Ground that gives way: length of the contact in shear lengths of the soil; 0 = hard. */
  shear: number;
  /** What a sliding tyre keeps. */
  slide: number;
  /** Depth of the rut without slip, m. */
  rut: number;
}
export const newGrip = (): Grip => ({ most: 0, rise: 0, drive: 0, brake: 0, peak: 0, shear: 0, slide: 1, rut: 0 });

/** A locked wheel slips without bound; past this the curves are flat. */
const SLIP_CAP = 20;
/** A tyre loaded over its measure loses grip and stiffness, never all of it: without these floors friction turns negative at a hard landing. */
const GRIP_FADE = 0.08;
const GRIP_FLOOR = 0.6;
const RISE_FADE = 0.12;
const RISE_FLOOR = 0.5;
/** Slip of the greatest force of a brush, over force by stiffness. */
const PEAK = 2.6;
/** Sliding slower than this, m/s, a tyre keeps most of its grip. */
const SLIDE_SPEED = 0.5;
/** Past this slip more soil is dug out than pull is won. A locked wheel stops a vehicle soonest there: it builds its own wedge. */
const DIG_SLIP = 0.6;
/** What a rut gains in depth with slip. */
const DIG = 1.5;
/** Friction may pass the curve by this while the bristle finds its bend. */
const OVER = 1.05;
/** Share of critical damping of the bristle, doubled. */
const BRISTLE_DAMPING = 0.7;
/** A standing bristle holds without giving up to HOLD of its strength and gives fully HOLD_BAND above. */
const HOLD = 0.7;
const HOLD_BAND = 0.25;
/** Slip limits ease in over this speed, m/s, so that a vehicle can start and stop. */
const LIMIT_EASE = 0.5;
/** Share of the slip limit that a wheel in a skid sideways keeps along its way. */
const LIMIT_FLOOR = 0.3;
/** Speed over which the soil ahead of a wheel comes to its full push, m/s. */
const WAVE_SPEED = 0.05;

/** `squash`: how far the tyre is pressed in, m. */
export function gripOf(tyre: TyreDef, ground: Ground, wet: boolean, load: number, squash: number, out: Grip): Grip {
  const soft = ground.soft;
  if (soft) {
    const rut = sunk(tyre, load / (tyre.width * soft.kEq), squash);
    const length = chord(tyre, squash + rut);
    out.most = length * tyre.width * soft.c + load * soft.tanPhi;
    out.shear = length / soft.k;
    out.rise = (out.most * out.shear) / 2;
    out.drive = DIG_SLIP;
    out.brake = Infinity;
    out.peak = Infinity;
    out.slide = 1;
    out.rut = rut;
    return out;
  }
  const over = load / tyre.load - 1;
  out.most = tyre.grip * (wet ? ground.wet : ground.dry) * Math.max(GRIP_FLOOR, 1 - GRIP_FADE * over) * load;
  out.rise = tyre.slipStiffness * load * Math.max(RISE_FLOOR, 1 - RISE_FADE * over);
  out.peak = (PEAK * out.most) / out.rise;
  out.drive = out.brake = Math.min(0.9, out.peak);
  out.shear = 0;
  out.slide = ground.slide;
  out.rut = 0;
  return out;
}

/** Length of the contact of a tyre that stands `depth` deep, m. */
function chord(tyre: TyreDef, depth: number): number {
  const d = clamp(depth, 0.02 * tyre.radius, tyre.radius);
  return 2 * Math.sqrt((2 * tyre.radius - d) * d);
}

/**
 * How deep a tyre sinks until the soil carries it, m. `bed` is what that takes, depth times length of the contact, m^2; the contact
 * gets longer on the way down. No deeper than the axle, where the vehicle lies on its belly. So the soil ahead of a wheel, however hard
 * it lands, never pushes with more than about its load.
 */
function sunk(tyre: TyreDef, bed: number, squash: number): number {
  const { radius } = tyre;
  if (bed >= 2 * radius * radius) return radius;
  let z = Math.min(radius, bed / chord(tyre, squash));
  for (let i = 0; i < 3; i++) {
    const length = chord(tyre, squash + z);
    z -= (z * length - bed) / (length + (4 * z * Math.max(0, radius - squash - z)) / length);
  }
  return z;
}

/** Force of a tread that slips steadily, N. `speed`: of the tread over the ground, m/s. */
export function slipForce(g: Grip, slip: number, speed: number): number {
  if (g.shear > 0) {
    const x = slip * g.shear;
    return x < 1e-6 ? g.rise * slip : g.most * (1 + Math.expm1(-x) / x);
  }
  if (slip < g.peak) {
    const x = slip / g.peak;
    return (g.rise * slip) / (1 + (x + PEAK - 2) * x);
  }
  const x = Math.min(1, (slip - g.peak) / (1 - Math.min(g.peak, 0.9)));
  return g.most * (1 - ((1 - g.slide) * x * x * (3 - 2 * x) * speed) / (speed + SLIDE_SPEED));
}

export interface TreadAsk {
  /** Force of the ground square to it, N, and how far the tyre is pressed in, m. */
  load: number;
  squash: number;
  /** Speed of the wheel over the ground along its heading and to starboard, m/s. */
  ahead: number;
  side: number;
  /** Torque of the motor (its sign is the way it turns), and the most the brake can hold, N m. */
  drive: number;
  brake: number;
  /** Ease motor and brake so that the tread keeps its best slip. */
  limit: boolean;
  /** The vessel's mass by the number of its wheels, kg: the damping of a bristle that carried the whole vessel would shake it. */
  mass: number;
}

export interface TreadPull {
  /** Force on the vessel at the contact, along the heading and to starboard, N; `ahead` with the soil's push against it. */
  ahead: number;
  side: number;
  /** Slip, speed of the tread over the ground m/s, and depth of the rut m: for sound, dust and tracks. */
  slip: number;
  slide: number;
  rut: number;
}
export const newPull = (): TreadPull => ({ ahead: 0, side: 0, slip: 0, slide: 0, rut: 0 });

const grip = newGrip();

/** One sub-step of the tread and the spin of wheel `i`, on the ground. */
export function rollTread(tyre: TyreDef, ground: Ground, wet: boolean, s: WheelRows, i: number, ask: TreadAsk, h: number, out: TreadPull): TreadPull {
  const g = gripOf(tyre, ground, wet, ask.load, ask.squash, grip);
  const arm = Math.max(0.5 * tyre.radius, tyre.radius - ask.squash / 3);
  const w = s.spin[i]!;
  const ux = s.ux[i]!;
  const uy = s.uy[i]!;

  const round = Math.abs(w * arm);
  const along = ask.ahead - w * arm;
  const speed = Math.sqrt(along * along + ask.side * ask.side);
  const slip = speed === 0 ? 0 : Math.min(SLIP_CAP, speed / round);
  const force = slipForce(g, slip, speed);

  const stiff = (tyre.slipStiffness * tyre.load) / tyre.relaxation;
  // Sliding, the ground itself damps: a damper of full strength would push a tyre ahead when its bend springs back.
  const damp = Math.min(BRISTLE_DAMPING * Math.sqrt(stiff * ask.mass), speed > 0 ? force / speed : Infinity);
  // How fast the bristle gives: by the way the wheel rolls; standing, only when it is bent nearly as far as it can be.
  const strain = force > 0 ? (stiff * Math.sqrt(ux * ux + uy * uy)) / force : 0;
  const turning = round > 0 ? round / (round + speed) : 0;
  const give = turning + (1 - turning) * clamp((strain - HOLD) / HOLD_BAND, 0, 1);
  const rate = slip > 1e-6 ? (stiff * speed) / force : (stiff * round) / g.rise;
  const lag = 1 + h * rate * give;

  // The wheel's spin at the end of the sub-step, with the bristle's answer to it: `still` is the tread's force if the wheel stood then.
  const hard = stiff + damp / h;
  const still = (damp * ux) / h - (hard * (ux + h * ask.ahead)) / lag;
  const held = tyre.inertia / h + (hard * h * arm * arm) / lag;
  const rolling = ground.roll * ask.load * arm;
  let w1 = turned(ask, g, (tyre.inertia * w) / h - arm * still, held, rolling, arm);

  let bx = (ux + h * (ask.ahead - w1 * arm)) / lag;
  let by = (uy + h * ask.side) / lag;
  let fx = (damp * ux) / h - hard * bx;
  let fy = (damp * uy) / h - hard * by;
  const most = OVER * g.most;
  const f = Math.sqrt(fx * fx + fy * fy);
  if (f > most) {
    fx *= most / f;
    fy *= most / f;
    const bend = (stiff * Math.sqrt(bx * bx + by * by)) / most;
    if (bend > 1) {
      bx /= bend;
      by /= bend;
    }
    w1 = turned(ask, g, (tyre.inertia * w) / h - arm * fx, tyre.inertia / h, rolling, arm);
  }
  s.ux[i] = bx;
  s.uy[i] = by;
  s.spin[i] = w1;

  out.rut = Math.min(tyre.radius, g.rut * (1 + DIG * Math.min(1, slip)));
  out.ahead = fx;
  if (ground.soft) {
    const wave = 0.5 * tyre.width * ground.soft.kEq * out.rut * out.rut;
    // Under a hard landing the full push could throw a slow wheel back within the sub-step: it takes half of the wheel's speed at most.
    out.ahead -= wave * Math.tanh(ask.ahead / Math.max(WAVE_SPEED, (2 * h * wave) / ask.mass));
  }
  out.side = fy;
  out.slip = slip;
  out.slide = speed;
  return out;
}

/** The same for a wheel in the air. */
export function spinFree(tyre: TyreDef, s: WheelRows, i: number, drive: number, brake: number, h: number): void {
  s.ux[i] = 0;
  s.uy[i] = 0;
  s.spin[i] = braked((tyre.inertia * s.spin[i]!) / h + drive, brake) / (tyre.inertia / h);
}

/** What a brake leaves of a torque: it holds a wheel, it never turns one back. */
const braked = (torque: number, brake: number): number => (Math.abs(torque) <= brake ? 0 : torque - Math.sign(torque) * brake);

/**
 * Spin at the end of the sub-step. `carried`: the torque without motor and brake that would bring a standing wheel to it; `held`: torque
 * over spin. Rolling resistance holds as a brake does, so a vehicle left on nearly level ground stands.
 */
function turned(ask: TreadAsk, g: Grip, carried: number, held: number, rolling: number, arm: number): number {
  const w = braked(carried + ask.drive, ask.brake + rolling) / held;
  if (!ask.limit) return w;
  // Along the way it goes. The limits ease what is asked for, down to nothing; they turn no wheel by themselves.
  const way = ask.ahead < 0 ? -1 : 1;
  const v = Math.abs(ask.ahead);
  const drift = ask.side / (v + LIMIT_EASE);
  const drive = ask.drive * way;
  if (ask.brake > 0 || drive < 0) {
    const least = v > LIMIT_EASE ? (v - LIMIT_EASE) / (1 + spare(g.brake, drift)) / arm : (v - LIMIT_EASE) / arm;
    if (w * way < least) return way * Math.min(least, (way * braked(carried + (drive < 0 ? 0 : ask.drive), rolling)) / held);
  }
  if (drive > 0) {
    const greatest = (v + LIMIT_EASE) / (1 - spare(g.drive, drift)) / arm;
    if (w * way > greatest) return way * Math.max(greatest, (way * braked(carried, ask.brake + rolling)) / held);
  }
  return w;
}

/** What slip sideways leaves of the best slip for driving and braking. */
function spare(best: number, drift: number): number {
  if (best === Infinity) return best;
  const share = drift / best;
  return best * Math.sqrt(Math.max(LIMIT_FLOOR * LIMIT_FLOOR, 1 - share * share));
}
