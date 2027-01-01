/** What the directory decided, carried out on the islands in order. */
import { v3 } from '@/core/math/vec3';
import { type AdvanceReport, type AppliedOp, createIsland, type IslandInput, POSE_CORRECTION_MAX_DISTANCE, POSE_CORRECTION_MAX_SPEED } from '@/sim/island';
import type { HostImpl } from '../host';
import { DIRECTORY_ACCOUNT, type Effect, TPS } from '../records';
import { absorb } from './absorb';
import type { HostedIsland } from './api';
import { bringHome } from './home';
import { dropQueued, dropUnhelmed } from './inputs';
import { flushRun, giveInput, markCopy, writeRow } from './journal';
import { tow } from './range';
import { carrySeats, putCarried, seatHeld, seatsOf } from './seats';
import { dropIsland, putIds, touch, writeCheckpoint } from './store';
import { endWait } from './terrain';
import { admitCopy, copyCommitted, giveBack, handingOver, handOverBody, moveIn, moveInWaiting, moveOut, putMovingIn } from './transfers';
import { letGoOfAll, lookAtPeople, takeAlong, tendPeople } from './walkers';
import { awayFate, changeHands, farFate, farObject, farSetOf, fateOf, forget, islandOfMember, orderOf, rehome } from './world';

/** Tell the directory what the far sets and the islands said, run its timers, and carry out what it decided. */
export function settle(host: HostImpl): void {
  // A VESSEL THAT WAITS TO MOVE INTO ITS ISLAND (`moveIn`) IS MOVED IN BY ANY LOOK OF THE HOST, THIS ONE INCLUDED:
  // whoever holds its clock while the craft is outside its island, and makes no
  // step meanwhile, gives the host its turn here, and finds the craft in its island when the body is in.
  if (host.movingIn.size > 0 && !host.restoring) moveInWaiting(host);
  // NOTHING PER STEP THAT IS NOT NEEDED PER STEP: this is called after every step of every island. Nothing was said, no timer is
  // due, the directory decided nothing: there is nothing to carry out.
  if (host.deferredCalls.length === 0 && host.u.effects.length === 0 && !host.peopleDue && !host.u.timersDue()) return;
  for (let guard = 0; guard < 1024; guard++) {
    const calls = host.deferredCalls.splice(0);
    for (const call of calls) call();
    host.u.run();
    const drained = drain(host);
    if (calls.length > 0 || drained || host.deferredCalls.length > 0) continue;
    // (Whoever settles in the middle of what is carried out leaves the people to the one who carries it out.)
    if (!host.peopleDue || host.draining || host.restoring) return;
    tendPeople(host);
  }
  throw new Error('universe host: the effects of the directory did not settle');
}

/** Carry out everything the directory has decided since the last call, in order. True when there was anything. */
export function drain(host: HostImpl): boolean {
  if (host.draining) return false;
  host.draining = true;
  let any = false;
  try {
    for (;;) {
      const effects = host.u.drainEffects();
      if (effects.length === 0) break;
      any = true;
      for (const e of effects) exec(host, e);
    }
  } finally {
    host.draining = false;
  }
  return any;
}

/** What the far sets said since the last call (events, fates, ships that need a run) reaches the directory and the listener, in order. */
export function farSaid(host: HostImpl): void {
  for (let guard = 0; guard < 64 && host.deferredCalls.length > 0; guard++) {
    const calls = host.deferredCalls.splice(0);
    for (const call of calls) call();
    drain(host);
  }
}

/**
 * What an input of a seat that was applied at once did (a staging command's splits and events), given by
 * whoever applied it through `journaled(islandId).applyInput`: the directory learns of the vessels born.
 */
export function tookReport(host: HostImpl, islandId: string, report: AdvanceReport): void {
  const h = host.islands.get(islandId);
  if (!h) return;
  absorb(host, h, report);
  settle(host);
}

/** One effect; under the host's own hold of the away body, when the vessel it names passes from one holder of it to another. */
export function exec(host: HostImpl, e: Effect): void {
  const bodyId = handOverBody(host, e);
  if (bodyId === null) carryOut(host, e);
  else handingOver(host, bodyId, () => carryOut(host, e));
}

