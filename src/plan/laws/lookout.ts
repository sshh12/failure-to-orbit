/**
 * WHAT IS IN THE WAY of something that rolls along a line: the boxes of craft and people against the strip its own body passes over. What
 * goes is where it is now and where it will be in a moment; what is over its head or under its wheels is not in the way.
 */
import type { SeenThing } from '@/core/contracts/plan';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { endOf, type Flat, placeOn, type Track } from './path';

/** How a body lies and turns. */
export interface Body {
  turned: Quat;
  spin: Vec3;
  nose: Vec3;
  /** Of its axle, in the axes that turn with its body. */
  axle: Vec3;
}

export interface Lane {
  track: Track;
  /** m along it: where its axle is, and as far as it is looked. */
  from: number;
  to: number;
  /** m from its axle to its end in front as it goes, and to the other; half its width; from the ground up to its axle. */
  before: number;
  after: number;
  half: number;
  over: number;
}

/** m of room it wants to each side; beside what it stands next to already it only goes by. */
const ROOM = 0.4;
const ROOM_OF_PEOPLE = 1.2;
const BESIDE = 0.05;
/** m between two places that are looked at. */
const PITCH = 1;
/** s ahead for what goes; slower than this, m/s, it stands. */
const SOON = [0, 1, 2] as const;
const STANDS = 0.2;
/** m over the ground from which something is in the way, and up to which. */
const LOW = 0.2;
const HIGH = 2.5;

interface Shape {
  ring: Flat[];
  room: number;
  low: number;
  high: number;
}

/** m along the line at which its axle is when its front comes to the first thing; null: the way is free. */
export function firstMet(things: Iterable<SeenThing>, body: Body, lane: Lane): number | null {
  const { track, from, to, before, after, half, over } = lane;
  const length = endOf(track);
  /** (Seen from above its front is as round as it is wide.) */
  const front = Math.max(0, before - half);
  const origin = placeOn(track, from).p;
  const up = v3.normalize(origin);
  const ahead = v3.normalize(v3.reject(body.nose, up));
  const right = v3.cross(ahead, up);
  const flat = (p: Vec3): Flat => {
    const d = v3.sub(p, origin);
    return [v3.dot(d, right), v3.dot(d, ahead)];
  };
  const shapes: Shape[] = [];
  for (const thing of things) {
    const r = quat.rotateInv(body.turned, thing.r);
    const q = quat.mul(quat.conj(body.turned), thing.q);
    const v = v3.reject(quat.rotateInv(body.turned, v3.sub(thing.v, v3.cross(body.spin, thing.r))), up);
    const corners = [...cornersOf(thing.box, q)].map((c) => v3.add(r, c));
    // (Over the ground it stands on itself: that is where it is, whatever the line has for it.)
    const heights = corners.map((c) => v3.dot(v3.sub(c, body.axle), up) + over);
    const ring = hull(corners.map(flat));
    const go: Flat = [v3.dot(v, right), v3.dot(v, ahead)];
    // (What is where it is itself rides on it, or is gone over already.)
    const own: Flat[] = [[-half, -after], [half, -after], [half, before], [-half, before]];
    const middle: Flat = [ring.reduce((sum, c) => sum + c[0], 0) / ring.length, ring.reduce((sum, c) => sum + c[1], 0) / ring.length];
    if (inside(own, middle)) continue;
    for (const t of Math.hypot(...go) < STANDS ? [0] : SOON) shapes.push({ ring: ring.map(([x, y]): Flat => [x + go[0] * t, y + go[1] * t]), room: thing.person ? ROOM_OF_PEOPLE : ROOM, low: Math.min(...heights), high: Math.max(...heights) });
  }
  if (shapes.length === 0) return null;
  // (Beyond the end of its line its nose goes straight on.)
  const beyond = v3.normalize(v3.sub(placeOn(track, length).p, placeOn(track, Math.max(0, length - PITCH)).p));
  const at = (s: number): Vec3 => (s <= length ? placeOn(track, s).p : v3.addScaled(placeOn(track, length).p, beyond, s - length));
  let was = flat(at(from));
  for (let s = from; s < to + front; s += PITCH) {
    const p = at(Math.min(s + PITCH, to + front));
    const is = flat(p);
    const climb = v3.dot(v3.sub(p, origin), up);
    const isOwn = s < from + front;
    for (const { ring, room, low, high } of shapes) if (high > climb + LOW && low < climb + HIGH && apart(ring, was, is) < half + (isOwn ? BESIDE : room)) return Math.max(from, s - front);
    was = is;
  }
  return null;
}

function* cornersOf({ at, half }: SeenThing['box'], q: Quat): Iterable<Vec3> {
  for (let i = 0; i < 8; i++) yield quat.rotate(q, { x: at[0] + (i & 1 ? half[0] : -half[0]), y: at[1] + (i & 2 ? half[1] : -half[1]), z: at[2] + (i & 4 ? half[2] : -half[2]) });
}

const side = (a: Flat, b: Flat, c: Flat): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** The outline of some points, counter-clockwise. */
function hull(points: readonly Flat[]): Flat[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (all: readonly Flat[]): Flat[] => {
    const out: Flat[] = [];
    for (const p of all) {
      while (out.length > 1 && side(out[out.length - 2]!, out[out.length - 1]!, p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

const inside = (ring: readonly Flat[], p: Flat): boolean => ring.every((a, i) => side(a, ring[(i + 1) % ring.length]!, p) >= 0);

function toLine(p: Flat, a: Flat, b: Flat): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const l = dx * dx + dy * dy;
  const t = l === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l));
  return Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]);
}

/** m between an outline and a stretch of a line. */
function apart(ring: readonly Flat[], a: Flat, b: Flat): number {
  if (inside(ring, a) || inside(ring, b)) return 0;
  let least = Infinity;
  ring.forEach((c, i) => {
    const d = ring[(i + 1) % ring.length]!;
    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) least = 0;
    least = Math.min(least, toLine(a, c, d), toLine(b, c, d), toLine(c, a, b), toLine(d, a, b));
  });
  return least;
}
