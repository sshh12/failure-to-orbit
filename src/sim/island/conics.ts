/**
 * MEMBERS ON A CONIC: onto rails and off them, the events of a conic in their order, and the hand-over of the whole island to
 * another body.
 */
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { nextRadiusCrossing } from '../orbit/events';
import { type Orbit, propagate } from '../orbit/kepler';
import { holdHere, landed } from '../support/hold';
import { groundGate } from './environment';
import { setFromCom } from './frames';
import { askGround, awayGround, dropGround, gateAltitude } from './ground';
import type { IslandImpl } from './island';
import { fresh, newPose, type Rec, wake } from './members';
import { computeRailsEvent, crossSoi, orbitOf, type RailsEvent, railsEventOf, railsStateAt, resolveTerrainEvent, shifted } from './rails';
import { anchor, comBci, dropReference, placeCom, posOf, rebase, usesReference, velOf } from './reference';

/** After a member's own sphere-of-influence crossing was put off (the island crosses with its anchor), its conic is examined again this much later, s. */
export const SOI_RECHECK_TIME = 600;

/**
 * The radius under which a member on this conic may be in the terrain regime (rules `terrain`): the highest
 * ground plus the radar altitude of a disc request, and the request altitude too unless the conic is faster
 * over the ground than the request speed everywhere below it. Null on a body without terrain.
 */
function terrainGate(island: IslandImpl, orbit: Orbit): number | null {
  const base = island.frames.base(island.bodyId);
  if (!base.hasTerrain) return null;
  const t = island.deps.rules.terrain;
  const radius = base.info.radius;
  const low = groundGate(base, t.requestRadarAltitude);
  const shell = radius + t.requestAltitude;
  const slowest = Math.min(shell, orbit.period !== null ? orbit.conic.a * (1 + orbit.conic.e) : Infinity);
  const fast = Math.sqrt(Math.max(0, orbit.mu * (2 / slowest - orbit.alpha))) - v3.len(base.info.spin) * shell > t.requestSpeed;
  return radius + (fast ? low : Math.max(t.requestAltitude, low));
}

/** True when the member's conic is above the terrain gate now (inside it a member is not Armed: the terrain work of the control tick is its). */
export function aboveGate(island: IslandImpl, rec: Rec): boolean {
  const gate = terrainGate(island, rec.orbit!);
  return gate === null || v3.len(railsStateAt(rec.orbit!, island.ut).r) >= gate;
}

/** The instant an Armed member's conic next comes down to the terrain gate; null = it does not. */
export function gateCrossing(island: IslandImpl, rec: Rec): number | null {
  const gate = terrainGate(island, rec.orbit!);
  if (gate === null) return null;
  if (v3.len(railsStateAt(rec.orbit!, island.ut).r) < gate) return island.ut;
  return nextRadiusCrossing(rec.orbit!, gate, -1, island.ut);
}

/**
 * The events of an Armed member's conic up to `utNew`. A new look at the conic (the end of a revolution or
 * of the prediction horizon, its own sphere-of-influence crossing put off) is taken in place and the member
 * stays Armed: true. The air, the ground, the terrain gate, and the island's hand-over when the member is
 * the anchor take it out of the tier: it is on rails from the island's tick and the step or the advance
 * under way handles the event as for any member on rails; false. `ahead`: only say so (a rails advance
 * looking ahead of the island).
 */
export function armedEvent(island: IslandImpl, rec: Rec, utNew: number, ahead: boolean): boolean {
  for (let guard = 0; guard < 64; guard++) {
    const ev = rec.railsEvent;
    const gate = rec.gateUt;
    let leaves = gate !== null && gate <= utNew && (!ev || gate <= ev.ut);
    if (!leaves) {
      if (!ev || ev.ut > utNew) break;
      if (ev.kind === 'terrain') {
        // The conic's events wait for the ground of the body: with it they are found in place, and the member stays Armed.
        if (!island.groundActive) break;
        rec.railsEvent = resolveTerrainEvent(island.frames, island.bodyId, rec.orbit!, ev, true);
        island.report.replan.push(rec.vessel.id);
        continue;
      }
      if (ev.kind === 'soiEnter' || ev.kind === 'soiExit') {
        if (rec !== anchor(island)) {
          rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
          continue;
        }
        leaves = true;
      } else if (ev.kind === 'atmosphere' || ev.kind === 'impact') leaves = true;
    }
    if (leaves) {
      if (!ahead) wake(island, rec);
      return false;
    }
    rec.railsEvent = computeRailsEvent(island.frames, island.bodyId, rec.orbit!, ev!.ut + 1e-3, true);
    if (rec.railsEvent && rec.railsEvent.ut <= ev!.ut) rec.railsEvent = null;
    island.report.replan.push(rec.vessel.id);
  }
  island.armedTier.conicChanged(rec);
  return true;
}

/**
 * The event of a member's conic that was just made (`crossing`: by entering the body's sphere at `t`): where
 * its search asks heights of an away body it is the 'terrain' event, and the body is asked for.
 */
