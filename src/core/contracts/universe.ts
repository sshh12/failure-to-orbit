/**
 * What the shared universe (src/universe) is given from outside, and what it hands to the roles that host it.
 * Written and owned by the `universe-directory` package.
 *
 * The universe is headless and pure: it reads no clock, starts no timer and writes no file. Everything
 * that is not a function of its own state and its arguments is INJECTED through this file:
 *
 *   UniverseTimeSource   directory up-time (the persisted counter behind the live clock; frozen while the
 *                        universe is down) and the wall clock (expiry only). A server gives its persisted
 *                        counter, a `LocalSession` and every test a counter they advance themselves.
 *   UniverseStorage      the write-ahead batch: every decision that must survive a restart leaves the
 *                        directory as a `DirectoryWrite`, in the order it was taken, and is durable when the
 *                        storage says so. No write is on the path of an input or of a reservation.
 *   The scheduler        the caller says how much up-time has passed (`StepBudget`); the universe answers
 *                        which island may be stepped to which tick (`IslandPlan`). The executors (real-time,
 *                        trailing and deferred lanes) live in server/.
 *
 * Time bases (U19): a TICK is 1/120 s of universe time; UP-TIME is in milliseconds; WALL time
 * is in milliseconds since the Unix epoch. "No such tick" is null, never Infinity (the JSON rule of net.ts).
 */
import type { Access } from './assembly';
import type { BodyId, VehicleId } from './defs';
import type { DocumentKind } from './versions';
import type { CensusKind, ClockKind, ClockState, PadClass, ShipDamage } from './net';
import { TICKS_PER_SECOND } from './net';
import type { LoadRequest } from './things';
import type { Vec3 } from '../math/vec3';

// ------------------------------------------------------------------------------------------------ time

/**
 * The two clocks the universe cannot derive. `upMs` never decreases and does not run while the universe is
 * down (a server restores it from the store and counts on from there); `wallMs` is the wall clock and is
 * read for expiry and for the wall stamps of public documents only.
 */
export interface UniverseTimeSource {
  upMs(): number;
  wallMs(): number;
  /**
   * The CPU time the directory's thread has spent, ms, from any origin: read twice about a time request to
   * charge the account for what its planning took (`UniverseRules.limits.replanCpuBudget`; review 1, finding
   * 11). A server hands in a monotonic clock of its process; absent, nothing is charged and no request is
   * answered "busy". It decides NO state of the universe but that refusal: a replay hands in none.
   */
  cpuMs?(): number;
}

/**
 * The schedule of a clock, the closed form of ARCHITECTURE 5.2 that server and clients evaluate from the same
 * `ClockState`:
 *
 *   tick(up) = min(untilTick, tick0 + floor(rate x 120 x (up - anchorUpMs) / 1000))
 *
 * `up` before the anchor reads `tick0` (a schedule never runs backwards). The product is formed so that a
 * rate of 10,000,000 over a year of up-time stays inside the exact integers of a float64.
 *
 * A PENDING CHANGE OF RATE (`ClockState.pending`, protocol 11): the closed form above up to
 * `pending.upMs` - never past `pending.tick` - and from it the same form anchored at the change:
 *
 *   tick(up) = min(untilTick, pending.tick + floor(pending.rate x 120 x (up - pending.upMs) / 1000))   (up >= pending.upMs)
 *
 * A schedule without the field (the universe's stored clock until its planner states one) or with it null is the
 * closed form alone, to the bit.
 */
export function clockTickAt(clock: Pick<ClockState, 'tick0' | 'anchorUpMs' | 'rate' | 'untilTick'> & { pending?: ClockState['pending'] }, upMs: number): number {
  const pending = clock.pending ?? null;
  if (pending !== null && upMs >= pending.upMs) {
    const since = upMs - pending.upMs;
    const after = pending.tick + (since <= 0 || pending.rate <= 0 ? 0 : Math.floor((pending.rate * TICKS_PER_SECOND * since) / 1000));
    return clock.untilTick !== null && after > clock.untilTick ? clock.untilTick : after;
  }
  const elapsed = upMs - clock.anchorUpMs;
  const run = elapsed <= 0 || clock.rate <= 0 ? 0 : Math.floor((clock.rate * TICKS_PER_SECOND * elapsed) / 1000);
  let tick = clock.tick0 + run;
  if (pending !== null && tick > pending.tick) tick = pending.tick;
  return clock.untilTick !== null && tick > clock.untilTick ? clock.untilTick : tick;
}

