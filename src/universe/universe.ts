/**
 * The universe: one object over the rules of docs/ARCHITECTURE.md sections 6 and 7. Every method is a rule module's
 * function over the state of `UniverseCore`; nothing here decides anything itself.
 *
 * How a host uses it. Calls come in (a session opens, a pilot asks for time, an island reports, a timer is
 * due: `run()`); after each, `drainEffects()` is what the directory decided for the outside, in order
 * (stamped inputs for islands, hand-overs, clock changes, notices), and `flush()` hands the write-ahead
 * batch to the store. The host never has to call anything "often": timers act at their own up-time.
 */
import type { AccountId, CraftId, PersonId } from '@/core/contracts/ids';
import type { PadState, RemovedShip, TimeOffer, TimeRequest, UniverseRules } from '@/core/contracts/net';
import type { Person } from '@/core/contracts/person';
import type { SpawnRequest } from '@/core/contracts/session';
import { cancelSpawn, flownTo, liftedOff, lookAtRange, padCleared, padStates, padVehicleGone, padWarm, padsOf, intervalOf, padAction, padLookDue, rulesChanged, settlePads, spawn, tellWarming, withdrawPad, type SpawnAnswer } from './pads';
import { isBoardable, prepare, sendBack, tendStanding, type PrepareAnswer, type PrepareRequest } from './prepared';
import { rangeSafety } from './range';
import type { DirectoryWrite, InputAcceptance, IslandFacts, IslandPlan, RemovalReason, ShipEnd, StepBudget, StoredUniverse } from '@/core/contracts/universe';
import { timerKind } from './timers';
import type { Vec3 } from '@/core/math/vec3';
import { fallBehind, holdsAgain, rejoin, rejoinOffer } from './behind';
import { admit, beginReservation, commit, releaseCopy, requestReservation, type ClaimAnswer } from './claims';
import { atHorizon, fateBegan, fatesGoOn } from './fates';
import { acceptInput, planIslands } from './scheduler';
import { reanchor, scheduleTick } from './clock';
import { cohortClock, companyChanged, dropClockIfEmpty, localState, planClock, RESUME_WINDOW, settleCarry, touchClock } from './clockPlan';
import { UniverseCore, type NewVessel, type UniverseDeps } from './core';
import type { Edited } from './access';
import { tidyCrews } from './crews';
import { enter, type Entered, type WayIn } from './enter';
import { abandon, noteOutage, sweep, sweepDue, type SweepReport } from './keep';
import { absorb, appeared, completeMerge, decideMerge, fenceIsland, refusedCall, reportIsland, reportReduced, splitIsland, toPassive, toReduced, type VesselReport } from './islands';
import { bornInIsland, dock, seatFollows, shipsBroken, undock, weld, type BornVessel, type Piece, type ShipBreak } from './lineage';
import type { Footing } from './footprint';
import { goBack, type LastPlace } from './grounded';
import { personIs, personMoved } from './persons';
import { board, gotUp, openForPeople, personIn, personOut, satDown, wakeFor } from './walkers';
import { VesselRec, type ClockRec, type IslandRec, type MovedShip, type PadPoint, type PilotRec, type TimeAnswer, type VehicleFacts } from './records';
import { manage, type OwnerAsk } from './manage';
import { removeVessel } from './removal';
import { groundsAbout, tendRoster, type Eye } from './rosterKeeper';
import { awaitsPilots, connect, endPilotHolds, endSeat, handsOn, hasHands, holdForPilots, releasePilotHold, seatPilot, socketBack, socketLost, type SeatAnswer } from './sessions';
import { Strips, type GroundDue } from './stands';
import { timeRequest } from './timeRules';

/** The end of the resume window: nobody waits for the pilots who are not back, and the live clock runs if it still stands. */
const WINDOW_OVER = timerKind(RESUME_WINDOW, (u) => (u as Universe).windowOver(), true);

/**
 * THE DIRECTORY OF A UNIVERSE THAT WAS RUNNING BEFORE (15.4; review 1, finding 3): every record the store
 * holds, as it was when the store's last durable batch was written, and everything derived made again from
 * them (./persist.ts). Nothing is decided, written or told by it: the directory that comes back is the one
 * that wrote the batch, with the same ids to issue next, the same timers armed for the same up-times in the
 * same order, the same queue with every place, the same intervals in the same phase. `deps.time` goes on
 * from `stored.upMs` (up-time does not run while the universe is down: nothing that counts on it expires
 * across an outage, U19). The rules in force are the store's; `deps.rules` is what a NEW universe starts with
 * (a new rules document is `setRules`, after).
 *
 * WHAT A RESTART IS beyond that is said by the caller, in this order: `noteOutage(from, to)` (the wall time
 * the universe was down: every expiry date moves by it), `resume(liveTick, buildChanged)` (the resume window:
 * the live clock and the cohorts are held, 5.2) and, for every session of before, `socketLost` (its socket is
 * gone: the grace and the latches of U16 begin NOW, in up-time; a session that resumes inside the grace has
 * its seat, its craft and its place in the queue, and one that does not is ended by the grace as after any
 * lost socket). `UniverseHost.restore` (./host.ts) does the same for a directory with its islands.
 */
export function restoreUniverse(deps: UniverseDeps, stored: StoredUniverse): Universe {
  return new Universe(deps, stored);
}

/** Why an island is behind its clock (U18). */
export type BehindCause = 'overload' | 'reservation' | 'terrain' | 'merge';

/**
 * THE CALLS OF A HOLDER OF ISLANDS (6.1): what a host, or the RPC of a shard, calls on the directory about an
 * island it holds. EVERY ONE CARRIES THE EPOCH AT WHICH THE CALLER HOLDS THE ISLAND, and none can be made without
 * it: a call with an old epoch is refused and journaled (`Universe.holder`). `decideMerge` and `completeMerge`
 * carry both islands' epochs (one host holds both; two shards agree through the directory).
 */
