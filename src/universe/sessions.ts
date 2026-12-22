/**
 * Sessions, the seat and what happens when a pilot goes away (docs/ARCHITECTURE.md U8b, U16).
 *
 * U8b, where a pilot resumes (leaving hold, attaching to a parked ship, returning after a disconnect), in
 * this order: (i) on the clock of the island that holds or has reserved the vessel; (ii) on the clock the
 * pilot asked for, if its tick is at or after the head and the vessel is already solid to it, as a guest;
 * (iii) on the live clock, if `head <= liveTick` and the interval has no horizon and no screened encounter;
 * (iv) at the head on a new private clock.
 *
 * U16, the one table. A socket is lost; the timers run on directory up-time and enter the island as
 * stamped inputs:
 *
 *   solo island                        latched `soloLatchTime`, then rotation zero and throttle closed;
 *                                      a private clock above 1x goes to hold at max(last stamped tick,
 *                                      committed head)
 *   island with another owner's vessel rotation zero after `sharedRotationLatch`, throttle closed after
 *   or a crewed helm                   `sharedThrottleLatch`; the member counts as asking 1x for itself, and
 *                                      is forked when the others run on (U11)
 *
 * After the reconnect grace, or on an explicit leave, the throttle is closed at that tick; then a coasting
 * vessel becomes passive at its head and any other is flown to rest by an unattended run with no invented
 * input, paced by its pacing clock. A vessel is never taken from an island during contact.
 */
import type { IslandInput, IslandTimer } from '@/sim/island';
import { chainHorizon } from '@/sim/orbit/conjunction';
import { fallBehind, holdsAgain, secondsText } from './behind';
import { commit, dropCopies, islandParty, releaseCopy } from './claims';
import { reanchor, scheduleTick } from './clock';
import { dropClockIfEmpty, forkVessel, mayLeave, newPrivateClock, planClock, rebind, settle, touchClock } from './clockPlan';
import type { UniverseCore } from './core';
import { renew, sweep, sweepDue } from './expiry';
import { padGivenUp, padSocketBack, padSocketLost, sessionGone } from './pads';
import { repaceFrom } from './fates';
import { appeared, islandInput, islandPilots, openIsland, reclockIsland, stamp, toPassive } from './islands';
import { TPS, type ClockRec, type IslandRec, type MemberRec, type PilotRec, type VesselRec } from './records';
import { screenVessel } from './screening';
import { ruleOff } from './ruleSwitch';
import { isSolidFor, partyOf } from './solid';
import { timerKind } from './timers';

export type SeatAnswer = { ok: true; vesselId: string; clockId: string } | { ok: false; reason: string };

/** A session of an account opens. A second session of the account takes the first one over: the account's seat stays with the account. */
export function connect(u: UniverseCore, accountId: string, callsign: string, sessionId: string): PilotRec {
  // THE SWEEP FIRST, when one is due (15.5: "before it answers anything"; review 1, finding 19): what is past its
  // date is gone before the session is told of anything, and the owner's own craft are renewed by a session that
  // counts from what the sweep left (a craft that lapsed while nobody swept has lapsed).
  if (!ruleOff('expiry.connectSweep') && sweepDue(u)) sweep(u);
  const account = u.account(accountId, callsign);
  account.callsign = callsign;
  account.sessions++;
  renew(u, accountId);
  let pilot = u.pilot(accountId);
  if (pilot) {
    // A second session takes the first over: it does not inherit a waiting launch request (5.9).
    if (pilot.sessionId !== sessionId) sessionGone(u, accountId);
    pilot.sessionId = sessionId;
    if (!pilot.connected) socketBack(u, accountId);
    pilot.lastInputUpMs = u.up;
    return pilot;
  }
  pilot = { accountId, sessionId, connected: true, lostUpMs: null, vesselId: null, clockId: null, holding: false, lastInputUpMs: u.up, lastStampedTick: 0, flown: false, target: null, removedTold: 0 };
  u.pilots.set(accountId, pilot);
  return pilot;
}

function islandOf(u: UniverseCore, rec: VesselRec | null): IslandRec | null {
  return rec && rec.islandId !== null ? u.islandRec(rec.islandId) ?? null : null;
}

/** The pilot's island holds nothing of another owner and nobody else is aboard the pilot's vessel. */
function isSolo(u: UniverseCore, pilot: PilotRec, rec: VesselRec, island: IslandRec | null): boolean {
  if (u.pilotsAboard(rec.id).some((p) => p.accountId !== pilot.accountId)) return false;
  if (!island) return true;
  for (const id of [...island.vessels, ...island.copies.keys()]) {
    const other = u.vessels.get(id);
    if (other && u.ownersOf(other).some((o) => o !== pilot.accountId)) return false;
  }
  return true;
}

/** The end of the reconnect grace of a lost socket; and the latches of U16, which become island inputs of the session's pilot (the session as it is when the latch ends: a timer names it by its account). */
const GRACE_END = timerKind('graceEnd', (u, accountId: string) => void endSeat(u, accountId, false));
const LOST_TIMER = timerKind('lostTimer', (u, accountId: string, timer: string) => {
  const pilot = u.pilot(accountId);
  if (pilot) timerInput(u, pilot, timer as IslandTimer);
});