/**
 * The up-time at which a running schedule first reads `tick` (the inverse of `clockTickAt`, rounded up to a
 * whole millisecond); null when it never does (rate 0, or the tick lies past `untilTick`). A tick at or
 * before `tick0` is reached at the anchor. With a pending change (`ClockState.pending`): a tick up to
 * `pending.tick` by the rate in force before it (at `pending.upMs` at the latest, where the schedule reads
 * `pending.tick`), a later one by the rate from it.
 */
export function clockUpMsAt(clock: Pick<ClockState, 'tick0' | 'anchorUpMs' | 'rate' | 'untilTick'> & { pending?: ClockState['pending'] }, tick: number): number | null {
  if (tick <= clock.tick0) return clock.anchorUpMs;
  const pending = clock.pending ?? null;
  if (pending === null) {
    if (clock.rate <= 0) return null;
    if (clock.untilTick !== null && tick > clock.untilTick) return null;
    return clock.anchorUpMs + Math.ceil(((tick - clock.tick0) * 1000) / (clock.rate * TICKS_PER_SECOND));
  }
  if (clock.untilTick !== null && tick > clock.untilTick) return null;
  if (tick <= pending.tick) {
    const before = clock.rate <= 0 ? Infinity : clock.anchorUpMs + Math.ceil(((tick - clock.tick0) * 1000) / (clock.rate * TICKS_PER_SECOND));
    return Math.min(before, pending.upMs);
  }
  if (pending.rate <= 0) return null;
  return pending.upMs + Math.ceil(((tick - pending.tick) * 1000) / (pending.rate * TICKS_PER_SECOND));
}

// --------------------------------------------------------------------------------------------- storage

/** Who has authority over a vessel: the directory itself or one island. */
export type HolderRef = { kind: 'directory' } | { kind: 'island'; islandId: string };

/** Why a vessel was removed. 'burnedUp', 'impact' and 'destroyed' are the ends of a flight, 'lost' the edge of the system; 'anchored': it stands in a town from here on, and nothing has ended; the others are rules. */
export type RemovalReason = 'expired' | 'limit' | 'pressure' | 'rolledBack' | 'recovered' | 'lost' | 'burnedUp' | 'impact' | 'destroyed' | 'unreadable' | 'anchored';

/** Why a ship ended: its vessel was removed, or nobody can command what is left of it (`RemovedShip.reason`). */
export type ShipEnd = Exclude<RemovalReason, 'anchored'> | 'collision' | 'crewLost';

/** How a directory row stands. `tombstone`: no state, kept for lineage and its worldline. */
export type VesselStatus = 'passive' | 'attended' | 'cruising' | 'unattended' | 'reduced' | 'tombstone';

/** One craft of a row as it is stored: who owns it and what its owner allows. */
export interface CraftRow {
  craftId: string;
  /** Lineage: the craft this one left as a piece; null for a launched craft. */
  parent: string | null;
  ownerId: string | null;
  vehicleId: VehicleId;
  name: string;
  /** A command part is aboard (a ship; without one the craft is debris). */
  command: boolean;
  /** The owner marked it as a station module (U2: the longer default limit). */
  station: boolean;
  /** The owner's own advance limit, s; null = the default of the rules for its kind. */
  advanceLimit: number | null;
  /** The account that abandoned it while docked, while its assembly exists (it still counts against that account's slots, 15.5). */
  abandonedBy: string | null;
  /** Tick it joined this vessel (seniority in an assembly: the lowest is the most senior). */
  joinedTick: number;
  /** `ShipRecord.damaged`; absent: nothing broke it since its owner last sat in it. */
  damaged?: ShipDamage;
  /** What its owner lets others do with it; absent: what its vehicle or its kind says (`DEFAULT_ACCESS`). */
  access?: Access;
  /** The account whose quota it counts for, where that is not its owner: what is given to a crew. */
  placedBy?: string;
  /** Who has been with it ahead of the live clock, aboard or on the clock it was put down on: there it is solid to them. Absent: it is in the present, or was when it was last touched. */
  broughtBy?: readonly string[];
  /** The craft and the bay it is to ride in, and what is in its parts, until its host has built the vessel. */
  stowed?: Pick<LoadRequest, 'bay' | 'resources'> & { by: string };
}

