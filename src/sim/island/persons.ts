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
import { sameFrame } from '@/core/form/frame';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { Profile } from '../control/stations';
import { onFeet } from '../person/afloat';
import { decodePerson } from '../person/codec';
import { handOver } from '../person/frames';
import { handsOf, heldTo, letGoOf, newHands } from '../person/hands';
import { setUp } from '../person/heading';
import { begin, gettingUp, letGo, partFrame, stationOf, wayIn, wayOut } from '../person/hold';
import { fallDown, hurt, hurtBy } from '../person/modes/down';
import { stepPerson } from '../person/step';
import type { BodyInput, PersonEvents } from '../person/stride';
import { findPartOfLineage, nameOfPart, samePart } from '../vessel/ids';
import type { AdvanceReport, InputReceipt, IslandInput, SomebodyHere } from './api';
import type { Way } from './boarding';
import { tendDoors } from './doorways';
import { moveJoint } from './drives';
import { fetchedTo } from './fetched';
import { handsBefore, sitDown, vacated } from './inputs';
import type { IslandImpl } from './island';
import { byId, type Rec, wake } from './members';
import { orbitOf, railsStateAt } from './rails';
import { emptyReport } from './report';
import { cutStride, gridTicksIn, nextGridTick } from './schedule';
import { profilesOf, seated, standUp } from './seats';
import { seatNow, stepStrapped, strappedIn } from './strapped';
import { Surroundings } from './surroundings';
import { goesIn, heardAt } from './walks';

/** One step of a person, s. */
const STEP = CONTROL_TICKS / TICKS_PER_SECOND;
/** The ground round somebody that is kept loaded, m. */
const GROUND_ABOUT = 50;
/** So near to its player, m, a page walks others too: about as far as two who run at each other go before a page hears of it. */
const MEETS = 3;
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

export function around(island: IslandImpl): Surroundings {
  const s = (island.around ??= new Surroundings(island));
  s.look();
  return s;
}

export const axesOf = (island: IslandImpl): number | null => island.reference?.tick ?? null;

/** What is kept of somebody's frame, or null when it no longer means anything: the island's axes are others now. */
export const seenNow = (island: IslandImpl, { seen }: Somebody): Seen | null => (seen !== null && seen.bodyId === island.bodyId && seen.reference === axesOf(island) ? seen : null);

/** Their next step starts from their frame as it is now, or as it was at an earlier tick by how it moves now. */
export function see(island: IslandImpl, s: Somebody, at: Surroundings, tick = island.tick): void {
  const state = tick === island.tick ? at.now(s.person.frame) : at.earlier(s.person.frame, tick);
  s.seen = state === null ? null : seenAs(island, state, tick);
}
const seenAs = (island: IslandImpl, state: FrameState, tick: number): Seen => ({ tick, bodyId: island.bodyId, reference: axesOf(island), state });

/**
 * The server is about to put a vessel where it says it is. To be called when it is there: who is in it was taken along, and no floor was
 * pulled from under them.
 */
export function takingAlong(island: IslandImpl, rec: Rec): () => void {
  const at = island.persons.length === 0 ? null : around(island);
  const aboard = island.persons.flatMap((s) => {
    const { frame } = s.person;
    const seen = seenNow(island, s);
    const was = seen !== null && frame.kind === 'part' && at!.find(frame)?.rec === rec ? at!.now(frame) : null;
    return was === null ? [] : [{ s, seen: seen!, was }];
  });
  return () => {
    if (aboard.length === 0) return;
    const now = around(island);
    for (const { s, seen, was } of aboard) {
      const is = now.now(s.person.frame);
      if (is !== null && !sameState(was, is)) s.seen = { ...seen, state: wentTo(is, was, seen.state, (island.tick - seen.tick) / TICKS_PER_SECOND) };
    }
  };
}

const sameState = (a: FrameState, b: FrameState): boolean =>
  v3.dist(a.o, b.o) === 0 && v3.dist(a.v, b.v) === 0 && v3.dist(a.w, b.w) === 0 && a.r.x === b.r.x && a.r.y === b.r.y && a.r.z === b.r.z && a.r.w === b.r.w;

