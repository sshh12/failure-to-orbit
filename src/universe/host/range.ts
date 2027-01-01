/** The shared range about the pads, as far as it needs the vessels themselves. */
import { type Quat, quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { computeRailsEvent, finalHeight, orbitOf, railsStateAt } from '@/sim/island';
import { anyEngineBurning } from '@/sim/modules/engine';
import { standsAt } from '@/sim/support/hold';
import type { HostImpl } from '../host';
import { clearOfPad, threatensPad } from '../pads';
import type { PortVessel } from '../port';
import { type Effect, TPS } from '../records';
import { byId, type HostedIsland } from './api';
import { drain, settle } from './effects';
import { NOTHING, rowState } from './states';
import { changedAtRest } from './store';
import { farObject } from './world';

/** East, north and up at a place of a body, as a rotation. */
export function localFrame(up: Vec3): Quat {
  const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  return quat.fromBasis(east, v3.cross(up, east), up);
}

/** What is done with a vehicle on its pad. `armed`: the lever of whoever steers it is up; `burning`: its engines run, or it has left the mount. */
function doneOnPad(host: HostImpl, { island }: HostedIsland, row: PortVessel): { armed: boolean; burning: boolean } {
  const { pilot, vessel } = island.member(row.id)!;
  return {
    armed: host.u.pilotsAboard(row.id).some((p) => p.principal === pilot && (island.seatOf(pilot)?.controls.throttle ?? 0) > 0),
    burning: row.liftoffTick !== null || anyEngineBurning(vessel),
  };
}

/**
 * The tick by which the range has to look at an island that could rest; null: no launch counts in it, and none begins or ends.
 * (A craft that the clamps hold stands as still with its throttle open as with it closed: nothing else of the island tells.)
 */
export function rangeLookDue(host: HostImpl, h: HostedIsland): number | null {
  if (!host.padDuties) return null;
  let due: number | null = null;
  for (const id of host.u.islands.get(h.id)?.vessels ?? []) {
    const row = host.u.vessels.get(id);
    if (!row || row.pad === null || !h.island.member(id)) continue;
    const { armed, burning } = doneOnPad(host, h, row);
    const at = host.u.padLookDue(id, h.island.tick, armed || burning);
    if (at !== null && (due === null || at < due)) due = at;
  }
  return due;
}

/** A vehicle that has cleared its pad says so; one below the range-safety altitude is judged by its instantaneous impact point. */
export function keepRange(host: HostImpl, h: HostedIsland, lookedAt: number): void {
  const u = host.u;
  const island = h.island;
  const rec = u.islands.get(h.id);
  if (!rec) return;
  const body = host.frames.info(island.bodyId);
  // (The range is where pads are: an impact point is never searched on a body without one, whose ground the host does not hold.)
  host.padBodies ??= new Set([...u.padPoints().values()].map((p) => p.bodyId));
  const second = Math.floor(island.tick / TPS) > Math.floor(lookedAt / TPS);
  for (const id of host.padBodies.has(island.bodyId) ? [...rec.vessels].sort(byId) : []) {
    const row = u.vessels.get(id);
    if (!row || (row.pad === null && row.landed)) continue;
    const s = island.stateOf(id);
    if (!s) continue;
    const altitude = v3.len(s.r) - body.radius;
    // (Its instantaneous impact point: searched only below the range's altitude, once for the two rules that judge by it.)
    const judged = !row.landed && altitude < u.rules.pads.rangeSafetyAltitude;
    const impact = judged && (row.pad !== null || row.underRange) ? impactPoint(host, island.bodyId, s.r, s.v, island.ut) : null;
    // ON ITS PAD'S RECORD UNTIL THE RULE'S CONDITION: its height over the pad's point and its distance from it, the point turned to
    // this instant with its body, AND NO LONGER A THREAT TO THE PAD (`threatensPad`). (About another body than its pad's it has
    // left the pad by any measure.)
    if (row.pad !== null) {
      const { armed, burning } = doneOnPad(host, h, row);
      if (armed || burning || u.padCounting(id)) u.padAction(id, island.tick, armed, burning, second);
      const pad = u.padPoints().get(row.pad);
      const at = pad && pad.bodyId === island.bodyId ? v3.scale(quat.rotate(host.frames.orientAt(island.bodyId, island.ut), dirFromLatLon(pad.latitude, pad.longitude)), body.radius + pad.altitude) : null;
      if (!pad || !at || (clearOfPad(u, v3.len(s.r) - v3.len(at), v3.dist(s.r, at)) && !threatensPad(u, pad, altitude, impact))) u.padCleared(id, island.tick);
    }
    if (row.underRange && judged) u.rangeSafety(id, altitude, v3.dot(s.r, s.v) < 0, impact);
  }
  // (Once a second of the island: at the first look of each whole second, which for an island that is stepped is
  // the tick of that second, and for one that lands on rails or rests is its first landing in it.)
  if (second) u.recoverResting();
  drain(host);
}

/** Where a vessel would come down if nothing acted on it but gravity from here on: the sub-point where its conic meets the reference sphere. */
export function impactPoint(host: HostImpl, bodyId: string, r: Vec3, v: Vec3, ut: number): { latitude: number; longitude: number } | null {
  const orbit = orbitOf(host.frames, bodyId, { r, v }, ut);
  const event = computeRailsEvent(host.frames, bodyId, orbit, ut);
  if (!event || (event.kind !== 'impact' && event.kind !== 'atmosphere')) return null;
  const at = railsStateAt(orbit, event.ut).r;
  const fixed = quat.rotateInv(host.frames.orientAt(bodyId, event.ut), v3.normalize(at));
  return { latitude: Math.atan2(fixed.z, Math.hypot(fixed.x, fixed.y)), longitude: Math.atan2(fixed.y, fixed.x) };
}

export function groundRadius(host: HostImpl, bodyId: string, dir: Vec3): number {
  return host.frames.info(bodyId).radius + finalHeight(host.frames.terrain, bodyId, dir);
}

/**
 * THE PADS WHOSE GROUND IS MADE READY, ASKED ONCE A PASS BEFORE THE ISLANDS FLY:
 * each is asked of `HostOptions.warmPad` (absent: warm at once) and, when it answers warm, the directory is told
 * (`padWarm`: it seats the launch booked on it, and the settle that follows builds the craft on the warm ground). The
 * list is the host's own and is not kept: a directory restored from its store tells it again (`pads.tellWarming`).
 */
export function warmPads(host: HostImpl): void {
  for (const [key, pad] of [...host.warming].sort((a, b) => byId(a[0], b[0]))) {
    const warm = host.warmPad ? host.warmPad({ siteId: pad.siteId, padId: pad.padId, bodyId: pad.bodyId, latitude: pad.latitude, longitude: pad.longitude, altitude: pad.altitude }) : true;
    if (!warm) continue;
    host.warming.delete(key);
    host.u.padWarm(key);
  }
  settle(host);
}

/** What stood in the way of a pad stands where the range towed it. */
export function tow(host: HostImpl, e: Extract<Effect, { kind: 'towed' }>): void {
  // (A vessel the host has not built is built where its row says it stands.)
  const at = farObject(host, e.vesselId);
  const v = at?.object.vessel;
  const h = v ? standsAt(v) : null;
  if (at && v && h !== null) {
    at.far.sync(at.object, e.tick);
    const from = dirFromLatLon(e.from.latitude, e.from.longitude);
    const to = dirFromLatLon(e.to.latitude, e.to.longitude);
    // The pile keeps its height over the ground, its lean and its compass heading, and everything in it its place.
    const turn = quat.mul(localFrame(to), quat.conj(localFrame(from)));
    const about = v3.addScaled(h.p, from, -groundRadius(host, at.object.bodyId, from));
    v.hold = { ...h, p: v3.addScaled(quat.rotate(turn, about), to, groundRadius(host, at.object.bodyId, to)), q: quat.normalize(quat.mul(turn, h.q)) };
    at.far.sync(at.object, e.tick);
    const s = rowState(host, v, at.object.bodyId, v.r, v.v, e.tick, host.u.vessels.get(e.vesselId)?.foot ?? NOTHING);
    host.u.towSettled(e.vesselId, e.tick, s.r, s.foot);
    changedAtRest(host, e.vesselId, at.clockId);
  }
  host.tell('effect', e);
}
