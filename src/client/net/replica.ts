/**
 * THE PREDICTING REPLICA
 * (docs/handoff/universe-directory.md 0.A): the island code itself
 * in predict mode, standing AHEAD of the server, fed by what the wire carries and by the pilot's own inputs.
 *
 * What it keeps:
 *   the ring    the island's bytes at every tick it stood at in the last `ringTicks` (after its own step to
 *               the tick, before anything stamped with it), and beside each the pose of every member as it
 *               was when the tick was left (what a key or a delta of that tick is compared with);
 *   the log     everything that is true AT a tick, by tick: the server's operations (by `seq`), the pilot's
 *               own inputs (at the tick each was applied at: its stamp, or the tick the server acknowledged),
 *               the control states the frames report for the other helms, the commands the island's events
 *               tell of, and the pose corrections a key or a delta asked for.
 *
 * THE ORDER AT A TICK k (the rule of a replica): the operations stamped k by `seq`; the pose corrections of
 * k; the pilot's own inputs of k; the other helms' control states of k in arrival order; the commands of the
 * events of k; then the step from k.
 *
 * RECONCILIATION. Whatever arrives for a tick the replica has left marks that tick; before the next advance
 * the replica RESTORES the newest ring entry at or before it, and REPLAYS to where it stood with the log.
 * The physics state is never smoothed: the difference between what was drawn and what is true now is handed
 * out as a correction (`Correction`) and the session keeps it as a visual offset that decays. A tick older
 * than the ring cannot be reached: `needsResync` is set and the session asks the server for its island.
 *
 * THE SERVER'S SCHEDULE (protocol 9; request contact-docking-6: WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT
 * ITS REPLICAS ARE TOLD; `ReplicaOptions.followSchedule`). A tick is advanced by a step (every member integrated: its
 * thermal state and step count with it) or on rails, and the two do not give the same bits; the server steps where a
 * replica cannot see why (a contact it follows, an input of another account). Its `stepped` records name every tick it
 * stepped from. EVERY TICK WHOSE SCHEDULE THE REPLICA HAS BEEN SENT (before `scheduleTo`: the newest frame, the newest
 * record) IS ADVANCED BY IT, with the island's own rule (src/sim/island/schedule.ts `followSchedule`). AHEAD OF THAT (the
 * prediction) the replica keeps its own rule - a step while its island must integrate, else rails - and remembers what it
 * did; when the schedule of those ticks arrives the two are compared and the first tick at which they differ is
 * replayed like any other arrival for the past (cause 'schedule').
 *
 * WHERE IT LANDS IS THE CANONICAL CUT (`ReplicaOptions.canonicalCut`, default true; the lead's
 * decision of 2026-12-08 on contact-docking's review 2, finding 5, and its correction of the same day: contact-docking's
 * 0563925c and 27d08111). A rails advance cut elsewhere gives other bits (a turning member's attitude is carried per
 * advance; the upkeep, and the Armed tier with it, runs at every landing), so the replica lands where its server does: at
 * the grid of the island's rate (`cutStride(rate)`: the control interval times the rate, 30 landings a second of real time
 * at any warp), every tick it steps, every tick a record of its log names (an operation's stamp, a run's first tick and
 * stamp) and every tick its rate changes (its `rate` input, carried, foretold by the clock's word `clockRate`; the island's rate is its own state, in
 * its bytes) - `landingsBetween` of src/sim/island/schedule.ts, the one rule both sides read. A CLOCK'S JUMP IS ONE LANDING
 * (island codec version 7): the host's `jump` input, carried, puts the island's next landing at
 * its `toTick` in one rails advance; WHERE ITS ISLAND LANDS NEXT THE REPLICA ASKS THE ISLAND (`Island.nextCutTick`: its grid,
 * or its jump in force) and derives no grid of its own; the landings it puts to its server's are `landingsBetween` with the
 * carried jumps beside the rates (`checkSchedule`). Its islands are under
 * `Island.canonicalCut`; the ticks it has been told are followed with `followSchedule(.., { cut: 'canonical' })`, one
 * landing an advance. THREE RULES MAKE EVERY SETTLED TICK INDEPENDENT OF THE PREDICTION:
 *  (1) A FRAME MAY STAND OFF THE CUT, NOTHING IS CARRIED FROM THERE. The picture is drawn at the frame's tick, which is
 *      seldom a landing (a frame of 60 Hz between the grid's ticks): a rails advance to it is made (`offCut`), its state
 *      is not put in the ring, and the next advance goes back to the last landing the ring holds and goes on from there
 *      (`stats.schedule.offCut`). So the prediction too lands only where the cut, as the replica knows it, says.
 *  (2) THE PILOT'S INPUT IS NO LANDING: an input given at a frame off the cut is queued at the landing before (an advance
 *      queues the inputs given at a tick it passes over; the island lands at the stamp, where the server steps for it).
 *  (3) THE SCHEDULE IS CHECKED IN LANDINGS AS IN STEPS (`checkSchedule`): when the server's records of ticks the replica
 *      has passed arrive, a landing of the replica the cut does not name, or a landing of the cut the replica passed
 *      over, is a difference like a step: the replay starts from the last landing at or before the first difference.
 * THE RING KEEPS RAILS STATES SPARSELY: a replay from an earlier landing lands on the same ticks under the cut and gives the
 * same bits, so of an island on rails the ring keeps the state of a landing on the grid of its rate (one in a control
 * interval of real time, 1/30 s, whatever the rate) and of no other rails landing; of an island that steps, one in
 * `ringStride` steps (every stepped tick by default), as before. Its span stays a span of real time (`trim`): at any rate
 * it holds at most 30 rails states a second of that span (tests/unit/client/cutRing.test.ts counts them).
 *
 * THE OPERATIONS OF ONE TICK ARE ONE EVENT IN THE PICTURE (builder 11; found by tests/unit/client/lostWord.test.ts, seed
 * 171 on a link of 3 kB/s). The server's island makes the operations of a step together (a weld is the welded piece's
 * `remove` AND the other's `replace`; two welds into one body are four operations), and no frame of the server stands
 * between them; the wire hands them on one message each, and a downstream budget may cut a delivery between any two
 * (seed 171: the stamp ..899884's `remove` of the landing legs at 13.68 s, the `replace` that took them into the descent
 * stage at 17.95 s). A replica that applied what it had drew a state the server never had - a part of the server's on
 * no vessel - for as long as the rest was on its way. So THE OPERATIONS STAMPED k ARE APPLIED ONLY WHEN THE STREAM HAS
 * COME PAST k (`closedThrough`): a frame of k or a later tick (made after the operations of the step that ended there),
 * an operation or a `stepped` record of a later stamp (the stream hands them in the island's order; an OUTCOME may wait
 * its turn and says nothing of where the stream is), the island sent. Until then the replica stands at k and steps on
 * as if none of them had arrived (the state of a delivery cut before the tick's first operation), and when the stream
 * comes past k it replays from k (cause 'op') with all of them (`ReplicaStats.ticksHeld`).
 *
 * THE ISLAND'S INPUTS (protocol 10; the lead's decision on requests universe-directory-6 and netcode-client-8: ONE operation
 * carries every island input a replica must apply that no other message carries, in the island's own encoding). An `input`
 * operation is an input the authoritative island TOOK, sent when it took it (the universe's stream, request
 * universe-directory-43 as amended A to D): ONE APPLIED IN THE CALL stamped at the island's tick, before the operations its
 * call made - the replica keeps it in its log with the operations and, standing at its stamp, applies it in `seq` order among
 * them; ONE THE ISLAND QUEUED, carried when it was queued, stamped at its own tick - THE OPERATION STATES WHICH (protocol 11,
 * `ahead`: the stamp less the tick the server's island stood at when it took it; request lead-25, the lead's answer of
 * 2026-12-08: nothing of the route is inferred from the frames around it) - and the replica gives a queued one to its own
 * island's QUEUE WHERE THE SERVER'S ISLAND STOOD (`tick - ahead`: a replica that stands past that tick replays from it, so
 * that its ring holds the input where the server's bytes do), which applies it at its tick in the canonical order with every
 * input due there, after the operations of the step that ended there, as the server's did. `applyInput(decodeIslandInput(..))`,
 * at once where the island stands - accepted or refused alike, as the server's island judged it on the same state; what its
 * application makes the island makes itself, so the server's copy of it that follows is its own (`applyReported`). A kind
 * `INPUT_REPLICATION` marks authoritative-only (a destruct: its `destroy` operation tells it) is REFUSED, counted and never
 * applied (`ReplicaStats.inputs`); bytes that do not read, or of another tick than their stamp, ask for the island. THE
 * REPLICA DERIVES NO ISLAND INPUT BUT FROM THE TWO MESSAGES THAT CARRY THE KINDS THE OPERATION DOES NOT: the control frames
 * (the stations of a craft others sit in: `adoptStations`) and the events `stageFired` /
 * `legsToggled` (`inputOfCommandEvent`) - AND ONE PREDICTION: the clock's rate. The island's rate is its `rate` input, carried,
 * which is the authority (`rates`, the grid of the canonical cut, records it); the clock message comes a one-way trip and more
 * before it, and the replica takes the clock's word as the input it foretells (`clockRate`, builder 12's) until the carried
 * one is heard - where the log holds the server's input for a tick the word is not applied, and a word that was wrong is
 * replayed away like every prediction. Above the physics warp the server holds no island of the vessel: the word is the only one.
 *
 * Nothing here touches time, a socket or the DOM: the session says which tick to stand at.
 */
import { TICKS_PER_SECOND, WIRE_CONSTANTS, type IslandOpChecksum, type IslandOpMessage } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS, type SimEvent } from '@/core/contracts/sim';
import type { ActionArg, Controls } from '@/core/contracts/control';
import type { IslandKeyMessage, IslandSlowMessage, PersonKeyMessage, WireStation } from '@/core/contracts/wire';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { quatAngle } from '@/net';
import { checksumsAgree, cutStride, decodeIsland, decodeIslandInput, followSchedule, INPUT_REPLICATION, IslandOpError, IslandStateError, joinRuns, landingsBetween, opOfWire, sameIslandShape, sameOperation, ScheduleError, steppedAt, type AdvanceReport, type JumpRecord, type RateRecord, type AppliedOp, type Departure, type InputReceipt, type Island, type IslandDeps, type IslandInput, type IslandMember, type IslandOp, type IslandShape, type IslandState, type SteppedRun } from '@/sim/island';
import { commandOf, type SeatCommand } from '@/sim/control/words';
import { controlProfiles } from '@/sim/control/stations';
import { anyPending, legsDeployed, type Vessel } from '@/sim/vessel';
import { type Going, classesOf, off, on, onASupport, type Row, TOLERANCE, type Tolerance } from './classes';
import { turnBetween, type Offset } from './offsets';
import { slotGuard, type SlotGuard } from './slots';
import type { OwnBody } from './personRing';
import { adoptStations, handedOver, planFlies, sameStation, type FrameOf } from './stations';
import { inputOfCommandEvent } from './wire';

/** What the pilot of this replica says from their seat, and the vessel they believe they sit in. */
export type OwnInput = { vesselId: string; station: number } & ({ kind: 'controls'; controls: Controls } | { kind: 'act'; action: number; arg: ActionArg });

export { TOLERANCE };

/** What a replay changed of what was drawn. */
export interface Correction {
  /** The tick the replica stood at (the drawn tick), and the oldest tick that was replayed from. */
  tick: number;
  fromTick: number;
  /** Largest position change of a member, m, and that member; of one that rides on another, on that one. `allowed`: what the rules let that one be off by where it is, m. */
  size: number;
  vesselId: string | null;
  allowed: number;
  /** Per member: how it was drawn minus how it is right, in the axes of what bears it or else the island's (the session's visual offset). */
  offsets: Map<string, Offset>;
  /** Why: the kinds of what arrived ('op', 'input', 'outcome', 'retime', 'controls', 'event', 'pose', 'enter', 'refused', 'late', 'route'). */
  causes: string[];
  /**
   * THE WRECK ARRIVING: the vessels the server's threshold operations that brought this replay about are of (an
   * `outcome`, a `destroy`: the craft that broke and every piece the break brought into being). What they
   * moved by is no error of the prediction: the replica held the craft whole at its limits until the server
   * said what broke.
   */
  wreck: ReadonlySet<string>;
}

/**
 * THE CANONICAL CUT, COUNTED (`ReplicaOptions.canonicalCut`; the header). `rails`: rails advances that landed and were
 * carried on (each a landing of the cut as the replica knew it); `offCut`: frames that stood off the cut (a rails advance
 * to the frame's tick), and `left`: the times the next advance went back from such a stand to the last landing the ring
 * held; `replays`: the replays the schedule's landings asked for (a landing of the replica the cut does not name, or one of
 * the cut it passed over: `checkSchedule`); `ringRails`: rails states the ring took (one a landing on the grid of the rate);
 * `guarded`: advances that stopped at `LANDINGS_PER_RUN` (none at the rate the server stated).
 */
export interface LandingStats {
  rails: number;
  offCut: number;
  left: number;
  replays: number;
  ringRails: number;
  guarded: number;
}

export interface ReplicaStats {
  /** Restores from the ring (and how many each kind of arrival caused), ticks replayed, and the deepest restore, ticks. */
  rollbacks: number;
  rollbackCauses: Record<string, number>;
  replayTicks: number;
  deepest: number;
  /** Replays that moved a member beyond tolerance; the largest of them, m; and the sizes of the newest `CORRECTION_SIZES_KEPT`, oldest first (the list is bounded: a session with stalls makes hundreds a minute). */
  corrections: number;
  correctionMax: number;
  correctionSizes: number[];
  /** Own inputs the server applied at another tick than they were stamped for. */
  retimed: number;
  /** Own inputs the server applied AT ONCE at their stamp tick where the replica had queued them (the same tick by the other route: `confirm`). */
  rerouted: number;
  /** Pose corrections made for a key or a delta out of tolerance, and those left out because the pose was beyond the island's bounds while an own input was unanswered. */
  poseCorrections: number;
  posesBeyondBounds: number;
  /** Operations that did not fit the replica while an own input was unanswered (applied by the replay its answer brought). */
  opsDeferred: number;
  /** Operations of the server that the replica had made itself (no restore was needed). */
  ownOpsConfirmed: number;
  /** Operations stamped before the tick of the island that was sent, arriving after it: they are in that island and are left out (`op`). */
  opsBeforeEnter: number;
  /** `stepped` records of the server's schedule received (protocol 9). */
  runsHeard: number;
  /**
   * THE SCHEDULE (`ReplicaOptions.followSchedule`): advances made by the server's schedule (`followed`) and by the
   * replica's own rule ahead of what it was told (`ahead`); ticks the schedule names for rails at which the replica had
   * to integrate (`cannotRail`: an input of the pilot's own the server has not answered, or a replica that is not its
   * server's; it stepped there by its own rule); and the times the replica's own schedule of ticks it had passed was
   * found other than its server's when that arrived (`replays`: a replay from the first such tick); ticks whose schedule
   * arrived when the ring no longer reached them (`beyondRing`: not compared, no replay could mend them).
   */
  schedule: { followed: number; ahead: number; cannotRail: number; replays: number; beyondRing: number; landings: LandingStats };
  /** Ticks the replica stood at holding the operations stamped with them, the stream not yet past them (the header: THE OPERATIONS OF ONE TICK ARE ONE EVENT), each time it stood there. */
  ticksHeld: number;
  /**
   * THE ISLAND'S INPUTS CARRIED (protocol 10, the header): `input` operations heard; inputs given to the island at their stamp
   * (`applied`, every time a replay stands there again); and those REFUSED, never applied - an authoritative-only kind, bytes
   * that do not read, a stamp that is not their tick - with the newest reasons (`refusals`, at most `REFUSALS_KEPT`).
   * `queued`: of those heard, the inputs the server's island QUEUED (protocol 11's `ahead` over 0): given to the replica's
   * island's queue where the server's stood, applied by it at their tick in the canonical order; `placedBack`: of those, the
   * ones heard when the replica stood past that tick (each a replay from it, cause 'input'); `placedShort`: of those, the ones
   * whose tick the ring no longer reached (a stream that carried the input long after it was queued: from the ring's oldest
   * state - the states before it are gone, and the stamp's application is exact either way).
   * (Protocol 10's count `unframed` - carried inputs held until a whole frame of the island classified them, builder 16 - is
   * gone with the rule: the operation states its route.)
   */
  inputs: { heard: number; applied: number; refused: number; queued: number; placedBack: number; placedShort: number; refusals: string[] };
  /** Operations after which the replica's vessel was not the one the server's checksum states (each asks for the island). */
  checksumMismatches: number;
  /** `islandSlow` messages compared with the replica's state at their tick, values that differed beyond the wire's grid, and the times that asked for the island. */
  slowChecked: number;
  slowDiffered: number;
  slowResyncs: number;
  /** `islandSlow` messages of a tick the ring holds no state of (a tick off the grid of the server's frames, or one a rails advance passed): not compared. */
  slowUnheld: number;
  enters: number;
  resyncs: number;
  steps: number;
  /** Copies of the island made for the ring (`IslandCopier.copy`): with `rollbacks` (each one restore) the ring's whole cost. */
  copies: number;
  /** Asks of the terrain policy by scratch islands that were left out (`SlotGuard.leftOut`), and slots of a replaced island that its successor does not hold, let go (`reap`). */
  slotsLeftOut: number;
  slotsReaped: number;
  /**
   * THE CLOCK'S WORD AGAINST THE CARRIED `rate` INPUT (the lead's ruling of 2026-12-08: one fact, one authority; an announcement
   * of it is no second path only if the two can never disagree; `checkRateWords`). `told`: the words of a rate the island runs
   * at (at or below the physics warp), each a new `tick0` of the pilot's clock after the island was sent; `agreed`: the stream
   * came `RATE_WORD_TICKS` past the word's tick and the last rate input it carried for that tick is the word's rate;
   * `unmatched`: it carried none for that tick; `contradicted`: another rate - each of these two counted and the island ASKED
   * FOR (`needsResync`, with the reason), never followed silently. `above`: words above the physics warp, where no island
   * input is carried and the word is the only one. `restated`: words that name the rate in force before their tick (a clock
   * anchored again at the rate it ran at: a JUMP of the clock, builder 15) with no rate input carried for their tick - such a
   * word announces no input and changes nothing; one that a carried rate input of its tick contradicts is still `contradicted`.
   * `entered`: of the `agreed`, those whose input came in the queue of an island sent (`enteredRates`).
   */
  rateWords: { told: number; agreed: number; unmatched: number; contradicted: number; above: number; restated: number; entered: number };
  /**
   * THE FORESEEN OUTCOME OF THE PILOT'S OWN CRAFT (`PredictingReplica.standsBefore`): steps of the authoritative
   * twin (`looks`), the times the replica stood before a tick for one (`stands`), and how each stand ended: the
   * server's frame of the tick was heard (`heard`: its operations are in the log, or it made none), the caller
   * let it go (`letGo`: the server's word was overdue), or a replay took the replica back behind the tick
   * (`replayed`: the stand is looked at again).
   */
  foresight: { looks: number; stands: number; heard: number; letGo: number; replayed: number };
  /**
   * Inputs that are not shown before the server (`ownPending`) whose answer came before the server's frame of the
   * tick they are applied at: held until that frame (`confirm`), and those of them the caller gave the wait up for
   * (`showAnswered`).
   */
  answersHeld: number;
  answersGivenUp: number;
  /** How long those waited between the answer and the frame, in all and at the longest, ms of the caller's time (to the `advance` before each). */
  answersHeldMs: number;
  answersHeldLongestMs: number;
  /** Calls of `advance` that made no new step because a staging the server answered waited for its frame with a canopy at risk (`standsBefore`). */
  answerWaits: number;
  /**
   * A COMMAND OF THE PILOT's OWN THE SERVER SAID IT NEVER APPLIED (its second answer, not ok: `NetSession.commandResult`) WHICH
   * THIS REPLICA's ISLAND APPLIED AT THE SETTLED STAMP (ruling 3(c) of request netcode-client-17: the island addresses an input by
   * her seat on the server's island and here alike - request contact-docking-23 - so the two can no longer differ by the gap of a
   * craft's id, and such a difference is a fault): counted with the newest words (at most `REFUSALS_KEPT`) and the island ASKED
   * FOR, never followed silently (`judgeDropped`).
   */
  ownDiffers: { count: number; words: string[] };
  /**
   * THE SERVER's SECOND WORD ON AN OWN COMMAND, by what became of it (`DroppedJudged`): `marked` words held for judgment, `out`
   * taken out at the settled stamp (this island did not apply it either), `left` taken out because the island's stream ended for
   * her before the stamp, `gone` let go unjudged (an island sent again; the ring's span); those judged to differ are `ownDiffers`.
   */
  ownDropped: { marked: number; out: number; left: number; gone: number };
  /** Own commands an island the server sent held in its queue before their answer came (`enter`): the island's, not queued again. */
  ownHeldAtEnter: number;
}

/**
 * WHAT THE REPLICA's ISLAND DID WITH THE INPUTS IT APPLIED (`Island.counters.inputs`; not state, an
 * island decoded begins at nought), summed over every island object the replica has run (one a restore decoded, one the server
 * sent): `rebound` inputs applied to another member than the vessel they state - a pilot's command, lever or reference addressed
 * to the member her seat is in (EVERY REPLAY COUNTS AGAIN: applications, not inputs) - and `refusedAtStamp` queued inputs the
 * island refused when they came due (which leave no word in any report; the server's island refuses them alike).
 */
export interface IslandInputCounts {
  rebound: number;
  refusedAtStamp: number;
}

/**
 * The longest the replica makes no new step for a staging the server answered that waits for its frame, ms of the
 * caller's time (`PredictingReplica.standsBefore`): the frame of a command's tick follows its answer by the ticks
 * the command was stamped ahead of the server's island and a control tick (the session's lead less one way: 90
 * to 125 ms at a round trip of 300 ms, seed 1000); behind a stalled link the picture runs on.
 */
export const ANSWER_WAIT_MS = 150;

/** Events of the pilot's own craft before which the picture stands until the server has spoken (`PredictingReplica.standsBefore`): the outcomes that change what the craft is or how it flies. */
const FORESEEN: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'jointBroken', 'chuteFailed', 'explosion']);

