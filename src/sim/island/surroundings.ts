/**
 * WHAT PEOPLE MOVE AMONG: the vessels, the settlements, the ground and the sea of an island as they stand at a tick, and every frame a
 * person can be in, made for the steps of that tick (../person/stride.ts asks).
 */
import type { SurfaceDef } from '@/core/contracts/defs';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameRef, FrameSource, FrameState, Pose } from '@/core/contracts/frames';
import type { PartKey, PersonId } from '@/core/contracts/ids';
import type { GearDef } from '@/core/contracts/person';
import type { JointDrive } from '@/core/contracts/settlement';
import { sameFrame } from '@/core/form/frame';
import { present, zoneAt } from '@/core/form/zones';
import { type Quat, quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND, utOfTick } from '../clock';
import { carried, stateOfPoses } from '../frames/ref';
import { onward } from '../hull/onward';
import { placeIn } from '../person/frames';
import type { PersonWorld } from '../person/stride';
import { aim, type Instant, solidOf, type Solid } from '../settlement/fixture';
import { makersFor } from '../settlement/makers';
import { landed } from '../support/hold';
import { moored } from '../support/moored';
import type { SettlementSolid } from '../settlement/types';
import type { GroundHit, NearPiece, SupportWorld } from '../support/types';
import { type Ground, type Placed, placeSet, type Stand, StepSupport } from '../support/world';
import { structureOf } from '../vessel';
import { newClosest, newPiece, pieceDistance, SEGMENT } from '../vessel/collide/convex';
import { findPart } from '../vessel/ids';
import type { PartRuntime, Vessel } from '../vessel/types';
import { groundOn, surfacesOf } from './fixtures';
import type { IslandImpl } from './island';
import { channelsAt, doorOf, drivenAt, hasJoint, jointAt, jointGoes } from './joints';
import { fresh, type Rec } from './members';
import { envAt, refAt } from './reference';

/** Ticks either side of now from which the speed of a joint is taken. */
const LOOK = 1 / 16;
/** Vessels this far beyond their own size from everybody are nobody's floor, m. */
const ABOUT = 60;
/** A deck has its people while they are this near to it, m. */
const OVER_DECK = 3;
/** What is at home about somebody is looked for this much farther out, and again when they have gone half of it or so many ticks have passed. */
const AHEAD = 40;
const HOMES_TICKS = 120;
/** Under a foot, m: ground this far round a place must be there in full. */
const FOOT = 4;
/** Above the highest ground of a body by this its ground does not matter to anybody, m. */
const HIGH = 5000;
/** Somebody finds room where a body is only so far in a wall, m. */
const SQUEEZE = 0.05;

/** A line of sight is so thick, and what is so near to its end is the thing itself, m. */
const SIGHT = 0.01;
const THE_THING = 0.2;

const trunk = newPiece();
trunk.kind = SEGMENT;
const closest = newClosest();
const met: NearPiece[] = [];

/** A part somewhere: of a vessel of the island, of a settlement near it, or of a thing of the world at home. */
export interface Found {
  part: PartRuntime;
  /** The part in the axes of its craft's thing: the vessel, or the module. */
  at: Pose;
  /** Null for a settlement's, and for one of a thing at home. */
  rec: Rec | null;
  /** The parts beside it in the same thing. */
  beside: readonly { part: PartRuntime; at: Pose }[];
  settlement: { solid: Solid; module: SettlementSolid; craft: string } | null;
  /** The craft it is of, when that is one of the world's things at home. */
  home: string | null;
}

/** Whoever is stepped: how far back their step reaches, and what their frame was there. */
export interface Own {
  ref: FrameRef;
  before: FrameState | null;
  /** The tick `before` is of. */
  tick: number;
}

/** What is beside a part is listed when it is asked for: most who look for a part want that one alone. */
const found = (part: PartRuntime, at: Pose, of: Pick<Found, 'rec' | 'settlement' | 'home'>, all: () => Found['beside']): Found => {
  let beside: Found['beside'] | null = null;
  const { rec, settlement, home } = of;
  return { part, at, rec, settlement, home, get beside() { return (beside ??= all()); } };
};
const poseOf = ({ pos, rot }: PartRuntime): Pose => ({ p: pos, q: rot });
const listed = (parts: readonly PartRuntime[]): Found['beside'] => parts.map((part) => ({ part, at: poseOf(part) }));

/** The frame of what stands still on a member, where that is at the island's tick. */
export const aboard = (island: IslandImpl, rec: Rec, at: Pose): FrameState => carried(thingOf(island, rec), asMotion(still(at)));
function thingOf(island: IslandImpl, rec: Rec): FrameState {
  fresh(island, rec);
  const { r, q, v, w } = rec.vessel;
  return { o: r, r: q, v, w };
}

