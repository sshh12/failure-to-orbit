/**
 * ROLES=game: THE COMBINED SERVER PROCESS (docs/ARCHITECTURE.md 16.1, 16.2: stages 0 and 1). On its main thread
 * the gateway, the directory role (the lease, the single batch writer, the read of a restart) and the API's
 * first routes; its shard is a worker isolate started when the process holds the lease.
 *
 *   start     the start check (15.2), and the isolate started: PREPARING until it has the definitions and the ground of
 *             the launch bodies; then STANDBY: healthy, the gateway refuses with `standby`, nothing is read or
 *             written. It asks for the lease every second.
 *   lease     the advisory lock taken: migrations, the token, the store read, the isolate told what the store held
 *             (the restore), and ACTIVE when it says `ready`.
 *   drain     (SIGTERM through the program entry, or the stack's stop message) the gateway refuses new sockets,
 *             the shard freezes every clock at a tick boundary and checkpoints every island, the last batch is
 *             made durable, the sessions are told and closed, the lease is released. The freeze is logged.
 *   recover   the lease session is gone or a batch could not be written (Postgres restarted under the live
 *             directory, 15.4): every clock freezes, the batches are kept, the lease is taken again with the
 *             next token, the kept batches are written once, the clocks run on (`recover`, below).
 *   fault     the isolate ends or says `fatal`, or the lease's token moves: the process exits WITHOUT draining
 *             (the platform's restart policy starts it again, and it recovers from the store: the
 *             whole-universe crash of 15.4). The recovery of a dead isolate inside the process is not built
 *             yet (docs/handoff/server-persistence.md).
 *
 * Routes: POST /api/account (a new account with its device key), GET /ops.json and the operator's fault
 * command behind the operator's token and switch. server/ imports nothing of deploy/: what the entry hands a
 * role is typed here by its shape.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import type pg from 'pg';
import { WebSocketServer } from 'ws';
import { DEFAULT_UNIVERSE_RULES, type StatusDocument, type UniverseRules } from '@/core/contracts/net';
import type { PackList } from '@/core/contracts/terrain';
import type { StoredUniverse } from '@/core/contracts/universe';
import { encodeDocument, WS_SERVER_OPTIONS } from '@/net';
import { requestAddress } from '../address';
import { Api } from '../api/api';
import { PlanThread } from '../api/planThread';
import { settingsFromEnv, type Env } from '../config';
import { Lease } from '../db/lease';
import { Db } from '../db/pool';
import { migrate, startCheck } from '../db/schema';
import { foreignTailReason, LeaseLost, PgStore } from '../db/store';
import { AdmissionQueue } from '../gate/admission';
import { Gateway } from '../gate/gateway';
import { gameHealth, type GameState, type HealthAnswer } from '../health';
import { Meter } from '../meter';
import { Accounts } from '../gate/identity';
import type { CensusAnswer, FromShard, IslandLine, LiveAnswer, Seed, SeedAnswer, ShardMetrics, StatusAnswer, ToShard } from '../link/messages';
import { metricsText, opsText, triggersOf, type BudgetLine } from '../ops';
import { Publisher, type DocumentSource } from '../pub/publisher';
import { ShardHost, SplitShardHost, type ShardInit, type ShardLike } from '../shard/host';
import { tilesInForce, type TileOrigin } from '../shard/tiles';
import { billedMemory, CANNOT_SEE, costOf, UsageMeter } from '../usage';

interface LoggerLike {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** What the program entry hands a role (the shape of its `RoleContext`). */
export interface RoleContextLike {
  name: string;
  env: Env;
  log: LoggerLike;
  egress: { record(route: string, bytes: number, address?: string): void };
  build: { buildId: string; commit: string | null };
  /** The entry's shared services: the pack list (10.4), where the process was configured with a bucket or a mirror. */
  services?: { packList: { get(): Promise<PackList> } | null };
  http: {
    add(handler: (req: http.IncomingMessage, res: http.ServerResponse) => boolean | Promise<boolean>, options?: { metered?: (path: string) => boolean }): void;
    /** One handler for upgrade requests (a WebSocket) on a path of the process's one port. */
    upgrade?(path: string, handler: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void): void;
    port: number | null;
  };
}

export interface RoleHandleLike {
  /** Healthy, ready, the state and how long it has stood (server/health.ts; review 2's finding 5 (b)). */
  health(): HealthAnswer;
  drain(reason: string, deadlineMs: number): Promise<void>;
  /** The role's own end for a fault (`die`: one line, no drain): what the entry calls on an uncaught exception or rejection (deploy/fault.ts). */
  fault(why: string, fields: Record<string, unknown>): void;
}

type State = GameState;

function send(res: http.ServerResponse, status: number, body: unknown): true {
  const b = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(b);
  return true;
}

