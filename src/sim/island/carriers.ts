/**
 * WHAT MOVES UNDER OTHERS: ships, ramps, lifts, beds. A carrier is stepped before what stands on it, so a rider meets the deck
 * where the deck is in this very tick.
 *
 * WHO IS LIGHT ENOUGH IS NOT FELT. A craft under a thousandth of the mass of what it stands on (`SupportRules.heavyRatio`, tanks full on
 * both sides, so no burn changes it) takes the whole push of a contact and gives none back. Then nothing about the contact is the
 * server's to decide but what breaks, and the page of a pilot who drives into a ship's island has them stopped at once. Craft nearer to
 * each other in mass are solved together, which is the server's alone (./pairs.ts).
 *
 * REST IS REST AGAINST WHAT IS UNDER A CRAFT. Who sleeps on something under way is held on it (`Hold`), costs one product of two poses
 * and nothing on the wire, and lies there until the deck tips, falls away or speeds up by more than its grip can bear.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { Hold, SupportHit, SupportQuery } from '@/core/contracts/support';
import { jointPose } from '@/core/form/pose';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { PairMemory } from '../contact/memory';
import type { Wall } from '../contact/pass';
import type { StepOptions } from '../dynamics/integrator';
import { Carriers, onto } from '../frames/carriers';
import { CONTACT_SUBSTEPS, Track } from '../frames/track';
import { channelsOf } from '../modules';
import { frameOf } from '../settlement/fixture';
import { makersFor } from '../settlement/makers';
import { type Burden, fallAsleep, holdOn, landed, ride, standsAt } from '../support/hold';
import { placeSet, type Stand, StepSupport } from '../support/world';
import { type PartRuntime, structureOf, type StepResult, type Vessel } from '../vessel';
import { partDryMass } from '../vessel/massProps';
import { collidersOf, newRelPose, relPoseOf, walkPairs } from '../vessel/collide/colliders';
import { eachTouch } from '../vessel/collide/vessels';
import { struckFixed, type Collided } from './breakage';
import type { IslandEnv } from './environment';
import { isDebris } from './far';
import { alone, type Near, meet, onItsPad, surfacesOf } from './fixtures';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { exempt, orderedPair } from './pairs';
import { movesOver } from './rest';
import { type Grounds, SUPPORT_LEAN } from './supports';

/** What is this near is looked at as if it touched, m. */
const TOUCH = 0.1;
/** Within this of what it covers in the step a craft has the deck under its feet asked for, m. */
const SIGHT = 1;
/** Ships on ships on ships. */
const DEEPEST = 8;
const END = CONTACT_SUBSTEPS;

/** Of its weight on the body, what a sleeper must still press on what it lies on: less, and it is about to float off. */
const LEAST_PRESS = 0.3;
/** A sleeper keeps this much of what its grip could bear, and stands this much more of a pull than it fell asleep under. */
const SURE_GRIP = 0.7;
const MORE_PULL = 1.3;
/** However little it can bear: what it lies still under it goes on lying still under. */
const SAME_PULL = 1.05;

export interface Deck {
  rec: Rec;
  wall: Wall;
}

/** What an island knows of its carriers in the tick under way. Not state. */
export interface Carrying {
  now: { tick: number; q: Quat; spin: Vec3 };
  bodyId: string;
  movers: readonly Rec[];
  frames: Carriers<Rec>;
  /** The greatest mass with full tanks among the members. */
  most: number;
  /** What each member bears that is tied down on it and that it feels. */
  burdens: Map<Rec, Burden[]>;
  /** The pairs that are solved together: neither is a deck to the other. */
  both: Set<string>;
  /** Who has met each carrier since a page was last told of that: see `toldWith`. */
  met: Map<Rec, Set<Rec>>;
}

export function newCarrying(island: IslandImpl): Carrying {
  const host = {
    now: { tick: NaN, q: quat.identity(), spin: v3.zero() },
    bodyId: '',
    get movers(): readonly Rec[] {
      return island.recs;
    },
    place: partPose,
    built: (ref: Extract<FrameRef, { kind: 'part' }>, sub: number) => built(island, ref, sub),
  };
  return Object.assign(host, { frames: new Carriers<Rec>(host), most: 0, burdens: new Map<Rec, Burden[]>(), both: new Set<string>(), met: new Map<Rec, Set<Rec>>() });
}

/** Where a part of a vessel, or a joint of the part, is in the vessel's axes. */
function partPose(p: PartRuntime, joint?: string): Pose {
  if (joint === undefined || !p.def.form) return { p: p.pos, q: p.rot };
  const j = jointPose(p.def.form, joint, channelsOf(p), { p: v3.zero(), q: quat.identity() });
  return { p: v3.add(p.pos, quat.rotate(p.rot, j.p)), q: quat.normalize(quat.mul(p.rot, j.q)) };
}