/** Where a frame was `dt` ago that is at `to` now, when the way it went in that time is the one from `from` to `at`: only its speeds are others. */
function wentTo(to: FrameState, at: FrameState, from: FrameState, dt: number): FrameState {
  const spin = v3.sub(to.w, at.w);
  const turn = quat.mul(quat.mul(to.r, quat.fromRotVec(v3.scale(spin, -dt))), quat.conj(at.r));
  const faster = v3.sub(to.v, quat.rotate(turn, at.v));
  return {
    o: v3.addScaled(v3.add(to.o, quat.rotate(turn, v3.sub(from.o, at.o))), faster, -dt),
    r: quat.normalize(quat.mul(turn, from.r)),
    v: v3.add(faster, quat.rotate(turn, from.v)),
    w: v3.add(from.w, spin),
  };
}

// --------------------------------------------------------------------------------------------------------- a step

/**
 * People live by real time: one step at every tick of the grid of the island's rate (`cutStride`), whether the island comes to it on
 * rails or by stepping, so both sides know from the press at which tick a timed way ends.
 */
export function stepPersons(island: IslandImpl): void {
  const rules = island.deps.rules.person;
  const profile = bodyProfile(island);
  if (island.persons.length === 0 || rules === undefined || profile === null) return;
  handsBefore(island);
  // (A door somebody was at shuts behind them, whoever sits by then.)
  if (island.doorways.size === 0 && stepStrapped(island, rules, profile)) return;
  const at = around(island);
  for (const s of island.persons) follow(island, s, at);
  // (Whose frame is gone is seen to at once: at the next tick of the grid nobody would know any more where it was.)
  const steps = island.persons.filter((s) => stepsOf(island, s) > 0 || at.now(s.person.frame) === null);
  if (steps.length === 0) return;
  at.people = island.persons.flatMap(({ person }) => (person.mode === 'station' ? [] : [person]));
  const due = island.page === null ? steps : steps.filter(walkedOn(island.page, island, at));
  if (due.length === 0) return;
  at.solid();
  island.walks.anew();
  for (const s of due) {
    if (!island.replays) groundUnder(island, s.person, at);
    stepOne(island, s, at, rules, profile);
    // (To be seen anew when the tick is done, from where the step has them.)
    s.seen = null;
  }
  at.own = null;
  if (island.mode === 'authoritative' && !island.replays) tendDoors(island, at, profile);
}

/**
 * Whom a page walks: its own player, whoever is on a timed way, and who is on their feet so near that the player and they may part from
 * each other before the server has said so. Where all the others are a page is told (src/client/net/others.ts).
 */
function walkedOn(page: string, island: IslandImpl, at: Surroundings): (s: Somebody) => boolean {
  const own = onFoot(island, page)?.person;
  const near = new Set(own === undefined ? [] : at.others(own.frame, own.p, MEETS).map((o) => o.id));
  return ({ person: p }) => p.account === page || p.mode === 'path' || ((p.mode === 'stand' || p.mode === 'air') && near.has(p.id));
}

/** When everything of the tick is done, for the next step: another origin or another body in between takes nobody along. */
export function seePersons(island: IslandImpl): void {
  let at: Surroundings | null = null;
  for (const s of island.persons) {
    const seen = seenNow(island, s);
    // (Their step takes a control interval in: what is seen less than that before it would leave only a part of one.)
    if (seen !== null && seen.tick !== island.tick && stepsOf(island, s) === 0 && nextGridTick(island.tick, island.rate) - island.tick < CONTROL_TICKS) continue;
    const strapped = strappedIn(island, s);
    if (strapped !== null) {
      s.seen = seenAs(island, seatNow(island, strapped), island.tick);
      continue;
    }
    if (seen !== null) fallOn(island, s.person, seen.tick, island.tick);
    see(island, s, (at ??= around(island)));
  }
}

/** The steps of a person since they were last seen; more than one where the island jumped. */
export const stepsOf = (island: IslandImpl, s: Somebody): number => gridTicksIn(s.seen?.tick ?? island.tick - CONTROL_TICKS, island.tick, island.rate);

/** The tick of the `n`th step from now. */
export const tickOfStep = (island: IslandImpl, n: number): number => nextGridTick(island.tick, island.rate) + (n - 1) * cutStride(island.rate);

/** The steps that so many seconds take. */
export const timed = (seconds: number): number => Math.max(1, Math.ceil(seconds / STEP - 1e-9));

/** Who drifts free of everything falls on with the clock, however few steps they take. */
function fallOn(island: IslandImpl, p: Person, from: number, to: number): void {
  if (p.frame.kind !== 'orbit' || p.mode === 'path' || to <= from) return;
  const { r, v } = railsStateAt(orbitOf(island.frames, p.frame.body, { r: p.p, v: p.v }, utOfTick(from)), utOfTick(to));
  p.p = v3.clone(r);
  p.v = v3.clone(v);
}

