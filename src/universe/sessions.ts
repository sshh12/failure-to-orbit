/**
 * Sessions, the seat and what happens when a pilot goes away (docs/ARCHITECTURE.md U8b, U16).
 *
 * U8b, where a pilot resumes (leaving hold, attaching to a parked ship, returning after a disconnect), in
 * this order: (i) on the clock of the island that holds or has reserved the vessel; (ii) on the clock the
 * pilot asked for, if its tick is at or after the head and the vessel is already solid to it, as a guest;
 * (iii) on the live clock, if `head <= liveTick` and the interval has no horizon and no screened encounter;
 * (iv) at the head on a new private clock.
 *
 * U16, a socket is lost while the universe runs. What it does to the craft is the same for everybody, alone or
 * in company, and enters the island as stamped inputs (the timer runs on directory up-time):
 *
 *   at once                the stick is released and the SAS holds the craft steady: whatever way the pilot was
 *                          just steering is not steered on for as long as the link is gone;
 *   every `engineCheck`    the throttle is closed once the craft stays up without its engines for as long as its seat
 *                          is held: a climb goes on climbing until its pilot can find it still up there, and no burn
 *                          in orbit goes on without her, whatever it was for.
 *
 * Its clock, when it is asked for more than 1x: her own one stands at max(last stamped tick, committed head) while nobody else
 * flies on it, and is at 1x for those who do, or who come (`clockPlan.wake`). On a clock that is another's too she asks 1x for
 * herself: she is forked and the others run on (U11), or, with others in her ship, they are at 1x with her.
 *
 * All of this is about hands, not about the link (`hasHands`): a page that takes the session over and stays in its menu
 * is connected and holds no lever, and its ship is an absent pilot's until that page attaches to it or gives an input.
 *
 * After the reconnect grace, or on an explicit leave, the seat is empty from that tick and its engines shut; then a coasting
 * vessel becomes passive at its head and any other is flown to rest by an unattended run with no invented
 * input, paced by its pacing clock. A vessel is never taken from an island during contact.
 */
import type { AccountId, CraftId, PrincipalId } from '@/core/contracts/ids';
import { controlProfiles } from '@/sim/control/stations';
import type { IslandInput, IslandTimer } from '@/sim/island';
import { samePart } from '@/sim/vessel/ids';
import { makeOrbit, nextRadiusCrossing } from '@/sim/orbit';
import { chainHorizon } from '@/sim/orbit/conjunction';
import { craftToFly, linked, may, partyOf, staysInThePresent } from './access';
import { secondsText } from './behind';
import { commit, dropCopies, islandParty, releaseCopy } from './claims';
import { reanchor, scheduleTick } from './clock';
import { companyChanged, dropClockIfEmpty, forkVessel, isFlown, mayLeave, newPrivateClock, planClock, rebind, settle, slowTo, touchClock, wake } from './clockPlan';
import type { UniverseCore } from './core';
import { renew, sweep, sweepDue } from './keep';
import { cancelSpawn, padGivenUp, padHolds, padSocketBack, padSocketLost, sessionGone, standsOnPad } from './pads';
import { boarded, claim, isBoardable } from './prepared';
import { backAgain, goneFrom, personId, personOf, seatGiven, seatsIn, seatTaken, sitAt, type SeatPlace } from './persons';
import { newPilot, sessionId } from './principal';
import { repaceFrom } from './fates';
import { sendHome } from './homecoming';
import { appeared, islandInput, islandPilots, openIsland, outOfIsland, reclockIsland, stamp, toPassive } from './islands';
import { TPS, byPrincipal, type ClockRec, type Craft, type IslandRec, type MemberRec, type PilotRec, type VesselRec } from './records';
import { screenVessel } from './screening';
import { broughtAhead, inThePresent, isSolidFor, joinWait } from './solid';
import { questionsGoOn } from './timeRules';
import { timerKind } from './timers';

export type SeatAnswer = { ok: true; vesselId: string; clockId: string } | { ok: false; reason: string };

/** A session of an account opens. A second session of the account takes the first one over: the account's seat stays with the account. */
export function connect(u: UniverseCore, accountId: AccountId, callsign: string, connection: string): PilotRec {
  // THE SWEEP FIRST, when one is due (15.5: "before it answers anything"; review 1, finding 19): what is past its
  // date is gone before the session is told of anything, and the owner's own craft are renewed by a session that
  // counts from what the sweep left (a craft that lapsed while nobody swept has lapsed).
  if (sweepDue(u)) sweep(u);
  const account = u.account(accountId, callsign);
  account.callsign = callsign;
  account.sessions++;
  renew(u, accountId);
  const who = sessionId(accountId);
  let pilot = u.pilot(who);
  if (pilot) {
    const flew = hasHands(pilot);
    // A second session takes the first over: it does not inherit a waiting launch request (5.9), nor the levers.
    if (pilot.sessionId !== connection) sessionGone(u, who);
    pilot.sessionId = connection;
    if (!pilot.connected) socketBack(u, who);
    else if (flew && !hasHands(pilot)) handsOff(u, pilot);
    pilot.lastInputUpMs = u.up;
    if (pilot.vesselId === null) sendHome(u, accountId);
    return pilot;
  }
  pilot = newPilot(u, { principal: who, accountId, kind: 'session', person: personId(accountId) }, connection);
  pilot.removedTold = account.removedShips.length;
  u.pilots.set(who, pilot);
  sendHome(u, accountId);
  return pilot;
}

