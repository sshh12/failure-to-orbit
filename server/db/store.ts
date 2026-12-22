/**
 * THE STORE OVER POSTGRES (docs/ARCHITECTURE.md 15.2, 15.3): `UniverseStorage` of the storage contract
 * (src/core/contracts/universe.ts), held to it by `tests/universe/storage-contract.ts`.
 *
 * THE SINGLE BATCH WRITER. `write` takes a batch of the directory and returns at once; while anything waits, ALL
 * the batches taken since the last transaction are written in ONE transaction on the writer connection, begun
 * early enough for the oldest of them to be durable `intervalMs` (250 ms) after its hand-over (`arm`), and
 * `durableSeq` moves to the last of them. The contract allows that merge and says what it may
 * keep: the newest document of a `(table, key)`, the newest row of a vessel, the newest checkpoint of an island;
 * journal rows are all kept, and never half a batch. The transaction
 *
 *   1. reads the lease's token under a share lock and stops when it is not this writer's (15.3: the old
 *      directory's writes fail from the moment the token moves; `LeaseLost`);
 *   2. passes over what the store already holds (`store_head.seq`: facts are idempotent, 15.4);
 *   3. writes the documents, the vessel rows with their derived columns and craft, the worldlines, the stored
 *      vessels, ONE journal chunk per island (its rows packed and deflated), the checkpoints, the events;
 *   4. moves `meta.change_seq` when it wrote anything but the head (15.2: what "something changed" means to the
 *      dump job; a heartbeat batch writes the head alone and does not move it);
 *   5. moves `store_head`.
 *
 * `island_jrnl`, `island_ckpt` and `event_log` are insert-only and partitioned on the transaction's wall time;
 * `makeAhead` makes the partitions of the next half hour on the spare connection, without waiting behind a reader
 * (review 2's finding 10; the writer makes one itself only where nobody made it ahead, and counts it), and
 * `dropExpired` drops the ones the retention rule lets go of. A failed transaction changes nothing and its batches are KEPT, in order: the store
 * pauses, tells its owner (`onFault`), and writes them once when it is resumed (a Postgres restart, 15.4).
 *
 * THE READ SIDE (`read`): what the store holds as of its last durable batch, in one read-only snapshot.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type pg from 'pg';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { SetAsideRow } from '../shard/setAside';
import { DIRECTORY_TABLES, type DirectoryTable, type DirectoryWrite, type IslandCheckpoint, type JournalRow, type RemovalReason, type StoredUniverse, type StoredValue, type UniverseStorage, type VesselRow, type WorldlineRow } from '@/core/contracts/universe';
import { docFromText, docToText } from '../doc';
import { pack, unpack } from '../pack';
import type { UsageRow } from '../usage';
import type { Db } from './pool';
import { probeTimerLateness, WriterReserve } from './reserve';
import { VESSEL_STATE } from './schema';

export interface StoreBatch {
  seq: number;
  upMs: number;
  wallMs: number;
  writes: DirectoryWrite[];
}

/** The writer's token is not the lease's any more: another directory holds the lobby. Nothing was written. */
export class LeaseLost extends Error {
  constructor(held: string, found: string | null) {
    super(`the writer lease moved: this writer holds token ${held}, the row holds ${found ?? 'none'}`);
  }
}

export interface StoreOptions {
  db: Db;
  /** The lease's name and the token this writer holds (null: no lease, nothing may be written). */
  leaseName: string;
  token: () => bigint | null;
  /** The age a batch may reach before it is durable, ms (15.1, 15.3: 250): the writer's interval, counted from the batch's hand-over (`arm`). */
  intervalMs: number;
  /** What of the interval is kept beside the measured commit, ms (`arm`; absent: 0, the interval is the wait for a turn alone). */
  marginMs?: number;
  /** What `dyn` and the checkpoints are written under (15.2 `codec_version`, `defs_hash`). */
  codec: () => { vessel: number; island: number; defsHash: string };
  /** THE BUILD THAT WRITES (the bundle's id): every journal chunk carries it, and a tail of another build is named by `foreignTails`. Absent: null, which is nobody's build. */
  build?: string;
  wallMs: () => number;
  /** The last batch that is durable moved to `seq`. */
  onDurable?: (seq: number) => void;
  /** A transaction failed and its batches are kept: the store is paused until `resume`. */
  onFault?: (error: Error) => void;
  /** Hours, minutes and days the partitions of the journal, the checkpoints and the event log are kept at least. */
  retention?: { journalHours: number; checkpointMinutes: number; eventDays: number };
  /** How long a drop of the retention rule may wait for its lock before it is given up until the next sweep, ms (200). */
  retentionLockTimeoutMs?: number;
  /**
   * The writer's own time on its thread, ms: every synchronous stretch of a transaction between two answers of
   * the database (merging the batches, building the statements and their values, deflating the journal, handing
   * a statement to the driver). It is what decides whether the writer needs a thread of its own (15.3).
   */
  timed?: (ms: number) => void;
  /**
   * THE COST ACCUMULATORS (15.2 `usage_hour`, 27): the rows that are due are written IN THE NORMAL BATCH, as each
   * hour's totals (written twice, nothing changes), and `written` is told after the commit. They do not move
   * `meta.change_seq`.
   */
  usage?: { due(): UsageRow[]; written(rows: readonly UsageRow[]): void };
}

/**
 * The client's own number of an account's last input whose journal row a batch holds, and the session (its
 * token) the numbering is of: what `ResumedSeat.lastInputSeq` is after a restart of the process. It travels
 * BESIDE a batch (the storage contract knows the universe's numbers, the wire the client's) and is written in
 * the batch's transaction.
 */
export interface SessionInput {
  accountId: string;
  session: string;
  seq: number;
}

