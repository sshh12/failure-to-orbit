/**
 * WHAT STANDS BESIDE THE ONE `Universe`: the directory's half of a shard's work, and THE DOOR
 * the shard's core (`./core.ts`) speaks to it through.
 *
 * `ShardCore` makes a `DirectoryCore` and calls it as an object.
 *
 * WHAT IS HERE: up-time (`PassTime`: it stands for the length of a pass), the batches on their way to the store
 * and the pilots' input numbers that leave with them, everything a SESSION says to the directory (`connect`,
 * `spawn`, `attach`, `leave`, a time request: none of them is on a host's port), what the directory decided for
 * a session and its documents (`DirectoryDocuments`), THE JOIN of a session's two takes (`TakeJoin`: whoever
 * holds both puts them in order), the frame a session is sent, the public documents and the census. NO RULE OF
 * THE GAME IS HERE and nothing of an island: what reads a host is in the shard's core, where the host stands.
 */
import { isDeepStrictEqual } from 'node:util';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, QUICK_PHRASES, type ClockMessage, type ClockState, type CommandResultMessage, type FeedEvent, type TimeRequest, type UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import type { StoredUniverse, UniverseStorage, UniverseTimeSource } from '@/core/contracts/universe';
import type { View } from '@/core/contracts/view';
import type { CensusDocument, EnteredMessage, ServerMessage } from '@/core/contracts/wire';
import type { Vec3 } from '@/core/math/vec3';
import { assembleFrame, encodeMessage, HandleTableOut } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import type { Edited } from '@/universe/access';
import { anchorCraft, expiryOf, sweep, sweepDue } from '@/universe/keep';
import type { AwaitGround, AwaitPad, WayIn } from '@/universe/enter';
import { isCraft, isStructure } from '@/universe/kinds';
import type { OwnerAsk } from '@/universe/manage';
import { OWN_DOCUMENTS } from '@/universe/persist';
import type { PrepareAnswer, PrepareRequest } from '@/universe/prepared';
import { CensusBook, clockMessageOf, DirectoryDocuments, enteredOf, nameInfoOf, padsMessageOf, presenceOf, resumedOf, rulesOf, shipIdsOf, shipsOf, TakeJoin, timeResultOf, whereNow, type FeedLine, type ShipFigures, type StreamTake } from '@/universe/messages';
import { LobbyNews } from '@/universe/news';
import type { SpawnAnswer } from '@/universe/pads';
import { pilotFactsOf, type PilotFacts } from '@/universe/pilotList';
import type { Effect, VehicleFacts } from '@/universe/records';
import { eyeOfView, type Eye } from '@/universe/rosterKeeper';
import { awaited, type GroundDue } from '@/universe/stands';
import { restoreUniverse, Universe } from '@/universe/universe';
import type { SessionInput, StoreBatch } from '../db/store';
import type { CensusAnswer, FromShard, LiveAnswer, LobbyFacts, StatusAnswer } from '../link/messages';
import type { ClosingMark } from './closing';
import { CrewsOut } from './out/crews';
import { DocumentsOut } from './out/documents';
import type { KeyMembers } from './out/island';
import type { ShardSession } from './out/out';
import { PeopleOut } from './out/people';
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

  /** Up-time at this instant, however long the pass has taken: what the process sets its own clock by. */
  instantMs(): number {
    return this.stopped ?? Math.floor(this.base + (this.now() - this.t0));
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

/** An input an island took: the batch its journal row is in (`at`) and the client's own number of it. */
export interface InputRow {
  at: number;
  accountId: string;
  session: string;
  seq: number;
}

/**
 * WHAT THE SHARD'S CORE MADE OF A SESSION'S ISLAND IN ONE PASS, where the host stands (`IslandStream`): the take
 * with every entry's place, what the parts of ./out made of it and, once a second,
 * the feed's lines. The directory's side joins it with its own (`DirectoryCore.tell`).
 */
export interface IslandPart {
  stream: StreamTake;
  /** Vessels of an outcome in the take that are debris or wrecks by their rows and were not said so yet. */
  debris: string[] | null;
  /** The outcomes that ended a following since the last pass (./closing.ts): said to the session before its frame, each a record. */
  closing: ClosingMark[] | null;
  /** What the gateway's session is told of the key among `messages`; null when there is none. */
  members: KeyMembers | null;
  /** What the parts of ./out said of the island, in order. */
  messages: ServerMessage[];
  /** The clock of what the session looks at with nobody of its own there; null: none. */
  viewed: string | null;
  /** The feed's lines, once a second; null between. */
  lines: FeedLine[] | null;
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

/** The door: every call the shard's core makes on the directory's half. */
export interface DirectoryDoor {
  /** Something the shard says: it leaves with the pass's batch (`flushOut`), in the order it was said on either side. */
  say(m: FromShard): void;
  inputRow(row: InputRow): void;
  /** The session's ships are sent with its next second (a seat changed). */
  shipsDue(session: number): void;

  /** The start: what the store held (null: a new universe) and the pilots' last durable input numbers. Up-time goes on from the store's, or from `upMs` where it never stood. */
  begin(stored: StoredUniverse | null, inputs: readonly SessionInput[], upMs?: number): void;
  /** The universe is made: new, or restored of what `begin` was handed. */
  makeUniverse(): void;
  restarted(buildChanged: boolean): number;
  liveClock(): ClockState;

  /** A pass begins: up-time and the wall clock are read once and stand for it. */
  beginPass(): void;
  /** Up-time stands from here (a freeze: a drain, a lost database) and runs again. */
  stopTime(): void;
  goTime(): void;

  connect(accountId: string, callsign: string, token: string): void;
  /** The session stands (after the host carried out what `connect` decided): `opened` and its clock are said. */
  opened(session: number, accountId: string, token: string, resume: boolean): void;
  /** Somebody looks on (`ShardSession.watches`): `opened` is said, and nothing of the universe knows of them. */
  watches(s: ShardSession): void;
  lost(session: number, over: boolean): void;
  spawn(accountId: string, reqId: number, request: SpawnRequest, facts: VehicleFacts): SpawnAnswer;
  cancelSpawn(accountId: string): void;
  /** Every way in but a launch, answered as its sender is told; `wait`: asked again when the ground there is in. */
  enter(accountId: string, request: WayIn, padReady?: boolean): EnteredMessage['result'] | AwaitGround | AwaitPad;
  leave(accountId: string): { ok: boolean; reason?: string };
  abandon(accountId: string, craftId: string, scrap: boolean): boolean;
  prepare(accountId: string, request: PrepareRequest, facts: VehicleFacts): PrepareAnswer;
  /** Whose a thing is, who may use it, who is in a crew. */
  manage(accountId: string, ask: OwnerAsk): Edited;
  /** Where a session looks from: nothing of the world's comes or goes there. */
  looks(session: number, view: View): void;
  /** The world's things are put away and the strips cleared, when that is due (null: it is not). The ground it needs to go on comes back. */
  tendThings(): GroundDue[] | null;
  /** Every site stands its own vehicles on their pads (after the host stands). */
  tendStanding(): void;
  timeRequest(accountId: string, tick: number, request: TimeRequest): ReturnType<Universe['timeRequest']>;
  timeResult(accountId: string, cmdId: number, answer: ReturnType<Universe['timeRequest']>): CommandResultMessage;
  /** How an `enter` that was answered at once is worded: the seat that was taken, or why there is none. */
  entered(accountId: string, reqId: number, seat: { ok: true; vesselId: string; clockId: string | null } | { ok: false; reason: string }): EnteredMessage['result'];
  setTarget(accountId: string, vesselId: string | null): void;
  flownTo(accountId: string): void;
  subscribe(session: number, change: { relevantDistance?: number }): void;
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
  nextWaking(): { upMs: number; kind: string } | null;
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
  /** What a pad is asked to take of a vehicle at a site; null when either is unknown. */
  vehicleFacts: (vehicleId: string, siteId: string) => VehicleFacts | null;
  /** The surface feet meet, m over the body's reference radius; null where it is not held. */
  ground: (bodyId: string, dir: Vec3) => number | null;
}

/** What the directory's half keeps of a session. */
interface Seat extends ShardSession {
  /** What waits for the session's next frame. */
  out: ServerMessage[];
  /** The pilot clock the gateway's session was last told, as text, and the clocks the session was last sent (own and live). */
  clock: string;
  clocksSent: { own: string; live: string };
  shipsDue: boolean;
  shipsAt: number;
  /** Where it looks from, as it last said. */
  view?: View;
}

/** Whose ships a session is told: its own, or those of whoever looks on. */
const shipsAccountOf = (s: ShardSession): string => s.watches ?? s.accountId;

/** The lines `live.json` carries of the feed ticker (the newest), and how many builds of a sphere's census are kept for deltas. */
const TICKER_LINES = 50;
const CENSUS_KEEP = 64;
/** How long a sphere's census of the second is kept, ms of up-time (13.1: a document is built at most once a second). */
const CENSUS_CACHE_MS = 1000;
/** How often the pilot list is made and the lobby's news are read off it, ms. */
const PILOTS_EVERY_MS = 1000;
/** How often it is looked whether something stands where it should not, ms. */
const THINGS_EVERY_MS = 5000;
/** Ground that was asked for is in by then, ms. */
const GROUND_IN_MS = 1000;
/** How many rows of the directory the operator's state shows. */
const ROWS_SHOWN = 200;

export class DirectoryCore implements DirectoryDoor {
  readonly time: PassTime;
  readonly storage = new BatchStorage();
  /** The lobby's rule set (read of the library at the start: `begin`). */
  private rules!: UniverseRules;
  private universe: Universe | null = null;
  private docs: DirectoryDocuments | null = null;
  private documentsOut!: DocumentsOut;
  private peopleOut!: PeopleOut;
  private crewsOut!: CrewsOut;
  /** Up-time the world's things were last looked after. (A process that has just started does it first.) */
  private tendedAt = -Infinity;
  private readonly joined = new TakeJoin();
  private stored: StoredUniverse | null = null;
  private outbox: FromShard[] = [];
  private readonly seats = new Map<number, Seat>();
  private readonly byAccount = new Map<string, Seat>();
  /**
   * The client's own number of the last input of an account whose journal row is durable, with the session
   * (its token) the numbering is of: what a resume retires (`WelcomeMessage.resumed`). It is the store's across
   * a restart: every batch leaves with the numbers of the inputs it holds (`FromShard.batch.inputs`), the
   * directory role writes them in the batch's transaction and hands them back at `start`.
   */
  private readonly lastInput = new Map<string, { session: string; seq: number }>();
  /** The newest input of each account that an island took and the store was not handed yet, by the batch its journal row is in (`at`), in order. */
  private inputRows: InputRow[] = [];
  /** The numbers that left beside a batch and are not durable yet. */
  private inputsSent: { at: number; input: SessionInput }[] = [];
  private readonly table = new HandleTableOut();
  /** The lists a session's message was cut to the wire's bound in, and the messages left out of a frame because the wire cannot carry them (`frame`, `./wireBound.ts`). */
  readonly wireBound = { cut: 0, leftOut: 0 };
  /** The public census (13.1), made at the first request for one. */
  private book: CensusBook | null = null;
  /** The newest lines of the feed, oldest first, whoever was there to be told: `live.json`'s ticker. */
  private readonly ticker: FeedEvent[] = [];
  /** How many quick phrases were said and news told (a line's id is made of it). */
  private said = 0;
  /** Who is online, as the last look found them, and what is told of it. */
  private pilots: { atUp: number; facts: PilotFacts[] } = { atUp: -Infinity, facts: [] };
  private readonly news = new LobbyNews((id) => this.deps.defs.bodies[id]?.name ?? id);
  /** Public documents answered, and the sweeps that ran before one (6.2) with what they removed. */
  private readonly documents = { asked: 0, sweeps: 0, swept: 0 };
  /** THE CENSUS'S BOUND (`census`): per sphere the snapshot and the deltas of the second; whether this pass has made its one build; and what was built, answered from what was kept, and made to wait a pass. */
  private readonly censusKept = new Map<string, { atUp: number; snapshot: CensusDocument | null; deltas: Map<number, CensusDocument>; unknown: Set<number> }>();
  private censusBuiltInPass = false;
  private readonly censusCounts = { snapshots: 0, deltas: 0, fromKept: 0, waited: 0 };
  /** The sessions of the pass that are not told yet (`tellAll` stopped at one whose ships are due), and how far it came. */
  private untold: readonly SessionPart[] = [];
  private untoldAt = 0;
  constructor(private readonly deps: DirectoryDeps) {
    this.time = new PassTime(deps.now, deps.wall);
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
    // (The record of a ship that came home states its times: its owners are told it with their next, not at the interval.)
    if (e.kind === 'home') {
      const owners = e.vesselIds.flatMap((id) => {
        const rec = this.u.vessels.get(id);
        return rec ? this.u.ownersOf(rec) : [];
      });
      for (const s of this.seats.values()) if (owners.includes(shipsAccountOf(s))) s.shipsDue = true;
    }
  }

  say(m: FromShard): void {
    this.outbox.push(m);
  }

  /** One row an account and batch, with the newest number: a sample is no row of its own. */
  inputRow(row: InputRow): void {
    for (let i = this.inputRows.length - 1; i >= 0 && this.inputRows[i]!.at === row.at; i--) {
      const r = this.inputRows[i]!;
      if (r.accountId !== row.accountId || r.session !== row.session) continue;
      r.seq = Math.max(r.seq, row.seq);
      return;
    }
    this.inputRows.push({ ...row });
  }

  shipsDue(session: number): void {
    const s = this.seats.get(session);
    if (s) s.shipsDue = true;
  }

  // ------------------------------------------------------------------------------------------ the start

  begin(stored: StoredUniverse | null, inputs: readonly SessionInput[], upMs = stored?.upMs ?? 0): void {
    for (const i of inputs) this.lastInput.set(i.accountId, { session: i.session, seq: i.seq });
    this.rules = rulesOfSettings(this.deps.defs, this.deps.settings);
    this.stored = stored;
    this.time.start(upMs);
    if (stored) this.storage.durableSeq = stored.seq;
  }

  makeUniverse(): void {
    const defs = this.deps.defs;
    // THE SERVER's DIRECTORY IS A SHARED UNIVERSE's (released by the universe's F23 at
    // 8b1bf1a3; its hosts are shared since a3a91553): what the rules hold only where a universe is shared is read - today
    // THE RATE CHANGE's LEAD (`time.rateChangeLead`): a change of a clock's rate at or below the physics warp is pending
    // the lead after it is decided (the clock's word states `pending`, each island's `rate` input is queued at its tick
    // and carried with `ahead`), and a decision that takes effect at once withdraws it (src/universe/clockPlan.ts
    // `planClock`). `restoreUniverse` makes the directory from the same deps.
    // ITS HOST WARMS A PAD's GROUND BEFORE A CRAFT IS BUILT ON IT (the universe's
    // d793d042): a launch books its pad - an interval of its own, before the seat - and waits first in the queue until the
    // host's `warmPad` (the shard's `warmPadGround`) says the ground under it is ready; a restored directory tells its host
    // every booked pad again.
    const deps = { defs, system: createBodySystem(defs), rules: this.rules, time: this.time, storage: this.storage, epochTick: this.deps.settings.epochTick, shared: true, warmsPads: true, vehicleFacts: this.deps.vehicleFacts, ground: this.deps.ground };
    this.universe = this.stored ? restoreUniverse(deps, this.stored) : new Universe(deps);
    for (const table of OWN_DOCUMENTS) {
      const read: ReadonlyMap<string, unknown> = { person: this.u.persons, crew: this.u.crewBook, rosterSlot: this.u.slots, booking: this.u.booked }[table];
      const lost = [...(this.stored?.rows.get(table)?.keys() ?? [])].filter((id) => !read.has(id));
      if (lost.length > 0) this.deps.log('document-unread', { table, keys: lost.slice(0, 20), count: lost.length });
    }
    this.stored = null;
    // The store carries the rules the universe was last run under. The ones in force are this process's: before the host
    // is made, which reads them of the universe.
    const before = this.universe.rules;
    if (!isDeepStrictEqual(before, this.rules)) {
      this.deps.log('rules-changed', { stored: { id: before.id, version: before.version }, inForce: { id: this.rules.id, version: this.rules.version } });
      this.universe.setRules(this.rules);
    }
    this.docs = new DirectoryDocuments(this.universe);
    this.documentsOut = new DocumentsOut(this.docs);
    this.peopleOut = new PeopleOut(this.universe, () => this.pilots.facts);
    this.crewsOut = new CrewsOut(this.universe, shipsAccountOf);
  }

  restarted(buildChanged: boolean): number {
    return this.u.restarted(buildChanged);
  }

  liveClock(): ClockState {
    return clockMessageOf(this.u, '', 'live')!.clock;
  }

  // ------------------------------------------------------------------------------------------- the time

  beginPass(): void {
    this.time.sync();
    this.censusBuiltInPass = false;
  }

  stopTime(): void {
    this.time.stop();
  }

  goTime(): void {
    this.time.go();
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
    }
    const { principal } = u.pilots.get(accountId)!;
    const s: Seat = { n: session, accountId, token, out: [], clock: '', clocksSent: { own: '', live: '' }, shipsDue: true, shipsAt: 0 };
    this.seats.set(s.n, s);
    this.byAccount.set(accountId, s);
    const q = u.queue.find((e) => e.principal === principal);
    // (What a waiting request was last told; the directory states its place again, with the reason of a longer wait, now that the socket is back.)
    const queued = q ? { reqId: q.reqId, position: q.toldPosition, etaSeconds: Math.max(0, Math.ceil((q.toldReadyUpMs - this.time.upMs()) / 1000)), serverMs: Math.round(this.time.wallMs()), padClass: q.padClass, reason: null } : null;
    const clock = this.clockOf(accountId);
    s.clock = JSON.stringify(clock);
    // (The numbering is the session's: a number of another session of the account retires nothing.)
    const last = this.lastInput.get(accountId);
    this.say({ t: 'opened', session, ok: true, liveTick: u.liveTick(), upMs: this.time.upMs(), seat: resumedOf(u, accountId, queued, resume && last && last.session === token ? last.seq : 0) });
    this.say({ t: 'clock', session, clock });
    if (!resume) this.lastInput.delete(accountId);
    s.out.push(rulesOf(u));
  }

  watches({ n, accountId, token, watches }: ShardSession): void {
    const { u } = this;
    const clock = this.clockOf(accountId);
    this.seats.set(n, { n, accountId, token, watches, out: [rulesOf(u)], clock: JSON.stringify(clock), clocksSent: { own: '', live: '' }, shipsDue: true, shipsAt: 0 });
    this.say({ t: 'opened', session: n, ok: true, liveTick: u.liveTick(), upMs: this.time.upMs(), seat: null });
    this.say({ t: 'clock', session: n, clock });
  }

  lost(session: number, over: boolean): void {
    const s = this.seats.get(session);
    if (!s) return;
    this.seats.delete(session);
    if (s.watches !== undefined) {
      this.docs?.drop(s.accountId);
      this.joined.drop(s.accountId);
      return;
    }
    if (this.byAccount.get(s.accountId) === s) this.byAccount.delete(s.accountId);
    // (Another session of the account has the link: its `connect` finds nobody at the levers.)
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

  enter(accountId: string, request: WayIn, padReady = false): EnteredMessage['result'] | AwaitGround | AwaitPad {
    const now = this.u.enter(accountId, request, padReady, this.cameras());
    if ('wait' in now || !now.ok) return now;
    return whereNow(this.u, this.u.pilots.get(accountId)!, now.say) ?? { ok: false, reason: 'The world took it back: try again', instead: request };
  }

  leave(accountId: string): { ok: boolean; reason?: string } {
    return this.u.leave(accountId);
  }

  abandon(accountId: string, craftId: string, scrap: boolean): boolean {
    return this.u.abandon(accountId, craftId, scrap);
  }

  prepare(accountId: string, request: PrepareRequest, facts: VehicleFacts): PrepareAnswer {
    return this.u.prepare(accountId, request, facts);
  }

  manage(accountId: string, ask: OwnerAsk): Edited {
    return this.u.manage(accountId, ask);
  }

  looks(session: number, view: View): void {
    const s = this.seats.get(session);
    if (s) s.view = view;
  }

  /** (Whoever rides with their person looks from there, and the universe knows where that is.) */
  private cameras(): Eye[] {
    return [...this.seats.values()].flatMap((s) => (s.view && s.view.mode !== 'ride' ? (eyeOfView(this.u, s.view) ?? []) : []));
  }

  tendThings(): GroundDue[] | null {
    if (this.time.upMs() - this.tendedAt < THINGS_EVERY_MS || (this.seats.size === 0 && !awaited(this.u))) return null;
    const due = this.u.tendThings(this.cameras());
    this.tendedAt = this.time.upMs() - (due.length > 0 ? THINGS_EVERY_MS - GROUND_IN_MS : 0);
    return due;
  }

  tendStanding(): void {
    this.u.tendStanding();
  }

  timeRequest(accountId: string, tick: number, request: TimeRequest): ReturnType<Universe['timeRequest']> {
    return this.u.timeRequest(accountId, tick, request);
  }

  timeResult(accountId: string, cmdId: number, answer: ReturnType<Universe['timeRequest']>): CommandResultMessage {
    return timeResultOf(this.u, accountId, cmdId, answer);
  }

  entered(accountId: string, reqId: number, seat: { ok: true; vesselId: string; clockId: string | null } | { ok: false; reason: string }): EnteredMessage['result'] {
    return enteredOf(this.u, { kind: 'seatResult', accountId, reqId, ok: seat.ok, vesselId: seat.ok ? seat.vesselId : null, clockId: seat.ok ? seat.clockId : null, reason: seat.ok ? null : seat.reason }).result;
  }

  setTarget(accountId: string, vesselId: string | null): void {
    this.u.setTarget(accountId, vesselId);
  }

  flownTo(accountId: string): void {
    this.u.flownTo(accountId);
  }

  subscribe(session: number, change: { relevantDistance?: number }): void {
    const s = this.seats.get(session);
    if (s && change.relevantDistance !== undefined) this.documentsOut.within(s, change.relevantDistance);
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
    const line: FeedEvent = { id: `quick-${wallMs}-${++this.said}`, wallMs, tick: Math.floor(this.u.liveTick()), kind: 'quick', text: QUICK_PHRASES[phrase]!, vesselIds: vesselId === null ? [] : [vesselId], callsigns: [callsign], provisional: false };
    // (The sender hears it too: that is how it knows the phrase was said.)
    for (const s of this.seats.values()) if (to === null || s === to || s === from) s.out.push({ type: 'feed', events: [line] });
  }

  craftId(vehicleId: string): string {
    return this.u.craftIds.next(vehicleId);
  }

  setState(vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3): void {
    const rec = this.u.vessels.get(vesselId);
    if (!rec) throw new Error(`shard: a host built the craft of row "${vesselId}", which the directory does not hold`);
    // (It is built with what it carries: where that rides is the vessel's to say from here.)
    for (const c of rec.crafts) delete c.stowed;
    // (Built where it stands: what it covers of the ground is what it did.)
    this.u.setState(rec, tick, bodyId, landed, r, v, landed ? rec.foot : null);
  }

  // ------------------------------------------------------------------------------------------ the store

  durable(seq: number): void {
    if (seq <= this.storage.durableSeq) return;
    this.storage.durableSeq = seq;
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

  /** Whether the expiry sweep is due. */
  sweepDue(): boolean {
    return sweepDue(this.u);
  }

  nextDueUpMs(): number | null {
    return this.u.nextDueUpMs();
  }

  nextWaking(): { upMs: number; kind: string } | null {
    return this.u.nextWaking();
  }

  tellAll(parts: readonly SessionPart[]): ShipsDue | null {
    this.lookAtPilots();
    this.untold = parts;
    this.untoldAt = 0;
    return this.tellOn();
  }

  /** Once a second: who is online, and the news of it for everybody. */
  private lookAtPilots(): void {
    const up = this.time.upMs();
    if (up - this.pilots.atUp < PILOTS_EVERY_MS) return;
    this.pilots = { atUp: up, facts: pilotFactsOf(this.u) };
    const wallMs = Math.round(this.time.wallMs());
    const events = this.news.look(this.pilots.facts, up).map((n): FeedEvent => ({ id: `news-${wallMs}-${++this.said}`, wallMs, tick: Math.floor(this.u.liveTick()), ...n, provisional: false }));
    if (events.length === 0) return;
    for (const s of this.seats.values()) s.out.push({ type: 'feed', events });
    this.tick(events);
  }

  /** Lines for `live.json`'s ticker, which keeps the newest. */
  private tick(events: readonly FeedEvent[]): void {
    for (const line of events) if (!this.ticker.some((t) => t.id === line.id)) this.ticker.push(line);
    if (this.ticker.length > TICKER_LINES) this.ticker.splice(0, this.ticker.length - TICKER_LINES);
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

  /** The session's clocks, each where it differs from what the session was last told. */
  private tellClocks(s: Seat, own: ClockMessage | null, live: ClockMessage): void {
    for (const m of [own, live]) {
      if (m === null) continue;
      const text = JSON.stringify(m.clock);
      if (text === s.clocksSent[m.role]) continue;
      s.clocksSent[m.role] = text;
      s.out.push(m);
    }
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
    // (A session that was told of no clock yet hears the clocks before its island: where the island's picture stands is read off them.)
    if (s.clocksSent.live === '') this.tellClocks(s, clockMessageOf(u, s.accountId, 'own', part.viewed), clockMessageOf(u, s.accountId, 'live')!);
    for (const m of this.joined.join(s.accountId, part.stream, this.docs!.take(s.accountId, part.stream))) {
      // (The acknowledgements of the pilot's inputs are the shard's own, in the client's numbers.)
      if (m.type === 'inputAck') continue;
      if (m.type === 'clock') s.clocksSent[m.role] = JSON.stringify(m.clock);
      if (m.type === 'entered') s.shipsDue = true;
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
    const own = clockMessageOf(u, s.accountId, 'own', part.viewed);
    const live = clockMessageOf(u, s.accountId, 'live')!;
    this.tellClocks(s, own, live);
    // The pilot's clock as the gateway's session measures stamps on it: its own, else the live one.
    {
      const text = own ? s.clocksSent.own : s.clocksSent.live;
      if (text !== s.clock) {
        s.clock = text;
        this.say({ t: 'clock', session, clock: (own ?? live).clock });
      }
    }
    if (part.members) {
      if (part.members.moved) this.say({ t: 'ownSlot', session, slot: part.members.ownSlot });
      // (Said before the frame that carries the key: the session withholds the pose of a member whose outcome it has not sent, by the member's id.)
      this.say({ t: 'keyMembers', session, ids: part.members.ids });
    }
    out.push(...part.messages);
    for (const o of [this.documentsOut, this.peopleOut, this.crewsOut]) if (o.due(s, this.time.upMs())) o.push(s, out);
    if (part.lines) {
      const feed = this.docs!.feedOf(part.lines);
      if (feed) out.push(feed);
      // The account's ships: after every change of a seat, and at the deployment's interval while it is connected (My Ships states the orbit).
      if (s.shipsDue || this.time.upMs() - s.shipsAt >= this.deps.settings.shipsEveryS * 1000) {
        s.shipsDue = false;
        s.shipsAt = this.time.upMs();
        // (The two figures of a ship that only the holder of its vessel has are made where the host stands.)
        return shipIdsOf(u, shipsAccountOf(s));
      }
    }
    this.frame(s);
    return null;
  }

  /** The feed's lines of the pass, for the public's ticker. */
  tickLines(lines: readonly FeedLine[]): void {
    const feed = this.docs?.feedOf(lines);
    if (feed) this.tick(feed.events);
  }

  tellShips(session: number, figures: readonly ShipFigures[]): ShipsDue | null {
    const s = this.seats.get(session);
    if (!s) throw new Error(`shard: session ${session} is told its ships and the directory holds no such session`);
    s.out.push(shipsOf(this.u, shipsAccountOf(s), figures));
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
   * THE CENSUS OF A SPHERE, AT A BOUNDED COST TO THE THREAD THAT BUILDS IT. The book looks at the rows that changed
   * since its last build and names a bounded number of them (`CensusBook`); what is asked of it is bounded here:
   *
   *   - ONE SNAPSHOT A SECOND PER SPHERE, whatever is asked: the snapshot of the second is kept, and a request
   *     without a base, with a base the book no longer keeps, or beyond the pass's budget is answered by it (a
   *     snapshot is always a valid answer to a delta's question: 13.1);
   *   - A DELTA of a base is built once a second per sphere and base;
   *   - AT MOST ONE BUILD A PASS (a control tick): a request that needs a second one, with no snapshot of the
   *     second to answer it, waits for the next pass (null here: the caller asks again then).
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
    if (sweptNow > 0) this.deps.log('sweep-before-document', { what, removed: report.removed, accountsDeleted: report.accountsDeleted.length });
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
        if (c.ownerId === null || !isCraft(u, c)) continue;
        shipsSaved++;
        if (c.station || isStructure(u, c)) stations++;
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
      pilots: [...u.pilots.values()].map((p) => ({ accountId: p.accountId, kind: p.kind, connected: p.connected, vesselId: p.vesselId, clockId: p.clockId })),
      writeSeq: u.writeSeq,
      durableSeq: this.storage.durableSeq,
    };
  }
}
