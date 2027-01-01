/**
 * PEOPLE WHILE NOBODY STEPS THEM. An account has one person, and they are somewhere for as long as the account is: on a deck, in a
 * seat, in a ship that has since landed on another body. The island that has them moves them; here is the document that outlives it,
 * written with every act that touched the world, so that whoever comes back wakes up where they went.
 *
 * A place is told in the frame of what carries it (a part of a craft, the turning body), which is why nothing here is corrected when
 * a ship docks, flies on or is set down with them aboard.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { AccountId, CraftId, PartKey, PersonId, PrincipalId } from '@/core/contracts/ids';
import type { Person, PersonDoc } from '@/core/contracts/person';
import type { DocumentFormat } from '@/core/contracts/versions';
import { v3, type Vec3 } from '@/core/math/vec3';
import { placesOf } from '@/sim/control/stations';
import { sameFrame } from '@/sim/person/frames';
import { faceAlong } from '@/sim/person/heading';
import { samePart } from '@/sim/vessel/ids';
import type { PersonRec, UniverseCore } from './core';
import { outOfIsland } from './islands';
import { sessionId, sessionOf } from './principal';
import type { PilotRec } from './records';

/** They are written down again when they have moved this far, m, and never more often than this, ms of up-time. */
const MOVED = 0.25;
const EVERY_MS = 1000;

// ------------------------------------------------------------------------------------------------- document

type Fields = Record<string, unknown>;
const isRecord = (x: unknown): x is Fields => typeof x === 'object' && x !== null && !Array.isArray(x);
const isText = (x: unknown): x is string => typeof x === 'string';
const areNumbers = (x: Fields, names: readonly string[]): boolean => names.every((k) => typeof x[k] === 'number');
const isVec = (x: unknown): boolean => isRecord(x) && areNumbers(x, ['x', 'y', 'z']);
const isKey = (x: unknown): boolean => isRecord(x) && isText(x['craft']) && isText(x['part']);

function isFrame(x: unknown): boolean {
  if (!isRecord(x)) return false;
  if (x['kind'] === 'part') return isText(x['craft']) && isText(x['part']) && (x['joint'] === undefined || isText(x['joint']));
  return (x['kind'] === 'body' || x['kind'] === 'orbit') && isText(x['body']);
}

const MODES: Record<Person['mode'], true> = { stand: true, air: true, ladder: true, station: true, path: true, float: true, swim: true, down: true };

export const PERSON_DOCUMENT: DocumentFormat<PersonDoc> = {
  kind: 'person',
  format: 1,
  upgrade: {},
  check(doc): doc is PersonDoc {
    if (!isRecord(doc) || !isText(doc['id']) || !isText(doc['account']) || !isText(doc['name']) || !isRecord(doc['look'])) return false;
    if (!isText(doc['mode']) || !Object.hasOwn(MODES, doc['mode']) || !isFrame(doc['frame']) || !isVec(doc['p']) || !isVec(doc['v']) || !isVec(doc['up'])) return false;
    if (!areNumbers(doc, ['base', 'seenTurn', 'seenTilt', 'pitch', 'k', 'tick', 'upMs']) || !(doc['clockId'] === null || isText(doc['clockId'])) || !(doc['home'] === null || isKey(doc['home']))) return false;
    const { timers, body, hold, q } = doc;
    if (!isRecord(timers) || !areNumbers(timers, ['coyote', 'hurt', 'water', 'still', 'tip'])) return false;
    if (!isRecord(body) || !areNumbers(body, ['pack', 'o2', 'hurt'])) return false;
    if (!(q === null || (isVec(q) && typeof (q as Fields)['w'] === 'number'))) return false;
    return hold === null || (isRecord(hold) && isKey(hold['key']) && isText(hold['item']) && typeof hold['s'] === 'number');
  },
};

// --------------------------------------------------------------------------------------------- who is where

/** Every account has one person, under its own id. */
export const personId = (accountId: AccountId): PersonId => accountId as string;

