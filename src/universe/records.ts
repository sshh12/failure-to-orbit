/**
 * The records of the directory: vessels, clocks, islands as the directory
 * knows them, accounts and their sessions, and what the directory hands to whoever hosts it (`Effect`).
 *
 * A passive vessel costs one `VesselRec` and one craft entry and nothing else: its forecast chain exists
 * only while somebody needs it (`Universe.chains`), it is on no clock and it has no timer.
 */
import type { BodyId, VehicleId } from '@/core/contracts/defs';
import type { AccountId, PartKey, PrincipalId } from '@/core/contracts/ids';
import type { CensusKind, ClockKind, TimeLimit, TimeOffer, TimeProposal } from '@/core/contracts/net';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { CraftRow, HolderRef, RemovalReason, ShipEnd, VesselStatus } from '@/core/contracts/universe';
import type { HomeEffect, HomeRefusal } from '@/core/contracts/time';
import type { IslandInput, ReservationState } from '@/sim/island';
import type { Footing } from './footprint';
import type { Principal } from './principal';

/** Ticks per second, and conversions of the rules' seconds. */
export const TPS = TICKS_PER_SECOND;
export const ticksOf = (seconds: number): number => Math.round(seconds * TPS);
export const msOf = (seconds: number): number => Math.round(seconds * 1000);

/**
 * THE ORDER OF A WALK THAT DECIDES OR SAYS SOMETHING (review 1, finding 3): by id. A directory restored from
 * its store holds its maps and sets in key order, the one that never stopped in the order things happened:
 * whatever is done to "each island of the clock" or "each clock" in turn is done in this order, in both.
 */
export const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export const byPrincipal = <T extends { principal: PrincipalId }>(a: T, b: T): number => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0);
export const byVessel = <T extends { vesselId: string }>(a: T, b: T): number => (a.vesselId < b.vesselId ? -1 : a.vesselId > b.vesselId ? 1 : 0);

/** Who directory decisions are stamped with as island inputs: it sorts before every principal. (`IslandInput.accountId` names who acts, a principal.) */
export const DIRECTORY_ACCOUNT = '';

export type Craft = CraftRow;

/** The reservation of a passive vessel (U4). */
export interface Reservation {
  islandId: string;
  clockId: string;
  /** The island epoch that fences it. */
  epoch: number;
  /** The island tick it was granted at, and whether a first touch has committed it. */
  tick: number;
  committed: boolean;
}

/** What waits for a reserved vessel's release (U4, "order against everything else"). */
export type DeferredAct =
  | { kind: 'remove'; reason: RemovalReason }
  | { kind: 'fate' }
  | { kind: 'safing'; reason: RemovalReason };

/**
 * A row of the directory. `state` is the state at `headTick`: BCI position and velocity about `bodyId`
 * (`landed` false), or latitude, longitude (rad) and altitude (m) in `x`, `y`, `z` with a zero velocity
 * (`landed` true). Kept flat, on purpose: 50,000 of these are resident.
 */
export class VesselRec {
  /**
   * WHO IS TOLD THAT THE ROW CHANGED (review 1, finding 3): the directory's sets of rows to write ahead with
   * the next batch, whole (`rows`: an index column changed) or their live part alone (`live`: `VesselLive`).
   * Set when the row enters the directory. THE MEMBERS BELOW THAT ARE WRITTEN AS A PAIR OF ACCESSORS SAY SO
   * THEMSELVES when they are assigned: no rule has to remember to. What is changed in place is said by
   * whoever changes it (`UniverseCore.touchRow`): the crafts, a member of the reservation, the kind; and the
   * state vector and what an island reports with it (`UniverseCore.setState`, `touchLive`).
   */
  watch: { rows: Set<string>; live: Set<string>; /** 5.2: the clocks whose carried craft changed (`UniverseCore.carryLooks`). */ clocks: Set<string>; /** The vehicles on a pad that were put on another clock (`pads.settlePads`). */ pads: Set<string> } | null = null;

  private rowChanged(): void {
    this.watch?.rows.add(this.id);
  }

  private liveChanged(): void {
    this.watch?.live.add(this.id);
  }

