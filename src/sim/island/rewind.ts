/**
 * A LATE INPUT AT ITS STAMP. A pilot alone on a deck or a road, whose input came a little late over the net, gets what they did when
 * they did it: their craft alone goes back to the stamp and is stepped again to now. Then their page has nothing to correct.
 *
 * That is right only while nobody else could tell the difference. What is kept of a craft is let go the moment it is touched, felt by
 * what carries it, damaged, boarded, or given anything but another sample of its levers; and what comes of the steps taken again must
 * be a motion and nothing else. So they are taken with a double of the craft: where one of them breaks it, or runs it into something,
 * the double is thrown away, and the craft itself has never been touched.
 *
 * NOT STATE: the host lets go of it whenever it writes the island down, so that an island read back and given its journal goes back
 * exactly where the first one did.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { Hold } from '@/core/contracts/support';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { PairMemory } from '../contact/memory';
import { stepStations } from '../control/stations';
import type { Trodden } from '../frames/track';
import { structureOf, type Vessel } from '../vessel';
import { collidersOf, newRelPose, relPoseOf, walkPairs } from '../vessel/collide/colliders';
import { heldUnder, readVesselState, StateBuffer, writeVesselState } from '../vessel/state';
import type { IslandInput } from './api';
import { beginTrack, goesWith, nominalMass, unfeeling } from './carriers';
import { encodeMember, memberVessel } from './codec';
import { applyOne } from './inputs';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { around, onFoot } from './persons';
import { envAt, sunToEnv } from './reference';
import { emptyReport, mergeReports } from './report';
import { changedHold } from './rest';
import { profilesOf, seatFor, updateSasHold } from './seats';
import { stepIfItOnlyMoves } from './step';
import { following, shadowFrom, shadowIs, voidShadow } from './twins';
import { isWatched } from './watch';

/** How late an input may come and still count from its stamp, ticks. */
const reach = (island: IslandImpl): number => Math.round(island.deps.rules.support.rewind * TICKS_PER_SECOND);
/** Times the whole reach that one craft may be stepped again within a control tick: a hand that sends nothing but old samples costs no more than this. */
const MOST_REACHES = 2;
/** A craft that left the ground this long ago is still on it: it drove over a bump, s. */
export const ALOFT = 1;
/** What is this near when the steps are taken again would have been met by them, m. */
const CLEAR = 0.1;

type Sample = Extract<IslandInput, { kind: 'controls' }>;

/** A craft as it stood at a tick, and what the island kept about it. */
interface Kept {
  tick: number;
  state: StateBuffer;
  about: Pick<Rec, (typeof ABOUT)[number]>;
}
const ABOUT = ['mode', 'coastTime', 'forceIntegrate', 'nearOther', 'terrainRegime', 'thresholdWatch', 'laid', 'on'] as const;

interface Past {
  /** The build the states are of. */
  of: object;
  kept: Kept[];
  /** What the steps are taken again with; null: it has not gone back yet. */
  double: Vessel | null;
  /** The samples its stations were given since the first of them, each at the tick it counts from. */
  given: { tick: number; input: Sample }[];
  /** Steps taken again in the control tick `at`. */
  steps: number;
  at: number;
}

/** Another member at the start of a tick, and its way through it. */
interface Was {
  of: object | null;
  hold: Hold | null;
  at: { r: Vec3; v: Vec3; q: Quat; w: Vec3 } | null;
  track: Trodden | null;
}

interface Times {
  /** The island stood here when it was last looked at. */
  tick: number;
  pasts: Map<Rec, Past>;
  /** By tick, as far back as the oldest state. */
  moments: Map<number, ReadonlyMap<Rec, Was>>;
}

const times = new WeakMap<IslandImpl, Times>();

const controlTick = (tick: number): number => Math.floor(tick / CONTROL_TICKS);

