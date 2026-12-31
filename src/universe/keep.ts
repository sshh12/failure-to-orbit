/**
 * HOW LONG A THING IS KEPT, on the wall clock (every number a `UniverseRules.expiry` field), and on whose quota it is.
 *
 * What somebody can fly or use is never removed by age. It is its owner's while the owner is seen now and then, and after a
 * date it is anybody's: judged as nobody's (`access.effectiveAccess`) until somebody takes it, and simply its owner's again when
 * the owner is seen first. The date is read off when the owners were last seen; nothing is written when it passes, and one visit
 * renews all that is theirs. Wrecks and debris go at their date. Only a universe that runs full takes what was left behind.
 */
import type { VehicleKind } from '@/core/contracts/defs';
import { WORLD_OWNER, type AccountId, type OwnerId } from '@/core/contracts/ids';
import type { ExpiryView, UniverseRules } from '@/core/contracts/net';
import type { Keep, KeepClass } from '@/core/contracts/things';
import type { RemovalReason } from '@/core/contracts/universe';
import { spanText } from '@/core/spans';
import type { Vec3 } from '@/core/math/vec3';
import { chainStateAt } from '@/sim/orbit/conjunction';
import { launchedCraftId } from '@/sim/vessel';
import { countsFor, findCraft, may, ownersBehind } from './access';
import type { UniverseCore } from './core';
import { isCraft, isStructure, kindOf } from './kinds';
import { scrappedOnPad } from './pads';
import { personId } from './persons';
import { sessionOf } from './principal';
import type { Craft, VesselRec } from './records';
import { isLost, removeVessel } from './removal';

type Rules = UniverseRules['expiry'];

/** What is asked about a thing to know how long it is kept. */
export interface KeepFacts {
  owner: OwnerId | null;
  kind: VehicleKind | null;
  /** The crafts joined in it that can be flown, or were made without a command part and are whole. */
  crafts: number;
  /** Nothing in it can be flown, and it is what a craft somebody launched came to. */
  remains: boolean;
  /** On a closed orbit that meets nothing. */
  clear: boolean;
  /** Part of a settlement. */
  settled: boolean;
}

/** How long a thing is kept: the first line that fits. (What is left of a thing of the world is a wreck like any other.) */
export function keepClass(t: KeepFacts): KeepClass {
  if (t.owner === WORLD_OWNER && t.crafts > 0) return 'world';
  if (t.settled) return 'structure';
  if (t.crafts === 0) return t.owner !== null && t.remains ? 'wreck' : 'debris';
  return t.kind === 'structure' || (t.clear && t.crafts > 1) ? 'station' : 'vehicle';
}

const NEVER = Number.MAX_SAFE_INTEGER;

/** `seconds` after a wall time, ms; null: never. */
function after(wallMs: number, seconds: number): number | null {
  const at = wallMs + seconds * 1000;
  return at >= NEVER ? null : at;
}

/** The dates of a thing whose owners were last seen at `seenWallMs`; of a wreck and of debris, when it was left. What nobody owns is anybody's. */
export function keepOf(t: KeepFacts, seenWallMs: number, r: Rules): Keep {
  const cls = keepClass(t);
  const keep: Keep = { cls, lastSeenWallMs: seenWallMs, removeAtWallMs: null, claimableAtWallMs: null };
  switch (cls) {
    case 'world':
      return keep;
    case 'wreck':
      return { ...keep, removeAtWallMs: after(seenWallMs, r.wreckRetention) };
    case 'debris':
      return { ...keep, removeAtWallMs: after(seenWallMs, r.debrisRetention) };
    default:
      return { ...keep, claimableAtWallMs: t.owner === null ? seenWallMs : after(seenWallMs, cls === 'vehicle' ? r.craftRetention : r.structureRetention) };
  }
}

/** An account with a session is here: connected or inside its grace, seated or in the menu. A goal that acts for an account is not the account being seen. */
const isHere = (u: UniverseCore, accountId: AccountId): boolean => sessionOf(u, accountId) !== undefined;

