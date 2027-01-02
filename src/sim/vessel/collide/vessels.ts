/**
 * Distance between two vessels as they stand: the closest pair of their colliders, with
 * the parts, the closest points and the normal. Both vessels' `r` are positions in ONE frame (an island's:
 * BCI of its body, or offsets from its reference point); only their difference is used.
 */
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../types';
import { closestPair, collidersOf, newPairHit, newRelPose, relPoseOf, walkPairs, type RelPose } from './colliders';

/** The pose of `b`'s VES in `a`'s. */
export function poseBetween(a: Vessel, b: Vessel, out: RelPose = newRelPose()): RelPose {
  return relPoseOf(mat3.fromQuat(a.q), mat3.fromQuat(b.q), b.r.x - a.r.x, b.r.y - a.r.y, b.r.z - a.r.z, out);
}

/** Where a vessel's origin is, and how it lies. */
export interface Place {
  r: Vec3;
  q: Quat;
}

export interface VesselDistance {
  /** Minimum distance between the colliders of the two vessels, m; negative when they overlap (by about that depth). */
  distance: number;
  /** Indices in `Vessel.parts` of the closest pair of parts. */
  partA: number;
  partB: number;
  /** Unit normal from the first vessel toward the second, in the frame's axes. */
  normal: Vec3;
  /** The closest points on the two vessels, in the frame's axes, relative to the FIRST vessel's VES origin. */
  pointA: Vec3;
  pointB: Vec3;
}

const hit = newPairHit();
const pose = newRelPose();

/**
 * The closest pair of colliders of two vessels; null when the vessels are farther apart than `limit` (or one
 * has no parts).
 */
export function vesselDistance(a: Vessel, b: Vessel, limit = Infinity): VesselDistance | null {
  const A = collidersOf(a);
  const B = collidersOf(b);
  const m = mat3.fromQuat(a.q);
  relPoseOf(m, mat3.fromQuat(b.q), b.r.x - a.r.x, b.r.y - a.r.y, b.r.z - a.r.z, pose);
  if (!closestPair(A, B, pose, limit, hit)) return null;
  const toFrame = (x: number, y: number, z: number): Vec3 => ({ x: m[0] * x + m[1] * y + m[2] * z, y: m[3] * x + m[4] * y + m[5] * z, z: m[6] * x + m[7] * y + m[8] * z });
  return {
    distance: hit.dist,
    partA: A.pieces[hit.pieceA]!.part,
    partB: B.pieces[hit.pieceB]!.part,
    normal: toFrame(hit.nx, hit.ny, hit.nz),
    pointA: toFrame(hit.ax, hit.ay, hit.az),
    pointB: toFrame(hit.bx, hit.by, hit.bz),
  };
}

/** Whether the colliders of two vessels stand closer than `limit`: the first pair that does answers it, and none farther is measured. */
export function vesselsWithin(a: Vessel, b: Vessel, limit: number): boolean {
  let within = false;
  walkPairs(collidersOf(a), collidersOf(b), poseBetween(a, b, pose), limit, (h) => {
    within = h.dist < limit;
    return within ? -Infinity : limit;
  }, -limit);
  return within;
}

/** Every pair of colliders of two vessels closer than `limit` with the two at the given places: the normal from the first toward the second, in the places' axes. */
export function eachTouch(a: Vessel, b: Vessel, atA: Place, atB: Place, limit: number, visit: (normal: Vec3) => void): void {
  relPoseOf(mat3.fromQuat(atA.q), mat3.fromQuat(atB.q), atB.r.x - atA.r.x, atB.r.y - atA.r.y, atB.r.z - atA.r.z, pose);
  walkPairs(collidersOf(a), collidersOf(b), pose, limit, (h) => {
    visit(quat.rotate(atA.q, { x: h.nx, y: h.ny, z: h.nz }));
    return limit;
  });
}
