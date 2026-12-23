/**
 * How a part gives way, from its own data: the time in which it stops what strikes it, and how much sliding wears it
 * through. Shared by the ground contact (./contact.ts) and the collisions of vessels (../contact/damage.ts).
 *
 * THE CRUSH. A part gives like a spring that has given its crush depth when it has stopped ITSELF at its crash tolerance:
 * what it takes is by its own mass, so a small part is crushed by a ship and does not stop her within its small depth. What
 * it is mounted on then takes what is left, up the joints to the root, which gives until it is flat. A ship much heavier
 * than the part that stops her presses it longer, by the square root of the masses.
 */
import { partDryMass } from '../vessel/massProps';
import { STRUCTURAL_CRASH_TOLERANCE } from '../vessel/structure';
import type { PartRuntime, Vessel } from '../vessel/types';

/** The share of its size a part crushes by before it hands a blow on, where its definition states no `crushDepth`: a hull of 3 m gives 7.5 cm. */
export const CRUSH_SHARE = 0.025;
/** Friction work that wears a part of the structural crash tolerance through, per kilogram of its dry mass, J/kg: about a hundredth of its metal ground off. */
export const WEAR_ENERGY = 20_000;

/** The size of a part, m: the edge of a cube with the volume of the box about it. */
function sizeOf(p: PartRuntime): number {
  const b = p.def.bounds;
  return Math.cbrt((4 * b.radius * b.radius * (b.yMax - b.yMin)) / (p.panel ? p.panel.count : 1));
}

/**
 * The time in which part `index` of `v`, and what it is mounted on once it is crushed, stop a `mass` (kg) that comes on at
 * `speed` (m/s), s: of each the quarter period of its spring, for the share of the speed it takes. `toleranceOf` gives a
 * part's crash tolerance, m/s.
 */
export function stoppingTime(v: Vessel, index: number, toleranceOf: (p: PartRuntime) => number, mass: number, speed: number): number {
  let time = 0;
  let left = speed;
  for (let i = index; i >= 0; i = v.parts[i]!.parent) {
    const p = v.parts[i]!;
    const depth = p.def.crushDepth ?? CRUSH_SHARE * sizeOf(p);
    // The rate of the spring the part is under that mass, 1/s; and how far it goes: the root has nothing behind it but itself.
    const rate = (toleranceOf(p) / depth) * Math.sqrt(partDryMass(p) / mass);
    const room = p.parent < 0 ? Math.max(depth, sizeOf(p)) : depth;
    const takes = rate * room;
    if (p.parent < 0 || left <= takes) return time + ((Math.PI / 2) * Math.min(left / rate, room)) / speed;
    const after = Math.sqrt(left * left - takes * takes);
    time += ((Math.PI / 2) * (left - after)) / rate / speed;
    left = after;
  }
  return time;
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
