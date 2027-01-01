/**
 * WHAT THE AIR WOULD DO WITH A CRAFT IF, for the law that flies it: the simulation's own model of its wings and engines, asked about
 * controls that are not set and angles it does not fly at. Server and replica hold the same shape and state, so they get one answer.
 */
import type { AssistView } from '@/core/contracts/control';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { AIR_OUT, airframeForces, type AirMotion } from '../air/airframe';
import type { Airframe } from '../air/build';
import { heightFelt, standAirframe, type VesselAir } from '../air/vesselAir';
import { spoolAt, jetThrust } from '../modules/airEngine';
import { pullOf } from '../modules/disc';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';

/** The steps in which the angle is looked for at which a wing gains no more, rad, and how far past any use, rad. */
const LOOK = 0.01;
const FURTHEST = 0.42;
/** A wing holds its air as long as another step of angle brings this share of the lift that the first one brought, and its ailerons that share of the roll. */
const STILL_LIFTS = 0.5;
const STILL_ROLLS = 0.6;
/** The throw at which the ailerons are tried. */
const TRIED = 0.3;
/** Flaps and slats are looked at as they stand to a quarter of their way. */
const QUARTERS = 4;
/** Loads a craft of which nothing is measured is flown with, g. */
const PLAIN = { gMax: 3.8, gMin: -1.5 };

const motion: AirMotion = { density: 0, sound: 1, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0, cx: 0, cy: 0, cz: 0, height: Infinity, ux: 0, uy: 0, uz: 1 };
const force = new Float64Array(AIR_OUT);

const STICKS: readonly string[] = ['pitch', 'roll', 'yaw', 'dlc'];

/** The largest angle of attack at which the flow holds and she still rolls, with her flaps as they stand and the sticks let go, in slow air. */
const angles = new WeakMap<Airframe, Map<string, number>>();
function greatestAngle({ frame, controls, servos }: VesselAir): number {
  const stand = controls.map((x) => Math.round(x * QUARTERS) / QUARTERS);
  for (const name of STICKS) for (const at of servos.get(name) ?? []) stand[at] = 0;
  let known = angles.get(frame);
  if (known === undefined) angles.set(frame, (known = new Map()));
  const key = stand.join();
  const found = known.get(key);
  if (found !== undefined) return found;

  const calm = new Float64Array(frame.discs.length);
  const at = (alpha: number): void => airframeForces(frame, { ...motion, density: 1, sound: 1000, vx: 0, vy: Math.cos(alpha), vz: -Math.sin(alpha), wx: 0, wy: 0, wz: 0, height: Infinity }, stand, calm, force);
  const lift = (alpha: number): number => {
    at(alpha);
    return force[2]! * Math.cos(alpha) + force[1]! * Math.sin(alpha);
  };
  const ailerons = servos.get('roll') ?? [];
  const roll = (alpha: number): number => {
    let sum = 0;
    for (const side of [1, -1]) {
      for (const i of ailerons) stand[i] = side * TRIED;
      at(alpha);
      sum += side * force[4]!;
    }
    for (const i of ailerons) stand[i] = 0;
    return sum;
  };
  const first = lift(LOOK) - lift(0);
  const lively = roll(0);
  let most = LOOK;
  while (most < FURTHEST && lift(most + LOOK) - lift(most) > STILL_LIFTS * first && roll(most + LOOK) >= STILL_ROLLS * lively) most += LOOK;
  known.set(key, most);
  return most;
}

/** Null without air, or without wings. */
export function airView(vessel: Vessel, env: VesselEnvironment, handling: Readonly<Record<string, number>>): AssistView['air'] {
  const st = structureOf(vessel);
  const air = st.airframe;
  const { density, mach, airVelocity, pressure, temperature } = vessel.aero;
  if (air === null || air.frame.refArea === 0 || !(density > 0)) return null;
  const { mass, com, i } = vessel.mp;
  const v = quat.rotateInv(vessel.q, airVelocity);
  const speed = v3.len(v);
  const place = env.origin === undefined ? vessel.r : v3.add(vessel.r, env.origin.r);
  const up = quat.rotateInv(vessel.q, v3.normalize(place));
  standAirframe(air, env.ut, v.x, v.y, v.z, density);
  const height = heightFelt(vessel, st, air.frame.refSpan, up);
  const stand = air.controls.slice();
  const here = { density, pressure, temperature, mach };
  const pull = { thrust: 0, wash: 0 };
  return {
    speed,
    q: 0.5 * density * speed * speed,
    mach,
    alpha: speed > 0.5 ? Math.atan2(-v.z, v.y) : 0,
    beta: speed > 0.5 ? Math.asin(Math.max(-1, Math.min(1, v.x / speed))) : 0,
    weight: (mass * env.mu) / v3.dot(place, place),
    inertia: i,
    refArea: air.frame.refArea,
    trial(controls, alpha, beta, out, rate = vessel.w) {
      air.controls.set(stand);
      for (const name in controls) for (const at of air.servos.get(name) ?? []) air.controls[at] = controls[name]!;
      motion.density = density;
      motion.sound = mach > 0 ? speed / mach : 1000;
      motion.vx = speed * Math.sin(beta);
      motion.vy = speed * Math.cos(beta) * Math.cos(alpha);
      motion.vz = -speed * Math.cos(beta) * Math.sin(alpha);
      motion.wx = rate.x;
      motion.wy = rate.y;
      motion.wz = rate.z;
      motion.cx = com.x;
      motion.cy = com.y;
      motion.cz = com.z;
      motion.height = height;
      motion.ux = up.x;
      motion.uy = up.y;
      motion.uz = up.z;
      airframeForces(air.frame, motion, air.controls, air.slip, force);
      for (let k = 0; k < 6; k++) out[k] = force[k]!;
    },
    thrustAt(lever) {
      let sum = 0;
      const spool = spoolAt(lever);
      for (const { def, state, dir } of st.fitted.airEngine) if (def.cycle === 'jet' && state.lit) sum += jetThrust(def, spool, here) * dir.y;
      for (const { p, def, state, axis } of air.discs) sum += pullOf(p, def, state, v3.dot(v, axis), density, pull, spool).thrust * axis.y;
      return sum;
    },
    servo: (name) => servoRate(vessel, name),
    limits: { alpha: greatestAngle(air), gMax: handling['gMax'] ?? PLAIN.gMax, gMin: handling['gMin'] ?? PLAIN.gMin },
  };
}

function servoRate(vessel: Vessel, name: string): number {
  for (const p of vessel.parts) for (const m of p.def.modules) if (m.type === 'surface' && m.channel === name) return m.rate;
  return 0;
}
