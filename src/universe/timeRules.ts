/**
 * The time requests of a pilot (U6-U11, U17; 26 for the per-account limits):
 * rate, warp-to, jump to a tick or onto a clock, hold, link, follow, meet, the reply to a proposal, and the
 * ask-to-advance of a visitor (U9).
 *
 * Every request carries the tick the pilot pressed it at. It takes effect at max(stamp, committed tick of
 * the clock), never past the schedule (U7), so a stop lands where the pilot saw it. A stamp beyond
 * `clock(up) + roundTripAllowance` is dropped.
 */
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { TimeRequest } from '@/core/contracts/net';
import { spanText } from '@/core/spans';
import { chainHorizon } from '@/sim/orbit/conjunction';
import { releaseCopy } from './claims';
import { askedBy, scheduleTick } from './clock';
import { arrivalConcerns, dropClockIfEmpty, forkVessel, mayLeave, moveVesselToClock, ownSituation, planClock, rebind, settle, shipText, slowTo, touchClock, withdraw } from './clockPlan';
import type { UniverseCore } from './core';
import { repaceFrom } from './fates';
import { comeHome, mayComeHome, sendHome } from './homecoming';
import { joinDistance, toPassive } from './islands';
import { padHolds } from './pads';
import { TPS, byAccount, byVessel, msOf, ticksOf, type ClockRec, type PendingPrompt, type PilotRec, type ProposalRec, type TimeAnswer, type VesselRec } from './records';
import { screenAgainstClock, screenVessel } from './screening';
import { carryLimit, carryText, joinWait, partyOf } from './solid';
import { atLevers, forkLostMembers, handsOn, hasHands, seatPilot, strikeAcceptance } from './sessions';
import { timerKind } from './timers';

const refuse = (reason: string, alternativeTick?: number): TimeAnswer => (alternativeTick === undefined ? { ok: false, reason } : { ok: false, reason, alternativeTick });

/** The tick a request stamped `stamp` takes effect at (U7), or null when the stamp is beyond what the server accepts. */
export function effectiveTick(u: UniverseCore, clock: ClockRec, stamp: number): number | null {
  const schedule = scheduleTick(clock, u.up);
  if (stamp > schedule + ticksOf(u.rules.time.roundTripAllowance) * Math.max(1, clock.rate)) return null;
  return Math.min(schedule, Math.max(stamp, u.tickOf(clock)));
}

/** 26: at most `timeMessages` CHARGED time requests per account inside `timeMessageWindow` of up-time (`timeCharge`). */
function timeMessageAllowed(u: UniverseCore, accountId: string): boolean {
  const a = u.account(accountId);
  const windowMs = u.rules.limits.timeMessageWindow * 1000;
  a.timeMessageUpMs = a.timeMessageUpMs.filter((t) => u.up - t < windowMs);
  if (a.timeMessageUpMs.length >= u.rules.limits.timeMessages) return false;
  a.timeMessageUpMs.push(u.up);
  return true;
}

/**
 * WHAT THE REQUEST LIMIT COUNTS (review 3, finding 2; request universe-directory-55, F2: WHAT SLOWS OR STOPS TIME IS NEVER
 * REFUSED FOR RATE). The limit of 26 (`limits.timeMessages` in `timeMessageWindow`) protects OTHER PILOTS FROM A FLOOD OF
 * PROPOSALS and THE DIRECTORY FROM A FLOOD OF PLANS, so it counts what asks another pilot something (a link, a meeting, an
 * ask-to-advance, a rate proposal on a shared clock), what jumps (a jump, a warp-to), and what raises a rate. It never counts
 * - and never refuses - what slows or stops time: a lower rate, the rate in force again, a stop (1x), a hold, an answer
 * to a prompt, an unlink, a follow. AND THE LADDER CLIMBED KEY BY KEY IS ONE WALK: a raise above every rate the pilot asked
 * in the window (`AccountRec.timeClimb`, from its first raise) is not counted, so stepping from 1x to the top of the ladder
 * passes; a raise back to a rate already reached in that window is counted. One account's plans in a window are so at most
 * the ladder's length and the limit. The session layers (src/net/session) apply the same three classes from what they see of
 * the requests themselves.
 *   'free'   never counted, never refused;
 *   'climb'  not counted while it climbs above the window's top; counted otherwise;
 *   'count'  counted.
 */
export function timeCharge(u: UniverseCore, pilot: PilotRec, request: TimeRequest): 'free' | 'climb' | 'count' {
  switch (request.kind) {
    case 'reply':
      // (To accept an invitation is to jump.)
      return request.accept && u.pendingLinks.get(request.proposalId)?.invite ? 'count' : 'free';
    case 'unlink':
    case 'follow':
      return 'free';
    case 'hold':
      // A hold stops her time; leaving it raises her rate from 0 to 1 (a climb).
      return request.on ? 'free' : 'climb';
    case 'link':
    case 'meet':
    case 'askAdvance':
    case 'jumpToTick':
    case 'jumpToClock':
    case 'warpTo':
    case 'invite':
    case 'home':
      return 'count';
    case 'setRate': {
      const clock = pilot.clockId !== null ? u.clocks.get(pilot.clockId) : null;
      const asked = WARP_LEVELS[Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(request.warpIndex)))]!;
      if (!clock || asked <= clock.rate || (asked <= 1 && clock.rate <= 1)) return 'free';
      // A raise on a shared clock where she is bound is a proposal: it asks the others.
      if (clock.kind === 'shared' && clock.members.get(pilot.accountId)?.bound) return 'count';
      return 'climb';
    }
  }
}

/**
 * A COOLDOWN IS DROPPED WHEN IT IS READ PAST ITS TIME (review 3, finding 11; request -55, F11): an account kept a key per clock
 * and pilot it ever met (`advance:<group>`, `link:<pilot>`), each for ever. Every time request of the account
 * drops those whose time has come; what is left is bounded by what one window of requests can make.
 */
function dropLapsedCooldowns(u: UniverseCore, accountId: string): void {
  const a = u.accounts.get(accountId);
  if (!a || a.cooldowns.size === 0) return;
  let dropped = false;
  for (const [key, until] of [...a.cooldowns]) {
    if (until > u.up) continue;
    a.cooldowns.delete(key);
    dropped = true;
  }
  if (dropped) u.touch('account', accountId);
}

/** True when the request may go on under the limit of 26 (`timeCharge`); a counted request is put on the account's books. */
function chargeTime(u: UniverseCore, pilot: PilotRec, request: TimeRequest): boolean {
  const charge = timeCharge(u, pilot, request);
  if (charge === 'free') return true;
  if (charge === 'climb') {
    const a = u.account(pilot.accountId);
    const windowMs = u.rules.limits.timeMessageWindow * 1000;
    const asked = request.kind === 'setRate' ? WARP_LEVELS[Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(request.warpIndex)))]! : 1;
    const climb = a.timeClimb !== undefined && u.up - a.timeClimb.sinceUpMs < windowMs ? a.timeClimb : null;
    if (climb === null) {
      a.timeClimb = { sinceUpMs: u.up, top: asked };
      return true;
    }
    if (asked > climb.top) {
      climb.top = asked;
      return true;
    }
  }
  return timeMessageAllowed(u, pilot.accountId);
}

const linked = (u: UniverseCore, a: string, b: string): boolean => u.accountRec(a)?.links.has(b) === true && u.accountRec(b)?.links.has(a) === true;

/** Followers of `accountId` among the members of a clock: their acceptance of its proposals is automatic (U6). */
function followersOn(u: UniverseCore, clock: ClockRec, accountId: string): string[] {
  const out: string[] = [];
  for (const m of clock.members.values()) if (m.accountId !== accountId && u.accountRec(m.accountId)?.follow === accountId) out.push(m.accountId);
  return out;
}

/**
 * A pilot stops following (`to`: whom she follows from here, or nobody): an acceptance she had given ONLY BY
 * FOLLOWING ends with it (the second review's finding N1). The clock she sits on is looked at before the call
 * returns, and stops at the limit of her craft.
 */
function unfollowed(u: UniverseCore, pilot: PilotRec, to: string | null): void {
  const before = u.accountRec(pilot.accountId)?.follow ?? null;
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (before === null || before === to || !clock || !clock.members.get(pilot.accountId)?.byFollow) return;
  strikeAcceptance(u, clock, pilot.accountId);
}

/** The request in force on a clock is `author`'s: who has explicitly accepted it (5.2, carry limit). */
function setAccepted(u: UniverseCore, clock: ClockRec, author: string, others: Iterable<string> = []): void {
  // (In place: the set says what was added and deleted, and each is written ahead as a document of its own.)
  const accepting = [author, ...followersOn(u, clock, author), ...others];
  clock.acceptedBy.clear();
  for (const accountId of accepting) clock.acceptedBy.add(accountId);
  for (const m of clock.members.values()) m.accepted = clock.acceptedBy.has(m.accountId);
  markFollowers(u, clock, author);
  u.touchMembers(clock);
}

/**
 * Which acceptances of the request in force were given ONLY BY FOLLOWING its author (`MemberRec.byFollow`): a
 * follower is accepted without being asked (U6) and is never prompted, so the acceptance of a member who
 * follows the author is of that kind. It ends when she stops following (`sessions.strikeAcceptance`).
 */
function markFollowers(u: UniverseCore, clock: ClockRec, author: string): void {
  for (const m of clock.members.values()) {
    if (m.accepted && m.accountId !== author && u.accountRec(m.accountId)?.follow === author) m.byFollow = true;
    else delete m.byFollow;
  }
}

