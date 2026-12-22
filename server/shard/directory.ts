/**
 * WHAT STANDS BESIDE THE ONE `Universe` (docs/ARCHITECTURE.md 6.2, 15.4, 16.1; the directory seam's stage 5,
 * docs/handoff/universe-directory.md 0.000000000000000.A): the directory's half of a shard's work, and THE DOOR
 * the shard's core (`./core.ts`) speaks to it through.
 *
 *   ONE ISOLATE   `ShardCore` makes a `DirectoryCore` itself and calls it as an object: no message, the calls in
 *                 the order they always had.
 *   TWO THREADS   the `DirectoryCore` stands on the process's main thread with the `Universe`, the shard's core
 *                 with its islands in a worker (`./split.ts`): every call of the door is a call the worker WAITS
 *                 for (`../link/exchange.ts`), so the directory changes only inside a call of the one worker that
 *                 is in its pass (K = 0), and what is said leaves in the order of one isolate.
 *
 * WHAT IS HERE: up-time (`PassTime`: it stands for the length of a pass), the batches on their way to the store
 * and the pilots' input numbers that leave with them, everything a SESSION says to the directory (`connect`,
 * `spawn`, `attach`, `leave`, a time request: none of them is on a host's port), what the directory decided for
 * a session and its documents (`DirectoryDocuments`), THE JOIN of a session's two takes (`TakeJoin`: whoever
 * holds both puts them in order), the frame a session is sent, the public documents and the census. NO RULE OF
 * THE GAME IS HERE and nothing of an island: what reads a host is in the shard's core, where the host stands.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, QUICK_PHRASES, type CensusDocument, type ClockState, type CommandResultMessage, type DurableMessage, type FeedEvent, type IslandDeltaMessage, type IslandKeyMessage, type IslandSlowMessage, type ServerMessage, type TimeRequest, type UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import type { StoredUniverse, UniverseStorage, UniverseTimeSource } from '@/core/contracts/universe';
import type { Vec3 } from '@/core/math/vec3';
import { assembleFrame, encodeMessage, HandleTableOut } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { anchorCraft, expiryOf, sweep, sweepDue } from '@/universe/expiry';
import { CensusBook, clockMessageOf, DirectoryDocuments, nameInfoOf, padsMessageOf, presenceOf, rulesOf, shipIdsOf, shipsOf, TakeJoin, timeResultOf, type FeedLine, type ShipFigures, type StreamTake } from '@/universe/messages';
import type { SpawnAnswer } from '@/universe/pads';
import type { Effect, VehicleFacts } from '@/universe/records';
import { restoreUniverse, Universe } from '@/universe/universe';
import type { SessionInput, StoreBatch } from '../db/store';
import type { HostGone } from '@/universe/hostGone';
import type { CensusAnswer, FromShard, LiveAnswer, LobbyFacts, StatusAnswer } from '../link/messages';
import type { ClosingMark } from './closing';
import { own as ownEntry } from './validate';
import { encodeBounded } from './wireBound';

/** What of a shard's settings the directory's half reads. */
export interface DirectorySettings {
  rulesName: string;
  rulesDoc: UniverseRules | null;
  epochTick: number;
  shipsEveryS: number;
}

/** The rule set of the lobby: a rehearsal's document, a set of the library by name, or the contract's defaults. */
export function rulesOfSettings(defs: DefLibrary, settings: Pick<DirectorySettings, 'rulesName' | 'rulesDoc'>): UniverseRules {
  if (settings.rulesDoc) return settings.rulesDoc;
  const name = settings.rulesName;
  const stated = defs.rules?.[name];
  if (stated) return stated;
  if (name === 'default') return DEFAULT_UNIVERSE_RULES;
  throw new Error(`shard: the library has no rule set "${name}" (data/defs/rules)`);
}

/** Up-time and wall time as the universe reads them: they stand for the length of a pass. */
export class PassTime implements UniverseTimeSource {
  private up = 0;
  private wallNow = 0;
  private base = 0;
  private t0 = 0;
  private stopped: number | null = null;

  constructor(
    private readonly now: () => number,
    private readonly wallClock: () => number,
    /** Told both numbers whenever they are read anew (an isolate in a worker reads them off shared memory). */
    private readonly told: ((upMs: number, wallMs: number) => void) | null = null,
  ) {}

  /** Up-time goes on from `upMs` (0 for a new universe; the store's last batch for a restored one). */
  start(upMs: number): void {
    this.base = upMs;
    this.t0 = this.now();
    this.sync();
  }

  sync(): void {
    if (this.stopped === null) this.up = Math.floor(this.base + (this.now() - this.t0));
    this.wallNow = Math.floor(this.wallClock());
    this.told?.(this.up, this.wallNow);
  }

  /** Up-time stands (a freeze) at what the pass read: the up-time the islands were just brought to. `go` lets it run again from there. */
  stop(): void {
    this.stopped = this.up;
  }

  go(): void {
    if (this.stopped === null) return;
    this.base = this.stopped;
    this.t0 = this.now();
    this.stopped = null;
  }

  upMs(): number {
    return this.up;
  }

  wallMs(): number {
    return this.wallNow;
  }
}

/** The store as the universe sees it beside its writer: a batch waits here for the end of the pass, and the writer says what is durable. */
class BatchStorage implements UniverseStorage {
  durableSeq = 0;
  readonly out: StoreBatch[] = [];
  batches = 0;

  write(batch: StoreBatch): void {
    this.out.push(batch);
    this.batches++;
  }

  read(): never {
    throw new Error('shard: the store is read by the directory role, which hands a shard what it held (`start`)');
  }
}

/** An input an island took: the batch its journal row is in (`at`), the client's own number of it, and what its acknowledgement says (the tick it is applied at; whether the island applied it at once). */
export interface InputRow {
  at: number;
  accountId: string;
  session: string;
  seq: number;
  tick: number;
  atOnce: boolean;
}

/**
 * WHAT THE SHARD'S CORE MADE OF A SESSION'S ISLAND IN ONE PASS, where the host stands (`IslandStream`): the take
 * with every entry's place, the frame, the near tier, the slow values and, once a second, the durable tick and
 * the feed's lines. The directory's side joins it with its own (`DirectoryCore.tell`). Plain data: it crosses a
 * thread as it is.
 */
