/**
 * U2, the solid window; U3, who may interact; the carry limit of 5.2; and what one vessel is for a viewer.
 * Pure readers of a `UniverseCore`.
 */
import type { AccountId } from '@/core/contracts/ids';
import type { Presence, TimeOffer } from '@/core/contracts/net';
import { spanText } from '@/core/spans';
import { TICK_FOR_EVER, chainHorizon } from '@/sim/orbit/conjunction';
import { ownersBehind, partyOf, spokenFor, staysInThePresent } from './access';
import { islandParty } from './claims';
import type { UniverseCore } from './core';
import { joinDistance } from './islands';
import { craftText } from './pilotList';
import { accountsOf } from './principal';
import { TPS, ticksOf, type ClockRec, type Craft, type VesselRec } from './records';

/** Why a solid window ends where it ends. */
export type WindowEnd = 'horizon' | 'limit' | 'chainEnd' | 'guard' | null;

export interface SolidWindow {
  fromTick: number;
  /** The last tick the vessel is solid at; `TICK_FOR_EVER` when nothing ends the window. */
  toTick: number;
  endsBy: WindowEnd;
}

/** Who looks: one account, nobody, or everybody who is there. */
export type Viewer = AccountId | null | ReadonlySet<AccountId>;

/** Why the account may not join another pilot's clock yet (a wait after every join), or null. A link or an invitation asks nothing. */
export function joinWait(u: UniverseCore, accountId: AccountId): string | null {
  const wait = (u.account(accountId).cooldowns.get('join') ?? 0) - u.up;
  return wait > 0 ? `You joined somebody a moment ago: you can join again in ${spanText(Math.ceil(wait / 1000))}, or at once if they invite you` : null;
}

/**
 * WHAT RESTS IS TOUCHED IN THE PRESENT. Ahead of the live clock everything that rests or coasts is an echo, a friend's things
 * too, or whoever comes from five days ahead would take their truck out of everybody's present. As
 * solid there as here is only what `accounts`, who are there themselves, own, and what came ahead with one of them.
 */
const goesAlong = (u: UniverseCore, rec: VesselRec, craft: Craft, accounts: ReadonlySet<AccountId>): boolean =>
  (craft.ownerId !== null && accounts.has(craft.ownerId)) || (rec.headTick > u.liveTick() && craft.broughtBy?.some((a) => accounts.has(a)) === true);

/**
 * A vessel of `clock` comes to rest or coasts from `tick`, or `leaving` steps out of it there: ahead of the live clock it stays
 * solid to everybody it came there with. (Who has stepped out is no member any more when a run without a pilot ends.)
 */
export function broughtAhead(u: UniverseCore, rec: VesselRec, clock: ClockRec | null | undefined, tick: number, leaving: AccountId | null = null): void {
  if (tick <= u.liveTick()) return inThePresent(rec);
  const who = new Set(clock ? accountsOf(u, [...clock.members.keys(), ...(clock.host !== null ? [clock.host] : [])]) : []);
  if (leaving !== null) who.add(leaving);
  if (who.size > 0) for (const c of rec.crafts) c.broughtBy = [...new Set([...(c.broughtBy ?? []), ...who])].sort();
}

/** A vessel is on the live clock again: whoever takes it ahead from here takes it there anew. */
export function inThePresent(rec: VesselRec): void {
  for (const c of rec.crafts) delete c.broughtBy;
}

/** The accounts whose things stand as solid on `clock` as on the live one about `rec`: `viewer`, and the owners of its craft who are beside it there. */
function whoIsThere(u: UniverseCore, rec: VesselRec, clock: ClockRec, viewer: Viewer, t: number): Viewer {
  if (clock.kind === 'live') return viewer;
  const out = new Set(typeof viewer === 'string' ? [viewer] : (viewer ?? []));
  for (const m of clock.members.values()) {
    if (out.has(m.accountId) || !rec.crafts.some((c) => c.ownerId === m.accountId)) continue;
    const own = u.vessels.get(m.vesselId);
    const sep = own && own !== rec ? u.separation(own, rec, Math.max(t, own.headTick, rec.headTick)) : null;
    if (own === rec || (sep && sep.distance - own!.radius - rec.radius <= joinDistance(u, sep.closingSpeed))) out.add(m.accountId);
  }
  return out;
}

