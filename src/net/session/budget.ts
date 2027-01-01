/**
 * The per-client downstream budget, with the lead's decisions of 2026-11-16 and of
 * 2026-12-01.
 *
 * ONE BUCKET. `bytesPerSecond` is the SUSTAINED average per client, not an instantaneous cap: while
 * the records of the island and of the near-tier message that wait would take it below half, the bucket refills at
 * `burstBytesPerSecond` for at most `burstSeconds` (60 s) in any `burstWindowSeconds` (600 s). An `islandEnter` is outside
 * the bucket up to `islandEnterFreeBytes` (256 kB); the excess is charged. ONE THAT A CLIENT WAS SENT AGAIN IS CHARGED WHOLE, AND
 * OWED (`BudgetAccount.owed`) where the bucket does not hold it: it leaves at once, for nothing is drawn rightly before it, and is
 * repaid as the structural loan is, by what the floors leave, so the pilot's own craft goes on moving behind it. Once as many
 * bytes are owed as are free, it waits for a full bucket.
 *
 * A SHARE OF THAT BURST ALLOWANCE IS RESERVED FOR STRUCTURE (`burstStructureShare`; lead decision of
 * 2026-12-01): the ordinary burst is that much shorter, and what the share is worth beyond the sustained rate
 * (share x `burstSeconds` x (`burstBytesPerSecond` - `bytesPerSecond`), in any window) can be drawn only by
 * the records of level 1 below, the operations that are no outcome and the outcomes pinned before them, and,
 * since 2026-12-03, by the outcomes that wait for their turn (level 1b: a break-up IS its outcomes). Never by a
 * delta or class 3. So an island whose ordinary burst is spent
 * still has the bytes of a break-up, and the allowance of a window is what it was. A record of level 1 is
 * paid from the bucket while the bucket holds its bytes (or the ordinary burst is there to repay a debt), else
 * from the reserve, and only when that is used up on credit.
 *
 * WHAT GOES FIRST: the floors are held by priority. `take(now)` goes down this list and stops at the first
 * record that is due and cannot be paid, so a lower level never spends what a waiting higher level needs:
 *
 *   0  control (session, results, events, clocks, handles)                    may borrow one second of budget
 *   1  operations: every island operation that is not an `outcome`, in the     may borrow
 *      order offered; before each, the waiting outcome of a member it names
 *   1b the outcomes that wait, by round and rank, from the upper half of       the reserve only
 *      the structure reserve while it holds the one whose turn it is
 *   2  the island's own records: enter, keys, input acknowledgements,          may borrow
 *      `durable`, `islandSlow`
 *   3  NEAR deltas at `deltaRateFloor` (10 Hz)                                 may borrow
 *   4  class 3 (the relevant set and the view models) up to its floor credit    may borrow half as deep
 *      (`relevantFloorShare`)
 *   5  FAR deltas and the near-tier messages at `deltaFarRateFloor` (2 Hz)      may borrow half as deep
 *   6  outcomes up to their floor credit (`outcomeFloorShare`), one member      may borrow half as deep
 *      after another
 *   7  what is left, in this order: NEAR deltas up to the target rate, class 3, FAR deltas up to the target
 *      rate, the near-tier messages, outcomes
 *
 * So when the budget binds, the sender sheds in this order: the outcome blobs (the latest of a member takes
 * the waiting one's place: their rate falls to their floor share), the far members' delta rate (to its
 * floor), the refresh of class 3 (to its floor), and last the near members' delta rate, which does not fall
 * under its floor while levels 0 to 2 leave it the bytes. A level that may borrow takes the bucket into
 * debt: levels 0 to 3 to at most one second of budget, the floors of levels 4 to 6 to at most half a second.
 * So a record of level 0 to 3 is never held up by what a lower level spent, a floor is paid when it is due,
 * and the sustained rate holds over any span (the debt is bounded, and it is repaid before level 7 gets a
 * byte).
 *
 * NEAR and FAR are the two parts a gateway session cuts an island delta into (src/net/session/server.ts): the
 * pilot's own vessel and the members within `deltaNearDistance` of it under the key `islandDelta:<island>`,
 * the other members under `islandDeltaFar:<island>`.
 *
 * OPERATIONS AND OUTCOMES (`OfferInfo.op`). An operation that is not an outcome is never dropped. An
 * `outcome` is the whole member, so a later outcome of the same member takes the place of one that still
 * waits: IN PLACE, with its queue position and its age, so a member that keeps breaking is not sent to the
 * back by its own newer outcomes. But an operation that names a member applies to the state the member's
 * waiting outcome establishes: when one is offered, that outcome is PINNED: it moves to level 1, right before
 * the operation, and nothing replaces it any more (a later outcome of the member starts a new turn). A
 * released outcome carries no key: a sender queue behind this budget never drops one.
 *
 * OUTCOMES AT A BREAK-UP (the lead's decision of 2026-12-03, with real contact in every island: a break-up
 * reports some thirty outcomes at one or two ticks, and while they left one by one the frames did not wait, so a
 * key stated a member's pose AFTER a contact whose outcome its session had not been sent). Three rules:
 *   - THE ORDER OF THE OUTCOMES IS THEIR RANK, never their arrival (`OfferInfo.rank`, lower first; the session
 *     gives its pilot's own craft the first turn, then the members by their distance from it, debris last).
 *     THE THREE ARE TIERS (`OUTCOME_TIER`): the own craft's outcome goes before every other one whenever it is
 *     offered, a member's before any debris'. WITHIN A TIER an earlier ROUND (the outcomes first offered within
 *     `OUTCOME_ROUND_MS` of one another) goes before a later one, so every member of a tier still has its
 *     turn, and within a round the nearer member first; an outcome that takes a waiting one's place keeps its
 *     age and its round and takes the new rank;
 *   - THE STRUCTURE RESERVE PAYS A WAITING OUTCOME AS IT PAYS AN OPERATION (level 1b: after the operations, before
 *     the island's own records, without a byte of the bucket), so the first second of a break-up is not starved:
 *     DOWN TO HALF OF THE RESERVE of the window (27 kB of the default 54), the other half staying the operations'
 *     and the pinned outcomes' alone; beyond it the outcomes are back on their floor share (level 6) and on what
 *     the burst leaves (level 7);
 *   - `outcomeWaits(member)` says whether a member's outcome is still unsent: the session offers NO POSE of such
 *     a member (src/net/session/server.ts: its slot is left out of the keys and deltas made after the outcome).
 *     An outcome that an operation pinned needs no such care: it is in the operations' lane, and nothing offered
 *     after it is released before it.
 *
 * THE OWN CRAFT (`OfferInfo.own`; the lead's rule of 2026-12-03 after the client's trace of its own craft's break
 * shown 5 to 9 ticks late: the own craft's state forms of the second before it had been let out in bunches behind
 * forty other members' records, and the `destroy` behind them). AN OPERATION OR AN OUTCOME OF THE SESSION'S OWN
 * CRAFT LEAVES IN THE FLUSH THAT FOLLOWS ITS OFFER: it is the smallest and the most important part of a break-up's
 * bytes. Two things make it so. ITS PLACE: in the operations' lane it stands ahead of every other member's outcome
 * that waits there, whatever the round (`aheadOfOthers`: never ahead of an operation, a frame or a control frame
 * that was offered before it, nor of an outcome of a member it names: the order of the stream is untouched; a
 * WHOLE outcome of the own craft stays a latest-wins record whose tier is the first, paid by the outcomes' own
 * bytes, and is let out past other members' outcomes that wait in the lane: `payOwnWhole`). ITS BYTES, for a
 * state form and for an operation that is no outcome: when neither the ordinary rules of level 1 nor the loan below
 * can pay the head of the lane, the own craft's record is released with what must precede it and nothing else
 * (`forceOwn`), from the structure reserve while it holds the bytes, else ON THE LAST SECOND OF THE STRUCTURAL
 * LOAN, which is the own craft's alone: the first claim on that borrowing, not an allowance beside it.
 *
 * THE STRUCTURAL LOAN (the lead's rule of 2026-12-03: AN OPERATION OR AN OUTCOME IS NEVER HELD FOR A DEBT THAT
 * FRAMES CAN REPAY). The control records, the operations and the outcomes are the stream's INELASTIC part: each
 * must arrive, in its order, and a blast offers tens of kilobytes of them within a few control ticks. The frames
 * (keys, deltas, slow messages, the near tier, class 3) are its ELASTIC part: the next one replaces the last.
 * WHAT THE CLIENT'S TRACES SHOWED (seeds 21 and 450 of its line): with the bucket
 * a second in debt the blast's events waited in the control lane, a pump that leaves a control record waiting
 * looked no further, and the own craft's split behind it left 2 to 7 pumps late though the structure reserve
 * held its bytes; then a key pinned ahead of an operation, which only the bucket may pay, held the lane again.
 * THE RULE: an inelastic record that the bucket, the burst and the structure reserve do not pay LEAVES IN THE
 * FLUSH OF ITS OFFER ON A LOAN (`BudgetAccount.debt`), in the lanes' order (control, then the operations' lane
 * with the frames pinned in it, then the outcomes by rank: the own craft, the members by distance, debris), up
 * to `structureBorrowSeconds` of the sustained budget (`limits.downstreamStructureBorrow`), of which the last
 * second is the own craft's. The loan is drawn BEFORE the bucket's second of credit, which so stays with the
 * frames' floors (a blast does not take the near members under their floor in its own second); beyond the cap
 * an inelastic record borrows from the bucket as it did. THE FRAMES REPAY IT: while a loan is open the bucket keeps nothing above zero (what
 * the refill leaves after the frames' floors goes to the loan), so the levels above the floors (7) get nothing
 * and the island's frames run at their floor rates until the balance is back. Over any long span a session is
 * sent what it was sent before: the loan is bounded and repaid from the same refill. BEYOND THE CAP the order and the waiting of the levels apply as
 * they did, and `stats.capHeld` counts every inelastic record that waited for it.
 *
 * CONTROL FRAMES AND THE ORDER OF THE STREAM (protocol 7). A control frame (`OfferInfo.controlFrame`: a delta
 * that carries one member's control state alone, perhaps for a tick ahead of the island) is a reliable record
 * of level 1: it keeps its place among the operations, is never replaced and never shed, and is paid like an
 * operation but for the structure reserve, which stays the operations'. And no frame crosses an operation of
 * its island: when an operation that is no outcome is offered, the island's deltas that still wait are
 * dropped and its own records that still wait (an enter, a key, a slow message: `OfferInfo.frame`) go into
 * level 1 ahead of it, so a client reads every slot in the member list as it stands where the frame arrives.
 *
 * CARRIED INPUTS (protocol 10; request server-persistence-20, from universe-directory-43 item 5). An `input` operation
 * (`OfferInfo.carried`: an input the island took, carried in place of the island said again) is A CONTROL RECORD: it
 * is state in the island's bytes and hash, so a replica that misses it or gets it late is not its server's island.
 * It is an operation that is no outcome (level 1, in the order offered, paid by the bucket, the structure reserve,
 * then THE STRUCTURAL LOAN: it leaves in the flush of its offer), never replaced, and NEVER HELD FOR THE LOAN'S CAP:
 * when nothing else pays the lane's head, the first carried input that waits leaves with what must precede it
 * (`forceCarried`, the rule of the own craft's structural operation), whatever the loan stands at. Tens of bytes a
 * handful of times a flight (a seat, the helm, a reservation, a lights switch); what forcing one takes the loan
 * beyond its cap by is what waited in the lane ahead of it, and the frames repay it like the rest
 * (`stats.carriedForced`).
 *
 * RECORDS AND POSITIONS (the lead's decision of 2026-12-15, points 1 and 2). A WHOLE
 * outcome is one of two things, and the session says which (`OfferInfo.record`, src/net/session/server.ts):
 *   - A RECORD: WHAT ENDS OR CHANGES WHAT A MEMBER IS - an outcome that names a kind that changes the member (a
 *     break, a part destroyed, a crew lost, a canopy failed, a splashdown confirmed, a sleep or a wake), the first
 *     outcome of a vessel a split made, and the last outcome of a member before the island's word on it goes null
 *     (the end of a following: the shard says which, `ServerSession.setClosing`). It is RELIABLE AND IN ORDER: kept
 *     in the operations' lane in the order offered, never replaced (a later outcome of the member is a new turn),
 *     never let go by the backlog rule, and PAID AS A CARRIED INPUT IS - the bucket, the structure reserve, the loan,
 *     and when nothing else pays the lane's head it leaves with what must precede it whatever the loan stands at
 *     (`forceCarried`): it leaves in the flush of its offer (`stats.recordsForced`). A position of the member that
 *     still waits for its turn is older than it and goes (a later whole member takes a position's place). An outcome
 *     the shard names a record after it was offered (`promote`) leaves the latest-wins lane for the operations' lane.
 *   - A POSITION: WHAT ONLY SAYS WHERE A MEMBER IS NOW - every other whole outcome (a contact's difference beyond the
 *     tolerances, the member after the island no longer knew what a replica holds of it, a touchdown or a splash):
 *     LATEST-WINS at the outcomes' floor, as "OPERATIONS AND OUTCOMES" below says. The floor is not raised: no share of
 *     the sustained rate carries a whole member per control interval for every member in contact.
 * A state-form outcome is reliable already (`offerStateOutcome`) and is neither.
 *
 * THE ACCOUNT'S PART (`BudgetAccount`, `adopt`): the bucket, the burst intervals and the draws on the structure
 * reserve belong to the account and outlive the socket. An account that has had its day's bytes is SLOWED
 * (`BudgetAccount.slow`): that sustained rate, no burst and no structure reserve, every enter paid in full, and none made
 * for it before it has paid for the last (`enterWaitMs`).
 *
 * Records with a supersede key (keys, deltas, the near-tier message, the view models) replace a waiting
 * record of the same key IN PLACE; a key of an island removes the waiting deltas it obsoletes. Records
 * without a key are never dropped and keep their order. The driver's age cap (`sendQueueAge`) is held
 * against the records that nothing replaces (`oldestWaitMs`): a stream this budget keeps waiting is stale,
 * not a queue; a client that does not read is caught behind the budget, in the sender (driver.ts).
 */
