/**
 * A RAILS ADVANCE: the island taken over many ticks at once, to the first instant at which something may happen.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { ceilTick, utOfTick } from '../clock';
import { rideBody } from '../vessel';
import { pumpEnds } from '../vessel/pump';
import type { AdvanceReport, IslandEvent } from './api';
import { advanceOnRails, handOverAtTick, resolveWaiting, toRails } from './conics';
import { nextLook } from './drives';
import { nextStir } from './fixtures';
import { comStateOf, setFromCom } from './frames';
import { groundReady, terrainWork } from './ground';
import { applyQueued, inputOrder, jumpAccepted, nextInputTick } from './inputs';
import { mustIntegrate } from './integration';
import { keepJoints } from './joints';
import type { IslandImpl } from './island';
import { newPose, type Rec } from './members';
import { refreshMargins } from './pairs';
import { settleAllPumps } from './pumps';
import { anchor, envAt, frameUp, refreshSun } from './reference';
import { begin, end } from './report';
import { nextGridTick } from './schedule';
import { sasHoldDirection, seatFor } from './seats';
import { countWork, markWork, stampAges, tellAtTick, upkeep } from './step';
import { following } from './twins';

/** Inertial body rate above which a vessel keeps turning through a rails advance instead of being frozen, rad/s. */
export const ROTATION_WARP_LIMIT = 0.5 * DEG;

/** SAS pointing error below which the attitude tracks the hold direction across a rails advance, rad. */
export const SAS_TRACK_ERROR = 2 * DEG;

export function nextEvent(island: IslandImpl): IslandEvent | null {
  let best: IslandEvent | null = null;
  // A queued input is applied at its tick: the island cannot coast past it.
  const q = nextInputTick(island);
  if (q !== null) best = { ut: utOfTick(q), tick: q, kind: 'input', vesselId: '' };
  for (const rec of island.active) {
    const ev = rec.railsEvent;
    if (!ev) continue;
    if (ev.kind === 'terrain') {
      // Its events are not known yet (they wait for the ground of the body): the island cannot coast past the next tick without looking.
      const tick = island.tick + 1;
      if (!best || tick < best.tick) best = { ut: utOfTick(tick), tick, kind: 'wake', vesselId: rec.vessel.id };
      continue;
    }
    if (ev.kind !== 'atmosphere' && ev.kind !== 'impact') continue;
    if (!best || ev.ut < best.ut) best = { ut: ev.ut, tick: ceilTick(ev.ut), kind: ev.kind, vesselId: rec.vessel.id };
  }
  // A pump that ends by itself: its pilots are told when it does.
  for (const rec of island.recs) {
    const at = pumpEnds(rec.vessel);
    if (at === null) continue;
    const tick = Math.max(at, island.tick + 1);
    if (!best || tick < best.tick) best = { ut: utOfTick(tick), tick, kind: 'wake', vesselId: rec.vessel.id };
  }
  // A door, a lift or an arm on its way to a craft that sleeps: the island looks who is woken as often as when it steps.
  const stir = nextStir(island);
  if (stir !== null && (best === null || stir.tick < best.tick)) best = { ut: utOfTick(stir.tick), tick: stir.tick, kind: 'wake', vesselId: stir.vesselId };
  // (And who is in the way of one that a craft moves.)
  const look = nextLook(island);
  if (look !== null && (best === null || look.tick < best.tick)) best = { ut: utOfTick(look.tick), tick: look.tick, kind: 'wake', vesselId: look.vesselId };
  // An Armed member that leaves the tier for the air, the ground or the terrain gate.
  const armed = island.armedTier.nextHard();
  if (armed && (!best || armed.tick < best.tick)) best = armed;
  return best;
}

/**
 * The tick this island must not pass before it is merged with another; null = none. A REPLICA THAT HAS COME TO IT GOES ON:
 * it runs ahead of its server, so it always comes to the merge before the word of it, flies on as if alone, and takes the
 * other island's vessels in where the server says they came. So does its look ahead (`Island.onward`).
 */
export function mergeBound(island: IslandImpl): number | null {
  return island.mergeTick !== null && (island.mode === 'predict' || island.onward) && island.tick >= island.mergeTick ? null : island.mergeTick;
}

