/**
 * WHO IS ABOUT, AND IN WHICH ISLAND. The directory says who is in the world and when they leave it; here everybody who is there is put
 * into the island that has what they stand on, or is near, and taken along when that changes. Whoever is near nobody gets an island of
 * their own, and people who come near each other are in one.
 *
 * Nobody walks at a speed of time no island steps at: whoever is on foot then is only written down, and goes on from there.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { Person, PersonDoc } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { frameIn, type Island, type IslandInput, orbitOf, railsStateAt } from '@/sim/island';
import { clonePerson, encodePerson } from '@/sim/person/codec';
import { placeIn } from '@/sim/person/frames';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { findPart } from '@/sim/vessel/ids';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { personId } from '../persons';
import type { PortClock, PortPilot } from '../port';
import { DIRECTORY_ACCOUNT, TPS } from '../records';
import { absorb } from './absorb';
import type { HostedIsland } from './api';
import { drain } from './effects';
import { reportIsland } from './formation';
import { rouse } from './inputs';
import { epochOf, giveInput } from './journal';
import { islandOfMember } from './world';

/** How often everybody's surroundings are looked at, ms of up-time. */
const LOOK_MS = 500;
/** A parked ship so near somebody on foot is their island's, m; and it is let go again so far from everybody. One that is under way in free space keeps its island as long as they are in it. */
const AT_HAND = 100;
const NEAR = 200;

/** Somebody an island gave up, exactly as they were, until another one has them. */
export interface Between {
  person: Person;
  tick: number;
}

/** Looked at now, or in the next look: somebody came, went or was left behind. */
export function lookAtPeople(host: HostImpl): void {
  host.peopleDue = true;
}

/** Whoever is on their feet in an island. */
const onFeet = ({ island }: HostedIsland): Person[] => island.persons.flatMap(({ person }) => (island.seatOf(person.account) === null && person.mode !== 'station' ? [person] : []));

/** Where a point of a frame is about the body of an island, in axes that do not turn; null: there is no such frame here. */
function placeAbout(island: Island, frame: FrameRef, p: Vec3): Vec3 | null {
  const at = frameIn(island, frame);
  const body = frameIn(island, { kind: 'orbit', body: island.bodyId });
  return at === null || body === null ? null : v3.sub(placeIn(at, p), body.o);
}

/** From a place to the skin of the nearest of its ships, m. */
function toShips({ island }: HostedIsland, at: Vec3): number {
  let least = Infinity;
  for (const m of island.members) least = Math.min(least, v3.dist(island.stateOf(m.vessel.id)!.r, at) - structureOf(m.vessel).boundingRadius);
  return Math.max(0, least);
}

/** From a place to the nearest of its people but one, m. */
function toPeople({ island }: HostedIsland, at: Vec3, but: string): number {
  let least = Infinity;
  for (const { person } of island.persons) {
    const there = person.account === but ? null : placeAbout(island, person.frame, person.p);
    if (there !== null) least = Math.min(least, v3.dist(there, at));
  }
  return least;
}

// ---------------------------------------------------------------------------------------------------- in and out

const say = (host: HostImpl, h: HostedIsland, input: { kind: 'enter'; person: Uint8Array } | { kind: 'exit'; account: string }): boolean => {
  const whole = { ...input, tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: host.u.nextInputSeq(h.id) ?? 0 } as IslandInput;
  const receipt = giveInput(host, h, whole);
  if (receipt.report) absorb(host, h, receipt.report);
  return receipt.accepted;
};

/** An island gives somebody up, just as they are. */
function takeOut(host: HostImpl, h: HostedIsland, account: string): void {
  const person = h.island.person(account)?.person;
  if (person === undefined) return;
  const left = clonePerson(person);
  host.between.set(account, { person: left, tick: h.island.tick });
  say(host, h, { kind: 'exit', account });
  host.u.holder.personOut(h.id, left, h.island.tick, epochOf(host, h.id));
  lookAtPeople(host);
}

/** A vessel has left an island: whoever was in it goes where it goes. */
export function takeAlong(host: HostImpl, h: HostedIsland, vessel: Vessel): void {
  if (h.island.persons.length === 0) return;
  const crafts = new Set(vessel.crafts.map((c) => c.craftId));
  for (const { person } of h.island.persons.slice()) if (person.frame.kind === 'part' && crafts.has(person.frame.craft)) takeOut(host, h, person.account);
}

/** An island is closed with people in it: they are in the one it became part of. */
export function letGoOfAll(host: HostImpl, h: HostedIsland): void {
  for (const { person } of h.island.persons) {
    host.between.set(person.account, { person: clonePerson(person), tick: h.island.tick });
    lookAtPeople(host);
  }
}

