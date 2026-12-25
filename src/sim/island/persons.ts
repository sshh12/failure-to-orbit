/**
 * PEOPLE IN AN ISLAND. They go by what every vessel has done since they were last stepped: thirty times a second beside the vessels'
 * steps, and at every landing of an island on rails.
 *
 * What comes of a deed is decided once, by the authoritative island, and told as an input (`AdvanceReport.deeds`): a journal and a
 * replica apply it and judge nothing. How somebody walked is in neither. So a replayed island moves nobody who moves by themselves
 * (`Island.replays`): they are put where their record has them when it is done (`putPeople`), and who sits, sits there already.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonOp, PersonRules } from '@/core/contracts/person';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { Profile } from '../control/stations';
import { decodePerson } from '../person/codec';
import { handOver, passing, placeIn, sameFrame } from '../person/frames';
import { handsOf, heldTo, letGoOf, newHands } from '../person/hands';
import { setUp } from '../person/heading';
import { begin, gettingUp, letGo, partFrame, stationOf, wayIn, wayOut } from '../person/hold';
import { fallDown, hurt, hurtBy } from '../person/modes/down';
import { stepPerson } from '../person/step';
import { findPart, findPartOfLineage, nameOfPart, samePart } from '../vessel/ids';
import type { InputReceipt, IslandInput, SomebodyHere } from './api';
import { sitDown, vacated } from './inputs';
import type { IslandImpl } from './island';
import { driveJoint } from './joints';
import { byId, type Rec, wake } from './members';
import { orbitOf, railsStateAt } from './rails';
import { emptyReport } from './report';
import { freePlace, profilesOf, seated, sitsThere, standUp } from './seats';
import { type Found, Surroundings } from './surroundings';

/** One step of a person, s. */
const STEP = CONTROL_TICKS / TICKS_PER_SECOND;
/** The ground round somebody that is kept loaded, m. */
const GROUND_ABOUT = 50;
/** People this high over the highest ground need none of it, m. */
const HIGH = 5000;

/** The state of a person's frame at the last instant they were stepped to, and what the island's axes were then. */
export interface Seen {
  tick: number;
  bodyId: string;
  reference: number | null;
  state: FrameState;
}

export interface Somebody extends SomebodyHere {
  readonly person: Person;
  /** Null: they go on from the next step. */
  seen: Seen | null;
}

const hands = newHands();

export const somebody = (island: IslandImpl, account: string): Somebody | null => island.persons.find((s) => s.person.account === account) ?? null;

/** Whoever is here and holds no station: what their hands ask moves their own body. */
export const onFoot = (island: IslandImpl, account: string): Somebody | null => (island.seats.has(account) ? null : somebody(island, account));

export function bodyProfile(island: IslandImpl): Profile | null {
  const id = island.deps.rules.person?.profile;
  return id === undefined ? null : (profilesOf(island).get(id) ?? null);
}

function around(island: IslandImpl): Surroundings {
  const s = (island.around ??= new Surroundings(island));
  s.look();
  return s;
}

const axesOf = (island: IslandImpl): number | null => island.reference?.tick ?? null;

/** What is kept of somebody's frame, or null when it no longer means anything: the island's axes are others now. */
export const seenNow = (island: IslandImpl, { seen }: Somebody): Seen | null => (seen !== null && seen.bodyId === island.bodyId && seen.reference === axesOf(island) ? seen : null);

function see(island: IslandImpl, s: Somebody, at: Surroundings): void {
  const state = at.now(s.person.frame);
  s.seen = state === null ? null : { tick: island.tick, bodyId: island.bodyId, reference: axesOf(island), state };
}

// --------------------------------------------------------------------------------------------------------- a step

export function stepPersons(island: IslandImpl): void {
  const rules = island.deps.rules.person;
  const profile = bodyProfile(island);
  if (island.persons.length === 0 || rules === undefined || profile === null) return;
  const at = around(island);
  for (const s of island.persons) follow(island, s, at);
  at.people = island.persons.flatMap(({ person }) => (person.mode === 'station' ? [] : [person]));
  at.begin();
  for (const s of island.persons) {
    if (!island.replays) groundUnder(island, s.person, at);
    stepOne(island, s, at, rules, profile);
  }
  at.own = null;
}

