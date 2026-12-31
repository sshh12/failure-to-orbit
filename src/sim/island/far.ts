/**
 * Objects of a clock that are in no island: a vessel coasting in vacuum is on rails
 * and costs nothing between its events (a passive vessel); a vessel held on a body rides it; debris in an
 * atmosphere is in the REDUCED tier, a point mass stepped at 2 Hz. Each object has its own sphere of
 * influence and crosses it by itself, at its own event instant. Numerics are v1's, unchanged.
 *
 * THE REDUCED TIER IS FOR DEBRIS ONLY (`isDebris`, and what the host protects): its model freezes the
 * attitude, lumps every part's temperature into one and removes the piece at the ground whatever it does
 * there. A vessel that is no debris is never given to it: `receive` refuses one that is in the air (it stays
 * in its island, at full fidelity), and one on rails whose conic meets the air WAITS at its entry, at the
 * tick of its entry, for the unattended run its host must give it (`FarSink.needsRun`, `nextRunTick`,
 * `step` / `advanceTo` with the island that takes it).
 *
 * A Reduced piece's state is that of its last half-second step (`FarObject.reducedTick`). Whoever compares
 * it with states of a tick uses `stateAt`; a piece that leaves the tier (`take`, `release`) is first
 * stepped over the rest, so that it is handed over with the state of the tick it is handed over at.
 *
 * The host says to which tick the objects are brought (`advanceTo`, `sync`); nothing here reads a clock.
 */
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { belowFloor } from '../bodies/shape';
import { ceilTick, nearestTick, SUN_SAMPLE_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import { propagate, type Orbit } from '../orbit/kepler';
import { landed, letGo } from '../support/hold';
import { isControllable, rideBody, stepVesselReduced, structureOf, type Vessel } from '../vessel';
import { REDUCED_DT, type Island, type IslandMember } from './api';
import { IslandEnv } from './environment';
import { comStateOf, setFromCom, type BodyFrames } from './frames';
import { computeRailsEvent, crossSoi, orbitOf, railsEventOf, railsStateAt, resolveTerrainEvent, shifted, type RailsEvent } from './rails';
import { TerrainPolicy, type TerrainRefusal } from './terrainPolicy';

const REDUCED_STEP_TICKS = REDUCED_DT * TICKS_PER_SECOND;

export interface FarObject {
  vessel: Vessel;
  bodyId: string;
  /** 'rails': on its conic, or held on the body; 'reduced': the 2 Hz point mass in an atmosphere. */
  tier: 'rails' | 'reduced';
  /** Orbit of the centre of mass while coasting; null while held or in the reduced tier. */
  orbit: Orbit | null;
  railsEvent: RailsEvent | null;
  /** Tick the reduced-tier state refers to. */
  reducedTick: number;
  bornTick: number;
  revision: number;
  controllable: boolean;
  env: IslandEnv;
  removed: boolean;
  /** A vessel that is no debris met the air: it stands at its entry state (the state at `reducedTick`) until its host takes it into an island. */
  waiting: boolean;
  /** Place in the order the objects are advanced in (the host's: the order its vessels came into being). */
  order: number;
  /** Held on its body, or on a conic that meets nothing (`FarOptions.clear`): nothing of it changes by itself, and no advance looks at it. Decided when it enters the set. */
  resting: boolean;
  /** The object is within reach of the ground of its (away) body and the set holds the body for it (`FarSet`, THE GROUND). Not state: its conic and its tier say it. */
  ground: boolean;
}

/** What a host gives the far set beside the frames. */
export interface FarOptions {
  /** The terrain request policy the set holds bodies with (a host hands it its own: `terrainPending` is then one promise). Default: one of the set's own. */
  policy?: TerrainPolicy;
  /**
   * The name in the set's slots, 'far:<id>:<body>'. Default 'far'. Two sets over ONE POLICY need two (a host with
   * a far set per clock gives each its clock's id). Sets over different policies need nothing: every policy takes
   * its slots under a name of its own (`TerrainPolicy.providerSlot`), whatever its sets are called.
   */
  id?: string;
  /** Told of every object that entered the set, left it, is gone, or was moved in time: what a host that writes its objects ahead has to look at again beside those that move by themselves. */
  changed?: (vesselId: string) => void;
  /** What a vessel becomes when it comes to rest here or goes on its conic, about `bodyId` at `tick`: the vessel its document makes. Default: it stays as it is. */
  settle?: (vessel: Vessel, bodyId: string, tick: number, bornTick: number) => Vessel;
  /** The conic meets nothing for ever, and whoever comes near it is told by the host: what is on it rests. Default: what is on a conic is looked at by every advance. */
  clear?: (orbit: Orbit) => boolean;
  /** Told of an object that comes to rest on its conic here. */
  coasts?: (o: FarObject) => void;
}

/**
 * What the Reduced tier may fly, read off the vessel: nobody can command it (no command authority), nobody
 * is aboard, no chute is open, and it is no assembly of docked craft. The host adds its own reasons
 * (`FarSet.protect`: a vessel some session targets, has selected, or owns a seat on).
 */
export function isDebris(v: Vessel): boolean {
  if (isControllable(v) || v.links.length > 0) return false;
  for (const p of v.parts) {
    for (const m of p.modules) {
      if (m.type === 'command' && m.crew > 0) return false;
      if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full')) return false;
    }
  }
  return true;
}

/** What the far set tells its host. */
export interface FarSink {
  event(e: SimEvent): void;
  /** An object is gone: it burned up, hit the ground, or left through `remove`. `ut` is the instant of the fate. */
  removed(o: FarObject, reason: 'burnedUp' | 'impact', ut: number): void;
  /** A vessel that is no debris met the air at `tick` and waits there: it needs an island of its own (an unattended run). */
  needsRun?(o: FarObject, tick: number): void;
}

export class FarSet {
  /** Every object in the host's order. An advance never walks it: what is at rest costs nothing between two questions about it. */
  readonly objects: readonly FarObject[] = [];
  /** The objects that are not at rest, in the same order: all that an advance, an event or a fate can concern. */
  readonly moving: readonly FarObject[] = [];
  /** The objects at rest that nobody can command, the lightest first. */
  private readonly litter: FarObject[] = [];
  private readonly byId = new Map<string, FarObject>();
  /** Objects are gone that `compact` has not dropped yet. */
  private stale = false;
  /** The tick the ages were last stamped at. */
  private agedAt = -Infinity;
  /** The host's own reasons to keep a vessel out of the Reduced tier (it is targeted, selected, owned by a session). */
  protect: (vessel: Vessel) => boolean = () => false;

  readonly policy: TerrainPolicy;
  private readonly slotId: string;
  private readonly changed: (vesselId: string) => void;
  private readonly settle: NonNullable<FarOptions['settle']>;
  private readonly clearConic: NonNullable<FarOptions['clear']>;
  private readonly coasts: NonNullable<FarOptions['coasts']>;
  /** Per away body: how many objects need its ground (the set holds the body while any does). */
  private readonly holds = new Map<string, number>();

  constructor(
    private readonly frames: BodyFrames,
    private readonly sink: FarSink,
    options: FarOptions = {},
  ) {
    this.policy = options.policy ?? new TerrainPolicy(frames.terrain);
    this.slotId = options.id ?? 'far';
    this.changed = options.changed ?? ((): void => undefined);
    this.settle = options.settle ?? ((vessel) => vessel);
    this.clearConic = options.clear ?? ((): boolean => false);
    this.coasts = options.coasts ?? ((): void => undefined);
  }

  /** The Reduced tier may fly this vessel. */
  reducible(vessel: Vessel): boolean {
    return isDebris(vessel) && !this.protect(vessel);
  }

  // ------------------------------------------------------------------------------------- the ground

  /**
   * THE GROUND OF AN AWAY BODY, outside an island (the island's rule: ./island.ts, THE GROUND). An object NEEDS
   * the ground of its body when it is in the Reduced tier, when its conic's events wait for it ('terrain'), when
   * debris is about to enter the air, and when its conic comes below the top of the body's elevation range (the
   * search for the ground ahead of it asks heights then); one that is held on its body rides it and asks nothing. The set holds the body, under one slot per body, while
   * any object needs it, and AN OBJECT THAT NEEDS A BODY THAT IS NOT IN DOES NOT MOVE ON: its events and its
   * Reduced steps wait (`lagging`; it is not handed to an island meanwhile) and are made, at their own instants,
   * by the first advance after the body is in. The host does not advance its clock while `terrainHeld`. A
   * request is never in within the call that makes it, loaded or not, so the same states wait on every host.
   */
  private away(bodyId: string): boolean {
    const base = this.frames.base(bodyId);
    return !base.home && base.hasTerrain && !base.noSurface;
  }

  private slot(bodyId: string): string {
    return `far:${this.slotId}:${bodyId}`;
  }

  private groundIn(bodyId: string): boolean {
    return this.frames.base(bodyId).home || this.policy.holds(this.slot(bodyId), bodyId);
  }

  private needs(o: FarObject): boolean {
    if (o.removed || o.waiting || !this.away(o.bodyId)) return false;
    if (o.tier === 'reduced') return true;
    if (o.orbit === null) return false;
    const ev = o.railsEvent;
    if (ev !== null && (ev.kind === 'terrain' || (ev.kind === 'atmosphere' && this.reducible(o.vessel)))) return true;
    // (Its conic comes below the shell of the body's highest ground: the search for the ground ahead of it asks heights.)
    const base = this.frames.base(o.bodyId);
    return this.frames.pathBelow(o.bodyId, o.orbit, base.def.ocean ? Math.max(base.top, base.def.ocean.seaLevel) : base.top);
  }

  /** The set's hold of the object's body follows what the object needs now (after its conic, its event or its tier changed). */
  private regard(o: FarObject): void {
    const need = this.needs(o);
    if (need === o.ground) return;
    o.ground = need;
    const n = (this.holds.get(o.bodyId) ?? 0) + (need ? 1 : -1);
    if (n > 0) {
      this.holds.set(o.bodyId, n);
      if (need && n === 1) this.policy.hold(this.slot(o.bodyId), o.bodyId);
    } else {
      this.holds.delete(o.bodyId);
      this.policy.drop(this.slot(o.bodyId));
    }
  }

  /** The object leaves its body, or the set: it needs nothing here any more. */
  private forget(o: FarObject): void {
    if (!o.ground) return;
    o.ground = false;
    const n = (this.holds.get(o.bodyId) ?? 1) - 1;
    if (n > 0) this.holds.set(o.bodyId, n);
    else {
      this.holds.delete(o.bodyId);
      this.policy.drop(this.slot(o.bodyId));
    }
  }

  /** The object needs a body that is not in: it waits where its last event left it. */
  lagging(o: FarObject): boolean {
    return o.ground && !this.groundIn(o.bodyId);
  }

  /** True while a body an object needs is not in (a request that was refused or failed is asked again here): the host does not advance its clock. */
  terrainHeld(): boolean {
    let held = false;
    for (const bodyId of this.holds.keys()) {
      const slot = this.slot(bodyId);
      if (this.policy.stateOf(slot) === 'in') continue;
      this.policy.retry(slot);
      held = true;
    }
    return held;
  }

  /** The authority's refusal that holds the set; null = none. */
  terrainRefusal(): TerrainRefusal | null {
    if (this.policy.refused === 0) return null;
    for (const { slot, refusal } of this.policy.refusals()) if (this.holds.has(refusal.bodyId) && slot === this.slot(refusal.bodyId)) return refusal;
    return null;
  }

  /** The environment of an object at `ut`: it has the ground of an away body only while it needs it and the set's hold is in. */
  envOf(o: FarObject, ut: number): IslandEnv {
    const env = this.frames.aim(o.env, o.bodyId, o.vessel.r, ut);
    if (!env.ground) env.ground = o.ground && this.groundIn(o.bodyId);
    return env;
  }

  /** An object is gone by the host's own rule (an expiry): out of the set at the next `compact`, and what it held is let go. */
  discard(o: FarObject): void {
    this.end(o);
    this.forget(o);
  }

  private end(o: FarObject): void {
    o.removed = true;
    this.stale = true;
    this.changed(o.vessel.id);
  }

  /** The object goes to another set as it is: out of this one at once, with what it held of an away body let go. */
  withdraw(o: FarObject): void {
    this.drop(o);
    this.forget(o);
  }

  /** An object another set gave up (`withdraw`) goes on in this one. */
  accept(o: FarObject): void {
    this.insert(o);
  }

  /** Everything the set holds of the terrain authority is given back (the host lets go of the set). */
  dispose(): void {
    for (const o of this.objects) o.ground = false;
    for (const bodyId of this.holds.keys()) this.policy.drop(this.slot(bodyId));
    this.holds.clear();
  }

  private inAir(bodyId: string, r: Vec3, ut: number): boolean {
    const atm = this.frames.base(bodyId).def.atmosphere;
    return atm !== null && atm !== undefined && this.frames.altitudeAt(bodyId, r, ut) < atm.simTop;
  }

  /**
   * The state of an object at `tick`, for a comparison with states of that tick. A Reduced piece is carried
   * on from its last step by its velocity (its own model moves it in whole half seconds; over the rest the
   * difference is metres, against a join distance of a kilometre).
   */
  stateAt(o: FarObject, tick: number): { r: Vec3; v: Vec3 } {
    const v = o.vessel;
    if (o.tier !== 'reduced' || o.reducedTick >= tick) return { r: v.r, v: v.v };
    return { r: v3.addScaled(v.r, v.v, (tick - o.reducedTick) / TICKS_PER_SECOND), v: v.v };
  }

  /** A Reduced piece that leaves the tier is stepped by its own model over the rest of its half second. False when that removed it. */
  private finishReduced(o: FarObject, tick: number): boolean {
    const rest = tick - o.reducedTick;
    if (o.tier !== 'reduced' || rest <= 0) return true;
    const res = stepVesselReduced(o.vessel, this.envOf(o, utOfTick(o.reducedTick)), rest / TICKS_PER_SECOND);
    o.reducedTick = tick;
    if (res.removed === null) return true;
    this.remove(o, res.removed, utOfTick(tick));
    return false;
  }

  /** The first tick at which a vessel that is no debris meets the air on its conic and needs a run (a rails advance of the clock lands there); Infinity = none. */
  nextRunTick(): number {
    return this.nextRun()?.tick ?? Infinity;
  }

  /** That tick with the vessel that meets the air at it (a host that cannot coast past it says whose entry it is); null = none. */
  nextRun(): { tick: number; object: FarObject } | null {
    let first: { tick: number; object: FarObject } | null = null;
    for (const o of this.moving) {
      const ev = o.railsEvent;
      if (o.removed || o.waiting || !ev || ev.kind !== 'atmosphere' || this.reducible(o.vessel)) continue;
      const tick = ceilTick(ev.ut);
      if (first === null || tick < first.tick) first = { tick, object: o };
    }
    return first;
  }

  /**
   * The waiting vessels about `island`'s body enter it at `tick` and fly on there at full fidelity,
   * unattended. One about another body goes on waiting, HELD at its entry state, until a host has an island
   * about that body for it (a host with one island: when its pilot takes the vessel). Returns how many entered
   * the island.
   */
  runsInto(island: Island, tick: number): number {
    let entered = 0;
    for (const o of this.moving.slice()) {
      if (o.removed || !o.waiting) continue;
      if (o.bodyId === island.bodyId) {
        this.drop(o);
        this.forget(o);
        island.add(o.vessel, { bornTick: o.bornTick, revision: o.revision, entering: true });
        entered++;
      }
    }
    if (entered > 0) island.refreshMargins();
    return entered;
  }

  find(vesselId: string): FarObject | null {
    const o = this.byId.get(vesselId);
    if (!o || o.removed) return null;
    this.age(o);
    return o;
  }

  /**
   * Take a vessel over at `tick` (it left an island, or it starts outside one). `orbit` and `railsEvent` are
   * the conic it is already on, when it is on one: the object goes on from the same epoch state. Without
   * them a free vessel inside an atmosphere enters the reduced tier and any other goes on rails from its
   * state at the tick.
   */
  add(vessel: Vessel, bodyId: string, tick: number, from: { bornTick: number; revision: number; orbit: Orbit | null; railsEvent: RailsEvent | null; order: number }): FarObject {
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    // (Outside an island nothing carries it.)
    if (vessel.hold !== null && !landed(vessel)) letGo(vessel);
    const o: FarObject = { vessel, bodyId, tier: 'rails', orbit: null, railsEvent: null, reducedTick: tick, bornTick: from.bornTick, revision: from.revision, controllable: isControllable(vessel), env: new IslandEnv(this.frames.terrain, null), removed: false, waiting: false, order: from.order, resting: vessel.hold !== null, ground: false };
    o.env.sunDir = vessel.sun.dir;
    o.env.sunVisibility = vessel.sun.visibility;
    if (vessel.hold === null) {
      // (Judged at the centre of mass, as an island and the directory judge it: a ship that has just climbed out of
      // the air with its origin still in it would be handed back at the tick it was let go, for ever.)
      if (this.inAir(bodyId, comStateOf(vessel).r, utOfTick(tick))) {
        // Debris flies on in the Reduced tier; anything else waits for its run.
        if (this.reducible(vessel)) o.tier = 'reduced';
        else o.waiting = true;
      } else if (from.orbit !== null) {
        o.orbit = from.orbit;
        o.railsEvent = from.railsEvent;
      } else this.toRails(o, utOfTick(tick));
    }
    if (o.tier === 'rails' && !o.waiting) this.settled(o, tick);
    this.rests(o);
    this.insert(o);
    this.regard(o);
    if (o.waiting) this.sink.needsRun?.(o, tick);
    return o;
  }

  /**
   * A member AS IT WAS HELD BEFORE (a host that makes a far set again from what its store holds of each member,
   * and a migration): every field as given, NOTHING DECIDED by where the vessel is or by
   * what the host protects, and the sink is told nothing. `add` decides the tier of a vessel that is handed
   * over; a member that is made again has its tier already, and `add` would decide another for a Reduced piece that
   * was debris when it entered the tier and is protected now. The vessel is the object's state at `reducedTick` (a Reduced
   * piece's last step, a waiting ship's entry) or wherever it was last brought to (on a conic, held: both are
   * evaluated when asked for). The set's hold of an away body follows what the object needs, as after `add`.
   * A state the set itself never holds is refused: a conic with anything but a free vessel on rails that does
   * not wait, an event without a conic, a held vessel that is Reduced or waits, a free vessel on rails with
   * neither a conic nor a wait.
   */
  adopt(vessel: Vessel, bodyId: string, state: { tier: 'rails' | 'reduced'; waiting: boolean; orbit: Orbit | null; railsEvent: RailsEvent | null; reducedTick: number; bornTick: number; revision: number; order: number }): FarObject {
    const free = vessel.hold === null;
    const refuse = (why: string): never => {
      throw new Error(`far set: "${vessel.id}" cannot be adopted as given: ${why}`);
    };
    if (state.orbit !== null && (!free || state.tier !== 'rails' || state.waiting)) refuse('a conic is that of a free vessel on rails that does not wait');
    if (state.orbit === null && state.railsEvent !== null) refuse('an event without a conic');
    if (!free && (state.tier === 'reduced' || state.waiting)) refuse('a vessel held on its body is neither Reduced nor waiting');
    if (state.tier === 'reduced' && state.waiting) refuse('a Reduced piece does not wait');
    if (free && state.tier === 'rails' && !state.waiting && state.orbit === null) refuse('a free vessel on rails has a conic, or waits');
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    const o: FarObject = { vessel, bodyId, tier: state.tier, orbit: state.orbit, railsEvent: state.railsEvent, reducedTick: state.reducedTick, bornTick: state.bornTick, revision: state.revision, controllable: isControllable(vessel), env: new IslandEnv(this.frames.terrain, null), removed: false, waiting: state.waiting, order: state.order, resting: !free, ground: false };
    o.env.sunDir = vessel.sun.dir;
    o.env.sunVisibility = vessel.sun.visibility;
    this.rests(o);
    this.insert(o);
    this.regard(o);
    return o;
  }

  /** Objects are advanced in the host's order, whatever the order they came in: the events of one advance come out in it. */
  private insert(o: FarObject): void {
    const place = (list: FarObject[], after: (x: FarObject) => boolean): void => {
      let at = list.length;
      while (at > 0 && after(list[at - 1]!)) at--;
      list.splice(at, 0, o);
    };
    place(this.objects as FarObject[], (x) => x.order > o.order);
    if (!o.resting) place(this.moving as FarObject[], (x) => x.order > o.order);
    else if (!o.controllable) place(this.litter, (x) => x.vessel.mp.mass > o.vessel.mp.mass);
    this.byId.set(o.vessel.id, o);
    this.changed(o.vessel.id);
    if (o.resting && o.orbit !== null) this.coasts(o);
  }

  /** An object on a conic that meets nothing has no event ahead of it. */
  private rests(o: FarObject): void {
    if (o.orbit === null || !this.clearConic(o.orbit)) return;
    o.resting = true;
    o.railsEvent = null;
  }

  /** The object is at rest or on its conic from `tick` on. */
  private settled(o: FarObject, tick: number): void {
    o.vessel = this.settle(o.vessel, o.bodyId, tick, o.bornTick);
    o.controllable = isControllable(o.vessel);
    o.env.sunDir = o.vessel.sun.dir;
    o.env.sunVisibility = o.vessel.sun.visibility;
  }

  /** Out of every list of the set. */
  private drop(o: FarObject): void {
    for (const list of [this.objects as FarObject[], this.moving as FarObject[], this.litter]) {
      const at = list.indexOf(o);
      if (at >= 0) list.splice(at, 1);
    }
    if (this.byId.get(o.vessel.id) === o) this.byId.delete(o.vessel.id);
    this.changed(o.vessel.id);
  }

  /** What rests here that nobody can command and that is lighter than `massKg`. */
  lighterAtRest(massKg: number): FarObject[] {
    const out: FarObject[] = [];
    for (const o of this.litter) {
      if (!(o.vessel.mp.mass < massKg)) break;
      if (!o.removed) out.push(o);
    }
    return out;
  }

  /**
   * Give a vessel up at `tick` (it enters an island): it is brought to the tick first, a Reduced piece by a
   * last step of its own model over the rest of its half second. Null when it is gone.
   */
  take(vesselId: string, tick: number): FarObject | null {
    const o = this.find(vesselId);
    if (!o) return null;
    this.sync(o, tick);
    // (One that waits for its body is not at the tick: it stays until the body is in.)
    if (o.removed || this.lagging(o) || !this.finishReduced(o, tick)) return null;
    this.drop(o);
    this.forget(o);
    return o;
  }

  /**
   * A member leaves `island` for the far set at the island's tick (it has parted): it goes on
   * from the conic it is on, is held on its body, or enters the reduced tier. `order` as for `add`. Null
   * when there is no such member, and when the far set REFUSES it: a vessel that is no debris, free in the air.
   */
  receive(island: Island, vesselId: string, order: number, unhosted = false): FarObject | null {
    const m = island.member(vesselId);
    if (!m) return null;
    // A free vessel in the air would enter the Reduced tier: only debris may. Anything else stays in its island
    // (`unhosted`: the island itself is given up, so there is nothing to stay in; the vessel then waits for a run).
    // (Judged at the CENTRE OF MASS, the point whose conic had the entry event: a ship that entered the island at its
    // entry tick with its origin a metre above the top of the air is in the air, and is not taken back to ride that conic.)
    if (!unhosted && m.vessel.hold === null && !this.reducible(m.vessel) && this.inAir(island.bodyId, v3.add(island.stateOf(vesselId)!.r, quat.rotate(m.vessel.q, m.vessel.mp.com)), island.ut)) return null;
    const from = { bornTick: m.bornTick, revision: m.revision, orbit: m.orbit, railsEvent: m.railsEvent, order };
    const bodyId = island.bodyId;
    const vessel = island.remove(vesselId, 'left')!;
    return this.add(vessel, bodyId, island.tick, from);
  }

  /** An object enters `island` at `tick` (brought to the tick first: `take`), on its conic when it is on one. Null when it is gone or about another body. */
  release(island: Island, vesselId: string, tick: number): IslandMember | null {
    const found = this.find(vesselId);
    if (found) this.sync(found, tick);
    if (!found || found.removed || found.bodyId !== island.bodyId) return null;
    const o = this.take(vesselId, tick);
    if (!o) return null;
    return island.add(o.vessel, { bornTick: o.bornTick, revision: o.revision, conic: o.orbit ? { orbit: o.orbit, event: o.railsEvent } : undefined });
  }

  /**
   * Formation, the joining half: every object is brought to `tick`, and one about the
   * island's body inside the join distance of any member (`Island.reach`) enters the island, in the set's
   * order, each seeing the members that joined before it. Returns how many joined.
   */
  joinInto(island: Island, tick: number): number {
    let joined = 0;
    for (const o of this.objects.slice()) {
      if (o.removed) continue;
      this.sync(o, tick);
      if (o.removed || o.waiting || o.bodyId !== island.bodyId || this.lagging(o)) continue;
      // States of one instant: a Reduced piece is read at the tick, not at its last step.
      const at = this.stateAt(o, tick);
      if (!island.reach({ r: at.r, v: at.v, radius: structureOf(o.vessel).boundingRadius }).joins) continue;
      if (this.release(island, o.vessel.id, tick)) joined++;
    }
    return joined;
  }

  /** Drop the objects that are gone. */
  compact(): void {
    if (!this.stale) return;
    this.stale = false;
    for (const o of this.objects.filter((x) => x.removed)) {
      this.forget(o);
      this.drop(o);
    }
  }

  /** One tick of the clock for every object: the reduced tier steps when a whole step fits, a coasting object only at its events. `host`: the island that takes the vessels that then need a run (`runsInto`). */
  step(tickNew: number, host?: Island): void {
    const utNew = utOfTick(tickNew);
    for (let k = 0; k < this.moving.length; k++) {
      const o = this.moving[k]!;
      if (o.removed || o.waiting) continue;
      if (o.tier === 'reduced') this.advanceReduced(o, utNew);
      else if (o.railsEvent && o.railsEvent.ut <= utNew) this.advanceOnRails(o, utNew);
    }
    if (host) this.runsInto(host, tickNew);
  }

  /** A rails advance of the clock to `tick`: the reduced tier and the objects with an event on the way. */
  advanceTo(tick: number, host?: Island): void {
    const target = utOfTick(tick);
    for (let k = 0; k < this.moving.length; k++) {
      const o = this.moving[k]!;
      if (o.removed || o.waiting) continue;
      if (o.tier === 'reduced') this.advanceReduced(o, target);
      else if (o.railsEvent && o.railsEvent.ut <= target) this.advanceOnRails(o, target);
    }
    if (host) this.runsInto(host, tick);
  }

  /** Bring an object to `tick` (whoever reads its state asks first). */
  sync(o: FarObject, tick: number): void {
    if (o.removed || o.waiting) return;
    const ut = utOfTick(tick);
    if (o.tier === 'reduced') this.advanceReduced(o, ut);
    else if (o.vessel.hold !== null) rideBody(o.vessel, this.envOf(o, ut), 0);
    else this.advanceOnRails(o, ut);
    this.age(o);
  }

  /**
   * Age of every object at `tick` (they are not stepped: the vessel package only counts the steps it is given).
   * A vessel that waits for its run stands at the state of the tick it began to wait at, its age with it: time
   * does not pass for it until an island takes it (the age is the island's from there). One at rest is stamped when
   * somebody looks at it (`find`, `sync`).
   */
  stampAges(tick: number): void {
    this.agedAt = tick;
    for (const o of this.moving) o.vessel.age = ((o.waiting ? o.reducedTick : tick) - o.bornTick) / TICKS_PER_SECOND;
  }

  private age(o: FarObject): void {
    if (o.resting && this.agedAt >= o.reducedTick) o.vessel.age = (this.agedAt - o.bornTick) / TICKS_PER_SECOND;
  }

  /** A time shift of the whole clock by `shiftTicks` to the instant `to` (the host's debug jump): orbits are re-made at the new epoch. */
  shiftClock(shiftTicks: number, from: number, to: number): void {
    for (const o of this.objects) {
      if (o.orbit) {
        const s = propagate(o.orbit, from);
        o.orbit = orbitOf(this.frames, o.bodyId, s, to);
        if (o.railsEvent) o.railsEvent = railsEventOf(this.frames, o.bodyId, o.orbit, to, false);
        this.regard(o);
      }
      o.reducedTick += shiftTicks;
      o.bornTick += shiftTicks;
      this.changed(o.vessel.id);
    }
  }

  private toRails(o: FarObject, ut: number): void {
    o.orbit = orbitOf(this.frames, o.bodyId, comStateOf(o.vessel), ut);
    o.tier = 'rails';
    o.railsEvent = railsEventOf(this.frames, o.bodyId, o.orbit, ut, false);
    o.revision++;
    this.regard(o);
  }

  private refreshSun(o: FarObject, ut: number): void {
    o.vessel.sun = this.frames.sunSample(o.bodyId, o.vessel.r, ut);
    o.env.sunDir = o.vessel.sun.dir;
    o.env.sunVisibility = o.vessel.sun.visibility;
  }

  /** Move a coasting object to `utNew`, processing its events in (now, utNew] exactly at their times. False when it is gone. */
  private advanceOnRails(o: FarObject, utNew: number): boolean {
    const f = this.frames;
    for (let guard = 0; guard < 64; guard++) {
      const ev = o.railsEvent;
      if (!ev || ev.ut > utNew || o.orbit === null) break;
      // It needs a body that is not in: its events wait (the first advance after the body is in makes them, at their own instants).
      if (this.lagging(o)) break;
      if (ev.kind === 'terrain') {
        o.railsEvent = resolveTerrainEvent(f, o.bodyId, o.orbit, ev);
        this.regard(o);
        continue;
      }
      const s = propagate(o.orbit, ev.ut);
      if (ev.kind === 'soiEnter' || ev.kind === 'soiExit') {
        const from = o.bodyId;
        const x = crossSoi(f, from, { ut: ev.ut, kind: ev.kind, nextBodyId: ev.nextBodyId });
        const t = shifted(s, x);
        this.forget(o);
        o.bodyId = x.to;
        o.orbit = orbitOf(f, x.to, t, ev.ut);
        this.sink.event({ type: 'soiChange', ut: ev.ut, vesselId: o.vessel.id, fromBodyId: from, toBodyId: x.to });
        o.revision++;
        o.railsEvent = railsEventOf(f, x.to, o.orbit, ev.ut, true);
        this.regard(o);
        continue;
      }
      if (ev.kind === 'atmosphere') {
        // The reduced tier's steps start at the first whole tick at or after the entry.
        const entryTick = Math.min(ceilTick(ev.ut), nearestTick(utNew));
        const at = propagate(o.orbit, utOfTick(entryTick));
        setFromCom(o.vessel, at.r, at.v);
        o.orbit = null;
        o.railsEvent = null;
        o.reducedTick = entryTick;
        if (!this.reducible(o.vessel)) {
          // No debris: it stands here, at this tick's state, until its host has an island fly it.
          o.waiting = true;
          this.regard(o);
          this.sink.needsRun?.(o, entryTick);
          return true;
        }
        o.tier = 'reduced';
        this.regard(o);
        return this.advanceReduced(o, utNew);
      }
      if (ev.kind === 'impact') {
        setFromCom(o.vessel, s.r, s.v);
        this.remove(o, 'impact', ev.ut);
        return false;
      }
      // 'recheck': end of a closed revolution or of the prediction horizon.
      o.railsEvent = computeRailsEvent(f, o.bodyId, o.orbit, ev.ut + 1e-3);
      if (o.railsEvent && o.railsEvent.ut <= ev.ut) o.railsEvent = null;
      this.regard(o);
    }
    if (o.orbit !== null) {
      const s = railsStateAt(o.orbit, utNew);
      setFromCom(o.vessel, s.r, s.v);
    }
    return true;
  }

  private advanceReduced(o: FarObject, utNew: number): boolean {
    const f = this.frames;
    const v = o.vessel;
    const tickNew = nearestTick(utNew);
    while (o.reducedTick + REDUCED_STEP_TICKS <= tickNew) {
      // The body it needs is not in: its steps wait, and are made from here when it is.
      if (this.lagging(o)) return true;
      const t = utOfTick(o.reducedTick);
      const env = this.envOf(o, t);
      // The reduced tier samples the sun at a tenth of the rate: at the first of its steps after every tenth sample tick.
      if (o.reducedTick % (SUN_SAMPLE_TICKS * 10) < REDUCED_STEP_TICKS) this.refreshSun(o, t);
      const res = stepVesselReduced(v, env, REDUCED_DT);
      o.reducedTick += REDUCED_STEP_TICKS;
      // A body without a surface has no ground for a piece to hit: it is gone below the body's floor (the rule of an
      // island's members, `belowFloor`, measured from the spheroid).
      if (res.removed === null && belowFloor(f.base(o.bodyId).def, quat.rotateInv(f.orientAt(o.bodyId, utOfTick(o.reducedTick)), v.r))) res.removed = 'burnedUp';
      if (res.removed !== null) {
        this.remove(o, res.removed, utOfTick(o.reducedTick));
        return false;
      }
      // Out of the atmosphere on a coast: Kepler takes over.
      const info = f.info(o.bodyId);
      const alt = f.altitudeAt(o.bodyId, v.r, utOfTick(o.reducedTick));
      const atm = info.def.atmosphere;
      if ((!atm || alt >= atm.simTop) && v3.dot(v.r, v.v) > 0) {
        o.orbit = orbitOf(f, o.bodyId, comStateOf(v), utOfTick(o.reducedTick));
        o.tier = 'rails';
        o.railsEvent = railsEventOf(f, o.bodyId, o.orbit, utOfTick(o.reducedTick), false);
        this.settled(o, o.reducedTick);
        this.regard(o);
        return this.advanceOnRails(o, utNew);
      }
    }
    return true;
  }

  private remove(o: FarObject, reason: 'burnedUp' | 'impact', ut: number): void {
    if (o.removed) return;
    this.end(o);
    this.forget(o);
    this.sink.removed(o, reason, ut);
  }
}
