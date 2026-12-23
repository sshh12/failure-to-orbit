/**
 * How a part gives way, from its own data: the depth it crushes by and the time that takes when it is struck, and how much
 * sliding wears it through. Shared by the ground contact (./contact.ts), the collisions of vessels (../contact/damage.ts)
 * and the blast of an explosion (the island).
 *
 * THE CRUSH. A part gives like a spring that has given its crush depth when it is struck at its crash tolerance: struck at
 * `dv` it gives `depth x dv / tolerance` and stops what struck it in the quarter period of that spring, pi/2 x depth /
 * tolerance, whatever the speed. It cannot give more than its own size: past that the stop gets shorter with the speed.
 */
import { partDryMass } from '../vessel/massProps';
import { STRUCTURAL_CRASH_TOLERANCE } from '../vessel/structure';
import type { PartRuntime } from '../vessel/types';

/** The share of its size a part crushes by at its crash tolerance, where its definition states no `crushDepth`. */
export const CRUSH_SHARE = 0.05;
/** Friction work that wears a part of the structural crash tolerance through, per kilogram of its dry mass, J/kg: about a hundredth of its metal ground off. */
export const WEAR_ENERGY = 20_000;

/** The size of a part, m: the edge of a cube with the volume of the box about it. */
function sizeOf(p: PartRuntime): number {
  const b = p.def.bounds;
  return Math.cbrt((4 * b.radius * b.radius * (b.yMax - b.yMin)) / (p.panel ? p.panel.count : 1));
}

/** The depth a part has crushed by when it is struck at its crash tolerance, m. */
export function crushDepthOf(p: PartRuntime): number {
  return p.def.crushDepth ?? CRUSH_SHARE * sizeOf(p);
}

/** The time in which a part of crash tolerance `tolerance` (m/s) stops what strikes it at `dv` (m/s), s. */
export function stoppingTime(p: PartRuntime, tolerance: number, dv: number): number {
  const depth = crushDepthOf(p);
  // Metres it gives per metre a second of the blow.
  let give = depth / tolerance;
  const most = Math.max(depth, sizeOf(p));
  if (give * dv > most) give = most / dv;
  return (Math.PI / 2) * give;
}

/**
 * THE WEAR OF A SLIDE. The friction work done on a part is taken from what it can lose before it is worn through:
 * `WEAR_ENERGY` a kilogram of its dry mass, by the square of its crash tolerance (what crushes easily is thin). Returns the
 * share `work` (J) takes at a contact point of tolerance `tolerance`; at 1 the part is destroyed.
 */
export function wearOf(p: PartRuntime, tolerance: number, work: number): number {
  const strength = tolerance / STRUCTURAL_CRASH_TOLERANCE;
  return work / (WEAR_ENERGY * partDryMass(p) * strength * strength);
}