export function advanceTo(island: IslandImpl, tick: number): AdvanceReport {
  island.policy.throwIfBroken();
  begin(island);
  frameUp(island);
  settleAllPumps(island);
  // The inputs of this tick first: one of them may forbid the coast.
  applyQueued(island);
  // The island does not move without the ground it needs (`groundReady`).
  if (!groundReady(island)) {
    island.report.held = true;
    return end(island);
  }
  // The events that waited for the ground are found before the landing is chosen.
  resolveWaiting(island);
  let landing = tick;
  const merge = mergeBound(island);
  if (merge !== null) landing = Math.min(landing, merge);
  const next = nextEvent(island);
  if (next) landing = Math.min(landing, next.tick);
  if (island.canonicalCut) {
    // THE CANONICAL CUT (`Island.canonicalCut`): never past the next tick of the grid of the island's rate (`nextGridTick`:
    // a multiple of the control interval times the rate - the rate in force now, the inputs of this tick applied) - OR, A
    // CLOCK'S JUMP IN FORCE (`jumpTo`, the inputs of this tick applied), past the tick it names: in place of the grid's,
    // and nothing else (every bound below stays: the events, the merge tick, the queue, the Armed tier); and an
    // authoritative island does not land at a target short of it and of every event it knows - it stands where it
    // stands (a replica lands where its log says: `followSchedule`).
    const grid = nextCutTick(island);
    if (landing >= grid) landing = grid;
    else if (island.mode === 'authoritative' && landing === tick && (next === null || next.tick > tick) && (merge === null || merge > tick)) return end(island);
  }
  // Whoever walks is stepped at the ticks of the grid, whoever asks for the advance.
  if (!island.canonicalCut && island.persons.some((s) => s.person.mode !== 'station')) landing = Math.min(landing, nextCutTick(island));
  if (!(landing > island.tick) || mustIntegrate(island)) return end(island);
  terrainWork(island);
  if (!island.railsWarp) enterRailsWarp(island);
  const before = island.ut;
  // Every free member is on its conic before any of them moves (a hand-over on the way takes them all).
  for (const rec of island.active) if (rec.vessel.hold === null && rec.orbit === null) toRails(island, rec, before);
  // A conic that was just made about an away body within reach of its ground: its events are found now (the
  // island has the ground: the gate was passed on the same states), and they bound the advance.
  if (resolveWaiting(island)) {
    const due = nextEvent(island);
    if (due) landing = Math.min(landing, due.tick);
    if (!(landing > island.tick)) return end(island);
  }
  // The advance ends at the tick of the island's hand-over when it has Armed members (their bounds are of this
  // body), and when the hand-over is into the sphere of an away body with ground: what the conics meet about
  // it is not known before the island has that body's ground (their events wait: 'terrain').
  const crossing = anchor(island)?.railsEvent ?? null;
  if (crossing !== null && (crossing.kind === 'soiEnter' || crossing.kind === 'soiExit') && (island.armedTier.count > 0 || (crossing.nextBodyId !== null && island.frames.awayGround(crossing.nextBodyId)))) {
    landing = Math.min(landing, Math.max(island.tick + 1, ceilTick(crossing.ut)));
  }
  if (island.armedTier.count > 0) {
    // The Armed members are not moved: their schedule is run ahead on the conics. The advance ends at the first tick a member leaves the tier.
    landing = island.armedTier.lookAhead(landing);
    if (!(landing > island.tick)) {
      // A member is inside a margin at this very tick: the margins are taken now, and the island must integrate.
      refreshMargins(island);
      return end(island);
    }
    island.armedTier.wakeDue(landing - 1, utOfTick(landing));
  }
  const target = utOfTick(landing);
  const dtAdvance = (landing - island.tick) * PHYSICS_DT;
  const sampledAbout = new Map<Rec, string>();
  for (const rec of island.active.slice()) {
    if (rec.removed) continue;
    const v = rec.vessel;
    if (v.hold !== null) {
      rideBody(v, envAt(island, rec, target), 0);
      refreshSun(island, rec, target);
      sampledAbout.set(rec, island.bodyId);
      continue;
    }
    const seat = seatFor(island, rec);
    const holdBefore = rec.trackHold && seat ? sasHoldDirection(island, rec, seat, before) : null;
    // Attitude: frozen, tracking the SAS hold direction, or (still turning) carried on at its body rate.
    if (!rec.trackHold && v3.len(v.w) > 0) {
      v.q = quat.normalize(quat.mul(v.q, quat.fromRotVec(v3.scale(v.w, dtAdvance))));
    }
    advanceOnRails(island, rec, target);
    refreshSun(island, rec, target);
    sampledAbout.set(rec, island.bodyId);
    if (holdBefore && seat) {
      const holdAfter = sasHoldDirection(island, rec, seat, target);
      if (holdAfter) {
        const com = comStateOf(v);
        v.q = quat.normalize(quat.mul(quat.fromTo(holdBefore, holdAfter), v.q));
        setFromCom(v, com.r, com.v);
      }
    }
    newPose(rec);
  }
  if (island.pendingHandOver) {
    // The anchor's crossing was put off for a companion that left its conic at this landing (`advanceOnRails`:
    // "the island hands over at the tick, when every state is one instant's"). That tick is this landing: every
    // state is of it now. Kept for the next step it would be the memory of a call, which `encode` does not
    // write: an island decoded at the landing would never hand over.
    const ev = island.pendingHandOver;
    island.pendingHandOver = null;
    const saved = island.tick;
    island.tick = landing;
    handOverAtTick(island, { ut: target, kind: ev.kind, nextBodyId: ev.nextBodyId });
    island.tick = saved;
  }
  // A member that was sampled before the island handed over (the anchor crossed later in the loop) is sampled again in the frame of the landing.
  for (const rec of island.active) if (sampledAbout.get(rec) !== island.bodyId) refreshSun(island, rec, target);
  island.tick = landing;
  passedJump(island);
  stampAges(island);
  settleAllPumps(island);
  for (const rec of island.active) keepJoints(rec.vessel, landing);
  island.counters.railsAdvances++;
  // (The upkeep's pair rules - a nascent pair's clearance, the welds - are pair work too: `PairWorkCounters`.)
  markWork(island);
  upkeep(island);
  countWork(island);
  // (Whom the upkeep woke: a replica that lands here has it here.)
  if (island.toldAtTick.size > 0) {
    tellAtTick(island, null, following(island));
    island.toldAtTick.clear();
  }
  return end(island);
}