/** The pull of the island's body at a place in the island's axes, at a tick; where the axes fall with the point the island is told about, what is left of it. */
export function pullAt(island: IslandImpl, at: Vec3, tick: number): Vec3 {
  const { mu } = island.frames.info(island.bodyId);
  const pull = (r: Vec3): Vec3 => {
    const l = v3.len(r);
    return v3.scale(r, -mu / (l * l * l));
  };
  if (island.reference === null) return pull(at);
  const from = refAt(island, utOfTick(tick)).r;
  return v3.sub(pull(v3.add(at, from)), pull(from));
}

const still = (at: Pose): FrameState => ({ o: at.p, r: at.q, v: v3.zero(), w: v3.zero() });
const asMotion = (s: FrameState): { p: Vec3; q: Quat; v: Vec3; w: Vec3 } => ({ p: s.o, q: s.r, v: s.v, w: s.w });
const nameOf = (f: FrameRef): string => (f.kind === 'part' ? `${f.craft}\n${f.part}\n${f.joint ?? ''}` : `${f.kind}\n${f.body}`);

/** The stand of a settlement asked for its instant and not for a tick's sub-steps: one for the solids, whoever asks. */
const stood = new WeakMap<Solid, Stand>();
function standing(solid: Solid): Stand {
  let s = stood.get(solid);
  if (s === undefined) stood.set(solid, (s = { ...solid.stand, at: () => solid.stand.at(0), placed: solid.stand.placed.map((x) => (x.at === undefined ? x : { ...x, at: () => x.at!(0) })) }));
  return s;
}

export class Surroundings implements PersonWorld {
  body = '';
  readonly frames: FrameSource = { at: (ref, sub) => (sub < 0 ? this.before(ref) : this.now(ref)) };
  readonly support: Pick<SupportWorld, 'gather' | 'ground'> = {
    gather: (ref, centre, half, sub, out) => this.step.gather(ref, centre, half, sub, out),
    ground: (ref, at, sub, out: GroundHit) => this.known(ref, at) && this.step.ground(ref, at, sub, out),
  };
  surfaces: readonly SurfaceDef[] = [];
  own: Own | null = null;
  /** Who else is here, and where their soles are. */
  people: readonly { id: PersonId; frame: FrameRef; p: Vec3 }[] = [];

  private readonly step: StepSupport;
  private tick = NaN;
  private ground: Ground | null = null;
  private readonly states = new Map<string, FrameState | null>();
  private readonly parts = new Map<string, Found | null>();
  private readonly crafts = new Map<string, Rec>();
  private solids: Solid[] = [];
  private readonly stands = new WeakMap<Rec, { of: unknown; moved: number; said: string; stand: Stand }>();
  /** The things at home about each of the people, as last looked for. */
  private readonly homesBy = new Map<PersonId, { term: number; p: Vec3; crafts: readonly string[] }>();
  private readonly homeStands = new Map<string, Stand>();

  constructor(private readonly island: IslandImpl) {
    this.step = new StepSupport(this.frames, island.deps.rules.support.heavyRatio);
  }

  /** Everything as it stands at the island's tick. */
  begin(): void {
    this.look();
    this.solid();
  }

  /** What is solid about `people`, when it is known already where things are. */
  solid(): void {
    const { island } = this;
    this.step.begin(utOfTick(island.tick) - 1 / TICKS_PER_SECOND, this.ground, this.standsNear());
  }

  /** Only where things are, for whoever asks nothing of the solids. */
  look(): void {
    const { island } = this;
    this.tick = island.tick;
    this.body = island.bodyId;
    this.surfaces = surfacesOf(island);
    this.ground = groundOn(island, island.bodyId);
    this.states.clear();
    this.parts.clear();
    this.crafts.clear();
    for (const rec of island.recs) for (const c of rec.vessel.crafts) this.crafts.set(c.craftId, rec);
    this.solids = island.fixtures.flatMap((f) => (f.body === null ? [] : solidOf(f.id, f.body, f.drives)));
    if (this.solids.length === 0) return;
    const now: Instant = { tick: island.tick, q: island.frames.orientAt(island.bodyId, island.ut), spin: island.frames.system.spin(island.bodyId) };
    for (const s of this.solids) aim(s, now);
  }

  // ------------------------------------------------------------------------------------------------- where things are