export interface HolderCalls {
  report(islandId: string, epoch: number, tick: number, reports: readonly VesselReport[], thresholdWatch?: boolean): boolean;
  acceptInput(islandId: string, epoch: number, stampTick: number, islandTick: number, budget?: StepBudget): InputAcceptance;
  reserve(islandId: string, epoch: number, vesselId: string): ClaimAnswer;
  /** `together`: the copies the holder commits for the same touch (`claims.commit`: none is a clearing pair of another). */
  commit(islandId: string, epoch: number, vesselId: string, together?: readonly string[]): ClaimAnswer;
  /** `measured`: the gap and the closing speed to the nearest member as the island's host measured them (`Island.reach`); null: the directory's rows give them. */
  admit(islandId: string, vesselId: string, measured: { gap: number; closingSpeed: number } | null, epoch: number): ClaimAnswer;
  release(islandId: string, vesselId: string, epoch: number): boolean;
  toReduced(vesselId: string, measuredDebris: boolean, epoch: number): boolean;
  absorb(islandId: string, vesselId: string, epoch: number): boolean;
  /** `waits`: nobody is there to see it fly on: its fate waits for somebody (`fates.fatesGoOn`). */
  toPassive(vesselId: string, epoch: number, waits?: boolean): boolean;
  decideMerge(a: string, b: string, mergeTick: number, epochs: readonly [number, number]): boolean;
  completeMerge(a: string, b: string, epochs: readonly [number, number]): IslandRec | null;
  split(islandId: string, vesselIds: readonly string[], epoch: number): IslandRec | null;
  born(islandId: string, v: BornVessel, epoch: number): VesselRec | null;
  /**
   * TWO MEMBERS OF THE ISLAND HARD-DOCKED AT `tick` (7.5): `baseId`
   * and `otherId` are the rows the two vessels had. The directory makes the rows follow by its own rule of ids
   * (./lineage.ts, `dock`): the row that is no vessel any more is a tombstone that names the assembly, its craft
   * are the assembly's, the pilots that were aboard either are aboard it. The row of the assembly, or null when
   * the two are not both vessels of the island that may interact.
   */
  docked(islandId: string, baseId: string, otherId: string, tick: number, epoch: number): VesselRec | null;
  /**
   * AN ASSEMBLY OF THE ISLAND PARTED INTO `pieces` AT `tick`, BY AN UNDOCK OR A BREAK (./lineage.ts, `undock`): each
   * piece a row by the rule of ids (a craft that leaves alone reopens its own row), `seats`: the craft each pilot
   * aboard sits in (`[accountId, craftId]`), `ended`: the ships that ended with it. The rows of the pieces in the order
   * given; none when the assembly is no vessel of the island.
   */
  parted(islandId: string, assemblyVesselId: string, pieces: readonly Piece[], seats: readonly (readonly [string, string])[], ended: ReadonlyMap<string, ShipEnd>, tick: number, epoch: number): VesselRec[];
  /** What an advance of the island broke, once the rows follow it (./lineage.ts, `shipsBroken`). */
  broken(islandId: string, breaks: readonly ShipBreak[], epoch: number): void;
  /**
   * THE ISLAND WELDED THE PIECE OF DEBRIS `vesselId` INTO ITS VESSEL `intoVesselId` AT `tick` (`AdvanceReport.merged`;
   * ./lineage.ts, `weld`): the piece's row is a tombstone that names the vessel
   * that holds its parts. The staying row, or null when the two are not both vessels of the island.
   */
  welded(islandId: string, vesselId: string, intoVesselId: string, tick: number, epoch: number): VesselRec | null;
  /** The island seats `accountId` in its vessel `vesselId` now, a piece that broke off the one the pilot sat in (./lineage.ts, `seatFollows`). */
  seatFollows(islandId: string, accountId: string, vesselId: string, epoch: number): boolean;
  /** Where the island has somebody, for their record: kept once a second while they move, or, `deed`, at once. */
  personAt(islandId: string, person: Person, tick: number, deed: boolean, epoch: number): void;
  /** The island has somebody who came in, or came over from another one. */
  personIn(islandId: string, person: Person, tick: number, epoch: number): void;
  /** The island gives somebody up, and no other has them yet. With nobody and nothing of its own left in it, it is gone. */
  personOut(islandId: string, person: Person, tick: number, epoch: number): void;
  /** Somebody has sat down in a vessel of the island by their own hands. */
  satDown(islandId: string, person: Person, seat: Parameters<typeof satDown>[3], tick: number, epoch: number): void;
  /** Somebody has got up out of the seat they had there. */
  gotUp(islandId: string, account: AccountId, tick: number, epoch: number): void;
  /** People of the island are near a parked ship: it is the island's, with nobody at its levers. */
  board(islandId: string, vesselId: string, epoch: number): boolean;
  /** Somebody of the island puts their hands on a thing of the world at home; `told`: they read why it cannot be had. */
  wakeFor(islandId: string, craft: CraftId, account: AccountId, told: boolean, epoch: number): VesselRec | null;
  fallBehind(islandId: string, rate: number, why: BehindCause, epoch: number): ClockRec | null;
  holdsAgain(islandId: string, epoch: number): void;
}

/** The calls of the directory's own side that a holder makes through `Universe.holder`, with its epoch. */
export type OwnSideCall = 'admit' | 'release' | 'toReduced' | 'absorb' | 'toPassive' | 'decideMerge' | 'completeMerge' | 'split' | 'born' | 'fallBehind' | 'holdsAgain';

/**
 * THE DIRECTORY AS A HOLDER HAS IT: everything of `Universe`, and the own-side forms of the holder's calls
 * WITHOUT A CALL SIGNATURE: `held.admit(...)` does not compile; `held.holder.admit(..., epoch)` does. (A
 * `Universe` is one, by a cast where a holder is made: `UniverseHost`.)
 */
export type HeldUniverse = Universe & { readonly [K in OwnSideCall]: never };