function timerInput(u: UniverseCore, pilot: PilotRec, timer: IslandTimer): void {
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const island = islandOf(u, rec);
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (!rec || !island) return;
  // Up-time becomes "at tick k": the tick of the island's clock at this instant (never before the island).
  const tick = Math.max(island.tick, clock ? u.tickOf(clock) : island.tick);
  islandInput(u, island, { ...stamp(island, tick), accountId: pilot.accountId, kind: 'timer', timer, vesselId: rec.id });
}

/**
 * AN ACCEPTANCE IS A SEATED, CONNECTED OWNER'S (5.2: "idleness, absence and disconnection count as acceptance only
 * up to the carry limit"; the lead's decision on the second review's finding N1, which REVERSES D77). The
 * account is struck from the acceptances of a clock when its seat on it ends (explicitly, or by the grace after
 * a lost socket), when its socket is declared lost, and when it stops following the author of the request it
 * had accepted only by following (`timeRules`: `MemberRec.byFollow`). The set says itself that it changed, and
 * the clock is looked at before the call returns (`clockPlan.settleCarry`): it is planned again and stops at the
 * limit of the craft whose owner no longer agrees. True when an acceptance was struck. (Before, an acceptance
 * stood until another request was in force: an owner who agreed to one warp and left was carried without bound;
 * the reviewer's run: 468.7 days ahead against a limit of 30.)
 */
export function strikeAcceptance(u: UniverseCore, clock: ClockRec, accountId: string): boolean {
  if (ruleOff('carry.seatEnds') || !clock.acceptedBy.has(accountId)) return false;
  clock.acceptedBy.delete(accountId);
  const member = clock.members.get(accountId);
  if (member) {
    member.accepted = false;
    delete member.byFollow;
    u.touchMembers(clock);
  }
  return true;
}

/**
 * FLIGHTS IN PROGRESS AFTER A RESTART ARE HELD FOR THEIR PILOTS (ARCHITECTURE 15.4; requests universe-directory-14
 * and -12 item 3, the lead's decision of 2026-12-02: "no burn flown without its pilot"). An island that is not
 * quiescent (thrust, air or contact acts on a member) and has a pilot aboard STARTS HELD (`heldFor: 'pilots'`)
 * until every pilot attached before the outage has resumed (`socketBack`) or its reconnect grace has ended
 * (`endSeat`), whichever comes first: `releasePilotHold`. It then steps at 1x from the recovered tick. While its
 * clock stands (the resume window holds the live clock and the cohorts) it stands with it; where its clock runs
 * (a private or shared clock at once, the live clock from the window's end: `pilotHoldsBehind`) it leaves onto
 * its own clock, held, and is BEHIND (U18), and its pilots rejoin by the one key when it is quiescent.
 * A quiescent island is not held: it is a function of the tick. Called by `Universe.restarted` before the
 * sockets are declared lost.
 */
export function holdForPilots(u: UniverseCore): void {
  if (ruleOff('restart.pilotHold')) return;
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (island.dissolved || islandPilots(u, island).length === 0) continue;
    let quiescent = true;
    for (const id of island.vessels) {
      const rec = u.vessels.get(id);
      if (rec && (rec.integrated || rec.inContact || rec.softCapture)) quiescent = false;
    }
    if (!quiescent) island.heldFor.add('pilots');
  }
  pilotHoldsBehind(u, false);
}

/**
 * An island held for its pilots whose clock RUNS is behind it, held (U18: rate 0), on a clock of its own. `all`:
 * the resume window has ended and the live clock and the cohorts run too (`Universe.resumed`).
 */
export function pilotHoldsBehind(u: UniverseCore, all: boolean): void {
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (island.dissolved || !island.heldFor.has('pilots')) continue;
    const clock = u.clockOf(island.clockId);
    if (!clock || (clock.behind && clock.behindRate === 0)) continue;
    if (all || (clock.kind !== 'live' && clock.kind !== 'cohort')) fallBehind(u, island.id, 0, 'pilots');
  }
}

/** Whether an island on the live clock or a cohort is held for a pilot who has not come back after a restart. */
export function awaitsPilots(u: UniverseCore): boolean {
  for (const island of u.islands.values()) {
    if (island.dissolved || !island.heldFor.has('pilots')) continue;
    const kind = u.clocks.get(island.clockId)?.kind;
    if (kind === 'live' || kind === 'cohort') return true;
  }
  return false;
}

/**
 * The hold of an island for its pilots ends when nobody aboard is still awaited (every pilot of before the outage
 * is back, or its seat ended with its grace, or it is aboard no longer): the island steps at 1x from the tick it
 * was recovered at, on the clock it is on (its own, behind, when its clock ran on meanwhile).
 */
export function releasePilotHold(u: UniverseCore, island: IslandRec | null): void {
  if (!island || !island.heldFor.has('pilots')) return;
  for (const p of u.pilots.values()) if (!p.connected && p.vesselId !== null && island.vessels.has(p.vesselId)) return;
  island.heldFor.delete('pilots');
  const clock = u.clockOf(island.clockId);
  if (clock && clock.behind && clock.behindRate === 0 && island.heldFor.size === 0) holdsAgain(u, island.id);
}

/**
 * U16: the socket of a pilot is declared lost (it closed, or no frame came for `lossTimeout`). `restart`: by a
 * restart of the universe (`Universe.restarted`): THE LATCH AND THE DEAD-MAN TIMERS OF A PILOT WHOSE ISLAND IS
 * HELD FOR IT ARE NOT STARTED AT THE RESTART'S UP-TIME (15.4: "U16's timers start at the pilot's resume or at the
 * end of the grace"): at its resume the socket is back and there is nothing to latch; at the grace's end the seat
 * ends and the throttle is closed there (`endSeat`). A pilot who resumes inside the grace finds its levers where
 * it left them, and the island has not moved.
 */
