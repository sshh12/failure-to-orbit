/**
 * PEOPLE IN ISLANDS, AS THE DIRECTORY HAS THEM. Whoever is in the world on their feet, or sits in something that has a shape, is in an
 * island: that of the ship they are in or near, else one of people alone. The island says when somebody has sat down or got up by
 * their own hands, and the pilot's record follows; what stands about them is theirs to climb into, a parked ship as much as a thing of
 * the world at home, so it is the island's too.
 */
import type { AccountId, CraftId } from '@/core/contracts/ids';
import type { Person } from '@/core/contracts/person';
import { findCraft } from './access';
import { admit, commit, requestReservation } from './claims';
import { companyChanged, planClock, rebind } from './clockPlan';
import type { UniverseCore } from './core';
import { emptied, openIsland } from './islands';
import { cancelSpawn, padGivenUp, standsOnPad } from './pads';
import { onClock, personId, personIs, personOf, type SeatPlace } from './persons';
import { claim, boarded } from './prepared';
import { sessionOf } from './principal';
import type { ClockRec, IslandRec, PilotRec, VesselRec } from './records';
import { wake } from './rosterKeeper';
import { sendHome } from './homecoming';
import { strikeAcceptance, takeSeat } from './sessions';

/** The island somebody is in: that of the ship they sit in, or their own when they are about on their feet. */
export function islandWith(u: Pick<UniverseCore, 'islands' | 'vessels' | 'persons'>, pilot: Pick<PilotRec, 'vesselId' | 'accountId' | 'kind'>): IslandRec | null {
  const id = pilot.vesselId !== null ? (u.vessels.get(pilot.vesselId)?.islandId ?? null) : pilot.kind === 'goal' ? null : (u.persons.get(personId(pilot.accountId))?.island ?? null);
  return id === null ? null : (u.islands.get(id) ?? null);
}

/** An island for whoever is on their feet and near nobody who has one. */
export const openForPeople = (u: UniverseCore, clock: ClockRec, bodyId: string): IslandRec => openIsland(u, clock, [], u.tickOf(clock), 'walk', bodyId);

/** The island has them: from here it says where they are. */
export function personIn(u: UniverseCore, islandId: string, person: Person, tick: number): void {
  const rec = u.persons.get(person.id);
  const island = u.islandRec(islandId);
  if (!rec || !island) return;
  const before = rec.island === null || rec.island === islandId ? undefined : u.islandRec(rec.island);
  personIs(u, person.id, tick, person);
  rec.island = islandId;
  if (before) emptied(u, before);
  // (A ship takes whoever walks in it along to the time it goes to.)
  const pilot = sessionOf(u, person.account);
  if (pilot && pilot.vesselId === null && pilot.clockId !== null && pilot.clockId !== island.clockId) onClock(u, pilot, island.clockId);
}

/** The island gives them up where they were last: nobody steps them until another one has them. */
export function personOut(u: UniverseCore, islandId: string, person: Person, tick: number): void {
  const rec = u.persons.get(person.id);
  if (!rec) return;
  personIs(u, person.id, tick, person);
  if (rec.island !== islandId) return;
  rec.island = null;
  const island = u.islandRec(islandId);
  if (island) emptied(u, island);
}

/** How near it is to whoever is there is not asked: its island says so. */
const AT_HAND = { gap: 0, closingSpeed: 0 };

/** A parked ship is the island's from here, exactly as it stands, with what carries it. False: somebody else has hold of it. */
export function board(u: UniverseCore, islandId: string, vesselId: string): boolean {
  const rec = u.vessels.get(vesselId);
  const island = u.islandRec(islandId);
  if (!rec || !island || (rec.status !== 'passive' && rec.islandId !== islandId)) return false;
  if (rec.islandId === islandId) return true;
  if ((rec.reservation !== null && rec.reservation.islandId !== islandId) || u.pilotsAboard(vesselId, true).some((p) => p.holding)) return false;
  for (const id of rec.foot?.on ?? []) if (u.vessels.get(id)?.status === 'passive' && !board(u, islandId, id)) return false;
  if (!island.copies.has(vesselId) && !admit(u, islandId, vesselId, AT_HAND).ok) return false;
  // (One that hangs in the air was taken with that.)
  return rec.islandId === islandId || (requestReservation(u, islandId, island.epoch, vesselId).ok && commit(u, islandId, island.epoch, vesselId).ok);
}

/** Somebody puts their hands on one of the world's things at home: it is a ship of this island from here. Null: `why` it is not. */
export function wakeFor(u: UniverseCore, islandId: string, craft: CraftId, account: AccountId, told: boolean): VesselRec | null {
  const island = u.islandRec(islandId);
  const now = findCraft(u, craft)?.rec;
  if (!island) return null;
  const woken = now ? { ok: true as const, rec: now } : wake(u, craft, [], island.tick);
  if (woken.ok) return board(u, islandId, woken.rec.id) ? woken.rec : null;
  if (told) u.effect({ kind: 'notice', accountIds: [account], notice: 'info', text: woken.reason, vesselIds: [], untilUpMs: null });
  return null;
}

/** Somebody of an island sits down in a craft of it, by their own hands. `person`: as they sit there. */
export function satDown(u: UniverseCore, islandId: string, person: Person, seat: { vesselId: string; place: Pick<SeatPlace, 'key' | 'item'>; number: number }, tick: number): void {
  const { account } = person;
  const pilot = sessionOf(u, account);
  const island = u.islandRec(islandId);
  const rec = u.vessel(seat.vesselId);
  const clock = island && u.clockOf(island.clockId);
  if (!pilot || pilot.vesselId !== null || !rec || !clock || rec.islandId !== islandId || personOf(u, account)?.island !== islandId) return;
  const has = claim(u, pilot, rec);
  takeSeat(u, pilot, rec, clock, tick, { craft: seat.place.key.craft, place: seat.place }, seat.number);
  // (Written with the seat: whoever leaves from it comes back to it.)
  personIs(u, person.id, tick, person);
  if (has?.ok) has.told();
  boarded(u, pilot, rec);
  cancelSpawn(u, pilot.principal);
}

/** Somebody gets up out of their seat and is on their feet where they sat. The ship is as they leave it. */
export function gotUp(u: UniverseCore, islandId: string, account: AccountId, tick: number): void {
  const pilot = sessionOf(u, account);
  const island = u.islandRec(islandId);
  const rec = pilot && pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const clock = pilot && pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (!pilot || !island || !rec || !clock || rec.islandId !== islandId) return;
  strikeAcceptance(u, clock, pilot.principal);
  clock.members.delete(pilot.principal);
  u.disarm(`engines:${pilot.principal}`);
  pilot.vesselId = null;
  pilot.flown = false;
  delete pilot.seatCraft;
  delete pilot.seatAt;
  u.touch('session', pilot.principal);
  u.effect({ kind: 'seat', accountId: pilot.principal, vesselId: null, clockId: clock.id });
  rec.expiryBaseWallMs = u.wall;
  const others = u.pilotsAboard(rec.id);
  if (others.length > 0) return companyChanged(u, others);
  rec.status = 'unattended';
  u.writeRow(rec);
  if (clock.kind !== 'live' && clock.kind !== 'cohort') {
    rebind(u, clock);
    if (clock.members.size === 0) clock.requestedRate = 1;
    planClock(u, clock, tick);
  }
  if (rec.pad !== null && standsOnPad(rec)) padGivenUp(u, account, rec, 'You left the craft on its pad: it was rolled back to the hangar');
  sendHome(u, account);
}