  private _status: VesselStatus = 'passive';
  get status(): VesselStatus {
    return this._status;
  }
  set status(v: VesselStatus) {
    this._status = v;
    this.rowChanged();
  }

  private _islandId: string | null = null;
  /** The island that holds it; null = the directory. */
  get islandId(): string | null {
    return this._islandId;
  }
  set islandId(v: string | null) {
    this._islandId = v;
    this.rowChanged();
  }

  private _epoch = 0;
  get epoch(): number {
    return this._epoch;
  }
  set epoch(v: number) {
    this._epoch = v;
    this.rowChanged();
  }

  headTick: number;
  bodyId: BodyId;
  landed = false;
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  radius: number;
  massKg: number;

  private _clockId: string | null = null;
  /** The clock it is on (attended, cruising) or paced by (unattended, reduced, and a passive vessel's pacing clock for its fate). */
  get clockId(): string | null {
    return this._clockId;
  }
  set clockId(v: string | null) {
    if (this._pad !== null && v !== this._clockId) this.watch?.pads.add(this.id);
    this._clockId = v;
    this.rowChanged();
  }

  private _reservation: Reservation | null = null;
  get reservation(): Reservation | null {
    return this._reservation;
  }
  set reservation(v: Reservation | null) {
    // 5.2: a reservation puts the craft of the vessel among what the reserving clock carries; its end takes them
    // out. Both clocks are looked at again before the call returns (`clockPlan.settleCarry`).
    if (this._reservation) this.watch?.clocks.add(this._reservation.clockId);
    if (v) this.watch?.clocks.add(v.clockId);
    this._reservation = v;
    this.rowChanged();
  }

  private _mergedInto: string | null = null;
  get mergedInto(): string | null {
    return this._mergedInto;
  }
  set mergedInto(v: string | null) {
    this._mergedInto = v;
    this.rowChanged();
  }

  private _splitInto: string[] | null = null;
  get splitInto(): string[] | null {
    return this._splitInto;
  }
  set splitInto(v: string[] | null) {
    this._splitInto = v;
    this.rowChanged();
  }

  private _lineageTick: number | null = null;
  get lineageTick(): number | null {
    return this._lineageTick;
  }
  set lineageTick(v: number | null) {
    this._lineageTick = v;
    this.rowChanged();
  }

  /** Moves with every written change of the row and with every manoeuvre the census is told of (`islands.reportIsland`): the census delta and the planning cache are keyed by it. */
  revision = 0;
  /** Up-time the census was last told of a trajectory of this row that changed otherwise than by coasting (at most once per `censusRefreshInterval`). */
  toldUpMs = 0;

  private _expiryBaseWallMs = 0;
  /**
   * Wall time it was left: when its last pilot left the seat; of what nobody owns, of the world's own and of what cannot be flown, when it came
   * out of its last island; or when its owner gave it up. A wreck, debris and what is nobody's are kept from then on (./keep.ts).
   */
  get expiryBaseWallMs(): number {
    return this._expiryBaseWallMs;
  }
  set expiryBaseWallMs(v: number) {
    this._expiryBaseWallMs = v;
    this.rowChanged();
  }

  private _integrated = false;
  /** Not coasting: thrust, atmosphere or contact acts on it (reported by its island). */
  get integrated(): boolean {
    return this._integrated;
  }
  set integrated(v: boolean) {
    if (v !== this._integrated) this.liveChanged();
    this._integrated = v;
  }

  private _inContact = false;
  get inContact(): boolean {
    return this._inContact;
  }
  set inContact(v: boolean) {
    if (v !== this._inContact) this.liveChanged();
    this._inContact = v;
  }

  private _softCapture = false;
  get softCapture(): boolean {
    return this._softCapture;
  }
  set softCapture(v: boolean) {
    if (v !== this._softCapture) this.liveChanged();
    this._softCapture = v;
  }

  private _pad: string | null = null;
  /** The pad it stands on, as `site/pad`; null when it stands on none. */
  get pad(): string | null {
    return this._pad;
  }
  set pad(v: string | null) {
    this._pad = v;
    this.rowChanged();
  }

