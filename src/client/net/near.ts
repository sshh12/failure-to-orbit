/**
 * THE NEAR TIER ON THE CLIENT: what is near and not in the pilot's own island, as the socket states it. `nearSet` says once
 * what each is, where it came to rest and that it left; `near` samples what moves: a quantised pose against the reference orbit
 * of its own island (`nearOrigin`), or in the frame of what it stands on, and the thrust of each engine that burns.
 *
 * HOW ONE IS DRAWN. Every sample is an osculating conic (the Kepler orbit through the sampled state about
 * its body), or, for a vessel that stands on its body, a place fixed to the body. The vessel is drawn AT THE
 * VIEWER'S TICK on a blend of two of them: the motion it was drawn on when the newest sample arrived and the
 * newest sample's, the weight going over in 150 ms of real time from the arrival. So a coasting craft is
 * drawn exactly (every sample is the same conic), a thrusting one lags by what its engines did since the
 * sample, and no sample ever moves the picture in one frame. (13.5 says "blending between the osculating
 * conics of consecutive samples with a 150 ms delay": the delay here is counted from the ARRIVAL of the
 * newer sample, whatever the link's latency, which is what keeps the picture continuous on every link.)
 *
 * WHAT IS DRAWN. A sample names a vessel and carries no structure. The structure is, in this order: the vessel as it left the
 * pilot's own island (`know`: a spent stage that leaves the island is the very object the replica held); a piece the client made
 * itself when it showed the staging of a vessel it holds (ids are a function of ids: src/sim/vessel/ids.ts); the vehicle the
 * server named, or the piece of it with the sampled id. A vessel whose structure cannot be made is tracked and not drawn
 * (`NearStats.unknown`).
 *
 * STAGING. No sample states a stage: a structure has fired the fewest stages that account for the engines that burn and the
 * pieces that are named (`stageOf`), and when it is first seen the size its entry of the relevant set states (`build`). Each is told ONCE (`stageFired`, per vessel and stage, for the life of the session). The
 * structure follows when the server names a piece of that stage (or at once when the stage separates nothing): until then the
 * stack is drawn whole, as the server still has it (clamps release seconds after the ignition that fired their stage).
 *
 * The set IS the session's `FarSet` for the view (`PresentedHost.far`): `find` and `sync` are the two calls
 * the presenter makes, and a near vessel is in the snapshot as an object outside the island, solid.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type NearOriginMessage } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { NearMessage, NearSetMessage } from '@/core/contracts/wire';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { NEAR_COARSE, NEAR_FINE, ofAttitude15 } from '@/net';
import { utOfTick } from '@/sim/clock';
import { FarSet, IslandEnv, type BodyFrames, type FarObject, type TerrainPolicy } from '@/sim/island';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit/kepler';
import { assembleVessel, computeMassProps, eventPartId, launchedCraftId, parseSoloId, splitForStage, structureOf, type Vessel } from '@/sim/vessel';
import type { ClientCensus } from './census';
import { FrameTable } from './frames';
import type { Handlers } from './handlers';

/** The blend from the drawn motion to a new sample's, ms of real time from the sample's arrival (13.5). */
export const NEAR_BLEND_MS = 150;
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
/** A staging whose pieces the server has not named after this long is shown in the structure anyway, ms. */
const STAGE_WAIT_MS = 8000;
/** No vessel is pushed harder than this, m/s^2 (twenty g: an escape motor, a hard aerobraking; beyond it a sample's place is doubted, `NearSet.band`). */
const IMPLAUSIBLE_ACCELERATION = 200;
/** A vessel is drawn once the relevant set has told its size, by which its stages are known; this long it is waited for, ms. */
const SIZE_WAIT_MS = 1500;
/** No sample comes of what rests: what is still to be known of its structure is asked for again this often, ms. */
const REST_LOOK_MS = 250;
/** A later stage is taken for a size nearer by this, m: less is propellant that went. */
const SIZE_STEP = 0.5;

/** The farthest point of a structure from its centre of mass, m, as the relevant set states it of a vessel. */
function extent(v: Vessel): number {
  computeMassProps(v);
  let out = 0;
  for (const { def, rot, pos } of v.parts) {
    const at = quat.rotateInv(rot, v3.sub(v.mp.com, pos));
    const { radius, yMin, yMax } = def.bounds;
    out = Math.max(out, Math.hypot(Math.hypot(at.x, at.z) + radius, Math.max(Math.abs(at.y - yMin), Math.abs(at.y - yMax))));
  }
  return out;
}