export class Universe extends UniverseCore {
  constructor(deps: UniverseDeps, stored: StoredUniverse | null = null) {
    super(deps, stored);
    // (Restored: its host is told again of every pad whose ground is being made ready - the host's list was not kept;
    // request universe-directory-45.)
    if (stored && this.warmsPads) tellWarming(this);
  }

  /**
   * EVERY CALL THAT CAN CHANGE WHAT A CLOCK CARRIES ENDS HERE, and so does every timer (`UniverseCore.run`): the
   * clocks whose vessels, reserved copies, craft or acceptances changed are looked at and, where the carry
   * limit no longer bounds their plan, planned again (5.2; `clockPlan.settleCarry`), before the caller has its
   * answer: the plan is in the effects and in the batch of the change that made it necessary.
   */
  protected override settled(): void {
    if (this.awaiting && !awaitsPilots(this)) this.resumed();
    settleCarry(this);
    settlePads(this);
  }

  /** From a restart on, while the live clock stands for pilots who have not come back (`restarted`). */
  private awaiting = false;

  /** The answer of a call, handed back when what the call changed is settled. */
  private done<T>(answer: T): T {
    this.settled();
    return answer;
  }

  // ------------------------------------------------------------------------------------- the live clock

  /** The live clock stands where its persisted mapping says for at most the resume window; cohort clocks follow. */
  resume(liveTick: number, buildChanged: boolean): void {
    const hold = (buildChanged ? this.rules.time.resumeWindowBuildChange : this.rules.time.resumeWindow) * 1000;
    reanchor(this.live, this.up, liveTick, 0, null, null);
    this.liveHeldUntilUpMs = this.up + hold;
    // (Stated with the clock: a pilot who is back is told how long the others are waited for at most.)
    this.live.pending = { tick: liveTick, upMs: this.liveHeldUntilUpMs, rate: 1 };
    this.touch('meta', 'live');
    this.followLive();
    this.arm(RESUME_WINDOW, this.liveHeldUntilUpMs, WINDOW_OVER);
    this.settled();
  }

  /**
   * THE RESTART, said once to a directory that was restored (15.4, U16, U19), in the order that matters:
   *   1. THE OUTAGE: the wall time from the store's last batch to now. Every expiry date moves by it (U19:
   *      nothing expires because the universe was down). Up-time did not run: no hold, grace, stay or cap that
   *      counts on it moved or passed.
   *   2. THE RESUME WINDOW: the live clock stands at the tick its stored mapping gives, the cohorts with it, WHILE
   *      a flight of 3 on it waits for a pilot and no longer than the window. It runs at once when nobody is
   *      awaited: a pilot who only wants to launch does not wait for those who are away.
   *   3. FLIGHTS IN PROGRESS WAIT FOR THEIR PILOTS (15.4; `sessions.holdForPilots`): an island that is not
   *      quiescent and has a pilot aboard does not move, nor does anything on its clock, until every pilot
   *      attached before the outage is back or the window is over; then all of them go on together from the
   *      recovered tick. Who is still away flies on as after any lost link.
   *   4. EVERY SESSION'S SOCKET IS GONE: declared lost NOW, in account order (`sessions.socketLost`). The
   *      reconnect grace and a pad's disconnect grace begin at this up-time. A session that resumes inside its
   *      grace (`socketBack`) has its seat, its craft with its throttle where it left it and its stick released,
   *      its clock and its place in the launch queue, which it is told again there; one that does not is ended
   *      by the grace exactly as after any lost socket (its craft goes passive or flies on unattended; a seat
   *      on a pad is rolled back).
   * Returns the length of the outage, ms. A universe that was not restored does nothing and answers 0.
   */
  restarted(buildChanged: boolean): number {
    if (!this.restoredAt) return 0;
    const from = this.restoredAt.wallMs;
    const down = Math.max(0, this.wall - from);
    this.restoredAt = null;
    if (down > 0) noteOutage(this, from, from + down);
    this.resume(scheduleTick(this.live, this.up), buildChanged);
    holdForPilots(this);
    for (const who of [...this.pilots.keys()].sort()) socketLost(this, who, true);
    // (A goal has no link to wait for: what it flies alone flies on.)
    for (const p of this.pilots.values()) if (p.kind === 'goal' && p.vesselId !== null) releasePilotHold(this, this.islandRec(this.vessels.get(p.vesselId)?.islandId ?? '') ?? null);
    this.awaiting = true;
    return this.done(down);
  }

  windowOver(): void {
    endPilotHolds(this);
    if (this.liveHeldUntilUpMs !== null) this.resumed();
  }

  /** The window is over, or nobody is awaited any more: the live clock and the cohorts run again from where they stood. */
  private resumed(): void {
    this.awaiting = false;
    reanchor(this.live, this.up, scheduleTick(this.live, this.up), 1, null, null);
    this.liveHeldUntilUpMs = null;
    this.touch('meta', 'live');
    this.followLive();
  }

  private followLive(): void {
    for (const c of this.clocks.values()) {
      if (c.kind !== 'cohort') continue;
      reanchor(c, this.live.anchorUpMs, this.live.tick0 + c.leadTicks, this.live.rate, null, null);
      const p = this.live.pending;
      if (p) c.pending = { ...p, tick: p.tick + c.leadTicks };
      touchClock(this, c);
    }
    touchClock(this, this.live);
  }

  /** The cohort clock `k` buckets ahead of the live clock (5.2: rate 1, fixed, at a lead of `k x cohortBucket`). Bucket 0 is the live clock. */
  cohortClock(k: number): ClockRec {
    return cohortClock(this, k);
  }

  // ------------------------------------------------------------------------------------------- vessels

  /** Enter a passive vessel (debris that left every island, a test fixture, a restored row) and let the rules look at it. */
  addPassive(v: NewVessel, pacingClockId: string | null = null): VesselRec {
    const rec = this.addVessel(v);
    appeared(this, rec, pacingClockId);
    return this.done(rec);
  }