/** When an owner was last seen: a crew by whichever member was here last, now while one is. The world is always here. */
export function lastSeen(u: UniverseCore, owner: OwnerId): number {
  if (owner === WORLD_OWNER) return NEVER;
  return Math.max(0, ...ownersBehind(u, owner).map((a) => (isHere(u, a) ? u.wall : (u.accountRec(a)?.lastSessionWallMs ?? 0))));
}

/** A vessel is kept as one, by whichever owner aboard was seen last: that owner, and the dates. */
function keepRow(u: UniverseCore, rec: VesselRec): Keep & { by: OwnerId | null } {
  let by: OwnerId | null = null;
  let seen = -1;
  let crafts = 0;
  let structure = false;
  for (const c of rec.crafts) {
    if (!isCraft(u, c)) continue;
    crafts++;
    structure ||= isStructure(u, c);
    const at = c.ownerId === null ? -1 : lastSeen(u, c.ownerId);
    if (at > seen) {
      seen = at;
      by = c.ownerId;
    }
  }
  const first = rec.crafts[0];
  const facts: KeepFacts = {
    owner: crafts > 0 ? by : (first?.ownerId ?? null),
    kind: structure ? 'structure' : first ? kindOf(u, first.vehicleId) : null,
    crafts,
    remains: rec.crafts.some((c) => launchedCraftId(c.craftId) === c.craftId),
    clear: u.shells.get(rec.bodyId)?.has(rec.id) === true,
    settled: false,
  };
  return { ...keepOf(facts, by === null ? rec.expiryBaseWallMs : seen, u.rules.expiry), by };
}

/** The dates of a vessel. What flies, and what stands on a pad, has none. */
export function keepOfVessel(u: UniverseCore, rec: VesselRec): Keep {
  const { by: _by, ...keep } = keepRow(u, rec);
  return rec.status === 'passive' && rec.pad === null ? keep : { ...keep, removeAtWallMs: null, claimableAtWallMs: null };
}

/** Its owners have not been seen for so long that it is anybody's now, or nobody owns it. */
export function isClaimable(u: UniverseCore, rec: VesselRec): boolean {
  const { claimableAtWallMs: at } = keepOfVessel(u, rec);
  return at !== null && at <= u.wall;
}

/** What becomes of a vessel and when, as its owner reads it: the date it is anybody's, or a wreck's end; `atWallMs` null: no date counts now, and the text says why. */
export function expiryOf(u: UniverseCore, rec: VesselRec): ExpiryView {
  const none = (rule: string, reasonText: string, protectedBy: string | null = null): ExpiryView => ({ atWallMs: null, rule, reasonText, protectedBy });
  if (rec.status !== 'passive') return none('attended', 'In flight: nothing in flight expires');
  if (rec.pad !== null) return none('pads', 'On a pad: it goes back to the hangar, it does not expire');
  const keep = keepRow(u, rec);
  if (keep.cls === 'wreck') return { atWallMs: keep.removeAtWallMs, rule: 'wreckRetention', reasonText: 'A wreck', protectedBy: null };
  if (keep.cls === 'debris') return { atWallMs: keep.removeAtWallMs, rule: 'debrisRetention', reasonText: 'Debris', protectedBy: null };
  const rule = keep.cls === 'vehicle' ? 'craftRetention' : 'structureRetention';
  if (keep.by === null) return none(rule, 'Nobody owns it');
  if (keep.cls === 'world') return none(rule, 'It is everybody\'s: it stays');
  const assembly = rec.crafts.length > 1;
  const protectedBy = assembly ? u.callsignOf(keep.by) : null;
  // (The date begins to count when the session ends.)
  if (ownersBehind(u, keep.by).some((a) => isHere(u, a))) return none(rule, 'Kept while its owner is online', protectedBy);
  return { atWallMs: keep.claimableAtWallMs, rule, reasonText: assembly ? 'Kept while an owner in the assembly is active' : 'Kept after its owner was last seen', protectedBy };
}

