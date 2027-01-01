/**
 * THE NEAR TIER ON THE CLIENT: what is near and not in the pilot's own island, as the socket states it. `nearSet` says once what each
 * is, where it came to rest and that it left; `near` samples what moves: a quantised pose against the reference orbit of its own
 * island (`nearOrigin`), or in the frame of what it stands on, and the thrust of each engine that burns.
 *
 * WHEN ONE IS DRAWN. What flies free is drawn at the viewer's tick, on from its newest sample by its conic and what pushes it: two ships
 * that meet must be seen at one instant. What stands, drives or lies on something is drawn in the past (./tracks.ts), between two
 * samples, on its frame as the frame is drawn now. Whatever flies close to something much larger that is drawn in the past is
 * drawn in the past with it: it may be about to land there, and nothing is known of a landing ahead of time. A thing that changes from
 * one to the other slides there, a quarter faster or slower than time.
 *
 * WHAT IS DRAWN. A sample names a vessel and carries no structure. `came` does: a vehicle as new, or a revision whose document is
 * asked for (./documents.ts). Until it is here the vessel is tracked and not drawn; one that was drawn already stays as it was until its
 * new document is here. So do two that docked, until the ship they are now is seen, and one that came apart, until its pieces are.
 * A stage is seen to fire when the structure says so, once. What stands on something that is not here yet, or no longer, is not drawn
 * either: it came to rest there, nothing more is said of it, and it is there again when its carrier is. Doors, wheels and flaps stand
 * where the same samples say (./pieces.ts).
 *
 * The set IS the session's `FarSet` for the view (`PresentedHost.far`): `find` and `sync` are the two calls the presenter makes, and a
 * near vessel is in the snapshot as an object outside the island, solid.
 */
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS, type DefLibrary } from '@/core/contracts/defs';
import type { FrameRef, FrameState, Motion } from '@/core/contracts/frames';
import { TICKS_PER_SECOND, type NearOriginMessage } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { NearMessage, NearSample, NearSetMessage } from '@/core/contracts/wire';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { NEAR_ACC_MAX, NEAR_COARSE, NEAR_FINE, NEAR_TURN_MAX, ofAttitude15, ofByte } from '@/net';
import { utOfTick } from '@/sim/clock';
import { ALOFT, FarSet, IslandEnv, type BodyFrames, type FarObject, type TerrainPolicy } from '@/sim/island';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit/kepler';
import { builtOf, revisionOf, seenOf } from '@/sim/settlement/structure';
import { assembleVessel, engineByThrust, eventPartId, partKeyOf, structureOf, throughAir, type CraftRuntime, type Vessel } from '@/sim/vessel';
import type { ClientCensus } from '../link/census';
import type { FrameTable } from '../link/frames';
import type { Handlers } from '../link/handlers';
import type { Documents } from './documents';
import type { Towns } from './towns';
import { DrawnFrames, partFrame, partOf, type Drawn, type PartDrawn } from './frames';
import { Pieces } from './pieces';
import { Delay, Eased, FADE_MOST, placed, slide, Track, within, type Sample } from './tracks';

/** The numbers of `UniverseRules.limits` that say how often a sample comes. */
export interface NearRates {
  nearRate: number;
  nearFarRate: number;
  deltaFarRateFloor: number;
}
/**
 * A vessel no sample has named for this long is no longer in the tier, ms: THREE PERIODS OF THE RATE ITS BAND IS SURE OF.
 * That is `deltaFarRateFloor` for both: the near band's own rate is what the session's budget may spare, and samples at the
 * floor are all there is while it does not (with less patience a ship in view would be gone and back with every sample,
 * and be nobody's target). A stall of 200 ms loses nobody, and a craft that left the tier under thrust is carried on its last
 * conic no longer than this.
 */
export function nearLostMs(limits: NearRates): { near: number; far: number } {
  const ms = (rate: number): number => (3 * 1000) / Math.max(Math.min(rate, limits.deltaFarRateFloor), 1e-3);
  return { near: ms(limits.nearRate), far: ms(limits.nearFarRate) };
}

type Band = 'near' | 'far';
/** What is drawn in the past is drawn at least and at most so far behind the server, s. */
const BEHIND = { least: 0.12, most: 0.33 } as const;
/** No vessel is pushed harder than this, m/s^2 (twenty g: an escape motor, a hard aerobraking; beyond it a sample's place is doubted, `NearSet.sampled`). */
const IMPLAUSIBLE_ACCELERATION = 200;
/** Below this speed against the turning body a vessel that is said to fly and burns nothing stands on it, m/s (the coarse grid resolves 1 m/s): its conic would take it into the ground before the next sample. */
const REST_SPEED = { near: 0.05, far: 1 } as const;
/** Within so many of its radii what flies near something so many times its own size goes by its time, and a little further out still does. */
const ABOUT = { within: 8, until: 10, larger: 2 } as const;
/** Things that stand on things that stand on things: so many deep and no more. */
const DEEP = 8;
/** What left stays in the picture no longer than this while something new is on its way that it may have become, ms. */
const BECOMES_MS = 1500;
/** No sample is later than the server's clock by more than the clocks are read apart, s: one that is was made on another clock. */
const READ_APART = 2;

/** What `nearSet` said of a vessel: its vehicle when it is one as new, the revision of its document, and whose its craft are. */
interface Came {
  vehicleId: string | null;
  revision: number;
  owners: readonly (string | null)[];
}