function islandOf(u: UniverseCore, rec: VesselRec | null): IslandRec | null {
  return rec && rec.islandId !== null ? u.islandRec(rec.islandId) ?? null : null;
}

/** The pilot is linked by the session that sat down at the levers. */
export const hasHands = (p: PilotRec): boolean => p.connected && p.handsOf === p.sessionId;
export function atLevers(u: UniverseCore, who: PrincipalId): boolean {
  const p = u.pilots.get(who);
  return p !== undefined && hasHands(p);
}

/** The end of the reconnect grace of a lost socket, and the look at the engines of a craft whose pilot is away (U16). */
const GRACE_END = timerKind('graceEnd', (u, who: string) => void endSeat(u, who, false), true);
const ENGINE_CHECK = timerKind('engineCheck', (u, who: string) => {
  const pilot = u.pilot(who);
  const rec = pilot && !hasHands(pilot) && pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  if (!pilot || !rec) return;
  if (fallsWithin(u, rec, u.rules.disconnect.reconnectGrace - (u.up - (pilot.lostUpMs ?? u.up)) / 1000)) watchEngines(u, who);
  // (A craft that coasts burns nothing: its island is not made to step for it.)
  else if (rec.integrated) timerInput(u, pilot, 'enginesOff');
}, true);

/** Without its engines the craft is in the air or on the ground in less than `seconds`. (One that stands is held up by what it stands on.) */
function fallsWithin(u: UniverseCore, rec: VesselRec, seconds: number): boolean {
  if (rec.landed) return false;
  const body = u.system.body(rec.bodyId);
  const top = body.radius + (body.def.atmosphere?.simTop ?? 0);
  if (Math.hypot(rec.x, rec.y, rec.z) <= top) return true;
  const orbit = makeOrbit(rec.bodyId, body.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, 0);
  const down = nextRadiusCrossing(orbit, top, -1, 0);
  return down !== null && down < seconds;
}
const watchEngines = (u: UniverseCore, who: PrincipalId): void => u.arm(`engines:${who}`, u.up + u.rules.disconnect.engineCheck * 1000, ENGINE_CHECK, who);

function timerInput(u: UniverseCore, pilot: PilotRec, timer: IslandTimer): void {
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const island = islandOf(u, rec);
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (!rec || !island) return;
  // Up-time becomes "at tick k": the tick of the island's clock at this instant (never before the island), and after the
  // pilot's last sample: that one waits in the island's queue for its stamp and would be latched again.
  const tick = Math.max(island.tick, clock ? u.tickOf(clock) : island.tick, pilot.lastStampedTick + 1);
  islandInput(u, island, { ...stamp(island, tick), accountId: pilot.principal, kind: 'timer', timer, vesselId: rec.id });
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
export function strikeAcceptance(u: UniverseCore, clock: ClockRec, who: PrincipalId): boolean {
  if (!clock.acceptedBy.has(who)) return false;
  clock.acceptedBy.delete(who);
  const member = clock.members.get(who);
  if (member) {
    member.accepted = false;
    delete member.byFollow;
    u.touchMembers(clock);
  }
  return true;
}

/**
 * FLIGHTS IN PROGRESS WAIT FOR THEIR PILOTS AFTER A RESTART. An island that is not quiescent (thrust, air or contact acts
 * on a member) and has a pilot aboard starts held (`heldFor: 'pilots'`), and its WHOLE CLOCK stands with it: whoever
 * flies on the same clock, in another island too, waits as well and is not moved in time against it. (The live clock and
 * the cohorts stand by the resume window, `Universe.resume`; any other by its plan, `clockPlan.situation`.) A quiescent
 * island is not held: it is a function of the tick. Called by `Universe.restarted` before the sockets are declared lost.
 */
export function holdForPilots(u: UniverseCore): void {
  const clocks = new Set<string>();
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (island.dissolved || islandPilots(u, island).length === 0) continue;
    let quiescent = true;
    for (const id of island.vessels) {
      const rec = u.vessels.get(id);
      if (rec && (rec.integrated || rec.inContact || rec.softCapture)) quiescent = false;
    }
    if (quiescent) continue;
    island.heldFor.add('pilots');
    clocks.add(island.clockId);
  }
  for (const id of clocks) planAtOnce(u, id);
}

/** The plan of a clock that stands or goes on where it is, without a rate change's lead. */
function planAtOnce(u: UniverseCore, clockId: string): void {
  const clock = u.clockOf(clockId);
  if (clock) planClock(u, clock, undefined, false);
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
 * An island waits no longer when every pilot aboard is back or has left it (the seat of one who stays away ends with the
 * grace), or, `waited`, when the others have waited long enough. The craft of a pilot whose hands are not on its levers
 * then flies on as after any lost link: its stick is released, and its engines are looked at.
 */
export function releasePilotHold(u: UniverseCore, island: IslandRec | null, waited = false): void {
  if (!island || !island.heldFor.has('pilots')) return;
  const aboard = [...u.pilots.values()].filter((p) => p.vesselId !== null && island.vessels.has(p.vesselId));
  if (!waited && aboard.some((p) => !p.connected)) return;
  island.heldFor.delete('pilots');
  for (const p of aboard) if (!hasHands(p)) watchEngines(u, p.principal);
  planAtOnce(u, island.clockId);
}

/** The resume window is over. Only a flight on a clock of its own waits on, as long as the seat is held: nobody waits with it. */
export function endPilotHolds(u: UniverseCore): void {
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) if (u.clocks.get(island.clockId)?.kind !== 'private') releasePilotHold(u, island, true);
}