  remove(vesselId: string, reason: RemovalReason, now = false): 'removed' | 'deferred' | 'none' {
    const rec = this.vessels.get(vesselId);
    // (9.4, "or destroyed": a vehicle that goes while it stands on its pad's record has cleared the pad. One whose
    // removal waits for a reservation's end, U4, is still there.)
    if (rec && (now || rec.reservation === null || rec.reservation.committed)) padVehicleGone(this, rec);
    return this.done(rec ? removeVessel(this, rec, reason, now) : 'none');
  }

  /** A vessel whose island no build here reads goes back to where it last could be put away (./grounded.ts). */
  goBack(vesselId: string, place: LastPlace): void {
    const rec = this.vessels.get(vesselId);
    if (rec && rec.status !== 'tombstone') goBack(this, rec, place);
    this.settled();
  }

  // ------------------------------------------------------------------------------------------ sessions

  connect(accountId: string, callsign = accountId, sessionId = `s-${accountId}-${this.nextNumber()}`): PilotRec {
    const pilot = connect(this, accountId, callsign, sessionId);
    fatesGoOn(this);
    return this.done(pilot);
  }

  socketLost(accountId: string): void {
    socketLost(this, accountId);
    this.settled();
  }

  socketBack(accountId: string): void {
    socketBack(this, accountId);
    this.settled();
  }

  /** An explicit leave (U16): the throttle is closed at that tick; the craft goes passive or flies on unattended. */
  leave(accountId: string): { ok: boolean; reason?: string } {
    return this.done(endSeat(this, accountId, true));
  }

  /** A goal acts for nobody any more: its seat ends as a session's does, and an island that waited for its pilots waits for it no longer. */
  closeGoal(goal: string): void {
    this.done(endSeat(this, goal, false));
  }

  /** Come into the world, or go somewhere else in it. (`wait`: the same is asked again when the ground there is in.) */
  enter(accountId: string, request: WayIn, padReady = false, cameras: readonly Eye[] = []): Entered {
    return this.done(enter(this, accountId, request, padReady, cameras));
  }

  /** Whose a thing is, who may use it, and who is in a crew: asked by an account, judged here. */
  manage(accountId: string, ask: OwnerAsk): Edited {
    return this.done(manage(this, accountId, ask));
  }

  /** What stands on the strips, and whether somebody may come down there (./stands.ts). */
  readonly strips = new Strips();

  /** Every few seconds while anybody is here: strips are cleared, the world's things go home, invitations lapse. `cameras`: where sessions look from without their person. What ground it needs for the next time comes back. */
  tendThings(cameras: readonly Eye[] = []): GroundDue[] {
    const due = [...this.strips.tend(this), ...groundsAbout(this)];
    tendRoster(this, cameras);
    tidyCrews(this);
    return this.done(due);
  }

  /** Take the seat of one of the account's craft (U8b); of `craft` where the caller knows which, and that they may. */
  attach(accountId: string, vesselId: string, clockId: string | null = null, craft: string | null = null): SeatAnswer {
    const pilot = this.pilots.get(accountId);
    const rec = this.vessel(vesselId);
    if (!pilot) return { ok: false, reason: 'No session' };
    if (!rec) return { ok: false, reason: 'No such vessel' };
    return this.done(seatPilot(this, pilot, rec, clockId, craft === null ? null : { craft, place: null }));
  }

  /** A `Time` message of a pilot, stamped with the tick it was pressed at (U7). */
  timeRequest(accountId: string, stampTick: number, request: TimeRequest): TimeAnswer {
    return this.done(timeRequest(this, accountId, stampTick, request));
  }

  /** A pilot gave an input (idleness of U6 counts from it; a stamp for the hold of U16). */
  noteInput(accountId: string, stampTick: number): void {
    const p = this.pilots.get(accountId);
    if (!p) return;
    // The first input of a session seated on a pad is its flying to the craft (9.4).
    if (!p.flown && p.vesselId !== null) flownTo(this, accountId);
    // (On foot too: their hands are to be let go when their link is lost.)
    if (p.clockId !== null && p.connected && !hasHands(p)) handsOn(this, p);
    p.lastInputUpMs = this.up;
    if (stampTick > p.lastStampedTick) p.lastStampedTick = stampTick;
    this.touch('input', accountId);
  }

  setTarget(accountId: string, vesselId: string | null): void {
    const p = this.pilots.get(accountId);
    if (p) p.target = vesselId;
    this.touch('session', accountId);
  }

  abandon(accountId: string, craftId: string, scrap = false): boolean {
    // (A vehicle that stands ready on its pad goes back to the hangar: nothing of it is left behind.)
    return this.done(sendBack(this, accountId, craftId) || abandon(this, accountId, craftId, scrap));
  }

  /**
   * THE SHIPS THAT ENDED, OR STOPPED BEING THE ACCOUNT'S, WHILE ITS PILOT WAS NOT ABOARD (15.5: removal "is shown as
   * such, with its reason"), with the reason and the wall time, NEWEST FIRST. Kept until the session that began with
   * it stated ends (a resume states it again), and one that somebody took and gave up for as long as it is nobody's; at most
   * `WIRE_CONSTANTS.removedShipsMax`, the oldest dropped. One the account boarded again is its own, and not in the list.
   * `ShipsMessage.removed`.
   */
  removedWhileAway(accountId: string): RemovedShip[] {
    const list = this.accounts.get(accountId)?.removedShips ?? [];
    return list.filter((r) => r.reason !== 'expired' || !this.vessels.get(r.vesselId)?.crafts.some((c) => c.craftId === r.craftId && c.ownerId === accountId)).map((r) => ({ ...r, boardable: isBoardable(this, r) })).reverse();
  }

