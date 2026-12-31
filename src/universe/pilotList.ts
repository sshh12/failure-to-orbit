/**
 * THE PILOT LIST: who is online, what they fly, where they are and how far their clock is from the reader's. One
 * statement of the facts serves every reader (`pilotFactsOf`); what depends on the reader is added per reader
 * (`rosterOf`). The lobby's news are the changes of the same facts (./news.ts).
 */
import type { PilotPlace, RosterEntry, RosterMessage } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { makeOrbit } from '@/sim/orbit/kepler';
import { sessionOf } from './principal';
import { TPS, type VesselRec } from './records';
import type { Universe } from './universe';

/** A pilot whose socket was lost this short a time ago is still listed, ms: a link that blinks is not somebody leaving. */
const BLINK_MS = 15_000;

/** What is the same of a pilot for every reader. */
export interface PilotFacts extends Omit<RosterEntry, 'timeOffset' | 'aboard'> {
  /** The tick of their clock (the live clock's in the menu). */
  tick: number;
  /** The other launched craft that hang together with theirs, as they are spoken of ("HERON's Kestrel"). */
  dockedTo: string[];
}

/** A craft as another pilot is told of it: "HERON's Kestrel", or its name alone when it is nobody's or the listener's own. */
export function craftText(u: Pick<Universe, 'callsignOf' | 'crews'>, craft: { ownerId: string | null; name: string }, listener: string | null = null): string {
  return craft.ownerId === null || craft.ownerId === listener || u.crews.has(craft.ownerId) ? craft.name : `${u.callsignOf(craft.ownerId)}'s ${craft.name}`;
}

/** Height above the body's reference radius below which there is air, or ground to hit, m. */
function clearHeight(u: Universe, bodyId: string): number {
  const def = u.system.body(bodyId).def;
  return Math.max(def.atmosphere ? def.atmosphere.simTop : 0, def.terrain ? def.terrain.maxElevation : 0);
}

export function placeOf(u: Universe, rec: VesselRec): PilotPlace {
  // (A pad stays booked until the ship is clear of the range: one that has lifted off is in the air.)
  if (rec.landed) return rec.pad !== null ? 'pad' : 'landed';
  const body = u.system.body(rec.bodyId);
  const height = Math.hypot(rec.x, rec.y, rec.z) - body.radius;
  if (body.def.atmosphere && height < body.def.atmosphere.simTop) return 'atmosphere';
  const { e, p } = makeOrbit(rec.bodyId, body.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS).conic;
  if (e >= 1) return 'escape';
  return p / (1 + e) - body.radius > clearHeight(u, rec.bodyId) ? 'orbit' : 'suborbital';
}

/** The launch site nearest to the ground under a ship; null where its body has none. */
function nearestSite(u: Universe, rec: VesselRec): string | null {
  if (rec.pad !== null) return rec.pad.slice(0, rec.pad.indexOf('/'));
  let lat = rec.x;
  let lon = rec.y;
  if (!rec.landed) {
    const fixed = quat.rotateInv(u.system.orientation(rec.bodyId, rec.headTick / TPS), { x: rec.x, y: rec.y, z: rec.z });
    lat = Math.atan2(fixed.z, Math.hypot(fixed.x, fixed.y));
    lon = Math.atan2(fixed.y, fixed.x);
  }
  let best: { id: string; cos: number } | null = null;
  for (const site of Object.values(u.defs.sites)) {
    if (site.bodyId !== rec.bodyId) continue;
    const sl = (site.location.latDeg * Math.PI) / 180;
    const so = (site.location.lonDeg * Math.PI) / 180;
    const cos = Math.sin(lat) * Math.sin(sl) + Math.cos(lat) * Math.cos(sl) * Math.cos(lon - so);
    if (best === null || cos > best.cos || (cos === best.cos && site.id < best.id)) best = { id: site.id, cos };
  }
  return best?.id ?? null;
}

/** Everybody who is online, by account id. */
export function pilotFactsOf(u: Universe): PilotFacts[] {
  const out: PilotFacts[] = [];
  for (const p of [...u.pilots.values()].sort((a, b) => (a.accountId < b.accountId ? -1 : 1))) {
    if (p.kind !== 'session') continue;
    if (!p.connected && (p.lostUpMs === null || u.up - p.lostUpMs > BLINK_MS)) continue;
    const rec = p.vesselId !== null ? u.vessel(p.vesselId) : null;
    const clock = p.clockId !== null ? (u.clocks.get(p.clockId) ?? null) : null;
    const own = rec?.crafts.find((c) => c.ownerId === p.accountId && c.command) ?? rec?.crafts[0];
    out.push({
      accountId: p.accountId,
      callsign: u.callsignOf(p.accountId),
      place: rec ? placeOf(u, rec) : 'menu',
      vesselId: rec?.id ?? null,
      shipName: own?.name ?? null,
      vehicleId: own?.vehicleId ?? null,
      bodyId: rec?.bodyId ?? null,
      siteId: rec ? nearestSite(u, rec) : null,
      clockId: rec && clock ? clock.id : null,
      tick: Math.round(u.tickOf(clock ?? u.live)),
      dockedTo: rec?.crafts.filter((c) => c.parent === null && c !== own).map((c) => craftText(u, c, p.accountId)) ?? [],
    });
  }
  return out;
}

/** `roster`: the others as `accountId` sees them. */
export function rosterOf(u: Universe, accountId: string, facts: readonly PilotFacts[] = pilotFactsOf(u)): RosterMessage {
  const me = sessionOf(u, accountId);
  const mine = me?.clockId ? (u.clocks.get(me.clockId) ?? null) : null;
  const myTick = Math.round(u.tickOf(mine ?? u.live));
  const entries: RosterEntry[] = [];
  for (const f of facts) {
    if (f.accountId === accountId) continue;
    const { tick, dockedTo: _dockedTo, ...entry } = f;
    entries.push({ ...entry, timeOffset: f.clockId === null || f.clockId === (mine ?? u.live).id ? 0 : tick - myTick, aboard: f.vesselId !== null && f.vesselId === me?.vesselId });
  }
  return { type: 'roster', entries };
}