/** The state of a row at its head: on a conic about a body, or at rest on one. */
export type RowState =
  | { kind: 'conic'; bodyId: BodyId; r: Vec3; v: Vec3 }
  | { kind: 'landed'; bodyId: BodyId; latitude: number; longitude: number; altitude: number };

/** A directory row as it is written ahead (ARCHITECTURE 15.2 `vessels`). */
export interface VesselRow {
  vesselId: string;
  kind: CensusKind;
  status: VesselStatus;
  holder: HolderRef;
  epoch: number;
  headTick: number;
  state: RowState | null;
  radius: number;
  massKg: number;
  crafts: CraftRow[];
  /** Clock the vessel is on (attended, cruising) or paced by (unattended, reduced); null when passive. */
  clockId: string | null;
  /** The reservation in force (U4): the island, its clock and the epoch that fences it. */
  reservation: { islandId: string; clockId: string; epoch: number; committed: boolean } | null;
  /** Tombstone links and the tick of the operation. */
  mergedInto: string | null;
  splitInto: string[] | null;
  lineageTick: number | null;
  /** Wall time it was left: what its owners' visits do not keep is kept from then on. */
  expiryBaseWallMs: number;
  /**
   * WHAT A RESTART NEEDS BESIDE THE INDEX COLUMNS (review 1, finding 3). A store keeps the row whole; a row
   * written before these existed reads as their defaults (`restoreUniverse`).
   *   reservationTick  the island tick the reservation in force was granted at (null with no reservation);
   *   pad              the pad it stands on, as `site/pad`;
   *   fate             its fate is watched by the clock that paces it (U13);
   *   live             the members of `VesselLive` the row does not hold itself (its head, radius and mass are
   *                    the row's; its state is the row's, and is here only for a tombstone, whose `state` is null).
   */
  reservationTick?: number | null;
  pad?: string | null;
  fate?: boolean;
  live?: Omit<VesselLive, 'headTick' | 'state' | 'radius' | 'massKg'> & { state?: RowState };
}

/**
 * The part of a row that moves WITHOUT a written change of the row: what its island reported of it at the
 * island's last control tick, and the small counters the rules keep beside it. It is inside every `vessel`
 * write (the row's own columns and `VesselRow.live`), and it is written ALONE, as the keyed document
 * `mirror/<vesselId>`, when nothing else of the row changed (every control tick of an island for each member
 * it reports): a store keeps the newest of the two, by the order of the writes.
 */
export interface VesselLive {
  headTick: number;
  /** (Of a tombstone: the state it had when it became one.) */
  state: RowState;
  radius: number;
  massKg: number;
  /** How a vessel at rest stands: how far it reaches over the ground, m, in eight directions from east through north, the vessels that bear its weight, those it leans on or touches from the side, and its axes in those that turn with the body, x y z w (absent: upright); null when it is not at rest. */
  foot: { reach: number[]; on: string[]; by: string[]; q?: number[] } | null;
  /** Not coasting; in contact; in soft capture (the island's last report). */
  integrated: boolean;
  inContact: boolean;
  softCapture: boolean;
  /** Up-time its presence where it is was committed at (U5's order of arrival). */
  committedUpMs: number;
  /** The census and planning revision of the row, and the up-time the census was last told of a manoeuvre. */
  revision: number;
  toldUpMs: number;
  /** The island tick the range first found it at rest in a pad's way; the tick it cleared its pad; the tick it lifted off it. */
  restSinceTick: number | null;
  clearedTick: number | null;
  liftoffTick: number | null;
  /** The range judges it (a launch, or a piece of one, that has not left the range yet), and the tick its pilot was warned at. */
  underRange: boolean;
  rangeWarnedTick: number | null;
}

/** A value a store keeps as a document: null, booleans, finite numbers (the sign of zero included), strings, arrays and plain objects of them. */
export type StoredValue = null | boolean | number | string | StoredValue[] | { [key: string]: StoredValue };

