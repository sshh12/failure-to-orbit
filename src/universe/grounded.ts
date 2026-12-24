/**
 * A FLIGHT THAT CANNOT GO ON: this build does not read the island another one left. Each of its vessels goes back to where it last
 * could be put away, with the crafts, joints and amounts it has now (the document of ./host/documents.ts says both).
 */
import type { Vec3 } from '@/core/math/vec3';
import type { UniverseCore } from './core';
import { watchFate } from './fates';
import type { Footing } from './footprint';
import { toPassive } from './islands';
import { padVehicleGone, standsOnPad } from './pads';
import type { VesselRec } from './records';
import { endSeat } from './sessions';

export interface LastPlace {
  bodyId: string;
  landed: boolean;
  /** As a row has it at `tick`: latitude, longitude and altitude at rest, else the centre of mass on its coast. */
  at(tick: number): { r: Vec3; v: Vec3 };
  foot: Footing | null;
}

/** The vessel out of its island and at `place`, passive, its pilots out of their seats and told. */
export function goBack(u: UniverseCore, rec: VesselRec, place: LastPlace): void {
  const island = rec.islandId !== null ? u.islandRec(rec.islandId) : undefined;
  const tick = Math.max(rec.headTick, island?.tick ?? 0);
  const { r, v } = place.at(tick);
  // (One in no island waited in the air for somebody: it is among what coasts, with the forecast of where it was.)
  const waited = rec.status === 'passive';
  if (waited) u.unindexPassive(rec);
  u.discardChain(rec);
  u.setState(rec, tick, place.bodyId, place.landed, r, v, place.foot);
  if (waited) {
    u.indexPassive(rec);
    if (rec.clockId !== null) watchFate(u, rec, rec.clockId);
  }
  rec.integrated = false;
  rec.inContact = false;
  rec.softCapture = false;
  // (One that has not left its pad stays there ready for the next pilot or goes to the hangar, as when its pilot steps out.)
  const waits = standsOnPad(rec);
  if (!waits) {
    // (One that had lifted off is no launch any more: the pad is free, and what rests on it is the range's to move.)
    padVehicleGone(u, rec);
    rec.pad = null;
  }
  for (const { principal } of u.pilotsAboard(rec.id, true)) endSeat(u, principal, true);
  const still = u.vessels.get(rec.id);
  if (still && still.islandId !== null) toPassive(u, rec.id, true);
  if (waits || !still) return;
  const about = u.system.body(place.bodyId).def.name;
  const accountIds = [...new Set(u.ownersOf(rec))].sort();
  if (accountIds.length > 0) u.effect({ kind: 'notice', accountIds, notice: 'range', text: `After a restart of the server ${rec.crafts[0]!.name} is back ${place.landed ? `where it last rested on ${about}` : `on its last path around ${about}`}`, vesselIds: [rec.id], untilUpMs: null });
}