  /**
   * WHAT THE RANGE MOVED WHILE THE ACCOUNT HAD NO SESSION (U5 at the timeout; the second review's finding N2): each
   * craft of the account that was moved clear of another craft since its last session ended, with the distance
   * and the wall time, NEWEST FIRST; kept and bounded as `removedWhileAway` is. Nothing was removed. No message
   * of the wire carries it yet (docs/requests/universe-directory-9.md asks for `ShipsMessage.moved`).
   */
  movedWhileAway(accountId: string): MovedShip[] {
    return [...(this.accounts.get(accountId)?.movedShips ?? [])].reverse();
  }

  // ------------------------------------------------------------------------------------------- islands

  report(islandId: string, epoch: number, tick: number, reports: readonly VesselReport[], thresholdWatch = false): boolean {
    return this.done(reportIsland(this, islandId, epoch, tick, reports, thresholdWatch));
  }

  /**
   * THE EPOCH FENCE ON EVERY CALL A HOLDER MAKES (6.1: "writes, frames and events that carry an old epoch are
   * rejected"; review 1, finding 13; review 2, section 1 row 13). TWO SURFACES, TOLD APART BY THEIR TYPES:
   *
   *   `Universe.holder` (`HolderCalls`)   what a HOLDER of islands calls: a host, a shard's RPC. Every call
   *       carries the epoch at which the caller holds the island, as a `number` that cannot be left out or be
   *       null. An old one is REFUSED (the call's own "no": false, null, `{ ok: false, reason: 'Fenced' }`),
   *       nothing is taken, and the refusal is written to the island's journal as a row of kind `refused` (once
   *       per call and stale epoch: a holder that goes on calling does not fill the journal).
   *   the methods of `Universe` itself     THE DIRECTORY'S OWN SIDE: its rules and the in-process model that
   *       drives them without a host (the rule suites, the fuzzer's first lane). `admit`, `release`, `toPassive`,
   *       `toReduced`, `absorb`, `born`, `split`, `decideMerge`, `completeMerge`, `fallBehind` and `holdsAgain`
   *       take NO epoch here and check none. (Before builder F7 they took an optional one, and a holder that
   *       left it out, or passed null, was not checked.)
   *
   * A holder is given a directory whose own-side calls it cannot make: `HeldUniverse`, in which they have no
   * call signature (`UniverseHost.u` is one). `report`, `reserve`, `commit` and `acceptInput` have always taken
   * the epoch and are the same call on both surfaces.
   */
  readonly holder: HolderCalls = {
    report: (islandId, epoch, tick, reports, thresholdWatch = false) => this.report(islandId, epoch, tick, reports, thresholdWatch),
    acceptInput: (islandId, epoch, stampTick, islandTick, budget) => this.acceptInput(islandId, epoch, stampTick, islandTick, budget),
    reserve: (islandId, epoch, vesselId) => this.reserve(islandId, epoch, vesselId),
    commit: (islandId, epoch, vesselId, together) => this.commit(islandId, epoch, vesselId, together),
    admit: (islandId, vesselId, measured, epoch) => (this.holds(islandId, epoch, 'admit') ? this.admit(islandId, vesselId, measured) : { ok: false, reason: 'Fenced' }),
    release: (islandId, vesselId, epoch) => this.holds(islandId, epoch, 'release') && this.release(islandId, vesselId),
    toReduced: (vesselId, measuredDebris, epoch) => this.holds(this.vessels.get(vesselId)?.islandId ?? null, epoch, 'toReduced') && this.toReduced(vesselId, measuredDebris),
    absorb: (islandId, vesselId, epoch) => this.holds(islandId, epoch, 'absorb') && this.absorb(islandId, vesselId),
    toPassive: (vesselId, epoch, waits) => this.holds(this.vessels.get(vesselId)?.islandId ?? null, epoch, 'toPassive') && this.toPassive(vesselId, waits),
    decideMerge: (a, b, mergeTick, epochs) => this.holds(a, epochs[0], 'decideMerge') && this.holds(b, epochs[1], 'decideMerge') && this.decideMerge(a, b, mergeTick),
    completeMerge: (a, b, epochs) => (this.holds(a, epochs[0], 'completeMerge') && this.holds(b, epochs[1], 'completeMerge') ? this.completeMerge(a, b) : null),
    split: (islandId, vesselIds, epoch) => (this.holds(islandId, epoch, 'split') ? this.split(islandId, vesselIds) : null),
    born: (islandId, v, epoch) => (this.holds(islandId, epoch, 'born') ? this.born(islandId, v) : null),
    docked: (islandId, baseId, otherId, tick, epoch) => {
      if (!this.holds(islandId, epoch, 'docked') || this.vessels.get(baseId)?.islandId !== islandId) return null;
      return this.dock(baseId, otherId, tick);
    },
    parted: (islandId, assemblyVesselId, pieces, seats, ended, tick, epoch) => {
      if (!this.holds(islandId, epoch, 'parted') || this.vessels.get(assemblyVesselId)?.islandId !== islandId) return [];
      const craftOf = new Map(seats);
      return this.undock(assemblyVesselId, pieces, (accountId) => craftOf.get(accountId) ?? null, tick, ended);
    },
    broken: (islandId, breaks, epoch) => void (this.holds(islandId, epoch, 'broken') && this.done(shipsBroken(this, islandId, breaks))),
    welded: (islandId, vesselId, intoVesselId, tick, epoch) => {
      if (!this.holds(islandId, epoch, 'welded') || this.vessels.get(vesselId)?.islandId !== islandId) return null;
      return this.weld(vesselId, intoVesselId, tick);
    },
    personAt: (islandId, person, tick, deed, epoch) => {
      if (!this.holds(islandId, epoch, 'personAt')) return;
      if (deed) personIs(this, person.id, tick, person);
      else personMoved(this, person.id, tick, person);
    },
    personIn: (islandId, person, tick, epoch) => void (this.holds(islandId, epoch, 'personAt') && this.done(personIn(this, islandId, person, tick))),
    personOut: (islandId, person, tick, epoch) => void (this.holds(islandId, epoch, 'personAt') && this.done(personOut(this, islandId, person, tick))),
    satDown: (islandId, person, seat, tick, epoch) => void (this.holds(islandId, epoch, 'personAt') && this.done(satDown(this, islandId, person, seat, tick))),
    gotUp: (islandId, account, tick, epoch) => void (this.holds(islandId, epoch, 'personAt') && this.done(gotUp(this, islandId, account, tick))),
    board: (islandId, vesselId, epoch) => this.holds(islandId, epoch, 'admit') && this.done(board(this, islandId, vesselId)),
    wakeFor: (islandId, craft, account, told, epoch) => (this.holds(islandId, epoch, 'admit') ? this.done(wakeFor(this, islandId, craft, account, told)) : null),
    seatFollows: (islandId, accountId, vesselId, epoch) => {
      const follows = this.holds(islandId, epoch, 'seatFollows') && seatFollows(this, islandId, accountId, vesselId);
      if (follows) companyChanged(this, [this.pilots.get(accountId)!]);
      return this.done(follows);
    },
    fallBehind: (islandId, rate, why, epoch) => (this.holds(islandId, epoch, 'fallBehind') ? this.fallBehind(islandId, rate, why) : null),
    holdsAgain: (islandId, epoch) => void (this.holds(islandId, epoch, 'holdsAgain') && this.holdsAgain(islandId)),
  };

