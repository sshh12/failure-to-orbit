/**
 * COMING HOME IN TIME: a vessel that stands ahead of the live clock is taken back to it.
 *
 * Nothing runs backwards. A vessel at rest on the ground, or coasting on a closed orbit that nothing ever disturbs, is the
 * same vessel at any tick: the ground carries the one, and the other is as well where its conic had it earlier. So the
 * vessel is PARKED at the tick it is at, its row is stated anew at the live tick, and whoever sits in it is seated again on
 * the live clock: the island of the later time closes there and a new one opens here. The head of a row decreases by this and
 * by nothing else (U1), only from ahead of the live clock and only to exactly its tick.
 *
 * NOBODY IS PUSHED ASIDE FOR IT. An arrival beside a ship in orbit is screened as a jump's is, but for ships of the same
 * company: those were left close together on purpose, and only have to be clear of each other. On the ground, which no
 * screening looks at, the footprints are compared, with those of vessels that stand there at a later time too: they are
 * solid there when the live clock arrives. What is in the way refuses the home-coming, and she stays where she is.
 *
 * BY ITSELF it happens to what a pilot leaves behind ahead of the live clock, as soon as nobody of hers is ahead of it any
 * more: a parked lander is part of everybody's present again, not a hole in it until the live clock gets there. What is
 * kept there by something in its way is tried again, ever more rarely, for as long as she is online.
 */
import type { Vec3 } from '@/core/math/vec3';
import { makeOrbit, propagate } from '@/sim/orbit';
import { orbitClearForEver, screenChain, type ScreenHit, type ScreenObject } from '@/sim/orbit/conjunction';
import { spanText } from '@/core/spans';
import { dropCopies } from './claims';
import { arrivalConcerns, dropClockIfEmpty, linkedBoth, localState, mayLeave, planClock, rebind, settle, shipText } from './clockPlan';
import type { UniverseCore } from './core';
import { repaceFrom } from './fates';
import { groundBetween, roomBetween } from './footprint';
import { appeared, handOver, joinDistance, toPassive } from './islands';
import { TPS, VesselRec, ticksOf, type ClockRec, type PilotRec, type TimeAnswer } from './records';
import { screenAgainstClock } from './screening';
import { strikeAcceptance, takeSeat } from './sessions';
import { partyOf } from './solid';
import { timerKind } from './timers';

const refuse = (reason: string): TimeAnswer => ({ ok: false, reason });

/** Where a vessel is at the live tick: on its orbit, or (`coast` null) at rest where it stands. */
interface Home {
  coast: { r: Vec3; v: Vec3 } | null;
}

/** The state of `rec` at `tick`, taken back to the live tick; null when its orbit was not always this one. */
function homeOf(u: UniverseCore, rec: VesselRec, tick: number): Home | null {
  if (rec.landed) return { coast: null };
  const s = localState(u, rec, tick);
  if (!s) return null;
  const orbit = makeOrbit(s.bodyId, u.system.body(s.bodyId).mu, s.r, s.v, tick / TPS);
  if (!orbitClearForEver(u.system, orbit)) return null;
  const then = propagate(orbit, u.liveTick() / TPS);
  return { coast: { r: { ...then.r }, v: { ...then.v } } };
}

/** Two vessels stand beside each other in one island, contact on: whatever is measured of them, they fit. */
function standTogether(u: UniverseCore, rec: VesselRec, other: VesselRec): boolean {
  const island = rec.islandId !== null ? u.islands.get(rec.islandId) : undefined;
  if (!island || !(island.vessels.has(other.id) || island.copies.get(other.id)?.reservation === 'granted')) return false;
  return ![...island.clearing.values()].some((pair) => (pair.a === rec.id && pair.b === other.id) || (pair.a === other.id && pair.b === rec.id));
}

/** `accountId` is one of `company`, or linked with one of them. */
const ofCompany = (u: UniverseCore, company: readonly string[], accountId: string): boolean => company.some((a) => a === accountId || linkedBoth(u, a, accountId));

/**
 * The parked ships near `probe` over [fromTick, toTick] that an island has hold of. No screening counts them, and they are here
 * again as soon as it lets go: the island `rec` leaves does so with the home-coming itself.
 */
function lentOut(u: UniverseCore, rec: VesselRec, probe: VesselRec, fromTick: number, toTick: number): ScreenHit[] {
  const objects: ScreenObject[] = [];
  for (const other of u.vessels.values()) {
    if (other === rec || other.status !== 'passive' || other.landed || other.reservation === null || other.headTick > toTick) continue;
    const chain = u.chainOf(other, toTick);
    if (chain) objects.push({ id: other.id, radius: other.radius, chain, fromTick: other.headTick, toTick });
  }
  const chain = objects.length > 0 ? u.chainOf(probe, toTick) : null;
  if (!chain) return [];
  return screenChain(u.system, { chain, radius: probe.radius }, objects.sort((a, b) => (a.id < b.id ? -1 : 1)), fromTick, toTick, u.rules.time.jumpArrivalClearance).hits;
}