/**
 * U16: the socket of a pilot is declared lost (it closed, or no frame came for `lossTimeout`). `restart`: by a
 * restart of the universe (`Universe.restarted`): an island held for its pilot does not move, so its engines are
 * not looked at. The stick is released there too: the pilot's hands are not on it yet when the island moves again.
 * A goal has no link: it flies on.
 */
export function socketLost(u: UniverseCore, who: PrincipalId, restart = false): void {
  const pilot = u.pilot(who);
  if (!pilot || !pilot.connected || pilot.kind === 'goal') return;
  const flew = hasHands(pilot);
  goneFrom(u, pilot);
  pilot.connected = false;
  pilot.lostUpMs = u.up;
  // (What was moved while the account was away has been stated to this session up to here; what is moved from now on has not.)
  pilot.movedTold = u.accounts.get(pilot.accountId)?.movedShips?.length ?? 0;
  u.arm(`grace:${who}`, u.up + u.rules.disconnect.reconnectGrace * 1000, GRACE_END, who);
  padSocketLost(u, who);
  if (flew) handsOff(u, pilot, restart);
}

/** Nobody is at the levers of the pilot's craft from here: her link is gone, or another page of hers has the session. */
function handsOff(u: UniverseCore, pilot: PilotRec, restart = false): void {
  const { principal: who } = pilot;
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (pilot.vesselId === null) return letGo(u, pilot);
  // She agrees to nothing (`strikeAcceptance`) until she is at the levers of the same seat again (`handsOn`).
  pilot.lostAccepted = clock && strikeAcceptance(u, clock, who) ? clock.id : null;
  if (!rec || !clock || pilot.holding) return;
  const island = islandOf(u, rec);
  // (An island held for its pilots after a restart: its timers of U16 do not start here. The grace runs.)
  const held = island !== null && restart && island.heldFor.has('pilots');
  timerInput(u, pilot, 'handsOff');
  if (held) return;
  watchEngines(u, who);
  if (clock.kind === 'live' || clock.kind === 'cohort' || Math.max(clock.rate, clock.requestedRate) <= 1) return;
  if (clock.kind !== 'private' || clock.host !== who) return forkLostMembers(u, clock);
  const now = scheduleTick(clock, u.up);
  // (With nobody there to see it, it goes back to what she saw last: nothing runs on for years.)
  const stands = clock.rate > 1 && !isFlown(u, clock);
  slowTo(u, clock, stands ? 0 : 1);
  clock.stopAtTick = null;
  planClock(u, clock, stands ? Math.min(now, Math.max(pilot.lastStampedTick, u.tickOf(clock))) : now);
  slowedFor(u, clock, [pilot]);
}

/** Whoever is on their feet stands still from here. */
function letGo(u: UniverseCore, pilot: PilotRec): void {
  const island = u.islandRec(personOf(u, pilot.accountId)?.island ?? '');
  // (What they sent ahead comes first.)
  if (island) islandInput(u, island, { ...stamp(island, Math.max(island.tick, pilot.lastStampedTick + 1)), accountId: pilot.principal, kind: 'timer', timer: 'handsOff', vesselId: '' });
}

/** Those who fly on at 1x because the pilots `away` are not at their controls are told so, and what they can do. */
function slowedFor(u: UniverseCore, clock: ClockRec, away: readonly Pick<PilotRec, 'principal' | 'accountId'>[]): void {
  const names = away.map((a) => u.callsignOf(a.accountId)).join(' and ');
  for (const m of [...clock.members.values()].sort(byPrincipal)) {
    if (!atLevers(u, m.principal)) continue;
    const docked = away.some((a) => clock.members.get(a.principal)?.vesselId === m.vesselId);
    u.effect({ kind: 'notice', accountIds: [m.accountId], notice: 'info', text: `${names} ${away.length > 1 ? 'are' : 'is'} away from the controls: time goes on at 1x. ${docked ? 'To warp without them, undock first' : 'You can warp on without them'}`, vesselIds: [], untilUpMs: null });
  }
}

/**
 * U16: an absent member whose vessel carries nobody else does not hold a clock that runs above 1x:
 * it is forked onto a private clock at 1x. One who shares her ship with a pilot at the levers, or whom U11 keeps, holds those
 * she is bound to at 1x with her; a guest holds nobody.
 */
export function forkLostMembers(u: UniverseCore, clock: ClockRec): void {
  if (clock.requestedRate <= 1) return;
  const tick = u.tickOf(clock);
  // (By id: the clocks the forks make take their numbers in the same order whatever order the members joined in.)
  for (const m of [...clock.members.values()].sort(byPrincipal)) {
    if (!u.pilot(m.principal) || u.pilotsAboard(m.vesselId).some(hasHands)) continue;
    const rec = u.vessels.get(m.vesselId);
    if (!rec || rec.clockId !== clock.id) continue;
    const forked = forkVessel(u, rec, tick, 1, m.principal);
    if (forked.ok) planClock(u, forked.clock, tick);
  }
  const away = [...clock.members.values()].filter((m) => m.bound && !atLevers(u, m.principal)).sort(byPrincipal);
  if (away.length > 0) slowTo(u, clock, 1);
  planClock(u, clock, away.length > 0 ? scheduleTick(clock, u.up) : undefined);
  if (away.length > 0) slowedFor(u, clock, away);
}