/** From here on `rec` does not go back behind now; without it: nobody of the island does. */
export function forgetPast(island: IslandImpl, rec?: Rec): void {
  const t = times.get(island);
  if (t === undefined) return;
  if (rec === undefined) t.pasts.clear();
  else t.pasts.delete(rec);
  if (t.pasts.size === 0) t.moments.clear();
}

/** What an input did to a craft besides its own step: a sample is remembered with its tick, anything else ends what is kept. */
export function notePast(island: IslandImpl, rec: Rec | null, input: IslandInput): void {
  if (input.kind === 'controls') {
    if (rec !== null) times.get(island)?.pasts.get(rec)?.given.push({ tick: island.tick, input });
  } else if (ELSEWHERE.has(input.kind)) return;
  else forgetPast(island, OF_ONE.has(input.kind) ? (rec ?? undefined) : undefined);
}
/** Kinds that change the one craft they are about. */
const OF_ONE: ReadonlySet<IslandInput['kind']> = new Set(['act', 'engage', 'joint', 'helm', 'timer', 'upright'] as const);
/** Kinds that no craft's motion asks about. */
const ELSEWHERE: ReadonlySet<IslandInput['kind']> = new Set(['enter', 'person', 'rate', 'mergeAt', 'jump', 'reservation', 'protect', 'clearing'] as const);

/** Somebody steers it, it stands or rolls on something, and that is all there is to it. */
function goesAlone(island: IslandImpl, rec: Rec): boolean {
  const v = rec.vessel;
  if (rec.removed || rec.tier !== 'full' || v.struct === null || v.destroyed || v.links.length > 0 || v.flows.length > 0 || rec.laid.length > 0) return false;
  if (v.hold !== null ? v.hold.kind !== 'asleep' : rec.mode !== 'integrated' || v.airborneTime > ALOFT) return false;
  if (island.captures.some((c) => c.a === v.id || c.b === v.id)) return false;
  // (Tied down on something that is light enough to feel it.)
  const under = v.hold !== null && v.hold.frame.kind === 'part' ? goesWith(island, rec) : null;
  if (under !== null && nominalMass(v) * island.deps.rules.support.heavyRatio >= nominalMass(under.vessel)) return false;
  for (const other of island.active) if (other !== rec && carries(other, rec)) return false;
  return !island.persons.some(({ person: { account, frame } }) => frame.kind === 'part' && v.crafts.some((c) => c.craftId === frame.craft) && onFoot(island, account) !== null);
}

/** `rider` stands, lies or is tied down on `rec`, or has pressed on it. */
function carries(rider: Rec, rec: Rec): boolean {
  const { hold } = rider.vessel;
  if (hold !== null) return hold.frame.kind === 'part' && rec.vessel.crafts.some((c) => c.craftId === (hold.frame as { craft: string }).craft);
  return rider.on === rec || rider.laid.some((l) => l.on === rec.vessel.id);
}

/** A hull met something in the last tick the pass saw. */
const touched = (island: IslandImpl, tick: number, id: string): boolean => island.pass.solved(tick).some((p) => p.load > 0 && (p.a === id || p.b === id));