export function socketLost(u: UniverseCore, accountId: string, restart = false): void {
  const pilot = u.pilot(accountId);
  if (!pilot || !pilot.connected) return;
  const d = u.rules.disconnect;
  pilot.connected = false;
  pilot.lostUpMs = u.up;
  // A pilot whose socket is lost agrees to nothing (`strikeAcceptance`); the acceptance stands again when the
  // socket is back on the same seat (`socketBack`).
  const seated = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  pilot.lostAccepted = seated && strikeAcceptance(u, seated, accountId) ? seated.id : null;
  // (What was removed while the account was away has been stated to this session up to here; what goes from now on has not.)
  pilot.removedTold = u.accounts.get(accountId)?.removedShips.length ?? 0;
  pilot.movedTold = u.accounts.get(accountId)?.movedShips?.length ?? 0;
  if (!ruleOff('U16.grace')) u.arm(`grace:${accountId}`, u.up + d.reconnectGrace * 1000, GRACE_END, accountId);
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  padSocketLost(u, accountId);
  if (!rec || !clock || pilot.holding) return;
  const island = islandOf(u, rec);
  // (An island held for its pilots after a restart: its timers of U16 do not start here. Nor those of an island
  // that is held for a host that is gone, 15.4: it does not move, and the latch of a flight that stands would be
  // stamped at the tick it is restored at, into a burn its pilot may be back at by then. The grace runs.)
  const held = island !== null && ((restart && island.heldFor.has('pilots')) || island.heldFor.has('host')) && !ruleOff('restart.latch');
  // (THE ISLAND IS NOT TOLD OF A SOCKET LOST, nor of one back, `socketBack` - request universe-directory-50, universe F23: since
  // the island's codec 9, 857877c1, the two `timer` inputs change no state of it - the seat's tick of an outage left the island,
  // nothing read it - and each cost a journal row, an `input` operation to every session of the island and a step at its tick
  // (the kind steps 'always'), a landing off the canonical cut's grid in the flight of every other pilot aboard. What the outage
  // does to the island comes as its own inputs, when it is due: the latch's end, the dead-man timers, the grace's end - sent
  // as before. Switch `U16.socketQuiet`.)
  if (ruleOff('U16.socketQuiet')) timerInput(u, pilot, 'socketLost');
  if (isSolo(u, pilot, rec, island)) {
    if (!ruleOff('U16.latch') && !held) u.arm(`latch:${accountId}`, u.up + d.soloLatchTime * 1000, LOST_TIMER, accountId, 'latchEnd');
    if (clock.kind === 'private' && clock.rate > 1 && !ruleOff('U16.hold')) {
      // Hold at max(last stamped tick, committed head): nothing runs on for years.
      const at = Math.min(scheduleTick(clock, u.up), Math.max(pilot.lastStampedTick, u.tickOf(clock)));
      clock.requestedRate = 0;
      const member = clock.members.get(accountId);
      if (member) member.requestedRate = 0;
      clock.stopAtTick = null;
      planClock(u, clock, at);
    }
    return;
  }
  if (!ruleOff('U16.deadMan') && !held) {
    u.arm(`deadRot:${accountId}`, u.up + d.sharedRotationLatch * 1000, LOST_TIMER, accountId, 'deadManRotation');
    u.arm(`deadThr:${accountId}`, u.up + d.sharedThrottleLatch * 1000, LOST_TIMER, accountId, 'deadManThrottle');
  }
  if (ruleOff('U16.oneX')) return;
  // The member counts as asking 1x for itself; when the others run on, it is forked (U11).
  const member = clock.members.get(accountId);
  if (member) member.requestedRate = Math.min(member.requestedRate, 1);
  u.touchMembers(clock, accountId);
  if (clock.kind !== 'live' && clock.kind !== 'cohort') forkLostMembers(u, clock);
}

/**
 * THE TIMERS OF U16 OF A PILOT WHOSE SOCKET IS LOST, FROM NOW: the latch of a solo flight, the dead-man timers of a
 * shared one. `socketLost` arms them when the socket is lost, and not for an island that is held for a host that
 * is gone (15.4): for that island they begin HERE, where it is released (`hostGone.release`). A flight that stood
 * has run no second of the latch's time; one that flies again with its pilot still away flies on her last levers
 * for the latch's time and no longer.
 */
export function armLostTimers(u: UniverseCore, accountId: string): void {
  const pilot = u.pilots.get(accountId);
  if (!pilot || pilot.connected || pilot.holding) return;
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  if (!rec) return;
  const d = u.rules.disconnect;
  if (isSolo(u, pilot, rec, islandOf(u, rec))) {
    if (!ruleOff('U16.latch')) u.arm(`latch:${accountId}`, u.up + d.soloLatchTime * 1000, LOST_TIMER, accountId, 'latchEnd');
    return;
  }
  if (ruleOff('U16.deadMan')) return;
  u.arm(`deadRot:${accountId}`, u.up + d.sharedRotationLatch * 1000, LOST_TIMER, accountId, 'deadManRotation');
  u.arm(`deadThr:${accountId}`, u.up + d.sharedThrottleLatch * 1000, LOST_TIMER, accountId, 'deadManThrottle');
}

