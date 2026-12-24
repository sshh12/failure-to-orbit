/**
 * WHAT A STEP SOLVES FOR AND DOES NOT PUSH WITH: a torque that grows with the rate it brakes, and the water that moves with a
 * hull. As forces of their own both throw a light body about (the damping of a small wing in fast air turns its rate round
 * within a step; the water a ship lifts outweighs the ship). Here the step is solved with them inside, and what comes of it is
 * handed back as the force and torque under which a body of the vessel's own mass and inertia moves so.
 */
import type { AddedMass } from './kind';
import type { Vec3 } from '@/core/math/vec3';

/** What is added to the forces of the step: VES, about the centre of mass. */
export const reaction = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0 };

/** Solve a symmetric 3 x 3 system given as xx, yy, zz, xy, xz, yz. */
const solved: Vec3 = { x: 0, y: 0, z: 0 };
function solve(xx: number, yy: number, zz: number, xy: number, xz: number, yz: number, x: number, y: number, z: number): Vec3 {
  const cxx = yy * zz - yz * yz;
  const cxy = xz * yz - xy * zz;
  const cxz = xy * yz - xz * yy;
  const det = xx * cxx + xy * cxy + xz * cxz;
  solved.x = (cxx * x + cxy * y + cxz * z) / det;
  solved.y = (cxy * x + (xx * zz - xz * xz) * y + (xy * xz - xx * yz) * z) / det;
  solved.z = (cxz * x + (xy * xz - xx * yz) * y + (xx * yy - xy * xy) * z) / det;
  return solved;
}

/**
 * The torque of a damping `d` (N m s about the vessel's axes) over `h` seconds, under the torque `t` of everything else, into
 * `reaction`: the rate at the end of the step is what it brakes. `i`: xx, yy, zz, xy, xz, yz about the centre of mass.
 */
export function dampRate(i: readonly number[], wx: number, wy: number, wz: number, tx: number, ty: number, tz: number, dx: number, dy: number, dz: number, h: number, added?: Vec3, munk = 0): void {
  const xx = i[0]! + (added?.x ?? 0);
  const yy = i[1]! + (added?.y ?? 0);
  const zz = i[2]! + (added?.z ?? 0);
  const xy = i[3]!;
  const xz = i[4]!;
  const yz = i[5]!;
  const Lx = xx * wx + xy * wy + xz * wz;
  const Ly = xy * wx + yy * wy + yz * wz;
  const Lz = xz * wx + yz * wy + zz * wz;
  const end = solve(xx + h * dx, yy + h * dy, zz + h * dz, xy, xz, yz, Lx + h * (tx - (wy * Lz - wz * Ly)), Ly + h * (ty - (wz * Lx - wx * Lz)), Lz + h * (tz - munk - (wx * Ly - wy * Lx)));
  reaction.tx = -dx * end.x;
  reaction.ty = -dy * end.y;
  reaction.tz = -dz * end.z;
  if (added === undefined) return;
  // The turning water's share: its own rate of change, and what its momentum asks for in turning axes.
  reaction.tx -= (added.x * (end.x - wx)) / h + (wy * added.z * wz - wz * added.y * wy);
  reaction.ty -= (added.y * (end.y - wy)) / h + (wz * added.x * wx - wx * added.z * wz);
  reaction.tz -= (added.z * (end.z - wz)) / h + (wx * added.y * wy - wy * added.x * wx) + munk;
}

/**
 * Kirchhoff's equations with a diagonal added mass, for a step of `h` seconds: `f` and `t` are all that acts but the weight,
 * `g` the gravity, `v` and `w` the motion against the water, all in the vessel's axes. The turning moment of a drifting hull is
 * taken about z alone, the upright axis of all that floats: in trim the hull's own stations hold it. (A contact's push is
 * short: it finds the vessel's own mass, and is not in `f`.)
 */
export function moveWithWater(mass: number, i: readonly number[], added: AddedMass, g: Vec3, v: Vec3, w: Vec3, f: Vec3, t: Vec3, d: Vec3, h: number): void {
  const a = added.linear;
  const wx = a.x * v.x;
  const wy = a.y * v.y;
  const wz = a.z * v.z;
  const px = wx + mass * v.x;
  const py = wy + mass * v.y;
  const pz = wz + mass * v.z;
  reaction.fx = -(a.x * (f.x + mass * g.x - (w.y * pz - w.z * py))) / (mass + a.x) - (w.y * wz - w.z * wy);
  reaction.fy = -(a.y * (f.y + mass * g.y - (w.z * px - w.x * pz))) / (mass + a.y) - (w.z * wx - w.x * wz);
  reaction.fz = -(a.z * (f.z + mass * g.z - (w.x * py - w.y * px))) / (mass + a.z) - (w.x * wy - w.y * wx);
  dampRate(i, w.x, w.y, w.z, t.x, t.y, t.z, d.x, d.y, d.z, h, added.angular, v.x * wy - v.y * wx);
}