import { WIRE_LIMIT_DEFAULTS } from '@/core/contracts/net';
import type { WireMessage } from '@/core/contracts/wire';
import type { OperationRole } from '../codec/operations';

export type BudgetClass = 0 | 1 | 2 | 3;

/** The class a server message is sent in: 0 control, 1 the pilot's island, 2 the near-tier message, 3 the relevant set and the view models. */
export function budgetClassOf(m: WireMessage): BudgetClass {
  switch (m.type) {
    case 'islandEnter':
    case 'islandOp':
    case 'islandKey':
    case 'islandDelta':
    case 'islandSlow':
    case 'inputAck':
    case 'inputDropped':
    case 'durable':
      return 1;
    case 'near':
    case 'nearOrigin':
    case 'people':
      return 2;
    case 'relevantFull':
    case 'relevantDelta':
    case 'conjunctions':
    case 'pads':
    case 'ships':
    case 'assembly':
    case 'roster':
    case 'prompts':
    case 'feed':
    case 'rules':
    case 'goals':
    case 'worldThings':
    case 'crews':
      return 3;
    // (A wall that is there now goes in front of the operation that lets somebody run into it.)
    case 'document':
      return m.kind === 'settlementOp' ? 0 : 3;
    default:
      return 0;
  }
}

interface Waiting {
  record: Uint8Array;
  /** The supersede key; for an outcome that may still be replaced, the key of its member. */
  key: string | null;
  cls: BudgetClass;
  since: number;
  /** Bytes charged to the bucket (less than the record for an island enter). */
  cost: number;
  /** An `outcome` operation (waiting for its member's turn, or pinned among the operations). */
  outcome: boolean;
  /** The island whose member list this record is read in (an enter, a key, a delta, a slow message): it does not cross an operation of that island. Null for every other record. */
  frameOf: number | null;
  /** An island that its client was sent before. */
  again: boolean;
  /** May be paid from the structure reserve of the burst (an operation, an outcome): never a frame that travels in the operations' lane. */
  reserve: boolean;
  /** The turn of an outcome among the outcomes of its round (lower first; equal ranks by age). 0 for every other record. */
  rank: number;
  /** The round an outcome was first offered in (`OUTCOME_ROUND_MS`): an earlier round goes first, whatever the ranks. 0 for every other record. */
  round: number;
  /** A STATE-FORM outcome (a difference against what the replica holds): reliable, in the operations' lane; and the member it is of. */
  state: boolean;
  member: string | null;
  /** An operation's island and stamp (null for every other record). */
  opIsland: number | null;
  opTick: number | null;
  /** A record OF THE SESSION'S OWN CRAFT (`OfferInfo.own`): it leaves in the flush that follows its offer ("THE OWN CRAFT" in the module comment). */
  own: boolean;
  /** The members an operation that is no outcome names (`OperationRole.names`); null for every other record. */
  names: readonly string[] | null;
  /** The order of the offers across the lanes (a record that takes a waiting one's place keeps that one's number): a control record offered before an operation leaves before it. */
  seq: number;
  /** Counted in `stats.capHeld` already. */
  capHeld: boolean;
  /** A near delta that a `take` left behind although it was due: it waits for bytes, not for the next `take`. */
  short: boolean;
  /** A CARRIED INPUT (`OfferInfo.carried`): a control record of the operations' lane, never held for the loan's cap. */
  carried: boolean;
  /** A RECORD (`OfferInfo.record`, `promote`): a whole outcome that ends or changes what its member is - in the operations' lane, never replaced, paid as a carried input. */
  asRecord: boolean;
}

export interface BudgetStats {
  /** Bytes released per class. */
  sentBytes: [number, number, number, number];
  /** Records dropped because a newer one with the same key replaced them (or a key obsoleted them), per class; outcomes replaced count in class 1. */
  superseded: [number, number, number, number];
  /** Longest time a record that nothing replaces waited, ms. */
  maxReliableWaitMs: number;
  /** NEAR deltas released, and how many of them in the last second, Hz. */
  deltas: number;
  deltaRateHz: number;
  /** FAR deltas released. */
  farDeltas: number;
  /** Outcomes released, and how many of them were pinned before an operation that names their member, with their bytes. */
  outcomes: number;
  pinned: number;
  pinnedBytes: number;
  /** Bytes of operations and pinned outcomes paid from the structure reserve of the burst allowance (all time). */
  structureReserveBytes: number;
  /** Burst time used, s (all time). */
  burstSeconds: number;
  /** THE ORDER OF THE STREAM: deltas dropped because an operation of their island was offered while they waited, and the island's own records (an enter, a key, a slow message) sent ahead of such an operation. */
  framesDropped: number;
  framesPinned: number;
  /** THE ORDER OF THE NEAR TIER: `near` samples dropped because a `nearOrigin` was offered while they waited. */
  nearDropped: number;
  /** Outcomes paid from the structure reserve (level 1b), and their bytes. */
  outcomesFromReserve: number;
  outcomeReserveBytes: number;
  /** Poses the session left out of a key or a delta because the member's outcome was still unsent (counted by the session: one per member per frame). */
  posesWithheld: number;
  /** State-form outcomes taken into the operations' lane, and those let go because too many waited (their member is told to the host: `takeLost`). */
  stateOutcomes: number;
  stateOutcomesLost: number;
  /** Outcomes dropped because their island was sent whole at a later tick than their stamp. */
  outcomesDeadAtEnter: number;
  /** Records of the session's own craft that left ahead of other members' outcomes that had been offered before them, and the records the ordinary rules would have held that left for one (the own craft's and what had to precede it), with their bytes. */
  ownAhead: number;
  ownForced: number;
  ownForcedBytes: number;
  /** THE STRUCTURAL LOAN: bytes of inelastic records that left on it (all time), the deepest it stood, and the inelastic records that waited because it was at its cap (each counted once). */
  loanBytes: number;
  loanPeakBytes: number;
  capHeld: number;
  /** CARRIED INPUTS (`OfferInfo.carried`) that left when the ordinary rules and the loan as far as any record may draw it did not pay the lane's head, with what had to precede them (each record counted), and their bytes. */
  carriedForced: number;
  carriedForcedBytes: number;
  /** RECORDS (`OfferInfo.record`): whole outcomes taken into the operations' lane as records (those named after their offer, `promote`, among them), the positions of their members a record took the place of, and the records (with what had to precede them) that left when nothing else paid the lane's head, with their bytes. */
  records: number;
  recordsPromoted: number;
  positionsTaken: number;
  recordsForced: number;
  recordsForcedBytes: number;
}

