/**
 * Islands as the directory knows them, with holder and epoch: opening and
 * dissolving, the hand-over as an in-memory flip that is written ahead, reports of an island's state, the
 * pending merge tick, splits on one clock, the fence, and a vessel going passive.
 *
 * The directory never steps anything. An island's host (a shard, or the in-process session) steps it and
 * REPORTS; the directory answers with effects: stamped inputs for the island, hand-overs, notices.
 */
import { WORLD_OWNER, type PersonId } from '@/core/contracts/ids';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import { admitUnder, beginClearing, refreshHold, releaseCopy, tickClaims, tickClearing } from './claims';
import { newPrivateClock, planClock, rebind, touchClock } from './clockPlan';
import type { PersonRec, UniverseCore } from './core';
import { watchFate } from './fates';
import { sameFoot, type Footing } from './footprint';
import { sendHome } from './homecoming';
import { hasCraft, isCraft } from './kinds';
import { onClock } from './persons';
import { sessionOf } from './principal';
import { DIRECTORY_ACCOUNT, byPrincipal, byVessel, ticksOf, type ClockRec, type CopyRec, type IslandRec, type PilotRec, type VesselRec } from './records';
import { isLost, removeVessel } from './removal';
import { rescreenAgainst } from './screening';
import { broughtAhead } from './solid';

/** Nothing is faster, m/s. */
const LIGHT_SPEED = 299_792_458;

/** What an island says about one of its vessels at the tick it reports. */
export interface VesselReport {
  vesselId: string;
  bodyId: string;
  /** At rest on the body: latitude, longitude (rad) and altitude (m) in `r`, a zero `v`. */
  landed: boolean;
  r: Vec3;
  v: Vec3;
  /** Thrust, atmosphere or contact acts on it: it is not coasting. */
  integrated: boolean;
  inContact: boolean;
  softCapture: boolean;
  /** Its trajectory changed otherwise than by coasting since the last report (the island's `replan`). */
  replan: boolean;
  radius?: number;
  massKg?: number;
  /** Its footprint while it is at rest (./footprint.ts). */
  foot?: Footing | null;
  /**
   * The island does not integrate it: it is on its conic (on rails; the island says `replan` whenever it goes on
   * rails or leaves them, so the row holds a state of that conic) or at rest where it rests. A host says so; a
   * report without it is taken as a state to set.
   */
  still?: boolean;
  /**
   * NOTHING OF ITS OWN ACTS ON IT: no engine, no thruster, no stage sequence, no air, no contact. It is on its
   * conic, or its island integrates it only because another vessel is near (the island's `margin`) or because a
   * run was asked for (`entry`). A host says so; a report without it is taken as a vessel that was flown. What
   * it decides: whether a report that moves the row commits the vessel's presence anew (U5's commit order).
   */
  coasts?: boolean;
}

export const joinDistance = (u: UniverseCore, closingSpeed: number): number => u.rules.claim.joinDistanceBase + u.rules.claim.joinClosingTime * Math.max(0, closingSpeed);
export const armedMargin = (u: UniverseCore, closingSpeed: number): number => u.rules.claim.armedMarginBase + u.rules.claim.armedClosingTime * Math.max(0, closingSpeed);

/** The stamp of a directory input of an island at the island's tick. */
export function stamp(island: IslandRec, tick = island.tick): { tick: number; accountId: string; seq: number } {
  return { tick, accountId: DIRECTORY_ACCOUNT, seq: island.inputSeq++ };
}

export function islandInput(u: UniverseCore, island: IslandRec, input: IslandInput): void {
  u.effect({ kind: 'islandInput', islandId: island.id, input });
  // The journal is the sequence of calls on the island (7.2): its host writes every row in the order it makes
  // the calls. A directory without a host of islands (a model run) writes its own decisions itself.
  if (!u.hostJournals) u.write({ kind: 'journal', row: { islandId: island.id, epoch: island.epoch, kind: 'input', tick: input.tick, input } });
}

/** The pilots aboard the vessels of an island, by id. */
export function islandPilots(u: UniverseCore, island: IslandRec): PilotRec[] {
  const out: PilotRec[] = [];
  for (const p of u.pilots.values()) if (p.vesselId !== null && island.vessels.has(p.vesselId) && !p.holding) out.push(p);
  return out.sort(byPrincipal);
}

/** The anchor of an island (5.1): the lowest vessel id among its attended members, else the lowest id. */
export function anchorOf(u: UniverseCore, island: IslandRec): string | null {
  let attended: string | null = null;
  let any: string | null = null;
  for (const id of island.vessels) {
    if (any === null || id < any) any = id;
    if (u.vessels.get(id)?.status === 'attended' && (attended === null || id < attended)) attended = id;
  }
  return attended ?? any;
}