export interface IslandPart {
  stream: StreamTake;
  /** Vessels of an outcome in the take that are debris or wrecks by their rows and were not said so yet. */
  debris: string[] | null;
  /** The outcomes that ended a following since the last pass (./closing.ts): said to the session before its frame, each a record (request server-persistence-25). */
  closing: ClosingMark[] | null;
  /** The frame of the pass: a key with the ids of its members (and the slot of the session's own vessel when it changed), or a delta. */
  key: { message: IslandKeyMessage; ids: string[]; ownSlot: number | null; ownSlotChanged: boolean } | null;
  delta: IslandDeltaMessage | null;
  /** The near tier's messages of the pass, in order: every new reference orbit, the near band, the far band. */
  near: ServerMessage[];
  slow: IslandSlowMessage | null;
  /** The second's part of the island; null in a pass that is not the session's second. */
  second: { durable: DurableMessage | null; lines: FeedLine[] } | null;
}

/** One session's island part of a pass, for the directory's half to join and say (`DirectoryDoor.tellAll`). */
export interface SessionPart {
  session: number;
  part: IslandPart;
}

/** A session whose account's ships are due with this frame: the rows whose two figures the holder of their vessels makes (`DirectoryDoor.tellShips`). */
export interface ShipsDue {
  session: number;
  ids: string[];
}

/**
 * THE DOOR: every call the shard's core makes on the directory's half. Each is synchronous and takes and gives
 * plain data (it crosses a thread by structured clone). `say`, `inputRow` and `shipsDue` wait for nothing: a
 * core in a worker keeps them and hands them over, in order, at the head of its next call.
 *
 * WHAT A PASS COSTS A CORE IN A WORKER IS ONE CALL (`tellAll`: every session's part at once), and one more for
 * each session whose ships are due (once in `shipsEveryS`, and after a seat changed). The pass's time is read
 * before the pass is handed over and its batches leave when its end is noted (`./split.ts`): neither is a call.
 * (Every session's island part is made before the first session is told. That order waited for the universe's
 * d5c6ee43: until it, making a session's clock message wrote a row of `chain`, which stood unflushed before the
 * next session's `DirectoryDocuments.take` and held that session's clocks and prompts; request
 * universe-directory-31 item 2.)
 */
export interface DirectoryDoor {
  /** Something the shard says: it leaves with the pass's batch (`flushOut`), in the order it was said on either side. */
  say(m: FromShard): void;
  inputRow(row: InputRow): void;
  /** The session's ships are sent with its next second (a seat changed). */
  shipsDue(session: number): void;

  /** The start: what the store held (null: a new universe) and the pilots' last durable input numbers. Up-time goes on from the store's. */
  begin(stored: StoredUniverse | null, inputs: readonly SessionInput[]): void;
  /** The universe is made: new, or restored of what `begin` was handed. */
  makeUniverse(): void;
  /** The islands' stream was made anew (a host replaced another): what the directory kept for the sessions of the old one is dropped with it. */
  streamRenewed(): void;
  restarted(buildChanged: boolean): number;
  liveClock(): ClockState;

  /** A pass begins: up-time and the wall clock are read once and stand for it. */
  beginPass(): void;
  /** Up-time stands from here (a freeze: a drain, a lost database) and runs again. */
  stopTime(reason: 'drain' | 'recovering'): void;
  goTime(): void;

  connect(accountId: string, callsign: string, token: string): void;
  /** The session stands (after the host carried out what `connect` decided): `opened` and its clock are said. */
  opened(session: number, accountId: string, token: string, resume: boolean): void;
  lost(session: number, over: boolean): void;
  spawn(accountId: string, reqId: number, request: SpawnRequest, facts: VehicleFacts): SpawnAnswer;
  cancelSpawn(accountId: string): void;
  attach(accountId: string, vesselId: string, clockId: string | null): ReturnType<Universe['attach']>;
  leave(accountId: string): { ok: boolean; reason?: string };
  abandon(accountId: string, craftId: string): boolean;
  timeRequest(accountId: string, tick: number, request: TimeRequest): ReturnType<Universe['timeRequest']>;
  timeResult(accountId: string, cmdId: number, answer: ReturnType<Universe['timeRequest']>): CommandResultMessage;
  setTarget(accountId: string, vesselId: string | null): void;
  flownTo(accountId: string): void;
  subscribe(session: number, change: { padSites?: readonly string[]; relevantDistance?: number }): void;
  names(session: number, vessels: readonly string[], accounts: readonly string[]): void;
  /** A phrase of `QUICK_PHRASES`, to one pilot or to everybody online (null). */
  quick(session: number, phrase: string, toAccountId: string | null): void;

  /** `materialise`: a craft id of the directory's sequence, and the row standing where the craft that was built for it does. */
  craftId(vehicleId: string): string;
  setState(vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3): void;

  /** The store's last durable batch moved. */
  durable(seq: number): void;
  batchCount(): number;
  /** The end of a pass: the batches leave with the pilots' input numbers they hold (`now`: the last one is marked flush-now), then everything that was said. True when a batch was marked. */
  flushOut(now: boolean): boolean;

  nextDueUpMs(): number | null;
  /**
   * WHAT EVERY SESSION IS SENT OF THIS PASS, in the order given: each one's island part joined with the
   * directory's, its frame assembled and said. It stops at the first session whose account's ships are due and
   * returns the ids of their rows INSTEAD of saying that frame (null: every session is told): the core hands
   * their figures to `tellShips`, which says the frame and goes on with the sessions that wait, to the next
   * such session or the end.
   */
  tellAll(parts: readonly SessionPart[]): ShipsDue | null;
  tellShips(session: number, figures: readonly ShipFigures[]): ShipsDue | null;

  /** The census of a sphere at its bounded cost (null: beyond this pass's one build, ask again next pass). The expiry sweep runs first when it is due. */
  census(soi: string, since: number | null, frozen: boolean): CensusAnswer | null;
  document(what: 'live' | 'status', frozen: boolean): LiveAnswer | StatusAnswer;
  /** The directory's part of the operator's state. */
  state(): Record<string, unknown>;
}

export interface DirectoryDeps {
  defs: DefLibrary;
  settings: DirectorySettings;
  /** A monotonic clock, ms, and the wall clock, ms since the Unix epoch. */
  now: () => number;
  wall: () => number;
  /** One batch of what the shard says (called at most once per pass, and once per answer outside a pass). */
  send: (messages: FromShard[]) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /** Up-time and the wall clock whenever a pass reads them anew, and the store's durable number when it moves: for an isolate that reads them off shared memory. */
  timeTold?: (upMs: number, wallMs: number) => void;
  durableTold?: (seq: number) => void;
  /**
   * THE DIRECTORY OUTLIVES THE HOST OF ITS ISLANDS (it stands on another thread than they do): it then keeps every
   * input an island took until its client was answered (`hostGone`: no sample is left unanswered when the host
   * dies with the answer). Absent or false: the directory ends with its host, and keeps none.
   */
  outlivesHost?: boolean;
}