/**
 * 26, `limits.replanCpuBudget` (review 1, finding 11; lead decision F11): THE DIRECTORY'S CPU TIME ONE ACCOUNT'S
 * TIME REQUESTS MAY SPEND ON PLANNING inside every `timeMessageWindow`. Every time request of an account is
 * timed (`UniverseTimeSource.cpuMs`, handed in by whoever may read a clock; without it nothing is counted) and
 * what it took is on the account's books for one window. A request that WOULD PLAN (a rate above the one in
 * force, a warp-to, a jump, an ask-to-advance) while the books stand at the budget or above is answered
 * "Busy: try again in N s", N the seconds until enough has left the window; nothing is queued. A request that
 * slows the clock, stops it or holds is never refused for it (U7, U17: hold is always available).
 * So one account costs the thread, per window, at most the budget and the one plan that took it over.
 */
function cpuWait(u: UniverseCore, accountId: string): number {
  const a = u.account(accountId);
  const windowMs = u.rules.limits.timeMessageWindow * 1000;
  a.cpuSpent = a.cpuSpent.filter((s) => u.up - s.upMs < windowMs);
  let sum = 0;
  for (const s of a.cpuSpent) sum += s.ms;
  const budget = u.rules.limits.replanCpuBudget;
  if (sum < budget) return 0;
  // The up-time at which enough of the oldest has left the window.
  for (const s of a.cpuSpent) {
    sum -= s.ms;
    if (sum < budget) return Math.max(1, Math.ceil((s.upMs + windowMs - u.up) / 1000));
  }
  return Math.max(1, Math.ceil(windowMs / 1000));
}

/** True for a request that can make the directory plan: screen a trajectory, re-plan a clock at a higher rate. */
function wouldPlan(u: UniverseCore, accountId: string, request: TimeRequest): boolean {
  if (request.kind === 'warpTo' || request.kind === 'jumpToTick' || request.kind === 'jumpToClock' || request.kind === 'askAdvance' || request.kind === 'home') return true;
  if (request.kind === 'reply') return request.accept && u.pendingLinks.get(request.proposalId)?.invite === true;
  if (request.kind !== 'setRate') return false;
  const pilot = u.pilot(accountId);
  const clock = pilot && pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  const asked = WARP_LEVELS[Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(request.warpIndex)))]!;
  return asked > u.rules.time.physicsWarpMax && (!clock || asked > clock.rate);
}

/** The one entry: a `Time` message of a pilot. */
export function timeRequest(u: UniverseCore, accountId: string, stampTick: number, request: TimeRequest): TimeAnswer {
  const cpu = u.time.cpuMs ? u.time.cpuMs.bind(u.time) : null;
  if (cpu && wouldPlan(u, accountId, request)) {
    const wait = cpuWait(u, accountId);
    if (wait > 0) return refuse(`Busy: try again in ${wait} s`);
  }
  const before = cpu ? cpu() : 0;
  const answer = answerTimeRequest(u, accountId, stampTick, request);
  if (cpu) {
    const ms = cpu() - before;
    if (ms > 0) u.account(accountId).cpuSpent.push({ upMs: u.up, ms });
  }
  return answer;
}

function answerTimeRequest(u: UniverseCore, accountId: string, stampTick: number, request: TimeRequest): TimeAnswer {
  const pilot = u.pilot(accountId);
  if (!pilot) return refuse('No session');
  dropLapsedCooldowns(u, accountId);
  if (!chargeTime(u, pilot, request)) return refuse('Too many time requests: wait a moment');
  pilot.lastInputUpMs = u.up;
  switch (request.kind) {
    case 'link':
      return askLink(u, pilot, request.accountId);
    case 'unlink':
      return unlink(u, pilot, request.accountId);
    case 'follow':
      // 26: "a client cannot ... follow a player it is not linked with" (review 1, finding 7: a stranger set
      // follow, was kept through every rate change of the pilot it followed, and its situation capped that pilot).
      if (request.accountId !== null && !linked(u, accountId, request.accountId)) return refuse('You can follow only a pilot you are linked with');
      unfollowed(u, pilot, request.accountId);
      u.account(accountId).follow = request.accountId;
      return { ok: true };
    case 'reply': {
      const invited = request.accept ? u.pendingLinks.get(request.proposalId) : undefined;
      if (invited?.invite && invited.to === accountId) return acceptInvite(u, pilot, request.proposalId, invited, stampTick);
      return reply(u, pilot, request.proposalId, request.accept);
    }
    default:
      return moveInTime(u, pilot, stampTick, request);
  }
}

/** The requests about the pilot's own clock, from the seat. `invitedBy`: the pilot whose clock it jumps to has asked for it. */
function moveInTime(u: UniverseCore, pilot: PilotRec, stampTick: number, request: Exclude<TimeRequest, { kind: 'link' | 'unlink' | 'follow' | 'reply' }>, invitedBy: string | null = null): TimeAnswer {
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (!clock) return refuse('Not on a clock');
  if (request.kind === 'hold' && !request.on) return leaveHold(u, pilot);
  if (pilot.holding && request.kind !== 'home') return refuse('Holding: leave hold first');
  const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
  if (!rec) return refuse('No vessel');
  const tick = effectiveTick(u, clock, stampTick);
  if (tick === null) return refuse('The request is stamped ahead of the clock');
  pilot.lastStampedTick = tick;
  // 5.9: "there is no rails warp on a pad": waiting for a window is done by choosing the slot. A vehicle that
  // stands on its pad neither jumps, holds nor joins another clock (review 1, finding 9: the pad's interval is of
  // the clock it was booked on; a jump from the pad left the timetable behind and put two vehicles on one pad on
  // one clock). A rate request is answered as everywhere inside a launch range: 1x.
  const leavesPad = request.kind === 'jumpToTick' || request.kind === 'jumpToClock' || request.kind === 'hold' || request.kind === 'askAdvance';
  if (rec.pad !== null && leavesPad && !(request.kind === 'jumpToClock' && padRejoin(u, rec, clock, request.clockId))) return refuse('On the pad: there is no jump, hold or join from a pad. Launch first');
  // (Whoever flies the clock is at the levers.)
  if (request.kind !== 'invite' && request.kind !== 'meet' && !hasHands(pilot)) handsOn(u, pilot);
  switch (request.kind) {
    case 'setRate': {
      const index = Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(request.warpIndex)));
      return setRate(u, pilot, clock, rec, tick, WARP_LEVELS[index]!);
    }
    case 'warpTo':
      return warpTo(u, pilot, clock, rec, tick, request.tick);
    case 'jumpToTick':
      return jumpToTick(u, pilot, clock, rec, tick, request.tick);
    case 'jumpToClock':
      return jumpToClock(u, pilot, clock, rec, tick, request.clockId, invitedBy);
    case 'hold':
      return hold(u, pilot, clock, rec, tick);
    case 'home':
      return askHome(u, pilot, clock, rec, tick);
    case 'meet':
      return askMeet(u, pilot, clock, tick, request.accountId, request.atTick);
    case 'askAdvance':
      return askAdvance(u, pilot, clock, tick, request.vesselId);
    case 'invite':
      return askInvite(u, pilot, clock, tick, request.accountId);
  }
}

/**
 * A PILOT WHO STANDS ON HER PAD ON A CLOCK OF HER OWN (her island fell behind, the friend whose time she launched at warped on)
 * MAY GO TO A CLOCK THAT IS NOT BEHIND HER WHILE THE PAD IS BOOKED FOR HER THERE: she stands on it at that tick too, and
 * nobody else does.
 */
function padRejoin(u: UniverseCore, rec: VesselRec, clock: ClockRec, toClockId: string): boolean {
  if (clock.kind !== 'private' || clock.members.size !== 1) return false;
  const to = u.clocks.get(toClockId);
  return to !== undefined && u.tickOf(clock) <= u.tickOf(to) && padHolds(u, rec, u.tickOf(to));
}

/**
 * REVIEW 3, FINDING 1 (request -55, F1): A TIME REQUEST THAT IS REFUSED OR CHANGES NOTHING MOVES NOBODY. A pilot who asks
 * more than the rate of the clock she is on and does not hold (the live clock, a cohort, a guest's seat) is forked onto a
 * clock of her own (5.6, 5.2) - BUT ONLY WHEN HER OWN SITUATION ALLOWS MORE THAN THAT RATE: inside the launch range, too low
 * for the next level, under acceleration above the physics warp, the answer is the limit and she stays where she is (a warp
 * key on the pad took her off the live clock for good, its answer "1x, Inside the launch range"). Null: the fork goes on.
 */
function unchangedBy(u: UniverseCore, clock: ClockRec, rec: VesselRec, tick: number, factor: number): TimeAnswer | null {
  if (factor < clock.rate) return null;
  if (factor === clock.rate) return { ok: true, rate: clock.rate, clockId: clock.id };
  const own = ownSituation(u, clock, rec, tick);
  let would: number = WARP_LEVELS[0];
  for (const l of WARP_LEVELS) if (l <= Math.min(factor, own.cap)) would = l;
  if (would > clock.rate) return null;
  return { ok: true, rate: clock.rate, clockId: clock.id, ...(own.limitedBy !== null ? { reason: own.limitedBy.text } : {}) };
}

// ------------------------------------------------------------------------------------------ rate (U6)

/**
 * The guests of a private clock whose host changes its rate: every guest who has not set follow for the
 * host forks onto a private clock at the old rate (5.2). Refused when one of them cannot leave (U11): the
 * answer names it.
 */