  private before(ref: FrameRef): FrameState | null {
    const { own } = this;
    if (own === null || own.before === null) return null;
    return sameFrame(ref, own.ref) ? own.before : ref.kind === 'part' ? null : this.free(ref, own.tick);
  }

  now(ref: FrameRef): FrameState | null {
    const name = nameOf(ref);
    let s = this.states.get(name);
    if (s === undefined) this.states.set(name, (s = ref.kind === 'part' ? this.partAt(ref) : this.free(ref, this.tick)));
    return s;
  }

  /** A body's axes, or those that do not turn about it, at a tick. */
  free(ref: Exclude<FrameRef, { kind: 'part' }>, tick: number): FrameState | null {
    const { island } = this;
    const { system } = island.frames;
    if (island.deps.defs.bodies[ref.body] === undefined) return null;
    const ut = utOfTick(tick);
    const at = ref.body === island.bodyId ? { r: v3.zero(), v: v3.zero() } : system.stateRelative(ref.body, island.bodyId, ut);
    const from = island.reference === null ? null : refAt(island, ut);
    const o = from === null ? at.r : v3.sub(at.r, from.r);
    const v = from === null ? at.v : v3.sub(at.v, from.v);
    if (ref.kind === 'orbit') return { o, r: quat.identity(), v, w: v3.zero() };
    const r = island.frames.orientAt(ref.body, ut);
    return { o, r, v, w: quat.rotateInv(r, system.spin(ref.body)) };
  }

  /** Where a thing at home is at a tick; null: it is not at home, or it is another body's. */
  private homeAt(craft: string, tick: number): FrameState | null {
    const at = this.island.deps.homes?.at(craft, tick);
    if (!at || at.body !== this.island.bodyId) return null;
    const body = { kind: 'body', body: at.body } as const;
    return carried(tick === this.tick ? this.now(body)! : this.free(body, tick)!, at);
  }

  /** What is at home about a place where somebody is, by who asks. */
  private homesAbout(who: PersonId, ref: FrameRef, p: Vec3): readonly string[] {
    const { homes } = this.island.deps;
    const at = homes === undefined ? null : this.onBody(ref, p);
    if (at === null) return [];
    const term = Math.floor(this.tick / HOMES_TICKS);
    let had = this.homesBy.get(who);
    if (had === undefined || had.term !== term || v3.dist(had.p, at) > AHEAD / 2) this.homesBy.set(who, (had = { term, p: at, crafts: homes!.near(this.body, at, ABOUT + AHEAD, this.tick) }));
    return had.crafts.filter((craft) => !this.crafts.has(craft));
  }

  /** The parts of all that is at home within `reach` of a place, m. */
  partsAtHome(ref: FrameRef, p: Vec3, reach: number): { key: PartKey; part: PartRuntime }[] {
    const { homes } = this.island.deps;
    const at = homes === undefined ? null : this.onBody(ref, p);
    if (at === null) return [];
    return homes!.near(this.body, at, reach, this.tick).filter((craft) => !this.crafts.has(craft))
      .flatMap((craft) => (homes!.built(craft)?.parts ?? []).map((part) => ({ key: { craft, part: part.instanceId }, part })));
  }

  /** Where a frame will be in `seconds`: what is steered goes straight on, a ship with the swell as well, all else as it must; a ship that lies moored stays where she is. */
  later(ref: FrameRef, seconds: number): FrameState | null {
    const f = this.now(ref);
    if (f === null || seconds === 0) return f;
    const tick = this.tick + seconds * TICKS_PER_SECOND;
    const rec = ref.kind === 'part' ? this.find(ref)!.rec : null;
    if (rec !== null && moored(rec.vessel)) return this.withBody(f, tick);
    if (rec === null || ref.kind !== 'part' || landed(rec.vessel)) return this.earlier(ref, tick);
    const sails = onward(rec.vessel, envAt(this.island, rec, this.island.ut), seconds);
    if (sails !== null) {
      const thing = this.thingAt(this.find(ref)!);
      const back = quat.conj(thing.r);
      return carried(carried(this.free({ kind: 'body', body: this.island.bodyId }, tick)!, sails), { p: quat.rotate(back, v3.sub(f.o, thing.o)), q: quat.normalize(quat.mul(back, f.r)), v: v3.zero(), w: v3.zero() });
    }
    return { ...f, o: v3.addScaled(f.o, f.v, seconds), r: quat.normalize(quat.mul(f.r, quat.fromRotVec(v3.scale(f.w, seconds)))) };
  }