/** What is in the way of `rec` at the live tick, as a sentence, or null. `company`: the pilots who come with it, or whose ship it is. Nothing is changed. */
function inTheWay(u: UniverseCore, rec: VesselRec, home: Home, bodyId: string, company: readonly string[]): string | null {
  const live = u.liveTick();
  // (A row of its own at the live tick, under the vessel's id; what is kept of the vessel's coast is put back.)
  const probe = new VesselRec(rec.id, rec.kind, rec.crafts, live, bodyId, rec.radius, rec.massKg);
  probe.landed = home.coast === null;
  probe.foot = rec.foot;
  const at = home.coast?.r ?? { x: rec.x, y: rec.y, z: rec.z };
  probe.x = at.x;
  probe.y = at.y;
  probe.z = at.z;
  probe.vx = home.coast?.v.x ?? 0;
  probe.vy = home.coast?.v.y ?? 0;
  probe.vz = home.coast?.v.z ?? 0;
  const kept = u.chains.get(rec.id);
  u.chains.delete(rec.id);
  try {
    if (home.coast === null) {
      const ground = u.system.body(bodyId).radius;
      for (const other of [...u.vessels.values()]) {
        if (other === rec || other.status === 'tombstone' || other.bodyId !== bodyId) continue;
        let room = Infinity;
        if (other.landed) {
          if (!standTogether(u, rec, other)) room = groundBetween(ground, probe, other);
        } else if (other.clockId === u.live.id && other.status !== 'passive') room = roomBetween(u, probe, other, Math.max(live, other.headTick)) ?? Infinity;
        if (room < 0) return `${shipText(u, other.id)} ${other.landed ? 'stands' : 'is'} in this place: ${Math.ceil(-room)} m more between the two are needed`;
      }
      return null;
    }
    const t = u.rules.time;
    const end = live + ticksOf(t.jumpArrivalLookahead);
    const tooClose = (h: ScreenHit): boolean => {
      const other = u.vessels.get(h.id);
      if (!other || other === rec) return false;
      const owners = u.ownersOf(other);
      return owners.length === 0 || !owners.every((o) => ofCompany(u, company, o)) || h.distance < rec.radius + other.radius + u.rules.claim.materialiseClearance;
    };
    const hit = screenAgainstClock(u, probe, u.live, new Set(), live, end, t.jumpArrivalClearance).hits.find(tooClose) ?? lentOut(u, rec, probe, live, end).find(tooClose);
    if (hit) return `${shipText(u, hit.id)} is too close to where you would be: wait a little, or change your orbit`;
    // (As a jump: not right beside a pilot she is not linked with.)
    for (const id of [...u.live.vessels].sort()) {
      const other = u.vessels.get(id);
      if (!other || other === rec || other.status !== 'attended') continue;
      if (u.pilotsAboard(id).every((p) => ofCompany(u, company, p.accountId))) continue;
      const sep = u.separation(probe, other, Math.max(live, other.headTick));
      if (sep && sep.distance - rec.radius - other.radius <= joinDistance(u, sep.closingSpeed)) return `You would arrive right beside ${shipText(u, id)}: wait a little, or change your orbit`;
    }
    return null;
  } finally {
    u.chains.delete(rec.id);
    if (kept) u.chains.set(rec.id, kept);
  }
}

/** Why `rec`, at `tick` on its clock or parked there, cannot be at the live tick; null when it can. */
function homeRefusal(u: UniverseCore, rec: VesselRec, tick: number, company: readonly string[]): string | null {
  if (rec.pad !== null) return 'On the pad: launch first';
  if (rec.integrated || rec.inContact || rec.softCapture) return 'Only a ship that stands still on the ground or coasts in orbit can come home';
  if (rec.reservation !== null || u.busy.has(rec.id)) return 'Another ship has hold of yours: undock or move away first';
  const s = rec.landed ? null : localState(u, rec, tick);
  const home = homeOf(u, rec, tick);
  if (!home) return 'Only from a stable orbit or from the ground: this path meets air, ground or another body';
  return inTheWay(u, rec, home, s?.bodyId ?? rec.bodyId, company);
}