/** A canopy that is still stowed where opening it destroys it, on a craft with a staging sequence under way: the step that opens it is the step that fails it, and no watch is armed before (`Island.closeToOutcome` reads the canopies that are open). */
function canopyAtRisk(v: Vessel, staging: boolean): boolean {
  if (!staging && !anyPending(v)) return false;
  for (const p of v.parts) for (const m of p.modules) if (m.type === 'parachute' && m.state === 'stowed' && m.envelope === 'unsafe') return true;
  return false;
}

/**
 * An input of the pilot in the log. THE ROUTE IS THE SERVER'S: an input that reaches the server before its
 * stamp is QUEUED in the server's island and applied by the island itself when it comes to the stamp (a
 * quiescent island makes one step for it); a late one is applied AT ONCE at the tick the server's island
 * stood at. The two routes do not leave the same island (island-core's invariant 9: the step count, the
 * attitude and the sun sample of a member follow the SEQUENCE of `step` and `advanceTo`, and a queued input
 * that is due makes a quiescent island step), so the replica takes the one the server took: it queues its
 * input one tick ahead (`queuedAt`, for `stamp` = `queuedAt` + 1) as soon as the pilot gives it, and applies
 * it at once at `late` when the server says it was late.
 */
interface OwnEntry {
  id: string;
  /** The tick the input is stamped for (what the wire carries), and the tick the replica stood at when it queued it. */
  stamp: number;
  queuedAt: number;
  /** The tick the server applied it at when that is not its stamp (applied there at once); null = at its stamp, by the island's queue. */
  late: number | null;
  /** Not applied by this replica until the server has said where (a structural command outside the presentation rule). */
  pending: boolean;
  /** A pending input the server ANSWERED while no frame of the server of the tick it is applied at was in (`confirm`): where it is applied once that frame is (`frame`) or the caller gives the wait up (`showAnswered`), and the caller's time of the answer. Null: none. */
  answered: { at: number; late: number | null; sinceMs: number } | null;
  input: OwnInput;
  confirmed: boolean;
  /** The order among the pilot's inputs (the sequence number the island sorts a tick's queue by). */
  order: number;
  /** The island's own answer when it executed the command here (null: not executed yet, or no command). */
  ok: boolean | null;
  /** The tick the run gave it to the island's queue AHEAD of the tick it was given at (`queueAhead`: given off the cut); null: not so. */
  inQueue: number | null;
  /** What the command changed when it was given (a stage's index, the legs' or the lights' state): applied at once it is applied only to a vessel that has not got it. */
  guard: { kind: 'stage'; nextStage: number } | { kind: 'legs'; deployed: boolean | null } | { kind: 'lights'; on: boolean } | null;
  /** THE SERVER's SECOND WORD: its island never applied it (`ownDropped`; the reason it gave), to be judged at the settled stamp (`judgeDropped`). Null: no such word, or judged. */
  dropped: { reason: string | null } | null;
}

/**
 * WHAT BECAME OF AN OWN COMMAND THE SERVER SAID IT NEVER APPLIED (`PredictingReplica.ownDropped`), judged at its settled stamp
 * (`judgeDropped`) and handed to the caller (`takeDropped`): `out` - this replica's island did not apply it there either, and it is
 * taken out (a replay without it); `left` - the stream of the island ended for her before the stamp (her craft left the island for
 * the directory's rails, or the island ended her craft), the server's word is the only one, and it is taken out; `differs` - this
 * replica's island applied it at the settled stamp: counted, the island asked for (`ReplicaStats.ownDiffers`), kept where the
 * island put it; `gone` - let go unjudged (an island sent again holds the server's word on it; or the ring's span passed).
 * `executed`: this replica's island had applied it when it was taken out (what was shown is taken back).
 */
export interface DroppedJudged {
  id: string;
  end: 'out' | 'left' | 'differs' | 'gone';
  executed: boolean;
}

/** Two values of a command, field by field whatever the order of their keys (an own command against the island's queued copy of it, `enter`). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}

/** The first tick whose state holds an own input in the island's queue: the tick it was given at, or the one the run gave it the queue ahead at (`queueAhead`). */
function heldFrom(e: OwnEntry): number {
  return e.inQueue !== null && e.inQueue < e.queuedAt ? e.inQueue : e.queuedAt;
}

/** `newer` is a sample of the hands given after `older`, which the server took at a later tick than `newer` counts from. */
const overtakes = (newer: OwnEntry, older: OwnEntry): boolean =>
  newer.input.kind === 'controls' && older.input.kind === 'controls' && !newer.pending && older.late !== null && newer.order > older.order && (newer.late ?? newer.stamp) < older.late;

/** A pose the server stated for the member at `slot` at a tick. */
interface PoseSample {
  slot: number;
  pos: Vec3;
  vel: Vec3;
  att: Quat;
  rate: Vec3;
  /** The count of the island's operations that had arrived when this frame did (`PredictingReplica.opsHeard`): the frame was made before every operation of a higher count. */
  after: number;
  /** The member in whose axes it is judged (`Row.frame`); null: the island's. */
  on: string | null;
}

/** True when two states differ beyond what machines agree on (position, velocity, attitude). */
const differs = (a: Going, b: Going, by: Tolerance): boolean => v3.dist(a.r, b.r) > by.position || v3.dist(a.v, b.v) > by.velocity || quatAngle(a.q, b.q) > by.angle;

const goingOf = (s: PoseSample): Going => ({ r: s.pos, v: s.vel, q: s.att, w: s.rate });
const rowOf = ({ data: d }: PoseTable, slot: number): Going => {
  const o = slot * 13;
  return { r: { x: d[o]!, y: d[o + 1]!, z: d[o + 2]! }, v: { x: d[o + 3]!, y: d[o + 4]!, z: d[o + 5]! }, q: { x: d[o + 6]!, y: d[o + 7]!, z: d[o + 8]!, w: d[o + 9]! }, w: { x: d[o + 10]!, y: d[o + 11]!, z: d[o + 12]! } };
};
const statedAt = (list: readonly PoseSample[], slot: number): Going | null => {
  const s = list.find((x) => x.slot === slot);
  return s === undefined ? null : goingOf(s);
};

interface PoseTable {
  ids: string[];
  /** Per member 13 numbers: r, v, q (x y z w), w. */
  data: Float64Array;
}

export interface ReplicaOptions {
  /** How far back the ring is DENSE, ticks (the last second): one state in `ringStride` ticks of an island that is integrated, every state of one on rails. */
  ringTicks: number;
  /**
   * One state in this many ticks is kept of an island that is being integrated. DEFAULT 1: A STATE AT EVERY
   * TICK, the ring every proof of this package was flown on. A codec copy of the island is what a step of the
   * replica costs most (measured, ten craft of nine parts: 0.73 ms a copy against 0.04 ms a step;
   * tests/net/client/cost.test.ts), and with `RING_STRIDE` (one state in a control tick's steps, on the grid of
   * the server's frames: `onGrid`) a restore reaches a tick between two states by restoring the one before it
   * and stepping, at most three steps more: the frame of a session with two craft fell from a p99 of 8.3 ms
   * to 2.2 ms. IT IS NOT THE DEFAULT BECAUSE ONE FLIGHT OF 18 DOES NOT HOLD ON IT: the powered descent at
   * 150 ms with stalls, after the resync it asks for, differed from the
   * server at 4,061 of 4,088 compared states and had six corrections beyond tolerance outside a stall's
   * second, where on the dense ring it has 48 and none (the hand-off's first lines; not traced).
   */
  ringStride?: number;
  /**
   * How far back the ring's TAIL reaches, ticks: one state in `TAIL_STRIDE` ticks behind the dense second. An
   * `outcome` of a member that breaks up waits its turn under the downstream budget and arrives seconds after
   * its stamp (wire-protocol hand-off 0.8, point 6: 5.2 s in the measured break-up): it is applied by a
   * restore of the tail's state before it and a replay from there. Older than the tail: a resync.
   */
  tailTicks: number;
  /**
   * How the ring copies the island and takes a copy back (`IslandCopier`): a copier, or what makes one of the
   * deps the replica's islands are made with (`PredictingReplica.deps`: the given ones behind the replica's
   * slot guard, ./slots.ts; a copier made of other deps decodes islands the guard does not know).
   * Default: the island's state copy (`stateCopier`).
   */
  copier?: IslandCopier | ((deps: IslandDeps) => IslandCopier);
  /**
   * THE PICTURE STANDS BEFORE A FORESEEN OUTCOME OF THE PILOT'S OWN CRAFT (`PredictingReplica.standsBefore`).
   * Default true. False: the replica steps through the tick at which the server breaks the pilot's craft and
   * holds the craft whole at its limits until the outcome arrives (every line up to review 1 was flown so; the
   * lab's comparison page).
   */
  foresee?: boolean;
  /**
   * THE SERVER'S SCHEDULE IS ON THE STREAM (protocol 9's `stepped` records; request contact-docking-6, the lead's law:
   * WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD). True: every tick whose schedule the
   * replica has been sent (`scheduleTo`) is advanced BY IT - a step exactly where a run names the tick, rails elsewhere
   * (src/sim/island/schedule.ts `followSchedule`) - and what it did ahead of what it was told is put to the server's
   * schedule when that arrives (`checkSchedule`: a replay from the first tick at which the two differ). False: its own
   * rule everywhere (a step while its island must integrate, else rails): what a replica did before protocol 9, kept for
   * the one case that shows what the schedule cures (tests/unit/client/schedule.test.ts, "on the replicas' own rule").
   * DEFAULT TRUE: every stream of protocol 9 carries the records (the host's since universe-directory's 261948cd), and
   * every suite that flies a replica feeds them as the stream does.
   */
  followSchedule?: boolean;
  /**
   * THE CANONICAL CUT (the header): in a shared universe an island on rails lands only at the grid
   * of its rate, every tick it steps, every tick a record of its log names and every tick its rate changes
   * (`landingsBetween`, the one rule the host and every replica read). True: every island the replica holds is under
   * `Island.canonicalCut`, the ticks it was told are followed with `followSchedule(.., { cut: 'canonical' })`, a frame that
   * stands off the cut is not carried on, the ring keeps one rails state a landing on the grid, and the schedule is checked in
   * landings as in steps. DEFAULT TRUE, AS THE HOST OF A SHARED UNIVERSE LANDS (the suites'
   * server sets it on every island it runs, tests/net/client/harness/server.ts). False: the stamps' cut, as before 27d08111.
   */
  canonicalCut?: boolean;
  /** The frame a number of the session's frame table stands for. */
  frameOf?: FrameOf;
  /** The player's own body, while they are on foot. */
  ownBody?: OwnBody | null;
}

/**
 * HOW THE RING COPIES THE ISLAND AND TAKES A COPY BACK (decided by the lead on
 * 2026-12-03). The ring's cost was this and nothing else of the replica's: measured with ten craft of nine
 * parts, a codec copy is 0.6 to 0.9 ms and a decode 0.3 to 0.5 ms where a step is 0.09 ms. The island offers
 * `Island.saveState()` / `Island.restoreState()` (contact-docking's 241731b6), a copy of its DYNAMIC state
 * without ids, definitions or structure (the pair pass's carried state is in it; proven against the codec: an
 * island put back and given its calls again is the island decoded from its bytes of that point). THE REPLICA
 * REACHES ITS RING ONLY THROUGH THIS INTERFACE. What a state copier keeps: a state is valid only while no
 * structural operation lies between the save and the restore, so it carries the island's bytes as they
 * stood at the first save of the state's shape and puts its dynamic state onto a decode of those; `bytes` of
 * such a copy is an encode of the island it restores, made when somebody asks.
 *
 * TWO COPIERS: `stateCopier` (the island's state copy, contact-docking's 241731b6: what a replica runs on
 * since builder 7) and `codecCopier`, THE PROOF: every line of this package up to fdde4338 was flown on it,
 * and the state copier is right because the replica's suite gives the server's island to the bit on both
 * (`tests/unit/client/replica.test.ts`, each case on each copier) and the lines give the same counts.
 */
export interface IslandCopier<C = unknown> {
  /** What the copies are ('state': the island's state copy; 'codec': the island's bytes), for the cost table. */
  readonly kind: string;
  /** A copy of the island as it stands. */
  copy(island: Island): C;
  /** The copy that the island's bytes are (an `islandEnter`'s state: the ring's first entry). */
  ofBytes(bytes: Uint8Array): C;
  /**
   * The island as `copy` has it, in predict mode. `held`: the island the replica holds now; the copier puts it
   * back in place and returns it, or returns ANOTHER and leaves `held` alone: THE CALLER lets go of the one it
   * replaced (the replica disposes it as scratch: the island that takes its place holds its ground under the
   * same slots, ./slots.ts; a copier that disposed it itself released the live island's ground: review 1,
   * finding 3).
   */
  restore(copy: C, held: Island): Island;
  /** The island's bytes of a copy: what the server's hash of the tick is compared with (the suites: no session asks). Made when asked for, where a copy holds none: the caller runs it as scratch. */
  bytes(copy: C): Uint8Array;
  /** ANOTHER island as `copy` has it, in predict mode, to be read and disposed by the caller, as scratch (`checkSlow`). */
  island(copy: C): Island;
  /** The ring has dropped this copy and holds it nowhere: what it is made of may be written again. */
  release?(copy: C): void;
}

/** The codec's copier: a copy is `Island.encode()`, a restore is `decodeIsland` of it (the caller lets go of the old island). */
export function codecCopier(deps: IslandDeps): IslandCopier<Uint8Array> {
  return {
    kind: 'codec',
    copy: (island) => island.encode(),
    ofBytes: (bytes) => bytes,
    restore: (copy) => decodeIsland(deps, copy, { mode: 'predict' }),
    bytes: (copy) => copy,
    island: (copy) => decodeIsland(deps, copy, { mode: 'predict' }),
  };
}

/**
 * A state of the ring by the island's state copy. `state`: the island's dynamic state (null: the copy is the
 * bytes themselves, an `islandEnter`); `base`: the island's bytes at the first save of the state's SHAPE (a
 * state holds no ids, no definitions and no structure: it is put onto the island those bytes make when the
 * island that is held has another shape); `whole`: the island's bytes of this very copy once somebody asked.
 */
export interface StateCopy {
  state: IslandState | null;
  /** Null: the ring dropped this copy (`release`), and its state is another copy's now. */
  base: Uint8Array | null;
  whole: Uint8Array | null;
}

/**
 * THE STATE COPIER (`Island.saveState` / `Island.restoreState`, request island-core-12 as built in 241731b6;
 * the rule is tests/unit/sim-island/stateRing.ts'). A copy is a save of the island's dynamic state into typed
 * arrays that a dropped copy hands back (`release`): microseconds where the codec's bytes are tenths of a
 * millisecond. A restore puts the state back INTO THE ISLAND THAT IS HELD (its objects stay: nothing is
 * decoded, nothing disposed, the view's models of its vessels stand) when that island has the state's shape;
 * across a structural operation (`IslandStateError` 'structure': the island unchanged) it decodes the bytes
 * kept for the state's shape, ONE `encode` PER SHAPE (the shape object of a save is another object exactly
 * when the shape changed), and puts the state onto that island (the caller lets go of the one that was held:
 * `IslandCopier.restore`). What a restore leaves is what a decode
 * leaves (no twin, no outcome due, no memory of the island's own operations): the island's proof, and the
 * replica's suite on both copiers.
 */
export function stateCopier(deps: IslandDeps): IslandCopier<StateCopy> {
  /** The bytes of each shape a state still names (a shape nobody names is let go with its bytes). */
  const bases = new WeakMap<IslandShape, Uint8Array>();
  let last: IslandShape | null = null;
  /** States of dropped copies: their arrays are written again by the next saves. */
  const free: IslandState[] = [];
  const made = (copy: StateCopy): Island => {
    if (copy.base === null) throw new Error('a state of the ring was read after the ring had dropped it');
    const island = decodeIsland(deps, copy.base, { mode: 'predict' });
    if (copy.state !== null) island.restoreState(copy.state);
    return island;
  };
  return {
    kind: 'state',
    copy: (island) => {
      const state = island.saveState(free.pop());
      let base = bases.get(state.shape);
      if (base === undefined) {
        // Another shape object: the shape changed, or the island is another object (one decoded for a restore).
        const same = last !== null && sameIslandShape(state.shape, last) ? bases.get(last) : undefined;
        base = same ?? island.encode();
        bases.set(state.shape, base);
      }
      last = state.shape;
      return { state, base, whole: null };
    },
    ofBytes: (bytes) => ({ state: null, base: bytes, whole: bytes }),
    restore: (copy, held) => {
      if (copy.base === null) throw new Error('a state of the ring was restored after the ring had dropped it');
      if (copy.state !== null) {
        try {
          held.restoreState(copy.state);
          return held;
        } catch (e) {
          if (!(e instanceof IslandStateError) || e.problem !== 'structure') throw e;
        }
      }
      return made(copy);
    },
    bytes: (copy) => {
      if (copy.whole === null) {
        const island = made(copy);
        copy.whole = island.encode();
        island.dispose();
      }
      return copy.whole;
    },
    island: (copy) => made(copy),
    release: (copy) => {
      if (copy.state !== null) free.push(copy.state);
      copy.state = null;
      copy.base = null;
      copy.whole = null;
    },
  };
}

/** One state in this many ticks is kept in the ring's tail. */
export const TAIL_STRIDE = 8;

/** How many of the newest corrections' sizes `ReplicaStats.correctionSizes` keeps. */
export const CORRECTION_SIZES_KEPT = 512;

/** The newest reasons of the carried inputs the replica refused that `ReplicaStats.inputs.refusals` keeps. */
export const REFUSALS_KEPT = 8;

/**
 * THE MOST RAILS LANDINGS ONE ADVANCE OF THE REPLICA MAKES UNDER THE CANONICAL CUT (`run`): a bound, never a rate. At the
 * rate its server stated a frame makes one or two (30 a second of real time); a replica that was not told a warp's rate
 * (its island's grid 4 ticks apart, 10,000,000x asked of it) would make 5 million in a frame of 2e7 ticks and keep a ring
 * state of each - the unit suite's cruise did so before the rate was told (builder 12; builder 11's attempt ran out of memory
 * so). At the bound the island stands where it is and goes on at the next advance (`LandingStats.guarded`).
 */
export const LANDINGS_PER_RUN = 1024;

/**
 * How far the stream comes past the tick of a word of the clock (`clockRate`) before the carried `rate` input of that tick is
 * owed (`checkRateWords`): one control tick. The host gives every island of the clock its rate AT THE WORD'S TICK with every plan
 * (src/universe/clockPlan.ts `planClock`: the input stamped at the clock's tick, the island's if it stood later), and the stream
 * hands the operations of a tick before anything of a later one: once a frame of a later tick is heard the input is in.
 */
export const RATE_WORD_TICKS = CONTROL_TICK_STEPS;

/** The stride of a ring that holds one state in a control tick's steps (`ReplicaOptions.ringStride`: an option, not the default). */
export const RING_STRIDE = CONTROL_TICK_STEPS;

/** The picture stands this far past where the server's clock would have it, ticks, before that clock is taken to have gone back (`PredictingReplica.enter`): more than the lead ever moves. */
const GOES_BACK_TICKS = 60;

/** The grids of `islandSlow` (the wire's: a resource as a fraction of its capacity in a u16, a temperature in 0.1 K). */
const SLOW_FRACTION_GRID = 65535;
const SLOW_KELVIN_GRID = 10;

const byTickSeq = (a: IslandOpMessage, b: IslandOpMessage): number => a.tick - b.tick || a.seq - b.seq;
/** Nothing is in it that could move: no ship, and nobody on foot. */
const isEmpty = (island: Island): boolean => island.members.length === 0 && island.persons.length === 0;

/** The island's canonical order of inputs (`Island.applyInput`): tick, account id, sequence. */
const islandInputOrder = (a: IslandInput, b: IslandInput): number => a.tick - b.tick || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0) || a.seq - b.seq;

export class PredictingReplica {
  island: Island | null = null;
  /** The wire's number, the id and the epoch of the island held. */
  islandNumber: number | null = null;
  islandId: string | null = null;
  epoch = 0;
  /** An operation or a state arrived for a tick the ring no longer holds, or an operation did not fit: the island must be sent again. */
  needsResync: string | null = null;
  /** The replica never stands before this tick again (an own command the server applied later than the replica stood). */
  floorTick = 0;
  /**
   * While true no state of the ring is dropped for its age (`trim`): the session sets it while the link is
   * lost in a cruise, where the picture stands and the server will state a clock that holds EARLIER than the
   * tick displayed (`standAt` needs the state to go back to, however long the outage lasts).
   */
  holdRing = false;
  /** Departures of every advance since the last `takeDepartures` (a member that left for good, as it last was). */
  private departures: Departure[] = [];
  /** Events of the LIVE steps (first time through a tick) since the last `takeEvents`, with the tick they were produced in. */
  private liveEvents: { tick: number; event: SimEvent; bodyId: string }[] = [];
  private frameChanges: NonNullable<AdvanceReport['frameChange']>[] = [];
  private replans = new Set<string>();

  readonly stats: ReplicaStats = { rollbacks: 0, rollbackCauses: {}, replayTicks: 0, deepest: 0, corrections: 0, correctionMax: 0, correctionSizes: [], retimed: 0, rerouted: 0, poseCorrections: 0, posesBeyondBounds: 0, opsDeferred: 0, ownOpsConfirmed: 0, opsBeforeEnter: 0, runsHeard: 0, schedule: { followed: 0, ahead: 0, cannotRail: 0, replays: 0, beyondRing: 0, landings: { rails: 0, offCut: 0, left: 0, replays: 0, ringRails: 0, guarded: 0 } }, ticksHeld: 0, inputs: { heard: 0, applied: 0, refused: 0, queued: 0, placedBack: 0, placedShort: 0, refusals: [] }, checksumMismatches: 0, slowChecked: 0, slowDiffered: 0, slowResyncs: 0, slowUnheld: 0, enters: 0, resyncs: 0, steps: 0, copies: 0, slotsLeftOut: 0, slotsReaped: 0, rateWords: { told: 0, agreed: 0, unmatched: 0, contradicted: 0, above: 0, restated: 0, entered: 0 }, foresight: { looks: 0, stands: 0, heard: 0, letGo: 0, replayed: 0 }, answersHeld: 0, answersGivenUp: 0, answersHeldMs: 0, answersHeldLongestMs: 0, answerWaits: 0, ownDiffers: { count: 0, words: [] }, ownDropped: { marked: 0, out: 0, left: 0, gone: 0 }, ownHeldAtEnter: 0 };
  /** What became of the server's second words on own commands since the last `takeDropped`. */
  private droppedJudged: DroppedJudged[] = [];
  /** The island's input counters of the island objects the replica let go (`islandInputs`). */
  private readonly inputsRetired: IslandInputCounts = { rebound: 0, refusedAtStamp: 0 };

