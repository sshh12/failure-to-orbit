/**
 * THE NEAR TIER ON THE CLIENT (14 tier B): the vessels of the other islands of the
 * pilot's clock, Reduced-tier debris and unattended runs, as the socket states them (`nearOrigin`, `near`: a
 * quantised pose against the reference orbit of the vessel's own island, throttle, thrust direction, stage
 * index and ignition state; 10 Hz within 20 km, 2 Hz beyond).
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
 * WHAT IS DRAWN. A near sample names a vessel and carries no structure. The structure is, in this order:
 * the vessel as it left the pilot's own island (`know`: a spent stage that leaves the island is the very
 * object the replica held); a piece the client made itself when it showed the staging of a vessel it holds
 * (ids are a function of ids: src/sim/vessel/ids.ts); the vehicle of the relevant set's entry, built with the
 * stages the sample says were fired (`assembleVessel`), or the piece of that vehicle with the sampled id. A
 * vessel whose structure cannot be made (no entry yet) is tracked and not drawn (`NearStats.unknown`).
 *
 * STAGING. A stage index that advanced is the staging event, shown ONCE (`stageFired`, per vessel and stage,
 * for the life of the session). The structure follows when the server names a piece of that stage (or at
 * once when the stage separates nothing): until then the stack is drawn whole, as the server still has it
 * (clamps release seconds after the ignition that fired their stage).
 *
 * The set IS the session's `FarSet` for the view (`PresentedHost.far`): `find` and `sync` are the two calls
 * the presenter makes, and a near vessel is in the snapshot as an object outside the island, solid.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type NearMessage, type NearOriginMessage, type NearVessel, type WorldlineMessage, type WorldlineSegment } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { NEAR_COARSE, NEAR_FINE, nearQuat } from '@/net';
import { utOfTick } from '@/sim/clock';
import { FarSet, IslandEnv, type BodyFrames, type FarObject, type TerrainPolicy } from '@/sim/island';
import { conicStateAtTime, makeOrbit, propagate, type Orbit } from '@/sim/orbit/kepler';
import { assembleVessel, computeMassProps, eventPartId, splitForStage, structureOf, type Vessel } from '@/sim/vessel';
import type { ClientCensus } from './census';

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
/** Below this speed against the turning body a vessel that burns nothing stands on it, m/s (the coarse grid resolves 1 m/s). */
const REST_SPEED = { fine: 0.05, coarse: 1 } as const;

/** What a vessel moves on between samples: its osculating conic, or a place on its turning body. */
type Motion = { kind: 'conic'; orbit: Orbit } | { kind: 'rest'; bodyId: string; fixed: Vec3 };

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
  /** The newest sample: its tick, when it arrived, and what it said of the engines. */
  tick: number;
  heardMs: number;
  stage: number;
  burning: boolean;
  flameout: boolean;
  throttle: number;
  /** The structure drawn (null: unknown) as the view's object. */
  object: FarObject | null;
  /** A staging shown whose structure waits for the server to name a piece. */
  pending: { vessel: Vessel; pieces: string[]; sinceMs: number } | null;
  /** Never sampled: placed from the state it left the pilot's island with. */
  seeded: boolean;
  /** The last sample was set aside as implausible (the next one decides). */
  doubted: boolean;
}

/** A vessel's committed worldline as it was sent, and when the picture went over to it (null: samples still name the vessel). */
interface Line {
  segments: WorldlineSegment[];
  sinceMs: number | null;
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
  private readonly origins = new Map<number, { bodyId: string; orbit: Orbit; tick: number; r: Vec3; v: Vec3 }>();
  private readonly tracks = new Map<string, Track>();
  /** Pieces the client made at a staging it showed, until the server names them. */
  private readonly pieces = new Map<string, Vessel>();
  private readonly stagesShown = new Set<string>();
  /** The committed worldlines the session was sent, by vessel (`worldline`). */
  private readonly lines = new Map<string, Line>();
  private order = 0;
  private samples = 0;
  private lost = 0;
  private rejected = 0;
  /** Changes whenever the list of drawn vessels may have changed. */
  serial = 0;

