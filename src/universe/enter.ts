/**
 * COMING INTO THE WORLD: at a place, where one was last, beside somebody, or at a station. The request is made into where somebody
 * stands or sits, with one sentence when that is not what they asked for, and then carried out. Whoever is somewhere already moves:
 * nobody is in two places. (A launch is the fifth way in: `./pads.ts` puts its pilot in their seat when the pad is theirs.)
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { AccountId, CraftId, PartKey, PlaceId, PrincipalId } from '@/core/contracts/ids';
import { WORLD_OWNER } from '@/core/contracts/ids';
import { WORLD_ACCESS, type EnterRequest } from '@/core/contracts/things';
import type { ShipEnd } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import { mayUse } from '@/core/rights';
import { spanText } from '@/core/spans';
import { solesOf } from '@/sim/person/afloat';
import { facing } from '@/sim/person/heading';
import { craftToFly, findCraft, linked, may } from './access';
import type { UniverseCore } from './core';
import { isStructure } from './kinds';
import { crowded, hipsAt, partOf, personOf, seatsIn, seatTaken, standAt, vehicleOf, type SeatPlace, type Standing } from './persons';
import { arriveAt } from './places';
import { mayHandle, mayHave } from './prepared';
import { sessionOf } from './principal';
import type { Craft, PilotRec, VesselRec } from './records';
import { groundUnder, wake, type Eye } from './rosterKeeper';
import { endSeat, seatPilot, type SeatAsked } from './sessions';
import { besideOf, between, groundAt, inBody, isClear } from './spots';

/** Every way in but a launch. */
export type WayIn = Exclude<EnterRequest, { kind: 'craft' }>;

/** Where a request puts somebody: on their feet, or in a seat. `say`: what they are told of it. */
export type Entry =
  | { ok: true; stand: Standing; clockId: string; say: string | null }
  /** `rec` null: a thing of the world that is at home, and becomes a vessel now. */
  | { ok: true; seat: { rec: VesselRec | null; asked: SeatAsked; clockId: string | null }; say: string | null }
  | Refused;
export interface Refused {
  ok: false;
  reason: string;
  /** What would do instead. */
  instead: EnterRequest | null;
}
/** The ground there has to be loaded first: the same request is asked again then. */
export interface AwaitGround {
  wait: 'ground';
  body: string;
  dir: Vec3;
}
/** The vehicle they are to sit in stands on its pad and nobody has built it yet: asked again, with `padReady`, when the ground under it is. */
export interface AwaitPad {
  wait: 'pad';
  pad: string;
  vehicleId: string;
}
export type Entered = { ok: true; say: string | null } | Refused | AwaitGround | AwaitPad;

const refuse = (reason: string, instead: EnterRequest | null = null): Refused => ({ ok: false, reason, instead });
const LAST: EnterRequest = { kind: 'last' };

/** What became of a ship, after its name. */
const ENDS: Record<ShipEnd, string> = {
  expired: 'was unused for too long and is gone',
  limit: 'is gone',
  pressure: 'is gone',
  rolledBack: 'went back to the hangar',
  recovered: 'was recovered',
  lost: 'was lost',
  burnedUp: 'burned up',
  impact: 'crashed',
  destroyed: 'was destroyed',
  unreadable: 'is gone',
  collision: 'was destroyed in a collision',
  crewLost: 'lost everybody aboard',
};

// -------------------------------------------------------------------------------------------------- carrying out

/** `cameras`: where others look from whose person is elsewhere (`rosterKeeper.wake`). */
export function enter(u: UniverseCore, who: PrincipalId, request: WayIn, padReady = false, cameras: readonly Eye[] = []): Entered {
  const pilot = u.pilot(who);
  if (!pilot) return refuse('No session');
  // (To take the helm of a ship from afar is no way of getting about: nobody waits for it.)
  const walks = pilot.clockId === null && u.rules.enter !== undefined && !(request.kind === 'station' && seatsIn(u, request.craft).every((s) => !hasShape(u, s.key)));
  const wait = walks ? (u.account(pilot.accountId).cooldowns.get('enter') ?? 0) - u.up : 0;
  if (wait > 0) return refuse(`You came in a moment ago: you can again in ${spanText(Math.ceil(wait / 1000))}`);
  const to = resolve(u, pilot, request);
  if ('wait' in to || !to.ok) return to;
  if ('seat' in to) {
    const taken = to.seat.rec === null ? wake(u, to.seat.asked.craft, cameras) : { ok: true as const, rec: to.seat.rec };
    if (!taken.ok) return refuse(taken.reason);
    const { rec } = taken;
    if (u.warmsPads && !padReady && rec.pad !== null && rec.holder.kind !== 'island') return { wait: 'pad', pad: rec.pad, vehicleId: rec.crafts[0]!.vehicleId };
    const seated = seatPilot(u, pilot, rec, to.seat.clockId, to.seat.asked);
    if (!seated.ok) return refuse(seated.reason);
  } else {
    if (pilot.vesselId !== null) endSeat(u, who, true);
    standAt(u, pilot, to.stand, to.clockId);
  }
  if (walks) {
    u.account(pilot.accountId).cooldowns.set('enter', u.up + u.rules.enter!.again * 1000);
    u.touch('account', pilot.accountId);
  }
  return { ok: true, say: to.say };
}