/** The craft that anchors an assembly: the most senior craft whose owner is still seen, else the most senior craft. */
export function anchorCraft(u: UniverseCore, rec: VesselRec): Craft | null {
  const { cls } = keepRow(u, rec);
  const { craftRetention, structureRetention } = u.rules.expiry;
  const kept = (c: Craft): boolean => c.ownerId !== null && (after(lastSeen(u, c.ownerId), cls === 'vehicle' ? craftRetention : structureRetention) ?? NEVER) > u.wall;
  const seniors = [...rec.crafts].sort((a, b) => a.joinedTick - b.joinedTick || (a.craftId < b.craftId ? -1 : 1));
  return seniors.find(kept) ?? seniors[0] ?? null;
}

// ----------------------------------------------------------------------------------------------- whose it is

/** What a craft has of its owner, and whoever it belongs to next has not. */
type Hands = Pick<Craft, 'ownerId' | 'placedBy' | 'abandonedBy' | 'advanceLimit' | 'station'>;

const handsOf = ({ ownerId, placedBy, abandonedBy, advanceLimit, station }: Craft): Hands => ({ ownerId, placedBy, abandonedBy, advanceLimit, station });

/** The index of the row, the clocks its owner let it be taken along by, and what is stored of the craft follow whoever owns it. */
function handTo(u: UniverseCore, rec: VesselRec, craft: Craft, hands: Hands): void {
  u.unindexOwners(rec);
  Object.assign(craft, hands);
  if (hands.placedBy === undefined) delete craft.placedBy;
  u.indexOwners(rec);
  u.carried(rec);
  u.writeRow(rec);
  u.effect({ kind: 'owner', vesselId: rec.id });
}

/** A craft changes hands, or goes back to nobody. */
export function giveTo(u: UniverseCore, rec: VesselRec, craft: Craft, ownerId: OwnerId | null): void {
  if (craft.ownerId === ownerId) return;
  handTo(u, rec, craft, { ownerId, placedBy: undefined, abandonedBy: null, advanceLimit: null, station: craft.station });
}

/**
 * THE FIRST TO TAKE WHAT IS ANYBODY'S OWNS IT: every craft of the vessel is the account's from here, or none, when the account
 * has no place left for one. `undo` gives it back as it was; `told` says it to those who had not been seen for so long, for when
 * they come back, once the taking stands.
 */
export function takeOver(u: UniverseCore, rec: VesselRec, accountId: AccountId): { ok: true; undo(): void; told(): void } | { ok: false; reason: string } {
  const before = rec.crafts.map(handsOf);
  // (A rocket somebody made ready for others is lent, not lost.)
  const lost = isClaimable(u, rec);
  const undo = (): void => rec.crafts.forEach((c, i) => void (c.ownerId !== before[i]!.ownerId && handTo(u, rec, c, before[i]!)));
  for (const c of rec.crafts) {
    if (!isCraft(u, c)) continue;
    const full = c.ownerId === accountId ? null : slotRefusal(u, accountId, c.vehicleId);
    if (full !== null) {
      undo();
      return { ok: false, reason: full };
    }
    giveTo(u, rec, c, accountId);
  }
  const told = (): void => {
    if (!lost) return;
    rec.crafts.forEach((c, i) => {
      const was = before[i]!.ownerId;
      if (was !== null && was !== c.ownerId) for (const a of ownersBehind(u, was)) u.wentWhileAway(rec, c, a, 'expired');
    });
  };
  return { ok: true, undo, told };
}

/**
 * Give up a craft. Not docked: it becomes nobody's and its place is free. Docked: it stays part of the assembly, nobody's, and
 * goes on counting on the account's quota while the assembly exists. `scrap`: a vessel that is nobody's then, and that nobody
 * else sits in, is removed.
 */
export function abandon(u: UniverseCore, accountId: AccountId, craftId: string, scrap: boolean): boolean {
  const found = findCraft(u, craftId);
  if (!found || !may(u, accountId, 'scrap', found.rec, found.craft)) return false;
  const { rec, craft } = found;
  handTo(u, rec, craft, { ownerId: null, placedBy: undefined, abandonedBy: rec.crafts.length > 1 ? countsFor(u, craft, accountId) : null, advanceLimit: null, station: false });
  if (!rec.crafts.some((c) => c.ownerId !== null)) rec.expiryBaseWallMs = u.wall;
  u.writeRow(rec);
  if (scrap && rec.crafts.every((c) => c.ownerId === null) && u.pilotsAboard(rec.id, true).every((p) => p.accountId === accountId) && !scrappedOnPad(u, rec)) removeVessel(u, rec, 'recovered', true);
  return true;
}