interface Thing {
  id: string;
  /** Null: it rests on something that is not here, and nobody knows where that is. */
  bodyId: string | null;
  band: Band;
  track: Track;
  /** What each of the last samples changed of the picture, the oldest first: every one fades by itself, however soon the next one comes. */
  eased: { change: Eased; atMs: number }[];
  /** So far behind the viewer it is drawn, s; it is on its way to where its kind belongs. */
  behind: number;
  slidMs: number;
  /** It flies near something that is drawn in the past. */
  about: boolean;
  heardMs: number;
  engines: readonly number[];
  flameout: boolean;
  /** The structure drawn (null: not here yet) as the view's object, and which of what the server told that is. */
  object: FarObject | null;
  built: string | null;
  pieces: Pieces;
  /** Never sampled: placed from the state it left the pilot's island with. */
  seeded: boolean;
  /** The last sample was set aside as implausible (the next one decides). */
  doubted: boolean;
  /** It stands where the server said it came to rest: nothing more is said of it until it moves or leaves. */
  resting: boolean;
  /** When the server said that it left, ms, while it is still drawn (`becomes`). */
  goneMs: number | null;
}

export interface NearStats {
  /** Vessels tracked, and those of them drawn (a structure is known). */
  tracked: number;
  drawn: number;
  /** Vessels sampled whose structure is not here (not drawn). */
  unknown: number;
  samples: number;
  /** Staging events shown (each once), and vessels dropped because no sample named them any more. */
  stagesShown: number;
  lost: number;
  /** Samples set aside because no engine could have brought the vessel where they said (`IMPLAUSIBLE_ACCELERATION`). */
  rejected: number;
}

/** What the server's word of a vessel is drawn with (`NearSet.statesAt`); `at`: the tick it is shown as it was at. */
export interface NearState {
  bodyId: string;
  r: Vec3;
  v: Vec3;
  q: Quat;
  at: number;
  burning: boolean;
  band: Band;
  drawn: boolean;
  rest: boolean;
  sampleTick: number;
}

export interface NearOptions {
  frames: BodyFrames;
  policy: TerrainPolicy;
  defs: DefLibrary;
  census: ClientCensus;
  limits: NearRates;
  now(): number;
  /** The server's tick now, and how fast its clock runs. */
  clock(): { serverTick: number; rate: number };
  table: FrameTable;
  documents: Documents;
  /** Where the parts of the pilot's own island are drawn. */
  own: PartDrawn;
  /** The towns, which stand and are drawn by their documents. */
  towns?: Towns;
}

const easedOnto = (t: Thing, m: Motion, nowMs: number): Motion => t.eased.reduce((at, { change }) => change.onto(at, nowMs), m);
const helmOf = (v: Vessel): CraftRuntime | undefined => v.crafts[v.helm.craft];
const throttleOf = (t: Thing): number => (t.engines.length === 0 ? 0 : t.engines.reduce((a, b) => a + b, 0) / t.engines.length);

export class NearSet extends FarSet {
  readonly handlers: Pick<Handlers, 'nearOrigin' | 'nearSet'> = { nearOrigin: (m) => this.origin(m), nearSet: (m) => this.set(m, this.o.now()) };
  /** Where every frame is drawn: the body, the pilot's own island, and what is near. */
  readonly places: DrawnFrames;
  private readonly origins = new Map<number, { bodyId: string; orbit: Orbit; tick: number; r: Vec3; v: Vec3 }>();
  private readonly things = new Map<string, Thing>();
  private readonly stagesShown = new Set<string>();
  /** What the server said once of each. */
  private readonly told = new Map<string, Came>();
  /** What a document that arrived showed, until the picture takes it with the next samples. */
  private shown: SimEvent[] = [];
  private delays: Record<Band, Delay>;
  private readonly heardTick: Record<Band, number> = { near: -Infinity, far: -Infinity };
  private inIsland: (vesselId: string) => boolean = () => false;
  private deep = 0;
  private order = 0;
  private samples = 0;
  private lost = 0;
  private rejected = 0;
  /** The vehicles in the order the wire counts them in. */
  private readonly vehicles: readonly string[];
  /** How long a vessel stays in the picture without a sample, per band, ms (`nearLostMs` of the rules in force). */
  private lostMs: { near: number; far: number };
  /** Changes whenever the list of drawn vessels may have changed. */
  serial = 0;

  constructor(private readonly o: NearOptions) {
    super(o.frames, { event: () => undefined, removed: () => undefined }, { policy: o.policy, id: 'near' });
    this.lostMs = nearLostMs(o.limits);
    this.delays = delaysOf(o.limits);
    this.vehicles = Object.keys(o.defs.vehicles).sort();
    this.places = new DrawnFrames(o.frames, [(ref) => this.fixedOn(ref), (ref) => this.partDrawn(ref)]);
  }

  /** The rules document changed (a `rules` message): the bands' rates are read again. */
  rates(limits: NearRates): void {
    this.lostMs = nearLostMs(limits);
    this.delays = delaysOf(limits);
  }

  // ------------------------------------------------------------------------------ the view's two calls

  override find(vesselId: string): FarObject | null {
    const t = this.things.get(vesselId);
    return t !== undefined && this.isPlaced(t) ? t.object : null;
  }

