/**
 * Expiry and cleanup on the WALL clock (every number a `UniverseRules.expiry`
 * field), and the one way a vessel is removed for any reason.
 *
 * Only passive, unreserved vessels expire. The sweep never removes a vessel that is attended, in an island
 * or reserved (U4: what must act on a reserved vessel waits for its release, or enters the holding island
 * as a `remove` input), and never changes the structure of an assembly: a docked craft is never removed
 * alone, it becomes unowned-attached. Removal deletes the vessel at every universe time at once.
 *
 * THE PRESSURE RULE: abandoned ships go before any launch is refused. Above `pressureStart` of the
 * per-lobby cap the retention of owned craft shortens for the owners least likely to return (accounts with
 * a single session first, then by oldest last session) down to a floor, until the count is back under the
 * threshold. A launch is refused for the cap only when every remaining object belongs to an account seen
 * inside the floor.
 */
import { WORLD_OWNER, type AccountId, type OwnerId } from '@/core/contracts/ids';
import type { ExpiryView } from '@/core/contracts/net';
import type { RemovalReason } from '@/core/contracts/universe';
import { chainStateAt } from '@/sim/orbit/conjunction';
import { ownersBehind } from './access';
import { refreshHold, removeThroughHolder } from './claims';
import type { UniverseCore } from './core';
import { startFate, watchFate } from './fates';
import { sendHome } from './homecoming';
import { dissolveIsland, islandInput, stamp } from './islands';
import { hasCraft, hasStructure, isCraft, isStructure, kindOf } from './kinds';
import { scrappedOnPad } from './pads';
import { sessionOf } from './principal';
import { TPS, byId as recordsById, type AccountRec, type Craft, type VesselRec } from './records';

const ms = (seconds: number): number => (seconds >= Number.MAX_SAFE_INTEGER / 1000 ? Number.MAX_SAFE_INTEGER : seconds * 1000);

/**
 * AN ACCOUNT WITH A SESSION IS IN SESSION (review 1, finding 2; 15.5: "14 days after the owner's last session
 * ... any session of the owner renews all of the owner's craft"). A session counts with or without a
 * seat, connected or inside its reconnect grace. While it exists the account's "last session" is NOW: its
 * craft do not lapse, their entries say "kept while its owner is online", every sweep moves
 * `lastSessionWallMs` to the sweep's wall time (written ahead: a restart finds a session time no older than one
 * sweep), and the end of the session renews once more, so the retention counts from the session's END. (Before:
 * renewed at `connect` and at a seat only, the date counted from the session's START: a parked ship was removed
 * on day 16 with its owner online, and every ship of a long session lapsed at logout.) A goal that acts for an account
 * is not the account being seen.
 */
export function inSession(u: UniverseCore, accountId: AccountId): boolean {
  return sessionOf(u, accountId) !== undefined;
}

/**
 * How long an account's craft stay its own after its last session, ms: by class. The pressure rule shortens it for
 * vehicles; what is built to stay is never shortened.
 */
export function retentionMs(u: UniverseCore, account: AccountRec, structure = false): number {
  const e = u.rules.expiry;
  return ms(structure ? e.structureRetention : (account.pressureRetention ?? e.craftRetention));
}

/**
 * Wall time at which an account's ownership lapses: its last session plus its retention, or THE DATE THE
 * PRESSURE RULE SET (`pressureAtWallMs`: never earlier than the floor after its last session, and never
 * earlier than the notice after the sweep that decided it; lead decision D-B). What is the world's never lapses; what is a
 * crew's is kept by whichever of them was seen last.
 */
export function lapseWallMs(u: UniverseCore, owner: OwnerId, structure = false): number {
  if (owner === WORLD_OWNER) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, ...ownersBehind(u, owner).map((a) => accountLapses(u, a, structure)));
}

function accountLapses(u: UniverseCore, accountId: AccountId, structure: boolean): number {
  const a = u.accountRec(accountId);
  if (!a) return 0;
  // An owner who is online does not lapse: the date begins to count when the session ends.
  if (inSession(u, accountId)) return Number.MAX_SAFE_INTEGER;
  if (a.pressureAtWallMs !== null && !structure) return a.pressureAtWallMs;
  const at = a.lastSessionWallMs + retentionMs(u, a, structure);
  return at > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : at;
}