/** Where a request puts somebody now. Nothing is changed. */
export function resolve(u: UniverseCore, pilot: PilotRec, request: WayIn): Entry | AwaitGround {
  switch (request.kind) {
    case 'place':
      return atPlace(u, pilot.accountId, request.place);
    case 'last':
      return wakeUp(u, pilot);
    case 'beside':
      return beside(u, pilot, request.account);
    case 'station':
      return atStation(u, pilot, request.craft, request.station);
  }
}

// ---------------------------------------------------------------------------------------------------- a place

/** At a place, or at the one that stands in for it. `why`: what brings them there instead of where they asked to be. */
function atPlace(u: UniverseCore, who: AccountId, id: PlaceId, why: string | null = null): Entry | AwaitGround {
  const { world } = u.defs;
  if (!world || !u.rules.enter) return refuse('This universe has no places to come in at');
  const at = arriveAt(world, u.roster, id, u.rules.enter.start, {
    may: (place) => mayUse(who, { owner: WORLD_OWNER, access: { ...WORLD_ACCESS, use: place.for } }, 'use'),
    crowded: (spot, reach) => crowded(u, who, spot, reach),
    clear: (spot) => clockFor(u, who, spot.frame) !== null && isClear(u, spot),
  });
  if (at === null) return refuse('There is no room for anybody there: try again in a moment', { kind: 'place', place: id });
  if ('wait' in at) return at;
  const { name } = world.places[at.place]!;
  const wanted = Object.hasOwn(world.places, id) ? `There is no room at ${world.places[id]!.name}` : 'That place is not there';
  const say = why ?? (at.place === id ? null : wanted);
  return { ok: true, stand: at.spot, clockId: clockFor(u, who, at.spot.frame)!, say: say && `${say}: you are at ${name}` };
}

/** Where everybody begins. */
const atStart = (u: UniverseCore, who: AccountId, why: string | null): Entry | AwaitGround => atPlace(u, who, u.rules.enter?.start ?? '', why);

/** The clock of what somebody is to stand on: the live one, or that of a ship whose company they are linked with. Null: it is at a time they cannot be at. */
function clockFor(u: UniverseCore, who: AccountId, frame: FrameRef, aboard = false): string | null {
  const rec = frame.kind === 'part' ? findCraft(u, frame.craft)?.rec : undefined;
  if (!rec) return u.live.id;
  if (rec.clockId === null) return rec.headTick <= u.liveTick() ? u.live.id : null;
  const clock = u.clocks.get(rec.clockId);
  if (!clock || clock.kind === 'live' || clock.kind === 'cohort') return u.live.id;
  return aboard || [...clock.members.values()].some((m) => linked(u, who, m.accountId)) ? clock.id : null;
}

// ------------------------------------------------------------------------------------------- where one was last

/** Where the account's person is; else where they said they live; else where everybody begins. */
function wakeUp(u: UniverseCore, pilot: PilotRec): Entry | AwaitGround {
  const who = pilot.accountId;
  const doc = personOf(u, who)?.doc;
  if (!doc) return atStart(u, who, null);
  const { frame } = doc;
  let gone: string;
  if (frame.kind === 'part') {
    const back = aboardAgain(u, pilot);
    if (typeof back !== 'string') return back;
    gone = back;
  } else if (frame.kind === 'body') {
    const soles = solesOf(doc);
    const on = groundAt(u, frame.body, soles);
    if (on === null) return { wait: 'ground', body: frame.body, dir: v3.normalize(doc.p) };
    // (Nobody wakes up under the ground.)
    const same: Standing = { frame, p: v3.len(soles) < v3.len(on) ? on : soles, up: doc.up, ahead: facing({ ...doc, values: [] }) };
    const spot = !crowded(u, who, same, SHOULDERS) && isClear(u, same) ? same : besideOf(u, who, same);
    if (spot === 'unloaded') return { wait: 'ground', body: frame.body, dir: v3.normalize(doc.p) };
    if (spot) return { ok: true, stand: spot, clockId: u.live.id, say: null };
    gone = 'Something stands where you were';
  } else gone = 'You drifted off';
  const bed = doc.home && mayBoard(u, who, doc.home.craft) ? boardAt(u, who, doc.home) : null;
  return bed ? { ok: true, ...bed, say: `${gone}: you are where you live` } : atStart(u, who, gone);
}