export interface BudgetOptions {
  bytesPerSecond?: number;
  burstBytesPerSecond?: number;
  burstSeconds?: number;
  burstWindowSeconds?: number;
  islandEnterFreeBytes?: number;
  relevantFloorShare?: number;
  deltaRateTarget?: number;
  deltaRateFloor?: number;
  deltaFarRateFloor?: number;
  /** Share of the sustained rate the outcomes are guaranteed while one waits, 0..1 (`limits.outcomeFloorShare`). */
  outcomeFloorShare?: number;
  /** Share of the burst allowance that only operations and pinned outcomes may draw, 0..1 (`limits.downstreamBurstStructureShare`). */
  burstStructureShare?: number;
  /** The structural loan's cap, seconds of the sustained rate (`limits.downstreamStructureBorrow`); 0: no loan, the levels' own order and waiting. */
  structureBorrowSeconds?: number;
  /** The backlog rule's time, s (`limits.downstreamOutcomeWait`): how long the outcomes of the operations' lane may wait for the link before a member's state forms are let go. */
  outcomeWaitSeconds?: number;
}

/** What a record is, for the budget's rules. */
export interface OfferInfo {
  /** Waiting records with one of these keys become useless (removed). */
  obsoletes?: readonly string[] | null;
  islandEnter?: boolean;
  /** An `islandEnter` that answers the client's own `resync`: charged in full, outside the enters' free allowance (review 2's finding 8). */
  enterCharged?: boolean;
  /** An island operation: what it is in the queue (`operationRole` of the message). */
  op?: OperationRole | null;
  /** The island of an operation (`op`) or of a frame (`frame`). */
  island?: number | null;
  /** The stamp of an operation, or the tick of an `islandEnter`: an island sent whole at a tick makes the outcomes of that island stamped before it useless (`offer`). */
  tick?: number;
  /** A record read in the member list of `island` as it stands where the record arrives (an enter, a key, a delta, a slow message): it never crosses an operation of that island. */
  frame?: boolean;
  /** A control frame (`isControlFrame`): reliable, in the operations' lane in the order offered; it draws no structure reserve. */
  controlFrame?: boolean;
  /** A `nearOrigin`: the `near` samples that wait were made against the orbit it replaces, and none crosses it. */
  nearOrigin?: boolean;
  /** The turn of an `outcome` among the waiting outcomes (lower first; absent: 0, the order of arrival among equals). */
  rank?: number;
  /** The `outcome` is in the STATE FORM (its member blob begins with a zero byte: `isStateOutcome`): never replaced, never dropped, in the operations' lane. */
  stateOutcome?: boolean;
  /** An operation or an outcome OF THE SESSION'S OWN CRAFT: it is never held behind another member's outcome nor for the bucket ("THE OWN CRAFT" in the module comment). */
  own?: boolean;
  /**
   * A CARRIED INPUT (protocol 10's `input` operation): a CONTROL RECORD of the operations'
   * lane - no outcome, never replaced, and NEVER HELD FOR THE LOAN'S CAP ("CARRIED INPUTS" in the module comment). With
   * `op` only.
   */
  carried?: boolean;
  /**
   * A RECORD (the lead's decision point 1): a WHOLE `outcome` that ends or changes what its
   * member is - reliable and in order in the operations' lane, never replaced, never let go, paid as a carried input
   * ("RECORDS AND POSITIONS" in the module comment). An outcome without it is a POSITION (latest-wins). With `op` only.
   */
  record?: boolean;
}

/** Records released, in the order to send them, each with the key a sender queue may still supersede it under. */
export interface Released {
  record: Uint8Array;
  key: string | null;
}

/** How long a round of outcomes is open from its first, ms: three control ticks (the outcomes of one break-up are stamped at one or two). */
const OUTCOME_ROUND_MS = 100;
/**
 * THE TIERS OF A RANK (`OfferInfo.rank`): a rank's tier is `floor(rank / OUTCOME_TIER)`, and A LOWER TIER GOES
 * BEFORE A HIGHER ONE WHATEVER THE ROUNDS. The session's tiers: 0 the pilot's own craft, 1 the other members, 2
 * debris; within a tier the rest of the rank is the member's distance from the own craft, m. (The lead's word of
 * 2026-12-03, after the client measured its own craft's outcome 85 ticks behind a backlog of earlier rounds:
 * the own craft is first whenever it comes, debris last whenever it came.)
 */
export const OUTCOME_TIER = 1e15;
// THE BACKLOG RULE'S TIME (`offerStateOutcome`, `stateRoom`) is the rules' `limits.downstreamOutcomeWait`
// (`BudgetOptions.outcomeWaitSeconds`): how long the outcomes of the operations' lane may wait for the link, s.
// What waits of them beyond what the coming flush pays may not be more than the link carries in this time at the
// rate the bucket refills at; beyond it a member's state forms are let go and the island is told. A quarter of a
// second by default: a piece's outcome that is later than about 0.3 s is a correction the player sees (the
// predicting client's line: a piece is put back by no more than its speed times 0.3 s). (Until builder 11 the
// rule was two seconds of the SUSTAINED budget, 12 kB whatever the link carried: a second of wait for every
// record behind it in a wreck that offers more than the burst rate: the client's seed 1116.)
const NEAR_DELTA = 'islandDelta:';
const FAR_DELTA = 'islandDeltaFar:';
/** `DownstreamBudget.ask`: the span over which a device that asked for less has no more than it asked for, s; its bucket and its structural loan, in seconds of what it asked for. */
const ASKED_SECONDS = 10;
const ASKED_BUCKET = 0.5;
const ASKED_LOAN = 1.5;

/**
 * WHAT OF A DOWNSTREAM BUDGET IS THE ACCOUNT'S and outlives a socket (the brief's lead note 2): the bucket, the
 * burst intervals of the window and the draws on the structure reserve. A gateway keeps one per account for at
 * least the burst's window and hands it to every session of the account with the auth or resume answer
 * (`DownstreamBudget.adopt`), so a client that reconnects, resumes or is taken over goes on where the account
 * stood: a reconnect gets no second bucket, no second burst and no second structure reserve. The queues, the
 * delta schedules and the floor credits (shares of the same bucket, never extra bytes) are the socket's.
 * Times are the gateway's clock, ms: one clock for every session of the account.
 */
export class BudgetAccount {
  /** Bytes in the bucket (negative: in debt); null until a budget first uses the account. */
  tokens: number | null = null;
  /** When the bucket was last refilled, ms; null before the first `take`. */
  last: number | null = null;
  /** Burst intervals [start, end] in the window, ms. */
  bursts: [number, number][] = [];
  bursting = false;
  /** What was drawn of the structure reserve: [time, bytes]. */
  structureDraws: [number, number][] = [];
  /** THE STRUCTURAL LOAN outstanding, bytes: what inelastic records left on beyond the bucket, the burst and the structure reserve, and the frames have not yet repaid. */
  debt = 0;
  /** Bytes of islands sent again that the bucket did not hold, and the frames have not yet repaid. */
  owed = 0;
  /** The sustained rate of an account that has had its day's bytes, bytes a second; null: the rules' rate, burst and reserve. */
  slow: number | null = null;

  /**
   * How long a slowed account waits before another island is made for it, ms (0: it does not). An enter that was made leaves
   * with the next operation of its island whatever is owed, so a script that asks on would never be slowed. `bucket`: a second
   * of the rules' rate, which the frames alone may owe; `waiting`: bytes made and not sent yet.
   */
  enterWaitMs(nowMs: number, bucket: number, waiting = 0): number {
    if (this.slow === null || this.tokens === null) return 0;
    const refilled = this.last === null ? 0 : (Math.max(0, nowMs - this.last) / 1000) * this.slow;
    return Math.max(0, ((waiting + this.debt + this.owed - this.tokens - refilled - 1.5 * bucket) / this.slow) * 1000);
  }

  /** What of `tokens` above zero is left once it has repaid what is borrowed: the loan first, then the islands. */
  repay(tokens: number): number {
    for (const what of ['debt', 'owed'] as const) {
      const pay = Math.min(this[what], Math.max(0, tokens));
      this[what] -= pay;
      tokens -= pay;
    }
    return tokens;
  }
}

export class DownstreamBudget {
  readonly bytesPerSecond: number;
  readonly burstBytesPerSecond: number;
  /** The sustained rate of a device that asked for less than the rules', bytes a second: it has that and no burst. Infinity: the rules alone. */
  private asked = Infinity;
  /** The ordinary burst allowance, s in any window: what the structure reserve leaves of `burstSeconds`. */
  private readonly burstSecondsMax: number;
  private readonly burstWindowMs: number;
  /** The structure reserve, bytes in any window. */
  private readonly structureReserve: number;
  /** The account's part: this budget's own until `adopt` hands it the account's. */
  private acct = new BudgetAccount();
  private readonly enterFree: number;
  private readonly floorShare: number;
  private readonly outcomeShare: number;
  private rateTarget: number;
  private readonly rateMost: number;
  private readonly rateFloor: number;
  private readonly farFloor: number;
  /** One second of the sustained rate (less where a device asked for less: `ask`): the bucket's size, and the debt limit of the levels that may borrow. */
  private bucket: number;
  /** THE STRUCTURAL LOAN: its cap, bytes, and what of it only a record of the own craft (with what must precede it) may draw: its last second. */
  private loanCap: number;
  private loanOwn: number;
  /** The loan the rules allow, bytes. */
  private readonly loanMost: number;
  /** The backlog rule's time, s (`limits.downstreamOutcomeWait`). */
  private readonly outcomeWait: number;
  /** The number of the next offer (`Waiting.seq`). */
  private offers = 0;
  /** Floor credit of class 3 and of the outcomes, bytes. */
  private censusCredit: number;
  private outcomeCredit: number;
  /** The lanes: control, operations (with pinned outcomes), the island's own records, near deltas, far deltas, the near-tier messages, class 3, outcomes (one turn per member). */
  private readonly control: Waiting[] = [];
  private readonly ops: Waiting[] = [];
  private readonly island: Waiting[] = [];
  private readonly near: Waiting[] = [];
  private readonly far: Waiting[] = [];
  private readonly tier: Waiting[] = [];
  private readonly census: Waiting[] = [];
  private readonly outcomes: Waiting[] = [];
  private readonly lanes: readonly Waiting[][] = [this.control, this.ops, this.island, this.near, this.far, this.tier, this.census, this.outcomes];
  /** The schedule of every rate-bound key (deltas, the near-tier messages): the time its last release counts from, ms. */
  private readonly lastRelease = new Map<string, number>();
  /** The near delta streams that are running: the size and the time of the last delta released of each key. */
  private readonly nearStreams = new Map<string, { cost: number; at: number }>();
  /** The round of the outcomes offered now, and when its first outcome was offered, ms. */
  private round = 0;
  private roundAt = -Infinity;
  /** Members whose state-form outcomes were let go (`takeLost`). */
  private readonly lost: string[] = [];
  /** The last time a near delta that was due had to wait for its bytes, ms. */
  private nearShortAt = -Infinity;
  /** Release times of the near deltas of the last second, ms. */
  private readonly nearTimes: number[] = [];
  readonly stats: BudgetStats;

