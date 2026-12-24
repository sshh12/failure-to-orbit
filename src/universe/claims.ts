/**
 * U4, the claim in three steps, and U5, materialising beside a vessel.
 *
 *   ADMIT     a copy of a solid passive vessel is loaded into an island in the Armed tier. Nothing is
 *             written, the head does not move, islands of other clocks may hold copies too.
 *   RESERVE   before the copy may leave the Armed tier the island asks for the vessel's reservation. The
 *             directory is the one place where competing requests are ordered: it grants when the row is
 *             passive and unreserved, the island's tick is inside the solid window and the carry limit,
 *             and no removal, fate or attach is in progress. In memory, fenced by the island's epoch,
 *             written ahead with the next batch. The head does not move. While an ungranted copy is inside
 *             the armed margin the island is HELD (`heldFor: reservation`): its next report is refused.
 *   COMMIT    the first touch sets the head to the island's tick; the vessel becomes the island's.
 *   RELEASE   outside the armed margin for `reservationReleaseDelay`, the island dissolves, or its epoch
 *             is fenced: an uncommitted reservation ends and the vessel is exactly as it was.
 *   LOSING    a denied island's copy is removed at the stamped tick; its pilots get an offer by relation.
 *
 * Grant, denial and release are journaled inputs of the island (`islandInput`), so a replay makes the same
 * claim.
 */
import type { AccountId } from '@/core/contracts/ids';
import type { TimeOffer } from '@/core/contracts/net';
import type { RemovalReason } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import { chainStateAt, type ForecastChain } from '@/sim/orbit/conjunction';
import { partyOf, spokenFor } from './access';
import type { UniverseCore } from './core';
import { applyDeferred, removeVessel } from './removal';
import { groundBetween, hangs, roomBetween, standTogether } from './footprint';
import { appeared, armedMargin, handOver, islandInput, islandPilots, joinDistance, refusedCall, stamp } from './islands';
import { accountsOf } from './principal';
import { TPS, byId, byVessel, ticksOf, type CopyRec, type IslandRec, type VesselRec } from './records';
import { guardTick, solidWindow } from './solid';

export type ClaimAnswer = { ok: true } | { ok: false; reason: string };

/** The accounts the limits of U2 do not apply to for an island: the parties of the pilots aboard its vessels. */
export function islandParty(u: UniverseCore, island: IslandRec): Set<AccountId> {
  const out = new Set<AccountId>();
  for (const p of islandPilots(u, island)) for (const id of partyOf(u, p.accountId)) out.add(id);
  return out;
}

/** The gap between the bounding spheres of a vessel and the nearest vessel of an island at the island's tick, with the closing speed of that pair. */
export function nearestMember(u: UniverseCore, island: IslandRec, rec: VesselRec): { gap: number; closingSpeed: number; memberId: string } | null {
  let best: { gap: number; closingSpeed: number; memberId: string } | null = null;
  for (const id of island.vessels) {
    const m = u.vessels.get(id);
    if (!m || m === rec) continue;
    const s = u.separation(m, rec, island.tick);
    if (!s) continue;
    const gap = s.distance - m.radius - rec.radius;
    if (!best || gap < best.gap) best = { gap, closingSpeed: s.closingSpeed, memberId: id };
  }
  return best;
}

/**
 * WHAT A COPY'S ARMED MARGIN AND ITS PARTING ARE MEASURED AGAINST (U4: "when a member comes within the armed
 * margin"; the island fuzzer's seed 238, left open for the fix round). The island sorts a member out of the
 * Armed tier when ANY other member is inside its armed margin, a parked copy included, and its host admits
 * what is inside the join distance of any member and keeps what hangs together with the island's own vessels
 * through members no further than the parting distance apart. The directory measured against the island's own
 * vessels only: a copy beside a reserved copy was stepped out of the Armed tier without holding the island, and
 * the directory let go at every report what the host admitted again at the next (a `remove` and an `add` of the
 * island every control tick). Both measures are the island's now:
 *
 *   `nearestOther`   the nearest member of the island, its own vessels and its other copies;
 *   `hangsTogether`  the copies that are chained to one of the island's own vessels through copies, each link
 *                    no longer than `islandPartFactor` times the join distance.
 */
export function nearestOther(u: UniverseCore, island: IslandRec, rec: VesselRec): { gap: number; closingSpeed: number; memberId: string } | null {
  let best = nearestMember(u, island, rec);
  for (const id of island.copies.keys()) {
    const m = u.vessels.get(id);
    if (!m || m === rec) continue;
    const s = u.separation(m, rec, island.tick);
    if (!s) continue;
    const gap = s.distance - m.radius - rec.radius;
    if (!best || gap < best.gap || (gap === best.gap && id < best.memberId)) best = { gap, closingSpeed: s.closingSpeed, memberId: id };
  }
  return best;
}

export function hangsTogether(u: UniverseCore, island: IslandRec): Set<string> {
  const linked = new Set<string>();
  const reached: VesselRec[] = [];
  for (const id of [...island.vessels].sort()) {
    const m = u.vessels.get(id);
    if (m) reached.push(m);
  }
  const left = new Set([...island.copies.keys()].sort());
  for (let i = 0; i < reached.length && left.size > 0; i++) {
    const from = reached[i]!;
    for (const id of [...left]) {
      const c = u.vessels.get(id);
      const s = c ? u.separation(from, c, island.tick) : null;
      if (!c || !s) continue;
      if (s.distance - from.radius - c.radius > u.rules.claim.islandPartFactor * joinDistance(u, s.closingSpeed)) continue;
      left.delete(id);
      linked.add(id);
      reached.push(c);
    }
  }
  return linked;
}

