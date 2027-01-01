/**
 * The state of a universe and the plumbing every rule uses: the rows, the
 * clocks, the islands as the directory knows them, accounts and sessions, the timer queue on up-time, the
 * effects handed to the host and the write-ahead batch. NO RULE lives here: the rules are the modules beside
 * this file, each a set of functions over a `UniverseCore`.
 *
 * Time. `up` is the up-time the universe acts at: the injected source's, or, while `run` works through the
 * timers, the up-time each timer was due at. A timer therefore acts at its own instant whenever the host
 * gets round to calling `run`, and nothing depends on how often it does.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameRef } from '@/core/contracts/frames';
import { WORLD_OWNER, type AccountId, type CrewId, type OwnerId, type PersonId, type PrincipalId, type SettlementId } from '@/core/contracts/ids';
import { WIRE_CONSTANTS, type CensusKind, type UniverseRules } from '@/core/contracts/net';
import type { PersonDoc } from '@/core/contracts/person';
import type { SettlementDoc } from '@/core/contracts/settlement';
import type { Booking, Crew, RosterSlot } from '@/core/contracts/things';
import type { DirectoryTable, DirectoryWrite, RemovalReason, ShipEnd, StoredUniverse, UniverseStorage, UniverseTimeSource, VesselLive, VesselRow } from '@/core/contracts/universe';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { CoarseHeightFn } from '@/sim/orbit';
import { makeOrbit } from '@/sim/orbit';
import { TICK_FOR_EVER, chainStateAt, createChain, extendChain, orbitClearForEver, rootPosition, rootVelocity, type ForecastChain } from '@/sim/orbit/conjunction';
import { craftIdOf, WorldRoster } from '@/sim/world/roster';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { crewsOf, ownersBehind, type Crews } from './access';
import { Carriers } from './carriers';
import { committedTick, newClock, scheduleTick } from './clock';
import { assertIssuedId, type CraftIdSource } from '@/sim/vessel';
import { isCraft } from './kinds';
import { changedBeyondState, collectState, loadState } from './persist';
import { footCopy, type Footing } from './footprint';
import { TPS, VesselRec, byPrincipal, ticksOf, type AccountRec, type ClockRec, type Craft, type DeferredAct, type Effect, type IslandRec, type MemberRec, type PadRec, type PendingPrompt, type PilotRec, type QueueEntry, type VehicleFacts } from './records';
import { sessionOf } from './principal';
import { RestingIndex } from './resting';
import { timerDue, timerWakes, type TimerArg } from './timers';

/** Entries of `shellLog` kept (a cache bound, not a rule: a kept screening that is older is made again). */
const SHELL_LOG_KEPT = 4096;

/**
 * A map of records by id that says which of its keys were set or deleted (review 1, finding 3): the record
 * of that key is written ahead in the batch of the decision. A change INSIDE a record is said by whoever
 * makes it (`UniverseCore.touch`); reading and walking the map cost what they cost on a plain `Map`.
 */
export class RecordMap<V, K extends string = string> extends Map<K, V> {
  private mark: ((key: K) => void) | null = null;

  /** Name what is told of a key that was set or deleted. (Not a constructor argument: `Map`'s own constructor may call `set`.) */
  watched(mark: (key: K) => void): this {
    this.mark = mark;
    return this;
  }

  override set(key: K, value: V): this {
    this.mark?.(key);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    this.mark?.(key);
    return super.delete(key);
  }

  override clear(): void {
    if (this.mark) for (const key of this.keys()) this.mark(key);
    super.clear();
  }
}

/** Somebody on foot, in a seat or in a bed: where they are when nobody steps them. */
export interface PersonRec {
  doc: PersonDoc;
  /** The island that has them now; null: only the document. */
  island: string | null;
  /** Up-time their last session went; null while connected. */
  goneUpMs: number | null;
}

/** What a host of real islands knows of the present that no row says: shapes, and where whoever moves is now. */
export interface Present {
  /**
   * What stands or moves on the live clock where these would stand, the deepest first: vessels by id, modules of towns by name, and
   * people. The vessels stand as their rows say. None of them is in the way of another.
   */
  inTheWay(vesselIds: readonly string[], personIds: readonly PersonId[]): { vessels: { id: string; depth: number }[]; places: { name: string; depth: number }[]; persons: PersonId[] };
  /** Where somebody's soles are, in the axes of a body that turns with it; null when no body carries them. */
  whereIs(person: PersonId): { bodyId: string; p: Vec3; up: Vec3 } | null;
}

/** Changed rows kept for a reader that does not come back; past it the reader looks at every row again. */
const CHANGED_ROWS_KEPT = 16_384;

/** Which rows changed since a reader last took them. Nothing is kept before the first reader, nor for one that stays away. */
export class ChangedRows {
  private ids: Set<string> | null = null;

  add(id: string): void {
    if (this.ids === null) return;
    this.ids.add(id);
    if (this.ids.size > CHANGED_ROWS_KEPT) this.ids = null;
  }

  /** The ids of the rows that changed (or are gone) since the last call; null: every row has to be looked at. */
  take(): ReadonlySet<string> | null {
    const ids = this.ids;
    this.ids = new Set();
    return ids;
  }
}

/** A set of ids that says which of its members were added or deleted (`RecordMap`'s sibling). */
export class RecordSet<T extends string = string> extends Set<T> {
  private mark: ((member: T) => void) | null = null;

  watched(mark: (member: T) => void): this {
    this.mark = mark;
    return this;
  }

  override add(member: T): this {
    this.mark?.(member);
    return super.add(member);
  }

  override delete(member: T): boolean {
    this.mark?.(member);
    return super.delete(member);
  }

  override clear(): void {
    if (this.mark) for (const member of this) this.mark(member);
    super.clear();
  }
}

const NOBODY: ReadonlySet<string> = new Set();

/** The key of a member's document and of an acceptance: the clock and who acts (a clock id holds no `/`). */
export const memberKey = (clockId: string, principal: PrincipalId): string => `${clockId}/${principal}`;

/**
 * The clocks. A CLOCK'S MEMBERS AND ITS ACCEPTANCES ARE DOCUMENTS OF THEIR OWN (`member/<clock>/<principal>`,
 * `accepted/<clock>/<principal>`): the live clock holds a crowd, and a pilot who takes a seat on it must not
 * rewrite the crowd. A clock that enters the directory gets a members map and an acceptance set that say
 * what was set, added and deleted; a change INSIDE a member is said by `UniverseCore.touchMembers`.
 */
class ClockMap extends RecordMap<ClockRec> {
  /** `carried`: what the clock `id` carries, or who of its owners has accepted, changed (5.2: `UniverseCore.carryLooks`). */
  constructor(
    private readonly touch: (table: DirectoryTable, key: string) => void,
    private readonly carried: (id: string) => void,
  ) {
    super();
    this.watched((id) => touch('clock', id));
  }

  override set(id: string, clock: ClockRec): this {
    // 5.2: THE VESSELS OF A CLOCK SAY WHEN ONE COMES OR GOES (the carry limit is a minimum over their craft): no
    // rule has to remember that the clock's plan was made for the set of before.
    if (!(clock.vessels instanceof RecordSet)) {
      const vessels = new RecordSet();
      for (const vesselId of clock.vessels) vessels.add(vesselId);
      clock.vessels = vessels.watched(() => this.carried(id));
      this.carried(id);
    }
    if (!(clock.members instanceof RecordMap)) {
      const members = new RecordMap<MemberRec, PrincipalId>();
      for (const [who, m] of clock.members) members.set(who, m);
      clock.members = members.watched((who) => {
        this.touch('member', memberKey(id, who));
        this.carried(id);
      });
      for (const who of members.keys()) this.touch('member', memberKey(id, who));
    }
    if (!(clock.acceptedBy instanceof RecordSet)) {
      const accepted = new RecordSet<PrincipalId>();
      for (const who of clock.acceptedBy) accepted.add(who);
      clock.acceptedBy = accepted.watched((who) => {
        this.touch('accepted', memberKey(id, who));
        this.carried(id);
      });
      for (const who of accepted) this.touch('accepted', memberKey(id, who));
    }
    return super.set(id, clock);
  }

  override delete(id: string): boolean {
    const clock = this.get(id);
    if (clock) {
      for (const who of clock.members.keys()) this.touch('member', memberKey(id, who));
      for (const who of clock.acceptedBy) this.touch('accepted', memberKey(id, who));
    }
    return super.delete(id);
  }
}