/**
 * U16: a disconnected member whose vessel carries nobody else does not hold a clock that runs above 1x:
 * it is forked onto a private clock at 1x, unless U11 forbids the departure.
 */
export function forkLostMembers(u: UniverseCore, clock: ClockRec): void {
  let wanted = 0;
  for (const m of clock.members.values()) if (u.pilot(m.accountId)?.connected && (m.bound || clock.hostAccountId === m.accountId)) wanted = Math.max(wanted, m.requestedRate);
  if (wanted <= 1) {
    if (clock.kind === 'shared') planClock(u, clock);
    return;
  }
  const tick = u.tickOf(clock);
  // (By account id: the clocks the forks make take their numbers in the same order whatever order the members joined in.)
  for (const m of [...clock.members.values()].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))) {
    const pilot = u.pilot(m.accountId);
    if (!pilot || pilot.connected) continue;
    if (u.pilotsAboard(m.vesselId).some((p) => p.connected)) continue;
    const rec = u.vessels.get(m.vesselId);
    if (!rec || rec.clockId !== clock.id) continue;
    const forked = forkVessel(u, rec, tick, 1, m.accountId);
    if (forked.ok) planClock(u, forked.clock, tick);
  }
  planClock(u, clock);
}

/** The socket is back inside the grace: the open timers close and the latched controls stand. */
export function socketBack(u: UniverseCore, accountId: string): void {
  const pilot = u.pilot(accountId);
  if (!pilot || pilot.connected) return;
  pilot.connected = true;
  pilot.lostUpMs = null;
  pilot.lastInputUpMs = u.up;
  for (const key of ['grace', 'latch', 'deadRot', 'deadThr']) u.disarm(`${key}:${accountId}`);
  padSocketBack(u, accountId);
  // (Not told to the island: `socketLost` above.)
  if (ruleOff('U16.socketQuiet')) timerInput(u, pilot, 'socketBack');
  // (15.4: the island that was held for this pilot after a restart steps again when nobody else is awaited.)
  releasePilotHold(u, islandOf(u, pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null));
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  // The acceptance that the loss struck stands again: the owner is seated and connected on the same clock.
  const member = clock ? clock.members.get(accountId) : undefined;
  if (clock && member && pilot.lostAccepted === clock.id) {
    clock.acceptedBy.add(accountId);
    member.accepted = true;
    u.touchMembers(clock);
  }
  pilot.lostAccepted = null;
  if (clock && clock.kind === 'private' && clock.hostAccountId === accountId && clock.rate === 0 && !pilot.holding) {
    // The hold of the loss ends: the pilot is back at 1x where the clock stood.
    clock.requestedRate = 1;
    const member = clock.members.get(accountId);
    if (member) member.requestedRate = 1;
    planClock(u, clock);
  }
}

/**
 * The seat ends: the reconnect grace ran out (`explicit` false: the session is dropped with it) or the
 * pilot left (`explicit` true). The throttle is closed at that tick; a coasting vessel becomes passive at
 * its head, any other is flown to rest by an unattended run paced by its pacing clock.
 */
export function endSeat(u: UniverseCore, accountId: string, explicit: boolean): { ok: boolean; reason?: string } {
  const seated = u.pilot(accountId);
  const island = islandOf(u, seated && seated.vesselId !== null ? u.vessel(seated.vesselId) : null);
  const answer = leaveSeat(u, accountId, explicit);
  // (15.4: an island that was held for this pilot after a restart is held for it no longer.)
  if (answer.ok) releasePilotHold(u, island);
  // The SESSION ended with it (lost past its grace): the account's last session is this instant, and the
  // retention of every craft it owns counts from here (15.5; review 1, finding 2), the one it flew included.
  if (answer.ok && !u.pilots.has(accountId) && !ruleOff('expiry.inSession')) renew(u, accountId);
  return answer;
}