/** An account is seen: all that is its own, and its crews', is kept from now on. Nothing of a vessel is written for it; whoever shows one is told that its date is another. */
export function renew(u: UniverseCore, accountId: AccountId): void {
  const a = u.account(accountId);
  const rows: { rec: VesselRec; date: number | null }[] = [];
  const crews = [...u.owned.keys()].filter((id) => u.crews.has(id) && u.crews.role(id, accountId) !== null).sort();
  for (const id of new Set([accountId, ...crews].flatMap((owner) => [...(u.owned.get(owner) ?? [])]))) {
    const rec = u.vessels.get(id);
    if (rec) rows.push({ rec, date: expiryOf(u, rec).atWallMs });
  }
  a.lastSessionWallMs = u.wall;
  u.write({ kind: 'account', accountId, lastSessionWallMs: a.lastSessionWallMs, sessions: a.sessions });
  for (const { rec, date } of rows) if (expiryOf(u, rec).atWallMs !== date) u.effect({ kind: 'census', vesselId: rec.id });
}

/** The universe was down between two wall times: an outage longer than `outageExtensionThreshold` moves every date by its length. A server that sleeps is not down. */
export function noteOutage(u: UniverseCore, fromWallMs: number, toWallMs: number): boolean {
  const length = toWallMs - fromWallMs;
  if (length <= u.rules.expiry.outageExtensionThreshold * 1000) return false;
  for (const a of u.accounts.values()) {
    a.lastSessionWallMs += length;
    u.touch('account', a.id);
  }
  for (const rec of u.vessels.values()) rec.expiryBaseWallMs += length;
  if (u.lastSweepWallMs !== null) u.lastSweepWallMs += length;
  u.touch('meta', 'sweep');
  u.write({ kind: 'outage', fromWallMs, toWallMs });
  return true;
}

// ---------------------------------------------------------------------------------------------------- quotas

/** The crafts on an account's quota, vehicles or structures: those it owns or gave to a crew, and those it abandoned while docked for as long as their assembly exists. */
function counted(u: UniverseCore, accountId: AccountId, structures: boolean): { rec: VesselRec; craft: Craft }[] {
  const out: { rec: VesselRec; craft: Craft }[] = [];
  for (const id of u.owned.get(accountId) ?? []) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    for (const craft of rec.crafts) if (isCraft(u, craft) && isStructure(u, craft) === structures && ((craft.placedBy ?? craft.ownerId) === accountId || (craft.abandonedBy === accountId && rec.crafts.length > 1))) out.push({ rec, craft });
  }
  return out;
}

/** (A module that stands in a town is on the quota of whoever placed it.) */
export const slotsUsed = (u: UniverseCore, accountId: AccountId, structures = false): number => counted(u, accountId, structures).length + (structures ? (u.towns?.placedBy(accountId) ?? 0) : 0);

/** How many of what stands unused longest a refusal names. */
const NAMED = 3;

/** Why an account may not have `more` crafts of the kind of this vehicle, with what it left longest ago; or null. Nothing is ever removed for it. */
export function slotRefusal(u: UniverseCore, accountId: AccountId, vehicleId: string, more = 1): string | null {
  const structure = kindOf(u, vehicleId) === 'structure';
  const most = structure ? u.rules.expiry.structureSlots : u.rules.expiry.shipSlots;
  const used = slotsUsed(u, accountId, structure);
  if (used + more <= most) return null;
  if (used < most) return `${more} ${structure ? 'structures' : 'craft'} go up with this launch, and only ${most - used} of your ${most} ${structure ? 'structure' : 'ship'} slots ${most - used === 1 ? 'is' : 'are'} free`;
  const unused = counted(u, accountId, structure)
    .filter(({ rec, craft }) => rec.status === 'passive' && rec.pad === null && craft.abandonedBy === null)
    .sort((a, b) => a.rec.expiryBaseWallMs - b.rec.expiryBaseWallMs || (a.craft.craftId < b.craft.craftId ? -1 : 1))
    .slice(0, NAMED)
    .map(({ rec, craft }) => `${craft.name} (${spanText(Math.max(60, (u.wall - rec.expiryBaseWallMs) / 1000))})`);
  return `All ${most} ${structure ? 'structure' : 'ship'} slots are in use: abandon a ${structure ? 'structure' : 'ship'} that is not docked${unused.length > 0 ? `. Unused longest: ${unused.join(', ')}` : ''}`;
}

