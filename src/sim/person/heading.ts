/**
 * WHERE A PERSON LOOKS. The hand sends running totals, never a direction, so the look has to be tied to the frame: heading 0 is a
 * fixed axis of the frame laid into the plane of the person's up, and `base` takes up the difference whenever frame or up change.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { Person } from '@/core/contracts/person';
import type { Vec3 } from '@/core/math/vec3';
import { sinCos, stepsOf, TURN, turned, type SinCos } from './turns';

/** Right, forward and up of heading 0: a right-handed set of axes, in the frame. */
export interface Upright {
  right: Vec3;
  ahead: Vec3;
  up: Vec3;
}

/** An axis this near to the person's up says nothing about directions around it. */
const TOO_STEEP = 0.9;
/** The spin axis is north wherever there is a north. */
const AT_THE_POLE = 0.999999;
/** Cosine of the turn of the up in one step, half a degree, below which the heading is simply kept. */
const SWAYING = 0.99996192;

/** The axis of the frame that heading 0 follows. */
function zeroAxis(ref: FrameRef, up: Vec3): 'x' | 'y' | 'z' {
  if (ref.kind === 'part') return Math.abs(up.y) > TOO_STEEP ? 'z' : 'y';
  return Math.abs(up.z) > (ref.kind === 'body' ? AT_THE_POLE : TOO_STEEP) ? 'x' : 'z';
}

/** The axes of heading 0 in a frame, for an up. */
export function uprightIn(ref: FrameRef, up: Vec3): Upright {
  const axis = zeroAxis(ref, up);
  const ax = axis === 'x' ? 1 : 0;
  const ay = axis === 'y' ? 1 : 0;
  const az = axis === 'z' ? 1 : 0;
  const k = ax * up.x + ay * up.y + az * up.z;
  const x = ax - k * up.x;
  const y = ay - k * up.y;
  const z = az - k * up.z;
  const l = Math.sqrt(x * x + y * y + z * z);
  const ahead = { x: x / l, y: y / l, z: z / l };
  return { ahead, up, right: { x: ahead.y * up.z - ahead.z * up.y, y: ahead.z * up.x - ahead.x * up.z, z: ahead.x * up.y - ahead.y * up.x } };
}

/** Heading in steps of 2 pi/65536, clockwise from above from the frame's zero direction. */
export const headingOf = (p: Person): number => (p.base + p.seenTurn) & (TURN - 1);

const sc: SinCos = { s: 0, c: 1 };

/** Unit vector ahead of the person, level with their feet, in the frame. */
export function facing(p: Person): Vec3 {
  const u = uprightIn(p.frame, p.up);
  sinCos(headingOf(p), sc);
  return { x: u.ahead.x * sc.c + u.right.x * sc.s, y: u.ahead.y * sc.c + u.right.y * sc.s, z: u.ahead.z * sc.c + u.right.z * sc.s };
}

/** Take in the hand's running totals. The head goes from straight down to straight up and stays there however far the hand goes on. */
export function look(p: Person, turn: number, tilt: number): void {
  p.seenTurn = turn & (TURN - 1);
  p.pitch = Math.max(-32767, Math.min(32767, p.pitch + 2 * turned(p.seenTilt, tilt)));
  p.seenTilt = tilt & (TURN - 1);
}

/** Set `base` so that the person looks along `ahead` (frame axes, any length; what of it is along their up is left out). */
export function faceAlong(p: Person, ahead: Vec3): void {
  const u = uprightIn(p.frame, p.up);
  const c = ahead.x * u.ahead.x + ahead.y * u.ahead.y + ahead.z * u.ahead.z;
  const s = ahead.x * u.right.x + ahead.y * u.right.y + ahead.z * u.right.z;
  if (c * c + s * s < 1e-12) return;
  p.base = (stepsOf(s, c) - p.seenTurn) & (TURN - 1);
}

/** Another up in the same frame: the look stays where it was. A change that no sole could feel is left out, so that who stands still stays the same to the bit. */
export function setUp(p: Person, up: Vec3): void {
  const x = up.x - p.up.x;
  const y = up.y - p.up.y;
  const z = up.z - p.up.z;
  if (x * x + y * y + z * z < 1e-12) return;
  // While the up only sways, the heading stays the same number, as on a compass: a whole step chosen anew thirty times a second would
  // wander by a degree in ten minutes.
  const sways = up.x * p.up.x + up.y * p.up.y + up.z * p.up.z > SWAYING && zeroAxis(p.frame, up) === zeroAxis(p.frame, p.up);
  const ahead = sways ? null : facing(p);
  p.up = up;
  if (ahead) faceAlong(p, ahead);
}
