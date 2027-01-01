/**
 * THE LAST STEPS OF WHOEVER MOVES BY THEMSELVES, KEPT TO BE TAKEN AGAIN. A person touches nothing that feels them, so they go back
 * alone: over the same decks and ground as they were then, with other hands, or from another start. So the server gives a sample that
 * came late what it asked for when it was asked, and a page that was told of another place walks on from there. Not state: an island
 * that was just made remembers nothing, and then a sample counts from when it came.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { Person, PersonBody, PersonHold } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '../clock';
import { handsOf, heldTo, newHands } from '../person/hands';
import { hurtBy } from '../person/modes/down';
import { clonePerson } from '../person/codec';
import { structureOf } from '../vessel';
import { samePart } from '../vessel/ids';
import type { InputReceipt, IslandInput, Island } from './api';
import { IslandImpl } from './island';
import type { Rec } from './members';
import { around, attend, axesOf, bodyProfile, decide, onFoot, see, type Seen, seenNow, type Somebody, somebody, tell, walk } from './persons';
import { emptyReport } from './report';
import { gridTicksIn } from './schedule';
import type { Surroundings } from './surroundings';

/** Steps kept: half a second is as far back as a server lets a late sample reach, and a page runs up to a second ahead of its server. */
const KEPT = { authoritative: 15, predict: 30 } as const;

/** Where a vessel was, and what it was made of. */
interface Pose {
  rec: Rec;
  of: unknown;
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
}

interface Step {
  tick: number;
  /** Their frame at the start of the step. */
  seen: Seen;
  /** They as they went into the step, with what their hands held in it, and as they came out. */
  before: Person;
  after: Person;
  /** The stamp of the sample their hands held. */
  since: number;
  /** Every vessel at the tick of the step: one list for all who took theirs then. */
  vessels: readonly Pose[];
}

interface Walk {
  steps: Step[];
  since: number;
}

export class Walks {
  readonly of = new Map<string, Walk>();
  private tick = NaN;
  private vessels: readonly Pose[] = [];

  walk(account: string): Walk {
    let w = this.of.get(account);
    if (w === undefined) this.of.set(account, (w = { steps: [], since: -Infinity }));
    return w;
  }

  /** Every vessel as the people of this tick find it. */
  about(island: IslandImpl): readonly Pose[] {
    if (this.tick !== island.tick || this.vessels.length !== island.recs.length) {
      this.vessels = posesOf(island);
      this.tick = island.tick;
    }
    return this.vessels;
  }

  /** The steps of a new tick begin: the vessels were somewhere else in the last. */
  anew(): void {
    this.tick = NaN;
  }
}

const posesOf = (island: IslandImpl): Pose[] =>
  island.recs.map((rec) => ({ rec, of: structureOf(rec.vessel), r: v3.clone(rec.vessel.r), v: v3.clone(rec.vessel.v), q: quat.clone(rec.vessel.q), w: v3.clone(rec.vessel.w) }));

function put(vessels: readonly Pose[]): void {
  for (const { rec, r, v, q, w } of vessels) Object.assign(rec.vessel, { r: v3.clone(r), v: v3.clone(v), q: quat.clone(q), w: v3.clone(w) });
}

/** Their step is about to be taken: what it is taken from is kept. */
export function goesIn(island: IslandImpl, { person }: Somebody, seen: Seen): (after: Person) => void {
  const w = island.walks.walk(person.account);
  const step = { tick: island.tick, seen, before: clonePerson(person), since: w.since, vessels: island.walks.about(island) };
  return (after) => {
    // (An island put back to an earlier tick takes its steps anew.)
    while (w.steps.length > 0 && w.steps[w.steps.length - 1]!.tick >= step.tick) w.steps.pop();
    w.steps.push({ ...step, after: clonePerson(after) });
    if (w.steps.length > KEPT[island.mode]) w.steps.shift();
  };
}

const sameHold = (a: PersonHold | null, b: PersonHold | null): boolean => a === b || (a !== null && b !== null && a.item === b.item && samePart(a.key, b.key));
const sameWay = (a: Person, b: Person): boolean =>
  v3.dist(a.p, b.p) === 0 && v3.dist(a.v, b.v) === 0 && sameFrame(a.frame, b.frame) && a.mode === b.mode && sameHold(a.hold, b.hold) && a.body.hurt === b.body.hurt;

