/**
 * Guidance laws of the mission pilot as pure functions of what the pilot reads from the snapshot.
 * The pilot turns their output into stick and throttle.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { clamp } from './math';

const DEG = Math.PI / 180;

/** Pitch programme of the first stage: pitch above the horizon (rad) at height `h` above the pad. */
export interface PitchProgramme {
  /** Height at which the turn starts, m. */
  startHeight: number;
  /** Height scale of the turn, m. */
  scaleHeight: number;
  exponent: number;
  /** Degrees turned over the programme and the lowest pitch flown, degrees. */
  turnDeg: number;
  floorDeg: number;
  /** Heading error flown on purpose (perturbed runs), degrees. */
  headingBiasDeg: number;
}

export const NOMINAL_PITCH_PROGRAMME: PitchProgramme = { startHeight: 800, scaleHeight: 65000, exponent: 0.6, turnDeg: 68, floorDeg: 22, headingBiasDeg: 0 };
/** A deliberately poor programme: late, steep start, too flat at the end, and off the azimuth. */
export const SLOPPY_PITCH_PROGRAMME: PitchProgramme = { startHeight: 1500, scaleHeight: 52000, exponent: 0.5, turnDeg: 74, floorDeg: 16, headingBiasDeg: 2.5 };

export function programmePitch(p: PitchProgramme, h: number): number {
  if (h <= p.startHeight) return 90 * DEG;
  return Math.max(p.floorDeg, 90 - p.turnDeg * Math.pow((h - p.startHeight) / p.scaleHeight, p.exponent)) * DEG;
}

/**
 * Closed-loop pitch of an upper stage toward a target altitude: the vertical acceleration that brings the
 * vertical speed to (hTarget - h) / tauH, plus what gravity still needs beyond the centrifugal relief.
 * Returns the sine of the thrust elevation.
 */
export function ascentSinPitch(input: {
  mu: number;
  r: number;
  h: number;
  hTarget: number;
  vr: number;
  vh: number;
  thrustAccel: number;
  tauH: number;
  tauV: number;
  vrMin: number;
  vrMax: number;
  sinMin: number;
  sinMax: number;
}): number {
  const vrDes = clamp((input.hTarget - input.h) / input.tauH, input.vrMin, input.vrMax);
  const aV = (vrDes - input.vr) / input.tauV + (input.mu / (input.r * input.r) - (input.vh * input.vh) / input.r);
  if (!(input.thrustAccel > 0)) return input.sinMax;
  return clamp(aV / input.thrustAccel, input.sinMin, input.sinMax);
}

/** The apoapsis may stand this far (m) above the target altitude before the climb is aimed lower. */
const APOAPSIS_BAND = 15000;

/**
 * Thrust elevation of an upper stage on its way to a circular orbit at `target`: `ascentSinPitch`, aimed lower by
 * as much as the apoapsis has passed the target, so that a stage with much thrust spends it along the horizon.
 */
export function insertionPitch(s: { mu: number; r: number; altitude: number; apoapsis: number; verticalSpeed: number; horizontalSpeed: number; thrustAccel: number; target: number }): number {
  const over = Math.max(0, s.apoapsis - (s.target + APOAPSIS_BAND));
  const hTarget = s.target - Math.min(over, 0.5 * s.target);
  return Math.asin(ascentSinPitch({ mu: s.mu, r: s.r, h: s.altitude, hTarget, vr: s.verticalSpeed, vh: s.horizontalSpeed, thrustAccel: s.thrustAccel, tauH: 90, tauV: 12, vrMin: -60, vrMax: 450, sinMin: -0.3, sinMax: 0.92 }));
}

/** A burn that is still to come, at full throttle: the acceleration it starts with, m/s^2, its exhaust speed, m/s, and the time its propellant lasts, s. */
export interface Burn {
  accel: number;
  exhaust: number;
  time: number;
}

