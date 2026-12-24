/**
 * A SHIP ALONG A PIER. The pier's fenders are bodies on a line at the water; the ship leans on them with the flat side of her
 * waterline box, each a damped spring with friction along the hull. (Walls and corners are the solver's; these are soft and
 * keep her off them.) When she lies along enough of them, still and straight, her lines may be made fast.
 */
import type { FenderModuleDef } from '@/core/contracts/machines';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import type { HullForce } from './axes';
import type { Hull } from './build';
import type { HullMotion } from './forces';

/** A pier's line of fenders as the ship sees it: its ends from her centre of mass, in the vessel's axes, on the ships' side. */
export interface FenderLine {
  a: Vec3;
  b: Vec3;
}

/** Friction of a hull on a fender, and the sliding speed at which it is whole, m/s: under it the hull creeps instead of shaking. */
const RUB = 0.3;
const RUB_SPEED = 0.02;
/** Her side is straight for this share of the length; past it the hull turns away from the pier. */
const STRAIGHT = 0.8;

/** How far fender `i` stands off her side (negative: pressed), or null when it stands past the straight of it. */
function standOff(hull: Hull, at: HullMotion, line: FenderLine, count: number, i: number): number | null {
  const t = (i + 0.5) / count;
  const { waterline } = at;
  const y = line.a.y + (line.b.y - line.a.y) * t - waterline.y;
  if (Math.abs(y) > 0.5 * STRAIGHT * hull.def.waterline.length) return null;
  const x = line.a.x + (line.b.x - line.a.x) * t - waterline.x;
  return Math.abs(x) - 0.5 * hull.def.waterline.beam;
}

/**
 * Adds the push of every fender of a line and writes how far each is pressed, m, into `pressed`. True = one is pressed harder than
 * it stands: it gives no more than that.
 */
export function fenderForces(hull: Hull, at: HullMotion, line: FenderLine, def: Pick<FenderModuleDef, 'count' | 'k' | 'damping' | 'max'>, out: HullForce, pressed: number[]): boolean {
  const { v, w, waterline } = at;
  const damping = 2 * def.damping * Math.sqrt((def.k * (hull.mass + hull.added.linear.x)) / def.count);
  // The pier's side of her: the same for all of the line, so that a fender under her keel does not push her off the wrong way.
  const side = line.a.x + line.b.x > 2 * waterline.x ? 1 : -1;
  const px = waterline.x + side * 0.5 * hull.def.waterline.beam;
  const pz = waterline.z;
  let over = false;
  for (let i = 0; i < def.count; i++) {
    const off = standOff(hull, at, line, def.count, i);
    pressed[i] = off === null || off >= 0 ? 0 : -off;
    if (pressed[i] === 0) continue;
    const py = line.a.y + ((line.b.y - line.a.y) * (i + 0.5)) / def.count;
    // Her side at the fender moves at v + w x p.
    const into = side * (v.x + w.y * pz - w.z * py);
    const vy = v.y + w.z * px - w.x * pz;
    const vz = v.z + w.x * py - w.y * px;
    const wanted = def.k * pressed[i]! + damping * into;
    over ||= wanted > def.max;
    const push = Math.min(Math.max(wanted, 0), def.max);
    const rub = (-RUB * push) / Math.max(Math.hypot(vy, vz), RUB_SPEED);
    const fx = -side * push;
    const fy = rub * vy;
    const fz = rub * vz;
    out.fx += fx;
    out.fy += fy;
    out.fz += fz;
    out.tx += py * fz - pz * fy;
    out.ty += pz * fx - px * fz;
    out.tz += px * fy - py * fx;
  }
  return over;
}

/** How she lies to a line of fenders: how many stand along her side, the widest gap among them, m, and her angle to it, rad. */
export interface Alongside {
  fenders: number;
  gap: number;
  angle: number;
}

export function alongside(hull: Hull, at: HullMotion, line: FenderLine, count: number, out: Alongside): Alongside {
  out.fenders = 0;
  out.gap = Infinity;
  for (let i = 0; i < count; i++) {
    const off = standOff(hull, at, line, count, i);
    if (off === null) continue;
    out.gap = out.fenders === 0 ? off : Math.max(out.gap, off);
    out.fenders++;
  }
  const dx = line.b.x - line.a.x;
  const dy = line.b.y - line.a.y;
  // Bow or stern to the head of the pier is one to the fenders.
  out.angle = Math.atan(dx / dy);
  return out;
}

/** Slower than this from bow to stern, nearer than this and straighter than this her lines go fast. */
const MOOR_SPEED = 0.15;
const MOOR_GAP = 1;
const MOOR_ANGLE = 2 * DEG;
const MOOR_FENDERS = 2;

/** Whether the lines may be made fast (her engines at stop: the caller knows). */
export function mayMoor(hull: Hull, lie: Alongside, at: HullMotion): boolean {
  // The faster of her ends: a ship that still turns has a bow under way.
  const aside = Math.abs(at.v.x) + Math.abs(at.w.z) * 0.5 * hull.def.waterline.length;
  return lie.fenders >= MOOR_FENDERS && lie.gap < MOOR_GAP && Math.abs(lie.angle) < MOOR_ANGLE && Math.hypot(aside, at.v.y) < MOOR_SPEED;
}