/** The end of a step: what could be taken back, and where everybody was who might carry it. */
export function keepForRewind(island: IslandImpl): void {
  if (island.mode !== 'authoritative') return;
  const { tick } = island;
  let t = times.get(island);
  const steered = new Set<Rec>();
  if (island.reference === null && island.hook === island.pass) {
    for (const seat of island.seats.values()) {
      const rec = seat.station === null ? null : island.rec(seat.vesselId);
      if (rec !== null && goesAlone(island, rec)) steered.add(rec);
    }
  }
  if (steered.size > 0 && island.pass.solved(tick - 1).length > 0) for (const rec of steered) if (touched(island, tick - 1, rec.vessel.id)) steered.delete(rec);
  for (const e of island.report.events) if ('vesselId' in e) for (const rec of steered) if (rec.vessel.id === e.vesselId) steered.delete(rec);
  if (t === undefined) {
    if (steered.size === 0) return;
    times.set(island, (t = { tick, pasts: new Map(), moments: new Map() }));
  }
  // (It did not come here by a step: what lies between is not known.)
  if (t.tick !== tick - 1) forgetPast(island);
  t.tick = tick;
  for (const rec of t.pasts.keys()) if (!steered.has(rec) || t.pasts.get(rec)!.of !== rec.vessel.struct) t.pasts.delete(rec);
  if (tick % CONTROL_TICKS === 0) for (const rec of steered) keep(t, rec, tick, reach(island));
  if (t.pasts.size === 0) {
    t.moments.clear();
    return;
  }
  let oldest = tick;
  for (const p of t.pasts.values()) oldest = Math.min(oldest, p.kept[0]!.tick);
  for (const at of t.moments.keys()) if (at < oldest) t.moments.delete(at);
  const last = t.moments.get(tick - 1);
  if (last !== undefined) for (const [rec, was] of last) if (rec.track !== null && rec.track.tick === tick - 1) was.track = rec.track.trodden();
  t.moments.set(tick, momentOf(island));
}

const momentOf = (island: IslandImpl): Map<Rec, Was> => {
  const whole = island.tick % CONTROL_TICKS === 0;
  return new Map(
    island.active.map((rec) => {
      const { struct, hold, r, v, q, w } = rec.vessel;
      return [rec, { of: struct as object | null, hold, at: whole ? { r: v3.clone(r), v: v3.clone(v), q: quat.clone(q), w: v3.clone(w) } : null, track: null }];
    }),
  );
};

const about = (rec: Rec): Kept['about'] => Object.fromEntries(ABOUT.map((k) => [k, rec[k]])) as Kept['about'];

function copyOf(rec: Rec, tick: number, state = new StateBuffer()): Kept {
  for (;;) {
    state.n = 0;
    state.r = 0;
    writeVesselState(state, rec.vessel);
    if (state.n <= state.num.length) break;
    state.reserve(state.n);
  }
  state.refs.length = state.r;
  return { tick, state, about: about(rec) };
}

function putBack(island: IslandImpl, rec: Rec, { state, about: then }: Kept): void {
  const [n, r] = [state.n, state.r];
  heldUnder(state, rec.vessel.struct);
  state.n = 0;
  state.r = 0;
  readVesselState(state, rec.vessel);
  state.n = n;
  state.r = r;
  Object.assign(rec, then);
  sunToEnv(island, rec);
}

function keep(t: Times, rec: Rec, tick: number, reach: number): void {
  let p = t.pasts.get(rec);
  if (p === undefined) t.pasts.set(rec, (p = { of: rec.vessel.struct!, kept: [], double: null, given: [], steps: 0, at: NaN }));
  // (One state a control tick, and the one before the oldest stamp.)
  const spare = p.kept.length > reach / CONTROL_TICKS ? p.kept.shift()!.state : undefined;
  p.kept.push(copyOf(rec, tick, spare));
  const first = p.kept[0]!.tick;
  while (p.given.length > 0 && p.given[0]!.tick < first) p.given.shift();
}

/** Apply an input at its own tick, behind the island's, to `rec` alone. False = it cannot be, nothing was changed, and it is applied now like any other. */
export function tryRewind(island: IslandImpl, rec: Rec, input: IslandInput): boolean {
  if (input.kind === 'controls' && goesBack(island, rec, input)) return true;
  // (It counts from now: what was asked before it must not be asked again after it.)
  forgetPast(island, rec);
  return false;
}

/** The ways of the others through the ticks from `first` on; null: one of them that might carry `rec` was another then, or held otherwise. */
function othersSince(island: IslandImpl, t: Times, rec: Rec, first: number): ReadonlyMap<Rec, Was>[] | null {
  const mass = nominalMass(rec.vessel);
  const heavy = island.active.filter((o) => o !== rec && o.tier === 'full' && nominalMass(o.vessel) > mass);
  const out: ReadonlyMap<Rec, Was>[] = [];
  for (let tick = first; tick < island.tick; tick++) {
    const m = t.moments.get(tick);
    if (m === undefined) return null;
    for (const { vessel: v, ...o } of heavy.map((h) => ({ vessel: h.vessel, was: m.get(h) }))) if (o.was === undefined || o.was.of !== v.struct || o.was.hold !== v.hold || (v.hold === null && o.was.track === null)) return null;
    out.push(m);
  }
  return out;
}

