/**
 * WHAT KEEPS AN AIRCRAFT IN THE AIR, whoever asks: a bank, a path and a speed become elevator, ailerons, rudder and power. The law asks
 * the model of the air what each control would do now and turns that round, so one law flies whatever has wings, at any speed and in
 * any air. It takes no more than the wing gives: never past the angle at which the flow lets go, no more bank than can be held
 * level, no steeper than the engine pulls, and down when too slow.
 */
import type { AssistView } from '@/core/contracts/control';
import { clamp } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';

export type AirView = NonNullable<AssistView['air']>;

/** What is asked of it. */
export interface Wish {
  /** rad, right wing down above 0. */
  bank: number;
  /** Angle of the way flown over the horizon, rad. */
  path: number;
  /** m/s through the air; null = the lever is somebody else's. */
  speed: number | null;
  /** -1..1: how much nose to the right of the wind is wanted. */
  slip: number;
}

/** What the law remembers from one look to the next (`AssistLaw.memory`). */
export const WINGS_MEMORY = ['load', 'rolling', 'busy', 'sag'] as const;
export type WingsMemory = Record<(typeof WINGS_MEMORY)[number], number>;

/** What the controls get, -1..1; `lever` 0..1, null when no speed was asked; `brake` 0..1: into the wind. `lift`: flaps that move at once, down above 0. */
export interface Answer {
  pitch: number;
  roll: number;
  yaw: number;
  lift: number;
  lever: number | null;
  brake: number;
  /** The path that can be flown now, rad: `Wish.path` as far as the craft can. */
  path: number;
}

/** The air carries this share of the weight before the controls are of use. */
const CARRIED = 0.12;
/** By axis, pitch, roll, yaw: what of a full control the quickest answer may take, rad/s^2 over (rad/s)^2; the quickest there is, rad/s. */
const SHARE = [0.15, 0.5, 0.15] as const;
const QUICKEST = [5, 5, 3] as const;
const SLOWEST = 0.4;
const AXES = ['pitch', 'roll', 'yaw'] as const;
/** The throw at which a control is tried. */
const TRIED = 0.3;
/** Least angle of attack, rad. */
const LEAST_ANGLE = -0.12;
/** Of the lift there is at most, what a level turn may use. */
const TURN_LIFT = 0.85;
/** A path wrong by this much, rad, has the quick flaps at their end: they mend it before the nose has come round. */
const LIFTS_AT_ONCE = 0.04;
/** Load may change by so much a second, g. */
const LOAD_RATE = 4;
/** Speeds over that of the stall: slower than the first is asked for by nobody, and under the second she goes down whatever is asked. */
export const SLOWEST_FLOWN = 1.2;
const SINKS = 1.15;
/** Greatest rate about the wind, rad/s. */
const ROLL_MOST = 3;
/** What of the roll a turn brings by itself is taken back, rad/s. */
const MOST_BANKED = 0.5;
/** Greatest slip a foot on the rudder asks for, rad. */
const MOST_SLIP = 0.12;
/** Of the greatest angle, what is let go of when ailerons or rudder are at their end; and how much a look counts in that. */
const EASED = 0.35;
const BUSY_FILTER = 0.3;
/** What the path is off by is made up for so fast, 1/s, and so far, rad. */
const SAG_RATE = 0.12;
const SAG_MOST = 0.06;

const smooth = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
/** A rate that brings `x` to nothing without asking for more than the acceleration `a` can stop. */
const limited = (x: number, a: number): number => {
  const most = Math.sqrt(0.35 * a * Math.abs(x) + 1e-9);
  return clamp(x, -most, most);
};

