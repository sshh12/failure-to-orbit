/**
 * ONE WHEEL FOR ONE SUB-STEP: from what the ray down its strut met to the force on the vessel, with strut, tread and spin moved on.
 *
 * Every vector is in ONE set of axes of the caller's choice, points from the vessel's centre of mass. The ground may move (a deck, a
 * ramp, a turning body): only the speed against it counts. Whoever steps the vessel casts the ray, adds the force up, and lays its
 * opposite on what the wheel stands on.
 */
import type { TyreDef } from '@/core/contracts/defs';
import { clamp } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { strutTravel, type StrutDef } from './suspension';
import { newPull, rollTread, spinFree, type Ground, type TreadAsk, type WheelRows } from './tyre';

export interface WheelPlace {
  /** Hub with the strut at full droop. */
  hub: Vec3;
  /** Up along the strut, and the wheel's heading; unit. */
  up: Vec3;
  heading: Vec3;
}

/** Motion of the vessel: its centre of mass and its turning. */
export interface WheelMotion {
  v: Vec3;
  w: Vec3;
}

/** What the ray met. */
export interface Footing {
  /** From the hub at full droop down the strut to the surface, m. */
  distance: number;
  /** Unit, out of the surface. */
  n: Vec3;
  /**
   * Velocity of the surface there, AS THE VESSEL'S IS KEPT: the way of that point in the sub-step just past, over its time. The speed at
   * this instant runs half a sub-step ahead of it, and on ground that turns (a ship on her helm, the body itself) what is parked would
   * creep towards the middle, some centimetres an hour.
   */
  v: Vec3;
  ground: Ground;
  wet: boolean;
}

export interface WheelAsk {
  /** N m: of the motor, ahead positive; and the most the brake can hold. */
  drive: number;
  brake: number;
  /** Traction control and brakes that do not lock. */
  limit: boolean;
  /** The vessel's mass over the number of its wheels, kg. */
  mass: number;
  /** Compression of the axle's other wheel when the sub-step began, m; without one, 0. */
  pairTravel: number;
}

export interface WheelForce {
  /** Point of the contact, and the force there, N. Both zero in the air. */
  at: Vec3;
  force: Vec3;
  /** Load square to the ground, N, and how far the tyre is pressed in, m. */
  load: number;
  squash: number;
  /** Tread over the ground: over the speed round the wheel, and m/s. */
  slip: number;
  slide: number;
  /** Depth of the rut, m. */
  rut: number;
}
export const newWheelForce = (): WheelForce => ({ at: { x: 0, y: 0, z: 0 }, force: { x: 0, y: 0, z: 0 }, load: 0, squash: 0, slip: 0, slide: 0, rut: 0 });

/** The strut's up against the ground's (cosine): over the first it carries all, under the second nothing. The vehicle lies on its side then. */
const UPRIGHT = 0.5;
const FALLEN = 0.2;
/**
 * A tyre gives back less than it took: for each m/s it is pressed in it is this much stiffer, let out as much softer. With the strut at its
 * end nothing else would keep a vehicle that fell a metre from bouncing half of it back.
 */
const LOSS = 0.1;
const LOSS_MOST = 0.5;

const ask: TreadAsk = { load: 0, squash: 0, ahead: 0, side: 0, drive: 0, brake: 0, limit: false, mass: 0 };
const pull = newPull();

/**
 * `on` null: nothing within reach.
 *
 * The wheel stands where its strut meets the ground: `on.v` is the surface's velocity at that very point, and a car that leans tips over
 * its wheels as a real one does. What of the speed there presses the wheel in is taken off ALONG THE STRUT, so the rest is how the point
 * wanders over the ground, and a parked car that sways with a ship's deck does not walk.
 */