  /**
   * THE FORESEEN OUTCOME (`standsBefore`). `foresee`: the caller's switch (the session: on while the link is up
   * and the vessel is in its island). `standing`: the tick the replica stands at before a foreseen outcome of
   * the pilot's own craft, with the event the twin made; null: it stands for none. `passed`: the tick whose
   * step has been looked at and may be made. `heard`: the newest tick of which a frame of the server has
   * arrived (the stream's order: every operation of the ticks up to it stands before it). The twin: an
   * AUTHORITATIVE island of the replica's island's shape, a scratch island, onto which the replica's state is
   * put before a look.
   */
  foresee: boolean;
  standing: { tick: number; event: SimEvent['type'] } | null = null;
  private passed = -Infinity;
  private heard = -Infinity;
  /** The newest tick the stream of the server's operations and frames has come to (`streamed`): what an answered input waits for. */
  private streamTo = -Infinity;
  /** The newest frame heard when the caller last gave a stand up (`letGo`): until a newer one comes no stand is made. NaN: none was given up. */
  private heardAtLetGo = NaN;
  private twin: Island | null = null;
  private twinShape: IslandShape | null = null;
  private twinState: IslandState | undefined = undefined;

  /** The deps every island of this replica is made with: the given ones, their terrain policy behind the replica's slot guard (./slots.ts). */
  readonly deps: IslandDeps;
  /** Whose the terrain holds are: the live island's; every other island object of the replica is scratch (./slots.ts). */
  private readonly slots: SlotGuard;
  /** Vessels of islands this replica replaced since the last `reap` (a restore that decoded, an island sent again): what the island that stands now does not hold of them is let go there. */
  private readonly replaced = new Set<string>();

  /** The ring: the copy of the island at each tick it holds (`IslandCopier`). */
  private readonly ring = new Map<number, unknown>();
  private readonly copier: IslandCopier;
  /** When each state of the ring was made, on the session's clock, ms (NaN when the caller states no time: the ring is then a span of ticks alone). */
  private readonly ringAt = new Map<number, number>();
  private nowMs = NaN;
  private readonly poses = new Map<number, PoseTable>();
  private ops: IslandOpMessage[] = [];
  /**
   * THE SERVER'S SCHEDULE (protocol 9): the runs of ticks at which the server's island
   * integrated, as its `stepped` records state them (joined: `joinRuns`), from the island that was sent on.
   */
  private runs: SteppedRun[] = [];
  /**
   * The tick BEFORE WHICH the server's schedule of the island held is known (`followSchedule` on): a frame of tick T was
   * sent after every record of the ticks before T (a run still open at a send is sent as it stands), a record stamped S
   * after every record of an earlier stamp. The island's tick at `enter`.
   */
  private scheduleTo = -Infinity;
  /**
   * THE NEWEST TICK OF WHICH THE STREAM HAS HANDED EVERY OPERATION but the outcomes that wait their turn (the header: THE
   * OPERATIONS OF ONE TICK ARE ONE EVENT): a frame of it or of a later tick, an operation or a record of a later stamp,
   * the island sent at it (`close`). The operations stamped after it are held (`applyAt`).
   */
  private closedThrough = -Infinity;
  /** The ticks at which the replica stood holding operations (`applyAt`): the first of them is replayed from when the stream comes past it (`close`). */
  private readonly heldAt = new Set<number>();
  /** The vessels of the threshold operations that arrived for such a tick (`Correction.wreck` of the replay `close` makes), by tick. */
  private readonly heldWreck = new Map<number, string[]>();
  /** The ticks the replica's island STEPPED from as it was flown (in the ring's span): put to the server's schedule as that becomes known (`checkSchedule`). */
  private readonly ownSteps = new Set<number>();
  /**
   * THE CANONICAL CUT: the ticks a rails advance of the replica's island landed at and went on from (in the ring's span),
   * each with why it ended there ('log': where it was sent, a landing of the cut as the replica knew it; 'event': short of
   * it, at an event of the island's own, which every holder of its states finds alike and which needs no record): put to
   * the server's landings as they become known (`checkSchedule`).
   */
  private readonly ownLandings = new Map<number, 'log' | 'event'>();
  /**
   * THE ISLAND'S RATE BY ITS RECORDS: the first the island's own at the tick it was sent (`enter`), every later one a `rate`
   * input the server's island applied, carried (`noteRate`): the grid of the canonical cut from each on (`landingsBetween`).
   */
  private rates: RateRecord[] = [];
  /**
   * THE ISLAND'S JUMPS BY ITS RECORDS (a clock's jump is one landing; island codec version 7): the
   * jump in force at the tick the island was sent (`enter`, its bytes' `jumpTo`), every later one a `jump` input the server's
   * island applied, carried (`noteJump`) - read with the rates by `landingsBetween` where the replica puts its landings to its
   * server's (`checkSchedule`). Where the island goes next it reads itself (`Island.nextCutTick`).
   */
  private jumps: JumpRecord[] = [];
  /** The clock's rates the session heard (`clockRate`, a prediction of the carried `rate` input): given to the island at their ticks where no carried one is (`applyAt`). */
  private clockRates: RateRecord[] = [];
  /** The clock's words not yet held against the carried rate input of their tick (`checkRateWords`), and the last word told (`clockRate`). */
  private rateWords: RateRecord[] = [];
  /**
   * THE `rate` INPUTS THE ISLAND SENT HELD IN ITS QUEUE (`enter`), by their stamp: carried in its bytes, not by an operation
   * (a pilot's first change of rate away from the live clock forks her ship onto a clock of her own, and her island
   * is sent whole with the change's input in its queue). The word of such a tick is held against it as against a carried one.
   */
  private readonly enteredRates = new Map<number, number>();
  private readonly lastWord = { word: '', pending: '' };
  /** The ticks of the changes the clock's words announced as pending (`clockWord`): withdrawn when a later word no longer names one. */
  private readonly pendingWords = new Set<number>();
  /** The island input each carried `input` operation of the log holds, decoded once (`carried`). */
  private readonly inputOf = new WeakMap<IslandOpMessage, IslandInput>();
  /**
   * THE CARRIED INPUTS THE SERVER'S ISLAND QUEUED (protocol 11's `ahead` over 0), each with where the server's island stood when
   * it took it (`from`, `tick - ahead`: the replica's island takes it into its queue there, or at the first tick it stands at
   * after it) and the tick the replica's island stood at when it was given to its queue (`at`; null: not in its queue now - not
   * yet, or a state of before that was restored: `restore`). The ring's state of a tick is taken before what is done there,
   * so it holds one given to the queue at an earlier tick only.
   */
  private readonly queuedCarried = new Map<IslandOpMessage, { from: number; at: number | null }>();
  /** THE FRAME STANDS OFF THE CUT at this tick (the header, rule 1): its state is in no ring and nothing is carried from it. Null: it stands on a landing. */
  private offCut: number | null = null;
  /** The oldest tick `ownSteps` still knows (it is trimmed with the ring: no replay reaches further back). */
  private ownStepsFrom = -Infinity;
  private own: OwnEntry[] = [];
  private states: { tick: number; order: number; slot: number; stations: readonly WireStation[]; after: number }[] = [];
  /**
   * The highest `seq` of an operation of the island heard so far (outcomes aside: they may wait their turn and
   * change no member list). A FRAME'S SLOTS ARE THE SERVER'S MEMBER LIST WHEN THE FRAME WAS MADE, and a frame
   * of tick T is made before or after an operation stamped T: after the operations of the step that ended at
   * T, before what the host did to the island at T afterwards (it takes four fairing panels out of the island
   * between two passes, at the tick the last frame was made at). The wire does not say which; the stream's
   * order does: a frame that arrived before an operation was made before it. So every pose and control state
   * remembers this count, and `applyAt` reads its slot in the member list as it is BEFORE the operations of a
   * higher count. (Found by the mission pilot's ascent: the pose of a fairing panel was laid over the escape
   * tower, 2 km away, and the island was asked for again.)
   */
  private opsHeard = -Infinity;
  private told: { tick: number; order: number; event: SimEvent }[] = [];
  /** The poses the server stated, by tick (keys and deltas of the ring's span). */
  private readonly samples = new Map<number, PoseSample[]>();
  /** Ticks of which poses came that nobody has looked at yet. */
  private readonly unjudged = new Set<number>();
  /** `classesOf` of the island as it stood at a tick. */
  private sorted: { island: Island; tick: number; rows: ReadonlyMap<string, Row> } | null = null;
  /** The same as it stood when the replay under way began: what a state out of the ring rides on is known with its next step only. */
  private riding: ReadonlyMap<string, Row> = new Map();
  /** The newest tick at which the player's own craft was judged on what bears it. */
  private ownJudged = -Infinity;
  /**
   * The operations the replica made itself, by THEIR stamp (a server's copy of one needs no restore), each
   * with the tick the island stood at when the advance that made it began: a step from T stamps the
   * operations of the inputs at its head T and those of the step itself T + 1.
   */
  private readonly made = new Map<number, { from: number; op: AppliedOp }[]>();
  /** The newest `islandSlow` not yet compared, and the tick of one that differed (the second in a row asks for the island). */
  private slowWaiting: IslandSlowMessage | null = null;
  private slowSuspectTick: number | null = null;
  /** The last control state reported per vessel id (of members: one that is gone is let go when the member count next changes, `trim`), and the member count it was last looked through at. */
  private readonly reported = new Map<string, { tick: number; stations: Map<number, WireStation> }>();
  private reportedFor = -1;
  private order = 0;
  /** The oldest tick something arrived for since the last advance (Infinity = nothing), and what. */
  private dirty = Infinity;
  private causes = new Set<string>();
  /** The vessels of the threshold operations that arrived for the past since the last advance (`Correction.wreck`). */
  private wreck = new Set<string>();
  /** The highest tick the replica ever stood at: steps beyond it are live. */
  private frontier = -Infinity;
  private lastKey: IslandKeyMessage | null = null;
  /** The newest word on the player's body, while an input it cannot know of has no answer. */
  private bodyWaiting: { m: PersonKeyMessage; unheard: ReadonlySet<string> } | null = null;
  /** The tick of the island as it was last sent (`enter`): an operation of an earlier stamp is in that island (`op`). */
  private enteredTick = -Infinity;

  private readonly stride: number;
  /** `ReplicaOptions.followSchedule` (default true). */
  private readonly follows: boolean;
  /** `ReplicaOptions.canonicalCut` (default true): set on every island the replica holds (`hold`). */
  readonly cut: boolean;
  /** The residue of the ticks the ring holds a state of while the island is integrated (`onGrid`). */
  private phase = 0;

  constructor(
    deps: IslandDeps,
    readonly accountId: string,
    readonly options: ReplicaOptions,
  ) {
    this.stride = Math.max(1, Math.round(options.ringStride ?? 1));
    this.slots = slotGuard(deps);
    this.deps = this.slots.deps;
    this.copier = typeof options.copier === 'function' ? options.copier(this.deps) : (options.copier ?? stateCopier(this.deps));
    this.foresee = options.foresee ?? true;
    this.follows = options.followSchedule ?? true;
    this.cut = options.canonicalCut ?? true;
  }

  /** The island the replica holds from now on, under the canonical cut when the replica is (`Island.canonicalCut` is a setting, not state: an island decoded from bytes has it unset). */
  private hold(island: Island): Island {
    island.canonicalCut = this.cut;
    island.page = this.accountId;
    return island;
  }

  /**
   * A `rate` INPUT OF THE SERVER'S ISLAND, CARRIED (protocol 10): the island's grid under the canonical cut is read from its
   * rate (`cutStride`), and A REPLICA MUST HOLD ITS SERVER'S RATE - the server's host gives every island of a clock its rate with
   * every plan (src/universe/clockPlan.ts). The island takes it from the input itself (`applyAt`); the record says where the
   * grid changes for the landings the replica has not stood at yet (`nextCut`, `checkSchedule`).
   */
  private noteRate(tick: number, rate: number): void {
    this.rates = this.rates.filter((r) => r.tick !== tick);
    this.rates.push({ tick, rate });
    this.rates.sort((a, b) => a.tick - b.tick);
  }

  /**
   * THE CLOCK'S RATE AS THE SESSION HEARD IT (`NetSession`: `tick0` and `rate` of the pilot's clock) - A PREDICTION OF THE
   * ISLAND'S `rate` INPUT, NOT ITS CARRIER. The server's host gives every island of a clock its rate with every plan, at the
   * clock's tick then (src/universe/clockPlan.ts); THE CARRIED INPUT IS THE AUTHORITY (protocol 10, `carried`): where the log
   * holds one for a tick, the clock's word for that tick is not applied (`applyAt`), and the input's arrival replays from its
   * stamp like every operation. The word stays AHEAD of it because the clock message comes first, a one-way trip and more
   * before the input: without it the replica predicts a warp on its old grid, 4 ticks apart at 1,000x, and its ring held 426
   * states at 0.05 s of real time (tests/unit/client/cutRing.test.ts, bound 184; builder 13). Above the physics warp the
   * vessel is no island's and nothing is carried: the word is the only one. Recorded, and given to the island at its tick as a
   * `rate` input (a tick the replica has passed is replayed from, cause 'rate'). At or before the island's tick it is in its bytes.
   */
  clockRate(tick: number, rate: number): void {
    this.predictRate(tick, rate, 'word');
  }

  /**
   * THE CLOCK'S WORD WITH ITS PENDING CHANGE (protocol 11, `ClockState.pending`): the rate from `tick0`
   * (`clockRate`) and, where a change is pending, THE ANNOUNCEMENT OF THE ISLAND'S `rate` INPUT STAMPED AT ITS TICK - predicted
   * at that tick as a word is (the island takes it at that tick; a tick the replica has passed is replayed from) and held
   * against the carried input of that tick (`checkRateWords`). A word states the schedule from its anchor on: a change that an
   * earlier word announced as pending, after this word's anchor, and that this word does not name (a pending change replaced
   * by a later decision, or withdrawn) is WITHDRAWN - its prediction and its check; a tick the replica has passed is replayed
   * from (cause 'rate'). With no pending change ever told this is `clockRate` alone, as before protocol 11.
   */
  clockWord(tick0: number, rate: number, pending: { tick: number; rate: number } | null): void {
    this.predictRate(tick0, rate, 'word');
    const named = pending === null ? null : Math.ceil(pending.tick);
    if (pending !== null) this.predictRate(pending.tick, pending.rate, 'pending');
    for (const t of [...this.pendingWords]) {
      if (t === named || t <= Math.ceil(tick0)) continue;
      this.withdrawWord(t);
    }
  }

  /** A pending change an earlier word announced at `t` and the newest does not: its prediction and its check are dropped (`clockWord`). */
  private withdrawWord(t: number): void {
    this.pendingWords.delete(t);
    this.clockRates = this.clockRates.filter((r) => r.tick !== t);
    this.rateWords = this.rateWords.filter((w) => w.tick !== t);
    // (The island's rate by its records keeps a carried input of that tick: the input is the authority.)
    if (!this.ops.some((m) => m.tick === t && this.inputOf.get(m)?.kind === 'rate')) this.rates = this.rates.filter((r) => r.tick !== t);
    if (this.island && t <= this.island.tick) this.mark(t, 'rate');
  }

  /** A word's rate from `tick` (`clockRate`, `clockWord`): `slot` is the word's own anchor or its pending change, each told once while it stays the same. */
  private predictRate(tick: number, rate: number, slot: 'word' | 'pending'): void {
    const island = this.island;
    // (At or before the tick the island was sent its bytes hold the rate the server had given it.)
    if (!island || !(rate >= 0) || !Number.isFinite(tick) || tick <= this.enteredTick) return;
    const t = Math.ceil(tick);
    if (slot === 'pending') this.pendingWords.add(t);
    // (THE WORD IS HELD AGAINST THE CARRIED INPUT OF ITS TICK, `checkRateWords`: each new word once - the session tells the clock
    // again at every message - and none above the physics warp, where the island takes no input and the word is the only one.)
    const key = `${t}:${rate}`;
    if (key !== this.lastWord[slot]) {
      this.lastWord[slot] = key;
      if (rate > this.deps.rules.time.physicsWarpMax) this.stats.rateWords.above++;
      else {
        this.stats.rateWords.told++;
        this.rateWords = this.rateWords.filter((w) => w.tick !== t);
        this.rateWords.push({ tick: t, rate });
      }
    }
    if (this.rateAt(t) === rate) return;
    this.clockRates = this.clockRates.filter((r) => r.tick < t);
    this.clockRates.push({ tick: t, rate });
    this.rates = this.rates.filter((r) => r.tick < t);
    this.noteRate(t, rate);
    if (t <= island.tick) this.mark(t, 'rate');
  }

  /** The island's rate in force at `tick` by the records (`noteRate`); NaN before the island held was sent. */
  private rateAt(tick: number): number {
    let rate = NaN;
    for (const r of this.rates) if (r.tick <= tick) rate = r.rate;
    return rate;
  }

  /** A `jump` INPUT OF THE SERVER'S ISLAND, CARRIED (protocol 10; island codec version 7): the record says where the cut's landings went for `checkSchedule`. */
  private noteJump(tick: number, toTick: number): void {
    this.jumps = this.jumps.filter((j) => j.tick !== tick);
    this.jumps.push({ tick, toTick });
    this.jumps.sort((a, b) => a.tick - b.tick);
  }

  /** The jump in force at `tick` by the records (`noteJump`): the last applied at or before it, while it names a later tick; null: none. */
  private jumpAt(tick: number): number | null {
    let jump: number | null = null;
    for (const j of this.jumps) if (j.tick <= tick && j.toTick > j.tick) jump = j.toTick;
    return jump !== null && jump > tick ? jump : null;
  }

  /**
   * THE NEXT TICK AFTER THE ISLAND'S AT WHICH IT LANDS BY THE CANONICAL CUT WITHOUT BEING SENT THERE: THE ISLAND'S OWN WORD
   * (`Island.nextCutTick`: the grid of its rate, or the tick of its jump in force - or due where it stands - in one advance).
   * The replica derives no grid of its own (until builder 15 it read `nextGridTick` of the island's rate and its rate records
   * here, and walked the grid where its server jumped). A change of the rate and the stamp of a jump are ticks of its log
   * (`nextLogTick`), as every carried input is.
   */
  private nextCut(): number {
    return this.island!.nextCutTick();
  }

  /**
   * AN EVENT OF THE PILOT'S OWN CRAFT THAT THE CLIENT CAN FORESEE IS NOT FLOWN THROUGH (the lead's rule after
   * review 1, finding 2: "the ground met above the craft's tolerance, a part over its temperature, a canopy's
   * opening or failing ... the picture holds the craft at the event until the server's outcome arrives, however
   * late the watch armed; nothing is ever drawn below the ground").
   *
   * WHAT WENT WRONG. The replica never decides a threshold outcome: stepped past the tick at which the server
   * broke the craft, it holds the craft whole at its limits (a predicting island's rule) until the outcome
   * arrives. The drain (`NetSession.drain`) lets the picture fall back behind the server's outcomes while a
   * watch is armed, and where it has not finished when the event comes (a watch that armed under a second
   * before the ground; a round trip of 300 ms; a canopy staged into the flow, where no watch arms) the craft
   * was drawn whole and sinking into the ground for the rest of the way, the bang in the middle, the wreck
   * metres off in one frame.
   *
   * THE RULE. Before a step that is new (beyond the frontier), with the pilot's craft integrated and near a
   * threshold (the island's own watch, `Island.closeToOutcome`, or a stowed canopy that opening would
   * destroy while a staging sequence runs), THE CLIENT LOOKS AHEAD WITH THE ISLAND'S OWN CODE: the replica's
   * state is put onto a twin island in the AUTHORITATIVE mode and the twin makes the step. If the twin breaks
   * the pilot's craft in it (`FORESEEN`), the replica DOES NOT MAKE THE STEP: it stands at the tick before, and
   * the picture with it, until a frame of the server of that tick or a later one has been heard. The stream is
   * ordered, so by then the operations of that tick are in the log (the step is made and they are applied where
   * they belong: the wreck is the server's, at its tick, and nothing was drawn past it) or the server made none
   * (the step is made as ever). No look is made while the server's frames are ahead of the replica (a picture
   * that is drained): there the outcomes are in the log before their tick is reached, which is the drain's own
   * line.
   *
   * ZERO REVERSALS: NOTHING THAT IS FORESEEN IS SHOWN. The twin's events, operations and state are thrown away;
   * what a stand shows is the last tick the craft was whole at, for longer. A foreseen break that the server
   * does not confirm (the replica's state was not the server's: a lever on its way, another helm) was never
   * drawn as a break: the stand ends with the server's frame and the picture runs on.
   *
   * THE COST: one authoritative step of the island for each new tick near a threshold while the picture is ahead
   * of the server's frames, and a save and a restore of the island's state copy (microseconds); an encode and
   * a decode when the island's shape changed since the last look. The twin is scratch (./slots.ts).
   *
   * True: the replica stands at `now`.
   */
  private standsBefore(now: number): boolean {
    const standing = this.standing;
    if (standing !== null && standing.tick !== now) {
      // (It stands elsewhere than the stand was made for: a replay took it back, or the island was sent again.)
      this.standing = null;
      this.stats.foresight.replayed++;
    }
    if (!this.foresee) {
      this.standing = null;
      return false;
    }
    if (this.passed === now) return false;
    // (The caller gave a stand up as overdue and no frame has come since: the server is not heard, and nothing is waited for.)
    if (this.heard === this.heardAtLetGo) return false;
    if (this.heard > now) {
      // The server's frame of the next tick (or a later one) is in: what the server did there is in the log.
      if (this.standing !== null) {
        this.standing = null;
        this.stats.foresight.heard++;
      }
      this.passed = now;
      return false;
    }
    if (this.standing !== null) return true;
    const island = this.island!;
    const seat = island.seatOf(this.accountId);
    const member = seat ? island.member(seat.vesselId) : null;
    if (!member || member.mode !== 'integrated') return false;
    const v = member.vessel;
    const staging = this.own.some((e) => !e.pending && (e.late ?? e.stamp) === now && this.divides(e.input));
    // A STAGING THE SERVER ANSWERED THAT WAITS FOR THE SERVER'S FRAME OF ITS TICK (`confirm`) is not in this replica, and
    // neither is the canopy it may arm. With a canopy stowed where opening destroys it NO STEP IS MADE while the
    // command waits (a frame or two: `ANSWER_WAIT_MS` at most; no stand is counted and nothing is drained for it):
    // the command is executed where the picture stands when its frame is in, and the look ahead of the next step
    // sees the staging it started. Without this the replay that executes the command a frame later runs through
    // the canopy's opening (at 300 ms the picture is 46.8 ticks ahead of the server's frames, and a canopy opens
    // 47 ticks after its stage: seed 1000).
    const held = this.own.some((e) => e.pending && e.answered !== null && e.answered.at <= now + 1 && this.nowMs - e.answered.sinceMs <= ANSWER_WAIT_MS && this.divides(e.input));
    if (held && canopyAtRisk(v, true)) {
      this.stats.answerWaits++;
      return true;
    }
    if (!member.thresholdWatch && !island.closeToOutcome(v.id) && !canopyAtRisk(v, staging)) return false;
    const event = this.lookAhead(v.id);
    if (event === null) {
      this.passed = now;
      return false;
    }
    this.standing = { tick: now, event };
    this.stats.foresight.stands++;
    return true;
  }

