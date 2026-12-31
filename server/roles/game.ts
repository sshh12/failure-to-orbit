/**
 * ROLES=game: THE COMBINED SERVER PROCESS (stages 0 and 1). On its main thread
 * the gateway, the directory role (the lease, the single batch writer, the read of a restart) and the API's
 * first routes; its shard is a worker isolate started when the process holds the lease.
 *
 *   start     the start check (15.2), and the isolate started: PREPARING until it has the definitions and the ground of
 *             the launch bodies; then STANDBY: healthy, the gateway refuses with `standby`, nothing is read or
 *             written. It asks for the lease every second.
 *   lease     the advisory lock taken: the schema, the token, the store read, the isolate told what the store held
 *             (the restore), and ACTIVE when it says `ready`.
 *   drain     (SIGTERM through the program entry, or the stack's stop message) the gateway refuses new sockets,
 *             the shard freezes every clock at a tick boundary and checkpoints every island, the last batch is
 *             made durable, the sessions are told and closed, the lease is released. The freeze is logged.
 *   recover   the lease session is gone or a batch could not be written (Postgres restarted under the live
 *             directory, 15.4): every clock freezes, the batches are kept, the lease is taken again with the
 *             next token, the kept batches are written once, the clocks run on (`recover`, below).
 *   sleep     nobody is there and nothing is under way (`./idle.ts`): the isolate is ended and started again for whoever
 *             comes. The role stays ACTIVE: it holds the lease, its clock runs, sockets are taken.
 *   fault     the isolate ends or says `fatal`, or the lease's token moves: the process exits WITHOUT draining
 *             (the platform's restart policy starts it again, and it recovers from the store: the
 *             whole-universe crash of 15.4).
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
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type StatusDocument, type UniverseRules } from '@/core/contracts/net';
import type { PackList } from '@/core/contracts/terrain';
import { encodeDocument, WS_SERVER_OPTIONS } from '@/net';
import { requestAddress } from '../address';
import { Api } from '../api/api';
import { PlanThread } from '../api/planThread';
import { settingsFromEnv, type Env } from '../config';
import { Lease } from '../db/lease';
import { databaseTrouble, Db } from '../db/pool';
import { lobbyVersion, openSchema, startCheck } from '../db/schema';
import { LeaseLost, PgStore } from '../db/store';
import { AdmissionQueue } from '../gate/admission';
import { Gateway } from '../gate/gateway';
import { gameHealth, type GameState, type HealthAnswer } from '../health';
import { Meter } from '../meter';
import { Accounts } from '../gate/identity';
import type { CensusAnswer, FromShard, IslandLine, LiveAnswer, Seed, SeedAnswer, ShardMetrics, StatusAnswer, ToShard } from '../link/messages';
import { metricsText, opsText, triggersOf, type BudgetLine } from '../ops';
import { PREFLIGHT, Publisher, type DocumentSource } from '../pub/publisher';
import { ShardHost, type ShardInit } from '../shard/host';
import { dropPageCache } from '../shard/tileCache';
import { tilesInForce, type TileOrigin } from '../shard/tiles';
import { billedMemory, CANNOT_SEE, costOf, UsageMeter } from '../usage';
import { IdleServer } from './idle';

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

/** While the universe sleeps: how often its up-time is written, and how often the writer is watched, ms. */
const ASLEEP_BEAT_MS = 60_000;
const ASLEEP_WATCH_MS = 5000;
/** How long an isolate that is about to be ended for its silence is given to say where it stands, ms (it takes about one). */
const WHEREABOUTS_WAIT_MS = 500;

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
    let defsHash = '';
    let gateway: Gateway | null = null;
    let metrics: ShardMetrics | null = null;
    let ready: Extract<FromShard, { t: 'ready' }> | null = null;
    /** The stored rows this start could not read and set aside (the store keeps them in `set_aside`). */
    const asideRows: { table: string; key: string; error: string; vessels: string[]; back: string[] }[] = [];
    let foreignTails: Awaited<ReturnType<PgStore['foreignTails']>> = [];
    /** The versions of the lobby this process holds, and the flight version it was left with. */
    let versions: Awaited<ReturnType<typeof openSchema>> | null = null;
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
    const usageTimer = setInterval(() => {
      usage.sample();
      idle.sample();
    }, 30_000);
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
        // (Gone again while the recovery is under way: the attempt finds the lease not held, and the next one asks for it.)
        else if (state === 'recovering') lease.sessionLost();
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
    let recovery: { why: string; t0: number; wallAt: number; attempts: number; writeFailures: number; expect: bigint | null; kept: number; stall: boolean; error: string | null } | null = null;
    let lastRecovery: Record<string, unknown> | null = null;
    /** What the writer's last failed transaction said, and whether waiting can mend it (server/db/pool.ts `databaseTrouble`). */
    let lastFault: string | null = null;
    let faultMends = false;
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
        r.error = lastFault;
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
      recovery = { why, t0: performance.now(), wallAt: Date.now(), attempts: 0, writeFailures: 0, expect, kept: store.stats.waiting, stall: false, error: lastFault };
      tellUniverse({ t: 'freeze', reason: 'recovering' });
      gateway?.notice({ type: 'notice', kind: 'recovering', text: 'The server lost its database for a moment: every flight is held where it is and goes on from there.', untilUpMs: null });
      log.warn('recovering', { why, token: expect?.toString() ?? null, batchesKept: recovery.kept });
      void recoverAttempt();
    }
    /**
     * THE CLOCKS NEVER RUN FAR AHEAD OF WHAT IS DURABLE. A writer that FAILS is heard (`onFault`); one that WAITS,
     * behind a lock or on a slow volume, fails nothing. Up to `DURABLE_BOUND_MS` the flights go on and only the
     * telling of what waits for the commit is late; a kill then takes back at most that much flight. Past the bound
     * EVERY CLOCK FREEZES at the next tick boundary, the pilots are told `recovering`, new sockets are refused
     * `standby` and health says degraded: the lost database's own path, less its last step, because nothing is lost
     * yet: the lease is not touched and the transaction that waits is left to come back. WHEN IT LANDS (everything handed over is durable, the freeze's own batch with it) the clocks
     * run again from the tick they froze at; nothing is rolled back and nothing was acknowledged meanwhile. If it
     * FAILS instead, or the lease session goes, `recover` takes over from the frozen state.
     */
    function watchDurability(): void {
      const age = store.oldestUnwrittenMs();
      if (state === 'active') {
        if (age === null || age <= settings.durableBoundMs) return;
        state = to('recovering');
        stalls++;
        recovery = { why: 'a batch was not durable within the bound', t0: performance.now(), wallAt: Date.now(), attempts: 0, writeFailures: 0, expect: null, kept: store.stats.waiting, stall: true, error: null };
        frozen = null;
        tellUniverse({ t: 'freeze', reason: 'recovering' });
        gateway?.notice({ type: 'notice', kind: 'recovering', text: 'The server is waiting for its database: every flight is held where it is and goes on from there.', untilUpMs: null });
        log.warn('writer-stalled', { oldestUnwrittenMs: Math.round(age), boundMs: settings.durableBoundMs, durableSeq: store.durableSeq, batchesWaiting: store.stats.waiting });
        // (What the freeze still hands over is written as soon as the transaction that waits has come back.)
        void store.flushNow();
        return;
      }
      const r = recovery;
      if (state !== 'recovering' || !r || !r.stall) return;
      // (A universe that sleeps has no freeze to wait for: its last word is in the store.)
      if (age !== null || (universeStands && (frozen === null || store.durableSeq < frozen.seq))) {
        // (Still waiting. What arrived since is asked to be written; a transaction under way is not disturbed.)
        if (age !== null && !store.stats.paused) void store.flushNow();
        return;
      }
      tellUniverse({ t: 'thaw' });
      setUp(upNow(), true);
      state = to('active');
      lastRecovery = { why: r.why, stall: true, at: new Date(r.wallAt).toISOString(), freezeMs: performance.now() - r.t0, attempts: 0, token: lease.token?.toString() ?? null, previous: null, batchesKeptAtTheLoss: r.kept, batchesWrittenAfter: 0, batchesTheDatabaseAlreadyHeld: 0, durableSeq: store.durableSeq, frozenLiveTick: frozen?.liveTick ?? null, frozenIslands: frozen?.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })) ?? [] };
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
    const silence = { seenAt: metricsAt, lookedAt: performance.now(), ms: 0, asked: false };
    function watchIsolate(): void {
      const now = performance.now();
      // (The silence is counted in this thread's own looks, each worth at most a tenth of a second: a main thread
      // that was itself held for seconds finds the isolate's reports waiting behind its timer, and must not take
      // its own pause for the isolate's.)
      const step = Math.min(100, now - silence.lookedAt);
      silence.lookedAt = now;
      if (metricsAt !== silence.seenAt || settings.isolateSilenceMs <= 0 || state !== 'active' || metrics === null || metrics.idle || metrics.frozen || asks.size > 0) {
        silence.seenAt = metricsAt;
        silence.ms = 0;
        return;
      }
      silence.ms += step;
      if (silence.ms <= settings.isolateSilenceMs || silence.asked) return;
      silence.asked = true;
      // (What it was at dies with it: the line says so, in half a second or without it.)
      const said = { silentMs: Math.round(silence.ms), boundMs: settings.isolateSilenceMs };
      void shard.whereabouts(WHEREABOUTS_WAIT_MS).then((where) => die('the shard isolate has work and reported nothing', { ...said, ...(where ?? { at: 'it did not answer: held outside JavaScript, or gone' }) }));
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
        if (!lease.held) {
          store.pause();
          throw new Error('the lease session was lost again');
        }
        if (store.stats.paused) {
          // The database answers and holds this process's token, and the batches still cannot be written. A full disk is
          // waited for as an outage is: a restart would only lose the flights since the last batch and fail the same way.
          // Anything else is no outage: three such attempts end the process, and it recovers from the store.
          if (!faultMends && ++r.writeFailures >= 3) return die('the kept batches could not be written with the lease held again', { error: lastFault });
          throw new Error(lastFault ?? 'the kept batches could not be written');
        }
        if (state !== 'recovering') return;
        tellUniverse({ t: 'thaw' });
        setUp(upNow(), true);
        state = to('active');
        db.connectTimeoutMs = 5000;
        lastFault = null;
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
        r.error = (e as Error).message;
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
      // (Every journal chunk carries the build that wrote it: a tail of another build is refused at a restart, finding 12.)
      build: ctx.build.buildId,
      wallMs: () => Date.now(),
      onDurable: (seq) => tellUniverse({ t: 'durable', seq }),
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
        lastFault = e.message;
        faultMends = databaseTrouble(e);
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
          await c.query(`update meta set value = (value::bigint + 1)::text where key = 'change_seq'`);
          await c.query('commit');
        } catch (e) {
          await c.query('rollback').catch(() => undefined);
          throw e;
        }
      });
    };
    const accounts = new Accounts(db, write, { createPerAddressHour: settings.accountsPerAddressHour, createBurst: settings.accountsBurst, recoverPerAddressHour: settings.recoverPerAddressHour, renameDays: settings.renameDays, slowHashesAtOnce: settings.slowHashesAtOnce, slowHashesWaiting: settings.slowHashesWaiting, authQueueMax: settings.authQueueMax });

    // THE GROUND: the packs this process hands its clients, or a directory of the same bake (server/shard/tiles.ts).
    const packs = ctx.services?.packList ?? null;
    if (settings.tilesDir === null && packs === null) throw new Error('the game role has no tiles: configure the pack list (PACKS_* or MIRROR_BASE, with PACK_SETS_FILE or PACK_SETS_DIR) or name a directory of tiles (TILES_DIR)');
    const handedOut = packs ? () => packs.get() : null;
    const tileOrigin: TileOrigin = settings.tilesDir !== null ? { kind: 'dir', root: settings.tilesDir } : { kind: 'packs', list: handedOut!, cacheDir: settings.tileCacheDir, cacheBytes: settings.tileCacheBytes };
    const tiles = await tilesInForce(tileOrigin, handedOut);

    const shardInit: ShardInit = { name: ctx.name, defsDir: settings.defsDir, tiles: tileOrigin, tileStoreBytes: settings.tileStoreBytes, tileStoreMaxBytes: settings.tileStoreMaxBytes, rules: settings.rules, rulesFile: settings.rulesFile, epochTick: settings.epochTick, cadence: settings.cadence, idleHeartbeatS: settings.idleHeartbeatS, idleReleaseS: settings.idleReleaseS, readyAheadS: settings.readyAheadS, forcedRestS: settings.forcedRestS, forcedRestAllS: settings.forcedRestAllS, trailingBatchTicks: settings.trailingBatchTicks, shipsEveryS: settings.shipsEveryS, padGroundMarginM: settings.padGroundMarginM };
    const shardExit = (code: number): void => {
      if (state !== 'draining' && state !== 'stopped') die('the shard isolate ended', { code });
    };
    const heapLimitMb = Number(ctx.env.ISOLATE_HEAP_MB ?? 1024);
    const shard = new ShardHost({ init: shardInit, flushMs: settings.linkFlushMs, heapLimitMb, onMessage: (m) => fromShard(m), onExit: shardExit, timed: (section, ms) => meter.add(section, ms) });

    const upNow = (): number => (up.runs ? up.ms + (performance.now() - up.at) : up.ms);
    const setUp = (ms: number, runs: boolean): void => {
      up.ms = ms;
      up.at = performance.now();
      up.runs = runs;
    };

    // ------------------------------------------------------------------------------------- asleep (./idle.ts)

    /** An isolate holds the universe: it was sent what the store held and has not said its last word. Without one, a freeze has nothing to stop. */
    let universeStands = false;
    const tellUniverse = (m: ToShard): void => {
      if (universeStands) shard.send(m, true);
    };
    /** What arrived for the shard while there was none that would answer, in order. */
    let kept: ToShard[] = [];
    const toShard = (m: ToShard): void => {
      if (idle.level === 'awake') shard.send(m);
      else {
        kept.push(m);
        idle.need('socket');
      }
    };
    /** The last public document of the universe that sleeps, and its up-time then. */
    let atRest: { live: LiveAnswer; upMs: number } | null = null;
    let beatTimer: ReturnType<typeof setInterval> | null = null;
    /** THE HEARTBEAT OF A UNIVERSE THAT SLEEPS: its up-time, once a minute, in a batch of nothing (the hour's cost goes with it). */
    const beat = (): void => {
      if (planning.running) void planning.stop();
      watchDurability();
      if (state === 'active' && store.oldestUnwrittenMs() === null) store.write({ seq: store.durableSeq + 1, upMs: Math.floor(upNow()), wallMs: Date.now(), writes: [] });
    };
    const idle = new IdleServer({
      settings: { sleeps: settings.idleLevel === 'light', releaseS: settings.idleReleaseS, afterTimerS: settings.idleAfterTimerS, readyAheadS: settings.readyAheadS, sleepAheadS: settings.sleepAheadS },
      upMs: upNow,
      now: () => performance.now(),
      timer: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      busy: () => (state !== 'active' ? `the role is ${state}` : (gateway?.stats.sockets ?? 0) > 0 ? 'a socket is open' : asks.size > 0 ? 'a question is open' : null),
      storeAway: () => state === 'recovering',
      ask: (aheadMs) => shard.send({ t: 'sleep', aheadMs }, true),
      end: async () => {
        while (store.oldestUnwrittenMs() !== null && !ended()) {
          await store.flushNow();
          if (store.oldestUnwrittenMs() !== null) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        // (A drain that came meanwhile ends the isolate itself.)
        if (ended()) return;
        await shard.terminate();
        await planning.stop();
        metrics = null;
        // THE REST OF THE MEMORY. This thread's heap is collected when it grows, and asleep it does not: up to 50 MB of the
        // hours awake would stay. (`--expose-gc` is the image's.) The next wake reads the tiles from the disk again.
        globalThis.gc?.({ type: 'major', execution: 'sync', flavor: 'last-resort' });
        if (tileOrigin.kind === 'packs') dropPageCache([tileOrigin.cacheDir, process.execPath]).catch((e: unknown) => log.warn('page-cache-kept', { error: (e as Error).message }));
        watch(ASLEEP_WATCH_MS);
        beatTimer = setInterval(beat, ASLEEP_BEAT_MS);
      },
      start: () => {
        if (beatTimer !== null) clearInterval(beatTimer);
        beatTimer = null;
        shard.start();
        watch(watchEveryMs);
      },
      back: () => {
        const waiting = kept;
        kept = [];
        for (const m of waiting) shard.send(m);
      },
      fault: (why) => die(why),
      memoryBytes: () => billedMemory().bytes,
      log,
    });
    const ended = (): boolean => state === 'draining' || state === 'stopped';
    /** The isolate of a wake has its library and its ground: the universe comes back from the store, at the up-time it is now. A database that is away is waited for. */
    async function comeBack(): Promise<void> {
      while (!ended()) {
        try {
          await store.flushNow();
          if (state === 'active' && store.oldestUnwrittenMs() === null) {
            const stored = await store.read();
            const inputs = await store.readSessionInputs();
            if (ended()) return;
            if (state === 'active' && stored !== null) {
              shard.send({ t: 'start', stored, buildChanged: false, inputs, upMs: Math.floor(upNow()) }, true);
              universeStands = true;
              return;
            }
          }
        } catch (e) {
          log.warn('wake-retry', { error: (e as Error).message });
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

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
          idle.metrics(m.metrics.rest, m.metrics.sessions);
          return;
        case 'slept':
          if (ended()) return;
          universeStands = false;
          atRest = { live: m.live, upMs: m.upMs };
          void idle.slept(m.wakes);
          return;
        case 'awake':
          idle.refused(m.why);
          return;
        case 'forcedRest':
          idle.forcedRest(m.vessels);
          return;
        case 'ready':
          ready = m;
          rules = m.rules;
          defsHash = m.defsHash;
          setUp(m.upMs, true);
          if (gateway) {
            // (The sockets that came meanwhile are this gateway's already: only the link's words are counted anew.)
            gateway.linkRenewed();
            idle.ready();
            return;
          }
          gateway = new Gateway({
            rules,
            build: ctx.build.buildId,
            defsHash: m.defsHash,
            serverId: settings.schema,
            accounts,
            toShard,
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
          });
          state = to('active');
          log.info('active', { restored: m.restored, restoreMs: Math.round(m.restoreMs), outageMs: m.outageMs, islands: m.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash })), restoredInexact: m.restoredInexact, sinceStartMs: Date.now() - startedAt, token: lease.stats.token });
          return;
        case 'prepared':
          if (idle.level === 'waking') {
            void comeBack();
            return;
          }
          if (state !== 'preparing') return;
          state = to('standby');
          log.info('prepared', { groundMs: Math.round(m.ms), sinceStartMs: Date.now() - startedAt, tiles: tileOrigin.kind });
          void acquire();
          return;
        case 'waiting':
          // (Its thread is alive: not the silence `watchIsolate` ends a process for, where its start or its wake stands for this read.)
          metricsAt = performance.now();
          log.warn('tiles-slow', { forMs: Math.round(m.forMs) });
          return;
        case 'setAside': {
          store.setAside(m.row);
          const { table, key, error, vessels, back } = m.row;
          asideRows.push({ table, key, error, vessels, back });
          log.error('row-set-aside', { table, key, error, vessels, back });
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
        idle.need('operator');
        const id = nextAsk++;
        const timer = setTimeout(() => {
          asks.delete(id);
          reject(new Error('the shard did not answer in 30 s'));
        }, 30_000);
        asks.set(id, (data) => {
          clearTimeout(timer);
          resolve(data as SeedAnswer);
        });
        toShard({ t: 'seed', id, seeds });
      });
    // THE ONE PUBLISHER AND THE API'S PUBLIC ROUTES (13.1, 16.1): in `game` the directory that builds a document
    // is the shard's isolate, asked over the role link; the publisher caches, stretches and bounds.
    const documents: DocumentSource = {
      live: () => ask('live') as Promise<LiveAnswer>,
      status: () => ask('status') as Promise<StatusAnswer>,
      census: (soi, since) => ask('census', { soi, since }) as Promise<CensusAnswer>,
    };
    /** The universe that sleeps answers with its last document: nobody is online, nothing moves but the clock. The census is not kept: whoever has a map open has a session. */
    const restingDocument = (): LiveAnswer => {
      if (atRest === null) throw new Error('the universe is being started');
      const { live, upMs } = atRest;
      return { ...live, lobby: { ...live.lobby, liveTick: live.lobby.liveTick + Math.floor(((upNow() - upMs) * TICKS_PER_SECOND) / 1000) } };
    };
    const documentsAtRest: DocumentSource = {
      live: async () => restingDocument(),
      status: async () => ({ lobby: restingDocument().lobby }),
      census: () => Promise.reject(new Error('the universe sleeps')),
    };
    const publicState = (): StatusDocument['state'] => (state === 'active' ? 'open' : state === 'recovering' ? 'recovering' : 'maintenance');
    const liveSession = (token: string): boolean => gateway !== null && gateway.liveToken(token);
    // (The planning endpoint's thread reads the definitions the isolate reads; nothing runs until a plan is asked.)
    const planning = new PlanThread({ defsDir: settings.defsDir });
    const publisher = new Publisher({
      settings: settings.pub,
      now: () => Date.now(),
      source: () => (state !== 'active' && state !== 'recovering' ? null : idle.level === 'awake' ? documents : documentsAtRest),
      state: publicState,
      lobby: () => ({ id: settings.schema, name: settings.lobbyName, region: settings.lobbyRegion, kind: 'public', build: ctx.build.buildId, defsHash, tiles, softCap: admission.cap, timeModelSummary: `Rules ${rules.id} v${rules.version}` }),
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

    const watchEveryMs = Math.max(10, Math.min(50, settings.durableBoundMs / 5));
    function watch(everyMs: number): void {
      if (stallTimer !== null) clearInterval(stallTimer);
      stallTimer = setInterval(() => {
        watchDurability();
        watchIsolate();
      }, everyMs);
      stallTimer.unref();
    }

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
        const schema = (versions = await db.use('lease', (c) => openSchema(c, settings.schema)));
        const before = await db.use('lease', async (c) => (await c.query<{ holder: string }>('select holder from lease where name = $1', ['directory'])).rows[0]?.holder ?? null);
        const got = await lease.takeToken();
        if (!got.held) throw new Error(`the lease's token could not be taken (${got.reason})`);
        await store.open();
        // THE MONTH TO DATE AND TODAY'S USE OF THE BYTE BUDGETS ARE READ BACK (27): a rollout or a crash resets neither.
        const month = new Date();
        usage.restore(await store.readUsage(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1)));
        publisher.day.restore(usage.today('documents'));
        api.day.restore(usage.today('api'));
        const stored = await store.read();
        const inputs = stored ? await store.readSessionInputs() : [];
        const buildChanged = before !== null && before.split('/')[0] !== ctx.build.buildId;
        // What the store was written under, and the islands whose last flight another build journalled: it is replayed here
        // all the same (a crash and a new build must not keep everybody out), and an island that comes out of it with other
        // vessels than the directory has is set aside.
        foreignTails = stored ? await store.foreignTails(ctx.build.buildId) : [];
        log.info('lease-held', { token: got.token.toString(), previous: got.previous?.toString() ?? null, tables: schema.tables, flight: schema.flight, leftBy: schema.leftBy, lobbyCreated: schema.created, storeSeq: stored?.seq ?? 0, vessels: stored?.vessels.size ?? 0, islands: stored?.islands.size ?? 0, buildChanged, foreignTails: foreignTails.length, readMs: Math.round(performance.now() - t0) });
        renewTimer = setInterval(() => {
          lease.renew().catch((e: unknown) => log.warn('lease-renew-failed', { error: (e as Error).message }));
        }, settings.leaseRenewMs);
        renewTimer.unref();
        if (foreignTails.length > 0) log.warn('journal-of-another-build', { islands: foreignTails.slice(0, 50) });
        shard.send({ t: 'start', stored, buildChanged, inputs, foreignTails: foreignTails.map((t) => t.islandId) }, true);
        universeStands = true;
        // The watch on durability (review 1, finding 1): often enough that the freeze follows the bound by a control tick or two.
        watch(watchEveryMs);
      } catch (e) {
        die('the lease was taken and the start failed', { error: (e as Error).message });
      }
    }

    // The start check, before anything else: a database of another encoding or locale provider is refused (15.2), and so is
    // a lobby this build does not read. A process refused here is never healthy: a rollout keeps the one that runs.
    const facts = await db.use('lease', (c) => startCheck(c));
    log.info('db-checked', { ...facts, lobbyVersion: await db.use('lease', (c) => lobbyVersion(c, settings.schema)) });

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
      // (A server that sleeps shakes hands meanwhile; the session opens when the universe stands.)
      if (gate === gateway) idle.need('socket');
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
      // A PAGE IS BEING OPENED: whoever opened it will want the universe in the seconds it takes to load.
      if (p === '/wake') {
        idle.need('page');
        res.writeHead(204, { ...PREFLIGHT, 'Cache-Control': 'no-store' }).end();
        return true;
      }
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
            { name: 'fto_level', help: 'Whether the universe is awake (1 for the level it is at).', type: 'gauge', samples: [{ labels: { level: idle.numbers.level }, value: 1 }] },
            { name: 'fto_level_memory_bytes', help: 'Memory at the last sample of each level, bytes.', type: 'gauge', samples: [{ labels: { level: 'awake' }, value: idle.numbers.awakeBytes }, { labels: { level: 'asleep' }, value: idle.numbers.asleepBytes }] },
            { name: 'fto_wakes_total', help: 'Wakes of the sleeping server, by what woke it.', type: 'counter', samples: Object.entries(idle.numbers.wakes).map(([why, value]) => ({ labels: { why }, value })) },
            { name: 'fto_wake_ms', help: 'How long the last wake took, ms.', type: 'gauge', samples: one(idle.numbers.lastWakeMs) },
            { name: 'fto_awake_without_people_s', help: 'How long the universe has been awake with nobody connected, s.', type: 'gauge', samples: one(idle.numbers.aloneS) },
            { name: 'fto_forced_rest_total', help: 'Vessels put to rest because nobody was there and they would not come to rest.', type: 'counter', samples: one(idle.numbers.forcedRests) },
            { name: 'fto_online', help: 'Sessions whose socket stands.', type: 'gauge', samples: one(gateway?.stats.online ?? 0) },
            { name: 'fto_watching', help: 'Sessions that only look on.', type: 'gauge', samples: one(gateway?.stats.watching ?? 0) },
            { name: 'fto_admission_cap', help: 'The admission cap (absent: lifted).', type: 'gauge', samples: one(admission.cap) },
            { name: 'fto_admission_refused_total', help: 'New sessions refused full.', type: 'counter', samples: one(gateway?.stats.refusedFull ?? 0) },
            { name: 'fto_islands', help: 'Islands the shard holds.', type: 'gauge', samples: one(metrics?.islands ?? null) },
            { name: 'fto_live_tick', help: 'The live clock\'s tick.', type: 'gauge', samples: one(metrics?.liveTick ?? null) },
            { name: 'fto_main_thread_utilisation', help: 'The main thread\'s share of a core over the last minute (the trigger for stage 2 at 0.5).', type: 'gauge', samples: one(rate.seconds > 0 ? rate.utilisation : null) },
            { name: 'fto_main_thread_ms_per_s', help: 'Milliseconds a second of the main thread by section.', type: 'gauge', samples: Object.entries(rate.msPerS).map(([section, value]) => ({ labels: { section }, value })) },
            { name: 'fto_shard_busy', help: 'The isolate\'s share of its time in passes over the last second.', type: 'gauge', samples: one(metrics?.busy ?? null) },
            { name: 'fto_shard_pass_p99_ms', help: 'The 99th percentile of a pass, ms.', type: 'gauge', samples: one(metrics?.passP99 ?? null) },
            { name: 'fto_terrain_standing', help: 'Islands that stand now for ground that is not in.', type: 'gauge', samples: one(metrics?.ground.waits.standing ?? null) },
            { name: 'fto_terrain_wait_ms_total', help: 'Time islands stood for ground that was not in, ms.', type: 'counter', samples: one(metrics?.ground.waits.ms ?? null) },
            { name: 'fto_terrain_waits_total', help: 'Waits of an island for ground, and those that put it behind.', type: 'counter', samples: [{ labels: { behind: 'all' }, value: metrics?.ground.waits.waits ?? null }, { labels: { behind: 'yes' }, value: metrics?.ground.waits.behind ?? null }] },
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
          const b = Buffer.from(opsText({ role: ctx.name, build: ctx.build.buildId, state, at: new Date().toISOString(), idle: idle.lines(), memorySource: usage.memorySource, ...view, cannotSee: CANNOT_SEE, workspace, held: recovery ? { why: recovery.why, attempts: recovery.attempts, error: recovery.error, forS: (performance.now() - recovery.t0) / 1000 } : null, setAside: { now: asideRows, kept: recovery ? null : await store.keptAside() } }));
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
            made.push(r.ok ? { accountId: r.accountId, callsign: r.callsign } : { error: r.reason });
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
          // (The page does not wake the universe it asks about: what sleeps is not asked.)
          if (idle.level === 'awake' && (state === 'active' || state === 'recovering')) {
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
            idle: idle.view(),
            rules: ready ? { id: rules.id, version: rules.version } : null,
            defsHash,
            uptimeS: (Date.now() - startedAt) / 1000,
            lease: lease.stats,
            connections: db.open,
            ready: ready ? { restored: ready.restored, restoreMs: ready.restoreMs, outageMs: ready.outageMs, islands: ready.islands, restoredInexact: ready.restoredInexact } : null,
            // The decode sweep of this start: what was decoded and how many rows were refused.
            decodeSweep: ready?.sweep ? { ...ready.sweep, refused: ready.sweep.refused.length, unread: ready.sweep.unread.length } : null,
            // Rows no start could read: of this start by name, and how many the store keeps in all.
            setAside: { now: asideRows.slice(0, 200), kept: await store.keptAside() },
            foreignTails,
            versions,
            lastDrain,
            recovery: { count: recoveries, stalls, boundMs: settings.durableBoundMs, last: lastRecovery, now: recovery ? { why: recovery.why, stall: recovery.stall, attempts: recovery.attempts, error: recovery.error, forMs: performance.now() - recovery.t0 } : null },
            // (`lag*`: hand-over to durable of each transaction's oldest batch, over the last 512: what a kill can roll back, less a control tick.)
            store: { ...store.stats, oldestUnwrittenMs: store.oldestUnwrittenMs(), commitMs: undefined, lagMs: undefined, durableSeq: store.durableSeq, commitP50: commit[Math.floor(commit.length / 2)] ?? null, commitP99: commit[Math.min(commit.length - 1, Math.floor(commit.length * 0.99))] ?? null, lagP50: lag[Math.floor(lag.length / 2)] ?? null, lagP99: lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.99))] ?? null, lagMaxOfLast: lag[lag.length - 1] ?? null, lagSamples: lag.length, lagRecent: store.stats.lagMs.slice(-16).map((x) => Math.round(x)), commitRecent: store.stats.commitMs.slice(-16).map((x) => Math.round(x * 10) / 10), reserve: store.reserve.parts() },
            gateway: gateway ? { ...gateway.stats, inputs: gateway.inputs, bytesByClass: gateway.bytesByClass, bucketsKept: gateway.bucketsKept, limitsKept: gateway.limitsKept, sessions: gateway.sessionLines() } : null,
            mainThread: { totals: meter.totals(), lastMinute: meter.rate() },
            link: shard.stats,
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
            admission: { cap: admission.cap, refusedFull: gateway?.stats.refusedFull ?? 0, watching: gateway?.stats.watching ?? 0, refusedWatching: gateway?.stats.refusedWatching ?? 0, operatorSwitch: settings.operatorSwitch, queue: { waiting: admissionQueue.length(Date.now()), placeS: admissionQueue.placeSeconds(), retryMs: settings.admissionQueue.retryMs, ...admissionQueue.counts } },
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
      // answers): ready only while active; unhealthy when stopped; recovering stays healthy (the platform
      // restarting the process would turn a wait into a loss) and says why and for how long.
      health: () => gameHealth(state, stateAt, performance.now(), { level: idle.level, ...(recovery ? { why: recovery.why } : {}), ...(asideRows.length > 0 ? { rowsSetAside: asideRows.length } : {}), oldestUnwrittenMs: store.oldestUnwrittenMs() }),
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
        if (stallTimer !== null) clearInterval(stallTimer);
        if (beatTimer !== null) clearInterval(beatTimer);
        idle.stop();
        log.info('drain-start', { reason, was, universe: idle.level, deadlineInS: (deadlineMs - Date.now()) / 1000 });
        if (was === 'active' && !universeStands) {
          // (A universe that sleeps has nothing to freeze: its up-time to this moment is its last word.)
          if (store.oldestUnwrittenMs() === null) store.write({ seq: store.durableSeq + 1, upMs: Math.floor(upNow()), wallMs: Date.now(), writes: [] });
          await store.flushNow();
          gateway?.endAll('drain', 'The server is restarting.');
        } else if (was === 'active') {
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