/**
 * What becomes of a passive vessel and when; `atWallMs` null = kept indefinitely. A CRAFT IS NOT REMOVED BY AGE: at the
 * date it stops being its owner's and is anybody's to claim (rule 'craftRetention', 'structureRetention'). Only the
 * pressure rule ('pressureFloor') removes a craft, at the date it set and showed. Wreckage goes at its date.
 */
export function expiryOf(u: UniverseCore, rec: VesselRec): ExpiryView {
  const e = u.rules.expiry;
  if (rec.status !== 'passive') return { atWallMs: null, rule: 'attended', reasonText: 'In flight: nothing in flight expires', protectedBy: null };
  if (rec.pad !== null) return { atWallMs: null, rule: 'pads', reasonText: 'On a pad: it goes back to the hangar, it does not expire', protectedBy: null };
  const cap = (at: number): number | null => (at >= Number.MAX_SAFE_INTEGER ? null : at);
  if (!hasCraft(u, rec)) {
    const wreck = rec.landed || rec.kind === 'wreck';
    return wreck
      ? { atWallMs: cap(rec.expiryBaseWallMs + ms(e.wreckRetention)), rule: 'wreckRetention', reasonText: 'A landed wreck', protectedBy: null }
      : { atWallMs: cap(rec.expiryBaseWallMs + ms(e.debrisRetention)), rule: 'debrisRetention', reasonText: 'Debris', protectedBy: null };
  }
  const structure = hasStructure(u, rec);
  const rule = structure ? 'structureRetention' : 'craftRetention';
  let lastLapse = -1;
  let protector: OwnerId | null = null;
  for (const c of rec.crafts) {
    if (c.ownerId === null || !isCraft(u, c)) continue;
    const at = lapseWallMs(u, c.ownerId, structure);
    // An assembly is kept while ANY craft of it has an unexpired owner: the last lapse counts.
    if (at > lastLapse) {
      lastLapse = at;
      protector = c.ownerId;
    }
  }
  if (protector === null) return { atWallMs: null, rule, reasonText: 'Nobody owns it', protectedBy: null };
  if (protector === WORLD_OWNER) return { atWallMs: null, rule, reasonText: 'It is everybody\'s: it stays', protectedBy: null };
  const assembly = rec.crafts.length > 1;
  const protectedBy = assembly ? u.callsignOf(protector) : null;
  // No date that passes while the owner is here: the entry says why it is kept.
  if (ownersBehind(u, protector).some((a) => inSession(u, a))) return { atWallMs: null, rule, reasonText: 'Kept while its owner is online', protectedBy };
  // THE DATE SHOWN IS THE EARLIEST THE VESSEL CAN GO, AND IT IS SHOWN BEFORE IT ACTS: at least the notice after the
  // sweep that set it. It is kept longer only while the count is back under the threshold.
  if (!structure && u.accountRec(protector)?.pressureRetention != null) return { atWallMs: cap(lastLapse), rule: 'pressureFloor', reasonText: 'Kept after its owner was last seen (shortened: the universe is nearly full)', protectedBy };
  return { atWallMs: cap(lastLapse), rule, reasonText: assembly ? 'Kept while an owner in the assembly is active' : 'Kept after its owner was last seen', protectedBy };
}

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
  for (const island of [...u.islands.values()].sort(recordsById)) {
    if (!island.copies.has(rec.id)) continue;
    island.copies.delete(rec.id);
    islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'removed' });
    // THE HOLD GOES WITH THE COPY (U4): an island that stood for the reservation of this copy stands for nothing
    // now. (It was left held: a held island reports nothing at a later tick and asks for no copy it does not
    // have, so it stood at that tick for good. The island fuzzer's seed 2497: a parked ship destroyed while one
    // island had it reserved and another held it inside its armed margin, waiting.)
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
      if (island.vessels.size === 0) dissolveIsland(u, island);
    }
  }
  const seen = new Set<string>();
  const unseated = new Set(u.pilotsAboard(rec.id, true).map((p) => p.accountId));
  for (const p of u.pilotsAboard(rec.id, true)) {
    // (A ship that cannot be read back goes while the server starts: who was connected when it stopped saw nothing of it.)
    if (p.connected && reason !== 'unreadable') seen.add(p.accountId);
    const clock = p.clockId !== null ? u.clockOf(p.clockId) : null;
    clock?.members.delete(p.principal);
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
 * The edge of the system (15.5, "a vessel escaping beyond `lostDistance`": removed, reason `lost`). Nothing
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

/** The ids of a set in id order (a total order: the sweep decides alike whatever order the directory was filled in). */
const byId = (set: ReadonlySet<string> | undefined): string[] => (set ? [...set].sort() : []);

/** A craft loses its owner: unowned, the default lend policy, counted against nobody. The row's index follows. */
function disown(u: UniverseCore, rec: VesselRec, craft: Craft, abandonedBy: string | null): void {
  u.unindexOwners(rec);
  craft.ownerId = null;
  delete craft.placedBy;
  // A craft abandoned while docked still counts against that account's slots while its assembly exists.
  craft.abandonedBy = abandonedBy !== null && rec.crafts.length > 1 ? abandonedBy : null;
  craft.advanceLimit = null;
  craft.station = false;
  u.indexOwners(rec);
  // 5.2: "unowned craft impose no limit". The clock that carries the row (or whose island has reserved it) is no
  // longer bound by this craft's owner: its plan is looked at again in this batch.
  u.carried(rec);
}

/** The date of a craft's owner has passed: it is not theirs from then on, which may be days before anybody looks. Said to them when they come back. */
export function lapse(u: UniverseCore, rec: VesselRec, craft: Craft): number {
  const at = lapseWallMs(u, craft.ownerId!, hasStructure(u, rec));
  for (const a of ownersBehind(u, craft.ownerId!)) u.wentWhileAway(rec, craft, a, 'expired', at);
  disown(u, rec, craft, null);
  return at;
}

/** A craft changes hands (or goes back to nobody): the index of the row and what its owner let it do follow. */
export function giveTo(u: UniverseCore, rec: VesselRec, craft: Craft, ownerId: OwnerId | null): void {
  if (craft.ownerId === ownerId) return;
  u.unindexOwners(rec);
  craft.ownerId = ownerId;
  delete craft.placedBy;
  craft.abandonedBy = null;
  craft.advanceLimit = null;
  u.indexOwners(rec);
  u.carried(rec);
  u.writeRow(rec);
}

/** The craft that anchors an assembly (7.5): the most senior craft with an unexpired owner, else the most senior craft. */
export function anchorCraft(u: UniverseCore, rec: VesselRec, wallMs = u.wall): Craft | null {
  let best: Craft | null = null;
  let bestOwned: Craft | null = null;
  const structure = hasStructure(u, rec);
  for (const c of rec.crafts) {
    if (!best || c.joinedTick < best.joinedTick || (c.joinedTick === best.joinedTick && c.craftId < best.craftId)) best = c;
    if (c.ownerId !== null && lapseWallMs(u, c.ownerId, structure) > wallMs && (!bestOwned || c.joinedTick < bestOwned.joinedTick || (c.joinedTick === bestOwned.joinedTick && c.craftId < bestOwned.craftId))) bestOwned = c;
  }
  return bestOwned ?? best;
}

/** Craft that count against an account's slots, vehicles or structures: those it owns or gave to a crew, and those it abandoned while docked for as long as their assembly exists. */
export function slotsUsed(u: UniverseCore, accountId: AccountId, structures = false): number {
  let n = 0;
  for (const id of u.owned.get(accountId) ?? []) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    for (const c of rec.crafts) if (isCraft(u, c) && isStructure(u, c) === structures && ((c.placedBy ?? c.ownerId) === accountId || (c.abandonedBy === accountId && rec.crafts.length > 1))) n++;
  }
  return n;
}