/** When everything of the tick is done, for the next step: another origin or another body in between takes nobody along. */
export function seePersons(island: IslandImpl): void {
  if (island.persons.length === 0) return;
  const at = around(island);
  for (const s of island.persons) see(island, s, at);
}

function stepOne(island: IslandImpl, s: Somebody, at: Surroundings, rules: PersonRules, profile: Profile): void {
  const { person: p } = s;
  // (Who is lost lies there until they are said to have woken somewhere.)
  if (p.body.hurt >= 1 || (island.replays && p.mode !== 'path')) return;
  const seen = seenNow(island, s);
  const ticks = seen === null ? CONTROL_TICKS : island.tick - seen.tick;
  if (ticks <= 0) return;
  let presence = ticks > CONTROL_TICKS;
  let before = seen?.state ?? null;
  let from = seen?.tick ?? island.tick;
  if (presence) {
    // The clock runs faster than people do. They take one step in the frame as it is now; only who drifts free falls on with it.
    from = island.tick - CONTROL_TICKS;
    if (p.frame.kind === 'orbit' && p.mode !== 'path') {
      const { r, v } = railsStateAt(orbitOf(island.frames, p.frame.body, { r: p.p, v: p.v }, utOfTick(seen!.tick)), utOfTick(from));
      p.p = v3.clone(r);
      p.v = v3.clone(v);
      presence = false;
    }
    before = at.earlier(p.frame, from);
  }
  at.own = { ref: p.frame, before, tick: from };
  const { mode, hold, frame } = p;
  const e = stepPerson(p, handsOf(profile.def, p.values, hands), at, rules, presence || ticks > CONTROL_TICKS ? STEP : ticks / TICKS_PER_SECOND, presence);
  if (mode === 'path' && p.mode === 'station') arrive(island, s, hold!.then!.number, at);
  if (e.crossed) attend(island, at, frame, p.frame);
  if (island.mode !== 'authoritative' || island.replays) return;
  if (e.frameLost) return decide(island, s, { op: 'lost', cause: 'gone' });
  if (e.crossed) tell(island, s, { op: 'frame', frame: { ...p.frame }, p: v3.clone(p.p), v: v3.clone(p.v) });
  const much = hurtBy(e.blow, rules);
  if (much >= 1) decide(island, s, { op: 'lost', cause: 'fall' });
  else if (much > 0) decide(island, s, { op: 'hurt', hurt: much, cause: 'fall' });
}

/** The part somebody is in may be of another craft since a division, and their seat another one. Nobody moves by it. */
function follow(island: IslandImpl, { person: p }: Somebody, at: Surroundings): void {
  const seat = island.seats.get(p.account);
  if (p.mode === 'station' && p.hold !== null) {
    if (seat?.part && seat.item !== null && !(samePart(seat.part, p.hold.key) && seat.item === p.hold.item)) {
      p.hold = { key: { ...seat.part }, item: seat.item, s: 0 };
      p.frame = partFrame(seat.part);
    } else if (seat === undefined && at.find(p.hold.key)?.rec) {
      p.mode = 'stand';
      p.hold = null;
    }
  }
  if (p.hold !== null && p.hold.key.craft !== '') p.hold.key = heir(island, p.hold.key, at) ?? p.hold.key;
  const was = p.frame;
  if (was.kind !== 'part') return;
  const now = heir(island, was, at);
  if (now !== null) p.frame = partFrame(now, was.joint);
  // (A piece that came off with them in it is attended from here on.)
  const rec = at.find(now ?? was)?.rec ?? null;
  if (rec === null || rec.attended) return;
  rec.attended = true;
  wake(island, rec);
}

/** What a part that is not there under its key is called now; null = nothing to change. */
function heir(island: IslandImpl, key: PartKey, at: Surroundings): PartKey | null {
  if (at.find(key) !== null) return null;
  for (const { vessel } of island.recs) {
    const i = findPartOfLineage(vessel, key.craft, key.part);
    if (i >= 0) return { ...nameOfPart(vessel, i) };
  }
  return null;
}