/** The effects a host carries out; every other is only told. */
export function carryOut(host: HostImpl, e: Effect): void {
  switch (e.kind) {
    case 'islandOpen':
      return openIsland(host, e);
    case 'islandClosed':
      return closeIsland(host, e);
    case 'handover':
      return handOver(host, e);
    case 'admit': {
      const h = host.islands.get(e.islandId);
      if (h) admitCopy(host, h, e.vesselId, e.admittedFromHead);
      return;
    }
    case 'absorbed': {
      const h = host.islands.get(e.islandId);
      if (h && !h.island.member(e.vesselId)) moveIn(host, h, e.vesselId, e.tick);
      return;
    }
    case 'reduced':
      return flyReduced(host, e);
    case 'paced':
      if (e.clockId !== null) rehome(host, e.vesselId, e.clockId);
      return;
    case 'home':
      return bringHome(host, e);
    case 'islandInput':
      return giveDecided(host, e);
    case 'clearing':
      return setClearing(host, e);
    case 'relocate':
      return relocateMember(host, e);
    case 'towed':
      return tow(host, e);
    case 'owner':
      return changeHands(host, e.vesselId);
    case 'removed':
      return removeVessel(host, e);
    case 'seat':
      lookAtPeople(host);
      return seatHeld(host, e);
    case 'clock':
      // (Another speed: nobody walks at a high one.)
      if (host.islands.size > 0) lookAtPeople(host);
      host.tell('effect', e);
      return;
    case 'padWarm':
      // A PAD WHOSE GROUND IS TO BE MADE READY: asked of `HostOptions.warmPad` at every pass (`warmPads`).
      host.warming.set(`${e.siteId}/${e.padId}`, e);
      host.tell('effect', e);
      return;
    default:
      host.tell('effect', e);
  }
}

/** An island the directory opened: made where its first vessel is, with every vessel of it moved in. */
export function openIsland(host: HostImpl, e: Extract<Effect, { kind: 'islandOpen' }>): void {
  const rec = host.u.islands.get(e.islandId);
  const clock = host.u.clocks.get(e.clockId);
  // The body of the island is the body its first vessel is about where the host holds it.
  let bodyId = rec?.bodyId ?? host.u.system.rootId;
  for (const id of e.vesselIds) {
    const arriving = host.arriving.get(id);
    if (arriving) {
      bodyId = arriving.bodyId;
      break;
    }
    const at = farObject(host, id);
    if (at) {
      at.far.sync(at.object, e.tick);
      bodyId = at.object.bodyId;
      break;
    }
    const from = islandOfMember(host, id);
    if (from) {
      bodyId = from.island.bodyId;
      break;
    }
  }
  if (rec) host.u.islandBody(e.islandId, bodyId);
  const island = createIsland(host.islandDeps, { id: e.islandId, tick: e.tick, bodyId, rate: clock ? Math.min(clock.rate, host.u.rules.time.physicsWarpMax) : 1 });
  island.recordOps = host.recordOps;
  island.canonicalCut = host.cut;
  const h: HostedIsland = { id: e.islandId, island, clockId: e.clockId, journal: [], replan: new Set(), stepRun: 0, opSeq: 0, behind: false, upkeepTick: -1, terrainWait: false, terrainHold: false, terrainText: null, seq: 0, order: host.opened++, checkpointTick: e.tick, journalBytes: 0, stepped: 0, tail: null };
  host.islands.set(h.id, h);
  host.islandsVersion++;
  // THE ISLAND'S FIRST CHECKPOINT is the empty island: every vessel enters it by an `add` row, by value, so
  // its journal from row 0 on is the whole island (a restart needs nothing else of how it came to be).
  if (host.cadence !== null) {
    writeCheckpoint(host, h);
    putIds(host);
    touch(host, h);
  }
  for (const id of e.vesselIds) moveIn(host, h, id, e.tick);
  island.refreshMargins();
  writeRow(host, h, 'margins', island.tick, null);
  host.tell('islandOpened', h.id, h.clockId, e.reason);
}