/** What the directory's half keeps of a session. */
interface Seat {
  n: number;
  accountId: string;
  token: string;
  /** What waits for the session's next frame. */
  out: ServerMessage[];
  /** The pilot clock the gateway's session was last told, as text, and the clocks the session was last sent (own and live). */
  clock: string;
  clocksSent: { own: string; live: string };
  sites: string[];
  relevantDistance: number;
  fullRelevant: boolean;
  shipsDue: boolean;
  shipsAt: number;
}

/** The lines `live.json` carries of the feed ticker (the newest), and how many builds of a sphere's census are kept for deltas. */
const TICKER_LINES = 50;
const CENSUS_KEEP = 64;
/** How long a sphere's census of the second is kept, ms of up-time (13.1: a document is built at most once a second). */
const CENSUS_CACHE_MS = 1000;
/** How many rows of the directory the operator's state shows. */
const ROWS_SHOWN = 200;

export class DirectoryCore implements DirectoryDoor {
  readonly time: PassTime;
  readonly storage = new BatchStorage();
  /** The lobby's rule set (read of the library at the start: `begin`). */
  private rules!: UniverseRules;
  private universe: Universe | null = null;
  private docs: DirectoryDocuments | null = null;
  private joined = new TakeJoin();
  private stored: StoredUniverse | null = null;
  /** Why up-time stands, while it does (the shard's freeze; an isolate that takes over is told). */
  private frozenAs: 'drain' | 'recovering' | null = null;
  private outbox: FromShard[] = [];
  private readonly seats = new Map<number, Seat>();
  private readonly byAccount = new Map<string, Seat>();
  /**
   * The client's own number of the last input of an account whose journal row is durable, with the session
   * (its token) the numbering is of: what a resume retires (`ResumedSeat.lastInputSeq`). It is the store's across
   * a restart: every batch leaves with the numbers of the inputs it holds (`FromShard.batch.inputs`), the
   * directory role writes them in the batch's transaction and hands them back at `start`.
   */
  private readonly lastInput = new Map<string, { session: string; seq: number }>();
  /** Inputs taken by an island and not yet handed to the store: the batch each one's journal row is in (`at`), in order. */
  private inputRows: InputRow[] = [];
  /** The numbers that left beside a batch and are not durable yet. */
  private inputsSent: { at: number; input: SessionInput }[] = [];
  private readonly table = new HandleTableOut();
  /** The lists a session's message was cut to the wire's bound in, and the messages left out of a frame because the wire cannot carry them (`frame`, `./wireBound.ts`). */
  readonly wireBound = { cut: 0, leftOut: 0 };
  /** The public census (13.1), made at the first request for one. */
  private book: CensusBook | null = null;
  /** The newest lines of the feed the directory made for any connected pilot, oldest first: `live.json`'s ticker. */
  private readonly ticker: FeedEvent[] = [];
  /** How many quick phrases were said (a line's id is made of it). */
  private quickSaid = 0;
  /** Public documents answered, and the sweeps that ran before one (6.2) with what they removed. */
  private readonly documents = { asked: 0, sweeps: 0, swept: 0 };
  /** THE CENSUS'S BOUND (`census`): per sphere the snapshot and the deltas of the second; whether this pass has made its one build; and what was built, answered from what was kept, and made to wait a pass. */
  private readonly censusKept = new Map<string, { atUp: number; snapshot: CensusDocument | null; deltas: Map<number, CensusDocument>; unknown: Set<number> }>();
  private censusBuiltInPass = false;
  private readonly censusCounts = { snapshots: 0, deltas: 0, fromKept: 0, waited: 0 };
  /** The sessions of the pass that are not told yet (`tellAll` stopped at one whose ships are due), and how far it came. */
  private untold: readonly SessionPart[] = [];
  private untoldAt = 0;
  /**
   * WHERE THE DIRECTORY OUTLIVES ITS ISLANDS' HOST (`DirectoryDeps.outlivesHost`): every input an island took whose
   * client has been told neither `ack` nor `drop` yet, by session and the client's number (`unanswered`); the
   * numbers told dropped in the pass under way (`droppedInPass`); and, once the host is gone, the
   * acknowledgements of the inputs it took whose journal rows the store holds, each waiting for its batch to be
   * durable (`ownedAcks`), with every number that is answered or will be (`settled`: what is not replayed).
   */
  private readonly unanswered = new Map<number, Map<number, { at: number; tick: number; atOnce: boolean }>>();
  private readonly droppedInPass = new Map<number, Set<number>>();
  private ownedAcks: { at: number; session: number; seq: number; tick: number; atOnce: boolean }[] = [];
  private readonly settled = new Map<number, Set<number>>();
  /** No host stands behind the islands (from `hostGone` to `hostRestored`): the sessions are told what the directory decided, and nothing of an island. */
  private hostless = false;
  /** How many acknowledgements the directory said for a host that was gone. */
  readonly counts = { acksForAGoneHost: 0, passesAlone: 0 };

  constructor(private readonly deps: DirectoryDeps) {
    this.time = new PassTime(deps.now, deps.wall, deps.timeTold ?? null);
  }

  /** The one `Universe` (it stands once `makeUniverse` was called). */
  get u(): Universe {
    if (!this.universe) throw new Error('shard: the directory was asked before its universe was made');
    return this.universe;
  }

  /** Whether the universe stands. */
  get made(): boolean {
    return this.universe !== null;
  }

  /** What the directory decided for the sessions: the stream of the host that carries an effect out says it here (`StreamOptions.told`). */
  effect(e: Effect, at: number): void {
    this.docs!.effect(e, at);
  }

  say(m: FromShard): void {
    this.outbox.push(m);
    if (!this.deps.outlivesHost) return;
    if (m.t === 'ack') this.unanswered.get(m.session)?.delete(m.seq);
    else if (m.t === 'drop') {
      this.unanswered.get(m.session)?.delete(m.seq);
      let dropped = this.droppedInPass.get(m.session);
      if (!dropped) this.droppedInPass.set(m.session, (dropped = new Set()));
      dropped.add(m.seq);
    }
  }