function arrive(island: IslandImpl, s: Somebody, number: number, at: Surroundings): void {
  const { person: p } = s;
  const { key, item } = p.hold!;
  const rec = at.find(key)?.rec ?? null;
  // (A seat in a settlement is nobody's helm: whoever sits there is carried by it, and that is all.)
  if (rec === null) return;
  const { account } = p;
  const refused = sitDown(island, rec, { kind: 'station', tick: island.tick, accountId: account, seq: 0, account, vesselId: rec.vessel.id, craftId: key.craft, key, item, number });
  if (refused === null) return;
  p.mode = 'stand';
  p.hold = null;
}

/** A craft with somebody loose in it is attended, as one with somebody in a seat is. */
function attend(island: IslandImpl, at: Surroundings, was: FrameRef | null, now: FrameRef | null): void {
  const of = (f: FrameRef | null): Rec | null => (f?.kind === 'part' ? (at.find(f)?.rec ?? null) : null);
  const [a, b] = [of(was), of(now)];
  if (a === b) return;
  if (a !== null) a.attended = seated(island, a);
  if (b === null) return;
  b.attended = true;
  wake(island, b);
}

// ------------------------------------------------------------------------------------------------ the ground they need

/** Somebody is so near the ground of the island's body that it has to be there; `gate`: metres over its reference radius. */
export function peopleNearGround(island: IslandImpl, gate: number): boolean {
  const { radius } = island.frames.info(island.bodyId);
  return island.persons.some(({ person: { frame, p } }) => {
    // (A part of a vessel is looked after with the vessel; one of a settlement stands on the ground.)
    if (frame.kind === 'part') return !island.recs.some((r) => r.vessel.crafts.some((c) => c.craftId === frame.craft));
    return frame.body === island.bodyId && v3.len(p) < radius + gate;
  });
}

/** What the ground round somebody is asked for under. */
export const personSlot = (account: string): string => `person:${account}`;

function groundUnder(island: IslandImpl, p: Person, at: Surroundings): void {
  const base = island.frames.base(island.bodyId);
  const x = !base.hasTerrain || base.noSurface || (p.frame.kind === 'part' && at.find(p.frame)?.rec?.terrainRegime) ? null : at.onBody(p.frame, p.p);
  const r = x === null ? Infinity : v3.len(x);
  if (r - base.info.radius < base.top + HIGH) {
    const dir = v3.scale(x!, 1 / r);
    island.policy.follow(personSlot(p.account), island.bodyId, base.info.radius, dir, dir, GROUND_ABOUT);
  } else if (island.policy.stateOf(personSlot(p.account)) !== null) island.policy.drop(personSlot(p.account));
}

// ------------------------------------------------------------------------------------------------------- coming and going

/** The `enter` input: null, or why they do not come in. */
export function enterPerson(island: IslandImpl, bytes: Uint8Array): string | null {
  const p = decodePerson(bytes);
  const profile = bodyProfile(island);
  if (p === null || profile === null) return 'Nobody can be made of that';
  if (somebody(island, p.account) !== null) return 'They are here already';
  const at = around(island);
  if (at.now(p.frame) === null) return 'There is no such place here';
  p.values = letGoOf(profile.def, p.values);
  for (const [id, n] of [['turn', p.seenTurn], ['tilt', p.seenTilt]] as const) {
    const i = profile.def.channels.findIndex((c) => c.id === id);
    if (i >= 0) p.values[i] = n;
  }
  if (p.mode === 'station') {
    const rec = p.hold === null ? null : (at.find(p.hold.key)?.rec ?? null);
    const seat = island.seats.get(p.account);
    if (p.hold === null || at.find(p.hold.key) === null) return 'There is no such seat here';
    if (rec !== null && !(seat !== undefined && samePart(seat.part, p.hold.key) && seat.item === p.hold.item)) {
      const refused = sitDown(island, rec, { kind: 'station', tick: island.tick, accountId: p.account, seq: 0, account: p.account, vesselId: rec.vessel.id, craftId: p.hold.key.craft, key: p.hold.key, item: p.hold.item, number: seat?.number ?? 1 });
      if (refused !== null) return refused.reason ?? 'They cannot sit there';
    }
  }
  const s: Somebody = { person: p, seen: null };
  see(island, s, at);
  island.persons = [...island.persons, s].sort((a, b) => byId(a.person.account, b.person.account));
  attend(island, at, null, p.frame);
  return null;
}

