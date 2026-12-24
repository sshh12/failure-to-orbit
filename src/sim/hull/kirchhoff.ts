/**
 * THE WATER THAT MOVES WITH A HULL. A ship that speeds up takes half her weight and more of water along: as a force of its own
 * (added mass times the acceleration just measured) it makes the step blow up, for in heave it outweighs the ship. So the step
 * is solved for ship and water together (Kirchhoff's equations with a diagonal added mass), and the water's part of the answer
 * is handed back as a force: a body of the ship's own mass and inertia under it moves as the two of them do, in whatever frame
 * it is integrated.
 */
import type { AddedMass } from './build';
import type { HullForce } from './axes';
import type { HullMotion } from './forces';

/**
 * Turns `f`, all that acts on the ship but her weight, into what is left for her when the water has taken its part. `share`: how
 * much of her is in the water (`hullForces`). `inertia`: xx, yy, zz, xy, xz, yz about the centre of mass (`MassProps.i`).
 * To be asked once a tick, after every other force and before the step. Contacts need no share of the water: they are short.
 */
export function shareWithWater(added: AddedMass, share: number, mass: number, inertia: readonly number[], at: HullMotion, f: HullForce): void {
  const { v, w, up } = at;
  const ax = added.linear.x * share;
  const ay = added.linear.y * share;
  const az = added.linear.z * share;
  // Momentum of the water alone, and of both.
  const wx = ax * v.x;
  const wy = ay * v.y;
  const wz = az * v.z;
  const px = wx + mass * v.x;
  const py = wy + mass * v.y;
  const pz = wz + mass * v.z;
  const weight = mass * at.gravity;
  const dvx = (f.fx - weight * up.x - (w.y * pz - w.z * py)) / (mass + ax);
  const dvy = (f.fy - weight * up.y - (w.z * px - w.x * pz)) / (mass + ay);
  const dvz = (f.fz - weight * up.z - (w.x * py - w.y * px)) / (mass + az);
  f.fx -= ax * dvx + (w.y * wz - w.z * wy);
  f.fy -= ay * dvy + (w.z * wx - w.x * wz);
  f.fz -= az * dvz + (w.x * wy - w.y * wx);

  const jx = added.angular.x * share;
  const jy = added.angular.y * share;
  const jz = added.angular.z * share;
  const xx = inertia[0]! + jx;
  const yy = inertia[1]! + jy;
  const zz = inertia[2]! + jz;
  const xy = inertia[3]!;
  const xz = inertia[4]!;
  const yz = inertia[5]!;
  const hx = xx * w.x + xy * w.y + xz * w.z;
  const hy = xy * w.x + yy * w.y + yz * w.z;
  const hz = xz * w.x + yz * w.y + zz * w.z;
  // The turning moment of a drifting hull. In yaw alone: in pitch the damping by station, along the hull's own upright axis,
  // holds the lift of her trim already.
  const drift = v.x * wy - v.y * wx;
  const tx = f.tx - (w.y * hz - w.z * hy);
  const ty = f.ty - (w.z * hx - w.x * hz);
  const tz = f.tz - (w.x * hy - w.y * hx) - drift;
  const cxx = yy * zz - yz * yz;
  const cxy = xz * yz - xy * zz;
  const cxz = xy * yz - xz * yy;
  const det = xx * cxx + xy * cxy + xz * cxz;
  const dwx = (cxx * tx + cxy * ty + cxz * tz) / det;
  const dwy = (cxy * tx + (xx * zz - xz * xz) * ty + (xy * xz - xx * yz) * tz) / det;
  const dwz = (cxz * tx + (xy * xz - xx * yz) * ty + (xx * yy - xy * xy) * tz) / det;
  f.tx -= jx * dwx + (w.y * jz * w.z - w.z * jy * w.y);
  f.ty -= jy * dwy + (w.z * jx * w.x - w.x * jz * w.z);
  f.tz -= jz * dwz + (w.x * jy * w.y - w.y * jx * w.x) + drift;
}