function leaveSeat(u: UniverseCore, accountId: string, explicit: boolean): { ok: boolean; reason?: string } {
  const pilot = u.pilot(accountId);
  if (!pilot) return { ok: false, reason: 'No session' };
  for (const key of ['grace', 'latch', 'deadRot', 'deadThr']) u.disarm(`${key}:${accountId}`);
  // A vehicle on its pad does not stay there without its pilot (9.4; session.ts: "the session gives the pad up
  // earlier with detach()"): rolled back to the hangar, no debris, the pad freed. The removal takes the seat.
  const onPad = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  if (onPad && onPad.pad !== null && u.pilotsAboard(onPad.id, true).length === 1 && !ruleOff('pad.leave')) padGivenUp(u, onPad, explicit ? 'You left the craft on its pad: it was rolled back to the hangar' : 'The session ended on the pad: the craft was rolled back to the hangar');
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  const release = (): void => {
    pilot.vesselId = null;
    pilot.clockId = null;
    pilot.holding = false;
    pilot.flown = false;
    delete pilot.seatCraft;
    u.effect({ kind: 'seat', accountId, vesselId: null, clockId: null });
    if (!explicit) {
      // The session is lost past its grace: its waiting launch request goes with it (5.9).
      sessionGone(u, accountId);
      u.pilots.delete(accountId);
      // The session that was told what had been removed while its owner was away has ended: the next one is told what
      // goes from here, AND WHAT WENT WHILE THIS SESSION'S SOCKET WAS LOST (it was never stated to anybody: after a
      // restart that is everything the graces of the restart took).
      const account = u.accountRec(accountId);
      if (account) account.removedShips = account.removedShips.slice(pilot.removedTold);
      if (account?.movedShips) account.movedShips = account.movedShips.slice(pilot.movedTold ?? account.movedShips.length);
    }
  };
  // THE SEAT ENDS, AND THE ACCEPTANCE WITH IT (`strikeAcceptance`; whatever branch below ends it).
  if (clock) strikeAcceptance(u, clock, accountId);
  if (!rec || !clock) {
    if (clock) {
      clock.members.delete(accountId);
      dropClockIfEmpty(u, clock);
    }
    release();
    return { ok: true };
  }
  if (pilot.holding) {
    // At hold the vessel is passive already.
    clock.members.delete(accountId);
    dropClockIfEmpty(u, clock);
    release();
    return { ok: true };
  }
  const island = islandOf(u, rec);
  const tick = Math.max(island ? island.tick : rec.headTick, u.tickOf(clock));
  if (island) {
    // The throttle is closed at the leave tick, then the seat is empty.
    if (!ruleOff('U16.throttle')) islandInput(u, island, { ...stamp(island, tick), accountId, kind: 'timer', timer: explicit ? 'deadManThrottle' : 'graceEnd', vesselId: rec.id });
    islandInput(u, island, { ...stamp(island, tick), accountId, kind: 'seat', vesselId: rec.id, aboard: false });
  }
  clock.members.delete(accountId);
  const others = u.pilotsAboard(rec.id).filter((p) => p.accountId !== accountId);
  release();
  if (others.length > 0) {
    rebind(u, clock);
    planClock(u, clock);
    return { ok: true };
  }
  if (rec.status === 'cruising') {
    // On rails above the physics warp: passive at the clock's tick.
    settle(u, rec, tick);
    clock.vessels.delete(rec.id);
    rec.clockId = null;
    rec.status = 'passive';
    u.passiveCount++;
    u.indexPassive(rec);
    u.writeRow(rec);
    appeared(u, rec, null);
  } else {
    rec.status = 'unattended';
    if (island && !rec.integrated && !rec.inContact && !rec.softCapture) {
      // A coasting vessel is where its coast puts it at the leave tick (the island's lag is drained before the read, 6.1).
      settle(u, rec, tick);
      island.tick = Math.max(island.tick, tick);
    }
    if (!toPassive(u, rec.id)) {
      // Not coasting, or in contact: an unattended run, paced by the clock it was on.
      if (clock.kind === 'private' && clock.rate !== 1) {
        clock.requestedRate = 1;
        planClock(u, clock, tick);
      }
      u.writeRow(rec);
    }
  }
  if (clock.kind !== 'live' && clock.kind !== 'cohort') {
    rebind(u, clock);
    if (clock.members.size === 0 && clock.vessels.size === 0) {
      repaceFrom(u, clock, true);
      dropClockIfEmpty(u, clock);
    } else if (clock.members.size > 0) planClock(u, clock);
  }
  return { ok: true };
}

/**
 * THE CRAFT A PILOT SITS IN WHEN SHE TAKES A SEAT IN `rec` (request universe-directory-34; the lead's rule after
 * contact-docking's 3a66d9f1: EVERY PILOT SITS IN HER OWN CRAFT, AND LEAVES AN UNDOCK IN IT). The island seats a
 * pilot whose `seat` input names no craft in the craft of the vessel's helm; an owner who attached to an assembly
 * whose helm is another pilot's craft (his station docked to her ferry) sat in HER craft and left the undock in it,
 * his own going on with nobody at its helm. Null, the helm's craft as before, when no craft with a command part of
 * the vessel is anyone else's (a vessel of hers alone: the helm's craft is hers, and the input is the one it was);
 * else her own craft with a command part, the first in the vessel's order, or null when she has none there.
 * A VESSEL OF ONE CRAFT NAMES THAT CRAFT (request universe-directory-51, "one answer to where is Bob"; switch
 * `seat.oneCraft`): the island seats her in it either way, but a seat that names no craft is addressed to the
 * vessel's id, and a hard dock between the attach and the seat's stamp gives her craft another id - the island
 * then refused the seat ('No vessel') while the directory, following the dock, seated her in the assembly. A seat
 * that names her craft is applied in the member that holds it at the stamp (contact-docking-23 item 1, 0b2e11a2),
 * whatever its id is then. Only a vessel of several craft of hers alone names none: the helm's craft is the island's.
 */
export function seatCraftOf(rec: VesselRec, accountId: string): string | null {
  const only = rec.crafts.length === 1 ? rec.crafts[0]! : null;
  if (only !== null && only.command && only.ownerId === accountId && !ruleOff('seat.oneCraft')) return only.craftId;
  if (ruleOff('seat.ownCraft') || !rec.crafts.some((c) => c.command && c.ownerId !== accountId)) return null;
  return rec.crafts.find((c) => c.command && c.ownerId === accountId)?.craftId ?? null;
}

/** The island's `seat` input that puts `accountId` aboard `rec` at the stamp `at`: in the craft `seatCraftOf` names, when it names one. */
export function seatInput(at: { tick: number; accountId: string; seq: number }, accountId: string, rec: VesselRec): IslandInput {
  const craftId = seatCraftOf(rec, accountId);
  return craftId === null ? { ...at, accountId, kind: 'seat', vesselId: rec.id, aboard: true } : { ...at, accountId, kind: 'seat', vesselId: rec.id, aboard: true, craftId };
}