  /** An island on a clock for whoever is on their feet about a body and near nobody who has one; null: that clock has ended. */
  openForPeople(clockId: string, bodyId: string): IslandRec | null {
    const clock = this.clocks.get(clockId);
    return clock ? this.done(openForPeople(this, clock, bodyId)) : null;
  }

  /** An island that was made again has these people, as the store has it: nothing is decided or written. */
  peopleBack(islandId: string, ids: readonly PersonId[]): void {
    for (const id of ids) {
      const rec = this.persons.get(id);
      if (rec) rec.island = islandId;
    }
  }

  /** Whoever is on foot on a clock on which nobody flies any more is on the live one. */
  leaveLoneClock(clockId: string): void {
    const clock = this.clocks.get(clockId);
    if (clock) this.done(dropClockIfEmpty(this, clock));
  }

  /**
   * THE FENCE ON WHAT A HOLDER WRITES (6.1: "writes ... that carry an old epoch are rejected"): a row of an
   * island's journal and a checkpoint state the epoch their writer holds the island at, and one that is not the
   * epoch in force is in no batch: refused, and journaled as every refused call is. (A host that is gone may have
   * a write under way when its islands are fenced, and a second copy of it writes for as long as it lives: a
   * restore reads the journal, so nothing of theirs may be in it.) The directory's own rows carry the epoch in
   * force; a row of an island the directory no longer holds (its close) has none to be held against.
   */
  override write(w: DirectoryWrite): void {
    if ((w.kind === 'journal' && w.row.kind !== 'refused') || w.kind === 'checkpoint') {
      const said = w.kind === 'journal' ? w.row : w.checkpoint;
      const island = this.islands.get(said.islandId);
      if (island && island.epoch !== said.epoch) {
        refusedCall(this, island, said.epoch, w.kind);
        return;
      }
    }
    super.write(w);
  }

  /** True when the caller holds the island at `epoch`; else the refusal is journaled (`refusedCall`). */
  private holds(islandId: string | null, epoch: number, call: string): boolean {
    if (islandId === null) return true;
    const island = this.islands.get(islandId);
    // (No such island: the call's own check answers.)
    if (!island || island.epoch === epoch) return true;
    refusedCall(this, island, epoch, call);
    return false;
  }

  /** U4 ADMIT. `measured`: the gap and the closing speed to the nearest member as the island's host measured them (`Island.reach`). */
  admit(islandId: string, vesselId: string, measured: { gap: number; closingSpeed: number } | null = null): ClaimAnswer {
    return this.done(admit(this, islandId, vesselId, measured));
  }

  /** U4 RELEASE by the island's own measurement: the copy has parted from everything it hung together with. */
  release(islandId: string, vesselId: string): boolean {
    const island = this.islands.get(islandId);
    if (!island || !island.copies.has(vesselId)) return false;
    releaseCopy(this, island, vesselId, 'parted');
    return this.done(true);
  }

  /** Debris of an island leaves it for the Reduced tier of its pacing clock (6.2). */
  toReduced(vesselId: string, measuredDebris = false): boolean {
    return this.done(toReduced(this, vesselId, measuredDebris));
  }

  /** The host's report of a Reduced piece; `coasting`: it left the air on a coast or came to rest, and is passive from here. */
  reportReduced(vesselId: string, tick: number, state: { bodyId: string; landed: boolean; r: Vec3; v: Vec3 }, coasting: boolean): boolean {
    return this.done(reportReduced(this, vesselId, tick, state, coasting));
  }

  /** A Reduced piece enters an island of its pacing clock as a member (6.2). */
  absorb(islandId: string, vesselId: string): boolean {
    return this.done(absorb(this, islandId, vesselId));
  }

  /** The host saw a passive vessel meet the air or the ground at `tick`: its fate begins (U13). */
  fateBegan(vesselId: string, tick: number): boolean {
    return this.done(fateBegan(this, vesselId, tick));
  }

  /** U13: the coast of a vessel that is no debris has reached its horizon by `tick`: its run is flown where it is (a host asks before it lets a coasting member go passive). */
  atHorizon(vesselId: string, tick: number): boolean {
    return atHorizon(this, vesselId, tick);
  }

  // ----------------------------------------------------------------------------------------- scheduler

  /** The plan of every island at the caller's up-time (6.2): the caller says how much up-time it has. */
  plan(budget: StepBudget, factsOf: (islandId: string) => IslandFacts | null): IslandPlan[] {
    // (An island held for its pilots after a restart, 15.4, whose awaited pilot is aboard no longer by another way
    // than its resume or its grace, a removal of its craft, is held for nobody: looked at where the plan is made.)
    let looked = false;
    for (const island of this.islands.values()) {
      if (!island.heldFor.has('pilots')) continue;
      releasePilotHold(this, island);
      looked = true;
    }
    if (looked) this.settled();
    return planIslands(this, budget, factsOf);
  }