/** They are gone from here, and their seat is free for good (`exit`). False: they were not here on their feet or in a seat. */
export function exitPerson(island: IslandImpl, account: string): boolean {
  const s = somebody(island, account);
  if (s === null) return false;
  island.persons = island.persons.filter((x) => x !== s);
  attend(island, around(island), s.person.frame, null);
  island.policy.drop(personSlot(account));
  return true;
}

/** The number of the station somebody on foot will hold at `tick`: that of the way they are on, once it is behind them. */
export function comingTo(island: IslandImpl, { person: { mode, hold } }: Somebody, tick: number): number {
  if (mode !== 'path' || hold?.then?.do !== 'station') return 0;
  const left = Math.ceil(((hold.length ?? 0) - hold.s) / STEP - 1e-9) * CONTROL_TICKS * Math.max(1, island.rate);
  return tick >= island.tick + left ? hold.then.number : 0;
}

/** A sample of the hands of somebody on foot; null, or why it moves nothing. */
export function moveBody(island: IslandImpl, s: Somebody, profile: number, values: readonly number[]): string | null {
  const body = bodyProfile(island);
  if (body === null || body.number !== profile) return 'Nothing to steer here';
  s.person.values = heldTo(body.def, values);
  return null;
}

/** Their hands have not been heard of for a while: nobody walks on without them. */
export function stopBody(island: IslandImpl, s: Somebody): void {
  const body = bodyProfile(island);
  if (body !== null) s.person.values = letGoOf(body.def, s.person.values);
}

/**
 * After a replay: who walked, climbed or fell is where their record has them. A record of somebody in a seat is older than the journal,
 * which has them on their feet.
 */
export function putPeople(island: IslandImpl, records: Iterable<Omit<Person, 'values'>>): void {
  for (const doc of records) {
    const s = somebody(island, doc.account);
    if (s === null || s.person.mode === 'station' || s.person.hold?.then?.do === 'station' || doc.mode === 'station') continue;
    const { p, v, up, q, frame, mode, hold, base, seenTurn, seenTilt, pitch, k, timers, body } = structuredClone(doc);
    Object.assign(s.person, { p, v, up, q, frame, mode, hold, base, seenTurn, seenTilt, pitch, k, timers, body });
  }
  const at = around(island);
  for (const s of island.persons) {
    stopBody(island, s);
    follow(island, s, at);
    see(island, s, at);
  }
}

// ------------------------------------------------------------------------------------------------------------ outcomes

const deed = (island: IslandImpl, s: Somebody, op: PersonOp): Extract<IslandInput, { kind: 'person' }> => ({ kind: 'person', tick: island.tick, accountId: s.person.account, seq: 0, account: s.person.account, op });

/** An outcome that is so already, for the journal and the replicas. */
function tell(island: IslandImpl, s: Somebody, op: PersonOp): void {
  (island.report.deeds ??= []).push(deed(island, s, op));
}

/** An outcome judged here: it is so from now on, and told. */
function decide(island: IslandImpl, s: Somebody, op: PersonOp): void {
  if (applyDeed(island, s.person.account, op) === null) tell(island, s, op);
}

/** An outcome from whoever had a hand in it (./inputs.ts), as an answer to them. */
export function decideFor(island: IslandImpl, s: Somebody, op: PersonOp | string): InputReceipt {
  if (typeof op === 'string') return { appliedTick: island.tick, accepted: false, reason: op };
  const saved = island.report;
  const report = (island.report = emptyReport());
  decide(island, s, op);
  island.report = saved;
  return { appliedTick: island.tick, accepted: true, report };
}

