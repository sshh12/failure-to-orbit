/**
 * WHAT A STATE BECOMES IN ANOTHER FRAME, and what flies free in a frame that moves. The deck of a ship under way is as good a
 * floor as the ground: a jump on it lands where it should, because its step is taken in the deck's own axes from differences,
 * never from a position on the planet.
 *
 * With O, R, V, w of the frame and p, q, v of the thing:  X = O + R p,  U = V + R (v + w x p),  Q = R q.
 */
import type { FrameState, Motion, Pose } from '@/core/contracts/frames';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';

/** A thing in island axes; `w` in its own axes, against the stars. */
export interface IslandMotion {
  x: Vec3;
  q: Quat;
  u: Vec3;
  w: Vec3;
}

export const pointToIsland = (f: FrameState, p: Vec3): Vec3 => v3.add(f.o, quat.rotate(f.r, p));
export const pointFromIsland = (f: FrameState, x: Vec3): Vec3 => quat.rotateInv(f.r, v3.sub(x, f.o));

/** Velocity in island axes of a point that rides the frame at `p` and moves in it with `v`. */
export const velocityToIsland = (f: FrameState, p: Vec3, v: Vec3): Vec3 => v3.add(f.v, quat.rotate(f.r, v3.add(v, v3.cross(f.w, p))));
export const velocityFromIsland = (f: FrameState, p: Vec3, u: Vec3): Vec3 => v3.sub(quat.rotateInv(f.r, v3.sub(u, f.v)), v3.cross(f.w, p));

export function toIsland(f: FrameState, m: Motion): IslandMotion {
  return { x: pointToIsland(f, m.p), q: quat.normalize(quat.mul(f.r, m.q)), u: velocityToIsland(f, m.p, m.v), w: v3.add(m.w, quat.rotateInv(m.q, f.w)) };
}

export function fromIsland(f: FrameState, m: IslandMotion): Motion {
  const p = pointFromIsland(f, m.x);
  const q = quat.normalize(quat.mul(quat.conj(f.r), m.q));
  return { p, q, v: velocityFromIsland(f, p, m.u), w: v3.sub(m.w, quat.rotateInv(q, f.w)) };
}

/** Hand-over: the same thing at the same instant, told in another frame. Nothing is felt at it. */
export function between(from: FrameState, to: FrameState, m: Motion): Motion {
  // The two origins are taken from each other first: they may be thousands of kilometres from the island's, and close to each other.
  const o = v3.sub(from.o, to.o);
  const p = quat.rotateInv(to.r, v3.add(o, quat.rotate(from.r, m.p)));
  const q = quat.normalize(quat.mul(quat.conj(to.r), quat.mul(from.r, m.q)));
  const u = v3.add(v3.sub(from.v, to.v), quat.rotate(from.r, v3.add(m.v, v3.cross(from.w, m.p))));
  return { p, q, v: v3.sub(quat.rotateInv(to.r, u), v3.cross(to.w, p)), w: v3.sub(v3.add(m.w, quat.rotateInv(m.q, from.w)), quat.rotateInv(q, to.w)) };
}

/** The frame of something that rides in a frame: a lift on a ship, a jeep on the lift. */
export function carried(f: FrameState, m: Motion): FrameState {
  const i = toIsland(f, m);
  return { o: i.x, r: i.q, v: i.u, w: i.w };
}

/** Turning rate in the frame's axes from its attitudes `dt` seconds apart: how it really turns, whatever rate it is said to have. */
export const turnRate = (r0: Quat, r1: Quat, dt: number): Vec3 => v3.scale(quat.toRotVec(quat.mul(quat.conj(r0), r1)), 1 / dt);

/**
 * A frame that is known by where it stands at instants `h` apart (a formula of time, a hold, a sample): its state at the middle one.
 */
export function stateOfPoses(before: Pose, now: Pose, after: Pose, h: number): FrameState {
  return { o: now.p, r: now.q, v: v3.scale(v3.sub(after.p, before.p), 0.5 / h), w: turnRate(before.q, after.q, 2 * h) };
}

/** Gravity at the frame's origin at both ends of the step. */
export interface FrameGravity {
  g0: Vec3;
  g1: Vec3;
  /** Of the body that pulls, m^3/s^2, where its pull differs over the frame: far out in a long craft, or on a tether. */
  tide?: { mu: number; centre: Vec3 };
}

/**
 * FREE FLIGHT over `dt` of what is at `p` with `v` in a frame that goes from `f0` to `f1`: no floor, no air. Exact for a pull that
 * does not change in the step, whatever the frame does; both ends of gravity are taken, or a floater in orbit drifts away.
 */
export function freeFlight(f0: FrameState, f1: FrameState, p: Vec3, v: Vec3, g: FrameGravity, dt: number): { p: Vec3; v: Vec3 } {
  const d = quat.rotate(f0.r, p);
  // Everything against the frame's own velocity: small numbers only.
  const u = quat.rotate(f0.r, v3.add(v, v3.cross(f0.w, p)));
  const pull = v3.scale(v3.add(g.g0, g.g1), 0.5);
  if (g.tide) {
    const arm = v3.sub(f0.o, g.tide.centre);
    const r = v3.len(arm);
    const e = v3.scale(arm, 1 / r);
    const k = g.tide.mu / (r * r * r);
    pull.x += k * (3 * v3.dot(e, d) * e.x - d.x);
    pull.y += k * (3 * v3.dot(e, d) * e.y - d.y);
    pull.z += k * (3 * v3.dot(e, d) * e.z - d.z);
  }
  const went = v3.sub(v3.sub(f1.o, f0.o), v3.scale(f0.v, dt));
  const p1 = quat.rotateInv(f1.r, v3.add(d, v3.sub(v3.addScaled(v3.scale(u, dt), pull, (dt * dt) / 2), went)));
  const u1 = v3.sub(v3.addScaled(u, pull, dt), v3.sub(f1.v, f0.v));
  return { p: p1, v: v3.sub(quat.rotateInv(f1.r, u1), v3.cross(f1.w, p1)) };
}

/** How what is let go at rest at `p` begins to move in the frame, m/s^2: weight as it is felt there. Who stands feels the opposite. */
export function feltPull(f0: FrameState, f1: FrameState, p: Vec3, g: FrameGravity, dt: number): Vec3 {
  return v3.scale(freeFlight(f0, f1, p, v3.zero(), g, dt).v, 1 / dt);
}
