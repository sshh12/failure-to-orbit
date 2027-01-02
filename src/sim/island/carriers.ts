/**
 * WHAT MOVES UNDER OTHERS: ships, ramps, lifts, beds. A carrier is stepped before what stands on it, so a rider meets the deck
 * where the deck is in this very tick.
 *
 * WHO IS LIGHT ENOUGH IS NOT FELT. A craft under a thousandth of the mass of what it stands on (`SupportRules.heavyRatio`, tanks full on
 * both sides, so no burn changes it) takes the whole push of a contact and gives none back. Then nothing about the contact is the
 * server's to decide but what breaks, and the page of a pilot who drives into a ship's island has them stopped at once. The same holds of
 * whatever is held on the body and does not wake. Craft nearer to each other in mass are solved together, which is the server's alone
 * (./pairs.ts).
 *
 * LEGS AND WHEELS STAND ON ANY DECK that is not too light for them, on the server and on the page, whatever the hulls do. Up to half the
 * mass of the carrier, what they lay down in a tick is felt by it in its next (it may have been stepped already); nearer to it in mass that
 * would be late enough to throw both about, so there the two are stepped together and it is felt at once.
 *
 * REST IS REST AGAINST WHAT IS UNDER A CRAFT. Who sleeps on something under way is held on it (`Hold`), costs one product of two poses
 * and nothing on the wire, and lies there until the deck tips, falls away or speeds up by more than its grip can bear.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { CatapultModuleDef } from '@/core/contracts/machines';
import type { PartKey } from '@/core/contracts/ids';
import type { DeviceHit, Hold, SupportHit, SupportQuery } from '@/core/contracts/support';
import { mat3 } from '@/core/math/mat';
import { clamp } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import type { PairMemory } from '../contact/memory';
import type { Wall } from '../contact/pass';
import type { StepOptions, SubstepRun } from '../dynamics/integrator';
import { Carriers, onto } from '../frames/carriers';
import { CONTACT_SUBSTEPS, Track } from '../frames/track';
import { moduleFeet } from '../modules';
import { driveFor, driveState } from '../modules/drive';
import { pulled } from '../modules/wire';
import { frameOf } from '../settlement/fixture';
import { makersFor } from '../settlement/makers';
import { findDevices, NOBODY, placeDevices, type Taken, takenBy } from '../support/devices';
import { atRest, type Burden, fallAsleep, holdOn, type Laid, landed, ride, standsAt, stock } from '../support/hold';
import { moored } from '../support/moored';
import { placeSet, type Stand, StepSupport } from '../support/world';
import { type PartRuntime, structureOf, type StepResult, type Vessel } from '../vessel';
import { partDir, partPoint } from '../vessel/geometry';
import { findPart, findPartByKey } from '../vessel/ids';
import { partDryMass } from '../vessel/massProps';
import type { Probe, Structure } from '../vessel/structure';
import { type ColliderSet, colliderSet, collidersOf, newRelPose, relPoseOf, walkPairs } from '../vessel/collide/colliders';
import { eachTouch } from '../vessel/collide/vessels';
import { struckFixed, type Collided } from './breakage';
import type { IslandEnv } from './environment';
import { isDebris } from './far';
import { alone, groundAt, groundOn, type Near, meet, onItsPad, surfacesOf } from './fixtures';
import type { IslandImpl } from './island';
import { driveJoint, goesByDrives, jointStirs, partMotion, placedBy } from './joints';
import type { Rec } from './members';
import { exempt, orderedPair } from './pairs';
import { movesOver } from './rest';
import { envAt } from './reference';
import { type Grounds, SUPPORT_GAP, SUPPORT_LEAN } from './supports';

/** What is this near is looked at as if it touched, m. */
const TOUCH = 0.1;
/** Within this of what it covers in the step a craft has the deck under its feet asked for, m. */
const SIGHT = 1;
/** More than the rounding of a distance, m. */
const SURELY = 1e-3;
/** So far beneath a craft a deck is the floor it comes down to, m. */
const BENEATH = 50;
/** Of a craft's whole ball over a deck: nearer than this its lowest point says how high it is, m. */
const CLOSE = 1;
/** What has wheels or a hook stands by so much more with its solids off the deck, m. */
const UNDERCARRIAGE = 2;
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

/** Up to this share of the mass of its carrier a craft is felt by it a tick late; beyond, at once. */
const FELT_LATE = 0.5;
/** Legs and wheels stand on what has at least this share of their craft's mass. */
const LEAST_CARRIER = 0.5;
/** Over and under a foot a floor is looked for, m: a leg gives way by less. */
export const UNDERFOOT = 1;
/** As a lander's pad: over a seam of the floor one still stands on it. */
export const SOLE = 0.3;
export const newHit = (): SupportHit => ({ frame: { kind: 'orbit', body: '' }, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: -1, wet: false, carrier: -1 });

export interface Deck {
  rec: Rec;
  wall: Wall;
}

/** How a member bears another: it feels nothing of it ('wall': its solids stop the other, its floors carry it), or its floors alone do, felt in its next tick or in the same instant. */
type Way = 'wall' | 'next' | 'now';

interface Under {
  rec: Rec;
  at: FrameState;
  u: Vec3;
  way: Way;
}

/** The body as the tick under way began. How it was turned is worked out when something is asked for that stands on it: a craft in flight by itself asks for nothing. */
class Beginning {
  private turned: Quat | null = null;

  constructor(
    private readonly island: IslandImpl,
    private readonly bodyId: string,
    readonly tick: number,
    private readonly ut: number,
  ) {}

  get q(): Quat {
    return (this.turned ??= this.island.frames.orientAt(this.bodyId, this.ut));
  }

  get spin(): Vec3 {
    return this.island.frames.base(this.bodyId).info.spin;
  }
}