export interface UniverseDeps {
  defs: DefLibrary;
  system: BodySystem;
  rules: UniverseRules;
  time: UniverseTimeSource;
  storage: UniverseStorage;
  /** The lobby's epoch: the live tick at first start (a deployment setting on the tick grid). */
  epochTick: number;
  /**
   * Coarse terrain height for the horizon search; absent = the reference sphere and the sea surface. It must
   * be a function of the state alone (the stable surface of the terrain authority, `stableHeightAt`): never
   * a height that depends on which tiles happen to be resident.
   */
  terrainHeight?: CoarseHeightFn | null;
  /** The ground feet meet, m over the body's reference radius; null where it is not loaded, never a coarser one. Absent: nobody comes in on the ground. */
  ground?: (bodyId: string, dir: Vec3) => number | null;
  /** Issues the ids of launched craft. Default: a seeded counter per vehicle (tests and replays are reproducible). */
  craftIds?: CraftIdSource;
  /**
   * THIS DIRECTORY IS A SHARED UNIVERSE's (the server's, whose hosts are `HostOptions.shared`; never a `LocalSession`'s):
   * what the rules hold only where a universe is shared is read - today THE RATE CHANGE's LEAD (`time.rateChangeLead`,
   * request universe-directory-49 B: a change of a clock's rate at or below the physics warp takes effect a lead after it
   * is decided, so that a client is told it before it happens). Default false: every change where it is decided.
   */
  shared?: boolean;
  /**
   * ITS HOST WARMS A PAD's GROUND BEFORE A CRAFT IS BUILT ON IT (the server's
   * shard, `HostOptions.warmPad`): a launch on a free pad BOOKS the pad - an interval of its own, phase 'warming' - and
   * waits, first in the queue, for the host's word that the ground is warm (`Universe.padWarm`); the craft is seated then.
   * Default false: seated at once on the pad it gets, as before (a `LocalSession`: its terrain is its own).
   */
  warmsPads?: boolean;
  /** What the host measures of a vehicle for a pad of a site. With it the sites keep their standing vehicles on their pads (`prepared.tendStanding`). */
  vehicleFacts?: (vehicleId: string, siteId: string) => VehicleFacts | null;
}

/** An armed timer (./timers.ts): data, so that a store keeps it and a restart arms it again. */
export interface Timer {
  upMs: number;
  /** Its place among timers of the same up-time: the order they were armed in. */
  seq: number;
  key: string;
  kind: string;
  args: TimerArg[];
  cancelled: boolean;
}

// What a record answers without the directory: functions of the records alone.

/**
 * `UniverseCore.stateAt` of a row WHERE ITS FORECAST IS NOT ASKED: null for a tombstone and before the head; a
 * landed row turned with its body; a coasting row at its head. `undefined` when the answer lies on the row's
 * chain (which is the directory's: computing it is state, U14).
 */
export function stateOffChain(system: BodySystem, rec: Pick<VesselRec, 'status' | 'headTick' | 'landed' | 'bodyId' | 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz'>, tick: number): { r: Vec3; v: Vec3; bodyId: string } | null | undefined {
  if (rec.status === 'tombstone' || tick < rec.headTick) return null;
  if (rec.landed) {
    const body = system.body(rec.bodyId);
    const radius = body.radius + rec.z;
    const cl = Math.cos(rec.x);
    const fixed = { x: radius * cl * Math.cos(rec.y), y: radius * cl * Math.sin(rec.y), z: radius * Math.sin(rec.x) };
    const r = quat.rotate(system.orientation(rec.bodyId, tick / TPS), fixed);
    const spin = system.spin(rec.bodyId);
    const v = { x: spin.y * r.z - spin.z * r.y, y: spin.z * r.x - spin.x * r.z, z: spin.x * r.y - spin.y * r.x };
    return { r: rootPosition(system, rec.bodyId, r, tick), v: rootVelocity(system, rec.bodyId, v, tick), bodyId: rec.bodyId };
  }
  if (tick === rec.headTick) {
    const r = { x: rec.x, y: rec.y, z: rec.z };
    const v = { x: rec.vx, y: rec.vy, z: rec.vz };
    return { r: rootPosition(system, rec.bodyId, r, tick), v: rootVelocity(system, rec.bodyId, v, tick), bodyId: rec.bodyId };
  }
  return undefined;
}

/**
 * The row `id` of a table of rows, or the row that now holds what `id` named (lineage: `mergedInto`), or null
 * (`UniverseCore.vessel`): a function of the rows alone, so that the island's stream walks the same lineage over
 * the rows of its port where the host stands (./messages.ts, `IslandStream`).
 */
export function vesselOfRows<R extends { readonly status: VesselRec['status']; readonly mergedInto: string | null }>(rows: ReadonlyMap<string, R>, id: string): R | null {
  let rec = rows.get(id) ?? null;
  for (let hops = 0; rec && rec.status === 'tombstone' && rec.mergedInto !== null && hops < 64; hops++) rec = rows.get(rec.mergedInto) ?? null;
  return rec;
}

/**
 * The head of a row (`UniverseCore.headOf`): the committed tick of its clock while it cruises (it is on rails on
 * that clock), else the stored head. A function of the row, its clock and that clock's tick, so that whoever
 * holds the vessels where the host stands reads the same head off its port's records (./messages.ts,
 * `shipFiguresOf`).
 */
export function headOfRow<C>(rec: { readonly status: VesselRec['status']; readonly clockId: string | null; readonly headTick: number }, clockOf: (clockId: string) => C | undefined, tickOf: (clock: C) => number): number {
  if (rec.status === 'cruising' && rec.clockId !== null) {
    const clock = clockOf(rec.clockId);
    if (clock) return Math.max(rec.headTick, tickOf(clock));
  }
  return rec.headTick;
}

/** Owners of the owned craft of a row (`UniverseCore.ownersOf`). */
export function ownersOfRow(rec: { readonly crafts: readonly { readonly ownerId: string | null }[] }): string[] {
  const out: string[] = [];
  for (const c of rec.crafts) if (c.ownerId !== null && !out.includes(c.ownerId)) out.push(c.ownerId);
  return out;
}

/** The pilots aboard a vessel, by who they are (`UniverseCore.pilotsAboard`). */
export function pilotsAboardOf<P extends Pick<PilotRec, 'principal' | 'vesselId' | 'holding'>>(pilots: Iterable<P>, vesselId: string, withHolding: boolean): P[] {
  const out: P[] = [];
  for (const p of pilots) if (p.vesselId === vesselId && (withHolding || !p.holding)) out.push(p);
  return out.sort(byPrincipal);
}

/** A vessel to enter the directory. `r`, `v`: BCI of `bodyId`; landed: latitude, longitude (rad), altitude (m) in `r` and a zero `v`. */
export interface NewVessel {
  id: string;
  kind: CensusKind;
  crafts: Craft[];
  tick: number;
  bodyId: string;
  landed: boolean;
  r: Vec3;
  v: Vec3;
  radius: number;
  massKg: number;
  foot?: Footing | null;
}

export class UniverseCore {
  readonly defs: DefLibrary;
  readonly system: BodySystem;
  rules: UniverseRules;
  readonly time: UniverseTimeSource;
  readonly storage: UniverseStorage;
  readonly terrainHeight: CoarseHeightFn | null;
  /** THIS DIRECTORY IS A SHARED UNIVERSE's (`UniverseDeps.shared`): what the rules hold only there is read (the rate change's lead). */
  readonly shared: boolean;
  /** ITS HOST WARMS A PAD's GROUND BEFORE A CRAFT IS BUILT ON IT (`UniverseDeps.warmsPads`): a launch books its pad and waits for the word (`pads.padWarm`). */
  readonly warmsPads: boolean;
  readonly vehicleFacts: NonNullable<UniverseDeps['vehicleFacts']> | null;