function shedGuests(u: UniverseCore, clock: ClockRec, host: string, tick: number, oldRate: number): TimeAnswer | null {
  const guests = [...clock.members.values()].filter((m) => m.accountId !== host && !m.bound && u.accountRec(m.accountId)?.follow !== host);
  const vessels = [...new Set(guests.map((g) => g.vesselId))].sort();
  for (const id of vessels) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    const leave = mayLeave(u, rec, tick);
    if (!leave.ok) return refuse(`${u.callsignOf(guests.find((g) => g.vesselId === id)!.accountId)} cannot be left behind yet: ${leave.reason}`);
  }
  for (const id of vessels) {
    const rec = u.vessels.get(id);
    if (!rec) continue;
    const aboard = u.pilotsAboard(id).map((p) => p.accountId);
    const forked = forkVessel(u, rec, tick, Math.min(oldRate, u.rules.time.physicsWarpMax), aboard[0] ?? null);
    if (forked.ok) planClock(u, forked.clock, tick);
  }
  return null;
}

function setRate(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number, factor: number): TimeAnswer {
  const member = clock.members.get(pilot.accountId);
  if (!member) return refuse('Not a member of the clock');
  if (factor <= Math.max(1, clock.rate)) takeBack(u, pilot, clock);
  if (clock.kind === 'live' || clock.kind === 'cohort') {
    if (factor === 1) return { ok: true, rate: 1, clockId: clock.id };
    const still = unchangedBy(u, clock, rec, tick, factor);
    if (still) return still;
    const asked = askAboard(u, pilot, clock, rec, tick, { kind: 'rate', rate: factor, toTick: null });
    if (asked) return asked;
    // Warping on the live or a cohort clock forks a private clock (5.6).
    const forked = forkVessel(u, rec, tick, 1, pilot.accountId);
    if (!forked.ok) return refuse(forked.reason);
    return setRate(u, pilot, forked.clock, rec, tick, factor);
  }
  if (clock.kind === 'private') {
    if (clock.hostAccountId !== pilot.accountId) {
      const still = unchangedBy(u, clock, rec, tick, factor);
      if (still) return still;
      // A guest's rate request never binds anyone: the guest forks (5.2).
      const forked = forkVessel(u, rec, tick, clock.rate, pilot.accountId);
      if (!forked.ok) return refuse(forked.reason);
      return setRate(u, pilot, forked.clock, rec, tick, factor);
    }
    if (factor !== clock.requestedRate || factor !== clock.rate) {
      const shed = shedGuests(u, clock, pilot.accountId, tick, clock.rate);
      if (shed) return shed;
    }
    clock.requestedRate = factor;
    member.requestedRate = factor;
    clock.stopAtTick = null;
    setAccepted(u, clock, pilot.accountId);
    planClock(u, clock, tick);
    return { ok: true, rate: clock.rate, clockId: clock.id, ...(clock.rate < factor && clock.limitedBy ? { reason: clock.limitedBy.text } : {}) };
  }
  // A shared clock runs at the lowest request of its bound members.
  if (!member.bound) {
    const still = unchangedBy(u, clock, rec, tick, factor);
    if (still) return still;
    const forked = forkVessel(u, rec, tick, clock.rate, pilot.accountId);
    if (!forked.ok) return refuse(forked.reason);
    return setRate(u, pilot, forked.clock, rec, tick, factor);
  }
  if (factor <= 1 || factor <= clock.rate) {
    slowTo(u, clock, factor);
    planClock(u, clock, tick);
    return { ok: true, rate: clock.rate, clockId: clock.id };
  }
  return propose(u, pilot, clock, { kind: 'rate', rate: factor, toTick: null });
}

function warpTo(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number, toTick: number): TimeAnswer {
  if (toTick <= tick) return refuse('That time is not ahead');
  if (clock.kind !== 'private' || clock.hostAccountId !== pilot.accountId) {
    if (clock.kind === 'shared' && clock.members.get(pilot.accountId)?.bound) return propose(u, pilot, clock, { kind: 'advance', rate: null, toTick });
    const asked = clock.kind === 'live' || clock.kind === 'cohort' ? askAboard(u, pilot, clock, rec, tick, { kind: 'advance', rate: null, toTick }) : null;
    if (asked) return asked;
    const forked = forkVessel(u, rec, tick, 1, pilot.accountId);
    if (!forked.ok) return refuse(forked.reason);
    return warpTo(u, pilot, forked.clock, rec, tick, toTick);
  }
  const shed = shedGuests(u, clock, pilot.accountId, tick, clock.rate);
  if (shed) return shed;
  const top = WARP_LEVELS[WARP_LEVELS.length - 1]!;
  clock.requestedRate = top;
  clock.members.get(pilot.accountId)!.requestedRate = top;
  // Capped by the lead cap and the carry limit as every warp is (the plan stops there).
  clock.stopAtTick = toTick;
  setAccepted(u, clock, pilot.accountId);
  planClock(u, clock, tick);
  return { ok: true, rate: clock.rate, clockId: clock.id };
}

// ---------------------------------------------------------------------------------- proposals (U6, U9)

/** What is asked of the others: a rate, to warp to a tick, or to come home to the live clock. */
type WarpAsked = { kind: 'rate' | 'advance' | 'home'; rate: number | null; toTick: number | null };

/**
 * TWO PILOTS IN ONE SHIP LEAVE THE LIVE CLOCK BY THE WORD OF BOTH OR NOT AT ALL: the question is put while they are on it, and a
 * "no" leaves them there, solid to whoever is with them. Null: the pilot is alone in the ship.
 */
function askAboard(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number, what: WarpAsked): TimeAnswer | null {
  if (u.pilotsAboard(rec.id).length < 2) return null;
  const leave = mayLeave(u, rec, tick);
  return leave.ok ? propose(u, pilot, clock, what, rec.id) : refuse(leave.reason);
}

/** The way back: at once when she is alone in her ship, by the word of all when others sit in it. */
function askHome(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number): TimeAnswer {
  if (pilot.holding || u.pilotsAboard(rec.id).length < 2) return comeHome(u, pilot, clock, rec, tick);
  return mayComeHome(u, pilot, clock, rec, tick) ?? propose(u, pilot, clock, { kind: 'home', rate: null, toTick: null }, rec.id);
}

function propose(u: UniverseCore, pilot: PilotRec, clock: ClockRec, what: WarpAsked, ofVesselId: string | null = null): TimeAnswer {
  const t = u.rules.time;
  const a = u.account(pilot.accountId);
  if (clock.proposals.filter((p) => p.ofVesselId === ofVesselId).length >= t.openProposalsPerClock) return refuse('One of you has asked already: that question has to be answered first');
  const wait = a.lastProposalUpMs !== null ? a.lastProposalUpMs + t.proposalInterval * 1000 - u.up : 0;
  if (wait > 0) return refuse(`You asked a moment ago: you can ask again in ${spanText(wait / 1000)}`);
  a.lastProposalUpMs = u.up;
  const proposal: ProposalRec = {
    id: `p${u.nextNumber()}`,
    kind: what.kind,
    fromAccountId: pilot.accountId,
    fromCallsign: a.callsign,
    rate: what.rate,
    toTick: what.toTick,
    expiresUpMs: u.up + t.readyCheckTime * 1000,
    accepted: new Set(clock.members.has(pilot.accountId) ? [pilot.accountId, ...followersOn(u, clock, pilot.accountId)] : followersOn(u, clock, pilot.accountId)),
    declined: new Set(),
    forVesselId: null,
    ofVesselId,
  };
  clock.proposals.push(proposal);
  for (const m of askedBy(clock, proposal).sort(byAccount)) if (!proposal.accepted.has(m.accountId)) u.effect({ kind: 'prompt', accountId: m.accountId, proposalId: proposal.id, clockId: clock.id });
  u.arm(`proposal:${proposal.id}`, proposal.expiresUpMs, PROPOSAL_LAPSED, clock.id, proposal.id);
  tellProposals(u, clock, proposal);
  resolveProposal(u, clock.id, proposal.id, false);
  if (clock.proposals.includes(proposal)) {
    const names = askedBy(clock, proposal).filter((m) => !proposal.accepted.has(m.accountId)).map((m) => u.callsignOf(m.accountId));
    tellAsker(u, proposal, `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} asked: ${proposal.kind === 'home' ? 'you go home together' : 'the warp begins'} when they agree`);
  }
  return { ok: true, proposalId: proposal.id, clockId: pilot.clockId ?? clock.id };
}

/** Who asked the others to warp and then slows down does not ask any more. */
function takeBack(u: UniverseCore, pilot: PilotRec, clock: ClockRec): void {
  for (const p of clock.proposals.filter((x) => x.fromAccountId === pilot.accountId && x.forVesselId === null && x.kind !== 'home')) {
    const asked = askedBy(clock, p).map((m) => m.accountId);
    withdraw(u, clock, p, asked);
    tellAsker(u, p, `${asked.filter((a) => a !== pilot.accountId).map((a) => u.callsignOf(a)).join(', ')} is no longer asked to warp`);
  }
}

/** A pilot is at the levers again: what she asked or agreed to before she was away, and the others have answered since, is decided. */
export function questionsGoOn(u: UniverseCore, clock: ClockRec, accountId: string): void {
  for (const p of [...clock.proposals]) if (p.forVesselId === null && p.accepted.has(accountId)) resolveProposal(u, clock.id, p.id, false);
}

