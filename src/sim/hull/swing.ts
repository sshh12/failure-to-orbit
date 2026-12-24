/**
 * WHAT IS LEFT OF A SHIP'S OWN MOTION when she is moored or left to the closed form (./response.ts): the difference between how
 * she lay and moved and how the swell would have her. It dies away as the free swing of each motion, in her own periods, so the
 * deck goes on without a jolt and both sides know it at any tick from six numbers.
 */
import { DEG, TWO_PI } from '@/core/math/scalar';
import type { Hull } from './build';
import type { Swayed } from './response';

/** Lines and anchor hold a ship: she comes to rest within a minute where a free hull rolls for several. */
const LEAST_DAMPING = 0.15;
/** Below these nobody on deck can tell. */
const SMALL = 0.001;
const SMALL_ANGLE = 0.01 * DEG;

/** Numbers of `HullModuleState.swing`: heave, roll, pitch, then their rates. */
export function swingFrom(now: Swayed, swell: Swayed): number[] {
  return [now.heave - swell.heave, now.roll - swell.roll, now.pitch - swell.pitch, now.heaveRate - swell.heaveRate, now.rollRate - swell.rollRate, now.pitchRate - swell.pitchRate];
}

const free = { x: 0, v: 0, most: 0 };

/** One swing `t` seconds on, and the most it will still reach. */
function swingOn(x0: number, v0: number, period: number, damping: number, t: number): typeof free {
  const w = TWO_PI / period;
  const z = Math.min(Math.max(damping, LEAST_DAMPING), 0.99);
  const wd = w * Math.sqrt(1 - z * z);
  const b = (v0 + z * w * x0) / wd;
  const fade = Math.exp(-z * w * t);
  const c = Math.cos(wd * t);
  const s = Math.sin(wd * t);
  free.x = fade * (x0 * c + b * s);
  free.v = fade * ((b * wd - z * w * x0) * c - (x0 * wd + z * w * b) * s);
  free.most = fade * Math.hypot(x0, b);
  return free;
}

/** Adds the swing `t` seconds after it began to `out`. False when nothing of it is left: the ship may forget it. */
export function addSwing(hull: Hull, swing: readonly number[], t: number, out: Swayed): boolean {
  const { period, damping } = hull.def;
  let f = swingOn(swing[0]!, swing[3]!, period.heave, damping.heave, t);
  let left = f.most > SMALL;
  out.heave += f.x;
  out.heaveRate += f.v;
  f = swingOn(swing[1]!, swing[4]!, period.roll, damping.roll, t);
  left ||= f.most > SMALL_ANGLE;
  out.roll += f.x;
  out.rollRate += f.v;
  f = swingOn(swing[2]!, swing[5]!, period.pitch, damping.pitch, t);
  left ||= f.most > SMALL_ANGLE;
  out.pitch += f.x;
  out.pitchRate += f.v;
  return left;
}