  /** Where the body has, at another tick, what stands on it as `f` does now. */
  private withBody(f: FrameState, tick: number): FrameState {
    const body = { kind: 'body', body: this.island.bodyId } as const;
    const b = this.now(body)!;
    const back = quat.conj(b.r);
    return carried(this.free(body, tick)!, { p: quat.rotate(back, v3.sub(f.o, b.o)), q: quat.normalize(quat.mul(back, f.r)), v: v3.zero(), w: v3.zero() });
  }

  /** Where a frame was at another tick, for whoever takes one step out of many: held things go with what holds them, those afloat straight on, free ones fall. */
  earlier(ref: FrameRef, tick: number): FrameState | null {
    if (ref.kind !== 'part') return this.free(ref, tick);
    const f = this.find(ref);
    const now = this.now(ref);
    if (f === null || now === null) return null;
    const thing = this.thingAt(f);
    const turn = quat.conj(thing.r);
    const at: FrameState = { o: quat.rotate(turn, v3.sub(now.o, thing.o)), r: quat.normalize(quat.mul(turn, now.r)), v: v3.zero(), w: v3.zero() };
    if (f.home !== null) {
      const was = this.homeAt(f.home, tick);
      return was === null ? null : carried(was, asMotion(at));
    }
    const hold = f.rec?.vessel.hold ?? null;
    if (hold !== null && hold.frame.kind === 'part') {
      const under = this.earlier(hold.frame, tick);
      return under === null ? null : carried(carried(under, { p: hold.p, q: hold.q, v: v3.zero(), w: v3.zero() }), asMotion(at));
    }
    const lies = f.rec !== null && moored(f.rec.vessel);
    if (f.rec === null || (hold !== null && !lies)) {
      return carried(this.withBody(thing, tick), asMotion(at));
    }
    const dt = (this.tick - tick) / TICKS_PER_SECOND;
    const g = lies ? v3.zero() : this.gravity(thing.o, 4);
    const was: FrameState = {
      o: v3.addScaled(v3.addScaled(thing.o, thing.v, -dt), g, (dt * dt) / 2),
      v: v3.addScaled(thing.v, g, -dt),
      r: quat.normalize(quat.mul(thing.r, quat.fromRotVec(v3.scale(thing.w, -dt)))),
      w: thing.w,
    };
    return carried(was, asMotion(at));
  }

  /** The part of a key, wherever it is now; null = nowhere here. */
  find(key: PartKey): Found | null {
    const name = `${key.craft}\n${key.part}`;
    let f = this.parts.get(name);
    if (f === undefined) this.parts.set(name, (f = this.search(key)));
    return f;
  }

  private search(key: PartKey): Found | null {
    const rec = this.crafts.get(key.craft);
    if (rec !== undefined) {
      const { vessel } = rec;
      const i = findPart(vessel, key);
      if (i < 0) return null;
      const part = vessel.parts[i]!;
      return found(part, poseOf(part), { rec, settlement: null, home: null }, () => listed(vessel.parts.filter((p) => p.craft === part.craft)));
    }
    for (const solid of this.solids) {
      for (const { module } of solid.blocks) {
        if (module.craft !== key.craft) continue;
        const set = module.sets.find((s) => s.part === key.part);
        if (set === undefined) return null;
        return found(set.of, { p: set.p, q: set.q }, { rec: null, settlement: { solid, module, craft: module.craft }, home: null }, () => module.sets.map((s) => ({ part: s.of, at: { p: s.p, q: s.q } })));
      }
    }
    const built = this.homeAt(key.craft, this.tick) === null ? null : this.island.deps.homes!.built(key.craft);
    const part = built?.parts.find((p) => p.instanceId === key.part);
    return part === undefined ? null : found(part, poseOf(part), { rec: null, settlement: null, home: key.craft }, () => listed(built!.parts));
  }

  /** Where a part, or a joint of it, is at a tick in the axes of its craft's thing. What its modules say is asked for a joint alone. */
  private poseAt(f: Found, joint: string | undefined, tick: number): Pose {
    return joint === undefined ? f.at : jointAt(f.part, f.at, joint, this.channels(f, f.part, tick));
  }

  private channels(f: Found, part: PartRuntime, tick: number): PartChannels | null {
    if (f.settlement === null) return channelsAt(part, tick);
    return channelsAt(part, tick, { craft: f.settlement.craft, drives: this.drivesOf(f.settlement) });
  }

  /** What the part's craft rides: the vessel, the module on its body, or the thing at home. */
  private thingAt(f: Found): FrameState {
    if (f.rec !== null) return thingOf(this.island, f.rec);
    if (f.home !== null) return this.homeAt(f.home, this.tick)!;
    const { p, q } = f.settlement!.module;
    return carried(this.now({ kind: 'body', body: this.island.bodyId })!, { p, q, v: v3.zero(), w: v3.zero() });
  }