function tellAsker(u: UniverseCore, p: ProposalRec, text: string): void {
  u.effect({ kind: 'notice', accountIds: [p.fromAccountId], notice: 'info', text, vesselIds: [], untilUpMs: null });
}

/** The proposals of a clock changed. (Those of one ship are not told to everybody on the live clock: `clock.clockState`.) */
function tellProposals(u: UniverseCore, clock: ClockRec, p: ProposalRec): void {
  if (p.ofVesselId !== null) u.touch('clock', clock.id);
  else u.effect({ kind: 'clock', clockId: clock.id });
}

/**
 * IDLENESS IS NOT CONSENT AMONG STRANGERS (review 3, finding 5 (a); request -55, F5 (a): A PILOT's CLOCK MOVES ONLY BY HER OWN
 * WORD - decided against the letter of 5.2 / U6 / U9 as built, where every idle or disconnected decider did not block). An
 * unanswered member passes a proposal unasked only:
 *   - when she LINKED her clock with the asker by her own word (a standing permission) and is idle at her keys; never inside a
 *     reconnect grace (a socket lost a moment ago is no word);
 *   - when nobody is at the levers of her vessel (a lost link, or a page of hers in its menu), and the proposal is the clock's own
 *     (`forVessel` false): she does not ride along, she is forked off at her rate (U16, `sessions.forkLostMembers`), so her
 *     clock does not move.
 * Anybody else WAITS, and a proposal unanswered at its ready-check is refused; the asker is told his way on.
 */
function passesUnasked(u: UniverseCore, accountId: string, asker: string, forVessel: boolean): boolean {
  const p = u.pilots.get(accountId);
  if (!p) return true;
  if (!hasHands(p)) return !forVessel && p.vesselId !== null && !u.pilotsAboard(p.vesselId).some(hasHands);
  return linked(u, accountId, asker) && u.isIdle(accountId);
}

/** The asker of a proposal that lapsed unanswered is told who did not answer, and his way on (request -55, F5 (a)). */
function toldUnanswered(u: UniverseCore, proposal: ProposalRec, silent: readonly string[]): void {
  if (silent.length === 0) return;
  tellAsker(u, proposal, `${silent.map((a) => u.callsignOf(a)).join(', ')} did not answer${proposal.forVesselId === null ? `. To ${proposal.kind === 'home' ? 'go home' : 'warp'} without them, undock first` : ''}`);
}

/**
 * A proposal is decided when every bound member has accepted or passes it unasked (`passesUnasked`), or when its
 * ready-check ends. Idle acceptance is valid only up to the carry limit: an idle member's craft is not among those that
 * accepted.
 */
function resolveProposal(u: UniverseCore, clockId: string, proposalId: string, expired: boolean): void {
  const clock = u.clockOf(clockId);
  const proposal = clock?.proposals.find((p) => p.id === proposalId);
  if (!clock || !proposal) return;
  const asked = askedBy(clock, proposal);
  const declined = asked.filter((m) => proposal.declined.has(m.accountId));
  // (The word of a pilot who is away counts when she is back: nobody is taken through time in a menu.)
  const agrees = (accountId: string): boolean => proposal.accepted.has(accountId) && atLevers(u, accountId);
  const waiting = asked.filter((m) => !agrees(m.accountId) && !proposal.declined.has(m.accountId) && !passesUnasked(u, m.accountId, proposal.fromAccountId, false));
  if (declined.length === 0 && waiting.length > 0 && !expired) return;
  clock.proposals = clock.proposals.filter((p) => p !== proposal);
  u.disarm(`proposal:${proposal.id}`);
  tellProposals(u, clock, proposal);
  for (const m of asked) tellPrompts(u, m.accountId, proposal.id);
  // (Their ship is gone, or the asker is.)
  if (!asked.some((m) => m.accountId === proposal.fromAccountId)) return;
  if (declined.length > 0) return tellAsker(u, proposal, `${declined.map((m) => u.callsignOf(m.accountId)).join(', ')} said no to ${proposal.kind === 'home' ? 'going home' : 'the warp'}`);
  if (waiting.length > 0) return toldUnanswered(u, proposal, waiting.map((m) => m.accountId).filter((a) => a !== proposal.fromAccountId));
  // (A warp to a time that is behind them has no end.)
  if (proposal.toTick !== null && proposal.toTick <= u.tickOf(clock)) {
    return u.effect({ kind: 'notice', accountIds: asked.map((m) => m.accountId).sort(), notice: 'info', text: 'No warp: the time it was to end at has passed', vesselIds: [], untilUpMs: null });
  }
  const rec = proposal.ofVesselId !== null ? u.vessel(proposal.ofVesselId) : null;
  if (proposal.kind === 'home') {
    const asker = u.pilots.get(proposal.fromAccountId);
    const answer = rec && asker ? comeHome(u, asker, clock, rec, u.tickOf(clock)) : refuse('The ship is gone');
    if (!answer.ok) u.effect({ kind: 'notice', accountIds: asked.map((m) => m.accountId).sort(), notice: 'info', text: `Not home yet: ${answer.reason ?? ''}`, vesselIds: [], untilUpMs: null });
    return;
  }
  const forked = rec ? forkVessel(u, rec, u.tickOf(clock), 1, proposal.fromAccountId) : { ok: true as const, clock };
  // (Guests were not asked: they stay at the time they are in, as when the host of a clock warps.)
  const kept = forked.ok ? shedGuests(u, forked.clock, proposal.fromAccountId, u.tickOf(forked.clock), forked.clock.rate) : refuse(forked.reason);
  if (!forked.ok || kept) return tellAsker(u, proposal, kept?.reason ?? 'No warp now');
  const target = forked.clock;
  // (Who agrees is not being pestered: the next level may be asked for at once.)
  u.account(proposal.fromAccountId).lastProposalUpMs = null;
  setAccepted(u, target, proposal.fromAccountId, proposal.accepted);
  const rate = proposal.rate ?? WARP_LEVELS[WARP_LEVELS.length - 1]!;
  for (const m of target.members.values()) if (m.bound) m.requestedRate = rate;
  target.requestedRate = rate;
  target.stopAtTick = proposal.toTick;
  // U16: a disconnected member in a vessel of its own does not ride along: it is forked when the others run on.
  forkLostMembers(u, target);
  if (u.clocks.has(target.id)) planClock(u, target);
}

function reply(u: UniverseCore, pilot: PilotRec, proposalId: string, accept: boolean): TimeAnswer {
  const pendingLink = u.pendingLinks.get(proposalId);
  if (pendingLink && pendingLink.to === pilot.accountId) {
    u.pendingLinks.delete(proposalId);
    u.disarm(`link:${proposalId}`);
    tellPrompts(u, pendingLink.to, proposalId);
    if (!accept) {
      promptEnded(u, pendingLink.from, pendingLink.to, pendingLink.invite === true);
      return { ok: true };
    }
    return pendingLink.meetTick === null ? completeLink(u, pendingLink.from, pendingLink.to) : acceptMeet(u, pendingLink.from, pendingLink.to, pendingLink.meetTick);
  }
  for (const clock of u.clocks.values()) {
    const proposal = clock.proposals.find((p) => p.id === proposalId);
    if (!proposal) continue;
    const visitor = proposal.forVesselId !== null;
    if (!askedBy(clock, proposal).some((m) => m.accountId === pilot.accountId) && !(visitor && clock.hostAccountId === pilot.accountId)) return refuse('That question is not put to you any more');
    if (accept) proposal.accepted.add(pilot.accountId);
    else proposal.declined.add(pilot.accountId);
    if (visitor) resolveAdvance(u, clock.id, proposalId, false);
    else resolveProposal(u, clock.id, proposalId, false);
    return { ok: true, clockId: clock.id };
  }
  return refuse('No such proposal');
}

// --------------------------------------------------------------------------------- jump (U8, U10, U17)

/**
 * NOBODY IS CARRIED THROUGH TIME BY ANOTHER PILOT'S JUMP: those who sit in a ship that is docked to this one and have not agreed
 * to the jump of `accountIds` (who follows one of them has).
 */
export function dockedWith(u: UniverseCore, rec: VesselRec, accountIds: readonly string[]): PilotRec[] {
  return u.pilotsAboard(rec.id).filter((p) => p.connected && !accountIds.includes(p.accountId) && !accountIds.includes(u.accountRec(p.accountId)?.follow ?? ''));
}