  /** The vessel as it is drawn at the viewer's tick. */
  override sync(o: FarObject, tick: number): void {
    const t = this.things.get(o.vessel.id);
    if (!t || t.object !== o) return;
    this.places.tick = tick;
    this.name(t);
    const s = this.drawnMotion(t);
    if (s === null) return;
    const v = o.vessel;
    v.r = s.p;
    v.v = s.v;
    v.q = s.q;
    v.w = s.w;
    t.pieces.show(this.shownAt(t));
    v.age = Math.max(0, (tick - o.bornTick) / TICKS_PER_SECOND);
    // (The server tells where it is and what its engines give, and nothing of the air: that is the body's own, wherever it is drawn.)
    const passed = Math.max(0, tick - o.reducedTick) / TICKS_PER_SECOND;
    o.reducedTick = tick;
    o.bodyId = t.bodyId!;
    throughAir(v, this.envOf(o, utOfTick(tick)));
    for (const e of structureOf(v).fitted.engine) engineByThrust(e, v.aero.pressure, passed);
  }

  // ------------------------------------------------------------------------------ where each is drawn

  /** Whether it belongs in the past: whatever something carries, and what flies about such a thing. */
  private past(t: Thing): boolean {
    return t.about || t.track.newest?.ref.kind !== 'orbit';
  }

  /** So far behind the viewer a thing like this belongs, s: the viewer's own lead over the server, and what its stream is late by. */
  private due(t: Thing): number {
    if (!this.past(t)) return 0;
    const { serverTick, rate } = this.o.clock();
    const lead = rate > 0 ? (this.places.tick - serverTick) / (TICKS_PER_SECOND * rate) : 0;
    return Math.max(0, lead + this.delays[t.band].seconds(this.o.now()));
  }

  /** The tick a thing is shown at: the viewer's, less what it is behind by now. */
  private shownAt(t: Thing): number {
    const now = this.o.now();
    t.behind = slide(t.behind, this.due(t), (now - t.slidMs) / 1000);
    t.slidMs = now;
    const { rate } = this.o.clock();
    const newest = t.track.newest!;
    // (Time is too fast to be seen going by: what is carried stands where it was last said to be.)
    if (rate > WARP_LEVELS[MAX_PHYSICS_WARP_INDEX]! && newest.ref.kind !== 'orbit') return newest.tick;
    return this.places.tick - t.behind * TICKS_PER_SECOND * rate;
  }

  /** Where its samples have it now, on the frames as they are drawn, in the axes of its body; null: nobody knows where its frame is. */
  private motion(t: Thing): Motion | null {
    // (What it stood on a moment ago may be out of sight already: then it is where it was last said to be.)
    return this.motionAt(t, this.shownAt(t)) ?? this.motionAt(t, t.track.newest!.tick);
  }

  private motionAt(t: Thing, at: number): Motion | null {
    const s = t.track.at(at, (ref, tick) => this.frameAt(ref, tick));
    if (s === null) return null;
    const on = this.places.drawn(s.ref);
    if (on === null) return null;
    t.bodyId = on.bodyId;
    if (s.ref.kind !== 'orbit') return placed(on.state, s.m);
    // (Shown as it was over the ground then: beside what stands on the ground, which has turned on since.)
    return at === this.places.tick ? s.m : placed(this.places.bodyAt(on.bodyId, this.places.tick), within(this.places.bodyAt(on.bodyId, at), s.m));
  }

  private drawnMotion(t: Thing): Motion | null {
    if (this.deep >= DEEP) return null;
    this.deep++;
    try {
      const m = this.motion(t);
      return m === null ? null : easedOnto(t, m, this.o.now());
    } finally {
      this.deep--;
    }
  }

  /** Whether what it was last said to be on is here, and what that is on. */
  private isPlaced(t: Thing, deep = 0): boolean {
    const ref = t.track.newest?.ref;
    if (ref?.kind !== 'part') return ref !== undefined;
    if (this.fixedOn(ref) !== null) return true;
    const carrier = deep < DEEP ? this.carrierOf(ref) : null;
    return carrier !== null && partOf(carrier.object!.vessel, ref) !== undefined && this.isPlaced(carrier, deep + 1);
  }

  /** A part of what is not of this tier: of the pilot's own island, or of a town. */
  private fixedOn(ref: Extract<FrameRef, { kind: 'part' }>): Drawn | null {
    return this.o.own(ref) ?? this.o.towns?.placeOf(ref, this.places) ?? null;
  }

  private carrierOf(ref: Extract<FrameRef, { kind: 'part' }>): Thing | null {
    for (const t of this.things.values()) if (t.object?.vessel.crafts.some((c) => c.craftId === ref.craft)) return t;
    return null;
  }

  /** Where a part of something near is drawn. */
  private partDrawn(ref: Extract<FrameRef, { kind: 'part' }>): Drawn | null {
    const t = this.carrierOf(ref);
    const m = t === null ? null : this.drawnMotion(t);
    const state = m === null ? null : partFrame(t!.object!.vessel, ref, m, this.places.tick);
    return state === null ? null : { bodyId: t!.bodyId!, state };
  }

  /** Where a frame truly was at a tick, as well as its samples say: two of them are compared at one instant when somebody goes from one to the other. */
  private frameAt(ref: FrameRef, tick: number): FrameState | null {
    const t = ref.kind === 'part' && this.fixedOn(ref) === null ? this.carrierOf(ref) : null;
    if (t === null || this.deep >= DEEP) return this.places.near(ref, tick);
    this.deep++;
    try {
      const m = this.trueAt(t, tick);
      return m === null ? null : partFrame(t.object!.vessel, ref as Extract<FrameRef, { kind: 'part' }>, m, tick);
    } finally {
      this.deep--;
    }
  }