  /** Live rows and tombstones by vessel id. */
  readonly vessels = new Map<string, VesselRec>();
  /** The ids of rows that were deleted. With the live rows and the tombstones they are every vessel id ever issued. */
  readonly goneIds = new Set<string>();
  /** Every vessel id ever issued: an id is never reused. (No second entry per live row: the row itself says that its id is taken.) */
  readonly issuedIds = { has: (id: string): boolean => this.vessels.has(id) || this.goneIds.has(id) };
  readonly clocks: RecordMap<ClockRec> = new ClockMap(
    (table, key) => this.touch(table, key),
    (id) => this.carryLooks.add(id),
  );
  readonly islands = new RecordMap<IslandRec>().watched((id) => {
    this.touch('island', id);
    this.touch('look', id);
  });
  readonly accounts = new RecordMap<AccountRec, AccountId>().watched((id) => this.touch('account', id));
  /** Everybody who can take a seat: the sessions, and the goals that act for an account (./principal.ts). */
  readonly pilots = new RecordMap<PilotRec, PrincipalId>().watched((id) => {
    this.touch('session', id);
    this.touch('input', id);
  });
  /** Everybody with a body, wherever they are, by person id. */
  readonly persons = new RecordMap<PersonRec, PersonId>().watched((id) => this.touch('person', id));
  /** Forecast chains and coasts that somebody needed, by vessel id (U14: lazy). */
  readonly chains = new RecordMap<ForecastChain>().watched((id) => this.touch('chain', id));
  /** Documents being made (`reading`), nested. */
  private reads = 0;
  /** What documents asked of the coasts of rows an island flies (`coastRead`): a memo by vessel id, no state. `of`, `patches`: the kept chain it was copied from, as it stood. */
  private readonly coasts = new Map<string, { chain: ForecastChain; of: ForecastChain | null; patches: ForecastChain['patches'] | null }>();
  /** Acts that wait for a reserved vessel's release (U4). */
  readonly deferred = new RecordMap<DeferredAct[]>().watched((id) => this.touch('deferred', id));
  /** The per-body passive index: closed orbits that are clear for ever, by the body they circle. */
  readonly shells = new Map<string, Set<string>>();
  /**
   * Every row that ENTERED a shell, in order (review 1, finding 11): a screening that was kept for a trajectory
   * asks only the rows written here since (`screening.shellCandidates`). The newest `SHELL_LOG_KEPT`; a kept
   * screening older than the log is made again. Derived: empty after a restart, when nothing is kept either.
   */
  shellLog: { seq: number; id: string; bodyId: string }[] = [];
  shellSeq = 0;
  /** What the screenings have cost so far, counted (a measure for an operator and the suites; no rule reads it): rows of a shell whose band and path were asked. */
  readonly screenWork = { rowsAsked: 0 };
  /** Passive vessels whose chain can leave its first conic (a sphere of influence, a horizon). */
  readonly wanderers = new Set<string>();
  /** Passive vessels at rest on a body, by body and place, whatever clock paces them (./resting.ts). */
  readonly resting: RestingIndex;
  /** The rows a reader of the whole directory has to look at again (the public census): empty until one asks. */
  readonly rowsChanged = new ChangedRows();
  /** Passive vessels with a pacing clock and a horizon to watch (U13), by pacing clock id. */
  readonly fateWatch = new Map<string, Set<string>>();
  /** A removal, a fate or an attach of a vessel is in progress: no reservation is granted meanwhile (U4). */
  readonly busy = new RecordMap<'removal' | 'fate' | 'attach'>().watched((id) => this.touch('busy', id));
  /** Islands that were denied a vessel's reservation, by vessel: the copy is admitted again when it is released (U4). */
  readonly denied = new RecordMap<Set<string>>().watched((id) => this.touch('denied', id));
  /** Vessels by whoever owns a craft aboard, has it on their quota or abandoned it while it was docked (ship slots, renewal). */
  readonly owned = new Map<OwnerId, Set<string>>();
  /** Where every craft is (./carriers.ts). */
  readonly carriers = new Carriers(
    (vesselId) => this.vessels.get(vesselId)?.crafts.map((c) => c.craftId) ?? [],
    (text) => this.effect({ kind: 'log', what: 'carrier', detail: text }),
  );
  /** The crews, as they are written down (./crews.ts), and who is in one with whom as those say. */
  readonly crewBook = new RecordMap<Crew, CrewId>().watched((id) => this.touch('crew', id));
  crews: Crews = crewsOf([]);
  /** The world's things that are not as its data has them, by `<entry>/<k>` (./rosterKeeper.ts). */
  readonly slots = new RecordMap<RosterSlot>().watched((key) => this.touch('rosterSlot', key));
  /** Who is about to use a place (./bookings.ts). */
  readonly booked = new RecordMap<Booking>().watched((key) => this.touch('booking', key));
  /** Where the world's own things are while nobody uses them, and the spots of its places. */
  readonly roster: WorldRoster;
  readonly ground: NonNullable<UniverseDeps['ground']>;
  /** Wall time of the last expiry sweep, and the total outage the deadlines were extended by, ms. */
  lastSweepWallMs: number | null = null;
  /** The pads of every site, by `site/pad`, and the launch requests that wait for one, in order of arrival (5.9). */
  readonly pads = new Map<string, PadRec>();
  private waiting: QueueEntry[] = [];
  /** Nobody is put on a pad for now: whoever waits for one keeps their place, here and over a restart. */
  launchesHeld = false;
  /** Issues the ids of launched craft (a seeded source locally; the server's own). */
  craftIds: CraftIdSource;
  /** How many craft ids the directory's own source has issued, by vehicle (the default of `craftIds`: stored, `meta/ids`). */
  readonly craftIssued = new Map<string, number>();
  /** Link and meet prompts that wait for their answer, by prompt id; meetings fixed, by pilot (U8). */
  readonly pendingLinks = new RecordMap<PendingPrompt>().watched((id) => this.touch('prompt', id));
  readonly meets = new RecordMap<{ with: PrincipalId; tick: number }, PrincipalId>().watched((id) => this.touch('meeting', id));
  /** Count of passive rows (the cap of 15.5 counts these). */
  passiveCount = 0;

  live: ClockRec;
  /** While the live clock is held in its resume window: the up-time it runs again at. */
  liveHeldUntilUpMs: number | null = null;

  effects: Effect[] = [];
  /** A host of real islands is attached (`UniverseHost`): it writes the islands' journals, in the order of its calls. */
  hostJournals = false;
  /** Whoever keeps the towns (./settlements.ts); null: there are none. All places are in the axes of the body. */
  towns: {
    placedBy(accountId: AccountId): number;
    /** A town or station as it stands now; null: there is none of that id. */
    now(id: SettlementId): { doc: SettlementDoc } | null;
    forget(id: SettlementId): void;
    /** Somebody can stand at `p` with no module in their way. */
    hasRoom(bodyId: string, p: Vec3): boolean;
    /** A module stands within `reach` of a point of the ground. The height there is not asked: it may not be known. */
    standsNear(bodyId: string, dir: Vec3, reach: number): boolean;
    /** Where a part of a module is now; null: there is no such module. */
    frame(ref: Extract<FrameRef, { kind: 'part' }>): { bodyId: string; p: Vec3 } | null;
  } | null = null;
  /** Set by that host. Null: rows are all there is, and a landed one is its footprint. */
  present: Present | null = null;
  /**
   * What the attached host has to write with the next batch and has not handed over yet (the steps an island
   * made since its last journal row, a checkpoint that is due, what it keeps beside its islands and of the
   * vessels outside them): `write` is called at the head of every `flush` and hands it over (`UniverseCore.write`),
   * so that a batch is the directory AND its islands at one moment; `unwritten` says whether there is any
   * (`writeSeq` counts the batch it will be in). Null: no host, or one that persists nothing.
   *
   * `stateless`: THE HOST WRITES NOTHING AHEAD AND IS NEVER RESTORED (`HostOptions.
   * checkpoints: null`: a Practice session). A batch of such a universe hands on what was written as events (the
   * journal's rows, the removals) and NO STATE: the records that changed are not collected, compared or encoded
   * (`flush`), because no store will ever make a universe of them. A directory without a host, and one under a
   * host that writes ahead, collect as before.
   */
  hostWrites: { write(): void; unwritten(): boolean; stateless?: boolean } | null = null;
  private pending: DirectoryWrite[] = [];
  private batchSeq = 0;
  private timers: Timer[] = [];
  private timerByKey = new Map<string, Timer>();
  private timerSeq = 0;
  private upOverride: number | null = null;
  private counter = 0;

  /**
   * WHAT CHANGED SINCE THE LAST BATCH (review 1, finding 3): the records whose document is written ahead by
   * the next `flush`, by table and key; the tables to be looked through whole; the vessel rows to be written
   * whole, and those of which only the live part moved (`VesselLive`). `written` is the text of every
   * document the store holds, by table and key: a record that was touched and did not change is not written.
   */
  readonly changed = {
    keys: new Map<DirectoryTable, Set<string>>(),
    tables: new Set<DirectoryTable>(),
    rows: new Set<string>(),
    mirrors: new Set<string>(),
    written: new Map<DirectoryTable, Map<string, string>>(),
  };

  /** A directory that was restored from a store: the up-time and the wall time of the last batch the store held (what `Universe.restarted` measures the outage from). Null for a universe that began here. */
  restoredAt: { upMs: number; wallMs: number } | null = null;

  /**
   * 5.2, THE CARRY LIMIT IS A FUNCTION OF WHAT A CLOCK CARRIES: the clocks whose vessels, whose reserved copies,
   * whose vessels' craft or whose owners' acceptances changed (or may have) since their plan was made. Said by
   * the records themselves where a set or a member is assigned (a clock's `vessels` and `acceptedBy`, a row's
   * `reservation`), and by `carried` where craft change in place. Each is looked at again BEFORE THE CALL OR THE
   * TIMER THAT CHANGED IT RETURNS (`settled`; `clockPlan.settleCarry`): the limit is derived anew and a clock
   * whose plan it no longer bounds is planned again, in the batch of the change. Transient: empty between calls.
   */
  readonly carryLooks = new Set<string>();
  /** The vehicles on a pad that are on another clock than before: their bookings follow before the call or the timer returns (`pads.settlePads`). */
  readonly padMoves = new Set<string>();

  /** What every row of this directory tells its changes to (`VesselRec.watch`). */
  readonly rowWatch = { rows: this.changed.rows, live: this.changed.mirrors, clocks: this.carryLooks, pads: this.padMoves };