  constructor(opts: BudgetOptions = {}) {
    const d = WIRE_LIMIT_DEFAULTS;
    this.bytesPerSecond = opts.bytesPerSecond ?? d.downstreamBytesPerSecond;
    this.burstBytesPerSecond = opts.burstBytesPerSecond ?? d.downstreamBurstBytesPerSecond;
    const burstSeconds = opts.burstSeconds ?? d.downstreamBurstSeconds;
    const structureShare = opts.burstStructureShare ?? d.downstreamBurstStructureShare;
    this.burstSecondsMax = burstSeconds * (1 - structureShare);
    this.structureReserve = burstSeconds * structureShare * Math.max(0, this.burstBytesPerSecond - this.bytesPerSecond);
    this.burstWindowMs = (opts.burstWindowSeconds ?? d.downstreamBurstWindow) * 1000;
    this.enterFree = opts.islandEnterFreeBytes ?? d.islandEnterFreeBytes;
    this.floorShare = opts.relevantFloorShare ?? d.relevantFloorShare;
    this.outcomeShare = opts.outcomeFloorShare ?? d.outcomeFloorShare;
    this.rateTarget = opts.deltaRateTarget ?? d.deltaRateTarget;
    this.rateMost = this.rateTarget;
    this.rateFloor = opts.deltaRateFloor ?? d.deltaRateFloor;
    this.farFloor = opts.deltaFarRateFloor ?? d.deltaFarRateFloor;
    this.bucket = this.bytesPerSecond;
    this.loanMost = Math.max(0, opts.structureBorrowSeconds ?? d.downstreamStructureBorrow) * this.bytesPerSecond;
    this.loanCap = this.loanMost;
    this.loanOwn = Math.min(this.loanCap, this.bucket);
    this.outcomeWait = Math.max(0, opts.outcomeWaitSeconds ?? d.downstreamOutcomeWait);
    this.acct.tokens = this.bucket;
    this.censusCredit = this.bucket * this.floorShare;
    this.outcomeCredit = this.bucket * this.outcomeShare;
    this.stats = { sentBytes: [0, 0, 0, 0], superseded: [0, 0, 0, 0], maxReliableWaitMs: 0, deltas: 0, deltaRateHz: 0, farDeltas: 0, outcomes: 0, pinned: 0, pinnedBytes: 0, structureReserveBytes: 0, burstSeconds: 0, framesDropped: 0, framesPinned: 0, nearDropped: 0, outcomesFromReserve: 0, outcomeReserveBytes: 0, posesWithheld: 0, stateOutcomes: 0, stateOutcomesLost: 0, outcomesDeadAtEnter: 0, ownAhead: 0, ownForced: 0, ownForcedBytes: 0, loanBytes: 0, loanPeakBytes: 0, capHeld: 0, carriedForced: 0, carriedForcedBytes: 0, records: 0, recordsPromoted: 0, positionsTaken: 0, recordsForced: 0, recordsForcedBytes: 0 };
  }

  /**
   * What the device asks for: bytes a second, and deltas a second of its island. It can take less than the rules allow, never more.
   * ONE THAT ASKED FOR LESS HAS NO MORE THAN THAT IN ANY `ASKED_SECONDS`, whatever breaks: all that it can have ahead of time (a full bucket,
   * the debt, the loan) is small, and the sustained rate is what of its bytes that leaves. Islands sent whole are beside it, as for everybody.
   */
  ask(bytesPerSecond: number, deltasPerSecond: number): void {
    const less = bytesPerSecond < this.bytesPerSecond;
    this.asked = less ? bytesPerSecond * (1 - (2 * ASKED_BUCKET + ASKED_LOAN) / ASKED_SECONDS) : Infinity;
    this.bucket = less ? bytesPerSecond * ASKED_BUCKET : this.bytesPerSecond;
    this.loanCap = less ? Math.min(this.loanMost, bytesPerSecond * ASKED_LOAN) : this.loanMost;
    this.loanOwn = Math.min(this.loanCap, this.bucket);
    this.tokens = Math.min(this.tokens, this.bucket);
    this.rateTarget = Math.max(this.rateFloor, Math.min(this.rateMost, deltasPerSecond));
  }

  /** The account's balance, bytes: what the bucket holds (negative: in debt) less the structural loan and the islands outstanding. */
  get balance(): number {
    return this.tokens - this.acct.debt - this.acct.owed;
  }

  /** The structural loan outstanding, bytes. */
  get loan(): number {
    return this.acct.debt;
  }

  /** `BudgetAccount.enterWaitMs` of the account this socket spends from, with what waits here of its island. */
  enterWaitMs(nowMs: number): number {
    return this.acct.enterWaitMs(nowMs, this.bytesPerSecond, this.waitingBytes(1));
  }

  /** Whether the loan holds `cost` more bytes: for a record of the own craft (and what must precede it) up to the cap, for any other up to the cap less the own craft's second. */
  private lends(cost: number, own: boolean): boolean {
    return this.acct.debt + cost <= this.loanCap - (own ? 0 : this.loanOwn);
  }

  /** Whether an island sent again may leave on what it then owes. (A slowed account is made none before it has paid for the last.) */
  private owes(w: Waiting): boolean {
    return w.again && this.acct.slow === null && this.acct.owed + w.cost <= this.enterFree;
  }

  /** An inelastic record waits because the loan is at its cap: counted once. */
  private held(w: Waiting): void {
    if (w.capHeld) return;
    w.capHeld = true;
    this.stats.capHeld++;
  }

  /** The sustained rate now: the rules', a slowed account's, or what the device asked for. */
  private get rate(): number {
    return Math.min(this.bytesPerSecond, this.acct.slow ?? Infinity, this.asked);
  }

  // The account's part, read and written where it stands (this budget's own account until `adopt`).
  private get tokens(): number {
    return this.acct.tokens ?? this.bucket;
  }
  private set tokens(v: number) {
    this.acct.tokens = v;
  }
  private get last(): number | null {
    return this.acct.last;
  }
  private set last(v: number | null) {
    this.acct.last = v;
  }
  private get bursts(): [number, number][] {
    return this.acct.bursts;
  }
  private set bursts(v: [number, number][]) {
    this.acct.bursts = v;
  }
  private get bursting(): boolean {
    return this.acct.bursting;
  }
  private set bursting(v: boolean) {
    this.acct.bursting = v;
  }
  private get structureDraws(): [number, number][] {
    return this.acct.structureDraws;
  }
  private set structureDraws(v: [number, number][]) {
    this.acct.structureDraws = v;
  }

  /**
   * Go on with the ACCOUNT's bucket (`BudgetAccount`): from here on this budget spends and refills what every
   * session of the account shares. An account never used takes this budget's state as it stands; one that
   * was used is first brought to `nowMs` at the SUSTAINED rate (the time nobody was connected refills the
   * bucket and is no burst), and what this socket has spent so far (its handshake) is charged to it.
   */
  adopt(account: BudgetAccount, nowMs: number): void {
    const own = this.acct;
    if (account === own) return;
    if (account.tokens === null) {
      account.tokens = own.tokens;
      account.last = own.last;
      account.bursts = own.bursts;
      account.bursting = own.bursting;
      account.structureDraws = own.structureDraws;
      account.debt = own.debt;
      account.owed = own.owed;
    } else {
      if (account.last !== null && nowMs > account.last) {
        // (The time nobody was connected refills at the sustained rate; what it leaves above zero repays what is borrowed first, as in `take`.)
        const tokens = account.tokens + ((nowMs - account.last) / 1000) * Math.min(this.bytesPerSecond, account.slow ?? Infinity, this.asked);
        account.tokens = Math.min(this.bucket, account.repay(tokens));
      }
      account.last = account.last === null ? own.last : Math.max(account.last, nowMs);
      account.bursting = false;
      account.tokens -= this.bucket - (own.tokens ?? this.bucket);
    }
    this.acct = account;
  }

  /** The lane of a record that is no operation. */
  private laneOf(cls: BudgetClass, key: string | null): Waiting[] {
    if (cls === 0) return this.control;
    if (cls === 2) return this.tier;
    if (cls === 3) return this.census;
    if (key !== null && key.startsWith(FAR_DELTA)) return this.far;
    if (key !== null && key.startsWith(NEAR_DELTA)) return this.near;
    return this.island;
  }