/** What the writer asks of a connection. */
interface Sql {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/** A connection whose statements tell `timed` the stretch of the caller's thread that led up to each. */
function timedSql(c: pg.Client, timed: (ms: number) => void): Sql {
  let last = performance.now();
  return {
    query: <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => {
      const answer = c.query<R>(text, values);
      timed(performance.now() - last);
      return answer.then((r) => {
        last = performance.now();
        return r;
      });
    },
  };
}

export interface StoreStats {
  transactions: number;
  batches: number;
  /** Rows written (inserted, replaced or deleted), and the bytes of their values as sent to the database. */
  rows: number;
  bytes: number;
  journalRows: number;
  journalBytesRaw: number;
  journalBytesStored: number;
  checkpoints: number;
  checkpointBytesStored: number;
  /** Commit latency of the last transactions, ms (newest last; at most 512). */
  commitMs: number[];
  /**
   * HOW OLD THE OLDEST BATCH OF EACH OF THE LAST TRANSACTIONS WAS WHEN IT BECAME DURABLE, ms (newest last; at most
   * `LAG_KEPT`): hand-over to durable, the wait for its turn and the commit together. It is what a kill can roll back
   * of a flight, less the control tick the batch's own pass stepped (the kill row's 250 ms is a bound on THIS).
   */
  lagMs: number[];
  /**
   * The largest such age since the start, with what made it: the commit's own length, how long its oldest batch had
   * waited for its turn, what the transaction held; and of the turn that began it, when the writer's timer began it
   * (null for a transaction asked at once, `flushNow`, or one that followed another's end): how late the timer fired
   * past the delay it was armed for (`lateMs`) and the reserve it was armed with (`reserveMs`).
   */
  lagMax: { ms: number; commitMs: number; waitedMs: number; batches: number; rows: number; lateMs: number | null; reserveMs: number | null } | null;
  waiting: number;
  paused: boolean;
}

const WORLDLINE_KIND: Record<WorldlineRow['kind'], number> = { conic: 0, arc: 1, landed: 2, forecast: 3 };

/**
 * How many transactions' ages the store keeps (`StoreStats.lagMs`, newest last). THE LEAD'S DECISION OF 2026-12-08
 * (builder 17's item 5): a 99th percentile of the age is read from at least 1,000 of them - one in a hundred is then
 * the tenth largest, where about 170 made it the second largest and one slow commit took it over the line - so the
 * game process's account (`/ops.json`: `lagP99` over what is kept) holds a run of four minutes at four a second.
 */
export const LAG_KEPT = 4096;
const CLOCK_KIND: Record<string, number> = { live: 0, cohort: 1, private: 2, shared: 3 };
const PAD_STATE: Record<string, number> = { reserved: 0, occupied: 1, safing: 2, done: 3 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Bytes under this are stored as they are; above, deflated when that is smaller. */
const DEFLATE_FROM = 256;

function squeeze(bytes: Uint8Array): { enc: number; data: Uint8Array } {
  if (bytes.length < DEFLATE_FROM) return { enc: 0, data: bytes };
  const d = deflateRawSync(bytes, { level: 6 });
  return d.length < bytes.length ? { enc: 1, data: d } : { enc: 0, data: bytes };
}

function unsqueeze(enc: number, data: Uint8Array): Uint8Array {
  return enc === 1 ? new Uint8Array(inflateRawSync(data)) : new Uint8Array(data);
}

/** What one transaction holds of the batches it merges. */
class Pending {
  fromSeq = 0;
  toSeq = 0;
  upMs = 0;
  wallMs = 0;
  readonly docs = new Map<string, { tbl: string; key: string; body: string | null }>();
  readonly vessels = new Map<string, VesselRow | null>();
  readonly removed: { id: string; reason: RemovalReason; wallMs: number }[] = [];
  readonly worldlines = new Map<string, { discard: boolean; rows: WorldlineRow[] }>();
  readonly dyn = new Map<string, Uint8Array | null>();
  readonly journal = new Map<string, JournalRow[]>();
  readonly checkpoints = new Map<string, IslandCheckpoint>();
  readonly outages: { from: number; to: number }[] = [];
  readonly events: { wallMs: number; tick: number | null; kind: string; data: string }[] = [];
  readonly clocks = new Map<string, Extract<DirectoryWrite, { kind: 'clock' }>['clock']>();
  readonly pads = new Map<string, Extract<DirectoryWrite, { kind: 'padInterval' }>>();
  readonly accounts = new Map<string, { lastSessionWallMs: number; sessions: number }>();
  /** The newest input number per account of the batches' own (`SessionInput`), with its session. */
  readonly inputs = new Map<string, SessionInput>();

  private doc(tbl: string, key: string, body: string | null): void {
    this.docs.set(`${tbl}\u0000${key}`, { tbl, key, body });
  }

  add(b: StoreBatch, inputs: readonly SessionInput[] = []): void {
    if (this.fromSeq === 0) this.fromSeq = b.seq;
    this.toSeq = b.seq;
    this.upMs = b.upMs;
    this.wallMs = b.wallMs;
    for (const i of inputs) this.inputs.set(i.accountId, i);
    for (const w of b.writes) {
      switch (w.kind) {
        case 'row':
          this.doc(w.table, w.key, w.row === null ? null : docToText(w.row, `${w.table}/${w.key}`));
          break;
        case 'vessel':
          this.vessels.set(w.row.vesselId, w.row);
          this.doc('mirror', w.row.vesselId, null);
          break;
        case 'removed':
          this.vessels.set(w.vesselId, null);
          this.worldlines.set(w.vesselId, { discard: true, rows: [] });
          this.doc('mirror', w.vesselId, null);
          this.doc('chain', w.vesselId, null);
          this.removed.push({ id: w.vesselId, reason: w.reason, wallMs: w.wallMs });
          this.events.push({ wallMs: b.wallMs, tick: null, kind: 'removed', data: JSON.stringify({ vesselId: w.vesselId, reason: w.reason }) });
          break;
        case 'worldline': {
          const have = this.worldlines.get(w.row.vesselId);
          if (have) have.rows.push(w.row);
          else this.worldlines.set(w.row.vesselId, { discard: false, rows: [w.row] });
          break;
        }
        case 'forecastDiscarded':
          this.worldlines.set(w.vesselId, { discard: true, rows: [] });
          break;
        case 'journal': {
          if (w.row.seq === undefined) break;
          const list = this.journal.get(w.row.islandId);
          if (list) list.push(w.row);
          else this.journal.set(w.row.islandId, [w.row]);
          break;
        }
        case 'checkpoint':
          this.checkpoints.set(w.checkpoint.islandId, w.checkpoint);
          break;
        case 'dyn':
          this.dyn.set(w.vesselId, w.bytes);
          break;
        case 'outage':
          this.outages.push({ from: w.fromWallMs, to: w.toWallMs });
          this.events.push({ wallMs: b.wallMs, tick: null, kind: 'outage', data: JSON.stringify({ fromWallMs: w.fromWallMs, toWallMs: w.toWallMs }) });
          break;
        case 'clock':
          this.clocks.set(w.clockId, w.clock);
          break;
        case 'padInterval':
          this.pads.set(`${w.siteId}/${w.padId}/${w.vesselId ?? ''}`, w);
          this.events.push({ wallMs: b.wallMs, tick: w.fromTick, kind: 'padInterval', data: JSON.stringify({ siteId: w.siteId, padId: w.padId, vesselId: w.vesselId, accountId: w.accountId, phase: w.phase, ended: w.ended }) });
          break;
        case 'account':
          this.accounts.set(w.accountId, { lastSessionWallMs: w.lastSessionWallMs, sessions: w.sessions });
          break;
        case 'reservation':
          this.events.push({ wallMs: b.wallMs, tick: w.tick, kind: 'reservation', data: JSON.stringify({ vesselId: w.vesselId, islandId: w.islandId, epoch: w.epoch, result: w.result }) });
          break;
        case 'holder':
          // The row of the same batch holds the holder and the epoch; the hand-overs themselves are not kept (they are the commonest event there is).
          break;
      }
    }
  }

  /** Whether the transaction writes anything but the head (15.2: `meta.change_seq`). */
  get changes(): boolean {
    return this.docs.size + this.vessels.size + this.removed.length + this.worldlines.size + this.dyn.size + this.journal.size + this.checkpoints.size + this.outages.length + this.events.length + this.clocks.size + this.pads.size + this.accounts.size > 0;
  }
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** The partition of a period that holds `ms`: its name's suffix and its bounds. */
export function periodOf(ms: number, minutes: number): { suffix: string; from: string; to: string; fromMs: number; toMs: number } {
  const span = minutes * 60_000;
  const fromMs = Math.floor(ms / span) * span;
  const d = new Date(fromMs);
  const day = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
  const suffix = minutes >= 1440 ? day : minutes >= 60 ? `${day}${pad2(d.getUTCHours())}` : `${day}${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}`;
  return { suffix, from: new Date(fromMs).toISOString(), to: new Date(fromMs + span).toISOString(), fromMs, toMs: fromMs + span };
}

const PARTITIONED: Record<string, number> = { island_jrnl: 60, island_ckpt: 5, event_log: 1440 };

/**
 * HOW FAR AHEAD OF NEED THE PARTITIONS ARE MADE (`makeAhead`; review 2 of this package, finding 10): every period that
 * begins within this much of now. The game role makes them at its start and once a minute, so a period is made some
 * thirty times over before its first row, each time on the spare connection without waiting behind a reader.
 */
export const PARTITIONS_AHEAD_MS = 30 * 60_000;

export class PgStore implements UniverseStorage {
  durableSeq = 0;
  private queue: StoreBatch[] = [];
  /** What travels beside a waiting batch, by the batch's number (kept with it until its transaction commits). */
  private readonly beside = new Map<number, readonly SessionInput[]>();
  /**
   * The retention rule's drops: partitions dropped, and sweeps that ended at a partition somebody held a lock on (the last
   * such); and the partitions made AHEAD of need (`makeAhead`) and those the writer still had to make on its own path (a
   * period nobody made ahead: each such is a batch that may wait behind a reader, review 2's finding 10).
   */
  readonly retention: { dropped: number; passedOver: number; lastPassedOver: string | null; madeAhead: number; aheadPassedOver: number; madeOnWriter: number; lastMadeOnWriter: string | null } = { dropped: 0, passedOver: 0, lastPassedOver: null, madeAhead: 0, aheadPassedOver: 0, madeOnWriter: 0, lastMadeOnWriter: null };
  /** When each batch that is not durable yet was handed over (`performance.now()`), by its number, oldest first. */
  private readonly handedAt = new Map<number, number>();
  private takenSeq = 0;
  /** Rows set aside at this start that no transaction has written yet (`setAside`). */
  private aside: SetAsideRow[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The writer's timer's turn that the next transaction begins with: how late it fired and the reserve it was armed with (`StoreStats.lagMax`); null once taken. */
  private turn: { lateMs: number; reserveMs: number } | null = null;
  private running: Promise<void> | null = null;
  private paused = false;
  private stopped = false;
  private readonly partitions = new Set<string>();
  /** The partitions the writer made inside the transaction under way (they go with it if it fails). */
  private madeInTx: string[] = [];
  readonly stats: StoreStats = { transactions: 0, batches: 0, rows: 0, bytes: 0, journalRows: 0, journalBytesRaw: 0, journalBytesStored: 0, checkpoints: 0, checkpointBytesStored: 0, commitMs: [], lagMs: [], lagMax: null, waiting: 0, paused: false };
  /** WHAT THE WRITER KEEPS OF ITS INTERVAL, built from what is measured on this host (./reserve.ts). */
  readonly reserve: WriterReserve;

  constructor(private readonly opts: StoreOptions) {
    this.reserve = new WriterReserve({ intervalMs: opts.intervalMs, marginMs: opts.marginMs ?? null, tickMs: (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND });
  }

  /**
   * The head the store holds (the last durable batch), read once at start: `durableSeq` goes on from it. THE HOST'S
   * TIMER IS MEASURED HERE, before the first turn (`probeTimerLateness`, about 170 ms beside the read; a writer with a
   * margin stated only): the reserve's lateness starts from it.
   */
  async open(): Promise<number> {
    const [head, lateness] = await Promise.all([
      this.opts.db.use('writer', async (c) => (await c.query<{ seq: string }>('select seq from store_head where id = 1')).rows[0]),
      this.opts.marginMs !== undefined ? probeTimerLateness() : Promise.resolve([]),
    ]);
    this.reserve.seed(lateness);
    this.durableSeq = head ? Number(head.seq) : 0;
    this.takenSeq = this.durableSeq;
    return this.durableSeq;
  }

  /** `inputs`: the pilots' last input numbers whose journal rows this batch holds (`SessionInput`), written with it. */
  write(batch: StoreBatch, inputs: readonly SessionInput[] = []): void {
    if (this.stopped) throw new Error('store: stopped');
    // A batch that was seen is passed over (the contract; a shard that re-registers sends again).
    if (batch.seq <= this.takenSeq) return;
    if (batch.seq !== this.takenSeq + 1) throw new Error(`store: batch ${batch.seq} follows batch ${this.takenSeq}: batches are numbered without gaps`);
    this.takenSeq = batch.seq;
    this.queue.push(batch);
    this.handedAt.set(batch.seq, performance.now());
    if (inputs.length > 0) this.beside.set(batch.seq, inputs);
    this.stats.waiting = this.queue.length;
    this.arm();
  }

  /**
   * Keep a stored row that could not be read, in the transaction of the next batch: called before the batch that removes
   * its ships, so the store holds either the row where it was or the row set aside.
   */
  setAside(row: SetAsideRow): void {
    this.aside.push(row);
  }

  /** How many rows the store keeps set aside, this start's and earlier ones'. */
  async keptAside(): Promise<number> {
    return this.opts.db.use('reader', async (c) => Number((await c.query<{ n: string }>('select count(*) as n from set_aside')).rows[0]!.n)).catch(() => this.aside.length);
  }

  /**
   * HOW LONG THE OLDEST BATCH THAT WAS HANDED OVER HAS NOT BEEN DURABLE, ms (null: everything handed over is
   * durable). It counts a batch that waits for its interval, one inside a transaction that has not come back,
   * and one that is kept while the store is paused alike: what the clocks may not run far ahead of (review 1,
   * finding 1: a writer that WAITS fails nothing, and nothing else measures it).
   */
  oldestUnwrittenMs(now = performance.now()): number | null {
    const first = this.handedAt.values().next();
    return first.done ? null : now - first.value;
  }

  /**
   * WHEN THE NEXT TRANSACTION BEGINS. `intervalMs` (250) IS THE AGE A BATCH MAY REACH BEFORE IT IS DURABLE, counted
   * from its hand-over: what a kill may roll back of a flight (15.1; the kill row's "at most 250 ms re-run"). So
   * the transaction of the oldest batch that waits begins when that batch is `intervalMs` old LESS what it still
   * needs: THE RESERVE (./reserve.ts): a control tick, the LARGEST commit of the recent window and the 99th
   * percentile of the lateness of the writer's own timer, measured on this host, never less than the margin of the setting and the
   * commits' 95th percentile (the reserve as it was), never more than half the interval. EVERY TURN SAYS HOW LATE
   * IT FIRED past the delay it was armed for: the reserve's lateness is kept current by the turns themselves.
   *
   * (Until builder 8 the timer was armed for a whole interval when a transaction ENDED, whatever waited by then:
   * a batch handed over as a commit began waited for that commit, the interval and its own commit, 250 + 2 x 5
   * to 40 ms, and the kill points lost up to 325 ms where the writer was "on time". Until builder 16 the reserve
   * was the margin and the commits' 95th percentile alone: on this Windows host a timer fires 0 to 15.6 ms late, and
   * a turn late by most of a grain with a commit over its 95th percentile took a batch over the line.)
   */
  private arm(): void {
    if (this.timer !== null || this.paused || this.stopped || this.queue.length === 0) return;
    const oldest = this.handedAt.get(this.queue[0]!.seq) ?? performance.now();
    const reserveMs = this.reserveMs();
    const delay = Math.max(0, this.opts.intervalMs - reserveMs - (performance.now() - oldest));
    const due = performance.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      const lateMs = performance.now() - due;
      this.reserve.late(lateMs);
      this.turn = { lateMs, reserveMs };
      void this.commit();
    }, delay);
  }

  /** What the writer keeps of the interval, ms (`WriterReserve`): never more than half of the interval. */
  reserveMs(): number {
    return this.reserve.reserveMs();
  }

  /** Write what waits now, and return when it is durable (a two-owner transition, a destructive outcome, a drain). */
  async flushNow(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.commit();
    // (Batches taken while that transaction ran.)
    if (this.queue.length > 0 && !this.paused) await this.commit();
  }

  /** Nothing more is written until `resume` (the database is gone: 15.4); what waits and what arrives is kept, in order. */
  pause(): void {
    this.paused = true;
    this.stats.paused = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * THE KEPT BATCHES ARE WRITTEN EXACTLY ONCE (15.4): a transaction whose commit the database carried out and whose
   * answer was lost with the connection is found here by the store's head, and its batches are taken out of what
   * is kept (a transaction is whole: the head is either before the first of its batches or at the last). Called
   * with the lease held again, before `resume`. Returns how many batches the database already held.
   */
  async recover(): Promise<number> {
    if (this.running) await this.running;
    const head = await this.opts.db.use('writer', async (c) => (await c.query<{ seq: string }>('select seq from store_head where id = 1')).rows[0]);
    const seq = head ? Number(head.seq) : 0;
    let n = 0;
    while (n < this.queue.length && this.queue[n]!.seq <= seq) {
      this.handedAt.delete(this.queue[n]!.seq);
      this.beside.delete(this.queue[n++]!.seq);
    }
    if (n > 0) this.queue.splice(0, n);
    this.stats.waiting = this.queue.length;
    if (seq > this.durableSeq) {
      this.durableSeq = seq;
      this.opts.onDurable?.(seq);
    }
    return n;
  }

  /** After a fault was mended (the connection is back, the lease is held again): the kept batches are written once. */
  resume(): void {
    this.paused = false;
    this.stats.paused = false;
    this.arm();
  }

  /** No further batch is taken; what waits stays where it is (the caller flushes first when it wants it written). */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private commit(): Promise<void> {
    if (this.running) return this.running.then(() => (this.queue.length > 0 && !this.paused ? this.commit() : undefined));
    if (this.queue.length === 0 || this.paused) return Promise.resolve();
    const batches = this.queue;
    this.queue = [];
    this.stats.waiting = 0;
    // (The timer's turn this transaction began with, if it did: a transaction asked at once or after another's end did not.)
    const turn = this.turn;
    this.turn = null;
    const run = (async (): Promise<void> => {
      const t0 = performance.now();
      const handed = this.handedAt.get(batches[0]!.seq) ?? t0;
      const rowsBefore = this.stats.rows;
      try {
        await this.transact(batches);
        for (const b of batches) {
          this.beside.delete(b.seq);
          this.handedAt.delete(b.seq);
        }
        this.durableSeq = batches[batches.length - 1]!.seq;
        this.stats.transactions++;
        this.stats.batches += batches.length;
        const end = performance.now();
        const ms = end - t0;
        this.stats.commitMs.push(ms);
        if (this.stats.commitMs.length > 512) this.stats.commitMs.shift();
        this.reserve.commit(ms);
        // (Hand-over to durable of the transaction's oldest batch: the wait for its turn and the commit.)
        const lag = end - handed;
        this.stats.lagMs.push(lag);
        if (this.stats.lagMs.length > LAG_KEPT) this.stats.lagMs.shift();
        if (this.stats.lagMax === null || lag > this.stats.lagMax.ms) this.stats.lagMax = { ms: lag, commitMs: ms, waitedMs: t0 - handed, batches: batches.length, rows: this.stats.rows - rowsBefore, lateMs: turn?.lateMs ?? null, reserveMs: turn?.reserveMs ?? null };
        this.opts.onDurable?.(this.durableSeq);
      } catch (e) {
        // Nothing of it was written: the batches are kept, in order, before whatever came since.
        this.queue = [...batches, ...this.queue];
        this.stats.waiting = this.queue.length;
        this.paused = true;
        this.stats.paused = true;
        this.opts.onFault?.(e as Error);
      }
    })();
    this.running = run.finally(() => {
      this.running = null;
      this.arm();
    });
    return this.running;
  }

  private count(rows: number, bytes: number): void {
    this.stats.rows += rows;
    this.stats.bytes += bytes;
  }

  /**
   * THE PERIOD's PARTITION ON THE WRITER's PATH: made ahead of need by `makeAhead`, so here it is known and nothing is done.
   * One that nobody made ahead (a store whose owner never asked, or a period every attempt to make ahead lost to a lock)
   * is made here as before - `create ... partition of` takes ACCESS EXCLUSIVE on the parent and waits behind any reader -
   * and counted (`retention.madeOnWriter`), so the operator sees it.
   */
  private async ensurePartition(c: Sql, table: string, ms: number): Promise<void> {
    const p = periodOf(ms, PARTITIONED[table]!);
    const name = `${table}_${p.suffix}`;
    if (this.partitions.has(name)) return;
    await c.query(`create table if not exists ${name} partition of ${table} for values from ('${p.from}') to ('${p.to}')`);
    this.partitions.add(name);
    this.madeInTx.push(name);
    this.retention.madeOnWriter++;
    this.retention.lastMadeOnWriter = name;
  }

  /**
   * THE PARTITIONS ARE MADE AHEAD OF NEED, OUTSIDE THE BATCH's PATH (review 2 of this package, finding 10: the writer's
   * first batch into a new period made its partition inside the batch's transaction with `create ... partition of`, which
   * takes ACCESS EXCLUSIVE on the parent and waited behind a dump's ACCESS SHARE - past the 500 ms bound every clock froze
   * until the reader ended). Every period that begins within `aheadMs` of now, of each partitioned table, ON THE SPARE
   * CONNECTION, fenced by the token like any write: the table made apart (`like` its parent) and ATTACHED, which takes SHARE
   * UPDATE EXCLUSIVE on the parent - it waits for no reader and holds up no insert - and ACCESS EXCLUSIVE only on the new,
   * empty table; with a lock timeout all the same (a schema change in progress), a period whose lock is not had in time is
   * passed over until the next call. Returns the partitions made.
   */
  async makeAhead(aheadMs = PARTITIONS_AHEAD_MS): Promise<string[]> {
    const token = this.opts.token();
    if (token === null) return [];
    const now = this.opts.wallMs();
    const lockMs = Math.max(1, Math.round(this.opts.retentionLockTimeoutMs ?? 200));
    return this.opts.db.use('spare', async (c) => {
      const have = await c.query<{ child: string }>(
        `select k.relname as child from pg_inherits i join pg_class k on k.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
          where p.relnamespace = (select oid from pg_namespace where nspname = current_schema()) and p.relname = any($1::text[])`,
        [Object.keys(PARTITIONED)],
      );
      for (const r of have.rows) this.partitions.add(r.child);
      const attached = new Set(have.rows.map((r) => r.child));
      const made: string[] = [];
      for (const [table, minutes] of Object.entries(PARTITIONED)) {
        for (let p = periodOf(now, minutes); ; p = periodOf(p.toMs, minutes)) {
          const name = `${table}_${p.suffix}`;
          if (!attached.has(name)) {
            await c.query('begin');
            try {
              await c.query(`set local lock_timeout = '${lockMs}ms'`);
              const lease = await c.query<{ token: string }>('select token from lease where name = $1 for share', [this.opts.leaseName]);
              if (!lease.rows[0] || BigInt(lease.rows[0].token) !== token) throw new LeaseLost(token.toString(), lease.rows[0]?.token ?? null);
              await c.query(`create table if not exists ${name} (like ${table} including all)`);
              await c.query(`alter table ${table} attach partition ${name} for values from ('${p.from}') to ('${p.to}')`);
              await c.query('commit');
            } catch (e) {
              await c.query('rollback').catch(() => undefined);
              if ((e as { code?: string }).code === '55P03') {
                this.retention.aheadPassedOver++;
                break;
              }
              throw e;
            }
            this.partitions.add(name);
            this.retention.madeAhead++;
            made.push(name);
          }
          if (p.toMs > now + aheadMs) break;
        }
      }
      return made;
    });
  }

  private async transact(batches: StoreBatch[]): Promise<void> {
    const token = this.opts.token();
    if (token === null) throw new LeaseLost('none', null);
    const tMerge = performance.now();
    const p = new Pending();
    for (const b of batches) p.add(b, this.beside.get(b.seq));
    this.opts.timed?.(performance.now() - tMerge);
    const codec = this.opts.codec();
    const atMs = this.opts.wallMs();
    const at = new Date(atMs).toISOString();
    const usage = this.opts.usage?.due() ?? [];
    let usageWritten = false;
    const aside = this.aside.slice();
    await this.opts.db.use('writer', async (client) => {
      const c: Sql = this.opts.timed ? timedSql(client, this.opts.timed) : client;
      await c.query('begin');
      try {
        const lease = await c.query<{ token: string }>('select token from lease where name = $1 for share', [this.opts.leaseName]);
        const found = lease.rows[0]?.token ?? null;
        if (found === null || BigInt(found) !== token) throw new LeaseLost(token.toString(), found);
        const head = await c.query<{ seq: string }>('select seq from store_head where id = 1 for update');
        if (head.rows[0] && Number(head.rows[0].seq) >= p.toSeq) {
          await c.query('rollback');
          return;
        }
        for (const r of aside) {
          const { enc, data } = squeeze(r.data);
          await c.query(
            `insert into set_aside (tbl, key, at, build, error, vessels, enc, data) values ($1, $2, $3, $4, $5, $6, $7, $8)
               on conflict (tbl, key) do update set at = excluded.at, build = excluded.build, error = excluded.error, vessels = excluded.vessels, enc = excluded.enc, data = excluded.data`,
            [r.table, r.key, at, this.opts.build ?? null, r.error, r.vessels, enc, Buffer.from(data)],
          );
        }
        await this.writeAll(c, p, codec, at, atMs);
        if (p.changes) await c.query(`update meta set value = value + 1 where key = 'change_seq'`);
        if (usage.length > 0) {
          await c.query(
            `insert into usage_hour (hour, service, seconds, gb_seconds, vcpu_seconds, egress_bytes)
               select to_timestamp(h / 1000), s, sec, gb, cpu, e::jsonb from unnest($1::float8[], $2::text[], $3::float8[], $4::float8[], $5::float8[], $6::text[]) as x(h, s, sec, gb, cpu, e)
               on conflict (hour, service) do update set seconds = excluded.seconds, gb_seconds = excluded.gb_seconds, vcpu_seconds = excluded.vcpu_seconds, egress_bytes = excluded.egress_bytes`,
            [usage.map((u) => u.hourMs), usage.map((u) => u.service), usage.map((u) => u.seconds), usage.map((u) => u.gbSeconds), usage.map((u) => u.vcpuSeconds), usage.map((u) => JSON.stringify(u.egress))],
          );
        }
        await c.query(
          `insert into store_head (id, seq, up_ms, wall_ms) values (1, $1, $2, $3)
             on conflict (id) do update set seq = excluded.seq, up_ms = excluded.up_ms, wall_ms = excluded.wall_ms`,
          [p.toSeq, p.upMs, p.wallMs],
        );
        await c.query('commit');
        this.madeInTx = [];
        usageWritten = true;
        this.aside.splice(0, aside.length);
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        // (A partition made inside the transaction went with it; those made ahead stand.)
        for (const name of this.madeInTx) this.partitions.delete(name);
        this.madeInTx = [];
        throw e;
      }
    });
    if (usageWritten) this.opts.usage?.written(usage);
  }

  /** The cost accumulators the store holds from `sinceMs` on (a start reads the month back: 27). */
  async readUsage(sinceMs: number): Promise<UsageRow[]> {
    return this.opts.db.use('reader', async (c) => {
      const rows = (
        await c.query<{ hour_ms: string; service: string; seconds: number; gb_seconds: number; vcpu_seconds: number; egress_bytes: Record<string, number> }>(
          `select extract(epoch from hour) * 1000 as hour_ms, service, seconds, gb_seconds, vcpu_seconds, egress_bytes from usage_hour where hour >= to_timestamp($1::float8 / 1000) order by hour`,
          [sinceMs],
        )
      ).rows;
      return rows.map((r) => ({ hourMs: Math.round(Number(r.hour_ms)), service: r.service, seconds: r.seconds, gbSeconds: r.gb_seconds, vcpuSeconds: r.vcpu_seconds, egress: r.egress_bytes ?? {} }));
    });
  }

  private async writeAll(c: Sql, p: Pending, codec: { vessel: number; island: number; defsHash: string }, at: string, atMs: number): Promise<void> {
    // Documents: the newest of a key, or its deletion.
    const up = [...p.docs.values()].filter((d) => d.body !== null);
    const del = [...p.docs.values()].filter((d) => d.body === null);
    if (del.length > 0) {
      await c.query(`delete from directory_doc d using unnest($1::text[], $2::text[]) as x(tbl, key) where d.tbl = x.tbl and d.key = x.key`, [del.map((d) => d.tbl), del.map((d) => d.key)]);
      this.count(del.length, 0);
    }
    if (up.length > 0) {
      await c.query(
        `insert into directory_doc (tbl, key, body) select * from unnest($1::text[], $2::text[], $3::text[])
           on conflict (tbl, key) do update set body = excluded.body`,
        [up.map((d) => d.tbl), up.map((d) => d.key), up.map((d) => d.body)],
      );
      this.count(up.length, up.reduce((n, d) => n + d.body!.length + d.key.length, 0));
    }

    // Vessel rows, with their derived columns and craft.
    const gone = [...p.vessels.entries()].filter(([, row]) => row === null).map(([id]) => id);
    const rows = [...p.vessels.values()].filter((row): row is VesselRow => row !== null);
    const touched = [...p.vessels.keys()];
    if (touched.length > 0) await c.query('delete from craft where vessel_id = any($1::text[])', [touched]);
    if (gone.length > 0) {
      await c.query('delete from vessel where id = any($1::text[])', [gone]);
      this.count(gone.length, 0);
    }
    if (p.removed.length > 0) {
      await c.query(
        `insert into vessel_removed (vessel_id, reason, wall_ms) select * from unnest($1::text[], $2::text[], $3::float8[])
           on conflict (vessel_id) do update set reason = excluded.reason, wall_ms = excluded.wall_ms`,
        [p.removed.map((r) => r.id), p.removed.map((r) => r.reason), p.removed.map((r) => r.wallMs)],
      );
      this.count(p.removed.length, p.removed.length * 24);
    }
    if (rows.length > 0) {
      const docs = rows.map((r) => docToText(r, `the row of ${r.vesselId}`));
      const expires = rows.map((r) => (r.expiresWallMs !== null && Number.isFinite(r.expiresWallMs) && Math.abs(r.expiresWallMs) < 8.0e15 ? r.expiresWallMs : null));
      await c.query(
        `insert into vessel (id, kind, state, holder, epoch, reserved_by, reserved_epoch, reserved_tick, merged_into, split_into, lineage_tick,
                             head_tick, mass, bounding_radius, pad, clock_id, island_id, expires_at, row_version, doc)
         select x.id, x.kind, x.state, x.holder, x.epoch, x.reserved_by, x.reserved_epoch, x.reserved_tick, x.merged_into,
                case when x.split_into is null then null else array(select jsonb_array_elements_text(x.split_into::jsonb)) end,
                x.lineage_tick, x.head_tick, x.mass, x.bounding_radius, x.pad, x.clock_id, x.island_id,
                case when x.expires_ms is null then null else to_timestamp(x.expires_ms / 1000.0) end, $20::bigint, x.doc
           from unnest($1::text[], $2::text[], $3::smallint[], $4::text[], $5::bigint[], $6::text[], $7::bigint[], $8::float8[], $9::text[], $10::text[],
                       $11::float8[], $12::float8[], $13::real[], $14::real[], $15::text[], $16::text[], $17::text[], $18::float8[], $19::text[])
                as x(id, kind, state, holder, epoch, reserved_by, reserved_epoch, reserved_tick, merged_into, split_into,
                     lineage_tick, head_tick, mass, bounding_radius, pad, clock_id, island_id, expires_ms, doc)
         on conflict (id) do update set kind = excluded.kind, state = excluded.state, holder = excluded.holder, epoch = excluded.epoch,
           reserved_by = excluded.reserved_by, reserved_epoch = excluded.reserved_epoch, reserved_tick = excluded.reserved_tick,
           merged_into = excluded.merged_into, split_into = excluded.split_into, lineage_tick = excluded.lineage_tick, head_tick = excluded.head_tick,
           mass = excluded.mass, bounding_radius = excluded.bounding_radius, pad = excluded.pad, clock_id = excluded.clock_id,
           island_id = excluded.island_id, expires_at = excluded.expires_at, row_version = excluded.row_version, doc = excluded.doc`,
        [
          rows.map((r) => r.vesselId),
          rows.map((r) => r.kind),
          rows.map((r) => VESSEL_STATE[r.status] ?? 0),
          rows.map((r) => (r.holder.kind === 'island' ? r.holder.islandId : 'directory')),
          rows.map((r) => r.epoch),
          rows.map((r) => r.reservation?.islandId ?? null),
          rows.map((r) => r.reservation?.epoch ?? null),
          rows.map((r) => r.reservationTick ?? null),
          rows.map((r) => r.mergedInto),
          rows.map((r) => (r.splitInto ? JSON.stringify(r.splitInto) : null)),
          rows.map((r) => r.lineageTick),
          rows.map((r) => r.headTick),
          rows.map((r) => r.massKg),
          rows.map((r) => r.radius),
          rows.map((r) => r.pad ?? null),
          rows.map((r) => r.clockId),
          rows.map((r) => (r.holder.kind === 'island' ? r.holder.islandId : null)),
          expires,
          docs,
          p.toSeq,
        ],
      );
      this.count(rows.length, docs.reduce((n, d) => n + d.length, 0));
      const crafts = rows.flatMap((r) => r.crafts.map((k) => ({ vesselId: r.vesselId, k })));
      if (crafts.length > 0) {
        await c.query(
          `insert into craft (id, vessel_id, owner_account, slot_account, vehicle_id, name, joined_tick, advance_limit_ticks, station, abandoned_by)
           select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::float8[], $8::float8[], $9::bool[], $10::text[])
           on conflict (id) do update set vessel_id = excluded.vessel_id, owner_account = excluded.owner_account, slot_account = excluded.slot_account,
             vehicle_id = excluded.vehicle_id, name = excluded.name, joined_tick = excluded.joined_tick,
             advance_limit_ticks = excluded.advance_limit_ticks, station = excluded.station, abandoned_by = excluded.abandoned_by`,
          [
            crafts.map((x) => x.k.craftId),
            crafts.map((x) => x.vesselId),
            crafts.map((x) => x.k.ownerId),
            crafts.map((x) => x.k.ownerId ?? x.k.abandonedBy),
            crafts.map((x) => x.k.vehicleId),
            crafts.map((x) => x.k.name),
            crafts.map((x) => x.k.joinedTick),
            crafts.map((x) => x.k.advanceLimit),
            crafts.map((x) => x.k.station),
            crafts.map((x) => x.k.abandonedBy),
          ],
        );
        this.count(crafts.length, crafts.length * 64);
      }
    }

    // Worldlines: a discard drops what stands, then the segments written since are appended.
    const discarded = [...p.worldlines.entries()].filter(([, w]) => w.discard).map(([id]) => id);
    if (discarded.length > 0) await c.query('delete from worldline where vessel_id = any($1::text[])', [discarded]);
    const segments = [...p.worldlines.values()].flatMap((w) => w.rows);
    if (segments.length > 0) {
      const data = segments.map((s) => docToText(s, `a worldline of ${s.vesselId}`));
      await c.query(
        `insert into worldline (vessel_id, tick_start, tick_end, kind, body_id, data)
         select * from unnest($1::text[], $2::float8[], $3::float8[], $4::smallint[], $5::text[], $6::text[])`,
        [segments.map((s) => s.vesselId), segments.map((s) => s.fromTick), segments.map((s) => s.toTick), segments.map((s) => WORLDLINE_KIND[s.kind]), segments.map((s) => s.bodyId), data],
      );
      this.count(segments.length, data.reduce((n, d) => n + d.length, 0));
    }

    // The stored vessels (15.2 `dyn`).
    const dynGone = [...p.dyn.entries()].filter(([, b]) => b === null).map(([id]) => id);
    const dynSet = [...p.dyn.entries()].filter((e): e is [string, Uint8Array] => e[1] !== null);
    if (dynGone.length > 0) await c.query('delete from vessel_dyn where vessel_id = any($1::text[])', [dynGone]);
    if (dynSet.length > 0) {
      const packed = dynSet.map(([, b]) => squeeze(b));
      await c.query(
        `insert into vessel_dyn (vessel_id, codec_version, defs_hash, enc, dyn)
         select x.id, $2::int, $3::text, x.enc, x.dyn from unnest($1::text[], $4::smallint[], $5::bytea[]) as x(id, enc, dyn)
         on conflict (vessel_id) do update set codec_version = excluded.codec_version, defs_hash = excluded.defs_hash, enc = excluded.enc, dyn = excluded.dyn`,
        [dynSet.map(([id]) => id), codec.vessel, codec.defsHash, packed.map((x) => x.enc), packed.map((x) => Buffer.from(x.data.buffer, x.data.byteOffset, x.data.byteLength))],
      );
      this.count(dynSet.length, packed.reduce((n, x) => n + x.data.length, 0));
    }

    // The journal: one chunk per island and transaction.
    if (p.journal.size > 0) {
      await this.ensurePartition(c, 'island_jrnl', atMs);
      const ids: string[] = [];
      const seqs: number[] = [];
      const seqTos: number[] = [];
      const tickFrom: number[] = [];
      const tickTo: number[] = [];
      const counts: number[] = [];
      const data: Buffer[] = [];
      for (const [islandId, list] of p.journal) {
        const raw = pack(list.map((r) => [r.seq, r.epoch, r.kind, r.tick, r.input ?? null, r.bytes ?? null]), `the journal of ${islandId}`);
        const stored = deflateRawSync(raw, { level: 6 });
        ids.push(islandId);
        seqs.push(list[0]!.seq!);
        seqTos.push(list[list.length - 1]!.seq!);
        tickFrom.push(list.reduce((m, r) => Math.min(m, r.tick), Infinity));
        tickTo.push(list.reduce((m, r) => Math.max(m, r.tick), -Infinity));
        counts.push(list.length);
        data.push(stored);
        this.stats.journalRows += list.length;
        this.stats.journalBytesRaw += raw.length;
        this.stats.journalBytesStored += stored.length;
      }
      await c.query(
        `insert into island_jrnl (island_id, seq, seq_to, tick_from, tick_to, rows, data, at, build)
         select x.*, $8::timestamptz, $9::text from unnest($1::text[], $2::bigint[], $3::bigint[], $4::float8[], $5::float8[], $6::int[], $7::bytea[]) as x`,
        [ids, seqs, seqTos, tickFrom, tickTo, counts, data, at, this.opts.build ?? null],
      );
      this.count(ids.length, data.reduce((n, d) => n + d.length, 0));
    }

    // The checkpoints: the newest of an island in this transaction; `state` null closes it.
    if (p.checkpoints.size > 0) {
      await this.ensurePartition(c, 'island_ckpt', atMs);
      const list = [...p.checkpoints.values()];
      const packed = list.map((k) => (k.bytes ? squeeze(k.bytes) : null));
      await c.query(
        `insert into island_ckpt (island_id, ord, tick, epoch, journal_seq, codec_version, defs_hash, enc, state, host, at)
         select x.island_id, $2::bigint, x.tick, x.epoch, x.journal_seq, $3::int, $4::text, x.enc, x.state, x.host, $5::timestamptz
           from unnest($1::text[], $6::float8[], $7::bigint[], $8::bigint[], $9::smallint[], $10::bytea[], $11::text[]) as x(island_id, tick, epoch, journal_seq, enc, state, host)`,
        [
          list.map((k) => k.islandId),
          p.toSeq,
          codec.island,
          codec.defsHash,
          at,
          list.map((k) => k.tick),
          list.map((k) => k.epoch),
          list.map((k) => k.journalSeq),
          packed.map((x) => x?.enc ?? 0),
          packed.map((x) => (x ? Buffer.from(x.data.buffer, x.data.byteOffset, x.data.byteLength) : null)),
          list.map((k) => docToText(k.host, `the checkpoint of ${k.islandId}`)),
        ],
      );
      const bytes = packed.reduce((n, x) => n + (x?.data.length ?? 0), 0);
      this.stats.checkpoints += list.length;
      this.stats.checkpointBytesStored += bytes;
      this.count(list.length, bytes);
    }

    if (p.outages.length > 0) {
      await c.query('insert into outage (from_wall_ms, to_wall_ms) select * from unnest($1::float8[], $2::float8[])', [p.outages.map((o) => o.from), p.outages.map((o) => o.to)]);
      this.count(p.outages.length, p.outages.length * 16);
    }

    // The derived tables of 15.2 that events feed.
    const clockGone = [...p.clocks.entries()].filter(([, k]) => k === null).map(([id]) => id);
    const clockSet = [...p.clocks.values()].filter((k): k is NonNullable<typeof k> => k !== null);
    if (clockGone.length > 0) await c.query('delete from clock where id = any($1::text[])', [clockGone]);
    if (clockSet.length > 0) {
      await c.query(
        `insert into clock (id, kind, tick0, anchor_uptime_ms, rate, until_tick)
         select * from unnest($1::text[], $2::smallint[], $3::float8[], $4::float8[], $5::float8[], $6::float8[])
         on conflict (id) do update set kind = excluded.kind, tick0 = excluded.tick0, anchor_uptime_ms = excluded.anchor_uptime_ms, rate = excluded.rate, until_tick = excluded.until_tick`,
        [clockSet.map((k) => k.id), clockSet.map((k) => CLOCK_KIND[k.kind] ?? 0), clockSet.map((k) => k.tick0), clockSet.map((k) => k.anchorUpMs), clockSet.map((k) => k.rate), clockSet.map((k) => k.untilTick)],
      );
      this.count(clockSet.length, clockSet.length * 40);
    }
    if (p.pads.size > 0) {
      const ended = [...p.pads.values()].filter((i) => i.ended);
      const live = [...p.pads.values()].filter((i) => !i.ended);
      if (ended.length > 0) {
        await c.query(
          `delete from pad_slot s using unnest($1::text[], $2::text[], $3::text[]) as x(site_id, pad_id, vessel_id)
            where s.site_id = x.site_id and s.pad_id = x.pad_id and s.vessel_id = x.vessel_id`,
          [ended.map((i) => i.siteId), ended.map((i) => i.padId), ended.map((i) => i.vesselId ?? '')],
        );
      }
      if (live.length > 0) {
        await c.query(
          `insert into pad_slot (site_id, pad_id, vessel_id, tick_from, tick_to, account_id, state)
           select * from unnest($1::text[], $2::text[], $3::text[], $4::float8[], $5::float8[], $6::text[], $7::smallint[])
           on conflict (site_id, pad_id, vessel_id) do update set tick_from = excluded.tick_from, tick_to = excluded.tick_to, account_id = excluded.account_id, state = excluded.state`,
          [live.map((i) => i.siteId), live.map((i) => i.padId), live.map((i) => i.vesselId ?? ''), live.map((i) => i.fromTick), live.map((i) => i.toTick), live.map((i) => i.accountId), live.map((i) => PAD_STATE[i.phase] ?? 0)],
        );
      }
      this.count(p.pads.size, p.pads.size * 48);
    }
    const accounts = [...p.accounts.entries()].filter(([id]) => UUID.test(id));
    if (accounts.length > 0) {
      await c.query(
        `update account a set last_session_at = to_timestamp(x.wall_ms / 1000.0), session_count = x.sessions
           from unnest($1::uuid[], $2::float8[], $3::int[]) as x(id, wall_ms, sessions) where a.id = x.id`,
        [accounts.map(([id]) => id), accounts.map(([, a]) => a.lastSessionWallMs), accounts.map(([, a]) => a.sessions)],
      );
      this.count(accounts.length, accounts.length * 16);
    }
    if (p.inputs.size > 0) {
      const inputs = [...p.inputs.values()];
      await c.query(
        `insert into session_input (account_id, session, seq) select * from unnest($1::text[], $2::text[], $3::bigint[])
           on conflict (account_id) do update set session = excluded.session, seq = excluded.seq`,
        [inputs.map((i) => i.accountId), inputs.map((i) => i.session), inputs.map((i) => i.seq)],
      );
      this.count(inputs.length, inputs.length * 24);
    }
    if (p.events.length > 0) {
      await this.ensurePartition(c, 'event_log', atMs);
      await c.query(
        `insert into event_log (at, tick, kind, data) select $1::timestamptz, x.tick, x.kind, x.data::jsonb from unnest($2::float8[], $3::text[], $4::text[]) as x(tick, kind, data)`,
        [at, p.events.map((e) => e.tick), p.events.map((e) => e.kind), p.events.map((e) => e.data)],
      );
      this.count(p.events.length, p.events.reduce((n, e) => n + e.data.length, 0));
    }
  }

  /**
   * THE RETENTION RULE (15.3). Partitions are dropped, never vacuumed:
   *   island_ckpt   every partition that ends before the one that holds the second-newest checkpoint of any
   *                 island that is not closed (its newest when it has one), and is older than the minimum;
   *   island_jrnl   every partition older than the minimum (two hours) that holds no row an island needs: no chunk
   *                 of an open island at or after its newest checkpoint's `journal_seq`, none of an island with no
   *                 checkpoint (review 2's finding 9: it was every partition before the newest checkpoint of the
   *                 OLDEST open island, so one island that coasted pinned every island's journal);
   *   event_log     older than its days.
   * An island that coasts for hours has an old checkpoint (the cadence counts ticks stepped): the journal partition
   * of its tail and the checkpoint partitions from its newest stay for as long as it does; the other islands'
   * journal does not wait for it. Returns the partitions dropped.
   */
  async dropExpired(): Promise<string[]> {
    const token = this.opts.token();
    if (token === null) return [];
    const keep = this.opts.retention ?? { journalHours: 2, checkpointMinutes: 15, eventDays: 30 };
    const now = this.opts.wallMs();
    const lockMs = Math.max(1, Math.round(this.opts.retentionLockTimeoutMs ?? 200));
    // NEVER ON THE WRITER'S CONNECTION (review 1, finding 2): a `DROP` needs ACCESS EXCLUSIVE on the partition and
    // its parent and waits behind any reader's lock (a dump holds ACCESS SHARE on every table until it ends); on the
    // writer's connection every batch waited behind it (4,009 ms in the reviewer's case). On the spare connection,
    // fenced by the token like any write, WITH A LOCK TIMEOUT: a drop that cannot have its lock within it is given
    // up and the sweep ends there (the batches that queued behind its lock request waited that long at most, once
    // a sweep); the next sweep tries again. `this.retention` says how often that happened.
    return this.opts.db.use('spare', async (c) => {
      const ranked = await c.query<{ at: Date; closed: boolean; rn: string }>(
        `select at, closed, rn from (select at, state is null as closed, row_number() over (partition by island_id order by ord desc) as rn,
                                            first_value(state is null) over (partition by island_id order by ord desc) as gone
                                       from island_ckpt) r where rn <= 2 and not gone`,
      );
      let ckptFrom = now - keep.checkpointMinutes * 60_000;
      let jrnlFrom = now - keep.journalHours * 3_600_000;
      for (const r of ranked.rows) {
        const ms = r.at.getTime();
        ckptFrom = Math.min(ckptFrom, ms);
        if (Number(r.rn) === 1) jrnlFrom = Math.min(jrnlFrom, ms);
      }
      const bounds: Record<string, number> = { island_ckpt: ckptFrom, island_jrnl: jrnlFrom, event_log: now - keep.eventDays * 86_400_000 };
      const parts = await c.query<{ parent: string; child: string }>(
        `select p.relname as parent, k.relname as child from pg_inherits i join pg_class k on k.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
          where k.relkind = 'r' and p.relnamespace = (select oid from pg_namespace where nspname = current_schema()) and p.relname = any($1::text[])`,
        [Object.keys(PARTITIONED)],
      );
      // THE JOURNAL BY WHAT EACH ISLAND NEEDS, NOT BY THE OLDEST OPEN ISLAND (review 2's finding 9: one island that stays open
      // without stepping kept its old checkpoint, and with it every island's journal, on a 5 GB volume): a journal
      // partition older than the minimum goes when NO ROW IN IT IS NEEDED - a chunk of an open island at or after that
      // island's newest checkpoint, or of an island with no checkpoint (what `read` replays). A journal row decides nothing
      // of whether an island is open, so these drops need not go oldest first. (The checkpoints keep the rule above: the
      // newest of an island says whether it is closed, so theirs go oldest first.)
      const jrnlNeeded = async (child: string): Promise<boolean> =>
        (
          await c.query<{ needed: boolean }>(
            `with newest as (select distinct on (island_id) island_id, journal_seq, state is null as closed from island_ckpt order by island_id, ord desc)
             select exists (select 1 from ${child} j left join newest n on n.island_id = j.island_id
                             where n.island_id is null or (not n.closed and j.seq_to >= n.journal_seq)) as needed`,
          )
        ).rows[0]!.needed;
      const dropped: string[] = [];
      for (const { parent, child } of parts.rows) {
        const suffix = child.slice(parent.length + 1);
        if (!/^\d{8,12}$/.test(suffix)) continue;
        const fromMs = Date.UTC(Number(suffix.slice(0, 4)), Number(suffix.slice(4, 6)) - 1, Number(suffix.slice(6, 8)), suffix.length >= 10 ? Number(suffix.slice(8, 10)) : 0, suffix.length >= 12 ? Number(suffix.slice(10, 12)) : 0);
        const toMs = fromMs + PARTITIONED[parent]! * 60_000;
        if (parent === 'island_jrnl') {
          if (toMs > now - keep.journalHours * 3_600_000 || (await jrnlNeeded(child))) continue;
        } else if (toMs > bounds[parent]!) continue;
        await c.query('begin');
        try {
          await c.query(`set local lock_timeout = '${lockMs}ms'`);
          const lease = await c.query<{ token: string }>('select token from lease where name = $1 for share', [this.opts.leaseName]);
          if (!lease.rows[0] || BigInt(lease.rows[0].token) !== token) throw new LeaseLost(token.toString(), lease.rows[0]?.token ?? null);
          await c.query(`drop table if exists ${child}`);
          await c.query('commit');
        } catch (e) {
          await c.query('rollback').catch(() => undefined);
          // (55P03 lock_not_available: somebody reads the partition or its parent. Not a fault: passed over until the next sweep.)
          if ((e as { code?: string }).code === '55P03') {
            this.retention.passedOver++;
            this.retention.lastPassedOver = child;
            break;
          }
          throw e;
        }
        this.partitions.delete(child);
        this.retention.dropped++;
        dropped.push(child);
      }
      return dropped;
    });
  }

  /** The pilots' last durable input numbers (`SessionInput`), as a restart hands them to its shard. */
  async readSessionInputs(): Promise<SessionInput[]> {
    return this.opts.db.use('reader', async (c) => {
      const rows = (await c.query<{ account_id: string; session: string; seq: string }>('select account_id, session, seq from session_input order by account_id')).rows;
      return rows.map((r) => ({ accountId: r.account_id, session: r.session, seq: Number(r.seq) }));
    });
  }

  async read(): Promise<StoredUniverse | null> {
    return this.opts.db.use('reader', async (c) => {
      await c.query('begin isolation level repeatable read read only');
      try {
        const head = (await c.query<{ seq: string; up_ms: number; wall_ms: number }>('select seq, up_ms, wall_ms from store_head where id = 1')).rows[0];
        if (!head) return null;
        const rows = new Map<DirectoryTable, Map<string, StoredValue>>();
        for (const t of DIRECTORY_TABLES) rows.set(t, new Map());
        for (const d of (await c.query<{ tbl: string; key: string; body: string }>('select tbl, key, body from directory_doc')).rows) {
          const table = rows.get(d.tbl as DirectoryTable);
          if (!table) throw new Error(`store: a document of the unknown table "${d.tbl}" (key ${d.key}) is stored: this build does not read it`);
          table.set(d.key, docFromText(d.body));
        }
        const vessels = new Map<string, VesselRow>();
        for (const v of (await c.query<{ id: string; doc: string }>('select id, doc from vessel')).rows) vessels.set(v.id, docFromText(v.doc) as unknown as VesselRow);
        const removed = new Map<string, { reason: RemovalReason; wallMs: number }>();
        for (const r of (await c.query<{ vessel_id: string; reason: string; wall_ms: number }>('select vessel_id, reason, wall_ms from vessel_removed')).rows) removed.set(r.vessel_id, { reason: r.reason as RemovalReason, wallMs: r.wall_ms });
        const worldlines = new Map<string, WorldlineRow[]>();
        for (const w of (await c.query<{ vessel_id: string; data: string }>('select vessel_id, data from worldline order by ord')).rows) {
          const row = docFromText(w.data) as unknown as WorldlineRow;
          const list = worldlines.get(w.vessel_id);
          if (list) list.push(row);
          else worldlines.set(w.vessel_id, [row]);
        }
        const dyn = new Map<string, Uint8Array>();
        for (const d of (await c.query<{ vessel_id: string; enc: number; dyn: Buffer }>('select vessel_id, enc, dyn from vessel_dyn')).rows) dyn.set(d.vessel_id, unsqueeze(d.enc, d.dyn));
        // The newest checkpoint of every island; one whose newest closes it is gone.
        const islands: StoredUniverse['islands'] = new Map();
        const newest = await c.query<{ island_id: string; tick: number; epoch: string; journal_seq: string; enc: number; state: Buffer | null; host: string }>(
          'select distinct on (island_id) island_id, tick, epoch, journal_seq, enc, state, host from island_ckpt order by island_id, ord desc',
        );
        const closed = new Set<string>();
        const from = new Map<string, number>();
        for (const k of newest.rows) {
          if (k.state === null) {
            closed.add(k.island_id);
            continue;
          }
          const checkpoint: IslandCheckpoint = { islandId: k.island_id, epoch: Number(k.epoch), tick: k.tick, journalSeq: Number(k.journal_seq), bytes: unsqueeze(k.enc, k.state), host: docFromText(k.host) };
          islands.set(k.island_id, { checkpoint, journal: [] });
          from.set(k.island_id, checkpoint.journalSeq);
        }
        const chunks = await c.query<{ island_id: string; data: Buffer }>(
          `with newest as (select distinct on (island_id) island_id, journal_seq, state is null as closed from island_ckpt order by island_id, ord desc)
           select j.island_id, j.data from island_jrnl j left join newest n on n.island_id = j.island_id
            where n.island_id is null or (not n.closed and j.seq_to >= n.journal_seq)
            order by j.island_id, j.seq`,
        );
        for (const ch of chunks.rows) {
          if (closed.has(ch.island_id)) continue;
          let island = islands.get(ch.island_id);
          if (!island) islands.set(ch.island_id, (island = { checkpoint: null, journal: [] }));
          const first = from.get(ch.island_id) ?? 0;
          for (const [seq, epoch, kind, tick, input, bytes] of unpack(new Uint8Array(inflateRawSync(ch.data))) as [number, number, JournalRow['kind'], number, unknown, Uint8Array | null][]) {
            if (seq < first) continue;
            const row: JournalRow = { islandId: ch.island_id, epoch, kind, tick, input, seq };
            if (bytes) row.bytes = bytes;
            island.journal.push(row);
          }
        }
        const outages = (await c.query<{ from_wall_ms: number; to_wall_ms: number }>('select from_wall_ms, to_wall_ms from outage order by ord')).rows.map((o) => ({ fromWallMs: o.from_wall_ms, toWallMs: o.to_wall_ms }));
        return { seq: Number(head.seq), upMs: head.up_ms, wallMs: head.wall_ms, vessels, removed, worldlines, rows, islands, dyn, outages };
      } finally {
        await c.query('commit').catch(() => undefined);
      }
    });
  }

  /**
   * The tails a restore replays that another build wrote: the journal chunks after each open island's newest checkpoint
   * whose `build` is not `build`. Such a tail may replay to another state under this build. Per island: the builds, the
   * rows, the ticks and journal numbers they span.
   */
  async foreignTails(build: string): Promise<{ islandId: string; builds: (string | null)[]; rows: number; seqFrom: number; seqTo: number; tickFrom: number; tickTo: number }[]> {
    return this.opts.db.use('reader', async (c) => {
      const r = await c.query<{ island_id: string; builds: (string | null)[]; rows: string; seq_from: string; seq_to: string; tick_from: number; tick_to: number }>(
        `with newest as (select distinct on (island_id) island_id, journal_seq, state is null as closed from island_ckpt order by island_id, ord desc)
         select j.island_id, array_agg(distinct j.build) as builds, sum(j.rows) as rows, min(j.seq) as seq_from, max(j.seq_to) as seq_to, min(j.tick_from) as tick_from, max(j.tick_to) as tick_to
           from island_jrnl j left join newest n on n.island_id = j.island_id
          where (n.island_id is null or (not n.closed and j.seq_to >= n.journal_seq)) and j.build is distinct from $1
          group by j.island_id order by j.island_id`,
        [build],
      );
      return r.rows.map((x) => ({ islandId: x.island_id, builds: x.builds, rows: Number(x.rows), seqFrom: Number(x.seq_from), seqTo: Number(x.seq_to), tickFrom: x.tick_from, tickTo: x.tick_to }));
    });
  }

  /**
   * WHAT THE STORED BLOBS WERE WRITTEN UNDER, read back (review 2, finding 12: `codec_version` and `defs_hash` were written
   * and never read): the newest checkpoint of every open island, and every vessel's `dyn`, counted by codec version and
   * library hash. The decode sweep reads every one of them under this build (older codec versions through their
   * migrations); this is what the start states of them.
   */
  async writtenUnder(): Promise<{ checkpoints: { codec: number; defsHash: string; count: number }[]; dyn: { codec: number; defsHash: string; count: number }[] }> {
    return this.opts.db.use('reader', async (c) => {
      const ck = await c.query<{ codec_version: number; defs_hash: string; n: string }>(
        `with newest as (select distinct on (island_id) codec_version, defs_hash, state from island_ckpt order by island_id, ord desc)
         select codec_version, defs_hash, count(*) as n from newest where state is not null group by 1, 2 order by 1, 2`,
      );
      const dy = await c.query<{ codec_version: number; defs_hash: string; n: string }>('select codec_version, defs_hash, count(*) as n from vessel_dyn group by 1, 2 order by 1, 2');
      const list = (rows: { codec_version: number; defs_hash: string; n: string }[]) => rows.map((x) => ({ codec: x.codec_version, defsHash: x.defs_hash, count: Number(x.n) }));
      return { checkpoints: list(ck.rows), dyn: list(dy.rows) };
    });
  }
}