/** Put a pilot in a vessel on a clock at a tick: the vessel is attended from here, in an island before a control input is accepted. */
export function takeSeat(u: UniverseCore, pilot: PilotRec, rec: VesselRec, clock: ClockRec, tick: number): void {
  // A SEAT ENDS A FATE'S UNATTENDED RUN (the lead's decision of 2026-12-03). A craft with a pilot at its levers is
  // attended, and an attended craft has no fate (U13 is the rule of unattended runs; 15.5: attended vessels never
  // expire). The clock a fate was given to run on un-paced (`fates.startFate`, `repaceFrom`: nobody aboard, the
  // deferred lane flies it as fast as the budget allows) is, from the seat on, THE PILOT'S CLOCK: a private clock
  // that stands at `tick`, the island's tick as it stands, and is paced at 1x from this up-time. The run is over
  // (the row is attended below, and watched for no fate); if she leaves, the ordinary rule begins it again
  // (`leave`: her clock ends, `repaceFrom`). Whatever way a pilot comes onto such a clock, it is here she does:
  // no pilot is ever a member of an un-paced clock, which the scheduler asserts (`scheduler.laneOf`).
  // (`tick` is the directory's record of the island, and the record of an un-paced run follows its island:
  // `islands.reportIsland`. Nothing about this seat is kept outside the records: a process killed after it
  // restores the same clock at the same tick.)
  if (clock.unpaced && !ruleOff('U13.seatEnds')) {
    clock.unpaced = false;
    clock.requestedRate = 1;
    reanchor(clock, u.up, tick, 1, null, null);
    // THE RUN STOOD BEHIND THE LIVE CLOCK: her clock is BEHIND it (U18's word and its one key: `behind.rejoinOffer`
    // offers the jump back onto the live clock when her craft is next quiescent). A run that stood ahead of the
    // live clock gives a clock that is ahead: nobody jumps back (U1), and no offer is made.
    if (tick < u.liveTick() && !ruleOff('U13.seatClock')) {
      clock.behind = true;
      clock.behindOf = u.live.id;
    }
    touchClock(u, clock);
  }
  if (rec.status === 'passive') {
    settle(u, rec, tick);
    if (rec.landed && tick > rec.headTick) rec.headTick = tick;
    u.unindexPassive(rec);
    u.passiveCount--;
    if (!ruleOff('U13.owner')) for (const set of u.fateWatch.values()) set.delete(rec.id);
    rec.clockId = clock.id;
    clock.vessels.add(rec.id);
    rec.status = clock.rate > u.rules.time.physicsWarpMax ? 'cruising' : 'attended';
    // It is beside whatever is at this tick on this clock (U8b: no arrival check, U5 applies). Its coast was
    // committed when it was parked: taking the seat commits nothing anew (`VesselRec.committedUpMs`).
    if (rec.status === 'attended') openIsland(u, clock, [rec.id], tick, 'seat');
    // It is on a clock: the islands that held a copy of the parked ship hold none from here (`dropCopies`).
    dropCopies(u, rec);
  } else if (rec.status === 'unattended' || rec.status === 'reduced') rec.status = 'attended';
  const member: MemberRec = { accountId: pilot.accountId, vesselId: rec.id, bound: false, requestedRate: clock.kind === 'private' && clock.members.size === 0 ? clock.requestedRate : Math.max(1, Math.min(clock.rate, clock.requestedRate)), accepted: true };
  clock.members.set(pilot.accountId, member);
  clock.acceptedBy.add(pilot.accountId);
  if (clock.kind === 'private' && (clock.hostAccountId === null || !clock.members.has(clock.hostAccountId))) clock.hostAccountId = pilot.accountId;
  rebind(u, clock);
  pilot.vesselId = rec.id;
  pilot.clockId = clock.id;
  pilot.holding = false;
  pilot.lastInputUpMs = u.up;
  pilot.lastStampedTick = tick;
  // THE CRAFT HER SEAT NAMES, KEPT WITH HER RECORD (request universe-directory-51; `PilotRec.seatCraft`): an undock
  // before the island applies the seat puts her where the seat will (`lineage.undock`).
  const craft = seatCraftOf(rec, pilot.accountId);
  if (craft !== null) pilot.seatCraft = craft;
  else delete pilot.seatCraft;
  // WRITTEN WITH THE DECISION THAT SETS THEM (the second review's finding N3): whoever seats a pilot may hold the
  // record without having asked for it through `UniverseCore.pilot` (`Universe.attach` does), and the row was then
  // written by the next call that happened to read the pilot: a kill between the two lost it.
  if (!ruleOff('persist.seatInput')) u.touch('input', pilot.accountId);
  const island = islandOf(u, rec);
  if (island) islandInput(u, island, seatInput(stamp(island, Math.max(island.tick, tick)), pilot.accountId, rec));
  renew(u, pilot.accountId);
  u.writeRow(rec);
  u.effect({ kind: 'seat', accountId: pilot.accountId, vesselId: rec.id, clockId: clock.id });
  if (clock.kind !== 'live' && clock.kind !== 'cohort') planClock(u, clock, Math.max(tick, u.tickOf(clock)));
  else touchClock(u, clock);
}

