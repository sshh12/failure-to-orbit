/**
 * THE HARBOUR'S TUGS: help near a berth as a force, sideways and turning, that follows an order as slowly as real tugs do. They
 * push at the waterline. How she is brought alongside with them is the pilot's or the law's business; what speed may still be
 * stopped is said here, because it follows from the pull.
 */
import { addForceAt, ahead, port, type HullForce } from './axes';
import type { Hull } from './build';
import type { HullMotion } from './forces';

export interface AssistRules {
  /** N: all tugs together, and the most for a small ship, as an acceleration of her mass, m/s^2. */
  pull: number;
  gentle: number;
  /** Lever of the turning order over her length. */
  arm: number;
  /** s until they have followed an order by two thirds. */
  lag: number;
  /** They help under this speed, m/s, and within this distance of a berth, m. */
  speed: number;
  reach: number;
  /** Share of the pull kept for stopping her, and the speed she may touch with, m/s. */
  brake: number;
  touch: number;
}

/** Six tugs of 60 t. */
export const HARBOUR_ASSIST: AssistRules = { pull: 6 * 588e3, gentle: 0.06, arm: 0.4, lag: 10, speed: 3, reach: 3000, brake: 0.5, touch: 0.06 };

/** What they can pull this ship with, N. */
export const assistPull = (hull: Hull, rules: AssistRules): number => Math.min(rules.pull, rules.gentle * hull.mass);

export const assistAllowed = (speed: number, toBerth: number, rules: AssistRules): boolean => speed < rules.speed && toBerth < rules.reach;

/**
 * `now`: what they give, sideways (to starboard) and turning (to port), -1..1: `HullModuleState.assist`, changed in place. Orders
 * beyond the limits are cut; where they may not help they let go.
 */
export function followAssist(now: number[], sideways: number, turning: number, allowed: boolean, dt: number, rules: AssistRules): void {
  const part = 1 - Math.exp(-dt / rules.lag);
  const cut = (x: number): number => (allowed ? Math.min(Math.max(x, -1), 1) : 0);
  now[0] = now[0]! + (cut(sideways) - now[0]!) * part;
  now[1] = now[1]! + (cut(turning) - now[1]!) * part;
}

export function assistForces(hull: Hull, at: HullMotion, now: readonly number[], rules: AssistRules, out: HullForce): void {
  if (now[0] === 0 && now[1] === 0) return;
  const pull = assistPull(hull, rules);
  const { waterline } = at;
  addForceAt(out, 0, -now[0]! * pull, 0, ahead(waterline), port(waterline), waterline.z);
  out.tz += now[1]! * pull * rules.arm * hull.def.waterline.length;
}

/**
 * The fastest rate at which something `left` away is still brought to rest by a steady `slowing`, when the tugs take their lag to
 * lay hold: the root of v^2 = 2 slowing (left - v lag).
 */
export function stoppable(left: number, slowing: number, lag: number): number {
  const lost = slowing * lag;
  return Math.sqrt(lost * lost + 2 * slowing * Math.max(0, left)) - lost;
}

/** The fastest she may close a berth `gap` m away sideways and still touch it softly, m/s. The water she takes along has to be stopped too. */
export const closingSpeed = (hull: Hull, gap: number, rules: AssistRules): number => Math.max(rules.touch, stoppable(gap, (rules.brake * assistPull(hull, rules)) / (hull.mass + hull.added.linear.x), rules.lag));

/** The same for turning her to the line of the quay, `angle` rad away, rad/s. */
export function turningSpeed(hull: Hull, angle: number, rules: AssistRules): number {
  const { length } = hull.def.waterline;
  const inertia = hull.mass * (hull.def.yawRadius * length) ** 2 * (1 + hull.def.addedMass.yaw);
  return stoppable(Math.abs(angle), (rules.brake * assistPull(hull, rules) * rules.arm * length) / inertia, rules.lag);
}