  private _restSinceTick: number | null = null;
  /** A vessel of an island at rest where a pad has to be cleared of it: the island tick the range first found it there (`range.recoverResting`); null otherwise. */
  get restSinceTick(): number | null {
    return this._restSinceTick;
  }
  set restSinceTick(v: number | null) {
    if (v !== this._restSinceTick) this.liveChanged();
    this._restSinceTick = v;
  }

  private _clearedTick: number | null = null;
  /** The tick at which it cleared the pad it was launched from (`pads.padCleared`): it is at rest inside a keep-out again only by a report of its island after that. */
  get clearedTick(): number | null {
    return this._clearedTick;
  }
  set clearedTick(v: number | null) {
    this._clearedTick = v;
    this.liveChanged();
  }

  private _liftoffTick: number | null = null;
  /** The tick it lifted off the pad it was launched from (its clamps let go): where its mission time counts from. */
  get liftoffTick(): number | null {
    return this._liftoffTick;
  }
  set liftoffTick(v: number | null) {
    this._liftoffTick = v;
    this.liveChanged();
  }

  private _underRange = false;
  /**
   * THE RANGE JUDGES IT (`pads.rangeSafety`): it was launched from a pad, or shed by such a launch, and has neither come
   * to rest since nor been above the top of the range (`UniverseCore.setState` ends it, for good).
   */
  get underRange(): boolean {
    return this._underRange;
  }
  set underRange(v: boolean) {
    if (v !== this._underRange) this.liveChanged();
    this._underRange = v;
  }

  private _rangeWarnedTick: number | null = null;
  /** The island tick its pilot was warned at that it falls toward a pad where another vehicle stands; null while it does not. */
  get rangeWarnedTick(): number | null {
    return this._rangeWarnedTick;
  }
  set rangeWarnedTick(v: number | null) {
    if (v !== this._rangeWarnedTick) this.liveChanged();
    this._rangeWarnedTick = v;
  }

  private _committedUpMs = 0;
  /**
   * Up-time at which ITS PRESENCE WHERE IT IS, ON THE COAST IT IS ON, WAS COMMITTED (U5; lead decision F4 of
   * 2026-12-01, which replaces D9). A passive vessel committed its coast from its head on when it went passive
   * (its owner parked it): whatever clock reaches a tick of that coast later finds it there first. The release
   * of an uncommitted reservation and the owner's taking the seat leave it: the vessel is exactly as it was. A
   * vessel on a clock commits its presence when it becomes solid there by an act (a jump's landing, the end of
   * a cruise, a claim) and again whenever its island reports that its trajectory changed otherwise than by
   * coasting (it was flown to where it is).
   */
  get committedUpMs(): number {
    return this._committedUpMs;
  }
  set committedUpMs(v: number) {
    this._committedUpMs = v;
    this.liveChanged();
  }

  constructor(
    readonly id: string,
    public kind: CensusKind,
    public crafts: Craft[],
    headTick: number,
    bodyId: BodyId,
    radius: number,
    massKg: number,
  ) {
    this.headTick = headTick;
    this.bodyId = bodyId;
    this.radius = radius;
    this.massKg = massKg;
  }

  /** How it stands: how far it reaches over the ground, and what carries it (./footprint.ts); null: not at rest, or not measured yet. */
  foot: Footing | null = null;

  get holder(): HolderRef {
    return this.islandId === null ? { kind: 'directory' } : { kind: 'island', islandId: this.islandId };
  }
}

/** A member of a clock. */
export interface MemberRec {
  principal: PrincipalId;
  accountId: AccountId;
  vesselId: string;
  /** Bound to the rate (party, one assembly with another pilot, the live or a cohort clock); else a guest. */
  bound: boolean;
  requestedRate: number;
  /** Has explicitly accepted the request in force (made it, or answered its prompt, or follows its author). */
  accepted: boolean;
  /** The acceptance was given ONLY BY FOLLOWING the author of the request in force (U6): it ends when the account stops following that author (`sessions.strikeAcceptance`). Absent: it is the account's own. */
  byFollow?: boolean;
}