  /** The twin's step from the replica's state as it stands: the first foreseen event of the vessel in it, or null. */
  private lookAhead(vesselId: string): SimEvent['type'] | null {
    const island = this.island!;
    this.stats.foresight.looks++;
    return this.slots.scratch(() => {
      const state = island.saveState(this.twinState);
      this.twinState = state;
      let twin = this.twin;
      if (twin !== null && this.twinShape !== null && (state.shape === this.twinShape || sameIslandShape(state.shape, this.twinShape))) {
        try {
          twin.restoreState(state);
        } catch (e) {
          if (!(e instanceof IslandStateError) || e.problem !== 'structure') throw e;
          twin = null;
        }
      } else twin = null;
      if (twin === null) {
        // Another shape (or no twin yet): the island's bytes of this very instant, read in the authoritative mode.
        this.twin?.dispose();
        twin = decodeIsland(this.deps, island.encode(), { mode: 'authoritative' });
        twin.onward = true;
        this.twin = twin;
      }
      this.twinShape = state.shape;
      if (twin.terrainHeld()) return null;
      const report = twin.step();
      if (report.held) return null;
      for (const e of report.events) if (e.vesselId === vesselId && FORESEEN.has(e.type)) return e.type;
      return null;
    });
  }

  /**
   * THE STREAM OF THE ISLAND HELD HANDS NOTHING MORE THAT COMES PAST A TICK: the pilot's own craft is gone, and a session
   * that follows its island out is handed the operation that ended it and what the island reports up to the control tick
   * that follows, without a frame (the universe's `MessagesOptions.followOut`). What the
   * replica holds is all there will be: it is applied (a replay from the first tick that held it), and nothing is held
   * from now on until an island is sent again (`enter`) - or a frame says that the pilot watches it on (`frame`).
   */
  streamEnds(): void {
    if (!this.island) return;
    this.close(Infinity);
  }

  /** The island held was taken for closed (`closed`), and none was sent since. */
  shut = false;

  /**
   * The server has closed the island. What was left in it goes on there without one, so it is not flown on here either: only the
   * clock runs, from where the replica stands (`emptyAt`).
   */
  closed(): void {
    const { island } = this;
    if (island === null) return;
    this.shut = true;
    for (const { vessel } of [...island.members]) island.remove(vessel.id);
    for (const { person } of [...island.persons]) island.applyInput({ kind: 'exit', tick: island.tick, accountId: person.account, seq: 0, account: person.account });
    // (Nothing comes for a tick of it any more, and nothing goes back to one.)
    this.dropAll();
    this.dirty = Infinity;
    this.causes.clear();
    this.offCut = this.standing = null;
  }

  /**
   * A frame of the server of `tick` has arrived (a key, a delta): every operation of the ticks up to it stood before it in the
   * stream. (Nothing of a carried input's route is read from it: the operation states it, protocol 11.)
   */
  frame(tick: number): void {
    if (tick > this.heard) this.heard = tick;
    this.streamed(tick);
    this.learnSchedule(tick);
    // (Made after the operations of the step that ended at its tick: those are all in.)
    if (this.closedThrough === Infinity) this.closedThrough = tick;
    this.close(tick);
    this.checkRateWords();
  }

  /**
   * ONE FACT, ONE AUTHORITY (the lead's ruling of 2026-12-08): the island's rate is its carried `rate` input; the clock's word of
   * it (`clockRate`) is followed as a prediction only because the two never disagree - AND THAT IS HELD HERE. Once the stream has
   * come `RATE_WORD_TICKS` past a word's tick, the last rate input carried for that tick must be the word's rate. None, or
   * another, is counted (`ReplicaStats.rateWords`) and THE ISLAND IS ASKED FOR with the reason: a disagreement is never followed
   * silently (the word's prediction stays in the ring until the island the resync brings replaces it).
   */
  private checkRateWords(): void {
    if (this.rateWords.length === 0) return;
    const left: RateRecord[] = [];
    for (const w of this.rateWords) {
      if (w.tick + RATE_WORD_TICKS > this.closedThrough) {
        left.push(w);
        continue;
      }
      let carried: number | null = null;
      for (const m of this.ops) {
        const input = m.tick === w.tick ? this.inputOf.get(m) : undefined;
        if (input && input.kind === 'rate') carried = input.rate;
      }
      // (Or carried in the bytes of the island sent: its queue held the input at the word's tick, `enteredRates`.)
      const entered = carried === null && this.enteredRates.has(w.tick);
      if (entered) carried = this.enteredRates.get(w.tick)!;
      if (carried === w.rate) {
        this.stats.rateWords.agreed++;
        if (entered) this.stats.rateWords.entered++;
        continue;
      }
      // (A WORD THAT CHANGES NO RATE - the clock anchored again at the rate the island ran at before the word's tick, as at a
      // jump of the clock - announces no input: with none carried for its tick it is counted, not asked about.)
      if (carried === null && this.rateAt(w.tick - 1) === w.rate) {
        this.stats.rateWords.restated++;
        continue;
      }
      if (carried === null) this.stats.rateWords.unmatched++;
      else this.stats.rateWords.contradicted++;
      this.needsResync ??= carried === null ? `the clock's word (rate ${w.rate} from tick ${w.tick}) has no carried rate input: the stream came ${RATE_WORD_TICKS} ticks past it` : `the carried rate input of tick ${w.tick} (rate ${carried}) contradicts the clock's word (rate ${w.rate})`;
    }
    this.rateWords = left;
  }

  /**
   * THE STREAM HAS COME PAST `tick`: every operation stamped with it or before it is in the log but the outcomes that wait
   * their turn (`closedThrough`). Where the replica stood holding operations of such a tick (`applyAt`), it replays from
   * the first of them with all of them.
   */
  private close(tick: number): void {
    if (tick <= this.closedThrough) return;
    this.closedThrough = tick;
    if (this.heldAt.size === 0) return;
    let first = Infinity;
    for (const t of this.heldAt) {
      if (t > tick) continue;
      this.heldAt.delete(t);
      if (t < first) first = t;
    }
    let broke = false;
    for (const [t, ids] of this.heldWreck) {
      if (t > tick) continue;
      this.heldWreck.delete(t);
      for (const id of ids) this.wreck.add(id);
      broke = true;
    }
    if (first === Infinity) return;
    this.mark(first, 'op');
    if (broke) this.mark(first, 'outcome');
  }

  /** The server's schedule is known before `to` now (`scheduleTo`): what the replica did at the ticks it passed before it knew is put to it. */
  private learnSchedule(to: number): void {
    if (!this.follows || !this.island || to <= this.scheduleTo) return;
    const from = this.scheduleTo;
    this.scheduleTo = to;
    this.checkSchedule(from, to);
  }

  /**
   * THE REPLICA'S OWN SCHEDULE AGAINST ITS SERVER'S over the ticks from `from` to `to` that the replica has passed: where
   * it stepped and the server advanced on rails, or the other way round, the first such tick is marked and the next
   * advance replays from it by the server's schedule (`stats.schedule.replays`).
   */
  private checkSchedule(from: number, to: number): void {
    const end = Math.min(to, this.island!.tick);
    if (end <= from) return;
    if (from < this.ownStepsFrom) {
      // (Ticks no replay reaches any more: the schedule of them came after the ring let them go. Counted, not compared.)
      this.stats.schedule.beyondRing += Math.min(end, this.ownStepsFrom) - from;
      from = this.ownStepsFrom;
      if (end <= from) return;
    }
    let first = Infinity;
    for (const t of this.ownSteps) if (t >= from && t < end && t < first && !steppedAt(this.runs, t)) first = t;
    for (const r of this.runs) {
      const last = Math.min(r.first + r.count, end, first);
      for (let t = Math.max(r.first, from); t < last; t++) {
        if (this.ownSteps.has(t)) continue;
        first = t;
        break;
      }
    }
    // UNDER THE CANONICAL CUT, THE LANDINGS TOO (the header, rule 3): a rails landing of the replica in (from, end] that the
    // cut does not name (nor a step's), and a landing the cut names that the replica passed over on rails. The replay then
    // starts before the first of them: from the newest state the ring holds at or before the last landing ahead of it,
    // every one of which was a landing of the cut (none of the replica's before it differs).
    let landing = Infinity;
    if (this.cut) {
      const cut = new Set(landingsBetween(from, end, { ops: this.ops, runs: this.runs, rates: this.rates.filter((r) => r.tick > from), jumps: this.jumps.filter((j) => j.tick > from) }, this.rateAt(from), this.jumpAt(from)));
      const stood = (t: number): boolean => this.ownLandings.has(t) || this.ownSteps.has(t - 1) || t === this.enteredTick;
      for (const [t, why] of this.ownLandings) if (why === 'log' && t > from && t <= end && t < landing && !cut.has(t) && !steppedAt(this.runs, t - 1)) landing = t;
      for (const t of cut) if (t < landing && !stood(t)) landing = t;
    }
    if (landing <= first) {
      if (landing === Infinity) return;
      this.stats.schedule.landings.replays++;
      this.mark(landing - 1, 'schedule');
      return;
    }
    this.stats.schedule.replays++;
    this.mark(first, 'schedule');
  }

  /**
   * THE STREAM OF THE SERVER'S OPERATIONS AND FRAMES HAS COME TO `tick` (a frame of that tick, or an operation
   * stamped with it): every operation of an earlier tick that is no outcome stood before it in the stream (they
   * arrive in the island's order), and the pilot's own craft's outcomes with them (they wait no pump). An input
   * the server answered for that tick or an earlier one is executed now (`confirm`). AN OPERATION COUNTS, NOT ONLY
   * A FRAME: a pump says a tick's operations BEFORE its frame, and an operation of the tick after a staging names
   * the piece that staging made (the thousand seeds on 7551e949: an `outcome` of the escape tower one tick after
   * the stage that shed it found no such member while the stage waited for the frame, and the island was asked
   * for: seeds 0, 270, 549).
   */
  private streamed(tick: number): void {
    if (tick > this.streamTo) this.streamTo = tick;
    for (const e of this.own) if (e.pending && e.answered !== null && e.answered.at <= this.streamTo) this.show(e, e.answered.at, e.answered.late);
  }

  /**
   * The caller ends the stand (the server's word on the tick is overdue: a stall, a link that went): the step is
   * made as it was before the rule, AND NO OTHER STAND IS MADE UNTIL A FRAME OF THE SERVER IS HEARD AGAIN (a
   * break-up has an outcome at tick after tick: a picture that stood again before each of them would crawl
   * through the stall a tick a frame).
   */
  letGo(): void {
    if (this.standing === null) return;
    this.passed = this.standing.tick;
    this.standing = null;
    this.heardAtLetGo = this.heard;
    this.stats.foresight.letGo++;
  }

  /**
   * THE ISLAND `old` IS REPLACED by the one the replica holds now (a restore that decoded another, an island
   * sent again). Of ONE island (the same id) the successor holds the ground under the same slots: `old` is
   * disposed as scratch (nothing is released), and the vessels it had are remembered until the replay stands
   * again (`reap`). An island of ANOTHER id ends for good: it lets go of everything it held.
   */
  private retire(old: Island): void {
    this.keepInputCounts(old);
    const island = this.island;
    if (island === null || island.id !== old.id) {
      old.dispose();
      return;
    }
    for (const m of old.members) this.replaced.add(m.vessel.id);
    this.slots.scratch(() => old.dispose());
  }

  /**
   * What the islands that were replaced held and the island that stands now does not: a vessel that is no member
   * any more (a piece of a break-up the replay did not make again, a craft the island sent again no longer has).
   * Its disc and its impact hint's are let go at the authority, by the names an island holds them under
   * (src/sim/island/terrainPolicy.ts: `vessel:<id>`, `impact:<id>`). Called where a replay stands again, so
   * that a piece the replay makes again keeps its ground without a release and a request between.
   */
  private reap(): void {
    this.stats.slotsLeftOut = this.slots.leftOut;
    if (this.replaced.size === 0) return;
    const island = this.island;
    for (const id of this.replaced) {
      if (island !== null && island.member(id) !== null) continue;
      for (const slot of [`vessel:${id}`, `impact:${id}`]) {
        if (this.slots.policy.stateOf(slot) === null) continue;
        this.slots.policy.drop(slot);
        this.stats.slotsReaped++;
      }
    }
    this.replaced.clear();
  }

  /** What an island object the replica lets go counted of the inputs (`islandInputs`). */
  private keepInputCounts(old: Island): void {
    this.inputsRetired.rebound += old.counters.inputs.rebound;
    this.inputsRetired.refusedAtStamp += old.counters.inputs.refusedAtStamp;
  }

  /** The island's input counters over every island object the replica has run, the one it holds included (`IslandInputCounts`). */
  islandInputs(): IslandInputCounts {
    const now = this.island?.counters.inputs;
    return { rebound: this.inputsRetired.rebound + (now?.rebound ?? 0), refusedAtStamp: this.inputsRetired.refusedAtStamp + (now?.refusedAtStamp ?? 0) };
  }

  /**
   * THE REPLICA's TICK: its island's, or where time has got to since that lost its last member (`emptyAt`).
   * It is the picture's clock (`TimeView.myTick`), and a replica's clock never goes back.
   */
  get tick(): number {
    const island = this.island;
    if (!island) return 0;
    return isEmpty(island) && this.emptyAt > island.tick ? this.emptyAt : island.tick;
  }

  /** Nothing of the island's is left here but its clock (`emptyAt`). */
  get isEmpty(): boolean {
    return this.island === null || isEmpty(this.island);
  }

  /**
   * THE CLOCK OF AN ISLAND THAT HOLDS NO MEMBER AND NOBODY ON FOOT, once it is past the island's own tick. The island itself stays at the
   * tick its last member ended (`run`: nothing in it moves, and its ground is not asked for), but time does not: whoever lost their
   * ship goes on seeing the world, which is drawn at this tick. It goes to wherever `advance` is asked to, and never back: a replay
   * or an island sent again that ends the last member lower leaves it where the replica stood (`standEmpty`). -Infinity: the
   * island holds a member, or has not been passed.
   */
  private emptyAt = -Infinity;

  /** An island that holds no member is at `stoodAt`, never lower (`emptyAt`); one that holds a member is at its own tick. */
  private standEmpty(stoodAt: number): void {
    const island = this.island;
    if (island === null || !isEmpty(island)) {
      this.emptyAt = -Infinity;
      return;
    }
    if (island.tick < stoodAt) this.emptyAt = Math.max(this.emptyAt, stoodAt);
  }

  // ------------------------------------------------------------------------------------ what arrives

  /**
   * The island as the server has it (`islandEnter`): everything that preceded it in the stream is in it. The
   * replica is that island; its own inputs the server has not acknowledged yet are applied on top, from the
   * island's tick on, and it is brought back to where it stood (`stoodAt`: the tick that was drawn; a
   * correction when what was drawn differs). `aim`: the tick the picture is meant to stand at now. When that is well
   * before the tick that was drawn, the server's clock itself went back (it was away, and its time with it): the
   * picture goes there with it, and the ticks after it are new again.
   */
  enter(message: { island: number; islandId: string; epoch: number; tick: number }, bytes: Uint8Array, aim = Infinity): Correction | null {
    const before = this.island ? this.posesNow() : null;
    // (Where the replica stood, an island that holds no member where it stands: `tick`.)
    const drawnAt = this.island ? this.tick : message.tick;
    const back = drawnAt - aim > GOES_BACK_TICKS;
    const stoodAt = back ? Math.max(aim, message.tick) : drawnAt;
    const island = decodeIsland(this.deps, bytes, { mode: 'predict' });
    if (island.tick !== message.tick) {
      // (Never the replica's: it is let go as scratch, the island that is held keeps its ground.)
      this.slots.scratch(() => island.dispose());
      throw new Error(`islandEnter states tick ${message.tick}, its island stands at ${island.tick}`);
    }
    const old = this.island;
    this.island = this.hold(island);
    if (old) this.retire(old);
    this.islandNumber = message.island;
    this.islandId = message.islandId;
    this.epoch = message.epoch;
    this.enteredTick = message.tick;
    this.needsResync = null;
    this.shut = false;
    this.stats.enters++;
    this.dropAll();
    this.poses.clear();
    this.made.clear();
    this.reported.clear();
    this.ops = [];
    // (An input its server queued before the island's bytes were written is in their queue: the stream sends it no more.)
    this.queuedCarried.clear();
    this.runs = [];
    // (The island is the server's through its tick: its schedule from there on is what the stream says next, and so are
    // its operations: one stamped with its tick that comes after it is applied there, as ever.)
    this.scheduleTo = message.tick;
    this.closedThrough = message.tick;
    this.heldAt.clear();
    this.heldWreck.clear();
    this.ownSteps.clear();
    this.ownLandings.clear();
    this.ownStepsFrom = message.tick;
    // (The island's rate at its tick is in its bytes; a later one is its carried `rate` input, foretold by the clock's word, `clockRate`.)
    this.rates = [{ tick: message.tick, rate: island.rate }];
    // (And the jump in force there, `Island.jumpTo`, in its bytes: a record of its tick, which is no landing of the span after it.)
    this.jumps = island.jumpTo !== null ? [{ tick: message.tick, toTick: island.jumpTo }] : [];
    this.clockRates = [];
    this.rateWords = [];
    this.pendingWords.clear();
    this.enteredRates.clear();
    // (A change of rate the island holds in its queue is its own: where its grid changes, `noteRate`, and what its word is held against.)
    for (const q of island.queued()) {
      if (q.kind !== 'rate') continue;
      this.enteredRates.set(q.tick, q.rate);
      this.noteRate(q.tick, q.rate);
    }
    this.offCut = null;
    this.states = [];
    this.told = [];
    this.samples.clear();
    this.unjudged.clear();
    this.ownJudged = -Infinity;
    this.lastKey = null;
    this.slowWaiting = null;
    this.slowSuspectTick = null;
    // (The island is the server's word through its tick; a stand that was made on the island it replaces is looked at again.)
    if (this.standing !== null) {
      this.standing = null;
      this.stats.foresight.replayed++;
    }
    this.passed = -Infinity;
    this.heard = back ? message.tick : Math.max(this.heard, message.tick);
    this.streamTo = back ? message.tick : Math.max(this.streamTo, message.tick);
    // Own inputs: what the server answered before this island was sent is in it (applied, or in its queue). The
    // rest it had not seen: an input stamped after the island's tick is queued again from here, an older one will
    // be applied late (here, until the server says where).
    // (A command the server said it never applied, not judged yet, is in neither: the island sent is the server's word on it.)
    this.letGoMarked(this.own.filter((e) => e.confirmed));
    this.own = this.own.filter((e) => !e.confirmed);
    // AN OWN COMMAND THE ISLAND SENT HOLDS IN ITS QUEUE IS THE SERVER's, ANSWERED OR NOT (builder 21). The product's shard WRITES,
    // THEN TELLS: a command's answer waits for the batch that holds it to be durable (server/shard/core.ts `Told`), while the
    // island goes at once - so an island can hold in its queue a command whose answer comes after it. Queued again, it was applied
    // twice at its stamp (the rig's undock every 5 of tests/unit/client/commandAddress.test.ts: her lights toggle stamped
    // ..898797, the server's copy - its seq 54 - in the queue of the island the resync brought at ..898789 and the replica's own
    // - seq 55 - beside it; her lights the other way from `i1@112588898798` to the flight's end, 1,144 settled ticks, each
    // stream). It is the island's now: not queued again, and its answer, when it comes, finds nothing to move. Matched by stamp
    // and command, each queued input once (`ReplicaStats.ownHeldAtEnter`).
    const held = island.queued().filter((q) => q.kind === 'act' && q.accountId === this.accountId);
    if (held.length > 0) {
      const taken = new Set<IslandInput>();
      this.own = this.own.filter((e) => {
        const own = e.input;
        if (own.kind !== 'act') return true;
        const q = held.find((x) => !taken.has(x) && x.kind === 'act' && x.tick === e.stamp && x.station === own.station && x.action === own.action && sameValue(x.arg, own.arg));
        if (!q) return true;
        taken.add(q);
        this.stats.ownHeldAtEnter++;
        return false;
      });
    }
    for (const e of this.own) {
      // (Nothing of this replica is older than the island it was sent: an answer to one of these marks no tick before it.)
      e.queuedAt = Math.max(e.queuedAt, message.tick);
      // (Nothing of the island it replaces is in the island sent: an own input the run gave the old island's queue ahead of the tick
      // it was given at, `queueAhead`, is given to this one again - as a restore lets it be, `restore`.)
      e.inQueue = null;
      if (e.pending) continue;
      if (e.late !== null) e.late = Math.max(e.late, message.tick);
      else if (e.stamp <= message.tick) e.late = message.tick;
    }
    this.dirty = Infinity;
    this.causes.clear();
    this.onGrid(island.tick);
    this.ring.set(island.tick, this.copier.ofBytes(bytes));
    this.ringAt.set(island.tick, this.nowMs);
    this.emptyAt = -Infinity;
    this.applyAt(island.tick);
    this.options.ownBody?.back(island.tick, true);
    if (before === null) {
      this.frontier = island.tick;
      this.reap();
      return null;
    }
    // Back to the tick that was drawn (never beyond: a replica that stood behind the island is where the island is).
    const from = island.tick;
    this.run(Math.max(stoodAt, from), true);
    this.standEmpty(Math.max(stoodAt, from));
    this.reap();
    this.frontier = back ? island.tick : Math.max(this.frontier, island.tick);
    if (back) {
      this.floorTick = Math.min(this.floorTick, island.tick);
      return null;
    }
    // An island that stands AFTER the tick that was drawn is another instant (the pilot's clock jumped, or the
    // replica was held behind it): where its members are is no correction of what was drawn at the earlier one.
    if (from > stoodAt) return null;
    return this.correctionAgainst(before, from, ['enter']);
  }