/** Rows of the inverse of the 3 x 3 with columns `a`, `b`, `c`; null when they lie in a plane. */
function inverse(a: readonly number[], b: readonly number[], c: readonly number[]): number[][] | null {
  const cross = (u: readonly number[], v: readonly number[]): number[] => [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
  const bc = cross(b, c);
  const det = a[0]! * bc[0]! + a[1]! * bc[1]! + a[2]! * bc[2]!;
  const size = Math.hypot(...a) * Math.hypot(...b) * Math.hypot(...c);
  if (!(Math.abs(det) > 1e-6 * size)) return null;
  return [bc, cross(c, a), cross(a, b)].map((r) => r.map((x) => x / det));
}

export const carried = (air: AirView): boolean => air.q * air.refArea > CARRIED * air.weight;

/** The quick flaps at rest: what the wing does without them is what she is flown by, and they come on top. */
const AT_REST = { dlc: 0 };
const o = new Float64Array(6);
const p = new Float64Array(6);

/** What the wings carry now, m/s^2. */
export function loadNow(view: AssistView, air: AirView): number {
  air.trial({}, air.alpha, air.beta, o);
  return o[2]! / view.mass;
}

/** Speed at which the wing as it stands carries the weight and no more, m/s. */
export function stallSpeed(view: AssistView, air: AirView): number {
  const speed = Math.hypot(view.velocity.x, view.velocity.y, view.velocity.z);
  air.trial(AT_REST, air.limits.alpha, 0, o);
  return speed * Math.sqrt(air.weight / Math.max(1, o[2]!));
}

/** What the three controls are good for now. */
interface Grip {
  /** From a torque to the throws that make it. */
  readonly back: readonly (readonly number[])[];
  /** By axis: how quickly she can answer, rad/s, and what a full throw turns her by, rad/s^2. */
  readonly quick: readonly number[];
  readonly push: readonly number[];
}

/** Null when the air gives them no hold. */
function gripOf(view: AssistView, air: AirView): Grip | null {
  if (!carried(air)) return null;
  const { alpha, beta, inertia } = air;
  const [a, b, c] = AXES.map((name) => {
    air.trial({ pitch: 0, roll: 0, yaw: 0, [name]: TRIED }, alpha, beta, o);
    air.trial({ pitch: 0, roll: 0, yaw: 0, [name]: -TRIED }, alpha, beta, p);
    return [3, 4, 5].map((i) => (o[i]! - p[i]!) / (2 * TRIED));
  }) as [number[], number[], number[]];
  const back = inverse(a, b, c);
  if (back === null) return null;
  const push = [a, b, c].map((turn, i) => Math.abs(turn[i]!) / inertia[i]!);
  const quick = push.map((x, i) => clamp(Math.min(Math.sqrt(x / SHARE[i]!), Math.cbrt((air.servo(AXES[i]!) * x) / SHARE[i]!)), SLOWEST, QUICKEST[i]!));
  return { back, quick, push };
}

/** Looks at what the throws found so far would do: a tail gives more one way than the other, so the first guess is off. */
const LOOKS = 3;

/** The controls that bring the craft to turn at `rate` about its axes. */
function turnTo(view: AssistView, air: AirView, { back, quick }: Grip, rate: Vec3): [pitch: number, roll: number, yaw: number] {
  const { x, y, z } = view.rate;
  const [xx, yy, zz, xy, xz, yz] = air.inertia as readonly [number, number, number, number, number, number];
  const ax = 1.6 * quick[0]! * (rate.x - x);
  const ay = 1.6 * quick[1]! * (rate.y - y);
  const az = 1.6 * quick[2]! * (rate.z - z);
  const hx = xx * x + xy * y + xz * z;
  const hy = xy * x + yy * y + yz * z;
  const hz = xz * x + yz * y + zz * z;
  const tx = xx * ax + xy * ay + xz * az + (y * hz - z * hy);
  const ty = xy * ax + yy * ay + yz * az + (z * hx - x * hz);
  const tz = xz * ax + yz * ay + zz * az + (x * hy - y * hx);
  const throws = { pitch: 0, roll: 0, yaw: 0 };
  const missing = [0, 0, 0];
  const more = (i: number): number => back[i]![0]! * missing[0]! + back[i]![1]! * missing[1]! + back[i]![2]! * missing[2]!;
  for (let look = 0; look < LOOKS; look++) {
    air.trial(throws, air.alpha, air.beta, o, rate);
    missing[0] = tx - o[3]!;
    missing[1] = ty - o[4]!;
    missing[2] = tz - o[5]!;
    // (What a control at its end cannot do is done without: made up for by the others, it would cost them their own.)
    AXES.forEach((name, i) => {
      if (Math.abs(throws[name]) >= 1 && more(i) * throws[name] > 0) missing[i] = 0;
    });
    const add = AXES.map((_, i) => more(i));
    AXES.forEach((name, i) => void (throws[name] = clamp(throws[name] + add[i]!, -1, 1)));
  }
  return [Math.abs(throws.pitch) > TRIED ? furthest(air, throws.pitch, rate) : throws.pitch, throws.roll, throws.yaw];
}

/** The throw of the elevator that turns the nose most, up to `asked`: behind flaps that are out, a tail thrown over all the way lets its air go. */
function furthest(air: AirView, asked: number, rate: Vec3): number {
  let best = asked;
  let most = -Infinity;
  for (let share = 1; share > 0; share -= 0.25) {
    air.trial({ pitch: share * asked, roll: 0, yaw: 0 }, air.alpha, air.beta, o, rate);
    const turn = o[3]! * Math.sign(asked);
    if (turn <= most) continue;
    most = turn;
    best = share * asked;
  }
  return best;
}

/** On the wheels: the nose brought to `pitch`, the wings level, the turn `turning` (rad/s, to the right). */
export function onWheels(view: AssistView, air: AirView, pitch: number, turning: number): Pick<Answer, 'pitch' | 'roll' | 'yaw'> {
  const grip = gripOf(view, air);
  if (grip === null) return { pitch: 0, roll: 0, yaw: 0 };
  const rate = { x: clamp(1.5 * (pitch - view.attitude.pitch), -0.08, 0.14), y: clamp(-2 * view.attitude.bank, -0.3, 0.3), z: -turning };
  const [nose, wings, tail] = turnTo(view, air, grip, rate);
  return { pitch: nose, roll: wings, yaw: tail };
}

/** The lever, 0..1, at which the engines give `force`, N. */
function leverFor(air: AirView, force: number): number {
  let low = 0;
  let high = 1;
  for (let i = 0; i < 8; i++) {
    const mid = (low + high) / 2;
    if (air.thrustAt(mid) < force) low = mid;
    else high = mid;
  }
  return high;
}

export function flyWings(view: AssistView, air: AirView, wish: Wish, m: WingsMemory): Answer {
  const { dt, mass, velocity, attitude } = view;
  const { alpha, beta, weight, limits } = air;
  const speed = Math.max(1, Math.hypot(velocity.x, velocity.y, velocity.z));
  const g = weight / mass;
  const path = Math.asin(clamp(view.climb / speed, -1, 1));
  const cosBank = Math.cos(attitude.bank);
  const sinBank = Math.sin(attitude.bank);
  const cosPitch = Math.cos(attitude.pitch);

  // What the wings give now, for a little more angle, and at most.
  air.trial(AT_REST, alpha + 0.02, beta, o);
  const more = o[2]!;
  air.trial(AT_REST, alpha - 0.02, beta, o);
  const perAngle = Math.max(0.2 * air.q * air.refArea, (more - o[2]!) / 0.04);
  air.trial(AT_REST, limits.alpha, beta, o);
  const most = Math.max(1, o[2]!);
  air.trial(AT_REST, alpha, beta, o);
  const wing = o[2]!;
  air.trial({}, alpha, beta, o);
  const lift = o[2]!;
  /** The air's force along the way flown, N: under 0, it brakes. */
  const drag = (o[0]! * velocity.x + o[1]! * velocity.y + o[2]! * velocity.z) / speed;

  // ENERGY: no path the engines cannot hold, and none up when too slow.
  const stall = speed * Math.sqrt(weight / most);
  const steepest = (air.thrustAt(1) + drag) / weight + 0.08 * (speed - 1.25 * stall);
  let way = Math.min(wish.path, steepest);
  way = Math.min(way, 3 * (speed / stall - SINKS));
  if (wish.speed !== null) way = Math.max(way, Math.min(0, (air.thrustAt(0) + drag) / weight - 0.04 * (1.3 * wish.speed - speed)));
  way = clamp(way, -1.2, 1.2);
  const off = way - path;
  // (Only near the path, and only as long as it is one that was asked for: else it would grow while she cannot follow.)
  if (Math.abs(off) < 0.02 && way === wish.path) m.sag = clamp(m.sag + SAG_RATE * off * dt, -SAG_MOST, SAG_MOST);

  const grip = gripOf(view, air);
  if (grip === null) return { pitch: 0, roll: 0, yaw: 0, lift: 0, lever: wish.speed === null ? null : 1, brake: 0, path: way };
  const [nod, lean, swing] = grip.quick as [number, number, number];
  const [pushPitch, pushRoll] = grip.push as [number, number, number];

  // LIFT for the path, by the angle of attack that gives it.
  const wanted = (g * Math.cos(path) + speed * clamp(0.25 * nod * (off + m.sag), -0.35, 0.35)) / Math.max(0.35, cosBank);
  m.load += clamp(wanted - m.load, -LOAD_RATE * g * dt, LOAD_RATE * g * dt);
  // (Ailerons and rudder at their end get their hold back with less of it: she lets go a little before she is rolled over.)
  const steep = limits.alpha * (1 - EASED * smooth(0.7, 1, m.busy));
  const angle = clamp(alpha + (clamp(m.load, limits.gMin * g, limits.gMax * g) * mass - wing) / perAngle, LEAST_ANGLE, steep);

  // BANK by a turn about the way flown, slower near the greatest angle and while ailerons and rudder have their hands full.
  const greatest = Math.acos(clamp(weight / (TURN_LIFT * most), 0.17, 1));
  const span = Math.sqrt(air.refArea) * 2.5;
  let fastest = Math.min(ROLL_MOST, (0.6 * speed) / span) * (1 - 0.8 * smooth(0.6, 1, m.busy)) * (1 - 0.75 * smooth(0.5, 1, alpha / limits.alpha));
  fastest = Math.min(fastest, (0.175 * swing) / Math.max(0.05, Math.abs(Math.sin(alpha))));
  const rolling = clamp(limited(0.6 * lean * (clamp(wish.bank, -greatest, greatest) - attitude.bank), Math.min(pushRoll, 7)), -fastest, fastest);
  const slew = Math.min(4, 0.5 * pushRoll) * dt;
  m.rolling = clamp(m.rolling + clamp(rolling - m.rolling, -slew, slew), -fastest, fastest);

  const holding = (lift / mass - g * cosBank * cosPitch) / speed;
  const nodding = clamp(holding + limited(0.6 * nod * (angle - alpha), pushPitch), -0.8, 0.8);
  // (With her nose high or low a turn banks her by itself.)
  const banks = clamp(Math.tan(clamp(attitude.pitch, -1, 1)) * (sinBank * nodding + (cosBank * g * sinBank * cosPitch) / speed), -MOST_BANKED, MOST_BANKED);
  const rate = {
    x: nodding,
    y: m.rolling * Math.cos(alpha) - banks,
    z: -m.rolling * Math.sin(alpha) - ((g * sinBank * cosPitch) / speed + 0.6 * swing * (beta + MOST_SLIP * wish.slip)),
  };
  const [nose, wings, tail] = turnTo(view, air, grip, rate);
  m.busy += BUSY_FILTER * (Math.max(Math.abs(wings), Math.abs(tail)) - m.busy);

  let lever: number | null = null;
  let brake = 0;
  if (wish.speed !== null) {
    const need = -drag + mass * (g * Math.sin(path) + clamp(0.35 * (Math.max(wish.speed, SLOWEST_FLOWN * stall) - speed), -4, 4));
    lever = leverFor(air, need);
    // (More than a little too fast with the engines at idle: the brakes of the airframe, if it has any.)
    if (lever < 0.01) brake = clamp(((air.thrustAt(0) - need) / weight - 0.03) * 4, 0, 1);
  }
  // (Down, they make the wing let go sooner.)
  const quick = clamp(off / LIFTS_AT_ONCE, -1, 1 - smooth(0.7, 1, alpha / limits.alpha));
  return { pitch: nose, roll: wings, yaw: tail, lift: quick, lever, brake, path: way };
}