/** What an island knows of its carriers in the tick under way. Not state. */
export interface Carrying {
  now: { readonly tick: number; readonly q: Quat; readonly spin: Vec3 };
  bodyId: string;
  movers: readonly Rec[];
  frames: Carriers<Rec>;
  /** The greatest mass with full tanks among the members; Infinity: one of them is held for good. */
  most: number;
  /** What each member bears that is tied down on it and that it feels. */
  burdens: Map<Rec, Burden[]>;
  /** What was laid on each member in the tick before by those who stand on it. */
  laid: Map<Rec, Laid>;
  /** What is laid down in the sub-step under way and felt in it. */
  pushes: { on: Rec; at: Vec3; f: Vec3 }[];
  /** The pairs that are solved together: neither is a deck to the other. */
  both: Set<string>;
  /** Who has met each carrier since a page was last told of that: see `toldWith`. */
  met: Map<Rec, Set<Rec>>;
  /** The wires, catapults and lines somebody has hold of as the tick begins. */
  taken: Taken;
  /** The states of those that belong to members, which show it. */
  pulled: object[];
}

export function newCarrying(island: IslandImpl): Carrying {
  const host = {
    now: { tick: NaN, q: quat.identity(), spin: v3.zero() },
    bodyId: '',
    get movers(): readonly Rec[] {
      return island.recs;
    },
    place: (p: PartRuntime, joint: string | undefined, sub: number) => partMotion(p, joint, host.now.tick + sub / END, 1 / END),
    placedBy,
    built: (ref: Extract<FrameRef, { kind: 'part' }>, sub: number) => built(island, ref, sub),
  };
  return Object.assign(host, { frames: new Carriers<Rec>(host), most: 0, burdens: new Map<Rec, Burden[]>(), laid: new Map<Rec, Laid>(), pushes: [], both: new Set<string>(), met: new Map<Rec, Set<Rec>>(), taken: NOBODY, pulled: [] });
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
function carries(v: Vessel): boolean {
  if (v.crafts.length !== 1 || v.crafts[0]!.parent === null) return true;
  // (Asked of everybody for everybody: by its build most wreckage is known for what it is without a look at its parts.)
  const isBare = (v.struct as Structure | null)?.bare === true && v.links.length === 0;
  return !isBare && !isDebris(v);
}

/** It is held on the body, and no blow wakes it. (What sleeps or lies moored wakes, and is felt with the craft that woke it.) */
export function firm(v: Vessel): boolean {
  const at = standsAt(v);
  return at !== null && !atRest(at);
}

const outweighs = (island: IslandImpl, under: Vessel, rider: Vessel): boolean => nominalMass(rider) * island.deps.rules.support.heavyRatio < nominalMass(under);

/** `under` feels nothing of a craft that is free. */
const feelsNothing = (island: IslandImpl, rider: Vessel, under: Vessel): boolean => rider.hold === null && (firm(under) || (outweighs(island, under, rider) && carries(under)));

/** Of two members the one that does not feel the other; null: they are solved together, or have nothing to do with each other. */
export function unfeeling(island: IslandImpl, a: Rec, b: Rec): Rec | null {
  if (island.reference !== null || island.hook !== island.pass) return null;
  if (feelsNothing(island, a.vessel, b.vessel)) return b;
  return feelsNothing(island, b.vessel, a.vessel) ? a : null;
}

/** It has legs or wheels: something of it asks for a floor. */
function onLegs(v: Vessel): boolean {
  const st = structureOf(v);
  return st.feet.length > 0 || st.runs.contact.length > 0;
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
  const { both } = island.carrying;
  if (both.size > 0) both.clear();
  for (const [a, b] of pairs) both.add(keyOf(a, b));
}

/** Before anybody is stepped: where the frames that no member's step decides are through this tick, and where each member begins it. */
export function layTracks(island: IslandImpl): void {
  const c = island.carrying;
  c.now = new Beginning(island, island.bodyId, island.tick, island.ut);
  c.bodyId = island.reference === null ? island.bodyId : '';
  c.most = 0;
  // (To empty what is empty is no small thing at every tick of every island.)
  if (c.burdens.size > 0) c.burdens.clear();
  if (c.laid.size > 0) c.laid.clear();
  if (c.pushes.length > 0) c.pushes.length = 0;
  // (Alone it carries nobody.)
  if (island.active.length < 2) return;
  for (const rec of island.active) {
    beginTrack(island, rec);
    c.most = Math.max(c.most, firm(rec.vessel) ? Infinity : nominalMass(rec.vessel));
    // (What is tied down weighs as one with its carrier: `burdens`.)
    if (rec.vessel.hold === null && rec.tier === 'full') for (const { on, f, m } of rec.laid) {
      const under = island.byVesselId.get(on);
      if (under === undefined || under.vessel.hold !== null) continue;
      const had = c.laid.get(under);
      c.laid.set(under, had === undefined ? { f, m } : { f: v3.add(had.f, f), m: v3.add(had.m, m) });
    }
  }
  for (const { vessel: v } of island.active) {
    if (v.hold === null || landed(v)) continue;
    const under = bottomOf(island, v);
    if (under === null || under.vessel.hold !== null || nominalMass(v) * island.deps.rules.support.heavyRatio < nominalMass(under.vessel)) continue;
    const at = placeOn(island, v, under, island.tick);
    if (at === null) continue;
    const list = c.burdens.get(under);
    if (list === undefined) c.burdens.set(under, [{ mp: v.mp, ...at }]);
    else list.push({ mp: v.mp, ...at });
  }
}

/** As the step begins: what is held, and who of two that took one thing in the last tick has it. */
export function settleHolds(island: IslandImpl): void {
  const { carrying } = island;
  if (carrying.pulled.length > 0) {
    for (const state of carrying.pulled) pulled.delete(state);
    carrying.pulled.length = 0;
  }
  carrying.taken = takenBy(island.active, true);
  if (carrying.taken.size === 0) return;
  for (const { part, module, by, state } of carrying.taken.values()) {
    for (const { vessel: on } of island.active) {
      const p = on.parts[findPartByKey(on, part)];
      const own = p?.modules[module];
      if (own === undefined) continue;
      const def = p!.def.modules[module]!;
      // (Whoever it was up for has been shot off in the last tick. From then on it is anybody's again.)
      if (state.type === 'launchBar' && def.type === 'catapult' && state.phase === 'off' && state.resetUntil === island.tick - 1 + def.reset * TICKS_PER_SECOND) moveShield(island, { key: { craft: on.crafts[p!.craft]!.craftId, part: p!.instanceId }, def }, false);
      pulled.set(own, { state, speed: v3.dist(by.v, v3.add(on.v, quat.rotate(on.q, v3.cross(on.w, quat.rotateInv(on.q, v3.sub(by.r, on.r)))))) });
      carrying.pulled.push(own);
      break;
    }
  }
}

/** The shield behind a catapult stands up, or lies down. */
export function moveShield(island: IslandImpl, { key, def }: Pick<DeviceHit, 'key' | 'def'>, up: boolean): void {
  const { shield } = def as CatapultModuleDef;
  if (shield === undefined) return;
  for (const rec of island.active) {
    // (What is followed of a page's copy moves with it: the page does this too.)
    for (const v of [rec.vessel, island.shadows.get(rec)?.rec.vessel]) {
      const p = v?.parts[findPart(v, key)];
      const d = p === undefined ? null : driveFor(p, shield);
      if (d?.hung.range !== undefined) driveJoint(v!, p!, d, driveState(p!, d), d.hung.range[up ? 1 : 0], island.tick);
    }
  }
}

/** The devices of the members near a point between two steps, for whoever wants to take one. */
export function devicesNear(island: IslandImpl, type: string, at: Vec3, reach: number): DeviceHit[] {
  const out: DeviceHit[] = [];
  const taken = takenBy(island.active, false);
  let n = 0;
  for (const rec of island.active) {
    const { r: o, q: r, v, w } = rec.vessel;
    if (rec.vessel.parts.length > 0) n = findDevices(standOf(island, rec).devices!, { o, r, v, w }, rec.slot, taken, type, at, reach, out, n);
  }
  return out;
}

/** So far over or under the way something is on another deck, m. */
const ANOTHER_DECK = 4;
/** What is left between two craft that pass, and between a craft and somebody on foot, m. */
const PASSES = { craft: 0.3, person: 1 } as const;

/**
 * What the craft `own` would run into on its way from `a` to `b` along the deck of `on`, `half` of its breadth to either side: somebody on
 * foot, or another craft that stands there. Between two steps.
 */
export function inTheWay(island: IslandImpl, own: Vessel, on: PartKey, a: Vec3, b: Vec3, up: Vec3, half: number): 'somebody' | 'something' | null {
  const along = v3.normalize(v3.reject(v3.sub(b, a), up));
  const side = v3.cross(along, up);
  const length = v3.dot(v3.sub(b, a), along);
  /** In the plane of the deck: along the way and to its side; null = on another deck. */
  const flat = (p: Vec3): [number, number] | null => {
    const d = v3.sub(p, a);
    return Math.abs(v3.dot(d, up)) > ANOTHER_DECK ? null : [v3.dot(d, along), v3.dot(d, side)];
  };
  for (const { person } of island.persons) {
    const { mode, frame, p } = person;
    const by = mode === 'station' || frame.kind !== 'part' ? null : island.carrying.frames.moverOf(frame);
    if (by === null || frame.kind !== 'part') continue;
    const at = partMotion(by.part, frame.joint, island.tick, 1);
    const { r, q } = by.mover.vessel;
    const x = flat(v3.add(r, quat.rotate(q, v3.add(at.p, quat.rotate(at.q, p)))));
    if (x !== null && Math.hypot(x[0] - clamp(x[0], 0, length), x[1]) <= half + PASSES.person) return 'somebody';
  }
  for (const { vessel: v } of island.recs) {
    if (v === own || findPart(v, on) >= 0) continue;
    for (const p of v.parts) {
      const { radius, yMin, yMax } = p.def.bounds;
      const middle = flat(v3.add(v.r, quat.rotate(v.q, partPoint(p, [0, (yMin + yMax) / 2, 0]))));
      if (middle === null) continue;
      // (Its outline from above is no more than this to either side of the way and along it, however it is turned.)
      const nose = quat.rotate(v.q, partDir(p, [0, 1, 0]));
      const [l, s] = [Math.abs(v3.dot(nose, along)), Math.abs(v3.dot(nose, side))];
      const long = (yMax - yMin) / 2;
      const beside = Math.abs(middle[1]) - (radius * l + long * s);
      const beyond = Math.abs(middle[0] - clamp(middle[0], 0, length)) - (long * l + radius * s);
      if (beyond <= 0 && beside <= half + PASSES.craft) return 'something';
    }
  }
  return null;
}

/** A member that goes its own way in the tick under way is followed through it. */
export function beginTrack(island: IslandImpl, rec: Rec): void {
  if ((rec.vessel.hold === null || moored(rec.vessel)) && island.carrying.now.tick === island.tick) (rec.track ??= new Track()).begin(island.tick, rec.vessel);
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

/** How `other` bears a craft in this tick; null: not at all, or as the pair pass finds. `twin`: as a page has it, which solves no two together. */
function wayOf(island: IslandImpl, rec: Rec, other: Rec, onFeet: boolean, twin: boolean): Way | null {
  const { both } = island.carrying;
  const together = !twin && both.size > 0 && both.has(keyOf(rec, other));
  if (!together && feelsNothing(island, rec.vessel, other.vessel)) return 'wall';
  if (!onFeet || !carries(other.vessel)) return null;
  const [m, on] = [nominalMass(rec.vessel), nominalMass(other.vessel)];
  if (m <= FELT_LATE * on) return 'next';
  return together && on >= LEAST_CARRIER * m ? 'now' : null;
}

/** The members a craft may stand on in this tick, each with where it starts, by the balls about them. */
function decksNear(island: IslandImpl, rec: Rec, twin: boolean): Under[] {
  const { most } = island.carrying;
  const v = rec.vessel;
  const { heavyRatio } = island.deps.rules.support;
  if (v.hold !== null || v.parts.length === 0 || island.reference !== null || island.hook !== island.pass || !(most > 0)) return NONE;
  const onFeet = onLegs(v);
  const heavy = nominalMass(v) * heavyRatio;
  if (!onFeet && !(heavy < most)) return NONE;
  const own = radiusOf(v);
  let out: Under[] | null = null;
  for (const other of island.active) {
    const o = other.vessel;
    if (other === rec || other.tier !== 'full' || other.removed || o.id === v.id || o.parts.length === 0) continue;
    // (After a collision everybody asks a hundred others, twice a tick: nearly all are turned away here, or by how far off they are.)
    if (!firm(o) && !(carries(o) && (onFeet || heavy < nominalMass(o)))) continue;
    const at = startOf(island, other);
    if (at === null) continue;
    const d = v3.sub(v.r, at.o);
    const far = Math.sqrt(v3.lenSq(d));
    const balls = own + radiusOf(o);
    // (A point that turns with it goes no faster than this.)
    if (far > balls + 2 * (Math.sqrt(v3.lenSq(v3.sub(v.v, at.v))) + Math.sqrt(v3.lenSq(at.w)) * far) * PHYSICS_DT + SIGHT + SURELY) continue;
    const u = v3.sub(v.v, v3.add(at.v, v3.cross(quat.rotate(at.r, at.w), d)));
    if (v3.len(d) > balls + 2 * v3.len(u) * PHYSICS_DT + SIGHT) continue;
    const { a, b } = orderedPair(v.id, o.id);
    if (exempt(island, a, b) || island.captures.some((c) => c.a === a && c.b === b)) continue;
    const way = wayOf(island, rec, other, onFeet, twin);
    if (way !== null) (out ??= []).push({ rec: other, at, u, way });
  }
  return out ?? NONE;
}
const NONE: Under[] = [];

/** The members in the order they are stepped: whoever carries another before it, a group that is solved together as one, and else as they stood. */
export function carriersFirst(island: IslandImpl, members: Rec[], groups: ReadonlyMap<Rec, Rec[]> | null): Rec[] {
  if (members.length < 2) return members;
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

const stands = new WeakMap<Rec, { st: object; moved: number; stand: Stand }>();

/** A member as others stand on it. */
function standOf(island: IslandImpl, rec: Rec): Stand {
  const st = structureOf(rec.vessel);
  const had = stands.get(rec);
  if (had !== undefined && had.st === st && had.moved === st.moved) {
    had.stand.carrier = rec.slot;
    return had.stand;
  }
  const { crafts, parts } = rec.vessel;
  const { solid } = makersFor(island.deps.defs);
  const { frames } = island.carrying;
  const placed = parts.flatMap((p) => {
    const craft = crafts[p.craft]!.craftId;
    return placeSet(solid(p), craft, p.instanceId, p.def.form?.joints ?? [], p.pos, p.rot, (joint) => {
      const ref: FrameRef = { kind: 'part', craft, part: p.instanceId, joint };
      return (sub) => frames.at(ref, sub);
    }).map((x) => (x.at !== undefined && x.frame.kind === 'part' && goesByDrives(p, x.frame.joint!) ? { ...x, slow: true } : x));
  });
  const devices = parts.flatMap((p) => placeDevices(p.def, crafts[p.craft]!.craftId, p.instanceId, p.pos, p.rot));
  const stand: Stand = { carrier: rec.slot, at: (sub) => frames.of(rec, sub), placed, devices, nominalMass: nominalMass(rec.vessel) };
  stands.set(rec, { st, moved: st.moved, stand });
  return stand;
}

/** The floors about one craft, which of them its feet found nearest under them, and what they laid on those that feel it. */
class Floors extends StepSupport {
  nearest: { frame: FrameRef; gap: number; deck: boolean } | null = null;
  /** Who feels it, by their slots, and how. */
  readonly felt = new Map<number, { rec: Rec; way: Way; sum: Laid | null }>();
  tick = NaN;
  private sub = 0;

  constructor(
    private readonly island: IslandImpl,
    /** What a twin lays down nobody feels: its member does it. */
    private readonly twin: boolean,
  ) {
    super(island.carrying.frames, island.deps.rules.support.heavyRatio);
  }

  tread(near: readonly Under[]): void {
    this.nearest = null;
    this.tick = this.island.tick;
    this.felt.clear();
    for (const { rec, way } of near) if (way !== 'wall') this.felt.set(rec.slot, { rec, way, sum: null });
  }

  override react(carrier: number, at: Vec3, force: Vec3): void {
    const on = this.twin ? undefined : this.felt.get(carrier);
    if (on === undefined) return;
    if (on.way === 'now') {
      this.island.carrying.pushes.push({ on: on.rec, at: v3.clone(at), f: v3.clone(force) });
      return;
    }
    const s = this.island.carrying.frames.of(on.rec, this.sub);
    if (s === null) return;
    const f = quat.rotateInv(s.r, force);
    const m = v3.cross(quat.rotateInv(s.r, v3.sub(at, s.o)), f);
    on.sum = on.sum === null ? { f, m } : { f: v3.add(on.sum.f, f), m: v3.add(on.sum.m, m) };
  }

  /** What was laid down in the tick, over all of it. */
  laid(): Rec['laid'] {
    let out: (Laid & { on: string })[] | null = null;
    for (const { rec, sum } of this.felt.values()) if (sum !== null) (out ??= []).push({ on: rec.vessel.id, f: v3.scale(sum.f, 1 / CONTACT_SUBSTEPS), m: v3.scale(sum.m, 1 / CONTACT_SUBSTEPS) });
    return out ?? NOTHING_LAID;
  }

  override cast(q: SupportQuery, out: SupportHit): boolean {
    this.sub = q.sub;
    const met = super.cast(q, out);
    if (met && out.frame.kind === 'part' && (this.nearest === null || out.gap < this.nearest.gap)) this.nearest = { frame: out.frame, gap: out.gap, deck: out.carrier >= 0 };
    return met;
  }
}
const floors = new WeakMap<Rec, Floors>();
const NOTHING_LAID: Rec['laid'] = [];

/** The floors a craft was given in the tick under way. */
const floorsOf = (island: IslandImpl, rec: Rec): Floors | null => {
  const f = floors.get(rec);
  return f !== undefined && f.tick === island.tick ? f : null;
};

/** A leg of `rec` that has found its floor may be standing on `other`, which is solved with it: its pad carries it there, not its rod. */
export const standsOn = (island: IslandImpl, rec: Rec, other: Rec): boolean => floorsOf(island, rec)?.felt.get(other.slot)?.rec === other;

/** What was laid on each member of a group in the sub-step in hand and is felt in it: added to its forces. */
export function feelNow(island: IslandImpl, group: readonly Rec[], runs: readonly (SubstepRun | null)[]): void {
  const { pushes } = island.carrying;
  for (const { on, at, f } of pushes) {
    const run = runs[group.indexOf(on)];
    if (!run) continue;
    const { rx, ry, rz, m } = run.body;
    const t = v3.cross({ x: at.x - rx, y: at.y - ry, z: at.z - rz }, f);
    run.Fx += f.x;
    run.Fy += f.y;
    run.Fz += f.z;
    run.Tx += m[0]! * t.x + m[3]! * t.y + m[6]! * t.z;
    run.Ty += m[1]! * t.x + m[4]! * t.y + m[7]! * t.z;
    run.Tz += m[2]! * t.x + m[5]! * t.y + m[8]! * t.z;
  }
  pushes.length = 0;
}

/**
 * A member's own step is over: what it laid on others, and what bears it. (Who falls asleep keeps what it laid down last: when it is
 * woken that is its weight until its legs say it again.)
 */
export function stood(island: IslandImpl, rec: Rec, on: Floor | null): void {
  rec.laid = floorsOf(island, rec)?.laid() ?? NOTHING_LAID;
  rec.on = on?.rec ?? null;
}

/** The member under way that a member goes with: what it is tied down on, stands or lies on, through all that is between; null: none. */
export function goesWith(island: IslandImpl, rec: Rec): Rec | null {
  const next = (r: Rec): Rec | null => (r.vessel.hold !== null ? carrierOf(island, r.vessel) : r.on);
  let on = next(rec);
  for (let k = 0; on !== null && k < DEEPEST; k++) {
    if (on.removed || stock(on.vessel)) return null;
    const under = next(on);
    if (under === null) return on;
    on = under;
  }
  return on;
}

const soundings = new WeakMap<IslandImpl, StepSupport>();
const sounded: SupportHit = { frame: { kind: 'body', body: '' }, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: 0, wet: false, carrier: -1 };

/** The decks beneath a craft. A deck is what itself is borne by the ground or the sea, so nobody in orbit is over one. */
function decksBeneath(island: IslandImpl, rec: Rec): Stand[] {
  const v = rec.vessel;
  if (v.hold !== null || v.parts.length === 0 || island.reference !== null || island.active.length < 2) return [];
  // (Who swims is at no height already, and a ship has all her cargo about her.)
  if (v.contact.waterSubmersion > 0) return [];
  const radius = radiusOf(v);
  const up = v3.normalize(v.r);
  const under: Stand[] = [];
  for (const other of island.active) {
    const o = other.vessel;
    if (other === rec || other.tier !== 'full' || other.removed || o.surface === 'none' || o.parts.length === 0) continue;
    const d = v3.sub(v.r, o.r);
    const high = v3.dot(d, up);
    const reach = radius + radiusOf(o);
    if (Math.abs(high - BENEATH / 2) > reach + BENEATH / 2 || v3.lenSq(d) - high * high > reach * reach) continue;
    const { a, b } = orderedPair(v.id, o.id);
    if (!carries(o) || exempt(island, a, b) || island.captures.some((c) => c.a === a && c.b === b) || tiedTo(island, o, rec)) continue;
    under.push(standOf(island, other));
  }
  return under;
}

/**
 * How far a craft is over the decks beneath it, m; Infinity: over none. As over the ground: its ball while it is high, the lowest of
 * its points when it is near. Only for its own step: between two steps its feet are not yet where they are.
 */
function heightOver(island: IslandImpl, v: Vessel, under: readonly Stand[]): number {
  const radius = radiusOf(v);
  const up = v3.normalize(v.r);
  let support = soundings.get(island);
  if (support === undefined) soundings.set(island, (support = new StepSupport({ at: () => null }, island.deps.rules.support.heavyRatio)));
  support.begin(island.ut, null, under);
  const q: SupportQuery = { probe: 'foot', from: v.r, dir: v3.neg(up), reach: BENEATH + radius, sub: 0, baseline: 0, self: -1 };
  if (support.cast(q, sounded) && sounded.gap - radius > CLOSE) return sounded.gap - radius;
  const st = structureOf(v);
  let least = Infinity;
  const sound = (p: Probe, crushed: number): void => {
    q.from = v3.add(v.r, quat.rotate(v.q, crushed > 0 ? v3.addScaled(p, p.legs!.strut[p.leg]!, crushed) : p));
    if (support.cast(q, sounded)) least = Math.min(least, sounded.gap - p.radius);
  };
  for (const p of st.probes) sound(p, 0);
  moduleFeet(st, sound);
  return least;
}

const pose = newRelPose();
const shapes = new WeakMap<Stand['placed'][number]['group'], ColliderSet>();

/** How near a craft comes to what moves in a carrier, m: its hull, and the feet that reach out of that. Infinity: not within `limit`. */
function jointGap(v: Vessel, turn: ReturnType<typeof mat3.fromQuat>, stand: Stand, limit: number): number {
  let gap = Infinity;
  for (const { at, group } of stand.placed) {
    if (at === undefined || group.pieces.length === 0) continue;
    const f = at(0);
    if (f === null) continue;
    const b = group.tree.bounds;
    const outside = (p: Vec3): number => {
      const x = quat.rotateInv(f.r, v3.sub(p, f.o));
      return v3.len({ x: Math.max(b[0]! - x.x, 0, x.x - b[3]!), y: Math.max(b[1]! - x.y, 0, x.y - b[4]!), z: Math.max(b[2]! - x.z, 0, x.z - b[5]!) });
    };
    if (outside(v.r) > radiusOf(v) + limit) continue;
    moduleFeet(structureOf(v), (foot) => {
      const d = outside(v3.add(v.r, quat.rotate(v.q, foot))) - foot.radius;
      if (d < Math.min(gap, limit)) gap = d;
    });
    let set = shapes.get(group);
    if (set === undefined) shapes.set(group, (set = colliderSet(group.pieces)));
    relPoseOf(turn, mat3.fromQuat(f.r), f.o.x - v.r.x, f.o.y - v.r.y, f.o.z - v.r.z, pose);
    walkPairs(collidersOf(v), set, pose, Math.min(gap, limit), (h) => (gap = Math.min(gap, h.dist)));
  }
  return gap;
}

/** What a craft may touch in the step that begins, of what was built and of the members that bear it. `as`: see `meet`. */
export function meetAll(island: IslandImpl, rec: Rec, env: IslandEnv, as = ''): Near | null {
  // (Alone, with nothing built about it and no wheel that could come down on the ground.)
  if (island.active.length < 2 && island.fixtures.length === 0 && structureOf(rec.vessel).runs.contact.length === 0) return null;
  const n = overDecks(meet(island, rec, env, as), island, rec.vessel, env.origin === undefined ? decksBeneath(island, rec) : []);
  if (env.origin !== undefined || rec.vessel.hold !== null) return n;
  const near = decksNear(island, rec, as !== '');
  const v = rec.vessel;
  // (Pads meet the ground by themselves. What rolls asks for it here, and is given it as soon as it could be there.)
  const rolls = structureOf(v).runs.contact.length > 0;
  const ground = rolls && v3.len(v.r) - env.radius - radiusOf(v) < env.groundCeiling ? groundOn(island, island.bodyId) : null;
  if (near.length === 0 && ground === null) return n;
  const own = collidersOf(v);
  const m = mat3.fromQuat(v.q);
  const decks: Deck[] = [];
  const list: Stand[] = [];
  const under: Under[] = [];
  // (What reaches down to a deck out of the hull may meet it before the hull does.)
  const sight = rolls ? SIGHT + UNDERCARRIAGE : SIGHT;
  let touching = n?.options.pairContact === true;
  for (const d of near) {
    const set = collidersOf(d.rec.vessel);
    const turning = v3.len(v3.sub(quat.rotate(v.q, v.w), quat.rotate(d.at.r, d.at.w)));
    const most = 2 * (v3.len(d.u) + turning * radiusOf(v)) * PHYSICS_DT + TOUCH;
    relPoseOf(m, mat3.fromQuat(d.at.r), d.at.o.x - v.r.x, d.at.o.y - v.r.y, d.at.o.z - v.r.z, pose);
    // (Whether it is in sight, and whether it may touch: no more is asked, so nothing farther than that is measured.)
    let gap = Infinity;
    walkPairs(own, set, pose, most + sight, (h) => {
      gap = Math.min(gap, h.dist);
      return gap <= most ? -Infinity : most;
    });
    const stand = standOf(island, d.rec);
    // (The solids of a vessel are those that stay where they are in it: a lift is known by its floor alone.)
    const nearest = gap > most ? Math.min(gap, jointGap(v, m, stand, most + sight)) : gap;
    if (nearest > most + sight) continue;
    list.push(stand);
    under.push(d);
    if (nearest <= most || rolls) touching = true;
    if (gap > most) continue;
    if (as === '' && island.recordOps && island.mode === 'authoritative') metOn(island, d.rec, rec);
    // (What is a wall only because it is held is met as what was built is, from tick to tick anew: so a page has it to the bit.)
    if (d.way === 'wall') decks.push({ rec: d.rec, wall: { name: d.rec.vessel.id + as, kept: as === '' && outweighs(island, d.rec.vessel, v), set, at: (sub) => island.carrying.frames.of(d.rec, sub), spares: onItsPad } });
  }
  if (list.length === 0 && ground === null) return n;
  let support = floors.get(rec);
  if (support === undefined) floors.set(rec, (support = new Floors(island, as !== '')));
  support.tread(under);
  support.begin(island.ut, ground, [...(n?.options.support === undefined ? [] : island.standing!.solids.map((s) => s.stand)), ...list], island.carrying.taken);
  return {
    walls: [...(n?.walls ?? []), ...decks.map((d) => d.wall)],
    shells: n?.shells ?? [],
    ...(list.length > 0 && { decks }),
    options: { ...n?.options, ...(touching && { pairContact: true }), support, surfaces: surfacesOf(island) },
    run: null,
    id: v.id,
    parts: v.parts,
  };
}

/** The same, with the decks beneath counted for its height. */
function overDecks(n: Near | null, island: IslandImpl, v: Vessel, under: readonly Stand[]): Near | null {
  if (under.length === 0) return n;
  const above = (): number => heightOver(island, v, under);
  if (n === null) return { walls: [], shells: [], options: { above }, run: null, id: v.id, parts: v.parts };
  return { ...n, options: { ...n.options, above } };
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

/** Where a rider lies in the axes of `carrier` at a tick, by the holds between the two; null: it does not. */
function placeOn(island: IslandImpl, v: Vessel, carrier: Rec, tick: number): { p: Vec3; q: Quat } | null {
  let at = { p: v3.zero(), q: quat.identity() };
  let x = v;
  for (let k = 0; k < DEEPEST; k++) {
    const { hold } = x;
    if (hold === null || hold.frame.kind !== 'part') return null;
    const on = island.carrying.frames.moverOf(hold.frame);
    if (on === null) return null;
    const part = partMotion(on.part, hold.frame.joint, tick, 1);
    for (const { p, q } of [hold, part]) at = { p: v3.add(p, quat.rotate(q, at.p)), q: quat.normalize(quat.mul(q, at.q)) };
    if (on.mover === carrier) return at;
    x = on.mover.vessel;
  }
  return null;
}

const UNBURDENED: Partial<StepOptions> = Object.freeze({});
/** What a member's step is told of what is tied down on it, and of what stands on it, as far as it is heavy enough for it to feel. */
export function burdenOf(island: IslandImpl, rec: Rec): Partial<StepOptions> {
  const { burdens, laid: all } = island.carrying;
  if (burdens.size === 0 && all.size === 0) return UNBURDENED;
  const burden = burdens.get(rec);
  const laid = all.get(rec);
  return { ...(burden && { burden }), ...(laid && { laid }) };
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

/** A joint is on its way, or will be: who is held on it is held on something that moves, however still its craft stands. */
function stirs(island: IslandImpl, frame: FrameRef): boolean {
  const on = frame.kind === 'part' && frame.joint !== undefined ? island.carrying.frames.moverOf(frame) : null;
  return on !== null && jointStirs(on.part, (frame as Floor['frame']).joint, island.tick);
}

/** What moves under a craft: the frame it is judged against, whose it is, and how the frame ends the tick. */
export interface Floor {
  frame: Extract<FrameRef, { kind: 'part' }>;
  rec: Rec;
  state: FrameState;
}

const refOf = (v: Vessel, part: number): Floor['frame'] => ({ kind: 'part', craft: v.crafts[v.parts[part]!.craft]!.craftId, part: v.parts[part]!.instanceId });

/** Nothing that acts on it alone bears it up: no water, no ground, no engine, no air. What touches it falls with it, and does not rest on it. */
function falls(island: IslandImpl, v: Vessel, rider: string | null = null): boolean {
  if (v.hold !== null || v.contact.waterSubmersion > 0) return false;
  const st = structureOf(v);
  if (st.probes.some((p) => p.s.inContact) || st.feet.some((p) => p.s.inContact)) return false;
  // (Nor does it bear whoever is only parting from it: the halves of a ship that broke in the air have landed on nothing.)
  if (rider !== null) {
    const { a, b } = orderedPair(v.id, rider);
    if (exempt(island, a, b)) return true;
  }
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
    const state = stock(rec.vessel) && !stirs(island, frame) ? null : frames.at(frame, END);
    return state === null ? null : { frame, rec, state };
  };
  /** Undefined: it touches neither the ground, nor what was built, nor a deck. */
  const direct = (k: number): Floor | null | undefined => {
    const v = group[k]!.vessel;
    if (v.destroyed || v.parts.length === 0) return null;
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
  /** Itself at rest on something, so that what lies on it rests on that, however light it is. */
  const resting = (k: number): boolean => group[k]!.vessel.hold !== null || rested[k]! > 0;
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
      if (to !== k || !(load > most) || way.includes(from) || !(resting(from) || nominalMass(group[from]!.vessel) >= LEAST_CARRIER * nominalMass(v))) continue;
      best = from;
      most = load;
    }
    if (best < 0) return null;
    const p = group[best]!;
    const under = of(best, [...way, k]);
    // (Not remembered while the way there leads through others: they would have asked another way.)
    const mine = resting(best) || (under === null && falls(island, p.vessel, v.id)) ? under : floor(p, refOf(p.vessel, 0));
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

/** How a joint under way speeds up, at a point of its vessel and in the vessel's axes, m/s^2. */
function joltOf(island: IslandImpl, frame: FrameRef, x: Vec3): Vec3 {
  const on = frame.kind === 'part' && frame.joint !== undefined ? island.carrying.frames.moverOf(frame) : null;
  const joint = frame.kind === 'part' ? frame.joint : undefined;
  if (on === null || !jointStirs(on.part, joint, island.tick)) return v3.zero();
  const speed = (tick: number): Vec3 => {
    const m = partMotion(on.part, joint, tick, 1 / END);
    return m.v === undefined ? v3.zero() : v3.add(m.v, v3.cross(quat.rotate(m.q, m.w!), v3.sub(x, m.p)));
  };
  return v3.scale(v3.sub(speed(island.tick), speed(island.tick - 1)), 1 / PHYSICS_DT);
}

/** What is felt at a point of a carrier (island axes), m/s^2: the pull of the body less how the carrier speeds up there, and the joint `frame` of it. */
function felt(island: IslandImpl, carrier: Rec, x: Vec3, frame: FrameRef): Vec3 {
  const c = carrier.vessel;
  const p = quat.rotateInv(c.q, v3.sub(x, c.r));
  const now = v3.add(c.v, quat.rotate(c.q, v3.cross(c.w, p)));
  const then = v3.add(carrier.prevV, quat.rotate(carrier.prevQ, v3.cross(carrier.prevW, p)));
  const r = v3.len(x);
  const g = v3.scale(x, -island.frames.base(island.bodyId).info.mu / (r * r * r));
  return v3.sub(v3.sub(g, v3.scale(v3.sub(now, then), 1 / PHYSICS_DT)), quat.rotate(c.q, joltOf(island, frame, p)));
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

/** How high a point of a craft, in its own axes, is over what it could stand on there: the ground, what was built on it, or another craft. */
export function footingOf(island: IslandImpl, rec: Rec): (x: Vec3) => number {
  const { vessel: v } = rec;
  const env = envAt(island, rec, island.ut);
  const others = island.active.filter((o) => o !== rec && !o.removed && o.vessel.parts.length > 0 && v3.dist(o.vessel.r, v.r) < radiusOf(o.vessel) + radiusOf(v) + UNDERFOOT);
  const floors = new StepSupport({ at: () => null }, island.deps.rules.support.heavyRatio);
  floors.begin(island.ut, null, [...(island.fixtures.length > 0 ? groundAt(island, env).solids.map((s) => s.stand) : []), ...others.map((o) => standOf(island, o))]);
  const hit = newHit();
  return (x) => {
    const from = v3.add(v.r, quat.rotate(v.q, x));
    const r = v3.len(from);
    const up = v3.scale(from, 1 / r);
    const gap = r - env.radius - env.terrainHeight(quat.rotateInv(env.qFixedToInertial, up));
    return floors.cast({ probe: 'skid', from, dir: v3.neg(up), reach: UNDERFOOT, sub: 0, baseline: SOLE, self: -1 }, hit) ? Math.min(gap, hit.gap) : gap;
  };
}

/** A craft that is held would lie there by itself: it touches what is under it with points that have its middle between them. */
export function standsAlone(island: IslandImpl, rec: Rec): boolean {
  const { vessel: v } = rec;
  const height = footingOf(island, rec);
  const points: Vec3[] = [];
  const look = (p: Pick<Probe, 'x' | 'y' | 'z' | 'radius'>): void => {
    if (height(p) - p.radius < SUPPORT_GAP) points.push({ x: p.x, y: p.y, z: p.z });
  };
  const st = structureOf(v);
  st.probes.forEach(look);
  moduleFeet(st, look);
  return points.length > 2 && leanOf(points, v.mp.com, quat.rotateInv(v.q, v3.normalize(v.r))) > 0;
}

/**
 * A craft at rest is tied down where it lies: on the body, or on what moves under it. False: it would not lie there, for it hardly
 * presses on it. `near`: what it met; `others`: the members it was solved with.
 */
export function tieDown(island: IslandImpl, rec: Rec, on: Floor | null, near: Near | null, others: readonly string[], env: IslandEnv): boolean {
  const v = rec.vessel;
  const { points, n, fast } = footprint(island, rec, near, others);
  const f = on === null ? v3.scale(v3.normalize(v.r), -island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r)) : felt(island, on.rec, v.r, on.frame);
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
  // (To the bit where the hold puts it: a page that is told of the hold has it there.)
  ride(v, v.hold, on.state);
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

/** Some joint between a rider and what it is on in the end moves. */
function onTheWay(island: IslandImpl, v: Vessel): boolean {
  let at: Vessel | null = v;
  for (let k = 0; at !== null && at.hold !== null && at.hold.frame.kind === 'part' && k < DEEPEST; k++) {
    if (stirs(island, at.hold.frame)) return true;
    at = carrierOf(island, at)?.vessel ?? null;
  }
  return false;
}

/** What was at rest on a craft is tied to the joint `frame` of it, which is at `f`. `points`: what it stands on there, in its own axes; none: it lies as it lay. */
export function tiedOn(island: IslandImpl, v: Vessel, frame: FrameRef, f: Pick<FrameState, 'o' | 'r'>, points: readonly Vec3[]): Hold {
  const { hold } = v;
  if (points.length === 0 && hold !== null && hold.grip !== null) return tied(frame, f, v, turnedOut(v, hold, hold.grip.n), hold.grip.limit);
  const n = v3.normalize(v.r);
  return tied(frame, f, v, n, Math.min(island.deps.rules.contact.friction, points.length === 0 ? Infinity : leanOf(points, v.mp.com, quat.rotateInv(v.q, n))));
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
  const still = under === null || !stock(under.vessel) || onTheWay(island, v) ? null : standsAt(under.vessel);
  if (still !== null) {
    const at = placeOn(island, v, under!, island.tick);
    if (at === null) return null;
    const q = quat.normalize(quat.mul(still.q, at.q));
    return { ...hold, frame: still.frame, p: v3.add(still.p, quat.rotate(still.q, at.p)), q, grip: hold.grip && { ...hold.grip, n: quat.rotate(q, quat.rotateInv(hold.q, hold.grip.n)) } };
  }
  if (!look || hold.kind !== 'asleep' || hold.grip === null) return null;
  if (mover.mode === 'rails' || island.reference !== null) return 'loose';
  const { press, share } = pressed(felt(island, mover, v.r, hold.frame), turnedOut(v, hold, hold.grip.n));
  return !(press > LEAST_PRESS * (island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r))) || share > hold.grip.limit ? 'loose' : null;
}