/**
 * THE KEYED STATE OF THE DIRECTORY (review 1, finding 3): everything a restart needs that is not a vessel's
 * index row, a journal row or a checkpoint. Each is ONE DOCUMENT under `(table, key)`; a write replaces the
 * document, a write of `null` deletes it. The documents are made and read by src/universe alone
 * (`src/universe/restore.ts`: the directory's records with their sets and maps in key order); a store keeps
 * them as they are and never looks inside.
 *
 *   mirror    key vesselId     the live part of a row whose index columns did not change, as a list (`VesselLive`'s
 *                               members with the state vector spelled out; deleted by the store when a `vessel` or
 *                               `removed` write of that id follows)
 *   chain     key vesselId     the forecast chain somebody needed (U14): where it starts and how far it was asked
 *   clock     key clockId      a clock: schedule, host, proposals, stop tick, U18 state (not its members: a crowd is on the live clock)
 *   member    key clockId/accountId   one member of a clock: its vessel, whether it is bound, the rate it asks for
 *   accepted  key clockId/accountId   that account accepted the request in force on that clock
 *   island    key islandId     an island as the directory knows it: clock, epoch, body, copies, U5 pairs, merge
 *   look      key islandId     the tick of the island and its last two reports (moves at every control tick)
 *   account   key accountId    links, follow, cooldowns, the windows of 26, the removed-while-away list
 *   session   key accountId    the session of an account: its seat, its clock, the socket's state
 *   input     key accountId    the up-time and the stamp of the session's last input (moves with every input)
 *   pad       key site/pad     what an operator set on a pad (withdrawn)
 *   interval  key site/pad@name   one interval of a pad's timetable, whole (`name`: the vehicle that stands in it)
 *   queue     key order number one waiting launch request with what it was last told
 *   prompt    key prompt id    an open link or meet request
 *   meeting   key accountId    a meeting fixed between two pilots
 *   deferred  key vesselId     acts that wait for a reserved vessel's release (U4)
 *   denied    key vesselId     the islands that were denied its reservation
 *   busy      key vesselId     a removal, a fate or an attach of it is in progress
 *   timer     key timer key    an armed timer: its up-time, its order among equals, its kind and arguments
 *   meta      keys `ids` (the counters behind every id the directory issues and the timers' order), `rules`
 *             (the rules in force), `live` (the hold of the resume window), `sweep` (the last expiry sweep),
 *             `effects` (decisions not yet handed to the host when the batch was written)
 *
 * THE HOST'S TABLES (`HOST_TABLES`): what the host of the islands (src/universe/host.ts) keeps that neither a
 * directory record nor an island's bytes and journal hold. They are made and read by the host alone
 * (`restoreHost`), written in the batch of the decision that changed them, and the directory never reads them.
 *
 *   hosted    key islandId     an island as its host runs it: the clock, the count of its operations, the tick
 *                               its control-tick work last looked at, whose trajectory changed since the last
 *                               report, which members are copies, whether it is behind or held for terrain
 *   far       key vesselId     a vessel its host holds outside every island: the clock that paces it, its body,
 *                               tier, conic and event, the tick its state is of. The vessel is its `parked` document;
 *                               of one that is under way (debris falling through the air, a craft between two
 *                               islands) it is here, in the vessel codec
 *   host      keys `ids` (the host's own counters), `seq/<accountId>` (the number of an account's last input),
 *             `order/<vesselId>` (the order the vessel came into being in), `tick/<vesselId>` (the tick a
 *             Reduced piece has been stepped to since its `far` was written), `carried/<vesselId>` (the seats
 *             of the pilots aboard a vessel the directory holds), `near/<islandId>` (an island's neighbour list)
 *
 * THE DOCUMENTS (`DOCUMENT_TABLES`): what outlives a build, one table a `DocumentKind` (./versions.ts), each written and read by
 * whoever keeps that kind. A vessel's document is not here: it stands beside the vessel's row (`parked`).
 */
export type DirectoryTable = 'mirror' | 'chain' | 'clock' | 'member' | 'accepted' | 'island' | 'look' | 'account' | 'session' | 'input' | 'pad' | 'interval' | 'queue' | 'prompt' | 'meeting' | 'deferred' | 'denied' | 'busy' | 'timer' | 'meta' | 'hosted' | 'far' | 'host' | Exclude<DocumentKind, 'vessel'>;

/** The tables the host of the islands writes and reads (the directory does neither). */
export const HOST_TABLES: readonly DirectoryTable[] = ['hosted', 'far', 'host'];