async function readJson(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('the request body is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const gameRole = {
  kind: 'service' as const,
  async start(ctx: RoleContextLike): Promise<RoleHandleLike> {
    const settings = settingsFromEnv(ctx.env);
    // The address every limit is counted on (server/address.ts).
    const addressOf = (req: http.IncomingMessage): string => requestAddress(req, settings.trustedProxies);
    const instance = randomBytes(4).toString('hex');
    const log = ctx.log;
    const startedAt = Date.now();
    let state: State = 'preparing';
    /** When the role entered its state (`performance.now()`): health says how long it has stood there. */
    let stateAt = performance.now();
    /** Every change of `state` goes through here (`state = to('active')`), so that `stateAt` is its own. */
    const to = <S extends State>(next: S): S => {
      stateAt = performance.now();
      return next;
    };
    let rules: UniverseRules = DEFAULT_UNIVERSE_RULES;
    let codec = { vessel: 0, island: 0, defsHash: '' };
    let gateway: Gateway | null = null;
    let metrics: ShardMetrics | null = null;
    let ready: Extract<FromShard, { t: 'ready' }> | null = null;
    /** The decode sweep that keeps the lobby closed (state `closed`), with the rows it names. */
    let closedBy: Extract<FromShard, { t: 'closed' }>['sweep'] | null = null;
    /** A JOURNAL TAIL OF ANOTHER BUILD that keeps the lobby closed (review 2's finding 12): the reason, in words an operator acts on, and the islands. */
    let tailRefused: { reason: string; islands: Awaited<ReturnType<PgStore['foreignTails']>> } | null = null;
    /** What the stored checkpoints and vessels were written under, read back at the start (finding 12). */
    let storedUnder: Awaited<ReturnType<PgStore['writtenUnder']>> | null = null;
    let frozen: Extract<FromShard, { t: 'frozen' }> | null = null;
    let lastDrain: Record<string, unknown> | null = null;
    let droppedAfterFreeze = 0;
    /** Batches the shard marked `now` (flush-now, 15.1), and when the isolate last reported (`performance.now()`). */
    let flushNows = 0;
    let metricsAt = performance.now();
    // THE OPERATOR'S DOOR (review 1, finding 11): the token is compared in constant time (over digests, so that
    // neither its length nor its first wrong character is in the timing), and a wrong one is counted.
    const tokenDigest = settings.opsToken === null ? null : createHash('sha256').update(settings.opsToken).digest();
    const door = { refused: 0 };
    const operatorToken = (given: string | string[] | undefined): boolean => {
      if (tokenDigest !== null && typeof given === 'string' && timingSafeEqual(createHash('sha256').update(given).digest(), tokenDigest)) return true;
      door.refused++;
      return false;
    };
    // THE ADMISSION QUEUE (server/gate/admission.ts): one for the process's life, whichever gateway asks it.
    const admissionQueue = new AdmissionQueue(settings.admissionQueue);
    const socketsBeforeWelcome = { total: settings.socketsBeforeWelcome, perAddress: settings.socketsBeforeWelcomePerAddress };
    const up = { ms: 0, at: performance.now(), runs: false };
    // THE MAIN THREAD'S TIME (16.1: its utilisation is the trigger for stage 2), and what of it the writer, the
    // gateway and the link's containers take: sampled every five seconds, the last minute stated on /ops.json.
    const meter = new Meter();
    const meterTimer = setInterval(() => meter.sample(), 5000);
    meterTimer.unref();
    // THE COST NUMBERS (27): bytes per route since the start (every byte is also recorded on the entry's egress
    // meter), and the accumulators of memory, CPU and egress per hour, written to `usage_hour` in the normal batch.
    const egressBytes: Record<string, number> = {};
    const sentOn = (route: string, bytes: number, address?: string): void => {
      egressBytes[route] = (egressBytes[route] ?? 0) + bytes;
      ctx.egress.record(route, bytes, address);
    };
    const cpuSeconds = (): number => {
      const c = process.cpuUsage();
      return (c.user + c.system) / 1e6;
    };
    const usage = new UsageMeter({ service: settings.service, now: () => Date.now(), memory: billedMemory, cpuSeconds, egress: () => egressBytes });
    usage.sample();
    // (6.2: a metrics sample every 30 s while nothing else asks.)
    const usageTimer = setInterval(() => usage.sample(), 30_000);
    usageTimer.unref();
    const admission = { cap: settings.admissionCap };
    let workspace: { at: string; reading: unknown } | null = null;
    let databaseBytes: { at: number; bytes: number } | null = null;
    const asks = new Map<number, (data: unknown) => void>();
    let nextAsk = 1;
    let onFrozen: (() => void) | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let sweepTimer: ReturnType<typeof setInterval> | null = null;

    /** The process cannot go on as the writer of this lobby: it ends without draining, and what restarts it recovers from the store. */
    const die = (why: string, fields: Record<string, unknown> = {}): void => {
      if (state === 'stopped' || state === 'draining') return;
      state = to('stopped');
      log.error('fault-exit', { why, ...fields });
      setTimeout(() => process.exit(1), 50);
    };

    const db = new Db({
      url: settings.databaseUrl,
      schema: settings.schema,
      appName: `${ctx.name}-${instance}`,
      // (Review 2's finding 11: the spare and reader connections' statements are bounded; the lease's and the writer's are not.)
      statementTimeoutMs: { spare: settings.statementTimeoutMs.spare, reader: settings.statementTimeoutMs.reader },
      onLost: (purpose, error) => {
        log.warn('db-connection-lost', { purpose, error: error?.message ?? null, state });
        if (purpose !== 'lease') return;
        // The lease session is gone and the advisory lock with it (a Postgres restart, 15.4).
        if (state === 'active' || (state === 'recovering' && recovery?.stall)) recover('the lease session is gone');
        else if (state === 'starting') die('the lease session was lost during the start');
      },
    });
    const lease = new Lease({ db, name: 'directory', holder: `${ctx.build.buildId}/${instance}`, onLost: (reason) => die(`the lease is lost (${reason})`) });

    /**
     * POSTGRES RESTARTED UNDER THE LIVE DIRECTORY (15.4). The lease session is gone, or a batch could not be
     * written: every clock freezes at the next tick boundary (the shard's `freeze: recovering`: up-time stands),
     * the clients are told `recovering`, the unwritten batches are KEPT (the store is paused; what the frozen
     * universe still decides is kept behind them), and the database is asked again with a backoff of at most one
     * second: the advisory lock, then the token, moved up by one ONLY IF THE ROW STILL HOLDS THIS PROCESS'S (no
     * other holder wrote in between: a row that holds another ends this process), then the kept batches, each
     * written exactly once (`PgStore.recover` passes over a transaction the database carried out and could not
     * answer), and the clocks run again from the tick they froze at. Nothing is rolled back.
     */
    let recovery: { why: string; t0: number; wallAt: number; attempts: number; writeFailures: number; expect: bigint | null; kept: number; stall: boolean } | null = null;
    let lastRecovery: Record<string, unknown> | null = null;
    let recoveries = 0;
    let stalls = 0;
    let recoverTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimer: ReturnType<typeof setInterval> | null = null;
    function recover(why: string): void {
      if (state === 'recovering' && recovery?.stall) {
        // A WRITER THAT WAITED AND THEN FAILED (or whose lease session went meanwhile): the freeze stands, and the
        // rest is the lost database's path: the batches kept, the lease taken again, each written once.
        const r = recovery;
        r.stall = false;
        r.why = `${r.why}; then ${why}`;
        r.expect = lease.sessionLost();
        store.pause();
        db.connectTimeoutMs = 1000;
        log.warn('recovering', { why: r.why, token: r.expect?.toString() ?? null, batchesKept: store.stats.waiting });
        void recoverAttempt();
        return;
      }
      if (state !== 'active') return;
      state = to('recovering');
      const expect = lease.sessionLost();
      store.pause();
      db.connectTimeoutMs = 1000;
      recovery = { why, t0: performance.now(), wallAt: Date.now(), attempts: 0, writeFailures: 0, expect, kept: store.stats.waiting, stall: false };
      shard.send({ t: 'freeze', reason: 'recovering' }, true);
      gateway?.notice({ type: 'notice', kind: 'recovering', text: 'The server lost its database for a moment: every flight is held where it is and goes on from there.', untilUpMs: null });
      log.warn('recovering', { why, token: expect?.toString() ?? null, batchesKept: recovery.kept });
      void recoverAttempt();
    }
    /**
     * THE CLOCKS NEVER RUN FAR AHEAD OF WHAT IS DURABLE (the lead's decision on review 1, finding 1). A writer that
     * FAILS is heard (`onFault`); one that WAITS, behind a lock, on a volume that stalls, on a peer that went
     * without a word, fails nothing, and the universe flew on with nothing written: a kill then rolled back as
     * long as the wait had lasted. So the age of the oldest batch that was handed over and is not durable is
     * watched: past `DURABLE_BOUND_MS` EVERY CLOCK FREEZES at the next tick boundary, the pilots are told
     * `recovering`, new sockets are refused `standby` and health says degraded: the lost database's own path, less
     * its last step, because nothing is lost yet: the lease is not touched and the transaction that waits is left
     * to come back. WHEN IT LANDS (everything handed over is durable, the freeze's own batch with it) the clocks
     * run again from the tick they froze at; nothing is rolled back and nothing was acknowledged meanwhile. If it
     * FAILS instead, or the lease session goes, `recover` takes over from the frozen state.
     */
    function watchDurability(): void {
      const age = store.oldestUnwrittenMs();
      if (state === 'active') {
        if (age === null || age <= settings.durableBoundMs) return;
        state = to('recovering');
        stalls++;
        recovery = { why: 'a batch was not durable within the bound', t0: performance.now(), wallAt: Date.now(), attempts: 0, writeFailures: 0, expect: null, kept: store.stats.waiting, stall: true };
        frozen = null;
        shard.send({ t: 'freeze', reason: 'recovering' }, true);
        gateway?.notice({ type: 'notice', kind: 'recovering', text: 'The server is waiting for its database: every flight is held where it is and goes on from there.', untilUpMs: null });
        log.warn('writer-stalled', { oldestUnwrittenMs: Math.round(age), boundMs: settings.durableBoundMs, durableSeq: store.durableSeq, batchesWaiting: store.stats.waiting });
        // (What the freeze still hands over is written as soon as the transaction that waits has come back.)
        void store.flushNow();
        return;
      }
      const r = recovery;
      if (state !== 'recovering' || !r || !r.stall) return;
      if (age !== null || frozen === null || store.durableSeq < frozen.seq) {
        // (Still waiting. What arrived since is asked to be written; a transaction under way is not disturbed.)
        if (age !== null && !store.stats.paused) void store.flushNow();
        return;
      }
      shard.send({ t: 'thaw' }, true);
      setUp(upNow(), true);
      state = to('active');
      lastRecovery = { why: r.why, stall: true, at: new Date(r.wallAt).toISOString(), freezeMs: performance.now() - r.t0, attempts: 0, token: lease.token?.toString() ?? null, previous: null, batchesKeptAtTheLoss: r.kept, batchesWrittenAfter: 0, batchesTheDatabaseAlreadyHeld: 0, durableSeq: store.durableSeq, frozenLiveTick: frozen.liveTick, frozenIslands: frozen.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })) };
      recovery = null;
      frozen = null;
      log.info('writer-caught-up', lastRecovery);
      gateway?.notice({ type: 'notice', kind: 'info', text: 'The server has its database back: every flight goes on from where it was held.', untilUpMs: null });
    }
    /**
     * AN ISOLATE THAT HAS WORK AND REPORTS NOTHING IS A FAULT (review 1, finding 14: an isolate that spins left the
     * process `active` and healthy). The shard reports once a second while anything flies or anybody is connected,
     * and at once when it goes idle or is frozen; so with its last word "not idle, not frozen", silence past the
     * bound means its thread is held: the process ends without draining and recovers from the store, as after any
     * fault of the isolate. Not while a question of the operator is being answered (a seeding step builds craft
     * by value and may take seconds).
     */
    const silence = { seenAt: metricsAt, lookedAt: performance.now(), ms: 0 };
    function watchIsolate(): void {
      const now = performance.now();
      // (The silence is counted in this thread's own looks, each worth at most a tenth of a second: a main thread
      // that was itself held for seconds finds the isolate's reports waiting behind its timer, and must not take
      // its own pause for the isolate's.)
      const step = Math.min(100, now - silence.lookedAt);
      silence.lookedAt = now;
      // (Nor while a worker that ended is being replaced under the living directory: its silence is the takeover's.)
      if (metricsAt !== silence.seenAt || settings.isolateSilenceMs <= 0 || state !== 'active' || metrics === null || metrics.idle || metrics.frozen || asks.size > 0 || shard.restoring) {
        silence.seenAt = metricsAt;
        silence.ms = 0;
        return;
      }
      silence.ms += step;
      if (silence.ms > settings.isolateSilenceMs) die('the shard isolate has work and reported nothing', { silentMs: Math.round(silence.ms), boundMs: settings.isolateSilenceMs });
    }
    async function recoverAttempt(): Promise<void> {
      recoverTimer = null;
      const r = recovery;
      if (state !== 'recovering' || !r) return;
      r.attempts++;
      try {
        if (!(await lease.tryLock())) return die('another directory holds the lease after the database came back');
        const got = await lease.takeToken(r.expect);
        if (!got.held) return die(`the lease's token moved while the database was away (${got.reason}): another directory wrote`);
        // (A later attempt of this recovery expects the token this one took.)
        r.expect = got.token;
        const already = await store.recover();
        const kept = store.stats.waiting;
        store.resume();
        await store.flushNow();
        if (store.stats.paused) {
          // (The database answers and holds this process's token, and the batches still cannot be written: not an
          // outage. Three such attempts end the process: it recovers from the store, as after any fault.)
          if (++r.writeFailures >= 3) return die('the kept batches could not be written with the lease held again');
          throw new Error('the kept batches could not be written');
        }
        if (state !== 'recovering') return;
        shard.send({ t: 'thaw' }, true);
        setUp(upNow(), true);
        state = to('active');
        db.connectTimeoutMs = 5000;
        recoveries++;
        lastRecovery = { why: r.why, at: new Date(r.wallAt).toISOString(), freezeMs: performance.now() - r.t0, attempts: r.attempts, token: got.token.toString(), previous: got.previous?.toString() ?? null, batchesKeptAtTheLoss: r.kept, batchesWrittenAfter: kept, batchesTheDatabaseAlreadyHeld: already, durableSeq: store.durableSeq, frozenLiveTick: frozen?.liveTick ?? null, frozenIslands: frozen?.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })) ?? [] };
        recovery = null;
        // (The freeze of this recovery is over: a drain's own `frozen` is the next one.)
        frozen = null;
        log.info('recovered', lastRecovery);
        gateway?.notice({ type: 'notice', kind: 'info', text: 'The server has its database back: every flight goes on from where it was held.', untilUpMs: null });
      } catch (e) {
        if (state !== 'recovering') return;
        if (e instanceof LeaseLost) return die('the lease moved under the writer during the recovery', { error: e.message });
        if (r.attempts === 1 || r.attempts % 10 === 0) log.warn('recover-retry', { attempts: r.attempts, error: (e as Error).message });
        // (At most half a second between two attempts, and an attempt gives up after one: the freeze outlasts the database's restart by under two seconds.)
        recoverTimer = setTimeout(() => void recoverAttempt(), Math.min(500, 100 * 2 ** Math.min(r.attempts - 1, 3)));
      }
    }
    const store = new PgStore({
      db,
      leaseName: 'directory',
      token: () => lease.token,
      intervalMs: settings.batchMs,
      marginMs: settings.batchMarginMs,
      retentionLockTimeoutMs: settings.retentionLockTimeoutMs,
      codec: () => codec,
      // (Every journal chunk carries the build that wrote it: a tail of another build is refused at a restart, finding 12.)
      build: ctx.build.buildId,
      wallMs: () => Date.now(),
      onDurable: (seq) => shard.send({ t: 'durable', seq }, true),
      timed: (ms) => meter.add('writer', ms),
      // (The hour's totals at most every thirty seconds, and WITH THE DRAIN'S LAST BATCH whatever the time: a
      // rollout hands the month over to the second; a crash forgives at most the last thirty.)
      usage: { due: () => usage.due(state === 'draining' ? 0 : 30_000), written: (rows) => usage.written(rows) },
      onFault: (e) => {
        // The token moved: another directory is the writer, and this process ends. Anything else is the database
        // gone or a transaction it could not carry out: the batches are kept and the recovery writes them once.
        if (e instanceof LeaseLost) {
          if (state !== 'recovering') die('the lease moved under the writer', { error: e.message });
          return;
        }
        log.warn('writer-fault', { error: e.message, state });
        if (state === 'active' || (state === 'recovering' && recovery?.stall)) recover('a batch could not be written');
        else if (state !== 'recovering') die('the batch writer failed', { error: e.message });
      },
    });
    /** A write of the directory outside the universe's batches (an account): fenced like a batch, and it moves the dump's marker. */
    const write = async (fn: (c: pg.Client) => Promise<void>): Promise<void> => {
      const token = lease.token;
      if (token === null) throw new Error('standby: this process does not hold the lease');
      await db.use('spare', async (c) => {
        await c.query('begin');
        try {
          const row = (await c.query<{ token: string }>('select token from lease where name = $1 for share', ['directory'])).rows[0];
          if (!row || BigInt(row.token) !== token) throw new LeaseLost(token.toString(), row?.token ?? null);
          await fn(c);
          await c.query(`update meta set value = value + 1 where key = 'change_seq'`);
          await c.query('commit');
        } catch (e) {
          await c.query('rollback').catch(() => undefined);
          throw e;
        }
      });
    };
    const accounts = new Accounts(db, write, { createPerAddressHour: settings.accountsPerAddressHour, recoverPerAddressHour: settings.recoverPerAddressHour, renameDays: settings.renameDays, slowHashesAtOnce: settings.slowHashesAtOnce, slowHashesWaiting: settings.slowHashesWaiting, authQueueMax: settings.authQueueMax });

    // THE GROUND: the packs this process hands its clients, or a directory of the same bake (server/shard/tiles.ts).
    const packs = ctx.services?.packList ?? null;
    if (settings.tilesDir === null && packs === null) throw new Error('the game role has no tiles: configure the pack list (PACKS_* or MIRROR_BASE, with PACK_SETS_FILE or PACK_SETS_DIR) or name a directory of tiles (TILES_DIR)');
    const handedOut = packs ? () => packs.get() : null;
    const tileOrigin: TileOrigin = settings.tilesDir !== null ? { kind: 'dir', root: settings.tilesDir } : { kind: 'packs', list: handedOut!, cacheDir: settings.tileCacheDir, cacheBytes: settings.tileCacheBytes };
    const tiles = await tilesInForce(tileOrigin, handedOut);

    // THE SHARD, IN THE SHAPE THE DEPLOYMENT STATES (`ISLAND_WORKERS`; server/shard/host.ts): one isolate with the
    // universe in it, or THE UNIVERSE ON THIS THREAD and its islands in a worker (the directory seam's stage 5).
    // Either is told and says the same words (`ToShard`, `FromShard`), so nothing below knows which it is.
    const shardInit: ShardInit = { name: ctx.name, defsDir: settings.defsDir, tiles: tileOrigin, tileStoreBytes: settings.tileStoreBytes, rules: settings.rules, rulesFile: settings.rulesFile, epochTick: settings.epochTick, cadence: settings.cadence, idleHeartbeatS: settings.idleHeartbeatS, idleReleaseS: settings.idleReleaseS, readyAheadS: settings.readyAheadS, trailingBatchTicks: settings.trailingBatchTicks, shipsEveryS: settings.shipsEveryS, padGroundMarginM: settings.padGroundMarginM, compactOutcomes: settings.compactOutcomes, withholdPoses: settings.withholdPoses };
    const shardExit = (code: number): void => {
      if (state !== 'draining' && state !== 'closed') die('the shard isolate ended', { code });
    };
    const heapLimitMb = Number(ctx.env.ISOLATE_HEAP_MB ?? 1024);
    // A WORKER THAT ENDS WHILE THE UNIVERSE STANDS ON THIS THREAD IS REPLACED (15.4: "a worker dies, the directory
    // survives"; the universe's rule for a host that is gone, server/shard/host.ts `takeOver`): every batch the
    // directory handed over is made durable, the store is read as at a restart when it holds them all, another
    // worker restores the islands the universe holds for it, and the sessions keep their sockets. What it took,
    // and what a pilot waited, is on /ops.json.
    let takeover: { at: number; wallAt: number; code: number; islands: string[]; closed: string[]; pilots: string[]; sessions: number } | null = null;
    let lastTakeover: Record<string, unknown> | null = null;
    const storeUnderDirectory = {
      flush: async (): Promise<void> => {
        await store.flushNow();
        if (store.stats.paused) throw new Error('the batches the directory handed over could not be written before the islands are restored');
      },
      read: async (): Promise<StoredUniverse> => {
        const stored = await store.read();
        if (!stored) throw new Error('the store holds no universe to restore the islands from');
        return stored;
      },
    };
    const shard: ShardLike =
      settings.islandWorkers === 1
        ? new SplitShardHost({
            init: shardInit,
            heapLimitMb,
            onMessage: (m) => fromShard(m),
            onExit: shardExit,
            timed: (section, ms) => meter.add(section, ms),
            store: storeUnderDirectory,
            onTakeover: (what) => {
              takeover = { at: performance.now(), wallAt: Date.now(), ...what };
              log.warn('worker-ended', { code: what.code, islands: what.islands, closed: what.closed, pilots: what.pilots, sessions: what.sessions });
            },
          })
        : new ShardHost({ init: shardInit, flushMs: settings.linkFlushMs, heapLimitMb, onMessage: (m) => fromShard(m), onExit: shardExit, timed: (section, ms) => meter.add(section, ms) });

    const upNow = (): number => (up.runs ? up.ms + (performance.now() - up.at) : up.ms);
    const setUp = (ms: number, runs: boolean): void => {
      up.ms = ms;
      up.at = performance.now();
      up.runs = runs;
    };

    function fromShard(m: FromShard): void {
      switch (m.t) {
        case 'batch':
          // After the freeze of a drain nothing more is written: what the directory decides from there (the
          // sockets this process closes are lost) is said again by the restart, to every session (15.4).
          // (The freeze's own last batch follows its `frozen` in the same link batch: it is the one that must be written.)
          if (state === 'draining' && frozen && m.batch.seq > frozen.seq) {
            droppedAfterFreeze++;
            return;
          }
          store.write(m.batch, m.inputs);
          // FLUSH NOW (15.1; review 1, finding 12): a destructive outcome between two owners is committed in its own
          // transaction, at once. (`flushNow` resolves whatever came of it: a failure is the writer's own fault path.)
          if (m.now) {
            flushNows++;
            void store.flushNow();
          }
          return;
        case 'metrics':
          metrics = m.metrics;
          metricsAt = performance.now();
          setUp(m.metrics.upMs, !m.metrics.frozen);
          return;
        case 'ready':
          ready = m;
          rules = m.rules;
          codec = { ...m.codec, defsHash: m.defsHash };
          setUp(m.upMs, true);
          gateway = new Gateway({
            rules,
            build: ctx.build.buildId,
            defsHash: m.defsHash,
            serverId: settings.schema,
            accounts,
            toShard: (x) => shard.send(x),
            kick,
            standby: () => state !== 'active',
            upMs: upNow,
            sent: (bytes, address) => sentOn('sockets', bytes, address),
            log: (event, fields) => log.info(event, fields),
            timed: (section, ms) => meter.add(section, ms),
            admissionCap: () => admission.cap,
            admission: admissionQueue,
            socketsBeforeWelcome,
            authPerAddressMinute: settings.authPerAddressMinute,
            withholdPoses: settings.withholdPoses,
          });
          state = to('active');
          log.info('active', { restored: m.restored, restoreMs: Math.round(m.restoreMs), outageMs: m.outageMs, islands: m.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })), restoredInexact: m.restoredInexact, sinceStartMs: Date.now() - startedAt, token: lease.stats.token });
          return;
        case 'prepared':
          if (state !== 'preparing') return;
          state = to('standby');
          log.info('prepared', { groundMs: Math.round(m.ms), sinceStartMs: Date.now() - startedAt, tiles: tileOrigin.kind });
          void acquire();
          return;
        case 'waiting':
          // (Alive, and its pass stands for ground on its way: not the silence `watchIsolate` ends a process for.)
          metricsAt = performance.now();
          log.warn('shard-waits-for-tiles', { forMs: Math.round(m.forMs) });
          return;
        case 'closed':
          // THE DECODE SWEEP REFUSED STORED ROWS (7.2, 15.4): THE LOBBY STAYS CLOSED. The process keeps the lease (no
          // other instance of this build would decode them either), opens no socket, answers `status.json` with
          // maintenance, and names the rows here and on /ops. It does not exit: a restart would find the same rows.
          rules = m.rules;
          codec = { ...m.codec, defsHash: m.defsHash };
          closedBy = m.sweep;
          state = to('closed');
          log.error('lobby-closed', { why: 'the decode sweep', refused: m.sweep.refusedCount, rows: m.sweep.refused.slice(0, 50), vessels: m.sweep.vessels, checkpoints: m.sweep.checkpoints });
          return;
        case 'tookOver': {
          // ANOTHER WORKER HAS THE ISLANDS OF THE ONE THAT ENDED: where each stands again, and how long its pilots waited.
          const t = takeover;
          takeover = null;
          lastTakeover = { at: t ? new Date(t.wallAt).toISOString() : null, code: t?.code ?? null, outageMs: t ? performance.now() - t.at : null, restoreMs: m.restoreMs, sessions: t?.sessions ?? null, held: t?.islands ?? null, closed: t?.closed ?? null, pilots: t?.pilots ?? null, islands: m.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash, behind: i.behind, held: i.held })), restoredInexact: m.restoredInexact };
          log.warn('worker-took-over', lastTakeover);
          return;
        }
        case 'frozen':
          frozen = m;
          setUp(upNow(), false);
          onFrozen?.();
          return;
        case 'answer':
          asks.get(m.id)?.(m.data);
          asks.delete(m.id);
          return;
        case 'fatal':
          die('the shard isolate failed', { error: m.error });
          return;
        default:
          gateway?.fromShard(m);
      }
    }

    /** What the sessions accepted leaves for the shard with the next batch. */
    function kick(): void {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        gateway?.flushForwarded();
        shard.flush();
      }, settings.linkFlushMs);
    }

    const ask = (what: Extract<ToShard, { t: 'ask' }>['what'], more: { soi?: string; since?: number | null } = {}): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextAsk++;
        const timer = setTimeout(() => {
          asks.delete(id);
          reject(new Error('the shard did not answer in 5 s'));
        }, 5000);
        asks.set(id, (data) => {
          clearTimeout(timer);
          resolve(data);
        });
        shard.send({ t: 'ask', id, what, ...more }, true);
      });
    /** THE SEEDING STEP (server/shard/seed.ts), answered like a question; a seed of several craft is built by value and may take a moment. */
    const seed = (seeds: Seed[]): Promise<SeedAnswer> =>
      new Promise((resolve, reject) => {
        const id = nextAsk++;
        const timer = setTimeout(() => {
          asks.delete(id);
          reject(new Error('the shard did not answer in 30 s'));
        }, 30_000);
        asks.set(id, (data) => {
          clearTimeout(timer);
          resolve(data as SeedAnswer);
        });
        shard.send({ t: 'seed', id, seeds }, true);
      });
    /** MIGRATION BY VALUE between two hosts of the isolate (`ShardCore.migrate`), answered like a question. */
    const migrateIslands = (): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextAsk++;
        const timer = setTimeout(() => {
          asks.delete(id);
          reject(new Error('the shard did not answer in 30 s'));
        }, 30_000);
        asks.set(id, (data) => {
          clearTimeout(timer);
          resolve(data);
        });
        shard.send({ t: 'migrate', id }, true);
      });

    // THE ONE PUBLISHER AND THE API'S PUBLIC ROUTES (13.1, 16.1): in `game` the directory that builds a document
    // is the shard's isolate, asked over the role link; the publisher caches, stretches and bounds.
    const documents: DocumentSource = {
      live: () => ask('live') as Promise<LiveAnswer>,
      status: () => ask('status') as Promise<StatusAnswer>,
      census: (soi, since) => ask('census', { soi, since }) as Promise<CensusAnswer>,
    };
    const publicState = (): StatusDocument['state'] => (state === 'active' ? 'open' : state === 'recovering' ? 'recovering' : 'maintenance');
    const liveSession = (token: string): boolean => gateway !== null && gateway.liveToken(token);
    // (The planning endpoint's thread reads the definitions the isolate reads; nothing runs until a plan is asked.)
    const planning = new PlanThread({ defsDir: settings.defsDir });
    const publisher = new Publisher({
      settings: settings.pub,
      now: () => Date.now(),
      source: () => (state === 'active' || state === 'recovering' ? documents : null),
      state: publicState,
      lobby: () => ({ id: settings.schema, name: settings.lobbyName, region: settings.lobbyRegion, kind: 'public', build: ctx.build.buildId, defsHash: codec.defsHash, tiles, softCap: admission.cap, timeModelSummary: `Rules ${rules.id} v${rules.version}` }),
      liveSession,
      encodeCensus: (document) => encodeDocument(document),
      sent: (bytes, address, anonymous) => sentOn(anonymous ? 'documents' : 'documents.session', bytes, address),
    });
    const api = new Api({
      settings: settings.api,
      now: () => Date.now(),
      accounts,
      open: () => state === 'active',
      lobbies: () => publisher.lobbies(),
      liveSession,
      sent: (bytes, address, anonymous) => sentOn(anonymous ? 'api' : 'api.session', bytes, address),
      // THE PACK LIST (10.4): the entry's service, answered at `<api>/packs.json` (server/api/api.ts).
      ...(ctx.services?.packList ? { packList: () => ctx.services!.packList!.get() } : {}),
      // THE PLANNING ENDPOINT (6.3): the route is the API's; its handler is the simulation's own planning functions
      // behind a cache, on a thread of its own that the first request starts (../api/planThread.ts).
      plan: (body: string, scope: string) => planning.handle(body, scope),
      accountOf: (token) => gateway?.accountOfToken(token) ?? null,
    });
    const budgetLines = (): BudgetLine[] => [
      { route: 'documents', usedBytes: publisher.day.used, budgetBytes: publisher.day.bytesPerDay, refused: publisher.day.refused, spentDaysInWeek: publisher.day.spentInWeek(), whenSpent: 'Anonymous public documents: pollAfterS at its maximum from half of it, 429 once it is spent; a live session is still served.' },
      { route: 'api', usedBytes: api.day.used, budgetBytes: api.day.bytesPerDay, refused: api.day.refused, spentDaysInWeek: api.day.spentInWeek(), whenSpent: 'Anonymous API routes: 429 once it is spent; a live session is still served.' },
    ];
    /** The database's own size (the trigger of the volume, 16.2), asked at most once a minute. */
    const databaseSize = async (): Promise<number | null> => {
      if (state !== 'active') return databaseBytes?.bytes ?? null;
      if (databaseBytes && Date.now() - databaseBytes.at < 60_000) return databaseBytes.bytes;
      try {
        const n = await db.use('reader', async (c) => Number((await c.query<{ n: string }>('select pg_database_size(current_database()) as n')).rows[0]!.n));
        databaseBytes = { at: Date.now(), bytes: n };
        return n;
      } catch {
        return databaseBytes?.bytes ?? null;
      }
    };
    /** What the operator reads of cost, budgets and triggers (27): a sample is taken at every read. */
    const operatorView = async () => {
      usage.sample();
      const cost = costOf(usage.month(), settings.prices);
      const facts = publisher.lastFacts;
      const budgets = budgetLines();
      const triggers = triggersOf({
        mainThreadUtilisation: meter.rate().seconds > 0 ? meter.rate().utilisation : null,
        shardBusy: metrics ? metrics.busy : null,
        online: gateway?.stats.online ?? 0,
        admissionCap: admission.cap,
        refusedFull: gateway?.stats.refusedFull ?? 0,
        publisherStretchedS: publisher.stretchedForS(),
        publisherReaders: publisher.readers(),
        passive: facts?.passive ?? null,
        objectCap: facts?.objectCap ?? null,
        pressureStart: facts?.pressureStart ?? null,
        databaseBytes: await databaseSize(),
        cost,
        budgets,
      });
      return { cost, budgets, triggers };
    };

    async function acquire(): Promise<void> {
      pollTimer = null;
      if (state !== 'standby') return;
      try {
        if (!(await lease.tryLock())) {
          pollTimer = setTimeout(() => void acquire(), settings.standbyPollMs);
          return;
        }
        state = to('starting');
        const t0 = performance.now();
        const schema = await db.use('lease', (c) => migrate(c, settings.schema));
        const before = await db.use('lease', async (c) => (await c.query<{ holder: string }>('select holder from lease where name = $1', ['directory'])).rows[0]?.holder ?? null);
        const got = await lease.takeToken();
        if (!got.held) throw new Error(`the lease's token could not be taken (${got.reason})`);
        await store.open();
        // THE PARTITIONS OF THE NEXT HALF HOUR, before the first batch and once a minute below (review 2's finding 10: made
        // apart from the batch's path, they never wait behind a reader; a failure here is the writer's own fallback's).
        await store.makeAhead().then(
          (made) => made.length > 0 && log.info('partitions-made', { made }),
          (e: unknown) => log.warn('partitions-ahead-failed', { error: (e as Error).message }),
        );
        // THE MONTH TO DATE AND TODAY'S USE OF THE BYTE BUDGETS ARE READ BACK (27): a rollout or a crash resets neither.
        const month = new Date();
        usage.restore(await store.readUsage(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1)));
        publisher.day.restore(usage.today('documents'));
        api.day.restore(usage.today('api'));
        const stored = await store.read();
        const inputs = stored ? await store.readSessionInputs() : [];
        const buildChanged = before !== null && before.split('/')[0] !== ctx.build.buildId;
        // WHAT THE STORE WAS WRITTEN UNDER, AND WHOSE ITS TAIL IS (review 2's finding 12; request server-persistence-23 part 1).
        storedUnder = stored ? await store.writtenUnder() : null;
        const foreign = stored ? await store.foreignTails(ctx.build.buildId) : [];
        log.info('lease-held', { token: got.token.toString(), previous: got.previous?.toString() ?? null, schemaVersion: schema.version, migrated: schema.applied, storeSeq: stored?.seq ?? 0, vessels: stored?.vessels.size ?? 0, islands: stored?.islands.size ?? 0, buildChanged, writtenUnder: storedUnder, foreignTails: foreign.length, readMs: Math.round(performance.now() - t0) });
        renewTimer = setInterval(() => {
          lease.renew().catch((e: unknown) => log.warn('lease-renew-failed', { error: (e as Error).message }));
        }, settings.leaseRenewMs);
        renewTimer.unref();
        if (foreign.length > 0) {
          // A TAIL OF ANOTHER BUILD IS NEVER REPLAYED: it decodes, and replays to ANOTHER state under this build (a piece
          // named by another rule, a step of another integrator). THE LOBBY STAYS CLOSED, as for rows the decode sweep
          // refuses: the process keeps the lease (another instance of this build would refuse the same), opens no socket,
          // answers `status.json` with maintenance, and names the tail and what to do here and on /ops.
          tailRefused = { reason: foreignTailReason(ctx.build.buildId, foreign), islands: foreign };
          state = to('closed');
          log.error('lobby-closed', { why: 'a journal tail of another build', reason: tailRefused.reason, islands: foreign.slice(0, 50) });
          return;
        }
        shard.send({ t: 'start', stored, buildChanged, inputs }, true);
        // The watch on durability (review 1, finding 1): often enough that the freeze follows the bound by a control tick or two.
        stallTimer = setInterval(() => {
          watchDurability();
          watchIsolate();
        }, Math.max(10, Math.min(50, settings.durableBoundMs / 5)));
        stallTimer.unref();
        // The retention rule, once a minute while anything was written since the last look (an idle universe drops nothing new).
        let lastTx = -1;
        sweepTimer = setInterval(() => {
          if (state !== 'active') return;
          store.makeAhead().then(
            (made) => made.length > 0 && log.info('partitions-made', { made }),
            (e: unknown) => log.warn('partitions-ahead-failed', { error: (e as Error).message }),
          );
          if (store.stats.transactions === lastTx) return;
          lastTx = store.stats.transactions;
          store.dropExpired().then(
            (dropped) => dropped.length > 0 && log.info('partitions-dropped', { dropped }),
            (e: unknown) => log.warn('retention-failed', { error: (e as Error).message }),
          );
        }, 60_000);
        sweepTimer.unref();
      } catch (e) {
        die('the lease was taken and the start failed', { error: (e as Error).message });
      }
    }

    // The start check, before anything else: a database of another encoding or locale provider is refused (15.2).
    const facts = await db.use('lease', (c) => startCheck(c));
    log.info('db-checked', { ...facts });

    // THE GATEWAY ACCEPTS SOCKETS ON THE PROCESS'S ONE PORT (16.1), at its root path, through the entry's upgrade
    // hook; and on a port of its own as well where `GATE_PORT` states one.
    const wss = new WebSocketServer({ noServer: true, ...WS_SERVER_OPTIONS });
    const standbyGate = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: ctx.build.buildId, defsHash: '', serverId: settings.schema, accounts, toShard: () => undefined, kick: () => undefined, standby: () => true, upMs: () => 0, sent: (bytes, address) => sentOn('sockets', bytes, address), log: (event, fields) => log.info(event, fields), socketsBeforeWelcome, authPerAddressMinute: settings.authPerAddressMinute });
    const upgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
      const gate = state === 'active' && gateway ? gateway : standbyGate;
      const address = addressOf(req);
      // SOCKETS WITHOUT A WELCOME ARE BOUNDED (review 1, finding 10): one beyond the bound, in all or from its
      // address, is refused before its upgrade and costs the process no session.
      if (!gate.mayAccept(address)) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => gate.accept(ws, address));
    };
    if (ctx.http.upgrade) ctx.http.upgrade('/', upgrade);
    else if (settings.gatePort === null) throw new Error('the gateway has nowhere to accept sockets: the entry\'s router has no upgrade hook and GATE_PORT is not set');
    let wsServer: http.Server | null = null;
    if (settings.gatePort !== null) {
      const own = http.createServer((_req, res) => {
        res.writeHead(426, { 'Content-Length': '0', Connection: 'close' }).end();
      });
      own.on('upgrade', upgrade);
      await new Promise<void>((resolve, reject) => {
        own.once('error', reject);
        own.listen(settings.gatePort!, settings.host, resolve);
      });
      wsServer = own;
    }

    const isDocument = (p: string): boolean => p === '/live.json' || p === '/status.json' || p.startsWith('/census/');
    const plain = (res: http.ServerResponse, r: { status: number; headers: Record<string, string>; body: Uint8Array }): true => {
      res.writeHead(r.status, r.headers);
      res.end(r.body);
      return true;
    };
    ctx.http.add(
      async (req, res) => {
      const url = req.url ?? '/';
      const p = url.split('?')[0]!;
      // THE PUBLISHER'S DOCUMENTS (13.1) and THE API'S PUBLIC ROUTES (25): each counts its own bytes (`metered`, below).
      if (isDocument(p)) {
        const since = new URLSearchParams(url.slice(p.length + 1)).get('since');
        const r = await publisher.handle({ method: req.method ?? 'GET', path: p, since, authorization: req.headers.authorization ?? null, acceptsGzip: /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')), address: addressOf(req) });
        if (r) return plain(res, r);
      }
      if (p.startsWith('/api/') || p === '/packs.json') {
        let body: unknown;
        // (A plan request carries the states it asks about: its body may be sixteen times an account request's.)
        if (req.method === 'POST') body = await readJson(req, p === '/api/plan' ? 65_536 : 4096).catch(() => undefined);
        const r = await api.handle({ method: req.method ?? 'GET', path: p, body, authorization: req.headers.authorization ?? null, address: addressOf(req), acceptsGzip: /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) });
        if (r) return plain(res, r);
      }
      if (p === '/metrics' || p === '/ops' || p === '/ops.json' || p.startsWith('/ops/')) {
        if (!operatorToken(req.headers['x-ops-token'])) {
          res.writeHead(404, { 'Content-Length': '0', 'Cache-Control': 'no-store' }).end();
          return true;
        }
        if (p === '/metrics') {
          // TOKEN-PROTECTED METRICS AS PROMETHEUS TEXT (27).
          const view = await operatorView();
          const mem = process.memoryUsage();
          const rate = meter.rate();
          const commit = store.stats.commitMs.slice().sort((a, b) => a - b);
          const one = (value: number | null) => [{ value }];
          const text = metricsText([
            { name: 'fto_state', help: 'The role\'s state (1 for the state it is in).', type: 'gauge', samples: [{ labels: { state }, value: 1 }] },
            { name: 'fto_online', help: 'Sessions whose socket stands.', type: 'gauge', samples: one(gateway?.stats.online ?? 0) },
            { name: 'fto_admission_cap', help: 'The admission cap (absent: lifted).', type: 'gauge', samples: one(admission.cap) },
            { name: 'fto_admission_refused_total', help: 'New sessions refused full.', type: 'counter', samples: one(gateway?.stats.refusedFull ?? 0) },
            { name: 'fto_islands', help: 'Islands the shard holds.', type: 'gauge', samples: one(metrics?.islands ?? null) },
            { name: 'fto_live_tick', help: 'The live clock\'s tick.', type: 'gauge', samples: one(metrics?.liveTick ?? null) },
            { name: 'fto_main_thread_utilisation', help: 'The main thread\'s share of a core over the last minute (the trigger for stage 2 at 0.5).', type: 'gauge', samples: one(rate.seconds > 0 ? rate.utilisation : null) },
            { name: 'fto_main_thread_ms_per_s', help: 'Milliseconds a second of the main thread by section.', type: 'gauge', samples: Object.entries(rate.msPerS).map(([section, value]) => ({ labels: { section }, value })) },
            { name: 'fto_shard_busy', help: 'The isolate\'s share of its time in passes over the last second.', type: 'gauge', samples: one(metrics?.busy ?? null) },
            { name: 'fto_shard_pass_p99_ms', help: 'The 99th percentile of a pass, ms.', type: 'gauge', samples: one(metrics?.passP99 ?? null) },
            { name: 'fto_memory_bytes', help: 'Memory: billed (the cgroup\'s memory.current where there is one, else the resident set), resident, heaps.', type: 'gauge', samples: [{ labels: { kind: 'billed', source: usage.memorySource }, value: usage.lastMemoryBytes }, { labels: { kind: 'rss' }, value: mem.rss }, { labels: { kind: 'main_heap' }, value: mem.heapUsed }, { labels: { kind: 'isolate_heap' }, value: metrics?.heapUsedBytes ?? null }, { labels: { kind: 'tile_store' }, value: metrics?.terrain?.bytes ?? null }] },
            { name: 'fto_cpu_seconds_total', help: 'CPU seconds of the process, every thread.', type: 'counter', samples: one(cpuSeconds()) },
            { name: 'fto_egress_bytes_total', help: 'Bytes sent by route since the start.', type: 'counter', samples: Object.entries(egressBytes).map(([route, value]) => ({ labels: { route }, value })) },
            { name: 'fto_egress_budget_used_bytes', help: 'Bytes of today\'s anonymous budget used, by route.', type: 'gauge', samples: view.budgets.map((b) => ({ labels: { route: b.route }, value: b.usedBytes })) },
            { name: 'fto_egress_budget_bytes', help: 'The daily anonymous byte budget, by route.', type: 'gauge', samples: view.budgets.map((b) => ({ labels: { route: b.route }, value: b.budgetBytes })) },
            { name: 'fto_publisher_requests_total', help: 'Requests for public documents.', type: 'counter', samples: one(publisher.stats.requests) },
            { name: 'fto_publisher_refused_total', help: 'Requests for public documents refused, by reason.', type: 'counter', samples: [{ labels: { reason: 'rate' }, value: publisher.stats.refusedRate }, { labels: { reason: 'bytes' }, value: publisher.stats.refusedBytes }, { labels: { reason: 'address' }, value: publisher.stats.refusedAddress }, { labels: { reason: 'unavailable' }, value: publisher.stats.unavailable }] },
            { name: 'fto_publisher_builds_total', help: 'Documents built by the directory.', type: 'counter', samples: one(publisher.stats.builds) },
            { name: 'fto_publisher_poll_after_s', help: 'What a document built now tells its readers.', type: 'gauge', samples: one(publisher.pollAfterS()) },
            { name: 'fto_publisher_readers', help: 'Readers polling the public documents, estimated.', type: 'gauge', samples: one(publisher.readers()) },
            { name: 'fto_store_transactions_total', help: 'Transactions of the batch writer.', type: 'counter', samples: one(store.stats.transactions) },
            { name: 'fto_store_commit_p99_ms', help: 'Commit latency of the last transactions, 99th percentile, ms.', type: 'gauge', samples: one(commit[Math.min(commit.length - 1, Math.floor(commit.length * 0.99))] ?? null) },
            { name: 'fto_store_batches_waiting', help: 'Batches not yet written.', type: 'gauge', samples: one(store.stats.waiting) },
            { name: 'fto_recoveries_total', help: 'Losses of the database lived through.', type: 'counter', samples: one(recoveries) },
            { name: 'fto_cost_usd', help: 'This service\'s own lines at list prices: month to date, and projected to 730 hours.', type: 'gauge', samples: (['memory', 'cpu', 'egress', 'total'] as const).flatMap((line) => [{ labels: { line, span: 'month_to_date' }, value: view.cost[line] }, { labels: { line, span: 'projected' }, value: view.cost.projected[line] }]) },
            { name: 'fto_trigger_value', help: 'A threshold an alert would watch: its value.', type: 'gauge', samples: view.triggers.map((t) => ({ labels: { name: t.name }, value: t.value })) },
            { name: 'fto_trigger_threshold', help: 'A threshold an alert would watch: the threshold.', type: 'gauge', samples: view.triggers.map((t) => ({ labels: { name: t.name }, value: t.threshold })) },
            { name: 'fto_trigger_met', help: '1 while the value is at or past its threshold.', type: 'gauge', samples: view.triggers.map((t) => ({ labels: { name: t.name }, value: t.met ? 1 : 0 })) },
          ]);
          const b = Buffer.from(text);
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store' });
          res.end(b);
          return true;
        }
        if (p === '/ops') {
          // THE OPERATOR'S PAGE AS TEXT: what an alert would have said, beside its threshold (27).
          const view = await operatorView();
          const b = Buffer.from(opsText({ role: ctx.name, build: ctx.build.buildId, state, at: new Date().toISOString(), memorySource: usage.memorySource, ...view, cannotSee: CANNOT_SEE, workspace }));
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store' });
          res.end(b);
          return true;
        }
        if (p === '/ops/workspace' && req.method === 'POST') {
          // The workspace reading that `deploy/stage.mjs status --push` posts (27): kept as posted, shown with its date.
          const reading = await readJson(req, 65_536).catch(() => undefined);
          if (reading === undefined) return send(res, 400, { error: 'The request is not JSON' });
          workspace = { at: new Date().toISOString(), reading };
          return send(res, 200, { kept: true, at: workspace.at });
        }
        if (p === '/ops/accounts' && req.method === 'POST') {
          // BULK ACCOUNT PROVISIONING (26: load-test bots share addresses). Refused unless the operator switch is on.
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          if (state !== 'active') return send(res, 503, { error: 'standby' });
          const body = (await readJson(req, 4_000_000).catch(() => undefined)) as { accounts?: unknown } | undefined;
          if (!body || !Array.isArray(body.accounts) || body.accounts.length > 5000) return send(res, 400, { error: 'accounts: [{ callsign, publicKey }] is needed (at most 5,000)' });
          const made: unknown[] = [];
          for (const a of body.accounts as { callsign?: unknown; publicKey?: unknown }[]) {
            if (typeof a?.callsign !== 'string' || typeof a.publicKey !== 'string') {
              made.push({ error: 'callsign and publicKey (base64) are needed' });
              continue;
            }
            const r = await accounts.create(a.callsign, new Uint8Array(Buffer.from(a.publicKey, 'base64')), 'operator', Date.now(), true);
            made.push(r.ok ? { accountId: r.accountId, callsign: r.callsign, recoveryCode: r.recoveryCode } : { error: r.reason });
          }
          log.warn('bulk-accounts', { asked: body.accounts.length, made: made.filter((m) => !(m as { error?: string }).error).length });
          return send(res, 200, { accounts: made });
        }
        if (p === '/ops/seed' && req.method === 'POST') {
          // THE SEEDING STEP: fixtures no flight over the wire can make (a parked ship, a parked assembly, a piece of
          // debris), marked seeded. Refused unless the operator switch is on: never on production.
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          if (state !== 'active') return send(res, 503, { error: 'standby' });
          const body = (await readJson(req, 1_000_000).catch(() => undefined)) as { seeds?: unknown } | undefined;
          if (!body || !Array.isArray(body.seeds) || body.seeds.length === 0 || body.seeds.length > 500) return send(res, 400, { error: 'seeds: [{ form: "vehicles" | "row", ... }] is needed (at most 500)' });
          try {
            const answer = await seed(body.seeds as Seed[]);
            log.warn('seeded', { asked: body.seeds.length, made: answer.made.filter((m) => m.ok).length, tick: answer.tick });
            return send(res, 200, answer);
          } catch (e) {
            return send(res, 504, { error: (e as Error).message });
          }
        }
        if (p === '/ops/migrate' && req.method === 'POST') {
          // EVERY ISLAND TO A NEW HOST OF THE ISOLATE, BY VALUE (7.3): the move a rehearsal asks for by hand until the
          // directory seam's real worker decides it. Refused unless the operator switch is on.
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          if (state !== 'active') return send(res, 503, { error: 'standby' });
          try {
            const answer = await migrateIslands();
            log.warn('migrated', { answer });
            return send(res, 200, answer);
          } catch (e) {
            return send(res, 504, { error: (e as Error).message });
          }
        }
        if (p === '/ops/admission' && req.method === 'POST') {
          // THE ADMISSION CAP LIFTED OR SET AT RUN TIME (a rehearsal's compute ramps). Refused unless the operator switch is on.
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          const body = (await readJson(req, 1024).catch(() => undefined)) as { cap?: unknown } | undefined;
          if (!body || !(body.cap === null || (typeof body.cap === 'number' && Number.isInteger(body.cap) && body.cap >= 1))) return send(res, 400, { error: 'cap: a whole number of sessions, or null to lift it' });
          log.warn('admission-cap', { from: admission.cap, to: body.cap });
          admission.cap = body.cap;
          return send(res, 200, { cap: admission.cap });
        }
        if (p === '/ops.json') {
          const view = await operatorView();
          let islands: IslandLine[] | null = null;
          let universe: unknown = null;
          if (state === 'active' || state === 'recovering') {
            try {
              universe = await ask('state');
              islands = (universe as { islands: IslandLine[] }).islands;
            } catch (e) {
              universe = { error: (e as Error).message };
            }
          }
          const commit = store.stats.commitMs.slice().sort((a, b) => a - b);
          const lag = store.stats.lagMs.slice().sort((a, b) => a - b);
          const mem = process.memoryUsage();
          return send(res, 200, {
            role: ctx.name,
            instance,
            build: ctx.build.buildId,
            state,
            rules: ready ? { id: rules.id, version: rules.version } : null,
            defsHash: codec.defsHash,
            uptimeS: (Date.now() - startedAt) / 1000,
            lease: lease.stats,
            connections: db.open,
            ready: ready ? { restored: ready.restored, restoreMs: ready.restoreMs, outageMs: ready.outageMs, islands: ready.islands, restoredInexact: ready.restoredInexact } : null,
            // THE DECODE SWEEP of this start (7.2): what was decoded, what the registry brought forward, and the rows that keep the lobby closed.
            decodeSweep: closedBy ?? ready?.sweep ?? null,
            tailRefused,
            storedUnder,
            lastDrain,
            recovery: { count: recoveries, stalls, boundMs: settings.durableBoundMs, last: lastRecovery, now: recovery ? { why: recovery.why, stall: recovery.stall, attempts: recovery.attempts, forMs: performance.now() - recovery.t0 } : null },
            // (`lag*`: hand-over to durable of each transaction's oldest batch, over the last 512: what a kill can roll back, less a control tick.)
            store: { ...store.stats, oldestUnwrittenMs: store.oldestUnwrittenMs(), retention: { ...store.retention }, commitMs: undefined, lagMs: undefined, durableSeq: store.durableSeq, commitP50: commit[Math.floor(commit.length / 2)] ?? null, commitP99: commit[Math.min(commit.length - 1, Math.floor(commit.length * 0.99))] ?? null, lagP50: lag[Math.floor(lag.length / 2)] ?? null, lagP99: lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.99))] ?? null, lagMaxOfLast: lag[lag.length - 1] ?? null, lagSamples: lag.length, lagRecent: store.stats.lagMs.slice(-16).map((x) => Math.round(x)), commitRecent: store.stats.commitMs.slice(-16).map((x) => Math.round(x * 10) / 10), reserve: store.reserve.parts() },
            gateway: gateway ? { ...gateway.stats, inputs: gateway.inputs, bytesByClass: gateway.bytesByClass, bucketsKept: gateway.bucketsKept, limitsKept: gateway.limitsKept, sessions: gateway.sessionLines() } : null,
            mainThread: { totals: meter.totals(), lastMinute: meter.rate() },
            // (Where the universe stands: 0 in the shard's one isolate, 1 on this thread with the islands in a worker; and
            // what that shape counts of its own traffic: a link's containers, or the seam's exchanges, door calls and passes.)
            islandWorkers: settings.islandWorkers,
            link: shard.stats,
            // (A worker that ended under the living directory: the last one that was replaced, and one under way.)
            takeover: { last: lastTakeover, now: takeover ? { forMs: performance.now() - takeover.at, code: takeover.code, islands: takeover.islands } : null },
            shard: metrics,
            // THE PLANNING ENDPOINT's thread: started with its first request; its own time and the main thread's per request.
            planning: { running: planning.running, ...planning.stats },
            memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, externalBytes: mem.external, arrayBuffersBytes: mem.arrayBuffers, billedBytes: usage.lastMemoryBytes, billedSource: usage.memorySource },
            cpu: process.cpuUsage(),
            islands,
            universe,
            // THE COST NUMBERS, THE BUDGETS AND THE TRIGGERS (27), and what this page cannot see.
            cost: view.cost,
            usage: { service: settings.service, month: usage.month(), rows: usage.counts, prices: settings.prices },
            egress: { ...egressBytes },
            budgets: view.budgets,
            triggers: view.triggers,
            cannotSee: CANNOT_SEE,
            workspace,
            admission: { cap: admission.cap, refusedFull: gateway?.stats.refusedFull ?? 0, operatorSwitch: settings.operatorSwitch, queue: { waiting: admissionQueue.length(Date.now()), placeS: admissionQueue.placeSeconds(), retryMs: settings.admissionQueue.retryMs, ...admissionQueue.counts } },
            // (The operator's door: wrong tokens; flush-now batches; the isolate's silence as the watch counts it.)
            operatorDoor: { refused: door.refused },
            flushNows,
            isolateWatch: { silentMs: Math.round(silence.ms), boundMs: settings.isolateSilenceMs },
            publisher: { ...publisher.stats, pollAfterS: publisher.pollAfterS(), readers: publisher.readers(), requestsPerS: publisher.rate(), stretchedForS: publisher.stretchedForS(), requestBudget: settings.pub.requestBudget, addresses: publisher.addresses.addresses },
            api: { ...api.stats },
            accounts: { ...accounts.counts, slowHashes: { ...accounts.slow.counts }, challenges: { ...accounts.challenges.counts, outstanding: accounts.challenges.outstanding } },
            door: { trustedProxies: settings.trustedProxies.map((t) => t.text) },
          });
        }
        if (p === '/ops/fault/exit' && req.method === 'POST') {
          // THE OPERATOR FAULT COMMAND (28.7): exit without draining. Refused unless the operator switch is on.
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          log.warn('fault-command', { command: 'exit' });
          send(res, 202, { exiting: true });
          setTimeout(() => process.exit(137), 20);
          return true;
        }
        if (p === '/ops/fault/worker' && req.method === 'POST') {
          // THE OPERATOR'S TERMINATE-WORKER COMMAND (28.7): the worker isolate is ended without a word. Refused unless
          // the operator switch is on, and where the universe stands in the worker itself (its end is the whole
          // universe's: that is `/ops/fault/exit`).
          if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
          if (state !== 'active') return send(res, 409, { error: `the role is ${state}` });
          const ended = shard.faultWorker();
          log.warn('fault-command', { command: 'worker', ended });
          return send(res, ended ? 202 : 409, ended ? { ended: true } : { error: 'no worker isolate that another could replace (ISLAND_WORKERS is 0, or one is being replaced)' });
        }
        res.writeHead(404, { 'Content-Length': '0' }).end();
        return true;
      }
      return false;
      },
      // (The documents and the API's routes count their own bytes against their own budgets; the operator's
      // routes and whatever else this process answers stay on the entry's `public` budget.)
      { metered: (p) => isDocument(p) || p.startsWith('/api/') || p === '/packs.json' },
    );

    // THE LOG SAYS WHEN SOMEBODY LEANS ON THE DOOR (review 1, finding 13: seventy failed recoveries, fifteen refused
    // operator requests, two thousand sockets and not a line). With no alert routed by decision, one line a minute
    // while a counter of refusals moves, with what moved in that minute, is what an operator has.
    const abuseCounters = (): Record<string, number> => ({
      opsTokenRefused: door.refused,
      recoverFailed: accounts.counts.recoverFailed,
      accountsLimited: accounts.counts.limited,
      slowHashesRefused: accounts.slow.counts.refused,
      challengesRefused: accounts.challenges.counts.refused,
      authFailed: (gateway?.stats.authFailed ?? 0) + standbyGate.stats.authFailed,
      authBusy: (gateway?.stats.authBusy ?? 0) + standbyGate.stats.authBusy,
      socketsRefused: (gateway?.stats.refusedSockets ?? 0) + standbyGate.stats.refusedSockets,
      socketsRefusedOfAnAddress: (gateway?.stats.refusedSocketsOfAddress ?? 0) + standbyGate.stats.refusedSocketsOfAddress,
      admissionRefused: gateway?.stats.refusedFull ?? 0,
      documentsRefusedRate: publisher.stats.refusedRate,
      documentsRefusedBytes: publisher.stats.refusedBytes,
      documentsRefusedAddress: publisher.stats.refusedAddress,
      documentsRefusedToken: publisher.stats.refusedToken,
      apiRefusedBytes: api.stats.refusedBytes,
      apiRefusedAddress: api.stats.refusedAddress,
      apiRefusedToken: api.stats.refusedToken,
    });
    let abuseSeen = abuseCounters();
    const abuseTimer = setInterval(() => {
      const now = abuseCounters();
      const moved: Record<string, number> = {};
      for (const [name, value] of Object.entries(now)) if (value !== (abuseSeen[name] ?? 0)) moved[name] = value - (abuseSeen[name] ?? 0);
      abuseSeen = now;
      if (Object.keys(moved).length > 0) log.warn('refusals', { inTheLastS: settings.refusalLogS, ...moved });
    }, settings.refusalLogS * 1000);
    abuseTimer.unref();

    shard.start();
    log.info('game-preparing', { instance, gatePort: settings.gatePort, schema: settings.schema, rules: settings.rulesFile ?? settings.rules });

    return {
      // HEALTHY AND READY, EACH TRUE OF EVERY STATE (review 2's finding 5 (b); server/health.ts says what each state
      // answers): ready only while active; unhealthy when closed or stopped; recovering stays healthy (the platform
      // restarting the process would turn a wait into a loss) and says why and for how long.
      health: () => gameHealth(state, stateAt, performance.now(), { ...(recovery ? { why: recovery.why } : {}), ...(closedBy ? { refusedRows: closedBy.refusedCount } : {}), ...(tailRefused ? { foreignTail: tailRefused.reason } : {}), oldestUnwrittenMs: store.oldestUnwrittenMs() }),
      fault: (why, fields) => die(why, fields),
      async drain(reason, deadlineMs) {
        const was = state;
        if (was === 'draining' || was === 'stopped') return;
        const t0 = performance.now();
        state = to('draining');
        if (pollTimer !== null) clearTimeout(pollTimer);
        // (A drain while the database is away: nothing can be written; the kept batches are lost with the process
        // and every island comes back at its durable tick, as after a crash.)
        if (recoverTimer !== null) clearTimeout(recoverTimer);
        clearInterval(meterTimer);
        clearInterval(usageTimer);
        if (renewTimer !== null) clearInterval(renewTimer);
        if (sweepTimer !== null) clearInterval(sweepTimer);
        if (stallTimer !== null) clearInterval(stallTimer);
        log.info('drain-start', { reason, was, deadlineInS: (deadlineMs - Date.now()) / 1000 });
        if (was === 'active') {
          gateway?.notice({ type: 'notice', kind: 'draining', text: 'The server is restarting: your flight is held and comes back in a moment.', untilUpMs: null });
          // A DRAIN HAS A DEADLINE OF ITS OWN (review 1, finding 14: it awaited the freeze and the flush without a
          // bound): `DRAIN_MAX_S`, and the platform's own deadline less a second where it states one. An isolate
          // that does not freeze, or a writer that does not come back, by then: nobody is told `bye`, the process
          // ends AS AFTER A CRASH and every island comes back at its durable tick. Never a half drain.
          const until = Math.min(Date.now() + settings.drainMaxS * 1000, deadlineMs > Date.now() ? deadlineMs - 1000 : Infinity);
          const within = <T>(p: Promise<T>, what: string): Promise<T> =>
            new Promise<T>((resolve, reject) => {
              const timer = setTimeout(() => {
                log.error('drain-deadline', { waitingFor: what, afterMs: Math.round(performance.now() - t0), drainMaxS: settings.drainMaxS, durableSeq: store.durableSeq, oldestUnwrittenMs: store.oldestUnwrittenMs() });
                state = to('stopped');
                setTimeout(() => process.exit(1), 50);
              }, Math.max(0, until - Date.now()));
              p.then(
                (v) => {
                  clearTimeout(timer);
                  resolve(v);
                },
                (e: unknown) => {
                  clearTimeout(timer);
                  reject(e instanceof Error ? e : new Error(String(e)));
                },
              );
            });
          const waited = new Promise<void>((resolve) => {
            onFrozen = resolve;
          });
          shard.send({ t: 'freeze', reason: 'drain' }, true);
          await within(waited, 'the freeze');
          const tFrozen = performance.now();
          // The last batch is durable before anybody is told and before the lease is given up.
          while (store.durableSeq < frozen!.seq) {
            await within(store.flushNow(), 'the last batch');
            if (store.stats.paused) throw new Error('the last batch of the drain could not be written');
            // (A batch still on its way from the isolate.)
            if (store.durableSeq < frozen!.seq) await new Promise((resolve) => setTimeout(resolve, 5));
          }
          const tFlushed = performance.now();
          gateway?.endAll('drain', 'The server is restarting.');
          lastDrain = { freezeMs: tFrozen - t0, flushMs: tFlushed - tFrozen, seq: frozen!.seq, liveTick: frozen!.liveTick, islands: frozen!.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })) };
          log.info('drain-frozen', lastDrain);
        }
        store.stop();
        await lease.release().catch((e: unknown) => log.warn('lease-release-failed', { error: (e as Error).message }));
        await shard.terminate();
        await planning.stop();
        await new Promise<void>((resolve) => {
          for (const c of wss.clients) c.terminate();
          wss.close(() => (wsServer ? wsServer.close(() => resolve()) : resolve()));
        });
        await db.close();
        state = to('stopped');
        log.info('drain-done', { ms: Math.round(performance.now() - t0), batchesAfterTheFreeze: droppedAfterFreeze });
      },
    };
  },
};

export default gameRole;