/** Engines that can burn as the vessel is staged. */
const armed = (v: Vessel): number => v.parts.reduce((n, p) => n + p.modules.filter((m) => m.type === 'engine' && m.active && !m.flameout).length, 0);
/** Half the length of a structure, m: no sphere smaller than this holds it, however its fuel has moved its centre of mass. */
function halfLength(v: Vessel): number {
  let low = Infinity;
  let high = -Infinity;
  for (const { def, rot, pos } of v.parts) {
    for (const y of [def.bounds.yMin, def.bounds.yMax]) {
      const at = v3.add(pos, quat.rotate(rot, { x: 0, y, z: 0 })).y;
      low = Math.min(low, at);
      high = Math.max(high, at);
    }
  }
  return (high - low) / 2;
}

const throttleOf = (t: Track): number => (t.engines.length === 0 ? 0 : t.engines.reduce((a, b) => a + b, 0) / t.engines.length);

/** Below this speed against the turning body a vessel that burns nothing stands on it, m/s (the coarse grid resolves 1 m/s). */
const REST_SPEED = { fine: 0.05, coarse: 1 } as const;

/** What a vessel moves on between samples: its osculating conic, or a place on its turning body. */
type Motion =
  | { kind: 'conic'; orbit: Orbit }
  | { kind: 'rest'; bodyId: string; fixed: Vec3; q: Quat | null }
  /** On a part of a craft: its place and attitude in the axes of that part. */
  | { kind: 'aboard'; craft: string; part: string; p: Vec3; q: Quat };

/** What `nearSet` said of a vessel: its vehicle (null: only its document says), and whose its craft are. */
interface Came {
  vehicleId: string | null;
  owners: readonly (string | null)[];
}

/** Where a part of a craft stands about the body of its island, at the viewer's tick; null: nothing in view has it. */
export type PartPlace = (craft: string, part: string) => { bodyId: string; r: Vec3; v: Vec3; q: Quat } | null;

interface Track {
  id: string;
  bodyId: string;
  band: 'near' | 'far';
  /** The motion drawn before the newest sample (null: none), the newest sample's, and when the blend began. */
  from: Motion | null;
  to: Motion;
  blendAtMs: number;
  qFrom: Quat;
  qTo: Quat;
  /** The newest sample: its tick, when it arrived, and the share of its thrust each burning engine gives. `stage`: how many stages its structure has fired. */
  tick: number;
  heardMs: number;
  /** When it was first named. */
  sinceMs: number;
  stage: number;
  engines: readonly number[];
  flameout: boolean;
  /** The structure drawn (null: unknown) as the view's object. */
  object: FarObject | null;
  /** A staging shown whose structure waits for the server to name a piece. */
  pending: { vessel: Vessel; pieces: string[]; sinceMs: number } | null;
  /** Never sampled: placed from the state it left the pilot's island with. */
  seeded: boolean;
  /** The last sample was set aside as implausible (the next one decides). */
  doubted: boolean;
  /** It stands where the server said it came to rest: nothing more is said of it until it moves or leaves. */
  resting: boolean;
  /** What its stages were last worked out from (`stageOf`). */
  staged: { vessel: Vessel; burning: number; names: number; radius: number | null } | null;
}

export interface NearStats {
  /** Vessels tracked, and those of them drawn (a structure is known). */
  tracked: number;
  drawn: number;
  /** Vessels sampled whose structure could not be made (not drawn). */
  unknown: number;
  samples: number;
  /** Staging events shown (each once), and vessels dropped because no sample named them any more. */
  stagesShown: number;
  lost: number;
  /** Samples set aside because no engine could have brought the vessel where they said (`NearSet.band`, `IMPLAUSIBLE_ACCELERATION`). */
  rejected: number;
}

export class NearSet extends FarSet {
  readonly handlers: Pick<Handlers, 'nearOrigin' | 'nearSet'> = { nearOrigin: (m) => this.origin(m), nearSet: (m) => this.set(m, this.now()) };
  private readonly origins = new Map<number, { bodyId: string; orbit: Orbit; tick: number; r: Vec3; v: Vec3 }>();
  private readonly tracks = new Map<string, Track>();
  /** Pieces the client made at a staging it showed, until the server names them. */
  private readonly pieces = new Map<string, Vessel>();
  private readonly stagesShown = new Set<string>();
  /** What the server said once of each: what it is, and where it came to rest. */
  private readonly told = new Map<string, Came>();
  private order = 0;
  private samples = 0;
  private lost = 0;
  private rejected = 0;
  /** Counts the ids the server has named. */
  private names = 0;
  private lookedMs = 0;
  /** Changes whenever the list of drawn vessels may have changed. */
  serial = 0;

