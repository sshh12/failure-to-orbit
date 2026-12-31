/**
 * THE ONE MESSAGE SCHEMA BETWEEN ROLES: what the gateway and the directory's
 * writer say to a shard and what a shard says back, BATCHED: a role sends one batch per flush interval, a shard
 * one per pass, each batch one container (`../pack.ts`) on whatever carries it (`./port.ts`: a `MessagePort`
 * inside one process; the length-prefixed stream between services takes the same bytes).
 *
 * A client's messages and a session's messages travel INSIDE a batch as frames of the wire codec (src/net: the
 * session protocol exists once), encoded against the LINK's handle table (`LinkTables`): the gateway's session
 * encodes them again against its client's own table and budget.
 */
import type { ClockState, FeedEvent, PadState, PresenceSummary, TimeOffer, UniverseRules } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import type { CensusDocument, EnteredMessage, WelcomeMessage } from '@/core/contracts/wire';
import type { TerrainWaitCounts } from '@/universe/host';
import type { ForcedRest } from '@/universe/host/forcedRest';
import type { SessionInput, StoreBatch } from '../db/store';
import type { DecodeSweepReport } from '../shard/decodeSweep';
import type { UniverseFigures } from '../shard/figures';
import type { SetAsideRow } from '../shard/setAside';

/** What a shard is told. `session` is the gateway's number of a socket's session: unique for the life of the gateway process. */
export type ToShard =
  /** The directory holds the lease and has read the store: the shard makes its universe from it (null: a new one). */
  /** `inputs`: the pilots' last durable input numbers the store held (`SessionInput`; absent: none). */
  /** `foreignTails`: the islands whose journal after the last checkpoint another build wrote (it may replay to another state). */
  /** `upMs`: THE UNIVERSE SLEPT AND WAS NOT DOWN: its up-time went on where the process kept it and is this now. Nothing was interrupted: no outage, no clock that waits for its pilots. */
  | { t: 'start'; stored: StoredUniverse | null; buildChanged: boolean; inputs?: SessionInput[]; foreignTails?: string[]; upMs?: number }
  /** The isolate is to be ended (server/roles/idle.ts): `slept` when nothing holds the universe and no timer it would be woken for is due within `aheadMs`, else `awake`. After `slept` it does nothing more. */
  | { t: 'sleep'; aheadMs: number }
  /**
   * A socket passed the identity check (a new session, or a resume with `token`, which is the session's id in the universe).
   * `watches`: it only looks on: it is nobody in the universe and changes nothing there.
   */
  | { t: 'open'; session: number; accountId: string; callsign: string; token: string; resume: boolean; watches?: true }
  /** Client messages of a session the gateway's session layer accepted, as one frame of the wire codec. */
  | { t: 'client'; session: number; frame: Uint8Array }
  /** The socket of a session is lost (declared, closed, refused): U16 applies to its pilot. `over`: another session of the account took it over. */
  | { t: 'lost'; session: number; over: boolean }
  /** The store's last durable batch moved. */
  | { t: 'durable'; seq: number }
  /** A session's budget let go of a state-form outcome of this member (`ServerHost.replicaLost` of the session layer): the island is told that a sender did not deliver an outcome (`Island.outcomeLost`): it no longer knows what a replica holds of the member, its next outcome is whole, and a member it has no twin of or that is held on the body is told whole at the next control tick (-16). */
  | { t: 'replicaLost'; island: number; vesselId: string }
  /**
   * The server is to be replaced by one that cannot read this one's islands, at `untilUpMs` at the latest: nobody is put on a pad
   * any more and no goal sets a ship going that stands (a pilot who sits on a pad may still lift off), and whatever would not be
   * where it is now is said (`underWay`) until nothing is.
   */
  | { t: 'leave'; untilUpMs: number }
  /** Freeze every clock at this tick boundary, write final checkpoints and a last batch, and say `frozen` (a drain; a Postgres restart). */
  | { t: 'freeze'; reason: 'drain' | 'recovering' }
  /** After a freeze of kind `recovering`: run again from where the clocks stood. */
  | { t: 'thaw' }
  /**
   * A question (answered by `answer` with the same `id`): the operator's (`islands`, `state`, `figures` -> `UniverseFigures`), or a public
   * document the directory builds for the publisher (13.1): `live` -> `LiveAnswer`, `status` -> `StatusAnswer`,
   * `census` of the sphere `soi` -> `CensusAnswer` (the delta from `since` when that base is still kept, else
   * the snapshot). THE EXPIRY SWEEP RUNS FIRST when it is due (6.2), and a resting shard answers without its ground.
   */
  | { t: 'ask'; id: number; what: 'islands' | 'state' | 'figures' | 'live' | 'status' | 'census'; soi?: string; since?: number | null }
  /**
   * THE SEEDING STEP (the operator's, behind the operator switch: `POST /ops/seed`): fixtures no flight over the
   * wire can make today, entered at the live tick and MARKED SEEDED (`../shard/seed.ts`). Answered by `answer`
   * with the same `id` and a `SeedAnswer`.
   */
  | { t: 'seed'; id: number; seeds: Seed[] };