/** A check of a jump of one coasting vessel from `fromTick` to `toTick` (U8): the reason it is refused and the latest clean tick, or null. `carries` false: whose craft go along is judged by the caller. */
export function jumpRefusal(u: UniverseCore, rec: VesselRec, accountIds: readonly string[], fromTick: number, toTick: number, carries = true): TimeAnswer | null {
  const t = u.rules.time;
  if (rec.integrated || rec.inContact || rec.softCapture) return refuse('Only a coasting vessel can jump');
  const cap = u.liveTick() + ticksOf(t.leadCap);
  if (toTick > cap) return refuse('Past the lead cap', cap);
  // The carry limit: craft aboard whose owner has not made or accepted this request.
  const accepting = new Set<string>();
  for (const a of accountIds) {
    accepting.add(a);
    for (const other of u.accounts.values()) if (other.follow === a) accepting.add(other.id);
  }
  const docked = dockedWith(u, rec, accountIds).map((p) => u.callsignOf(p.accountId));
  if (docked.length > 0) return refuse(`${docked.join(' and ')} ${docked.length > 1 ? 'are' : 'is'} docked to you: undock first`);
  let carry: number | null = null;
  const unasked: string[] = [];
  for (const c of carries ? rec.crafts : []) {
    if (c.ownerId === null || accepting.has(c.ownerId)) continue;
    const at = u.liveTick() + u.advancePolicyTicks(c);
    if (toTick > at) unasked.push(c.ownerId);
    if (carry === null || at < carry) carry = at;
  }
  if (carry !== null && toTick > carry) return refuse(carryText(u, { vesselIds: [rec.id], accountIds: unasked }), Math.max(fromTick, carry));
  if (rec.landed) return null;
  const lookahead = ticksOf(t.jumpArrivalLookahead);
  const chain = u.chainOf(rec, toTick + lookahead);
  if (!chain) return refuse('No trajectory');
  const horizon = chainHorizon(chain);
  const lead = ticksOf(t.jumpAlternativeLead);
  if (horizon.kind === 'tick' && horizon.tick <= toTick) return refuse('The jump would pass the atmosphere or the ground', Math.max(fromTick, horizon.tick - lead));
  if (chain.endTick < toTick) return refuse('Not computed this far ahead', Math.max(fromTick, chain.endTick));
  const exempt = new Set<string>();
  for (const a of accountIds) for (const p of partyOf(u, a)) exempt.add(p);
  const clock = rec.clockId !== null ? u.clockOf(rec.clockId) ?? null : null;
  // U10: every encounter of the interval. The alternative is the latest tick the arrival rule below itself
  // accepts: `jumpAlternativeLead` before the first tick at which an arrival would be too close to it.
  const way = screenVessel(u, rec, null, exempt, fromTick, toTick, t.encounterMargin);
  if (way.hits[0]) return refuse(`An encounter with ${shipText(u, way.hits[0].id)} lies on the way`, Math.max(fromTick, way.hits[0].tick - lookahead - lead));
  if (way.computedTo < toTick) return refuse('Not computed this far ahead', Math.max(fromTick, way.computedTo));
  // The arrival: no approach inside Ra + Rb + clearance in the look-ahead after it.
  const end = Math.min(toTick + lookahead, chain.endTick);
  const arrival = screenVessel(u, rec, null, exempt, toTick, end, t.jumpArrivalClearance);
  if (arrival.hits[0]) return refuse(`The arrival would pass ${shipText(u, arrival.hits[0].id)} too closely`, Math.max(fromTick, arrival.hits[0].tick - lookahead - lead));
  void clock;
  return null;
}

/**
 * The chained jump of U8: "jump, pass at 1x, jump". The legs that take a coasting vessel from `fromTick`
 * to `toTick` through every encounter on the way: jump to the latest clean tick before each encounter,
 * pass it at 1x until `encounterLeadTime` after it, and jump on. Null when a leg cannot be made (a horizon,
 * a cap, the arrival itself).
 */
export function planChainedJump(u: UniverseCore, rec: VesselRec, accountIds: readonly string[], fromTick: number, toTick: number, maxLegs = 16): { kind: 'jump' | 'pass'; fromTick: number; toTick: number }[] | null {
  const legs: { kind: 'jump' | 'pass'; fromTick: number; toTick: number }[] = [];
  const lead = ticksOf(u.rules.time.jumpAlternativeLead);
  let at = fromTick;
  for (let i = 0; i < maxLegs; i++) {
    const refusal = jumpRefusal(u, rec, accountIds, at, toTick);
    if (!refusal) {
      legs.push({ kind: 'jump', fromTick: at, toTick });
      return legs;
    }
    if (refusal.alternativeTick === undefined || !/encounter|closely/.test(refusal.reason ?? '')) return null;
    const clean = refusal.alternativeTick;
    if (clean > at) legs.push({ kind: 'jump', fromTick: at, toTick: clean });
    // Pass the encounter at 1x: from the clean tick to `encounterLeadTime` past the closest approach.
    const passEnd = clean + ticksOf(u.rules.time.jumpArrivalLookahead) + lead + ticksOf(u.rules.time.encounterLeadTime);
    if (passEnd >= toTick) {
      legs.push({ kind: 'pass', fromTick: Math.max(at, clean), toTick });
      return legs;
    }
    legs.push({ kind: 'pass', fromTick: Math.max(at, clean), toTick: passEnd });
    at = passEnd;
  }
  return null;
}

/**
 * U4, U8: A RESERVATION DOES NOT TRAVEL THROUGH A JUMP. The islands of a clock that is about to jump (its
 * host's jump, an advance for a visitor) part from their copies at the tick they leave: an uncommitted
 * reservation ends there, as a journaled release, and the vessel is exactly as it was. A grant was made for
 * the island's tick inside the solid window and the carry limit (U2, 5.2); the tick the island lands at is
 * another one, and what is solid and near there is admitted and reserved afresh under the window of THAT
 * tick. (Otherwise a stranger reserves a parked ship at +0, jumps on a clock of its own and commits where it
 * lands: the ship's head is then wherever the stranger went, past `liveTick + advanceLimit`.)
 */
function leaveCopies(u: UniverseCore, clock: ClockRec): void {
  // (By island id: the releases are journaled inputs of the islands, told in the order they are made, and the order
  // the islands were opened in is not what a restored directory holds. Found by the island fuzzer's restore lane, seed 886.)
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (island.clockId !== clock.id || island.dissolved) continue;
    for (const copy of [...island.copies.values()].sort(byVessel)) releaseCopy(u, island, copy.vesselId, 'parted');
  }
}