  /**
   * Offer a record in a class. `key` non-null makes it replace a waiting record with that key, in place.
   * `info.op` says an island operation (class 1): an outcome replaces the waiting outcome of its member in
   * place; any other operation pins the waiting outcomes of the members it names before itself.
   */
  offer(record: Uint8Array, cls: BudgetClass, key: string | null, nowMs: number, info: OfferInfo = {}): void {
    for (const gone of info.obsoletes ?? []) {
      for (const q of [this.near, this.far]) {
        for (let i = q.length - 1; i >= 0; i--) {
          if (q[i]!.key === gone) {
            q.splice(i, 1);
            this.stats.superseded[cls]++;
          }
        }
      }
    }
    const w: Waiting = { record, key, cls, since: nowMs, cost: info.islandEnter && !info.enterCharged && this.acct.slow === null ? Math.max(0, record.length - this.enterFree) : record.length, outcome: false, frameOf: info.frame && info.island !== undefined ? info.island : null, again: info.islandEnter === true && info.enterCharged === true, reserve: false, rank: info.rank ?? 0, round: 0, state: false, member: null, opIsland: info.op ? info.island ?? null : null, opTick: info.op ? info.tick ?? null : null, own: cls === 1 && info.op !== null && info.op !== undefined && info.own === true, names: null, seq: ++this.offers, capHeld: false, short: false, carried: cls === 1 && info.op !== null && info.op !== undefined && info.op.outcomeOf === null && info.carried === true, asRecord: false };
    // AN ISLAND SENT WHOLE AT A TICK MAKES ITS OLDER OUTCOMES DEAD WEIGHT (the lead's word of 2026-12-03, from the
    // client's line: nine islands were sent again in a run, and each whole member that still waited from before
    // was paid for nothing and arrived after the island it no longer belonged to): the outcomes of that island
    // that wait for their turn and are stamped before the enter's tick are dropped here. Those in the operations'
    // lane (pinned ones, state forms) leave BEFORE the enter, in order, and stay.
    if (info.islandEnter && info.island !== undefined && info.island !== null && info.tick !== undefined) {
      for (let i = this.outcomes.length - 1; i >= 0; i--) {
        const o = this.outcomes[i]!;
        if (o.opIsland === info.island && o.opTick !== null && o.opTick < info.tick) {
          this.outcomes.splice(i, 1);
          this.stats.superseded[1]++;
          this.stats.outcomesDeadAtEnter++;
        }
      }
    }
    if (cls === 1 && info.controlFrame) {
      // A control frame: nothing replaces it, and it keeps its place among the operations (the slot it names
      // is read in the member list they leave).
      w.key = null;
      this.ops.push(w);
      return;
    }
    if (cls === 1 && info.op) {
      if (info.op.outcomeOf !== null && info.stateOutcome) this.offerStateOutcome(w, info.op.outcomeOf, nowMs);
      else if (info.op.outcomeOf !== null && info.record) this.offerRecord(w, info.op.outcomeOf);
      else this.offerOperation(w, info.op, info.island ?? null);
      return;
    }
    const q = this.laneOf(cls, key);
    if (info.nearOrigin) {
      // THE ORDER OF THE NEAR TIER: a `near` sample is an offset from its
      // island's reference orbit, and says no more of the orbit than the island's number. A sample that still
      // waits was made against the orbit this record replaces: it is dropped (a latest-wins record: the next of
      // its band is a period away). What is offered from here on is queued BEHIND the origin (nothing is left
      // for it to replace in place) and the lane releases nothing past a keyless record that cannot be paid: a
      // sample never arrives before the origin it was made against, nor an older one after it.
      for (let i = q.length - 1; i >= 0; i--) {
        if (q[i]!.key === null) continue;
        q.splice(i, 1);
        this.stats.superseded[cls]++;
        this.stats.nearDropped++;
      }
    }
    if (key !== null) {
      const i = q.findIndex((x) => x.key === key);
      if (i >= 0) {
        // In place: a newer key or sample takes the older one's turn (never moves behind what followed it).
        w.since = q[i]!.since;
        w.seq = q[i]!.seq;
        w.short = q[i]!.short;
        q[i] = w;
        this.stats.superseded[cls]++;
        return;
      }
    }
    q.push(w);
  }

  /**
   * THE ORDER OF THE STREAM (protocol 7). An operation that is no outcome changes what a slot means, so a frame
   * of its island that was made before it must not arrive after it: the deltas of the island that still wait
   * are dropped (latest-wins records: the next is a control tick away), and what waits of the island's own
   * records (an enter, a key, a slow message) goes into the operations' lane ahead of it, in its order, and is
   * nobody's to replace any more. The other direction holds by the levels: nothing offered after an operation
   * is released while the operation waits.
   */
  private framesBefore(island: number): void {
    for (const q of [this.near, this.far]) {
      for (let i = q.length - 1; i >= 0; i--) {
        if (q[i]!.frameOf === island) {
          q.splice(i, 1);
          this.stats.superseded[1]++;
          this.stats.framesDropped++;
        }
      }
    }
    for (let i = 0; i < this.island.length; ) {
      const f = this.island[i]!;
      if (f.frameOf !== island) {
        i++;
        continue;
      }
      this.island.splice(i, 1);
      f.key = null;
      this.ops.push(f);
      this.stats.framesPinned++;
    }
  }

  /**
   * A STATE-FORM OUTCOME (contact-docking's compact contact outcome, request server-persistence-9: an `outcome`
   * whose member blob is the island codec's state form, a few hundred bytes, A DIFFERENCE AGAINST WHAT THE REPLICA
   * HOLDS). The rule that differs from a whole member's: IT MUST NOT BE DROPPED, and a member's must arrive in
   * their order. So it is a reliable record of the operations' lane, paid as an operation is (the bucket, the
   * burst, the structure reserve, on credit): nothing replaces it, it replaces nothing, and no frame offered
   * after it leaves before it, which is "no pose ahead of an outcome" by construction for this form. Among the
   * state outcomes of its round at the lane's tail it takes its place BY RANK (the session's own craft first,
   * then by distance, debris last), never ahead of an earlier one of its own member or of any other record.
   *
   * THE ONE WAY OUT (a wreck that journals faster than the link carries; the client's seed 1116: 210 kB of
   * inelastic records in five seconds, 2.4 times the burst rate, against which no loan is a cure). THE BACKLOG
   * RULE: the outcomes that wait in the lane (the state forms and the whole members they took in ahead of
   * themselves), with this form and the whole member it would take in, may not be more than `stateRoom`: what
   * the coming flush can pay and what the link carries in `outcomeWait`. Beyond it A MEMBER IS LET GO: its
   * waiting state forms are dropped and it is named in `takeLost`, so that the host tells the island
   * (`replicaLost`), whose next outcome of the member is WHOLE, which the latest-wins rule can carry at any rate.
   * WHICH MEMBER: the one of the worst rank among those whose forms wait (debris before a craft, the farthest
   * first), and the member of the offered form only when none that waits ranks worse; the own craft's last of
   * all. So the lane stays a quarter of a second deep, and what is in it are the members that matter most.
   */
  private offerStateOutcome(w: Waiting, member: string, nowMs: number): void {
    w.key = null;
    w.outcome = true;
    w.state = true;
    w.member = member;
    w.reserve = true;
    // (What waits of outcomes in the lane: the state forms and the whole members a state form took in ahead of
    // itself; and what this form would bring with it: the member's whole outcome that still waits for its turn.)
    let backlog = 0;
    for (const o of this.ops) if (o.outcome) backlog += o.cost;
    const ahead = this.outcomes.find((x) => x.key === member);
    const limit = this.stateRoom(nowMs);
    while (backlog + w.cost + (ahead ? ahead.cost : 0) > limit) {
      // WHO IS LET GO: the member of the worst rank among those whose forms wait (debris before a craft, the
      // farthest first), and the offered member only when none that waits ranks worse than it. The own craft's
      // forms are the last to go.
      let worst: Waiting | null = null;
      for (const o of this.ops) if (o.state && o.member !== member && o.rank > w.rank && (worst === null || o.rank > worst.rank)) worst = o;
      const gone = worst === null ? member : worst.member!;
      for (let i = this.ops.length - 1; i >= 0; i--) {
        if (this.ops[i]!.state && this.ops[i]!.member === gone) {
          backlog -= this.ops[i]!.cost;
          this.ops.splice(i, 1);
          this.stats.stateOutcomesLost++;
        }
      }
      if (!this.lost.includes(gone)) this.lost.push(gone);
      if (worst === null) {
        this.stats.stateOutcomesLost++;
        return;
      }
    }
    // (A WHOLE outcome of the member that still waits for its turn is what this difference is against: it goes
    // first, in the operations' lane, and is nobody's to replace any more.)
    const whole = this.outcomes.findIndex((x) => x.key === member);
    if (whole >= 0) {
      const o = this.outcomes.splice(whole, 1)[0]!;
      o.key = null;
      this.ops.splice(o.own ? this.aheadOfOthers(this.ops.length, null) : this.ops.length, 0, o);
      this.stats.pinned++;
    }
    if (nowMs - this.roundAt > OUTCOME_ROUND_MS) {
      this.round++;
      this.roundAt = nowMs;
    }
    w.round = this.round;
    this.stats.stateOutcomes++;
    let at = this.ops.length;
    while (at > 0) {
      const o = this.ops[at - 1]!;
      if (!o.state || o.round !== w.round || o.member === member || o.rank <= w.rank) break;
      at--;
    }
    // THE OWN CRAFT's goes ahead of every other member's outcome that waits in the lane, whatever its round.
    if (w.own) at = this.aheadOfOthers(at, null);
    this.ops.splice(at, 0, w);
  }

  /**
   * HOW MUCH OF OUTCOMES MAY WAIT IN THE LANE, bytes: what the coming flush can pay of them (the bucket with its
   * second of credit, the structure reserve, the loan as far as any record may draw it) and what the link carries
   * in `outcomeWait` (the rules' `limits.downstreamOutcomeWait`) at the rate the bucket refills at (the burst's
   * while its allowance lasts).
   */
  private stateRoom(nowMs: number): number {
    const rate = this.burstLeft(nowMs) > 0 ? this.burstBytesPerSecond : this.rate;
    const payable = Math.max(0, this.tokens + this.bucket) + Math.max(0, this.structureLeft(nowMs)) + Math.max(0, this.loanCap - this.loanOwn - this.acct.debt);
    return payable + this.outcomeWait * rate;
  }