  constructor(
    private readonly nearFrames: BodyFrames,
    policy: TerrainPolicy,
    private readonly defs: DefLibrary,
    private readonly census: ClientCensus,
    private readonly now: () => number,
    limits: NearRates,
    private readonly table: FrameTable = new FrameTable(),
    private readonly partPlace: PartPlace = () => null,
  ) {
    super(nearFrames, { event: () => undefined, removed: () => undefined }, { policy, id: 'near' });
    this.lostMs = nearLostMs(limits);
    this.vehicles = Object.keys(defs.vehicles).sort();
  }

  /** The vehicles in the order the wire counts them in. */
  private readonly vehicles: readonly string[];

  /** How long a vessel stays in the picture without a sample, per band, ms (`nearLostMs` of the rules in force). */
  private lostMs: { near: number; far: number };

  /** The rules document changed (a `rules` message): the bands' rates are read again. */
  rates(limits: NearRates): void {
    this.lostMs = nearLostMs(limits);
  }

  // ------------------------------------------------------------------------------ the view's two calls

  override find(vesselId: string): FarObject | null {
    return this.tracks.get(vesselId)?.object ?? null;
  }

  /** The vessel at the viewer's tick: the blend of the motion drawn before the newest sample and the sample's own. */
  override sync(o: FarObject, tick: number): void {
    const t = this.tracks.get(o.vessel.id);
    if (!t || t.object !== o) return;
    this.name(t);
    const s = this.stateAtTick(t, tick);
    const v = o.vessel;
    v.r = s.r;
    v.v = s.v;
    v.q = s.q;
    v.age = Math.max(0, (tick - o.bornTick) / TICKS_PER_SECOND);
    o.reducedTick = tick;
    o.bodyId = t.bodyId;
  }

  private weight(t: Track): number {
    if (t.from === null) return 1;
    const w = (this.now() - t.blendAtMs) / NEAR_BLEND_MS;
    return w >= 1 ? 1 : w <= 0 ? 0 : w;
  }

  private evaluate(m: Motion, tick: number): { r: Vec3; v: Vec3; q?: Quat } {
    const ut = utOfTick(tick);
    if (m.kind === 'conic') return propagate(m.orbit, ut);
    if (m.kind === 'aboard') {
      const on = this.partPlace(m.craft, m.part);
      // (What it stands on is gone from view: it is drawn nowhere until something else is said of it.)
      return on === null ? { r: v3.zero(), v: v3.zero() } : { r: v3.add(on.r, quat.rotate(on.q, m.p)), v: on.v, q: quat.mul(on.q, m.q) };
    }
    const turned = this.nearFrames.orientAt(m.bodyId, ut);
    const r = quat.rotate(turned, m.fixed);
    return { r, v: v3.cross(this.nearFrames.info(m.bodyId).spin, r), ...(m.q !== null ? { q: quat.mul(turned, m.q) } : {}) };
  }

  private stateAtTick(t: Track, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    const w = this.weight(t);
    const b = this.evaluate(t.to, tick);
    const qTo = b.q ?? t.qTo;
    if (w >= 1 || t.from === null) return { r: b.r, v: b.v, q: qTo };
    const a = this.evaluate(t.from, tick);
    return { r: v3.lerp(a.r, b.r, w), v: v3.lerp(a.v, b.v, w), q: quat.slerp(a.q ?? t.qFrom, qTo, w) };
  }

  private motionOf(bodyId: string, r: Vec3, v: Vec3, tick: number, burning: boolean, coarse: boolean): Motion {
    const info = this.nearFrames.info(bodyId);
    const ut = utOfTick(tick);
    const slip = v3.len(v3.sub(v, v3.cross(info.spin, r)));
    if (!burning && slip < (coarse ? REST_SPEED.coarse : REST_SPEED.fine)) return { kind: 'rest', bodyId, fixed: quat.rotateInv(this.nearFrames.orientAt(bodyId, ut), r), q: null };
    return { kind: 'conic', orbit: makeOrbit(bodyId, info.mu, r, v, ut) };
  }

  // ---------------------------------------------------------------------------------- what the socket says