/** A climb under way: where it is, the altitude it is aimed at, and the burns it has left. */
export interface Climb {
  mu: number;
  /** Distance from the middle of the body, m. */
  r: number;
  altitude: number;
  verticalSpeed: number;
  horizontalSpeed: number;
  target: number;
  burns: readonly Burn[];
  /** The far side of the orbit the climb ends in, m (default: a circle at `target`). */
  apoapsis?: number;
  /** The end may lie this far over `target`, m (default `PLAN_OVER`). */
  over?: number;
  /** The throttle keeps the acceleration under this, m/s^2 (default: full throttle to the end). */
  maxAccel?: number;
  /** A ship that sinks is caught above this altitude, m (default: wherever the plan turns it). */
  catchAt?: number;
}

/** The end of a climb may lie this far over the altitude it is aimed at, m. */
const PLAN_OVER = 60_000;
/** The step of the plan, the pause between two burns, and the time left under which only the climb rate is still steered, s. */
const PLAN_STEP = 2;
const PLAN_PAUSE = 6;
const PLAN_END = 60;

/** Speed along the horizon that ends a climb at the distance `r` from the middle of the body. */
function endSpeed(s: Climb, r: number): number {
  const far = s.apoapsis === undefined ? r : Math.max(r, s.r - s.altitude + s.apoapsis);
  return Math.sqrt(s.mu * (2 / r - 2 / (r + far)));
}

/** The acceleration of a burn after `used` seconds of full throttle, and the lever that keeps it under the limit. */
function burnAt(b: Burn, used: number, limit: number): { accel: number; lever: number } {
  const full = b.accel / (1 - Math.min(0.95, (b.accel * used) / b.exhaust));
  const lever = Math.min(1, limit / full);
  return { accel: full * lever, lever };
}

/**
 * Thrust elevation of a climb that ends level near `target` with the speed of its orbit and needs few corrections: planned
 * over all the burns that are left, one steady elevation ends the climb as that speed is reached. Only a path that would end
 * under the target or far over it is bent, by a sine that changes evenly from here on: to insist on the exact height would
 * swing the nose far up and down again, most of all where a weak engine has the last word. For the same reason a ship that
 * is higher already is not brought down.
 * `insertionPitch` corrects at once, which an autopilot can follow and a hand on the keys cannot.
 */
export function steadyPitch(s: Climb): number {
  const r = s.r + 0.5 * (s.target - s.altitude);
  const enough = endSpeed(s, r);
  const limit = s.maxAccel ?? Infinity;
  let start = 0.3;
  let slope = 0;
  // (The gain in sideways speed depends on the elevation that is looked for: a few rounds settle both.)
  for (let round = 0; round < 4; round++) {
    let t = 0;
    let along = s.horizontalSpeed;
    // Of the thrust, of the thrust times the time, and of the weight: the speed each gives, and the height.
    let [v1, vt, vw, h1, ht, hw] = [0, 0, 0, 0, 0, 0];
    const step = (accel: number): void => {
      const sin = clamp(start + slope * t, -1, 1);
      v1 += accel * PLAN_STEP;
      vt += accel * t * PLAN_STEP;
      vw += (s.mu / (r * r) - (along * along) / r) * PLAN_STEP;
      h1 += v1 * PLAN_STEP;
      ht += vt * PLAN_STEP;
      hw += vw * PLAN_STEP;
      along += accel * Math.sqrt(1 - sin * sin) * PLAN_STEP;
      t += PLAN_STEP;
    };
    s.burns.forEach((b, i) => {
      if (i > 0) for (let p = 0; p < PLAN_PAUSE && along < enough; p += PLAN_STEP) step(0);
      for (let used = 0; used < b.time && along < enough; ) {
        const { accel, lever } = burnAt(b, used, limit);
        step(accel);
        used += PLAN_STEP * lever;
      }
    });
    if (v1 <= 0) return 0;
    const level = (vw - s.verticalSpeed) / v1;
    const end = s.altitude + s.verticalSpeed * t + level * h1 - hw;
    const miss = clamp(end, s.target, Math.max(s.target + (s.over ?? PLAN_OVER), s.altitude)) - end;
    const det = v1 * ht - vt * h1;
    if (t < PLAN_END || Math.abs(det) < 1e-6) [start, slope] = [level, 0];
    else [start, slope] = [level - (vt * miss) / det, (v1 * miss) / det];
  }
  return Math.asin(clamp(Math.max(start, catching(s)), -0.3, 0.98));
}