/** Somebody as they are at a tick: who drifts free of everything has fallen on until then. */
function asOf(host: HostImpl, { person, tick }: Between, now: number): Person {
  const { frame, p, v } = person;
  if (frame.kind !== 'orbit' || now === tick) return person;
  const { r, v: to } = railsStateAt(orbitOf(host.frames, frame.body, { r: p, v }, tick / TPS), now / TPS);
  return { ...person, p: v3.clone(r), v: v3.clone(to) };
}

/** True: the island has them. */
function putIn(host: HostImpl, h: HostedIsland, who: Between): boolean {
  const person = asOf(host, who, h.island.tick);
  if (frameIn(h.island, person.frame) === null || !say(host, h, { kind: 'enter', person: encodePerson(person) })) return false;
  host.between.delete(person.account);
  host.u.holder.personIn(h.id, h.island.person(person.account)!.person, h.island.tick, epochOf(host, h.id));
  return true;
}

// ---------------------------------------------------------------------------------------------------- where they belong

const lastSeen = (host: HostImpl, account: string, doc: PersonDoc): Between => host.between.get(account) ?? { person: { ...structuredClone(doc), values: [] }, tick: doc.tick };

/** Whoever sits in something that has a shape is there to be seen, and can get up. */
function seated(host: HostImpl, pilot: PortPilot, had: HostedIsland | null): void {
  const h = islandOfMember(host, pilot.vesselId!);
  if (!h || h.tail || host.clones.has(h.island.member(pilot.vesselId!)!.vessel)) return;
  if (had === h) return;
  if (had) takeOut(host, had, pilot.accountId);
  const seat = h.island.seatOf(pilot.principal);
  const doc = host.u.persons.get(personId(pilot.accountId))?.doc;
  const vessel = h.island.member(pilot.vesselId!)!.vessel;
  if (!seat || seat.vesselId !== pilot.vesselId || seat.part === null || !doc) return;
  const form = vessel.parts[findPart(vessel, seat.part)]?.def.form?.stations.find((s) => s.id === seat.item);
  if (!form) return;
  const { person } = lastSeen(host, pilot.accountId, doc);
  const same = person.mode === 'station' && person.frame.kind === 'part' && person.frame.craft === seat.part.craft && person.frame.part === seat.part.part;
  const sits: Person = { ...person, mode: 'station', frame: { kind: 'part', craft: seat.part.craft, part: seat.part.part }, hold: { key: { ...seat.part }, item: form.id, s: 0 }, v: v3.zero(), q: null, ...(same ? {} : { p: v3.fromTuple(form.at), up: v3.fromTuple(form.up) }) };
  putIn(host, h, { person: sits, tick: h.island.tick });
}

/** The island that is to have somebody on foot; null: one of their own. `had`: the one they are in, or that has been told to expect them. */
function choose(host: HostImpl, who: Between, clock: PortClock, bodyId: string, had: HostedIsland | null): HostedIsland | null {
  const { joinDistanceBase: join, islandPartFactor } = host.u.rules.claim;
  const near = [...host.islands.values()].flatMap((h) => {
    if (h.clockId !== clock.id || h.tail || h.island.bodyId !== bodyId) return [];
    const person = asOf(host, who, h.island.tick);
    const at = whereIn(host, h, person);
    return at === null ? [] : [{ h, ships: toShips(h, at), people: toPeople(h, at, person.account) }];
  });
  const own = near.find((x) => x.h === had);
  const ship = near.filter((x) => x.ships <= join).sort((a, b) => a.ships - b.ships || (a.h.id < b.h.id ? -1 : 1))[0];
  // (Not to and fro between two: only into one that is much nearer.)
  if (own && own.ships <= join * islandPartFactor) return ship && ship !== own && ship.ships < own.ships / 2 ? ship.h : own.h;
  if (ship) return ship.h;
  const alike = near.filter((x) => x.people <= join || (x === own && x.h.island.members.length === 0));
  const first = alike.sort((a, b) => Number(b.h.island.members.length > 0) - Number(a.h.island.members.length > 0) || (a.h.id < b.h.id ? -1 : 1))[0];
  return first?.h ?? null;
}

/** Where somebody is about the body of an island, whether it knows what they stand on or not. */
function whereIn(host: HostImpl, h: HostedIsland, person: Person): Vec3 | null {
  const at = placeAbout(h.island, person.frame, person.p);
  if (at !== null) return at;
  const there = host.u.present?.whereIs(person.id);
  return there?.bodyId === h.island.bodyId ? quat.rotate(host.frames.orientAt(there.bodyId, h.island.ut), there.p) : null;
}