export function stepWheel(tyre: TyreDef, strut: StrutDef, place: WheelPlace, motion: WheelMotion, on: Footing | null, want: WheelAsk, s: WheelRows, i: number, h: number, out: WheelForce): WheelForce {
  const { up, heading } = place;
  const upright = on ? up.x * on.n.x + up.y * on.n.y + up.z * on.n.z : 0;
  const overlap = on && upright > FALLEN ? tyre.radius - on.distance : -1;
  if (!on || overlap <= 0) return hang(tyre, strut, want, s, i, h, out);

  const { hub } = place;
  const { n } = on;
  const { v, w } = motion;
  const at = out.at;
  at.x = hub.x - up.x * on.distance;
  at.y = hub.y - up.y * on.distance;
  at.z = hub.z - up.z * on.distance;
  let vx = v.x - on.v.x + w.y * at.z - w.z * at.y;
  let vy = v.y - on.v.y + w.z * at.x - w.x * at.z;
  let vz = v.z - on.v.z + w.x * at.y - w.y * at.x;
  // How fast the wheel is let out.
  const rise = (vx * n.x + vy * n.y + vz * n.z) / upright;
  vx -= rise * up.x;
  vy -= rise * up.y;
  vz -= rise * up.z;

  const stiffness = tyre.stiffness * (1 - clamp(LOSS * rise, -LOSS_MOST, LOSS_MOST));
  const was = s.travel[i]!;
  const travel = strutTravel(strut, stiffness, overlap, was, want.pairTravel, h);
  if (travel >= overlap) return hang(tyre, strut, want, s, i, h, out);
  s.travel[i] = travel;
  s.travelRate[i] = (travel - was) / h;
  // Pressed flat it pushes no harder: a hub under the ground is the chassis' to bring up, not the tyre's to throw.
  const squash = Math.min(overlap - travel, tyre.radius);
  const load = stiffness * squash * upright * Math.min(1, (upright - FALLEN) / (UPRIGHT - FALLEN));

  // Heading in the plane of the ground, and starboard of it.
  const nose = heading.x * n.x + heading.y * n.y + heading.z * n.z;
  let fx = heading.x - nose * n.x;
  let fy = heading.y - nose * n.y;
  let fz = heading.z - nose * n.z;
  const l = 1 / Math.sqrt(fx * fx + fy * fy + fz * fz);
  fx *= l;
  fy *= l;
  fz *= l;
  const rx = fy * n.z - fz * n.y;
  const ry = fz * n.x - fx * n.z;
  const rz = fx * n.y - fy * n.x;

  ask.load = load;
  ask.squash = squash;
  ask.ahead = vx * fx + vy * fy + vz * fz;
  ask.side = vx * rx + vy * ry + vz * rz;
  ask.drive = want.drive;
  ask.brake = want.brake;
  ask.limit = want.limit;
  ask.mass = want.mass;
  rollTread(tyre, on.ground, on.wet, s, i, ask, h, pull);

  out.force.x = load * n.x + pull.ahead * fx + pull.side * rx;
  out.force.y = load * n.y + pull.ahead * fy + pull.side * ry;
  out.force.z = load * n.z + pull.ahead * fz + pull.side * rz;
  out.load = load;
  out.squash = squash;
  out.slip = pull.slip;
  out.slide = pull.slide;
  out.rut = pull.rut;
  return out;
}

/** Clear of the ground: the strut goes to its end and the wheel turns freely. */
function hang(tyre: TyreDef, strut: StrutDef, want: WheelAsk, s: WheelRows, i: number, h: number, out: WheelForce): WheelForce {
  const was = s.travel[i]!;
  const travel = strutTravel(strut, 0, 0, was, want.pairTravel, h);
  s.travel[i] = travel;
  s.travelRate[i] = (travel - was) / h;
  spinFree(tyre, s, i, want.drive, want.brake, h);
  out.at.x = out.at.y = out.at.z = out.force.x = out.force.y = out.force.z = 0;
  out.load = out.squash = out.slip = out.slide = out.rut = 0;
  return out;
}