/** The socket is back inside the grace. The session that flew flies on: the throttle stands where it is until its first levers. */
export function socketBack(u: UniverseCore, who: PrincipalId): void {
  const pilot = u.pilot(who);
  if (!pilot || pilot.connected) return;
  pilot.connected = true;
  pilot.lostUpMs = null;
  pilot.lastInputUpMs = u.up;
  u.disarm(`grace:${who}`);
  backAgain(u, pilot);
  padSocketBack(u, who);
  // (15.4: the island that was held for this pilot after a restart steps again when nobody else is awaited.)
  releasePilotHold(u, islandOf(u, pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null));
  if (hasHands(pilot)) handsOn(u, pilot);
}

/** The pilot is at the levers of the craft she sits in: her link is back, or the page that took her session over goes on with the flight. */
export function handsOn(u: UniverseCore, pilot: PilotRec): void {
  const { principal: who } = pilot;
  pilot.handsOf = pilot.sessionId;
  u.touch('session', who);
  u.disarm(`engines:${who}`);
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  const member = clock?.members.get(who);
  if (clock && member && pilot.lostAccepted === clock.id) {
    clock.acceptedBy.add(who);
    member.accepted = true;
    u.touchMembers(clock);
  }
  pilot.lostAccepted = null;
  // (Asked, not reached yet: a rate changes a lead ahead.)
  if (clock && wake(u, clock)) planClock(u, clock);
  if (clock) questionsGoOn(u, clock, who);
}

/**
 * The seat ends: the reconnect grace ran out (`explicit` false: the session is dropped with it) or the
 * pilot left (`explicit` true). Its engines are shut at that tick; a coasting vessel becomes passive at
 * its head, any other is flown to rest by an unattended run paced by its pacing clock. A goal that is done ends as a
 * session does (`explicit` false). `kept`: a clock the pilot goes on on: it does not end with this seat, whoever is left on it.
 */
export function endSeat(u: UniverseCore, who: PrincipalId, explicit: boolean, kept: ClockRec | null = null): { ok: boolean; reason?: string } {
  const seated = u.pilot(who);
  const island = islandOf(u, seated && seated.vesselId !== null ? u.vessel(seated.vesselId) : null);
  const answer = leaveSeat(u, who, explicit, kept);
  // (15.4: an island that was held for this pilot after a restart is held for it no longer.)
  if (answer.ok) releasePilotHold(u, island);
  // The SESSION ended with it (lost past its grace): the account's last session is this instant, and the
  // retention of every craft it owns counts from here (15.5; review 1, finding 2), the one it flew included.
  if (answer.ok && seated?.kind === 'session' && !u.pilots.has(who)) renew(u, seated.accountId);
  if (answer.ok && seated) sendHome(u, seated.accountId);
  return answer;
}

function leaveSeat(u: UniverseCore, who: PrincipalId, explicit: boolean, kept: ClockRec | null): { ok: boolean; reason?: string } {
  const pilot = u.pilot(who);
  if (!pilot) return { ok: false, reason: 'No session' };
  for (const key of ['grace', 'engines']) u.disarm(`${key}:${who}`);
  // A vehicle that stands on its pad stays there ready for the next pilot, or goes back to the hangar (`padGivenUp`; the
  // removal takes the seat then).
  const onPad = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  // (One that has lifted off is given up by its pilot's own word only: without her it flies on like any other.)
  if (onPad && onPad.pad !== null && (explicit || standsOnPad(onPad)) && u.pilotsAboard(onPad.id, true).length === 1) padGivenUp(u, pilot.accountId, onPad, explicit ? 'You left the craft on its pad: it was rolled back to the hangar' : 'The session ended on the pad: the craft was rolled back to the hangar');
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  const release = (): void => {
    goneFrom(u, pilot);
    if (pilot.kind !== 'goal') outOfIsland(u, personId(pilot.accountId));
    pilot.vesselId = null;
    pilot.clockId = null;
    pilot.holding = false;
    pilot.flown = false;
    delete pilot.seatCraft;
    delete pilot.seatAt;
    u.effect({ kind: 'seat', accountId: who, vesselId: null, clockId: null });
    if (!explicit) {
      // The session is lost past its grace: its waiting launch request goes with it (5.9).
      sessionGone(u, who);
      u.pilots.delete(who);
      if (pilot.kind === 'goal') return;
      // The session that was told what had gone while its owner was away has ended: the next one is told what went
      // since this one began (`PilotRec.removedTold`; after a restart, everything the graces of the restart took).
      const account = u.accountRec(pilot.accountId);
      // (One that lapsed and is still nobody's stays in the list: from there its last owner can board it again.)
      if (account) account.removedShips = account.removedShips.filter((r, i) => i >= pilot.removedTold || isBoardable(u, r));
      if (account?.movedShips) account.movedShips = account.movedShips.slice(pilot.movedTold ?? account.movedShips.length);
    }
  };
  // THE SEAT ENDS, AND THE ACCEPTANCE WITH IT (`strikeAcceptance`; whatever branch below ends it).
  if (clock) strikeAcceptance(u, clock, who);
  if (!rec || !clock) {
    if (clock) {
      clock.members.delete(who);
      if (clock !== kept) dropClockIfEmpty(u, clock);
    }
    release();
    return { ok: true };
  }
  rec.expiryBaseWallMs = u.wall;
  if (pilot.holding) {
    // At hold the vessel is passive already.
    clock.members.delete(who);
    if (clock !== kept) dropClockIfEmpty(u, clock);
    release();
    return { ok: true };
  }
  const island = islandOf(u, rec);
  const tick = Math.max(island ? island.tick : rec.headTick, u.tickOf(clock));
  if (island) islandInput(u, island, { ...stamp(island, tick), accountId: who, kind: 'exit', account: who });
  clock.members.delete(who);
  const others = u.pilotsAboard(rec.id).filter((p) => p !== pilot);
  release();
  broughtAhead(u, rec, null, tick, pilot.accountId);
  u.touchRow(rec);
  if (others.length > 0) {
    companyChanged(u, others);
    return { ok: true };
  }
  if (rec.status === 'cruising') {
    // On rails above the physics warp: passive at the clock's tick.
    settle(u, rec, tick);
    clock.vessels.delete(rec.id);
    rec.clockId = null;
    rec.status = 'passive';
    u.passiveCount++;
    broughtAhead(u, rec, clock, tick);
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
      if (clock !== kept) {
        repaceFrom(u, clock, true);
        dropClockIfEmpty(u, clock);
      }
    } else if (clock.members.size > 0) planClock(u, clock);
  }
  return { ok: true };
}