export function conicEvent(island: IslandImpl, orbit: Orbit, t: number, crossing: boolean): RailsEvent | null {
  const ev = railsEventOf(island.frames, island.bodyId, orbit, t, crossing, true);
  if (ev !== null && ev.kind === 'terrain') askGround(island);
  return ev;
}

/**
 * A member that left its conic for the ground ahead is climbing again without having come near the ground. On
 * an away body the ground ahead of a conic is looked for on the stable surface RAISED by what the real ground
 * can stand above it (`BodyFrames.memberSurface`), so that no real ground is passed on a conic: a pass that
 * clears the real ground is taken off its conic all the same. It is released here, at its climb (while it is
 * stepped, the proximity rule of the vessel sees the ground as it is); its next conic is searched again.
 */
export function climbingAway(island: IslandImpl, rec: Rec, ut: number): boolean {
  return island.frames.awayGround(island.bodyId) && v3.dot(posOf(island, rec, ut), velOf(island, rec, ut)) > 0;
}

/** The events of the members on rails that waited for the ground of the body are found (the island has it: the gate was passed). True when any was. */
export function resolveWaiting(island: IslandImpl): boolean {
  if (!island.groundActive) return false;
  let any = false;
  for (const rec of island.active) {
    const ev = rec.railsEvent;
    if (ev === null || ev.kind !== 'terrain' || rec.orbit === null) continue;
    rec.railsEvent = resolveTerrainEvent(island.frames, island.bodyId, rec.orbit, ev, true);
    island.report.replan.push(rec.vessel.id);
    any = true;
  }
  return any;
}

export function toRails(island: IslandImpl, rec: Rec, ut: number): void {
  rec.orbit = orbitOf(island.frames, island.bodyId, comBci(island, rec, ut), ut);
  rec.mode = 'rails';
  rec.coastTime = 0;
  rec.forceIntegrate = false;
  rec.railsEvent = conicEvent(island, rec.orbit, ut, false);
  rec.revision++;
  island.report.replan.push(rec.vessel.id);
}

export function leaveRails(island: IslandImpl, rec: Rec): void {
  rec.mode = 'integrated';
  rec.orbit = null;
  rec.railsEvent = null;
  rec.coastTime = 0;
}

function anyIntegrated(island: IslandImpl): boolean {
  for (const r of island.active) if (r.mode === 'integrated') return true;
  return false;
}

/**
 * The sphere-of-influence hand-over of the whole island at one instant with one body state:
 * the anchor's event instant `ev.ut`. Members on a conic are propagated to that instant, shifted and
 * given their orbit about the new body from there; a member that is integrated or held is at the tick
 * `tickUt` and is shifted with the same body state.
 */
function handOver(island: IslandImpl, ev: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null }, tickUt: number): void {
  const from = island.bodyId;
  const x = crossSoi(island.frames, from, ev);
  const hadReference = island.reference !== null;
  // The Armed members are read once more about the body they leave (their sun samples are of it), and every bound of the schedule is void.
  for (const rec of island.armedTier.armed) fresh(island, rec);
  island.armedTier.stale();
  if (hadReference) dropReference(island, tickUt);
  // The island leaves the body: what it held of it is let go (the new body is asked for where a member's conic shows the need, and at the gate).
  dropGround(island);
  // (With the landing nobody asked for by name: the next body may have no ground to look at.)
  for (const rec of island.recs) island.policy.unbook(`vessel:${rec.vessel.id}`, true);
  island.bodyId = x.to;
  for (const rec of island.recs) {
    if (rec.orbit !== null) {
      const t = shifted(propagate(rec.orbit, ev.ut), x);
      rec.orbit = orbitOf(island.frames, x.to, t, ev.ut);
    } else {
      const t = shifted({ r: rec.vessel.r, v: rec.vessel.v }, x);
      rec.vessel.r = t.r;
      rec.vessel.v = t.v;
      if (landed(rec.vessel)) rec.vessel.hold = holdHere(rec.vessel.hold!.kind);
    }
    newPose(rec);
    island.report.events.push({ type: 'soiChange', ut: ev.ut, vesselId: rec.vessel.id, fromBodyId: from, toBodyId: x.to });
    rec.revision++;
    if (rec.orbit !== null) {
      rec.railsEvent = conicEvent(island, rec.orbit, ev.ut, true);
      if (awayGround(island) && island.frames.pathBelow(x.to, rec.orbit, gateAltitude(island))) askGround(island);
    }
    if (rec.armedAt >= 0) {
      rec.stateTick = -1;
      rec.model!.orbit = rec.orbit!;
      island.armedTier.conicChanged(rec);
    }
  }
  island.report.frameChange = { fromBodyId: from, toBodyId: x.to, ut: ev.ut };
  if (usesReference(island, x.to) && island.recs.every((r) => r.vessel.hold === null)) {
    // Into the star's sphere of influence: members on a conic are placed at the tick first (BCI), then every state becomes an offset.
    for (const rec of island.active) if (rec.orbit !== null) setFromCom(rec.vessel, railsStateAt(rec.orbit, tickUt).r, railsStateAt(rec.orbit, tickUt).v);
    const saved = island.tick;
    island.tick = Math.round(tickUt * TICKS_PER_SECOND);
    rebase(island, tickUt, 'frame');
    island.tick = saved;
  }
}