/** The hand-over of 6.1: the pointer flips and the epoch grows in memory; the flip is written ahead with the next batch. */
export function handOver(u: UniverseCore, rec: VesselRec, toIsland: IslandRec | null, tick: number): void {
  const from = rec.holder;
  rec.islandId = toIsland ? toIsland.id : null;
  rec.epoch++;
  u.effect({ kind: 'handover', vesselId: rec.id, from, to: rec.holder, epoch: rec.epoch, tick });
  u.write({ kind: 'holder', vesselId: rec.id, holder: rec.holder, epoch: rec.epoch, tick });
}

/** Open an island of `clock` at `tick` holding `vesselIds` (they are handed over to it); `bodyId`: where it is, when it is people alone who need one. */
export function openIsland(u: UniverseCore, clock: ClockRec, vesselIds: string[], tick: number, reason: 'seat' | 'materialise' | 'run' | 'fate' | 'split' | 'walk', bodyId?: string): IslandRec {
  const first = u.vessels.get(vesselIds[0] ?? '');
  const island: IslandRec = {
    id: `i${u.nextNumber()}`,
    clockId: clock.id,
    epoch: 1,
    tick,
    bodyId: bodyId ?? (first ? first.bodyId : u.system.rootId),
    vessels: new Set(),
    copies: new Map(),
    mergeTick: null,
    mergeWith: null,
    heldFor: new Set(),
    inputSeq: 0,
    thresholdWatch: false,
    clearing: new Map(),
    dissolved: false,
    lastReportTick: tick,
    lastReportUpMs: u.up,
    prevReportTick: tick,
    prevReportUpMs: u.up,
  };
  u.islands.set(island.id, island);
  for (const id of vesselIds) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    island.vessels.add(id);
    handOver(u, rec, island, tick);
  }
  u.effect({ kind: 'islandOpen', islandId: island.id, clockId: clock.id, tick, vesselIds: [...island.vessels].sort(), reason });
  // AN ISLAND OPENED WHILE A CHANGE OF ITS CLOCK's RATE IS PENDING (request universe-directory-49 B): it is made at the rate
  // in force and is given the change's `rate` input at its tick, as every island of the clock was when it was decided.
  const pending = clock.pending;
  if (pending !== undefined && pending.tick > tick) {
    islandInput(u, island, { ...stamp(island, pending.tick), kind: 'rate', rate: pending.rate });
    island.rateAt = [[pending.tick, pending.rate]];
  }
  admitUnder(u, island);
  return island;
}

/**
 * An island reports the state of its vessels at `tick`. Refused (false) when the epoch is fenced, when the
 * tick would pass a pending merge tick, or when it runs ahead of the island's clock: nothing is taken.
 */