/**
 * `advanceLimit(vessel)` of U2 in ticks: the minimum over its craft of each one's policy, not counting what goes along with
 * `accounts` (`goesAlong`); null when no craft counts (no limit).
 */
export function advanceLimitTicks(u: UniverseCore, rec: VesselRec, accounts: ReadonlySet<AccountId>): number | null {
  let least: number | null = null;
  for (const c of rec.crafts) {
    if (goesAlong(u, rec, c, accounts)) continue;
    const t = u.advancePolicyTicks(c);
    if (least === null || t < least) least = t;
  }
  return least;
}

/** The hard guard of U2: no claim carries another owner's craft past `liveTick + leadCap - advanceGuardBand`. */
export const guardTick = (u: UniverseCore): number => u.liveTick() + ticksOf(u.rules.time.leadCap - u.rules.time.advanceGuardBand);

/**
 * The latest tick a viewer may take a vessel to (`limit` of U2): `liveTick + advanceLimit`, anchored to the
 * live clock; null = no limit (the viewer's own vessel, and what came ahead with them).
 */
export function limitTickFor(u: UniverseCore, rec: VesselRec, viewer: Viewer): number | null {
  const lim = advanceLimitTicks(u, rec, typeof viewer === 'string' || viewer === null ? new Set(viewer === null ? [] : [viewer]) : viewer);
  if (lim === null) return null;
  const anchored = u.liveTick() + lim;
  return Math.min(anchored, guardTick(u));
}

/**
 * The solid window of a PASSIVE vessel for a viewer (U2): `head <= t <= min(horizon, limit, chainEnd)`. The
 * chain is extended up to `needTick` first (a viewer or a screening needs it that far, U14); where the
 * chain cannot be computed that far the window ends at its end ("not computed this far ahead"). `later`: the
 * window as it will be when the live clock, which the limit moves with, has run so many ticks on.
 */
export function solidWindow(u: UniverseCore, rec: VesselRec, viewer: Viewer, needTick: number, later = 0): SolidWindow {
  let toTick = TICK_FOR_EVER;
  let endsBy: WindowEnd = null;
  if (!rec.landed) {
    const chain = u.chainOf(rec, needTick);
    if (chain) {
      const horizon = chainHorizon(chain);
      if (horizon.kind === 'tick') {
        toTick = horizon.tick;
        endsBy = 'horizon';
      } else if (horizon.kind === 'unknown' && chain.endTick < toTick) {
        toTick = chain.endTick;
        endsBy = 'chainEnd';
      }
    }
  }
  const lim = limitTickFor(u, rec, viewer);
  if (lim !== null && lim + later < toTick) {
    toTick = lim + later;
    endsBy = lim === guardTick(u) ? 'guard' : 'limit';
  }
  return { fromTick: rec.headTick, toTick, endsBy };
}

/**
 * U2: is `rec` solid for a viewer on `clock` at the clock's tick `t`? On the viewer's clock: yes. Passive,
 * not reserved by another clock, and inside its window: yes. Everything else is an echo.
 */
export function isSolidFor(u: UniverseCore, rec: VesselRec, clock: ClockRec, viewer: Viewer, t: number): boolean {
  if (rec.status === 'tombstone') return false;
  if (rec.status !== 'passive') return rec.clockId === clock.id;
  if (rec.reservation !== null && rec.reservation.clockId !== clock.id) return false;
  if (t < rec.headTick) return false;
  return t <= solidWindow(u, rec, whoIsThere(u, rec, clock, viewer, t), t).toTick;
}

/**
 * U3: may `a` and `b` exchange contact, docking, transfer or control? Only on one clock, or a vessel on a
 * clock with a passive vessel its island has reserved inside its solid window.
 */
export function mayInteract(u: UniverseCore, a: VesselRec, b: VesselRec): boolean {
  if (a.status === 'tombstone' || b.status === 'tombstone') return false;
  const onClock =(r: VesselRec): boolean => r.status !== 'passive' && r.clockId !== null;
  if (onClock(a) && onClock(b)) return a.clockId === b.clockId;
  const [mover, parked] = onClock(a) ? [a, b] : [b, a];
  if (!onClock(mover) || parked.status !== 'passive') return false;
  const res = parked.reservation;
  if (!res || res.clockId !== mover.clockId || mover.islandId !== res.islandId) return false;
  const clock = u.clocks.get(res.clockId);
  const island = u.islands.get(res.islandId);
  if (!clock || !island) return false;
  if (island.tick < parked.headTick) return false;
  return res.committed || island.tick <= solidWindow(u, parked, islandParty(u, island), island.tick).toTick;
}