  /**
   * THE PLACE OF A RECORD OF THE SESSION'S OWN CRAFT IN THE OPERATIONS' LANE, at or before `at`: ahead of the
   * outcomes of other members that wait there, and behind the last record that is no outcome (an operation, a
   * frame, a control frame: the order of the stream is theirs), that is the own craft's, or that is an outcome of
   * a member the record names (`names`: an operation applies to the state those outcomes establish). An outcome
   * may arrive after an operation of a higher `seq` that names other vessels (the wire contract, `IslandOpMessage.
   * seq`), so nothing here changes what a receiver may be sent.
   */
  private aheadOfOthers(at: number, names: readonly string[] | null): number {
    const from = at;
    while (at > 0) {
      const o = this.ops[at - 1]!;
      if (!o.outcome || o.own || (o.member !== null && names !== null && names.includes(o.member))) break;
      at--;
    }
    if (at < from) this.stats.ownAhead++;
    return at;
  }

  /**
   * THE OWN CRAFT'S WHOLE OUTCOME WHILE THE OPERATIONS' LANE WAITS FOR ITS BYTES. A whole member is latest-wins and
   * large (a stack of 42 parts is more than a second of budget): it keeps the outcomes' own bytes and no others
   * (their half of the structure reserve, then their floor credit: a whole member every control tick must not
   * take the near members' floor, lead decision 1 (b) of 2026-12-01), but it is NOT HELD BEHIND OTHER MEMBERS'
   * OUTCOMES that wait in the lane: when the lane holds nothing but those, it is paid here, where the levels below
   * the lane are not reached. It does not pass an operation, a frame or a record of the own craft in the lane.
   */
  private payOwnWhole(nowMs: number, out: Released[]): void {
    const o = this.outcomes[0];
    if (!o || !o.own || this.ops.some((x) => !x.outcome || x.own)) return;
    if (o.cost <= this.structureLeft(nowMs) - this.structureReserve / 2) {
      this.stats.outcomesFromReserve++;
      this.stats.outcomeReserveBytes += o.cost;
      this.release(o, nowMs, out, 'reserve');
    } else if (this.lends(o.cost, true)) {
      // (The own craft's claim on the loan: its last second is nobody else's.)
      this.release(o, nowMs, out, 'loan');
    } else if (this.outcomeCredit >= o.cost && this.floorPays(o)) {
      this.outcomeCredit -= o.cost;
      this.release(o, nowMs, out);
    } else return;
    this.outcomes.shift();
    this.stats.ownAhead++;
  }

  /**
   * THE OWN CRAFT'S CLAIM ON THE LOAN. The head of the control lane or of the operations' lane cannot be paid by
   * the ordinary rules nor on the loan as far as any record may draw it, and a record of the session's own craft
   * waits in the operations' lane: that record leaves now, with what must precede it and nothing else: every
   * control record offered before it (the `handles` message that names its vessels is one; the control lane is in
   * the order offered), every record before it in the lane that is no outcome (operations in their order; before a
   * frame or a control frame everything, because it is read in the member list those records leave), and the
   * outcomes of the members those name. The other members' outcomes stay where they are. Paid from the structure
   * reserve while it holds the bytes, else on the loan UP TO ITS CAP (the last second of it is the own craft's
   * alone). When the loan is at its cap the own craft's STATE FORMS wait like everybody's (a wreck that grinds for
   * seconds on a spent burst) and meet the backlog rule (`offerStateOutcome`). ITS STRUCTURAL OPERATION DOES NOT
   * (the client's seed 1116: the own craft's last second had gone to its own state forms, and its `destroy` of
   * 49 bytes waited ten pumps behind the wreck): an operation of the own craft that is no outcome leaves with
   * what must precede it WHATEVER THE LOAN STANDS AT. What that takes the loan beyond its cap by is what waited
   * in the lane ahead of it, which the backlog rule keeps a quarter of a second deep; the frames repay it like
   * the rest. False: nothing left.
   */
  private forceOwn(nowMs: number, out: Released[]): boolean {
    const k = this.ops.findIndex((o) => o.own);
    if (k < 0) return false;
    if (this.forceAt(k, nowMs, out, false)) return true;
    // THE OWN CRAFT'S STRUCTURAL OPERATION IS NEVER HELD FOR THE CAP (its split, its destroy: a handful a flight,
    // tens of bytes each): it leaves with what must precede it whatever the loan stands at.
    // (Where there is a loan at all: with none, `structureBorrowSeconds` 0, the levels' own order and waiting hold.)
    if (this.loanCap <= 0) return false;
    const ks = this.ops.findIndex((o) => o.own && !o.outcome);
    return ks >= 0 && this.forceAt(ks, nowMs, out, true);
  }

  /**
   * A CARRIED INPUT IS NEVER HELD FOR THE CAP ("CARRIED INPUTS" in the module comment):
   * the head of the control lane or of the operations' lane cannot be paid by the ordinary rules, nor on the loan as
   * far as any record may draw it, nor by the own craft's claim, and a carried input waits in the operations' lane:
   * the first of them leaves now with what must precede it (as the own craft's structural operation does:
   * `forceAt`), on the loan whatever it stands at. (Where there is a loan at all.) False: none waits.
   */
  private forceCarried(nowMs: number, out: Released[]): boolean {
    if (this.loanCap <= 0) return false;
    // (A RECORD is paid as a carried input is: "RECORDS AND POSITIONS" in the module comment.)
    const k = this.ops.findIndex((o) => o.carried || o.asRecord);
    return k >= 0 && this.forceAt(k, nowMs, out, true, this.ops[k]!.asRecord ? 'record' : 'carried');
  }

  /** `forceOwn` for the own craft's record at `k` of the lane (`forceCarried`: a carried input's or a record's, `why` 'carried' or 'record'); `beyondCap`: paid on the loan whatever it stands at. */
  private forceAt(k: number, nowMs: number, out: Released[], beyondCap: boolean, why: 'own' | 'carried' | 'record' = 'own'): boolean {
    let ahead = 0;
    while (ahead < this.control.length && this.control[ahead]!.seq < this.ops[k]!.seq) ahead++;
    const needed: number[] = [k];
    const named = new Set<string>();
    const note = (o: Waiting): void => {
      if (o.member !== null) named.add(o.member);
      for (const n of o.names ?? []) named.add(n);
    };
    note(this.ops[k]!);
    let all = false;
    for (let i = k - 1; i >= 0; i--) {
      const o = this.ops[i]!;
      if (!all && o.outcome && !(o.member !== null && named.has(o.member))) continue;
      needed.push(i);
      if (!o.outcome && !o.reserve) all = true;
      note(o);
    }
    needed.reverse();
    let reserve = this.structureLeft(nowMs);
    let credit = 0;
    for (let i = 0; i < ahead; i++) credit += this.control[i]!.cost;
    const fromReserve: boolean[] = [];
    for (const i of needed) {
      const o = this.ops[i]!;
      const pays = o.reserve && o.cost <= reserve;
      if (pays) reserve -= o.cost;
      else credit += o.cost;
      fromReserve.push(pays);
    }
    if (!beyondCap && !this.lends(credit, true)) return false;
    const forced = (o: Waiting, from: 'reserve' | 'loan'): void => {
      this.release(o, nowMs, out, from);
      if (why === 'carried') {
        this.stats.carriedForced++;
        this.stats.carriedForcedBytes += o.cost;
      } else if (why === 'record') {
        this.stats.recordsForced++;
        this.stats.recordsForcedBytes += o.cost;
      } else {
        this.stats.ownForced++;
        this.stats.ownForcedBytes += o.cost;
      }
    };
    for (const c of this.control.splice(0, ahead)) forced(c, 'loan');
    needed.forEach((i, n) => forced(this.ops[i]!, fromReserve[n] ? 'reserve' : 'loan'));
    for (let n = needed.length - 1; n >= 0; n--) this.ops.splice(needed[n]!, 1);
    return true;
  }

  /**
   * A RECORD ("RECORDS AND POSITIONS" in the module comment): a whole outcome that ends or changes what its member is
   * goes into the operations' lane in the order offered - THE OWN CRAFT's ahead of the other members' outcomes that wait
   * there, as its state form does - and nothing replaces it. A POSITION of the member that still waits for its turn is
   * the member at an earlier stamp: this whole member takes its place (it goes, as a later outcome of the member would
   * have replaced it). Paid as a carried input (`forceCarried`).
   */
  private offerRecord(w: Waiting, member: string): void {
    w.key = null;
    w.outcome = true;
    w.member = member;
    w.reserve = true;
    w.asRecord = true;
    const i = this.outcomes.findIndex((x) => x.key === member);
    if (i >= 0) {
      this.outcomes.splice(i, 1);
      this.stats.superseded[1]++;
      this.stats.positionsTaken++;
    }
    this.stats.records++;
    this.ops.splice(w.own ? this.aheadOfOthers(this.ops.length, [member]) : this.ops.length, 0, w);
  }

  /**
   * THE HOST NAMES A WAITING OUTCOME A RECORD after its offer (the last outcome of a following whose end the island
   * told after it: `ServerSession.setClosing`): the whole outcome of `member` stamped `tick` that waits for its turn
   * leaves the latest-wins lane for the operations' lane, at its end, as a record. Nothing offered after it of the
   * member waits there (an operation, a state form or a record of the member would have taken it in or its place).
   * False: no such outcome waits (it has left, or a later outcome of the member - a new turn - has taken its place).
   */
  promote(member: string, tick: number): boolean {
    const i = this.outcomes.findIndex((x) => x.key === member && x.opTick === tick);
    if (i < 0) return false;
    const o = this.outcomes.splice(i, 1)[0]!;
    o.key = null;
    o.asRecord = true;
    this.stats.records++;
    this.stats.recordsPromoted++;
    this.ops.splice(o.own ? this.aheadOfOthers(this.ops.length, [member]) : this.ops.length, 0, o);
    return true;
  }

  /** The members whose state-form outcomes were let go since the last call (`offerStateOutcome`): the host tells the island that it no longer knows what a replica holds of each. */
  takeLost(): string[] {
    return this.lost.splice(0);
  }