  /** A structural operation of the server (`islandOp`), or a record of its schedule (`stepped`, protocol 9). */
  op(m: IslandOpMessage): void {
    const island = this.island;
    if (!island || m.island !== this.islandNumber) return;
    if (m.body.op === 'stepped') {
      // THE SERVER'S SCHEDULE: kept (`runs`). It names no member and changes none; stamped by the operations' rule, it
      // says that the stream has come to its stamp as an operation does. A run that ends at or before the island that
      // was sent is in that island.
      this.streamed(m.tick);
      this.stats.runsHeard++;
      if (m.tick <= this.enteredTick) return;
      this.runs = joinRuns([...this.runs, { first: m.body.first, count: m.body.count }]);
      // (A record of ticks the replica already held for known, as rails, arrived after a frame of a later tick: what it did there is checked again.)
      if (this.follows && m.body.first < this.scheduleTo) this.checkSchedule(m.body.first, Math.min(m.tick, this.scheduleTo));
      this.learnSchedule(m.tick);
      // (In the island's order with the operations: those of the earlier stamps are in.)
      this.close(m.tick - 1);
      return;
    }
    if (m.body.op === 'input') {
      this.carried(m, m.body.input, m.body.ahead);
      return;
    }
    // AN OPERATION STAMPED BEFORE THE ISLAND THAT WAS SENT IS IN THAT ISLAND: the server's island at the tick of
    // an `islandEnter` has executed every operation of an earlier stamp. One that arrives after the island all
    // the same (an `outcome` that waited its turn under the downstream budget while the island was sent again:
    // seed 0 of the zero-reversal line, an outcome stamped 21 ticks before the island's tick that arrived 100
    // ticks after it) names a tick the ring neither reaches nor needs to: it is left out. Before, it was "older
    // than the replica's ring" and the island was asked for once more: the second and the third resync of a
    // staging break-up. (An operation stamped AT the island's tick is applied there as ever: the ring holds it.)
    if (m.tick < this.enteredTick) {
      this.stats.opsBeforeEnter++;
      return;
    }
    // (The stream has come to this tick: an input the server answered for it or an earlier one is executed, `confirm`.)
    this.streamed(m.tick);
    // Its own copy (a separation its own step made on a timer, a rebase by the same rule): nothing to do.
    const body = this.bodyOf(m);
    if (body === null) {
      this.needsResync = `the operation "${m.body.op}" is not one this client executes`;
      return;
    }
    if (body.op !== 'outcome' && m.seq > this.opsHeard) this.opsHeard = m.seq;
    const mine = this.made.get(m.tick);
    const applied: AppliedOp = { tick: m.tick, vesselId: m.vesselId, body, checksum: m.checksum };
    if (mine && mine.some((x) => sameOperation(x.op, applied))) {
      this.stats.ownOpsConfirmed++;
      this.insertOp(m);
    } else {
      this.insertOp(m);
      const threshold = body.op === 'outcome' || body.op === 'destroy';
      if (m.tick > this.closedThrough) {
        // HELD (the header: THE OPERATIONS OF ONE TICK ARE ONE EVENT): the stream has not come past its tick. A tick the
        // replica has passed is replayed from when it does (`close`), what the operation breaks counted to that replay's wreck.
        if (m.tick <= island.tick) {
          this.heldAt.add(m.tick);
          if (threshold) {
            const ids = this.heldWreck.get(m.tick);
            if (ids) ids.push(m.vesselId);
            else this.heldWreck.set(m.tick, [m.vesselId]);
          }
        }
      } else {
        if (threshold && m.tick <= island.tick) this.wreck.add(m.vesselId);
        this.mark(m.tick, threshold ? 'outcome' : 'op');
      }
    }
    // (An operation that is no outcome comes in the island's order: those of the earlier stamps are in. An outcome may
    // have waited its turn behind later stamps, and says nothing of where the stream is.)
    if (body.op !== 'outcome') this.close(m.tick - 1);
  }