  /** `stored`: what a store holds of this universe (a restart, ./restore.ts); absent, a new universe begins. */
  constructor(deps: UniverseDeps, stored: StoredUniverse | null = null) {
    this.defs = deps.defs;
    this.system = deps.system;
    this.resting = new RestingIndex(deps.system);
    this.rules = deps.rules;
    this.time = deps.time;
    this.storage = deps.storage;
    this.shared = deps.shared === true;
    this.warmsPads = deps.warmsPads === true;
    this.vehicleFacts = deps.vehicleFacts ?? null;
    this.ground = deps.ground ?? (() => null);
    this.roster = new WorldRoster(deps.defs, { slot: (entry, k) => this.slotNow(entry, k), ground: this.ground, settlement: () => null });
    // Without a state-only surface from the host, every ground-related decision (a horizon, a fate) uses the
    // TOP of the body's declared elevation range: conservative, and never a height query on a body that
    // may not be loaded.
    this.terrainHeight = deps.terrainHeight ?? ((bodyId: string): number => deps.defs.bodies[bodyId]?.terrain?.maxElevation ?? 0);
    // The default source of craft ids: a counter per vehicle (the ids of `seededCraftIds`), KEPT IN THE STATE
    // so that a restart goes on counting: an id is never issued twice.
    this.craftIds = deps.craftIds ?? {
      next: (vehicleId: string): string => {
        const n = (this.craftIssued.get(vehicleId) ?? 0) + 1;
        this.craftIssued.set(vehicleId, n);
        this.touch('meta', 'ids');
        const id = n === 1 ? vehicleId : `${vehicleId}-${n}`;
        assertIssuedId(id, 'universe');
        return id;
      },
    };
    this.live = newClock('live', 'live', deps.epochTick, this.upNow(), 1, null);
    if (stored) {
      this.batchSeq = stored.seq;
      this.restoredAt = { upMs: stored.upMs, wallMs: stored.wallMs };
      loadState(this, stored, {
        ids: (counter, timerSeq) => {
          this.counter = counter;
          this.timerSeq = timerSeq;
        },
        timer: (t) => {
          this.timerByKey.set(t.key, t);
          this.timers.push(t);
        },
      });
      // (Sorted by up-time and order, the array is the heap it must be.)
      this.timers.sort((a, b) => a.upMs - b.upMs || a.seq - b.seq);
      // (Filling the records is no change of what a clock carries: every plan is the stored one.)
      this.carryLooks.clear();
      this.padMoves.clear();
      return;
    }
    this.clocks.set(this.live.id, this.live);
    this.touch('meta', 'rules');
    this.write({ kind: 'clock', clockId: 'live', clock: { id: 'live', kind: 'live', tick0: this.live.tick0, anchorUpMs: this.live.anchorUpMs, rate: 1, untilTick: null } });
  }

  /** The launch requests that wait for a pad, in order of arrival. (Whoever reads them may change one: the queue is looked through at the next batch.) */
  get queue(): QueueEntry[] {
    this.changed.tables.add('queue');
    return this.waiting;
  }

  set queue(entries: QueueEntry[]) {
    this.changed.tables.add('queue');
    this.waiting = entries;
  }

  /** The waiting request of order number `seq`, and the order numbers of all of them, as a store keeps them (./persist.ts: reading these changes nothing). */
  queueEntry(seq: number): QueueEntry | null {
    return this.waiting.find((q) => q.seq === seq) ?? null;
  }

  queueKeys(): string[] {
    return this.waiting.map((q) => String(q.seq));
  }

  // ------------------------------------------------------------------------------------ what changed

  /** The record `key` of `table` changed (or may have): its document is written ahead by the next batch when it differs from what the store holds. */
  touch(table: DirectoryTable, key: string): void {
    let set = this.changed.keys.get(table);
    if (!set) this.changed.keys.set(table, (set = new Set()));
    set.add(key);
  }

  /**
   * A RECORD FOR A CALLER THAT MAY CHANGE IT: the clock, the island, the session or the account `id`, looked at
   * by the next batch (`touch`). The rules that decide take their records through these; what only reads, and
   * what runs at every control tick of an island (the scheduler, the report, the messages), reads the maps
   * themselves and says `touch` where it changes something. A record that was touched and did not change
   * costs one comparison of its document at the batch and writes nothing.
   */
  clockOf(id: string): ClockRec | undefined {
    const clock = this.clocks.get(id);
    if (clock) this.touch('clock', id);
    return clock;
  }

  islandRec(id: string): IslandRec | undefined {
    const island = this.islands.get(id);
    if (island) {
      this.touch('island', id);
      this.touch('look', id);
    }
    return island;
  }

  pilot(who: PrincipalId): PilotRec | undefined {
    const pilot = this.pilots.get(who);
    if (pilot) {
      this.touch('session', who);
      this.touch('input', who);
    }
    return pilot;
  }

  accountRec(id: AccountId): AccountRec | undefined {
    const account = this.accounts.get(id);
    if (account) this.touch('account', id);
    return account;
  }

  /** Members of a clock were changed in place (what they ask for, whether they are bound or have accepted): their documents are looked at by the next batch. `who`: that one alone. */
  touchMembers(clock: ClockRec, who: PrincipalId | null = null): void {
    if (who !== null) this.touch('member', memberKey(clock.id, who));
    else for (const id of clock.members.keys()) this.touch('member', memberKey(clock.id, id));
  }

  /** The index row of a vessel changed otherwise than through `writeRow` (nothing a client is told of): written whole by the next batch. */
  touchRow(rec: VesselRec): void {
    this.changed.rows.add(rec.id);
  }

  /** Only what moves between two written changes of a row changed (`VesselLive`: an island's report, a count of the rules). */
  touchLive(rec: VesselRec): void {
    this.changed.mirrors.add(rec.id);
  }

  /** The counters behind the ids and the timers' order, and the timers themselves, as a store keeps them (./persist.ts). */
  stateOfTimers(): { counter: number; timerSeq: number; timer: (key: string) => Timer | null; keys: () => string[] } {
    return { counter: this.counter, timerSeq: this.timerSeq, timer: (key) => this.timerByKey.get(key) ?? null, keys: () => [...this.timerByKey.keys()] };
  }

  // ------------------------------------------------------------------------------------------- time

  /** The up-time the universe acts at (see the module comment). */
  get up(): number {
    return this.upOverride ?? this.upNow();
  }

  /** U19: the base of clocks, holds, ready-checks and graces is directory UP-TIME, which stands still while the universe is down. */
  private upNow(): number {
    return this.time.upMs();
  }

  /** U19: the base of expiry is the WALL clock. */
  get wall(): number {
    return this.time.wallMs();
  }

  liveTick(): number {
    return scheduleTick(this.live, this.up);
  }

  /** What has become of a place of the world's things. One whose vessel is gone is empty, though nobody has written it down yet. */
  private slotNow(entry: string, k: number): RosterSlot | null {
    const slot = this.slots.get(`${entry}/${k}`);
    return slot?.state === 'out' && this.carriers.of(craftIdOf(entry, slot.n)) === null ? { ...slot, state: 'away' } : (slot ?? null);
  }

  /** The tick the members of a clock are at for every interaction: its committed tick (U7). */
  tickOf(clock: ClockRec): number {
    return committedTick(clock, this.up, this.rules);
  }

  /** A deterministic counter for the ids the directory issues itself (clocks, islands, proposals). */
  nextNumber(): number {
    // (Written ahead in the batch of the decision that used the number, `meta/ids`: an id is durable exactly when
    // the count above it is, so a restart never issues an id that anything durable names.)
    this.touch('meta', 'ids');
    return ++this.counter;
  }

  // ----------------------------------------------------------------------------------------- timers