/**
 * THE CRAFT OF `rec` A PILOT SITS IN WHO NAMES NONE: of those that can be flown their own before anybody else's, and of those the one
 * they were in last before the first. EVERY SEAT NAMES ITS CRAFT to the island: one that names none is given in the craft the
 * vessel's helm is of by then, which only the island knows. It would have its pilot in another craft than the directory has, and
 * leave an undock in it; and after a hard dock between the seat and its stamp it would be addressed to a vessel that is gone,
 * where a seat that names its craft is applied in whatever holds it.
 */
function seatCraftOf(u: UniverseCore, rec: VesselRec, { accountId, kind }: PilotRec): CraftId | null {
  const first = craftToFly(u, rec, accountId) ?? rec.crafts[0];
  const frame = kind === 'goal' ? undefined : personOf(u, accountId)?.doc.frame;
  const last = frame?.kind === 'part' ? rec.crafts.find((c) => c.command && c.craftId === frame.craft) : undefined;
  const mine = (c: Craft): boolean => c.ownerId === accountId;
  return (first && last && mine(last) === mine(first) && may(u, accountId, 'drive', rec, last) ? last : first)?.craftId ?? null;
}

/** Station numbers go from 1 to this and round again; 0 is one's own body. */
const LAST_NUMBER = 255;

/** What somebody asks for who sits down in a vessel: a craft of it, and a place in that by its name; null: the first that is free where it is flown from. */
export interface SeatAsked {
  craft: CraftId;
  place: Pick<SeatPlace, 'key' | 'item'> | null;
}

/**
 * What each of those who are aboard asks for to sit where they sat, in an island that opens. It gives its free places in the order
 * they come: in a craft where somebody has asked for theirs everybody names it, or it would be given away before they are there.
 */
export function seatsAgain(pilots: readonly PilotRec[]): Map<PilotRec, SeatAsked | null> {
  const named = new Set(pilots.flatMap((p) => (p.seatAt?.named ? [p.seatCraft] : [])));
  const out = new Map(pilots.map((p) => [p, p.seatCraft === undefined ? null : { craft: p.seatCraft, place: (named.has(p.seatCraft) && p.seatAt) || null }]));
  for (const p of pilots) if (!named.has(p.seatCraft)) delete p.seatAt;
  return out;
}

/** They sit there already. */
const sitsAt = (pilot: PilotRec, { craft, place }: SeatAsked): boolean =>
  place === null ? pilot.seatCraft === craft : pilot.seatAt?.item === place.item && samePart(pilot.seatAt.key, place.key);

/**
 * The island's `station` input that puts a pilot aboard `rec` at the stamp `at`. (A place is named only when it was asked for: the
 * island gives who names none the first free one of their craft, and refuses a name that somebody else sits at.)
 */
function seatInput(at: { tick: number; accountId: string; seq: number }, pilot: PilotRec, rec: VesselRec): IslandInput {
  const who = pilot.principal;
  const named = pilot.seatAt?.named ? pilot.seatAt : null;
  return { ...at, accountId: who, kind: 'station', account: who, vesselId: rec.id, craftId: pilot.seatCraft ?? null, key: named?.key ?? null, item: named?.item ?? null, number: pilot.station };
}

/** The island's `engage` input by which a goal has its station before it is there: with every lever of it, or with none while somebody's hands are on them. */
function stationOfGoal(u: UniverseCore, at: { tick: number; accountId: string; seq: number }, pilot: PilotRec, seat: NonNullable<PilotRec['seatAt']>): IslandInput {
  const { key, item } = seat;
  const profile = seatsIn(u, key.craft).find((s) => s.item === item && samePart(s.key, key))?.profile;
  const groups = profile && !seatTaken(u, seat, pilot.principal, 'session') ? 2 ** (controlProfiles(u.defs).get(profile)?.groups.length ?? 0) - 1 : 0;
  return { ...at, accountId: pilot.principal, kind: 'engage', key: { ...key }, item, goal: pilot.principal, groups, confirm: false };
}