  /** Where an input stamped for `stampTick` is applied on an island that stands at `islandTick` (6.2). */
  acceptInput(islandId: string, epoch: number, stampTick: number, islandTick: number, budget: StepBudget = { upMs: this.up }): InputAcceptance {
    return acceptInput(this, islandId, epoch, stampTick, islandTick, budget);
  }

  beginReservation(islandId: string, vesselId: string): boolean {
    return beginReservation(this, islandId, vesselId);
  }

  reserve(islandId: string, epoch: number, vesselId: string): ClaimAnswer {
    return this.done(requestReservation(this, islandId, epoch, vesselId));
  }

  commit(islandId: string, epoch: number, vesselId: string, together?: readonly string[]): ClaimAnswer {
    return this.done(commit(this, islandId, epoch, vesselId, together ? new Set(together) : null));
  }

  toPassive(vesselId: string, waits = false): boolean {
    return this.done(toPassive(this, vesselId, false, waits));
  }

  decideMerge(a: string, b: string, mergeTick: number): boolean {
    return decideMerge(this, a, b, mergeTick);
  }

  completeMerge(a: string, b: string): IslandRec | null {
    return this.done(completeMerge(this, a, b));
  }

  split(islandId: string, vesselIds: readonly string[]): IslandRec | null {
    return this.done(splitIsland(this, islandId, vesselIds));
  }

  fence(islandId: string): number | null {
    return this.done(fenceIsland(this, islandId));
  }

  born(islandId: string, v: BornVessel): VesselRec | null {
    return this.done(bornInIsland(this, islandId, v));
  }

  dock(baseId: string, otherId: string, tick: number | null = null): VesselRec | null {
    const pair = dock(this, baseId, otherId, tick);
    if (pair) companyChanged(this, this.pilotsAboard(pair.id));
    return this.done(pair);
  }

  undock(assemblyVesselId: string, pieces: readonly Piece[], seatCraft?: (accountId: string) => string | null, tick: number | null = null, ended?: ReadonlyMap<string, ShipEnd>): VesselRec[] {
    const parted = undock(this, assemblyVesselId, pieces, seatCraft, tick, ended);
    companyChanged(this, parted.flatMap((rec) => this.pilotsAboard(rec.id)));
    return this.done(parted);
  }

  weld(vesselId: string, intoVesselId: string, tick: number | null = null): VesselRec | null {
    return this.done(weld(this, vesselId, intoVesselId, tick));
  }

  /** U18: the executor of an island says what it achieves (`rate` of real time, 0 = held). */
  fallBehind(islandId: string, rate: number, why: BehindCause = 'overload'): ClockRec | null {
    return this.done(fallBehind(this, islandId, rate, why));
  }

  holdsAgain(islandId: string): void {
    holdsAgain(this, islandId);
    this.settled();
  }

  rejoinOffer(accountId: string): TimeOffer | null {
    return rejoinOffer(this, accountId);
  }

  rejoin(accountId: string): TimeAnswer {
    return this.done(rejoin(this, accountId));
  }

  /** The island of a vessel, when one holds it. */
  islandOf(vesselId: string): IslandRec | null {
    const rec = this.vessel(vesselId);
    return rec && rec.islandId !== null ? this.islands.get(rec.islandId) ?? null : null;
  }

  // ------------------------------------------------------------- what a host says of a record it read
  //
  // A host reads the directory's records and changes none of them (./port.ts): what it would write into a record is
  // one of the calls below.

  /** Where the pads are (9.4: the shared range of a host is about them): by `site/pad`. The pads are made of the site files at the first look (`pads.padsOf`). */
  padPoints(): ReadonlyMap<string, PadPoint> {
    return padsOf(this);
  }

  /** State of a coasting row at `tick` in BCI of its body; null when it is not computed there (`clockPlan.localState`: it extends the row's forecast, which is state). */
  localState(rec: Pick<VesselRec, 'id'>, tick: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
    const row = rec instanceof VesselRec ? rec : this.vessels.get(rec.id);
    return row ? localState(this, row, tick) : null;
  }

  /**
   * THE ROW OF A MEMBER THAT LEAVES ITS ISLAND FOLLOWS THE VESSEL before the directory judges it (a host says it
   * ahead of `holder.toPassive`): where it is at the island's tick when its head is not past it, no forecast of
   * before, nothing acting on it, and nobody can command it when the vessel is not controllable.
   */
  rowSettled(vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3, foot: Footing | null, controllable: boolean): void {
    const row = this.vessels.get(vesselId);
    if (!row) return;
    if (row.headTick <= tick) this.setState(row, tick, bodyId, landed, r, v, foot);
    this.chains.delete(vesselId);
    row.integrated = false;
    row.inContact = false;
    if (!controllable) this.uncommanded(row);
  }

  /** The body an island is about, as its host holds it (the island it opened is about the body of its first vessel; a frame change). The record is not marked by this: a host that changes it at a frame change takes it by `islandRec` first. */
  islandBody(islandId: string, bodyId: string): void {
    const island = this.islands.get(islandId);
    if (island) island.bodyId = bodyId;
  }

  /** The number of the next directory input of an island, taken (a host numbers the seats it gives back by it; it takes the record by `islandRec` first, which marks it). Null when the directory has no such island. */
  nextInputSeq(islandId: string): number | null {
    const island = this.islands.get(islandId);
    return island ? island.inputSeq++ : null;
  }

  /** The words of a clock's hold (U18: the island of the clock is held for the ground of a body, and its host has the provider's sentence). False when the clock is not limited. */
  clockHeldText(clockId: string, text: string): boolean {
    const clock = this.clocks.get(clockId);
    if (!clock?.limitedBy) return false;
    clock.limitedBy = { ...clock.limitedBy, text };
    this.effect({ kind: 'clock', clockId: clock.id });
    return true;
  }