/** Why an account may not have one more craft of this vehicle, or null. */
export function slotRefusal(u: UniverseCore, accountId: AccountId, vehicleId: string): string | null {
  const structure = kindOf(u, vehicleId) === 'structure';
  const most = structure ? u.rules.expiry.structureSlots : u.rules.expiry.shipSlots;
  if (slotsUsed(u, accountId, structure) < most) return null;
  return structure ? `All ${most} structure slots are in use: abandon a structure that is not docked` : `All ${most} ship slots are in use: abandon a ship that is not docked`;
}

/**
 * Give up a craft (15.5). Not docked: it becomes unowned and its slot is free. Docked: it becomes
 * unowned-attached, stays part of the assembly and keeps counting against the account's slots.
 * `scrap`: a vessel that is nobody's then, and that nobody else sits in, is removed.
 */
export function abandon(u: UniverseCore, accountId: AccountId, craftId: string, scrap: boolean): boolean {
  for (const id of [...(u.owned.get(accountId) ?? [])]) {
    const rec = u.vessels.get(id);
    const craft = rec?.crafts.find((c) => c.craftId === craftId && c.ownerId === accountId);
    if (!rec || !craft) continue;
    disown(u, rec, craft, accountId);
    if (!rec.crafts.some((c) => c.ownerId !== null)) rec.expiryBaseWallMs = u.wall;
    rec.expiresWallMs = expiryOf(u, rec).atWallMs;
    u.writeRow(rec);
    if (scrap && rec.crafts.every((c) => c.ownerId === null) && u.pilotsAboard(rec.id, true).every((p) => p.accountId === accountId) && !scrappedOnPad(u, rec)) removeVessel(u, rec, 'recovered', true);
    return true;
  }
  return false;
}