  /**
   * AN ISLAND INPUT, CARRIED (protocol 10; the header: THE ISLAND'S INPUTS): kept in the log with the operations. BY THE ROUTE
   * ITS OPERATION STATES (protocol 11, `ahead`): one taken in the call (0) is applied at its stamp in `seq` order among the
   * operations (`applyAt`); one QUEUED (over 0) is given to the island's queue where the server's island stood when it took it
   * (`tick - ahead`; `queuedCarried`): at once where the replica stands there, from there by a replay where it stands past it, and
   * when it comes there otherwise (`applyAt`). One of a stamp before the island that was sent is in that island; one the replica
   * may not apply (`INPUT_REPLICATION` 'authoritative') is refused and counted, never applied; bytes that do not read, or of
   * another tick than their stamp, are refused and the island is asked for (the stream is not the server's).
   */
  private carried(m: IslandOpMessage, bytes: Uint8Array, ahead: number): void {
    const island = this.island!;
    this.stats.inputs.heard++;
    if (m.tick < this.enteredTick) {
      this.stats.opsBeforeEnter++;
      return;
    }
    // (NOT THE STREAM'S PROGRESS - request netcode-client-12: an input the server's island queued is carried WHEN IT IS QUEUED,
    // stamped at its own tick, ahead of everything else the stream has said; its stamp closes nothing.)
    let input: IslandInput | null = null;
    let refusal: string | null = null;
    try {
      input = decodeIslandInput(bytes);
    } catch (e) {
      refusal = `an input that does not read: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (input !== null && input.tick !== m.tick) refusal = `an input of tick ${input.tick} stamped ${m.tick}`;
    if (refusal !== null) this.needsResync = refusal;
    else if (INPUT_REPLICATION[input!.kind].replica !== 'apply') refusal = `Authoritative only (a replica does not apply a ${input!.kind} input): ${INPUT_REPLICATION[input!.kind].what}`;
    if (refusal !== null || input === null) {
      this.stats.inputs.refused++;
      this.stats.inputs.refusals.push(refusal ?? 'no input');
      if (this.stats.inputs.refusals.length > REFUSALS_KEPT) this.stats.inputs.refusals.shift();
      return;
    }
    this.inputOf.set(m, input);
    // (It may change the member list, as an operation: a frame's slots are read before or after it by its count.)
    if (m.seq > this.opsHeard) this.opsHeard = m.seq;
    if (input.kind === 'rate') this.noteRate(m.tick, input.rate);
    if (input.kind === 'jump') this.noteJump(m.tick, input.toTick);
    this.insertOp(m);
    if (ahead > 0) {
      // QUEUED BY THE SERVER'S ISLAND, standing at `from`: the island's queue's to apply at the head of the advance from its
      // stamp. It opens no tick (the queue holds it, not the log's turn at the stamp: `applyAt`); the island takes it into its
      // queue where the server's did - now where it stands there, by a replay from there where it stands past it (the ring's
      // states after it then hold it, as the server's bytes do), when it comes there otherwise.
      const from = m.tick - ahead;
      this.queuedCarried.set(m, { from, at: null });
      this.stats.inputs.queued++;
      if (island.tick === from) this.queueCarried(m, from);
      else if (island.tick > from) {
        this.stats.inputs.placedBack++;
        // (From its oldest state where the ring no longer reaches back there: the states before it are gone, none is held.)
        let reach = Infinity;
        let before = false;
        for (const t of this.ring.keys()) {
          if (t <= from) before = true;
          if (t < reach) reach = t;
        }
        if (!before) this.stats.inputs.placedShort++;
        this.mark(before ? from : reach, 'input');
      }
      return;
    }
    if (m.tick > this.closedThrough) {
      // HELD as every operation of a tick the stream has not come past (the header: THE OPERATIONS OF ONE TICK ARE ONE EVENT).
      if (m.tick <= island.tick) this.heldAt.add(m.tick);
    } else this.mark(m.tick, 'input');
  }

  /** A carried input its server queued, given to the replica's island's queue where it stands at `tick` (before its stamp). */
  private queueCarried(m: IslandOpMessage, tick: number): void {
    const input = this.inputOf.get(m);
    const q = this.queuedCarried.get(m);
    if (!input || !q) return;
    this.island!.applyInput(input);
    q.at = tick;
  }

  /** The carried input of the log's `m` given to the island standing at its stamp, as the server's island applied it; what it made is the island's own (`noteMade`). */
  private applyCarried(m: IslandOpMessage, tick: number): void {
    const input = this.inputOf.get(m);
    if (!input) return;
    const receipt = this.island!.applyInput(input);
    this.stats.inputs.applied++;
    if (receipt.report) {
      this.absorb(receipt.report, false, tick);
      for (const op of receipt.report.ops) this.noteMade(tick, op);
    }
  }

  private bodyOf(m: IslandOpMessage): IslandOp | null {
    try {
      return opOfWire(m.body, m.tick);
    } catch {
      return null;
    }
  }

  private insertOp(m: IslandOpMessage): void {
    this.ops.push(m);
    this.ops.sort(byTickSeq);
  }

  /** What a key or a delta says of the stations of the member at `slot` at `tick`; those it does not name are as last said. */
  controlState(tick: number, slot: number, told: readonly WireStation[]): void {
    const island = this.island;
    if (!island || told.length === 0) return;
    // The member the slot names at that tick, as far as the replica knows it (the member order of the tick's pose
    // table, else today's). While something waits to be replayed at or before the tick, the slot is the server's
    // and not yet this replica's: the state is logged as it is and finds its member when the replay stands there.
    const id = this.dirty <= tick ? null : (this.poses.get(tick)?.ids[slot] ?? island.members[slot]?.vessel.id ?? null);
    // (What the pilot's own hands do is known here first, and the answers to them say the rest: their station is news only while a plan flies it.)
    const own = id === null ? null : this.ownStation(id);
    const said = own === null ? told : told.filter((s) => s.index !== own || planFlies(s) || planFlies(this.reported.get(id!)?.stations.get(own)));
    if (said.length === 0) return;
    let stations = said;
    if (id !== null) {
      let last = this.reported.get(id);
      if (!last) this.reported.set(id, (last = { tick, stations: new Map() }));
      if (last.tick <= tick) {
        const known = last.stations;
        // (A hand that let go and gave its lever back did so here as well, with nothing to be told: `handedOver`.)
        stations = said.filter((s) => {
          const was = known.get(s.index);
          return was === undefined || !(sameStation(was, s) || (sameStation({ ...was, drivers: s.drivers }, s) && handedOver(island.member(id)?.vessel, s)));
        });
        for (const s of said) known.set(s.index, s);
        last.tick = tick;
        if (stations.length === 0) return;
      }
    }
    // (News of a tick of which a later one was told already: its driver's word came late, and the server went back for it.)
    this.untell(tick, slot);
    this.states.push({ tick, order: this.order++, slot, stations, after: this.opsHeard });
    this.mark(tick, 'controls');
  }

  /** The place of the pilot's own station among those of the member `vesselId`; null: they hold none there. */
  private ownStation(vesselId: string): number | null {
    const seat = this.island!.seatOf(this.accountId);
    if (seat === null || seat.vesselId !== vesselId || seat.station === null) return null;
    const at = this.island!.member(vesselId)!.vessel.parts.flatMap((p) => p.stations ?? []).indexOf(seat.station);
    return at < 0 ? null : at;
  }

  /** What has been told of a member after `tick` is of a way it did not go. */
  private untell(tick: number, slot: number): void {
    for (const [t, list] of this.samples) if (t > tick) this.samples.set(t, list.filter((s) => s.slot !== slot));
  }

  /** An event of the island at `tick` that tells of another helm's command (`stageFired`, `legsToggled`). */
  commandEvent(tick: number, event: SimEvent): void {
    const island = this.island;
    if (!island || (event.type !== 'stageFired' && event.type !== 'legsToggled')) return;
    const m = island.member(event.vesselId);
    if (m && m.pilot === this.accountId) return;
    this.told.push({ tick, order: this.order++, event });
    this.mark(tick, 'event');
  }

  /** The key of the island at a tick: every stepped member's exact pose (and the base of the deltas that follow). */
  key(m: IslandKeyMessage): void {
    if (!this.island || m.island !== this.islandNumber) return;
    this.onGrid(m.tick);
    this.lastKey = m;
    for (const v of m.vessels) {
      this.controlState(m.tick, v.slot, v.stations);
      // (One stated in the frame of what carries it is held against that frame, not against the island's axes.)
      if (v.frame === null) this.pose(m.tick, v.slot, v.pos, v.vel, v.att, v.rate);
    }
    this.frame(m.tick);
  }

  /**
   * The server's word on the player's own body: judged once every input up to its tick is answered, or with the next one. `unheard`: the
   * own inputs that had not come to the server when it made the word.
   */
  bodyKey(m: PersonKeyMessage, unheard: ReadonlySet<string>): void {
    this.judgeBody(true);
    this.bodyWaiting = { m, unheard };
    this.judgeBody(false);
  }

  private judgeBody(now: boolean): void {
    if (this.bodyWaiting === null) return;
    const { m, unheard } = this.bodyWaiting;
    if (!now && this.own.some((e) => !e.confirmed && e.stamp <= m.tick)) return;
    this.bodyWaiting = null;
    // (An input the server heard of only when it had made the word, and took back to before the word's tick: it has them elsewhere now.)
    if (this.own.some((e) => unheard.has(e.id) && (e.late ?? e.stamp) < m.tick)) return;
    this.options.ownBody?.judge(m);
  }

  get heldKey(): IslandKeyMessage | null {
    return this.lastKey;
  }

  /**
   * The server's pose of the member at `slot` at `tick` (a key's, or a delta's rebuilt against its key). It is
   * KEPT as a sample of that tick, and compared with what the replica held there: within tolerance nothing
   * happens; beyond it the tick is marked and the replay, when it stands at that tick with everything else of
   * the log applied, sets the member to the server's pose IF IT STILL DIFFERS THERE (`applyAt`). So a pose is
   * corrected only for what nothing else explains: a difference that a re-timed input or an operation that
   * arrives later accounts for leaves no correction behind.
   */
  pose(tick: number, slot: number, pos: Vec3, vel: Vec3, att: Quat, rate: Vec3): void {
    const island = this.island;
    if (!island) return;
    const id = this.poses.get(tick)?.ids[slot] ?? island.members[slot]?.vessel.id;
    const row = id === undefined ? undefined : this.rows().get(id);
    // WHAT THE PLAYER DID IS ON ITS WAY, and where the server has their car without it is not where it will have had it: the server
    // takes it back to that tick (./rewind.ts of the island) and its next word is of the right place. (Nothing older than the rules let
    // it take back: a line that never answers leaves nobody unjudged.)
    if (row?.cls === 'own' && row.stands) {
      if (tick - this.ownJudged < this.deps.rules.support.rewind * TICKS_PER_SECOND && this.own.some((e) => !e.confirmed && e.stamp < tick)) return;
      this.ownJudged = tick;
    }
    const sample: PoseSample = { slot, pos: { ...pos }, vel: { ...vel }, att: quat.normalize(att), rate: { ...rate }, after: this.opsHeard, on: row?.frame ?? null };
    const list = this.samples.get(tick);
    if (list) {
      const i = list.findIndex((s) => s.slot === slot);
      if (i >= 0) list[i] = sample;
      else list.push(sample);
    } else this.samples.set(tick, [sample]);
    this.unjudged.add(tick);
  }

  /** What each member is to the player, where the replica stands now. */
  private rows(): ReadonlyMap<string, Row> {
    const island = this.island!;
    if (this.sorted === null || this.sorted.island !== island || this.sorted.tick !== island.tick) this.sorted = { island, tick: island.tick, rows: classesOf(island, this.accountId, this.deps.rules.support.heavyRatio) };
    return this.sorted.rows;
  }
  /** Who is borne by whom, for a picture of them. */
  get bearers(): ReadonlyMap<string, Row> {
    return this.island === null ? new Map() : this.rows();
  }

  /**
   * The poses heard since the last look against what the replica held at their ticks. (Together, when all of a frame is in: who rides on
   * something is judged by where it is on that, and the two are told one after the other.)
   */
  private judgePoses(): void {
    const loose = onASupport(this.deps.rules.support);
    for (const tick of this.unjudged) {
      // (A tick the replica has not reached, or one a replay is due for already: compared when it stands there.)
      const table = this.dirty <= tick || tick > this.island!.tick ? undefined : this.poses.get(tick);
      if (table === undefined) continue;
      const list = this.samples.get(tick) ?? [];
      for (const s of list) {
        if (table.ids[s.slot] === undefined) continue;
        const mine = rowOf(table, s.slot);
        const k = s.on === null ? -1 : table.ids.indexOf(s.on);
        if (k < 0 ? !differs(mine, goingOf(s), TOLERANCE) : !differs(on(rowOf(table, k), mine), on(statedAt(list, k) ?? rowOf(table, k), goingOf(s)), loose)) continue;
        this.mark(tick, 'pose');
        break;
      }
    }
    this.unjudged.clear();
  }

  /**
   * The samples of the tick the island stands at against its members: a member that differs beyond tolerance is
   * set to the server's pose. Only the samples of frames made after the operation `from` and before the
   * operation `to` (`PoseSample.after`): their slots are the member list as it stands between the two.
   *
   * What bears others first, and they go with it, where they were on it; then they, by where the server has them on it.
   */
  private fixPoses(tick: number, from: number, to: number): void {
    const list = this.samples.get(tick)?.filter((s) => s.after >= from && s.after < to);
    if (!list || list.length === 0) return;
    const island = this.island!;
    const loose = onASupport(this.deps.rules.support);
    const put = (m: IslandMember, { r, v, q, w }: Going): boolean => {
      try {
        island.applyOp({ op: 'pose', slot: m.slot, r, v, q, w });
        return true;
      } catch (e) {
        // Beyond the island's correction bounds. While the server has not answered an input of the pilot's given
        // by then, that input explains it (a stage command held up by a stall: the replica has shut its engines
        // down, the server's still burn, and half a second of that is 20 m/s): the answer will say where the
        // server applied it and the replay from there mends the pose. Otherwise the island is asked for again.
        if (this.own.some((x) => !x.confirmed && x.queuedAt <= tick)) this.stats.posesBeyondBounds++;
        else this.needsResync = `a pose out of the correction bounds: ${e instanceof Error ? e.message : String(e)}`;
        return false;
      }
    };
    for (const s of list) {
      const m = island.members[s.slot];
      if (s.on !== null || !m || !differs(m.vessel, goingOf(s), TOLERANCE)) continue;
      const was: Going = { r: v3.clone(m.vessel.r), v: v3.clone(m.vessel.v), q: quat.clone(m.vessel.q), w: v3.clone(m.vessel.w) };
      if (!put(m, goingOf(s))) continue;
      this.stats.poseCorrections++;
      for (const rider of island.members) {
        const row = this.riding.get(rider.vessel.id);
        if (row?.borne === true && row.frame === m.vessel.id) put(rider, off(m.vessel, on(was, rider.vessel)));
      }
    }
    for (const s of list) {
      const m = island.members[s.slot];
      if (s.on === null || !m) continue;
      const k = island.members.findIndex((x) => x.vessel.id === s.on);
      const under = k < 0 ? null : island.members[k]!.vessel;
      const there = under === null ? goingOf(s) : on(statedAt(list, k) ?? under, goingOf(s));
      if (!differs(under === null ? m.vessel : on(under, m.vessel), there, under === null ? TOLERANCE : loose)) continue;
      if (put(m, under === null ? there : off(under, there))) this.stats.poseCorrections++;
    }
  }

  /**
   * `islandSlow` (2 Hz): resource levels and part temperatures of the server's island at a tick, on the wire's
   * grids. A replica that predicts holds these by construction (the same code ran the same inputs), so the
   * message is a CHECK and never a write: quantised values of an older tick written into a replica that is the
   * server's to the bit would end that. It is compared, after the next reconcile, with the replica's own state
   * at the message's tick (`checkSlow`); a difference beyond the grid in two messages in a row is a replica
   * that is not the server's island and that no pose will mend: the island is asked for again.
   */
  slow(m: IslandSlowMessage): void {
    if (!this.island || m.island !== this.islandNumber) return;
    this.onGrid(m.tick);
    this.slowWaiting = m;
  }

  /**
   * THE GRID OF THE RING IS THE GRID OF THE SERVER'S FRAMES. A key, a delta, an `islandSlow` and an `islandEnter`
   * are made when the shard has run its slice, at the tick its island then stands at: one tick in a control
   * tick's steps, the same residue for as long as the pump keeps its cadence, and NOT a multiple of the stride
   * (the first half minute of the ascent: no `islandSlow` was compared while the ring held the multiples).
   * The ring holds the states of that residue, so what the server states of a tick is compared with a state the
   * replica has; a frame of another residue moves the grid from the next step on.
   */
  private onGrid(tick: number): void {
    this.phase = ((tick % this.stride) + this.stride) % this.stride;
  }

  private checkSlow(): void {
    const m = this.slowWaiting;
    if (!m) return;
    this.slowWaiting = null;
    // A tick the ring does not hold every state of (a rails advance passed it, or it is older than the dense second): not compared.
    const copy = this.ring.get(m.tick);
    if (copy === undefined) this.stats.slowUnheld++;
    if (copy === undefined || !this.poses.has(m.tick)) return;
    // What can explain a difference without the replica being wrong: an own input the server has not answered,
    // and an operation stamped with that tick (the copy is of before it, and the slots are the server's after it).
    if (this.own.some((x) => !x.confirmed && x.queuedAt <= m.tick)) return;
    if (this.ops.some((x) => x.tick === m.tick)) return;
    // (A second island, read and let go: SCRATCH. It holds and drops nothing of the live island's ground: ./slots.ts.)
    const differed = this.slots.scratch(() => this.slowDiffers(m, this.copier.island(copy)));
    this.stats.slotsLeftOut = this.slots.leftOut;
    this.stats.slowChecked++;
    if (differed === 0) {
      this.slowSuspectTick = null;
      return;
    }
    this.stats.slowDiffered += differed;
    if (this.slowSuspectTick === null) {
      // Once is not enough: a control frame of another helm that is still on its way explains one message.
      this.slowSuspectTick = m.tick;
      return;
    }
    this.slowSuspectTick = null;
    this.stats.slowResyncs++;
    this.needsResync = `slow: ${differed} resource levels or temperatures of tick ${m.tick} are not the server's (the second message in a row)`;
  }

  /** How many values of an `islandSlow` are not those of `then` (the replica's island as it stood at the message's tick) beyond the wire's grid; `then` is disposed. */
  private slowDiffers(m: IslandSlowMessage, then: Island): number {
    let differed = 0;
    try {
      for (const v of m.vessels) {
        const member = then.members[v.slot];
        if (!member) {
          differed++;
          continue;
        }
        // (A member under a threshold watch is held at its limits here while the server decides: not comparable.)
        if (member.thresholdWatch) continue;
        const parts = member.vessel.parts;
        for (const r of v.resources) {
          const p = parts[r.part];
          const capacity = p?.def.resources?.[r.index]?.capacity ?? 0;
          if (!p || capacity <= 0) differed++;
          else if (Math.abs(Math.round(Math.max(0, Math.min(1, (p.resources[r.index] ?? 0) / capacity)) * SLOW_FRACTION_GRID) - Math.round(r.fraction * SLOW_FRACTION_GRID)) > 1) differed++;
        }
        for (const t of v.temps) {
          const p = parts[t.part];
          if (!p || p.temps.length === 0) differed++;
          else if (Math.abs(Math.round(Math.max(...p.temps) * SLOW_KELVIN_GRID) - Math.round(t.kelvin * SLOW_KELVIN_GRID)) > 1) differed++;
        }
      }
    } finally {
      then.dispose();
    }
    return differed;
  }

  // --------------------------------------------------------------------------------- the pilot's own

  /**
   * An input of the pilot, given NOW: queued in the replica's island for the next tick (its stamp, which is
   * returned and is what the wire carries) and remembered under `id` until the server has said where it applied
   * it. Null without an island. `ahead`: how many ticks after the one the replica stands at the stamp lies
   * (more than one while the session has drained its lead under a threshold watch and the replica stands
   * behind the tick its inputs must be stamped with: the island holds the input in its queue until then, as
   * the server's does).
   */
  ownInput(id: string, input: OwnInput, ahead = 1): number | null {
    const island = this.island;
    if (!island) return null;
    const entry: OwnEntry = { id, stamp: island.tick + Math.max(1, ahead), queuedAt: island.tick, late: null, pending: false, answered: null, input, confirmed: false, order: ++this.order, ok: null, guard: this.guardOf(input), inQueue: null, dropped: null };
    this.own.push(entry);
    this.queueOwn(entry);
    return entry.stamp;
  }

  /** An input of the pilot that is NOT shown before the server's answer: it is applied where `confirm` says. Returns its stamp. */
  ownPending(id: string, input: OwnInput, ahead = 1): number | null {
    const island = this.island;
    if (!island) return null;
    const stamp = island.tick + Math.max(1, ahead);
    this.own.push({ id, stamp, queuedAt: island.tick, late: null, pending: true, answered: null, input, confirmed: false, order: ++this.order, ok: null, guard: null, inQueue: null, dropped: null });
    return stamp;
  }

  /**
   * The server applied the input `id` at `appliedTick` (null: at its stamp). An input the server applied at
   * another tick than its stamp is moved there (a re-time: a correction, never a reversal).
   *
   * `atOnce`: THE ROUTE, AS THE SERVER NAMES IT (built in 2e3cded7 and
   * carried by the session layer: an `inputAck` names an input under `late`
   * when the island stood AT its stamp or past it and applied it within the call, WITHOUT a step made for it,
   * also when that tick is the stamp; under `stamped` when the island held it in its queue and stepped to the
   * stamp for it). The replica queued it; an at-once input is applied at once at that tick instead, which at the
   * stamp itself moves no tick and changes the island all the same (`ReplicaStats.rerouted`: a coasting island
   * that steps for a queued input is another island than one that did not: the stalled descent's resync).
   */
  confirm(id: string, appliedTick: number | null, atOnce = false): void {
    const e = this.own.find((x) => x.id === id);
    if (!e || !this.island) return;
    // (What the replica took for its route while the answer was on its way: `arrivedAtStamp`.)
    const guessed = !e.pending && e.late === null && this.arrivedAtStamp(e);
    e.confirmed = true;
    const at = appliedTick ?? e.stamp;
    // (Where it is applied at once; null: by the island's queue at its stamp.)
    const late = atOnce || at !== e.stamp ? at : null;
    if (e.pending) {
      // NOT SHOWN BEFORE THE SERVER, AND AN ANSWER IS NOT YET THE SERVER'S ISLAND AT THAT TICK. The server answers a
      // command stamped ahead of its island WHEN IT IS QUEUED, before the island has come to the tick; what the island
      // had done to the craft by then is told by the operations of the ticks up to it, and those stand before the
      // FRAME of that tick in the stream. Executed here on less, the command acts on a craft the server may have
      // changed meanwhile (the thousand seeds on 039f659d, seed 807: a stage answered for tick ..957 reached the
      // replica 67 ms before the `destroy` of tick ..952 that a collision had made of the capsule; the stage parted a
      // craft of four parts that had three on the server, and four frames drew pieces that then rejoined). It waits
      // until the stream has come to that tick (`streamed`: a frame of it, or an operation stamped with it or a
      // later one), or for the caller to give the wait up (`showAnswered`).
      if (at > this.streamTo) {
        e.answered = { at, late, sinceMs: this.nowMs };
        this.stats.answersHeld++;
        return;
      }
      this.show(e, at, late);
      return;
    }
    if (guessed) {
      // The guess was "at once at its stamp": right when the server says so, and otherwise the island's queue after all.
      if (late === e.stamp) {
        e.late = late;
        return;
      }
      if (late === null) {
        this.stats.rerouted++;
        this.mark(e.queuedAt, 'route');
        return;
      }
    } else if (late === e.late) return;
    // (An input whose stamp the replica has not come to was not executed here yet: nothing of it was shown.)
    const shown = (e.late ?? e.stamp) <= this.island.tick;
    const moved = at !== (e.late ?? e.stamp);
    e.late = late;
    if (moved) this.stats.retimed++;
    else this.stats.rerouted++;
    this.mark(heldFrom(e), moved ? 'retime' : 'route');
    // Shown, and applied by the server at a tick this replica has not reached: it stands there from now on (the
    // server's clock has passed that tick, so this is no prediction, and what was shown stays shown).
    if (shown && at > this.island.tick) this.floorTick = Math.max(this.floorTick, at);
  }

  /**
   * A pending input is shown from here on: by the island's queue at its stamp, or at once where the server applied
   * it late. (Nothing of it was shown: a tick the replica has not reached is reached in its own time.)
   */
  private show(e: OwnEntry, at: number, late: number | null): void {
    if (e.answered !== null && Number.isFinite(this.nowMs - e.answered.sinceMs)) {
      const ms = this.nowMs - e.answered.sinceMs;
      this.stats.answersHeldMs += ms;
      if (ms > this.stats.answersHeldLongestMs) this.stats.answersHeldLongestMs = ms;
    }
    e.pending = false;
    e.answered = null;
    e.late = late;
    this.mark(late === null ? e.queuedAt : at, 'late');
  }

  /** True while the own input `id` was given NOT SHOWN BEFORE THE SERVER (`ownPending`) and is not shown yet: unanswered, or answered and waiting for the server's stream to come to its tick - or while the picture has not come to the tick it is stamped with. False once it is shown, refused, or let go. */
  waitsToShow(id: string): boolean {
    for (const e of this.own) if (e.id === id) return e.pending || (e.ok === null && this.island !== null && (e.late ?? e.stamp) > this.island.tick);
    return false;
  }

  /** True: an input the server answered waits for the server's stream to come to its tick (`confirm`, `streamed`). */
  get answeredWaiting(): boolean {
    for (const e of this.own) if (e.pending && e.answered !== null) return true;
    return false;
  }

  /**
   * The caller gives the wait for the server's frame up (it is overdue: a link that went, an island whose stream
   * to this session has ended): every answered input is shown where its answer said, as before the rule.
   */
  showAnswered(): void {
    for (const e of this.own) {
      if (!e.pending || e.answered === null) continue;
      this.stats.answersGivenUp++;
      this.show(e, e.answered.at, e.answered.late);
    }
  }

  /** The server refused the input `id`: it never happened. True when this replica's island had executed it (what was shown is taken back). */
  refuse(id: string): boolean {
    const e = this.own.find((x) => x.id === id);
    if (!e) return false;
    this.own = this.own.filter((x) => x !== e);
    if (e.pending) return false;
    this.mark(heldFrom(e), 'refused');
    return e.ok === true;
  }

  /**
   * THE PICTURE GOES BACK TO `tick` (a socket lost in a cruise: the server holds the pilot's clock at the
   * committed head of the vessel, U16, which is a durable batch and a way of the wire BEFORE the tick the
   * cruise's display had reached, and "the clock holds at the last stamped tick" is the acceptance). The
   * newest state of the ring at or before `tick` is restored and brought to `tick` on its rails. It is no
   * correction (nothing the server stated was wrong here: the display had run on a schedule the server took
   * back), no rollback is counted, and the ticks after `tick` are new again when the clock comes to them.
   * ONLY FOR AN ISLAND ON RAILS: the log of a cruise holds nothing after `tick` (the vessel is the
   * directory's). False, and nothing changed, when the replica does not stand after `tick`, when it is being
   * integrated, or when the ring does not reach back to `tick` (the caller says so: the display stays ahead).
   */
  standAt(tick: number): boolean {
    const island = this.island;
    if (!island || tick >= island.tick || island.mustIntegrate()) return false;
    let at = -Infinity;
    for (const t of this.ring.keys()) if (t <= tick && t > at) at = t;
    if (at === -Infinity || !this.restore(tick)) return false;
    this.run(tick, false);
    this.reap();
    this.frontier = this.island!.tick;
    this.floorTick = Math.min(this.floorTick, this.island!.tick);
    // (What had arrived for a tick from the restored state on is applied by this replay; what is older stays marked.)
    if (this.dirty >= at) {
      this.dirty = Infinity;
      this.causes.clear();
      this.wreck = new Set();
    }
    this.trim();
    return this.island!.tick <= tick;
  }

  /** The island's own answer to the command `id` when it executed it here: true, false, or null while it has not. */
  outcomeOf(id: string): boolean | null {
    return this.own.find((x) => x.id === id)?.ok ?? null;
  }

  /**
   * THE SERVER SAYS ITS ISLAND NEVER APPLIED THE OWN COMMAND `id` (its second answer, not ok - `reason`): ruling 3(c) of request
   * netcode-client-17, the server's answer against the replica's own outcome where the answer allows it (the one answer that says
   * "not applied" after an "applied"). Both islands address the command by her seat, so they cannot
   * differ by the gap of a craft's id.
   *
   * THE WORD IS JUDGED AT THE SETTLED STAMP, NOT WHEN IT ARRIVES (builder 21; builder 20's fca6bf4b judged it at once and broke
   * three cases): the word comes as soon as the server's island lets the command go - its craft leaves the island - and the
   * replica has not yet heard what made it so; its own outcome of the stamp is then a guess. So the entry is MARKED here and
   * judged by `judgeDropped` once its stamp is settled. Not applied here (pending: shown only where the server says): taken out at
   * once. False: the replica holds no such command (nothing to judge; an island sent since holds the server's word) or took it
   * out at once; true: marked.
   */
  ownDropped(id: string, reason: string | null): boolean {
    const e = this.own.find((x) => x.id === id);
    if (!e) return false;
    if (e.pending) {
      this.own = this.own.filter((x) => x !== e);
      return false;
    }
    e.dropped = { reason };
    this.stats.ownDropped.marked++;
    // (Where the island's stream has already ended for her before the stamp, the word is the only one: taken out now, `takeOut`.)
    if (this.island && this.streamEndedBy(e.late ?? e.stamp)) this.takeOut(e, true);
    return true;
  }

  /**
   * A marked command taken out (`judgeDropped`): a replay without it from the first state that holds it. `ended`: the island's
   * stream ended for her before its stamp (`left`), else this island did not apply it either (`out`).
   */
  private takeOut(e: OwnEntry, ended: boolean): void {
    const executed = e.ok === true;
    this.own = this.own.filter((x) => x !== e);
    this.mark(heldFrom(e), 'refused');
    if (ended) this.stats.ownDropped.left++;
    else this.stats.ownDropped.out++;
    this.droppedJudged.push({ id: e.id, end: ended ? 'left' : 'out', executed });
  }

  /** What became of the marked commands since the last call (`DroppedJudged`), in the order they were judged. */
  takeDropped(): DroppedJudged[] {
    if (this.droppedJudged.length === 0) return [];
    const out = this.droppedJudged;
    this.droppedJudged = [];
    return out;
  }

  /**
   * THE MARKED COMMANDS AT THEIR SETTLED STAMP (`ownDropped`), looked at after every `advance`. A stamp `at` (the tick the command
   * is applied at here: its stamp, or where it was applied at once) IS SETTLED when no replay is pending and EITHER the stream has
   * come to it - a frame of the server of `at` or a later one heard, and the replica there (every operation of the ticks up to it
   * applied: this island's own outcome of the command is the one the server's word is held against) - OR THE ISLAND's STREAM ENDED
   * FOR HER BEFORE IT (`streamEndedBy`): no frame of it will ever come, and the server's word is the only one there is.
   * - THE STREAM ENDED (her craft went to the directory's rails above the physics warp - the cruise of request
   *   universe-directory-17 item 1 - or the island ended her craft): taken out, the server's word followed (`left`).
   * - NOT APPLIED HERE either (refused at the stamp, or never executed): the two agree; taken out (`out`).
   * - APPLIED HERE: the two islands differ - one of them is wrong and the replica cannot tell which. Counted
   *   (`ReplicaStats.ownDiffers`), the island ASKED FOR (`needsResync`: the server's island is the truth), and the command kept
   *   where the island put it until the island comes (`differs`).
   * One judgment that takes a command out marks a replay: the next is judged after it (its outcome may be another without it).
   * AN ENDED STREAM IS JUDGED AT ONCE, whatever is pending: at the word itself where the replica already knows (`ownDropped`), and
   * here BEFORE THE ADVANCE RUNS ON (`advance` calls this at its start, then the replay its marks ask for, then the run) - in a
   * cruise one advance runs thousands of ticks, and a take-out judged after it reached behind the ring (the entry at rtt0 on
   * 4a998369 / c0ff4a8c: "something arrived for tick ..396028, older than the replica's ring", asked at ..398030 at 1,000x).
   */
  private judgeDropped(): void {
    const island = this.island;
    if (!island) return;
    for (const e of [...this.own]) {
      if (e.dropped === null) continue;
      const at = e.late ?? e.stamp;
      if (this.streamEndedBy(at)) {
        this.takeOut(e, true);
        continue;
      }
      if (this.dirty !== Infinity) continue;
      if (!(this.heard >= at && island.tick >= at)) continue;
      const executed = e.ok === true;
      if (!executed) {
        this.takeOut(e, false);
        continue;
      }
      const words = `own ${this.wordOf(e.input)?.kind ?? e.input.kind} stamped ${e.stamp}${e.late !== null ? ` (applied at once at ${e.late})` : ''}: the server says "${e.dropped.reason ?? 'not applied'}", this replica's island applied it (settled: frames heard to ${this.heard})`;
      e.dropped = null;
      this.stats.ownDiffers.count++;
      if (this.stats.ownDiffers.words.length >= REFUSALS_KEPT) this.stats.ownDiffers.words.shift();
      this.stats.ownDiffers.words.push(words);
      this.needsResync ??= `an own command differs: ${words}`;
      this.droppedJudged.push({ id: e.id, end: 'differs', executed });
    }
  }

  /**
   * THE STREAM OF THE ISLAND HELD ENDED FOR HER AT OR BEFORE `tick` (`judgeDropped`): the clock's word puts the island above the
   * physics warp there - her craft is no island's from that tick (above the physics warp an attended vessel is
   * held by the directory; the wire has no "island left", and nothing of the island comes after it) - or the stream ended with
   * her craft (`streamEnds`: what the replica holds is all there will be).
   */
  private streamEndedBy(tick: number): boolean {
    if (this.closedThrough === Infinity) return true;
    return this.rateAt(tick) > this.deps.rules.time.physicsWarpMax;
  }

  /** Marked commands let go unjudged (`gone`): told to the caller like the judged ones. */
  private letGoMarked(gone: readonly OwnEntry[]): void {
    for (const e of gone) {
      if (e.dropped === null) continue;
      this.stats.ownDropped.gone++;
      this.droppedJudged.push({ id: e.id, end: 'gone', executed: e.ok === true });
    }
  }

  /**
   * The pilot's input given NOW is queued by `ownInput` itself; this is the same for a restore that stands at
   * the tick again (`applyAt`). Own inputs the server has not answered yet:
   */
  get unconfirmed(): number {
    let n = 0;
    for (const e of this.own) if (!e.confirmed) n++;
    return n;
  }

  /**
   * The tick the oldest input of the pilot's that the replica has applied and the server has not answered was queued at
   * (Infinity: none). After it the replica's state holds its guess of the input's route and tick until the answer says
   * where the server applied it (`confirm`: a re-time replays from there): no tick after it is the server's for sure.
   */
  get unansweredFrom(): number {
    let t = Infinity;
    for (const e of this.own) if (!e.confirmed && !e.pending && heldFrom(e) < t) t = heldFrom(e);
    return t;
  }

  /**
   * THE VESSEL AN OWN INPUT ACTS ON, READ FROM THE ISLAND's OWN SEAT (the island applies a pilot's
   * command, lever or reference to the member her seat is in at its stamp, whatever vessel id it states, on the server's island
   * and in this one alike; with no seat of hers, the member it names). A READ FOR THE GUARD of a toggle (`guardOf`,
   * `applyOwnNow`) - the input itself is always given to the island as it was given, and the island addresses it.
   */
  private actedOn(island: Island, input: OwnInput): Vessel | null {
    const seat = island.seatOf(this.accountId);
    return island.member(seat !== null ? seat.vesselId : input.vesselId)?.vessel ?? null;
  }

  /** The word for a button of the station these hands sit at. */
  private wordOf(input: OwnInput): SeatCommand | null {
    const profile = input.kind === 'act' ? (this.island?.seatOf(this.accountId)?.profile ?? null) : null;
    return profile === null || input.kind !== 'act' ? null : commandOf(profile, input);
  }

  /** The button drops parts of the craft. */
  private divides(input: OwnInput): boolean {
    const word = this.wordOf(input);
    return word?.kind === 'stage' || word?.kind === 'abort';
  }

  private guardOf(input: OwnInput): OwnEntry['guard'] {
    const word = this.wordOf(input);
    const v = word === null ? null : this.actedOn(this.island!, input);
    if (word === null || !v) return null;
    if (word.kind === 'stage') return { kind: 'stage', nextStage: v.crafts[v.helm.craft]?.nextStage ?? 0 };
    if (word.kind === 'legs') return { kind: 'legs', deployed: legsDeployed(v) };
    if (word.kind === 'lights') return { kind: 'lights', on: v.lightsOn };
    return null;
  }

  /** True when the island must be stepped from the tick it stands at (something is integrated, or a queued input is due). */
  get mustStep(): boolean {
    return this.island !== null && this.island.mustIntegrate();
  }

  /**
   * An input THE SERVER HAS NOT ANSWERED YET that follows an earlier input of the pilot which was applied at
   * once at this input's stamp tick: it reached the server while its island stood at the stamp (inputs arrive
   * in the order they were given), so it is applied there at once too, after the earlier one; queued ahead, the
   * island's canonical order would put it before. A GUESS UNTIL THE ANSWER: the acknowledgement names the route
   * (`confirm`), and an answered input takes the route it was told.
   */
  private arrivedAtStamp(e: OwnEntry): boolean {
    if (e.confirmed) return false;
    for (const x of this.own) if (!x.pending && x.late === e.stamp && x.order < e.order) return true;
    return false;
  }

  /**
   * HANDS HOLD THE NEWEST SAMPLE GIVEN. The server takes a sample that came late where it can at its stamp, and one that came too late for
   * that when it comes: so an older one may count from a later tick than a newer one. There the newer one is in the hands already.
   */
  private overtaken(e: OwnEntry): boolean {
    return this.own.some((x) => overtakes(x, e));
  }

  /** What the hands gave, as the island takes it at `tick`. */
  private given(e: OwnEntry, tick: number): IslandInput {
    const { vesselId: _, ...input } = e.input;
    return { ...input, tick, accountId: this.accountId, seq: e.order };
  }

  /** The server's first route: the input into the island's own queue for its stamp. */
  private queueOwn(e: OwnEntry): void {
    this.island!.applyInput(this.given(e, e.stamp));
  }

  /** The server's second route: the input applied at once at the tick the replica stands at (the tick the server applied it late at). */
  private applyOwnNow(e: OwnEntry): void {
    const island = this.island!;
    // (THE ISLAND ADDRESSES IT, request contact-docking-23: given as it was given, whatever became of the vessel id it states -
    // until the island's 0b2e11a2 this skipped an input whose stated vessel was no member, which the server's island applied to
    // the craft her seat is in: review 2's finding 2, the at-once route.)
    const v = this.actedOn(island, e.input);
    // A command that toggles or counts is applied once: not to a vessel that already has it (an island the server sent held it).
    const g = e.guard;
    if (g && v) {
      if (g.kind === 'stage' && (v.crafts[v.helm.craft]?.nextStage ?? 0) !== g.nextStage) return;
      if (g.kind === 'legs' && legsDeployed(v) !== g.deployed) return;
      if (g.kind === 'lights' && v.lightsOn !== g.on) return;
    }
    const receipt: InputReceipt = island.applyInput(this.given(e, island.tick));
    if (receipt.outcome) e.ok = receipt.outcome.ok;
    if (receipt.report) {
      this.absorb(receipt.report, false, island.tick);
      for (const op of receipt.report.ops) this.noteMade(island.tick, op);
    }
  }

  private noteMade(from: number, op: AppliedOp): void {
    const list = this.made.get(op.tick);
    if (list) list.push({ from, op });
    else this.made.set(op.tick, [{ from, op }]);
  }

  // ------------------------------------------------------------------------------------- advancing

  private mark(tick: number, cause: string): void {
    if (!this.island) return;
    if (tick > this.island.tick) return;
    this.dirty = Math.min(this.dirty, tick);
    this.causes.add(cause);
  }

  /** True when something arrived for a tick the replica has left: the next `advance` restores and replays. */
  get pendingReplay(): boolean {
    return this.dirty !== Infinity;
  }

  /**
   * Reconcile (restore and replay when something arrived for the past), then stand at `target` (never
   * backwards: a target at or before the present tick only reconciles). Returns the correction of what was
   * drawn, or null when nothing moved beyond tolerance.
   */
  advance(target: number, nowMs = NaN): Correction | null {
    const island = this.island;
    if (!island) return null;
    this.nowMs = nowMs;
    let correction: Correction | null = null;
    // (The server's word on an own command whose stamp is settled - an ended stream whatever is pending - before the replay, so
    // that what it takes out is replayed now, before the run goes on: `judgeDropped`.)
    this.judgeDropped();
    this.judgePoses();
    if (this.dirty !== Infinity) {
      this.riding = this.rows();
      const causes = [...this.causes];
      const wreck = this.wreck;
      const from = this.dirty;
      this.dirty = Infinity;
      this.causes.clear();
      this.wreck = new Set();
      // (Where the replica stood: an island that holds no member stands there and not lower, `emptyAt`.)
      const stoodAt = this.tick;
      const before = this.posesNow();
      if (this.restore(from)) {
        this.stats.rollbacks++;
        for (const cause of causes) this.stats.rollbackCauses[cause] = (this.stats.rollbackCauses[cause] ?? 0) + 1;
        this.stats.deepest = Math.max(this.stats.deepest, stoodAt - this.island!.tick);
        this.stats.replayTicks += stoodAt - this.island!.tick;
        this.run(stoodAt, false);
        // (A replay that ended the island's last member stood at its end: the replica stands where it stood - review 2's finding 11.)
        this.standEmpty(stoodAt);
        correction = this.correctionAgainst(before, from, causes, wreck);
      }
    }
    // (The replay stands where the replica stood: what a replaced island held and this one does not is let go.)
    this.reap();
    this.checkSlow();
    this.judgeBody(false);
    const goal = Math.max(target, this.floorTick, isEmpty(this.island!) ? this.tick : -Infinity);
    // THE FRAME STOOD OFF THE CUT (the header, rule 1): the replica goes on from the last landing the ring holds, not from
    // there. Not a replay: nothing arrived, nothing was wrong with the picture (the frame's state is the cut's own advance
    // to that tick); the ticks it goes through again are not new (`frontier`).
    if (this.offCut !== null && this.offCut !== this.island!.tick) this.offCut = null;
    if (this.offCut !== null && this.island!.tick < goal) {
      let at = -Infinity;
      for (const t of this.ring.keys()) if (t < this.offCut && t > at) at = t;
      if (at === -Infinity) throw new Error(`the replica stands off the canonical cut at tick ${this.offCut} and its ring holds no landing before it`);
      if (this.restore(at)) this.stats.schedule.landings.left++;
    }
    if (this.island!.tick < goal) this.run(goal, true);
    if (isEmpty(this.island!)) this.standEmpty(goal);
    this.frontier = Math.max(this.frontier, this.tick);
    // (The server's word on an own command, at its settled stamp: a command taken out is replayed without at the next advance.)
    this.judgeDropped();
    this.trim();
    return correction;
  }

  /** Restore the newest ring entry at or before `tick`; false (and a resync is asked for) when the ring does not reach it. */
  private restore(tick: number): boolean {
    let at = -Infinity;
    for (const t of this.ring.keys()) if (t <= tick && t > at) at = t;
    if (at === -Infinity) {
      this.needsResync = `something arrived for tick ${tick}, older than the replica's ring`;
      this.stats.resyncs++;
      return false;
    }
    const held = this.island!;
    this.island = this.hold(this.copier.restore(this.ring.get(at), held));
    // (Another island object in its place: the one that was held is let go as scratch, `retire`.)
    if (this.island !== held) this.retire(held);
    // (The state of `at` is its own: where an empty island stands is said again by the replay that follows, `standEmpty`.)
    this.emptyAt = -Infinity;
    // (A stand before a foreseen outcome was made on the state that is replayed now: it is looked at again.)
    if (this.standing !== null) {
      this.standing = null;
      this.stats.foresight.replayed++;
    }
    if (this.passed >= at) this.passed = -Infinity;
    // What was made and held from there on is made again.
    for (const t of [...this.ring.keys()]) if (t > at) this.drop(t);
    for (const t of [...this.poses.keys()]) if (t >= at) this.poses.delete(t);
    // (The replay steps again where it steps, and holds again what it holds: `applyAt`.)
    for (const t of [...this.ownSteps]) if (t >= at) this.ownSteps.delete(t);
    for (const t of [...this.ownLandings.keys()]) if (t > at) this.ownLandings.delete(t);
    this.offCut = null;
    for (const t of [...this.heldAt]) if (t >= at) this.heldAt.delete(t);
    // (A carried input given to the island's queue at `at` or later is not in the state restored: given again, `applyAt`.)
    for (const q of this.queuedCarried.values()) if (q.at !== null && q.at >= at) q.at = null;
    // (What the island answered an own command applied at `at` or later is answered again by the replay - or not, if it refuses it now.)
    for (const e of this.own) if ((e.late ?? e.stamp) >= at) e.ok = null;
    // (An own input the run gave the queue ahead at `at` or later is not in the state restored - the ring's state of a tick is taken
    // before the run goes on from it: given again, `queueAhead`.)
    for (const e of this.own) if (e.inQueue !== null && e.inQueue >= at) e.inQueue = null;
    // (What an advance from `at` or later made is made again by the replay; what the advance that ended at `at` made stays.)
    for (const [t, list] of [...this.made]) {
      const kept = list.filter((x) => x.from < at);
      if (kept.length === 0) this.made.delete(t);
      else if (kept.length !== list.length) this.made.set(t, kept);
    }
    // (Before what the log has for the tick: what befell the body there comes on top.)
    this.options.ownBody?.back(at, false);
    this.applyAt(at);
    return true;
  }

  /**
   * Everything of the log that is true at `tick`, in the order of the rule, with the island standing at it.
   * (The ring's bytes of a tick are taken BEFORE this: they hold the pilot's inputs queued at earlier ticks
   * and still waiting, never those queued at the tick itself, which are queued again here after a restore.)
   */
  private applyAt(tick: number): void {
    const island = this.island!;
    /** The server's checksum of the LAST operation of this stamp on each vessel (island-core 1.4: compared after the last one). */
    let last: Map<string, { op: string; checksum: IslandOpChecksum }> | null = null;
    // The frames of this tick, each read against the member list it was made with: the poses are compared, and the
    // slots of the control states are turned into vessels, BEFORE the operations that arrived after the frame.
    let through = -Infinity;
    let helms: Map<object, string> | null = null;
    const framesBefore = (seq: number): void => {
      this.fixPoses(tick, through, seq);
      for (const s of this.states) {
        if (s.tick !== tick || s.after < through || s.after >= seq) continue;
        const member = island.members[s.slot];
        if (member) (helms ??= new Map()).set(s, member.vessel.id);
      }
      through = seq;
    };
    // THE OPERATIONS OF ONE TICK ARE ONE EVENT (the header): while the stream has not come past this tick none of them is
    // applied - the replica stands here as if none had arrived - and the tick is replayed when it does (`close`). (No
    // frame of such a tick has been heard: no pose or control state of it waits on their slots.) A carried input its server
    // QUEUED is none of them: its island's queue holds it (below).
    const open = tick > this.closedThrough && this.ops.some((m) => m.tick === tick && !this.queuedCarried.has(m));
    if (open) {
      this.heldAt.add(tick);
      this.stats.ticksHeld++;
    } else this.heldAt.delete(tick);
    for (const m of this.ops) {
      if (open) break;
      if (m.tick !== tick) continue;
      if (m.body.op === 'input') {
        // (One its server QUEUED is the island's queue's to apply, at the head of the advance from here: below.)
        if (this.queuedCarried.has(m)) continue;
        // AN ISLAND INPUT, CARRIED: in its place among the operations (`carried`); a vessel it took out has no checksum to compare.
        if (m.seq > through) framesBefore(m.seq);
        this.applyCarried(m, tick);
        if (last) for (const id of [...last.keys()]) if (island.member(id) === null) last.delete(id);
        continue;
      }
      const body = this.bodyOf(m);
      if (body === null) continue;
      if (body.op !== 'outcome' && m.seq > through) framesBefore(m.seq);
      try {
        // A MERGE LEAVES A VESSEL OF ANOTHER ID (review 1, finding 4). The operation names the base by the id it had
        // BEFORE (`AppliedOp.vesselId`), and its checksum is of the vessel it LEAVES, which a hard dock gives a new
        // id; looked up by the old one the replica "held no such vessel", and every hard dock asked for the island
        // (1 to 3 times a dock, a false alarm: the replica was the server's island by hash). The checksum is held
        // against the vessel the operation left here: the one member that was not there before it. What the merge
        // took (the two that docked) has no checksum of this stamp left to compare.
        const had = body.op === 'merge' ? island.members.map((x) => x.vessel.id) : null;
        island.applyReported({ tick: m.tick, vesselId: m.vesselId, body, checksum: m.checksum }, this.departures);
        let named = m.vesselId;
        if (had !== null) {
          const born = island.members.filter((x) => !had.includes(x.vessel.id));
          if (born.length === 1) named = born[0]!.vessel.id;
          if (last) for (const id of had) if (id !== named && island.member(id) === null) last.delete(id);
        }
        if (m.checksum !== null) (last ??= new Map()).set(named, { op: body.op, checksum: m.checksum });
        else last?.delete(named);
      } catch (e) {
        // An operation that does not fit the replica's state. While the server has not answered an input of the
        // pilot's given by then, that input explains it (the replica has staged, the server's craft is still
        // whole and loses a part the replica's no longer has): the operation stays in the log and is applied by
        // the replay the answer brings. Otherwise the island is asked for again.
        if (this.own.some((x) => !x.confirmed && x.queuedAt <= tick)) this.stats.opsDeferred++;
        else this.needsResync = e instanceof IslandOpError ? `${e.message}` : `an operation failed: ${String(e)}`;
      }
    }
    if (last) this.compareChecksums(tick, last);
    framesBefore(Infinity);
    // THE CARRIED INPUTS ITS SERVER QUEUED (protocol 11's `ahead`): into the island's queue from where the server's island stood
    // when it took them (`from`) while it stands before their stamp (the island applies them at the head of the advance from
    // there, in the canonical order with every input due there, as the server's did); at their stamp, where the island does
    // not hold one (it came there without standing between the two, or the state restored here was taken before it was given
    // to the queue), applied now, after the operations of the stamp, in the canonical order.
    if (this.queuedCarried.size > 0) {
      const due: IslandOpMessage[] = [];
      for (const [m, q] of this.queuedCarried) {
        if (q.at !== null) continue;
        if (m.tick > tick) {
          if (tick >= q.from) this.queueCarried(m, tick);
        } else if (m.tick === tick && !open) due.push(m);
      }
      due.sort((a, b) => islandInputOrder(this.inputOf.get(a)!, this.inputOf.get(b)!));
      for (const m of due) {
        this.applyCarried(m, tick);
        this.queuedCarried.get(m)!.at = tick;
      }
    }
    // The clock's rate the session heard from this tick (`clockRate`, a prediction): not where the log holds the server's own
    // `rate` input, carried (applied above, in its place among the operations), nor where the island sent holds it in its queue
    // (`enteredRates`: the queue applies it at the head of the advance from here, as the server's did).
    if (!this.ops.some((m) => m.tick === tick && this.inputOf.get(m)?.kind === 'rate') && !this.enteredRates.has(tick)) for (const r of this.clockRates) if (r.tick === tick && r.tick > this.enteredTick && island.rate !== r.rate) island.applyInput({ kind: 'rate', rate: r.rate, tick, accountId: '', seq: 0 });
    // The pilot's own, by the route the server took and in the order it took them (the order they were given in):
    // applied at once where it was late, queued for its stamp otherwise.
    for (const e of this.own) {
      if (e.pending) continue;
      if (e.late !== null) {
        if (e.late === tick && !this.overtaken(e)) this.applyOwnNow(e);
      } else if (this.arrivedAtStamp(e)) {
        if (e.stamp === tick) this.applyOwnNow(e);
      } else if (e.queuedAt === tick && e.inQueue === null) this.queueOwn(e);
    }
    if (helms) {
      const queued = island.queued();
      for (const s of this.states) {
        if (s.tick !== tick) continue;
        const id = (helms as Map<object, string>).get(s);
        const m = id !== undefined ? island.member(id) : null;
        if (!m) continue;
        const seat = island.seatOf(this.accountId);
        const own = seat !== null && seat.vesselId === m.vessel.id ? seat.station : null;
        // (A button of one's own that the state cannot hold yet: a switch it turns over would be turned back, and over again.)
        const pressed = own !== null && this.own.some((e) => e.input.kind === 'act' && (!e.confirmed || (e.late ?? e.stamp) >= tick));
        // (Nor one that waits in the island's queue for this tick: the state is of after it, and the step from here turns the switch.)
        const waits = queued.some((i) => i.kind === 'act' && i.tick <= tick && island.seatOf(i.accountId)?.vesselId === m.vessel.id);
        adoptStations(m.vessel, s.stations, { profiles: controlProfiles(this.deps.defs), ut: island.ut, frameOf: this.options.frameOf ?? ((): null => null), own, switches: !pressed && !waits });
      }
    }
    for (const t of this.told) {
      if (t.tick !== tick) continue;
      if (island.member(t.event.vesselId)?.pilot === this.accountId) continue;
      const input = inputOfCommandEvent(island, t.event);
      if (input) {
        const receipt = island.applyInput({ ...input, tick });
        if (receipt.report) this.absorb(receipt.report, false, tick);
      }
    }
    this.poses.set(tick, this.posesNow());
  }

  /**
   * ARCHITECTURE 13.4: "asks for `replace` if the checksum differs". After the operations of a stamp the
   * vessel each named last must be the one the server's checksum states: the same parts and the same craft, at
   * every stamp; the same mass (1e-9 relative, the contract's tolerance) where the replica is the server's to
   * the bit by rule, which is at a control tick (between two of them a piece of a break-up is a step younger
   * than the server's until its `outcome`: island-core 1.4) and on a vessel no other pilot steers (a lever of
   * another helm that this replica has not heard of yet burns propellant here that it does not burn there).
   * Not after a `capture`: its two vessels touch, and a member in contact is held to the tolerances, not to the bit
   * - its thrusters burn a hair more or less than the server's until its next state.
   * While an input of the pilot's own is unanswered, that input explains a difference: the replay its answer
   * brings compares again.
   */
  private compareChecksums(tick: number, last: Map<string, { op: string; checksum: IslandOpChecksum }>): void {
    const island = this.island!;
    const waiting = this.own.some((x) => !x.confirmed && x.queuedAt <= tick);
    for (const [vesselId, theirs] of last) {
      const member = island.member(vesselId);
      const mine = island.checksumOf(vesselId);
      const mass = tick % CONTROL_TICK_STEPS === 0 && theirs.op !== 'capture' && member !== null && (member.pilot === null || member.pilot === this.accountId);
      const agree = mine !== null && (mass ? checksumsAgree(mine, theirs.checksum) : mine.partCount === theirs.checksum.partCount && mine.craftHash === theirs.checksum.craftHash);
      if (agree) continue;
      if (waiting) {
        this.stats.opsDeferred++;
        continue;
      }
      this.stats.checksumMismatches++;
      const text = (c: IslandOpChecksum | null): string => (c ? `${c.partCount} parts, crafts ${c.craftHash.toString(16)}, ${c.massKg} kg` : 'no such vessel');
      this.needsResync = `checksum: after "${theirs.op}" on "${vesselId}" at tick ${tick} the replica holds ${text(mine)}, the server ${text(theirs.checksum)}`;
    }
  }

  /** The next tick after `now` at which the log holds something (a rails advance must land there). */
  private nextLogTick(now: number, limit: number): number {
    let next = limit;
    for (const m of this.ops) if (m.tick > now && m.tick < next) next = m.tick;
    for (const e of this.own) {
      if (e.pending) continue;
      // (Under the canonical cut the tick an input was given at is no landing: it is given the queue before the advance that passes it, `queueAhead`.)
      const at = e.late ?? (this.cut ? Infinity : e.queuedAt);
      if (at > now && at < next) next = at;
      // (Nor is the stamp of what somebody on foot does with their hands: the island takes it at the landing after it, `handsBefore`.)
      const walks = this.cut && e.input.kind === 'controls' && e.input.station === 0 && !this.arrivedAtStamp(e);
      if (e.late === null && !walks && e.stamp > now && e.stamp < next) next = e.stamp;
    }
    // (Where the clock's rate changes: the island is given it there, `applyAt`.)
    for (const r of this.rates) if (r.tick > now && r.tick < next) next = r.tick;
    for (const s of this.states) if (s.tick > now && s.tick < next) next = s.tick;
    for (const t of this.told) if (t.tick > now && t.tick < next) next = t.tick;
    for (const t of this.samples.keys()) if (t > now && t < next) next = t;
    // (Following the server's schedule: where a run of its steps begins.)
    if (this.follows) for (const r of this.runs) if (r.first > now && r.first < next) next = r.first;
    return next;
  }

  /**
   * ONE ADVANCE OF THE REPLICA'S ISLAND FROM `now`, landing no later than the next tick its log names; null when none
   * was made (the island waits for its ground). `stepped`: it was a step (else a rails advance).
   *
   * WHERE THE SERVER'S SCHEDULE IS KNOWN (`followSchedule` on, `now` before `scheduleTo`): BY IT, with the island's own
   * rule (src/sim/island/schedule.ts `followSchedule`): a step where a run names `now`, else a rails advance - to the
   * next tick of the log (a run's start is one), the end of what is known, or the island's next event, whichever is
   * first, so that the rule makes the one advance. Where the replica cannot advance on rails where its server did
   * (`ScheduleError`: its own `mustIntegrate()`; an input of the pilot's that the server applied elsewhere and has not
   * said so yet, or a replica that is not its server's) it steps by its own rule (`schedule.cannotRail`).
   * AHEAD OF WHAT IT HAS BEEN TOLD, and with the option off: ITS OWN RULE, a step while its island must integrate, else
   * a rails advance (and a step where that does not move). What it did there is put to the server's schedule when that
   * arrives (`checkSchedule`).
   */
  private advanceOnce(now: number, target: number): { reports: AdvanceReport[]; stepped: boolean; to: number; natural: number } | null {
    const island = this.island!;
    const following = this.follows;
    const cut = this.cut;
    if (following && now < this.scheduleTo) {
      const step = steppedAt(this.runs, now);
      let to = now + 1;
      // (Where the advance would land were the frame not drawn short of it: past `to` it lands off the cut, `run`.)
      let natural = to;
      if (!step) {
        natural = Math.min(this.nextLogTick(now, Infinity), this.scheduleTo);
        // (THE CANONICAL CUT: one landing an advance - the island's next, `nextCut`; a change of its rate, a jump's stamp: the log's.)
        if (cut) natural = Math.min(natural, this.nextCut());
        const event = island.nextEvent();
        if (event !== null && event.tick > now && event.tick < natural) natural = event.tick;
        to = Math.min(natural, target);
      }
      try {
        const reports = followSchedule(island, { ops: [], runs: this.runs.filter((r) => r.first + r.count > now), rates: this.rates.filter((r) => r.tick > now), jumps: this.jumps.filter((j) => j.tick > now) }, to, { cut: cut ? 'canonical' : 'stamps' });
        if (island.tick === now) return null;
        this.stats.schedule.followed++;
        return { reports, stepped: step, to, natural };
      } catch (e) {
        if (!(e instanceof ScheduleError)) throw e;
        this.stats.schedule.cannotRail++;
        if (island.tick !== now) {
          // (The rule landed at an event of the replica's own and could not go on: what it advanced through is not in hand.)
          this.needsResync = `${e.message} (after a rails advance from tick ${now})`;
          return null;
        }
      }
    } else if (following) this.stats.schedule.ahead++;
    let report: AdvanceReport;
    let stepped = true;
    let to = now + 1;
    let natural = to;
    if (!island.mustIntegrate()) {
      // (Under the canonical cut the island itself stops at its next landing, `nextCut`; the log's ticks and a change of the rate land it too.)
      natural = cut ? Math.min(this.nextLogTick(now, Infinity), this.nextCut()) : this.nextLogTick(now, Infinity);
      to = Math.min(natural, target);
      report = island.advanceTo(to);
      stepped = false;
      if (island.tick === now && !report.held) {
        report = island.step();
        stepped = true;
        to = natural = now + 1;
      }
    } else report = island.step();
    if (report.held || island.tick === now) return null;
    return { reports: [report], stepped, to, natural };
  }

  /**
   * THE PILOT'S INPUT IS NO LANDING (the header, rule 2): an input given while the island stood at a tick the cut does not
   * name (a frame between two landings: the replica goes back to the ring's last landing and on from there) is given to the
   * island's queue BEFORE THE RAILS ADVANCE FROM `now`, the landing before it (and not at the tick it was given at, which
   * would cut the advance there): the advance never passes its stamp (`nextLogTick`), so the island lands there at the latest
   * HOLDING IT QUEUED, and applies it at the head of its advance from the stamp - as the server's island, which holds it queued
   * from its take, does. (Until builder 20 it was given AFTER the advance that passed that tick, where it landed: when that was
   * its stamp, the island - standing at the input's own tick - applied it AT ONCE, and the replica's state of the stamp held
   * the pilot's switch where the server's did not: finding F8, every such press, first `i2@112588898412` in
   * tests/unit/client/commandAddress.test.ts's undock flights.) Given once (`inQueue`; a restore to it or before it lets it be
   * given again), and an input given at a landing is queued there (`ownInput`, `applyAt`).
   */
  private queueAhead(now: number): void {
    for (const e of this.own) {
      if (e.pending || e.late !== null || e.inQueue !== null || e.queuedAt <= now || e.stamp <= now || this.arrivedAtStamp(e)) continue;
      this.queueOwn(e);
      e.inQueue = now;
    }
  }

  /** Step (or coast) to `target`, applying the log at every tick stood at. `live`: ticks beyond the frontier are new. */
  private run(target: number, live: boolean): void {
    const island = this.island!;
    let landings = 0;
    while (island.tick < target) {
      const now = island.tick;
      // AN ISLAND THAT HOLDS NO MEMBER IS NOT STEPPED: nothing in it moves, and there is no ground to ask for. Its last member's
      // departure let the island's body go; advanced on, its ground gate asked for it again (an authority that serves the home body
      // lazily: the gate asks for it whoever is aboard). It is empty only when the pilot's craft is gone, and until an island is sent
      // again (`enter`) only its clock runs (`emptyAt`).
      if (isEmpty(island)) return;
      if (island.terrainHeld()) return;
      // NO ADVANCE SPINS (`LANDINGS_PER_RUN`): where the cut would land the island more often than that in one call, it
      // stands where it is and goes on at the next (counted, `landings.guarded`). With the island's rate (its carried `rate`
      // input, foretold by the clock's word, `clockRate`) a call makes a landing or two a frame at any warp; untold, it would land 4 ticks apart.
      if (this.cut && landings >= LANDINGS_PER_RUN) {
        this.stats.schedule.landings.guarded++;
        return;
      }
      // (A step that is new: not into a foreseen outcome of the pilot's own craft before the server has spoken.)
      if (live && now >= this.frontier && this.standsBefore(now)) return;
      // (Own inputs given off the cut after `now`: into the queue before the rails advance that passes them, `queueAhead`.)
      if (this.cut && !island.mustIntegrate()) this.queueAhead(now);
      const made = this.advanceOnce(now, target);
      if (made === null) return;
      const stepped = made.stepped;
      this.stats.steps++;
      // THE FRAME STANDS OFF THE CUT (the header, rule 1): a rails advance that ended at the frame's tick, short of the landing
      // it would have made. Nothing is carried from here (`advance` goes back to the ring's last landing first): no state of
      // it in the ring, no landing in the replica's schedule. (It is drawn; its own operations and events are as any.)
      const off = this.cut && !stepped && island.tick === made.to && made.to < made.natural;
      // (Following the schedule: the replica's own schedule as it was flown, a step from `now` or none from `now` to where it landed.)
      if (this.follows) {
        if (stepped) this.ownSteps.add(now);
        else if (this.ownSteps.size > 0) for (const t of this.ownSteps) if (t >= now && t < island.tick) this.ownSteps.delete(t);
        if (this.cut) {
          for (const t of this.ownLandings.keys()) if (t > now && t <= island.tick) this.ownLandings.delete(t);
          if (!stepped && !off) this.ownLandings.set(island.tick, island.tick < made.to ? 'event' : 'log');
        }
      }
      const fresh = live && island.tick > this.frontier;
      for (const report of made.reports) {
        this.absorb(report, fresh, island.tick);
        for (const op of report.ops) this.noteMade(now, op);
      }
      if (off) {
        this.offCut = island.tick;
        this.stats.schedule.landings.offCut++;
      } else if (!stepped && this.cut) {
        this.stats.schedule.landings.rails++;
        landings++;
      }
      // (Of a step, a state in `ringStride`. On rails: under the canonical cut a state of a landing on the grid of the
      // island's rate, or where the ring holds none within a stride of it - a replay from an earlier landing lands on the same
      // ticks; without the cut, a state of every advance, which may span any number of ticks. None of a frame off the cut.)
      if (stepped ? island.tick % this.stride === this.phase : !off && (!this.cut || this.railsKept(island.tick))) {
        this.ring.set(island.tick, this.copier.copy(island));
        this.ringAt.set(island.tick, this.nowMs);
        this.stats.copies++;
        if (!stepped) this.stats.schedule.landings.ringRails++;
      }
      this.applyAt(island.tick);
      if (island.tick % CONTROL_TICK_STEPS === 0) this.options.ownBody?.step(island.tick);
    }
  }

  /** THE RING'S RAILS STATES UNDER THE CANONICAL CUT (the header): a landing on the grid of the island's rate, or one the ring holds no state within a stride before. */
  private railsKept(tick: number): boolean {
    const stride = cutStride(this.island!.rate);
    if (tick % stride === 0) return true;
    for (const t of this.ring.keys()) if (t < tick && t >= tick - stride) return false;
    return true;
  }

  private absorb(report: AdvanceReport, live: boolean, tick: number): void {
    for (const d of report.departures) this.departures.push(d);
    if (report.frameChange) this.frameChanges.push(report.frameChange);
    for (const id of report.replan) this.replans.add(id);
    // The island's answers to the pilot's own commands it executed in this advance.
    for (const c of report.commands) {
      if (c.accountId !== this.accountId) continue;
      const e = this.own.find((x) => x.order === c.seq);
      if (e) e.ok = c.ok;
    }
    if (live) for (const event of report.events) this.liveEvents.push({ tick, event, bodyId: this.island!.bodyId });
  }

  private trim(): void {
    const island = this.island!;
    const dense = island.tick - this.options.ringTicks;
    const span = Math.max(this.options.ringTicks, this.options.tailTicks);
    const oldest = island.tick - span;
    // THE RING'S SPAN IS A SPAN OF TIME. At 1x it is the same thing in ticks; on a clock that runs fast the ticks
    // of the last seconds are far apart, and what arrives a round trip late (the answer to the lever that was
    // given before the warp began) is stamped thousands of ticks back: a state made within the span of real time
    // stays whatever its tick. (Found by the powered descent over the wire: an answer 899 ticks old, one way of
    // the wire at the rate of its coast, was "older than the ring" and the island was asked for again.)
    const spanMs = (span * 1000) / TICKS_PER_SECOND;
    const young = (t: number): boolean => this.holdRing || this.nowMs - (this.ringAt.get(t) ?? -Infinity) <= spanMs;
    // (The newest entry at or before the horizon stays: a rails advance leaves the ring sparse, and that entry is the way back to every tick after it.)
    let keep = -Infinity;
    for (const t of this.ring.keys()) if (t <= oldest && t > keep) keep = t;
    // THE TAIL: behind the dense second one state in `TAIL_STRIDE` ticks is kept (the ring is in tick order: a
    // restore deletes everything after the tick it restores, and a replay sets it again in order).
    let last = -Infinity;
    let first = Infinity;
    for (const t of this.ring.keys()) {
      if (t < keep ? !young(t) : t < dense && t - last < TAIL_STRIDE && t !== keep) {
        this.drop(t);
        continue;
      }
      if (t < dense) last = t;
      if (t < first) first = t;
    }
    for (const t of this.poses.keys()) if (t < dense) this.poses.delete(t);
    const horizon = Math.min(keep === -Infinity ? oldest : keep, first);
    for (const t of this.made.keys()) if (t < Math.min(oldest, horizon)) this.made.delete(t);
    if (this.ops.length > 0 && this.ops[0]!.tick < horizon) this.ops = this.ops.filter((m) => m.tick >= horizon);
    for (const m of this.queuedCarried.keys()) if (m.tick < horizon) this.queuedCarried.delete(m);
    if (this.runs.length > 0 && this.runs[0]!.first + this.runs[0]!.count <= horizon) this.runs = this.runs.filter((r) => r.first + r.count > horizon);
    for (const t of this.ownSteps) if (t < horizon) this.ownSteps.delete(t);
    for (const t of this.ownLandings.keys()) if (t < horizon) this.ownLandings.delete(t);
    if (horizon > this.ownStepsFrom) this.ownStepsFrom = horizon;
    // (Of the clock's rates, the one in force at the horizon and every later one.)
    if (this.rates.length > 1 && this.rates[1]!.tick <= horizon) this.rates = this.rates.filter((r, i) => r.tick > horizon || this.rates[i + 1] === undefined || this.rates[i + 1]!.tick > horizon);
    if (this.clockRates.length > 0 && this.clockRates[0]!.tick < horizon) this.clockRates = this.clockRates.filter((r) => r.tick >= horizon);
    for (const t of this.pendingWords) if (t < horizon) this.pendingWords.delete(t);
    for (const t of this.enteredRates.keys()) if (t < horizon) this.enteredRates.delete(t);
    // (Of the jumps, the last applied at or before the horizon - it may be in force there - and every later one.)
    if (this.jumps.length > 1 && this.jumps[1]!.tick <= horizon) this.jumps = this.jumps.filter((j, i) => j.tick > horizon || this.jumps[i + 1] === undefined || this.jumps[i + 1]!.tick > horizon);
    // (`heldAt` is not let go with the ring: a tick that held operations is marked when the stream comes past it, and one
    // the ring no longer reaches then asks for the island, as an operation older than the ring always has. It is bounded
    // by the stream: every frame and every operation comes past what it holds.)
    if (this.states.length > 0 && this.states[0]!.tick < horizon) this.states = this.states.filter((s) => s.tick >= horizon);
    if (this.told.length > 0 && this.told[0]!.tick < horizon) this.told = this.told.filter((t) => t.tick >= horizon);
    for (const t of this.samples.keys()) if (t < horizon) this.samples.delete(t);
    // (An input the server never answers, dropped by a rate limit or with a session that ended, steers nothing after the gateway's buffer span.)
    const forgotten = horizon - Math.ceil((WIRE_CONSTANTS.inputBufferMs * TICKS_PER_SECOND) / 1000);
    if (this.own.length > 0) {
      const due = (e: OwnEntry): boolean => (e.late ?? e.stamp) >= (e.confirmed ? horizon : forgotten);
      // (A sample that keeps an older one out of the hands stays as long as that one.)
      const kept = (e: OwnEntry): boolean => due(e) || this.own.some((x) => overtakes(e, x) && due(x));
      this.letGoMarked(this.own.filter((e) => !kept(e)));
      this.own = this.own.filter(kept);
    }
    // (The last control state of a vessel that is no member any more is let go: it was kept until the next island was
    // sent, for every vessel id a frame ever named. A replay that brings the vessel back logs its state again, which
    // changes nothing: a control state is a state, not an increment.)
    if (this.reported.size > 0 && island.members.length !== this.reportedFor) {
      this.reportedFor = island.members.length;
      for (const id of [...this.reported.keys()]) if (island.member(id) === null) this.reported.delete(id);
    }
  }

  // ---------------------------------------------------------------------------------------- reading

  private posesNow(): PoseTable {
    const members = this.island!.members;
    const ids: string[] = new Array<string>(members.length);
    const data = new Float64Array(members.length * 13);
    for (let i = 0; i < members.length; i++) {
      const v = members[i]!.vessel;
      ids[i] = v.id;
      const o = i * 13;
      data[o] = v.r.x;
      data[o + 1] = v.r.y;
      data[o + 2] = v.r.z;
      data[o + 3] = v.v.x;
      data[o + 4] = v.v.y;
      data[o + 5] = v.v.z;
      data[o + 6] = v.q.x;
      data[o + 7] = v.q.y;
      data[o + 8] = v.q.z;
      data[o + 9] = v.q.w;
      data[o + 10] = v.w.x;
      data[o + 11] = v.w.y;
      data[o + 12] = v.w.z;
    }
    return { ids, data };
  }

  private correctionAgainst(before: PoseTable, fromTick: number, causes: string[], wreck: ReadonlySet<string> = new Set()): Correction | null {
    const island = this.island!;
    const offsets = new Map<string, Offset>();
    let size = 0;
    let worst: string | null = null;
    let beyond = false;
    for (let i = 0; i < before.ids.length; i++) {
      const m = island.member(before.ids[i]!);
      if (!m) continue;
      const v = m.vessel;
      // (Who rides on something is drawn on it: what moves the two together moves nobody against the other.)
      const row = this.riding.get(v.id);
      const k = row?.borne === true ? before.ids.indexOf(row.frame!) : -1;
      const under = k < 0 ? null : island.member(before.ids[k]!);
      const was = under ? on(rowOf(before, k), rowOf(before, i)) : rowOf(before, i);
      const is = under ? on(under.vessel, v) : v;
      const move = v3.sub(was.r, is.r);
      const dr = v3.len(move);
      const da = quatAngle(was.q, is.q);
      if (differs(was, is, TOLERANCE)) beyond = true;
      if (dr > 0 || da > 0) offsets.set(v.id, { move, turn: turnBetween(is.q, was.q), pace: v3.sub(was.v, is.v), ...(under ? { on: under.vessel.id } : {}) });
      if (dr > size) {
        size = dr;
        worst = v.id;
      }
    }
    if (!beyond) return null;
    this.stats.corrections++;
    if (size > this.stats.correctionMax) this.stats.correctionMax = size;
    this.stats.correctionSizes.push(size);
    if (this.stats.correctionSizes.length > CORRECTION_SIZES_KEPT) this.stats.correctionSizes.splice(0, this.stats.correctionSizes.length - CORRECTION_SIZES_KEPT);
    const allowed = (worst !== null && this.riding.get(worst)?.stands === true ? onASupport(this.deps.rules.support) : TOLERANCE).position;
    return { tick: island.tick, fromTick, size, vesselId: worst, allowed, offsets, causes, wreck };
  }

  /** The replica's hash of the island as it stood at `tick` BEFORE anything stamped with it (control ticks compare with the server's); null when the ring holds no entry. */
  bytesAt(tick: number): Uint8Array | null {
    const copy = this.ring.get(tick);
    // (A copy that holds no bytes makes an island to encode: scratch, ./slots.ts.)
    return copy === undefined ? null : this.slots.scratch(() => this.copier.bytes(copy));
  }

  /**
   * True when the ring's bytes of `tick` hold an input of the pilot's in the island's queue (queued before the
   * tick for a stamp at or after it): the server's island holds its copy over another span (from its arrival),
   * so the two are not comparable byte for byte there.
   */
  ownQueuedAt(tick: number): boolean {
    for (const e of this.own) if (!e.pending && e.late === null && heldFrom(e) < tick && e.stamp >= tick) return true;
    return false;
  }

  /** True when the ring's state of `tick` is the island the server sent (`enter`): its bytes as they were encoded, after whatever reached the server's island while it stood at that tick. */
  enteredAt(tick: number): boolean {
    return tick === this.enteredTick;
  }

  /** True when the island the replica holds was sent after `tick` (a whole state of every member since then). */
  enteredSince(tick: number): boolean {
    return this.enteredTick > tick;
  }

  /**
   * THE NEWEST SEAT THE ISLAND WAS GIVEN FOR `accountId` (its `seat` input, aboard): in the island's queue (an island sent, or a
   * carried input queued, before its stamp: the island applies it at the head of the advance from its stamp), or carried in the
   * log (protocol 10: applied in the call at its stamp). Its stamp and the vessel it names; null: the replica holds none. What
   * the island made of it is the island's own: a seat of the account after the stamp (applied), none (refused - the vessel it
   * names was no member at its stamp: `NetSession.seatState`).
   */
  seatInput(accountId: string): { tick: number; vesselId: string; craftId: string | null } | null {
    const island = this.island;
    if (!island) return null;
    let best: { tick: number; vesselId: string; craftId: string | null } | null = null;
    const take = (i: IslandInput | undefined): void => {
      if (i === undefined || i.kind !== 'station' || i.account !== accountId) return;
      if (best === null || i.tick >= best.tick) best = { tick: i.tick, vesselId: i.vesselId, craftId: i.craftId };
    };
    // (THE ISLAND'S QUEUE IS ITS STATE - the codec carries it, an island sent before a seat's stamp holds the seat there: read by
    // `Island.queued()`, contact-docking's 0b2e11a2, request contact-docking-22 item 1.)
    for (const i of island.queued()) take(i);
    for (const m of this.ops) if (m.body.op === 'input') take(this.inputOf.get(m));
    return best;
  }

  /** The newest tick of which a frame of the server has arrived (every operation of the ticks up to it stood before it in the stream); -Infinity: none since the island was sent. */
  get heardTick(): number {
    return this.heard;
  }

  /** True when the log holds an operation of the server stamped with `tick` (the ring's state of that tick is of before it: `bytesAt`). */
  opAt(tick: number): boolean {
    for (const m of this.ops) if (m.tick === tick) return true;
    return false;
  }

  /**
   * WHAT THE REPLICA APPLIES AT `tick` ITSELF, in the order it applies it (`applyAt`): the server's operations stamped with it
   * and the carried inputs its server took in the call there, as the log holds them, then the pilot's own inputs applied at
   * once there (the server's second route). Each as an island takes it: an operation (`applyReported`) or an input
   * (`applyInput`); none this client cannot read; no carried input the server queued (the island's queue holds it). The ring's
   * state of the tick is of before all of it (`bytesAt`): what a comparison applies to it to hold it against the server's island
   * of the same tick (tests/net/client/harness/compare.ts, ruling 4 of request netcode-client-17). A read.
   */
  appliedAt(tick: number): ({ op: AppliedOp } | { input: IslandInput })[] {
    const out: ({ op: AppliedOp } | { input: IslandInput })[] = [];
    for (const m of this.ops) {
      if (m.tick !== tick || m.body.op === 'stepped') continue;
      if (m.body.op === 'input') {
        const input = this.inputOf.get(m);
        if (input && !this.queuedCarried.has(m)) out.push({ input });
        continue;
      }
      const body = this.bodyOf(m);
      if (body !== null) out.push({ op: { tick: m.tick, vesselId: m.vesselId, body, checksum: m.checksum } });
    }
    for (const e of this.own) {
      if (e.pending) continue;
      if ((e.late === tick && !this.overtaken(e)) || (e.late === null && e.stamp === tick && this.arrivedAtStamp(e))) out.push({ input: this.given(e, tick) });
    }
    return out;
  }

  /** The tick of the island the server sent last (`enter`); -Infinity before the first. */
  get entryTick(): number {
    return this.enteredTick;
  }

  /** The ticks the ring holds, ascending. */
  ringTicks(): number[] {
    return [...this.ring.keys()].sort((a, b) => a - b);
  }

  /** HOW MUCH THE REPLICA KEEPS, by what (the proof that nothing of it grows with the length of a flight: every one is bounded by `trim`, by a count, or by the island's members). */
  held(): Record<'ring' | 'poses' | 'ops' | 'runs' | 'own' | 'states' | 'told' | 'samples' | 'made' | 'reported' | 'correctionSizes' | 'replaced' | 'heldAt', number> {
    return { ring: this.ring.size, poses: this.poses.size, ops: this.ops.length, runs: this.runs.length, own: this.own.length, states: this.states.length, told: this.told.length, samples: this.samples.size, made: this.made.size, reported: this.reported.size, correctionSizes: this.stats.correctionSizes.length, replaced: this.replaced.size, heldAt: this.heldAt.size + this.heldWreck.size };
  }

  takeDepartures(): Departure[] {
    const out = this.departures;
    this.departures = [];
    return out;
  }

  takeEvents(): { tick: number; event: SimEvent; bodyId: string }[] {
    const out = this.liveEvents;
    this.liveEvents = [];
    return out;
  }

  takeFrameChanges(): NonNullable<AdvanceReport['frameChange']>[] {
    const out = this.frameChanges;
    this.frameChanges = [];
    return out;
  }

  takeReplans(): string[] {
    const out = [...this.replans];
    this.replans.clear();
    return out;
  }

  /**
   * The live island may not move for want of its ground (`Island.terrainHeld`). AN ISLAND THAT HOLDS NO MEMBER is not held and
   * IS NOT ASKED: the island's ground gate, which every such question runs, asks for its body whoever is aboard, and the last
   * member's departure let that body go (builder 14; `run`: such an island stands).
   */
  terrainHeld(): boolean {
    const island = this.island;
    return island !== null && !isEmpty(island) && island.terrainHeld();
  }

  /** What the live island awaits of its ground (`Island.terrainPending`); nothing of an island that holds no member (`terrainHeld`). */
  terrainPending(): Promise<void> | null {
    const island = this.island;
    return island !== null && !isEmpty(island) ? island.terrainPending() : null;
  }

  /** True at a control tick of the island's own grid. */
  get atControlTick(): boolean {
    return this.island !== null && this.island.tick % CONTROL_TICK_STEPS === 0;
  }

  dispose(): void {
    if (this.island) this.keepInputCounts(this.island);
    this.island?.dispose();
    this.island = null;
    this.emptyAt = -Infinity;
    const twin = this.twin;
    this.twin = null;
    if (twin) this.slots.scratch(() => twin.dispose());
    this.standing = null;
    // (What an island that was replaced held and nobody holds now goes with it.)
    this.reap();
    this.dropAll();
    this.poses.clear();
  }

  /** The ring lets go of the state of `tick` (the copier may write what it was made of again). */
  private drop(tick: number): void {
    const copy = this.ring.get(tick);
    if (copy === undefined) return;
    this.ring.delete(tick);
    this.ringAt.delete(tick);
    this.copier.release?.(copy);
  }

  private dropAll(): void {
    for (const copy of this.ring.values()) this.copier.release?.(copy);
    this.ring.clear();
    this.ringAt.clear();
  }
}