export const DOCUMENT_TABLES: readonly Exclude<DocumentKind, 'vessel'>[] = ['settlement', 'settlementState', 'person', 'crew', 'goal', 'rosterSlot', 'booking', 'legRecord'];

/** Every table of `DirectoryTable`, in the order a restart reads them: the directory's, the host's, the documents. */
export const DIRECTORY_TABLES: readonly DirectoryTable[] = ['meta', 'account', 'clock', 'member', 'accepted', 'island', 'look', 'mirror', 'chain', 'session', 'input', 'pad', 'interval', 'queue', 'prompt', 'meeting', 'deferred', 'denied', 'busy', 'timer', ...HOST_TABLES, ...DOCUMENT_TABLES];

/**
 * WHEN AN ISLAND IS CHECKPOINTED (15.1, 15.3): at the batch in which it has been STEPPED `ticks` ticks since its
 * last checkpoint, or has written `journalBytes` of journal since then, whichever comes first (and when it is
 * opened, which costs the bytes of an empty island). The cadence trades the bytes written against the tail a
 * restart replays: a checkpoint is the whole island, a tail is its inputs and one row per run of steps. Ticks an
 * island passes on rails, or rests through, are not counted: their replay costs microseconds whatever their
 * number, and an island that coasts for an hour writes no checkpoint for it. It is
 * the executor's to choose (`HostOptions.checkpoints`); the default is the architecture's 60 s and a tail of
 * journal no larger than a few checkpoints of a small island ("F3").
 */
export interface CheckpointCadence {
  ticks: number;
  journalBytes: number;
  /**
   * WHEN THE STATE OF A STEPPED ISLAND IS HANDED TO THE STORE BETWEEN EVENTS (15.3: what is written per second is
   * the inputs and the events, not the state): the host makes a batch of its own when an island has been stepped
   * `stateTicks` since the last batch. Every batch holds, once, the steps of every island since the batch before
   * (`step`), where the directory holds it (`look`) and the live part of the rows it reported (`mirror`). It
   * bounds what a crash loses of pure stepping, and how old the store's copy of a thrusting vessel's state can
   * be; it is no bound on anything a decision reads.
   */
  stateTicks: number;
  /**
   * HOW LONG WHAT IS NOT STATE WAITS FOR THE HOST'S OWN BATCH (an input's journal row, an event, a decision, a burn
   * that began or ended): the host makes a batch at the first control tick at which an island has been stepped
   * this many ticks since the last batch and something of that kind waits. Because a batch is the directory and
   * ALL its islands at one moment, a batch per input would write the state of every stepped island at the rate
   * of the lobby's inputs; this is the coalescing interval. It changes nothing that is applied (an input is
   * journaled with its applied tick whenever its batch is made), only when it is durable: the acknowledgement
   * of an input waits for its batch, and whoever must tell sooner makes the batch (`HostMessages.take`).
   */
  eventTicks: number;
}

export const DEFAULT_CHECKPOINT_CADENCE: Readonly<CheckpointCadence> = { ticks: 60 * TICKS_PER_SECOND, journalBytes: 256 * 1024, stateTicks: TICKS_PER_SECOND, eventTicks: TICKS_PER_SECOND / 4 };

/**
 * A checkpoint of an island (15.1, 15.3): its bytes in the island codec at `tick`. `journalSeq` is the `seq` of
 * the first journal row that is NOT in it: the island is the checkpoint with the rows `seq >= journalSeq`
 * replayed on it, in order. `bytes: null` closes the island: its checkpoint and its journal may be dropped.
 * `host`: a document an executor may keep with the checkpoint; `UniverseHost` writes null (what it keeps beside
 * an island moves at every control tick and is the document `hosted/<islandId>`).
 */
export interface IslandCheckpoint {
  islandId: string;
  epoch: number;
  tick: number;
  journalSeq: number;
  bytes: Uint8Array | null;
  host: StoredValue;
}