/** The steps that end after `tick`; null: they are no longer all known, or something came in between that no hand of theirs did. */
function stepsAfter(island: IslandImpl, s: Somebody, tick: number): Step[] | null {
  // (An island that was put back has steps of later ticks here still: it takes them anew.)
  const steps = island.walks.walk(s.person.account).steps.filter((x) => x.tick > tick && x.tick <= island.tick);
  const [first, last] = [steps[0], steps[steps.length - 1]];
  if (first === undefined || last === undefined || first.seen.tick > tick || gridTicksIn(last.tick, island.tick, island.rate) > 0) return null;
  const present = new Set(island.recs);
  const good = steps.every((x, i) =>
    x.seen.bodyId === island.bodyId && x.seen.reference === axesOf(island) &&
    x.vessels.length === present.size && x.vessels.every(({ rec, of }) => present.has(rec) && structureOf(rec.vessel) === of) &&
    sameWay(x.after, steps[i + 1]?.before ?? s.person) && (steps[i + 1]?.seen.tick ?? x.tick) === x.tick);
  return good ? steps : null;
}

/**
 * What changed about somebody after a step had left them so and before the next, by no step (a thing in the hand, a lamp): with a step
 * taken again it changes at the same place. (Whoever was hurt in between goes no step again: `sameWay`.)
 */
function changeAsThen(body: PersonBody, left: PersonBody, came: PersonBody): void {
  Object.assign(body, Object.fromEntries(Object.entries(came).filter(([k, x]) => x !== left[k as keyof PersonBody])));
}

/** They as the step that ended at `tick`, or since then, left them; null: it is not known any more. */
const leftAt = (island: IslandImpl, account: string, tick: number): Person | null => island.walks.of.get(account)?.steps.find((x) => gridTicksIn(tick, x.tick, island.rate) === 0)?.after ?? null;

/** Everybody as they stood while `s` takes the step that ended at `tick` again. */
function everybodyAt(island: IslandImpl, s: Somebody, tick: number): Person[] {
  let gone = true;
  return island.persons.flatMap((o) => {
    if (o === s) {
      gone = false;
      return [s.person];
    }
    const step = island.walks.of.get(o.person.account)?.steps.find((x) => x.tick === tick);
    const then = step === undefined ? o.person : gone ? step.after : step.before;
    return then.mode === 'station' ? [] : [then];
  });
}

/** Their frame at the tick of a step, with the vessels where they were. */
function seenAt(island: IslandImpl, at: Surroundings, frame: FrameRef, x: Step): Seen | null {
  put(x.vessels);
  island.tick = x.tick;
  at.look();
  const state = at.now(frame);
  return state === null ? null : { ...x.seen, tick: x.tick, state };
}

/** The present, after a look at the past. */
function back(island: IslandImpl, at: Surroundings, now: { tick: number; vessels: readonly Pose[] }): void {
  put(now.vessels);
  island.tick = now.tick;
  at.own = null;
  at.look();
}

/**
 * From `start` at `tick` they take the steps after it again, with the hands `heldIn` says. The hardest they met anything, m/s; null: it
 * cannot be, and nothing was changed. What came of the steps the first time is not told again: that is for whoever asks.
 */
function again(island: IslandImpl, s: Somebody, tick: number, start: Person, heldIn: (x: Step) => { values: readonly number[]; since: number }): number | null {
  const profile = bodyProfile(island);
  const rules = island.deps.rules.person;
  const steps = stepsAfter(island, s, tick);
  if (profile === null || rules === undefined || steps === null || island.midStep || start.body.hurt !== steps[0]!.before.body.hurt) return null;
  const kept = island.walks.walk(s.person.account);
  const now = { tick: island.tick, vessels: posesOf(island), person: clonePerson(s.person), seen: s.seen };
  const at = around(island);
  const made: Step[] = [];
  let blow = 0;
  let left = (leftAt(island, start.account, steps[0]!.seen.tick) ?? steps[0]!.before).body;
  let seen: Seen | null = null;
  let well = false;
  try {
    Object.assign(s.person, clonePerson(start));
    if (!sameFrame(start.frame, steps[0]!.before.frame)) {
      const first = kept.steps.find((x) => x.tick === steps[0]!.seen.tick);
      seen = first === undefined ? null : seenAt(island, at, start.frame, first);
      if (seen === null) return null;
    }
    for (const x of steps) {
      const { values, since } = heldIn(x);
      s.person.values = [...values];
      changeAsThen(s.person.body, left, x.before.body);
      left = x.after.body;
      s.seen = seen ?? x.seen;
      const before = clonePerson(s.person);
      put(x.vessels);
      island.tick = x.tick;
      at.look();
      at.people = everybodyAt(island, s, x.tick);
      at.begin();
      const e = walk(island, s, at, rules, handsOf(profile.def, s.person.values, newHands()));
      // (Whoever sat down in the meantime has a seat, and that is not undone by a step.)
      if (e === null || e.frameLost || s.person.mode === 'station') return null;
      blow = Math.max(blow, e.blow);
      const after = clonePerson(s.person);
      made.push({ ...x, seen: s.seen, before, after, since });
      const next = steps[made.length];
      seen = next !== undefined && sameFrame(next.before.frame, after.frame) ? null : seenAt(island, at, after.frame, x);
      if (next !== undefined && seen === null && !sameFrame(next.before.frame, after.frame)) return null;
    }
    changeAsThen(s.person.body, left, now.person.body);
    well = true;
  } finally {
    back(island, at, now);
    if (!well) {
      Object.assign(s.person, now.person);
      s.seen = now.seen;
    }
  }
  kept.steps.splice(kept.steps.indexOf(steps[0]!), steps.length, ...made);
  s.seen = sameFrame(now.person.frame, s.person.frame) ? now.seen : seen;
  attend(island, at, now.person.frame, s.person.frame);
  return blow;
}