/** A part of a settlement that stands near. */
function built(island: IslandImpl, ref: Extract<FrameRef, { kind: 'part' }>, sub: number): FrameState | null {
  for (const s of island.standing?.solids ?? []) {
    const placed = s.now === null ? undefined : s.stand.placed.find(({ frame: f }) => f.kind === 'part' && f.craft === ref.craft && f.part === ref.part && (f.joint ?? '') === (ref.joint ?? ''));
    if (placed === undefined) continue;
    if (placed.at !== undefined) return placed.at(sub);
    const shell = s.blocks.find((b) => b.module.craft === ref.craft)?.shells.find((x) => x.joint === null);
    const f = s.stand.at(sub) ?? (shell === undefined ? null : frameOf(shell, sub));
    if (f === null) return null;
    return onto(f, placed);
  }
  return null;
}

const full = new WeakMap<object, number>();
/** What a vessel weighs with full tanks, kg: a number of its build alone. (It builds no structure: an island that is only written down stays as it was.) */
export function nominalMass(v: Vessel): number {
  const st = v.struct as object | null;
  const known = st === null ? undefined : full.get(st);
  if (known !== undefined) return known;
  let m = 0;
  for (const p of v.parts) m += partDryMass(p) + (p.def.resources ?? []).reduce((sum, r) => sum + r.capacity, 0);
  if (st !== null) full.set(st, m);
  return m;
}

/** What a vessel is held on that is under way; null: it is free, or held on the body. */
const carrierOf = (island: IslandImpl, v: Vessel): Rec | null => (v.hold !== null && v.hold.frame.kind === 'part' ? (island.carrying.frames.moverOf(v.hold.frame)?.mover ?? null) : null);

/** `v` is tied down on `carrier`, or on something that is. */
export function tiedTo(island: IslandImpl, v: Vessel, carrier: Rec): boolean {
  let on = carrierOf(island, v);
  for (let k = 0; on !== null && k < DEEPEST; k++) {
    if (on === carrier) return true;
    on = carrierOf(island, on.vessel);
  }
  return false;
}

/**
 * A piece of wreckage carries nobody by itself: a page is told of one only when it is metres off (`contactDue`), so what meets it
 * there would meet it in the wrong place. Contacts with it are solved as those of two pieces are, by the server.
 */
const carries = (v: Vessel): boolean => !(v.crafts.length === 1 && v.crafts[0]!.parent !== null && isDebris(v));

/** Of two members the one that does not feel the other; null: they are solved together, or have nothing to do with each other. */
export function unfeeling(island: IslandImpl, a: Rec, b: Rec): Rec | null {
  if (island.reference !== null || island.hook !== island.pass) return null;
  const [ma, mb] = [nominalMass(a.vessel), nominalMass(b.vessel)];
  const { heavyRatio } = island.deps.rules.support;
  if (ma * heavyRatio < mb) return a.vessel.hold === null && carries(b.vessel) ? b : null;
  return mb * heavyRatio < ma && b.vessel.hold === null && carries(a.vessel) ? a : null;
}

/** What is heavy lies on what is light: it bears it, so it is felt. */
export function liesOn(heavy: Rec, light: Rec): boolean {
  const [h, l] = [heavy.vessel, light.vessel];
  const way = v3.len(v3.sub(h.v, l.v)) * PHYSICS_DT + TOUCH;
  if (v3.dist(h.r, l.r) > collidersOf(h).radius + collidersOf(l).radius + way) return false;
  const up = v3.normalize(l.r);
  let does = false;
  eachTouch(h, l, h, l, way, (normal) => {
    if (v3.dot(normal, up) < -SUPPORT_LEAN) does = true;
  });
  return does;
}

const keyOf = (a: Rec, b: Rec): string => {
  const p = orderedPair(a.vessel.id, b.vessel.id);
  return `${p.a}\n${p.b}`;
};

/** What is remembered of the contacts that a replica solves as the server does. */
export function deckContacts(island: IslandImpl): PairMemory[] {
  return island.pass.memory().flatMap(({ a, b, points }) => {
    const [rider, carrier] = [island.byVesselId.get(a), island.byVesselId.get(b)];
    const is = points.length > 0 && rider !== undefined && carrier !== undefined && unfeeling(island, rider, carrier) === carrier;
    return is ? [{ a, b, points, toldTick: -Infinity, toldSpeed: 0 }] : [];
  });
}

/** The pairs that are solved together in this tick (`pairGroups`). */
export function solveBoth(island: IslandImpl, pairs: Iterable<readonly [Rec, Rec]>): void {
  island.carrying.both.clear();
  for (const [a, b] of pairs) island.carrying.both.add(keyOf(a, b));
}