/**
 * WHAT A STORE HOLDS, as a restart reads it (15.4). It is the result of applying every batch up to `seq`, in
 * order, by the rules stated at `DirectoryWrite` (`applyBatch` of src/universe/stored.ts is those rules as
 * code, and the suite `tests/universe/storage-contract.ts` holds any store to them):
 *
 *   seq, upMs   the last batch that is durable and the directory up-time it was written at: the new
 *               directory's batch counter and its up-time counter go on from them;
 *   wallMs      the wall time of that batch: the outage of a restart is from there to the wall time the new
 *               directory starts at (`Universe.restarted`);
 *   vessels     the newest `vessel` row of every id that was not `removed` (a `holder` or `reservation` write
 *               is the event of a change whose row is in the same batch: a restart reads the row alone);
 *   removed     every id that was removed, with the reason and the wall time (an id is never issued again);
 *   rows        the newest document of every `(table, key)` that was not deleted;
 *   islands     per island that is not closed: its newest checkpoint and the journal rows from
 *               `checkpoint.journalSeq` on, in `seq` order;
 *   parked      the newest document of every vessel there is, as text (`VesselDoc`): what it is while it rests, and of one
 *               that is in an island what it goes back to when a build cannot read the island;
 *   outages     every `outage` write, in order.
 *
 * The order of the entries of a map is the store's own: `restoreUniverse` and `restoreHost` read none of it.
 */
export interface StoredUniverse {
  seq: number;
  upMs: number;
  wallMs: number;
  vessels: Map<string, VesselRow>;
  removed: Map<string, { reason: RemovalReason; wallMs: number }>;
  rows: Map<DirectoryTable, Map<string, StoredValue>>;
  /** `flight`: the flight version that wrote its bytes, where the store knows it. */
  islands: Map<string, { checkpoint: IslandCheckpoint | null; journal: JournalRow[]; flight?: string }>;
  parked: Map<string, string>;
  outages: { fromWallMs: number; toWallMs: number }[];
}

/** One committed or forecast stretch of a worldline (U14). */
export interface WorldlineRow {
  vesselId: string;
  kind: 'conic' | 'arc' | 'landed' | 'forecast';
  bodyId: BodyId;
  fromTick: number;
  toTick: number;
  /** State at `fromTick` in BCI of `bodyId` (a conic or a forecast patch), or the samples of an arc as r, v triples per tick step. */
  r: Vec3;
  v: Vec3;
  samples: number[] | null;
}

/**
 * One call on an island, as the journal keeps it (island-core hand-off 1.6: an island's
 * state is a function of its starting bytes and THE SEQUENCE OF CALLS). Replayed in order on the island of a
 * checkpoint, the rows after it reproduce the island hash.
 *
 *   input     a stamped input (`input`: an `IslandInput` of src/sim/island), given to `applyInput`
 *   step      single steps up to `tick` (a run of `step()` calls: one row per run)
 *   advance   ONE rails advance: the call as it was made (`input`: `{ to }`, the tick it was asked to reach) with
 *             the tick it LANDED on (invariant 9: where advances land is state), which is the tick it stood at
 *             when the island did not move: a rails advance is no read (it applies the inputs that are due and
 *             runs the Armed tier's schedule ahead), and a replay asks the island what it was asked
 *   add       the host put a vessel in at `tick` (`bytes`: the vessel by value in the vessel codec, in BCI of
 *             the island's body at that tick; `input`: `{ vesselId, options, conic }`, the `AddOptions` of the
 *             call with its conic as the five numbers that make it)
 *   remove    the host took a member out at `tick` (`input`: `{ vesselId, reason }`)
 *   settle    `settle(vesselId)` (`input`: `{ vesselId }`)
 *   margins   `refreshMargins()` after a change of membership between two control ticks
 *   clearing  a U5 pair switched on or off (`input`: `{ a, b, on, sinceTick }`)
 *   pose      a pose correction of a member at `tick` (`input`: `{ vesselId, r, v, q, w }`, the island's `pose`
 *             operation as it was applied, to the bit: U5's relocation at the timeout, lead decision D-U5)
 *   refused   NOT A CALL ON THE ISLAND: a holder's call to the directory that carried an old epoch and was
 *             refused (6.1; `input`: `{ call, epoch, holds }`). A replay passes it over.
 *
 * WHAT A STORE IS GIVEN: `input` is a `StoredValue` in every row a host writes (plain objects, arrays, finite
 * numbers with the sign of a zero, strings, booleans, null; a member that is `undefined` is absent), and
 * `bytes` is the one binary member. A store keeps both as they are and reads them back to the bit.
 */
