/**
 * Clearance between two vessels: the minimum distance between their colliders, negative when they
 * interpenetrate. THIS IS THE COLLIDER LIBRARY (./collide): the query the island's
 * pair pass, the nascent pairs, the vehicle validation and the staging tests all ask is one and the same
 * distance, measured on the same pieces. (Until contact-docking this file had envelopes and a distance of its
 * own, by alternating projections: exact to about a millimetre and long by up to that for parallel faces.)
 *
 * What a part is to it is what `partPieces` of ./collide/shapes.ts says: a jettisoned fairing panel is
 * its sector in convex wedges; authored `PartDef.collision` shapes where a part has them (a `shell` is HOLLOW:
 * what stands inside an interstage ring does not overlap it); a part with a `legs` module is the cylinder
 * around hinges and feet at the current deployment; else the `bounds` cylinder. Edges are rounded by the
 * piece margin (1 cm), faces and walls are where the part data puts them.
 *
 * The distance is GJK's (exact for parallel faces); a negative value is the smallest overlap along the
 * separating-axis candidates, about how far the two would have to move apart at least.
 */
import { vesselDistance } from './collide/vessels';
import type { Vessel } from './types';

export interface ClearanceResult {
  /** Minimum distance between the colliders, m; negative when they interpenetrate. */
  distance: number;
  /** Instance ids of the closest pair of parts (a from the first vessel, b from the second). */
  partA: string;
  partB: string;
}

/** Minimum distance between the colliders of two vessels, with the closest pair of parts (Infinity and no parts when one vessel has none). */
export function vesselClearanceDetail(a: Vessel, b: Vessel): ClearanceResult {
  const d = vesselDistance(a, b);
  if (d === null) return { distance: Infinity, partA: '', partB: '' };
  return { distance: d.distance, partA: a.parts[d.partA]!.instanceId, partB: b.parts[d.partB]!.instanceId };
}

/** Minimum distance between the colliders of two vessels, m (negative when interpenetrating). */
export function vesselClearance(a: Vessel, b: Vessel): number {
  return vesselClearanceDetail(a, b).distance;
}