  inputRow(row: InputRow): void {
    this.inputRows.push(row);
    if (!this.deps.outlivesHost) return;
    const seat = this.byAccount.get(row.accountId);
    if (!seat || seat.token !== row.session) return;
    let rows = this.unanswered.get(seat.n);
    if (!rows) this.unanswered.set(seat.n, (rows = new Map()));
    rows.set(row.seq, { at: row.at, tick: row.tick, atOnce: row.atOnce });
  }

  shipsDue(session: number): void {
    const s = this.seats.get(session);
    if (s) s.shipsDue = true;
  }

  // ------------------------------------------------------------------------------------------ the start

  begin(stored: StoredUniverse | null, inputs: readonly SessionInput[]): void {
    for (const i of inputs) this.lastInput.set(i.accountId, { session: i.session, seq: i.seq });
    this.rules = rulesOfSettings(this.deps.defs, this.deps.settings);
    this.stored = stored;
    this.time.start(stored ? stored.upMs : 0);
    if (stored) {
      this.storage.durableSeq = stored.seq;
      this.deps.durableTold?.(stored.seq);
    }
  }

  makeUniverse(): void {
    const defs = this.deps.defs;
    // THE SERVER's DIRECTORY IS A SHARED UNIVERSE's (request server-persistence-24 part 2, released by the universe's F23 at
    // 8b1bf1a3; its hosts are shared since a3a91553): what the rules hold only where a universe is shared is read - today
    // THE RATE CHANGE's LEAD (`time.rateChangeLead`): a change of a clock's rate at or below the physics warp is pending
    // the lead after it is decided (the clock's word states `pending`, each island's `rate` input is queued at its tick
    // and carried with `ahead`), and a decision that takes effect at once withdraws it (src/universe/clockPlan.ts
    // `planClock`). `restoreUniverse` makes the directory from the same deps.
    // ITS HOST WARMS A PAD's GROUND BEFORE A CRAFT IS BUILT ON IT (request universe-directory-45 way (a), the universe's
    // d793d042): a launch books its pad - an interval of its own, before the seat - and waits first in the queue until the
    // host's `warmPad` (the shard's `warmPadGround`) says the ground under it is ready; a restored directory tells its host
    // every booked pad again.
    const deps = { defs, system: createBodySystem(defs), rules: this.rules, time: this.time, storage: this.storage, epochTick: this.deps.settings.epochTick, shared: true, warmsPads: true };
    this.universe = this.stored ? restoreUniverse(deps, this.stored) : new Universe(deps);
    this.stored = null;
    this.docs = new DirectoryDocuments(this.universe);
  }

  streamRenewed(): void {
    this.docs = new DirectoryDocuments(this.u);
    this.joined = new TakeJoin();
  }

  restarted(buildChanged: boolean): number {
    return this.u.restarted(buildChanged);
  }

  /**
   * THE HOST OF THE DIRECTORY'S ISLANDS IS GONE AND THE DIRECTORY LIVES (15.4; the universe's rule,
   * src/universe/hostGone.ts): called where the directory stands when the isolate has ended and the universe was
   * told (`gone`: what `DirectoryEndpoint.hostGone` answered: the islands fenced and held, their pilots on a
   * clock of their own that stands), before another isolate restores them. Returns what that isolate is told to
   * restore, and whether the universe stood frozen.
   *   - THE PILOTS OF THE HELD ISLANDS ARE TOLD THEIR CLOCK, which stands with its held text
   *     (`DirectoryDocuments.hostGone`: a decision of the directory, it leaves when its batch is durable), and
   *     from here the sessions are told by the directory alone (`passAlone`);
   *   - what the dead isolate's core had said and the batches the directory had made before it ended LEAVE NOW:
   *     they are true of the directory as it stands, and the store is read after them;
   *   - THE INPUTS THE DEAD HOST TOOK AND ANSWERED NOBODY FOR (`lostAfter`: the last batch that holds rows of its
   *     journals): one whose journal row is in a batch IS IN THE ISLAND THAT COMES BACK, and its acknowledgement
   *     is the directory's to say when that batch is durable (`ownedAcks`: written, then told, as the dead core's
   *     gate held it); one whose row is in no batch is not, and is flown again from the frame that carried it
   *     (`replays`) or told dropped by the host that then refuses it. The numbers of the rows that are in no
   *     batch leave with none.
   */
  hostGone(gone: HostGone, lostAfter: number): { islands: string[]; frozen: 'drain' | 'recovering' | null } {
    this.docs!.hostGone(gone);
    this.hostless = true;
    // (The sessions whose island part the dead core had handed over and that waited behind one whose ships' figures
    // it never made are told nothing of that pass: the island comes back whole, and what the directory decided
    // for them was not taken yet.)
    this.untold = [];
    this.untoldAt = 0;
    this.settled.clear();
    const settle = (session: number, seq: number): void => {
      let seqs = this.settled.get(session);
      if (!seqs) this.settled.set(session, (seqs = new Set()));
      seqs.add(seq);
    };
    for (const [session, rows] of this.unanswered) {
      for (const [seq, r] of rows) {
        if (r.at > lostAfter) continue;
        this.ownedAcks.push({ at: r.at, session, seq, tick: r.tick, atOnce: r.atOnce });
        settle(session, seq);
      }
    }
    this.ownedAcks.sort((a, b) => a.at - b.at || a.session - b.session || a.seq - b.seq);
    for (const [session, seqs] of this.droppedInPass) for (const seq of seqs) settle(session, seq);
    this.unanswered.clear();
    this.inputRows = this.inputRows.filter((r) => r.at <= lostAfter);
    this.flushOut(false);
    this.inputRows = [];
    return { islands: [...gone.held.map((g) => g.islandId), ...gone.closed], frozen: this.frozenAs };
  }

  /** Whether a sample a dead host was handed is flown again: not one that was told dropped in the pass it died in, nor one that is in the island that comes back (`hostGone`). */
  replays(session: number, seq: number): boolean {
    return this.settled.get(session)?.has(seq) !== true;
  }

  /** The acknowledgements of a dead host's inputs whose batch is durable are said (`hostGone`). */
  private sayOwnedAcks(): void {
    const durable = this.storage.durableSeq;
    let n = 0;
    while (n < this.ownedAcks.length && this.ownedAcks[n]!.at <= durable) n++;
    for (const a of this.ownedAcks.splice(0, n)) {
      // (A session that is gone since is told nothing.)
      if (!this.seats.has(a.session)) continue;
      this.counts.acksForAGoneHost++;
      this.outbox.push({ t: 'ack', session: a.session, seq: a.seq, tick: a.tick, atOnce: a.atOnce });
    }
  }

