/**
 * THE HULL'S OWN AXES, and the one place that turns them into the vessel's. A ship is reckoned with x ahead, y to port, z up:
 * surge u, sway v, heave w; roll p (starboard down), pitch q (bow down), yaw r (to port). The vessel's axes are x to starboard,
 * y ahead, z up. Points, forces and torques all turn alike: ahead = y, port = -x.
 */
import type { Vec3 } from '@/core/math/vec3';

/** Force (N) and torque about the centre of mass (N m) in the vessel's axes. Everything that pushes a hull adds to one. */
export interface HullForce {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
}

/** Speeds in the hull's axes, m/s and rad/s. */
export interface HullSpeeds {
  u: number;
  v: number;
  w: number;
  p: number;
  q: number;
  r: number;
}

export function hullSpeeds(v: Vec3, w: Vec3, out: HullSpeeds): HullSpeeds {
  out.u = v.y;
  out.v = -v.x;
  out.w = v.z;
  out.p = w.y;
  out.q = -w.x;
  out.r = w.z;
  return out;
}

/** Of a vector in the vessel's axes: how far ahead and how far to port. (Up is z in both.) */
export const ahead = (a: Vec3): number => a.y;
export const port = (a: Vec3): number => -a.x;

/** Adds a force X, Y, Z and a torque K, M, N in the hull's axes. */
export function addForce(out: HullForce, X: number, Y: number, Z: number, K: number, M: number, N: number): void {
  out.fx -= Y;
  out.fy += X;
  out.fz += Z;
  out.tx -= M;
  out.ty += K;
  out.tz += N;
}

/** Adds a force that acts at a point `lx` ahead, `ly` to port and `lz` over the centre of mass. */
export function addForceAt(out: HullForce, X: number, Y: number, Z: number, lx: number, ly: number, lz: number): void {
  addForce(out, X, Y, Z, ly * Z - lz * Y, lz * X - lx * Z, lx * Y - ly * X);
}