  private partAt(ref: Extract<FrameRef, { kind: 'part' }>): FrameState | null {
    const f = this.find(ref);
    if (f === null || !hasJoint(f.part, ref.joint)) return null;
    const { joint } = ref;
    const here = this.poseAt(f, joint, this.tick);
    const moves = joint !== undefined && (f.settlement === null ? jointGoes(f.part, joint, this.tick) : true);
    const m = moves ? stateOfPoses(this.poseAt(f, joint, this.tick - LOOK), here, this.poseAt(f, joint, this.tick + LOOK), LOOK / TICKS_PER_SECOND) : still(here);
    return carried(this.thingAt(f), asMotion(m));
  }

  // ------------------------------------------------------------------------------------------------------ what holds up

  private standsNear(): Stand[] {
    const { island } = this;
    if (this.people.length === 0) return this.solids.map(standing);
    const at = this.people.flatMap((p) => {
      const f = this.now(p.frame);
      return f === null ? [] : [placeIn(f, p.p)];
    });
    const near = (r: Vec3, radius: number): boolean => at.some((x) => v3.dist(x, r) <= radius + ABOUT);
    const vessels = island.recs.filter((rec) => {
      if (rec.vessel.parts.length === 0) return false;
      fresh(island, rec);
      return near(rec.vessel.r, structureOf(rec.vessel).boundingRadius);
    });
    return [...this.solids.map(standing), ...vessels.map((rec) => this.standOf(rec)), ...[...new Set(this.people.flatMap((p) => this.homesAbout(p.id, p.frame, p.p)))].sort().flatMap((craft) => this.standAtHome(craft))];
  }

  private standAtHome(craft: string): Stand[] {
    const built = this.island.deps.homes!.built(craft);
    if (built === null || this.homeAt(craft, this.tick) === null) return [];
    let stand = this.homeStands.get(craft);
    if (stand === undefined) this.homeStands.set(craft, (stand = { carrier: -1, at: () => this.homeAt(craft, this.tick)!, placed: this.placedOf(built, () => craft) }));
    return [stand];
  }

  private placedOf(vessel: Vessel, craftOf: (part: PartRuntime) => string): Placed[] {
    const { solid } = makersFor(this.island.deps.defs);
    return vessel.parts.flatMap((p) => {
      const craft = craftOf(p);
      return placeSet(solid(p), craft, p.instanceId, p.def.form?.joints ?? [], p.pos, p.rot, (joint) => () => this.now({ kind: 'part', craft, part: p.instanceId, joint }));
    });
  }

  private standOf(rec: Rec): Stand {
    const { vessel } = rec;
    const of = structureOf(vessel);
    // (What is folded away is no floor: which solids are there goes with the channels that fold them.)
    const said = vessel.parts.map((p) => (p.def.form?.solids.some((s) => s.when !== undefined) ? p.def.form.solids.map((s) => (present(p.def.form!, s.when, channelsAt(p, this.tick)) ? '1' : '0')).join('') : '')).join();
    const had = this.stands.get(rec);
    if (had !== undefined && had.of === of && had.moved === of.moved && had.said === said) return had.stand;
    const stand: Stand = {
      carrier: -1,
      at: () => {
        const { r, q, v, w } = rec.vessel;
        return { o: r, r: q, v, w };
      },
      placed: this.placedOf(vessel, (p) => vessel.crafts[p.craft]!.craftId),
    };
    this.stands.set(rec, { of, moved: of.moved, said, stand });
    return stand;
  }

  /** The place in the axes of the island's body. */
  onBody(ref: FrameRef, at: Vec3): Vec3 | null {
    if (ref.kind === 'body' && ref.body === this.body) return at;
    const [me, body] = [this.now(ref), this.now({ kind: 'body', body: this.body })];
    return me === null || body === null ? null : quat.rotateInv(body.r, v3.add(v3.sub(me.o, body.o), quat.rotate(me.r, at)));
  }

  /** The ground round a place is loaded in full. */
  private known(ref: FrameRef, at: Vec3): boolean {
    const p = this.onBody(ref, at);
    const base = this.island.frames.base(this.body);
    if (p === null || this.ground === null) return false;
    const r = v3.len(p);
    if (r - base.info.radius > this.ground.top + HIGH) return false;
    if (!base.hasTerrain) return true;
    const { terrain } = this.island.deps;
    return terrain.bodyLoaded(this.body) && this.island.policy.isFinalAround(this.body, base.info.radius, v3.scale(p, 1 / r), FOOT);
  }