export function reportIsland(u: UniverseCore, islandId: string, epoch: number, tick: number, reports: readonly VesselReport[], thresholdWatch = false): boolean {
  const island = u.islandRec(islandId);
  if (!island || island.dissolved) return false;
  if (epoch !== island.epoch) {
    refusedCall(u, island, epoch, 'report');
    return false;
  }
  if (tick < island.tick) return false;
  if (island.mergeTick !== null && tick > island.mergeTick) return false;
  const clock = u.clocks.get(island.clockId);
  // AN UN-PACED CLOCK HAS NO SCHEDULE TO BE AHEAD OF (5.1: its run is resolved "un-paced", by the deferred lane, as
  // fast as a core is free): the report of its island is taken wherever the run stands, and THE DIRECTORY'S RECORD
  // OF THE RUN FOLLOWS THE ISLAND (the island's tick, its rows' states and heads). Before, a report ahead of the
  // clock's 1x schedule was refused like any other: the record of a fate flown ahead stood where that schedule
  // stood (measured by builder F10: 21,587 ticks behind its island after three slices, the row's head with it),
  // and a pilot who took the craft's seat was seated at the record's tick, three minutes before her craft.
  const follows = clock !== undefined && clock.unpaced;
  if (clock && !follows && tick > u.tickOf(clock) + 1) return false;
  // U4: an island never steps a tick in which an unreserved copy would be inside the contact margin.
  if (tick > island.tick && island.heldFor.has('reservation')) return false;
  // (Where the island stands and what it reported are written ahead with the batch of this report: `look/<island>`, `mirror/<vessel>`.)
  u.touch('look', island.id);
  island.prevReportTick = island.lastReportTick;
  island.prevReportUpMs = island.lastReportUpMs;
  island.tick = tick;
  island.thresholdWatch = thresholdWatch;
  for (const r of reports) {
    const rec = u.vessels.get(r.vesselId);
    if (!rec || rec.islandId !== island.id) continue;
    const moved = r.replan || r.integrated || rec.integrated || r.landed !== rec.landed || r.bodyId !== rec.bodyId;
    // NOTHING OF ITS OWN MOVED IT (`VesselReport.coasts`): its island steps it, or took it off its conic, only
    // because another vessel is near. It is where its coast put it: its presence there is not committed anew.
    const drifted = r.coasts === true && !r.integrated && !rec.integrated && !r.inContact && !r.softCapture && r.landed === rec.landed && r.bodyId === rec.bodyId;
    // THE CENSUS IS TOLD OF A MANOEUVRE (review 1, finding 10; `CensusEntry.thrusting`: "its elements are refreshed
    // at 1 Hz and at burn end"; 5.4: an echo of an attended vessel is "updated when its pilot manoeuvres"). The
    // row's revision moves when its island reports a trajectory that changed otherwise than by coasting: at most
    // once per `censusRefreshInterval` of up-time while that goes on, and at once when it ends (the burn's end, a
    // landing, a sphere change). The planning cache is keyed by the same revision.
    const ended = (rec.integrated && !r.integrated) || r.landed !== rec.landed || r.bodyId !== rec.bodyId;
    const due = moved && (ended || u.up - rec.toldUpMs >= u.rules.time.censusRefreshInterval * 1000);
    // A MEMBER THAT COASTS ON RAILS, OR STANDS, IS WHERE ITS ROW SAYS IT IS (`VesselReport.still`): on the conic the
    // row holds (as an Armed member is, which is not reported at all), or at rest where it rests. A report that
    // does not move it and changes nothing the row holds of it leaves the row as it is: nothing is written for it
    // (the storage contract: an idle universe writes almost nothing), and a restored directory holds the same
    // row. Whatever moves it, or changes what it is, sets the row at the report's tick as before; so does every
    // report of a member the island integrates, thrusters and all.
    // (Only for a vessel that is ALONE in its island: where an island holds more, the rules that measure its vessels
    // and copies against each other at its reports read the rows as of the report: `tickClearing`, `tickClaims`.
    // Found by the island fuzzer's gate, seed 196: a U5 pair judged on a row that stood at an older tick.)
    const same = r.still === true && island.vessels.size === 1 && island.copies.size === 0 && !moved && rec.integrated === r.integrated && rec.inContact === r.inContact && rec.softCapture === r.softCapture && (r.radius === undefined || r.radius === rec.radius) && (r.massKg === undefined || r.massKg === rec.massKg) && sameFoot(r.foot ?? null, rec.foot) && tick >= rec.headTick;
    if (same) continue;
    u.setState(rec, tick, r.bodyId, r.landed, r.r, r.v, r.foot);
    u.touchLive(rec);
    if (due) {
      rec.toldUpMs = u.up;
      u.revise(rec);
      u.effect({ kind: 'census', vesselId: rec.id });
    }
    rec.integrated = r.integrated;
    rec.inContact = r.inContact;
    rec.softCapture = r.softCapture;
    // (No longer at rest: whatever the range counted of a stay inside a keep-out is over.)
    if (!r.landed) rec.restSinceTick = null;
    if (r.radius !== undefined) rec.radius = r.radius;
    if (r.massKg !== undefined) rec.massKg = r.massKg;
    if (moved) {
      u.chains.delete(rec.id);
      // It was flown to where it is: its presence there is committed now (U5's order: `claims.laterArrival`).
      // NOT when nothing of its own acts on it (`drifted`): an owner who sits in her parked ship while a ship that
      // was parked inside hers is cleared has gone nowhere, and is the earlier one at her next seating too (the
      // second review's finding N2: on real islands her ship leaves its conic the moment the other is near).
      if (!drifted) rec.committedUpMs = u.up;
    }
    // (Thrusters fired beside another craft are no `replan`: the coast it was on before them is not where it goes.)
    else if (!drifted) u.chains.delete(rec.id);
  }
  // Beyond the lost distance a flight ends (15.5): removed, reason `lost`, its pilot told.
  for (const r of reports) {
    const rec = u.vessels.get(r.vesselId);
    if (rec && rec.islandId === island.id && !r.landed && isLost(u, r.bodyId, r.r, r.v)) removeVessel(u, rec, 'lost', true);
  }
  if (island.dissolved) return true;
  tickClearing(u, island);
  tickClaims(u, island);
  island.lastReportTick = tick;
  island.lastReportUpMs = u.up;
  return true;
}