  /** Where it was at a tick by its samples, and not as it is drawn. */
  private trueAt(t: Thing, tick: number): Motion | null {
    const s = t.track.at(tick, (ref, at) => this.frameAt(ref, at));
    const on = s === null ? null : this.frameAt(s.ref, tick);
    return on === null ? null : placed(on, s!.m);
  }

  // ---------------------------------------------------------------------------------- what the socket says

  origin(m: NearOriginMessage): void {
    this.origins.set(m.island, { bodyId: m.bodyId, orbit: makeOrbit(m.bodyId, this.o.frames.info(m.bodyId).mu, m.r, m.v, utOfTick(m.tick)), tick: m.tick, r: m.r, v: m.v });
  }

  /** A place in a frame of the session's table, and the body it is about (null: its craft is not in view); null: a frame that was not told. */
  private on(frame: number, p: Vec3): { bodyId: string | null; ref: FrameRef; p: Vec3 } | null {
    const ref = this.o.table.ref(frame);
    return ref === null ? null : { bodyId: ref.kind === 'part' ? (this.places.drawn(ref)?.bodyId ?? null) : ref.body, ref, p: v3.add(this.o.table.anchor(frame) ?? v3.zero(), p) };
  }

  /** What is said once: who is near and what it is, where it came to rest, who left. */
  set(m: NearSetMessage, nowMs: number): void {
    for (const e of m.entries) {
      if (e.is === 'gone') {
        this.told.delete(e.id);
        this.o.towns?.gone(e.id);
        this.o.documents.forget('structure', e.id);
        const t = this.things.get(e.id);
        if (t === undefined) continue;
        t.goneMs = nowMs;
        if (!this.becomes(t, nowMs)) this.leaves(t);
      } else if (e.is === 'came') {
        if (e.what !== 'vessel') {
          this.o.towns?.came(e.id, e.revision);
          continue;
        }
        const came = { vehicleId: e.vehicle > 0 ? (this.vehicles[e.vehicle - 1] ?? null) : null, revision: e.revision, owners: e.rights?.map((x) => x.owner) ?? [] };
        this.told.set(e.id, came);
        const t = this.things.get(e.id);
        if (t) t.goneMs = null;
        // (Said again when a craft changes hands.)
        t?.object?.vessel.crafts.forEach((c, i) => (c.ownerId = came.owners[i] ?? null));
        if (t) this.structure(t, m.tick);
        // (Asked for before it is seen: its first sample is on its way.)
        else if (came.revision !== 0) this.o.documents.need('structure', e.id, came.revision);
      } else {
        // (Said once: it is kept even while what it is on is still on its way.)
        const at = this.on(e.frame, e.p);
        if (at === null) continue;
        const held = this.things.get(e.id);
        const t = this.heard(e.id, at.bodyId, { tick: Math.max(m.tick, this.knownAt(held) + 1), ref: at.ref, p: at.p, q: e.q, v: v3.zero(), w: v3.zero(), rests: true }, nowMs, held?.band ?? 'near');
        t.resting = true;
        t.engines = [];
        this.structure(t, m.tick);
        if (e.channels !== null) t.pieces.hear(this.asTold(t), e.channels, m.tick);
      }
    }
  }

  /** Where a sample has its vessel; null when that cannot be read yet. */
  private read(s: NearSample, band: Band, tick: number): { bodyId: string; sample: Sample; r: Vec3 | null } | null {
    const q = quat.identity();
    if (s.supported) {
      const a = s.supported;
      ofAttitude15(a, q);
      const at = this.on(a.frame, { x: a.px / 1000, y: a.py / 1000, z: a.pz / 1000 });
      if (at === null || at.bodyId === null) return null;
      const turn = (n: number): number => ofByte(n, NEAR_TURN_MAX);
      return { bodyId: at.bodyId, sample: { tick, ref: at.ref, p: at.p, q, v: { x: a.vx / 100, y: a.vy / 100, z: a.vz / 100 }, w: { x: turn(a.tx), y: turn(a.ty), z: turn(a.tz) } }, r: null };
    }
    const a = s.arc;
    const origin = a ? this.origins.get(a.island) : undefined;
    // (A sample whose origin has not come is of an island the session was not told of: the reliable origin precedes it on every gateway.)
    // A SAMPLE OLDER THAN THE ORIGIN HELD WAS MADE AGAINST THE ORIGIN BEFORE IT: an origin is made at the tick it is first used at, a
    // sample can wait in the gateway's budget while the reliable origin passes it, and read against the wrong orbit it stands where
    // the two orbits differ.
    if (!a || !origin || tick < origin.tick) return null;
    const { bodyId } = origin;
    const { mu, spin } = this.o.frames.info(bodyId);
    const ut = utOfTick(tick);
    const at = origin.tick === tick ? origin : propagate(origin.orbit, ut);
    const grid = band === 'far' ? NEAR_COARSE : NEAR_FINE;
    const r = { x: at.r.x + a.px / grid, y: at.r.y + a.py / grid, z: at.r.z + a.pz / grid };
    const v = { x: at.v.x + a.vx / grid, y: at.v.y + a.vy / grid, z: at.v.z + a.vz / grid };
    ofAttitude15(a, q);
    if (a.thrust.length === 0 && v3.dist(v, v3.cross(spin, r)) < REST_SPEED[band]) return { bodyId, r, sample: standing(this.places.bodyAt(bodyId, tick), bodyId, tick, r, q) };
    const push = a.ax === 0 && a.ay === 0 && a.az === 0 ? null : { x: ofByte(a.ax, NEAR_ACC_MAX), y: ofByte(a.ay, NEAR_ACC_MAX), z: ofByte(a.az, NEAR_ACC_MAX) };
    return { bodyId, r, sample: { tick, ref: { kind: 'orbit', body: bodyId }, p: r, q, v, w: null, orbit: makeOrbit(bodyId, mu, r, v, ut), push } };
  }