/** Before anybody is stepped: where the frames that no member's step decides are through this tick, and where each member begins it. */
export function layTracks(island: IslandImpl): void {
  const c = island.carrying;
  c.now = { tick: island.tick, q: island.frames.orientAt(island.bodyId, island.ut), spin: island.frames.base(island.bodyId).info.spin };
  c.bodyId = island.reference === null ? island.bodyId : '';
  c.most = 0;
  c.burdens.clear();
  // (Alone it carries nobody.)
  if (island.active.length < 2) return;
  for (const rec of island.active) {
    beginTrack(island, rec);
    c.most = Math.max(c.most, nominalMass(rec.vessel));
  }
  for (const { vessel: v } of island.active) {
    if (v.hold === null || landed(v)) continue;
    const under = bottomOf(island, v);
    if (under === null || under.vessel.hold !== null || nominalMass(v) * island.deps.rules.support.heavyRatio < nominalMass(under.vessel)) continue;
    const at = placeOn(island, v, under);
    if (at === null) continue;
    const list = c.burdens.get(under);
    if (list === undefined) c.burdens.set(under, [{ mp: v.mp, ...at }]);
    else list.push({ mp: v.mp, ...at });
  }
}

/** A member that goes its own way in the tick under way is followed through it. */
export function beginTrack(island: IslandImpl, rec: Rec): void {
  if (rec.vessel.hold === null && island.carrying.now.tick === island.tick) (rec.track ??= new Track()).begin(island.tick, rec.vessel);
}

/** What a rider is on in the end, through all that it is held on; null: something that was built, or nothing any more. */
function bottomOf(island: IslandImpl, v: Vessel): Rec | null {
  let on = carrierOf(island, v);
  for (let k = 0; on !== null && on.vessel.hold !== null && !landed(on.vessel) && k < DEEPEST; k++) on = carrierOf(island, on.vessel);
  return on;
}

/** What each member is held on, for `Supports`: the body, or the craft it goes with. */
export const groundsOf = (island: IslandImpl): Grounds<Rec> => ({
  of(m) {
    const { hold } = m.vessel;
    if (hold === null) return null;
    if (landed(m.vessel)) return standsAt(m.vessel) === null ? null : 'body';
    return bottomOf(island, m.vessel);
  },
  stays(on, m) {
    const hold = staysOn(island, on, m);
    if (hold !== null) movesOver(island, m, hold);
    return hold !== null;
  },
});

const radiusOf = (v: Vessel): number => Math.max(collidersOf(v).radius, structureOf(v).boundingRadius);

/** Where a member starts the tick from: its state now, or, when it has been stepped, the one it had. */
const startOf = (island: IslandImpl, rec: Rec): FrameState | null => island.carrying.frames.of(rec, 0);

/** The members a craft may stand on in this tick without their feeling it, each with where it starts, by the balls about them. */
function decksNear(island: IslandImpl, rec: Rec, twin: boolean): { rec: Rec; at: FrameState; u: Vec3 }[] {
  const { most, both } = island.carrying;
  const v = rec.vessel;
  const { heavyRatio } = island.deps.rules.support;
  if (v.hold !== null || v.parts.length === 0 || island.reference !== null || island.hook !== island.pass) return NONE;
  if (!(most > 0) || !(nominalMass(v) * heavyRatio < most)) return NONE;
  let out: { rec: Rec; at: FrameState; u: Vec3 }[] | null = null;
  for (const other of island.active) {
    if (other === rec || other.tier !== 'full' || other.removed || other.vessel.id === v.id || other.vessel.parts.length === 0 || !(nominalMass(v) * heavyRatio < nominalMass(other.vessel)) || !carries(other.vessel)) continue;
    const at = startOf(island, other);
    if (at === null) continue;
    const d = v3.sub(v.r, at.o);
    const u = v3.sub(v.v, v3.add(at.v, v3.cross(quat.rotate(at.r, at.w), d)));
    if (v3.len(d) > radiusOf(v) + radiusOf(other.vessel) + 2 * v3.len(u) * PHYSICS_DT + SIGHT) continue;
    const { a, b } = orderedPair(v.id, other.vessel.id);
    if (exempt(island, a, b) || island.captures.some((c) => c.a === a && c.b === b) || (!twin && both.has(keyOf(rec, other)))) continue;
    (out ??= []).push({ rec: other, at, u });
  }
  return out ?? NONE;
}
const NONE: { rec: Rec; at: FrameState; u: Vec3 }[] = [];

/** The members in the order they are stepped: whoever carries another before it, a group that is solved together as one, and else as they stood. */
export function carriersFirst(island: IslandImpl, members: Rec[], groups: ReadonlyMap<Rec, Rec[]> | null): Rec[] {
  const under = new Map<Rec, Rec[]>();
  for (const rec of members) {
    const on = carrierOf(island, rec.vessel);
    const list = on !== null ? [on] : decksNear(island, rec, false).map((d) => d.rec);
    if (list.length > 0) under.set(rec, list);
  }
  if (under.size === 0) return members;
  const out: Rec[] = [];
  const seen = new Set<Rec>();
  const visit = (rec: Rec): void => {
    if (seen.has(rec)) return;
    const unit = groups?.get(rec);
    if (unit === undefined) {
      seen.add(rec);
      const on = under.get(rec);
      if (on !== undefined) for (const c of on) visit(c);
      out.push(rec);
      return;
    }
    for (const m of unit) seen.add(m);
    for (const m of unit) for (const c of under.get(m) ?? []) visit(c);
    out.push(...unit);
  };
  for (const rec of members) visit(rec);
  return out;
}