export const personOf = (u: UniverseCore, accountId: AccountId): PersonRec | undefined => u.persons.get(personId(accountId));

/** Where somebody stands: their soles, which way they look and which way is up, in the frame. */
export interface Standing {
  frame: FrameRef;
  p: Vec3;
  ahead: Vec3;
  up: Vec3;
}

/** Somebody nobody has seen yet, in the clothes everybody comes in. */
function newDoc(u: UniverseCore, accountId: AccountId, at: Standing): PersonDoc {
  return {
    format: 1, id: personId(accountId), account: accountId, name: u.callsignOf(accountId), look: {},
    frame: at.frame, mode: 'stand', p: v3.clone(at.p), v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.clone(at.up), hold: null,
    body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null },
    clockId: null, tick: 0, upMs: u.up, home: null,
  };
}

/** The person of an account, put down here: at rest, holding nothing. Who they are, what they wear and what they carry is theirs still. */
function putDown(u: UniverseCore, pilot: PilotRec, at: Standing, clockId: string, tick: number): PersonRec {
  const id = personId(pilot.accountId);
  const known = u.persons.get(id);
  const doc = known?.doc ?? newDoc(u, pilot.accountId, at);
  const turned: Person = { ...doc, frame: at.frame, up: at.up, values: [] };
  faceAlong(turned, at.ahead);
  Object.assign(doc, { frame: { ...at.frame }, mode: 'stand', p: v3.clone(at.p), v: v3.zero(), base: turned.base, k: 0, q: null, up: v3.clone(at.up), hold: null, name: u.callsignOf(pilot.accountId), clockId, tick, upMs: u.up });
  doc.timers = { coyote: 0, hurt: doc.timers.hurt, water: 0, still: 0, tip: 0 };
  // (Who changes places in a ship is in its island all the while.)
  const rec: PersonRec = { doc, island: known?.island ?? null, goneUpMs: null };
  u.persons.set(id, rec);
  return rec;
}

/** Somebody comes in on foot. Whatever seat they had is left before. */
export function standAt(u: UniverseCore, pilot: PilotRec, at: Standing, clockId: string): void {
  const clock = u.clocks.get(clockId) ?? u.live;
  outOfIsland(u, personId(pilot.accountId));
  putDown(u, pilot, at, clock.id, u.tickOf(clock));
  pilot.lastInputUpMs = u.up;
  pilot.lastStampedTick = u.tickOf(clock);
  u.touch('input', pilot.principal);
  onClock(u, pilot, clock.id);
}

/** Somebody has sat down in a craft. A goal flies without a person. */
export function sitAt(u: UniverseCore, pilot: PilotRec, seat: { key: PartKey; item: string } | null, craft: CraftId | undefined, clockId: string, tick: number): void {
  if (pilot.kind === 'goal' || craft === undefined) return;
  const key = seat?.key ?? rootOf(u, craft);
  // (Of a craft whose vehicle the library has no more nobody can say where in it they are.)
  if (key === null) return backAgain(u, pilot);
  const { p, ahead, up } = hipsAt(u, key, seat?.item ?? null);
  const { doc } = putDown(u, pilot, { frame: { kind: 'part', craft: key.craft, part: key.part }, p, ahead, up }, clockId, tick);
  doc.mode = 'station';
  if (seat) doc.hold = { key: { ...seat.key }, item: seat.item, s: 0 };
}

/** A pilot's person is left where they are: the link is lost, or their player goes to the menu. Said while the pilot is still on their clock. */
export function goneFrom(u: UniverseCore, pilot: PilotRec): void {
  const rec = pilot.kind === 'goal' ? undefined : personOf(u, pilot.accountId);
  if (!rec || rec.goneUpMs !== null) return;
  const clock = pilot.clockId === null ? undefined : u.clocks.get(pilot.clockId);
  if (clock) Object.assign(rec.doc, { clockId: clock.id, tick: u.tickOf(clock) });
  rec.goneUpMs = rec.doc.upMs = u.up;
  u.touch('person', rec.doc.id);
}