  origin(m: NearOriginMessage): void {
    this.origins.set(m.island, { bodyId: m.bodyId, orbit: makeOrbit(m.bodyId, this.nearFrames.info(m.bodyId).mu, m.r, m.v, utOfTick(m.tick)), tick: m.tick, r: m.r, v: m.v });
  }

  /** Where a place in a frame of the session's table is, and the body it is about; null: a frame that is not known, or whose part is not in view. */
  private placed(frame: number, p: Vec3, q: Quat): { bodyId: string; motion: Motion } | null {
    const ref = this.table.ref(frame);
    const at = v3.add(this.table.anchor(frame) ?? v3.zero(), p);
    if (ref?.kind === 'body') return { bodyId: ref.body, motion: { kind: 'rest', bodyId: ref.body, fixed: at, q } };
    if (ref?.kind !== 'part') return null;
    const on = this.partPlace(ref.craft, ref.part);
    return on === null ? null : { bodyId: on.bodyId, motion: { kind: 'aboard', craft: ref.craft, part: ref.part, p: at, q } };
  }

  /** What is said once: who is near and what it is, where it came to rest, who left. */
  set(m: NearSetMessage, nowMs: number): void {
    for (const e of m.entries) {
      if (e.is === 'gone') {
        this.told.delete(e.id);
        if (this.tracks.delete(e.id)) this.serial++;
      } else if (e.is === 'came') {
        if (e.what !== 'vessel') continue;
        const owners = e.rights?.map((x) => x.owner) ?? [];
        this.told.set(e.id, { vehicleId: e.vehicle > 0 ? (this.vehicles[e.vehicle - 1] ?? null) : null, owners });
        // (Said again when a craft changes hands.)
        this.tracks.get(e.id)?.object?.vessel.crafts.forEach((c, i) => (c.ownerId = owners[i] ?? null));
        this.names++;
      } else {
        const at = this.placed(e.frame, e.p, e.q);
        if (at === null) continue;
        const t = this.move(e.id, at.bodyId, at.motion, e.q, m.tick, nowMs, m.tick, this.tracks.get(e.id)?.band ?? 'near');
        t.resting = true;
        t.engines = [];
        if (t.object === null) this.structure(t, 0, nowMs, false, [], m.tick);
      }
    }
  }

  /**
   * One band of the tier at `nowMs`, the viewer standing at `viewerTick`. `inIsland`: the vessels of the pilot's
   * own island (the replica draws those). Returns the staging events to show, each once.
   */
  band(m: NearMessage, nowMs: number, viewerTick: number, inIsland: (vesselId: string) => boolean): SimEvent[] {
    const events: SimEvent[] = [];
    const coarse = m.band === 'far';
    for (const s of m.vessels) {
      let bodyId: string;
      let to: Motion;
      let q = quat.identity();
      let r: Vec3 | null = null;
      const thrust = s.arc?.thrust ?? [];
      if (s.arc) {
        const a = s.arc;
        const origin = this.origins.get(a.island);
        // (A sample whose origin has not come is of an island the session was not told of: the reliable origin precedes it on every gateway.)
        // A SAMPLE OLDER THAN THE ORIGIN HELD WAS MADE AGAINST THE ORIGIN BEFORE IT: an origin is made at the tick it
        // is first used at, a sample can wait in the gateway's budget while the reliable origin passes it, and
        // read against the wrong orbit it stands where the two orbits differ (measured: a clamp on its pad drawn
        // 166 km underground for a frame, the far set's orbit through a resting craft having fallen that far).
        if (!origin || m.tick < origin.tick) continue;
        const at = origin.tick === m.tick ? { r: origin.r, v: origin.v } : propagate(origin.orbit, utOfTick(m.tick));
        const grid = coarse ? NEAR_COARSE : NEAR_FINE;
        r = { x: at.r.x + a.px / grid, y: at.r.y + a.py / grid, z: at.r.z + a.pz / grid };
        const v = { x: at.v.x + a.vx / grid, y: at.v.y + a.vy / grid, z: at.v.z + a.vz / grid };
        ofAttitude15(a, q);
        bodyId = origin.bodyId;
        to = this.motionOf(bodyId, r, v, m.tick, thrust.length > 0, coarse);
      } else if (s.supported) {
        const a = s.supported;
        ofAttitude15(a, q);
        const at = this.placed(a.frame, { x: a.px / 1000, y: a.py / 1000, z: a.pz / 1000 }, q);
        if (at === null) continue;
        bodyId = at.bodyId;
        to = at.motion;
        if (to.kind === 'rest') q = quat.mul(this.nearFrames.orientAt(bodyId, utOfTick(m.tick)), q);
      } else continue;
      this.samples++;
      const t = this.tracks.get(s.id);
      if (t && !t.seeded && m.tick < t.tick) continue;
      const member = inIsland(s.id);
      // A PLACE NO ENGINE CAN HAVE REACHED IS NOT TAKEN AT ITS WORD. Between two samples a vessel leaves the
      // conic of the older one by what its engines and the air did in that time, never by more than
      // `IMPLAUSIBLE_ACCELERATION` allows. A sample further off than that states another instant than it
      // says (measured: the sample of an island that was not stepped in the pass it was read in, one pass
      // of orbital speed off, 428 m in a frame). It is set aside ONCE: when the next sample says the same,
      // the track was the one that was wrong, and it is taken.
      let doubted = false;
      if (t && r !== null && !t.seeded && !t.doubted && t.bodyId === bodyId && m.tick > t.tick) {
        const dt = (m.tick - t.tick) / TICKS_PER_SECOND;
        const allowed = 0.5 * IMPLAUSIBLE_ACCELERATION * dt * dt + (coarse ? 4 : 0.5);
        doubted = v3.dist(r, this.evaluate(t.to, m.tick).r) > allowed;
      }
      // (What stands is told at the slower rate, however near it is.)
      const track = doubted ? t! : this.move(s.id, bodyId, to, q, m.tick, nowMs, viewerTick, to.kind === 'conic' ? m.band : 'far');
      track.doubted = doubted;
      if (doubted) {
        track.heardMs = nowMs;
        this.rejected++;
      }
      // (What it says of the engines is no place: that is taken either way.)
      this.structure(track, thrust.length, nowMs, member, events, m.tick);
      this.engines(track, thrust, s.flameout, events, member, m.tick);
    }
    return events;
  }

