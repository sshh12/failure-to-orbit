/**
 * COMING HOME IN TIME: a company that stands ahead of the live clock is taken back to it.
 *
 * Nothing runs backwards. A vessel at rest on the ground, or coasting on a closed orbit that nothing ever disturbs, is the
 * same vessel at any tick: the ground carries the one, and the other is as well where its conic had it earlier. So the
 * vessel is PARKED at the tick it is at, its row is stated anew at the live tick, and whoever sits in it is seated again on
 * the live clock: the island of the later time closes there and a new one opens here. The head of a row decreases by this and
 * by nothing else (U1), only from ahead of the live clock and only to exactly its tick.
 *
 * A COMPANY COMES TOGETHER OR NOT AT ALL: the ship she is in, whatever is docked to it, carries it or rides on it, everybody in
 * any of them, and her friends on foot beside her. On foot herself, the craft beside her which she may take along and nobody else
 * steers. A truck that went without its cargo would leave it hanging in the air of a later day.
 *
 * NOBODY IS PUSHED ASIDE FOR IT. An arrival in orbit is screened as a jump's is, but for ships of the same company: those were left
 * close together on purpose, and only have to be clear of each other. On the ground the solids are compared with what stands or
 * moves there NOW, on the live clock: spheres always overlap in a town. A craft in the way refuses the home-coming, and she stays
 * where she is. Somebody on foot walks on: they are told, and it is tried again as long as she waits.
 *
 * BY ITSELF it happens to what a pilot leaves behind ahead of the live clock, as soon as nobody of hers is ahead of it any
 * more: a parked lander is part of everybody's present again, not a hole in it until the live clock gets there. What is
 * kept there by something in its way is tried again, ever more rarely, for as long as she is online.
 */
import type { AccountId, PersonId, PrincipalId } from '@/core/contracts/ids';
import type { PersonDoc } from '@/core/contracts/person';
import type { HomeRefusal } from '@/core/contracts/time';
import { v3, type Vec3 } from '@/core/math/vec3';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { makeOrbit, propagate } from '@/sim/orbit';
import { orbitClearForEver, screenChain, type ScreenHit, type ScreenObject } from '@/sim/orbit/conjunction';
import { spanText } from '@/core/spans';
import { linked, may, ownersBehind, partyOf } from './access';
import { dropCopies, releaseCopy } from './claims';
import { arrivalConcerns, dropClockIfEmpty, localState, mayLeave, planClock, rebind, settle, shipText } from './clockPlan';
import type { PersonRec, UniverseCore } from './core';
import { repaceFrom } from './fates';
import { groundBetween, pileOf, roomBetween } from './footprint';
import { appeared, handOver, joinDistance, toPassive } from './islands';
import { hasCraft } from './kinds';
import { onClock } from './persons';
import { sessionOf } from './principal';
import { TPS, VesselRec, ticksOf, type ClockRec, type PilotRec, type TimeAnswer } from './records';
import { screenAgainstClock } from './screening';
import { seatsAgain, strikeAcceptance, takeSeat } from './sessions';
import { timerKind } from './timers';

interface Refusal {
  ok: false;
  reason: string;
  why: HomeRefusal;
  /** Who walks there (`people`). */
  walkers?: readonly PersonId[];
}
const refuse = (why: HomeRefusal, reason: string): Refusal => ({ ok: false, reason, why });

/** Who comes home together. */
export interface Company {
  /** The vessels ahead of the live clock, by id. (What of a pile is in the present already stays there and is in nobody's way.) */
  rows: VesselRec[];
  /** Everybody who acts and comes along, the asker first. */
  pilots: PilotRec[];
  persons: PersonRec[];
}

/** So near is beside each other, m. */
const BESIDE = 50;

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);

/** Where a vessel is at the live tick: on its orbit, or (`coast` null) at rest where it stands. */
interface Home {
  coast: { r: Vec3; v: Vec3 } | null;
}