/** An open proposal on a clock (U6, U9) with who has answered. */
export interface ProposalRec extends TimeProposal {
  /** Who of the account asks. */
  from: PrincipalId;
  accepted: Set<PrincipalId>;
  declined: Set<PrincipalId>;
  /** The visitor's vessel an advance is asked for. */
  forVesselId: string | null;
  /** The ship whose pilots are asked, on a clock they share with everybody (the live clock, a cohort): they leave it together or not at all. Null: the bound members of the clock. */
  ofVesselId: string | null;
  /** To come home: everybody who comes along, in whatever craft or on foot, asker included. Absent: who sits in the ship. */
  company?: readonly PrincipalId[];
}

/** A clock. The schedule is the closed form of `clockTickAt`. */
export interface ClockRec {
  id: string;
  kind: ClockKind;
  tick0: number;
  anchorUpMs: number;
  rate: number;
  untilTick: number | null;
  limitedBy: TimeLimit | null;
  /** Private: the one pilot who made it. */
  host: PrincipalId | null;
  /** Cohort: the lead over the live clock, ticks. */
  leadTicks: number;
  /** The rate its host or its bound members ask for; `rate` is what the situation allows of it. */
  requestedRate: number;
  members: Map<PrincipalId, MemberRec>;
  /** Every vessel on the clock or paced by it. */
  vessels: Set<string>;
  proposals: ProposalRec[];
  /** Who explicitly accepted the request in force (the carry limit of 5.2 exempts the craft of their accounts). */
  acceptedBy: Set<PrincipalId>;
  /** Tick the last screening of U10 cleared the clock to; null = not screened (at or below the physics warp). */
  clearedTo: number | null;
  /** A tick the pilot asked to warp to (`warpTo`), or the meeting tick; the clock stops there. */
  stopAtTick: number | null;
  /** U18: the island of this clock is behind (overload or a hold), and the clock it left for that. */
  behind: boolean;
  behindOf: string | null;
  /** The rate of real time its executor achieves while it is behind (0 = held); null when it holds real time. */
  behindRate: number | null;
  /** What `untilTick` is: the plan acts on it when the schedule gets there. */
  untilWhy: 'soi' | 'horizon' | 'chainEnd' | 'ladder' | 'encounter' | 'approach' | 'leadCap' | 'carryLimit' | 'stopAt' | 'cleared' | null;
  /** A clock nobody is on that paces an un-paced run (U13): the deferred lane steps it as fast as a core is free. */
  unpaced: boolean;
  revision: number;
  /**
   * A CHANGE OF RATE DECIDED AND NOT YET IN EFFECT (request universe-directory-49 B; the lead's answer to request lead-20):
   * on a directory of a shared universe a change at or below the physics warp takes effect `time.rateChangeLead` after it
   * is decided (`clockPlan.planClock`). The schedule runs at `rate` up to `pending.upMs` - never past `pending.tick`
   * before it - and at `pending.rate` from there (`clockTickAt` reads it); at `pending.upMs` it is anchored again there
   * (`onClockChange`). Told in the clock's word (`ClockState.pending`); the `rate` input of every island of the clock is
   * queued at `pending.tick`. Absent whenever nothing is pending (a clock that never had a change pending is stored as it
   * always was).
   */
  pending?: { tick: number; upMs: number; rate: number };
  /** Transient, never stored: its plan is being made (a fork from inside the plan does not make it again). */
  planning?: boolean;
}

/** A copy of a passive vessel inside an island (U4). */
export interface CopyRec {
  vesselId: string;
  admittedFromHead: number;
  reservation: ReservationState;
  /** The island tick since which the copy has been outside the armed margin; null while inside. */
  outsideSinceTick: number | null;
}