  /** A vessel moves on `to` from here on: it goes over to it from where it is drawn now. */
  private move(id: string, bodyId: string, to: Motion, q: Quat, tick: number, nowMs: number, viewerTick: number, band: 'near' | 'far'): Track {
    const t = this.tracks.get(id);
    if (!t) {
      const made: Track = { id, bodyId, band, from: null, to, blendAtMs: nowMs, qFrom: q, qTo: q, tick, heardMs: nowMs, sinceMs: nowMs, stage: 0, engines: [], flameout: false, object: null, pending: null, seeded: false, doubted: false, resting: false, staged: null };
      this.tracks.set(id, made);
      this.names++;
      this.serial++;
      return made;
    }
    // The motion drawn until now, as one motion through the state drawn at this instant: the blend starts from it.
    const drawn = this.stateAtTick(t, viewerTick);
    t.from = t.bodyId !== bodyId ? null : t.to.kind !== 'conic' && (t.from === null || t.from.kind !== 'conic' || this.weight(t) >= 1) && to.kind !== 'conic' ? t.to : this.motionOf(t.bodyId, drawn.r, drawn.v, viewerTick, true, false);
    t.qFrom = drawn.q;
    t.to = to;
    t.qTo = q;
    t.blendAtMs = nowMs;
    t.bodyId = bodyId;
    t.band = band;
    t.tick = tick;
    t.heardMs = nowMs;
    t.seeded = false;
    t.resting = false;
    return t;
  }

  /** A vessel left the pilot's island as the replica held it (`Departure`, reason 'left'): its structure is known and it stays in view where it was until a sample names it. */
  know(vessel: Vessel, bodyId: string, tick: number, nowMs: number): void {
    vessel.hold = null;
    vessel.anchor = null;
    const held = this.tracks.get(vessel.id);
    if (held && !held.seeded) {
      // (Sampled already, while it was still the island's: the samples keep its place, the island's vessel is its structure.)
      if (!held.pending) held.object = this.objectOf(vessel, bodyId, held.tick);
      this.serial++;
      return;
    }
    const to = this.motionOf(bodyId, vessel.r, vessel.v, tick, false, false);
    // (Whichever band names it first: it is given the slower band's time to be named.)
    const t: Track = { id: vessel.id, bodyId, band: 'far', from: null, to, blendAtMs: nowMs, qFrom: vessel.q, qTo: vessel.q, tick, heardMs: nowMs, sinceMs: nowMs, stage: vessel.crafts[vessel.helm.craft]?.nextStage ?? 0, engines: [], flameout: false, object: this.objectOf(vessel, bodyId, tick), pending: null, seeded: true, doubted: false, resting: false, staged: null };
    this.tracks.set(vessel.id, t);
    this.serial++;
  }