/** The state of `rec` at `tick`, taken back to the live tick; null when its orbit was not always this one. */
function homeOf(u: UniverseCore, rec: VesselRec, tick: number): Home | null {
  if (rec.landed) return { coast: null };
  const s = localState(u, rec, tick);
  if (!s) return null;
  const orbit = makeOrbit(s.bodyId, u.system.body(s.bodyId).mu, s.r, s.v, tick / TPS);
  if (!orbitClearForEver(u.system, orbit)) return null;
  const then = propagate(orbit, u.liveTick() / TPS);
  return { coast: { r: { ...then.r }, v: { ...then.v } } };
}

/** An account is one of `company`, or linked with one of them. */
const ofCompany = (u: UniverseCore, company: readonly AccountId[], accountId: AccountId): boolean => company.some((a) => linked(u, a, accountId));

// --------------------------------------------------------------------------------------------- who comes along

const flown = (rec: VesselRec): boolean => rec.status !== 'passive' && rec.status !== 'tombstone';
/** The tick a vessel stands at: its clock's, or its head. */
const tickOfRow = (u: UniverseCore, rec: VesselRec): number => (flown(rec) && rec.clockId !== null ? u.tickOf(u.clocks.get(rec.clockId)!) : rec.headTick);

/** The vessel that carries the frame somebody is in; null on the ground, in a town and in free space. */
function carrierOf(u: UniverseCore, { frame }: PersonDoc): VesselRec | null {
  const at = frame.kind === 'part' ? u.carriers.of(frame.craft) : null;
  return at?.kind === 'vessel' ? (u.vessels.get(at.vesselId) ?? null) : null;
}

/** The session of somebody who is out of every seat, on whatever clock they are; null when nobody plays them now. */
function onFoot(u: UniverseCore, { doc }: PersonRec): PilotRec | null {
  const who = sessionOf(u, doc.account);
  return who?.vesselId === null && who.clockId !== null ? who : null;
}

const footingOf = (u: UniverseCore, rec: VesselRec): Vec3 => fixedPosition(rec.x, rec.y, u.system.body(rec.bodyId).radius + rec.z);

/** The craft on the ground beside somebody on foot which they may take along and nobody else steers. */
function craftBeside(u: UniverseCore, me: { bodyId: string; p: Vec3 }, clock: ClockRec, accountId: AccountId): VesselRec[] {
  const live = u.liveTick();
  const ids = new Set([...clock.vessels, ...u.resting.nearFixed(me.bodyId, me.p, BESIDE + u.resting.widestOn(me.bodyId))]);
  return [...ids]
    .map((id) => u.vessels.get(id)!)
    .filter((r) => r.landed && r.bodyId === me.bodyId && (flown(r) ? r.clockId === clock.id : r.headTick > live && r.headTick <= u.tickOf(clock)))
    .filter((r) => v3.dist(footingOf(u, r), me.p) - r.radius <= BESIDE && r.crafts.some((c) => may(u, accountId, 'bringHome', r, c)))
    .filter((r) => u.pilotsAboard(r.id, true).every((p) => p.accountId === accountId))
    .sort(byId);
}

/** The vessels that come with `roots`: all that carries them and all that rides on them, as far as it is ahead of the live clock. */
function together(u: UniverseCore, roots: readonly VesselRec[]): VesselRec[] {
  const live = u.liveTick();
  const rows = new Set(roots.flatMap((r) => (r.landed ? pileOf(u, r) : [r])));
  return [...rows].filter((r) => r.status !== 'tombstone' && tickOfRow(u, r) > live).sort(byId);
}