/** A sample of somebody on foot from here on. */
export function heardAt(island: IslandImpl, account: string, tick: number): void {
  const w = island.walks.walk(account);
  w.since = Math.max(w.since, tick);
}

/** A sample of somebody on foot that came after its tick: it is what their hands held then, and they are where that brings them. Null: that is too long ago, or cannot be said any more. */
export function sampleAtItsStamp(island: IslandImpl, input: Extract<IslandInput, { kind: 'controls' }>): InputReceipt | null {
  const s = onFoot(island, input.accountId);
  const profile = bodyProfile(island);
  if (s === null || profile === null || island.mode !== 'authoritative' || island.replays || input.station !== 0 || input.controls.profile !== profile.number) return null;
  const { account } = s.person;
  const w = island.walks.walk(account);
  const values = heldTo(profile.def, input.controls.values);
  const newest = input.tick >= w.since;
  const last = newest ? values : s.person.values;
  const was = s.person.frame;
  let blow: number | null = 0;
  if (gridTicksIn(input.tick, island.tick, island.rate) > 0) {
    const first = w.steps.find((x) => x.tick > input.tick);
    if (first === undefined) return null;
    blow = again(island, s, input.tick, first.before, (x) => (x.since > input.tick ? { values: x.before.values, since: x.since } : { values, since: input.tick }));
    if (blow === null) return null;
  }
  s.person.values = [...last];
  heardAt(island, account, input.tick);
  const saved = island.report;
  const report = (island.report = emptyReport());
  const { person: p } = s;
  if (!sameFrame(was, p.frame)) tell(island, s, { op: 'frame', frame: { ...p.frame }, p: v3.clone(p.p), v: v3.clone(p.v) });
  const much = hurtBy(blow, island.deps.rules.person!);
  if (much > 0) decide(island, s, much >= 1 ? { op: 'lost', cause: 'fall' } : { op: 'hurt', hurt: much, cause: 'fall' });
  island.report = saved;
  return { appliedTick: input.tick, accepted: true, ...(report.deeds === undefined ? {} : { report }) };
}

/** How fast they go and how they are thrown about die away and never end: under this it moves nobody. */
const FADES = 1e-5;
/** A place so far from the middle of a body is only told in grains: whoever stands between two of them is on one, then on the other, m. */
const GRAIN = 1e-7;

const still = (a: Person, b: Person): boolean =>
  v3.dist(a.p, b.p) < GRAIN && v3.len(a.v) < FADES && sameFrame(a.frame, b.frame) && Math.abs(a.k - b.k) < FADES && a.seenTurn === b.seenTurn && a.seenTilt === b.seenTilt && a.pitch === b.pitch &&
  v3.dist(a.up, b.up) < GRAIN && (Object.keys(a.timers) as (keyof Person['timers'])[]).every((t) => a.timers[t] === b.timers[t]);

/** Hands that ask nothing, and a last step that changed nothing: so does the next one. */
export function everybodyRests(island: IslandImpl): boolean {
  const profile = bodyProfile(island);
  return island.persons.every(({ person: p }) => {
    if (p.mode === 'station') return true;
    const last = island.walks.of.get(p.account)?.steps.at(-1);
    if ((p.mode !== 'stand' && p.mode !== 'float') || profile === null || last === undefined || gridTicksIn(last.tick, island.tick, island.rate) > 0) return false;
    if (!profile.def.channels.every((c, i) => c.rest === 'latched' || (p.values[i] ?? 0) === 0)) return false;
    return still(last.after, last.before) && still(p, last.after);
  });
}