// ------------------------------------------------------------------------------------------- what a craft meets

const stands = new WeakMap<Rec, { st: object; stand: Stand }>();

/** A member as others stand on it. */
function standOf(island: IslandImpl, rec: Rec): Stand {
  const st = structureOf(rec.vessel);
  const had = stands.get(rec);
  if (had !== undefined && had.st === st) return had.stand;
  const { crafts, parts } = rec.vessel;
  const { solid } = makersFor(island.deps.defs);
  const { frames } = island.carrying;
  const placed = parts.flatMap((p) => {
    const craft = crafts[p.craft]!.craftId;
    return placeSet(solid(p), craft, p.instanceId, p.def.form?.joints ?? [], p.pos, p.rot, (joint) => {
      const ref: FrameRef = { kind: 'part', craft, part: p.instanceId, joint };
      return (sub) => frames.at(ref, sub);
    });
  });
  const stand: Stand = { carrier: 0, at: (sub) => frames.of(rec, sub), placed, nominalMass: nominalMass(rec.vessel) };
  stands.set(rec, { st, stand });
  return stand;
}

/** The floors about one craft, and which of them its feet found nearest under them. */
class Floors extends StepSupport {
  nearest: { frame: FrameRef; gap: number; deck: boolean } | null = null;

  override cast(q: SupportQuery, out: SupportHit): boolean {
    const met = super.cast(q, out);
    if (met && (this.nearest === null || out.gap < this.nearest.gap)) this.nearest = { frame: out.frame, gap: out.gap, deck: out.carrier >= 0 };
    return met;
  }
}
const floors = new WeakMap<Rec, Floors>();

const pose = newRelPose();

/** What a craft may touch in the step that begins, of what was built and of the members that do not feel it. `as`: see `meet`. */
export function meetAll(island: IslandImpl, rec: Rec, env: IslandEnv, as = ''): Near | null {
  const n = meet(island, rec, env, as);
  const near = env.origin === undefined ? decksNear(island, rec, as !== '') : NONE;
  if (near.length === 0) return n;
  const v = rec.vessel;
  const own = collidersOf(v);
  const m = mat3.fromQuat(v.q);
  const decks: Deck[] = [];
  const list: Stand[] = [];
  for (const d of near) {
    const set = collidersOf(d.rec.vessel);
    const turning = v3.len(v3.sub(quat.rotate(v.q, v.w), quat.rotate(d.at.r, d.at.w)));
    const most = 2 * (v3.len(d.u) + turning * radiusOf(v)) * PHYSICS_DT + TOUCH;
    relPoseOf(m, mat3.fromQuat(d.at.r), d.at.o.x - v.r.x, d.at.o.y - v.r.y, d.at.o.z - v.r.z, pose);
    let gap = Infinity;
    walkPairs(own, set, pose, most + SIGHT, (h) => {
      gap = Math.min(gap, h.dist);
      return Math.min(gap, most + SIGHT);
    });
    if (gap > most + SIGHT) continue;
    list.push(standOf(island, d.rec));
    if (gap <= most) decks.push({ rec: d.rec, wall: { name: d.rec.vessel.id + as, kept: as === '', set, at: (sub) => island.carrying.frames.of(d.rec, sub), spares: onItsPad } });
  }
  if (as === '' && island.recordOps && island.mode === 'authoritative') for (const { rec: on } of decks) metOn(island, on, rec);
  if (list.length === 0) return n;
  let support = floors.get(rec);
  if (support === undefined) floors.set(rec, (support = new Floors({ at: () => null }, island.deps.rules.support.heavyRatio)));
  support.nearest = null;
  support.begin(island.ut, null, [...(n?.options.support === undefined ? [] : island.standing!.solids.map((s) => s.stand)), ...list]);
  return {
    walls: [...(n?.walls ?? []), ...decks.map((d) => d.wall)],
    shells: n?.shells ?? [],
    decks,
    options: { ...n?.options, pairContact: true, support, surfaces: surfacesOf(island) },
    run: null,
    id: v.id,
    parts: v.parts,
  };
}

function metOn(island: IslandImpl, on: Rec, rec: Rec): void {
  const { met } = island.carrying;
  const had = met.get(on);
  if (had === undefined) met.set(on, new Set([rec]));
  else had.add(rec);
}

/**
 * A page makes a craft meet the carrier where the page has that, and what it has of a carrier the server decides about is right from
 * one outcome to the next only within the tolerances, or not at all where an outcome was replaced by a later one on its way. So
 * whoever has met a carrier since it was last told is told with it.
 */