export interface JournalRow {
  islandId: string;
  epoch: number;
  kind: 'input' | 'advance' | 'step' | 'add' | 'remove' | 'margins' | 'pose' | 'refused';
  tick: number;
  input: unknown;
  /** The vessel of an `add`, by value, in the vessel codec (src/sim/vessel). Absent on every other row. */
  bytes?: Uint8Array;
  /**
   * The row's place in the journal of its island, from 0, without gaps: `(islandId, seq)` names a row once and
   * for ever (an island id is never issued twice, across restarts: `meta/ids`). Rows of an island reach the
   * store in `seq` order. Absent on a row no host wrote (a directory that is driven without one: the model).
   */
  seq?: number;
}

/**
 * Everything the directory writes ahead, in the order the decisions were taken. HOW A STORE APPLIES A BATCH
 * (all of it or none of it: a batch is one transaction):
 *
 *   vessel             replaces the row of `row.vesselId`; deletes `mirror/<vesselId>`
 *   removed            deletes the row, its document, `mirror/<id>` and `chain/<id>`; the id is kept as removed
 *   holder, reservation, account, clock, padInterval, worldline, forecastDiscarded   EVENTS of a change whose state is in the same batch
 *                      (a `vessel` write, a `row` of `clock`, `account` or `interval`): an event log may keep
 *                      them; a restart does not read them
 *   row                replaces the document `(table, key)`; `row: null` deletes it
 *   journal            appended to the island's journal (a row with a `seq`)
 *   checkpoint         replaces the island's checkpoint and drops its journal rows before `journalSeq`;
 *                      `bytes: null` drops the island's checkpoint and journal
 *   parked             replaces the document of `vesselId`; `doc: null` deletes it. A document belongs to its row, whichever of the
 *                      two is written first: at the end of a batch one without a row is gone
 *   outage             appended
 */
export type DirectoryWrite =
  | { kind: 'row'; table: DirectoryTable; key: string; row: StoredValue | null }
  | { kind: 'checkpoint'; checkpoint: IslandCheckpoint }
  | { kind: 'parked'; vesselId: string; doc: string | null }
  | { kind: 'vessel'; row: VesselRow }
  | { kind: 'removed'; vesselId: string; reason: RemovalReason; wallMs: number }
  | { kind: 'worldline'; row: WorldlineRow }
  | { kind: 'forecastDiscarded'; vesselId: string }
  | { kind: 'holder'; vesselId: string; holder: HolderRef; epoch: number; tick: number }
  | { kind: 'reservation'; vesselId: string; islandId: string | null; epoch: number; tick: number; result: 'granted' | 'denied' | 'released' | 'committed' }
  | { kind: 'clock'; clock: { id: string; kind: ClockKind; tick0: number; anchorUpMs: number; rate: number; untilTick: number | null } | null; clockId: string }
  /**
   * An interval of a pad's timetable as it stands after a change (5.9, 9.4): booked, flown to, extended, cleared,
   * a grace begun or ended, ended. The fields after `ended` are what the interval's timers are made of
   * (`PadInterval` of src/universe/timetable.ts): a restored directory arms them again from the last write of
   * each interval that is not ended. An interval is identified by `(siteId, padId, vesselId)`.
   */
  | {
      kind: 'padInterval';
      siteId: string;
      padId: string;
      fromTick: number;
      toTick: number | null;
      vesselId: string | null;
      accountId: string | null;
      ended: boolean;
      clockId: string;
      phase: 'reserved' | 'occupied' | 'prepared' | 'safing' | 'done';
      seatedUpMs: number;
      flownUpMs: number | null;
      stayDeadlineTick: number | null;
      stayExtended: boolean;
      graceUntilUpMs: number | null;
    }
  | { kind: 'account'; accountId: string; lastSessionWallMs: number; sessions: number }
  | { kind: 'journal'; row: JournalRow }
  | { kind: 'outage'; fromWallMs: number; toWallMs: number };

/**
 * The store the directory writes ahead to. `write` takes one batch in order and returns when the storage
 * has TAKEN it (an in-process store keeps it at once; a server queues it for the database);
 * `durableSeq` is the sequence number of the last batch that is durable, which is what releases
 * provisional events to clients.
 */