/** Who comes home when `pilot` asks. Nothing is changed. */
export function companyOf(u: UniverseCore, pilot: PilotRec, clock: ClockRec): Company | Refusal {
  const ship = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const self = [...u.persons.values()].find((p) => p.doc.account === pilot.accountId) ?? null;
  const me = self ? (u.present?.whereIs(self.doc.id) ?? null) : null;
  if (!ship && !self) return refuse('moving', 'No vessel');
  // (Afloat she is on a conic of her own, which nothing screens.)
  if (!ship && !me) return refuse('moving', 'Only from the ground or from aboard: go back to your ship first');
  const under = self && !ship ? carrierOf(u, self.doc) : null;
  const roots = ship ? [ship] : [...(under ? [under] : []), ...craftBeside(u, me!, clock, pilot.accountId)];
  const rows = together(u, roots);
  const ids = new Set(rows.map((r) => r.id));
  const persons = [...u.persons.values()].filter((p) => {
    if (p === self && !ship) return true;
    const on = carrierOf(u, p.doc);
    if (on) return ids.has(on.id);
    if (p.doc.clockId !== clock.id || p.goneUpMs !== null || !linked(u, p.doc.account, pilot.accountId)) return false;
    const at = u.present?.whereIs(p.doc.id);
    const beside = (o: { bodyId: string; p: Vec3 }, radius: number): boolean => at?.bodyId === o.bodyId && v3.dist(at.p, o.p) - radius <= BESIDE;
    return ship ? ship.landed && beside({ bodyId: ship.bodyId, p: footingOf(u, ship) }, ship.radius) : beside(me!, 0);
  });
  const pilots = new Set([pilot]);
  // (One at hold aboard is on a clock of their own and stays there.)
  for (const r of ship && !ids.has(ship.id) ? [ship, ...rows] : rows) for (const p of u.pilotsAboard(r.id)) pilots.add(p);
  for (const p of persons) {
    const who = onFoot(u, p);
    if (who && who.clockId !== clock.id) return refuse('busy', `${p.doc.name} is aboard at another time: it cannot come home now`);
    if (who) pilots.add(who);
  }
  return { rows, pilots: [...pilots], persons: persons.sort((a, b) => (a.doc.id < b.doc.id ? -1 : 1)) };
}

/** Everybody of a company who has to agree before it goes. */
export const askedToGo = (c: Company): PrincipalId[] => c.pilots.map((p) => p.principal);

// --------------------------------------------------------------------------------------------- what is in the way

/**
 * The parked ships near `probe` over [fromTick, toTick] that an island has hold of. No screening counts them, and they are here
 * again as soon as it lets go: the island `rec` leaves does so with the home-coming itself.
 */
function lentOut(u: UniverseCore, rec: VesselRec, probe: VesselRec, fromTick: number, toTick: number): ScreenHit[] {
  const objects: ScreenObject[] = [];
  for (const other of u.vessels.values()) {
    if (other === rec || other.status !== 'passive' || other.landed || other.reservation === null || other.headTick > toTick) continue;
    const chain = u.chainOf(other, toTick);
    if (chain) objects.push({ id: other.id, radius: other.radius, chain, fromTick: other.headTick, toTick });
  }
  const chain = objects.length > 0 ? u.chainOf(probe, toTick) : null;
  if (!chain) return [];
  return screenChain(u.system, { chain, radius: probe.radius }, objects.sort(byId), fromTick, toTick, u.rules.time.jumpArrivalClearance).hits;
}

/** What is in the way of `rec` in orbit at the live tick, as a sentence, or null. `company`: the pilots who come with it, or whose ship it is. Nothing is changed. */
function inTheWay(u: UniverseCore, rec: VesselRec, { r, v }: NonNullable<Home['coast']>, bodyId: string, company: readonly string[]): string | null {
  const live = u.liveTick();
  // (A row of its own at the live tick, under the vessel's id; what is kept of the vessel's coast is put back.)
  const probe = new VesselRec(rec.id, rec.kind, rec.crafts, live, bodyId, rec.radius, rec.massKg);
  Object.assign(probe, { landed: false, foot: null, x: r.x, y: r.y, z: r.z, vx: v.x, vy: v.y, vz: v.z });
  const kept = u.chains.get(rec.id);
  u.chains.delete(rec.id);
  try {
    const t = u.rules.time;
    const end = live + ticksOf(t.jumpArrivalLookahead);
    const tooClose = (h: ScreenHit): boolean => {
      const other = u.vessels.get(h.id);
      if (!other || other === rec) return false;
      const owners = u.ownersOf(other);
      return owners.length === 0 || !owners.every((o) => ofCompany(u, company, o)) || h.distance < rec.radius + other.radius + u.rules.claim.materialiseClearance;
    };
    const hit = screenAgainstClock(u, probe, u.live, new Set(), live, end, t.jumpArrivalClearance).hits.find(tooClose) ?? lentOut(u, rec, probe, live, end).find(tooClose);
    if (hit) return `${shipText(u, hit.id)} is too close to where you would be: wait a little, or change your orbit`;
    // (As a jump: not right beside a pilot she is not linked with.)
    for (const id of [...u.live.vessels].sort()) {
      const other = u.vessels.get(id);
      if (!other || other === rec || other.status !== 'attended') continue;
      if (u.pilotsAboard(id).every((p) => ofCompany(u, company, p.accountId))) continue;
      const sep = u.separation(probe, other, Math.max(live, other.headTick));
      if (sep && sep.distance - rec.radius - other.radius <= joinDistance(u, sep.closingSpeed)) return `You would arrive right beside ${shipText(u, id)}: wait a little, or change your orbit`;
    }
    return null;
  } finally {
    u.chains.delete(rec.id);
    if (kept) u.chains.set(rec.id, kept);
  }
}