/** U8b (iii): `head <= liveTick` and the interval contains no horizon and no screened encounter. */
function cleanToLive(u: UniverseCore, rec: VesselRec, accountId: string, liveTick: number): boolean {
  if (rec.headTick > liveTick) return false;
  if (rec.landed || rec.headTick === liveTick || ruleOff('U8b.clean')) return true;
  const chain = u.chainOf(rec, liveTick);
  if (!chain || chain.endTick < liveTick) return false;
  const horizon = chainHorizon(chain);
  if (horizon.kind === 'tick' && horizon.tick <= liveTick) return false;
  const s = screenVessel(u, rec, null, partyOf(u, accountId), rec.headTick, liveTick, u.rules.time.encounterMargin);
  return s.hits.length === 0 && s.computedTo >= liveTick;
}

/** A length of universe time as a pilot reads it: days, hours, or minutes and seconds. */
function aheadText(seconds: number): string {
  if (seconds >= 2 * 86400) return `${(seconds / 86400).toFixed(1)} days`;
  if (seconds >= 2 * 3600) return `${(seconds / 3600).toFixed(1)} hours`;
  return secondsText(seconds);
}

/**
 * U8b. Seat a pilot in one of its account's craft: leaving hold, attaching to a parked ship, returning
 * after a disconnect. `askedClockId` is honoured only as (ii) allows.
 *
 * A SEAT AHEAD OF THE LIVE CLOCK IS TOLD WITH THE DISTANCE (review 3, finding 5; request -55, F5 (c)): the seat's answer has
 * no form that says it (protocol 11), so a notice goes with it, naming how far ahead of everybody on the live clock she now
 * is. (The lead's ruling asks it for a seat more than a minute ahead: that number is a rules field the protocol does not
 * have yet - protocol 12's list - and the notice is given for any seat ahead.)
 */
export function seatPilot(u: UniverseCore, pilot: PilotRec, rec: VesselRec, askedClockId: string | null): SeatAnswer {
  const before = { vesselId: pilot.vesselId, clockId: pilot.clockId, holding: pilot.holding };
  const answer = seatPilotAt(u, pilot, rec, askedClockId);
  if (!answer.ok || ruleOff('U8b.aheadTold') || (before.vesselId === answer.vesselId && before.clockId === answer.clockId && !before.holding)) return answer;
  const clock = u.clocks.get(answer.clockId);
  const ahead = clock ? u.tickOf(clock) - u.liveTick() : 0;
  if (ahead >= TPS) u.effect({ kind: 'notice', accountIds: [pilot.accountId], notice: 'info', text: `You are seated ${aheadText(ahead / TPS)} ahead of the live clock: nobody on it can meet you until it gets there, and nobody can go back`, vesselIds: [answer.vesselId], untilUpMs: null });
  return answer;
}

