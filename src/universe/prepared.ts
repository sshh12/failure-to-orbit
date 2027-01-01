/**
 * PREPARED VEHICLES: a vehicle that stands ready on its pad with nobody aboard. It is a passive row with the pad's
 * interval in the phase 'prepared': no island, no build, no compute. A player orders one, a site keeps one (site data,
 * `standing`), and a pilot who steps out of a vehicle that still stands on its pad leaves one behind.
 *
 * One that was ordered, or that a site keeps, is lent: whoever its order names may take the seat, the craft is theirs from
 * then on, and it goes back to whose it was if they step out again without having flown it. One that a pilot stepped out of
 * changes hands no more than any other craft: its own access says who may fly it.
 *
 * It holds a pad that launches wait for, so it is bounded: a few per account, a share of a site's pads of a class with
 * one always left to the queue, a stay that is renewed only while nobody waits, and a shorter one as soon as somebody does.
 */
import type { Use } from '@/core/contracts/assembly';
import type { AccountId } from '@/core/contracts/ids';
import type { BoardAccess, PadClass } from '@/core/contracts/net';
import { mayUse } from '@/core/rights';
import { countsFor, craftToFly, findCraft, linked, may, ownersBehind, thingOf } from './access';
import { upMsAtTick } from './clock';
import type { UniverseCore } from './core';
import { giveTo, takeOver } from './keep';
import { isCraft } from './kinds';
import { PAD_STAY, admitLaunch, cycleTicks, fits, intervalOf, padRefusal, padsOf, rollBack, setStay, standOnPad, standsOnPad, stayUntil, timerKey, usablePads, writeInterval, armInterval } from './pads';
import { sessionOf } from './principal';
import { mountBlocked, recoverResting } from './range';
import { TPS, ticksOf, type ClockRec, type Craft, type PadRec, type PilotRec, type QueueEntry, type VehicleFacts, type VesselRec } from './records';
import { timerKind } from './timers';
import { intervalName, type PadInterval } from './timetable';

export interface PrepareRequest {
  site: string;
  /** Null: whichever pad is free, the smallest that takes the vehicle first. */
  pad: string | null;
  name: string;
  access: BoardAccess;
}

export type PrepareAnswer = { ok: true; vesselId: string; siteId: string; padId: string } | { ok: false; reason: string };

/** The stay of a site's own vehicle, s: it never goes by itself, so nothing has to wake for it. */
const SITE_STAY = 100 * 365.25 * 86400;

/** How long a vehicle stands with nobody aboard before its stay is looked at, ticks. */
const stayOf = (u: UniverseCore, ready: NonNullable<PadInterval['ready']>): number => ticksOf(ready.by === 'site' ? SITE_STAY : u.rules.pads.preparedStay);