/** An orbit about a body as a scenario states one (`ScenarioStart` of kind `orbit`, without its kind). */
export interface SeedOrbit {
  bodyId: string;
  periapsisAltitude: number;
  apoapsisAltitude: number;
  inclinationDeg: number;
  lanDeg: number;
  argPeDeg: number;
  trueAnomalyDeg: number;
}

/**
 * ONE SEEDED VESSEL. `vehicles`: built BY VALUE from vehicles of the library on an orbit (one craft: a parked
 * ship; several: docked by value on their free ports of one type, in the order given: a parked assembly), held
 * by the host like every vessel a pilot left parked. `row`: a row of the directory alone (a piece of debris, a
 * wreck, a fragment, an object far out: nothing a vehicle of the library is), on an orbit or at a stated place
 * (`r` and `v` in the body's inertial frame, m and m/s; for `landed` rows `r` is latitude and longitude in rad
 * and altitude in m and `v` is zero). `ownerId` is an account id or null (nobody's).
 */
export type Seed =
  | { form: 'vehicles'; orbit: SeedOrbit; crafts: { vehicleId: string; stagesAlreadyFired: number; ownerId: string | null; name?: string }[] }
  | {
      form: 'row';
      kind: 'ship' | 'assembly' | 'debris' | 'wreck';
      crafts: { vehicleId: string; ownerId: string | null; command: boolean; name?: string }[];
      massKg: number;
      radius: number;
      at: { orbit: SeedOrbit } | { bodyId: string; landed: boolean; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } };
    };

/** What the seeding step made, in the order asked: the vessel and its craft, or why not. */
export interface SeedAnswer {
  tick: number;
  made: ({ ok: true; vesselId: string; craftIds: string[]; kind: string; clockId: string | null } | { ok: false; error: string })[];
}

/** What the directory states for `live.json`: the document without what the publisher adds (`pollAfterS`, the lobby's name and cap). */
export interface LiveAnswer {
  summary: PresenceSummary;
  feed: FeedEvent[];
  pads: PadState[];
  lobby: LobbyFacts;
}

/** What the directory knows of its lobby (the rest of a `LobbySummary` is the process's configuration). */
export interface LobbyFacts {
  online: number;
  flying: number;
  queued: number;
  shipsSaved: number;
  stations: number;
  liveTick: number;
  rulesId: string;
  rulesVersion: number;
  /** Passive vessels, the lobby's object cap and the share of it at which the pressure rule engages (15.5; a trigger of /ops). */
  passive: number;
  objectCap: number;
  pressureStart: number;
  /** What the expiry sweep that ran before this answer removed: vessels and accounts (0: none was due, or nothing had lapsed). */
  sweptNow: number;
}

export interface StatusAnswer {
  lobby: LobbyFacts;
}

/** The census of a sphere: the document, or null for a body the library does not have. */
export interface CensusAnswer {
  document: CensusDocument | null;
  /**
   * The bases (`since`) the directory's book can still answer with a delta for this sphere, as far as its newest
   * sequence number and its keep say: a publisher answers a base outside it from the sphere's snapshot of the
   * second without asking (review 1, finding 7). Absent or null: not stated (a source that states none is asked
   * for every base).
   */
  kept?: { from: number; to: number } | null;
}

export interface IslandLine {
  islandId: string;
  clockId: string;
  tick: number;
  hash: string;
  /**
   * WHERE IN ITS JOURNAL IT STANDS: the `seq` of its next journal row (`HostedIsland.seq`; restored, the row after the
   * last one replayed). AN ISLAND AT A TICK IS NOT ONE STATE: a row written while it stands at that tick (an input the
   * host gives it between two passes: a seat, a command, a carried input queued ahead) changes it without moving its
   * tick - two lines name one island only where tick AND seq are the same (builder 20: the kill suite's twin).
   */
  seq: number;
  members: string[];
  behind: boolean;
  held: boolean;
  /** The pilots seated in it, and whether each one's socket is there. */
  pilots: { accountId: string; connected: boolean }[];
}