/** An island as the directory knows it. */
export interface IslandRec {
  id: string;
  clockId: string;
  epoch: number;
  /** The tick the island has stepped to (it may trail its clock by the commit lag). */
  tick: number;
  bodyId: BodyId;
  vessels: Set<string>;
  copies: Map<string, CopyRec>;
  mergeTick: number | null;
  mergeWith: string | null;
  heldFor: Set<'reservation' | 'terrain' | 'pilots' | 'merge'>;
  /** Sequence number of the next directory input of this island. */
  inputSeq: number;
  /** A threshold watch is on (6.2): no commit lag. */
  thresholdWatch: boolean;
  /**
   * U5 pairs under clearance in this island: `a|b` -> the tick it began, the later arrival as the pair stands
   * (`claims.laterArrival`: the commit order, else the attended one, else the larger id), which of the two had
   * committed its presence later in up-time when the pair began, and whether the two commits could not be
   * ordered then (`tied`: only then does who is aboard decide).
   */
  clearing: Map<string, { a: string; b: string; later: string; laterByCommit: string; tied?: boolean; sinceTick: number; /** The tick of a timeout at which the pair was left standing (no clean place, its pilot flying): judged again `clearingTimeout` after it. */ retryTick?: number }>;
  dissolved: boolean;
  /**
   * THE `rate` INPUTS THE PLANNER QUEUED IN THIS ISLAND (request universe-directory-49 B; universe F23): each tick ahead at
   * which its queue holds one, with the rate its queue will leave the island at there (the last such input given) - a
   * pending change's, or one restating what a later plan's schedule has at a withdrawn change's tick. Every plan of the
   * island's clock restates the schedule it makes at each of them still ahead where it differs (`clockPlan.planClock`).
   * Absent when there is none. Written with the record.
   */
  rateAt?: [tick: number, rate: number][];
  /** Calls refused for an old epoch that are in the journal already, as `<epoch>:<call>` (`islands.refusedCall`). Written with the record. */
  refused?: Set<string>;
  /** The tick and the up-time of the island's last report (what it has looked at; U5 tells an appearance from an approach by it). */
  lastReportTick: number;
  lastReportUpMs: number;
  /** The report before that one. */
  prevReportTick: number;
  prevReportUpMs: number;
}

/** An account as the directory keeps it. */
export interface AccountRec {
  id: AccountId;
  callsign: string;
  sessions: number;
  lastSessionWallMs: number;
  /** Accounts linked with this one (a party), and the pilot whose proposals are accepted automatically. */
  links: Set<AccountId>;
  follow: AccountId | null;
  /** Rate limits (26): up-times of the last `Time` messages, of the last proposal, and cooldowns by key. */
  timeMessageUpMs: number[];
  /** 26, `limits.replanCpuBudget`: what the account's time requests took of the directory's CPU, each with the up-time it was spent at (one window of them). Transient. */
  cpuSpent: { upMs: number; ms: number }[];
  /** 26 (review 3, finding 2): the climb of the warp ladder in the present window - its first raise's up-time and the highest rate asked since (`timeRules.timeCharge`); stored with the account, as `timeMessageUpMs` is (a restored directory counts the next raise as the one that never stopped). Absent: none. */
  timeClimb?: { sinceUpMs: number; top: number };
  lastProposalUpMs: number | null;
  cooldowns: Map<string, number>;
  /** The ships of the account that ended, or that somebody took after their date, while its pilot was not aboard, oldest first (`Universe.removedWhileAway`). When the session that was told ends, only those stay that can still be boarded. */
  removedShips: Omit<import('@/core/contracts/net').RemovedShip, 'boardable'>[];
  /** The craft of the account that the range MOVED while it had no session (U5 at the timeout), oldest first (`Universe.movedWhileAway`). Emptied like `removedShips`. Absent: none. */
  movedShips?: MovedShip[];
  /** The number of the last station anybody of the account sat down at, 1 to 255 and round again: never the same twice running, whatever ended in between. */
  station?: number;
}

/**
 * A craft of an account that the range moved to clear another craft while its owner had no session (U5 at the
 * timeout: by the commit order the later arrival of a pair can be a ship whose owner is away; the second review's
 * finding N2). Nothing was removed: the ship is where the range put it, and its owner is told that, how far, and
 * when: `ShipsMessage.moved` of the wire (protocol 6; `messages.shipsOf`). The
 * shape is the wire's.
 */
export type MovedShip = import('@/core/contracts/net').MovedShip;