/** Nearer than this two people stand in each other, m. */
const SHOULDERS = 0.5;

/** Back in the craft one was in: in the same place, else in another free seat, else on one's feet. A string: why not. */
function aboardAgain(u: UniverseCore, pilot: PilotRec): Entry | string {
  const who = pilot.accountId;
  const doc = personOf(u, who)!.doc;
  const frame = doc.frame as Extract<FrameRef, { kind: 'part' }>;
  const found = craftNow(u, frame.craft);
  if (!found) {
    const own = u.account(who).removedShips.find((r) => r.craftId === frame.craft);
    return own ? `${own.name} ${ENDS[own.reason]}` : 'What you were in is gone';
  }
  const clockId = clockFor(u, who, frame, true);
  const { row } = found;
  const sat = doc.mode === 'station';
  if (row) {
    const free = seatsIn(u, frame.craft).filter((s) => !seatTaken(u, s, pilot.principal) && maySit(u, who, row, s));
    const own = sat && doc.hold ? free.find((s) => s.item === doc.hold!.item && s.key.part === doc.hold!.key.part) : undefined;
    if (own) return { ok: true, seat: { rec: row.rec, asked: { craft: found.craft, place: own }, clockId: null }, say: null };
    // (A ship that is ahead of everybody has a pilot before it has passengers.)
    if ((sat || clockId === null) && free[0]) {
      const say = !sat ? `${found.name} is ahead of everybody: you are in a seat of it` : doc.hold ? `Your seat is taken: you are in another one of ${found.name}` : null;
      return { ok: true, seat: { rec: row.rec, asked: { craft: found.craft, place: free[0] }, clockId: null }, say };
    }
  }
  if (clockId === null) return `${found.name} is at another time`;
  if (!sat) {
    const same: Standing = { frame, p: solesOf(doc), up: doc.up, ahead: facing({ ...doc, values: [] }) };
    const spot = crowded(u, who, same, SHOULDERS) ? besideOf(u, who, same) : same;
    if (spot !== null && spot !== 'unloaded') return { ok: true, stand: spot, clockId, say: null };
  }
  const stand = boardAt(u, who, doc.hold?.key ?? frame, doc.hold?.item);
  const why = row ? `Your seat is taken: you are aboard ${found.name}, on your feet` : `${found.name} went back to its place: you are beside your seat`;
  if (stand) return { ok: true, ...stand, say: sat ? why : null };
  return `There is no room left aboard ${found.name}`;
}

/** On one's feet in a craft, where people get in and out of its places: near `item` of a part first, then anywhere in it. */
function boardAt(u: UniverseCore, who: AccountId, key: PartKey, item?: string): { stand: Standing; clockId: string } | null {
  const seats = seatsIn(u, key.craft);
  const near = (s: SeatPlace): number => (s.key.part !== key.part ? 2 : s.item === item ? 0 : 1);
  for (const s of [...seats].sort((a, b) => near(a) - near(b))) {
    const outside = besideSeat(u, s.key, s.item);
    if (!outside) continue;
    const clockId = clockFor(u, who, outside.frame);
    if (clockId === null) return null;
    const spot = !crowded(u, who, outside, SHOULDERS) && isClear(u, outside) ? outside : besideOf(u, who, outside);
    if (spot !== null && spot !== 'unloaded') return { stand: spot, clockId };
  }
  return null;
}

/** Where who gets up from a place stands. Null: it has no way out on foot. */
function besideSeat(u: UniverseCore, key: PartKey, item: string): Standing | null {
  const s = partOf(u, key)?.form?.stations.find((x) => x.id === item);
  const out = s?.paths[0]?.points[0];
  return s && out ? { frame: { kind: 'part', craft: key.craft, part: key.part }, p: v3.fromTuple(out), up: v3.fromTuple(s.up), ahead: v3.fromTuple(s.look) } : null;
}