/** Somebody on foot is in the island they belong in. False: it is not ready for them yet. */
function about(host: HostImpl, pilot: PortPilot, had: HostedIsland | null): boolean {
  const { u } = host;
  const account = pilot.accountId;
  const rec = u.persons.get(personId(account));
  const clock = u.clocks.get(pilot.clockId!);
  if (!rec || !clock) return true;
  const person = had?.island.person(account)?.person;
  const who: Between = had && person ? { person, tick: had.island.tick } : lastSeen(host, account, rec.doc);
  const { frame } = who.person;
  const carrier = frame.kind === 'part' ? u.carriers.of(frame.craft) : null;
  if (carrier?.kind === 'vessel') {
    const holds = islandOfMember(host, carrier.vesselId);
    const row = u.vessels.get(carrier.vesselId);
    if (row?.status === 'attended' || row?.status === 'unattended') {
      if (!holds || holds === had) return true;
      if (holds.tail || !steps(host, u.clocks.get(holds.clockId))) return true;
      if (had) takeOut(host, had, account);
      return putIn(host, holds, lastSeen(host, account, rec.doc));
    }
    // (One that is parked is taken into their island below; one that cruises takes them along on paper.)
    if (row?.status !== 'passive') return true;
  }
  if (!steps(host, clock)) {
    if (had) takeOut(host, had, account);
    return true;
  }
  const bodyId = frame.kind !== 'part' ? frame.body : (had?.island.bodyId ?? u.present?.whereIs(rec.doc.id)?.bodyId);
  if (bodyId === undefined) return true;
  const expected = had ?? host.islands.get(rec.island ?? '') ?? null;
  let to = choose(host, who, clock, bodyId, expected?.clockId === clock.id ? expected : null);
  if (to === null) {
    const opened = u.openForPeople(clock.id, bodyId);
    drain(host);
    to = host.islands.get(opened?.id ?? '') ?? null;
  }
  if (to === null || to === had) return true;
  if (had) takeOut(host, had, account);
  if (carrier?.kind === 'vessel') {
    rouse(host, to);
    reportIsland(host, to);
    if (!u.holder.board(to.id, carrier.vesselId, epochOf(host, to.id))) return false;
    drain(host);
  }
  if (putIn(host, to, lastSeen(host, account, rec.doc))) return true;
  // (What they stand on comes into the island because they are expected there.)
  u.holder.personIn(to.id, lastSeen(host, account, rec.doc).person, to.island.tick, epochOf(host, to.id));
  return false;
}

/** Islands of this clock are stepped at the speed people live at, or on rails at one they can walk in. */
const steps = (host: HostImpl, clock: PortClock | undefined): boolean => clock !== undefined && !clock.unpaced && clock.rate <= host.u.rules.time.physicsWarpMax;

/** Everybody who is in the world is in their island. */
export function tendPeople(host: HostImpl): void {
  host.peopleDue = false;
  host.peopleLookUpMs = host.u.up;
  const { u } = host;
  let waits = false;
  if (u.rules.person) {
    const pilots = [...u.pilots.values()].filter((p) => p.kind === 'session' && p.clockId !== null && !p.holding).sort((a, b) => (a.principal < b.principal ? -1 : 1));
    for (const pilot of pilots) {
      const at = [...host.islands.values()].find((h) => h.island.person(pilot.accountId) !== null) ?? null;
      if (at?.tail) continue;
      if (pilot.vesselId !== null) seated(host, pilot, at);
      else {
        // (Nobody flies on the clock they were left on: they are where everybody is.)
        if (pilot.clockId !== u.live.id) u.leaveLoneClock(pilot.clockId!);
        if (!about(host, u.pilots.get(pilot.principal)!, at)) waits = true;
      }
      drain(host);
    }
    for (const h of [...host.islands.values()]) takeAtHand(host, h);
  }
  host.between.clear();
  host.peopleWait = waits;
}

/** A look at everybody is due without anything having happened: they have walked, or wait to come in. */
export const peopleLookDue = (host: HostImpl): boolean => host.peopleWait || host.u.up - host.peopleLookUpMs >= LOOK_MS;