/** Without a host a landed vessel is the ground it covers: the first that stands now where one of these does, and how deep. */
function footprintsMeet(u: UniverseCore, rows: readonly VesselRec[]): { id: string; depth: number }[] {
  const live = u.liveTick();
  for (const rec of rows) {
    const ground = u.system.body(rec.bodyId).radius;
    for (const other of [...u.vessels.values()].sort(byId)) {
      if (rows.includes(other) || other.status === 'tombstone' || other.bodyId !== rec.bodyId) continue;
      const here = flown(other) ? other.clockId === u.live.id : other.headTick <= live;
      if (!here || (!flown(other) && !other.landed)) continue;
      const room = other.landed ? groundBetween(ground, rec, other) : (roomBetween(u, rec, other, Math.max(live, rec.headTick, other.headTick)) ?? Infinity);
      if (room < 0) return [{ id: other.id, depth: -room }];
    }
  }
  return [];
}

/** What stands or walks now where a company would come to stand; null when the place is free. */
function placeTaken(u: UniverseCore, { rows, persons }: Pick<Company, 'rows' | 'persons'>): Refusal | null {
  const standing = rows.filter((r) => r.landed);
  // (Whoever is aboard a ship on its orbit is where she is, and that was screened.)
  const down = persons.filter((p) => carrierOf(u, p.doc)?.landed !== false);
  if (standing.length === 0 && down.length === 0) return null;
  const there = u.present?.inTheWay(standing.map((r) => r.id), down.map((p) => p.doc.id)) ?? { vessels: footprintsMeet(u, standing), places: [], persons: [] };
  const more = (depth: number): string => `in this place: ${Math.ceil(depth)} m more between the two are needed`;
  const [ship] = there.vessels;
  if (ship) return refuse('blocked', `${shipText(u, ship.id)} ${u.vessels.get(ship.id)!.landed ? 'stands' : 'is'} ${more(ship.depth)}`);
  const [module] = there.places;
  if (module) return refuse('blocked', `${module.name} stands ${more(module.depth)}`);
  if (there.persons.length === 0) return null;
  const names = there.persons.map((id) => u.persons.get(id)!.doc.name);
  return { ...refuse('people', `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} walking where you would stand: you come home as soon as the place is free`), walkers: there.persons };
}