// --------------------------------------------------------------------------------------------- beside somebody

/** Beside somebody: in a house as its doors are open, aboard a ship only for whoever may fly it. Everybody else gets there on their own feet. */
function beside(u: UniverseCore, pilot: PilotRec, account: AccountId): Entry | AwaitGround {
  const who = pilot.accountId;
  if (account === who) return refuse('That is you', LAST);
  const friend = u.accounts.has(account) ? sessionOf(u, account) : undefined;
  const doc = friend && personOf(u, account)?.doc;
  if (!friend?.connected || friend.clockId === null || !doc) return refuse(friend ? `${u.callsignOf(account)} is not in the world now` : 'They are not in the world now', LAST);
  const callsign = u.callsignOf(account);
  const { frame } = doc;
  const found = frame.kind === 'part' ? craftNow(u, frame.craft) : null;
  const clockId = frame.kind === 'orbit' ? null : clockFor(u, who, frame);
  let why = `${callsign} is where you cannot follow`;
  if (found?.row && !may(u, who, isStructure(u, found.row.craft) ? 'board' : 'drive', found.row.rec, found.row.craft)) why = `You may not board ${found.name}, where ${callsign} is`;
  else if (clockId === null) why = `${callsign} is at another time`;
  else {
    const sits = doc.mode === 'station' && doc.hold !== null ? besideSeat(u, doc.hold.key, doc.hold.item) : null;
    const spot = besideOf(u, who, sits ?? { frame, p: solesOf(doc), up: doc.up, ahead: facing({ ...doc, values: [] }) });
    if (spot === 'unloaded') return { wait: 'ground', body: (frame as { body: string }).body, dir: v3.normalize(doc.p) };
    if (spot) return { ok: true, stand: spot, clockId, say: null };
    const row = found?.row;
    const seat = row && seatsIn(u, found.craft).find((s) => !seatTaken(u, s, pilot.principal) && maySit(u, who, row, s));
    if (seat) return { ok: true, seat: { rec: row.rec, asked: { craft: found.craft, place: seat }, clockId }, say: null };
    why = `There is no room beside ${callsign}`;
  }
  return atPlace(u, who, nearestPlace(u, who, frame, doc.p) ?? u.rules.enter?.start ?? '', why);
}

/** The place nearest to a point of a body, if there is one on that body they may begin at. */
function nearestPlace(u: UniverseCore, who: AccountId, frame: FrameRef, p: Vec3): PlaceId | null {
  const from = inBody(u, frame, p);
  let best: { id: PlaceId; far: number } | null = null;
  for (const place of from ? Object.values(u.defs.world?.places ?? {}) : []) {
    if (!mayUse(who, { owner: WORLD_OWNER, access: { ...WORLD_ACCESS, use: place.for } }, 'use')) continue;
    const spot = u.roster.spot(place, 0);
    if ('away' in spot) continue;
    const at = 'unloaded' in spot ? { body: spot.unloaded.body, p: v3.scale(spot.unloaded.dir, u.system.body(spot.unloaded.body).radius) } : inBody(u, spot.frame, spot.p);
    if (!at || at.body !== from!.body) continue;
    const far = v3.dist(at.p, from!.p);
    if (best === null || far < best.far || (far === best.far && place.id < best.id)) best = { id: place.id, far };
  }
  return best && best.id;
}

// --------------------------------------------------------------------------------------------------- a station

/**
 * A place in a craft, by its name or the first that is free. A part that has a shape is sat down in by whoever is near it, wherever
 * their player is, but for the helm of a ship that is theirs; one without a shape is flown from anywhere by whoever may take the craft.
 */