/** An account's wait after its last arrival from an orbit, ms of up-time (`time.homeInterval`). */
const orbitWait = (u: UniverseCore, accountId: string): number => Math.max(0, (u.accountRec(accountId)?.cooldowns.get('home') ?? 0) - u.up);
const cameFromOrbit = (u: UniverseCore, accountId: string): void => {
  u.account(accountId).cooldowns.set('home', u.up + u.rules.time.homeInterval * 1000);
};

/** The parked row `rec` stands at the live tick from here. It was asked for (`homeRefusal`) and nothing was in the way. */
function bringHome(u: UniverseCore, rec: VesselRec): void {
  const from = rec.headTick;
  const tick = u.liveTick();
  const home = homeOf(u, rec, from);
  if (!home) throw new Error(`universe: "${rec.id}" has no way home`);
  dropCopies(u, rec);
  u.unindexPassive(rec);
  u.discardChain(rec);
  u.headHome(rec, home.coast);
  u.leaveClock(rec);
  // (An effect, in its order: after the island it leaves gave it back, before the one it enters asks for it.)
  u.effect({ kind: 'home', vesselId: rec.id, fromTick: from, tick });
  handOver(u, rec, null, tick);
  u.write({ kind: 'worldline', row: { vesselId: rec.id, kind: rec.landed ? 'landed' : 'conic', bodyId: rec.bodyId, fromTick: tick, toTick: tick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
  u.indexPassive(rec);
  u.writeRow(rec);
  u.effect({ kind: 'census', vesselId: rec.id });
  appeared(u, rec, null);
}

/** Who comes home with `pilot`: those who fly the ship with her. One at hold aboard is on a clock of her own and stays there. */
const crewOf = (u: UniverseCore, pilot: PilotRec, rec: VesselRec): PilotRec[] => [pilot, ...u.pilotsAboard(rec.id).filter((p) => p !== pilot)];

/** Whether a pilot's ship may come home now: the refusal, or null. Nothing is changed. */
export function mayComeHome(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number): TimeAnswer | null {
  if (clock.kind === 'live' || tick <= u.liveTick()) return refuse('You are not ahead of the live clock');
  if (pilot.holding && rec.status !== 'passive') return refuse('Another pilot flies this ship: leave hold first');
  const wait = rec.landed ? 0 : orbitWait(u, pilot.accountId);
  if (wait > 0) return refuse(`You came home from orbit a moment ago: you can again in ${spanText(Math.ceil(wait / 1000))}`);
  const leave = mayLeave(u, rec, tick);
  if (!leave.ok) return refuse(leave.reason);
  const no = homeRefusal(u, rec, tick, crewOf(u, pilot, rec).map((p) => p.accountId));
  return no === null ? null : refuse(no);
}

/** The ship of `pilot` comes home with everybody aboard it. Who else is on her clock stays there. */
export function comeHome(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number): TimeAnswer {
  const no = mayComeHome(u, pilot, clock, rec, tick);
  if (no) return no;
  const aboard = crewOf(u, pilot, rec);
  const stay = clock.kind === 'cohort' ? [] : [...clock.members.keys()].filter((id) => !aboard.some((p) => p.accountId === id)).sort();
  // Parked where it is (a pilot at hold has parked it already).
  if (rec.status !== 'passive') {
    settle(u, rec, tick);
    if (rec.status === 'cruising') {
      u.leaveClock(rec);
      rec.status = 'passive';
      u.passiveCount++;
      u.indexPassive(rec);
    } else {
      const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
      if (island) island.tick = Math.max(island.tick, tick);
      if (!toPassive(u, rec.id, true)) return refuse('Not now: the ship is not at rest');
    }
  }
  for (const p of aboard) {
    strikeAcceptance(u, clock, p.accountId);
    clock.members.delete(p.accountId);
  }
  if (!rec.landed) cameFromOrbit(u, pilot.accountId);
  // (A ship at hold whose moment the live clock has passed is in the present as it is: only its pilot was not.)
  if (rec.headTick > u.liveTick()) bringHome(u, rec);
  const meets = arrivalConcerns(u, rec, u.live, u.liveTick()).filter((id) => !aboard.some((p) => p.accountId === id));
  for (const p of aboard) takeSeat(u, p, rec, u.live, u.liveTick());
  if (clock.kind !== 'cohort') {
    rebind(u, clock);
    if (clock.members.size > 0) planClock(u, clock);
    else {
      repaceFrom(u, clock, true);
      dropClockIfEmpty(u, clock);
    }
  }
  const names = aboard.map((p) => u.callsignOf(p.accountId)).join(' and ');
  const untilUpMs = u.up + u.rules.time.departureNoticeTime * 1000;
  if (stay.length > 0) u.effect({ kind: 'notice', accountIds: stay, notice: 'departure', text: `${names} went home to the live clock`, vesselIds: [rec.id], untilUpMs });
  if (meets.length > 0) u.effect({ kind: 'notice', accountIds: meets, notice: 'arrival', text: `${names} ${aboard.length > 1 ? 'have' : 'has'} joined your time`, vesselIds: [rec.id], untilUpMs });
  for (const p of aboard) sendHome(u, p.accountId);
  return { ok: true, clockId: u.live.id, rate: 1 };
}

// ------------------------------------------------------------------------------ what a pilot leaves behind

/** What the account and those linked with it have parked ahead of the live clock, with nobody aboard and nobody of its owners' ahead who may be on the way to it. By id. */
function leftAhead(u: UniverseCore, accountId: string): VesselRec[] {
  const live = u.liveTick();
  const ids = new Set<string>();
  for (const owner of partyOf(u, accountId)) for (const id of u.owned.get(owner) ?? []) ids.add(id);
  const out: VesselRec[] = [];
  let ahead: Set<string> | null = null;
  for (const id of [...ids].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || rec.headTick <= live || rec.pad !== null) continue;
    // Debris in orbit waits for the live clock: only what somebody can fly is worth an arrival's screening.
    if (!rec.landed && !rec.crafts.some((c) => c.command)) continue;
    if (ahead === null) {
      ahead = new Set();
      for (const p of u.pilots.values()) {
        const clock = p.clockId !== null ? u.clocks.get(p.clockId) : undefined;
        if (clock && u.tickOf(clock) > live) for (const friend of partyOf(u, p.accountId)) ahead.add(friend);
      }
    }
    if (u.pilotsAboard(id, true).length > 0 || rec.crafts.some((c) => c.ownerId !== null && ahead!.has(c.ownerId))) continue;
    out.push(rec);
  }
  return out;
}

/** What the account left ahead of the live clock comes home before the directory does anything later. */
export function sendHome(u: UniverseCore, accountId: string): void {
  if (leftAhead(u, accountId).length > 0) u.arm(`home:${accountId}`, u.up, SEND_HOME, accountId, null, u.rules.time.homeInterval * 1000);
}

/** The longest wait before what could not come home is tried again, ms. */
const RETRY_AT_MOST = 600_000;

/**
 * All that stands on the ground at once, then one ship in orbit per `time.homeInterval`, by id (`after`: the last one looked
 * at). What cannot come stays where it is. While its owner is online a round that left something behind is followed by
 * another after `waitMs`, twice as long after every round; and it is tried when she is back.
 */
const SEND_HOME = timerKind('sendHome', (u, accountId: string, after: string | null, waitMs: number) => {
  const came: VesselRec[] = [];
  const left = leftAhead(u, accountId);
  const bring = (rec: VesselRec): boolean => {
    if (homeRefusal(u, rec, rec.headTick, u.ownersOf(rec)) !== null) return false;
    bringHome(u, rec);
    came.push(rec);
    return true;
  };
  if (after === null) for (const rec of left) if (rec.landed) bring(rec);
  // (Of a path that has no way home nothing is asked: it does not change while it is parked.)
  const orbiting = left.filter((r) => !r.landed && (after === null || r.id > after) && homeOf(u, r, r.headTick) !== null);
  const next = orbiting[0];
  const again = (inMs: number, from: string | null, thenMs: number): void => u.arm(`home:${accountId}`, u.up + inMs, SEND_HOME, accountId, from, thenMs);
  const wait = next ? orbitWait(u, accountId) : 0;
  if (next && wait > 0) again(wait, after ?? '', waitMs);
  else {
    if (next && bring(next)) cameFromOrbit(u, accountId);
    if (orbiting.length > 1) again(u.rules.time.homeInterval * 1000, next!.id, waitMs);
    else if (u.pilots.get(accountId)?.connected && leftAhead(u, accountId).some((r) => homeOf(u, r, r.headTick) !== null)) again(waitMs, null, Math.min(2 * waitMs, RETRY_AT_MOST));
  }
  for (const owner of new Set(came.flatMap((rec) => u.ownersOf(rec)))) {
    if (!u.pilots.get(owner)?.connected) continue;
    const ships = came.filter((rec) => u.ownersOf(rec).includes(owner) && rec.crafts.some((c) => c.command));
    if (ships.length > 0) u.effect({ kind: 'notice', accountIds: [owner], notice: 'info', text: `Back in the present: ${ships.map((rec) => shipText(u, rec.id)).join(', ')}`, vesselIds: ships.map((rec) => rec.id), untilUpMs: null });
  }
});