/** How far around a place its vehicles are counted, m. */
const PLACE_REACH = 100;

/** Why no more vehicles may be put down at a place of a body (fixed to it, m), or null: what stands closely together is what costs whoever comes there. */
export function placeRefusal(u: UniverseCore, bodyId: string, at: Vec3): string | null {
  const most = u.rules.expiry.vehiclesPerPlace;
  let n = 0;
  for (const id of u.resting.nearFixed(bodyId, at, PLACE_REACH)) for (const c of u.vessels.get(id)?.crafts ?? []) if (isCraft(u, c) && !isStructure(u, c)) n++;
  return n < most ? null : `${n} vehicles stand here already: find a place ${PLACE_REACH * 2} m from them`;
}

// ------------------------------------------------------------------------------------------------- the sweep

export interface SweepReport {
  removed: { vesselId: string; reason: RemovalReason }[];
  deferred: string[];
  accountsDeleted: string[];
}

/** True when a sweep is due (every `sweepInterval` of wall time). Whoever answers anybody sweeps first. */
export function sweepDue(u: UniverseCore): boolean {
  return u.lastSweepWallMs === null || u.wall - u.lastSweepWallMs >= u.rules.expiry.sweepInterval * 1000;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * What is past its date goes. Only vessels nobody flies, holds or has on a pad; one that is reserved waits for its release. In id
 * order throughout: a directory restored from its store sweeps as the one that never stopped.
 */
export function sweep(u: UniverseCore): SweepReport {
  const e = u.rules.expiry;
  const { wall } = u;
  const since = u.lastSweepWallMs ?? 0;
  u.lastSweepWallMs = wall;
  u.touch('meta', 'sweep');
  const report: SweepReport = { removed: [], deferred: [], accountsDeleted: [] };
  // (Written ahead: a restart finds whoever was here no longer unseen than one sweep.)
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
  const debris = new Map<string, VesselRec[]>();
  const nobodys = new Map<string, VesselRec[]>();
  const put = (into: Map<string, VesselRec[]>, key: string, rec: VesselRec): void => void (into.get(key)?.push(rec) ?? into.set(key, [rec]));
  for (const rec of [...u.vessels.values()].sort((a, b) => byText(a.id, b.id))) {
    if (rec.status !== 'passive' || rec.pad !== null) continue;
    if (!rec.landed && beyond(u, rec)) {
      remove(rec, 'lost');
      continue;
    }
    const keep = keepOfVessel(u, rec);
    if (keep.removeAtWallMs !== null && keep.removeAtWallMs <= wall) {
      remove(rec, 'expired');
      continue;
    }
    // (It has become anybody's since the last sweep: whoever shows it says so.)
    if (keep.claimableAtWallMs !== null && keep.claimableAtWallMs <= wall && keep.claimableAtWallMs > since) u.effect({ kind: 'census', vesselId: rec.id });
    const owner = rec.crafts.find((c) => c.ownerId !== null)?.ownerId ?? null;
    if (owner === null) put(nobodys, rec.bodyId, rec);
    else if (keep.cls === 'wreck' || keep.cls === 'debris') put(debris, owner, rec);
  }
  const oldestFirst = (a: VesselRec, b: VesselRec): number => a.expiryBaseWallMs - b.expiryBaseWallMs || byText(a.id, b.id);
  for (const [, list] of [...debris].sort(([a], [b]) => byText(a, b))) for (const rec of list.sort(oldestFirst).slice(0, Math.max(0, list.length - e.debrisPerAccount))) remove(rec, 'limit');
  for (const [, list] of [...nobodys].sort(([a], [b]) => byText(a, b))) {
    // (A craft anybody may still take goes after every piece that nobody can fly.)
    const flies = (r: VesselRec): number => Number(r.crafts.some((c) => isCraft(u, c)));
    for (const rec of list.sort((a, b) => flies(a) - flies(b) || oldestFirst(a, b)).slice(0, Math.max(0, list.length - e.unownedPerSoi))) remove(rec, 'limit');
  }
  for (const vesselId of makeRoom(u, Math.floor(e.pressureStart * e.lobbyObjectCap))) report.removed.push({ vesselId, reason: 'pressure' });
  // An account that has nothing, that nobody acts for and that was not here for `accountRetention`.
  const acting = new Set([...u.pilots.values()].map((p) => p.accountId));
  for (const a of [...u.accounts.values()].sort((x, y) => byText(x.id, y.id))) {
    if (acting.has(a.id) || (u.owned.get(a.id)?.size ?? 0) > 0 || (u.towns?.placedBy(a.id) ?? 0) > 0 || (after(a.lastSessionWallMs, e.accountRetention) ?? NEVER) > wall) continue;
    u.accounts.delete(a.id);
    u.persons.delete(personId(a.id));
    report.accountsDeleted.push(a.id);
  }
  return report;
}

/** Past the edge of the system, where it is now on the live clock as far as its way is computed. */
function beyond(u: UniverseCore, rec: VesselRec): boolean {
  const chain = u.chains.get(rec.id);
  const at = Math.max(rec.headTick, Math.min(u.liveTick(), chain ? chain.endTick : rec.headTick));
  const s = at === rec.headTick ? { bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } } : chain ? chainStateAt(chain, at) : null;
  return s !== null && isLost(u, s.bodyId, s.r, s.v);
}