/** Any session of an owner renews all of the owner's craft (and ends what the pressure rule shortened). */
export function renew(u: UniverseCore, accountId: AccountId): void {
  const a = u.account(accountId);
  a.lastSessionWallMs = u.wall;
  a.pressureRetention = null;
  a.pressureAtWallMs = null;
  u.write({ kind: 'account', accountId, lastSessionWallMs: a.lastSessionWallMs, sessions: a.sessions });
  for (const id of u.owned.get(accountId) ?? []) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    const at = expiryOf(u, rec).atWallMs;
    if (at !== rec.expiresWallMs) {
      rec.expiresWallMs = at;
      u.touchRow(rec);
      u.effect({ kind: 'census', vesselId: rec.id });
    }
  }
}

/** U19: an outage longer than `outageExtensionThreshold` extends every expiry deadline by its length. */
export function noteOutage(u: UniverseCore, fromWallMs: number, toWallMs: number): boolean {
  const length = toWallMs - fromWallMs;
  if (length <= u.rules.expiry.outageExtensionThreshold * 1000) return false;
  for (const a of u.accounts.values()) {
    a.lastSessionWallMs += length;
    if (a.pressureAtWallMs !== null) a.pressureAtWallMs += length;
    u.touch('account', a.id);
  }
  for (const rec of u.vessels.values()) {
    rec.expiryBaseWallMs += length;
    if (rec.expiresWallMs !== null) rec.expiresWallMs += length;
  }
  if (u.lastSweepWallMs !== null) u.lastSweepWallMs += length;
  u.touch('meta', 'sweep');
  u.write({ kind: 'outage', fromWallMs, toWallMs });
  return true;
}

export interface SweepReport {
  removed: { vesselId: string; reason: RemovalReason }[];
  lapsed: string[];
  deferred: string[];
  accountsDeleted: string[];
  /** Accounts whose retention the pressure rule shortened in this sweep. */
  pressured: string[];
}

/** True when a sweep is due (every `sweepInterval` of wall time). The host calls `sweep` first, before it answers anything. */
export function sweepDue(u: UniverseCore): boolean {
  return u.lastSweepWallMs === null || u.wall - u.lastSweepWallMs >= u.rules.expiry.sweepInterval * 1000;
}