  constructor(
    private readonly nearFrames: BodyFrames,
    policy: TerrainPolicy,
    private readonly defs: DefLibrary,
    private readonly census: ClientCensus,
    private readonly now: () => number,
    limits: NearRates,
  ) {
    super(nearFrames, { event: () => undefined, removed: () => undefined }, { policy, id: 'near' });
    this.lostMs = nearLostMs(limits);
  }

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

  private evaluate(m: Motion, tick: number): { r: Vec3; v: Vec3 } {
    const ut = utOfTick(tick);
    if (m.kind === 'conic') return propagate(m.orbit, ut);
    const r = quat.rotate(this.nearFrames.orientAt(m.bodyId, ut), m.fixed);
    return { r, v: v3.cross(this.nearFrames.info(m.bodyId).spin, r) };
  }

  private stateAtTick(t: Track, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    const sampled = this.sampledAtTick(t, tick);
    // ON ITS WORLDLINE (`worldline`): no sample names it any more; the picture goes over within the blend's time.
    const line = this.lines.get(t.id);
    if (!line || line.sinceMs === null || this.now() - t.heardMs <= this.lostMs[t.band]) return sampled;
    const on = this.lineState(line, tick);
    if (!on) return sampled;
    const w = (this.now() - line.sinceMs) / NEAR_BLEND_MS;
    if (w >= 1 || on.bodyId !== t.bodyId) {
      t.bodyId = on.bodyId;
      return { r: on.r, v: on.v, q: sampled.q };
    }
    return { r: v3.lerp(sampled.r, on.r, Math.max(0, w)), v: v3.lerp(sampled.v, on.v, Math.max(0, w)), q: sampled.q };
  }

  private sampledAtTick(t: Track, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    const w = this.weight(t);
    const b = this.evaluate(t.to, tick);
    if (w >= 1 || t.from === null) return { r: b.r, v: b.v, q: t.qTo };
    const a = this.evaluate(t.from, tick);
    return { r: v3.lerp(a.r, b.r, w), v: v3.lerp(a.v, b.v, w), q: quat.slerp(t.qFrom, t.qTo, w) };
  }

  private motionOf(bodyId: string, r: Vec3, v: Vec3, tick: number, burning: boolean, coarse: boolean): Motion {
    const info = this.nearFrames.info(bodyId);
    const ut = utOfTick(tick);
    const slip = v3.len(v3.sub(v, v3.cross(info.spin, r)));
    if (!burning && slip < (coarse ? REST_SPEED.coarse : REST_SPEED.fine)) return { kind: 'rest', bodyId, fixed: quat.rotateInv(this.nearFrames.orientAt(bodyId, ut), r) };
    return { kind: 'conic', orbit: makeOrbit(bodyId, info.mu, r, v, ut) };
  }

  // ---------------------------------------------------------------------------------- what the socket says

  origin(m: NearOriginMessage): void {
    this.origins.set(m.island, { bodyId: m.bodyId, orbit: makeOrbit(m.bodyId, this.nearFrames.info(m.bodyId).mu, m.r, m.v, utOfTick(m.tick)), tick: m.tick, r: m.r, v: m.v });
  }