/** The sine of the thrust that stops the fall of a ship above `catchAt`; -1 for one that does not sink toward it. */
function catching(s: Climb): number {
  const room = s.altitude - (s.catchAt ?? Infinity);
  const accel = Math.min(s.burns[0]?.accel ?? 0, s.maxAccel ?? Infinity);
  if (s.verticalSpeed >= 0 || !(room > 0) || accel <= 0) return -1;
  const weight = s.mu / (s.r * s.r) - (s.horizontalSpeed * s.horizontalSpeed) / s.r;
  return (weight + (s.verticalSpeed * s.verticalSpeed) / (2 * room)) / accel;
}

/** Seconds until the first burn begins, and between two looks at the plan. */
const REACH_START = 10;
const REACH_LOOK = 20;

/** How the burns that are left end: in an orbit with `spare` m/s to go on with, or `short` m/s under its speed. */
export interface Outlook {
  reaches: boolean;
  spare: number;
  short: number;
}

/** The climb flown ahead by `steadyPitch`, in no air, without ever sinking below `floor`, m. */
export function outlook(s: Climb & { floor: number }): Outlook {
  const { mu } = s;
  let [altitude, up, along] = [s.altitude, s.verticalSpeed, s.horizontalSpeed];
  let sin = 0;
  const step = (accel: number): boolean => {
    const r = s.r + altitude - s.altitude;
    up += (accel * sin - mu / (r * r) + (along * along) / r) * PLAN_STEP;
    along += accel * Math.sqrt(1 - sin * sin) * PLAN_STEP;
    altitude += up * PLAN_STEP;
    return along * along >= mu / r && altitude > s.floor;
  };
  const missing = (): number => Math.max(0, Math.sqrt(mu / (s.r + altitude - s.altitude)) - along);
  const left = (b: Burn, used: number): number => {
    const share = Math.min(0.999, (b.accel * b.time) / b.exhaust);
    return b.exhaust * Math.log((1 - Math.min(share, (b.accel * used) / b.exhaust)) / (1 - share));
  };
  for (let i = 0; i < s.burns.length; i++) {
    const b = s.burns[i]!;
    for (let t = 0; t < (i === 0 ? REACH_START : PLAN_PAUSE); t += PLAN_STEP) step(0);
    let look = 0;
    for (let used = 0; used < b.time; ) {
      if (altitude < s.floor) return { reaches: false, spare: 0, short: missing() };
      const now = burnAt(b, used, s.maxAccel ?? Infinity);
      if (look <= 0) {
        look = REACH_LOOK;
        const full = now.accel / now.lever;
        sin = Math.sin(steadyPitch({ ...s, r: s.r + altitude - s.altitude, altitude, verticalSpeed: up, horizontalSpeed: along, burns: [{ accel: full, exhaust: b.exhaust, time: b.time - used }, ...s.burns.slice(i + 1)] }));
      }
      look -= PLAN_STEP;
      if (step(now.accel)) return { reaches: true, spare: s.burns.slice(i + 1).reduce((sum, x) => sum + left(x, 0), left(b, used)), short: 0 };
      used += PLAN_STEP * now.lever;
    }
  }
  return { reaches: false, spare: 0, short: missing() };
}

