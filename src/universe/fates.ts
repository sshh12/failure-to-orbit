/**
 * U13, fates, and the pacing clock of ARCHITECTURE 5.1.
 *
 * Up to its horizon a passive vessel is passive and solid; beyond it, it is a projected echo ("fate
 * pending"). Its fate is an unattended run started WHEN ITS PACING CLOCK REACHES THE HORIZON, paced by that
 * clock and solid to the islands of that clock. The pacing clock is the clock the object was on when its
 * pilot left or when it was shed, for as long as that clock is live, cohort or shared, or private at or
 * below the physics warp. When a private pacing clock ends, jumps or exceeds it:
 *   - a screening that finds no solid vessel of another owner within reach of the object's arc resolves it
 *     UN-PACED at once (a clock of its own that the deferred lane steps as fast as a core is free);
 *   - otherwise it waits as a projected echo and is paced by the live clock from the moment the live clock
 *     reaches its head.
 *
 * No passive vessel has a timer of its own (6.2): a clock has ONE timer for the earliest tick any of the
 * fates it paces needs (a horizon, or the end of what has been computed of a chain).
 *
 * A FATE THAT WAITS FOR SOMEBODY: a ship that nobody has seen for hours and that is still in the air (`./host/forcedRest.ts`)
 * is a passive row at its last state that no clock paces (`toPassive` with `waits`). Nothing is due for it, so it neither
 * holds a server up nor wakes one; its flight goes on when somebody connects (`fatesGoOn`).
 */
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { orbitClearForEver } from '@/sim/orbit/conjunction';
import { makeOrbit, propagate } from '@/sim/orbit/kepler';
import { dropCopies } from './claims';
import { upMsAtTick } from './clock';
import { dropClockIfEmpty, newPrivateClock, settle, touchClock } from './clockPlan';
import type { UniverseCore } from './core';
import { isDebrisRow, openIsland, reclockIsland, splitIsland, toPassive } from './islands';
import { TPS, ticksOf, type ClockRec, type VesselRec } from './records';
import { screenVessel } from './screening';
import { timerKind } from './timers';

/** The timer of the earliest tick a fate paced by a clock needs; and of the moment the live clock reaches a waiting echo's head. */
const FATE_DUE = timerKind('fateDue', (u, clockId: string) => fateDue(u, clockId), true);
const JOIN_LIVE = timerKind('joinLive', (u, vesselId: string, waitingClockId: string) => joinLive(u, vesselId, waitingClockId), true);

/** A ship in the air is on an orbit when the lowest point of its path is higher than this share of its altitude. */
const COASTS_ABOVE = 0.9;

/** May `clock` pace an object that nobody attends (5.1)? */
function paces(u: UniverseCore, clock: ClockRec | null | undefined): clock is ClockRec {
  if (!clock || !u.clocks.has(clock.id)) return false;
  if (clock.kind === 'live' || clock.kind === 'cohort' || clock.kind === 'shared') return true;
  return clock.rate <= u.rules.time.physicsWarpMax && clock.rate > 0;
}

/** The tick a watched vessel next needs its pacing clock at: its horizon, or the end of its computed chain. */
function wakeTick(u: UniverseCore, rec: VesselRec): number | null {
  const chain = u.chainOf(rec, rec.headTick + 1);
  if (!chain) return null;
  if (chain.horizonTick !== null) return chain.horizonTick;
  if (chain.terminal !== null || chain.capped) return null;
  return chain.endTick;
}

/** True when another owner's solid vessel comes within the join distance of the object's coast up to `toTick`. */
function othersInReach(u: UniverseCore, rec: VesselRec, toTick: number): boolean {
  const mine = new Set(u.ownersOf(rec));
  const s = screenVessel(u, rec, null, mine, rec.headTick, toTick, u.rules.claim.joinDistanceBase, undefined, true);
  for (const hit of s.hits) {
    const other = u.vessels.get(hit.id);
    if (other && u.ownersOf(other).some((o) => !mine.has(o))) return true;
  }
  return false;
}