  private offerOperation(w: Waiting, role: OperationRole, island: number | null): void {
    w.reserve = true;
    if (role.outcomeOf !== null) {
      w.key = role.outcomeOf;
      w.outcome = true;
      w.member = role.outcomeOf;
      const i = this.outcomes.findIndex((x) => x.key === role.outcomeOf);
      if (i >= 0) {
        // The newest blob in the waiting one's place: its age stays (a member that keeps breaking is not sent
        // to the back by its own newer outcomes), and its turn is its rank as it is stated now.
        w.since = this.outcomes[i]!.since;
        w.round = this.outcomes[i]!.round;
        this.stats.superseded[1]++;
        if (this.outcomes[i]!.rank === w.rank) {
          this.outcomes[i] = w;
          return;
        }
        this.outcomes.splice(i, 1);
      } else {
        // A ROUND is what is offered within `OUTCOME_ROUND_MS` of its first outcome (a break-up reports its
        // outcomes at one or two ticks). Within a round the turn is the rank; an earlier round goes first, so a
        // member that keeps breaking (the pilot's own craft, whose rank is the first) has one turn a round and
        // every other member has its own (lead decision 1 (b) of 2026-12-01 stands).
        if (w.since - this.roundAt > OUTCOME_ROUND_MS) {
          this.round++;
          this.roundAt = w.since;
        }
        w.round = this.round;
      }
      // BY TIER, THEN BY ROUND, THEN BY RANK, never by arrival: before the first that waits in a higher tier, or
      // in the same tier and a later round, or in the same round with a higher rank, or with the same rank and a
      // later age. (The pilot's own craft is a tier of its own: first whenever it is offered.)
      let at = this.outcomes.length;
      for (let k = 0; k < this.outcomes.length; k++) {
        const o = this.outcomes[k]!;
        const to = Math.floor(o.rank / OUTCOME_TIER);
        const tw = Math.floor(w.rank / OUTCOME_TIER);
        if (to > tw || (to === tw && (o.round > w.round || (o.round === w.round && (o.rank > w.rank || (o.rank === w.rank && o.since > w.since)))))) {
          at = k;
          break;
        }
      }
      this.outcomes.splice(at, 0, w);
      return;
    }
    if (island !== null) this.framesBefore(island);
    // The operation applies to the state a waiting outcome of a member it names establishes: that outcome goes
    // first, in order with the operations, and is no longer anybody's to replace.
    for (let i = 0; i < this.outcomes.length; ) {
      const o = this.outcomes[i]!;
      if (o.key !== null && role.names.includes(o.key)) {
        this.outcomes.splice(i, 1);
        o.key = null;
        this.ops.push(o);
        this.stats.pinned++;
      } else i++;
    }
    w.key = null;
    w.names = role.names;
    // (THE OWN CRAFT's operation: ahead of the other members' outcomes that wait in the lane and that it does not name.)
    this.ops.splice(w.own ? this.aheadOfOthers(this.ops.length, role.names) : this.ops.length, 0, w);
  }

  /**
   * Whether an `outcome` of `member` (`OperationRole.outcomeOf`: island and vessel) waits for its turn: it is
   * UNSENT, and a pose of the member made after it must not leave before it. False once it was released, and for
   * one an operation pinned (it leaves in the operations' lane, ahead of everything offered after it).
   */
  outcomeWaits(member: string): boolean {
    for (const o of this.outcomes) if (o.key === member) return true;
    return false;
  }

  /** How many outcomes wait for their turn. */
  get outcomesWaiting(): number {
    return this.outcomes.length;
  }

  /** NEAR deltas released in the last second, Hz: what the budget leaves them, between the floor and the target. */
  deltaRate(nowMs: number): number {
    while (this.nearTimes.length > 0 && this.nearTimes[0]! <= nowMs - 1000) this.nearTimes.shift();
    this.stats.deltaRateHz = this.nearTimes.length;
    return this.stats.deltaRateHz;
  }

  /** Bytes waiting per class, and in all. */
  waitingBytes(cls?: BudgetClass): number {
    let n = 0;
    for (const q of this.lanes) for (const w of q) if (cls === undefined || w.cls === cls) n += w.record.length;
    return n;
  }

  get waitingCount(): number {
    return this.lanes.reduce((n, q) => n + q.length, 0);
  }

  /**
   * Age of the oldest waiting record that nothing replaces, ms (0 when none waits): what the driver holds
   * against the rules' `sendQueueAge`. A record with a supersede key and an outcome that a later one of its
   * member may replace are not counted: each is ONE record however long its stream waits (the near-tier
   * message behind a breaking island, the turn of a member that keeps breaking), so its age is no sign of a
   * queue that grows; what such records hold is bounded by the byte cap.
   */
  oldestWaitMs(nowMs: number): number {
    let oldest = nowMs;
    for (const q of this.lanes) for (const w of q) if (w.key === null) oldest = Math.min(oldest, w.since);
    return nowMs - oldest;
  }

  /** Age of the oldest waiting record that a newer one would replace, ms (0 when none waits): how stale the latest-wins streams are. */
  oldestLatestWaitMs(nowMs: number): number {
    let oldest = nowMs;
    for (const q of this.lanes) for (const w of q) if (w.key !== null) oldest = Math.min(oldest, w.since);
    return nowMs - oldest;
  }

  /** Burst seconds left in the window. */
  burstLeft(nowMs: number): number {
    if (this.acct.slow !== null || this.asked !== Infinity) return 0;
    const from = nowMs - this.burstWindowMs;
    this.bursts = this.bursts.filter(([, e]) => e > from);
    let used = 0;
    for (const [s, e] of this.bursts) used += (Math.min(e, nowMs) - Math.max(s, from)) / 1000;
    return this.burstSecondsMax - used;
  }

  /** Bytes of the structure reserve left in the window. */
  structureLeft(nowMs: number): number {
    if (this.acct.slow !== null || this.asked !== Infinity) return 0;
    const from = nowMs - this.burstWindowMs;
    this.structureDraws = this.structureDraws.filter(([at]) => at > from);
    let drawn = 0;
    for (const [, bytes] of this.structureDraws) drawn += bytes;
    return this.structureReserve - drawn;
  }

  /**
   * Everything waiting, at once (the socket is about to close: its last words go out), operations before the outcomes after
   * them. OF A SLOWED ACCOUNT THE CONTROL RECORDS ALONE: a script that fills its queue and takes its own session over would
   * have all that it is not to be sent.
   */
  takeAll(): Released[] {
    const out: Released[] = [];
    for (const q of this.lanes) {
      if (this.acct.slow === null || q === this.control) for (const w of q) out.push({ record: w.record, key: w.outcome ? null : w.key });
      q.length = 0;
    }
    return out;
  }

  /** Whether a record of a level that may borrow can go: the bucket ends no deeper than one second in debt (a record of more than two seconds of budget waits for a full bucket). */
  private mayBorrow(w: Waiting): boolean {
    return w.cost <= 2 * this.bucket ? this.tokens - w.cost >= -this.bucket : this.tokens >= this.bucket;
  }

  /**
   * Whether a record of a FLOOR under the near deltas (levels 4 to 6) can go: the bucket ends no deeper than
   * half a second in debt, so a floor is paid when it is due and not when the levels above have left the bucket
   * some bytes, and the deeper half of the debt stays with the levels above (a record of more than a second and
   * a half of budget waits for a full bucket).
   */
  private floorPays(w: Waiting): boolean {
    return w.cost <= 1.5 * this.bucket ? this.tokens - w.cost >= -this.bucket / 2 : this.tokens >= this.bucket;
  }

  /**
   * What the levels under the near deltas may spend of what is left. NOTHING while the near members are short
   * of their target rate (within the last second a near delta that was due had to wait for its bytes): then
   * everything under them stays at its floor. Otherwise the bytes that still leave the next near delta of
   * every running stream payable when it comes due.
   */
  private spareOfNear(nowMs: number): number {
    if (nowMs - this.nearShortAt < 1000) return -Infinity;
    const rate = this.bursting ? this.burstBytesPerSecond : this.rate;
    let reserved = 0;
    for (const [key, stream] of this.nearStreams) {
      if (nowMs - stream.at >= 1000) {
        this.nearStreams.delete(key);
        continue;
      }
      // The delta that waits, or the like of the one that has just left and whose next is not offered yet.
      const waiting = this.near.find((w) => w.key === key);
      const wait = Math.max(0, this.dueAt(key, this.rateTarget) - nowMs) / 1000;
      reserved += Math.max(0, (waiting ? waiting.cost : stream.cost) - wait * rate);
    }
    for (const w of this.near) if (w.key === null || !this.nearStreams.has(w.key)) reserved += w.cost;
    return this.tokens - reserved;
  }

  /**
   * What the outcome whose turn it is has of its floor credit beyond what it may borrow: these bytes stay in
   * the bucket while the credit adds up, so the outcome is paid when its credit is whole and not some seconds
   * later, when the bytes have been gathered as well (a 42-part stack is more than a second of budget).
   */
  private reservedForOutcome(): number {
    const head = this.outcomes[0];
    return head ? Math.min(this.bucket, Math.max(0, Math.min(this.outcomeCredit, head.cost) - this.bucket / 2)) : 0;
  }

  /** Whether `spare` bytes cover a record (a record larger than the bucket waits for a full one). */
  private affords(w: Waiting, spare: number): boolean {
    return w.cost <= spare || (w.cost > this.bucket && spare >= this.bucket);
  }

  /** When a rate-bound key is due at `hz`, ms. */
  private dueAt(key: string | null, hz: number): number {
    return key === null ? -Infinity : (this.lastRelease.get(key) ?? -Infinity) + 1000 / hz;
  }

  /** Records to send now, in order. */
  take(nowMs: number): Released[] {
    const out = this.pay(nowMs);
    for (const w of this.near) if (this.dueAt(w.key, this.rateTarget) <= nowMs) w.short = true;
    return out;
  }