/** What is parked at hand of somebody on foot is their island's, so that it can be climbed into. */
function takeAtHand(host: HostImpl, h: HostedIsland): void {
  const { u } = host;
  if (h.tail) return;
  const { island } = h;
  const back = quat.conj(host.frames.orientAt(island.bodyId, island.ut));
  const ids = new Set<string>();
  for (const { frame, p } of onFeet(h)) {
    const at = placeAbout(island, frame, p);
    if (at === null) continue;
    const there = quat.rotate(back, at);
    for (const id of u.resting.nearFixed(island.bodyId, there, AT_HAND + u.resting.widestOn(island.bodyId))) {
      const rec = u.vessels.get(id);
      if (rec?.status === 'passive' && v3.dist(fixedPosition(rec.x, rec.y, u.system.body(rec.bodyId).radius + rec.z), there) - rec.radius <= AT_HAND) ids.add(id);
    }
  }
  if (ids.size === 0) return;
  rouse(host, h);
  reportIsland(host, h);
  drain(host);
  for (const id of [...ids].sort()) if (host.islands.get(h.id) === h && u.holder.board(h.id, id, epochOf(host, h.id))) drain(host);
}

/** The members of an island that somebody on foot is near, with what they stand on: nobody flies them, and they stay. */
export function besideWalkers(host: HostImpl, h: HostedIsland): Set<string> {
  const stay = new Set<string>();
  const { island } = h;
  const walkers = onFeet(h).flatMap(({ frame, p }) => placeAbout(island, frame, p) ?? []);
  if (walkers.length === 0) return stay;
  const keep = (id: string): void => {
    if (stay.has(id)) return;
    stay.add(id);
    for (const under of host.u.vessels.get(id)?.foot?.on ?? []) if (island.member(under)) keep(under);
  };
  const { joinDistanceBase, islandPartFactor } = host.u.rules.claim;
  for (const { vessel } of island.members) {
    if (stay.has(vessel.id) || host.u.vessels.get(vessel.id)?.islandId !== h.id) continue;
    const reach = structureOf(vessel).boundingRadius + (vessel.hold === null ? joinDistanceBase * islandPartFactor : NEAR);
    const { r } = island.stateOf(vessel.id)!;
    if (walkers.some((at) => v3.dist(at, r) <= reach)) keep(vessel.id);
  }
  return stay;
}

// ---------------------------------------------------------------------------------------------------- what they did

/** Somebody puts their hands on a thing of the world at home: it is a ship of their island first. */
export function takeUp(host: HostImpl, h: HostedIsland, craft: string, account: string, then: (() => void) | null): void {
  host.deferredCalls.push(() => {
    if (host.islands.get(h.id) !== h) return;
    reportIsland(host, h);
    const rec = host.u.holder.wakeFor(h.id, craft, account, then !== null, epochOf(host, h.id));
    drain(host);
    if (rec && host.islands.get(h.id) === h && h.island.member(rec.id)) then?.();
  });
}

/** Who sits and who does not is the island's to say: the directory's seats follow. */
export function seatsAgree(host: HostImpl, h: HostedIsland): void {
  const { u } = host;
  let all = true;
  for (const { person } of h.island.persons) all &&= agrees(host, h, person.account);
  if (all) return;
  host.deferredCalls.push(() => {
    if (host.islands.get(h.id) !== h) return;
    for (const { person } of h.island.persons.slice()) {
      const { account } = person;
      if (agrees(host, h, account)) continue;
      reportIsland(host, h);
      const seat = h.island.seatOf(account);
      if (seat === null) u.holder.gotUp(h.id, account, h.island.tick, epochOf(host, h.id));
      else if (seat.part !== null && seat.item !== null) {
        if (u.vessels.get(seat.vesselId)?.status === 'passive') u.holder.board(h.id, seat.vesselId, epochOf(host, h.id));
        u.holder.satDown(h.id, person, { vesselId: seat.vesselId, place: { key: seat.part, item: seat.item }, number: seat.number }, h.island.tick, epochOf(host, h.id));
      }
      drain(host);
      if (host.islands.get(h.id) !== h) return;
    }
  });
}

function agrees(host: HostImpl, h: HostedIsland, account: string): boolean {
  const pilot = host.u.pilots.get(account);
  if (!pilot || pilot.clockId === null || pilot.holding) return true;
  const seat = h.island.seatOf(account);
  if (pilot.vesselId === null) return seat === null;
  return seat !== null || host.u.vessels.get(pilot.vesselId)?.islandId !== h.id || h.island.person(account)!.person.mode === 'station';
}

/** An island rests: where everybody stands in it is written down to the last digit, for it may be the last that is written of them. */
export function writeDown(host: HostImpl, h: HostedIsland): void {
  for (const { person } of h.island.persons) {
    const doc = host.u.persons.get(person.id)?.doc;
    if (doc && sameFrame(doc.frame, person.frame) && doc.mode === person.mode && v3.dist(doc.p, person.p) === 0 && doc.base + doc.seenTurn === person.base + person.seenTurn && doc.pitch === person.pitch) continue;
    host.u.holder.personAt(h.id, person, h.island.tick, true, epochOf(host, h.id));
  }
}