/**
 * The carry limit of a clock (5.2): the minimum, over every craft aboard a vessel on the clock or reserved
 * by one of its islands whose owner has not explicitly accepted the request in force, of
 * `liveTick + advanceLimit(craft)`; null when no craft limits it. `accepting` adds accounts that accept the
 * request being judged (its author, those who answered its prompt, those who follow the author).
 *
 * A GUEST imposes none: she came onto the clock by her own word, and stays behind when it changes its rate or jumps. An owner
 * who is LINKED with a pilot on the clock has agreed by the link, as for contact (`partyOf`): who is away from the
 * keys, or drops out of a docked pair, does not pin a friend to real time. And of the request in force (no `accepting`) what
 * belongs to the only pilot of a clock imposes none: nobody else takes it along while the connection is down.
 */
export function carryLimit(u: UniverseCore, clock: ClockRec, accepting: ReadonlySet<AccountId> | null = null): { tick: number; vesselIds: string[]; accountIds: string[] } | null {
  const live = u.liveTick();
  let least: number | null = null;
  const vesselIds: string[] = [];
  const accountIds: string[] = [];
  // (An owner agrees by whoever acts for them: a goal takes its owner's craft along as the owner would.)
  const agreed = accepting ?? accountsOf(u, clock.acceptedBy);
  const party = new Set<AccountId>();
  for (const m of clock.members.values()) {
    const guest = !m.bound && m.principal !== clock.host;
    for (const id of partyOf(u, m.accountId)) if (id !== m.accountId || guest || (accepting === null && clock.members.size === 1)) party.add(id);
  }
  const consider = (rec: VesselRec): void => {
    for (const c of rec.crafts) {
      if (spokenFor(c.ownerId, agreed) || spokenFor(c.ownerId, party)) continue;
      const t = live + u.advancePolicyTicks(c);
      if (least === null || t < least) {
        least = t;
        vesselIds.length = 0;
        accountIds.length = 0;
      }
      if (t === least) {
        if (!vesselIds.includes(rec.id)) vesselIds.push(rec.id);
        for (const a of ownersBehind(c.ownerId!)) if (!accountIds.includes(a)) accountIds.push(a);
      }
    }
  };
  for (const id of clock.vessels) {
    const rec = u.vessels.get(id);
    if (rec && rec.status !== 'tombstone') consider(rec);
  }
  for (const island of u.islands.values()) {
    if (island.clockId !== clock.id) continue;
    for (const copy of island.copies.values()) {
      if (copy.reservation !== 'granted') continue;
      const rec = u.vessels.get(copy.vesselId);
      if (rec) consider(rec);
    }
  }
  // The vessels and the owners that hold the limit, BY ID: the answer (and the text made of it) does not depend
  // on the order the vessels came onto the clock (review 1, finding 3's list of decisions by insertion order).
  return least === null ? null : { tick: Math.min(least, guardTick(u)), vesselIds: vesselIds.sort(), accountIds: accountIds.sort() };
}

/** The crafts of `rec` whose owner is among `accountIds`. */
const craftsOf = (rec: VesselRec | undefined, accountIds: readonly string[]): Craft[] => (rec?.crafts ?? []).filter((c) => c.ownerId !== null && ownersBehind(c.ownerId).some((a) => accountIds.includes(a)) && c.parent === null);

/**
 * Why a clock goes no further ahead with what it carries, and what helps: whose craft it is, and that she lets go of it first.
 * (Who flies a ship by leave of its owner cannot let go of it: the leave is to fly it, not to take it out of its owner's time.)
 * `limit`: the vessels that hold it, and the accounts that have not agreed.
 */