/** The station a pilot has from here, and with it the number everything said there is told by. */
function sitDown(u: UniverseCore, pilot: PilotRec, asked: SeatAsked | null, clockId: string, tick: number, byHand: number | null = null): void {
  const account = u.account(pilot.accountId);
  pilot.station = account.station = byHand ?? ((account.station ?? 0) % LAST_NUMBER) + 1;
  // THE CRAFT HER SEAT NAMES, KEPT WITH HER RECORD (`PilotRec.seatCraft`): an undock
  // before the island applies the seat puts her where the seat will (`lineage.undock`).
  if (asked) pilot.seatCraft = asked.craft;
  else delete pilot.seatCraft;
  const place = asked && (asked.place ?? seatGiven(u, asked.craft, pilot.principal));
  // (A goal has its station by name: nobody is put there instead of it.)
  if (place) pilot.seatAt = { key: { ...place.key }, item: place.item, named: asked.place !== null || pilot.kind === 'goal' };
  else delete pilot.seatAt;
  if (byHand === null) sitAt(u, pilot, place, asked?.craft, clockId, tick);
  u.touch('session', pilot.principal);
}

/**
 * Put a pilot in a vessel on a clock at a tick, where they asked to sit if they did: the vessel is attended from here, in an island
 * before a control input is accepted. `byHand`: they have sat down there themselves, under this number, and the island has them.
 */
export function takeSeat(u: UniverseCore, pilot: PilotRec, rec: VesselRec, clock: ClockRec, tick: number, asked: SeatAsked | null = null, byHand: number | null = null): void {
  if (byHand === null && pilot.vesselId === null && pilot.kind === 'session') outOfIsland(u, personId(pilot.accountId));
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
  if (clock.unpaced) {
    clock.unpaced = false;
    clock.requestedRate = 1;
    reanchor(clock, u.up, tick, 1, null, null);
    // THE RUN STOOD BEHIND THE LIVE CLOCK: her clock is BEHIND it (U18's word and its one key: `behind.rejoinOffer`
    // offers the jump back onto the live clock when her craft is next quiescent). A run that stood ahead of the
    // live clock gives a clock that is ahead: nobody jumps back (U1), and no offer is made.
    if (tick < u.liveTick()) {
      clock.behind = true;
      clock.behindOf = u.live.id;
    }
    touchClock(u, clock);
  }
  if (tick <= u.liveTick()) inThePresent(rec);
  if (rec.status === 'passive') {
    settle(u, rec, tick);
    if (rec.landed && tick > rec.headTick) rec.headTick = tick;
    u.unindexPassive(rec);
    u.passiveCount--;
    for (const set of u.fateWatch.values()) set.delete(rec.id);
    rec.clockId = clock.id;
    clock.vessels.add(rec.id);
    rec.status = clock.rate > u.rules.time.physicsWarpMax ? 'cruising' : 'attended';
    // It is beside whatever is at this tick on this clock (U8b: no arrival check, U5 applies). Its coast was
    // committed when it was parked: taking the seat commits nothing anew (`VesselRec.committedUpMs`).
    if (rec.status === 'attended') openIsland(u, clock, [rec.id], tick, 'seat');
    // It is on a clock: the islands that held a copy of the parked ship hold none from here (`dropCopies`).
    dropCopies(u, rec);
  } else if (rec.status === 'unattended' || rec.status === 'reduced') rec.status = 'attended';
  const member: MemberRec = { principal: pilot.principal, accountId: pilot.accountId, vesselId: rec.id, bound: false, requestedRate: clock.kind === 'private' && clock.members.size === 0 ? clock.requestedRate : Math.max(1, Math.min(clock.rate, clock.requestedRate)), accepted: true };
  clock.members.set(pilot.principal, member);
  clock.acceptedBy.add(pilot.principal);
  if (clock.kind === 'private' && (clock.host === null || !clock.members.has(clock.host))) clock.host = pilot.principal;
  rebind(u, clock);
  // (She sees from here what broke on her ship while she was away.)
  for (const c of rec.crafts) if (c.ownerId === pilot.accountId) delete c.damaged;
  pilot.vesselId = rec.id;
  pilot.clockId = clock.id;
  pilot.handsOf = pilot.sessionId;
  pilot.lostAccepted = null;
  pilot.holding = false;
  pilot.lastInputUpMs = u.up;
  pilot.lastStampedTick = tick;
  wake(u, clock);
  const craft = seatCraftOf(u, rec, pilot);
  sitDown(u, pilot, asked ?? (craft === null ? null : { craft, place: null }), clock.id, tick, byHand);
  // WRITTEN WITH THE DECISION THAT SETS THEM (the second review's finding N3): whoever seats a pilot may hold the
  // record without having asked for it through `UniverseCore.pilot` (`Universe.attach` does), and the row was then
  // written by the next call that happened to read the pilot: a kill between the two lost it.
  u.touch('input', pilot.principal);
  const island = islandOf(u, rec);
  const at = Math.max(island?.tick ?? tick, tick);
  if (island && pilot.kind === 'goal' && pilot.seatAt) islandInput(u, island, stationOfGoal(u, stamp(island, at), pilot, pilot.seatAt));
  if (island && byHand === null) islandInput(u, island, seatInput(stamp(island, at), pilot, rec));
  if (pilot.kind === 'session') renew(u, pilot.accountId);
  u.writeRow(rec);
  u.effect({ kind: 'seat', accountId: pilot.principal, vesselId: rec.id, clockId: clock.id });
  if (clock.kind !== 'live' && clock.kind !== 'cohort') planClock(u, clock, Math.max(tick, u.tickOf(clock)));
  else touchClock(u, clock);
}