/** True when the two would overlap now or within `seconds` on their coasts (sampled each second). */
function reachesBallistically(u: UniverseCore, a: VesselRec, b: VesselRec, tick: number, seconds: number): boolean {
  for (let s = 0; s <= seconds; s++) {
    const room = roomBetween(u, a, b, tick + s * TPS);
    if (room === null) return false;
    if (room < 0) return true;
    // (Two that stand do not move.)
    if (a.landed && b.landed) return false;
  }
  return false;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** What a vessel of a new island comes down on, its support gone while nobody was near, is there before its first step. */
export function admitUnder(u: UniverseCore, island: IslandRec): void {
  for (const id of [...island.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || !hangs(u, rec)) continue;
    for (const under of u.resting.around(rec.bodyId, rec.x, rec.y, rec.radius + u.resting.widestOn(rec.bodyId)).sort()) {
      const o = u.vessels.get(under);
      if (o && groundBetween(u.system.body(rec.bodyId).radius, rec, o) < 0) admit(u, island.id, under);
    }
  }
}

/** U4: grant, denial and release are journaled inputs of the island, stamped at its tick. */
function reservationInput(u: UniverseCore, island: IslandRec, vesselId: string, state: 'granted' | 'denied' | 'none' | 'committed'): void {
  islandInput(u, island, { ...stamp(island), kind: 'reservation', vesselId, state });
}

/**
 * ADMIT. Loads a copy of the passive vessel into the island. Refused when the vessel is not passive, is
 * not solid for the island (U2) or is outside the join distance of every member.
 */
export function admit(u: UniverseCore, islandId: string, vesselId: string, measured: { gap: number; closingSpeed: number } | null = null): ClaimAnswer {
  const island = u.islandRec(islandId);
  const rec = u.vessels.get(vesselId);
  if (!island || island.dissolved) return { ok: false, reason: 'No such island' };
  if (!rec || rec.status !== 'passive') return { ok: false, reason: 'Not a passive vessel' };
  if (island.copies.has(vesselId)) return { ok: false, reason: 'Already admitted' };
  if (rec.reservation !== null && rec.reservation.clockId !== island.clockId) return { ok: false, reason: 'Reserved by another clock' };
  if (island.tick < rec.headTick) return { ok: false, reason: 'The vessel is ahead of the island' };
  const w = solidWindow(u, rec, islandParty(u, island), island.tick);
  if (island.tick > w.toTick) return { ok: false, reason: w.endsBy === 'horizon' ? 'Fate pending' : w.endsBy === 'chainEnd' ? 'Not computed this far ahead' : 'Not available this far ahead' };
  // The distance is the island's own when its host measured it on the members' states (`Island.reach`); the
  // directory's rows give it otherwise (they are the states of the island's last report).
  const fromRows = nearestMember(u, island, rec);
  const near = measured && fromRows ? { ...fromRows, gap: measured.gap, closingSpeed: measured.closingSpeed } : fromRows;
  if (near && near.gap > joinDistance(u, near.closingSpeed)) return { ok: false, reason: 'Outside the join distance' };
  island.copies.set(vesselId, { vesselId, admittedFromHead: rec.headTick, reservation: 'none', outsideSinceTick: null });
  u.effect({ kind: 'admit', islandId, vesselId, tick: island.tick, admittedFromHead: rec.headTick });
  if (near) materialise(u, island, rec, near);
  // One that hangs in the air, its support gone while nobody was near, comes down in this island: gravity is a force on it, so
  // it is the island's from here (as a move of the range's, `atTimeout`). One somebody else has hold of waits for them.
  if (hangs(u, rec) && rec.reservation === null && !u.busy.has(rec.id) && !u.pilotsAboard(rec.id, true).some((p) => p.holding) && requestReservation(u, islandId, island.epoch, vesselId).ok) commit(u, islandId, island.epoch, vesselId);
  // A copy that is admitted inside the armed margin holds the island until its reservation is answered.
  refreshHold(u, island);
  return { ok: true };
}

/**
 * U5. A copy that was inside the join distance at the island's previous report and was not admitted then
 * has only now become solid for this clock (a hold, a logout, a released claim, a head the clock has just
 * reached): contact and capture are off against every member it overlaps or would reach within
 * `materialiseReachTime`, and the later arrival of each pair is pushed clear. Cargo and its truck are no such
 * pair (`standTogether`).
 */
function materialise(u: UniverseCore, island: IslandRec, rec: VesselRec, near: { gap: number; closingSpeed: number }): void {
  const dt = (island.tick - island.prevReportTick) / TPS;
  const gapBefore = near.gap + near.closingSpeed * dt;
  const approached = gapBefore >= joinDistance(u, near.closingSpeed) - 1;
  if (approached) return;
  for (const id of [...island.vessels].sort()) {
    const m = u.vessels.get(id);
    if (!m || standTogether(u, m, rec) || !reachesBallistically(u, m, rec, island.tick, u.rules.claim.materialiseReachTime)) continue;
    beginClearing(u, island, m, rec);
  }
}

/**
 * U5, WHICH OF A PAIR IS THE LATER ARRIVAL: the one that is inhibited, pushed clear and, when the pair does
 * not clear in `clearingTimeout`, moved to clearance. LEAD DECISION OF 2026-12-02 ON THE SECOND REVIEW'S FINDING N2
 * (it corrects the lead's decision F4 of 2026-12-01, which had replaced D9; review 1, finding 4):
 *
 *   1. THE COMMIT ORDER ALONE: THE ONE WHOSE PRESENCE THERE WAS COMMITTED LATER IN UP-TIME
 *      (`VesselRec.committedUpMs`), AS IT STOOD WHEN THE PAIR BEGAN (`laterByCommit`, kept with the pair),
 *      ATTENDED OR NOT. A ship parked ahead of a clock committed its coast when its owner parked it, whatever
 *      clock reaches its head first; a ship that is flown into another commits then; a claim commits nothing
 *      anew, and neither does TAKING A SEAT: an owner who comes back to her parked ship is where she was, and a
 *      stranger who parked inside her ship after her is the later arrival, pilot aboard or gone. (The range
 *      moves a ship a few tens of metres and deletes nothing: D-U5. An absent owner is told when she is back:
 *      `UniverseCore.rangeMoved`.)
 *   2. THE TWO COMMITS CANNOT BE ORDERED (equal up-times; `tied`, kept with the pair): of an attended vessel
 *      and one that is not, the ATTENDED one is the later arrival, as the pair stands now: it can move, and its
 *      owner is there to be told.
 *   3. Still undecided: the larger vessel id (a total order: a restored directory decides alike).
 *
 * (D9 gave the arrival to the vessel "that became solid for that clock later": a ship parked ahead arrived
 * "now" when the live clock reached its head, so a pilot who stood where it would be had the absent owner's
 * ship recovered. F4 put "an unattended vessel is never cleared in favour of an attended one" FIRST: a returning
 * owner then yielded to a stranger who had parked inside her ship after her; she was inhibited for 30 s and
 * moved 57 m at every seating, and the stranger's ship never moved.)
 */
export function laterArrival(a: VesselRec, b: VesselRec, byCommit: string = laterByCommit(a, b), tied: boolean = commitsTied(a, b)): string {
  const attendedA = a.status === 'attended';
  const attendedB = b.status === 'attended';
  if (tied && attendedA !== attendedB) return attendedA ? a.id : b.id;
  return byCommit;
}

/** Rule 1 and 3 of `laterArrival`: the vessel whose presence was committed later in up-time, else the larger id. */
export function laterByCommit(a: VesselRec, b: VesselRec): string {
  if (!commitsTied(a, b)) return a.committedUpMs > b.committedUpMs ? a.id : b.id;
  return a.id > b.id ? a.id : b.id;
}

/** The commits of two vessels cannot be ordered: the same up-time (rule 2 of `laterArrival`). */
export function commitsTied(a: VesselRec, b: VesselRec): boolean {
  return a.committedUpMs === b.committedUpMs;
}

/** Open a U5 pair in an island: contact off, the later arrival inhibited and pushed clear. */
export function beginClearing(u: UniverseCore, island: IslandRec, a: VesselRec, b: VesselRec): void {
  const byCommit = laterByCommit(a, b);
  const tied = commitsTied(a, b);
  const laterId = laterArrival(a, b, byCommit, tied);
  const key = pairKey(a.id, b.id);
  const [first, second] = a.id < b.id ? [a, b] : [b, a];
  const need = u.rules.claim.materialiseClearance - (roomBetween(u, a, b, island.tick) ?? -(a.radius + b.radius));
  const t = u.rules.claim.clearingTime;
  // Sized to cover the distance to clearance in `clearingTime` from rest, capped.
  const accel = Math.min(u.rules.claim.clearingAccelMax, Math.max(0, (2 * need) / (t * t)));
  const stands = island.clearing.get(key);
  if (stands) {
    // THE PAIR STANDS ALREADY and the copy has come into the island again (it left it meanwhile: the island was
    // fenced, U4). The island is told again, WITH THE TICK THE PAIR BEGAN AT: contact stays off for the two, and
    // the bound of U5 does not begin anew.
    u.effect({ kind: 'clearing', islandId: island.id, a: stands.a, b: stands.b, later: stands.later, on: true, accel, tick: stands.sinceTick });
    return;
  }
  island.clearing.set(key, tied ? { a: first.id, b: second.id, later: laterId, laterByCommit: byCommit, tied: true, sinceTick: island.tick } : { a: first.id, b: second.id, later: laterId, laterByCommit: byCommit, sinceTick: island.tick });
  u.effect({ kind: 'clearing', islandId: island.id, a: first.id, b: second.id, later: laterId, on: true, accel, tick: island.tick });
  const pilots = [...new Set([...u.pilotsAboard(a.id), ...u.pilotsAboard(b.id)].map((p) => p.accountId))];
  if (pilots.length > 0) u.effect({ kind: 'notice', accountIds: pilots, notice: 'clearing', text: 'RANGE: CLEARING', vesselIds: [first.id, second.id], untilUpMs: null });
}

/** U5 at a report: a pair that is clear ends; a pair that is not clear after `clearingTimeout` loses its later arrival (recovered). */
export function tickClearing(u: UniverseCore, island: IslandRec): void {
  for (const key of [...island.clearing.keys()].sort()) {
    if (island.dissolved) return;
    // (A pair that timed out before it in this pass takes the others of the vessel it moved or removed with it.)
    const pair = island.clearing.get(key);
    if (!pair) continue;
    const a = u.vessels.get(pair.a);
    const b = u.vessels.get(pair.b);
    if (!a || !b) {
      island.clearing.delete(key);
      continue;
    }
    const room = roomBetween(u, a, b, island.tick);
    // "UNTIL THE TWO HAVE FIRST BEEN Ra + Rb + 5 m APART" IS SAID OF A PAIR THAT HAS MET (the island fuzzer's seed
    // 294). U5 opens a pair also for a vessel the newcomer "would reach ballistically within 30 s": those two ARE
    // that far apart when the pair begins. Read at the next report, the clearance ended the pair before the two
    // met: contact was live again, and 5.6 s later a piloted ship was inside the ship that had appeared 35 m
    // ahead of it. A pair ends by clearance when the two are that far apart AND no longer reach each other within
    // `materialiseReachTime`: what opened it has passed.
    // (Two that stand come no nearer to each other: they are apart as soon as they are not in one place.)
    const apart = room !== null && room >= (a.landed && b.landed ? 0 : u.rules.claim.materialiseClearance);
    if (apart && !reachesBallistically(u, a, b, island.tick, u.rules.claim.materialiseReachTime)) {
      island.clearing.delete(key);
      u.effect({ kind: 'clearing', islandId: island.id, a: pair.a, b: pair.b, later: pair.later, on: false, accel: 0, tick: island.tick });
      continue;
    }
    // Who is aboard may have changed since the pair began (a pilot left, an owner took the seat of her parked
    // ship): where the two commits could not be ordered the later arrival is judged as the pair stands now, and
    // the island is told when it is the other one. (A pair whose commits are ordered keeps its later arrival.)
    const later = laterArrival(a, b, pair.laterByCommit, pair.tied === true);
    if (later !== pair.later) {
      pair.later = later;
      const need = u.rules.claim.materialiseClearance - (room ?? -(a.radius + b.radius));
      const t = u.rules.claim.clearingTime;
      u.effect({ kind: 'clearing', islandId: island.id, a: pair.a, b: pair.b, later, on: true, accel: Math.min(u.rules.claim.clearingAccelMax, Math.max(0, (2 * need) / (t * t))), tick: pair.sinceTick });
    }
    if (island.tick - (pair.retryTick ?? pair.sinceTick) >= ticksOf(u.rules.claim.clearingTimeout)) atTimeout(u, island, key, pair);
  }
}

/**
 * U5 AT THE TIMEOUT (LEAD DECISION D-U5 of 2026-12-02; it replaces what the fix round built for review 1,
 * finding 4): "RECOVERED" IS A RELOCATION, NOT A REMOVAL. A player's ship is never deleted to resolve an overlap
 * that a few tens of metres resolve. The later arrival is MOVED TO CLEARANCE: along the line of centres, away
 * from the earlier vessel, to `Ra + Rb + time.jumpArrivalClearance` between the centres (what an arrival by a
 * jump must keep, U8), with the pair's relative velocity along that line removed. The move enters the island
 * as a stamped, journaled pose correction (the `relocate` effect; the island's `pose` operation reaches its
 * replicas), and the pilots aboard are told how far.
 *
 *   THE SEARCH, stated and deterministic. The frame is the line of centres `n` (from the earlier to the later
 *   vessel; when the centres coincide, the direction away from the body's centre) and two axes across it, made
 *   from the coordinate axis `n` leans on least (the first among equals). The directions, in this order: `n`;
 *   the four diagonals that lean toward `n`; the four across it; the four diagonals that lean away; `-n`
 *   (fourteen). The ranges: 1, 2, 3, ... times that distance, as long as the two bounding spheres stay inside
 *   the join distance of each other (U4: everything the place could be near is in the island). Every direction
 *   of a range before the next range. A place is CLEAN when no other vessel of the island, its own or a copy,
 *   is nearer to it than `Rlater + Rx + time.jumpArrivalClearance`. The first clean place is taken.
 *
 *   A PARKED COPY that is the later arrival (both unattended, it was parked second) is moved the same way: the
 *   range's move is a force on it, so the island reserves and commits it first (U4: the head goes to the
 *   island's tick) and it goes on as an unattended member. A copy the island cannot have (another island of
 *   the clock holds its reservation) leaves the island by U4's denial, which ends the overlap here.
 *
 *   NO CLEAN PLACE (or a vessel that stands on the ground, where the directory has no ground to put it on):
 *   REMOVAL, reason `recovered`, as U5 words it, EXCEPT for an attended vessel whose pilot is giving control
 *   inputs: a pilot aboard who gave an input within `time.idleTime` (U6's measure of an idle pilot). That pair
 *   stands, contact off, and is judged again one `claim.clearingTimeout` later.
 */
function atTimeout(u: UniverseCore, island: IslandRec, key: string, pair: ClearingPairRec): void {
  let later = u.vessels.get(pair.later);
  const earlier = u.vessels.get(pair.later === pair.a ? pair.b : pair.a);
  const end = (): void => {
    island.clearing.delete(key);
    u.effect({ kind: 'clearing', islandId: island.id, a: pair.a, b: pair.b, later: pair.later, on: false, accel: 0, tick: island.tick });
  };
  if (!later || !earlier) return end();
  if (later.status === 'passive') {
    // The range's move is a force on a parked ship: reserved and committed first, as any touch is (U4).
    const copy = island.copies.get(later.id);
    const mine = copy !== undefined && (copy.reservation === 'granted' || requestReservation(u, island.id, island.epoch, later.id).ok);
    if (!mine || !commit(u, island.id, island.epoch, later.id).ok) return end();
    later = u.vessels.get(pair.later);
    if (!later) return end();
  }
  const place = clearPlace(u, island, later, earlier);
  if (place) {
    end();
    u.setState(later, island.tick, place.bodyId, false, place.r, place.v);
    u.chains.delete(later.id);
    // It stands where the range put it from this up-time on (U5's order between two vessels of one kind).
    later.committedUpMs = u.up;
    later.toldUpMs = u.up;
    u.revise(later);
    u.effect({ kind: 'relocate', islandId: island.id, vesselId: later.id, awayFrom: earlier.id, dr: place.dr, dv: place.dv, distance: place.distance, tick: island.tick });
    u.effect({ kind: 'census', vesselId: later.id });
    const pilots = [...new Set(u.pilotsAboard(later.id).map((p) => p.accountId))];
    if (pilots.length > 0) u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE: moved ${Math.round(place.distance)} m to clear another craft`, vesselIds: [later.id, earlier.id], untilUpMs: null });
    // (An owner who is away is told when she is back: the later arrival by the commit order can be her parked ship.)
    u.rangeMoved(later, earlier.id, place.distance);
    return;
  }
  const flown = later.status === 'attended' && u.pilotsAboard(later.id).some((p) => p.connected && u.up - p.lastInputUpMs < u.rules.time.idleTime * 1000);
  if (flown) {
    pair.retryTick = island.tick;
    return;
  }
  end();
  removeVessel(u, later, 'recovered', true);
}

type ClearingPairRec = IslandRec['clearing'] extends Map<string, infer P> ? P : never;

/** The state of a row at a tick about its own body (not landed); null when it is not computed there. */
function bciAt(u: UniverseCore, rec: VesselRec, tick: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
  if (rec.landed || rec.status === 'tombstone' || tick < rec.headTick) return null;
  if (tick === rec.headTick) return { bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
  const chain = u.chainOf(rec, tick);
  return chain ? chainStateAt(chain, tick) : null;
}

const SIGNS = [1, -1] as const;

/** The fourteen directions of the relocation's search about the line of centres `n`, in their stated order (unit vectors). */
export function relocationDirections(n: Vec3): Vec3[] {
  // Two axes across `n`, from the coordinate axis it leans on least (the first among equals).
  const ax = Math.abs(n.x);
  const ay = Math.abs(n.y);
  const az = Math.abs(n.z);
  const axis = ax <= ay && ax <= az ? { x: 1, y: 0, z: 0 } : ay <= az ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 };
  const e1 = v3.normalize(v3.cross(n, axis));
  const e2 = v3.cross(n, e1);
  const out: Vec3[] = [n];
  const diagonals = (lean: number): void => {
    for (const s1 of SIGNS) for (const s2 of SIGNS) out.push(v3.normalize(v3.add(v3.scale(n, lean), v3.add(v3.scale(e1, s1), v3.scale(e2, s2)))));
  };
  diagonals(1);
  for (const s of SIGNS) out.push(v3.scale(e1, s), v3.scale(e2, s));
  diagonals(-1);
  out.push(v3.scale(n, -1));
  return out;
}

/** The first clean place of the search of `atTimeout` for `later` against `earlier`: its state about its body, and how far and by what change of velocity it is from where the vessel is. */
function clearPlace(u: UniverseCore, island: IslandRec, later: VesselRec, earlier: VesselRec): { bodyId: string; r: Vec3; v: Vec3; dr: Vec3; dv: Vec3; distance: number } | null {
  const tick = island.tick;
  const own = bciAt(u, later, tick);
  const sl = u.stateAt(later, tick);
  const se = u.stateAt(earlier, tick);
  if (!own || !sl || !se || earlier.landed) return null;
  const clearance = u.rules.time.jumpArrivalClearance;
  const between = v3.sub(sl.r, se.r);
  const apart = v3.len(between);
  // The centres coincide (to a millimetre): away from the body's centre, else along the first axis.
  const up = v3.len(own.r) > 0 ? v3.normalize(own.r) : { x: 1, y: 0, z: 0 };
  const n = apart > 1e-3 ? v3.scale(between, 1 / apart) : up;
  const step = later.radius + earlier.radius + clearance;
  const others: { r: Vec3; need: number }[] = [];
  for (const id of [...island.vessels, ...island.copies.keys()].sort()) {
    const x = id === later.id || id === earlier.id ? null : u.vessels.get(id);
    const sx = x ? u.stateAt(x, tick) : null;
    if (x && sx) others.push({ r: sx.r, need: later.radius + x.radius + clearance });
  }
  const directions = relocationDirections(n);
  // (Between the bounding spheres, as the join distance is measured; the first range is the clearance itself.)
  const reach = later.radius + earlier.radius + Math.max(joinDistance(u, 0), clearance);
  const relative = v3.sub(sl.v, se.v);
  for (let range = step; range <= reach; range += step) {
    for (const d of directions) {
      const at = v3.add(se.r, v3.scale(d, range));
      if (others.some((o) => v3.dist(at, o.r) < o.need)) continue;
      const dr = v3.sub(at, sl.r);
      // The relative velocity along the line of centres, as it is after the move, is taken out: the two neither close nor part along it.
      const dv = v3.scale(d, -v3.dot(relative, d));
      return { bodyId: own.bodyId, r: v3.add(own.r, dr), v: v3.add(own.v, dv), dr, dv, distance: v3.len(dr) };
    }
  }
  return null;
}

/** The island has asked and waits for the answer: it holds at its tick (U18) until `requestReservation` has answered. */
export function beginReservation(u: UniverseCore, islandId: string, vesselId: string): boolean {
  const island = u.islandRec(islandId);
  const copy = island?.copies.get(vesselId);
  if (!island || !copy || copy.reservation === 'granted') return false;
  copy.reservation = 'requested';
  island.heldFor.add('reservation');
  return true;
}

export function refreshHold(u: UniverseCore, island: IslandRec): void {
  let held = false;
  for (const copy of island.copies.values()) {
    if (copy.reservation === 'granted') continue;
    if (copy.reservation === 'requested') {
      held = true;
      break;
    }
    const rec = u.vessels.get(copy.vesselId);
    const near = rec ? nearestOther(u, island, rec) : null;
    if (near && near.gap <= armedMargin(u, near.closingSpeed)) {
      held = true;
      break;
    }
  }
  if (held) island.heldFor.add('reservation');
  else island.heldFor.delete('reservation');
}

function offerByRelation(u: UniverseCore, island: IslandRec, rec: VesselRec): void {
  const res = rec.reservation;
  const holder = res ? u.clockOf(res.clockId) : null;
  if (!res || !holder) return;
  const holderTick = u.tickOf(holder);
  // "A pilot who is behind the holder's tick": the pilot's time is the tick of his CLOCK. His island may stand
  // behind it for a moment (it rests between two looks, or is being brought to its clock when the denial comes),
  // and an island that lags is not a pilot who is behind: he cannot jump back to a holder his clock is ahead of.
  const mine = u.clocks.get(island.clockId);
  const loserTick = mine ? Math.max(island.tick, u.tickOf(mine)) : island.tick;
  for (const pilot of islandPilots(u, island)) {
    const offers: TimeOffer[] =
      loserTick < holderTick
        ? [{ kind: 'jump', toTick: holderTick, toClockId: holder.id, vesselId: rec.id, inPhase: false, label: 'JUMP' }]
        : [
            { kind: 'hold', label: 'IN USE: HOLD' },
            { kind: 'askAdvance', vesselId: rec.id, label: 'ASK TO ADVANCE' },
          ];
    u.effect({ kind: 'offer', accountId: pilot.principal, vesselId: rec.id, offers, text: loserTick < holderTick ? 'In use ahead of you' : 'In use behind you' });
  }
}

/**
 * RESERVE. The decision, in memory. `epoch` is the island's epoch as the asker knows it: an old one is
 * refused (the island was fenced). A denial removes the copy at the island's tick and offers by relation.
 */
export function requestReservation(u: UniverseCore, islandId: string, epoch: number, vesselId: string): ClaimAnswer {
  const island = u.islandRec(islandId);
  if (!island || island.dissolved) return { ok: false, reason: 'No such island' };
  if (epoch !== island.epoch) {
    refusedCall(u, island, epoch, 'reserve');
    return { ok: false, reason: 'Fenced' };
  }
  const copy = island.copies.get(vesselId);
  const rec = u.vessels.get(vesselId);
  if (!copy) return { ok: false, reason: 'Not admitted' };
  if (copy.reservation === 'granted') return { ok: true };
  const clock = u.clockOf(island.clockId);
  let reason: string | null = null;
  if (!rec || rec.status !== 'passive') reason = 'Not a passive vessel';
  else if (rec.reservation !== null) reason = 'Reserved';
  // REVIEW 3, FINDING 7 (request -55, F7: A PILOT AT HOLD HAS NOT LEFT HER SHIP). A ship whose pilot sits in it at hold is
  // passive for every purpose of U8 - but not another's to take: a grant would move it in time without her word (F5). No
  // reservation, so no claim and no dock of it, while she holds.
  else if (u.pilotsAboard(rec.id, true).some((p) => p.holding)) reason = 'Its pilot is aboard, at hold';
  else if (u.busy.has(vesselId)) reason = `A ${u.busy.get(vesselId)} of the vessel is in progress`;
  else if (!clock) reason = 'No clock';
  else {
    const exempt = islandParty(u, island);
    const w = solidWindow(u, rec, exempt, island.tick);
    if (island.tick < rec.headTick || island.tick > w.toTick) reason = 'Outside the solid window';
    else {
      // The carry limit of the clock with this vessel aboard: its owners have not accepted being taken there. (A
      // second statement of the window's own limit for the craft the island's party does not exempt.)
      const accepting = new Set([...accountsOf(u, clock.acceptedBy), ...exempt]);
      for (const c of rec.crafts) {
        if (spokenFor(u, c.ownerId, accepting)) continue;
        if (island.tick > Math.min(u.liveTick() + u.advancePolicyTicks(c), guardTick(u))) reason = 'Past the carry limit';
      }
    }
  }
  if (reason === null && rec && clock) {
    rec.reservation = { islandId, clockId: clock.id, epoch: island.epoch, tick: island.tick, committed: false };
    copy.reservation = 'granted';
    copy.outsideSinceTick = null;
    // (U4: the grant does not move the head.)
    reservationInput(u, island, vesselId, 'granted');
    u.write({ kind: 'reservation', vesselId, islandId, epoch: island.epoch, tick: island.tick, result: 'granted' });
    u.effect({ kind: 'census', vesselId });
    refreshHold(u, island);
    return { ok: true };
  }
  // LOSING: the copy leaves at the stamped tick, before the island could touch it.
  island.copies.delete(vesselId);
  reservationInput(u, island, vesselId, 'denied');
  islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId, reason: 'removed' });
  u.write({ kind: 'reservation', vesselId, islandId, epoch: island.epoch, tick: island.tick, result: 'denied' });
  if (rec && rec.reservation !== null) {
    let set = u.denied.get(vesselId);
    if (!set) u.denied.set(vesselId, (set = new Set()));
    set.add(islandId);
    u.touch('denied', vesselId);
    offerByRelation(u, island, rec);
  }
  refreshHold(u, island);
  return { ok: false, reason: reason ?? 'Denied' };
}

/**
 * COMMIT. The first force, contact, capture, transfer or command on the reserved vessel: its head becomes
 * the island's tick and the island holds it from now on. Unconditional for the reservation holder.
 * `together`: the copies committed for the same touch (`UniverseHost.firstTouch`: one advance touched them): none
 * of them is a clearing pair of this one (U5 is for ships PARKED inside each other; copies the island holds in
 * contact met there, and turning their contact off would let them pass through each other).
 */
export function commit(u: UniverseCore, islandId: string, epoch: number, vesselId: string, together: ReadonlySet<string> | null = null): ClaimAnswer {
  const island = u.islandRec(islandId);
  const rec = u.vessels.get(vesselId);
  if (!island || !rec) return { ok: false, reason: 'No such island or vessel' };
  if (epoch !== island.epoch) {
    refusedCall(u, island, epoch, 'commit');
    return { ok: false, reason: 'Fenced' };
  }
  // Committed before: the island holds it already.
  if (rec.islandId === islandId && rec.status !== 'passive') return { ok: true };
  const res = rec.reservation;
  if (!res || res.islandId !== islandId || res.epoch !== island.epoch) return { ok: false, reason: 'No reservation' };
  const clock = u.clockOf(island.clockId);
  if (!clock) return { ok: false, reason: 'No clock' };
  const at = u.stateAt(rec, island.tick);
  if (!at) return { ok: false, reason: 'Not computed at the island tick' };
  // The state the copy has at the island's tick becomes the committed state at the new head.
  if (!rec.landed) {
    const chain = u.chainOf(rec, island.tick)!;
    const s = chainStateAtChecked(chain, island.tick);
    u.write({ kind: 'worldline', row: { vesselId, kind: 'conic', bodyId: rec.bodyId, fromTick: rec.headTick, toTick: island.tick, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz }, samples: null } });
    u.setState(rec, island.tick, s.bodyId, false, s.r, s.v);
  } else {
    u.setState(rec, island.tick, rec.bodyId, true, { x: rec.x, y: rec.y, z: rec.z }, { x: 0, y: 0, z: 0 }, rec.foot);
  }
  // The reservation has done its work: from here the vessel is the island's like any other member.
  rec.reservation = null;
  // AND THE ISLAND IS TOLD SO:
  // `'committed'`. It was told the grant, and the weld rule takes an admitted copy only once it is committed (a copy
  // that is 'none', admitted and never reserved, is a passive vessel's, never the island's to end). Untold, a
  // committed copy stayed reserved in the island's bytes for as long as it lived, and debris that entered by value
  // was never welded. The member's reservation is island state (its bytes, its hash): the input is in the journal at
  // the commit's tick, and a replay has it there.
  if (res !== null) reservationInput(u, island, vesselId, 'committed');
  u.unindexPassive(rec);
  u.passiveCount--;
  u.fateWatch.forEach((set) => set.delete(rec.id));
  u.touchRow(rec);
  rec.status = 'unattended';
  rec.clockId = clock.id;
  clock.vessels.add(rec.id);
  island.copies.delete(vesselId);
  island.vessels.add(vesselId);
  // A commit that can change the orbit discards the forecast (U14).
  u.discardChain(rec);
  handOver(u, rec, island, island.tick);
  // It is this island's vessel: whatever other island held a copy of it holds none from here (`dropCopies`).
  dropCopies(u, rec);
  u.write({ kind: 'reservation', vesselId, islandId, epoch: island.epoch, tick: island.tick, result: 'committed' });
  u.writeRow(rec);
  // U5 (lead decision F4): A CLAIMED SHIP THAT OVERLAPS ANOTHER PARKED ONE IS A PAIR LIKE ANY OTHER. Two parked
  // ships inside each other had no "when" in which to touch (U12); the claim gives one of them a clock, and
  // contact between the two is off until they are clear. The later arrival is the one that was parked second.
  for (const copyId of [...island.copies.keys()].sort()) {
    if (together !== null && together.has(copyId)) continue;
    const other = u.vessels.get(copyId);
    const room = other ? roomBetween(u, rec, other, island.tick) : null;
    if (other && room !== null && room < 0 && !standTogether(u, rec, other)) beginClearing(u, island, rec, other);
  }
  return { ok: true };
}

function chainStateAtChecked(chain: ForecastChain, tick: number): { bodyId: string; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } {
  const s = chainStateAt(chain, tick);
  if (!s) throw new Error(`universe: chain not computed at tick ${tick}`);
  return s;
}

/**
 * RELEASE of a copy: an uncommitted reservation ends and the vessel is exactly as it was (the head where
 * the fly-by found it); the copy leaves the island. What waited for the reservation is applied, and
 * islands that lost to it are told the vessel can be admitted again.
 */
export function releaseCopy(u: UniverseCore, island: IslandRec, vesselId: string, why: 'parted' | 'dissolved' | 'fenced' | 'removed'): void {
  const copy = island.copies.get(vesselId);
  if (!copy) return;
  island.copies.delete(vesselId);
  const rec = u.vessels.get(vesselId);
  if (!island.dissolved && why !== 'fenced') islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId, reason: 'left' });
  if (rec && rec.reservation !== null && rec.reservation.islandId === island.id && !rec.reservation.committed) {
    rec.reservation = null;
    if (!island.dissolved) reservationInput(u, island, vesselId, 'none');
    u.write({ kind: 'reservation', vesselId, islandId: null, epoch: island.epoch, tick: island.tick, result: 'released' });
    u.effect({ kind: 'census', vesselId });
    // It is solid again for every clock in its window, exactly as it was: its coast was committed when it was parked.
    appeared(u, rec, rec.clockId, false);
    applyDeferred(u, rec);
    const losers = u.denied.get(vesselId);
    if (losers) {
      u.denied.delete(vesselId);
      for (const id of [...losers].sort()) {
        const other = u.islandRec(id);
        if (other && !other.dissolved && u.vessels.has(vesselId)) u.effect({ kind: 'log', what: 'readmit', detail: `${vesselId} is free again for ${id}` });
      }
    }
  }
  refreshHold(u, island);
}

/**
 * THE VESSEL IS NO LONGER A PASSIVE ROW (a seat taken, a copy committed, a fate begun, a vessel taken into an
 * island by a dock). A copy is a copy OF A PASSIVE VESSEL (U4): every island that still holds one lets it go
 * NOW, in the call that changed the row. The copy leaves the record and the island is told by a `remove` input
 * at its tick, AFTER the hand-over: the island that held the vessel ITSELF as its copy (an island of the clock
 * that paced it) has given it to its new holder by then and has nothing left to remove; an island that holds a
 * copy made for it by value drops it.
 *
 * (Builder F6. Before, such a copy stayed in the record until the island's next report, `tickClaims`, and in
 * the island until the host looked again, `UniverseHost.reconcile`: between the two the directory counted a
 * copy in an island that no longer held it, or the other way round, for as long as the island did not report,
 * which for an island that rests is until formation next looks.)
 */
export function dropCopies(u: UniverseCore, rec: VesselRec): void {
  for (const island of [...u.islands.values()].sort(byId)) {
    if (!island.copies.has(rec.id)) continue;
    island.copies.delete(rec.id);
    if (!island.dissolved) islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'left' });
    refreshHold(u, island);
  }
}

/**
 * At a report: where each copy stands against the armed margin. An ungranted copy inside it holds the
 * island; a granted, uncommitted one that has been outside it for `reservationReleaseDelay` is released;
 * a copy that has parted (beyond `islandPartFactor` times the join distance) leaves the island.
 */
export function tickClaims(u: UniverseCore, island: IslandRec): void {
  // (Before any copy leaves in this pass: what hangs together is judged on the island as it stands at this report.)
  const linked = hangsTogether(u, island);
  for (const copy of [...island.copies.values()].sort(byVessel)) {
    const rec = u.vessels.get(copy.vesselId);
    if (!rec || rec.status !== 'passive') {
      island.copies.delete(copy.vesselId);
      continue;
    }
    const near = nearestOther(u, island, rec);
    if (!near) continue;
    const inside = near.gap <= armedMargin(u, near.closingSpeed);
    if (inside) copy.outsideSinceTick = null;
    else if (copy.outsideSinceTick === null) copy.outsideSinceTick = island.tick;
    const parted = !linked.has(copy.vesselId);
    const lapsed = copy.outsideSinceTick !== null && island.tick - copy.outsideSinceTick >= ticksOf(u.rules.claim.reservationReleaseDelay);
    if (copy.reservation === 'granted') {
      if (lapsed) {
        if (parted) releaseCopy(u, island, copy.vesselId, 'parted');
        else releaseReservation(u, island, copy);
      }
    } else if (parted) releaseCopy(u, island, copy.vesselId, 'parted');
  }
  refreshHold(u, island);
}

/** The reservation of a copy ends while the copy stays admitted (it is still inside the join distance). */
function releaseReservation(u: UniverseCore, island: IslandRec, copy: CopyRec): void {
  const rec = u.vessels.get(copy.vesselId);
  copy.reservation = 'none';
  copy.outsideSinceTick = null;
  if (!rec || !rec.reservation || rec.reservation.islandId !== island.id || rec.reservation.committed) return;
  rec.reservation = null;
  reservationInput(u, island, copy.vesselId, 'none');
  u.write({ kind: 'reservation', vesselId: copy.vesselId, islandId: null, epoch: island.epoch, tick: island.tick, result: 'released' });
  u.effect({ kind: 'census', vesselId: copy.vesselId });
  appeared(u, rec, rec.clockId, false);
  applyDeferred(u, rec);
  u.denied.delete(copy.vesselId);
}

/**
 * Something must act on a vessel NOW although it is reserved (a removal that cannot wait): it enters the
 * holding island as a tick-stamped `remove` input with its reason (U4, "order against everything else").
 */
export function removeThroughHolder(u: UniverseCore, rec: VesselRec, reason: RemovalReason): boolean {
  const res = rec.reservation;
  const island = res ? u.islandRec(res.islandId) : null;
  if (!res || !island) return false;
  island.copies.delete(rec.id);
  islandInput(u, island, { ...stamp(island), kind: 'remove', vesselId: rec.id, reason: 'removed' });
  u.write({ kind: 'reservation', vesselId: rec.id, islandId: null, epoch: island.epoch, tick: island.tick, result: 'released' });
  rec.reservation = null;
  u.effect({ kind: 'log', what: 'removeThroughHolder', detail: `${rec.id}: ${reason}` });
  refreshHold(u, island);
  return true;
}
