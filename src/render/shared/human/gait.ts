/**
 * HOW PEOPLE WALK, RUN AND LOPE, from speed and weight alone. The numbers are fits to people on treadmills at one g and hung in slings at
 * a sixth of it; what follows from them is mechanics: between two steps the body is in free fall, and on the ground it comes down and
 * goes up again with the same slope at both ends.
 */
import { DEG, G0, lerp, saturate, smoothstep } from '@/core/math/scalar';
import { CHEST, HEAD, HIPS, LEG, setTurn, SIDES, type Posture } from './skeleton';

export interface Gait {
  /** Steps a second; seconds of two steps, of one foot on the ground, of nobody on the ground after a step. */
  rate: number;
  cycle: number;
  contact: number;
  flight: number;
  /** 0 walking .. 1 running. */
  run: number;
  /** Share of the two steps a foot stands. */
  share: number;
  /** Metres of two steps; of one contact. */
  stride: number;
  ground: number;
  /** Metres the hips rise in flight and give on the ground. */
  rise: number;
  dip: number;
  /** 0 at one g .. 1 weightless: how much of the manner of low gravity shows. */
  low: number;
}
export const newGait = (): Gait => ({ rate: 1, cycle: 2, contact: 1, flight: 0, run: 0, share: 0.7, stride: 1, ground: 0.5, rise: 0, dip: 0, low: 0 });

/** Metres the hips can go on over a planted foot before the leg is too short: ahead with the ankle's help, sideways, and in boots that do not bend. */
const OVER_FOOT = 0.92;
const OVER_FOOT_ASIDE = 0.6;
const OVER_BOOT = 0.74;

/** 0 while they walk at this speed .. 1 when they run: they change over at 2 m/s at one g, at 1.4 at a sixth of it, sooner in a stiff suit. */
export function runs(speed: number, g: number, suited: boolean): number {
  const change = 2 * Math.pow(g / G0, 0.19) * (suited ? 0.62 : 1);
  return smoothstep(0.92 * change, 1.08 * change, speed);
}

/**
 * `ahead`: share of the way that goes where the body faces; steps to the side and backwards are shorter and quicker, and so are those up
 * and down a `slope` (metres of height a metre): nobody takes four stairs at once.
 */
export function gaitOf(speed: number, g: number, suited: boolean, q: Gait, run = runs(speed, g, suited), ahead = 1, slope = 0): Gait {
  const G = g / G0;
  // Below a stroll the steps get shorter, not slower.
  const v = Math.max(speed, 0.15);
  q.run = run;
  const walking = 1.6 * Math.sqrt(v / 1.22) * Math.pow(G, 0.16);
  const running = 2.6 * Math.pow(v / 3, 0.25) * Math.sqrt(G);
  q.rate = Math.exp(lerp(Math.log(walking), Math.log(running), q.run)) * lerp(1.4, 1, saturate(ahead)) * (1 + 1.1 * Math.abs(slope));
  q.cycle = 2 / q.rate;
  const stands = 0.752 * q.cycle - 0.143 * Math.min(1, q.cycle);
  const bounces = Math.min(0.81 / v, 0.45 * q.cycle);
  q.contact = Math.min(lerp(stands, bounces, q.run), 0.75 * q.cycle, (lerp(OVER_FOOT_ASIDE, suited ? OVER_BOOT : OVER_FOOT, Math.abs(ahead)) * (1 - 0.25 * Math.abs(slope))) / v);
  q.flight = Math.max(0, q.cycle / 2 - q.contact);
  q.share = q.contact / q.cycle;
  q.stride = Math.max(speed * q.cycle, 0.05);
  q.ground = speed * q.contact;
  q.rise = (g * q.flight * q.flight) / 8;
  q.dip = ((g * q.flight) / 2) * (q.contact / Math.PI);
  q.low = 1 - Math.pow(Math.min(1, G), 0.4);
  return q;
}

/** Height of the hips against their mean at phase `f` of two steps, a left foot coming down at 0: a true parabola in the air. */
export function bounce(f: number, g: number, q: Gait, speed: number): number {
  const step = (2 * f) % 1;
  const contact = q.contact / (q.cycle / 2);
  const airy = smoothstep(0, 0.08, q.flight);
  let up = 0;
  if (q.flight > 0) {
    const t = (step - contact) * (q.cycle / 2);
    up = step < contact ? -q.dip * Math.sin((Math.PI * step) / contact) : (g / 2) * t * (q.flight - t);
  }
  // Walking the body swings over a stiff leg instead: highest in the middle of a step.
  return up - (1 - airy) * (0.012 + 0.02 * Math.min(1.5, speed / 0.96) * Math.cos(2 * Math.PI * (step - 0.13)));
}

/** What the trunk and the arms do at phase `f`. */
export interface Manner {
  q: Gait;
  speed: number;
  /** Way they go in body axes, unit. */
  ahead: number;
  aside: number;
  /** 0 at rest .. 1 under way. */
  stir: number;
  suited: boolean;
  /** Turn of the hips to the way they go, rad. */
  hipYaw: number;
}

/** Hips (all but their height), chest, head and hanging arms of somebody under way or standing; the palms come from `hang`. */
export function carriage(o: Posture, f: number, m: Manner, arms: Arms): void {
  const { q, stir } = m;
  const turn = 2 * Math.PI * f;
  const size = stir * saturate(0.35 + 0.55 * m.speed);
  // Walking sideways or backwards the hips do not lead and the trunk leans little.
  const facing = Math.max(m.ahead, 0.3 * m.ahead);
  const lean = stir * (lerp(2, 9, q.run) + q.low * lerp(6, 26, saturate(m.speed / 4)) * (m.suited ? 0.7 : 1)) * DEG;
  const roll = size * Math.sin(turn - 0.3);
  const yaw = size * facing * Math.cos(turn);
  o[HIPS] = 0;
  o[HIPS + 1] = 0.028 * size * (1 - 0.6 * q.run) * Math.sin(turn - 0.44);
  o[HIPS + 2] = LEG;
  setTurn(o, HIPS + 3, m.hipYaw - 5 * DEG * yaw, 0.4 * lean * facing, 4 * DEG * roll);
  setTurn(o, CHEST, 0.15 * m.hipYaw + 8 * DEG * yaw, lean * facing, -3 * DEG * roll - 0.5 * lean * m.aside);
  setTurn(o, HEAD, 0, 0.2 * lean * facing, -0.2 * lean * m.aside);
  for (const side of SIDES) {
    // An arm goes against the leg of its side; where one weighs little it stays up in front and hardly swings.
    const swing = -Math.cos(turn - Math.PI * side - 0.13) * lerp(22, 38, q.run) * (1 - 0.75 * q.low) * size * facing;
    arms.raise[side] = (swing + lerp(3, lerp(2, -8, q.run) + 28 * q.low, stir)) * DEG + 0.3 * lean;
    arms.bend[side] = (lerp(12, lerp(14, 85, q.run) * (1 - 0.35 * q.low) + 45 * q.low, stir) + Math.max(0, swing) * 0.5) * DEG;
    arms.out[side] = (6 + (m.suited ? 16 : 0) + 10 * q.low * stir) * DEG;
  }
}

/** Free arms by their angles, a side each, rad: raised ahead of the shoulder, bent at the elbow, held out from the body. */
export interface Arms {
  raise: Float64Array;
  bend: Float64Array;
  out: Float64Array;
}
export const newArms = (): Arms => ({ raise: new Float64Array(2), bend: new Float64Array(2), out: new Float64Array(2) });