/** Why the vessels of a company, on `clock` or parked, cannot be at the live tick; null when they can. `accounts`: whose they are, or who comes with them. */
function homeRefusal(u: UniverseCore, company: Pick<Company, 'rows' | 'persons'>, clock: ClockRec | null, accounts: readonly AccountId[]): Refusal | null {
  const { rows } = company;
  const ids = new Set(rows.map((r) => r.id));
  for (const rec of rows) {
    const name = shipText(u, rec.id);
    if (rec.pad !== null) return refuse('busy', 'On the pad: launch first');
    if (rec.integrated || rec.inContact || rec.softCapture) {
      if (rows.length > 1) return refuse('moving', `${name} is not at rest: all of you come home together, or nobody`);
      return refuse('moving', 'Only a ship that stands still on the ground or coasts in orbit can come home');
    }
    if (u.busy.has(rec.id) || (flown(rec) && rec.clockId !== clock?.id)) return refuse('busy', `${name} is in use at another time: it cannot come home now`);
    // (What an island of her own clock has reserved and not touched it lets go.)
    if (rec.reservation !== null && (rec.reservation.clockId !== clock?.id || rec.reservation.committed || rows.length === 1)) return refuse('busy', 'Another ship has hold of yours: undock or move away first');
    if (flown(rec) && clock) {
      const leave = mayLeave(u, rec, u.tickOf(clock));
      if (!leave.ok && !(leave.vesselIds.length > 0 && leave.vesselIds.every((id) => ids.has(id)))) return refuse('moving', leave.reason);
    }
    const tick = tickOfRow(u, rec);
    const s = rec.landed ? null : localState(u, rec, tick);
    const home = homeOf(u, rec, tick);
    if (!home) return refuse('notClosedOrbit', 'Only from a stable orbit or from the ground: this path meets air, ground or another body');
    const no = home.coast ? inTheWay(u, rec, home.coast, s!.bodyId, accounts) : null;
    if (no !== null) return refuse('blocked', no);
  }
  return placeTaken(u, company);
}

// --------------------------------------------------------------------------------------------- the way back

/** An account's wait after its last arrival from an orbit, ms of up-time (`time.homeInterval`). */
const orbitWait = (u: UniverseCore, accountId: string): number => Math.max(0, (u.accountRec(accountId)?.cooldowns.get('home') ?? 0) - u.up);
const cameFromOrbit = (u: UniverseCore, accountId: string): void => {
  u.account(accountId).cooldowns.set('home', u.up + u.rules.time.homeInterval * 1000);
};