/**
 * A UNIVERSE THAT RUNS FULL takes debris first, then wrecks, then crafts nobody owns, then vehicles and at last stations whose
 * owners' dates have passed; of each what was left longest ago. Never what an owner seen within `pressureFloor` has: when that is
 * all there is, it is the operator's to decide (`passive_fill`).
 */
function leftBehind(u: UniverseCore): VesselRec[] {
  const out: { rec: VesselRec; order: number; seen: number }[] = [];
  for (const rec of u.vessels.values()) {
    if (rec.status !== 'passive' || rec.pad !== null || rec.reservation !== null) continue;
    const { cls, by, lastSeenWallMs: seen, claimableAtWallMs: claimable } = keepRow(u, rec);
    if (cls === 'world') continue;
    const order = cls === 'debris' ? 0 : cls === 'wreck' ? 1 : by === null ? 2 : cls === 'vehicle' ? 3 : 4;
    if (order > 2 && (claimable === null || Math.max(claimable, after(seen, u.rules.expiry.pressureFloor) ?? NEVER) > u.wall)) continue;
    out.push({ rec, order, seen });
  }
  return out.sort((a, b) => a.order - b.order || a.seen - b.seen || byText(a.rec.id, b.rec.id)).map((x) => x.rec);
}

/** What was left behind goes until at most `upTo` passive objects are stored. Returns the ids removed. */
function makeRoom(u: UniverseCore, upTo: number): string[] {
  const gone: string[] = [];
  if (u.passiveCount <= upTo) return gone;
  for (const rec of leftBehind(u)) {
    if (u.passiveCount <= upTo) break;
    if (removeVessel(u, rec, 'pressure') === 'removed') gone.push(rec.id);
  }
  return gone;
}

/** A launch into a full universe: what was left behind makes room for it. Refused only when nothing was. */
export function capAllowsLaunch(u: UniverseCore): { ok: true } | { ok: false; reason: string } {
  const cap = u.rules.expiry.lobbyObjectCap;
  if (u.passiveCount >= cap) makeRoom(u, cap - 1);
  return u.passiveCount < cap ? { ok: true } : { ok: false, reason: 'The universe is full: everything stored in it belongs to a pilot who was here lately' };
}