/** An island the directory dissolved: what is still in it goes back, and what it held is let go. */
export function closeIsland(host: HostImpl, e: Extract<Effect, { kind: 'islandClosed' }>): void {
  const h = host.islands.get(e.islandId);
  if (!h) return;
  endWait(host, h, null);
  letGoOfAll(host, h);
  // What is still in it are copies whose release the dissolved island was not told of: they go back as they came.
  for (const m of h.island.members.slice()) giveBack(host, h, m.vessel.id);
  // (The island's queue goes with the island: what it still holds of its pilots' inputs is never applied.)
  if (host.queuedInputs.size > 0) dropQueued(host, h, null);
  flushRun(host, h);
  // Let go: the island gives back the body and the discs it held.
  h.island.dispose();
  host.islands.delete(h.id);
  host.islandsVersion++;
  host.neighbours.delete(h.id);
  dropIsland(host, h);
  host.tell('islandClosed', h.id);
}

/** A vessel that passes between an island and the directory. */
export function handOver(host: HostImpl, e: Extract<Effect, { kind: 'handover' }>): void {
  if (e.to.kind === 'island') {
    const h = host.islands.get(e.to.islandId);
    // (At `islandOpen` the island does not exist yet: its vessels move in there.)
    if (h && !h.island.member(e.vesselId)) moveIn(host, h, e.vesselId, e.tick);
    else if (h) copyCommitted(host, h, e.vesselId);
    return;
  }
  const from = e.from.kind === 'island' ? host.islands.get(e.from.islandId) : null;
  if (from && from.island.member(e.vesselId)) {
    carrySeats(host, from.island, e.vesselId);
    moveOut(host, from, e.vesselId);
  }
}

/**
 * A vessel that the far set flies in its Reduced tier. From an island, the hand-over has put it there; a passive vessel whose fate
 * began is brought to the tick, and flown from its own event.
 */
export function flyReduced(host: HostImpl, e: Extract<Effect, { kind: 'reduced' }>): void {
  const at = farObject(host, e.vesselId);
  if (at) {
    rehome(host, e.vesselId, e.clockId);
    const now = farObject(host, e.vesselId);
    if (now) now.far.sync(now.object, e.tick);
  }
}

/** An input the directory decided for an island. */
export function giveDecided(host: HostImpl, e: Extract<Effect, { kind: 'islandInput' }>): void {
  const h = host.islands.get(e.islandId);
  if (!h) return;
  const input = e.input;
  if (input.kind === 'remove') return memberLeaves(host, h, input);
  if (input.kind === 'reservation' && !h.island.member(input.vesselId)) return;
  // (An input for a vessel that is still on its way into this island, `moveIn`: given when the vessel is in.)
  if (host.movingIn.size > 0) {
    const named = (input as { vesselId?: string }).vesselId;
    const waiting = named !== undefined ? host.movingIn.get(named) : undefined;
    if (waiting && waiting.islandId === h.id && !h.island.member(named!)) {
      waiting.inputs.push(input);
      putMovingIn(host, named!);
      return;
    }
  }
  // (So does one who leaves a vessel that is on its way: they sit in none here yet.)
  if (input.kind === 'exit' && host.movingIn.size > 0 && h.island.seatOf(input.account) === null) {
    for (const [vesselId, w] of host.movingIn) {
      if (w.islandId !== h.id) continue;
      w.inputs.push(input);
      putMovingIn(host, vesselId);
    }
    return;
  }
  const receipt = giveInput(host, h, input);
  if (receipt.report) absorb(host, h, receipt.report);
  // (A helm that changes hands: what its pilot was told is queued for later is never applied, `dropUnhelmed`.)
  if ((input.kind === 'exit' || input.kind === 'helm' || input.kind === 'station') && host.queuedInputs.size > 0) dropUnhelmed(host, h, input);
}

/**
 * A member leaves its island by the directory's word (a `remove` input): to the island its row names, to the far set of the clock
 * that paces it, or nowhere, when it was a copy or its row is gone.
 */