/** Their player is back, and they had not left. */
export function backAgain(u: UniverseCore, pilot: PilotRec): void {
  const rec = pilot.clockId === null ? undefined : personOf(u, pilot.accountId);
  if (!rec) return;
  rec.goneUpMs = null;
  u.touch('person', rec.doc.id);
}

/** What they are in is taken away: whoever walks there is left with where it was, and comes in again. (Who sits in it loses the seat with it.) */
export function leftWithout(u: UniverseCore, crafts: readonly { craftId: CraftId }[]): void {
  for (const { doc, goneUpMs } of [...u.persons.values()]) {
    if (goneUpMs !== null || doc.frame.kind !== 'part') continue;
    const { craft } = doc.frame;
    const pilot = crafts.some((c) => c.craftId === craft) ? sessionOf(u, doc.account) : undefined;
    if (!pilot || pilot.vesselId !== null) continue;
    goneFrom(u, pilot);
    onClock(u, pilot, null);
  }
}

/** A clock ends: whoever was on it on foot is on the live one. */
export function clockEnds(u: UniverseCore, clockId: string): void {
  for (const pilot of [...u.pilots.values()]) if (pilot.clockId === clockId && pilot.vesselId === null) onClock(u, pilot, u.live.id);
}

/** Somebody on foot is on this clock from here, and their page is told; null: in the menu. */
export function onClock(u: UniverseCore, pilot: PilotRec, clockId: string | null): void {
  if (clockId === null) outOfIsland(u, personId(pilot.accountId));
  pilot.clockId = clockId;
  u.touch('session', pilot.principal);
  u.effect({ kind: 'seat', accountId: pilot.principal, vesselId: null, clockId });
}

/** Whether somebody whose document a store kept is there: their player was linked, and not in the menu. */
export const isGone = (pilot: Pick<PilotRec, 'connected' | 'clockId'> | undefined): boolean => !pilot?.connected || pilot.clockId === null;

/** What the island that has somebody says of them. It is kept when they moved, or stand in something else, and once a second at most: an act writes them by itself. */
export function personMoved(u: UniverseCore, id: PersonId, tick: number, now: Person): boolean {
  const rec = u.persons.get(id);
  if (!rec) return false;
  const { doc } = rec;
  const turned = !sameFrame(doc.frame, now.frame);
  if (!turned && (v3.dist(doc.p, now.p) <= MOVED || u.up - doc.upMs < EVERY_MS)) return false;
  personIs(u, id, tick, now);
  return true;
}

/** The same, kept whatever was kept last: after a deed. */
export function personIs(u: UniverseCore, id: PersonId, tick: number, now: Person): void {
  const rec = u.persons.get(id);
  if (!rec) return;
  const { values: _hands, ...seen } = now;
  rec.doc = structuredClone({ ...rec.doc, ...seen, tick, upMs: u.up });
  u.touch('person', id);
}

/** The clock somebody is on. Who is here is at their pilot's time: the ship they sit in, or they themselves, may have gone elsewhere in time since it was written down. */
export function clockWith<Clock>(u: { readonly pilots: ReadonlyMap<string, { readonly clockId: string | null }>; readonly clocks: ReadonlyMap<string, Clock> }, { doc, goneUpMs }: PersonRec): Clock | undefined {
  const clockId = (goneUpMs === null ? u.pilots.get(sessionId(doc.account))?.clockId : null) ?? doc.clockId;
  return clockId === null ? undefined : u.clocks.get(clockId);
}

/** Whoever takes up room: those with a player, and those an island has. Who has logged out stands in nobody's way. */
export function* peopleIn(u: UniverseCore, frame: FrameRef): Generator<PersonDoc> {
  for (const { doc, island, goneUpMs } of u.persons.values()) if ((goneUpMs === null || island !== null) && sameFrame(doc.frame, frame)) yield doc;
}