export function carryText(u: UniverseCore, limit: { vesselIds: readonly string[]; accountIds: readonly string[] }): string {
  const recs = limit.vesselIds.map((id) => u.vessels.get(id));
  const thing = limit.accountIds.length === 0 ? recs.find((rec) => rec !== undefined && staysInThePresent(rec) !== null) : undefined;
  if (thing) return staysInThePresent(thing)!;
  const names = recs.flatMap((rec) => craftsOf(rec, limit.accountIds).map((c) => craftText(u, c)));
  const flown = recs.filter((rec) => rec !== undefined && u.pilotsAboard(rec.id).length > 0);
  const docked = flown.some((rec) => craftsOf(rec, limit.accountIds).length < rec!.crafts.filter((c) => c.parent === null).length);
  const what = names.length > 0 ? names.join(' and ') : 'Another ship';
  const many = names.length > 1;
  if (flown.length > 0 && !docked) return `${what} ${many ? 'stay' : 'stays'} in the present, whoever flies ${many ? 'them' : 'it'}, unless the owner${many ? 's agree' : ' agrees'}`;
  return docked ? `${what} ${many ? 'are' : 'is'} docked to you and stay${many ? '' : 's'} in the present unless the owner${many ? 's agree' : ' agrees'}: undock first` : `${what} ${many ? 'stay' : 'stays'} in the present unless the owner${many ? 's agree' : ' agrees'}: move away from ${many ? 'them' : 'it'} first`;
}

/** How a vessel exists for a viewer, with the label and the one action that makes it reachable (5.4). */
export interface ViewOf {
  presence: Presence;
  /** `timeOffset`: the vessel's tick less the viewer's (0 when solid on one clock). */
  timeOffset: number;
  label: 'solid' | 'inUse' | 'fatePending' | 'notAvailable' | 'notComputed' | 'ahead' | 'behind';
  offers: TimeOffer[];
}

const days = (ticks: number): string => {
  const s = Math.abs(ticks) / TPS;
  if (s >= 86400) return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 60)} min ${Math.floor(s % 60)} s`;
};

/** The table of ARCHITECTURE 5.4 for one vessel and one viewer whose clock reads `t`. */
export function viewOf(u: UniverseCore, rec: VesselRec, clock: ClockRec, viewerAccountId: AccountId | null, t: number): ViewOf {
  if (rec.status !== 'passive') {
    const other = rec.clockId !== null ? u.clocks.get(rec.clockId) : null;
    if (other && other.id === clock.id) return { presence: 'solid', timeOffset: 0, label: 'solid', offers: [] };
    const theirs = other ? u.tickOf(other) : u.headOf(rec);
    const offset = theirs - t;
    if (offset >= 0 && other) {
      // Ahead of me (or level on another clock): a recorded echo; I can jump to its clock.
      return { presence: 'recordedEcho', timeOffset: offset, label: 'ahead', offers: [{ kind: 'jump', toTick: theirs, toClockId: other.id, vesselId: rec.id, inPhase: false, label: `JUMP +${days(offset)}` }] };
    }
    // Behind me: a projection of its coast; it can be asked to advance, or I hold.
    return { presence: 'projectedEcho', timeOffset: offset, label: 'behind', offers: [{ kind: 'askAdvance', vesselId: rec.id, label: 'ASK TO JOIN' }, { kind: 'hold', label: 'HOLD' }] };
  }
  const offset = rec.headTick - t;
  if (rec.reservation !== null && rec.reservation.clockId !== clock.id) {
    const holder = u.clocks.get(rec.reservation.clockId);
    const holderTick = holder ? u.tickOf(holder) : rec.headTick;
    if (t < holderTick) return { presence: 'projectedEcho', timeOffset: offset, label: 'inUse', offers: [{ kind: 'jump', toTick: holderTick, toClockId: rec.reservation.clockId, vesselId: rec.id, inPhase: false, label: `JUMP +${days(holderTick - t)}` }] };
    return { presence: 'projectedEcho', timeOffset: offset, label: 'inUse', offers: [{ kind: 'hold', label: 'IN USE: HOLD' }, { kind: 'askAdvance', vesselId: rec.id, label: 'ASK TO ADVANCE' }] };
  }
  if (t < rec.headTick) {
    return { presence: 'recordedEcho', timeOffset: offset, label: 'ahead', offers: [{ kind: 'jump', toTick: rec.headTick, toClockId: null, vesselId: rec.id, inPhase: false, label: `JUMP +${days(offset)}` }] };
  }
  const w = solidWindow(u, rec, whoIsThere(u, rec, clock, viewerAccountId, t), t);
  if (t <= w.toTick) return { presence: 'solid', timeOffset: 0, label: 'solid', offers: [] };
  const label = w.endsBy === 'horizon' ? 'fatePending' : w.endsBy === 'chainEnd' ? 'notComputed' : 'notAvailable';
  return { presence: 'projectedEcho', timeOffset: offset, label, offers: [] };
}