  private pay(nowMs: number): Released[] {
    if (this.last !== null && nowMs > this.last) {
      const dt = (nowMs - this.last) / 1000;
      // While what waits of the island and of the near-tier message leaves less than half of the bucket and the allowance
      // lasts, refill at the burst rate. (A delta mostly waits for its time and not for bytes: were that enough, a few
      // minutes of quiet flight would use up what the next break-up needs.)
      let wanted = 0;
      for (const q of this.lanes) if (q !== this.control && q !== this.census) for (const w of q) wanted += w.cost;
      const pressed = wanted > 0 && this.tokens - wanted < this.bucket / 2;
      const burst = pressed && this.burstLeft(nowMs) > 0;
      if (burst) {
        const lastB = this.bursts[this.bursts.length - 1];
        if (this.bursting && lastB && lastB[1] === this.last) lastB[1] = nowMs;
        else this.bursts.push([this.last, nowMs]);
        this.stats.burstSeconds += dt;
      }
      this.bursting = burst;
      // THE FRAMES REPAY THE LOAN AND THE ISLANDS SENT AGAIN: while anything is owed the bucket keeps nothing above zero. What the
      // refill leaves after the floors drew on the bucket goes there, so nothing above the floors (level 7) is paid
      // until the balance is back.
      this.tokens = Math.min(this.bucket, this.acct.repay(this.tokens + dt * (burst ? this.burstBytesPerSecond : this.rate)));
      // The floors are shares of the SUSTAINED rate, taken from the same bucket, never extra bytes. An outcome
      // larger than the bucket gathers its own size.
      this.censusCredit = Math.min(this.bucket, this.censusCredit + dt * this.rate * this.floorShare);
      const head = this.outcomes[0];
      this.outcomeCredit = Math.min(Math.max(this.bucket, head ? head.cost : 0), this.outcomeCredit + dt * this.rate * this.outcomeShare);
    }
    this.last = nowMs;
    const out: Released[] = [];

    // 0: control: from the bucket while it holds the bytes, else ON THE LOAN (a control record is inelastic, and one
    // that waits holds every operation offered after it: the client's seeds 21 and 450), else into a debt of at
    // most one second of budget; and when none of that pays it, the own craft's record with the control records
    // offered before it, on its claim (`forceOwn`).
    // THE BUCKET'S SECOND OF CREDIT IS LEFT TO THE FRAMES' FLOORS WHILE THE LOAN CAN PAY: a control record that the
    // bucket does not hold goes on the loan first and into the bucket's debt only beyond the loan's cap (so a
    // blast does not take the near members under their floor in its own second).
    while (this.control.length > 0) {
      const c = this.control[0]!;
      if (c.cost <= this.tokens) this.release(c, nowMs, out);
      else if (this.lends(c.cost, false)) this.release(c, nowMs, out, 'loan');
      else if (this.tokens > -this.bucket) this.release(c, nowMs, out);
      else if (this.forceOwn(nowMs, out) || this.forceCarried(nowMs, out)) continue;
      else {
        this.held(c);
        return out;
      }
      this.control.shift();
    }
    // 1: operations in order, each pinned outcome before the operation that names its member: from the bucket
    // while it holds the bytes (or the ordinary burst is there to repay a debt), else from the structure reserve,
    // else ON THE LOAN, else on the bucket's credit; and when none of that pays the head, the own craft's record
    // that waits in the lane, on its claim (`forceOwn`).
    while (this.ops.length > 0) {
      const w = this.ops[0]!;
      if (w.cost <= this.tokens || (this.burstLeft(nowMs) > 0 && this.mayBorrow(w))) this.release(w, nowMs, out);
      else if (this.owes(w)) this.release(w, nowMs, out, 'owed');
      else if (w.reserve && w.cost <= this.structureLeft(nowMs)) this.release(w, nowMs, out, 'reserve');
      else if (this.lends(w.cost, w.own)) this.release(w, nowMs, out, 'loan');
      else if (this.mayBorrow(w)) this.release(w, nowMs, out);
      else if (this.forceOwn(nowMs, out) || this.forceCarried(nowMs, out)) continue;
      else {
        this.held(w);
        break;
      }
      this.ops.shift();
    }
    if (this.ops.length > 0) {
      // (The lane waits for its bytes; the own craft's WHOLE outcome does not wait behind other members' outcomes.)
      this.payOwnWhole(nowMs, out);
      return out;
    }
    // 1b: THE OUTCOMES THAT WAIT, BY RANK, FROM THE STRUCTURE RESERVE while it holds the bytes of the one whose turn
    // it is (a break-up's first second: the reserve covers contact outcomes as it covers structural operations).
    // Not a byte of the bucket: the levels below have what they had.
    // DOWN TO HALF OF THE RESERVE and no further: the other half stays the operations' and the pinned outcomes'
    // (a wreck that keeps journalling cannot use up what the next split or dock needs).
    // THEN ON THE LOAN, in the same order (the own craft's outcome up to the cap, the others up to the cap less the
    // own craft's second); beyond it an outcome waits for its floor share and for what is left (levels 6 and 7).
    while (this.outcomes.length > 0) {
      const w = this.outcomes[0]!;
      if (w.cost <= this.structureLeft(nowMs) - this.structureReserve / 2) {
        this.stats.outcomesFromReserve++;
        this.stats.outcomeReserveBytes += w.cost;
        this.release(w, nowMs, out, 'reserve');
      } else if (this.lends(w.cost, w.own)) this.release(w, nowMs, out, 'loan');
      else {
        this.held(w);
        break;
      }
      this.outcomes.shift();
    }
    // 2: the island's own records, in order.
    while (this.island.length > 0) {
      const w = this.island[0]!;
      const owes = w.cost > this.tokens && this.owes(w);
      if (!owes && !this.mayBorrow(w)) return out;
      this.release(this.island.shift()!, nowMs, out, owes ? 'owed' : 'bucket');
    }
    // 3: the near deltas that are due at the floor rate.
    if (!this.takeDue(this.near, () => this.rateFloor, (w) => this.mayBorrow(w), nowMs, out)) return out;
    // 4: class 3 while its floor credit covers its head record (the bytes are kept for it until it fits).
    while (this.census.length > 0) {
      const w = this.census[0]!;
      const credit = Math.min(w.cost, this.bucket);
      if (this.censusCredit < credit) break;
      if (!this.floorPays(w)) return out;
      this.censusCredit -= credit;
      this.release(this.census.shift()!, nowMs, out);
    }
    // 5: the far deltas and the near-tier messages that are due at the far floor.
    if (!this.takeDue(this.far, () => this.farFloor, (w) => this.floorPays(w), nowMs, out)) return out;
    if (!this.takeDue(this.tier, () => this.farFloor, (w) => this.floorPays(w), nowMs, out)) return out;
    // 6: outcomes while their floor credit covers the member whose turn it is.
    while (this.outcomes.length > 0) {
      const w = this.outcomes[0]!;
      if (this.outcomeCredit < w.cost) break;
      if (!this.floorPays(w)) return out;
      this.outcomeCredit -= w.cost;
      this.release(this.outcomes.shift()!, nowMs, out);
    }
    // 7: what is left: near deltas up to the target, class 3, far deltas up to the target, the near-tier messages, outcomes.
    if (!this.takeDue(this.near, () => this.rateTarget, (w) => this.affords(w, this.tokens - this.reservedForOutcome()), nowMs, out)) return out;
    // Under the near deltas: only what leaves the next of them payable as well.
    const spend = (q: Waiting[], due: (w: Waiting) => boolean): boolean => {
      for (let i = 0; i < q.length; ) {
        const w = q[i]!;
        if (!due(w)) {
          i++;
          continue;
        }
        if (!this.affords(w, this.spareOfNear(nowMs) - (w.outcome ? 0 : this.reservedForOutcome()))) return false;
        q.splice(i, 1);
        if (w.key !== null && !w.outcome) {
          const at = this.dueAt(w.key, this.rateTarget);
          this.lastRelease.set(w.key, nowMs - at < 1000 / this.rateTarget ? at : nowMs);
        }
        this.release(w, nowMs, out);
      }
      return true;
    };
    if (!spend(this.census, () => true)) return out;
    if (!spend(this.far, (w) => this.dueAt(w.key, this.rateTarget) <= nowMs)) return out;
    if (!spend(this.tier, () => true)) return out;
    spend(this.outcomes, () => true);
    return out;
  }

  /**
   * Release the records of a rate-bound lane that are due at `hz` (a record without a key is always due) and
   * that `pays` says can go. False when one is due and cannot be paid: the levels below wait for it.
   */
  private takeDue(q: Waiting[], hz: (w: Waiting) => number, pays: (w: Waiting) => boolean, nowMs: number, out: Released[]): boolean {
    for (let i = 0; i < q.length; ) {
      const w = q[i]!;
      const rate = hz(w);
      const due = this.dueAt(w.key, rate);
      if (due > nowMs) {
        i++;
        continue;
      }
      if (!pays(w)) return false;
      q.splice(i, 1);
      // A near delta that waited for its bytes a target period or more past the time it was due (and offered): the stream
      // is short. One that only waited for a late timer is not, or every busy server would hold the near tier at its floor.
      if (q === this.near && w.short && nowMs - Math.max(due, w.since) >= 1000 / this.rateTarget) this.nearShortAt = nowMs;
      // The schedule counts from when the record was due (a release some send ticks later does not stretch the
      // period: a floor is a rate), unless it went a whole period late.
      if (w.key !== null) this.lastRelease.set(w.key, nowMs - due < 1000 / rate ? due : nowMs);
      this.release(w, nowMs, out);
    }
    return true;
  }

  private release(w: Waiting, nowMs: number, out: Released[], from: 'bucket' | 'reserve' | 'loan' | 'owed' = 'bucket'): void {
    if (from === 'reserve') {
      this.structureDraws.push([nowMs, w.cost]);
      this.stats.structureReserveBytes += w.cost;
    } else if (from === 'loan') {
      this.acct.debt += w.cost;
      this.stats.loanBytes += w.cost;
      this.stats.loanPeakBytes = Math.max(this.stats.loanPeakBytes, this.acct.debt);
    } else if (from === 'owed') this.acct.owed += w.cost;
    else this.tokens -= w.cost;
    this.stats.sentBytes[w.cls] += w.record.length;
    if (w.key === null) this.stats.maxReliableWaitMs = Math.max(this.stats.maxReliableWaitMs, nowMs - w.since);
    if (w.key !== null && w.key.startsWith(NEAR_DELTA)) {
      this.stats.deltas++;
      this.nearStreams.set(w.key, { cost: w.cost, at: nowMs });
      this.nearTimes.push(nowMs);
      this.deltaRate(nowMs);
    } else if (w.key !== null && w.key.startsWith(FAR_DELTA)) this.stats.farDeltas++;
    if (w.outcome) this.stats.outcomes++;
    if (w.outcome && w.key === null) this.stats.pinnedBytes += w.record.length;
    // An outcome that had its turn is an ordinary reliable record from here on: no key.
    out.push({ record: w.record, key: w.outcome ? null : w.key });
  }
}