  // ------------------------------------------------------------------------------------------------------ what else they ask

  gravity(at: Vec3, sub: number): Vec3 {
    return pullAt(this.island, at, sub < 0 && this.own !== null ? this.own.tick : this.tick);
  }

  gear(id: string): GearDef | null {
    return this.island.deps.defs.gear?.[id] ?? null;
  }

  /** A door of a part (./joints.ts); null = that way has none, or it is always open. */
  door(f: Found, id: string | null): ReturnType<typeof doorOf> {
    return id === null ? null : doorOf(f.part, id, f.settlement === null ? undefined : { craft: f.settlement.craft, drives: this.drivesOf(f.settlement) });
  }

  /** The drive of a joint of a part (./joints.ts); null = nothing moves it. */
  drive(f: Found, joint: string): ReturnType<typeof drivenAt> {
    return drivenAt(f.part, joint, this.tick, f.settlement === null ? undefined : { craft: f.settlement.craft, drives: this.drivesOf(f.settlement) });
  }

  private drivesOf(s: NonNullable<Found['settlement']>): readonly JointDrive[] {
    return this.island.fixtures.find((x) => x.id === s.solid.id)?.drives ?? [];
  }

  thing(key: PartKey): { form: FormDef | null; channels: PartChannels | null } | null {
    const f = this.find(key);
    if (f === null) return null;
    const channels = (): PartChannels | null => this.channelsNow(f);
    // (Who sits asks for the form, thirty times a second.)
    return { form: f.part.def.form ?? null, get channels() { return channels(); } };
  }

  room(ref: FrameRef, at: Vec3): { up: Vec3 | null } | null {
    if (ref.kind !== 'part') return null;
    const f = this.find(ref);
    if (f === null) return null;
    const mine = this.poseAt(f, ref.joint, this.tick);
    const x = v3.add(mine.p, quat.rotate(mine.q, at));
    const upOf = (up: Vec3, of: Pose): Vec3 => v3.normalize(quat.rotateInv(mine.q, quat.rotate(of.q, up)));
    for (const b of [f, ...f.beside]) {
      const { form } = b.part.def;
      if (!form || form.zones.length === 0) continue;
      const id = zoneAt(form, quat.rotateInv(b.at.q, v3.sub(x, b.at.p)), this.channels(f, b.part, this.tick));
      if (id === '') continue;
      const { up } = form.zones.find((z) => z.id === id)!;
      return { up: up === null ? null : upOf(v3.fromTuple(up), b.at) };
    }
    // Out on a deck: up is that of its floor.
    const { form } = f.part.def;
    const deck = form?.drive.find((d) => d.on === ref.joint && d.outline.length > 2);
    if (deck === undefined || outsideOf(f.part, quat.rotateInv(f.at.q, v3.sub(x, f.at.p))) > OVER_DECK) return null;
    const [a, b, c] = deck.outline.map(v3.fromTuple) as [Vec3, Vec3, Vec3];
    return { up: v3.normalize(v3.cross(v3.sub(b, a), v3.sub(c, b))) };
  }

  others(ref: FrameRef, at: Vec3, reach: number): { id: PersonId; p: Vec3 }[] {
    const out: { id: PersonId; p: Vec3 }[] = [];
    let me: FrameState | null | undefined;
    for (const o of this.people) {
      let { p } = o;
      if (!sameFrame(o.frame, ref)) {
        const f = this.now(o.frame);
        me ??= this.now(ref);
        if (f === null || me === null) continue;
        p = quat.rotateInv(me.r, v3.add(v3.sub(f.o, me.o), quat.rotate(f.r, p)));
      }
      if (v3.dist(p, at) <= reach && p !== at) out.push({ id: o.id, p });
    }
    return out;
  }

  /** A place of the frame in the axes of a thing beside it. */
  private inThing(ref: FrameRef, at: Vec3, thing: FrameState): Vec3 | null {
    const me = this.now(ref);
    return me === null ? null : quat.rotateInv(thing.r, v3.add(v3.sub(me.o, thing.o), quat.rotate(me.r, at)));
  }

  outside(ref: FrameRef, at: Vec3): number {
    const f = ref.kind === 'part' ? this.find(ref) : null;
    const x = f === null ? null : this.inThing(ref, at, this.thingAt(f));
    return x === null ? Infinity : f!.beside.reduce((d, b) => Math.min(d, outsideOf(b.part, quat.rotateInv(b.at.q, v3.sub(x, b.at.p)))), Infinity);
  }