export function nextCutTick(island: IslandImpl): number {
  // (A `jump` due where the island stands is applied first by the advance that begins now, in the canonical order: the
  // last one it will accept is in force from here - a replica that queued its server's jump stands at the stamp with it.)
  let jump = island.jumpTo;
  const due = island.queue.filter((i) => i.kind === 'jump' && i.tick <= island.tick).sort(inputOrder);
  for (const i of due) if (i.kind === 'jump' && jumpAccepted(i.toTick, island.tick)) jump = i.toTick;
  return jump !== null && jump > island.tick ? jump : nextGridTick(island.tick, island.rate);
}

/** The jump in force is let go where the island stands at or past the tick it named (`Island.jumpTo`: never at or behind the island's tick). */
export function passedJump(island: IslandImpl): void {
  if (island.jumpTo !== null && island.tick >= island.jumpTo) island.jumpTo = null;
}

function enterRailsWarp(island: IslandImpl): void {
  island.railsWarp = true;
  for (const rec of island.active) {
    const v = rec.vessel;
    rec.trackHold = false;
    if (v.hold !== null) continue;
    const com = comStateOf(v);
    const seat = seatFor(island, rec);
    if (seat) {
      const dir = sasHoldDirection(island, rec, seat, island.ut);
      if (dir && v.sas.enabled && v3.angle(quat.rotate(v.q, { x: 0, y: 1, z: 0 }), dir) < SAS_TRACK_ERROR) rec.trackHold = true;
    }
    // Slow residual rates are stopped (frozen attitude); a vessel that is really turning keeps its rate.
    if (rec.trackHold || v3.len(v.w) < ROTATION_WARP_LIMIT) {
      v.w.x = v.w.y = v.w.z = 0;
      setFromCom(v, com.r, com.v);
    }
  }
}