/** Somebody else stands within `reach` of a point of a frame. */
export function crowded(u: UniverseCore, accountId: AccountId, at: Pick<Standing, 'frame' | 'p'>, reach: number): boolean {
  for (const doc of peopleIn(u, at.frame)) if (doc.account !== accountId && v3.dist(doc.p, at.p) < reach) return true;
  return false;
}


// ---------------------------------------------------------------------------------------------- definitions

/** The definition of a part of a craft that is somewhere. */
export function partOf(u: UniverseCore, key: PartKey) {
  const vehicle = vehicleOf(u, key.craft);
  const def = vehicle?.parts.find((p) => p.id === key.part)?.def;
  return def === undefined ? undefined : u.defs.parts[def];
}

/** What a craft is built as, whoever carries it; null: it is nowhere. */
export function vehicleOf(u: UniverseCore, craft: CraftId) {
  const at = u.carriers.of(craft);
  const row = at?.kind === 'vessel' ? u.vessels.get(at.vesselId)?.crafts.find((c) => c.craftId === craft) : undefined;
  if (row) return u.defs.vehicles[row.vehicleId] ?? null;
  const home = u.roster.find(craft);
  return home ? (u.defs.vehicles[u.defs.world!.roster[home.entry]!.vehicle] ?? null) : null;
}

function rootOf(u: UniverseCore, craft: CraftId): PartKey | null {
  const part = vehicleOf(u, craft)?.parts.find((p) => p.parent === null)?.id;
  return part === undefined ? null : { craft, part };
}

// --------------------------------------------------------------------------------------------- who sits where

/** A place to sit in a craft. */
export interface SeatPlace {
  key: PartKey;
  item: string;
  /** The profile it is flown by; null: a passenger's. */
  profile: string | null;
  helm: boolean;
}

/** Every place to sit in a craft, in the order an island gives them: the parts with a crew first. */
export function seatsIn(u: UniverseCore, craft: CraftId): SeatPlace[] {
  const vehicle = vehicleOf(u, craft);
  if (!vehicle) return [];
  const crewed = new Set(vehicle.crew.map((c) => c.seat));
  const all = vehicle.parts.flatMap(({ id, def: name }) => {
    const def = u.defs.parts[name];
    if (!def) return [];
    const first = def.modules.some((m) => m.type === 'command' && m.seats.some((s) => crewed.has(s.id)));
    return placesOf(def).map((p) => ({ first, at: { key: { craft, part: id }, item: p.item, profile: p.profile, helm: p.helm } }));
  });
  return [...all.filter((x) => x.first), ...all.filter((x) => !x.first)].map((x) => x.at);
}

/** Another person sits there, or for a goal another goal: a person and a goal share a station. */
export function seatTaken(u: UniverseCore, at: Pick<SeatPlace, 'key' | 'item'>, who: PrincipalId, kind = u.pilots.get(who)?.kind ?? 'session'): boolean {
  for (const p of u.pilots.values()) if (p.principal !== who && p.kind === kind && p.vesselId !== null && p.seatAt?.item === at.item && samePart(p.seatAt.key, at.key)) return true;
  return false;
}

/** Where an island puts who names no place: the first free one the craft is flown from; a goal goes to where somebody flies it already. */
export function seatGiven(u: UniverseCore, craft: CraftId, who: PrincipalId): SeatPlace | null {
  const free = seatsIn(u, craft).filter((s) => s.helm && !seatTaken(u, s, who));
  return (u.pilots.get(who)?.kind === 'goal' ? free.find((s) => seatTaken(u, s, who, 'session')) : undefined) ?? free[0] ?? null;
}

/** Where the hips are of who sits there, and how they look; a part without a shape says nothing but that they are in it. */
export function hipsAt(u: UniverseCore, key: PartKey, item: string | null): Omit<Standing, 'frame'> {
  const s = partOf(u, key)?.form?.stations.find((x) => x.id === item);
  return s ? { p: v3.fromTuple(s.at), ahead: v3.fromTuple(s.look), up: v3.fromTuple(s.up) } : { p: v3.zero(), ahead: v3.unitZ(), up: v3.unitY() };
}