export function toldWith(island: IslandImpl, told: Iterable<Rec>): void {
  const { met } = island.carrying;
  if (met.size === 0) return;
  for (const [on, riders] of met) {
    for (const r of riders) if (r.removed || r.vessel.hold !== null) riders.delete(r);
    if (on.removed || riders.size === 0) met.delete(on);
  }
  const all = [...told];
  for (const on of all) {
    const riders = met.get(on);
    if (riders === undefined) continue;
    met.delete(on);
    for (const r of riders) {
      if (island.outcomes.has(r)) continue;
      island.outcomes.set(r, []);
      all.push(r);
    }
  }
}

/** What a craft's blows against members that do not feel it break, of either. The server's alone. */
export function blowsOnDecks(island: IslandImpl, rec: Rec, n: Near | null, res: StepResult, ut: number): Collided | null {
  if (n?.decks === undefined || n.run === null || island.mode !== 'authoritative') return null;
  const hits = n.decks.flatMap(({ rec: by, wall }) => {
    const hit = by.removed ? null : island.pass.take(n.id, wall.name);
    return hit === null || hit.impacts.length === 0 ? [] : [{ id: by.vessel.id, by: by.vessel, hit, member: true }];
  });
  return hits.length === 0 ? null : struckFixed(island, rec, hits, n.parts, res, ut);
}

// -------------------------------------------------------------------------------------------------- what is tied down

/** What a member was held on is not here any more, or has come apart in this tick. */
export const leftBehind = (island: IslandImpl, rec: Rec): boolean => {
  const { hold } = rec.vessel;
  return hold !== null && hold.frame.kind === 'part' && island.carrying.frames.at(hold.frame, END) === null;
};

/** Where what is held on something under way is at a sub-step: the end of the tick. */
export function carryAlong(island: IslandImpl, rec: Rec, sub = END): void {
  const v = rec.vessel;
  if (v.hold === null || v.hold.frame.kind !== 'part') return;
  const f = island.carrying.frames.at(v.hold.frame, sub);
  if (f !== null) ride(v, v.hold, f);
  // (It came apart under it: what has become of it is seen at the end of the step.)
  else if (sub === END) v.r = v3.addScaled(v.r, v.v, PHYSICS_DT);
}

/** Every rider put where its carrier is now, outside a step. */
export function carryAll(island: IslandImpl): void {
  if (!island.active.some((r) => r.vessel.hold !== null && !landed(r.vessel))) return;
  layTracks(island);
  for (const rec of island.active) carryAlong(island, rec, 0);
}

/** Where a rider lies in the axes of `carrier`, by the holds between the two; null: it does not. */
function placeOn(island: IslandImpl, v: Vessel, carrier: Rec): { p: Vec3; q: Quat } | null {
  let at = { p: v3.zero(), q: quat.identity() };
  let x = v;
  for (let k = 0; k < DEEPEST; k++) {
    const { hold } = x;
    if (hold === null || hold.frame.kind !== 'part') return null;
    const on = island.carrying.frames.moverOf(hold.frame);
    if (on === null) return null;
    const part = partPose(on.part, hold.frame.joint);
    for (const { p, q } of [hold, part]) at = { p: v3.add(p, quat.rotate(q, at.p)), q: quat.normalize(quat.mul(q, at.q)) };
    if (on.mover === carrier) return at;
    x = on.mover.vessel;
  }
  return null;
}

/** What a member's step is told of what is tied down on it and heavy enough for it to feel. */
export function burdenOf(island: IslandImpl, rec: Rec): Partial<StepOptions> {
  const burden = island.carrying.burdens.get(rec);
  return burden === undefined ? {} : { burden };
}

/** The same, and how it is followed for those who stand on it. */
export function asCarrier(island: IslandImpl, rec: Rec): Partial<StepOptions> {
  return rec.track !== null && rec.track.tick === island.tick ? { track: rec.track, ...burdenOf(island, rec) } : burdenOf(island, rec);
}

/** The step of a craft that no member is solved with, and what moves under it when it is near anything that does. */
export function lone(island: IslandImpl, rec: Rec, near: Near | null): { floor: ((k: number) => Floor | null) | null; options: Partial<StepOptions> | undefined } {
  const options = alone(island, rec, near);
  if (near?.decks === undefined) return { floor: null, options };
  const floor = floorsUnder(island, [rec], [near]);
  return { floor, options: { ...options, groupRest: true, restsOn: () => floor(0)?.state ?? null } };
}

// ------------------------------------------------------------------------------------------------------------ rest

/** What moves under a craft: the frame it is judged against, whose it is, and how the frame ends the tick. */
export interface Floor {
  frame: Extract<FrameRef, { kind: 'part' }>;
  rec: Rec;
  state: FrameState;
}