export function memberLeaves(host: HostImpl, h: HostedIsland, input: Extract<IslandInput, { kind: 'remove' }>): void {
  // (Reading the member brings an Armed one to the tick: the vessel that leaves is the vessel of this tick.)
  const m = h.island.member(input.vesselId);
  if (!m) {
    // (It never came: a vessel that waited to move into this island, `moveIn`, waits for it no longer.)
    if (host.movingIn.get(input.vesselId)?.islandId === h.id) {
      host.movingIn.delete(input.vesselId);
      putMovingIn(host, input.vesselId);
    }
    return;
  }
  const left = { vessel: m.vessel, bornTick: m.bornTick, revision: m.revision, orbit: m.orbit, railsEvent: m.railsEvent, pilot: m.pilot, attended: m.attended, seats: seatsOf(host, h.island, input.vesselId) };
  const receipt = giveInput(host, h, input);
  if (receipt.report) absorb(host, h, receipt.report);
  takeAlong(host, h, left.vessel);
  h.replan.delete(input.vesselId);
  markCopy(host, h.id, input.vesselId, false);
  // The row is still there: the vessel only left THIS island (a copy denied or released, a vessel that
  // moves to another clock). The vessel itself goes back to the far set of the clock that paces it; a
  // copy made for this island is dropped. A row that is gone is a vessel that is gone.
  const row = host.u.vessels.get(input.vesselId);
  // The row is gone: the directory removed the vessel by a rule of its own (an expired fragment, `lost`, a
  // roll-back, a recovery). What left is kept for the `removed` effect that follows: the fate carries it.
  if (!row && !host.clones.has(left.vessel)) host.departed.set(input.vesselId, { vessel: left.vessel, bodyId: h.island.bodyId, ut: h.island.ut });
  const next = row && row.islandId !== null && row.islandId !== h.id ? host.u.islands.get(row.islandId) : null;
  // THE VESSEL ITSELF IS IN THE ISLAND ITS ROW NAMES ALREADY: a copy that an island of another clock committed
  // is the vessel from there (`copyCommitted`), and what left here is the object an island of the clock that
  // paced it held as a copy (`claims.dropCopies`). It is nobody's: it goes nowhere.
  const elsewhere = next !== null && next !== undefined && !!host.islands.get(next.id)?.island.member(input.vesselId);
  if (elsewhere) {
    // (Nothing more: neither on its way nor back to a far set.)
  } else if (row && next && next.lastReportTick === h.island.tick && !host.clones.has(left.vessel) && (row.status === 'attended' || row.status === 'unattended')) {
    // ON ITS WAY TO ANOTHER ISLAND AT THIS VERY TICK (a fork, a jump onto a clock of this tick): by value, exactly
    // as it is. No far set touches it between: a member under thrust stays integrated, its engines, its
    // attitude and its timers go on to the tick, and the pilots aboard keep their seats and what they latched.
    // (The tick the other island STANDS at, as it last said: after a fork that jumps in the same request the
    // directory holds the new island at the tick of the jump already, and it opens at this one. Its pilot
    // lands seated: `landJump`.)
    host.arriving.set(input.vesselId, {
      vessel: left.vessel,
      bodyId: h.island.bodyId,
      tick: h.island.tick,
      member: { bornTick: left.bornTick, revision: left.revision, conic: left.orbit ? { orbit: left.orbit, event: left.railsEvent } : undefined, ...(left.pilot !== null ? { pilot: left.pilot } : {}), ...(left.attended ? { attended: true } : {}) },
      seats: left.seats,
    });
  } else if (row && !host.clones.has(left.vessel) && !farObject(host, input.vesselId)) {
    const clockId = row.clockId ?? (row.status === 'passive' ? host.u.live.id : h.clockId);
    farSetOf(host, clockId).add(left.vessel, h.island.bodyId, h.island.tick, { bornTick: left.bornTick, revision: left.revision, orbit: left.orbit, railsEvent: left.railsEvent, order: orderOf(host, input.vesselId) });
    host.home.set(input.vesselId, clockId);
    // On its way to an island that stands at ANOTHER tick (a jump onto a clock): its pilots stay aboard.
    if (left.seats.length > 0 && (row.status === 'attended' || row.status === 'cruising')) {
      host.carried.set(input.vesselId, { pilot: left.pilot, attended: left.attended, seats: left.seats });
      putCarried(host, input.vesselId);
    }
  }
  h.island.refreshMargins();
  writeRow(host, h, 'margins', h.island.tick, null);
}