  // ---------------------------------------------------------------------------------------------- pads

  /** A session asks to launch (5.9): seated, queued or refused. `facts`: what the host measured of the vehicle (`analyzeVehicle`). */
  spawn(accountId: string, reqId: number, request: SpawnRequest, facts: VehicleFacts): SpawnAnswer {
    return this.done(spawn(this, accountId, reqId, request, facts));
  }

  /** The session withdraws its pending spawn; false when none waits (a seat that won the race stands). */
  cancelSpawn(accountId: string): boolean {
    return this.done(cancelSpawn(this, accountId));
  }

  /** The session has flown to the craft it was seated in on a pad: `maxStay` starts (9.4). */
  flownTo(accountId: string): boolean {
    return this.done(flownTo(this, accountId));
  }

  /** A vehicle stood ready on a pad with nobody aboard, for its owner, the owner's crew or anybody (`prepared.prepare`). */
  prepare(accountId: string, request: PrepareRequest, facts: VehicleFacts): PrepareAnswer {
    return this.done(prepare(this, accountId, request, facts));
  }

  /** Every site stands its own vehicles on their pads, now and after each launch. For a universe whose host measures vehicles (`UniverseDeps.vehicleFacts`). */
  tendStanding(): void {
    this.done(tendStanding(this));
  }

  /** What the pilot does with the vehicle on its pad (`pads.padAction`). A host asks `padCounting` first: nothing to say of a vehicle at rest. */
  padAction(vesselId: string, tick: number, armed: boolean, burning: boolean, again: boolean): void {
    this.done(padAction(this, vesselId, tick, armed, burning, again));
  }

  padCounting(vesselId: string): boolean {
    const rec = this.vessels.get(vesselId);
    return rec !== undefined && intervalOf(this, rec)?.interval.countTick != null;
  }

  /** When the range looks at a vehicle on its pad next (`pads.padLookDue`). */
  padLookDue(vesselId: string, tick: number, begun: boolean): number | null {
    return padLookDue(this, vesselId, tick, begun);
  }

  /** The host has moved a towed vessel: where it stands now, exactly. */
  towSettled(vesselId: string, tick: number, r: Vec3, foot: Footing | null): void {
    const rec = this.vessels.get(vesselId);
    if (rec && rec.status === 'passive' && rec.landed && rec.headTick <= tick) this.done(this.setState(rec, tick, rec.bodyId, true, r, { x: 0, y: 0, z: 0 }, foot));
  }

  liftedOff(vesselId: string, tick: number): void {
    this.done(liftedOff(this, vesselId, tick));
  }

  padCleared(vesselId: string, tick: number): boolean {
    return this.done(padCleared(this, vesselId, tick));
  }

  /**
   * THE HOST's WORD THAT THE GROUND UNDER A PAD IS WARM (`padKey` is `site/pad`, as
   * the effect `padWarm` names it): the launch booked on it is seated now (`pads.padWarm`). False when the pad has no booking
   * whose ground was being made ready (its request was withdrawn meanwhile: nothing to do).
   */
  padWarm(padKey: string): boolean {
    return this.done(padWarm(this, padKey));
  }

  /** `range`: false for a universe without a shared range (Practice: nothing is recovered there, so nothing at rest closes a pad). */
  padStates(siteId: string, facts: VehicleFacts | null = null, range = true): PadState[] {
    return padStates(this, siteId, facts, range);
  }

  /**
   * THE OPERATOR WITHDRAWS A PAD (9.3; review 1, finding 18): no new slot is given on it. A waiting request
   * that no other pad of its site takes is refused (`seatResult`: "The pad was withdrawn and no other pad of the
   * site takes the vehicle"); the others are told their new estimate, with the reason `padWithdrawn` when it grew.
   */
  withdrawPad(siteId: string, padId: string): boolean {
    return this.done(withdrawPad(this, siteId, padId));
  }

  /**
   * THE RULES CHANGE WHILE THE UNIVERSE RUNS (13.3: the `rules` message; review 1, finding 18). The new rules are
   * in force from this call: the pads take their class limits from them, every interval's timers are armed
   * again by them, every clock is planned again, and THE QUEUE IS VALIDATED AGAIN: a waiting request whose
   * vehicle no pad of its site takes any more is refused with "The vehicle no longer fits a pad of this site
   * (the rules changed)", one whose account is over the new ship slots with "The rules changed. All N ship
   * slots are in use"; everybody else is told the place and the estimate again.
   */
  setRules(rules: UniverseRules): void {
    this.rules = rules;
    // (The rules in force are part of what a restart reads: `meta/rules`.)
    this.touch('meta', 'rules');
    rulesChanged(this);
    // (A clock at 1x has no plan the rules could change; one that warps, or is asked to, is planned again by the new ladder, caps and windows.)
    for (const clock of [...this.clocks.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) if (this.clocks.has(clock.id) && (clock.rate > 1 || clock.requestedRate > 1)) planClock(this, clock);
    this.settled();
  }

  rangeSafety(vesselId: string, altitude: number, falling: boolean, impact: { latitude: number; longitude: number } | null): boolean {
    return this.done(rangeSafety(this, vesselId, altitude, falling, impact));
  }

  /** Wreckage that has rested inside a keep-out for `restRecoveryTime` is cleared, a craft left on a mount is towed. Returns their ids. */
  recoverResting(): string[] {
    return this.done(lookAtRange(this));
  }

  // -------------------------------------------------------------------------------------------- expiry

  /** The sweep of 15.5 when it is due. A host calls this first, before it answers a request (6.2: nothing runs while nobody asks). */
  sweepIfDue(): SweepReport | null {
    return this.done(sweepDue(this) ? sweep(this) : null);
  }

  sweep(): SweepReport {
    return this.done(sweep(this));
  }

  /** The universe was down between two wall times (U19). */
  noteOutage(fromWallMs: number, toWallMs: number): boolean {
    return this.done(noteOutage(this, fromWallMs, toWallMs));
  }
}