  private objectOf(vessel: Vessel, bodyId: string, tick: number): FarObject {
    return { vessel, bodyId, tier: 'reduced', orbit: null, railsEvent: null, reducedTick: tick, bornTick: tick - Math.round(vessel.age * TICKS_PER_SECOND), revision: 0, controllable: false, env: new IslandEnv(this.nearFrames.terrain, null), removed: false, waiting: false, order: this.order++, resting: false, ground: false };
  }

  // ------------------------------------------------------------------------------------- the structure

  /**
   * The structure drawn, and the staging it shows. A sample states the thrust of each engine that burns and no stage: THE STAGES
   * FIRED ARE THE FEWEST THAT ACCOUNT FOR WHAT THE SERVER SAID, which is how many engines burn, which pieces it names and what size
   * the vessel has left (a piece that comes off out of the tier's reach is never named).
   */
  private structure(t: Track, burning: number, nowMs: number, inIsland: boolean, events: SimEvent[], tick: number): void {
    if (!t.object) {
      const made = this.pieces.get(t.id) ?? this.build(t.id, burning, nowMs - t.sinceMs < SIZE_WAIT_MS);
      if (made) {
        this.pieces.delete(t.id);
        t.object = this.objectOf(made, t.bodyId, tick);
        t.stage = made.crafts[made.helm.craft]?.nextStage ?? 0;
        this.serial++;
      }
    }
    const stage = this.stageOf(t, burning);
    // A stage that fired: the staging event, once (the island's own stream tells of a member of the pilot's island).
    const before = t.stage;
    if (stage > before) {
      const label = (i: number): string => t.object?.vessel.crafts[t.object.vessel.helm.craft]?.vehicle.stages[i]?.label ?? '';
      for (let i = before; i < stage; i++) {
        const key = `${t.id}#${i}`;
        if (this.stagesShown.has(key)) continue;
        this.stagesShown.add(key);
        if (!inIsland) events.push({ type: 'stageFired', ut: utOfTick(tick), vesselId: t.id, stageIndex: i, label: label(i) });
      }
      t.stage = stage;
    }
    // The structure after the stages shown: made now, drawn when the server names a piece (or at once when nothing separates).
    const held = t.pending ? t.pending.vessel : t.object?.vessel;
    if (held) {
      const craft = held.crafts[held.helm.craft];
      if (craft && craft.nextStage < stage && stage <= craft.vehicle.stages.length) {
        let next = held;
        const pieces = t.pending ? [...t.pending.pieces] : [];
        try {
          for (let i = craft.nextStage; i < stage; i++) {
            const split = splitForStage(this.defs, next, i);
            next = split.vessel;
            for (const p of split.spawned) {
              this.pieces.set(p.id, p);
              pieces.push(p.id);
            }
          }
          t.pending = { vessel: next, pieces, sinceMs: t.pending ? t.pending.sinceMs : nowMs };
        } catch {
          // (A stage the structure held cannot make, its parts being gone: the structure stays as it is drawn, and the stage is not tried again.)
          craft.nextStage = stage;
        }
      }
    }
    if (t.pending && t.object) {
      const named = t.pending.pieces.some((id) => this.tracks.has(id));
      if (t.pending.pieces.length === 0 || named || nowMs - t.pending.sinceMs > STAGE_WAIT_MS) {
        const o = t.object;
        t.pending.vessel.hold = null;
        t.pending.vessel.anchor = null;
        t.object = { ...o, vessel: t.pending.vessel, revision: o.revision + 1 };
        t.pending = null;
        this.serial++;
      }
    }
  }

  /** Its name, which the relevant set tells, and which may come after the vessel itself. */
  private name(t: Track): void {
    const name = this.census.relevantEntry(t.id)?.name;
    const vessel = t.object?.vessel;
    if (!name || !vessel || vessel.name === name) return;
    vessel.name = name;
    if (vessel.crafts.length === 1) vessel.crafts[0]!.name = name;
  }

  /** The next stages of a structure, one after the other: what it is after each and what came off. Stops where one cannot be fired. */
  private *stagesFrom(vessel: Vessel): Generator<{ stage: number; vessel: Vessel; spawned: Vessel[] }> {
    const craft = vessel.crafts[vessel.helm.craft];
    if (!craft) return;
    let v = vessel;
    for (let i = craft.nextStage; i < craft.vehicle.stages.length; i++) {
      try {
        const split = splitForStage(this.defs, v, i);
        v = split.vessel;
        yield { stage: i + 1, vessel: v, spawned: split.spawned };
      } catch {
        return;
      }
    }
  }