  /**
   * A PASS WITH NO HOST (from `hostGone` to `hostRestored`; `HostMessages.take` of a stream that is hostless):
   * every session is handed what the directory decided for it and may be told (a held pilot's clock, which
   * stands, when its batch is durable), and nothing of an island: no frame, no near tier, no feed. The pilot's
   * clock as the gateway's session measures stamps on it is said when she was told another.
   */
  passAlone(): void {
    if (!this.hostless) throw new Error('shard: a pass without a host was asked of a directory whose islands have one');
    this.beginPass();
    this.counts.passesAlone++;
    this.sayOwnedAcks();
    const u = this.u;
    for (const s of this.seats.values()) {
      const decided = this.docs!.take(s.accountId);
      let own: ClockState | null = null;
      let live: ClockState | null = null;
      for (const m of this.joined.join(s.accountId, { pass: decided.pass, at: 0, entries: [] }, decided)) {
        if (m.type === 'inputAck') continue;
        if (m.type === 'clock') {
          s.clocksSent[m.role] = JSON.stringify(m.clock);
          if (m.role === 'own') own = m.clock;
          else live = m.clock;
        }
        if (m.type === 'seatResult') s.shipsDue = true;
        s.out.push(m);
      }
      const told = u.pilots.get(s.accountId)?.clockId ? own : live;
      if (told) {
        const text = JSON.stringify(told);
        if (text !== s.clock) {
          s.clock = text;
          this.say({ t: 'clock', session: s.n, clock: told });
        }
      }
      this.frame(s);
    }
    this.flushOut(false);
  }

  /**
   * ANOTHER HOST HAS THE ISLANDS (it restored them from the store's state `storedSeq`): its stream numbers what it
   * says from zero, and what the documents and the join hold for the sessions is placed before all of it
   * (`DirectoryDocuments.restarted`, `TakeJoin.restarted`: what a session was told of a batch after `storedSeq` is
   * of a flight that is flown again).
   */
  hostRestored(storedSeq: number): void {
    this.docs!.restarted();
    this.joined.restarted(storedSeq);
    this.hostless = false;
    this.settled.clear();
  }

  /** THE STORE HOLDS EVERY BATCH THE DIRECTORY HANDED IT (the universe's condition for reading it after a host is gone: a batch that is not durable yet holds rows of the dead host's journals). */
  get storeHoldsAll(): boolean {
    return this.storage.durableSeq === this.u.batchState.batchSeq;
  }

  /** The sessions that stand. */
  standing(): { session: number; accountId: string; token: string }[] {
    return [...this.seats.values()].map((s) => ({ session: s.n, accountId: s.accountId, token: s.token }));
  }

  /** Whether the directory's half holds the session (its `opened` was said). */
  hasSeat(session: number): boolean {
    return this.seats.has(session);
  }

  liveClock(): ClockState {
    return clockMessageOf(this.u, '', 'live')!.clock;
  }

  // ------------------------------------------------------------------------------------------- the time

  beginPass(): void {
    this.time.sync();
    this.censusBuiltInPass = false;
    if (this.droppedInPass.size > 0) this.droppedInPass.clear();
  }

  stopTime(reason: 'drain' | 'recovering'): void {
    this.time.stop();
    this.frozenAs = reason;
  }

  goTime(): void {
    this.time.go();
    this.frozenAs = null;
  }

  // ---------------------------------------------------------------------------------------- sessions

  private clockOf(accountId: string): ClockState {
    return (clockMessageOf(this.u, accountId, 'own') ?? clockMessageOf(this.u, accountId, 'live'))!.clock;
  }

  connect(accountId: string, callsign: string, token: string): void {
    // (A second session of the account takes the first over; a resume is the same session's socket back.)
    this.u.connect(accountId, callsign, token);
  }

  opened(session: number, accountId: string, token: string, resume: boolean): void {
    const u = this.u;
    const old = this.byAccount.get(accountId);
    if (old) {
      this.seats.delete(old.n);
      this.unanswered.delete(old.n);
    }
    const pilot = u.pilots.get(accountId)!;
    const s: Seat = { n: session, accountId, token, out: [], clock: '', clocksSent: { own: '', live: '' }, sites: [], relevantDistance: this.rules.limits.relevantDistance, fullRelevant: true, shipsDue: true, shipsAt: 0 };
    this.seats.set(s.n, s);
    this.byAccount.set(accountId, s);
    const q = u.queue.find((e) => e.accountId === accountId);
    // (What a waiting request was last told; the directory states its place again, with the reason of a longer wait, now that the socket is back.)
    const queued = q ? { reqId: q.reqId, position: q.toldPosition, etaSeconds: Math.max(0, Math.round((q.toldReadyUpMs - this.time.upMs()) / 1000)), serverMs: this.time.wallMs(), padClass: q.padClass, reason: null } : null;
    const clock = this.clockOf(accountId);
    s.clock = JSON.stringify(clock);
    // (The numbering is the session's: a number of another session of the account retires nothing.)
    const last = this.lastInput.get(accountId);
    this.say({ t: 'opened', session, ok: true, liveClock: clockMessageOf(u, accountId, 'live')!.clock, upMs: this.time.upMs(), seat: { vesselId: pilot.vesselId, queued, clockId: pilot.clockId, relevantSeq: null, lastInputSeq: resume && last && last.session === token ? last.seq : 0 } });
    this.say({ t: 'clock', session, clock });
    if (!resume) this.lastInput.delete(accountId);
    s.out.push(rulesOf(u));
  }

  lost(session: number, over: boolean): void {
    const s = this.seats.get(session);
    if (!s) return;
    this.seats.delete(session);
    this.unanswered.delete(session);
    if (this.byAccount.get(s.accountId) === s) this.byAccount.delete(s.accountId);
    if (over) return;
    // Declared at once (U16; D84, D89): the latches and the grace begin, a waiting launch request is passed over.
    this.u.socketLost(s.accountId);
  }

  spawn(accountId: string, reqId: number, request: SpawnRequest, facts: VehicleFacts): SpawnAnswer {
    return this.u.spawn(accountId, reqId, request, facts);
  }

  cancelSpawn(accountId: string): void {
    this.u.cancelSpawn(accountId);
  }