/** U8b (iii): `head <= liveTick` and the interval contains no horizon and no screened encounter. */
function cleanToLive(u: UniverseCore, rec: VesselRec, accountId: AccountId, liveTick: number): boolean {
  if (rec.headTick > liveTick) return false;
  if (rec.landed || rec.headTick === liveTick) return true;
  const chain = u.chainOf(rec, liveTick);
  if (!chain || chain.endTick < liveTick) return false;
  const horizon = chainHorizon(chain);
  if (horizon.kind === 'tick' && horizon.tick <= liveTick) return false;
  const s = screenVessel(u, rec, null, partyOf(u, accountId), rec.headTick, liveTick, u.rules.time.encounterMargin);
  return s.hits.length === 0 && s.computedTo >= liveTick;
}

/** The refusal of a seat in a craft its owner lets this pilot not fly, or that nobody can. */
export const NOT_YOURS = 'Not a craft of this account with a command part';

/** A length of universe time as a pilot reads it: days, hours, or minutes and seconds. */
function aheadText(seconds: number): string {
  if (seconds >= 2 * 86400) return `${(seconds / 86400).toFixed(1)} days`;
  if (seconds >= 2 * 3600) return `${(seconds / 3600).toFixed(1)} hours`;
  return secondsText(seconds);
}

/**
 * U8b. Seat a pilot in a craft its account may fly (`access.craftToFly`: its own first): leaving hold, attaching to a parked
 * ship, returning
 * after a disconnect. `askedClockId` is honoured only as (ii) allows.
 *
 * A SEAT AHEAD OF THE LIVE CLOCK IS TOLD WITH THE DISTANCE (review 3, finding 5; request -55, F5 (c)): the seat's answer has
 * no form that says it (protocol 11), so a notice goes with it, naming how far ahead of everybody on the live clock she now
 * is. (The lead's ruling asks it for a seat more than a minute ahead: that number is a rules field the protocol does not
 * have yet - protocol 12's list - and the notice is given for any seat ahead.)
 */
export function seatPilot(u: UniverseCore, pilot: PilotRec, rec: VesselRec, askedClockId: string | null, asked: SeatAsked | null = null): SeatAnswer {
  const before = { vesselId: pilot.vesselId, clockId: pilot.clockId, holding: pilot.holding };
  const boarding = pilot.vesselId !== rec.id ? claim(u, pilot, rec) : null;
  if (boarding && !boarding.ok) return boarding;
  const answer = seatPilotAt(u, pilot, rec, askedClockId, asked);
  if (!answer.ok) boarding?.undo();
  else {
    boarding?.told();
    boarded(u, pilot, rec);
    // (Whoever sits down in another ship waits for no pad.)
    if (before.vesselId !== rec.id) cancelSpawn(u, pilot.principal);
  }
  if (!answer.ok || (before.vesselId === answer.vesselId && before.clockId === answer.clockId && !before.holding)) return answer;
  const clock = u.clocks.get(answer.clockId);
  const ahead = clock ? u.tickOf(clock) - u.liveTick() : 0;
  if (ahead >= TPS && pilot.kind === 'session') u.effect({ kind: 'notice', accountIds: [pilot.accountId], notice: 'info', text: `You are seated ${aheadText(ahead / TPS)} ahead of the live clock: nobody on it can meet you until it gets there, or you go home to it`, vesselIds: [answer.vesselId], untilUpMs: null });
  return answer;
}