// ------------------------------------------------------------------------------------------- for whoever predicts somebody

function mine(island: Island, account: string): { island: IslandImpl; s: Somebody } | null {
  if (!(island instanceof IslandImpl)) throw new Error('not an island of this module');
  const s = somebody(island, account);
  return s === null || s.person.mode === 'station' ? null : { island, s };
}

/** Where a frame is, in the axes of the island, or was at a tick somebody's step ended at; null: it is not here, or that is forgotten. */
export function frameIn(island: Island, ref: FrameRef, tick = island.tick): FrameState | null {
  if (!(island instanceof IslandImpl)) throw new Error('not an island of this module');
  const at = around(island);
  if (tick === island.tick) return at.now(ref);
  const then = [...island.walks.of.values()].flatMap((w) => w.steps).find((x) => x.tick === tick);
  if (then === undefined) return null;
  const now = { tick: island.tick, vessels: posesOf(island) };
  try {
    return seenAt(island, at, ref, then)?.state ?? null;
  } finally {
    back(island, at, now);
  }
}

/** Somebody who moves by themselves is as `person` says, and goes on from there. False: they are not here, or their frame is not. */
export function standPerson(at: Island, person: Person): boolean {
  const here = mine(at, person.account);
  if (here === null || person.mode === 'station') return false;
  const { island, s } = here;
  const world = around(island);
  if (world.now(person.frame) === null) return false;
  const was = s.person.frame;
  const seen = seenNow(island, s);
  Object.assign(s.person, clonePerson(person));
  if (seen === null || !sameFrame(was, person.frame)) see(island, s, world, seen?.tick);
  attend(island, world, was, person.frame);
  const last = island.walks.walk(person.account).steps.find((x) => gridTicksIn(island.tick, x.tick, island.rate) === 0);
  if (last !== undefined) last.after = clonePerson(person);
  return true;
}

/** Somebody as their step that ended at `tick` left them; null: they took none then, or it is forgotten. */
export function stoodAt(island: Island, account: string, tick: number): Person | null {
  if (!(island instanceof IslandImpl)) throw new Error('not an island of this module');
  return leftAt(island, account, tick);
}

/**
 * Somebody was as `person` says at `tick`, and their steps since then are taken again with the hands they had, or with those of `person`
 * all along (`theirs`). They after each of the steps, in order; null: the island no longer knows them, or something else came in between,
 * and nothing was changed.
 */
export function walkPerson(at: Island, tick: number, person: Person, theirs = false): { tick: number; person: Person }[] | null {
  const here = mine(at, person.account);
  if (here === null || person.mode === 'station') return null;
  const { island, s } = here;
  const { body } = s.person;
  const values = theirs ? [...person.values] : s.person.values;
  if (gridTicksIn(tick, island.tick, island.rate) === 0) {
    if (person.body.hurt !== body.hurt) return null;
    const stood = { ...clonePerson(person), values };
    changeAsThen(stood.body, (leftAt(island, person.account, tick) ?? s.person).body, body);
    return standPerson(island, stood) ? [] : null;
  }
  if (again(island, s, tick, person, (x) => ({ values: theirs ? values : x.before.values, since: x.since })) === null) return null;
  s.person.values = values;
  const from = island.walks.walk(person.account).steps.find((x) => gridTicksIn(tick, x.tick, island.rate) === 0);
  if (from !== undefined) from.after = clonePerson(person);
  return island.walks.walk(person.account).steps.filter((x) => x.tick > tick).map((x) => ({ tick: x.tick, person: clonePerson(x.after) }));
}

/**
 * The last step of somebody: the tick it ended at, and how they went in it, m/s in the frame they are in. From it whoever hears of them
 * now and then knows where they were a step before as well. Null: they took none here, or were put where they are by something else.
 */
export function lastStep(island: Island, account: string): { tick: number; v: Vec3 } | null {
  if (!(island instanceof IslandImpl)) throw new Error('not an island of this module');
  const { steps } = island.walks.of.get(account) ?? { steps: [] };
  const last = steps.filter((x) => x.tick <= island.tick).at(-1);
  const now = somebody(island, account)?.person;
  if (last === undefined || now === undefined || !sameFrame(now.frame, last.after.frame) || v3.dist(now.p, last.after.p) > 0) return null;
  // (Who went over into another frame in it goes as they do now.)
  return { tick: last.tick, v: sameFrame(last.before.frame, last.after.frame) ? v3.scale(v3.sub(last.after.p, last.before.p), TICKS_PER_SECOND / CONTROL_TICKS) : v3.clone(last.after.v) };
}