  /**
   * One band of the tier at `nowMs`, the viewer standing at `viewerTick`. `inIsland`: the vessels of the pilot's
   * own island (the replica draws those). Returns what is to be shown of stages and engines, each once.
   */
  band(m: NearMessage, nowMs: number, viewerTick: number, inIsland: (vesselId: string) => boolean): SimEvent[] {
    this.places.tick = viewerTick;
    this.inIsland = inIsland;
    // (It waited on the way while its clock was left.)
    if (this.isToCome(m.tick)) return [];
    if (this.isToCome(this.heardTick[m.band])) this.heardTick[m.band] = -Infinity;
    const { serverTick, rate } = this.o.clock();
    // (While all of a band rests nobody sends: that silence is no lateness.)
    if (rate > 0 && Number.isFinite(this.heardTick[m.band]) && this.isMoving(m.band)) this.delays[m.band].note((serverTick - this.heardTick[m.band]) / (TICKS_PER_SECOND * rate), nowMs);
    this.heardTick[m.band] = Math.max(this.heardTick[m.band], m.tick);
    const fresh: Thing[] = [];
    for (const s of m.vessels) {
      const at = this.read(s, m.band, m.tick);
      if (at === null) continue;
      this.samples++;
      let t = this.things.get(s.id);
      if (t && !t.seeded && m.tick < this.knownAt(t)) continue;
      const doubted = t !== undefined && at.r !== null && this.implausible(t, at.bodyId, at.r, m.tick, m.band);
      if (doubted) this.rejected++;
      else {
        if (t === undefined) fresh.push((t = this.heard(s.id, at.bodyId, at.sample, nowMs, m.band)));
        // (What stands is told at the slower rate, however near it is.)
        else this.heard(s.id, at.bodyId, at.sample, nowMs, at.sample.rests ? 'far' : m.band);
        t.resting = false;
      }
      t!.doubted = doubted;
      t!.heardMs = nowMs;
      // (What it says of the engines is no place: that is taken either way.)
      t!.flameout = s.flameout;
      t!.engines = (s.arc?.thrust ?? []).map((x) => x / 65535);
      this.structure(t!, m.tick);
      if (s.channels !== null) t!.pieces.hear(this.asTold(t!), s.channels, m.tick);
      this.engines(t!, m.tick);
    }
    this.gather();
    // (Whoever is seen for the first time is seen in its own time at once.)
    for (const t of fresh) t.behind = this.due(t);
    const events = this.shown;
    this.shown = [];
    return events;
  }

  /** Whether a vessel is about, by the last the server said of it, drawn or not. */
  isAbout(vesselId: string): boolean {
    return this.told.has(vesselId) || this.things.has(vesselId);
  }

  /**
   * Whether a tick is still to come by the server's clock. WHOEVER COMES HOME GOES BACK IN TIME, and so does whoever looks on with
   * them: what was heard until then is of a later time. It says nothing of now, and what is said now goes before it.
   */
  private isToCome(tick: number): boolean {
    const { serverTick, rate } = this.o.clock();
    return tick > serverTick + READ_APART * TICKS_PER_SECOND * Math.max(1, rate);
  }

  /** The newest tick a thing is known at; -Infinity: nothing is known of it on this clock. */
  private knownAt(t: Thing | undefined): number {
    const tick = t?.track.newest?.tick ?? -Infinity;
    return this.isToCome(tick) ? -Infinity : tick;
  }

  /** How late what moves nearby is heard of, s: who draws all of it in the past stands so far behind the server. */
  lateness(): number {
    return this.delays.near.seconds(this.o.now());
  }

  private isMoving(band: Band): boolean {
    for (const t of this.things.values()) if (t.band === band && !t.resting && !t.seeded) return true;
    return false;
  }

  /**
   * A PLACE NO ENGINE CAN HAVE REACHED IS NOT TAKEN AT ITS WORD. Between two samples a vessel leaves the conic of the older one by what
   * its engines and the air did in that time, never by more than `IMPLAUSIBLE_ACCELERATION` allows. A sample further off than that
   * states another instant than it says. It is set aside ONCE: when the next sample says the same, the track was the one that was
   * wrong, and it is taken.
   */
  private implausible(t: Thing, bodyId: string, r: Vec3, tick: number, band: Band): boolean {
    const newest = t.track.newest;
    if (newest === null || t.seeded || t.doubted || t.bodyId !== bodyId || tick <= newest.tick) return false;
    const was = this.trueAt(t, tick);
    if (was === null) return false;
    const dt = (tick - newest.tick) / TICKS_PER_SECOND;
    return v3.dist(r, was.p) > 0.5 * IMPLAUSIBLE_ACCELERATION * dt * dt + (band === 'far' ? 4 : 0.5);
  }