/** An island goes onto another clock (a re-pacing, U18): what it has reserved is reserved by that clock from now on. */
export function reclockIsland(u: UniverseCore, island: IslandRec, clockId: string): void {
  island.clockId = clockId;
  // (Whoever sits goes with their vessel.)
  for (const { doc } of peopleOf(u, island.id)) {
    const pilot = sessionOf(u, doc.account);
    if (pilot && pilot.vesselId === null) onClock(u, pilot, clockId);
  }
  for (const copy of island.copies.values()) {
    const rec = u.vessels.get(copy.vesselId);
    if (rec?.reservation && rec.reservation.islandId === island.id) {
      // (5.2: the clock that reserved it no longer carries its craft; the clock the island goes onto does.)
      u.carried(rec);
      rec.reservation.clockId = clockId;
      u.carried(rec);
      // (Changed in place: the row is written with it. Found by the island fuzzer's restore lane, seed 21: a restored row named the island of before a merge.)
      u.touchRow(rec);
    }
  }
}

/**
 * Everything that follows from a vessel having become solid for clocks past its head: its fate is watched,
 * clearances are re-screened, and, when its coast is committed HERE (`committed`: it went passive, it was
 * entered), U5 counts its arrival from now. A released, uncommitted reservation commits nothing: the vessel is
 * exactly as it was, and so is the up-time its coast was committed at.
 */
export function appeared(u: UniverseCore, rec: VesselRec, pacingClockId: string | null, committed = true): void {
  if (committed) rec.committedUpMs = u.up;
  watchFate(u, rec, pacingClockId);
  rescreenAgainst(u, rec);
  // (U12: a passive vessel has no timer and nothing steps it.)
}

/**
 * A vessel of an island becomes passive at the island's tick (it is unattended and coasts, or its pilot
 * holds): the directory takes it, the head is the island's tick. Refused (false) while it is in contact, in
 * soft capture, integrated or attended: a vessel is never taken from an island during contact (U16).
 * `waits`: no clock paces it from here, its fate waits for somebody (`fates.fatesGoOn`).
 */