function putAt(others: readonly Rec[], m: ReadonlyMap<Rec, Was>): void {
  for (const o of others) {
    const was = m.get(o);
    if (was === undefined) continue;
    if (was.track !== null) o.track?.again(was.track);
    if (was.at === null) continue;
    const { vessel: v } = o;
    v3.copyTo(v.r, was.at.r);
    v3.copyTo(v.v, was.at.v);
    Object.assign(v.q, was.at.q);
    v3.copyTo(v.w, was.at.w);
  }
}

function goesBack(island: IslandImpl, rec: Rec, input: Sample): boolean {
  const t = times.get(island);
  const past = t?.pasts.get(rec);
  const now = island.tick;
  if (t === undefined || past === undefined || t.tick !== now || island.midStep || island.reference !== null || past.of !== rec.vessel.struct || input.tick < now - reach(island)) return false;
  const start = past.kept.findLastIndex((k) => k.tick <= input.tick);
  const from = past.kept[start];
  if (from === undefined) return false;
  const steps = now - from.tick + (past.at === controlTick(now) ? past.steps : 0);
  const ways = steps > MOST_REACHES * reach(island) ? null : othersSince(island, t, rec, from.tick);
  if (ways === null) return false;
  past.at = controlTick(now);
  past.steps = steps;

  const at = past.given.findIndex((g) => g.tick > input.tick);
  const given = past.given.toSpliced(at < 0 ? past.given.length : at, 0, { tick: input.tick, input });
  const { vessel } = rec;
  const untouched = { ...rec };
  const own = rec.track?.trodden() ?? null;
  const others = island.active.filter((o) => o !== rec);
  const present = new Map(others.map((o): [Rec, Was] => [o, { of: null, hold: null, at: poseOf(o.vessel), track: o.track?.trodden() ?? null }]));
  const memory = island.pass.memory().map((m): PairMemory => ({ ...m, points: m.points.map((p) => ({ ...p })) }));
  const told = { outcomes: island.outcomes.get(rec), now: island.toldAtTick.has(rec) };
  const { report, carrying } = island;
  const clock = carrying.now;
  const { hold } = vessel;
  const twin = following(island) ? island.shadows.get(rec) : undefined;
  const exact = twin !== undefined && twin.ok && shadowIs(island, rec, twin);

  const made: Kept[] = [];
  const said = (island.report = emptyReport());
  let well = false;
  let arrived: Kept | null = null;
  try {
    rec.vessel = past.double ??= memberVessel(island, encodeMember(island, rec));
    Object.assign(rec, { prevR: v3.clone(rec.prevR), prevV: v3.clone(rec.prevV), prevQ: quat.clone(rec.prevQ), prevW: v3.clone(rec.prevW) });
    const build = structureOf(rec.vessel);
    putBack(island, rec, from);
    well = ways.every((m, k) => {
      const tick = from.tick + k;
      putAt(others, m);
      if (!stepAgain(island, rec, tick, given)) return false;
      if ((tick + 1) % CONTROL_TICKS !== 0) return true;
      putAt(others, ways[k + 1] ?? present);
      rec.thresholdWatch = isWatched(island, rec);
      made.push(copyOf(rec, tick + 1));
      return true;
    });
    putAt(others, present);
    well &&= said.events.length + said.ops.length + said.arrivals.length + said.departures.length + (said.strikes?.length ?? 0) === 0;
    well &&= rec.vessel.struct === build && rec.laid.length === 0 && (rec.vessel.hold === null || hold !== null) && clearOf(island, rec, others);
    if (well) arrived = copyOf(rec, now);
  } finally {
    island.tick = now;
    island.report = report;
    carrying.now = clock;
    putAt(others, present);
    rec.vessel = vessel;
    if (arrived !== null) putBack(island, rec, arrived);
    else {
      Object.assign(rec, untouched);
      if (own !== null) rec.track!.again(own);
      sunToEnv(island, rec);
    }
    // (The pieces of a double that broke.)
    island.late.clear();
    island.pass.forget();
    island.pass.remember(memory);
    if (told.outcomes === undefined) island.outcomes.delete(rec);
    else island.outcomes.set(rec, told.outcomes);
    if (!told.now) island.toldAtTick.delete(rec);
    island.walks.anew();
    island.around?.look();
  }
  if (arrived === null) return false;
  // (What was said at this very tick before the late word came is still to count for the next step.)
  for (const g of given) if (g.tick === now) applyOne(island, g.input);
  past.given = given;
  past.kept.splice(start + 1, Infinity, ...made);
  mergeReports(island.carried, said);
  if (hold !== null && vessel.hold === null) changedHold(island, rec, 'awake');
  if (exact && vessel.hold === null) shadowFrom(island, rec, encodeMember(island, rec)).touch = twin.touch;
  else if (twin !== undefined) voidShadow(island, rec);
  return true;
}