  /** A sample more of a thing: it goes on from where it is drawn. */
  private heard(id: string, bodyId: string | null, s: Sample, nowMs: number, band: Band): Thing {
    let t = this.things.get(id);
    if (t === undefined) {
      this.things.set(id, (t = newThing(id, bodyId, band, nowMs)));
      this.serial++;
    }
    const goesOn = bodyId !== null && t.bodyId === bodyId && this.knownAt(t) > -Infinity;
    const drawn = goesOn ? this.drawnMotion(t) : null;
    if (!goesOn) {
      t.track.clear();
      t.eased = [];
    }
    t.bodyId = bodyId;
    t.band = band;
    t.heardMs = nowMs;
    t.seeded = false;
    t.resting = false;
    t.goneMs = null;
    t.track.add(s);
    const right = drawn === null ? null : this.motion(t);
    if (drawn !== null && right !== null) {
      t.eased = t.eased.filter((e) => nowMs - e.atMs < FADE_MOST);
      const change = new Eased();
      change.from(drawn, easedOnto(t, right, nowMs), nowMs);
      t.eased.push({ change, atMs: nowMs });
    }
    return t;
  }

  /** Which of those that fly are about something large that is drawn in the past, by where each was last said to be. */
  private gather(): void {
    const flying: Thing[] = [];
    const large: { p: Vec3; radius: number }[] = [];
    for (const t of this.things.values()) {
      const newest = t.track.newest;
      if (newest === null) continue;
      if (newest.ref.kind === 'orbit') flying.push(t);
      else {
        const at = this.drawnMotion(t);
        if (at !== null) large.push({ p: at.p, radius: this.radiusOf(t) });
      }
    }
    for (const t of flying) {
      const at = large.length === 0 ? null : this.drawnMotion(t);
      const own = this.radiusOf(t);
      const reach = t.about ? ABOUT.until : ABOUT.within;
      t.about = at !== null && large.some((x) => x.radius >= ABOUT.larger * own && x.radius > 0 && v3.dist(x.p, at.p) < reach * x.radius);
    }
  }

  private radiusOf(t: Thing): number {
    return t.object ? structureOf(t.object.vessel).boundingRadius : (this.o.census.relevantEntry(t.id)?.radius ?? 0);
  }

  /** A vessel left the pilot's island as the replica held it (`Departure`, reason 'left'): its structure is known and it stays in view where it was until a sample names it. */
  know(vessel: Vessel, bodyId: string, tick: number, nowMs: number): void {
    const borne = vessel.hold !== null || vessel.contact.waterSubmersion > 0 || vessel.airborneTime <= ALOFT;
    vessel.hold = null;
    let t = this.things.get(vessel.id);
    if (t === undefined || t.seeded) {
      const { mu, spin } = this.o.frames.info(bodyId);
      const { r, v, q } = vessel;
      const stands = v3.dist(v, v3.cross(spin, r)) < REST_SPEED.near;
      const ground = this.places.bodyAt(bodyId, tick);
      // (Whichever band names it first: it is given the slower band's time to be named.)
      t = newThing(vessel.id, bodyId, 'far', nowMs);
      t.seeded = true;
      // (What floats or rolls goes on as it went, and does not fall.)
      if (stands) t.track.add(standing(ground, bodyId, tick, r, q));
      else if (borne) t.track.add({ tick, ref: { kind: 'body', body: bodyId }, ...within(ground, { p: r, q, v, w: vessel.w }) });
      else t.track.add({ tick, ref: { kind: 'orbit', body: bodyId }, p: r, q, v, w: null, orbit: makeOrbit(bodyId, mu, r, v, utOfTick(tick)) });
      this.things.set(vessel.id, t);
    }
    // (Sampled already, while it was still the island's: the samples keep its place, the island's vessel is its structure.)
    t.object = this.objectOf(vessel, bodyId, tick);
    t.goneMs = null;
    const came = this.told.get(vessel.id);
    t.built = came && this.isAs(vessel, came) ? nameOf(came) : null;
    if (t.built !== null) t.pieces.read(vessel);
    this.serial++;
  }

  private objectOf(vessel: Vessel, bodyId: string | null, tick: number): FarObject {
    return { vessel, bodyId: bodyId ?? '', tier: 'reduced', orbit: null, railsEvent: null, reducedTick: tick, bornTick: tick - Math.round(vessel.age * TICKS_PER_SECOND), revision: 0, controllable: false, env: new IslandEnv(this.o.frames.terrain, null), removed: false, waiting: false, order: this.order++, resting: false, ground: false };
  }

  // ------------------------------------------------------------------------------------- the structure

  private isAs(vessel: Vessel, came: Came): boolean {
    return came.revision !== 0 && revisionOf(seenOf(vessel, this.o.defs)) === came.revision;
  }

  /** A document is here: whatever waited for it is built. */
  arrived(vesselId: string): void {
    const t = this.things.get(vesselId);
    if (t === undefined) return;
    this.structure(t, t.track.newest?.tick ?? this.places.tick);
    this.engines(t, t.track.newest?.tick ?? this.places.tick);
  }

  /** The structure of a thing when it is the one the server last told of; null: that one is still on its way. */
  private asTold(t: Thing): Vessel | null {
    const came = this.told.get(t.id);
    return came !== undefined && t.built === nameOf(came) ? t.object!.vessel : null;
  }