  craftAt(ref: FrameRef, at: Vec3, reach = 0): FrameRef | null {
    let best: { frame: FrameRef; off: number; far: number } | null = null;
    const look = (craft: string, thing: FrameState, parts: Found['beside']): void => {
      const x = this.inThing(ref, at, thing);
      if (x === null) return;
      for (const { part, at: here } of parts) {
        const off = outsideOf(part, quat.rotateInv(here.q, v3.sub(x, here.p)));
        if (off > reach) continue;
        const far = v3.dist(x, here.p);
        if (best === null || off < best.off || (off === best.off && far < best.far)) best = { frame: { kind: 'part', craft, part: part.instanceId }, off, far };
      }
    };
    for (const rec of this.island.recs) {
      const { vessel } = rec;
      const x = this.inThing(ref, at, { o: (fresh(this.island, rec), vessel.r), r: vessel.q, v: vessel.v, w: vessel.w });
      if (x === null || v3.len(x) > structureOf(vessel).boundingRadius + 1 + reach) continue;
      vessel.crafts.forEach((c, k) => look(c.craftId, { o: vessel.r, r: vessel.q, v: vessel.v, w: vessel.w }, vessel.parts.filter((p) => p.craft === k).map((part) => ({ part, at: { p: part.pos, q: part.rot } }))));
    }
    for (const { blocks } of this.solids) {
      for (const { module } of blocks) {
        const thing = carried(this.now({ kind: 'body', body: this.body })!, { p: module.p, q: module.q, v: v3.zero(), w: v3.zero() });
        look(module.craft, thing, module.sets.map((s) => ({ part: s.of, at: { p: s.p, q: s.q } })));
      }
    }
    this.eachHome(ref, at, look);
    return (best as { frame: FrameRef } | null)?.frame ?? null;
  }

  /** Every part with a form that a place is in or no farther from than `reach`, m; `wanted`: only those. */
  formsNear(ref: FrameRef, at: Vec3, reach: number, wanted: (form: FormDef) => boolean = () => true): PartKey[] {
    const out: PartKey[] = [];
    const look = (craft: string, thing: FrameState, parts: Iterable<{ part: PartRuntime; at: Pose }>): void => {
      const x = this.inThing(ref, at, thing);
      if (x === null) return;
      for (const { part, at: here } of parts) {
        const { form } = part.def;
        if (form && wanted(form) && outsideOf(part, quat.rotateInv(here.q, v3.sub(x, here.p))) <= reach) out.push({ craft, part: part.instanceId });
      }
    };
    for (const rec of this.island.recs) {
      const { vessel } = rec;
      if (!vessel.parts.some((p) => p.def.form && wanted(p.def.form))) continue;
      fresh(this.island, rec);
      const thing: FrameState = { o: vessel.r, r: vessel.q, v: vessel.v, w: vessel.w };
      const x = this.inThing(ref, at, thing);
      if (x === null || v3.len(x) > structureOf(vessel).boundingRadius + reach) continue;
      vessel.crafts.forEach((c, k) => look(c.craftId, thing, vessel.parts.filter((p) => p.craft === k).map((part) => ({ part, at: { p: part.pos, q: part.rot } }))));
    }
    const p = this.solids.length === 0 ? null : this.onBody(ref, at);
    for (const { blocks } of p === null ? [] : this.solids) {
      for (const { module, box } of blocks) {
        const x = quat.rotateInv(module.q, v3.sub(p!, module.p));
        if (x.x < box[0]! - reach || x.y < box[1]! - reach || x.z < box[2]! - reach || x.x > box[3]! + reach || x.y > box[4]! + reach || x.z > box[5]! + reach) continue;
        const thing = carried(this.now({ kind: 'body', body: this.body })!, { p: module.p, q: module.q, v: v3.zero(), w: v3.zero() });
        look(module.craft, thing, module.sets.map((s) => ({ part: s.of, at: { p: s.p, q: s.q } })));
      }
    }
    this.eachHome(ref, at, look);
    return out;
  }

  private eachHome(ref: FrameRef, at: Vec3, look: (craft: string, thing: FrameState, parts: Found['beside']) => void): void {
    // (Nobody in particular asks.)
    for (const craft of this.homesAbout('', ref, at)) {
      const thing = this.homeAt(craft, this.tick);
      if (thing !== null) look(craft, thing, this.island.deps.homes!.built(craft)!.parts.map((part) => ({ part, at: { p: part.pos, q: part.rot } })));
    }
  }

  /** The channels of a part's joints now. */
  channelsNow(f: Found): PartChannels | null {
    return this.channels(f, f.part, this.tick);
  }