  attach(accountId: string, vesselId: string, clockId: string | null): ReturnType<Universe['attach']> {
    return this.u.attach(accountId, vesselId, clockId);
  }

  leave(accountId: string): { ok: boolean; reason?: string } {
    return this.u.leave(accountId);
  }

  abandon(accountId: string, craftId: string): boolean {
    return this.u.abandon(accountId, craftId);
  }

  timeRequest(accountId: string, tick: number, request: TimeRequest): ReturnType<Universe['timeRequest']> {
    return this.u.timeRequest(accountId, tick, request);
  }

  timeResult(accountId: string, cmdId: number, answer: ReturnType<Universe['timeRequest']>): CommandResultMessage {
    return timeResultOf(this.u, accountId, cmdId, answer);
  }

  setTarget(accountId: string, vesselId: string | null): void {
    this.u.setTarget(accountId, vesselId);
  }

  flownTo(accountId: string): void {
    this.u.flownTo(accountId);
  }

  subscribe(session: number, change: { padSites?: readonly string[]; relevantDistance?: number }): void {
    const s = this.seats.get(session);
    if (!s) return;
    if (change.padSites !== undefined) s.sites = [...change.padSites];
    if (change.relevantDistance !== undefined) s.relevantDistance = change.relevantDistance;
  }

  names(session: number, vessels: readonly string[], accounts: readonly string[]): void {
    this.seats.get(session)?.out.push(nameInfoOf(this.u, vessels, accounts));
  }

  quick(session: number, phrase: string, toAccountId: string | null): void {
    const from = this.seats.get(session);
    if (!from) return;
    const to = toAccountId === null ? null : this.byAccount.get(toAccountId);
    if (to === undefined) {
      from.out.push({ type: 'notice', kind: 'info', text: 'That pilot is not online.', untilUpMs: null });
      return;
    }
    const callsign = this.u.callsignOf(from.accountId);
    const vesselId = this.u.pilots.get(from.accountId)?.vesselId ?? null;
    const wallMs = Math.round(this.time.wallMs());
    const line: FeedEvent = { id: `quick-${wallMs}-${++this.quickSaid}`, wallMs, tick: Math.floor(this.u.liveTick()), kind: 'quick', text: QUICK_PHRASES[phrase]!, vesselIds: vesselId === null ? [] : [vesselId], callsigns: [callsign], provisional: false };
    // (The sender hears it too: that is how it knows the phrase was said.)
    for (const s of this.seats.values()) if (to === null || s === to || s === from) s.out.push({ type: 'feed', events: [line] });
  }

  craftId(vehicleId: string): string {
    return this.u.craftIds.next(vehicleId);
  }

  setState(vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3): void {
    const rec = this.u.vessels.get(vesselId);
    if (!rec) throw new Error(`shard: a host built the craft of row "${vesselId}", which the directory does not hold`);
    this.u.setState(rec, tick, bodyId, landed, r, v);
  }

  // ------------------------------------------------------------------------------------------ the store

  durable(seq: number): void {
    if (seq <= this.storage.durableSeq) return;
    this.storage.durableSeq = seq;
    this.deps.durableTold?.(seq);
  }

  batchCount(): number {
    return this.storage.batches;
  }

  /** The pilots' newest input numbers among the inputs whose journal rows are in the batches up to `seq` (and have not left yet). */
  private inputsUpTo(seq: number): SessionInput[] {
    let n = 0;
    const newest = new Map<string, SessionInput>();
    while (n < this.inputRows.length && this.inputRows[n]!.at <= seq) {
      const r = this.inputRows[n++]!;
      const have = newest.get(r.accountId);
      if (!have || have.session !== r.session || r.seq > have.seq) newest.set(r.accountId, { accountId: r.accountId, session: r.session, seq: r.seq });
    }
    if (n > 0) this.inputRows.splice(0, n);
    return [...newest.values()];
  }

  flushOut(now: boolean): boolean {
    // The input numbers whose batch is durable are what a resume retires from here (whether or not the session
    // still stands): of the numbers that left with the passes before this one.
    {
      const durable = this.storage.durableSeq;
      let n = 0;
      while (n < this.inputsSent.length && this.inputsSent[n]!.at <= durable) {
        const i = this.inputsSent[n++]!.input;
        const have = this.lastInput.get(i.accountId);
        // (A new session of the account since: its numbering is another, and what it retires is its own.)
        const open = this.byAccount.get(i.accountId);
        if (open && open.token !== i.session) continue;
        if (!have || have.session !== i.session || i.seq > have.seq) this.lastInput.set(i.accountId, { session: i.session, seq: i.seq });
      }
      if (n > 0) this.inputsSent.splice(0, n);
    }
    // (What a host that is gone took and never answered for, once its batch is durable: `hostGone`.)
    if (this.ownedAcks.length > 0) this.sayOwnedAcks();
    const batches = this.storage.out.splice(0);
    let marked = false;
    for (const [k, batch] of batches.entries()) {
      const inputs = this.inputsUpTo(batch.seq);
      for (const input of inputs) this.inputsSent.push({ at: batch.seq, input });
      const last = now && k === batches.length - 1;
      if (last) marked = true;
      this.outbox.push({ t: 'batch', batch, ...(inputs.length > 0 ? { inputs } : {}), ...(last ? { now: true as const } : {}) });
    }
    if (this.outbox.length > 0) {
      const out = this.outbox;
      this.outbox = [];
      this.deps.send(out);
    }
    return marked;
  }

  // ------------------------------------------------------------------------------------------- a pass

  /** Whether the expiry sweep is due (a core beside this directory asks before it runs one in a pass; a core in a worker asks its port, whose status says the same). */
  sweepDue(): boolean {
    return sweepDue(this.u);
  }

  nextDueUpMs(): number | null {
    return this.u.nextDueUpMs();
  }

  tellAll(parts: readonly SessionPart[]): ShipsDue | null {
    this.untold = parts;
    this.untoldAt = 0;
    return this.tellOn();
  }

  /** The sessions that wait are told, in order, up to the first whose ships are due. */
  private tellOn(): ShipsDue | null {
    while (this.untoldAt < this.untold.length) {
      const p = this.untold[this.untoldAt++]!;
      const ids = this.tellOne(p.session, p.part);
      if (ids !== null) return { session: p.session, ids };
    }
    this.untold = [];
    this.untoldAt = 0;
    return null;
  }

