/**
 * Scenes of the contact tests: two craft of the fleet in one island on a low orbit (or about the star), put
 * where a test wants them. The station (solstice-atoll after its launch stages) stands with its long axis
 * along the frame's y; the ferry (solstice-kestrel after its launch stages) comes at the station's side wall
 * along -z, docking port first.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { vesselDistance } from '@/sim/vessel/collide/vessels';
import type { Island } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { combinedMomentum, momentumOf, type Momentum } from '@/sim/vessel/dock';
import { islandAt, TICK0, type Setup } from '../sim-island/helpers';

export const STATION = 'solstice-atoll';
export const FERRY = 'solstice-kestrel';
/** Stages fired: both craft as they fly in orbit. */
export const IN_ORBIT = 4;
/** The station's hull radius and the ferry's port face along its nose, m. */
export const HULL_RADIUS = 2.2;
export const FERRY_NOSE = 3.65;
export const NOSE_TO_MINUS_Z: Quat = quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });

export interface Orbit {
  r: Vec3;
  v: Vec3;
}

/** A circular orbit of `altitude` about a body, in its BCI. */
export function lowOrbit(defs: DefLibrary, bodyId: string, altitude: number): Orbit {
  const body = defs.bodies[bodyId]!;
  const r = body.radius + altitude;
  return { r: { x: r, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(body.mu / r), z: 0 } };
}

/** A craft of the fleet at `offset` from the orbit's point with `dv` relative to it. */
export function craft(defs: DefLibrary, vehicle: string, id: string, orbit: Orbit, offset: Vec3, dv: Vec3 = v3.zero(), q: Quat = quat.identity(), fired = IN_ORBIT): Vessel {
  const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: fired, craft: { craftId: id, ownerId: `owner-of-${id}`, joinedTick: TICK0, ids: seededCraftIds() } });
  v.r = v3.add(orbit.r, offset);
  v.v = v3.add(orbit.v, dv);
  v.q = q;
  v.hold = null;
  v.surface = 'none';
  computeMassProps(v);
  return v;
}

export interface Scene {
  island: Island;
  station: Vessel;
  ferry: Vessel;
}

/**
 * The station at the orbit's point and the ferry coming at its side along -z at `closing` m/s, `along` metres
 * up the station's axis from its origin, `gap` metres short of where the two first touch on that line (the
 * hull's wall where nothing stands out of it; a side port, a thruster quad or the aft port where one does).
 */
export function approach(s: Setup, closing: number, gap: number, along = 4, bodyId = 'earth', altitude = 400e3): Scene {
  const orbit = lowOrbit(s.defs, bodyId, altitude);
  const island = islandAt(s, bodyId);
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  const ferry = craft(s.defs, FERRY, 'ferry', orbit, { x: 0, y: along, z: HULL_RADIUS + FERRY_NOSE }, { x: 0, y: 0, z: -closing }, NOSE_TO_MINUS_Z);
  // The shift along z at which the two just touch, by bisection (apart beyond it, overlapping short of it).
  const z0 = ferry.r.z;
  let lo = -1;
  let hi = 4;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    ferry.r.z = z0 + mid;
    const d = vesselDistance(station, ferry, 0.5);
    if (d === null || d.distance > 0) hi = mid;
    else lo = mid;
  }
  ferry.r.z = z0 + hi + gap;
  island.add(station);
  island.add(ferry);
  return { island, station, ferry };
}

/** Linear and angular momentum of the vessels together (about their common centre of mass), and their kinetic energy about it. */
export function totals(vessels: readonly Vessel[]): { momentum: Momentum; energy: number } {
  const each = vessels.map((v) => {
    computeMassProps(v);
    return momentumOf(v);
  });
  const momentum = combinedMomentum(each);
  let energy = 0;
  for (let i = 0; i < vessels.length; i++) {
    const m = each[i]!;
    const u = v3.sub(m.comVelocity, momentum.comVelocity);
    energy += 0.5 * m.mass * v3.dot(u, u) + 0.5 * v3.dot(quat.rotateInv(vessels[i]!.q, m.angular), vessels[i]!.w);
  }
  return { momentum, energy };
}

/** Relative velocity of the centres of mass, second less first. */
export function closingOf(a: Vessel, b: Vessel): Vec3 {
  return v3.sub(momentumOf(b).comVelocity, momentumOf(a).comVelocity);
}