  /** How many stages the vessel has fired by what the server said of it (`structure`). */
  private stageOf(t: Track, burning: number): number {
    const held = t.pending ? t.pending.vessel : t.object?.vessel;
    if (!held) return t.stage;
    const radius = this.census.relevantEntry(t.id)?.radius ?? null;
    if (t.staged !== null && t.staged.vessel === held && t.staged.burning === burning && t.staged.names === this.names && t.staged.radius === radius) return t.stage;
    t.staged = { vessel: held, burning, names: this.names, radius };
    let named = t.stage;
    let first = armed(held) >= burning ? t.stage : null;
    // (What is larger than the sphere the server states has lost a stage since. A radius from before a staging is only larger.)
    let fits = radius === null || halfLength(held) <= radius + SIZE_STEP ? t.stage : null;
    for (const next of this.stagesFrom(held)) {
      if (next.spawned.some((p) => this.tracks.has(p.id) || this.told.has(p.id))) {
        named = next.stage;
        first = null;
      }
      if (first === null && armed(next.vessel) >= burning) first = next.stage;
      if (fits === null && radius !== null) {
        const half = halfLength(next.vessel);
        // (Between half its length and all of it; a wreck fits no stage.)
        if (half <= radius + SIZE_STEP && radius <= 2 * half + SIZE_STEP) fits = next.stage;
      }
    }
    return Math.max(named, fits ?? named, burning > 0 ? (first ?? named) : named);
  }

  /** The structure of a vessel never held: its vehicle with the stages fired, or the piece of that vehicle with this id. `waits`: for its size, which is still to come. */
  private build(vesselId: string, burning: number, waits: boolean): Vessel | null {
    const entry = this.census.relevantEntry(vesselId);
    const told = this.told.get(vesselId);
    const launched = parseSoloId(vesselId)?.craft ?? vesselId;
    const vehicleId = told?.vehicleId ?? entry?.vehicleId ?? this.told.get(launched)?.vehicleId ?? this.census.relevantEntry(launched)?.vehicleId ?? this.tracks.get(launched)?.object?.vessel.crafts[0]?.vehicleId;
    if (!vehicleId || !this.defs.vehicles[vehicleId]) return null;
    const craft = { craftId: launchedCraftId(launched), ownerId: told?.owners[0] ?? entry?.ownerIds[0] ?? null, ...(entry && entry.name !== '' ? { name: entry.name } : {}) };
    try {
      const whole = assembleVessel(this.defs, vehicleId, { craft });
      if (vesselId !== launched) {
        for (const next of this.stagesFrom(whole)) {
          const hit = next.spawned.find((p) => p.id === vesselId);
          if (!hit) continue;
          computeMassProps(hit);
          structureOf(hit);
          return hit;
        }
        return null;
      }
      if (entry === null && waits) return null;
      // (Of the stages that account for what burns and what came off, the one of the size the server states; the fuel aboard is not
      // told, so the size is only near.)
      const off = (v: Vessel): number => (entry === null ? 0 : Math.abs(extent(v) - entry.radius));
      let fits = armed(whole) >= burning ? whole : null;
      let least = fits === null ? Infinity : off(fits);
      for (const next of this.stagesFrom(whole)) {
        // (A piece of it that is in view came off it.)
        if (next.spawned.some((p) => this.tracks.has(p.id) || this.told.has(p.id))) {
          fits = null;
          least = Infinity;
        }
        if (armed(next.vessel) < burning) continue;
        const o = off(next.vessel);
        if (fits !== null && o > least - SIZE_STEP) continue;
        fits = next.vessel;
        least = o;
      }
      return fits;
    } catch {
      // (A vehicle that cannot be assembled from this library: the vessel stays undrawn and is counted.)
      return null;
    }
  }