const poseOf = ({ r, v, q, w }: Vessel): NonNullable<Was['at']> => ({ r: v3.clone(r), v: v3.clone(v), q: quat.clone(q), w: v3.clone(w) });

/** One tick of `rec`, as the island would have stepped it (./step.ts), with the samples that count from it. False: it met something, or broke. */
function stepAgain(island: IslandImpl, rec: Rec, tick: number, given: Past['given']): boolean {
  island.tick = tick;
  const ut = island.ut;
  island.carrying.now = { tick, q: island.frames.orientAt(island.bodyId, ut), spin: island.carrying.now.spin };
  for (const g of given) if (g.tick === tick && !applyOne(island, { ...g.input, tick }).accepted) return false;
  if (tick % CONTROL_TICKS === 0) {
    const at = around(island);
    stepStations(rec.vessel, () => envAt(island, rec, ut), profilesOf(island), (ref, ahead) => at.later(ref, ahead), CONTROL_TICKS * PHYSICS_DT);
  }
  const seat = seatFor(island, rec);
  if (seat) updateSasHold(island, rec, seat);
  beginTrack(island, rec);
  island.midStep = true;
  let moved = false;
  try {
    moved = stepIfItOnlyMoves(island, rec, ut, utOfTick(tick + 1), PHYSICS_DT);
  } finally {
    island.midStep = false;
  }
  const met = touched(island, tick, rec.vessel.id);
  island.pass.settle(tick);
  island.tick = tick + 1;
  rec.vessel.age = (tick + 1 - rec.bornTick) / TICKS_PER_SECOND;
  return moved && !met && rec.mode !== 'rails';
}

const pose = newRelPose();
/** Nobody it could have run into on its new way is within reach of it. */
function clearOf(island: IslandImpl, rec: Rec, others: readonly Rec[]): boolean {
  const v = rec.vessel;
  const own = collidersOf(v);
  const m = mat3.fromQuat(v.q);
  return others.every((o) => {
    const { vessel: x } = o;
    if (o.tier !== 'full' || x.parts.length === 0 || v3.dist(v.r, x.r) > own.radius + collidersOf(x).radius + CLEAR || unfeeling(island, rec, o) === o) return true;
    relPoseOf(m, mat3.fromQuat(x.q), x.r.x - v.r.x, x.r.y - v.r.y, x.r.z - v.r.z, pose);
    let gap = Infinity;
    walkPairs(own, collidersOf(x), pose, CLEAR, (h) => {
      gap = Math.min(gap, h.dist);
      return CLEAR;
    });
    return gap > CLEAR;
  });
}
