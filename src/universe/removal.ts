/** The one way a vessel leaves the universe for any reason: at every universe time at once, with everything an island holds of it. */
import type { RemovalReason } from '@/core/contracts/universe';
import { refreshHold, removeThroughHolder } from './claims';
import type { UniverseCore } from './core';
import { startFate, watchFate } from './fates';
import { sendHome } from './homecoming';
import { emptied, islandInput, outOfIsland, stamp } from './islands';
import { goneFrom, leftWithout, personId } from './persons';
import { byId, type VesselRec } from './records';

/**
 * Remove a vessel for `reason`. A reserved vessel is not acted on: the removal WAITS for its release
 * ('deferred'), unless `now`, when it enters the holding island as a tick-stamped `remove` input. A vessel
 * inside an island leaves it by a `remove` input; its pilots lose their seat.
 */
export function removeVessel(u: UniverseCore, rec: VesselRec, reason: RemovalReason, now = false): 'removed' | 'deferred' {
  if (!u.vessels.has(rec.id)) return 'removed';
  // A tombstone is not a vessel: its row stays for lineage and for the craft that may undock into it again.
  if (rec.status === 'tombstone') return 'removed';
  if (rec.reservation !== null && !rec.reservation.committed) {
    if (!now) {
      const list = u.deferred.get(rec.id) ?? [];
      list.push({ kind: 'remove', reason });
      u.deferred.set(rec.id, list);
      return 'deferred';
    }
    removeThroughHolder(u, rec, reason);
  }
  u.busy.set(rec.id, 'removal');
  let tick: number | null = null;
  // Copies of it in islands that admitted it leave those islands.
  for (const island of [...u.islands.values()].sort(byId)) {
    if (!island.copies.has(rec.id)) continue;
    island.copies.delete(rec.id);
    islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'removed' });
    // THE HOLD GOES WITH THE COPY (U4): an island that stands for the reservation of a copy it no longer has asks for
    // nothing and would stand for good.
    refreshHold(u, island);
  }
  if (rec.islandId !== null) {
    const island = u.islandRec(rec.islandId);
    if (island) {
      tick = island.tick;
      island.vessels.delete(rec.id);
      for (const key of [...island.clearing.keys()]) {
        const pair = island.clearing.get(key)!;
        if (pair.a === rec.id || pair.b === rec.id) island.clearing.delete(key);
      }
      islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'removed' });
      emptied(u, island);
    }
  }
  const seen = new Set<string>();
  leftWithout(u, rec.crafts);
  const unseated = new Set(u.pilotsAboard(rec.id, true).map((p) => p.accountId));
  for (const p of u.pilotsAboard(rec.id, true)) {
    // (A ship that cannot be read back goes while the server starts: who was connected when it stopped saw nothing of it.)
    if (p.connected && reason !== 'unreadable') seen.add(p.accountId);
    const clock = p.clockId !== null ? u.clockOf(p.clockId) : null;
    clock?.members.delete(p.principal);
    goneFrom(u, p);
    if (p.kind !== 'goal') outOfIsland(u, personId(p.accountId));
    p.vesselId = null;
    p.clockId = null;
    p.holding = false;
    u.effect({ kind: 'seat', accountId: p.principal, vesselId: null, clockId: null });
    // (The end of a flight is told by the event of it, a roll-back by the pad.)
    const text = reason === 'unreadable' ? 'Your ship could not be read back after a server restart and was set aside' : reason === 'recovered' ? 'Your ship was recovered by the range' : null;
    if (text !== null) u.effect({ kind: 'notice', accountIds: [p.accountId], notice: 'range', text, vesselIds: [rec.id], untilUpMs: null });
  }
  u.busy.delete(rec.id);
  u.denied.delete(rec.id);
  u.deleteRow(rec, reason, tick, seen);
  // (With her ship she left the time it was at: what else she parked there comes home, as when she leaves a seat.)
  for (const accountId of unseated) sendHome(u, accountId);
  return 'removed';
}

/**
 * The edge of the system: a vessel beyond `lostDistance` is removed, reason `lost`. Nothing
 * else ends a flight there: the body system only answers the question (`boundaryOf`). True when the state
 * is beyond the distance.
 */
export function isLost(u: UniverseCore, bodyId: string, r: { x: number; y: number; z: number }, v: { x: number; y: number; z: number }): boolean {
  return u.system.boundaryOf(bodyId, r, v, u.rules.expiry.lostDistance) === 'lost';
}

/** A reservation has ended: what waited for it is applied, in the order it came (U4). */
export function applyDeferred(u: UniverseCore, rec: VesselRec): void {
  const list = u.deferred.get(rec.id);
  if (!list) return;
  u.deferred.delete(rec.id);
  for (const act of list) {
    if (!u.vessels.has(rec.id)) return;
    if (act.kind === 'remove' || act.kind === 'safing') removeVessel(u, rec, act.reason);
    else if (rec.status === 'passive') {
      const pacing = rec.clockId !== null ? u.clockOf(rec.clockId) ?? null : null;
      if (pacing) startFate(u, rec, pacing);
      else watchFate(u, rec, null);
    }
  }
}