  /** The structure the server says a thing has, if it is another than the one drawn and is here; and the stages it shows were fired. */
  private structure(t: Thing, tick: number): void {
    const came = this.told.get(t.id);
    if (came === undefined || t.built === nameOf(came)) return;
    // (It came out of the pilot's own island: often there is nothing to ask for.)
    if (t.object !== null && t.built === null && this.isAs(t.object.vessel, came)) {
      t.built = nameOf(came);
      t.pieces.read(t.object.vessel);
      return;
    }
    const made = this.build(t.id, came);
    if (made === null) return;
    const old = t.object;
    t.built = nameOf(came);
    t.object = { ...this.objectOf(made, t.bodyId, tick), ...(old ? { revision: old.revision + 1, order: old.order, bornTick: old.bornTick } : {}) };
    this.serial++;
    t.pieces.read(made);
    if (this.isPlaced(t)) this.takeIn(t, made);
    if (old === null) return;
    takeOver(old.vessel, made);
    const helm = helmOf(made);
    const before = old.vessel.crafts.find((c) => c.craftId === helm?.craftId)?.nextStage ?? Infinity;
    for (let i = before; helm !== undefined && i < helm.nextStage; i++) {
      const key = `${t.id}#${i}`;
      if (this.stagesShown.has(key)) continue;
      this.stagesShown.add(key);
      if (!this.inIsland(t.id)) this.shown.push({ type: 'stageFired', ut: utOfTick(tick), vesselId: t.id, stageIndex: i, label: helm.vehicle.stages[i]?.label ?? '' });
    }
  }

  /** What is a part of this one from here on is seen in it: the ships that docked. */
  private takeIn(t: Thing, made: Vessel): void {
    const crafts = new Set(made.crafts.map((c) => c.craftId));
    const parts = new Set(made.parts.map((_, i) => partKeyOf(made, i)));
    for (const x of this.things.values()) {
      const was = x.object?.vessel;
      if (x !== t && was?.crafts.every((c) => crafts.has(c.craftId)) && was.parts.every((_, i) => parts.has(partKeyOf(was, i)))) this.leaves(x);
    }
  }

  /** Whether a thing that is said to have left may be something that is on its way here now, and is not the pilot's own by now. */
  private becomes(t: Thing, nowMs: number): boolean {
    const vessel = t.object?.vessel;
    if (vessel === undefined || nowMs - t.goneMs! > BECOMES_MS) return false;
    const first = vessel.parts[0]!;
    if (this.o.own({ kind: 'part', craft: vessel.crafts[first.craft]!.craftId, part: first.instanceId }) !== null) return false;
    for (const [id, came] of this.told) if (came.revision !== 0 && !this.things.get(id)?.object) return true;
    return false;
  }

  private leaves(t: Thing): void {
    this.things.delete(t.id);
    this.serial++;
  }

  private build(id: string, came: Came): Vessel | null {
    let made: Vessel;
    try {
      if (came.revision === 0) {
        if (came.vehicleId === null) return null;
        made = assembleVessel(this.o.defs, came.vehicleId, { craft: { craftId: id } });
      } else {
        const doc = this.o.documents.structure(id, came.revision);
        if (doc === null) return null;
        made = builtOf(id, doc, this.o.defs);
      }
    } catch {
      // (What this library cannot make stays undrawn and is counted.)
      return null;
    }
    made.crafts.forEach((c, i) => (c.ownerId = came.owners[i] ?? null));
    return made;
  }

  /** Its name, which may come after the vessel itself. */
  private name(t: Thing): void {
    const name = this.o.census.nameOf(t.id);
    const vessel = t.object?.vessel;
    if (!name || !vessel || vessel.name === name) return;
    vessel.name = name;
    if (vessel.crafts.length === 1) vessel.crafts[0]!.name = name;
  }

  /** What a sample says of the engines, on the structure drawn: the engines that are armed burn as they are told, in the order of the parts, or not at all. */
  private engines(t: Thing, tick: number): void {
    const vessel = t.object?.vessel;
    if (!vessel) return;
    vessel.throttle = throttleOf(t);
    const ut = utOfTick(tick);
    const told = !this.inIsland(t.id);
    let burning = 0;
    for (const p of vessel.parts) {
      for (let i = 0; i < p.modules.length; i++) {
        const ms = p.modules[i]!;
        const md = p.def.modules[i]!;
        if (ms.type !== 'engine' || md.type !== 'engine') continue;
        const level = ms.active && !ms.flameout ? (t.engines[burning++] ?? 0) : 0;
        if (level > 0 && !(ms.throttleActual > 0)) {
          ms.ignitionAge = 0;
          ms.shutdownAge = -1;
          if (told) this.shown.push({ type: 'engineIgnition', ut, vesselId: vessel.id, partId: eventPartId(vessel, p) });
        } else if (level === 0 && ms.throttleActual > 0) {
          ms.shutdownAge = 0;
          if (told) this.shown.push({ type: 'engineShutdown', ut, vesselId: vessel.id, partId: eventPartId(vessel, p), flameout: t.flameout });
        }
        ms.throttleActual = level;
        ms.thrust = level * md.thrustVac;
      }
    }
  }

  // --------------------------------------------------------------------------------------- the list