export function toPassive(u: UniverseCore, vesselId: string, allowAttended = false, waits = false): boolean {
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.islandId === null || rec.status === 'passive' || rec.status === 'tombstone') return false;
  if (rec.integrated || (rec.inContact || rec.softCapture)) return false;
  if (rec.status === 'attended' && !allowAttended) return false;
  const island = u.islandRec(rec.islandId);
  if (!island) return false;
  // A fragment under the mass limit lives `fragmentLifetime` of simulation and no longer (7.4, 15.5): one
  // that is older is not kept as a passive object. A younger one is: the host of its pacing clock holds it
  // and removes it when its lifetime is over (`fragmentExpired`); nothing a player sees goes before that.
  if (fragmentExpired(u, rec, island.tick)) {
    removeVessel(u, rec, 'expired', true);
    return true;
  }
  const pacing = rec.clockId;
  island.vessels.delete(rec.id);
  for (const key of [...island.clearing.keys()]) {
    const pair = island.clearing.get(key)!;
    if (pair.a === rec.id || pair.b === rec.id) island.clearing.delete(key);
  }
  if (rec.clockId !== null) u.clockOf(rec.clockId)?.vessels.delete(rec.id);
  rec.clockId = null;
  rec.status = 'passive';
  u.passiveCount++;
  leftEveryIsland(u, rec);
  handOver(u, rec, null, island.tick);
  u.write({ kind: 'worldline', row: { vesselId: rec.id, kind: rec.landed ? 'landed' : 'conic', bodyId: rec.bodyId, fromTick: rec.headTick, toTick: rec.headTick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
  broughtAhead(u, rec, pacing !== null ? u.clocks.get(pacing) : null, rec.headTick);
  u.indexPassive(rec);
  u.writeRow(rec);
  // GOING PASSIVE COMMITS NOTHING ANEW (U5's order, the second review's finding N2): the vessel coasts on from
  // where it is, on the trajectory its last manoeuvre left it on, and that manoeuvre's report committed its
  // presence (`reportIsland`: `committedUpMs` moves when a report moves the row). An owner who sat in her parked
  // ship and left it is where she was all along: a ship that was parked inside hers meanwhile came later, at
  // her next seating as at this one. (Before, leaving the seat made her the later arrival for good.)
  if (!waits) appeared(u, rec, pacing, false);
  emptied(u, island);
  // (A run that nobody flies has come to rest ahead of the live clock, its owner gone before it ended.)
  if (!allowAttended && rec.status === 'passive' && rec.headTick > u.liveTick()) for (const owner of u.ownersOf(rec)) sendHome(u, owner);
  return true;
}

/**
 * What is kept from when it was left counts from here: a piece that stayed beside its ship for hours does not go in the first sweep after it
 * parts. A ship that somebody owns was left when its last pilot got up (`sessions.leaveSeat`): who walks past it, or a fall that ends, is no flight.
 */
function leftEveryIsland(u: UniverseCore, rec: VesselRec): void {
  if (!rec.crafts.some((c) => c.ownerId !== null && c.ownerId !== WORLD_OWNER && isCraft(u, c))) rec.expiryBaseWallMs = u.wall;
}

/** A fragment (under `contact.fragmentMassLimit`, no command aboard) whose `contact.fragmentLifetime` of simulation is over at `tick`: its age counts from the tick its youngest craft became part of it (the separation that made it). */
export function fragmentExpired(u: UniverseCore, rec: VesselRec, tick: number): boolean {
  const c = u.rules.contact;
  if (rec.massKg >= c.fragmentMassLimit || hasCraft(u, rec)) return false;
  let born = -Infinity;
  for (const x of rec.crafts) born = Math.max(born, x.joinedTick);
  return Number.isFinite(born) ? tick - born > ticksOf(c.fragmentLifetime) : true;
}

/** No craft is aboard and no pilot has it as a target: the Reduced tier may fly it (6.2, lead decision of 2026-11-24: the Reduced tier is for debris only). */
export function isDebrisRow(u: UniverseCore, rec: VesselRec): boolean {
  if (hasCraft(u, rec)) return false;
  for (const p of u.pilots.values()) if (p.target === rec.id || p.vesselId === rec.id) return false;
  return true;
}

/**
 * A piece of debris of an island leaves it for the REDUCED TIER of its pacing clock
 * (debris in an atmosphere outside any island). The directory holds it from here; the clock it was on still
 * paces it, and it is solid to the islands of that clock (`absorb`). Refused (false) for anything that is no
 * debris, for an attended vessel and during contact.
 */
export function toReduced(u: UniverseCore, vesselId: string, measuredDebris = false): boolean {
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.islandId === null || rec.status !== 'unattended' || rec.inContact || rec.softCapture) return false;
  const island = u.islandRec(rec.islandId);
  if (!island || rec.clockId === null) return false;
  // `measuredDebris`: the island's host read it off the vessel (nobody can command it, nobody is aboard, no
  // chute is open): the row follows what the vessel is now.
  if (measuredDebris) u.uncommanded(rec);
  if (!isDebrisRow(u, rec)) return false;
  island.vessels.delete(rec.id);
  for (const key of [...island.clearing.keys()]) {
    const pair = island.clearing.get(key)!;
    if (pair.a === rec.id || pair.b === rec.id) island.clearing.delete(key);
  }
  rec.status = 'reduced';
  rec.integrated = true;
  handOver(u, rec, null, island.tick);
  u.chains.delete(rec.id);
  u.writeRow(rec);
  u.effect({ kind: 'reduced', vesselId: rec.id, clockId: rec.clockId, tick: island.tick, from: island.id });
  emptied(u, island);
  return true;
}

/**
 * The host's report of a Reduced piece at a tick of its pacing clock: where it is. `coasting`: it has left the
 * air on a coast, or come to rest (`landed`): it is PASSIVE from that tick, at its head, with the clock that
 * paced it watching its next fate. One that is faster than anything is (a step that came apart) is lost here: a search of
 * the way ahead of it would not end.
 */
export function reportReduced(u: UniverseCore, vesselId: string, tick: number, state: { bodyId: string; landed: boolean; r: Vec3; v: Vec3; foot?: Footing | null }, coasting: boolean): boolean {
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.status !== 'reduced' || tick < rec.headTick) return false;
  if (!(v3.len(state.v) < LIGHT_SPEED)) return removeVessel(u, rec, 'lost', true) === 'removed';
  u.setState(rec, tick, state.bodyId, state.landed, state.r, state.v, state.foot);
  u.chains.delete(rec.id);
  if (!coasting) return true;
  const pacing = rec.clockId;
  if (pacing !== null) u.clockOf(pacing)?.vessels.delete(rec.id);
  rec.clockId = null;
  rec.status = 'passive';
  rec.integrated = false;
  u.passiveCount++;
  leftEveryIsland(u, rec);
  u.write({ kind: 'worldline', row: { vesselId: rec.id, kind: rec.landed ? 'landed' : 'conic', bodyId: rec.bodyId, fromTick: rec.headTick, toTick: rec.headTick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
  broughtAhead(u, rec, pacing !== null ? u.clocks.get(pacing) : null, rec.headTick);
  u.indexPassive(rec);
  u.writeRow(rec);
  appeared(u, rec, pacing);
  return true;
}

/**
 * An object of the Reduced tier comes within the join distance of an island of its pacing clock: it is
 * admitted to that island and stepped in the Full tier there (6.2), a member like any other. `tick` is the
 * island's. Refused when the object is paced by another clock (it is not solid to this island).
 */
export function absorb(u: UniverseCore, islandId: string, vesselId: string): boolean {
  const island = u.islandRec(islandId);
  const rec = u.vessels.get(vesselId);
  if (!island || island.dissolved || !rec || rec.status !== 'reduced' || rec.islandId !== null) return false;
  if (rec.clockId !== island.clockId) return false;
  // U1: a piece that ANOTHER island of its clock has stepped past this island's tick is not taken in here (the far
  // set of a clock is stepped by whichever of its islands is ahead in the executor's pass): its head would go
  // back, and the island would hold it in a state of a later tick than its own. It is taken in when the island
  // stands there. (Found by the restore suite's air scenario: a piece shed by a ship in its fate island.)
  if (rec.headTick > island.tick) return false;
  rec.status = 'unattended';
  rec.integrated = true;
  if (island.tick > rec.headTick) rec.headTick = island.tick;
  island.vessels.add(rec.id);
  handOver(u, rec, island, island.tick);
  u.writeRow(rec);
  u.effect({ kind: 'absorbed', islandId, vesselId, tick: island.tick });
  return true;
}

/** The people an island has. */
export const peopleOf = (u: UniverseCore, islandId: string): PersonRec[] => [...u.persons.values()].filter((p) => p.island === islandId);

/** Something or somebody left an island: with nobody and nothing of its own in it any more it is gone. */
export function emptied(u: UniverseCore, island: IslandRec): void {
  if (island.vessels.size === 0 && peopleOf(u, island.id).length === 0) dissolveIsland(u, island);
}

/** Whoever has an island is taken out of it: they are elsewhere from here, or gone. */
export function outOfIsland(u: UniverseCore, id: PersonId): void {
  const rec = u.persons.get(id);
  if (!rec || rec.island === null) return;
  const island = u.islandRec(rec.island);
  rec.island = null;
  if (!island || island.dissolved) return;
  islandInput(u, island, { ...stamp(island), kind: 'exit', account: rec.doc.account });
  emptied(u, island);
}

/** The island is gone: its uncommitted reservations end (U4), its copies are dropped, its merge is withdrawn. */
export function dissolveIsland(u: UniverseCore, island: IslandRec): void {
  if (island.dissolved) return;
  island.dissolved = true;
  for (const copy of [...island.copies.values()].sort(byVessel)) releaseCopy(u, island, copy.vesselId, 'dissolved');
  if (island.mergeWith !== null) {
    const other = u.islandRec(island.mergeWith);
    if (other && !other.dissolved) {
      other.mergeTick = null;
      other.mergeWith = null;
      other.heldFor.delete('merge');
      islandInput(u, other, { ...stamp(other), kind: 'mergeAt', mergeTick: null });
    }
  }
  u.islands.delete(island.id);
  u.effect({ kind: 'islandClosed', islandId: island.id, tick: island.tick });
}

/**
 * The directory decides that two islands of one clock merge at `mergeTick` (they will be inside the join
 * distance): both are told, and neither steps past it until the merge has completed (6.1).
 */
export function decideMerge(u: UniverseCore, aId: string, bId: string, mergeTick: number): boolean {
  const a = u.islandRec(aId);
  const b = u.islandRec(bId);
  if (!a || !b || a === b) return false;
  // ISLANDS OF TWO CLOCKS NEVER MERGE (U3: two rows on two clocks are echoes to each other), SO AN ISLAND THAT IS BEHIND NEVER
  // MERGES WITH ONE OF THE CLOCK IT LEFT (review 3, finding 6 (d); request -55, F6 (d), observed by the review and stated
  // here): a pile that cannot hold real time, behind on a clock of its own, does not take a pilot on the live clock with it by
  // coming near.
  if (a.clockId !== b.clockId) return false;
  if (a.mergeTick !== null || b.mergeTick !== null) return false;
  if (mergeTick < a.tick || mergeTick < b.tick) return false;
  for (const island of [a, b]) {
    island.mergeTick = mergeTick;
    island.mergeWith = island === a ? b.id : a.id;
    islandInput(u, island, { ...stamp(island), kind: 'mergeAt', mergeTick });
  }
  return true;
}

/**
 * Both islands stand at the merge tick: the one that holds the anchor of the union takes the other's
 * vessels (each a hand-over), copies and reservations. Returns the surviving island, or null when either
 * is not at the merge tick yet.
 */
export function completeMerge(u: UniverseCore, aId: string, bId: string): IslandRec | null {
  const a = u.islandRec(aId);
  const b = u.islandRec(bId);
  if (!a || !b || a.mergeWith !== b.id || b.mergeWith !== a.id || a.mergeTick === null) return null;
  if (a.tick !== a.mergeTick || b.tick !== a.mergeTick) return null;
  const tick = a.mergeTick;
  const anchorA = anchorOf(u, a);
  const anchorB = anchorOf(u, b);
  const attended = (id: string | null): boolean => id !== null && u.vessels.get(id)?.status === 'attended';
  let keep = a;
  let gone = b;
  // The anchor of the union: the lowest attended id, else the lowest id.
  const aWins = attended(anchorA) !== attended(anchorB) ? attended(anchorA) : (anchorA ?? '') <= (anchorB ?? '');
  if (!aWins) {
    keep = b;
    gone = a;
  }
  for (const id of [...gone.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    gone.vessels.delete(id);
    keep.vessels.add(id);
    handOver(u, rec, keep, tick);
  }
  // The copies the island that goes held are the kept island's from here. THE HOST IS TOLD OF EACH (below, after the
  // island that goes is closed and has given its copies back): a copy the kept island did not hold enters it as a
  // copy does (`admit`), and a grant that came with one is the kept island's input. Before, the record of the kept
  // island counted a copy its island never held, for good: nothing admits what is "already admitted" (the island
  // fuzzer's seeds 255 and 345, "holds a copy for the directory and not in the island", after a jump or an attach
  // onto a clock whose island then merged; seed 3 once a coasting island rests).
  const came: { copy: CopyRec; held: boolean }[] = [];
  for (const copy of [...gone.copies.values()].sort(byVessel)) {
    const mine = keep.copies.get(copy.vesselId);
    if (!mine || (mine.reservation !== 'granted' && copy.reservation === 'granted')) {
      keep.copies.set(copy.vesselId, copy);
      came.push({ copy, held: mine !== undefined });
    }
    const rec = u.vessels.get(copy.vesselId);
    if (rec?.reservation && rec.reservation.islandId === gone.id) {
      rec.reservation.islandId = keep.id;
      rec.reservation.epoch = keep.epoch;
      u.touchRow(rec);
    }
  }
  gone.copies.clear();
  const pairs = [...gone.clearing.keys()].sort().map((key) => gone.clearing.get(key)!);
  for (const [key, pair] of gone.clearing) keep.clearing.set(key, pair);
  for (const p of peopleOf(u, gone.id)) p.island = keep.id;
  keep.mergeTick = null;
  keep.mergeWith = null;
  keep.heldFor.delete('merge');
  gone.mergeWith = null;
  gone.mergeTick = null;
  gone.dissolved = true;
  u.islands.delete(gone.id);
  islandInput(u, keep, { ...stamp(keep), kind: 'mergeAt', mergeTick: null });
  u.effect({ kind: 'islandClosed', islandId: gone.id, tick });
  for (const { copy, held } of came) {
    if (!held) u.effect({ kind: 'admit', islandId: keep.id, vesselId: copy.vesselId, tick, admittedFromHead: copy.admittedFromHead });
    if (copy.reservation === 'granted') islandInput(u, keep, { ...stamp(keep), kind: 'reservation', vesselId: copy.vesselId, state: 'granted' });
  }
  // (Every pair that came stands in the kept island's record: the island itself is told, or it has contact on between the two.)
  for (const pair of pairs) {
    const [first, second] = [u.vessels.get(pair.a), u.vessels.get(pair.b)];
    if (first && second) beginClearing(u, keep, first, second);
  }
  // (A copy it stood waiting for may have come with its grant: nothing else would ask again, and it would stand for good.)
  refreshHold(u, keep);
  return keep;
}

/**
 * Vessels of an island have parted (past `islandPartFactor` times the join distance from every other
 * member): they form a new island ON THE SAME CLOCK (5.2: membership is sticky; nothing about distance
 * changes a clock). Copies stay with the island they were admitted to.
 */
export function splitIsland(u: UniverseCore, islandId: string, vesselIds: readonly string[]): IslandRec | null {
  const island = u.islandRec(islandId);
  const clock = island ? u.clockOf(island.clockId) : null;
  if (!island || !clock) return null;
  const moving = vesselIds.filter((id) => island.vessels.has(id));
  if (moving.length === 0 || moving.length === island.vessels.size) return null;
  for (const id of moving) island.vessels.delete(id);
  // 5.2: membership is sticky: the island that parts is an island OF THE SAME CLOCK - BUT NOT OF A CLOCK THAT IS BEHIND FOR
  // THE WORK OF THE ISLAND IT PARTS FROM (review 3, finding 6 (b); request -55, F6 (b): AFTER A SPLIT EACH ISLAND IS ON ITS
  // OWN). The clock's `behindRate` is what the weight left in the other island achieved: the part that left it holds real
  // time by its own bucket, on a clock of its own that keeps the REJOIN key (`behind`, `behindOf`) and runs at 1x - the
  // island's executor puts it behind again only if it, alone, cannot hold real time.
  const parted = clock.behind && clock.behindRate !== null ? partedFromBehind(u, clock, moving, island.tick) : null;
  const made = openIsland(u, parted ?? clock, moving, island.tick, 'split');
  made.bodyId = island.bodyId;
  if (parted) planClock(u, parted, island.tick, false);
  return made;
}

/** The vessels that part from an island whose clock is behind go onto a private clock of their own at 1x, keeping its key. */
function partedFromBehind(u: UniverseCore, clock: ClockRec, vesselIds: readonly string[], tick: number): ClockRec {
  const pilots = vesselIds.flatMap((id) => u.pilotsAboard(id).map((p) => p.principal)).sort();
  const own = newPrivateClock(u, pilots[0] ?? null, tick, 1);
  own.behind = true;
  own.behindOf = clock.behindOf;
  own.requestedRate = 1;
  for (const id of vesselIds) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    clock.vessels.delete(id);
    own.vessels.add(id);
    rec.clockId = own.id;
    for (const p of u.pilotsAboard(id)) {
      const m = clock.members.get(p.principal);
      clock.members.delete(p.principal);
      own.members.set(p.principal, { principal: p.principal, accountId: p.accountId, vesselId: id, bound: false, requestedRate: 1, accepted: m?.accepted ?? true });
      p.clockId = own.id;
      u.effect({ kind: 'seat', accountId: p.principal, vesselId: id, clockId: own.id });
    }
    u.writeRow(rec);
  }
  rebind(u, own);
  rebind(u, clock);
  touchClock(u, clock);
  return own;
}

/**
 * The shard of an island is presumed dead, or the island was recovered elsewhere: its epoch is fenced.
 * Whatever still carries the old epoch is refused from now on, and its uncommitted reservations end (U4).
 */
/**
 * A call that carried an old epoch was refused (6.1; review 1, finding 13): written to the island's journal as a
 * row of kind `refused`, with the call, the epoch it carried and the epoch in force. Once per call and stale
 * epoch: a holder that was fenced and goes on calling leaves one row for each thing it tried.
 */
export function refusedCall(u: UniverseCore, island: IslandRec, epoch: number, call: string): void {
  const key = `${epoch}:${call}`;
  const seen = (island.refused ??= new Set());
  if (seen.has(key)) return;
  seen.add(key);
  // (Which refusals were said is the island record's, written with it: a restored directory does not say one twice.)
  u.touch('island', island.id);
  u.write({ kind: 'journal', row: { islandId: island.id, epoch: island.epoch, kind: 'refused', tick: island.tick, input: { call, epoch, holds: island.epoch } } });
  u.effect({ kind: 'log', what: 'fenced', detail: `${call} of ${island.id} with epoch ${epoch}: the island is at epoch ${island.epoch}` });
}

export function fenceIsland(u: UniverseCore, islandId: string): number | null {
  const island = u.islandRec(islandId);
  if (!island) return null;
  for (const copy of [...island.copies.values()].sort(byVessel)) releaseCopy(u, island, copy.vesselId, 'fenced');
  island.epoch++;
  for (const id of island.vessels) {
    const rec = u.vessels.get(id);
    if (rec?.reservation && rec.reservation.islandId === island.id) {
      rec.reservation.epoch = island.epoch;
      u.touchRow(rec);
    }
  }
  return island.epoch;
}