/** Somebody who can take a seat: the session of an account, at most one of it (a second one takes the first over), or one of its goals. */
export interface PilotRec extends Principal {
  sessionId: string;
  /** A goal's own account of what it asked of time (`principal.askedOf`); absent: the account's. */
  asked?: Pick<AccountRec, 'timeMessageUpMs' | 'cpuSpent' | 'timeClimb' | 'lastProposalUpMs'>;
  /** The session that last sat down at the levers of the seat; another one of the account (a second page, in its menu) has the link and not the levers (`sessions.hasHands`). Absent: never seated. */
  handsOf?: string;
  connected: boolean;
  /** Up-time the socket was declared lost at; null while connected. */
  lostUpMs: number | null;
  /** The seat: the vessel, and the clock the pilot is a member of. */
  vesselId: string | null;
  clockId: string | null;
  /** Seated at hold (rate 0): the vessel is passive, the seat is kept. */
  holding: boolean;
  lastInputUpMs: number;
  lastStampedTick: number;
  /** Has flown to the craft it was seated in on a pad (9.4: `maxStay` starts then). */
  flown: boolean;
  target: string | null;
  /** How many entries its account's list of ended ships had when this session began: they go when it ends. What was added since is stated to it as well, and once more to the next one: this one may have closed the page before it looked. */
  removedTold: number;
  /** The same count of `AccountRec.movedShips` (absent: 0). */
  movedTold?: number;
  /** The clock from whose acceptances the account was struck when its hands left the levers (`sessions.handsOff`): the acceptance stands again when they are back on the same seat. Null or absent: none. */
  lostAccepted?: string | null;
  /**
   * THE CRAFT THEY SIT IN BY THE SEAT THE DIRECTORY GAVE: the one the seat's `station` input names (`sessions.SeatAsked`), kept
   * while they are seated; a dock or an undock does not change it. Until the seat's stamp the island holds no seat of theirs
   * (the input waits in its queue), and an undock before it puts them where that input will: in the piece that holds this
   * craft (`lineage.undock`), as the island does at the stamp. Absent: they were never seated.
   */
  seatCraft?: string;
  /** The place the seat is at: the one that was named, else the one an island gives who names none. Counts while seated; absent: nobody can tell. */
  seatAt?: { key: PartKey; item: string; named: boolean };
  /** The number of the station the seat is at (`Seated.number`): what they say names it, so nothing said at the last one reaches this one. */
  station: number;
}

/** An open question of one pilot to another: to link, to meet at a tick (`meetTick`), or to come to the asker's time (`invite`). */
export interface PendingPrompt {
  from: AccountId;
  to: AccountId;
  meetTick: number | null;
  /** Up-time it lapses at. */
  untilUpMs: number;
  invite?: true;
  /** The inviter was told that the other one tried and could not. */
  refusedTold?: true;
}

/** A pad of a site as the directory keeps it: its class, its limits, where it is, and its one timetable. */
export interface PadRec {
  key: string;
  siteId: string;
  padId: string;
  bodyId: BodyId;
  class: 'light' | 'medium' | 'heavy';
  maxLiftoffMass: number;
  maxDiameter: number;
  keepOutRadius: number;
  /** What stands inside `mountRadius` blocks the pad; what is left inside `towRadius` is towed to `parking` at the count. */
  mountRadius: number;
  towRadius: number;
  parking: NonNullable<import('@/core/contracts/defs').PadDef['parking']> | null;
  latitude: number;
  longitude: number;
  altitude: number;
  /** The mount's top over the pad's point, m. */
  mountHeight: number;
  timetable: import('./timetable').PadTimetable;
  /** Withdrawn by the operator: no new slot is given on it. */
  withdrawn: boolean;
}

/** Where a pad is, as a host of islands reads it (9.4: the shared range; `Universe.padPoints`): its body, its point, its mount and its keep-out. */
export type PadPoint = Readonly<Pick<PadRec, 'bodyId' | 'latitude' | 'longitude' | 'altitude' | 'keepOutRadius' | 'mountRadius'>>;