  /**
   * What one session is sent of this pass: the island's part joined with the directory's, the frame assembled
   * and said. When the account's ships are due it returns the ids of their rows INSTEAD of saying the frame
   * (`tellShips` says it).
   */
  private tellOne(session: number, part: IslandPart): string[] | null {
    const s = this.seats.get(session);
    if (!s) throw new Error(`shard: session ${session} is told of its island and the directory holds no such session`);
    const u = this.u;
    const out = s.out;
    for (const m of this.joined.join(s.accountId, part.stream, this.docs!.take(s.accountId, part.stream))) {
      // (The acknowledgements of the pilot's inputs are the shard's own, in the client's numbers.)
      if (m.type === 'inputAck') continue;
      if (m.type === 'clock') s.clocksSent[m.role] = JSON.stringify(m.clock);
      if (m.type === 'seatResult') s.shipsDue = true;
      out.push(m);
    }
    if (part.debris !== null) this.say({ t: 'debris', session, ids: part.debris });
    // (The outcomes that ended a following, said before the frame that may carry them: each is a record.)
    if (part.closing !== null) this.say({ t: 'closing', session, marks: part.closing });
    // The clocks as they stand, when the session was last sent another (the end of the resume window moves the
    // live clock's schedule without an effect of its own): a client stamps by them, so it is told at once.
    // (EVERY SESSION, EVERY PASS: each of the two messages is made once here and its clock put into text once, for
    // the session's two clocks and for the gateway's below. Making a document writes nothing since the universe's
    // d5c6ee43, `UniverseCore.reading`: until it the own clock's message wrote a row of `chain` behind every
    // flying session's pass.)
    const own = clockMessageOf(u, s.accountId, 'own');
    const live = clockMessageOf(u, s.accountId, 'live')!;
    const ownText = own ? JSON.stringify(own.clock) : null;
    const liveText = JSON.stringify(live.clock);
    if (own && ownText !== s.clocksSent.own) {
      s.clocksSent.own = ownText!;
      out.push(own);
    }
    if (liveText !== s.clocksSent.live) {
      s.clocksSent.live = liveText;
      out.push(live);
    }
    // The pilot's clock as the gateway's session measures stamps on it: its own, else the live one.
    {
      const text = ownText ?? liveText;
      if (text !== s.clock) {
        s.clock = text;
        this.say({ t: 'clock', session, clock: (own ?? live).clock });
      }
    }
    if (part.key) {
      if (part.key.ownSlotChanged) this.say({ t: 'ownSlot', session, slot: part.key.ownSlot });
      // (The key's members by id, said before the frame that carries it: the session withholds the poses of
      // a member whose outcome it has not sent BY THE MEMBER'S ID, read off this key; request server-persistence-8.)
      this.say({ t: 'keyMembers', session, ids: part.key.ids });
      out.push(part.key.message);
    } else if (part.delta) out.push(part.delta);
    for (const m of part.near) out.push(m);
    if (part.slow) out.push(part.slow);
    if (part.second) {
      if (part.second.durable) out.push(part.second.durable);
      const relevant = this.docs!.relevant(s.accountId, s.relevantDistance, s.fullRelevant);
      s.fullRelevant = false;
      if (relevant) out.push(relevant);
      if (s.sites.length > 0) out.push(padsMessageOf(u, s.sites.filter((id) => ownEntry(this.deps.defs.sites, id) !== undefined)));
      // The feed ticker's lines the directory made for this pilot since the last second; the newest of anybody's are `live.json`'s.
      const feed = this.docs!.feedOf(part.second.lines);
      if (feed) {
        out.push(feed);
        for (const line of feed.events) if (!this.ticker.some((t) => t.id === line.id)) this.ticker.push(line);
        if (this.ticker.length > TICKER_LINES) this.ticker.splice(0, this.ticker.length - TICKER_LINES);
      }
      // The account's ships: after every change of a seat, and at the deployment's interval while it is connected (My Ships states the orbit).
      if (s.shipsDue || this.time.upMs() - s.shipsAt >= this.deps.settings.shipsEveryS * 1000) {
        s.shipsDue = false;
        s.shipsAt = this.time.upMs();
        // (The two figures of a ship that only the holder of its vessel has are made where the host stands.)
        return shipIdsOf(u, s.accountId);
      }
    }
    this.frame(s);
    return null;
  }

  tellShips(session: number, figures: readonly ShipFigures[]): ShipsDue | null {
    const s = this.seats.get(session);
    if (!s) throw new Error(`shard: session ${session} is told its ships and the directory holds no such session`);
    s.out.push(shipsOf(this.u, s.accountId, figures));
    this.frame(s);
    return this.tellOn();
  }

  /**
   * What waits for the session leaves as one frame of the wire codec (a `handles` message of the link's table first
   * when it grew). WHATEVER ITS CONTENT (`./wireBound.ts`): a list longer than the wire carries is cut to its bound, a
   * message the wire cannot carry otherwise is left out; each is logged (`wire-bound`) and counted (`wireBound`), and
   * the pass goes on.
   */
  private frame(s: Seat): void {
    const out = s.out;
    if (out.length === 0) return;
    const records: Uint8Array[] = [];
    for (const m of out) {
      const r = encodeBounded(m, this.table);
      if (r.cut.length > 0 || r.record === null) {
        this.wireBound.cut += r.cut.length;
        if (r.record === null) this.wireBound.leftOut++;
        this.deps.log('wire-bound', { session: s.n, type: m.type, cut: r.cut, leftOut: r.record === null ? r.error : null });
      }
      if (r.record !== null) records.push(r.record);
    }
    const handles = this.table.takePending();
    s.out = [];
    if (records.length === 0 && !handles) return;
    this.say({ t: 'server', session: s.n, frame: assembleFrame(handles ? [encodeMessage(handles), ...records] : records) });
  }

  // -------------------------------------------------------------------------- documents and the operator