/** The `person` input: what came of a deed is so. Null, or why it cannot be. */
export function applyDeed(island: IslandImpl, account: string, op: PersonOp): string | null {
  const s = somebody(island, account);
  const rules = island.deps.rules.person;
  if (s === null || rules === undefined) return 'They are not here';
  const p = s.person;
  const at = around(island);
  const was = p.frame;
  switch (op.op) {
    case 'frame':
      if (at.now(op.frame) === null) return 'There is no such place here';
      into(p, op.frame, at);
      p.p = v3.clone(op.p);
      p.v = v3.clone(op.v);
      break;
    case 'station': {
      const f = at.find(op.key);
      if (f === null) return 'There is no such seat here';
      getUp(island, s);
      into(p, partFrame(op.key), at);
      const def = stationOf(f.part.def.form ?? null, op.item);
      const way = def === null ? null : wayIn(def, op.key, op.station, p.p, rules);
      const hold = way?.hold ?? { key: { ...op.key }, item: '', s: 0, then: { do: 'station' as const, item: op.item, number: op.station } };
      // (It ends at the tick all were told, from wherever this island has them.)
      begin(p, { ...hold, length: Math.max(STEP, (op.from - island.tick) / (TICKS_PER_SECOND * Math.max(1, island.rate))) });
      break;
    }
    case 'leave': {
      const { hold } = p;
      const sat = p.mode === 'station' && hold !== null;
      getUp(island, s);
      if (at.now(op.frame) === null) return 'There is no such place here';
      const def = !sat ? null : stationOf(at.thing(hold.key)?.form ?? null, hold.item);
      const path = def?.paths.find((x) => x.points.length > 0 && v3.dist(v3.fromTuple(x.points[0]!), op.p) < 1e-6);
      const way = path === undefined || !sat || !sameFrame(op.frame, partFrame(hold.key)) ? null : wayOut(def!, hold.key, path.id, rules);
      if (way !== null) begin(p, way);
      else {
        into(p, op.frame, at);
        p.p = v3.clone(op.p);
        p.v = v3.zero();
        p.mode = 'stand';
        p.hold = null;
      }
      break;
    }
    case 'take':
      p.body.carries = op.carries;
      return null;
    case 'hurt':
      hurt(p, op.hurt, rules);
      return null;
    case 'lost':
      getUp(island, s);
      fallDown(p);
      p.v = v3.zero();
      p.body.hurt = 1;
      p.body.carries = null;
      return null;
    case 'woke': {
      if (at.now(op.frame) === null) return 'There is no such place here';
      getUp(island, s);
      into(p, op.frame, at);
      p.p = v3.clone(op.p);
      p.body.hurt = p.timers.hurt = p.k = 0;
      const up = op.frame.kind === 'body' ? v3.normalize(op.p) : at.room(op.frame, op.p)?.up;
      if (up) setUp(p, up);
      stopBody(island, s);
      begin(p, gettingUp(rules.wake));
      break;
    }
  }
  see(island, s, at);
  attend(island, at, was, p.frame);
  return null;
}

/** Into another frame, with nothing moved. From one that is gone the numbers are kept: whoever calls says where they are now. */
function into(p: Person, to: FrameRef, at: Surroundings): void {
  if (sameFrame(p.frame, to)) return;
  const [a, b] = [at.now(p.frame), at.now(to)];
  if (a !== null && b !== null) handOver(p, { ...to }, a, b);
  else p.frame = { ...to };
}

/** Out of the seat, whose levers stand as they were left. */
function getUp(island: IslandImpl, { person: p }: Somebody): void {
  const seat = island.seats.get(p.account);
  if (seat !== undefined) {
    const rec = island.rec(seat.vesselId);
    standUp(island, seat, false);
    island.seats.delete(p.account);
    if (rec !== null) vacated(island, rec, p.account);
  }
  if (p.mode === 'station' || p.mode === 'path' || p.mode === 'ladder') letGo(p);
}

// ------------------------------------------------------------------------------------------------ asking for one