function atStation(u: UniverseCore, pilot: PilotRec, craft: CraftId, item: string | undefined): Entry | AwaitGround {
  const who = pilot.accountId;
  const found = craftNow(u, craft);
  if (!found) return refuse('No such ship');
  const { row } = found;
  const seats = seatsIn(u, craft).filter((s) => item === undefined || s.item === item);
  if (seats.length === 0) return refuse(item === undefined ? `Nobody can sit in ${found.name}` : `${found.name} has no such station`);
  // (What is at home in the world is anybody's to use.)
  const mine = row ? seats.filter((s) => maySit(u, who, row, s)) : seats;
  const lent = row && mayHave(u, who, row.rec);
  if (mine.length === 0) return refuse(lent?.ok === false ? lent.reason : `${found.name} is not yours to ${seats[0]!.profile === null ? 'board' : 'take'}`);
  const free = mine.filter((s) => !seatTaken(u, s, pilot.principal));
  if (free.length === 0) return refuse(item === undefined ? `Every seat of ${found.name} is taken` : 'Somebody sits there');
  // Whoever names no place flies it, if they can.
  const order = item === undefined ? [...free.filter((s) => s.helm), ...free.filter((s) => !s.helm)] : free;
  // (A ship of their own, or one that is lent to them, is flown from the menu wherever it is.)
  const flies = row !== null && (lent?.ok || craftToFly(u, row.rec, who)?.ownerId === who);
  const anywhere = (s: SeatPlace): boolean => !hasShape(u, s.key) || (flies && s.helm);
  const from = anywhere(order[0]!) ? null : whereFrom(u, who);
  if (from !== null && 'wait' in from) return from;
  const near = order.find((s) => anywhere(s) || withinReach(u, from, s));
  // (Whoever walked or drove up to a thing at home came in elsewhere: nobody has asked for the ground under it yet.)
  const due = row ? null : groundUnder(u, craft);
  if (due && (near || isAbout(u, from, due))) return { wait: 'ground', ...due };
  if (!near) return refuse('You are too far away: go there first');
  // (Which one is free where it is flown from the ship itself knows best.)
  const place = item === undefined && near.helm && !hasShape(u, near.key) ? null : near;
  return { ok: true, seat: { rec: row?.rec ?? null, asked: { craft, place }, clockId: null }, say: null };
}

const hasShape = (u: UniverseCore, key: PartKey): boolean => partOf(u, key)?.form !== undefined;

type Whereabouts = Pick<Standing, 'frame' | 'p'>;

/** Where somebody's person is; whoever has none yet is where everybody begins. */
function whereFrom(u: UniverseCore, who: AccountId): Whereabouts | AwaitGround | null {
  const doc = personOf(u, who)?.doc;
  if (doc) return doc;
  const start = atStart(u, who, null);
  return 'wait' in start ? start : 'stand' in start ? start.stand : null;
}

/** Farther than this from a thing nobody has its ground loaded to ask for it, m: some way more than a ship is long. */
const ABOUT = 500;

const isAbout = (u: UniverseCore, from: Whereabouts | null, { body, dir }: { body: string; dir: Vec3 }): boolean => {
  const at = from && inBody(u, from.frame, from.p);
  return at !== null && at.body === body && v3.dist(v3.scale(dir, v3.len(at.p)), at.p) < ABOUT;
};

/** As near to a seat as somebody can walk up to it from. */
function withinReach(u: UniverseCore, from: Whereabouts | null, seat: SeatPlace): boolean {
  const to = { frame: { kind: 'part', ...seat.key } as FrameRef, p: hipsAt(u, seat.key, seat.item).p };
  const far = from && between(u, from, to);
  return far !== null && u.rules.enter !== undefined && far <= u.rules.enter.reach;
}

// ----------------------------------------------------------------------------------------------------- crafts

interface CraftNow {
  craft: CraftId;
  name: string;
  /** Null: a thing of the world, at home. */
  row: { rec: VesselRec; craft: Craft } | null;
}

/** A craft that is somewhere; null: there is none of this id. */
function craftNow(u: UniverseCore, craft: CraftId): CraftNow | null {
  const row = findCraft(u, craft);
  if (row) return row.rec.status === 'tombstone' ? null : { craft, name: row.craft.name, row };
  const vehicle = u.carriers.of(craft) === null ? vehicleOf(u, craft) : null;
  return vehicle && { craft, name: u.defs.world!.roster[u.roster.find(craft)!.entry]!.name ?? vehicle.name, row: null };
}

/** What is at home in the world lets everybody aboard. */
function mayBoard(u: UniverseCore, who: AccountId, craft: CraftId): boolean {
  const now = craftNow(u, craft);
  return now !== null && (now.row === null || may(u, who, 'board', now.row.rec, now.row.craft));
}

/** By their right to the craft, or because it is theirs with the seat. */
const maySit = (u: UniverseCore, who: AccountId, { rec, craft }: { rec: VesselRec; craft: Craft }, seat: SeatPlace): boolean => mayHandle(u, who, seat.profile === null ? 'use' : 'take', rec, craft);