function jumpToTick(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number, toTick: number): TimeAnswer {
  if (toTick <= tick) return refuse('A jump goes forward only');
  const refusal = jumpRefusal(u, rec, [pilot.accountId], tick, toTick);
  if (refusal) return refusal;
  let target = clock;
  if (clock.kind !== 'private' || clock.hostAccountId !== pilot.accountId) {
    const forked = forkVessel(u, rec, tick, 1, pilot.accountId);
    if (!forked.ok) return refuse(forked.reason);
    target = forked.clock;
  } else {
    // The clock jumps: every vessel a pilot stays aboard of on it must be able to (U8: a clock whose vessels are all quiescent).
    const staying = [...clock.members.values()].filter((m) => m.accountId === pilot.accountId || m.bound || u.accountRec(m.accountId)?.follow === pilot.accountId);
    for (const id of [...new Set(staying.map((m) => m.vesselId))].sort()) {
      const other = u.vessels.get(id);
      if (!other || other === rec) continue;
      const blocked = jumpRefusal(u, other, staying.map((m) => m.accountId), tick, toTick);
      if (blocked) return refuse(`${shipText(u, id)} cannot make the jump: ${blocked.reason}`, blocked.alternativeTick);
    }
    // WHAT THE JUMP LEAVES BEHIND (U11, U10, U8; the island fuzzer's seeds 2321 and 2430). The vessels of the clock
    // that nobody stays aboard of do not jump with it (`repaceFrom` below: a ship the island claimed, a ship that
    // flies on without its pilot): they go on from this tick as what they are, and are solid for the clock again
    // when it lands. The jumper LEAVES them and ARRIVES beside them, and is screened against each as against any
    // other vessel: no encounter on the way, no arrival inside the clearance. (`jumpRefusal` screens against the
    // passive vessels only, and these are not passive until the jump has been made: a pilot whose ship stood
    // INSIDE a ship the range was clearing it from jumped half a minute ahead, landed inside it again, and the
    // 30 s of U5 began anew, as often as he jumped.)
    if (!rec.landed) {
      const t = u.rules.time;
      const jumping = new Set<string>([rec.id, ...staying.map((m) => m.vesselId)]);
      const exempt = new Set<string>();
      for (const a of staying) for (const p of partyOf(u, a.accountId)) exempt.add(p);
      const lookahead = ticksOf(t.jumpArrivalLookahead);
      const alternative = (hitTick: number): number => Math.max(tick, hitTick - lookahead - ticksOf(t.jumpAlternativeLead));
      // (Of what the clock leaves alone: its own vessels that do not jump, and THE COPIES ITS ISLANDS HAVE RESERVED,
      // which `leaveCopies` releases at this tick: `jumpRefusal` screens no reserved vessel, the jumper's own
      // included. Every other passive vessel was screened there, under its own rules.)
      const left = (h: { id: string }): boolean => {
        if (jumping.has(h.id)) return false;
        const other = u.vessels.get(h.id);
        return clock.vessels.has(h.id) || (other !== undefined && other.status === 'passive' && other.reservation?.clockId === clock.id);
      };
      const first = (from: number, to: number, margin: number): { id: string; tick: number } | undefined =>
        [...screenAgainstClock(u, rec, clock, exempt, from, to, margin).hits, ...screenVessel(u, rec, clock, exempt, from, to, margin).hits].filter(left).sort((a, b) => a.tick - b.tick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      const way = first(tick, toTick, t.encounterMargin);
      if (way) return refuse(`An encounter with ${shipText(u, way.id)} lies on the way`, alternative(way.tick));
      const arrival = first(toTick, toTick + lookahead, t.jumpArrivalClearance);
      if (arrival) return refuse(`The arrival would pass ${shipText(u, arrival.id)} too closely`, alternative(arrival.tick));
    }
    const shed = shedGuests(u, clock, pilot.accountId, tick, Math.min(clock.rate, 1));
    if (shed) return shed;
    // What the clock merely paced does not jump with it (5.1), and neither does what its islands had reserved.
    leaveCopies(u, clock);
    repaceFrom(u, clock);
  }
  setAccepted(u, target, pilot.accountId);
  slowTo(u, target, 1);
  target.stopAtTick = null;
  // Every vessel that is still on the clock lands at the tick, on its own coast; each arrives beside
  // whatever is there (U5 treats it as the later arrival).
  for (const id of [...target.vessels].sort()) {
    const other = u.vessels.get(id);
    if (!other || other.status === 'passive' || other.status === 'tombstone') continue;
    settle(u, other, toTick);
    other.committedUpMs = u.up;
  }
  settle(u, rec, toTick);
  rec.committedUpMs = u.up;
  planClock(u, target, toTick);
  u.writeRow(rec);
  return { ok: true, clockId: target.id };
}

function jumpToClock(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number, clockId: string, invitedBy: string | null): TimeAnswer {
  const to = u.clockOf(clockId);
  if (!to) return refuse('Nobody is on that clock any more');
  if (to === clock) return refuse('You are on that clock already');
  const toTick = u.tickOf(to);
  if (toTick < tick) return refuse(to.kind === 'live' ? 'The live clock is behind you: go home to it from the ground or from a stable orbit' : 'They are behind you: invite them, or go home to the live clock');
  const party = invitedBy !== null || [...to.members.keys()].some((m) => linked(u, m, pilot.accountId));
  const a = u.account(pilot.accountId);
  if (!party) {
    const wait = joinWait(u, pilot.accountId);
    if (wait !== null) return refuse(wait);
  }
  if (to.proposals.some((p) => p.kind === 'advance' && p.forVesselId !== null)) return refuse('That group is answering another visitor');
  if (toTick > tick) {
    const refusal = jumpRefusal(u, rec, [pilot.accountId], tick, toTick);
    if (refusal) return refusal;
  } else if ((rec.integrated || rec.inContact || rec.softCapture) && toTick < tick) return refuse('Only a coasting vessel can jump');
  // (REVIEW 3, FINDING 1: A JOIN AT THE TICK SHE STANDS AT IS NO JUMP - the reverse of a fork, which leaves under thrust too
  // (U11): what can stop it is what stops a departure, `mayLeave`, and the arrival's checks below. A pilot on a clock of her
  // own level with the live clock goes back to it whatever she is doing.)
  // U8: not onto another pilot's clock inside the join distance of an attended vessel whose pilot is not linked with the jumper.
  // (By id: of several such vessels the refusal names the same one whatever order they came onto the clock.)
  // (A VEHICLE THAT GOES BACK FROM ITS PAD TO THE CLOCK ITS PAD's INTERVAL IS OF arrives nowhere: it stands where its booking
  // puts it, beside the next pad's vehicle as before it left - review 3, finding 1.)
  const home = rec.pad !== null && padRejoin(u, rec, clock, clockId);
  for (const id of home ? [] : [...to.vessels].sort()) {
    const other = u.vessels.get(id);
    if (!other || other.status !== 'attended') continue;
    if (u.pilotsAboard(id).every((p) => p.accountId === invitedBy || linked(u, p.accountId, pilot.accountId))) continue;
    settleProbe(u, rec, toTick);
    const sep = u.separation(rec, other, Math.max(toTick, other.headTick));
    if (sep && sep.distance - rec.radius - other.radius <= joinDistance(u, sep.closingSpeed)) return refuse(`You would arrive right beside ${shipText(u, id)}: its pilot has to invite you`);
  }
  // U8: "refused ... when a ballistic screening of the arrival predicts an approach inside Ra + Rb + 50 m in the
  // next 30 s"; 5.6: "nothing ... arrives on a collision course". THE ARRIVAL ON ANOTHER CLOCK IS SCREENED AGAINST
  // THE VESSELS OF THAT CLOCK, attended and unattended, coasting or not, also when the two clocks are level
  // (review 1, finding 5: `jumpRefusal` screens passive vessels only, and the join distance is a distance, not a
  // course: a jump arrived 1,504 m from an attended ship, closing at 150 m/s, ten seconds from it).
  if (!rec.landed) {
    const t = u.rules.time;
    const exempt = new Set<string>();
    for (const p of u.pilotsAboard(rec.id)) for (const x of partyOf(u, p.accountId)) exempt.add(x);
    const arrival = screenAgainstClock(u, rec, to, exempt, toTick, toTick + ticksOf(t.jumpArrivalLookahead), t.jumpArrivalClearance);
    if (arrival.hits[0]) return refuse(`The arrival would pass ${shipText(u, arrival.hits[0].id)} too closely`);
  }
  const leave = mayLeave(u, rec, tick);
  if (!leave.ok) return refuse(leave.reason);
  if (clock.kind === 'private' && clock.hostAccountId === pilot.accountId) {
    const shed = shedGuests(u, clock, pilot.accountId, tick, Math.min(clock.rate, 1));
    if (shed) return shed;
    repaceFrom(u, clock);
  }
  settle(u, rec, toTick);
  rec.committedUpMs = u.up;
  // (Told to those it concerns, not to every member of the clock: review 3, finding 10.)
  const arrivals = arrivalConcerns(u, rec, to, toTick);
  if (invitedBy !== null && !arrivals.includes(invitedBy)) arrivals.push(invitedBy);
  moveVesselToClock(u, rec, to, toTick, true);
  if (!party) a.cooldowns.set('join', u.up + u.rules.time.joinCooldown * 1000);
  if (to.kind !== 'live' && to.kind !== 'cohort') planClock(u, to);
  if (arrivals.length > 0) u.effect({ kind: 'notice', accountIds: arrivals, notice: 'arrival', text: `${u.callsignOf(pilot.accountId)} has joined your time`, vesselIds: [rec.id], untilUpMs: u.up + u.rules.time.departureNoticeTime * 1000 });
  return { ok: true, clockId: to.id };
}

/** Make sure the coast of `rec` is computed at `tick` (a probe: nothing is committed). */
function settleProbe(u: UniverseCore, rec: VesselRec, tick: number): void {
  if (!rec.landed) u.chainOf(rec, tick);
}

// ------------------------------------------------------------------------------------------- hold (U8)

function hold(u: UniverseCore, pilot: PilotRec, clock: ClockRec, rec: VesselRec, tick: number): TimeAnswer {
  if (rec.integrated || rec.inContact || rec.softCapture) return refuse('Only a coasting vessel can hold');
  if (u.pilotsAboard(rec.id).length > 1) return refuse('Other pilots are aboard: hold is for a vessel of one pilot');
  let own = clock;
  if (clock.kind !== 'private' || clock.hostAccountId !== pilot.accountId) {
    const forked = forkVessel(u, rec, tick, 1, pilot.accountId);
    if (!forked.ok) return refuse(forked.reason);
    own = forked.clock;
  } else {
    const shed = shedGuests(u, clock, pilot.accountId, tick, Math.min(clock.rate, 1));
    if (shed) return shed;
  }
  // Rate 0: the pilot stays seated while the vessel is, for every purpose, passive.
  own.requestedRate = 0;
  own.members.get(pilot.accountId)!.requestedRate = 0;
  own.stopAtTick = null;
  planClock(u, own, tick);
  // (U8: at hold the vessel is, for every purpose, passive.)
  if (rec.status === 'cruising') {
    // A cruising vessel is the directory's already: it becomes passive at the tick.
    settle(u, rec, tick);
    rec.status = 'attended';
  }
  pilot.holding = true;
  own.vessels.delete(rec.id);
  if (rec.islandId !== null) toPassive(u, rec.id, true);
  else {
    rec.status = 'passive';
    rec.clockId = null;
    u.passiveCount++;
    u.indexPassive(rec);
    u.writeRow(rec);
  }
  repaceFrom(u, own);
  touchClock(u, own);
  return { ok: true, rate: 0, clockId: own.id };
}

function leaveHold(u: UniverseCore, pilot: PilotRec): TimeAnswer {
  if (!pilot.holding || pilot.vesselId === null) return refuse('Not holding');
  const rec = u.vessel(pilot.vesselId);
  const old = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (!rec) return refuse('The vessel is gone');
  // REVIEW 3, FINDING 7 (request -55, F7): LEAVING HOLD CHANGES NOTHING UNTIL THE SEAT IS GIVEN. What `seatPilot` would refuse
  // is refused here first, while she still holds on her clock (the hold and the clock were ended before, and a refusal then
  // left her seated on no clock). Her own vessel under another id (a dock it went into) is the vessel she sits in.
  if (rec.status === 'tombstone') return refuse('The vessel is gone');
  if (!rec.crafts.some((c) => c.ownerId === pilot.accountId && c.command)) return refuse('Not a craft of this account with a command part');
  if (u.busy.has(rec.id)) return refuse(`A ${u.busy.get(rec.id)} of the vessel is in progress`);
  if (rec.reservation !== null && !rec.reservation.committed) return refuse('Another island holds the vessel reserved');
  if (rec.id !== pilot.vesselId) {
    pilot.vesselId = rec.id;
    const m = old?.members.get(pilot.accountId);
    if (m) m.vesselId = rec.id;
  }
  pilot.holding = false;
  if (old) {
    old.members.delete(pilot.accountId);
    dropClockIfEmpty(u, old);
  }
  pilot.clockId = null;
  const seat = seatPilot(u, pilot, rec, null);
  return seat.ok ? { ok: true, clockId: seat.clockId } : refuse(seat.reason);
}

// -------------------------------------------------------------------------------- link, meet (U8, 5.5)

/**
 * 26: "a client cannot ... prompt its pilots continuously" (review 1, finding 14: a stranger's link and meet
 * requests were bounded only by the six time messages per ten seconds: 36 prompts a minute reached any pilot,
 * six open at a time). ONE OPEN LINK OR MEET REQUEST PER PAIR, whoever of the two asked; and after a request
 * was refused or lapsed unanswered the same account may ask the same pilot again after
 * `time.linkRetryInterval` (as U9 has it for an advance). An accepted request leaves no wait.
 */
function mayPrompt(u: UniverseCore, from: string, to: string): TimeAnswer | null {
  for (const p of u.pendingLinks.values()) {
    if (p.from === from && p.to === to) return refuse('Your request to that pilot is open: wait for the answer');
    if (p.from === to && p.to === from) return refuse('That pilot has asked you: answer the request');
  }
  const until = u.account(from).cooldowns.get(`link:${to}`);
  if (until !== undefined && until > u.up) return refuse(`That pilot did not accept: you may ask again in ${Math.ceil((until - u.up) / 1000)} s`);
  return null;
}

/** A link or meet request ended without being accepted (declined, or lapsed): the retry interval of the pair begins. */
function promptEnded(u: UniverseCore, from: string, to: string, invite: boolean): void {
  u.account(from).cooldowns.set(`link:${to}`, u.up + (invite ? u.rules.time.inviteRetryInterval : u.rules.time.linkRetryInterval) * 1000);
  u.touch('account', from);
  if (invite) u.effect({ kind: 'notice', accountIds: [from], notice: 'invite', text: `${u.callsignOf(to)} did not take your invitation`, vesselIds: [], untilUpMs: null });
}

/** The open prompts of an account have changed: it is told the list as it stands. */
function tellPrompts(u: UniverseCore, accountId: string, proposalId: string): void {
  u.effect({ kind: 'prompt', accountId, proposalId, clockId: '' });
}

/** The ready-check of a proposal, of an advance and of a link or meet request ran out. */
const PROPOSAL_LAPSED = timerKind('proposalLapsed', (u, clockId: string, proposalId: string) => resolveProposal(u, clockId, proposalId, true), false);
const ADVANCE_LAPSED = timerKind('advanceLapsed', (u, groupId: string, proposalId: string) => resolveAdvance(u, groupId, proposalId, true), false);
const PROMPT_LAPSED = timerKind('promptLapsed', (u, id: string, from: string, to: string) => {
  const open = u.pendingLinks.get(id);
  if (!open) return;
  u.pendingLinks.delete(id);
  promptEnded(u, from, to, open.invite === true);
  tellPrompts(u, to, id);
}, false);

/** Open a prompt of `from` to `to`: it lapses after the ready-check time, an invitation after its own. */
function openPrompt(u: UniverseCore, id: string, from: string, to: string, meetTick: number | null, clockId: string, invite = false): void {
  const untilUpMs = u.up + (invite ? u.rules.time.inviteTime : u.rules.time.readyCheckTime) * 1000;
  u.pendingLinks.set(id, { from, to, meetTick, untilUpMs, ...(invite ? { invite: true as const } : {}) });
  u.arm(`link:${id}`, untilUpMs, PROMPT_LAPSED, id, from, to);
  u.effect({ kind: 'prompt', accountId: to, proposalId: id, clockId });
}

function askLink(u: UniverseCore, pilot: PilotRec, other: string): TimeAnswer {
  if (other === pilot.accountId || !u.pilots.has(other)) return refuse('No such pilot');
  if (linked(u, pilot.accountId, other)) return { ok: true };
  const no = mayPrompt(u, pilot.accountId, other);
  if (no) return no;
  const id = `l${u.nextNumber()}`;
  openPrompt(u, id, pilot.accountId, other, null, pilot.clockId ?? '');
  return { ok: true, proposalId: id };
}

/** Ask a pilot who is behind to come to the asker's time. Nobody is moved but the one who accepts. */
function askInvite(u: UniverseCore, pilot: PilotRec, clock: ClockRec, tick: number, other: string): TimeAnswer {
  const op = u.pilots.get(other);
  if (!op || !op.connected || other === pilot.accountId) return refuse('That pilot is not online');
  const name = u.callsignOf(other);
  const theirs = op.clockId !== null ? u.clockOf(op.clockId) : null;
  if (!theirs || op.vesselId === null) return refuse(`${name} is not flying`);
  if (theirs === clock) return refuse(`${name} is at your time already`);
  if (u.tickOf(theirs) > tick) return refuse(`${name} is ahead of you: join them instead`);
  const no = mayPrompt(u, pilot.accountId, other);
  if (no) return no;
  const id = `i${u.nextNumber()}`;
  openPrompt(u, id, pilot.accountId, other, null, clock.id, true);
  return { ok: true, proposalId: id };
}

/** An invitation is accepted: a jump to the clock the inviter is on now. One that cannot be made yet leaves the invitation open. */
function acceptInvite(u: UniverseCore, pilot: PilotRec, id: string, invited: PendingPrompt, stampTick: number): TimeAnswer {
  const host = u.pilots.get(invited.from);
  const clockId = host?.vesselId != null ? host.clockId : null;
  if (clockId === null) return refuse(`${u.callsignOf(invited.from)} is not flying any more`);
  const answer = moveInTime(u, pilot, stampTick, { kind: 'jumpToClock', clockId }, invited.from);
  if (!answer.ok) {
    // (Told once: the inviter knows then that somebody is trying.)
    if (!invited.refusedTold) {
      u.pendingLinks.set(id, { ...invited, refusedTold: true });
      u.effect({ kind: 'notice', accountIds: [invited.from], notice: 'invite', text: `${u.callsignOf(pilot.accountId)} wants to join you and cannot yet. They were told: "${answer.reason ?? 'not now'}"`, vesselIds: [], untilUpMs: null });
    }
    return answer;
  }
  u.pendingLinks.delete(id);
  u.disarm(`link:${id}`);
  tellPrompts(u, pilot.accountId, id);
  return answer;
}

/** A link is an owner's word that a friend may take his craft along: made or ended, the clocks of both are looked at again. */
function carryAgain(u: UniverseCore, ...accountIds: string[]): void {
  for (const id of accountIds) {
    const clockId = u.pilot(id)?.clockId ?? null;
    if (clockId !== null) u.carryLooks.add(clockId);
  }
}

/** Two pilots are linked: a party. On one clock they are bound from now on (a shared clock). */
export function completeLink(u: UniverseCore, a: string, b: string): TimeAnswer {
  u.account(a).links.add(b);
  u.account(b).links.add(a);
  carryAgain(u, a, b);
  const pa = u.pilot(a);
  const pb = u.pilot(b);
  if (pa && pb && pa.clockId !== null && pa.clockId === pb.clockId) {
    const clock = u.clockOf(pa.clockId);
    if (clock) {
      rebind(u, clock);
      planClock(u, clock);
      u.effect({ kind: 'clock', clockId: clock.id });
    }
  }
  return { ok: true };
}

function unlink(u: UniverseCore, pilot: PilotRec, other: string): TimeAnswer {
  // NOTHING A CLIENT CAN ASK MAKES A RECORD THAT NEVER GOES (review 3, finding 11; request -55, F11): an unlink of a name that
  // is no account is refused and makes nothing - `account(name)` made an account record of any name it was given, stored and
  // kept past every sweep (18 requests, 18 accounts).
  if (!u.accounts.has(other)) return refuse('No such pilot');
  const mine = u.account(pilot.accountId);
  const theirs = u.account(other);
  mine.links.delete(other);
  theirs.links.delete(pilot.accountId);
  carryAgain(u, pilot.accountId, other);
  // Follow needs the link: it ends with it, both ways (and with it an acceptance that was given only by following).
  if (mine.follow === other) {
    unfollowed(u, pilot, null);
    mine.follow = null;
  }
  if (theirs.follow === pilot.accountId) {
    const their = u.pilots.get(other);
    if (their) unfollowed(u, their, null);
    theirs.follow = null;
  }
  // (What the one parked ahead waited there for the other to come to: it does so no longer.)
  sendHome(u, pilot.accountId);
  sendHome(u, other);
  const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
  if (clock) {
    rebind(u, clock);
    planClock(u, clock);
    u.effect({ kind: 'clock', clockId: clock.id });
  }
  return { ok: true };
}

function askMeet(u: UniverseCore, pilot: PilotRec, clock: ClockRec, tick: number, other: string, atTick: number): TimeAnswer {
  const op = u.pilot(other);
  const oc = op?.clockId ? u.clockOf(op.clockId) : null;
  if (!op || !oc || other === pilot.accountId) return refuse('No such pilot');
  // Not earlier than either pilot's head.
  if (atTick < tick || atTick < u.tickOf(oc)) return refuse('A meeting is not earlier than either pilot', Math.max(tick, u.tickOf(oc)));
  if (atTick > u.liveTick() + ticksOf(u.rules.time.leadCap)) return refuse('Past the lead cap');
  const no = mayPrompt(u, pilot.accountId, other);
  if (no) return no;
  const id = `m${u.nextNumber()}`;
  openPrompt(u, id, pilot.accountId, other, atTick, clock.id);
  return { ok: true, proposalId: id };
}

function acceptMeet(u: UniverseCore, a: string, b: string, atTick: number): TimeAnswer {
  u.meets.set(a, { with: b, tick: atTick });
  u.meets.set(b, { with: a, tick: atTick });
  for (const id of [a, b]) u.effect({ kind: 'offer', accountId: id, vesselId: null, offers: [{ kind: 'meet', accountId: id === a ? b : a, atTick, label: 'MEET' }], text: 'Meeting fixed: warp there and you link on arrival' });
  return { ok: true };
}

/**
 * A pilot with a meeting has arrived at its tick (5.5 case 3): when the other is there too they link, and
 * the later one joins the earlier one's clock. Called when a clock is planned at a tick.
 */
export function checkMeet(u: UniverseCore, accountId: string): void {
  const meet = u.meets.get(accountId);
  const me = u.pilot(accountId);
  const other = meet ? u.pilot(meet.with) : null;
  if (!meet || !me || !other || me.clockId === null || other.clockId === null) return;
  const mine = u.clockOf(me.clockId);
  const theirs = u.clockOf(other.clockId);
  if (!mine || !theirs || u.tickOf(mine) !== meet.tick || u.tickOf(theirs) !== meet.tick) return;
  u.meets.delete(accountId);
  u.meets.delete(meet.with);
  completeLink(u, accountId, meet.with);
  const rec = me.vesselId !== null ? u.vessel(me.vesselId) : null;
  // (A vehicle on its pad stays on the clock its pad's interval is of: the two are linked and meet when it has launched.)
  if (mine !== theirs && rec && rec.pad === null && mayLeave(u, rec, meet.tick).ok) moveVesselToClock(u, rec, theirs, meet.tick, true);
  // Whoever waited at the meeting tick runs again, at 1x.
  for (const clock of new Set([u.clockOf(me.clockId ?? ''), u.clockOf(other.clockId ?? '')])) {
    if (!clock || clock.kind === 'live' || clock.kind === 'cohort') continue;
    clock.requestedRate = 1;
    for (const m of clock.members.values()) m.requestedRate = 1;
    planClock(u, clock, meet.tick);
  }
}

// ------------------------------------------------------------------------------ advance for a visitor (U9)

/** The group of a vessel: the clock it is on, when that clock is occupied. */
function askAdvance(u: UniverseCore, pilot: PilotRec, clock: ClockRec, tick: number, vesselId: string): TimeAnswer {
  const t = u.rules.time;
  const target = u.vessel(vesselId);
  // An occupied group: the clock the vessel is on, or the clock whose island has reserved it.
  const groupId = target ? (target.status !== 'passive' ? target.clockId : target.reservation?.clockId ?? null) : null;
  const group = groupId !== null ? u.clockOf(groupId) : null;
  if (!target || !group || group === clock) return refuse('No occupied group to ask');
  if (group.kind === 'live' || group.kind === 'cohort') return refuse('That clock is fixed: jump to it or hold');
  const groupTick = u.tickOf(group);
  if (tick <= groupTick) return refuse('You are not ahead of that group: jump to it');
  const a = u.account(pilot.accountId);
  const retryKey = `advance:${group.id}`;
  if (u.up < (a.cooldowns.get(retryKey) ?? 0)) return refuse('That group refused a moment ago: ask again later');
  if (group.proposals.filter((p) => p.kind === 'advance').length >= t.openAdvanceRequestsPerGroup || group.proposals.length >= t.openProposalsPerClock) return refuse('That group is answering another request');
  const refuseNow = (reason: string, alternative?: number): TimeAnswer => {
    a.cooldowns.set(retryKey, u.up + t.advanceRetryInterval * 1000);
    return refuse(reason, alternative);
  };
  // Every vessel in the group quiescent, the interval clean for every member (the checks of U8).
  const members = [...group.members.keys()];
  for (const id of [...group.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'passive' || rec.status === 'tombstone') continue;
    if (rec.integrated || rec.inContact || rec.softCapture) return refuseNow(`${id} is not coasting`);
    const refusal = jumpRefusal(u, rec, members, groupTick, tick, false);
    if (refusal) return refuseNow(refusal.reason ?? 'The way is not clean', refusal.alternativeTick);
  }
  // Within the group's carry limit, counting as accepted only those who could accept: the bound pilots who are not idle.
  const couldAccept = new Set<string>(members.filter((m) => group.members.get(m)!.bound || group.hostAccountId === m).filter((m) => !u.isIdle(m)));
  const carry = carryLimit(u, group, couldAccept);
  if (carry && tick > carry.tick) return refuseNow('Past the carry limit of that group: its owners have not agreed', carry.tick);
  const proposal: ProposalRec = {
    id: `p${u.nextNumber()}`,
    kind: 'advance',
    fromAccountId: pilot.accountId,
    fromCallsign: a.callsign,
    rate: null,
    toTick: tick,
    expiresUpMs: u.up + t.readyCheckTime * 1000,
    accepted: new Set(),
    declined: new Set(),
    forVesselId: pilot.vesselId,
    ofVesselId: null,
  };
  group.proposals.push(proposal);
  for (const m of [...group.members.values()].sort(byAccount)) if (m.bound || group.hostAccountId === m.accountId) u.effect({ kind: 'prompt', accountId: m.accountId, proposalId: proposal.id, clockId: group.id });
  u.arm(`proposal:${proposal.id}`, proposal.expiresUpMs, ADVANCE_LAPSED, group.id, proposal.id);
  u.effect({ kind: 'clock', clockId: group.id });
  resolveAdvance(u, group.id, proposal.id, false);
  return { ok: true, proposalId: proposal.id, clockId: group.id };
}

/** Who answers for a group: its bound members, and the host of a private clock. */
function deciders(group: ClockRec): string[] {
  return [...group.members.values()].filter((m) => m.bound || group.hostAccountId === m.accountId).map((m) => m.accountId);
}

function resolveAdvance(u: UniverseCore, groupId: string, proposalId: string, expired: boolean): void {
  const group = u.clockOf(groupId);
  const proposal = group?.proposals.find((p) => p.id === proposalId);
  if (!group || !proposal) return;
  const who = deciders(group);
  const declined = who.some((m) => proposal.declined.has(m));
  // (Every vessel of the group goes to the visitor's tick: nobody is forked off, so a lost decider passes nothing unasked.)
  const waiting = who.filter((m) => !proposal.accepted.has(m) && !proposal.declined.has(m) && !passesUnasked(u, m, proposal.fromAccountId, true));
  if (!declined && waiting.length > 0 && !expired) return;
  group.proposals = group.proposals.filter((p) => p !== proposal);
  u.disarm(`proposal:${proposal.id}`);
  for (const accountId of who) tellPrompts(u, accountId, proposal.id);
  const passed = !declined && waiting.length === 0;
  if (!passed && !declined) toldUnanswered(u, proposal, waiting);
  finishAdvance(u, group, proposal, passed);
}

function finishAdvance(u: UniverseCore, group: ClockRec, proposal: ProposalRec, passed: boolean): void {
  const t = u.rules.time;
  const visitor = u.pilot(proposal.fromAccountId);
  const account = u.account(proposal.fromAccountId);
  const fail = (text: string): void => {
    account.cooldowns.set(`advance:${group.id}`, u.up + t.advanceRetryInterval * 1000);
    u.effect({ kind: 'notice', accountIds: [proposal.fromAccountId], notice: 'info', text, vesselIds: [], untilUpMs: null });
    u.effect({ kind: 'clock', clockId: group.id });
  };
  if (!passed) return fail('The group did not agree to advance');
  const visitorClock = visitor?.clockId ? u.clockOf(visitor.clockId) : null;
  if (!visitor || !visitorClock) return fail('The visitor is gone');
  const toTick = u.tickOf(visitorClock);
  const groupTick = u.tickOf(group);
  if (toTick <= groupTick) return fail('The group is no longer behind');
  // Explicit acceptance exempts a craft from the carry limit; idleness does not (5.2).
  const carry = carryLimit(u, group, proposal.accepted);
  if (carry && toTick > carry.tick) return fail('Past the carry limit of that group');
  const members = [...group.members.keys()];
  for (const id of [...group.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'passive' || rec.status === 'tombstone') continue;
    const refusal = jumpRefusal(u, rec, [...members, ...proposal.accepted], groupTick, toTick, false);
    if (refusal) return fail(refusal.reason ?? 'The way is not clean');
  }
  // (Guests were not asked: they stay at the time they are in.)
  const kept = shedGuests(u, group, group.hostAccountId ?? '', groupTick, group.rate);
  if (kept) return fail(kept.reason!);
  group.acceptedBy.clear();
  for (const accountId of proposal.accepted) group.acceptedBy.add(accountId);
  for (const m of group.members.values()) m.accepted = proposal.accepted.has(m.accountId);
  markFollowers(u, group, proposal.fromAccountId);
  u.touchMembers(group);
  leaveCopies(u, group);
  repaceFrom(u, group);
  for (const id of [...group.vessels].sort()) {
    const rec = u.vessels.get(id);
    if (rec && rec.status !== 'passive' && rec.status !== 'tombstone') {
      settle(u, rec, toTick);
      rec.committedUpMs = u.up;
    }
  }
  slowTo(u, group, 1);
  planClock(u, group, toTick);
  // The visitor it advanced for joins the group as a guest.
  const rec = visitor.vesselId !== null ? u.vessel(visitor.vesselId) : null;
  if (rec && rec.status !== 'passive' && mayLeave(u, rec, toTick).ok) {
    if (visitorClock.kind === 'private' && visitorClock.hostAccountId === visitor.accountId) repaceFrom(u, visitorClock);
    settle(u, rec, toTick);
    moveVesselToClock(u, rec, group, toTick, true);
    planClock(u, group, toTick);
  }
}

/** Up-time helper for tests and hosts: ms of a rules duration. */
export const upMsOf = msOf;
export const TICKS = TPS;