/** The parked rows and the people of a company stand at the live tick from here, in one step. It was asked for (`homeRefusal`) and nothing was in the way. */
function bringHome(u: UniverseCore, rows: readonly VesselRec[], persons: readonly PersonRec[]): void {
  const tick = u.liveTick();
  // (One time for all of them: what rested has rested on until the latest.)
  const from = Math.max(tick, ...rows.map((r) => r.headTick), ...persons.map((p) => p.doc.tick));
  const homes = rows.map((rec) => {
    settle(u, rec, from);
    const home = homeOf(u, rec, from);
    if (!home || rec.headTick !== from) throw new Error(`universe: "${rec.id}" has no way home`);
    return home;
  });
  rows.forEach((rec, i) => {
    const island = rec.reservation !== null ? u.islandRec(rec.reservation.islandId) : undefined;
    if (island) releaseCopy(u, island, rec.id, 'parted');
    dropCopies(u, rec);
    u.unindexPassive(rec);
    u.discardChain(rec);
    u.headHome(rec, homes[i]!.coast);
    u.leaveClock(rec);
  });
  for (const p of persons) {
    // (What they lived through since then is theirs: only the date is not. An island gives them up with the vessels it loses.)
    p.doc = { ...p.doc, clockId: u.live.id, tick: Math.min(p.doc.tick, from) - (from - tick) };
    p.island = null;
    u.touch('person', p.doc.id);
  }
  // (An effect, in its order: after the island they leave gave them back, before the one they enter asks for them.)
  u.effect({ kind: 'home', vesselIds: rows.map((r) => r.id), personIds: persons.map((p) => p.doc.id), from, to: tick });
  for (const rec of rows) {
    handOver(u, rec, null, tick);
    u.write({ kind: 'worldline', row: { vesselId: rec.id, kind: rec.landed ? 'landed' : 'conic', bodyId: rec.bodyId, fromTick: tick, toTick: tick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
    u.indexPassive(rec);
    u.writeRow(rec);
    u.effect({ kind: 'census', vesselId: rec.id });
  }
  for (const rec of rows) appeared(u, rec, null);
}

/** What carries the others: none of the rest does. */
const carriers = (u: UniverseCore, rows: readonly VesselRec[]): VesselRec[] => rows.filter((r) => !(r.foot?.on ?? []).some((id) => rows.some((o) => o !== r && o === u.vessel(id))));

/** Whether the company of a pilot may come home now: the refusal, or null. Nothing is changed. */
export function mayComeHome(u: UniverseCore, pilot: PilotRec, clock: ClockRec, company: Company): Refusal | null {
  if (clock.kind === 'live' || u.tickOf(clock) <= u.liveTick()) return refuse('busy', 'You are not ahead of the live clock');
  const ship = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  if (pilot.holding && ship?.status !== 'passive') return refuse('othersAboard', 'Another pilot flies this ship: leave hold first');
  const wait = !ship || ship.landed ? 0 : orbitWait(u, pilot.accountId);
  if (wait > 0) return refuse('soon', `You came home from orbit a moment ago: you can again in ${spanText(Math.ceil(wait / 1000))}`);
  const others = carriers(u, company.rows).find((r) => !r.crafts.some((c) => may(u, pilot.accountId, 'bringHome', r, c)));
  if (others) return refuse('notYours', `${shipText(u, others.id)} carries you, and is not yours to bring home: step down first, or ask its owner`);
  return homeRefusal(u, company, clock, company.pilots.map((p) => p.accountId));
}

/** The company of `pilot` comes home. Who else is on their clock stays there. `agreed`: who was asked and has said yes, the asker among them. */
export function comeHome(u: UniverseCore, pilot: PilotRec, clock: ClockRec, agreed: readonly PrincipalId[]): TimeAnswer {
  const company = companyOf(u, pilot, clock);
  if ('ok' in company) return company;
  const { pilots, persons } = company;
  const unasked = pilots.filter((p) => !agreed.includes(p.principal));
  if (unasked.length > 0) return refuse('othersAboard', `${unasked.map((p) => u.callsignOf(p.accountId)).join(' and ')} would come along and was not asked: ask again`);
  const no = mayComeHome(u, pilot, clock, company);
  if (no) {
    // (She waits for whoever walks there.)
    if (no.why === 'people') {
      tellWalkers(u, pilot, no);
      u.arm(waitKey(pilot.principal), u.up + WALKED_ON, HOME_AGAIN, pilot.principal, clock.id, ...agreed);
    }
    return no;
  }
  const tick = u.tickOf(clock);
  const names = [...new Set(pilots.map((p) => u.callsignOf(p.accountId)))].join(' and ');
  const accounts = new Set(pilots.map((p) => p.accountId));
  const stay = clock.kind === 'cohort' ? [] : [...new Set([...clock.members.values()].map((m) => m.accountId))].filter((id) => !accounts.has(id)).sort();
  // Parked where they are (a pilot at hold has parked theirs already).
  for (const rec of company.rows) {
    if (rec.status === 'passive') continue;
    settle(u, rec, tick);
    if (rec.status === 'cruising') {
      u.leaveClock(rec);
      rec.status = 'passive';
      u.passiveCount++;
      u.indexPassive(rec);
    } else {
      const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
      if (island) island.tick = Math.max(island.tick, tick);
      if (!toPassive(u, rec.id, true)) throw new Error(`universe: "${rec.id}" (${rec.status}) cannot be parked to come home`);
    }
  }
  for (const p of pilots) {
    strikeAcceptance(u, clock, p.principal);
    clock.members.delete(p.principal);
  }
  // (A piece that was only waiting to go has gone. A ship at hold whose moment the live clock has passed is in the present as it is: only its pilot was not.)
  const rows = company.rows.filter((r) => r.status === 'passive');
  if (rows.some((r) => !r.landed)) cameFromOrbit(u, pilot.accountId);
  if (rows.length + persons.length > 0) bringHome(u, rows, persons);
  const ships = [...new Set(pilots.flatMap((p) => (p.vesselId !== null ? (u.vessel(p.vesselId) ?? []) : [])))];
  const meets = new Set(ships.flatMap((rec) => arrivalConcerns(u, rec, u.live, u.liveTick())).filter((id) => !accounts.has(id)));
  for (const [p, asked] of seatsAgain(pilots)) {
    const rec = p.vesselId !== null ? u.vessel(p.vesselId) : null;
    if (rec) takeSeat(u, p, rec, u.live, u.liveTick(), asked);
    else onClock(u, p, u.live.id);
  }
  if (clock.kind !== 'cohort') {
    rebind(u, clock);
    if (clock.members.size > 0) planClock(u, clock);
    else {
      repaceFrom(u, clock, true);
      dropClockIfEmpty(u, clock);
    }
  }
  const untilUpMs = u.up + u.rules.time.departureNoticeTime * 1000;
  const vesselIds = ships.map((r) => r.id);
  if (stay.length > 0) u.effect({ kind: 'notice', accountIds: stay, notice: 'departure', text: `${names} went home to the live clock`, vesselIds, untilUpMs });
  if (meets.size > 0) u.effect({ kind: 'notice', accountIds: [...meets].sort(), notice: 'arrival', text: `${names} ${accounts.size > 1 ? 'have' : 'has'} joined your time`, vesselIds, untilUpMs });
  for (const id of accounts) sendHome(u, id);
  return { ok: true, clockId: u.live.id, rate: 1 };
}

// ------------------------------------------------------------------------------ somebody walks there

/** How long a passer-by is given before the place is looked at again, ms. */
const WALKED_ON = 3000;
const waitKey = (who: PrincipalId): string => `homeWait:${who}`;
/** Whoever was told to step aside is told again only after so long out of the way, ms: asking to come home over and over pesters nobody. */
const TOLD_FOR = 60_000;

/** Whoever walks there is told as they are first seen in the way. */
function tellWalkers(u: UniverseCore, pilot: PilotRec, no: Refusal): void {
  const { cooldowns } = u.account(pilot.accountId);
  const accountIds: AccountId[] = [];
  for (const who of [...new Set((no.walkers ?? []).map((id) => u.persons.get(id)!.doc.account))].sort()) {
    if ((cooldowns.get(`aside:${who}`) ?? 0) <= u.up) accountIds.push(who);
    cooldowns.set(`aside:${who}`, u.up + TOLD_FOR);
  }
  if (accountIds.length > 0) u.effect({ kind: 'notice', accountIds, notice: 'info', text: `${u.callsignOf(pilot.accountId)} comes in here in a moment: step aside`, vesselIds: [], untilUpMs: null });
}

/** Whoever does something else with their time waits no longer to come home. */
export const waitsNoMore = (u: UniverseCore, who: PrincipalId): void => u.disarm(waitKey(who));

const HOME_AGAIN = timerKind('homeAgain', (u, who: string, clockId: string, ...agreed: string[]) => {
  const pilot = u.pilots.get(who);
  const clock = u.clockOf(clockId);
  if (!pilot?.connected || !clock || pilot.clockId !== clockId) return;
  const answer = comeHome(u, pilot, clock, agreed);
  if (!answer.ok && answer.why !== 'people') u.effect({ kind: 'notice', accountIds: [pilot.accountId], notice: 'info', text: `Not home yet: ${answer.reason ?? ''}`, vesselIds: [], untilUpMs: null });
}, false);

// ------------------------------------------------------------------------------ what a pilot leaves behind

/**
 * What the account, those linked with it and their crews have parked ahead of the live clock, and what came there with it: with
 * nobody aboard and nobody of its owners' ahead who may be on the way to it. What stands on each other is one, by the id of the first.
 */
function leftAhead(u: UniverseCore, accountId: AccountId): VesselRec[][] {
  const live = u.liveTick();
  const party = partyOf(u, accountId);
  const hers = (rec: VesselRec): boolean => rec.crafts.some((c) => (c.ownerId !== null && ownersBehind(u, c.ownerId).some((a) => party.has(a))) || c.broughtBy?.includes(accountId) === true);
  let ahead: Set<string> | null = null;
  const awaited = (rec: VesselRec): boolean => {
    if (ahead === null) {
      ahead = new Set();
      for (const p of u.pilots.values()) {
        const clock = p.clockId !== null ? u.clocks.get(p.clockId) : undefined;
        if (clock && u.tickOf(clock) > live) for (const friend of partyOf(u, p.accountId)) ahead.add(friend);
      }
    }
    // (What nobody owns is waited for by whoever took it there.)
    const owners = u.ownersOf(rec);
    return u.pilotsAboard(rec.id, true).length > 0 || (owners.length > 0 ? owners : rec.crafts.flatMap((c) => c.broughtBy ?? [])).some((a) => ahead!.has(a));
  };
  // Debris in orbit waits for the live clock: only a craft is worth an arrival's screening.
  const left = [...u.vessels.values()].filter((r) => r.status === 'passive' && r.headTick > live && r.pad === null && (r.landed || hasCraft(u, r)) && hers(r)).sort(byId);
  const seen = new Set<VesselRec>();
  const out: VesselRec[][] = [];
  for (const rec of left) {
    if (seen.has(rec)) continue;
    const rows = together(u, [rec]);
    for (const r of rows) seen.add(r);
    const ids = new Set(rows.map((r) => r.id));
    const walked = [...u.persons.values()].some((p) => onFoot(u, p) !== null && ids.has(carrierOf(u, p.doc)?.id ?? ''));
    if (rows.length > 0 && !walked && rows.every((r) => r.status === 'passive' && !awaited(r))) out.push(rows);
  }
  return out;
}

/** What the account left ahead of the live clock comes home before the directory does anything later. */
export function sendHome(u: UniverseCore, accountId: AccountId): void {
  if (leftAhead(u, accountId).length > 0) u.arm(`home:${accountId}`, u.up, SEND_HOME, accountId, null, u.rules.time.homeInterval * 1000);
}

/** The longest wait before what could not come home is tried again, ms. */
const RETRY_AT_MOST = 600_000;

/**
 * All that stands on the ground at once, then one ship in orbit per `time.homeInterval`, by id (`after`: the last one looked
 * at). What cannot come stays where it is. While its owner is online a round that left something behind is followed by
 * another after `waitMs`, twice as long after every round; and it is tried when she is back.
 */
const SEND_HOME = timerKind('sendHome', (u, accountId: string, after: string | null, waitMs: number) => {
  const came: VesselRec[] = [];
  const left = leftAhead(u, accountId);
  const bring = (rows: VesselRec[]): boolean => {
    const ids = new Set(rows.map((r) => r.id));
    // (Who sleeps in one of them comes along.)
    const persons = [...u.persons.values()].filter((p) => ids.has(carrierOf(u, p.doc)?.id ?? ''));
    if (homeRefusal(u, { rows, persons }, null, rows.flatMap((r) => u.ownersOf(r))) !== null) return false;
    bringHome(u, rows, persons);
    came.push(...rows);
    return true;
  };
  if (after === null) for (const rows of left) if (rows[0]!.landed) bring(rows);
  // (Of a path that has no way home nothing is asked: it does not change while it is parked.)
  const orbiting = left.filter(([r]) => !r!.landed && (after === null || r!.id > after) && homeOf(u, r!, r!.headTick) !== null);
  const next = orbiting[0];
  const again = (inMs: number, from: string | null, thenMs: number): void => u.arm(`home:${accountId}`, u.up + inMs, SEND_HOME, accountId, from, thenMs);
  const wait = next ? orbitWait(u, accountId) : 0;
  if (next && wait > 0) again(wait, after ?? '', waitMs);
  else {
    if (next && bring(next)) cameFromOrbit(u, accountId);
    if (orbiting.length > 1) again(u.rules.time.homeInterval * 1000, next![0]!.id, waitMs);
    else if (sessionOf(u, accountId)?.connected && leftAhead(u, accountId).some(([r]) => homeOf(u, r!, r!.headTick) !== null)) again(waitMs, null, Math.min(2 * waitMs, RETRY_AT_MOST));
  }
  for (const owner of new Set(came.flatMap((rec) => u.ownersOf(rec)))) {
    if (!sessionOf(u, owner)?.connected) continue;
    const ships = came.filter((rec) => u.ownersOf(rec).includes(owner) && hasCraft(u, rec));
    if (ships.length > 0) u.effect({ kind: 'notice', accountIds: [owner], notice: 'info', text: `Back in the present: ${ships.map((rec) => shipText(u, rec.id)).join(', ')}`, vesselIds: ships.map((rec) => rec.id), untilUpMs: null });
  }
}, false);