/**
 * A passive vessel is (again) solid: find the clock that paces its fate and watch it. A closed orbit that
 * is clear for ever has no fate and is watched by nothing.
 */
export function watchFate(u: UniverseCore, rec: VesselRec, pacingClockId: string | null): void {
  if (rec.status !== 'passive') return;
  for (const set of u.fateWatch.values()) set.delete(rec.id);
  const before = rec.clockId;
  rec.clockId = null;
  // (Which clock paces a row, and that its fate is watched, are columns of the row: written ahead with this decision.)
  u.touchRow(rec);
  if (rec.landed || u.shells.get(rec.bodyId)?.has(rec.id)) {
    if (before !== null) u.effect({ kind: 'paced', vesselId: rec.id, clockId: null });
    return;
  }
  let pacing = pacingClockId !== null ? u.clockOf(pacingClockId) : null;
  if (!paces(u, pacing)) {
    // 5.1: un-paced at once when nothing of another owner is within reach of its arc; else the live clock.
    const chain = u.chainOf(rec, rec.headTick + ticksOf(u.rules.time.screenWindowMin));
    const horizon = chain?.horizonTick ?? null;
    if (horizon !== null && !othersInReach(u, rec, horizon)) {
      startFate(u, rec, null);
      return;
    }
    pacing = u.live;
  }
  rec.clockId = pacing.id;
  let set = u.fateWatch.get(pacing.id);
  if (!set) u.fateWatch.set(pacing.id, (set = new Set()));
  set.add(rec.id);
  if (before !== pacing.id) u.effect({ kind: 'paced', vesselId: rec.id, clockId: pacing.id });
  armFateTimer(u, pacing);
}

/** One timer per clock for the earliest tick a fate it paces needs. */
export function armFateTimer(u: UniverseCore, clock: ClockRec): void {
  const key = `fate:${clock.id}`;
  u.disarm(key);
  const set = u.fateWatch.get(clock.id);
  if (!set || set.size === 0) return;
  let earliest: number | null = null;
  for (const id of set) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive') continue;
    const wake = wakeTick(u, rec);
    if (wake !== null && (earliest === null || wake < earliest)) earliest = wake;
  }
  if (earliest === null) return;
  const at = upMsAtTick(clock, earliest);
  if (at === null) return;
  u.arm(key, Math.max(at, u.up), FATE_DUE, clock.id);
}

/** The pacing clock has reached a tick one of its fates needs. */
export function fateDue(u: UniverseCore, clockId: string): void {
  const clock = u.clockOf(clockId);
  const set = u.fateWatch.get(clockId);
  if (!clock || !set) return;
  const now = u.tickOf(clock);
  for (const id of [...set].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive') {
      set.delete(id);
      continue;
    }
    const chain = u.chainOf(rec, rec.headTick + 1);
    if (!chain) continue;
    if (chain.horizonTick !== null) {
      if (chain.horizonTick <= now) startFate(u, rec, clock);
    } else if (chain.terminal === null && !chain.capped && chain.endTick <= now) {
      // A horizon search needs more of the chain (U14): the least screening window past the clock.
      u.chainOf(rec, now + ticksOf(u.rules.time.screenWindowMin));
    }
  }
  armFateTimer(u, clock);
}

/**
 * The fate of a passive vessel begins: it is handed to an island at its horizon as an unattended run,
 * paced by `clock` (null: un-paced, on a clock of its own). A reserved vessel's fate waits for the release
 * (U4); a vessel whose owner flies it first never gets here.
 */