/** The expiry sweep (15.5). */
export function sweep(u: UniverseCore): SweepReport {
  const e = u.rules.expiry;
  const wall = u.wall;
  u.lastSweepWallMs = wall;
  u.touch('meta', 'sweep');
  const report: SweepReport = { removed: [], lapsed: [], deferred: [], accountsDeleted: [], pressured: [] };
  // Every account with a session is in session NOW (finding 2): its last session is this sweep's wall time,
  // written ahead. By account id, so that the batch is the same whatever order the sessions opened in.
  for (const accountId of [...u.pilots.values()].flatMap((p) => (p.kind === 'session' ? [p.accountId] : [])).sort()) {
    const a = u.accountRec(accountId);
    if (!a) continue;
    a.lastSessionWallMs = wall;
    u.write({ kind: 'account', accountId, lastSessionWallMs: wall, sessions: a.sessions });
  }
  const remove = (rec: VesselRec, reason: RemovalReason): void => {
    if (removeVessel(u, rec, reason) === 'removed') report.removed.push({ vesselId: rec.id, reason });
    else report.deferred.push(rec.id);
  };

  // The pressure rule first: it decides whose retention counts in this sweep.
  const threshold = Math.floor(e.pressureStart * e.lobbyObjectCap);
  if (u.passiveCount > threshold) {
    const owners: AccountRec[] = [];
    for (const [accountId, set] of u.owned) {
      const a = u.accountRec(accountId);
      if (!a || inSession(u, a.id)) continue;
      let passive = false;
      for (const id of set) {
        const rec = u.vessels.get(id);
        if (rec && rec.status === 'passive' && rec.pad === null && rec.reservation === null && !hasStructure(u, rec)) passive = true;
      }
      if (passive) owners.push(a);
    }
    // Least likely to return first: a single session, then the oldest last session.
    owners.sort((a, b) => Number(b.sessions <= 1) - Number(a.sessions <= 1) || a.lastSessionWallMs - b.lastSessionWallMs || (a.id < b.id ? -1 : 1));
    let projected = u.passiveCount;
    // THE NOTICE (lead decision D-B): a shortened retention is SET AHEAD, never applied in the sweep that decides it.
    const notice = ms(e.pressureNotice);
    for (const a of owners) {
      if (projected <= threshold) break;
      const floor = a.sessions <= 1 ? e.pressureFloorSingleSession : e.pressureFloor;
      if (floor >= e.craftRetention) continue;
      const rows: VesselRec[] = [];
      for (const id of byId(u.owned.get(a.id))) {
        const rec = u.vessels.get(id);
        if (rec && rec.status === 'passive' && rec.pad === null && !hasStructure(u, rec)) rows.push(rec);
      }
      if (a.pressureAtWallMs === null) {
        // Decided now: the date its craft go is the floor after its last session, and at least the notice from
        // here. Every entry of its craft shows it from this sweep on (the census and My Ships).
        a.pressureRetention = floor;
        a.pressureAtWallMs = Math.max(a.lastSessionWallMs + ms(floor), wall + notice);
        report.pressured.push(a.id);
        for (const rec of rows) {
          const at = expiryOf(u, rec).atWallMs;
          if (at !== rec.expiresWallMs) {
            rec.expiresWallMs = at;
            u.touchRow(rec);
            u.effect({ kind: 'census', vesselId: rec.id });
          }
        }
      }
      if (wall < a.pressureAtWallMs) {
        // Not yet: what is its alone is on its way out and count as gone, so that the rule reaches no more
        // owners than the count needs.
        for (const rec of rows) if (rec.reservation === null && rec.crafts.every((c) => c.ownerId === a.id || c.ownerId === null)) projected--;
        continue;
      }
      // Its date has come: its craft lapse in this sweep; what is nobody's then goes at once (reason `pressure`).
      for (const id of byId(u.owned.get(a.id))) {
        const rec = u.vessels.get(id);
        if (!rec || rec.status !== 'passive' || rec.pad !== null || hasStructure(u, rec)) continue;
        if (rec.reservation !== null) {
          report.deferred.push(rec.id);
          continue;
        }
        for (const c of rec.crafts) {
          if (c.ownerId !== a.id) continue;
          // It is not the owner's from here: said to the owner when it comes back (review 1, finding 17).
          u.wentWhileAway(rec, c, a.id, 'pressure');
          disown(u, rec, c, null);
        }
        report.lapsed.push(rec.id);
        if (!rec.crafts.some((c) => c.ownerId !== null)) {
          remove(rec, 'pressure');
          projected--;
        } else {
          rec.expiryBaseWallMs = wall;
          u.writeRow(rec);
        }
      }
    }
  }

  const debrisByOwner = new Map<string, VesselRec[]>();
  const unownedBySoi = new Map<string, VesselRec[]>();
  // THE ROWS BY ID (review 1, finding 3's list of decisions by insertion order): what lapses, what goes and what
  // the report and the effects say first does not depend on the order the directory was filled in, so a
  // directory restored from its store sweeps as the one that never stopped.
  for (const rec of [...u.vessels.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (rec.status === 'tombstone' || rec.status !== 'passive') continue;
    if (rec.pad !== null) continue;
    // Owners that lapsed: their craft become unowned (unowned-attached inside an assembly).
    let lapsed = false;
    let lastLapse = 0;
    const structure = hasStructure(u, rec);
    for (const c of rec.crafts) {
      if (c.ownerId === null) continue;
      const at = lapseWallMs(u, c.ownerId, structure);
      if (at <= wall) {
        if (rec.reservation !== null) continue;
        lapse(u, rec, c);
        lapsed = true;
        if (at > lastLapse) lastLapse = at;
      }
    }
    if (lapsed) {
      report.lapsed.push(rec.id);
      // (What is nobody's goes oldest first when the universe is full: its age counts from the lapse, not from this sweep.)
      if (!rec.crafts.some((c) => c.ownerId !== null)) rec.expiryBaseWallMs = lastLapse;
      u.writeRow(rec);
    }
    // Beyond the lost distance (reason `lost`), judged where the vessel is now on the live clock.
    if (!rec.landed) {
      // Where it is now on the live clock when its chain is computed that far, else at its head.
      const chain = u.chains.get(rec.id);
      const at = Math.max(rec.headTick, Math.min(u.liveTick(), chain ? chain.endTick : rec.headTick));
      const s = at === rec.headTick ? { bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } } : chain ? chainStateAt(chain, at) : null;
      if (s && isLost(u, s.bodyId, s.r, s.v)) {
        remove(rec, 'lost');
        continue;
      }
    }
    const view = expiryOf(u, rec);
    if (view.atWallMs !== rec.expiresWallMs) {
      rec.expiresWallMs = view.atWallMs;
      u.touchRow(rec);
      u.effect({ kind: 'census', vesselId: rec.id });
    }
    // (An owned craft whose date has come lapsed above, unless it is reserved: it is not removed for that.)
    if (view.atWallMs !== null && view.atWallMs <= wall && !hasCraft(u, rec)) {
      remove(rec, 'expired');
      continue;
    }
    if (!hasCraft(u, rec)) {
      const owner = rec.crafts[0]?.ownerId ?? null;
      if (owner !== null) {
        const list = debrisByOwner.get(owner) ?? [];
        list.push(rec);
        debrisByOwner.set(owner, list);
      }
    }
    if (!rec.crafts.some((c) => c.ownerId !== null)) {
      const list = unownedBySoi.get(rec.bodyId) ?? [];
      list.push(rec);
      unownedBySoi.set(rec.bodyId, list);
    }
  }
  // Budgets, oldest first: debris per account, unowned objects per sphere of influence (reason `limit`).
  const oldestFirst = (a: VesselRec, b: VesselRec): number => a.expiryBaseWallMs - b.expiryBaseWallMs || (a.id < b.id ? -1 : 1);
  for (const [, list] of [...debrisByOwner].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    list.sort(oldestFirst);
    for (let i = 0; i < list.length - e.debrisPerAccount; i++) if (u.vessels.has(list[i]!.id)) remove(list[i]!, 'limit');
  }
  for (const [, list] of [...unownedBySoi].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    // (A craft anybody may still claim goes after every piece that nobody can fly.)
    const live = list.filter((r) => u.vessels.has(r.id)).sort((a, b) => Number(hasCraft(u, a)) - Number(hasCraft(u, b)) || oldestFirst(a, b));
    for (let i = 0; i < live.length - e.unownedPerSoi; i++) remove(live[i]!, 'limit');
  }
  // THE CAP BINDS (lead decision D-B): what the sweep's own rules leave above it goes, what is nobody's first.
  for (const id of relieveCap(u, e.lobbyObjectCap)) report.removed.push({ vesselId: id, reason: 'pressure' });
  // An account with no ships, nobody acting for it and no session for `accountRetention` is deleted.
  const acting = new Set([...u.pilots.values()].map((p) => p.accountId));
  for (const a of [...u.accounts.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
    if (acting.has(a.id) || (u.owned.get(a.id)?.size ?? 0) > 0) continue;
    if (wall - a.lastSessionWallMs >= ms(e.accountRetention)) {
      u.accounts.delete(a.id);
      report.accountsDeleted.push(a.id);
    }
  }
  return report;
}

/**
 * WHAT THE CAP MAY TAKE AT ONCE (lead decision D-B): the passive objects that no owner's retention keeps, in
 * the order they go: debris (anybody's: a spent stage is on its own clock, not on its launcher's), then
 * wrecks, then unowned craft; within each the oldest first by its own retention clock. Never a vessel on a
 * pad, a reserved one, or a craft with an owner: those go by their owner's date, which is
 * shown before it acts.
 */
function capRelief(u: UniverseCore): VesselRec[] {
  const out: { rec: VesselRec; order: number }[] = [];
  for (const rec of u.vessels.values()) {
    if (rec.status !== 'passive' || rec.pad !== null || rec.reservation !== null) continue;
    if (rec.crafts.some((c) => c.ownerId !== null && isCraft(u, c))) continue;
    out.push({ rec, order: hasCraft(u, rec) ? 2 : rec.landed || rec.kind === 'wreck' ? 1 : 0 });
  }
  out.sort((a, b) => a.order - b.order || a.rec.expiryBaseWallMs - b.rec.expiryBaseWallMs || (a.rec.id < b.rec.id ? -1 : 1));
  return out.map((x) => x.rec);
}

/** Remove what the cap may take (reason `pressure`, no notice: it is nobody's) until the passive count is at most `upTo`. Returns the ids removed. */
export function relieveCap(u: UniverseCore, upTo: number): string[] {
  const gone: string[] = [];
  if (u.passiveCount <= upTo) return gone;
  for (const rec of capRelief(u)) {
    if (u.passiveCount <= upTo) break;
    if (removeVessel(u, rec, 'pressure') === 'removed') gone.push(rec.id);
  }
  return gone;
}

/**
 * Admission of a launch against the per-lobby cap (15.5; lead decision D-B: THE CAP BINDS). At the cap what is
 * nobody's goes first (`relieveCap`: debris, then wrecks, then unowned craft, oldest first), until there is
 * room for the launch. The launch is refused only when nothing removable is left: every remaining object is a
 * craft with an owner, which goes by its owner's date (the retention, or the date the pressure rule set and
 * showed), never by a launch.
 */
export function capAllowsLaunch(u: UniverseCore): { ok: true } | { ok: false; reason: string } {
  const e = u.rules.expiry;
  if (u.passiveCount < e.lobbyObjectCap) return { ok: true };
  relieveCap(u, e.lobbyObjectCap - 1);
  if (u.passiveCount < e.lobbyObjectCap) return { ok: true };
  return { ok: false, reason: 'The universe is full: every stored ship belongs to a pilot seen recently, or has its removal date ahead' };
}

/** Sampled arcs older than `arcRetention` are reduced to their end points: the tick before which a worldline keeps none (the store applies it). */
export function arcCutoffTick(u: UniverseCore): number {
  return u.liveTick() - Math.round(Math.min(u.rules.expiry.arcRetention, 1e12) * TPS);
}