/** Two vessels parked inside each other whose contact goes off, or on again (U5). */
export function setClearing(host: HostImpl, e: Extract<Effect, { kind: 'clearing' }>): void {
  const h = host.islands.get(e.islandId);
  if (!h || !h.island.member(e.a) || !h.island.member(e.b)) return;
  const input: IslandInput = { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: host.u.nextInputSeq(h.id) ?? 0, kind: 'clearing', a: e.a, b: e.b, on: e.on, sinceTick: e.tick };
  const receipt = giveInput(host, h, input);
  if (receipt.report) absorb(host, h, receipt.report);
  host.tell('effect', e);
}

/**
 * U5 AT THE TIMEOUT: the later arrival is moved to clearance. The island's own `pose` operation carries it: stamped at the island's
 * tick, journaled as applied (a replay makes the same move) and reported with the island's operations. A pose correction is bounded
 * (`POSE_CORRECTION_MAX_DISTANCE`, `_SPEED`): a longer move is made in equal parts, all at this tick.
 */
export function relocateMember(host: HostImpl, e: Extract<Effect, { kind: 'relocate' }>): void {
  const h = host.islands.get(e.islandId);
  const m = h?.island.member(e.vesselId);
  if (!h || !m) return;
  const parts = Math.max(1, Math.ceil(v3.len(e.dr) / POSE_CORRECTION_MAX_DISTANCE), Math.ceil(v3.len(e.dv) / POSE_CORRECTION_MAX_SPEED));
  const r0 = v3.clone(m.vessel.r);
  const v0 = v3.clone(m.vessel.v);
  // (An operation applied between two advances is in no report of the island: its caller reports it, with the stamp it was applied at.)
  const applied: AppliedOp[] = [];
  for (let k = 1; k <= parts; k++) {
    const now = h.island.member(e.vesselId)!;
    const pose = host.canonicalPose({ op: 'pose', slot: now.slot, r: v3.addScaled(r0, e.dr, k / parts), v: v3.addScaled(v0, e.dv, k / parts), q: { ...now.vessel.q }, w: v3.clone(now.vessel.w) });
    writeRow(host, h, 'pose', h.island.tick, { vesselId: e.vesselId, r: pose.r, v: pose.v, q: pose.q, w: pose.w });
    applied.push({ tick: h.island.tick, vesselId: e.vesselId, body: pose, checksum: h.island.applyOp(pose) });
  }
  host.tell('ops', h.id, applied);
  h.replan.add(e.vesselId);
  host.tell('effect', e);
}

/** A vessel the directory removed, wherever the host holds it: its fate is told, and nothing of it is kept. */
export function removeVessel(host: HostImpl, e: Extract<Effect, { kind: 'removed' }>): void {
  let fate = host.fates.get(e.vesselId) ?? null;
  const h = islandOfMember(host, e.vesselId);
  if (h) {
    const m = h.island.member(e.vesselId)!;
    const s = h.island.stateOf(e.vesselId)!;
    fate ??= fateOf(host, m.vessel, h.island.bodyId, s.r, e.reason, h.island.ut);
    writeRow(host, h, 'remove', h.island.tick, { vesselId: e.vesselId, reason: 'removed' });
    if (host.queuedInputs.size > 0) dropQueued(host, h, e.vesselId);
    h.island.remove(e.vesselId, 'removed');
    takeAlong(host, h, m.vessel);
  }
  const left = host.departed.get(e.vesselId);
  if (left) {
    host.departed.delete(e.vesselId);
    fate ??= { ...fateOf(host, left.vessel, left.bodyId, left.vessel.r, e.reason, left.ut), from: 'island' };
  }
  const away = host.documents.awayAs(e.vesselId);
  const at = away ? null : farObject(host, e.vesselId);
  if (away) {
    fate ??= awayFate(host, e.vesselId, away, e.reason, e.tick);
    host.farTouched.add(e.vesselId);
    host.unwrittenFars.add(host.home.get(e.vesselId)!);
  } else if (at) {
    fate ??= farFate(host, at, e.reason, e.tick);
    // (Gone, and what the set held of an away body for it is let go now: a set whose clock stands is not compacted.)
    at.far.discard(at.object);
  }
  forget(host, e.vesselId, fate ?? { vesselId: e.vesselId, name: e.vesselId, vessel: null, crafts: [], bodyId: host.u.system.rootId, ut: (e.tick ?? host.u.liveTick()) / TPS, reason: e.reason, latitude: 0, longitude: 0, from: 'outside' });
  host.tell('effect', e);
}