export function startFate(u: UniverseCore, rec: VesselRec, clock: ClockRec | null, atTick: number | null = null): void {
  for (const set of u.fateWatch.values()) set.delete(rec.id);
  u.touchRow(rec);
  if (rec.reservation !== null) {
    const list = u.deferred.get(rec.id) ?? [];
    if (!list.some((d) => d.kind === 'fate')) list.push({ kind: 'fate' });
    u.deferred.set(rec.id, list);
    return;
  }
  const chain = u.chainOf(rec, rec.headTick + 1);
  const horizon = Math.max(rec.headTick, atTick ?? chain?.horizonTick ?? rec.headTick);
  let pacing = clock;
  if (!pacing) {
    pacing = newPrivateClock(u, null, horizon, 1);
    pacing.unpaced = true;
  }
  u.busy.set(rec.id, 'fate');
  settle(u, rec, horizon);
  u.unindexPassive(rec);
  u.passiveCount--;
  rec.integrated = true;
  rec.clockId = pacing.id;
  pacing.vessels.add(rec.id);
  u.chains.delete(rec.id);
  if (isDebrisRow(u, rec)) {
    // Debris meets the air in the Reduced tier (6.2); anything else is flown at full fidelity in an island of its own.
    rec.status = 'reduced';
    u.effect({ kind: 'reduced', vesselId: rec.id, clockId: pacing.id, tick: horizon, from: null });
  } else {
    rec.status = 'unattended';
    openIsland(u, pacing, [rec.id], horizon, 'fate');
  }
  // Its fate has begun: it is no passive vessel, and no island holds a copy of it from here (`dropCopies`).
  dropCopies(u, rec);
  u.busy.delete(rec.id);
  u.writeRow(rec);
  if (pacing.unpaced) touchClock(u, pacing);
}

/**
 * The host of a passive vessel's coast (the far set of its pacing clock) saw it meet the air or the ground
 * at `tick`: its fate begins there, paced by the clock that watched it (the directory's own timer for the
 * same horizon then finds it begun). False when the vessel is not passive, or reserved (the fate waits, U4).
 */
export function fateBegan(u: UniverseCore, vesselId: string, tick: number): boolean {
  const rec = u.vessels.get(vesselId);
  // (One that no clock paces waits for somebody.)
  if (!rec || rec.status !== 'passive' || rec.landed || rec.clockId === null) return false;
  const pacing = u.clockOf(rec.clockId) ?? null;
  startFate(u, rec, pacing && u.clocks.has(pacing.id) ? pacing : u.live, tick);
  if (pacing) armFateTimer(u, pacing);
  return rec.status !== 'passive';
}

/**
 * SOMEBODY IS THERE AGAIN: every fate that waited goes on, from the live clock's tick. A ship on an orbit that stays about as
 * high as it is has coasted on it meanwhile. Any other is where it was over its ground, as fast as it was: its coast alone
 * would have taken it deeper into the air, or under the ground, with nobody flying it.
 */
export function fatesGoOn(u: UniverseCore): void {
  const live = u.liveTick();
  for (const id of [...u.wanderers].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.clockId !== null || rec.reservation !== null) continue;
    const from = rec.headTick;
    if (from < live) {
      let r: Vec3 = { x: rec.x, y: rec.y, z: rec.z };
      let v: Vec3 = { x: rec.vx, y: rec.vy, z: rec.vz };
      const orbit = makeOrbit(rec.bodyId, u.system.body(rec.bodyId).mu, r, v, from / TPS);
      const { radius } = u.system.body(rec.bodyId);
      const lowest = orbit.conic.p / (1 + orbit.conic.e) - radius;
      const coasts = lowest > COASTS_ABOVE * (Math.hypot(r.x, r.y, r.z) - radius) && orbitClearForEver(u.system, orbit, true);
      if (coasts) ({ r, v } = propagate(orbit, live / TPS));
      else {
        const then = u.system.orientation(rec.bodyId, from / TPS);
        const now = u.system.orientation(rec.bodyId, live / TPS);
        r = quat.rotate(now, quat.rotateInv(then, r));
        v = quat.rotate(now, quat.rotateInv(then, v));
      }
      u.discardChain(rec);
      u.setState(rec, live, rec.bodyId, false, r, v);
      u.effect({ kind: 'home', vesselIds: [id], personIds: [], from, to: live, ...(coasts ? {} : { turned: true }) });
      u.effect({ kind: 'census', vesselId: id });
      u.writeRow(rec);
    }
    watchFate(u, rec, u.live.id);
  }
}