/** Speed missing at the apoapsis for a circular orbit there, m/s (vis-viva); `radius` is the body's under the read-outs' altitudes. */
export function circularisationDeltaV(mu: number, radius: number, apoapsis: number, periapsis: number): number {
  const ra = radius + apoapsis;
  const a = radius + 0.5 * (apoapsis + periapsis);
  return Math.max(0, Math.sqrt(mu / ra) - Math.sqrt(Math.max(0, mu * (2 / ra - 1 / a))));
}

export interface LandingState {
  /** Horizontal distance to the target along the surface, m; unit vectors toward it, to its left, and up (inertial axes). */
  range: number;
  toTarget: Vec3;
  left: Vec3;
  up: Vec3;
  /** Surface-relative velocity components along those axes, m/s. */
  vAlong: number;
  vLeft: number;
  vUp: number;
  /** Height above the ground at the target (lowest point of the vehicle), m. */
  height: number;
  /** Local gravity and distance from the body centre. */
  gravity: number;
  radius: number;
}

export interface LandingCommand {
  /** Wanted thrust acceleration, inertial axes, m/s^2. */
  accel: Vec3;
  /** Time to go of the profile, s. */
  tgo: number;
}

/**
 * Braking guidance: an acceleration that is linear in time and arrives over the target at `gateHeight`
 * with the vertical speed `gateSink` and no horizontal speed (the "E-guidance" law). With the time to go
 * taken as 2 x range / closing speed, the horizontal part is the constant deceleration v^2 / (2 range).
 */
export function brakingGuidance(s: LandingState, gateHeight: number, gateSink: number): LandingCommand {
  const tgo = clamp((2 * s.range) / Math.max(s.vAlong, 1), 6, 4000);
  const ax = (6 * s.range) / (tgo * tgo) - (4 * s.vAlong) / tgo;
  const ay = (-4 * s.vLeft) / tgo;
  const az = (6 * (gateHeight - s.height)) / (tgo * tgo) - (4 * s.vUp + 2 * gateSink) / tgo;
  const gEff = s.gravity - (s.vAlong * s.vAlong + s.vLeft * s.vLeft) / s.radius;
  let up = az + gEff;
  const horiz = Math.hypot(ax, ay);
  // Never spend thrust pushing down hard: at most a shallow dip below the horizon.
  if (up < -0.2 * horiz) up = -0.2 * horiz;
  const accel = v3.add(v3.add(v3.scale(s.toTarget, ax), v3.scale(s.left, ay)), v3.scale(s.up, up));
  return { accel, tgo };
}

/**
 * Approach and terminal descent: horizontal velocity command toward the target (or zero), a sink rate
 * that depends on the height, and the thrust acceleration that follows from both.
 */
export function hoverGuidance(
  s: LandingState,
  opts: { nullPosition: boolean; positionGain: number; maxSpeed: number; velocityGain: number; maxTiltDeg: number; sink: number; sinkGain: number },
): LandingCommand {
  let wantAlong = 0;
  if (opts.nullPosition) wantAlong = Math.min(opts.maxSpeed, s.range * opts.positionGain);
  let ax = (wantAlong - s.vAlong) * opts.velocityGain;
  let ay = -s.vLeft * opts.velocityGain;
  const up = Math.max(0.1 * s.gravity, s.gravity + (opts.sink - s.vUp) * opts.sinkGain);
  const maxHoriz = up * Math.tan(opts.maxTiltDeg * DEG);
  const horiz = Math.hypot(ax, ay);
  if (horiz > maxHoriz) {
    ax *= maxHoriz / horiz;
    ay *= maxHoriz / horiz;
  }
  const accel = v3.add(v3.add(v3.scale(s.toTarget, ax), v3.scale(s.left, ay)), v3.scale(s.up, up));
  return { accel, tgo: 0 };
}

/** Lift-vector rule of the entry (sim-design 16.2, phase 15): lift down while a skip-out threatens, else lift up. */
export function entryLiftUp(verticalSpeed: number, speed: number): boolean {
  if (verticalSpeed > 0 && speed > 7600) return false;
  if (verticalSpeed > -150 && speed > 7900) return false;
  return true;
}
