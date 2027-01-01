/**
 * THE WIND over a body, from its definition: how hard it blows where the ground makes no more difference, and how much of that
 * is left lower down. Pure. (The simulation's air stands still: this moves what is seen, and no craft.)
 *
 * The body's sea says how hard it blows ten metres over the water and where to. A body without air, or whose definition says
 * nothing of a wind, has none.
 */
import type { BodyDef } from '@/core/contracts/defs';
import { DEG, v3, type Vec3 } from '@/core/math';

export interface Wind {
  /** m/s, 10 m over the open sea. */
  speed: number;
  /** Where it blows to, clockwise from north, degrees. */
  toDeg: number;
}

export function windOf(body: BodyDef): Wind | null {
  const sea = body.render?.ocean;
  return body.atmosphere && sea && sea.windSpeed > 0 ? { speed: sea.windSpeed, toDeg: sea.windDirDeg } : null;
}

/** Height over which the ground makes no more difference, m. */
const ALOFT = 80;
/** How rough open water and open land are, m. */
const ROUGH_SEA = 2e-4;
export const ROUGH_LAND = 0.05;

/** Speed `height` m over a surface over that aloft: the logarithm law. */
export function windShare(height: number, rough: number): number {
  return Math.log(Math.min(Math.max(height, 4 * rough), ALOFT) / rough) / Math.log(ALOFT / rough);
}

/** Velocity of the air aloft, m/s, in the axes of the turning body, `up` being the unit vertical of the place (body axes). */
export function windAloft(wind: Wind | null, up: Vec3): Vec3 {
  if (!wind) return v3.zero();
  const flat = Math.hypot(up.x, up.y);
  const east = flat > 1e-9 ? { x: -up.y / flat, y: up.x / flat, z: 0 } : { x: 1, y: 0, z: 0 };
  const to = wind.toDeg * DEG;
  const along = v3.add(v3.scale(east, Math.sin(to)), v3.scale(v3.cross(up, east), Math.cos(to)));
  return v3.scale(along, wind.speed / windShare(10, ROUGH_SEA));
}