  /**
   * One band of the tier at `nowMs`, the viewer standing at `viewerTick`. `inIsland`: the vessels of the pilot's
   * own island (the replica draws those). Returns the staging events to show, each once.
   */
  band(m: NearMessage, nowMs: number, viewerTick: number, inIsland: (vesselId: string) => boolean): SimEvent[] {
    const events: SimEvent[] = [];
    for (const s of m.vessels) {
      const origin = this.origins.get(s.island);
      // (A sample whose origin has not come is of an island the session was not told of: the reliable origin precedes it on every gateway.)
      // A SAMPLE OLDER THAN THE ORIGIN HELD WAS MADE AGAINST THE ORIGIN BEFORE IT: an origin is made at the tick it
      // is first used at, a sample can wait in the gateway's budget while the reliable origin passes it, and
      // read against the wrong orbit it stands where the two orbits differ (measured: a clamp on its pad drawn
      // 166 km underground for a frame, the far set's orbit through a resting craft having fallen that far).
      if (!origin || m.tick < origin.tick) continue;
      this.samples++;
      const at = origin.tick === m.tick ? { r: origin.r, v: origin.v } : propagate(origin.orbit, utOfTick(m.tick));
      const grid = s.coarse ? NEAR_COARSE : NEAR_FINE;
      const r = { x: at.r.x + s.px / grid, y: at.r.y + s.py / grid, z: at.r.z + s.pz / grid };
      const v = { x: at.v.x + s.vx / grid, y: at.v.y + s.vy / grid, z: at.v.z + s.vz / grid };
      const q = nearQuat(s.attLargest, s.qa, s.qb, s.qc, quat.identity());
      const to = this.motionOf(origin.bodyId, r, v, m.tick, s.burning, s.coarse);
      let t = this.tracks.get(s.vesselId);
      if (!t) {
        t = { id: s.vesselId, bodyId: origin.bodyId, band: m.band, from: null, to, blendAtMs: nowMs, qFrom: q, qTo: q, tick: m.tick, heardMs: nowMs, stage: s.stage, burning: s.burning, flameout: s.flameout, throttle: s.throttle, object: null, pending: null, seeded: false, doubted: false };
        this.tracks.set(s.vesselId, t);
        this.serial++;
      } else if (m.tick >= t.tick || t.seeded) {
        // A PLACE NO ENGINE CAN HAVE REACHED IS NOT TAKEN AT ITS WORD. Between two samples a vessel leaves the
        // conic of the older one by what its engines and the air did in that time, never by more than
        // `IMPLAUSIBLE_ACCELERATION` allows. A sample further off than that states another instant than it
        // says (measured: the sample of an island that was not stepped in the pass it was read in, one pass
        // of orbital speed off, 428 m in a frame). It is set aside ONCE: when the next sample says the same,
        // the track was the one that was wrong, and it is taken.
        if (!t.seeded && t.bodyId === origin.bodyId && m.tick > t.tick) {
          const dt = (m.tick - t.tick) / TICKS_PER_SECOND;
          const allowed = 0.5 * IMPLAUSIBLE_ACCELERATION * dt * dt + (s.coarse ? 4 : 0.5);
          const off = v3.dist(r, this.evaluate(t.to, m.tick).r);
          if (off > allowed && !t.doubted) {
            t.doubted = true;
            t.heardMs = nowMs;
            this.rejected++;
            // (What it says of the stage and the engines is no place: that is taken.)
            const member = inIsland(s.vesselId);
            this.structure(t, s, nowMs, member, events, m.tick);
            this.engines(t, s, events, member, m.tick);
            continue;
          }
        }
        t.doubted = false;
        // The motion drawn until now, as one motion through the state drawn at this instant: the blend starts from it.
        const drawn = this.stateAtTick(t, viewerTick);
        t.from = t.bodyId !== origin.bodyId ? null : t.to.kind === 'rest' && (t.from === null || t.from.kind === 'rest' || this.weight(t) >= 1) && to.kind === 'rest' ? t.to : this.motionOf(t.bodyId, drawn.r, drawn.v, viewerTick, true, false);
        t.qFrom = drawn.q;
        t.to = to;
        t.qTo = q;
        t.blendAtMs = nowMs;
        t.bodyId = origin.bodyId;
        t.band = m.band;
        t.tick = m.tick;
        t.heardMs = nowMs;
        t.seeded = false;
      } else continue;
      const member = inIsland(s.vesselId);
      this.structure(t, s, nowMs, member, events, m.tick);
      this.engines(t, s, events, member, m.tick);
    }
    return events;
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
    const t: Track = { id: vessel.id, bodyId, band: 'far', from: null, to, blendAtMs: nowMs, qFrom: vessel.q, qTo: vessel.q, tick, heardMs: nowMs, stage: vessel.crafts[vessel.helm.craft]?.nextStage ?? 0, burning: false, flameout: false, throttle: 0, object: this.objectOf(vessel, bodyId, tick), pending: null, seeded: true, doubted: false };
    this.tracks.set(vessel.id, t);
    this.serial++;
  }

