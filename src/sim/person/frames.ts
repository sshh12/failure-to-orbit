/**
 * A person's state is told by somebody who rides what they stand on. This file carries it through free flight in a frame that
 * moves, turns and shakes, and from one frame to the next, without ever subtracting two far places.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { Person } from '@/core/contracts/person';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { faceAlong, facing } from './heading';

export function sameFrame(a: FrameRef, b: FrameRef): boolean {
  if (a.kind === 'part') return b.kind === 'part' && a.craft === b.craft && a.part === b.part && (a.joint ?? '') === (b.joint ?? '');
  return a.kind === b.kind && a.body === (b as { body: string }).body;
}

/** A point of the frame in island axes. */
export const placeIn = (f: FrameState, p: Vec3): Vec3 => v3.add(f.o, quat.rotate(f.r, p));
/** Velocity in island axes of something at `p` that moves at `v` for somebody in the frame. */
export const speedIn = (f: FrameState, p: Vec3, v: Vec3): Vec3 => v3.add(f.v, quat.rotate(f.r, v3.add(v, v3.cross(f.w, p))));

/** How a frame moves for somebody who rides another: velocity at `p` (a place in `me`), and turning rate, both in the axes of `me`. */
export function passing(other: FrameState, me: FrameState, p: Vec3): { v: Vec3; w: Vec3 } {
  // From the difference of the origins: two far places are subtracted once, at the same instant, and not their products with a rate.
  const arm = v3.add(v3.sub(me.o, other.o), quat.rotate(me.r, p));
  const there = v3.add(other.v, v3.cross(quat.rotate(other.r, other.w), arm));
  return {
    v: v3.sub(quat.rotateInv(me.r, v3.sub(there, me.v)), v3.cross(me.w, p)),
    w: v3.sub(quat.rotateInv(me.r, quat.rotate(other.r, other.w)), me.w),
  };
}

/**
 * Free flight over `dt` between two states of the frame, for whatever the frame does in between: every bump, burn and turn is in the
 * difference of the two states. `gravity` is the mean over the flight, island axes.
 */
export function fly(p: Vec3, v: Vec3, a: FrameState, b: FrameState, gravity: Vec3, dt: number): { p: Vec3; v: Vec3 } {
  const u = speedIn(a, p, v);
  const way = v3.sub(v3.addScaled(v3.scale(u, dt), gravity, (dt * dt) / 2), v3.sub(b.o, a.o));
  const p1 = quat.rotateInv(b.r, v3.add(quat.rotate(a.r, p), way));
  const v1 = quat.rotateInv(b.r, v3.sub(v3.addScaled(u, gravity, dt), b.v));
  return { p: p1, v: v3.sub(v1, v3.cross(b.w, p1)) };
}

/**
 * The same of what is let go at rest at `p`, as what pulls it through the frame, m/s^2; `gravity` at a place in island axes, at the
 * beginning of the step or at its end. Every sum is taken as `fly` takes it, to the last bit, and each turn once: this is asked of
 * everybody who sits in something, thirty times a second.
 */
export function pullAtRest(p: Vec3, a: FrameState, b: FrameState, gravity: (at: Vec3, end: boolean) => Vec3, dt: number): Vec3 {
  const arm = quat.rotate(a.r, p);
  const round = quat.rotate(a.r, v3.cross(a.w, p));
  const ux = a.v.x + round.x;
  const uy = a.v.y + round.y;
  const uz = a.v.z + round.z;
  const at = { x: a.o.x + arm.x, y: a.o.y + arm.y, z: a.o.z + arm.z };
  const g0 = gravity(at, false);
  const g1 = gravity({ x: at.x + ux * dt, y: at.y + uy * dt, z: at.z + uz * dt }, true);
  const gx = (g0.x + g1.x) * 0.5;
  const gy = (g0.y + g1.y) * 0.5;
  const gz = (g0.z + g1.z) * 0.5;
  const half = (dt * dt) / 2;
  const to = quat.rotateInv(b.r, { x: arm.x + (ux * dt + gx * half - (b.o.x - a.o.x)), y: arm.y + (uy * dt + gy * half - (b.o.y - a.o.y)), z: arm.z + (uz * dt + gz * half - (b.o.z - a.o.z)) });
  const v = quat.rotateInv(b.r, { x: ux + gx * dt - b.v.x, y: uy + gy * dt - b.v.y, z: uz + gz * dt - b.v.z });
  const { w } = b;
  const per = 1 / dt;
  return { x: (v.x - (w.y * to.z - w.z * to.y)) * per, y: (v.y - (w.z * to.x - w.x * to.z)) * per, z: (v.z - (w.x * to.y - w.y * to.x)) * per };
}

/** Put a person into another frame at one instant. Nothing moves: place, velocity, up and look are the same directions in space. */
export function handOver(p: Person, to: FrameRef, from: FrameState, into: FrameState): void {
  const place = placeIn(from, p.p);
  const speed = speedIn(from, p.p, p.v);
  const turn = quat.mul(quat.conj(into.r), from.r);
  const ahead = quat.rotate(turn, facing(p));
  const at = quat.rotateInv(into.r, v3.sub(place, into.o));
  const up = quat.rotate(turn, p.up);
  const l = Math.sqrt(v3.lenSq(up));
  p.frame = to;
  p.p = at;
  p.v = v3.sub(quat.rotateInv(into.r, v3.sub(speed, into.v)), v3.cross(into.w, at));
  p.up = v3.scale(up, 1 / l);
  if (p.q) p.q = quat.mul(turn, p.q);
  faceAlong(p, ahead);
}

/** What somebody in the air is near. Lengths in m; places in the axes of `ref`, at the end of the step. */
export interface Neighbourhood {
  /** How far a place is outside the envelope of the craft of `ref`; 0 inside. */
  outside(ref: FrameRef, at: Vec3): number;
  /** The nearest craft whose envelope holds the place, or is no farther from it than `reach`, m. */
  craftAt(ref: FrameRef, at: Vec3, reach?: number): FrameRef | null;
  /**
   * Height over ground or sea, and whether there is air. Where the ground is not known (`SupportWorld.ground` is false: not loaded, or far
   * below) the height over the highest it can be, so never more than the truth; infinite over a body without a surface.
   */
  height(ref: FrameRef, at: Vec3): { ground: number; air: boolean };
}

/** Leaving a craft's envelope by this much ends its hold on whoever fell or jumped from it, m: more than the reach of coming back in one step. */
const CLEAR = 5;
/** Under this height over ground without air a person belongs to the ground, m. */
const LOW = 300;

/** So near to ground, sea or air that whoever has no floor falls there. */
export const falling = (h: ReturnType<Neighbourhood['height']>): boolean => h.air || h.ground < LOW;

/** The frame of somebody without a floor: their old craft while they are about it, then the craft they are at, else the ground or free space. */
export function frameOfTheLoose(p: Person, near: Neighbourhood, body: string): FrameRef {
  if (p.frame.kind === 'part' && near.outside(p.frame, p.p) <= CLEAR) return p.frame;
  const craft = near.craftAt(p.frame, p.p);
  if (craft) return craft;
  const h = near.height(p.frame, p.p);
  // Twice the height to leave the ground, so that nobody goes to and fro at the border.
  const low = p.frame.kind === 'body' ? 2 * LOW : LOW;
  return { kind: h.air || h.ground < low ? 'body' : 'orbit', body };
}