export interface ShardMetrics {
  upMs: number;
  liveTick: number;
  islands: number;
  sessions: number;
  passes: number;
  /** Milliseconds of the passes since the last report: median, 99th percentile and maximum, and the share of the interval they took; and the 95th percentile of the last ten seconds, which is what new sessions are let in by. */
  passP50: number;
  passP95: number;
  passP99: number;
  passMax: number;
  /**
   * HOW LATE A PASS BEGAN, ms, the largest since the last report: its start against the boundary the pass before
   * it asked to be woken at (0 for a pass that an arrival woke early). A pass is late when something else held
   * the isolate's thread between two passes: ground that is decoded for a site named for the first time, a
   * collection of the heap. `passMax` does not see it (it is not inside a pass).
   */
  lateMax: number;
  /**
   * THE LAST PASSES THAT WERE LONG OR LATE (more than half a control tick either way; at most 32, oldest first):
   * the directory's up-time at the pass, its length, its lateness, and what it carried out (`launch`, `station`,
   * `open`, `seed`, `ground`: a request that had waited for a site's ground; `loading`: a site's ground was on
   * its way while it ran).
   */
  slow: { upMs: number; passMs: number; lateMs: number; what: string[] }[];
  busy: number;
  idle: boolean;
  frozen: boolean;
  heapUsedBytes: number;
  heapTotalBytes: number;
  batches: number;
  restoredInexact: number;
  /**
   * The pilots' input samples the shard was handed, since it started: taken by an island (`applied`), refused by
   * the directory or the island (`refused`), of a session the shard no longer knows (`noSession`) or of a pilot
   * with no vessel (`noSeat`); and their acknowledgements: told, and waiting for their batch to be durable.
   */
  /** `droppedQueued`: samples the island took for a later tick and whose pilot left the seat before it, told dropped with their acknowledgement withdrawn; `ackedThenDropped`: those whose acknowledgement had left already. */
  inputs: { applied: number; refused: number; noSession: number; noSeat: number; acksTold: number; acksWaiting: number; droppedQueued: number; ackedThenDropped: number; droppedCommands: number };
  /** `resync` requests of the clients (protocol 7): carried out (the island is in the session's next frame), and dropped because the island or the epoch named was not the session's any more. */
  resyncs: { done: number; stale: number };
  /** The isolate's time in its passes SINCE IT STARTED, ms (two readings give any window's average exactly): all of it, the universe's stepping, what the sessions are handed; and the passes made. */
  totals: { busyMs: number; stepMs: number; tellMs: number; passes: number };
  /**
   * THE GOALS THAT FLY THEMSELVES (`../shard/agentHost.ts`): how many fly, wait and are held; how many faults of a goal the shard has
   * caught since it started; what the goals took of the last pass, ms, and how many may fly at once with what a pass has room for;
   * how long one has waited for its turn, ms, and how many have done nothing for an hour and do not say why.
   */
  goals: { flying: number; waiting: number; held: number; faults: number; passMs: number; most: number; longestTurnMs: number; mute: number };
  /**
   * THE GROUND THE SHARD HOLDS (`../shard/ground.ts`): `awake` while every home body is held (false: the shard
   * RESTS, the idle state of 6.2), the sites whose pads are held, how often it woke and rested and how long the
   * last of each took, ms; and the terrain authority's own account where it gives one: the decoded tiles and
   * the collision memos charged to the cap, bytes, and per body its state and its bytes (the launch bodies'
   * pyramids alone while the shard rests).
   */
  ground: { awake: boolean; sites: string[]; wakes: number; rests: number; lastWakeMs: number; lastRestMs: number; lastSiteMs: number; sitesRefused: number; waiting: number; waits: TerrainWaitCounts };
  /** `budget`: what the store keeps; `ceiling`: how far it grows for what is pinned; `booked`: promised to landings and not pinned yet, bytes. */
  terrain: { tiles: number; bytes: number; charged: number; booked: number; budget: number; ceiling: number; memoBytes: number; bodies: Record<string, { state: string; bytes: number }> } | null;
  /**
   * WHAT KEEPS THE SERVER UP. `calmSinceUpMs`: up-time since when nothing has flown, nobody was connected and no flight was
   * on a clock (null: something does); `aloneSinceUpMs`: since when nobody has been connected, to play or to watch (null: somebody is); `holds`:
   * what moves with nobody there, in words (null: nothing does, or somebody is there).
   */
  rest: { calmSinceUpMs: number | null; aloneSinceUpMs: number | null; holds: string | null };
  /** What the shard keeps per account (review 2's finding 9: each bounded by the reconnect grace past the account's last session): accounts with a map of lever samples, of commands, and accounts whose last session ended within the grace. */
  kept: { hostSeqs: number; hostCmds: number; accountsGone: number };
}

/** A ship that another build would put back to where it last stood or coasted, and what it is at. */
export interface UnderWay {
  vesselId: string;
  name: string;
  why: string;
}