function seatPilotAt(u: UniverseCore, pilot: PilotRec, rec: VesselRec, askedClockId: string | null): SeatAnswer {
  if (rec.status === 'tombstone') return { ok: false, reason: 'The vessel is gone' };
  if (!rec.crafts.some((c) => c.ownerId === pilot.accountId && c.command)) return { ok: false, reason: 'Not a craft of this account with a command part' };
  if (u.busy.has(rec.id)) return { ok: false, reason: `A ${u.busy.get(rec.id)} of the vessel is in progress` };
  if (pilot.vesselId !== null && pilot.vesselId !== rec.id) return { ok: false, reason: 'Leave the present seat first' };
  if (pilot.vesselId === rec.id && !pilot.holding && pilot.clockId !== null && rec.status !== 'passive') return { ok: true, vesselId: rec.id, clockId: pilot.clockId };
  if (pilot.clockId !== null) {
    // Seated at hold, or on a clock without a vessel: that membership ends before the new seat is taken.
    const old = u.clockOf(pilot.clockId);
    if (old) {
      old.members.delete(pilot.accountId);
      dropClockIfEmpty(u, old);
    }
    pilot.clockId = null;
    pilot.holding = false;
  }
  u.busy.set(rec.id, 'attach');
  try {
    // (i) The clock of the island that holds or has reserved the vessel.
    if (rec.status !== 'passive' && rec.clockId !== null) {
      const clock = u.clockOf(rec.clockId);
      if (clock) {
        // (An un-paced clock's schedule says nothing of where its run stands: the deferred lane flies it as the
        // budget allows. The seat is taken at the island's tick as it stands: `takeSeat`, A SEAT ENDS A FATE'S RUN.)
        const island = clock.unpaced && !ruleOff('U13.seatEnds') ? islandOf(u, rec) : null;
        const tick = island ? Math.max(rec.headTick, island.tick) : Math.max(rec.headTick, u.tickOf(clock));
        // THE CLOCK THE SEAT RULES GIVE HER (the lead's rule of 2026-12-03: "the island leaves the fate's pacing
        // clock for the pilot's clock, the one the seat rules give her"). The fate's un-paced clock is nobody's:
        // U8b goes on to (iii) and (iv) with the run's tick for the head. (iii) THE LIVE CLOCK when the run stands
        // AT the live clock's tick (the interval is empty: nothing to screen, no jump made): the island and its
        // vessels go onto the live clock, and the fate's clock ends when it paces nothing else. Behind the live
        // clock (iii) does not apply (a craft in its fate's run is not quiescent, and only a quiescent vessel is
        // carried to a later tick: U8), ahead of it nobody jumps back: (iv) A PRIVATE CLOCK AT THE RUN'S TICK,
        // which is the fate's clock made hers (`takeSeat`), with the rejoin offer when it is behind.
        if (island && clock.members.size === 0 && tick === u.liveTick() && !ruleOff('U13.seatClock')) {
          for (const id of [...island.vessels].sort()) {
            const other = u.vessels.get(id);
            if (!other || other.clockId !== clock.id) continue;
            clock.vessels.delete(id);
            other.clockId = u.live.id;
            u.live.vessels.add(id);
            u.writeRow(other);
          }
          reclockIsland(u, island, u.live.id);
          if (!dropClockIfEmpty(u, clock)) touchClock(u, clock);
          takeSeat(u, pilot, rec, u.live, tick);
          return { ok: true, vesselId: rec.id, clockId: u.live.id };
        }
        takeSeat(u, pilot, rec, clock, tick);
        return { ok: true, vesselId: rec.id, clockId: clock.id };
      }
    }
    if (rec.reservation !== null && !rec.reservation.committed && !ruleOff('U8b.ownerFirst')) {
      // AN OWNER's ATTACH TO HER OWN SHIP THAT A STRANGER's ISLAND HOLDS RESERVED AND UNTOUCHED RELEASES THE RESERVATION and
      // seats her at her ship's own time by (ii) to (iv) (review 3, finding 5 (b); request -55, F5 (c): A PILOT's CLOCK MOVES
      // ONLY BY HER OWN WORD). The reservation is a claim nobody has used (U4: a touch commits it): her attach was its commit,
      // and seated her on the stranger's clock at his tick - 20 days ahead in the review's probe F2, with no offer and no
      // notice. An island of her own party keeps it: she is seated on her friend's clock, as before (U4). So does an island
      // that stands no later than HER SHIP's OWN TIME - the live clock's tick, or her head where it is ahead of that, where
      // U8b (iii) and (iv) would seat her: U4's order seats her IN that island (the live clock beside her: `near-one-island`,
      // rules-u1-u5 ORDER), and that moves her ship in time no further than her own seat would.
      const island = u.islandRec(rec.reservation.islandId);
      const own = Math.max(rec.headTick, u.liveTick());
      if (island && island.tick > own && !islandParty(u, island).has(pilot.accountId)) {
        releaseCopy(u, island, rec.id, 'parted');
        // (A removal the reservation deferred is applied with the release, `claims.applyDeferred`: then there is no ship.)
        const still = u.vessels.get(rec.id);
        if (still !== rec || still.status === 'tombstone') return { ok: false, reason: 'The vessel is gone' };
      }
    }
    if (rec.reservation !== null && !ruleOff('U4.order.attach')) {
      const island = u.islandRec(rec.reservation.islandId);
      const clock = u.clockOf(rec.reservation.clockId);
      if (island && clock) {
        // An owner who attaches to a reserved vessel is seated on the holder's clock (U4).
        u.busy.delete(rec.id);
        const done = commit(u, island.id, island.epoch, rec.id);
        if (!done.ok) return { ok: false, reason: done.reason };
        takeSeat(u, pilot, rec, clock, island.tick);
        void islandParty;
        return { ok: true, vesselId: rec.id, clockId: clock.id };
      }
    }
    // (ii) The clock the pilot asked for, when the vessel is already solid to it.
    if (askedClockId !== null && !ruleOff('U8b.asked')) {
      const asked = u.clockOf(askedClockId);
      if (asked) {
        const tick = u.tickOf(asked);
        const account = u.account(pilot.accountId);
        const party = [...asked.members.keys()].some((m) => partyOf(u, pilot.accountId).has(m) && m !== pilot.accountId);
        const cooled = party || u.up >= Math.max(account.cooldowns.get('join') ?? 0, account.cooldowns.get(`join:${asked.id}`) ?? 0);
        if (cooled && tick >= rec.headTick && isSolidFor(u, rec, asked, pilot.accountId, tick)) {
          takeSeat(u, pilot, rec, asked, tick);
          if (!party && asked.kind !== 'live' && asked.kind !== 'cohort') account.cooldowns.set('join', u.up + u.rules.time.joinCooldown * 1000);
          return { ok: true, vesselId: rec.id, clockId: asked.id };
        }
      }
    }
    // (iii) The live clock.
    const liveTick = u.liveTick();
    if (!ruleOff('U8b.live') && cleanToLive(u, rec, pilot.accountId, liveTick)) {
      takeSeat(u, pilot, rec, u.live, liveTick);
      return { ok: true, vesselId: rec.id, clockId: u.live.id };
    }
    // (iv) At the head, on a new private clock.
    const clock = newPrivateClock(u, pilot.accountId, rec.headTick, 1);
    takeSeat(u, pilot, rec, clock, rec.headTick);
    return { ok: true, vesselId: rec.id, clockId: clock.id };
  } finally {
    u.busy.delete(rec.id);
  }
}

/** A leave check for the flight menu: what leaving now does to the craft (the menu states it before the player leaves, U16). */
export function leaveOutcome(u: UniverseCore, accountId: string): 'passive' | 'unattendedRun' | 'stays' | 'none' {
  const pilot = u.pilot(accountId);
  const rec = pilot?.vesselId ? u.vessel(pilot.vesselId) : null;
  if (!pilot || !rec) return 'none';
  if (u.pilotsAboard(rec.id).length > 1) return 'stays';
  if (pilot.holding || rec.status === 'cruising') return 'passive';
  return rec.integrated || rec.inContact || rec.softCapture || !mayLeave(u, rec, rec.headTick).ok ? 'unattendedRun' : 'passive';
}