  private objectOf(vessel: Vessel, bodyId: string, tick: number): FarObject {
    return { vessel, bodyId, tier: 'reduced', orbit: null, railsEvent: null, reducedTick: tick, bornTick: tick - Math.round(vessel.age * TICKS_PER_SECOND), revision: 0, controllable: false, env: new IslandEnv(this.nearFrames.terrain, null), removed: false, waiting: false, order: this.order++, resting: false, ground: false };
  }

  // ------------------------------------------------------------------------------------- the structure

  private structure(t: Track, s: NearVessel, nowMs: number, inIsland: boolean, events: SimEvent[], tick: number): void {
    if (!t.object) {
      const made = this.pieces.get(t.id) ?? this.build(t.id, s.stage);
      if (made) {
        this.pieces.delete(t.id);
        t.object = this.objectOf(made, t.bodyId, tick);
        this.serial++;
      }
    }
    // A stage index that advanced: the staging event, once (the island's own stream tells of a member of the pilot's island).
    const before = t.stage;
    if (s.stage > before) {
      const label = (i: number): string => t.object?.vessel.crafts[t.object.vessel.helm.craft]?.vehicle.stages[i]?.label ?? '';
      for (let i = before; i < s.stage; i++) {
        const key = `${t.id}#${i}`;
        if (this.stagesShown.has(key)) continue;
        this.stagesShown.add(key);
        if (!inIsland) events.push({ type: 'stageFired', ut: utOfTick(tick), vesselId: t.id, stageIndex: i, label: label(i) });
      }
      t.stage = s.stage;
    }
    // The structure after the stages shown: made now, drawn when the server names a piece (or at once when nothing separates).
    const held = t.pending ? t.pending.vessel : t.object?.vessel;
    if (held) {
      const craft = held.crafts[held.helm.craft];
      if (craft && craft.nextStage < s.stage && s.stage <= craft.vehicle.stages.length) {
        let next = held;
        const pieces = t.pending ? [...t.pending.pieces] : [];
        try {
          for (let i = craft.nextStage; i < s.stage; i++) {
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
          craft.nextStage = s.stage;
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

  /** The structure of a vessel never held: the vehicle of its entry with the stages fired, or the piece of that vehicle with this id. */
  private build(vesselId: string, stage: number): Vessel | null {
    const launched = vesselId.split('~')[0]!;
    const entry = this.census.relevantEntry(vesselId) ?? this.census.relevantEntry(launched);
    const parent = this.tracks.get(launched)?.object?.vessel;
    const vehicleId = entry?.vehicleId ?? parent?.crafts[0]?.vehicleId;
    if (!vehicleId || !this.defs.vehicles[vehicleId]) return null;
    const own = this.census.relevantEntry(vesselId);
    const craft = { craftId: launched, ownerId: own?.ownerIds[0] ?? null, ...(own && own.name !== '' ? { name: own.name } : {}) };
    try {
      if (vesselId === launched) {
        const stages = this.defs.vehicles[vehicleId]!.stages.length;
        return assembleVessel(this.defs, vehicleId, { stagesAlreadyFired: Math.max(0, Math.min(stages, stage)), craft });
      }
      let v = assembleVessel(this.defs, vehicleId, { craft });
      const stages = v.crafts[0]!.vehicle.stages.length;
      for (let i = 0; i < stages; i++) {
        const split = splitForStage(this.defs, v, i);
        v = split.vessel;
        const hit = split.spawned.find((p) => p.id === vesselId);
        if (hit) {
          computeMassProps(hit);
          structureOf(hit);
          return hit;
        }
      }
    } catch {
      // (A vehicle that cannot be assembled from this library: the vessel stays undrawn and is counted.)
      return null;
    }
    return null;
  }

  /** What a sample says of the engines, on the structure drawn: every engine its stage armed burns at the sampled throttle or not at all. */
  private engines(t: Track, s: NearVessel, events: SimEvent[], inIsland: boolean, tick: number): void {
    const was = t.burning;
    t.burning = s.burning;
    t.flameout = s.flameout;
    t.throttle = s.throttle / 255;
    const vessel = t.object?.vessel;
    if (!vessel) return;
    vessel.throttle = t.throttle;
    // (A staging that waits for its pieces has armed its engines already: the stack drawn whole burns as the server's does.)
    const armed = new Set<string>();
    if (t.pending) for (const p of t.pending.vessel.parts) for (const ms of p.modules) if (ms.type === 'engine' && ms.active) armed.add(p.instanceId);
    const ut = utOfTick(tick);
    for (const p of vessel.parts) {
      for (let i = 0; i < p.modules.length; i++) {
        const ms = p.modules[i]!;
        const md = p.def.modules[i]!;
        if (ms.type !== 'engine' || md.type !== 'engine') continue;
        const live = (ms.active || armed.has(p.instanceId)) && !ms.flameout;
        const level = s.burning && live ? (md.throttleable ? Math.max(md.minThrottle, t.throttle) : 1) : 0;
        if (level > 0 && !(ms.throttleActual > 0)) {
          ms.ignitionAge = 0;
          ms.shutdownAge = -1;
          if (!inIsland) events.push({ type: 'engineIgnition', ut, vesselId: vessel.id, partId: eventPartId(vessel, p) });
        } else if (level === 0 && ms.throttleActual > 0) {
          ms.shutdownAge = 0;
          if (!inIsland && was) events.push({ type: 'engineShutdown', ut, vesselId: vessel.id, partId: eventPartId(vessel, p), flameout: s.flameout });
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
   * Drop what no sample names any more, at `nowMs` with the viewer standing at `viewerTick`. A vessel whose
   * WORLDLINE says where it is at that tick stays, and is drawn on it from here on (`worldline`). True when the
   * list changed.
   */
  prune(nowMs: number, viewerTick?: number): boolean {
    let changed = false;
    for (const [id, t] of this.tracks) {
      const line = this.lines.get(id);
      if (nowMs - t.heardMs <= this.lostMs[t.band]) {
        // (A sample names it again: the samples draw it from here.)
        if (line && line.sinceMs !== null) line.sinceMs = null;
        continue;
      }
      if (line && viewerTick !== undefined && this.lineState(line, viewerTick) !== null) {
        if (line.sinceMs === null) line.sinceMs = nowMs;
        continue;
      }
      this.tracks.delete(id);
      this.lines.delete(id);
      this.lost++;
      changed = true;
    }
    if (changed) this.serial++;
    return changed;
  }

  // ------------------------------------------------------------------------------------- worldlines

  /**
   * THE COMMITTED WORLDLINE OF A VESSEL (`WorldlineMessage`; ARCHITECTURE 14: "a spent stage stays visible and
   * continuous after it leaves its island: near-tier samples while it is in the Reduced tier, the census while
   * it is passive, its fate's sampled worldline to its owner and to nearby viewers"; the lead's decision on
   * request lead-15, item 5). The near tier names a vessel only within its reach; past it, a vessel the picture
   * holds (it left the pilot's island, or was sampled) is carried by its worldline: when no sample has named it
   * for the band's time and a worldline states its place at the viewer's tick, the picture goes over to the
   * worldline within the blend's 150 ms and follows it to its end, which is the vessel's (its impact, its
   * expiry): it is then gone from the picture as any vessel no sample names. A sample that names the vessel
   * again takes it back.
   * A segment is a conic (evaluated exactly), an arc of 1 Hz samples (a cubic through the two samples about the
   * tick, their velocities its slopes), or a rest (a place on the turning body). A message replaces what was
   * held of its vessel; one without segments ends it. NO SERVER SENDS A FATE'S WORLDLINE YET: this is built
   * against the contract's message and proven with a crafted one (tests/unit/client/worldline.test.ts).
   */
  worldline(m: WorldlineMessage): void {
    if (m.segments.length === 0) {
      this.lines.delete(m.vesselId);
      return;
    }
    this.lines.set(m.vesselId, { segments: m.segments, sinceMs: this.lines.get(m.vesselId)?.sinceMs ?? null });
  }

  /** True while the picture draws `vesselId` on its worldline. */
  onWorldline(vesselId: string): boolean {
    return this.tracks.has(vesselId) && (this.lines.get(vesselId)?.sinceMs ?? null) !== null;
  }

  /** Where a worldline has its vessel at `tick`; null where it says nothing. */
  private lineState(line: Line, tick: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
    const ut = utOfTick(tick);
    for (const s of line.segments) {
      if (s.kind === 'conic') {
        if (tick < s.fromTick || tick > s.toTick) continue;
        const at = conicStateAtTime(s.conic, ut);
        return { bodyId: s.bodyId, r: at.r, v: at.v };
      }
      if (s.kind === 'rest') {
        if (tick < s.fromTick || tick > s.toTick) continue;
        const radius = this.nearFrames.info(s.bodyId).radius + s.altitude;
        const cl = Math.cos(s.latitude);
        const r = quat.rotate(this.nearFrames.orientAt(s.bodyId, ut), { x: radius * cl * Math.cos(s.longitude), y: radius * cl * Math.sin(s.longitude), z: radius * Math.sin(s.latitude) });
        return { bodyId: s.bodyId, r, v: v3.cross(this.nearFrames.info(s.bodyId).spin, r) };
      }
      const a = s.samples;
      if (a.length === 0 || tick < a[0]!.tick || tick > a[a.length - 1]!.tick) continue;
      let i = 0;
      while (i + 2 < a.length && a[i + 1]!.tick <= tick) i++;
      const p = a[i]!;
      const q = a[Math.min(i + 1, a.length - 1)]!;
      if (q.tick === p.tick) return { bodyId: s.bodyId, r: p.r, v: p.v };
      // The cubic through the two samples whose slopes are their velocities (exact to its fourth order for a second of flight).
      const h = (q.tick - p.tick) / TICKS_PER_SECOND;
      const u = (tick - p.tick) / (q.tick - p.tick);
      const u2 = u * u;
      const u3 = u2 * u;
      const mix = (c0: number, c1: number, c2: number, c3: number): Vec3 => ({
        x: c0 * p.r.x + c1 * h * p.v.x + c2 * q.r.x + c3 * h * q.v.x,
        y: c0 * p.r.y + c1 * h * p.v.y + c2 * q.r.y + c3 * h * q.v.y,
        z: c0 * p.r.z + c1 * h * p.v.z + c2 * q.r.z + c3 * h * q.v.z,
      });
      return { bodyId: s.bodyId, r: mix(2 * u3 - 3 * u2 + 1, u3 - 2 * u2 + u, -2 * u3 + 3 * u2, u3 - u2), v: v3.scale(mix(6 * u2 - 6 * u, 3 * u2 - 4 * u + 1, -6 * u2 + 6 * u, 3 * u2 - 2 * u), 1 / h) };
    }
    return null;
  }

  /** The state every tracked vessel is drawn with at the viewer's tick (the tests compare it with the server's at that tick). */
  statesAt(tick: number): Map<string, { bodyId: string; r: Vec3; v: Vec3; burning: boolean; band: 'near' | 'far'; drawn: boolean; rest: boolean; sampleTick: number }> {
    const out = new Map<string, { bodyId: string; r: Vec3; v: Vec3; burning: boolean; band: 'near' | 'far'; drawn: boolean; rest: boolean; sampleTick: number }>();
    for (const t of this.tracks.values()) {
      const s = this.stateAtTick(t, tick);
      out.set(t.id, { bodyId: t.bodyId, r: s.r, v: s.v, burning: t.burning, band: t.band, drawn: t.object !== null, rest: t.to.kind === 'rest', sampleTick: t.tick });
    }
    return out;
  }

  /** What the newest sample said of a vessel's engines; null when it is not tracked. */
  enginesOf(vesselId: string): { stage: number; burning: boolean; flameout: boolean; throttle: number; heardMs: number } | null {
    const t = this.tracks.get(vesselId);
    return t ? { stage: t.stage, burning: t.burning, flameout: t.flameout, throttle: t.throttle, heardMs: t.heardMs } : null;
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
    this.lines.clear();
  }
}