const refOf = (v: Vessel, part: number): Floor['frame'] => ({ kind: 'part', craft: v.crafts[v.parts[part]!.craft]!.craftId, part: v.parts[part]!.instanceId });

/** Nothing that acts on it alone bears it up: no water, no ground, no engine, no air. What touches it falls with it, and does not rest on it. */
function falls(island: IslandImpl, v: Vessel): boolean {
  if (v.hold !== null || v.contact.waterSubmersion > 0) return false;
  const st = structureOf(v);
  if (st.probes.some((p) => p.s.inContact) || st.feet.some((p) => p.s.inContact)) return false;
  const weight = (v.mp.mass * island.frames.base(island.bodyId).info.mu) / v3.lenSq(v.r);
  return !(v.thrust + v3.len(v.aero.force) > LEAST_PRESS * weight);
}

/**
 * What each of some craft that touch each other rests on at the end of the step under way; null: the body, what stands on it, or
 * nothing. Asked when their sub-steps are over. What stands on something at rest rests on what that rests on.
 */
export function floorsUnder(island: IslandImpl, group: readonly Rec[], nears: readonly (Near | null)[]): (k: number) => Floor | null {
  // (In free fall nothing rests on anything.)
  if (island.reference !== null) return () => null;
  const { frames } = island.carrying;
  const rested = group.map((r) => r.vessel.restTimer);
  const known: (Floor | null | undefined)[] = group.map(() => undefined);
  let loads: { from: number; to: number; load: number }[] | null = null;
  const floor = (rec: Rec, frame: Floor['frame']): Floor | null => {
    const state = landed(rec.vessel) ? null : frames.at(frame, END);
    return state === null ? null : { frame, rec, state };
  };
  /** Undefined: it touches neither the ground, nor what was built, nor a deck. */
  const direct = (k: number): Floor | null | undefined => {
    const v = group[k]!.vessel;
    const n = nears[k];
    const st = structureOf(v);
    if (st.probes.some((p) => p.s.inContact) || st.feet.some((p) => p.s.inContact && !p.floor)) return null;
    const load = (name: string): Map<number, number> => {
      const by = new Map<number, number>();
      for (const p of island.pass.bearing(v.id, name)?.points ?? []) if (p.ln > 0) by.set(p.pieceB, (by.get(p.pieceB) ?? 0) + p.ln);
      return by;
    };
    if (n?.shells.some((_, i) => load(n.walls[i]!.name).size > 0)) return null;
    let most = 0;
    let on: Floor | null | undefined;
    for (const { rec, wall } of n?.decks ?? []) {
      // (A deck has been stepped: it says itself whether it stands on another.)
      if (rec.vessel.surface === 'none' && falls(island, rec.vessel)) continue;
      for (const [piece, ln] of load(wall.name)) {
        if (!(ln > most)) continue;
        most = ln;
        on = floor(rec, refOf(rec.vessel, wall.set.pieces[piece]!.part));
      }
    }
    if (on !== undefined || !st.feet.some((p) => p.s.inContact)) return on;
    const under = floors.get(group[k]!)?.nearest;
    if (under === null || under === undefined || !under.deck || under.frame.kind !== 'part') return null;
    const mover = frames.moverOf(under.frame)?.mover;
    return mover === undefined ? null : floor(mover, under.frame);
  };
  const of = (k: number, way: readonly number[]): Floor | null => {
    const had = known[k];
    if (had !== undefined) return had;
    const { vessel: v } = group[k]!;
    if (v.hold !== null) return (known[k] = landed(v) ? null : v.hold.frame.kind === 'part' ? floor(carrierOf(island, v) ?? group[k]!, v.hold.frame) : null);
    const own = direct(k);
    if (own !== undefined) return (known[k] = own);
    loads ??= carried(island, group);
    let best = -1;
    let most = 0;
    for (const { from, to, load } of loads) {
      if (to !== k || !(load > most) || way.includes(from) || nominalMass(group[from]!.vessel) * 2 < nominalMass(v)) continue;
      best = from;
      most = load;
    }
    if (best < 0) return null;
    const p = group[best]!;
    const under = of(best, [...way, k]);
    const rests = p.vessel.hold !== null || rested[best]! > 0;
    // (Not remembered while the way there leads through others: they would have asked another way.)
    const mine = rests || (under === null && falls(island, p.vessel)) ? under : floor(p, refOf(p.vessel, 0));
    if (way.length === 0) known[k] = mine;
    return mine;
  };
  return (k) => of(k, []);
}