  /** The vessels drawn, oldest first, without those of the pilot's own island. */
  drawn(inIsland: (vesselId: string) => boolean): Vessel[] {
    const out: FarObject[] = [];
    for (const t of this.things.values()) if (t.object && !inIsland(t.id) && this.isPlaced(t)) out.push(t.object);
    return out.sort((a, b) => a.order - b.order).map((o) => o.vessel);
  }

  /**
   * The server says anew what is near, from nothing: with every island it sends, and to a socket that came back. It has forgotten
   * what it told before, so it will not say either that something left: what rests here and is not named again is dropped like
   * whatever is sampled no more.
   */
  saidAnew(nowMs: number): void {
    this.o.towns?.saidAnew();
    this.told.clear();
    for (const t of this.things.values()) {
      if (!t.resting) continue;
      t.resting = false;
      t.heardMs = nowMs;
    }
  }

  /**
   * Drop what no sample names any more, at `nowMs`. What the server said is here stays until it says that it left: how often it is
   * sampled is what the line had room for. True when the list changed.
   */
  prune(nowMs: number): boolean {
    this.o.towns?.prune();
    let changed = false;
    for (const [id, t] of this.things) {
      if (t.goneMs !== null) {
        if (this.becomes(t, nowMs)) continue;
      } else {
        if (t.resting || (this.told.has(id) && !t.seeded) || nowMs - t.heardMs <= this.lostMs[t.band]) continue;
        this.lost++;
      }
      this.things.delete(id);
      this.o.documents.forget('structure', id);
      changed = true;
    }
    if (changed) this.serial++;
    return changed;
  }

  /** The state every tracked vessel is drawn with at the viewer's tick, and the tick that shows (the tests compare it with the server's at that one). */
  statesAt(tick: number): Map<string, NearState> {
    this.places.tick = tick;
    const out = new Map<string, NearState>();
    for (const t of this.things.values()) {
      const s = this.drawnMotion(t);
      if (s === null) continue;
      const newest = t.track.newest!;
      out.set(t.id, { bodyId: t.bodyId!, r: s.p, v: s.v, q: s.q, at: this.shownAt(t), burning: t.engines.length > 0, band: t.band, drawn: t.object !== null, rest: newest.ref.kind !== 'orbit', sampleTick: newest.tick });
    }
    return out;
  }

  /** What is known of a vessel's stages and engines; null when it is not tracked. */
  enginesOf(vesselId: string): { stage: number; burning: boolean; flameout: boolean; throttle: number; heardMs: number } | null {
    const t = this.things.get(vesselId);
    return t ? { stage: (t.object && helmOf(t.object.vessel)?.nextStage) ?? 0, burning: t.engines.length > 0, flameout: t.flameout, throttle: throttleOf(t), heardMs: t.heardMs } : null;
  }

  get stats(): NearStats {
    let drawn = 0;
    for (const t of this.things.values()) if (t.object) drawn++;
    return { tracked: this.things.size, drawn, unknown: this.things.size - drawn, samples: this.samples, stagesShown: this.stagesShown.size, lost: this.lost, rejected: this.rejected };
  }

  /** A new session, or the end of this one: nothing of the tier is held (the staging events shown stay shown). */
  clear(): void {
    this.o.towns?.saidAnew();
    if (this.things.size > 0) this.serial++;
    this.things.clear();
    this.origins.clear();
    this.told.clear();
    this.shown = [];
    this.heardTick.near = this.heardTick.far = -Infinity;
  }
}

/** The word of the server a structure was built by. */
const nameOf = (came: Came): string => (came.revision === 0 ? `new ${came.vehicleId}` : `${came.revision}`);

const delaysOf = (limits: NearRates): Record<Band, Delay> => ({
  near: new Delay(BEHIND.least, BEHIND.most),
  // (Between two samples of the slower band there is more time than that.)
  far: new Delay(BEHIND.least, BEHIND.most + 1 / Math.max(limits.nearFarRate, 1e-3)),
});

function newThing(id: string, bodyId: string | null, band: Band, nowMs: number): Thing {
  return { id, bodyId, band, track: new Track(), eased: [], behind: 0, slidMs: nowMs, about: false, heardMs: nowMs, engines: [], flameout: false, object: null, built: null, pieces: new Pieces(), seeded: false, doubted: false, resting: false, goneMs: null };
}

/** The sample of something that stands on the turning body `ground`, from where it is in space. */
function standing(ground: FrameState, bodyId: string, tick: number, r: Vec3, q: Quat): Sample {
  const at = within(ground, { p: r, q, v: v3.zero(), w: v3.zero() });
  return { tick, ref: { kind: 'body', body: bodyId }, p: at.p, q: at.q, v: v3.zero(), w: v3.zero(), rests: true };
}

/** What a picture has of the engines goes on where the same engines are in the new structure: they did not go out while it was built. */
function takeOver(old: Vessel, made: Vessel): void {
  for (const p of made.parts) {
    const was = old.parts.find((x) => x.instanceId === p.instanceId && old.crafts[x.craft]!.craftId === made.crafts[p.craft]!.craftId);
    if (was === undefined || was.def !== p.def) continue;
    p.modules.forEach((m, i) => {
      const before = was.modules[i]!;
      if (m.type !== 'engine' || before.type !== 'engine') return;
      m.throttleActual = before.throttleActual;
      m.thrust = before.thrust;
      m.ignitionAge = before.ignitionAge;
      m.shutdownAge = before.shutdownAge;
    });
  }
}