  height(ref: FrameRef, at: Vec3): { ground: number; air: boolean } {
    const base = this.island.frames.base(this.body);
    const p = this.onBody(ref, at);
    if (p === null) return { ground: Infinity, air: false };
    const r = v3.len(p);
    const high = r - base.info.radius;
    const air = base.def.atmosphere !== null && high < base.def.atmosphere.simTop;
    if (this.ground === null) return { ground: Infinity, air };
    const sea = base.def.ocean ? base.seaLevel : -Infinity;
    const floor = this.known(ref, at) ? this.ground.height(v3.scale(p, 1 / r)) : this.ground.top;
    return { ground: high - Math.max(floor, sea), air };
  }

  /** Somebody of this size has room to stand there. */
  fits(ref: FrameRef, at: Vec3, up: Vec3, size: { r: number; h: number; step: number }): boolean {
    return this.walk(ref, at, at, up, size, () => false) === 'free';
  }

  /** Nothing solid lies between two places, but for what is about the second one. */
  sees(ref: FrameRef, from: Vec3, to: Vec3): boolean {
    const way = v3.sub(to, from);
    const long = v3.len(way) - THE_THING;
    if (long <= 0) return true;
    const u = v3.normalize(way);
    const mid = v3.addScaled(from, u, long / 2);
    const side = v3.anyOrthogonal(u);
    const other = v3.cross(u, side);
    Object.assign(trunk, { cx: mid.x, cy: mid.y, cz: mid.z, ax: u.x, ay: u.y, az: u.z, ux: side.x, uy: side.y, uz: side.z, wx: other.x, wy: other.y, wz: other.z, hh: long / 2, margin: SIGHT, bound: long / 2 + SIGHT });
    const half = (k: number): number => (Math.abs(k) * long) / 2 + SIGHT;
    const n = this.step.gather(ref, mid, { x: half(u.x), y: half(u.y), z: half(u.z) }, 4, met);
    for (let i = 0; i < n; i++) if (pieceDistance(met[i]!.piece, trunk, closest) < 0) return false;
    return true;
  }

  /** Whether somebody of this size gets from one place to another upright and in a line. 'leaf': all that is in the way is what `leaf` says is a door. */
  walk(ref: FrameRef, from: Vec3, to: Vec3, up: Vec3, size: { r: number; h: number; step: number }, leaf: (f: FrameRef) => boolean): 'free' | 'leaf' | 'blocked' {
    const { r } = size;
    const half = Math.max(0, (size.h - size.step - 2 * r) / 2);
    const way = v3.sub(to, from);
    const mid = v3.addScaled(v3.addScaled(from, way, 0.5), up, size.step + r + half);
    const side = v3.anyOrthogonal(up);
    const other = v3.cross(up, side);
    Object.assign(trunk, { ax: up.x, ay: up.y, az: up.z, ux: side.x, uy: side.y, uz: side.z, wx: other.x, wy: other.y, wz: other.z, hh: half, margin: r, bound: half + r });
    const reach = (k: number, along: number): number => Math.abs(k) * half + r + Math.abs(along) / 2;
    const n = this.step.gather(ref, mid, { x: reach(up.x, way.x), y: reach(up.y, way.y), z: reach(up.z, way.z) }, 4, met);
    // (So near to each other that nothing they would be stopped by lies between two of them.)
    const looks = Math.ceil(v3.len(way) / (r / 2));
    let doors = false;
    for (let k = 0; k <= looks; k++) {
      const x = v3.addScaled(mid, way, looks === 0 ? 0 : k / looks - 0.5);
      trunk.cx = x.x;
      trunk.cy = x.y;
      trunk.cz = x.z;
      for (let i = 0; i < n; i++) {
        if (pieceDistance(met[i]!.piece, trunk, closest) >= -SQUEEZE) continue;
        if (!leaf(met[i]!.frame)) return 'blocked';
        doors = true;
      }
    }
    return doors ? 'leaf' : 'free';
  }
}

/** How far a place (axes of the part) is outside the part: its form's envelope, or the drum its definition states. */
function outsideOf(part: PartRuntime, p: Vec3): number {
  const { form, bounds } = part.def;
  if (form) {
    const { min, max } = form.envelope;
    return Math.hypot(Math.max(min[0] - p.x, 0, p.x - max[0]), Math.max(min[1] - p.y, 0, p.y - max[1]), Math.max(min[2] - p.z, 0, p.z - max[2]));
  }
  return Math.hypot(Math.max(0, Math.hypot(p.x, p.z) - bounds.radius), Math.max(bounds.yMin - p.y, 0, p.y - bounds.yMax));
}