const minutes = (seconds: number): string => (seconds >= 7200 ? `${Math.round(seconds / 3600)} hours` : seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds)} s`);

/** The prepared interval a pad has on the live clock now, or null. */
function readyOn(u: UniverseCore, pad: PadRec): PadInterval | null {
  const at = pad.timetable.at(u.liveTick());
  return at?.phase === 'prepared' && at.ready !== null ? at : null;
}

/** How many more prepared vehicles a site's pads of a class may hold: a share of them, never the last one. Negative: pilots who stepped out left more there. */
function roomFor(u: UniverseCore, siteId: string, cls: PadClass): number {
  const pads = [...padsOf(u).values()].filter((p) => p.siteId === siteId && p.class === cls && !p.withdrawn);
  const most = pads.length < 2 ? 0 : Math.min(pads.length - 1, Math.max(1, Math.floor(pads.length * u.rules.pads.preparedShare)));
  return most - pads.filter((p) => readyOn(u, p) !== null).length;
}

/** How many vehicles stand ready on an account's count: what is its crew's counts for whoever launched it. */
const standingFor = (u: UniverseCore, accountId: AccountId): number => [...padsOf(u).values()].filter((p) => readyOn(u, p)?.accountId === accountId).length;

/** Everybody who is told of what becomes of a vehicle that stands ready. */
const toldOf = (u: UniverseCore, ready: NonNullable<PadInterval['ready']>): AccountId[] => (ready.ownerId === null ? [] : [...ownersBehind(u, ready.ownerId)]);

/** Who may board a vehicle that stands ready, as everybody is told it. (Where an owner has no crew "crew" is nobody else.) */
export function boardAccess(u: UniverseCore, rec: VesselRec, ready: NonNullable<PadInterval['ready']>): BoardAccess {
  if (ready.access !== null) return ready.access;
  const { owner, access } = thingOf(u, rec, rec.crafts[0]!);
  return access.take === 'crew' && owner !== null && !u.crews.has(owner) && u.crews.mates(owner).length === 0 ? 'owner' : access.take;
}

/** The launches that wait on the live clock for a pad of the site and whose sessions are there. */
const waitingFor = (u: UniverseCore, siteId: string): QueueEntry[] => u.queue.filter((q) => q.request.site === siteId && q.clockId === u.live.id && q.pad === undefined && u.pilots.get(q.principal)?.connected !== false);

const waitsFor = (u: UniverseCore, pad: PadRec): boolean => waitingFor(u, pad.siteId).some((q) => fits(pad, q.facts));

/** A launch waits for the pad of a vehicle that has to make way for it: what its pilots have used of its longest stay counts on. (A site's own never makes way.) */
const staysOnCount = (u: UniverseCore, pad: PadRec, by: NonNullable<PadInterval['ready']>['by']): boolean => by !== 'site' && waitsFor(u, pad);

/** The up-time the longest stay with a pilot aboard ends, for a vehicle first boarded at `flownUpMs`. */
const stayEndUpMs = (u: UniverseCore, flownUpMs: number): number => flownUpMs + u.rules.pads.maxStay * 1000;

/** Make an interval a prepared one from now: its stay begins, nobody is aboard. `accountId`: on whose count it stands. */
function becomeReady(u: UniverseCore, pad: PadRec, interval: PadInterval, ready: NonNullable<PadInterval['ready']>, accountId: AccountId | null): void {
  interval.phase = 'prepared';
  interval.accountId = accountId;
  delete interval.principal;
  interval.ready = ready;
  // (Else a pilot who steps out and in again would begin a new stay each time, and hold the pad against the queue for ever.)
  if (!staysOnCount(u, pad, ready.by)) interval.flownUpMs = null;
  interval.graceUntilUpMs = null;
  interval.countTick = null;
  interval.hotTick = null;
  setStay(u, pad, interval, u.liveTick() + stayOf(u, ready), false);
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
}

/** Stand a new vehicle on `pad` with nobody aboard. */
function standReady(u: UniverseCore, pad: PadRec, ownerId: AccountId | null, name: string, facts: VehicleFacts, access: BoardAccess, by: 'order' | 'site'): VesselRec {
  const tick = u.liveTick();
  const rec = standOnPad(u, pad, tick, ownerId, name, facts);
  const interval = pad.timetable.book(tick, cycleTicks(u), { vesselId: rec.id, accountId: ownerId, clockId: u.live.id, upMs: u.up });
  becomeReady(u, pad, interval, { access, by, ownerId, sinceUpMs: u.up, yieldUpMs: null }, ownerId);
  return rec;
}

/** A pad that can take a prepared vehicle now: free, its mount clear, room left in its class, and no launch waiting for it. */
const takesReady = (u: UniverseCore, pad: PadRec): boolean =>
  !pad.withdrawn && pad.timetable.isFree(u.liveTick(), cycleTicks(u)) && !mountBlocked(u, pad, u.liveTick()) && !waitsFor(u, pad) && roomFor(u, pad.siteId, pad.class) > 0;

/** A player has a vehicle stood ready on a pad (the wire's `prepare`). Needs no seat. */
export function prepare(u: UniverseCore, accountId: AccountId, request: PrepareRequest, facts: VehicleFacts): PrepareAnswer {
  const refuse = (reason: string): PrepareAnswer => ({ ok: false, reason });
  if (!sessionOf(u, accountId)) return refuse('No session');
  if (!u.defs.sites[request.site]) return refuse('No such site');
  const no = padRefusal(u, accountId, facts);
  if (no !== null) return refuse(no);
  const most = u.rules.pads.preparedPerAccount;
  if (standingFor(u, accountId) >= most) return refuse(most === 1 ? 'You already have a vehicle standing ready: fly it, or send it back to the hangar' : `You already have ${most} vehicles standing ready`);
  const pads = usablePads(u, request.site, facts);
  const asked = request.pad === null ? pads : pads.filter((p) => p.padId === request.pad);
  if (asked.length === 0) return refuse(request.pad === null ? 'No pad of this site takes the vehicle' : 'That pad does not take the vehicle');
  const pad = asked.find((p) => takesReady(u, p));
  if (!pad) {
    if (asked.some((p) => waitsFor(u, p))) return refuse('Launches are waiting for the pads of this site: ask to launch, and you are next in the queue');
    if (asked.every((p) => roomFor(u, p.siteId, p.class) <= 0)) return refuse('As many vehicles stand ready at this site as may: one pad of each class stays free for launches');
    return refuse(request.pad === null ? 'Every pad of this site is taken' : 'That pad is taken');
  }
  const cap = admitLaunch(u);
  if (!cap.ok) return refuse(cap.reason);
  const rec = standReady(u, pad, accountId, request.name, facts, request.access, 'order');
  return { ok: true, vesselId: rec.id, siteId: pad.siteId, padId: pad.padId };
}

/** The owner sends a prepared vehicle back to the hangar (the wire's `abandon`). False when the craft is none of those. */
export function sendBack(u: UniverseCore, accountId: AccountId, craftId: string): boolean {
  const at = findCraft(u, craftId);
  const rec = at && at.rec.crafts[0] === at.craft ? at.rec : null;
  const found = rec ? intervalOf(u, rec) : null;
  if (!rec || !found || found.interval.phase !== 'prepared' || !may(u, accountId, 'scrap', rec, rec.crafts[0]!)) return false;
  rollBack(u, found.pad, found.interval, 'Back in the hangar: the pad is free');
  return true;
}

/**
 * The last pilot, `who`, leaves a vehicle that stands on its pad. True when it stays there, prepared, one that was lent its
 * first owner's again; false when it goes to the hangar: nobody had flown to it yet, its engines burn, it stands at another
 * time than everybody's, its time to make way for a launch is over, or its owner has another one standing ready.
 */
export function staysPrepared(u: UniverseCore, who: AccountId, rec: VesselRec, pad: PadRec, interval: PadInterval): boolean {
  const craft = rec.crafts[0];
  if (interval.phase !== 'occupied' || !craft || !craft.command || !standsOnPad(rec) || interval.hotTick !== null || interval.clockId !== u.live.id) return false;
  const was = interval.ready;
  const access = was?.access ?? null;
  const ownerId = access === null ? craft.ownerId : was!.ownerId;
  const counts = ownerId === null || ownerId !== craft.ownerId ? ownerId : countsFor(u, craft, who);
  if (counts !== null && standingFor(u, counts) >= u.rules.pads.preparedPerAccount) return false;
  const by = was?.by ?? 'pilot';
  // (The time it was given to make way in runs on while somebody sits in it.)
  const yieldUpMs = staysOnCount(u, pad, by) ? (was?.yieldUpMs ?? null) : null;
  if (yieldUpMs !== null && yieldUpMs <= u.up) return false;
  if (craft.ownerId !== ownerId) giveTo(u, rec, craft, ownerId);
  const ready = { access, by, ownerId, sinceUpMs: u.up, yieldUpMs };
  becomeReady(u, pad, interval, ready, counts);
  u.writeRow(rec);
  u.effect({ kind: 'notice', accountIds: [who], notice: 'info', text: toldOf(u, ready).includes(who) ? `${craft.name} stands ready on pad ${pad.padId}: come back to it within ${minutes(u.rules.pads.preparedStay)}` : `${craft.name} stands ready on pad ${pad.padId} for whoever comes next`, vesselIds: [rec.id], untilUpMs: null });
  pressPrepared(u, pad.siteId, u.live);
  return true;
}

/** A craft that is nobody's, or whose owner's date has passed, stands on no pad's booking and can be flown: whoever boards it owns it. */
export const isUnclaimed = (u: UniverseCore, rec: VesselRec): boolean =>
  rec.status !== 'tombstone' && rec.crafts.every((c) => thingOf(u, rec, c).owner === null) && rec.crafts.some((c) => c.command) && u.pilotsAboard(rec.id, true).length === 0 && intervalOf(u, rec) === null;

/** A ship an account lost is still there, and nobody's. */
export function isBoardable(u: UniverseCore, lost: { vesselId: string; craftId: string }): boolean {
  const rec = u.vessels.get(lost.vesselId);
  return rec !== undefined && rec.crafts.some((c) => c.craftId === lost.craftId) && isUnclaimed(u, rec);
}

/**
 * May an account have a vehicle that is not its own by sitting down in it? One that is lent, if it is lent to them; one nobody
 * owns, whoever comes. Null: it does not change hands, and they sit in it by their right to it or not at all (`access.may`).
 */
export function mayHave(u: UniverseCore, accountId: AccountId, rec: VesselRec): { ok: true } | { ok: false; reason: string } | null {
  if (craftToFly(u, rec, accountId)?.ownerId === accountId) return null;
  const found = intervalOf(u, rec);
  if (!found) return isUnclaimed(u, rec) ? { ok: true } : null;
  const { phase, ready } = found.interval;
  if (phase !== 'prepared' || !ready || ready.access === null || u.pilotsAboard(rec.id, true).length > 0 || !rec.crafts.some((c) => c.command)) return null;
  if (ready.access === 'owner') return { ok: false, reason: 'Only its owner may board it' };
  if (ready.access === 'crew' && !toldOf(u, ready).some((a) => linked(u, a, accountId))) return { ok: false, reason: 'Only its owner and the pilots linked with them may board it' };
  return { ok: true };
}

/** May an account do so with a craft: because the vehicle is lent to them, or by their right to it. A door, a lever, a seat taken by hand and one taken from the menu all ask here. */
export const mayHandle = (u: UniverseCore, accountId: AccountId, act: Use, rec: VesselRec, craft: Craft): boolean =>
  (act === 'edit' ? null : mayHave(u, accountId, rec)?.ok) ?? mayUse(accountId, thingOf(u, rec, craft), act, u.crews);

/** Whoever sits down in what they may have has it from here (`mayHave`); it can be taken back when the seat is refused after all. Null: nothing changes hands. */
export function claim(u: UniverseCore, pilot: PilotRec, rec: VesselRec): ReturnType<typeof takeOver> | null {
  const has = mayHave(u, pilot.accountId, rec);
  return has?.ok ? takeOver(u, rec, pilot.accountId) : has;
}

/** A pilot has taken the seat of a prepared vehicle: the pad is occupied, and the longest stay with a pilot aboard begins. */
export function boarded(u: UniverseCore, pilot: PilotRec, rec: VesselRec): void {
  const found = intervalOf(u, rec);
  if (!found || found.interval.phase !== 'prepared') return;
  const { pad, interval } = found;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : undefined;
  if (!clock) return;
  const tick = u.tickOf(clock);
  const { ready } = interval;
  const others = ready ? toldOf(u, ready).filter((a) => a !== pilot.accountId) : [];
  const counts = ready !== null && staysOnCount(u, pad, ready.by);
  interval.phase = 'occupied';
  interval.accountId = pilot.accountId;
  if (pilot.kind === 'goal') interval.principal = pilot.principal;
  else delete interval.principal;
  interval.clockId = clock.id;
  interval.seatedUpMs = u.up;
  interval.flownUpMs = counts ? (interval.flownUpMs ?? u.up) : u.up;
  if (ready && !counts) ready.yieldUpMs = null;
  pilot.flown = true;
  // (The stay it had with nobody aboard was longer: the ticks after this one are free again.)
  pad.timetable.setEnd(interval, tick + cycleTicks(u));
  setStay(u, pad, interval, tick + ticksOf(Math.max(0, stayEndUpMs(u, interval.flownUpMs) - u.up) / 1000), false);
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
  if (others.length > 0) u.effect({ kind: 'notice', accountIds: others, notice: 'info', text: `${u.callsignOf(pilot.accountId)} has boarded your ${rec.crafts[0]!.name} on pad ${pad.padId}`, vesselIds: [rec.id], untilUpMs: null });
}

/** The tick a prepared vehicle leaves its pad at the latest, for a clock that stands at `now`. */
export function readyUntil(u: UniverseCore, interval: PadInterval, now: number): number {
  const stay = stayUntil(u, interval) ?? interval.toTick;
  const yields = interval.ready?.yieldUpMs;
  return Math.max(now, yields == null ? stay : Math.min(stay, now + Math.round(((yields - u.up) * TPS) / 1000)));
}

/** The timer of a prepared interval: the end of its stay, or when it yields to a launch. */
export function armPrepared(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  const clock = u.clockOf(interval.clockId);
  const until = stayUntil(u, interval);
  // (A site's own goes only for a booking that comes after it.)
  const stay = clock && until !== null && (interval.ready?.by !== 'site' || until !== interval.stayDeadlineTick) ? upMsAtTick(clock, until) : null;
  const yields = interval.ready?.yieldUpMs ?? null;
  const up = stay === null ? yields : yields === null ? stay : Math.min(stay, yields);
  if (up !== null) u.arm(timerKey('padStay', pad, interval), Math.max(up, u.up), PAD_STAY, pad.key, intervalName(interval));
}

/** The timer is due: it goes to the hangar when a launch waits or another booking follows, or its owner is gone; else its stay begins again. */
export function preparedDue(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  const ready = interval.ready;
  if (!ready) return;
  const waits = ready.by !== 'site' && waitsFor(u, pad);
  const cut = stayUntil(u, interval) !== interval.stayDeadlineTick;
  const over = (stayUntil(u, interval) ?? 0) <= u.liveTick();
  if (waits && (over || (ready.yieldUpMs !== null && ready.yieldUpMs <= u.up))) return rollBack(u, pad, interval, `A launch was waiting for pad ${pad.padId}: the vehicle that stood ready there is back in the hangar`);
  if (over && (cut || (ready.ownerId !== null && !toldOf(u, ready).some((a) => sessionOf(u, a))))) return rollBack(u, pad, interval, `The vehicle that stood ready on pad ${pad.padId} is back in the hangar`);
  ready.yieldUpMs = null;
  interval.flownUpMs = null;
  if (over) setStay(u, pad, interval, u.liveTick() + stayOf(u, ready), false);
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
}

/**
 * Launches wait at a site: as many of the vehicles that stand ready there as there are launches they keep waiting are
 * asked to go, those a pilot stepped out of first. An ordered one has the notice to be boarded in; one that was left has
 * the hold of a seat, counted from when it was left, and no more than what remains of its longest stay; where more were
 * left than a class may hold, the first go at once: a pad of each class is there for a launch. A site's own vehicle never
 * goes: it is anybody's who comes by.
 */
export function pressPrepared(u: UniverseCore, siteId: string, clock: ClockRec): void {
  if (clock.id !== u.live.id) return;
  const waiting = waitingFor(u, siteId);
  if (waiting.length === 0) return;
  const standing = [...padsOf(u).values()].filter((p) => p.siteId === siteId).map((pad) => ({ pad, interval: readyOn(u, pad) })).filter((s): s is { pad: PadRec; interval: PadInterval } => s.interval !== null && s.interval.ready!.by !== 'site');
  let asked = standing.filter((s) => s.interval.ready!.yieldUpMs !== null).length;
  const going = (cls: PadClass | null): number => standing.filter((s) => (cls === null || s.pad.class === cls) && s.interval.ready!.yieldUpMs !== null && s.interval.ready!.yieldUpMs <= u.up).length;
  standing.sort((a, b) => Number(a.interval.ready!.by === 'order') - Number(b.interval.ready!.by === 'order') || a.interval.ready!.sinceUpMs - b.interval.ready!.sinceUpMs || (a.pad.key < b.pad.key ? -1 : 1));
  for (const { pad, interval } of standing) {
    const ready = interval.ready!;
    if (!waiting.some((q) => fits(pad, q.facts))) continue;
    const over = ready.by === 'pilot' && going(null) < waiting.length && roomFor(u, siteId, pad.class) + going(pad.class) < 0;
    if (!over && (ready.yieldUpMs !== null || asked >= waiting.length)) continue;
    if (ready.yieldUpMs === null) asked++;
    const { flownUpMs } = interval;
    const held = ready.by === 'order' && flownUpMs === null ? u.up + u.rules.pads.preparedNotice * 1000 : ready.sinceUpMs + u.rules.pads.reservationHold * 1000;
    ready.yieldUpMs = over ? u.up : Math.max(u.up, Math.min(held, flownUpMs === null ? Infinity : stayEndUpMs(u, flownUpMs)));
    writeInterval(u, pad, interval);
    armInterval(u, pad, interval);
    // (One that goes now is told so when it goes: `preparedDue`.)
    if (ready.ownerId !== null && ready.yieldUpMs > u.up) u.effect({ kind: 'notice', accountIds: toldOf(u, ready), notice: 'info', text: `A launch waits for pad ${pad.padId}: board the vehicle you have standing there within ${minutes(Math.max(0, (ready.yieldUpMs - u.up) / 1000))}, or it goes back to the hangar`, vesselIds: interval.vesselId !== null ? [interval.vesselId] : [], untilUpMs: ready.yieldUpMs });
  }
}

// ------------------------------------------------------------------------------- the vehicles a site keeps ready

const standingAt = (u: UniverseCore, pad: PadRec): { pad: string; vehicle: string } | null => u.defs.sites[pad.siteId]?.standing?.find((s) => s.pad === pad.padId) ?? null;

const STANDING_DUE = timerKind('standingDue', (u, padKey: string) => {
  const pad = padsOf(u).get(padKey);
  const standing = pad ? standingAt(u, pad) : null;
  if (!pad || !standing || !pad.timetable.isFree(u.liveTick(), cycleTicks(u))) return;
  const facts = u.vehicleFacts?.(standing.vehicle, pad.siteId) ?? null;
  if (!facts || !fits(pad, facts)) return;
  // (The range looks at its pads from an island that flies near them: with nobody flying, it looks here.)
  if (mountBlocked(u, pad, u.liveTick()) && recoverResting(u).length === 0) return standingLater(u, pad);
  // What else keeps it off the pad ends with a pad that frees, and that calls it again (`standingLater`).
  if (!takesReady(u, pad) || !admitLaunch(u).ok) return;
  standReady(u, pad, null, u.defs.vehicles[standing.vehicle]?.name ?? standing.vehicle, facts, 'anyone', 'site');
}, false);

/** A pad of a site came free: where the site keeps a vehicle standing and none does, the next one rolls out after a while. */
export function standingLater(u: UniverseCore, freed: PadRec): void {
  if (!u.vehicleFacts) return;
  for (const pad of padsOf(u).values()) {
    const key = `standing:${pad.key}`;
    if (pad.siteId !== freed.siteId || !standingAt(u, pad) || readyOn(u, pad)?.ready?.by === 'site' || (pad !== freed && u.isArmed(key))) continue;
    u.arm(key, u.up + u.rules.pads.rollOutTime * 1000, STANDING_DUE, pad.key);
  }
}

/** The universe opens, or comes back: every site stands its vehicles on their pads. */
export function tendStanding(u: UniverseCore): void {
  for (const pad of padsOf(u).values()) if (u.vehicleFacts && standingAt(u, pad)) u.arm(`standing:${pad.key}`, u.up, STANDING_DUE, pad.key);
}