/** What a shard says. */
export type FromShard =
  /** The universe stands (made new, or restored): what it runs on and how long the restore took. */
  /** `sweep`: the decode sweep that ran before a stored universe was restored (null: a new universe, nothing was stored). */
  | { t: 'ready'; restored: boolean; restoreMs: number; outageMs: number; rules: UniverseRules; defsHash: string; liveClock: ClockState; upMs: number; islands: IslandLine[]; restoredInexact: string[]; sweep: DecodeSweepReport | null }
  /** A stored row this build cannot read was taken out of the universe before it opened: the store keeps it with the batch that removes its ships. */
  | { t: 'setAside'; row: SetAsideRow }
  /** The answer to `open`. */
  | { t: 'opened'; session: number; ok: true; liveTick: number; upMs: number; seat: WelcomeMessage['resumed'] }
  | { t: 'opened'; session: number; ok: false; text: string }
  /** Messages for a session, as one frame of the wire codec (a `handles` message of the link's table first when it grew). */
  | { t: 'server'; session: number; frame: Uint8Array }
  /** The session's pilot clock (stamped messages are measured on it), and the slot of its own vessel in its island's keys. */
  | { t: 'clock'; session: number; clock: ClockState }
  | { t: 'ownSlot'; session: number; slot: number | null }
  /** These vessels are debris or wrecks by the directory's rows (said before the frame that carries an outcome of one: the session ranks their outcomes after every other member's, `ServerSession.setDebris`). */
  | { t: 'debris'; session: number; ids: string[] }
  /**
   * These outcomes ENDED A FOLLOWING (server/shard/closing.ts): each the last outcome its island
   * reported of the member before its word on it went null - said before the frame that may carry one; the session sends
   * each as a RECORD (`ServerSession.setClosing`; src/net/session/budget.ts, "RECORDS AND POSITIONS"). `island` is the wire's.
   */
  | { t: 'closing'; session: number; marks: { island: number; vesselId: string; tick: number }[] }
  /** The vessel id of each entry of the key in the frame that follows (`KeyFrame.vesselIds`): the session withholds and ranks by id (`ServerSession.setKeyMembers`). */
  | { t: 'keyMembers'; session: number; ids: string[] }
  /** Input `seq` of the session (the client's own number) was applied at `tick` and is durable. */
  | { t: 'ack'; session: number; seq: number; tick: number; atOnce: boolean }
  /** Input `seq` of the session (the client's own number) was NOT taken by the universe and never will be: the session tells its client at once (`inputDropped`). 'station': it was for a station its hand had left. */
  | { t: 'drop'; session: number; seq: number; reason: 'refused' | 'station' }
  /** The answer to an `enter`, and to an act, a time request, whatever was managed or an exit (the session answers a repeated request from it). */
  | { t: 'entered'; session: number; reqId: number; result: EnteredMessage['result'] }
  | { t: 'cmd'; session: number; cmdId: number; ok: boolean; appliedTick: number | null; reason: string | null; alternative: TimeOffer | null; founded?: string }
  /** A batch of the directory's writes for the store; `inputs`: the pilots' last input numbers (the client's own) whose journal rows it holds, written in its transaction. */
  /** `now`: FLUSH NOW (15.1): an advance behind this batch was destructive between two owners; the writer commits it without waiting for its interval. */
  | { t: 'batch'; batch: StoreBatch; inputs?: SessionInput[]; now?: true }
  /** The answer to `freeze`: every island stands at a tick boundary and is checkpointed; `seq` is the last batch (durable when the store says so). */
  | { t: 'frozen'; seq: number; freezeMs: number; liveTick: number; islands: IslandLine[] }
  /** After `leave`: what is still under way, said when it changes; none: the server may go. */
  | { t: 'underWay'; vessels: UnderWay[] }
  | { t: 'metrics'; metrics: ShardMetrics }
  /** Something was done that the operator may ask about later (`../shard/deeds.ts`): the log has the line already. */
  | { t: 'deed'; event: string; fields: Record<string, unknown> }
  | { t: 'answer'; id: number; data: unknown }
  /** The answer to `sleep`: everything is in the batches up to `seq`; the timer the server is to be back for (its up-time and its kind), and the last public document of the universe, which stands until then, and what the universe holds. */
  | { t: 'slept'; seq: number; upMs: number; wakes: { upMs: number; kind: string } | null; live: LiveAnswer; figures: UniverseFigures }
  /** The other answer to `sleep`: what holds the universe awake. */
  | { t: 'awake'; why: string }
  /** Nobody was there and these would not come to rest: they were put to rest where they are (src/universe/host/forcedRest.ts). */
  | { t: 'forcedRest'; vessels: ForcedRest[] }
  /** The isolate has its library and the ground of the launch bodies: it can take the universe over at once (said once, before any `start` is answered). */
  | { t: 'prepared'; ms: number }
  /** A read of tiles has been under way for this long: said once a second meanwhile. The isolate's thread is alive (its start and its wake stand for the ground they need; a pass does not). */
  | { t: 'waiting'; forMs: number }
  /** The shard cannot go on (an error of its pass): the process logs it and exits without draining. */
  | { t: 'fatal'; error: string };
