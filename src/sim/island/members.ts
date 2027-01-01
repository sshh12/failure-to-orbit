/**
 * THE MEMBERS OF AN ISLAND: their records, the lists that follow their modes (slot order, active, Armed), coming, leaving and
 * changing name, and what is made true of a member whose part set changed.
 */
import { type Quat, quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { SUN_SAMPLE_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { Track } from '../frames/track';
import type { Orbit } from '../orbit/kepler';
import type { Laid } from '../support/hold';
import { isControllable, structureOf, type Vessel } from '../vessel';
import { type AddOptions, type Departure, ISLAND_CALL_ACCOUNT, type IslandMember, type MemberMode, type MemberTier, type NascentOrigin, type PairRef, type ReservationState } from './api';
import type { ArmedModel } from './armed';
import { conicEvent, toRails } from './conics';
import { dockingMemberGone, dockingRenamed, dockingStructureChanged } from './docking';
import { IslandEnv } from './environment';
import { awayGround, dropGround } from './ground';
import { applyNow } from './inputs';
import { memberMustIntegrate } from './integration';
import type { IslandImpl } from './island';
import { orderedPair } from './pairs';
import { type RailsEvent, railsStateAt } from './rails';
import { anchor, envAt, placeCom, posOf, rebase, refAt, setReference, sunToEnv, velOf } from './reference';
import { end } from './report';
import { wakeUnsupported } from './rest';
import { unman } from '../control/stations';
import { helmFollowsLife, newSeat, profilesOf } from './seats';
import { following } from './twins';

export const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A member with everything the island keeps about it (the read view is `IslandMember`). */
export interface Rec {
  vessel: Vessel;
  slot: number;
  mode: MemberMode;
  tier: MemberTier;
  orbit: Orbit | null;
  railsEvent: RailsEvent | null;
  pilot: string | null;
  attended: boolean;
  bornTick: number;
  revision: number;
  controllable: boolean;
  thresholdWatch: boolean;
  terrainRegime: boolean;
  /** Below this altitude, m above the mean radius, a step reads the full-detail ground (`regimeAt`); NaN = not looked at since it came or was restored. Not state: the member's state says it. */
  fineBelow: number;
  previous: { r: Vec3; v: Vec3; q: Quat } | null;
  trackHold: boolean;
  /** Seconds without any force while integrated. */
  coastTime: number;
  /** Integrate until the vessel's own state says it must be (a vessel that left rails at an atmosphere entry or before the ground). */
  forceIntegrate: boolean;
  /** Inside the armed margin of another member: both are integrated. */
  nearOther: boolean;
  env: IslandEnv;
  /** The environment of the member's read-outs (`environmentOf`); made when first asked for. */
  viewEnv: IslandEnv | null;
  prevR: Vec3;
  prevV: Vec3;
  prevQ: Quat;
  /** The body rate before the member's last step (the strength of its docked links reads the change; not state). */
  prevW: Vec3;
  admittedFromHead: number | null;
  reservation: ReservationState;
  /** The host keeps the member from every weld (the `protect` input). State. */
  protected: boolean;
  removed: boolean;
  /** Armed: the tick the vessel's own r, v and age were last brought to (they are evaluated from the conic when read); -1 = not current. */
  stateTick: number;
  /** Armed: the sun sample of the vessel is current up to this tick. */
  sunTick: number;
  /** Armed: place in the tier's list; -1 = not Armed. */
  armedAt: number;
  /** Armed: the instant its conic comes down to the terrain gate (it leaves the tier there); null = never. */
  gateUt: number | null;
  /** Armed: its conic comes within reach of the ground of the island's body (the island holds the body for it). Not state: the conic says it. */
  groundPath: boolean;
  /** What the Armed tier's schedule knows of this member (./armed.ts); events that carry another serial are void. Not state. */
  model: ArmedModel | null;
  serial: number;
  evSerial: number;
  /** Where it is through the tick under way, for whoever stands on it (./carriers.ts). Not state. */
  track: Track | null;
  /** What it laid on others that feel it in its last step, by their ids: they feel it in their next. Never written into. */
  laid: readonly (Laid & { on: string })[];
  /** What bore it at the end of its last step and was itself under way; null: nothing, or what stands still. Not state: the next step says it. */
  on: Rec | null;
}

export function newRec(island: IslandImpl, vessel: Vessel, o: AddOptions): Rec {
  if (!(vessel.mp.mass > 0)) structureOf(vessel);
  return {
    vessel,
    slot: 0,
    mode: vessel.hold !== null ? 'landed' : 'integrated',
    tier: 'full',
    orbit: null,
    railsEvent: null,
    pilot: o.pilot ?? null,
    attended: o.attended ?? false,
    bornTick: o.bornTick ?? island.tick,
    revision: o.revision ?? 0,
    controllable: isControllable(vessel),
    thresholdWatch: false,
    terrainRegime: false,
    fineBelow: NaN,
    previous: null,
    trackHold: false,
    coastTime: 0,
    forceIntegrate: false,
    nearOther: false,
    env: new IslandEnv(island.deps.terrain, island.deps.rules.terrain.requestRadarAltitude),
    viewEnv: null,
    prevR: v3.clone(vessel.r),
    prevV: v3.clone(vessel.v),
    prevQ: quat.clone(vessel.q),
    prevW: v3.clone(vessel.w),
    admittedFromHead: o.admittedFromHead ?? null,
    reservation: 'none',
    protected: false,
    removed: false,
    stateTick: -1,
    sunTick: -1,
    armedAt: -1,
    gateUt: null,
    groundPath: false,
    model: null,
    serial: 0,
    evSerial: 0,
    track: null,
    laid: [],
    on: null,
  };
}

function insert(island: IslandImpl, rec: Rec): void {
  let i = 0;
  let end = island.recs.length;
  while (i < end) {
    const mid = (i + end) >> 1;
    if (byId(island.recs[mid]!.vessel.id, rec.vessel.id) < 0) i = mid + 1;
    else end = mid;
  }
  if (i < island.recs.length && island.recs[i]!.vessel.id === rec.vessel.id) throw new Error(`island ${island.id}: vessel "${rec.vessel.id}" is already a member`);
  island.recs.splice(i, 0, rec);
  for (let k = i; k < island.recs.length; k++) island.recs[k]!.slot = k;
  island.byVesselId.set(rec.vessel.id, rec);
  activate(island, rec);
  if (island.mode === 'authoritative') island.supports.enter(rec);
}

export function add(island: IslandImpl, vessel: Vessel, options: AddOptions = {}): IslandMember {
  // (Nobody comes with it: whoever sat in it takes their seat here anew.)
  unman(vessel, profilesOf(island));
  const rec = newRec(island, vessel, options);
  insert(island, rec);
  sunToEnv(island, rec);
  // The age of a member is the island's time since it came into being (the vessel package only counts the steps it is given).
  vessel.age = (island.tick - rec.bornTick) / TICKS_PER_SECOND;
  if (island.reference !== null) {
    // The vessel is given in BCI: its state becomes the offset from the reference point.
    const o = refAt(island, island.ut);
    vessel.r = v3.sub(vessel.r, o.r);
    vessel.v = v3.sub(vessel.v, o.v);
  }
  // (Without a reference orbit yet the state stays BCI: `frameUp` makes the orbit for the whole member set.)
  if (options.conic && vessel.hold === null) {
    rec.orbit = options.conic.orbit;
    rec.railsEvent = options.conic.event;
    rec.mode = 'rails';
    // About an away body the ground ahead of a MEMBER's conic is looked for higher than the event it comes with was
    // (`BodyFrames.memberSurface`; outside an island a piece meets the stable surface itself): its event is found again.
    if (awayGround(island)) rec.railsEvent = conicEvent(island, rec.orbit, island.ut, false);
  } else if (options.entering && vessel.hold === null) rec.forceIntegrate = true;
  if (rec.pilot !== null && !island.seats.has(rec.pilot)) island.seats.set(rec.pilot, newSeat(island, rec.pilot, rec));
  if (options.unsupported && vessel.hold?.kind === 'asleep') {
    island.unsupported.add(rec);
    wakeUnsupported(island);
  }
  return rec;
}

/** A thin sender of the `settle` input (`Island.settle`): applied at once where the island stands, as the call was. */
export function settle(island: IslandImpl, vesselId: string): void {
  applyNow(island, { kind: 'settle', vesselId, tick: island.tick, accountId: ISLAND_CALL_ACCOUNT, seq: 0 });
}

/** The `settle` input applied (`applyNow`): the member's mode decided now. */
export function settleMember(island: IslandImpl, rec: Rec): void {
  wake(island, rec);
  if (rec.vessel.hold !== null) {
    rec.mode = 'landed';
    return;
  }
  rec.mode = 'integrated';
  rec.orbit = null;
  rec.railsEvent = null;
  if (!memberMustIntegrate(island, rec, envAt(island, rec, island.ut), island.ut)) toRails(island, rec, island.ut);
}

/** Put a decoded member back exactly as it was encoded: its state is already in the island's frame, and nothing is derived. */
export function restoreMember(island: IslandImpl, vessel: Vessel, o: AddOptions): Rec {
  const rec = newRec(island, vessel, o);
  insert(island, rec);
  sunToEnv(island, rec);
  return rec;
}

export function remove(island: IslandImpl, vesselId: string, reason: 'left' | 'removed' = 'left'): Vessel | null {
  const rec = island.rec(vesselId);
  if (!rec) return null;
  fresh(island, rec);
  const wasAnchor = island.reference !== null && anchor(island) === rec;
  detach(island, rec, reason !== 'left');
  wakeUnsupported(island);
  if (island.reference !== null) {
    const o = refAt(island, island.ut);
    rec.vessel.r = v3.add(o.r, rec.vessel.r);
    rec.vessel.v = v3.add(o.v, rec.vessel.v);
    if (island.recs.length === 0) setReference(island, null);
    else if (wasAnchor) rebase(island, island.ut, 'anchor');
  }
  return rec.vessel;
}

/** Take a record out of the lists (the vessel object and its state are left as they are). `gone`: from the world, not to another holder (`Supports.leave`). */
export function detach(island: IslandImpl, rec: Rec, gone: boolean): void {
  const i = island.recs.indexOf(rec);
  if (i < 0) return;
  island.supports.leave(rec, gone, island.unsupported);
  rec.removed = true;
  island.recs.splice(i, 1);
  for (let k = i; k < island.recs.length; k++) island.recs[k]!.slot = k;
  const id = rec.vessel.id;
  island.byVesselId.delete(id);
  if (rec.armedAt >= 0) island.armedTier.remove(rec);
  else {
    const k = island.active.indexOf(rec);
    if (k >= 0) island.active.splice(k, 1);
  }
  rec.model = null;
  rec.serial++;
  // What the member's slots held is given back to the terrain authority (`TerrainPolicy.drop`), and the body with the last member.
  island.policy.drop(`vessel:${id}`);
  island.policy.drop(`impact:${id}`);
  island.impactHints.delete(id);
  if (island.recs.length === 0 && island.persons.length === 0) dropGround(island);
  for (const [account, seat] of island.seats) if (seat.vesselId === id) island.seats.delete(account);
  island.nascentPairs = island.nascentPairs.filter((p) => p.a !== id && p.b !== id);
  island.clearingPairs = island.clearingPairs.filter((p) => p.a !== id && p.b !== id);
  if (island.captures.length > 0) dockingMemberGone(island, id);
  // (A member that leaves inside a step is followed to the step's end where the island follows the break-ups: a
  // replica stepped its copy to the new tick and destroyed it there, and that copy's blast pushed the others: `followOps`.)
  if (!(island.midStep && following(island))) island.shadows.delete(rec);
}

export function depart(island: IslandImpl, rec: Rec, reason: Departure['reason'], ut: number): void {
  if (rec.removed) return;
  const pos = posOf(island, rec, island.ut);
  const dirFixed = quat.rotateInv(island.frames.orientAt(island.bodyId, ut), v3.normalize(pos));
  const wasAnchor = island.reference !== null && anchor(island) === rec;
  const d: Departure = {
    vesselId: rec.vessel.id,
    name: rec.vessel.name,
    ut,
    reason,
    bodyId: island.bodyId,
    latitude: Math.atan2(dirFixed.z, Math.hypot(dirFixed.x, dirFixed.y)),
    longitude: Math.atan2(dirFixed.y, dirFixed.x),
    vessel: rec.vessel,
    revision: rec.revision,
  };
  if (island.reference !== null) {
    rec.vessel.r = v3.clone(pos);
    rec.vessel.v = v3.clone(velOf(island, rec, island.ut));
  }
  detach(island, rec, reason !== 'left');
  island.report.departures.push(d);
  if (reason === 'burnedUp' || reason === 'impact') island.report.events.push({ type: 'vesselRemoved', ut, vesselId: d.vesselId, reason });
  // Destroyed outright (below the floor of a body without a surface, a range-safety destruct): the vessel is lost.
  else if (reason === 'destroyed') island.report.events.push({ type: 'vesselRemoved', ut, vesselId: d.vesselId, reason: 'lost' });
  if (island.reference !== null) {
    if (island.recs.length === 0) setReference(island, null);
    // (Inside a step the members' states are of two ticks: the reference orbit is moved when the step is over.)
    else if (wasAnchor && island.midStep) island.anchorLeft = true;
    else if (wasAnchor) rebase(island, island.ut, 'anchor');
  }
}

/**
 * A vessel a member brought into being: it flies on with the sample of the vessel it left, and the two are a
 * NASCENT PAIR until they are clear, born as `origin` says (`NascentOrigin`). Two pieces the same member brought into
 * being in one tick are a nascent pair too: born of an undock when both were, of a separation otherwise.
 */
export function adopt(island: IslandImpl, vessel: Vessel, parent: Rec, origin: NascentOrigin = 'separation'): Rec {
  const rec = newRec(island, vessel, { bornTick: island.tick });
  insert(island, rec);
  if (island.recordOps && island.mode === 'authoritative' && island.hook === island.pass) island.bornSince.push({ child: rec, parent });
  sunToEnv(island, rec);
  island.report.arrivals.push({ vesselId: vessel.id, fromVesselId: parent.vessel.id });
  for (const other of island.report.arrivals) {
    if (other.fromVesselId !== parent.vessel.id || other.vesselId === vessel.id) continue;
    const withParent = orderedPair(parent.vessel.id, other.vesselId);
    const theirs = island.nascentPairs.find((p) => p.a === withParent.a && p.b === withParent.b)?.origin ?? 'separation';
    island.nascentPairs.push({ ...orderedPair(other.vesselId, vessel.id), origin: origin === 'undock' && theirs === 'undock' ? 'undock' : 'separation' });
  }
  island.nascentPairs.push({ ...orderedPair(parent.vessel.id, vessel.id), origin });
  return rec;
}

/** A member's vessel id changed (a separation of an assembly renames its pieces): the order, the seat and the pair lists follow. */
export function renamed(island: IslandImpl, rec: Rec, oldId: string): void {
  const id = rec.vessel.id;
  island.recs.sort((a, b) => byId(a.vessel.id, b.vessel.id));
  for (let k = 0; k < island.recs.length; k++) island.recs[k]!.slot = k;
  island.active.sort((a, b) => byId(a.vessel.id, b.vessel.id));
  island.byVesselId.delete(oldId);
  island.byVesselId.set(id, rec);
  for (const seat of island.seats.values()) if (seat.vesselId === oldId) seat.vesselId = id;
  const rename = <T extends PairRef>(p: T): T => ({ ...p, ...orderedPair(p.a === oldId ? id : p.a, p.b === oldId ? id : p.b) });
  island.nascentPairs = island.nascentPairs.map(rename);
  island.clearingPairs = island.clearingPairs.map(rename);
  dockingRenamed(island, oldId, id);
  island.policy.drop(`vessel:${oldId}`);
  island.policy.drop(`impact:${oldId}`);
  // (The hint was about the vessel under its old id, and its disc is given back: the host hints again under the new one.)
  island.impactHints.delete(oldId);
}

/**
 * Bring an Armed member's vessel to the island's tick. An Armed member is not stepped and not placed: its
 * state at a tick is a function of the tick and what the codec writes of it. Position and velocity are
 * those of its conic at the tick; attitude, body rate, temperatures and resources stand; the age is the
 * tick's; the sun sample is that of the last tick before this one that is a whole multiple of ten sample
 * intervals, at the member's place on its conic then (the rate of every vessel that is not stepped).
 * Whoever reads the vessel asks first (`member`, `members`, `stateOf`, `encode`); the cost is here, never in a step.
 */
export function fresh(island: IslandImpl, rec: Rec): void {
  if (rec.stateTick === island.tick || rec.armedAt < 0) return;
  const ut = island.ut;
  const v = rec.vessel;
  placeCom(island, rec, railsStateAt(rec.orbit!, ut), ut);
  v.age = (island.tick - rec.bornTick) / TICKS_PER_SECOND;
  const every = SUN_SAMPLE_TICKS * 10;
  const sampled = Math.floor((island.tick - 1) / every) * every;
  if (sampled > rec.sunTick) {
    const at = utOfTick(sampled);
    v.sun = island.frames.sunSample(island.bodyId, v3.sub(railsStateAt(rec.orbit!, at).r, quat.rotate(v.q, v.mp.com)), at);
    sunToEnv(island, rec);
    rec.sunTick = sampled;
  }
  rec.stateTick = island.tick;
}

/** A member on rails that nobody attends enters the Armed tier at the island's tick. */
export function arm(island: IslandImpl, rec: Rec): void {
  rec.mode = 'armed';
  rec.tier = 'armed';
  rec.previous = null;
  rec.terrainRegime = false;
  rec.thresholdWatch = false;
  rec.stateTick = island.tick;
  rec.sunTick = island.tick - 1;
  const i = island.active.indexOf(rec);
  if (i >= 0) island.active.splice(i, 1);
  island.armedTier.add(rec);
}

/** An Armed member leaves the tier at the island's tick: it is on rails in the Full tier, with its state at the tick. */
export function wake(island: IslandImpl, rec: Rec): void {
  if (rec.armedAt < 0) return;
  fresh(island, rec);
  newPose(rec);
  island.armedTier.remove(rec);
  rec.mode = 'rails';
  rec.tier = 'full';
  activate(island, rec);
}

function activate(island: IslandImpl, rec: Rec): void {
  const a = island.active;
  let i = a.length;
  while (i > 0 && byId(a[i - 1]!.vessel.id, rec.vessel.id) > 0) i--;
  a.splice(i, 0, rec);
}

/** The lists that follow the members' modes, made again from the members (after a decode, or an operation that set a member's mode as data). */
export function relist(island: IslandImpl): void {
  island.active.length = 0;
  island.byVesselId.clear();
  island.armedTier.reset();
  for (const rec of island.recs) {
    island.byVesselId.set(rec.vessel.id, rec);
    rec.model = null;
    if (rec.mode === 'armed' && rec.orbit !== null) {
      rec.tier = 'armed';
      rec.stateTick = island.tick;
      rec.sunTick = island.tick - 1;
      island.armedTier.add(rec);
    } else {
      if (rec.mode === 'armed') rec.mode = 'integrated';
      rec.tier = 'full';
      island.active.push(rec);
    }
  }
}

export function tierOf(island: IslandImpl, vesselId: string): MemberTier | null {
  return island.rec(vesselId)?.tier ?? null;
}

export function afterStructureChange(island: IslandImpl, rec: Rec): void {
  wake(island, rec);
  // The structure of the new part set, made now (a cache). It changes no byte: what the part set says of itself was made
  // true by the operation (`settleStored`), and the state ordered like it (`Vessel.carried`) is the member's from its next
  // step - on every holder of the island alike.
  structureOf(rec.vessel);
  rec.controllable = isControllable(rec.vessel);
  helmFollowsLife(island, rec);
  // What stands between its ports and another vessel's names parts by their place in the part list (./docking.ts).
  if (island.captures.length > 0) dockingStructureChanged(island, rec.vessel.id);
  // The conic was that of the centre of mass before the change: a member on one (on rails, or Armed) is integrated from here.
  if (rec.vessel.hold === null && rec.mode === 'rails') {
    rec.mode = 'integrated';
    rec.orbit = null;
    rec.railsEvent = null;
  }
  rec.coastTime = 0;
}

/** The member stands where no step of its own put it (another frame, a correction, a state put back): nothing is before that. */
export function newPose(rec: Rec): void {
  const { r, v, q, w } = rec.vessel;
  rec.previous = null;
  v3.copyTo(rec.prevR, r);
  v3.copyTo(rec.prevV, v);
  rec.prevQ.x = q.x;
  rec.prevQ.y = q.y;
  rec.prevQ.z = q.z;
  rec.prevQ.w = q.w;
  v3.copyTo(rec.prevW, w);
}

/** A pose correction took the member off whatever conic it was on. */
export function posed(island: IslandImpl, rec: Rec, moved: boolean): void {
  newPose(rec);
  // A member on a conic whose position or velocity was corrected is off that conic: it is integrated from here.
  if (moved && rec.vessel.hold === null && rec.orbit !== null) {
    rec.mode = 'integrated';
    rec.orbit = null;
    rec.railsEvent = null;
    rec.coastTime = 0;
  }
  island.report.replan.push(rec.vessel.id);
}