/** `asked`: whoever names a craft has found that they may sit in it, and the place free (`./enter.ts`). */
function seatPilotAt(u: UniverseCore, pilot: PilotRec, rec: VesselRec, askedClockId: string | null, asked: SeatAsked | null): SeatAnswer {
  if (rec.status === 'tombstone') return { ok: false, reason: 'The vessel is gone' };
  if (asked === null && !craftToFly(u, rec, pilot.accountId)) return { ok: false, reason: NOT_YOURS };
  if (u.busy.has(rec.id)) return { ok: false, reason: `A ${u.busy.get(rec.id)} of the vessel is in progress` };
  if (pilot.vesselId === rec.id && !pilot.holding && pilot.clockId !== null && rec.status !== 'passive') {
    if (!hasHands(pilot)) handsOn(u, pilot);
    if (asked !== null && !sitsAt(pilot, asked)) return changePlace(u, pilot, rec, pilot.clockId, asked);
    return { ok: true, vesselId: rec.id, clockId: pilot.clockId };
  }
  // To sit down here is to get up there: the seat she had is left now that this one is hers.
  if (pilot.vesselId !== null && pilot.vesselId !== rec.id) {
    endSeat(u, pilot.principal, true);
    if (u.vessels.get(rec.id) !== rec) return { ok: false, reason: 'The vessel is gone' };
  }
  if (pilot.clockId !== null) {
    // Seated at hold, or on a clock without a vessel: that membership ends before the new seat is taken.
    const old = u.clockOf(pilot.clockId);
    if (old) {
      old.members.delete(pilot.principal);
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
        const island = clock.unpaced ? islandOf(u, rec) : null;
        const tick = island ? Math.max(rec.headTick, island.tick) : Math.max(rec.headTick, u.tickOf(clock));
        // THE CLOCK THE SEAT RULES GIVE HER (the lead's rule of 2026-12-03: "the island leaves the fate's pacing
        // clock for the pilot's clock, the one the seat rules give her"). The fate's un-paced clock is nobody's:
        // U8b goes on to (iii) and (iv) with the run's tick for the head. (iii) THE LIVE CLOCK when the run stands
        // AT the live clock's tick (the interval is empty: nothing to screen, no jump made): the island and its
        // vessels go onto the live clock, and the fate's clock ends when it paces nothing else. Behind the live
        // clock (iii) does not apply (a craft in its fate's run is not quiescent, and only a quiescent vessel is
        // carried to a later tick: U8), ahead of it nobody jumps back: (iv) A PRIVATE CLOCK AT THE RUN'S TICK,
        // which is the fate's clock made hers (`takeSeat`), with the rejoin offer when it is behind.
        if (island && clock.members.size === 0 && tick === u.liveTick()) {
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
          takeSeat(u, pilot, rec, u.live, tick, asked);
          return { ok: true, vesselId: rec.id, clockId: u.live.id };
        }
        takeSeat(u, pilot, rec, clock, tick, asked);
        return { ok: true, vesselId: rec.id, clockId: clock.id };
      }
    }
    if (rec.reservation !== null && !rec.reservation.committed) {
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
      if (island && island.tick > own && ![...islandParty(u, island)].some((a) => linked(u, a, pilot.accountId))) {
        releaseCopy(u, island, rec.id, 'parted');
        // (A removal the reservation deferred is applied with the release, `claims.applyDeferred`: then there is no ship.)
        const still = u.vessels.get(rec.id);
        if (still !== rec || still.status === 'tombstone') return { ok: false, reason: 'The vessel is gone' };
      }
    }
    if (rec.reservation !== null) {
      const island = u.islandRec(rec.reservation.islandId);
      const clock = u.clockOf(rec.reservation.clockId);
      if (island && clock) {
        // An owner who attaches to a reserved vessel is seated on the holder's clock (U4).
        u.busy.delete(rec.id);
        const done = commit(u, island.id, island.epoch, rec.id);
        if (!done.ok) return { ok: false, reason: done.reason };
        takeSeat(u, pilot, rec, clock, island.tick, asked);
        void islandParty;
        return { ok: true, vesselId: rec.id, clockId: clock.id };
      }
    }
    // (ii) The clock the pilot asked for, when the vessel is already solid to it.
    if (askedClockId !== null && staysInThePresent(rec) === null) {
      const theirs = u.clockOf(askedClockId);
      if (theirs) {
        const tick = u.tickOf(theirs);
        const account = u.account(pilot.accountId);
        const party = [...theirs.members.values()].some((m) => m.principal !== pilot.principal && linked(u, m.accountId, pilot.accountId));
        const cooled = party || joinWait(u, pilot.accountId) === null;
        // (On a pad: only while the pad is the vehicle's at that time too.)
        if (cooled && tick >= rec.headTick && (rec.pad === null || padHolds(u, rec, tick)) && isSolidFor(u, rec, theirs, pilot.accountId, tick)) {
          takeSeat(u, pilot, rec, theirs, tick, asked);
          if (!party && theirs.kind !== 'live' && theirs.kind !== 'cohort') account.cooldowns.set('join', u.up + u.rules.time.joinCooldown * 1000);
          return { ok: true, vesselId: rec.id, clockId: theirs.id };
        }
      }
    }
    // (iii) The live clock.
    const liveTick = u.liveTick();
    if (cleanToLive(u, rec, pilot.accountId, liveTick)) {
      takeSeat(u, pilot, rec, u.live, liveTick, asked);
      return { ok: true, vesselId: rec.id, clockId: u.live.id };
    }
    // (iv) At the head, on a new private clock.
    const clock = newPrivateClock(u, pilot.principal, rec.headTick, 1);
    takeSeat(u, pilot, rec, clock, rec.headTick, asked);
    return { ok: true, vesselId: rec.id, clockId: clock.id };
  } finally {
    u.busy.delete(rec.id);
  }
}

/** From one seat of a vessel to another. */
function changePlace(u: UniverseCore, pilot: PilotRec, rec: VesselRec, clockId: string, asked: SeatAsked): SeatAnswer {
  const island = islandOf(u, rec);
  const clock = u.clockOf(clockId);
  // (Above the physics warp nobody steps her, and nobody walks in her.)
  if (!island || !clock) return { ok: false, reason: 'Nobody changes seats while the ship warps' };
  const tick = Math.max(island.tick, u.tickOf(clock), pilot.lastStampedTick + 1);
  sitDown(u, pilot, asked, clockId, tick);
  islandInput(u, island, seatInput(stamp(island, tick), pilot, rec));
  u.effect({ kind: 'seat', accountId: pilot.principal, vesselId: rec.id, clockId });
  return { ok: true, vesselId: rec.id, clockId };
}

/** A leave check for the flight menu: what leaving now does to the craft (the menu states it before the player leaves, U16). */
export function leaveOutcome(u: UniverseCore, who: PrincipalId): 'passive' | 'unattendedRun' | 'stays' | 'none' {
  const pilot = u.pilot(who);
  const rec = pilot?.vesselId ? u.vessel(pilot.vesselId) : null;
  if (!pilot || !rec) return 'none';
  if (u.pilotsAboard(rec.id).length > 1) return 'stays';
  if (pilot.holding || rec.status === 'cruising') return 'passive';
  return rec.integrated || rec.inContact || rec.softCapture || !mayLeave(u, rec, rec.headTick).ok ? 'unattendedRun' : 'passive';
}