  /**
   * THE CENSUS OF A SPHERE, AT A BOUNDED COST TO THE THREAD THAT BUILDS IT (review 1, finding 7: a build walks the
   * rows of its sphere, and one was made for every distinct base a reader named: at the lobby's object cap 75 ms
   * each, 2.3 ms at 2,000 rows, by the review's bench of the universe's `CensusBook` on this host).
   *
   *   - ONE SNAPSHOT A SECOND PER SPHERE, whatever is asked: the snapshot of the second is kept, and a request
   *     without a base, with a base the book no longer keeps, or beyond the pass's budget is answered by it (a
   *     snapshot is always a valid answer to a delta's question: 13.1);
   *   - A DELTA of a base is built once a second per sphere and base;
   *   - AT MOST ONE BUILD A PASS (a control tick): a request that needs a second one, with no snapshot of the
   *     second to answer it, waits for the next pass (null here: the caller asks again then).
   *
   * So THE WORST FRAME a census can cause is one snapshot build: 75 ms at the object cap in ONE sphere, once a
   * second per sphere somebody asks for; a delta's look at the cap is 10 ms, at most one a control tick. Shorter
   * needs the book itself to keep its sphere between looks: the universe's (said in the hand-off).
   */
  census(soi: string, since: number | null, frozen: boolean): CensusAnswer | null {
    // (The expiry sweep before the first document, then the census at its bounded cost.)
    this.sweepBeforeDocument('census', frozen);
    const answer = this.censusOf(soi, since);
    if (answer !== null) this.documents.asked++;
    return answer;
  }

  private censusOf(soi: string, since: number | null): CensusAnswer | null {
    // (A name over the wire is looked up among the library's own bodies, never its table's prototype: review 2's finding 1 -
    // `/census/constructor` was a 200 with an empty snapshot of a sphere that does not exist.)
    if (ownEntry(this.deps.defs.bodies, soi) === undefined) return { document: null, kept: null };
    this.book ??= new CensusBook(this.u, 0, CENSUS_KEEP);
    const up = this.time.upMs();
    let c = this.censusKept.get(soi);
    if (!c || up - c.atUp >= CENSUS_CACHE_MS || up < c.atUp) this.censusKept.set(soi, (c = { atUp: up, snapshot: null, deltas: new Map(), unknown: new Set() }));
    const answer = (document: CensusDocument): CensusAnswer => ({ document, kept: { from: Math.max(0, document.seq - CENSUS_KEEP), to: document.seq } });
    if (since !== null && !c.unknown.has(since)) {
      const have = c.deltas.get(since);
      if (have) {
        this.censusCounts.fromKept++;
        return answer(have);
      }
      if (!this.censusBuiltInPass) {
        this.censusBuiltInPass = true;
        const delta = this.book.delta(soi, since);
        if (delta) {
          this.censusCounts.deltas++;
          c.deltas.set(since, delta);
          return answer(delta);
        }
        c.unknown.add(since);
      }
    }
    if (c.snapshot) {
      this.censusCounts.fromKept++;
      return answer(c.snapshot);
    }
    if (this.censusBuiltInPass) {
      this.censusCounts.waited++;
      return null;
    }
    this.censusBuiltInPass = true;
    this.censusCounts.snapshots++;
    c.snapshot = this.book.snapshot(soi);
    return answer(c.snapshot);
  }

  /** THE EXPIRY SWEEP BEFORE A DOCUMENT, when it is due (6.2): what it removed leaves with a batch of its own. Returns how many rows it removed. */
  private sweepBeforeDocument(what: string, frozen: boolean): number {
    const u = this.u;
    if (frozen || !sweepDue(u)) return 0;
    const report = sweep(u);
    const sweptNow = report.removed.length + report.accountsDeleted.length;
    this.documents.sweeps++;
    this.documents.swept += sweptNow;
    u.flush();
    if (sweptNow > 0 || report.lapsed.length > 0 || report.pressured.length > 0) this.deps.log('sweep-before-document', { what, removed: report.removed, lapsed: report.lapsed, pressured: report.pressured.length, accountsDeleted: report.accountsDeleted.length });
    return sweptNow;
  }

  /**
   * A PUBLIC DOCUMENT FOR THE PUBLISHER (13.1), built when it is asked for. THE EXPIRY SWEEP RUNS FIRST when it is
   * due (6.2: "skipped while no session is open and no document is requested and runs first, before the answer,
   * when the next request arrives"), and what it decided leaves with a batch of its own. THE DOCUMENTS READ THE
   * DIRECTORY'S ROWS, the pads' timetables and committed coasts, never a surface: a request does not wake the
   * terrain, a menu left open does not keep a shard from resting, and no host is asked.
   */
  document(what: 'live' | 'status', frozen: boolean): LiveAnswer | StatusAnswer {
    const u = this.u;
    this.documents.asked++;
    const sweptNow = this.sweepBeforeDocument(what, frozen);
    const presence = presenceOf(u);
    let shipsSaved = 0;
    let stations = 0;
    for (const rec of u.vessels.values()) {
      if (rec.status === 'tombstone') continue;
      for (const c of rec.crafts) {
        if (c.ownerId === null || !c.command) continue;
        shipsSaved++;
        if (c.station) stations++;
      }
    }
    const lobby: LobbyFacts = { online: presence.online, flying: presence.flying, queued: presence.queued, shipsSaved, stations, liveTick: u.liveTick(), rulesId: u.rules.id, rulesVersion: u.rules.version, passive: u.passiveCount, objectCap: u.rules.expiry.lobbyObjectCap, pressureStart: u.rules.expiry.pressureStart, sweptNow };
    if (what === 'status') return { lobby };
    return { summary: presence, feed: this.ticker.slice(), pads: padsMessageOf(u, Object.keys(this.deps.defs.sites).sort()).pads, lobby };
  }

  state(): Record<string, unknown> {
    const u = this.u;
    return {
      documents: { ...this.documents },
      census: { ...this.censusCounts },
      passive: u.passiveCount,
      // (The rows that are not tombstones, with what the expiry rules look at: an operator's and a suite's reading; the first `ROWS_SHOWN` by id.)
      rows: [...u.vessels.values()]
        .filter((rec) => rec.status !== 'tombstone')
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, ROWS_SHOWN)
        .map((rec) => ({ id: rec.id, kind: rec.kind, status: rec.status, clockId: rec.clockId, islandId: rec.islandId, pad: rec.pad ?? null, anchor: rec.crafts.length > 1 ? anchorCraft(u, rec)?.craftId ?? null : null, expiry: expiryOf(u, rec), crafts: rec.crafts.map((c) => ({ craftId: c.craftId, ownerId: c.ownerId, name: c.name, command: c.command })) })),
      upMs: this.time.upMs(),
      liveTick: u.liveTick(),
      nextDueUpMs: u.nextDueUpMs(),
      vessels: u.vessels.size,
      pilots: [...u.pilots.values()].map((p) => ({ accountId: p.accountId, connected: p.connected, vesselId: p.vesselId, clockId: p.clockId })),
      writeSeq: u.writeSeq,
      durableSeq: this.storage.durableSeq,
    };
  }
}