  /** What a sample says of the engines, on the structure drawn: the engines its stages armed burn as they are told, in the order of the parts, or not at all. */
  private engines(t: Track, thrust: readonly number[], flameout: boolean, events: SimEvent[], inIsland: boolean, tick: number): void {
    const was = t.engines.length > 0;
    t.engines = thrust.map((x) => x / 65535);
    t.flameout = flameout;
    const vessel = t.object?.vessel;
    if (!vessel) return;
    vessel.throttle = throttleOf(t);
    // (A staging that waits for its pieces has armed its engines already: the stack drawn whole burns as the server's does.)
    const waiting = new Set<string>();
    if (t.pending) for (const p of t.pending.vessel.parts) for (const ms of p.modules) if (ms.type === 'engine' && ms.active) waiting.add(p.instanceId);
    const ut = utOfTick(tick);
    let burning = 0;
    for (const p of vessel.parts) {
      for (let i = 0; i < p.modules.length; i++) {
        const ms = p.modules[i]!;
        const md = p.def.modules[i]!;
        if (ms.type !== 'engine' || md.type !== 'engine') continue;
        const live = (ms.active || waiting.has(p.instanceId)) && !ms.flameout;
        const level = live ? (t.engines[burning++] ?? 0) : 0;
        if (level > 0 && !(ms.throttleActual > 0)) {
          ms.ignitionAge = 0;
          ms.shutdownAge = -1;
          if (!inIsland) events.push({ type: 'engineIgnition', ut, vesselId: vessel.id, partId: eventPartId(vessel, p) });
        } else if (level === 0 && ms.throttleActual > 0) {
          ms.shutdownAge = 0;
          if (!inIsland && was) events.push({ type: 'engineShutdown', ut, vesselId: vessel.id, partId: eventPartId(vessel, p), flameout });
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
    for (const t of this.tracks.values()) if (t.object && !inIsland(t.id)) out.push(t.object);
    return out.sort((a, b) => a.order - b.order).map((o) => o.vessel);
  }

  /**
   * The server says anew what is near, from nothing: with every island it sends, and to a socket that came back. It has forgotten
   * what it told before, so it will not say either that something left: what rests here and is not named again is dropped like
   * whatever is sampled no more.
   */
  saidAnew(nowMs: number): void {
    this.told.clear();
    this.names++;
    for (const t of this.tracks.values()) {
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
    const serial = this.serial;
    const look = nowMs - this.lookedMs >= REST_LOOK_MS;
    if (look) this.lookedMs = nowMs;
    let changed = false;
    for (const [id, t] of this.tracks) {
      if (look && t.resting && (t.object === null || t.pending !== null || (t.staged?.radius ?? null) === null)) this.structure(t, 0, nowMs, false, [], t.tick);
      if (t.resting || (this.told.has(id) && !t.seeded) || nowMs - t.heardMs <= this.lostMs[t.band]) continue;
      this.tracks.delete(id);
      this.lost++;
      changed = true;
    }
    if (changed) this.serial++;
    return this.serial !== serial;
  }

  /** The state every tracked vessel is drawn with at the viewer's tick (the tests compare it with the server's at that tick). */
  statesAt(tick: number): Map<string, { bodyId: string; r: Vec3; v: Vec3; burning: boolean; band: 'near' | 'far'; drawn: boolean; rest: boolean; sampleTick: number }> {
    const out = new Map<string, { bodyId: string; r: Vec3; v: Vec3; burning: boolean; band: 'near' | 'far'; drawn: boolean; rest: boolean; sampleTick: number }>();
    for (const t of this.tracks.values()) {
      const s = this.stateAtTick(t, tick);
      out.set(t.id, { bodyId: t.bodyId, r: s.r, v: s.v, burning: t.engines.length > 0, band: t.band, drawn: t.object !== null, rest: t.to.kind !== 'conic', sampleTick: t.tick });
    }
    return out;
  }

  /** What the newest sample said of a vessel's engines; null when it is not tracked. */
  enginesOf(vesselId: string): { stage: number; burning: boolean; flameout: boolean; throttle: number; heardMs: number } | null {
    const t = this.tracks.get(vesselId);
    return t ? { stage: t.stage, burning: t.engines.length > 0, flameout: t.flameout, throttle: throttleOf(t), heardMs: t.heardMs } : null;
  }

  get stats(): NearStats {
    let drawn = 0;
    for (const t of this.tracks.values()) if (t.object) drawn++;
    return { tracked: this.tracks.size, drawn, unknown: this.tracks.size - drawn, samples: this.samples, stagesShown: this.stagesShown.size, lost: this.lost, rejected: this.rejected };
  }

  /** A new session, or the end of this one: nothing of the tier is held (the staging events shown stay shown). */
  clear(): void {
    if (this.tracks.size > 0) this.serial++;
    this.tracks.clear();
    this.origins.clear();
    this.pieces.clear();
    this.told.clear();
  }
}