/**
 * Move a member on its conic to `utNew`, processing its events in (now, utNew] exactly at their times.
 * A sphere-of-influence change is the island's when the member is its anchor, and nobody else's. An
 * atmosphere entry or the ground ahead takes the member off rails at the grid tick `utNew`, by an exact
 * Kepler evaluation there (the caller clamps a rails advance to the tick the event lies in).
 */
export function advanceOnRails(island: IslandImpl, rec: Rec, utNew: number): void {
  for (let guard = 0; guard < 64; guard++) {
    const ev = rec.railsEvent;
    if (!ev || ev.ut > utNew || rec.orbit === null) break;
    if (ev.kind === 'terrain') {
      // The events of the conic wait for the ground of the body. With it (the island does not move without a body it
      // needs: only the advance that made the conic comes by here before) they are found now, from the instant they wait at.
      if (!island.groundActive) break;
      rec.railsEvent = resolveTerrainEvent(island.frames, island.bodyId, rec.orbit, ev, true);
      island.report.replan.push(rec.vessel.id);
      continue;
    }
    if (ev.kind === 'soiEnter' || ev.kind === 'soiExit') {
      if (rec !== anchor(island)) {
        // The island crosses as a unit at its anchor's instant: until then the member stays on its conic. Its
        // conic is looked at again a little later (the hand-over gives it a new one before that, when there is
        // one): what comes after the crossing on it, the air or the ground, is not lost.
        rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
        continue;
      }
      if (anyIntegrated(island)) {
        // A companion is being integrated: the island hands over at the tick, when every state is one instant's.
        island.pendingHandOver = { ut: ev.ut, kind: ev.kind, nextBodyId: ev.nextBodyId };
        rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
        continue;
      }
      handOver(island, { ut: ev.ut, kind: ev.kind, nextBodyId: ev.nextBodyId }, utNew);
      // The members that were already placed at the new instant on their old conics are placed again on the new ones.
      for (const other of island.active) if (other !== rec && other.orbit !== null) placeCom(island, other, railsStateAt(other.orbit, utNew), utNew);
      continue;
    }
    if (ev.kind === 'atmosphere' || ev.kind === 'impact') {
      const at = railsStateAt(rec.orbit, utNew);
      placeCom(island, rec, at, utNew);
      rec.mode = 'integrated';
      rec.orbit = null;
      rec.railsEvent = null;
      if (ev.kind === 'atmosphere') rec.coastTime = 0;
      rec.forceIntegrate = true;
      return;
    }
    // 'recheck': end of a closed revolution or of the prediction horizon.
    rec.railsEvent = computeRailsEvent(island.frames, island.bodyId, rec.orbit, ev.ut + 1e-3, true);
    if (rec.railsEvent && rec.railsEvent.ut <= ev.ut) rec.railsEvent = null;
    island.report.replan.push(rec.vessel.id);
  }
  if (rec.orbit !== null) placeCom(island, rec, railsStateAt(rec.orbit, utNew), utNew);
}

/** The hand-over of an island whose anchor is integrated: looked for at control ticks, at the tick's instant (v1's rule for an integrated vessel). */
export function checkSoiIntegrated(island: IslandImpl): void {
  const a = anchor(island);
  if (!a || a.mode !== 'integrated') return;
  const ut = island.ut;
  const body = island.frames.info(island.bodyId);
  const r = posOf(island, a, ut);
  const vel = velOf(island, a, ut);
  if (body.soiRadius !== null && body.parentId !== null && v3.len(r) > body.soiRadius && v3.dot(r, vel) > 0) {
    handOverAtTick(island, { ut, kind: 'soiExit', nextBodyId: body.parentId });
    return;
  }
  for (const cid of body.childIds) {
    const child = island.frames.info(cid);
    if (child.soiRadius === null) continue;
    const cs = island.deps.system.stateRelParent(cid, ut);
    const d = v3.sub(r, cs.r);
    if (v3.len(d) < child.soiRadius && v3.dot(d, v3.sub(vel, cs.v)) < 0) {
      handOverAtTick(island, { ut, kind: 'soiEnter', nextBodyId: cid });
      return;
    }
  }
}

/** A hand-over at the island's tick: members on a conic are first placed there, so that every state is the tick's. */
export function handOverAtTick(island: IslandImpl, ev: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null }): void {
  handOver(island, ev, ev.ut);
  for (const rec of island.active) if (rec.orbit !== null) placeCom(island, rec, railsStateAt(rec.orbit, ev.ut), ev.ut);
}