/** Of the loads between some craft in the tick under way those that bear another up. */
function carried(island: IslandImpl, group: readonly Rec[]): { from: number; to: number; load: number }[] {
  const at = new Map(group.map((r, k) => [r.vessel.id, k]));
  const out: { from: number; to: number; load: number }[] = [];
  for (const p of island.pass.solved(island.tick)) {
    const [a, b] = [at.get(p.a), at.get(p.b)];
    if (a === undefined || b === undefined || !(p.load > 0)) continue;
    const lift = v3.dot({ x: p.press[0], y: p.press[1], z: p.press[2] }, v3.normalize(group[a]!.vessel.r));
    if (lift !== 0) out.push(lift > 0 ? { from: a, to: b, load: lift } : { from: b, to: a, load: -lift });
  }
  return out;
}

/** What is felt at a point of a carrier (island axes), m/s^2: the pull of the body less how the carrier speeds up there. */
function felt(island: IslandImpl, carrier: Rec, x: Vec3): Vec3 {
  const c = carrier.vessel;
  const p = quat.rotateInv(c.q, v3.sub(x, c.r));
  const now = v3.add(c.v, quat.rotate(c.q, v3.cross(c.w, p)));
  const then = v3.add(carrier.prevV, quat.rotate(carrier.prevQ, v3.cross(carrier.prevW, p)));
  const r = v3.len(x);
  const g = v3.scale(x, -island.frames.base(island.bodyId).info.mu / (r * r * r));
  return v3.sub(g, v3.scale(v3.sub(now, then), 1 / PHYSICS_DT));
}

/** How hard a pull presses against a support that points along `n`, and the sideways share of it. */
function pressed(f: Vec3, n: Vec3): { press: number; share: number } {
  const press = -v3.dot(f, n);
  return { press, share: press > 0 ? v3.len(v3.addScaled(f, n, press)) / press : Infinity };
}

/** The points a craft stands on, in its own axes, and the way they push together, island axes. `fast`: it stands on the ground, or on what was built there. */
function footprint(island: IslandImpl, rec: Rec, near: Near | null, others: readonly string[]): { points: Vec3[]; n: Vec3; fast: boolean } {
  const v = rec.vessel;
  const up = v3.normalize(v.r);
  const points: Vec3[] = [];
  let n = v3.zero();
  let fast = false;
  const shells = new Set(near?.shells.map((_, i) => near.walls[i]!.name));
  for (const id of [...(near?.walls ?? []).map((w) => w.name), ...others]) {
    const met = island.pass.bearing(v.id, id);
    if (met === null) continue;
    if (shells.has(id) && met.points.some((p) => p.ln > 0)) fast = true;
    const first = met.a === v.id;
    const q = first ? v.q : island.byVesselId.get(met.a)!.vessel.q;
    for (const p of met.points) {
      // (The normal goes from the first of the two to the second, in the axes of the first.)
      const push = v3.scale(quat.rotate(q, { x: p.nx, y: p.ny, z: p.nz }), first ? -p.ln : p.ln);
      if (!(v3.dot(push, up) > 0)) continue;
      points.push(first ? { x: p.pax, y: p.pay, z: p.paz } : { x: p.pbx, y: p.pby, z: p.pbz });
      n = v3.add(n, push);
    }
  }
  const st = structureOf(v);
  if (st.probes.some((p) => p.s.inContact) || (st.feet.some((p) => p.s.inContact) && floors.get(rec)?.nearest?.deck !== true)) fast = true;
  for (const p of [...st.feet, ...st.probes]) {
    if (!p.s.inContact) continue;
    points.push({ x: p.x, y: p.y, z: p.z });
    // (Of a foot only that it stands is known, not how much of the weight is on it.)
    n = v3.addScaled(n, up, v.mp.mass * PHYSICS_DT);
  }
  return { points, n: v3.lenSq(n) > 0 ? v3.normalize(n) : up, fast };
}

/** How far a craft can be tipped over the edge of what it stands on, as a share of its weight: the edge nearest under its middle over the height of the middle. */
function leanOf(points: readonly Vec3[], com: Vec3, n: Vec3): number {
  const e1 = v3.normalize(v3.reject(Math.abs(n.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }, n));
  const e2 = v3.cross(n, e1);
  const flat = points.map((p) => {
    const d = v3.sub(p, com);
    return [v3.dot(d, e1), v3.dot(d, e2)] as const;
  });
  const height = -points.reduce((sum, p) => sum + v3.dot(v3.sub(p, com), n), 0) / Math.max(1, points.length);
  if (!(height > 0)) return points.length > 0 ? Infinity : 0;
  let edge = Infinity;
  // An edge has every point on one side.
  for (let i = 0; i < flat.length; i++) {
    for (let j = i + 1; j < flat.length; j++) {
      const [a, b] = [flat[i]!, flat[j]!];
      const [x, y] = [b[0] - a[0], b[1] - a[1]];
      const l = Math.hypot(x, y);
      if (l < 1e-3) continue;
      const side = (p: readonly [number, number]): number => ((p[0] - a[0]) * y - (p[1] - a[1]) * x) / l;
      const far = flat.map(side);
      const [least, most] = [Math.min(...far), Math.max(...far)];
      if (least < -1e-3 && most > 1e-3) continue;
      const middle = side([0, 0]);
      edge = Math.min(edge, most > 1e-3 ? middle : least < -1e-3 ? -middle : 0);
    }
  }
  return edge === Infinity ? 0 : Math.max(0, edge) / height;
}