export interface UniverseStorage {
  /** `seq` counts from 1 without gaps; `upMs` and `wallMs` are the directory up-time and the wall time the batch was handed over at. */
  write(batch: { seq: number; upMs: number; wallMs: number; writes: DirectoryWrite[] }): void;
  readonly durableSeq: number;
  /**
   * THE READ SIDE (15.4): what the store holds as of its last durable batch, for the one reader there is: a
   * directory that starts (`restoreUniverse(deps, await storage.read())`). Null when nothing was ever written
   * (a new universe is made instead). A batch that was taken and is not durable is not in it. The directory
   * never calls it while it runs.
   */
  read(): StoredUniverse | null | Promise<StoredUniverse | null>;
}

/**
 * WRITE, THEN TELL. Nothing the directory decided may reach a player before the
 * batch that holds it is durable: an answer of a call, an effect, a message built from either. The number of
 * that batch is `Universe.writeSeq` read after the call (or after `drainEffects`); it may be passed on when
 * `storage.durableSeq` has reached it (`DirectoryDocuments` of src/universe/messages.ts holds what waits). With a store that
 * is durable at `write` (the in-process one) that is after the next `flush()`.
 */
export type ToldAt = number;

// ------------------------------------------------------------------------------------------- scheduler

/** The lanes of ARCHITECTURE 6.2. */
export type Lane = 'realTime' | 'trailing' | 'deferred';

/** What the caller of the scheduler has: the up-time now. The universe never asks a clock itself. */
export interface StepBudget {
  upMs: number;
}

/** What the host of an island knows of it that the directory's records do not hold (the island's own state at its tick). */
export interface IslandFacts {
  /** Where the island stands. */
  tick: number;
  /** Smallest reach time to a solid vessel of another owner, s (`Island.reach`); null when there is none. */
  tau: number | null;
  /** Any member under a threshold watch (6.2). */
  thresholdWatch: boolean;
  /** Any pair in contact or in soft capture. */
  inContact: boolean;
  /** A terrain request of the island is outstanding: it holds until it is in (U18). */
  terrainPending: boolean;
  /** Something in it must be integrated at the next tick (a rails advance is not possible). */
  mustIntegrate: boolean;
}

/**
 * What one island may do now. An executor steps or advances the island from `tick`
 * toward `targetTick` and never past `limitTick`; it must have reached `dueTick` by now. An island in the
 * DEFERRED lane (an un-paced run) has no schedule: `targetTick` is null, and it is stepped whenever a core is
 * free, as far as `limitTick` allows (null = nothing bounds it).
 */
export interface IslandPlan {
  islandId: string;
  clockId: string;
  epoch: number;
  lane: Lane;
  /** Where the island stands. */
  tick: number;
  /** Where its clock stands at the budget's up-time: the furthest tick it may be stepped to. Null in the deferred lane. */
  targetTick: number | null;
  /** The earliest of the pending merge tick, a hold (a reservation answer, terrain, its pilots) and `targetTick`; null = unbounded (deferred, nothing pending). */
  limitTick: number | null;
  /** The tick it must have reached now: `targetTick` less the commit lag L (6.2), never past `limitTick`. */
  dueTick: number;
  /** The commit lag in ticks: 0 in the real-time lane; at most min(lagCap, tau / lagTauDivisor) in the trailing lane. */
  lagTicks: number;
  /** How late an input may arrive and still be applied at its stamp, ticks: the jitter buffer in the real-time lane, `lagTicks` in the trailing lane. */
  acceptanceTicks: number;
  /** Smallest reach time to a solid vessel of another owner, s; null when there is none. */
  tau: number | null;
  /** Why the island is held at `limitTick`, when it is (U18). */
  heldFor: ('reservation' | 'terrain' | 'pilots' | 'merge')[];
  /** Above the rules' `physicsWarpMax`, or nothing in it needs integrating: advanced on rails. */
  rails: boolean;
  /** Above the vessel budget (7.2): it dilates (U18) and its neighbourhood is closed to new arrivals. Never a refusal. */
  overBudget: boolean;
}

/** Where an input stamped for `stampTick` is applied, or why it is dropped. */
export type InputAcceptance =
  | { accepted: true; appliedTick: number; retimed: boolean }
  | { accepted: false; reason: 'beyondClock' | 'unknownIsland' | 'fenced' };

/** Pads of a class and what a class may use, for the roles that plan with the timetable. */
export interface PadRef {
  siteId: string;
  padId: string;
  class: PadClass;
}