  /**
   * Arm (or re-arm) the timer `key` for `upMs`: when it is due, what `kind` names is done with `args`
   * (./timers.ts: ids and numbers; the timer is written ahead as it is armed and a restart arms it again).
   */
  arm(key: string, upMs: number, kind: string, ...args: TimerArg[]): void {
    this.disarm(key);
    const timer: Timer = { upMs, seq: this.timerSeq++, key, kind, args, cancelled: false };
    this.touch('timer', key);
    this.touch('meta', 'ids');
    this.timerByKey.set(key, timer);
    // A binary heap ordered by (upMs, seq).
    const heap = this.timers;
    heap.push(timer);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const p = heap[parent]!;
      if (p.upMs < timer.upMs || (p.upMs === timer.upMs && p.seq < timer.seq)) break;
      heap[i] = p;
      i = parent;
    }
    heap[i] = timer;
  }

  disarm(key: string): void {
    const timer = this.timerByKey.get(key);
    if (timer) {
      timer.cancelled = true;
      this.timerByKey.delete(key);
      this.touch('timer', key);
    }
  }

  isArmed(key: string): boolean {
    return this.timerByKey.has(key);
  }

  /** The up-time the timer `key` is armed for, or null. */
  armedFor(key: string): number | null {
    return this.timerByKey.get(key)?.upMs ?? null;
  }

  private popTimer(): Timer | null {
    const heap = this.timers;
    const top = heap[0];
    if (!top) return null;
    const last = heap.pop()!;
    if (heap.length > 0) {
      let i = 0;
      const n = heap.length;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= n) break;
        const right = child + 1;
        if (right < n) {
          const a = heap[child]!;
          const b = heap[right]!;
          if (b.upMs < a.upMs || (b.upMs === a.upMs && b.seq < a.seq)) child = right;
        }
        const c = heap[child]!;
        if (last.upMs < c.upMs || (last.upMs === c.upMs && last.seq < c.seq)) break;
        heap[i] = c;
        i = child;
      }
      heap[i] = last;
    }
    return top;
  }

  /** The up-time of the next timer; null when none is armed (the idle state of 6.2: nothing runs). */
  nextDueUpMs(): number | null {
    while (this.timers.length > 0 && this.timers[0]!.cancelled) this.popTimer();
    return this.timers[0]?.upMs ?? null;
  }

  /** The earliest timer a sleeping server gets up for (`timerKind`): its up-time and its kind; null when none is armed. */
  nextWaking(): { upMs: number; kind: string } | null {
    let first: Timer | null = null;
    for (const t of this.timerByKey.values()) if (timerWakes(t.kind) && (first === null || t.upMs < first.upMs)) first = t;
    return first && { upMs: first.upMs, kind: first.kind };
  }

  /** True when a timer is due at the injected up-time: `run` would do something (a host asks before it settles after every step). */
  timersDue(): boolean {
    const first = this.timers[0];
    return first !== undefined && first.upMs <= this.upNow();
  }

  /** Work through every timer that is due at the injected up-time, each at its own instant. */
  run(): void {
    const now = this.upNow();
    for (;;) {
      const due = this.nextDueUpMs();
      if (due === null || due > now) break;
      const timer = this.popTimer()!;
      if (this.timerByKey.get(timer.key) === timer) {
        this.timerByKey.delete(timer.key);
        this.touch('timer', timer.key);
      }
      this.upOverride = Math.min(now, Math.max(timer.upMs, 0));
      try {
        timerDue(this, timer.kind, timer.args);
        this.settled();
      } finally {
        this.upOverride = null;
      }
    }
  }

  /**
   * What a call or a timer changed is settled before it returns, at the up-time it acted at. The rules' own
   * (`Universe.settled`: the clocks of `carryLooks`); a core without rules has nothing to settle.
   */
  protected settled(): void {
    this.carryLooks.clear();
    this.padMoves.clear();
  }

  /**
   * The craft aboard a row changed in place (a dock, an undock, an owner who lapsed or abandoned): the clock the
   * row is on, and the clock whose island has reserved it, carry something else now (5.2; `carryLooks`).
   */
  carried(rec: VesselRec): void {
    if (rec.clockId !== null) this.carryLooks.add(rec.clockId);
    if (rec.reservation !== null) this.carryLooks.add(rec.reservation.clockId);
  }

  // ------------------------------------------------------------------------------ effects and writes

  effect(e: Effect): void {
    this.effects.push(e);
    // What an effect tells of is a record that changed (or may have): its document is looked at by the next batch.
    switch (e.kind) {
      case 'clock':
        this.touch('clock', e.clockId);
        break;
      case 'islandInput':
      case 'admit':
      case 'clearing':
      case 'absorbed':
        this.touch('island', e.islandId);
        break;
      case 'seat':
        this.touch('session', e.accountId);
        break;
      case 'prompt':
        this.touch('clock', e.clockId);
        break;
      default:
        break;
    }
  }

  /**
   * Take what the directory decided since the last call, in order. (A run of `census` effects, "the census
   * entry of this row changed", is handed out by vessel id: a screening says it of the rows it walks, and the
   * order it walks them in is the order of an index, which is not state.)
   */
  drainEffects(): Effect[] {
    const out = this.effects;
    this.effects = [];
    this.inCensusOrder(out);
    return out;
  }

  private inCensusOrder(out: Effect[]): void {
    for (let i = 0; i < out.length; i++) {
      if (out[i]!.kind !== 'census') continue;
      let end = i + 1;
      while (end < out.length && out[end]!.kind === 'census') end++;
      if (end - i > 1) {
        const run = (out.slice(i, end) as Extract<Effect, { kind: 'census' }>[]).sort((a, b) => (a.vesselId < b.vesselId ? -1 : a.vesselId > b.vesselId ? 1 : 0));
        for (let k = 0; k < run.length; k++) out[i + k] = run[k]!;
      }
      i = end - 1;
    }
  }

  write(w: DirectoryWrite): void {
    this.pending.push(w);
    // (A hand-over and a reservation are events of a change of the vessel's row: the row is in the same batch.)
    if (w.kind === 'holder' || w.kind === 'reservation') this.changed.rows.add(w.vesselId);
  }

  /**
   * Hand the pending writes to the store as one batch (the host calls it once per control tick or sooner):
   * the events written as they happened, then the document of every record that changed since the last batch
   * (./persist.ts). A batch is everything a restart needs of the decisions it holds, and nothing is in two.
   */
  flush(heartbeat = false): number {
    // (What the host of the islands has to write is of this batch: the islands stand where the directory does.)
    this.hostWrites?.write();
    // (A run of forecast segments is written by vessel and tick: a screening computes them for the rows it walks, in the order of an index.)
    const events = this.pending;
    for (let i = 0; i < events.length; i++) {
      if (events[i]!.kind !== 'worldline') continue;
      let end = i + 1;
      while (end < events.length && events[end]!.kind === 'worldline') end++;
      if (end - i > 1) {
        const run = (events.slice(i, end) as Extract<DirectoryWrite, { kind: 'worldline' }>[]).sort((a, b) => (a.row.vesselId < b.row.vesselId ? -1 : a.row.vesselId > b.row.vesselId ? 1 : a.row.fromTick - b.row.fromTick));
        for (let k = 0; k < run.length; k++) events[i + k] = run[k]!;
      }
      i = end - 1;
    }
    // (What is not handed out yet is written as it will be handed out.)
    if (this.effects.length > 1) this.inCensusOrder(this.effects);
    if (this.hostWrites?.stateless) {
      // (Nothing is restored from this store: what changed is not collected. The marks go, the events are handed on.)
      const c = this.changed;
      if (c.keys.size > 0) c.keys.clear();
      if (c.tables.size > 0) c.tables.clear();
      if (c.rows.size > 0) c.rows.clear();
      if (c.mirrors.size > 0) c.mirrors.clear();
    } else collectState(this, this.pending);
    // (`heartbeat`: a batch with nothing in it is written all the same. A batch carries the up-time and the wall
    // time it was written at, and a restored universe goes on from the last one's (`StoredUniverse.upMs`): what a
    // crash loses of up-time is the time since the last batch, whether or not anything was decided in it. A server
    // writes one at every batch interval while a clock runs.)
    if (this.pending.length === 0 && !heartbeat) return this.batchSeq;
    const writes = this.pending;
    this.pending = [];
    this.batchSeq++;
    this.storage.write({ seq: this.batchSeq, upMs: this.up, wallMs: this.wall, writes });
    return this.batchSeq;
  }

  /** Anything is waiting for the next batch: the directory's own (an event, or a record that was touched), or what the host of its islands has not handed over. */
  private get unwritten(): boolean {
    const c = this.changed;
    return this.pending.length > 0 || c.keys.size > 0 || c.tables.size > 0 || c.rows.size > 0 || c.mirrors.size > 0 || this.effects.length > 0 || (this.hostWrites?.unwritten() ?? false);
  }

  /** The number of the last batch the store has made durable (`UniverseStorage.durableSeq`): what is beyond it is provisional (15.1). */
  get durableSeq(): number {
    return this.storage.durableSeq;
  }

  /**
   * Something waits for the next batch that is NOT what the report of a stepped island moves at every control
   * tick (where the directory holds the island, `look`, and the live part of the rows it reports, `mirror`): an
   * event, a decision, a record of any other kind that was touched (it may turn out unchanged). The host makes a
   * batch at a control tick when this says so, and otherwise at its stated interval (`UniverseHost.batchDue`).
   */
  get decided(): boolean {
    return this.pending.length > 0 || this.effects.length > 0 || changedBeyondState(this);
  }

  /**
   * The number of the batch that holds, or will hold, everything decided so far (against `storage.durableSeq`:
   * what is not durable yet is provisional, 15.1; nothing of it may be told to a player before, `ToldAt`).
   */
  get writeSeq(): number {
    return this.batchSeq + (this.unwritten ? 1 : 0);
  }

  get pendingWrites(): number {
    return this.pending.length;
  }

  // ---------------------------------------------------------------------------------------- vessels

  /** The row `id`, or the row that now holds what `id` named (lineage: `mergedInto`), or null. */
  vessel(id: string): VesselRec | null {
    return vesselOfRows(this.vessels, id);
  }

  /** The row exactly `id` (a tombstone included). */
  row(id: string): VesselRec | null {
    return this.vessels.get(id) ?? null;
  }

  /** Enter a new vessel as a passive row held by the directory. Throws when the id was ever used. */
  addVessel(v: NewVessel, wallMs = this.wall): VesselRec {
    if (this.issuedIds.has(v.id)) throw new Error(`universe: vessel id "${v.id}" was issued before (ids are never reused)`);
    const rec = new VesselRec(v.id, v.kind, v.crafts, v.tick, v.bodyId, v.radius, v.massKg);
    rec.watch = this.rowWatch;
    rec.landed = v.landed;
    rec.foot = v.foot ?? null;
    rec.x = v.r.x;
    rec.y = v.r.y;
    rec.z = v.r.z;
    rec.vx = v.v.x;
    rec.vy = v.v.y;
    rec.vz = v.v.z;
    rec.expiryBaseWallMs = wallMs;
    this.vessels.set(rec.id, rec);
    this.passiveCount++;
    this.indexPassive(rec);
    this.indexOwners(rec);
    this.writeRow(rec);
    return rec;
  }

  /** Enter what a row carries in the indexes: where each craft is, and whose it is (or whose it was when it was abandoned docked). */
  indexOwners(rec: VesselRec): void {
    for (const c of rec.crafts) {
      this.carriers.enterVessel(c.craftId, rec.id);
      const id = c.ownerId ?? c.abandonedBy;
      if (id === null) continue;
      // AN OWNER HAS AN ACCOUNT RECORD (review 1, finding 19's rest). A craft whose owner the directory had never
      // heard of (a vessel entered by a host, a row made before its owner's first session) read as "lapsed at 0":
      // the first sweep took it at once. The owner is on record from the moment a craft is its own, last seen now.
      if (c.ownerId !== null) for (const account of ownersBehind(this, c.ownerId)) this.account(account);
      for (const who of c.placedBy === undefined ? [id] : [id, c.placedBy]) {
        let set = this.owned.get(who);
        if (!set) this.owned.set(who, (set = new Set()));
        set.add(rec.id);
      }
    }
  }

  /** Take a row out of the indexes (before its crafts change, or when it goes). */
  unindexOwners(rec: VesselRec): void {
    for (const c of rec.crafts) {
      this.carriers.leaveVessel(c.craftId, rec.id);
      const id = c.ownerId ?? c.abandonedBy;
      if (id === null) continue;
      for (const who of c.placedBy === undefined ? [id] : [id, c.placedBy]) {
        const set = this.owned.get(who);
        set?.delete(rec.id);
        if (set?.size === 0) this.owned.delete(who);
      }
    }
  }

  /** Reopen a tombstone row with a new state (a craft that undocks alone gets its own row back). */
  reopen(id: string, v: Omit<NewVessel, 'id'>): VesselRec {
    const rec = this.vessels.get(id);
    if (!rec || rec.status !== 'tombstone') throw new Error(`universe: "${id}" is not a tombstone`);
    rec.status = 'passive';
    rec.expiryBaseWallMs = this.wall;
    rec.kind = v.kind;
    rec.crafts = v.crafts;
    this.indexOwners(rec);
    rec.mergedInto = null;
    rec.splitInto = null;
    rec.lineageTick = null;
    this.setState(rec, v.tick, v.bodyId, v.landed, v.r, v.v, v.foot);
    rec.radius = v.radius;
    rec.massKg = v.massKg;
    this.passiveCount++;
    this.indexPassive(rec);
    this.writeRow(rec);
    return rec;
  }

  /** Set the state of a row at a tick (`foot`: its footprint, when it is at rest and measured). U1: a head never decreases (`headHome` is the one way back). */
  setState(rec: VesselRec, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3, foot: Footing | null = null): void {
    if (tick < rec.headTick) throw new Error(`universe: head of "${rec.id}" would decrease from ${rec.headTick} to ${tick} (U1)`);
    this.changed.mirrors.add(rec.id);
    // (A row stated under the passive index stays in the part of it that fits where it is.)
    const indexed = this.resting.has(rec.id) || (landed && (this.wanderers.has(rec.id) || this.shells.get(rec.bodyId)?.has(rec.id) === true));
    if (indexed) this.unindexPassive(rec);
    if (rec.bodyId !== bodyId) this.rowsChanged.add(rec.id);
    // (Standing on its pad before lift-off is no landing: the launch is still ahead.)
    if (rec.underRange && (landed ? rec.pad === null || rec.liftoffTick !== null : bodyId !== rec.bodyId || v3.len(r) - this.system.body(bodyId).radius > this.rules.pads.rangeTop)) {
      rec.underRange = false;
      rec.rangeWarnedTick = null;
    }
    rec.headTick = tick;
    rec.bodyId = bodyId;
    rec.landed = landed;
    rec.foot = foot;
    rec.x = r.x;
    rec.y = r.y;
    rec.z = r.z;
    rec.vx = v.x;
    rec.vy = v.y;
    rec.vz = v.z;
    if (indexed) this.indexPassive(rec);
  }

  /**
   * U1's ONE EXCEPTION: THE HEAD OF A PARKED ROW THAT STANDS AHEAD OF THE LIVE CLOCK GOES BACK, TO EXACTLY THE LIVE TICK
   * (`homecoming.bringHome` alone says when). `coast`: its state there on the orbit it is on; null for a row at rest, whose
   * place on its body holds at any tick. Every tick stored with the vessel goes back by as much, so that what it counts from
   * them - its age, its mission time, the seniority of its craft - is its own time still.
   */
  headHome(rec: VesselRec, coast: { r: Vec3; v: Vec3 } | null): void {
    const live = this.liveTick();
    const back = rec.headTick - live;
    if (rec.status !== 'passive' || back <= 0 || rec.landed !== (coast === null)) throw new Error(`universe: "${rec.id}" (${rec.status}, head ${rec.headTick}) cannot come home to ${live} (U1)`);
    this.changed.mirrors.add(rec.id);
    rec.headTick = live;
    if (coast) {
      rec.x = coast.r.x;
      rec.y = coast.r.y;
      rec.z = coast.r.z;
      rec.vx = coast.v.x;
      rec.vy = coast.v.y;
      rec.vz = coast.v.z;
    }
    rec.crafts = rec.crafts.map(({ broughtBy: _, ...c }) => ({ ...c, joinedTick: c.joinedTick - back }));
    if (rec.restSinceTick !== null) rec.restSinceTick -= back;
    if (rec.clearedTick !== null) rec.clearedTick -= back;
    if (rec.liftoffTick !== null) rec.liftoffTick -= back;
    if (rec.rangeWarnedTick !== null) rec.rangeWarnedTick -= back;
    // (The rows its craft had before they docked: a craft that parts from it now takes up its own again, at this time.)
    const aboard = new Set(rec.crafts.map((c) => c.craftId));
    for (const [id, old] of this.vessels) {
      if (old.status !== 'tombstone' || old.headTick <= live || !(aboard.has(id) || this.vessel(id) === rec)) continue;
      old.headTick = live;
      if (old.lineageTick !== null) old.lineageTick = Math.min(old.lineageTick, live);
      this.writeRow(old);
    }
  }

  /** The row as it is written ahead. */
  rowOf(rec: VesselRec): VesselRow {
    return {
      vesselId: rec.id,
      kind: rec.kind,
      status: rec.status,
      holder: rec.holder,
      epoch: rec.epoch,
      headTick: rec.headTick,
      state:
        rec.status === 'tombstone'
          ? null
          : rec.landed
            ? { kind: 'landed', bodyId: rec.bodyId, latitude: rec.x, longitude: rec.y, altitude: rec.z }
            : { kind: 'conic', bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } },
      radius: rec.radius,
      massKg: rec.massKg,
      crafts: rec.crafts.map((c) => ({ ...c })),
      clockId: rec.clockId,
      reservation: rec.reservation ? { islandId: rec.reservation.islandId, clockId: rec.reservation.clockId, epoch: rec.reservation.epoch, committed: rec.reservation.committed } : null,
      mergedInto: rec.mergedInto,
      splitInto: rec.splitInto ? [...rec.splitInto] : null,
      lineageTick: rec.lineageTick,
      expiryBaseWallMs: rec.expiryBaseWallMs,
      reservationTick: rec.reservation ? rec.reservation.tick : null,
      pad: rec.pad,
      fate: rec.clockId !== null && (this.fateWatch.get(rec.clockId)?.has(rec.id) ?? false),
      live: {
        foot: footCopy(rec.foot),
        integrated: rec.integrated,
        inContact: rec.inContact,
        softCapture: rec.softCapture,
        committedUpMs: rec.committedUpMs,
        revision: rec.revision,
        toldUpMs: rec.toldUpMs,
        restSinceTick: rec.restSinceTick,
        clearedTick: rec.clearedTick,
        liftoffTick: rec.liftoffTick,
        underRange: rec.underRange,
        rangeWarnedTick: rec.rangeWarnedTick,
        // (A tombstone has no state; a restart holds what the directory held of it.)
        ...(rec.status === 'tombstone' ? { state: this.liveOf(rec).state } : {}),
      },
    };
  }

  /** What moves between two written changes of a row (`VesselLive`). */
  liveOf(rec: VesselRec): VesselLive {
    return {
      headTick: rec.headTick,
      // (Of a tombstone: the state it had when it became one. Not a state of any vessel: a restart holds what the directory held.)
      state: rec.landed
        ? { kind: 'landed', bodyId: rec.bodyId, latitude: rec.x, longitude: rec.y, altitude: rec.z }
        : { kind: 'conic', bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } },
      radius: rec.radius,
      massKg: rec.massKg,
      foot: footCopy(rec.foot),
      integrated: rec.integrated,
      inContact: rec.inContact,
      softCapture: rec.softCapture,
      committedUpMs: rec.committedUpMs,
      revision: rec.revision,
      toldUpMs: rec.toldUpMs,
      restSinceTick: rec.restSinceTick,
      clearedTick: rec.clearedTick,
      liftoffTick: rec.liftoffTick,
      underRange: rec.underRange,
      rangeWarnedTick: rec.rangeWarnedTick,
    };
  }

  /**
   * A change of a row that the census is told of. The row is written ahead by the next batch AS IT STANDS
   * THEN: one `vessel` write per row and batch, whatever the number of changes (review 1, finding 3).
   */
  writeRow(rec: VesselRec): void {
    this.revise(rec);
    this.changed.rows.add(rec.id);
    this.effect({ kind: 'census', vesselId: rec.id });
  }

  /** What the documents say of a row changed: its revision moves, and those who read only changed rows look at it. The one place a revision moves. */
  revise(rec: VesselRec): void {
    rec.revision++;
    this.rowsChanged.add(rec.id);
    this.resting.mark(rec);
  }

  /** Make a row a tombstone: no state, its links and the tick of the operation. */
  entomb(rec: VesselRec, tick: number, mergedInto: string | null, splitInto: string[] | null): void {
    if (rec.status === 'passive') {
      this.passiveCount--;
      this.unindexPassive(rec);
    }
    this.leaveClock(rec);
    this.unindexOwners(rec);
    rec.status = 'tombstone';
    rec.islandId = null;
    rec.reservation = null;
    rec.mergedInto = mergedInto;
    rec.splitInto = splitInto;
    rec.lineageTick = tick;
    rec.crafts = [];
    this.chains.delete(rec.id);
    this.coasts.delete(rec.id);
    this.writeRow(rec);
  }

  /** Delete a vessel at every universe time at once, with its worldline (15.5). The id stays issued. `seen`: `shipEnded`. */
  deleteRow(rec: VesselRec, reason: RemovalReason, tick: number | null, seen: ReadonlySet<string>): void {
    if (rec.status === 'passive') {
      this.passiveCount--;
      this.unindexPassive(rec);
    }
    this.leaveClock(rec);
    this.unindexOwners(rec);
    this.vessels.delete(rec.id);
    this.rowsChanged.add(rec.id);
    this.goneIds.add(rec.id);
    this.chains.delete(rec.id);
    this.coasts.delete(rec.id);
    this.deferred.delete(rec.id);
    // (The store drops the live part with the row.)
    this.changed.written.get('mirror')?.delete(rec.id);
    this.write({ kind: 'removed', vesselId: rec.id, reason, wallMs: this.wall });
    // (What was anchored has not ended: it stands in a town.)
    if (reason !== 'anchored') for (const c of rec.crafts) this.shipEnded(rec, c, reason, tick, seen);
    this.effect({ kind: 'removed', vesselId: rec.id, reason, tick });
  }

  /**
   * A SHIP HAS ENDED (15.5): its row is removed, or nothing that is left of it can be flown. Said to the feed, and
   * kept for its owner unless she saw it from her seat (`seen`): one who left the ship and stays in the menu sees
   * no more of it than one who closed the page. What a ship leaves behind - a spent stage, a broken-off piece - has
   * no command and is no ship: its end is no news of the ship.
   */
  shipEnded(rec: VesselRec, craft: Craft, reason: ShipEnd, tick: number | null, seen: ReadonlySet<string> = NOBODY): void {
    // (One of the world's things that is put away has gone home.)
    if (!isCraft(this, craft) || (craft.ownerId === WORLD_OWNER && reason === 'recovered')) return;
    this.effect({ kind: 'shipEnded', vesselId: rec.id, name: craft.ownerId !== null && !this.crews.has(craft.ownerId) ? `${this.callsignOf(craft.ownerId)}'s ${craft.name}` : craft.name, ownerId: craft.ownerId, reason, tick: tick ?? rec.headTick });
    if (craft.ownerId === null) return;
    for (const owner of ownersBehind(this, craft.ownerId)) {
      // (A pad's roll-back is told at once to whoever has a session.)
      if (seen.has(owner) || (reason === 'rolledBack' && sessionOf(this, owner)?.connected)) continue;
      this.wentWhileAway(rec, craft, owner, reason);
    }
  }

  /** Nobody can command a vessel that leaves its island: it is debris from here. (A ship that broke up there has ended already: `lineage.shipsBroken`.) */
  uncommanded(rec: VesselRec): void {
    for (const c of rec.crafts) {
      if (!c.command) continue;
      this.shipEnded(rec, c, 'destroyed', null);
      c.command = false;
    }
  }

  /**
   * A ship is no longer its owner's: it ended, or somebody took it after its owner had not been seen for too long. Kept
   * for its owner's return (`Universe.removedWhileAway`), the newest `removedShipsMax` of an account.
   */
  wentWhileAway(rec: VesselRec, craft: Craft, ownerId: AccountId, reason: ShipEnd): void {
    if (!isCraft(this, craft)) return;
    const list = this.account(ownerId).removedShips;
    this.touch('account', ownerId);
    list.push({ craftId: craft.craftId, vesselId: rec.id, name: craft.name, vehicleId: craft.vehicleId, reason, removedWallMs: Math.round(this.wall) });
    const over = list.length - WIRE_CONSTANTS.removedShipsMax;
    if (over <= 0) return;
    list.splice(0, over);
    const pilot = sessionOf(this, ownerId);
    if (pilot) pilot.removedTold = Math.max(0, pilot.removedTold - over);
  }

  /**
   * THE RANGE MOVED A VESSEL (U5 at the timeout, or a tow off a pad: `away` names the vessel or the pad): each of its craft whose owner has no session is kept for that
   * owner's return, as a removal is (`Universe.movedWhileAway`; the newest `removedShipsMax` of an account). An
   * owner with a session is told now, when aboard by the notice of the move.
   */
  rangeMoved(rec: VesselRec, awayFromVesselId: string, distance: number): void {
    for (const craft of rec.crafts) {
      for (const ownerId of craft.ownerId === null ? [] : ownersBehind(this, craft.ownerId)) {
        if (sessionOf(this, ownerId)?.connected) continue;
        const list = (this.account(ownerId).movedShips ??= []);
        this.touch('account', ownerId);
        list.push({ craftId: craft.craftId, vesselId: rec.id, name: craft.name, vehicleId: craft.vehicleId, awayFromVesselId, distance, movedWallMs: this.wall });
        if (list.length > WIRE_CONSTANTS.removedShipsMax) list.splice(0, list.length - WIRE_CONSTANTS.removedShipsMax);
      }
    }
  }

  /** Take a vessel off the clock it is on or paced by. */
  leaveClock(rec: VesselRec): void {
    if (rec.clockId === null) return;
    this.clocks.get(rec.clockId)?.vessels.delete(rec.id);
    this.fateWatch.get(rec.clockId)?.delete(rec.id);
    rec.clockId = null;
  }

  // ------------------------------------------------------------------------------ the passive index

  /** True when the row coasts on a closed orbit that is clear for ever (a member of its body's shell set). */
  private clearOrbit(rec: VesselRec): boolean {
    const body = this.system.body(rec.bodyId);
    return orbitClearForEver(this.system, makeOrbit(rec.bodyId, body.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS));
  }

  indexPassive(rec: VesselRec): void {
    this.rowsChanged.add(rec.id);
    if (rec.landed) this.resting.add(rec);
    else if (this.clearOrbit(rec)) {
      let set = this.shells.get(rec.bodyId);
      if (!set) this.shells.set(rec.bodyId, (set = new Set()));
      set.add(rec.id);
      this.shellLog.push({ seq: ++this.shellSeq, id: rec.id, bodyId: rec.bodyId });
      if (this.shellLog.length > 2 * SHELL_LOG_KEPT) this.shellLog.splice(0, this.shellLog.length - SHELL_LOG_KEPT);
    } else this.wanderers.add(rec.id);
  }

  unindexPassive(rec: VesselRec): void {
    this.rowsChanged.add(rec.id);
    this.resting.delete(rec.id);
    this.shells.get(rec.bodyId)?.delete(rec.id);
    this.wanderers.delete(rec.id);
  }

  // ----------------------------------------------------------------------------------------- chains

  /** The head of a row: the clock's committed tick while it cruises (it is on rails on that clock), else the stored head. */
  headOf(rec: VesselRec): number {
    return headOfRow(rec, (clockId) => this.clocks.get(clockId), (clock) => this.tickOf(clock));
  }

  /**
   * The coast of a row from its stored head, computed at least up to `toTick` (U14: lazily, at most
   * `forecastMaxPatches` patches). Null for a landed row and for a tombstone.
   */
  chainOf(rec: VesselRec, toTick: number): ForecastChain | null {
    if (rec.landed || rec.status === 'tombstone') return null;
    if (this.reads > 0 && rec.islandId !== null) return this.coastRead(rec, toTick);
    let chain = this.chains.get(rec.id);
    if (!chain || chain.headTick > rec.headTick) {
      chain = createChain({ bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick);
      this.chains.set(rec.id, chain);
    }
    const before = chain.patches.length;
    const beforeEnd = chain.endTick;
    const beforeEnded = chain.terminal !== null || chain.capped;
    const beforeHorizon = chain.horizonTick;
    extendChain(this.system, chain, toTick, { maxPatches: this.rules.time.forecastMaxPatches, terrainHeight: this.terrainHeight, lostDistance: this.rules.expiry.lostDistance });
    if (chain.patches.length !== before || chain.endTick !== beforeEnd || (chain.terminal !== null || chain.capped) !== beforeEnded || chain.horizonTick !== beforeHorizon) {
      // HOW FAR A CHAIN IS COMPUTED IS STATE (U2: the solid window ends where the computed chain ends). The chain is
      // a function of where it starts and of the ticks it was asked to reach, in order: those are what is stored
      // (`chain/<vesselId>`), and a restart computes the same chain from them.
      (chain.asked ??= []).push(toTick);
      this.touch('chain', rec.id);
    }
    if (rec.status === 'passive' && (chain.patches.length !== before || chain.endTick !== beforeEnd)) {
      // New forecast patches are worldline segments, published with their validity (U14).
      // A closed orbit that is clear for ever is the row's own state: nothing to store beside it.
      for (let i = Math.max(0, before - 1); chain.terminal !== 'clear' && i < chain.patches.length; i++) {
        const p = chain.patches[i]!;
        this.write({ kind: 'worldline', row: { vesselId: rec.id, kind: 'forecast', bodyId: p.bodyId, fromTick: p.fromTick, toTick: Math.min(p.toTick, TICK_FOR_EVER), r: p.orbit.r0, v: p.orbit.v0, samples: null } });
      }
      this.effect({ kind: 'census', vesselId: rec.id });
    }
    return chain;
  }

  /**
   * A DOCUMENT IS MADE: what `make` asks of the coast of a row AN ISLAND FLIES is computed and handed back
   * without being kept. A read of a document does not write.
   *
   * WHY THOSE ROWS: how far a chain is computed is state (above), and `asked` is what a restart makes the same
   * chain from. But the head of a row an island flies moves with every report, and its chain is void with it
   * (`islands.report`): a gateway that asks the own clock's message of a session at every pass (where is the
   * craft NOW, for the warp its altitude and the launch range allow: `clockPlan.situation`) made the chain again
   * at every pass, with one tick asked, and that was a row of `chain` and a batch behind every pass of every
   * flying session, each of them the state of a question, not of the universe. Nothing a session is shown of
   * such a row comes from the stored chain that does not come from the row's own state, which the report's
   * batch holds. A DECISION (a clock's plan, a screening, a fate) asks outside `reading`, and what it had
   * computed is kept and written as before; the chain of a row no island flies (passive, cruising) stays where
   * it is extended, by a read too: its head does not move, it is computed once, and what a viewer had computed
   * further is published (U14).
   */
  reading<T>(make: () => T): T {
    this.reads++;
    try {
      return make();
    } finally {
      this.reads--;
    }
  }

  /**
   * The coast of a row an island flies, for a read: the kept chain where it reaches `toTick` as it stands, else
   * A COPY of it (or a chain from the row's head when none is kept) extended to `toTick` - `extendChain` is a
   * function of the chain as it stands and of the tick asked for, and replaces the patches it computes, so the
   * copy is what the kept chain would have become and the kept chain is not touched. The copy is remembered
   * while the row and the kept chain stand as they stood when it was made (a memo: no state, never written, a
   * restart computes it when it is asked again).
   */
  private coastRead(rec: VesselRec, toTick: number): ForecastChain {
    const held = this.chains.get(rec.id);
    const kept = held && held.headTick <= rec.headTick ? held : null;
    if (kept && kept.patches.length > 0 && (kept.terminal !== null || kept.capped || kept.endTick >= toTick)) return kept;
    let memo = this.coasts.get(rec.id);
    const stands = memo !== undefined && (kept ? memo.of === kept && memo.patches === kept.patches : memo.of === null && memo.chain.headTick === rec.headTick && memo.chain.start.bodyId === rec.bodyId && memo.chain.start.r.x === rec.x && memo.chain.start.r.y === rec.y && memo.chain.start.r.z === rec.z && memo.chain.start.v.x === rec.vx && memo.chain.start.v.y === rec.vy && memo.chain.start.v.z === rec.vz);
    if (!memo || !stands) {
      const chain: ForecastChain = kept ? { ...kept, work: 0 } : createChain({ bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick);
      delete chain.asked;
      memo = { chain, of: kept, patches: kept ? kept.patches : null };
      this.coasts.set(rec.id, memo);
    }
    extendChain(this.system, memo.chain, toTick, { maxPatches: this.rules.time.forecastMaxPatches, terrainHeight: this.terrainHeight, lostDistance: this.rules.expiry.lostDistance });
    return memo.chain;
  }

  /** A commit changed the row's orbit: its forecast is discarded (U14). */
  discardChain(rec: VesselRec): void {
    if (this.chains.delete(rec.id) && rec.status === 'passive') this.write({ kind: 'forecastDiscarded', vesselId: rec.id });
  }

  /**
   * Position and velocity of a row at `tick` in the root frame; null when it is not computed there (before
   * its head, past its chain). A landed row turns with its body.
   */
  stateAt(rec: VesselRec, tick: number): { r: Vec3; v: Vec3; bodyId: string } | null {
    const known = stateOffChain(this.system, rec, tick);
    if (known !== undefined) return known;
    const chain = this.chainOf(rec, tick);
    if (!chain) return null;
    const s = chainStateAt(chain, tick);
    if (!s) return null;
    return { r: rootPosition(this.system, s.bodyId, s.r, tick), v: rootVelocity(this.system, s.bodyId, s.v, tick), bodyId: s.bodyId };
  }

  /** Distance between two rows' bounding spheres' centres and their closing speed at `tick`; null when either is not computed there. */
  separation(a: VesselRec, b: VesselRec, tick: number): { distance: number; closingSpeed: number } | null {
    const sa = this.stateAt(a, tick);
    const sb = this.stateAt(b, tick);
    if (!sa || !sb) return null;
    const dx = sb.r.x - sa.r.x;
    const dy = sb.r.y - sa.r.y;
    const dz = sb.r.z - sa.r.z;
    const distance = Math.hypot(dx, dy, dz);
    const closingSpeed = distance > 0 ? -((sb.v.x - sa.v.x) * dx + (sb.v.y - sa.v.y) * dy + (sb.v.z - sa.v.z) * dz) / distance : 0;
    return { distance, closingSpeed };
  }

  // --------------------------------------------------------------------------------------- accounts

  account(id: string, callsign = id): AccountRec {
    let a = this.accounts.get(id);
    if (!a) {
      a = { id, callsign, sessions: 0, lastSessionWallMs: this.wall, links: new Set(), follow: null, timeMessageUpMs: [], cpuSpent: [], lastProposalUpMs: null, cooldowns: new Map(), removedShips: [] };
      this.accounts.set(id, a);
    } else this.touch('account', id);
    return a;
  }

  callsignOf(accountId: string): string {
    return this.accounts.get(accountId)?.callsign ?? accountId;
  }

  /**
   * The pilots aboard a vessel. A pilot seated at HOLD is not aboard for any purpose of a clock (the vessel is
   * passive and the pilot is on a clock of its own); `withHolding` counts it too (a removal unseats it).
   */
  pilotsAboard(vesselId: string, withHolding = false): PilotRec[] {
    return pilotsAboardOf(this.pilots.values(), vesselId, withHolding);
  }

  /** U6: a bound member who gave no input for `idleTime` with a quiescent or docked vessel, or who is disconnected, does not block. */
  isIdle(who: PrincipalId): boolean {
    const p = this.pilots.get(who);
    if (!p) return true;
    if (!p.connected) return true;
    if (this.up - p.lastInputUpMs < this.rules.time.idleTime * 1000) return false;
    const rec = p.vesselId !== null ? this.vessel(p.vesselId) : null;
    return !rec || !rec.integrated;
  }

  /** The accounts behind the owned craft of a row: of a crew's its members, of the world's nobody. */
  ownersOf(rec: Parameters<typeof ownersOfRow>[0]): AccountId[] {
    return [...new Set(ownersOfRow(rec).flatMap((id) => ownersBehind(this, id)))];
  }

  /** The advance policy of one craft, ticks (U2): its owner's value, else the default of its kind; never past the guard band. */
  advancePolicyTicks(craft: Craft): number {
    // (What is the world's is nowhere but in the present.)
    if (craft.ownerId === WORLD_OWNER) return 0;
    const t = this.rules.time;
    const seconds = craft.advanceLimit ?? (craft.station ? t.advanceLimitStation : t.advanceLimitDefault);
    return ticksOf(Math.min(seconds, t.leadCap - t.advanceGuardBand));
  }
}