/**
 * The station somebody on foot asks for: the one named, else the first free one the craft is flown from. The outcome, or one sentence.
 * They have to stand at the beginning of a path that leads there, and the craft must not turn away from under them.
 */
export function wayToStation(island: IslandImpl, s: Somebody, rec: Rec | null, asked: { craftId: string | null; key: PartKey | null; item: string | null; number: number }): PersonOp | string {
  const rules = island.deps.rules.person!;
  const { person: p } = s;
  const at = around(island);
  if (p.body.hurt >= 1 || p.mode === 'down' || p.mode === 'path') return 'Not now';
  let { key, item } = asked;
  let f: Found | null;
  if (rec !== null) {
    const craft = asked.craftId === null ? rec.vessel.helm.craft : rec.vessel.crafts.findIndex((c) => c.craftId === asked.craftId);
    const place = freePlace(island, rec, p.account, craft, key, item);
    if (place === null || typeof place === 'string') return place ?? 'No such seat';
    key = { ...nameOfPart(rec.vessel, place.part) };
    item = place.item;
    f = at.find(key);
  } else {
    f = key === null ? null : at.find(key);
    if (key !== null && item !== null && sitsThere(island, key, item, p.account)) return 'Somebody sits there';
  }
  const def = stationOf(f?.part.def.form ?? null, item ?? '');
  if (f === null || key === null || item === null || (rec === null && def === null)) return 'No such seat';
  const [me, part] = [at.now(p.frame), at.now(partFrame(key))];
  if (me === null || part === null) return 'No such seat';
  const from = quat.rotateInv(part.r, v3.sub(placeIn(me, p.p), part.o));
  const way = def === null ? null : wayIn(def, key, asked.number, from, rules, handsOf(bodyProfile(island)!.def, p.values, hands).run);
  if ((way?.reach ?? Math.max(0, v3.len(from) - f.part.def.bounds.radius)) > rules.reach.hand + rules.reach.slack) return 'Too far away';
  if (v3.len(passing(part, me, p.p).w) > rules.path.turning * DEG) return 'It turns too fast';
  const steps = Math.max(1, Math.ceil((way?.hold.length ?? rules.path.start) / STEP - 1e-9));
  return { op: 'station', key, item, station: asked.number, from: island.tick + steps * CONTROL_TICKS * Math.max(1, island.rate) };
}

/** Out of the station somebody holds, by the first of its paths that ends where they have room to stand. The outcome, or one sentence. */
export function wayFromStation(island: IslandImpl, s: Somebody): PersonOp | string {
  const { person: p } = s;
  const rules = island.deps.rules.person!;
  if (p.mode !== 'station' || p.hold === null) return 'They hold no station';
  const at = around(island);
  at.people = [p];
  at.begin();
  const frame = partFrame(p.hold.key);
  const def = stationOf(at.thing(p.hold.key)?.form ?? null, p.hold.item);
  const ends: Vec3[] = def?.paths.flatMap((x) => (x.points.length > 0 ? [v3.fromTuple(x.points[0]!)] : [])) ?? [];
  if (ends.length === 0) return { op: 'leave', frame, p: v3.clone(p.p) };
  const free = ends.find((x) => at.fits(frame, x, p.up, rules.size));
  return free === undefined ? 'There is no room to get out' : { op: 'leave', frame, p: free };
}

/** The `joint` input: a joint of a craft goes where it is told, from where it is. Null, or why not. */
export function moveJoint(island: IslandImpl, rec: Rec | null, input: Extract<IslandInput, { kind: 'joint' }>): string | null {
  const f = around(island).find(input.key);
  if (rec === null || f?.rec !== rec) return 'No such part';
  const wrong = driveJoint(f.part, input.joint, input.to, island.tick);
  // (What is followed of a replica's copy moves with it: the replica applies this too.)
  const twin = island.shadows.get(rec)?.rec.vessel;
  const i = twin === undefined ? -1 : findPart(twin, input.key);
  if (wrong === null && i >= 0) driveJoint(twin!.parts[i]!, input.joint, input.to, island.tick);
  wake(island, rec);
  return wrong;
}
