/**
 * WHERE A SHIP UNDER WAY WILL BE in some seconds if nobody touches her wheel: on along her course, and up, down and over as the swell
 * there will have her (./response.ts), with what is left of her own motion dying away (./swing.ts). It is what a pilot wants to know
 * of the deck they will touch: taken straight on, a deck that goes up now would be up by all of it, and it is coming down by then.
 */
import type { Motion } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../vessel/types';
import { plumb, seaAt, type Ship, shipIn } from './afloat';
import { levelled, newAnswer, stillWater, swayedAttitude, swayedTurn, swayOf, type SwellAnswer, SwellAnswers, swellPose, type Swayed } from './response';
import { newSea, type Sea } from './sea';
import { addSwing, swingFrom } from './swing';

/** Ships are asked for thirty times a second, for a dozen seconds on: what does not change with the moment is kept. */
interface Known {
  answers: SwellAnswers;
  answer: SwellAnswer;
  sea: Sea;
}
const known = new WeakMap<Ship, Known>();

function knownOf(ship: Ship, env: VesselEnvironment): Known {
  let k = known.get(ship);
  if (k === undefined) {
    const { swell, level } = env.ocean!;
    k = { answers: new SwellAnswers(ship.hull, swell, env.mu / (env.radius * env.radius), env.radius + level), answer: newAnswer(swell.length), sea: newSea(swell.length) };
    known.set(ship, k);
  }
  return k;
}

/** Null when she is no ship afloat. In the axes of the turning body, `seconds` after the moment of `env`. */
export function onward(vessel: Vessel, env: VesselEnvironment, seconds: number): Motion | null {
  const ship = env.origin === undefined ? shipIn(vessel, env) : null;
  if (ship === null) return null;
  const { hull, waterline } = ship;
  const { com, mass } = vessel.mp;
  const back = quat.conj(env.qFixedToInertial);
  const spin = quat.rotate(back, env.spin);
  // How she lies and goes now.
  const q = quat.normalize(quat.mul(back, vessel.q));
  const c = v3.add(quat.rotate(back, vessel.r), quat.rotate(q, com));
  const up = v3.normalize(plumb(env.mu, spin, c));
  const w = v3.sub(vessel.w, quat.rotateInv(q, spin));
  const v = v3.sub(v3.add(quat.rotate(back, vessel.v), quat.rotate(q, v3.cross(vessel.w, com))), v3.cross(spin, c));
  const level = levelled(q, up);
  const stands = env.radius + env.ocean!.level + v3.dot(quat.rotate(level, v3.sub(com, waterline)), up) - (mass - hull.mass) / (hull.water.density * hull.waterplane);
  const now: Swayed = { heave: v3.len(c) - stands, ...swayOf(level, q), heaveRate: v3.dot(v, up), rollRate: w.y, pitchRate: -w.x };
  // The swell goes by her as she goes.
  const course = quat.rotate(level, v3.unitY());
  const { answers, answer, sea } = knownOf(ship, env);
  const n = v3.normalize(c);
  answers.at(n, course, v3.dot(v, course), answer);
  const swing = swingFrom(now, swellPose(answer, seaAt(sea, n, level, env, env.ut), stillWater()));
  // And then.
  const goes = v3.reject(v, up);
  const there = v3.normalize(v3.addScaled(c, goes, seconds));
  const turns = v3.dot(quat.rotate(q, w), up);
  const then = quat.normalize(quat.mul(quat.mul(quat.fromTo(n, there), quat.fromAxisAngle(up, turns * seconds)), level));
  const s = swellPose(answer, seaAt(sea, there, then, env, env.ut + seconds), stillWater());
  addSwing(hull, swing, seconds, s);
  const at = swayedAttitude(then, s);
  const turning = v3.add(swayedTurn(s), v3.scale(quat.rotateInv(at, there), turns));
  const middle: Vec3 = v3.scale(there, stands + s.heave);
  return {
    p: v3.sub(middle, quat.rotate(at, com)),
    q: at,
    v: v3.sub(v3.addScaled(quat.rotate(quat.fromTo(n, there), goes), there, s.heaveRate), quat.rotate(at, v3.cross(turning, com))),
    w: turning,
  };
}