/**
 * U13, asked by the host of an island BEFORE it lets a coasting member nobody attends go passive (formation,
 * 7.3): HAS THE COAST OF THIS VESSEL REACHED ITS HORIZON BY `tick`, AND IS ITS FATE A RUN IN AN ISLAND? Then it
 * is where its run is flown already and it stays: passive, its fate would begin again at this very tick, in
 * another island, which would let it go again (found under `UniverseHost`: an island of its own opened by the
 * fate timer at the horizon, the last whole tick BEFORE the air, held a ship that was "not in the air", parted
 * it, and the next pass opened the next island, for ever). The answer is read off the SAME chain `startFate`
 * reads, so the two cannot disagree about a tick. Debris is not held by it: its fate is the Reduced tier's.
 */
export function atHorizon(u: UniverseCore, vesselId: string, tick: number): boolean {
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.landed || rec.status === 'tombstone') return false;
  if (isDebrisRow(u, rec)) return false;
  const chain = u.chainOf(rec, rec.headTick + 1);
  return chain !== null && chain.horizonTick !== null && chain.horizonTick <= tick;
}

/**
 * A private clock has ended, jumped or gone above the physics warp (`ended`: nobody is left on it): what it
 * merely paced is re-paced by the rule of 5.1. A coasting vessel nobody attends goes passive where it is.
 */
export function repaceFrom(u: UniverseCore, clock: ClockRec, ended = false): void {
  if (clock.kind !== 'private' && !ended) return;
  const watched = u.fateWatch.get(clock.id);
  if (watched) {
    u.fateWatch.delete(clock.id);
    u.disarm(`fate:${clock.id}`);
    for (const id of [...watched].sort()) {
      const rec = u.vessels.get(id);
      if (rec && rec.status === 'passive') watchFate(u, rec, null);
    }
  }
  for (const id of [...clock.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || (rec.status !== 'unattended' && rec.status !== 'reduced')) continue;
    if (u.pilotsAboard(id).length > 0) continue;
    if (!rec.integrated && !rec.inContact && !rec.softCapture && toPassive(u, id)) continue;
    let island = rec.islandId !== null ? u.islandRec(rec.islandId) ?? null : null;
    // An island is of one clock: what is re-paced leaves the island it shared with vessels that stay.
    if (island && island.vessels.size > 1) island = splitIsland(u, island.id, [id]) ?? island;
    const tick = island ? island.tick : rec.headTick;
    const reach = !rec.landed && othersInReach(u, rec, tick + ticksOf(u.rules.time.screenWindowMin));
    clock.vessels.delete(id);
    let pacing: ClockRec;
    if (!reach) {
      pacing = newPrivateClock(u, null, tick, 1);
      pacing.unpaced = true;
    } else if (tick >= u.liveTick()) {
      // It waits as a projected echo; the live clock paces it from the moment it reaches its head.
      pacing = newPrivateClock(u, null, tick, 0);
      const at = upMsAtTick(u.live, tick);
      if (at !== null) u.arm(`repace:${id}`, Math.max(at, u.up), JOIN_LIVE, id, pacing.id);
    } else {
      pacing = newPrivateClock(u, null, tick, 1);
      pacing.behind = true;
    }
    rec.clockId = pacing.id;
    pacing.vessels.add(id);
    if (island) reclockIsland(u, island, pacing.id);
    else u.effect({ kind: 'paced', vesselId: id, clockId: pacing.id });
    touchClock(u, pacing);
    u.writeRow(rec);
  }
}

function joinLive(u: UniverseCore, vesselId: string, waitingClockId: string): void {
  const rec = u.vessels.get(vesselId);
  const waiting = u.clockOf(waitingClockId);
  if (!rec || !waiting || rec.clockId !== waitingClockId) return;
  waiting.vessels.delete(vesselId);
  rec.clockId = u.live.id;
  u.live.vessels.add(vesselId);
  const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
  if (island) reclockIsland(u, island, u.live.id);
  dropClockIfEmpty(u, waiting);
  u.writeRow(rec);
}