/** The step alone, over what their frame did since it was seen: nobody else is touched by it, and nothing of it is told. Null: there was none to take. */
export function walk(island: IslandImpl, s: Somebody, at: Surroundings, rules: PersonRules, asked: BodyInput): PersonEvents | null {
  const { person: p } = s;
  // (Who is lost lies there until they are said to have woken somewhere.)
  const seen = seenNow(island, s);
  if (p.body.hurt >= 1 || (island.replays && p.mode !== 'path')) {
    if (seen !== null) fallOn(island, p, seen.tick, island.tick);
    return null;
  }
  const ticks = seen === null ? CONTROL_TICKS : island.tick - seen.tick;
  if (ticks <= 0) return null;
  let presence = ticks > CONTROL_TICKS;
  let before = seen?.state ?? null;
  let from = seen?.tick ?? island.tick;
  if (presence) {
    // The clock ran on without them. They take one step in the frame as it is now; only who drifts free falls on with it.
    from = island.tick - CONTROL_TICKS;
    if (p.frame.kind === 'orbit' && p.mode !== 'path') {
      fallOn(island, p, seen!.tick, from);
      presence = false;
    }
    before = at.earlier(p.frame, from);
  }
  at.own = { ref: p.frame, before, tick: from };
  const { mode, hold } = p;
  const dt = ticks > CONTROL_TICKS ? STEP : ticks / TICKS_PER_SECOND;
  // (A timed way counts its steps, however long each was.)
  if (mode === 'path' && hold !== null) hold.s = Math.max(0, Math.min((hold.length ?? 0) - dt, hold.s + stepsOf(island, s) * STEP - dt));
  return stepPerson(p, asked, at, rules, dt, presence);
}