/** A launch request that waits for a pad (the visible launch queue of 5.9). */
export interface QueueEntry {
  principal: PrincipalId;
  accountId: AccountId;
  reqId: number;
  request: import('@/core/contracts/session').SpawnRequest;
  facts: VehicleFacts;
  padClass: 'light' | 'medium' | 'heavy';
  clockId: string;
  /** Order of arrival. */
  seq: number;
  /**
   * What was last told: the place and the moment the wait was estimated to end at, IN UP-TIME (review 2, N7: a
   * wait is counted on the clocks, which stand while the universe is down; kept as a wall time, every quote
   * was "passed" by the length of an outage and the next telling gave that length as a pad's delay).
   */
  toldPosition: number;
  toldReadyUpMs: number;
  /** The kind of delay last told with the estimate (lead decision F12); null = the plain plan. */
  toldReason: import('@/core/contracts/net').LaunchDelay['kind'] | null;
  /**
   * THE PAD BOOKED FOR IT WHILE ITS GROUND IS MADE READY (`site/pad`): the request
   * is served - an interval of its own in that pad's timetable, phase 'warming' - and waits for the host's word that the
   * ground is warm (`pads.padWarm`), first in the queue's order. Absent: it waits for a pad.
   */
  pad?: string;
}

export type NoticeKind = 'departure' | 'arrival' | 'clearing' | 'keepOut' | 'range' | 'info' | 'inconsistency' | 'behind' | 'invite';

/**
 * Everything the directory hands to its host besides the answer of the call: in the order it happened. The `accountId` of a
 * seat, a prompt, an offer or an answer names who it is for, a principal: what a goal is told is not its owner's to read. A
 * notice is for accounts.
 */