/**
 * A craft at rest is tied down where it lies: on the body, or on what moves under it. False: it would not lie there, for it hardly
 * presses on it. `near`: what it met; `others`: the members it was solved with.
 */
export function tieDown(island: IslandImpl, rec: Rec, on: Floor | null, near: Near | null, others: readonly string[], env: IslandEnv): boolean {
  const v = rec.vessel;
  const { points, n, fast } = footprint(island, rec, near, others);
  const f = on === null ? v3.scale(v3.normalize(v.r), -island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r)) : felt(island, on.rec, v.r);
  const { press, share } = pressed(f, n);
  if (on !== null && !(press > LEAST_PRESS * (island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r)))) return false;
  const bears = Math.min(island.deps.rules.contact.friction, leanOf(points, v.mp.com, quat.rotateInv(v.q, n)));
  const limit = Math.max(Math.min(bears, Math.max(SURE_GRIP * bears, MORE_PULL * share)), SAME_PULL * share);
  if (on === null) {
    fallAsleep(v, env, PHYSICS_DT);
    // (What stands on the ground itself does not go with a craft that it touches as well.)
    if (!fast) v.hold = { ...v.hold!, grip: { n: turnedBack(v, v.hold!, n), limit } };
    return true;
  }
  v.hold = tied(on.frame, on.state, v, n, limit);
  v.surface = 'landed';
  return true;
}

/** A direction in island axes, in those of what a vessel is held on. */
const turnedBack = (v: Vessel, h: Hold, n: Vec3): Vec3 => quat.rotate(h.q, quat.rotateInv(v.q, n));
const turnedOut = (v: Vessel, h: Hold, n: Vec3): Vec3 => quat.rotate(v.q, quat.rotateInv(h.q, n));

const tied = (frame: FrameRef, f: Pick<FrameState, 'o' | 'r'>, v: Vessel, n: Vec3, limit: number): Hold =>
  holdOn('asleep', frame, quat.rotateInv(f.r, v3.sub(v.r, f.o)), quat.normalize(quat.mul(quat.conj(f.r), v.q)), { n: quat.rotateInv(f.r, n), limit });

/** Who slept on something at rest goes on sleeping on it as it gets under way, if it is not felt there; null: it wakes with it. */
export function staysOn(island: IslandImpl, carrier: Rec, rec: Rec): Hold | null {
  const { vessel: c } = carrier;
  const { vessel: v } = rec;
  const { hold } = v;
  if (hold?.kind !== 'asleep' || hold.grip === null || !landed(v) || c.hold !== null || carrier.removed || c.destroyed || c.parts.length === 0) return null;
  if (!(nominalMass(v) * island.deps.rules.support.heavyRatio < nominalMass(c))) return null;
  const { pos, rot } = c.parts[0]!;
  return tied(refOf(c, 0), { o: v3.add(c.r, quat.rotate(c.q, pos)), r: quat.normalize(quat.mul(c.q, rot)) }, v, turnedOut(v, hold, hold.grip.n), hold.grip.limit);
}

/**
 * What becomes of a rider at the end of a step: 'loose' when what carried it is gone, tips, or speeds up faster than it can be held; a
 * hold on the body when its carrier has come to rest there; null: it rides on. `look`: its grip is looked at.
 */
export function rideOn(island: IslandImpl, rec: Rec, look: boolean): Hold | 'loose' | null {
  const v = rec.vessel;
  const { hold } = v;
  if (hold === null || hold.frame.kind !== 'part') return null;
  const { frames } = island.carrying;
  const mover = frames.moverOf(hold.frame)?.mover;
  if (mover === undefined) return frames.at(hold.frame, END) === null ? 'loose' : null;
  const under = mover.vessel.hold === null ? null : landed(mover.vessel) ? mover : bottomOf(island, mover.vessel);
  const still = under === null ? null : standsAt(under.vessel);
  if (still !== null) {
    const at = placeOn(island, v, under!);
    if (at === null) return null;
    const q = quat.normalize(quat.mul(still.q, at.q));
    return { ...hold, frame: still.frame, p: v3.add(still.p, quat.rotate(still.q, at.p)), q, grip: hold.grip && { ...hold.grip, n: quat.rotate(q, quat.rotateInv(hold.q, hold.grip.n)) } };
  }
  if (!look || hold.kind !== 'asleep' || hold.grip === null) return null;
  if (mover.mode === 'rails' || island.reference !== null) return 'loose';
  const { press, share } = pressed(felt(island, mover, v.r), turnedOut(v, hold, hold.grip.n));
  return !(press > LEAST_PRESS * (island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r))) || share > hold.grip.limit ? 'loose' : null;
}