function stepOne(island: IslandImpl, s: Somebody, at: Surroundings, rules: PersonRules, profile: Profile): void {
  const { person: p } = s;
  const seen = seenNow(island, s);
  const { mode, hold, frame } = p;
  const cameOut = seen === null || mode === 'station' || island.replays ? null : goesIn(island, s, seen);
  const e = walk(island, s, at, rules, handsOf(profile.def, p.values, hands));
  if (e === null) return;
  cameOut?.(p);
  if (mode === 'path' && p.mode === 'station') arrive(island, s, hold!.then!.number, at);
  if (e.crossed) attend(island, at, frame, p.frame);
  if (island.mode !== 'authoritative' || island.replays) return;
  if (e.frameLost) return decide(island, s, { op: 'lost', cause: 'gone' });
  if (e.crossed) tell(island, s, { op: 'frame', frame: { ...p.frame }, p: v3.clone(p.p), v: v3.clone(p.v) });
  const much = hurtBy(e.blow, rules);
  if (much >= 1) decide(island, s, { op: 'lost', cause: 'fall' });
  else if (much > 0) decide(island, s, { op: 'hurt', hurt: much, cause: 'fall' });
  if (p.mode !== 'swim' || p.timers.water > 0) return;
  const way = fetchedTo(island, s);
  if (typeof way === 'string') p.timers.water = rules.rescue.after;
  else carryOut(island, s, way);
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
export function attend(island: IslandImpl, at: Surroundings, was: FrameRef | null, now: FrameRef | null): void {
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
  const aboard = p.frame.kind === 'part' ? (at.find(p.frame)?.rec ?? null) : null;
  // (Who sits in a craft needs no ground but the craft's.)
  const x = !base.hasTerrain || base.noSurface || (aboard !== null && (p.mode === 'station' || aboard.terrainRegime)) ? null : at.onBody(p.frame, p.p);
  const r = x === null ? Infinity : v3.len(x);
  if (r - base.info.radius < base.top + HIGH) {
    const dir = v3.scale(x!, 1 / r);
    island.policy.follow(personSlot(p.account), island.bodyId, base.info.radius, dir, dir, GROUND_ABOUT);
  } else giveGroundBack(island, p.account);
}

/** They need none of it any more. */
export function giveGroundBack(island: IslandImpl, account: string): void {
  const slot = personSlot(account);
  if (island.policy.stateOf(slot) !== null) island.policy.drop(slot);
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
  island.walks.of.delete(account);
  attend(island, around(island), s.person.frame, null);
  island.policy.drop(personSlot(account));
  return true;
}

/** The number of the station somebody on foot will hold at `tick`: that of the way they are on, once it is behind them. */
export function comingTo(island: IslandImpl, { person: { mode, hold } }: Somebody, tick: number): number {
  if (mode !== 'path' || hold?.then?.do !== 'station') return 0;
  return tick >= tickOfStep(island, timed((hold.length ?? 0) - hold.s)) ? hold.then.number : 0;
}

/** The clock has another rate, and with it people's steps other ticks: whoever is on the way to a station gets there at another one. */
export function retimed(island: IslandImpl): AdvanceReport | null {
  if (island.mode !== 'authoritative' || island.replays) return null;
  const saved = island.report;
  const report = (island.report = emptyReport());
  for (const s of island.persons) {
    const { mode, hold } = s.person;
    if (mode !== 'path' || hold?.then?.do !== 'station') continue;
    decide(island, s, { op: 'station', key: hold.key, item: hold.then.item, path: hold.item, station: hold.then.number, from: tickOfStep(island, timed((hold.length ?? 0) - hold.s)) });
  }
  island.report = saved;
  return report.deeds === undefined ? null : report;
}

/** A sample of the hands of somebody on foot, stamped `since`: only one stamped later is newer, whenever this one came. Null, or why it moves nothing. */
export function moveBody(island: IslandImpl, s: Somebody, profile: number, values: readonly number[], since: number): string | null {
  const body = bodyProfile(island);
  if (body === null || body.number !== profile) return 'Nothing to steer here';
  s.person.values = heldTo(body.def, values);
  heardAt(island, s.person.account, since);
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
export function tell(island: IslandImpl, s: Somebody, op: PersonOp): void {
  (island.report.deeds ??= []).push(deed(island, s, op));
}

/** An outcome judged here: it is so from now on, and told. */
export function decide(island: IslandImpl, s: Somebody, op: PersonOp): void {
  if (applyDeed(island, s.person.account, op) === null) tell(island, s, op);
}

/** An outcome from whoever had a hand in it (./inputs.ts), as an answer to them. */
export function decideFor(island: IslandImpl, s: Somebody, way: Way | string): InputReceipt {
  if (typeof way === 'string') return { appliedTick: island.tick, accepted: false, reason: way };
  const saved = island.report;
  const report = (island.report = emptyReport());
  carryOut(island, s, way);
  island.report = saved;
  return { appliedTick: island.tick, accepted: true, report };
}

/** What was judged is so from now on. */
export function carryOut(island: IslandImpl, s: Somebody, way: Way): void {
  if (way.door !== null) swing(island, s.person.account, way.door);
  decide(island, s, way.op);
}

/** Somebody sets a joint going: one of a craft at once, one of a settlement by whoever keeps it. */
export function swing(island: IslandImpl, account: string, to: NonNullable<Way['door']>): string | null {
  const f = around(island).find(to.key);
  if (f?.settlement) {
    (island.report.orders ??= []).push({ settlement: f.settlement.solid.id, deed: { op: 'drive', ...to, by: account } });
    return null;
  }
  const door: Extract<IslandInput, { kind: 'joint' }> = { kind: 'joint', tick: island.tick, accountId: account, seq: 0, ...to };
  if (f !== null && f.home !== null) {
    (island.report.atHome ??= []).push(door);
    return null;
  }
  const why = moveJoint(island, f?.rec ?? null, door);
  if (why === null) (island.report.deeds ??= []).push(door);
  return why;
}

/** Their own hands take hold of something in `frame`: a ladder, a rail, a timed way that leads to no seat. */
export function takeHold(island: IslandImpl, s: Somebody, frame: FrameRef, change: (p: Person) => void): void {
  const { person: p } = s;
  const at = around(island);
  const was = p.frame;
  into(p, frame, at);
  // (A journal has whose craft they are in, and nothing of how they climb.)
  if (!sameFrame(was, p.frame) && island.mode === 'authoritative') tell(island, s, { op: 'frame', frame: { ...p.frame }, p: v3.clone(p.p), v: v3.clone(p.v) });
  change(p);
  see(island, s, at);
  attend(island, at, was, p.frame);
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
      const hold = (def === null ? null : wayIn(def, op.key, op.station, op.path, p.p, rules)) ?? { key: { ...op.key }, item: '', s: 0, then: { do: 'station' as const, item: op.item, number: op.station } };
      // (It ends at the tick all were told, from wherever this island has them.)
      begin(p, { ...hold, length: Math.max(1, gridTicksIn(island.tick, op.from, island.rate)) * STEP });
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
        onFeet(p);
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
      // (They are put there by their soles.)
      onFeet(p);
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