export type Effect =
  /** A stamped, journaled input of an island (reservation results, timers, removals, merge ticks, rates, destructs, seats). */
  | { kind: 'islandInput'; islandId: string; input: IslandInput }
  /** A passive vessel is loaded into an island as an Armed copy (the host encodes it and adds it at `tick`). */
  | { kind: 'admit'; islandId: string; vesselId: string; tick: number; admittedFromHead: number }
  /** Authority over a vessel moved (6.1): serialise at `tick`, the receiver acknowledges, then steps. */
  | { kind: 'handover'; vesselId: string; from: HolderRef; to: HolderRef; epoch: number; tick: number }
  /** An island must exist (a seat, a rate at or below the physics warp, an unattended run) or is gone. */
  | { kind: 'islandOpen'; islandId: string; clockId: string; tick: number; vesselIds: string[]; reason: 'seat' | 'materialise' | 'run' | 'fate' | 'split' | 'walk' }
  | { kind: 'islandClosed'; islandId: string; tick: number }
  /**
   * A piece of debris is in the Reduced tier from `tick`: held by the directory, stepped by
   * its host at `time.reducedStep`, paced by `clockId` and solid to the islands of that clock. `from`: the
   * island it left, or null when it was passive and its fate began (U13).
   */
  | { kind: 'reduced'; vesselId: string; clockId: string; tick: number; from: string | null }
  /** The clock that paces a passive vessel's fate changed (5.1): its host steps it with that clock's objects from here; null = nothing paces it (a clear orbit, at rest). */
  | { kind: 'paced'; vesselId: string; clockId: string | null }
  /**
   * Parked vessels stand at `to`, the live clock's tick, and not where their heads were, `from`: a company came home from ahead, or
   * the fate of one waited behind for somebody. Their host holds each at the state of its row there, its own time (age, craft) as it
   * was. `turned`: it turned with its body in between, attitude and all.
   */
  | (HomeEffect & { turned?: boolean })
  /** An object of the Reduced tier, or a passive vessel a clock paces, entered an island of that clock as a member (6.2: "admitted to that island and stepped in the Full tier there"). */
  | { kind: 'absorbed'; islandId: string; vesselId: string; tick: number }
  /** U5: contact and capture between a pair are off (`on`), the later arrival is inhibited and pushed clear with `accel` m/s^2 along the line of centres; or the pair is clear again. */
  | { kind: 'clearing'; islandId: string; a: string; b: string; later: string; on: boolean; accel: number; tick: number }
  /**
   * U5 at the timeout (lead decision D-U5): the later arrival of a pair that did not clear is MOVED at `tick` by
   * `dr` (m) with its velocity changed by `dv` (m/s), both in the axes of the body-centred inertial frame; the
   * host applies it to the island's member as a stamped, journaled pose correction. `distance` is the length of `dr`.
   */
  | { kind: 'relocate'; islandId: string; vesselId: string; awayFrom: string; dr: { x: number; y: number; z: number }; dv: { x: number; y: number; z: number }; distance: number; tick: number }
  /**
   * A passive vessel at rest was TOWED off a pad: its row stands there from `tick`, and the host puts the vessel it holds
   * there. `from`, `to` (rad): the places of the bottom of the pile it is of; the vessel keeps its own about it.
   */
  | { kind: 'towed'; vesselId: string; from: { latitude: number; longitude: number }; to: { latitude: number; longitude: number }; tick: number }
  /** A craft of the vessel changed hands, its name or who may do what with it: what is held and stored of the vessel says so from here. */
  | { kind: 'owner'; vesselId: string }
  | { kind: 'clock'; clockId: string }
  | { kind: 'offer'; accountId: PrincipalId; vesselId: string | null; offers: TimeOffer[]; text: string }
  | { kind: 'notice'; accountIds: AccountId[]; notice: NoticeKind; text: string; vesselIds: string[]; untilUpMs: number | null }
  | { kind: 'removed'; vesselId: string; reason: RemovalReason; tick: number | null }
  /** A ship ended at `tick`, in the island that held it: its vessel was removed, or nothing that is left of it can be flown (`UniverseCore.shipEnded`). `name`: as everybody reads it, with whose it was. */
  | { kind: 'shipEnded'; vesselId: string; name: string; ownerId: string | null; reason: ShipEnd; tick: number }
  | { kind: 'census'; vesselId: string }
  | { kind: 'seat'; accountId: PrincipalId; vesselId: string | null; clockId: string | null }
  | { kind: 'prompt'; accountId: PrincipalId; proposalId: string; clockId: string }
  | { kind: 'padReleased'; accountId: PrincipalId | null; siteId: string; padId: string; reason: 'cleared' | 'rolledBack' | 'safed' }
  /**
   * A PAD IS BOOKED FOR A LAUNCH AND ITS GROUND IS TO BE MADE READY (a directory
   * whose host warms a pad's ground, `UniverseDeps.warmsPads`): the host warms the collision surface under the pad
   * (`HostOptions.warmPad`, asked at every pass) and says when it is warm (`Universe.padWarm`); the craft is built and
   * seated after that, on a warm surface. Said when the interval is booked and again by a directory restored with it.
   * `latitude`, `longitude` in radians, `altitude` in metres, as `PadRec`.
   */
  | { kind: 'padWarm'; siteId: string; padId: string; bodyId: string; latitude: number; longitude: number; altitude: number }
  | { kind: 'spawnQueued'; accountId: PrincipalId; reqId: number; position: number; etaSeconds: number; padClass: 'light' | 'medium' | 'heavy'; /** Why the estimate is longer than the plain plan, or than what was told before (lead decision F12); null while it is the planned one. */ reason: import('@/core/contracts/net').LaunchDelay | null }
  | { kind: 'seatResult'; accountId: PrincipalId; reqId: number; ok: boolean; vesselId: string | null; clockId: string | null; reason: string | null }
  | { kind: 'log'; what: string; detail: string };

/** A refusal of a time request with its reason and, where one exists, the alternative (U8). */
export interface TimeAnswer {
  ok: boolean;
  reason?: string;
  /** The latest clean tick (a refused jump), or the tick a cap allows. */
  alternativeTick?: number;
  /** The rate applied, when the request was a rate and was clamped. */
  rate?: number;
  /** The proposal a request became (a shared clock). */
  proposalId?: string;
  /** The clock the pilot is on afterwards. */
  clockId?: string;
  /** Why nobody came home, for whoever goes on from it (`people`: it is tried again). */
  why?: HomeRefusal;
}

/** What a vessel a session spawns is made of, as the caller measured it (`analyzeVehicle`; never a vehicle id in engine code). */
export interface VehicleFacts {
  vehicleId: VehicleId;
  massKg: number;
  diameter: number;
  radius: number;
  /**
   * The height of the vehicle's origin over the mount it stands on, m. Given for a vehicle that may stand on a pad without
   * any host having built it (its row is all that is shown of it from afar); without it the row is at the pad's point
   * until its host states it.
   */
  originHeight?: number;
  command: boolean;
}
