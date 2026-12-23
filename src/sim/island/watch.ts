/**
 * THE THRESHOLD WATCH: which members are close to an outcome that is the server's to say (a part that breaks, a joint, a canopy,
 * a hard landing, a collision ahead). While a member is watched its replicas follow it closely and its levers act later.
 */
import { v3 } from '@/core/math/vec3';
import { structureOf, type Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import type { IslandImpl } from './island';
import { exempt } from './pairs';

/** Fractions of the threshold watch: within 10 % of a temperature limit, above 80 % of a joint limit, a probe within 2 s of the ground. */
export const WATCH_TEMPERATURE_FRACTION = 0.9;

export const WATCH_JOINT_FRACTION = 0.8;

export const WATCH_GROUND_TIME = 2;

/** True when a vessel is close to a threshold outcome ("threshold watch"). */
export function underThresholdWatch(v: Vessel): boolean {
  const st = structureOf(v);
  if (v.gLoad > WATCH_JOINT_FRACTION * st.minJointG) return true;
  for (const p of v.parts) {
    if (p.stress > 0) return true;
    const surfaces = p.def.thermal?.surfaces;
    if (surfaces) for (let k = 0; k < surfaces.length; k++) if (p.temps[k]! > WATCH_TEMPERATURE_FRACTION * surfaces[k]!.maxTemp) return true;
    for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full') && m.envelope !== null && m.envelope !== 'safe') return true;
  }
  if (Number.isFinite(v.groundClearance)) {
    // Descent rate from the last step's clearance is not kept: the vessel's speed bounds it.
    const speed = v3.len(v.aero.airVelocity);
    if (v.groundClearance < WATCH_GROUND_TIME * Math.max(speed, 1)) return true;
  }
  return false;
}

export function watchThresholds(island: IslandImpl): void {
  for (const rec of island.active) rec.thresholdWatch = rec.mode === 'integrated' && underThresholdWatch(rec.vessel);
  // A COLLISION AHEAD is a threshold too: two members whose bounding spheres meet within the
  // watch time (`time.watchGroundTime`, as a probe within that time of the ground), closing along their line of
  // centres faster than a contact can rest (`contact.restitutionMinSpeed`: a docking approach is slower and is not
  // watched). Both are flagged: what the contact destroys is the server's to say, of either.
  const within = island.deps.rules.time.watchGroundTime;
  const least = island.deps.rules.contact.restitutionMinSpeed;
  for (let i = 0; i < island.active.length; i++) {
    const a = island.active[i]!;
    for (let j = i + 1; j < island.active.length; j++) {
      const b = island.active[j]!;
      if ((a.thresholdWatch && b.thresholdWatch) || (a.vessel.hold !== null && b.vessel.hold !== null)) continue;
      const px = b.vessel.r.x - a.vessel.r.x;
      const py = b.vessel.r.y - a.vessel.r.y;
      const pz = b.vessel.r.z - a.vessel.r.z;
      const d = Math.sqrt(px * px + py * py + pz * pz);
      if (!(d > 0)) continue;
      const closing = -(px * (b.vessel.v.x - a.vessel.v.x) + py * (b.vessel.v.y - a.vessel.v.y) + pz * (b.vessel.v.z - a.vessel.v.z)) / d;
      if (!(closing > least)) continue;
      // (The radii last: most pairs are not closing.)
      if (d - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius > closing * within || exempt(island, a.vessel.id, b.vessel.id)) continue;
      a.thresholdWatch = true;
      b.thresholdWatch = true;
    }
  }
}

export function thresholdWatch(island: IslandImpl): boolean {
  for (const rec of island.active) if (rec.thresholdWatch) return true;
  return false;
}
