/**
 * THE OPERATOR'S DOOR. `/ops` is the page a human reads, `/ops.json` every number of it and more, `/metrics` the same for a scraper,
 * `/ops/goal/<id>` what became of one goal; and the few things an operator may do. All of it behind the operator's token: whoever has
 * none is told that there is nothing. Nothing here wakes a universe that sleeps, but a seed.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import type { UniverseRules } from '@/core/contracts/net';
import type { Api } from '../api/api';
import type { PlanThread } from '../api/planThread';
import type { ServerSettings } from '../config';
import type { Db } from '../db/pool';
import type { Lease } from '../db/lease';
import type { SchemaState } from '../db/schema';
import type { PgStore } from '../db/store';
import type { AdmissionQueue, LoadGate } from '../gate/admission';
import type { Gateway } from '../gate/gateway';
import type { Accounts } from '../gate/identity';
import type { GameState } from '../health';
import type { Ledger } from '../ledger';
import type { FromShard, IslandLine, Seed, SeedAnswer, ShardMetrics } from '../link/messages';
import type { Meter } from '../meter';
import { dayLines, goalText, metricsText, opsText, triggersOf, universeLines, type BudgetLine, type DocumentLine } from '../ops';
import type { PerfReports } from '../pub/perfReports';
import type { Publisher } from '../pub/publisher';
import type { UniverseFigures } from '../shard/figures';
import type { ShardHost } from '../shard/host';
import { CANNOT_SEE, costOf, heldMemory, together, usdPerHour, type UsageMeter } from '../usage';
import type { IdleServer } from './idle';
import type { Leaving } from './leaving';

interface Log {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

/** What changes while the role runs, as it is when somebody asks. */
export interface OpsNow {
  state: GameState;
  gateway: Gateway | null;
  metrics: ShardMetrics | null;
  ready: Extract<FromShard, { t: 'ready' }> | null;
  rules: UniverseRules;
  defsHash: string;
  /** Rows this start could not read. */
  asideRows: readonly { table: string; key: string; error: string; vessels: string[]; back: string[] }[];
  foreignTails: unknown;
  versions: SchemaState | null;
  lastDrain: unknown;
  /** The database is away, or does not write in time. */
  recovery: { why: string; stall: boolean; attempts: number; error: string | null; t0: number } | null;
  lastRecovery: unknown;
  recoveries: number;
  stalls: number;
  flushNows: number;
  /** How long the isolate has had work and reported nothing, ms. */
  silentMs: number;
  /** What the universe held when it was last asked, or when it lay down. */
  figures: UniverseFigures | null;
}

export interface OpsDeps {
  name: string;
  build: string;
  instance: string;
  startedAt: number;
  settings: ServerSettings;
  log: Log;
  now: () => OpsNow;
  idle: IdleServer;
  leaving: Leaving;
  ledger: Ledger;
  meter: Meter;
  usage: UsageMeter;
  egressBytes: Readonly<Record<string, number>>;
  cpuSeconds: () => number;
  publisher: Publisher;
  api: Api;
  planning: PlanThread;
  perf: PerfReports;
  accounts: Accounts;
  store: PgStore;
  db: Db;
  lease: Lease;
  shard: ShardHost;
  /** The cap as the operator has it, and what the load makes of it. */
  admission: { cap: number | null; queue: AdmissionQueue; load: LoadGate };
  /** A question to the shard; it is asked only of one that is awake. */
  ask: (what: 'state' | 'figures') => Promise<unknown>;
  seed: (seeds: Seed[]) => Promise<SeedAnswer>;
  addressOf: (req: http.IncomingMessage) => string;
}

/** The most pilots an allowance lets in from one address. */
const MOST_ALLOWED = 200;
/** What is asked of the database for the page is asked at most so often, ms. */
const DATABASE_EVERY_MS = 60_000;
const FIGURES_EVERY_MS = 5000;

export function send(res: http.ServerResponse, status: number, body: unknown): true {
  const b = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(b);
  return true;
}

export async function readJson(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('the request body is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function text(res: http.ServerResponse, body: string, type = 'text/plain; charset=utf-8'): true {
  const b = Buffer.from(body);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': String(b.length), 'Cache-Control': 'no-store' });
  res.end(b);
  return true;
}

export class OpsRoutes {
  /** Wrong tokens. */
  refused = 0;
  private readonly token: Buffer | null;
  /** The workspace reading that `deploy/stage.mjs status --push` posts: kept as posted, shown with its date. */
  private workspace: { at: string; reading: unknown } | null = null;
  private databaseBytes: { at: number; bytes: number } | null = null;
  private documents: { at: number; lines: DocumentLine[] } | null = null;
  private held: { at: number; figures: Promise<UniverseFigures | null> } | null = null;

  constructor(private readonly deps: OpsDeps) {
    const { opsToken } = deps.settings;
    this.token = opsToken === null ? null : createHash('sha256').update(opsToken).digest();
  }

  /** (Compared in constant time over digests, so that neither its length nor its first wrong character is in the timing; a wrong one is counted.) */
  private knows(given: string | string[] | undefined): boolean {
    if (this.token !== null && typeof given === 'string' && timingSafeEqual(createHash('sha256').update(given).digest(), this.token)) return true;
    this.refused++;
    return false;
  }

  /** Something of the database's for the page, at most once a minute; what is known of it when the database is away. */
  private async asked<T extends { at: number }>(have: T | null, ask: () => Promise<Omit<T, 'at'>>): Promise<T | null> {
    if (this.deps.now().state !== 'active' || (have !== null && Date.now() - have.at < DATABASE_EVERY_MS)) return have;
    return ask().then((got) => ({ at: Date.now(), ...got }) as T, () => have);
  }

  /** The database's own size (the trigger of the volume), and the documents in it by kind. */
  private async database(): Promise<{ bytes: number | null; documents: DocumentLine[] | null }> {
    const { db } = this.deps;
    this.databaseBytes = await this.asked(this.databaseBytes, async () => ({ bytes: await db.use('reader', async (c) => Number((await c.query<{ n: string }>('select pg_database_size(current_database()) as n')).rows[0]!.n)) }));
    this.documents = await this.asked(this.documents, async () => ({
      lines: await db.use('reader', async (c) =>
        (
          await c.query<{ kind: string; count: string; bytes: string }>(
            `select tbl as kind, count(*) as count, sum(octet_length(body)) as bytes from directory_doc group by tbl
             union all select 'vessel row', count(*), coalesce(sum(octet_length(doc)), 0) from vessel
             union all select 'vessel', count(parked), coalesce(sum(octet_length(parked)), 0) from vessel
             union all select 'island in flight', count(*), coalesce(sum(octet_length(state)), 0) from island_ckpt
             union all select 'account', count(*), coalesce(sum(octet_length(settings::text)), 0) from account
             order by bytes desc`,
          )
        ).rows.map((r) => ({ kind: r.kind, count: Number(r.count), bytes: Number(r.bytes) })),
      ),
    }));
    return { bytes: this.databaseBytes?.bytes ?? null, documents: this.documents?.lines ?? null };
  }

  private budgets(): BudgetLine[] {
    const { publisher, api } = this.deps;
    return [
      { route: 'documents', usedBytes: publisher.day.used, budgetBytes: publisher.day.bytesPerDay, refused: publisher.day.refused, spentDaysInWeek: publisher.day.spentInWeek(), whenSpent: 'Anonymous public documents: pollAfterS at its maximum from half of it, 429 once it is spent; a live session is still served.' },
      { route: 'api', usedBytes: api.day.used, budgetBytes: api.day.bytesPerDay, refused: api.day.refused, spentDaysInWeek: api.day.spentInWeek(), whenSpent: 'Anonymous API routes: 429 once it is spent; a live session is still served.' },
    ];
  }

  /** What the universe holds: asked of the shard that is awake (every row is looked at: not at every read of a page that is read often); of one that sleeps, what it said when it lay down. */
  private async figures(): Promise<UniverseFigures | null> {
    const { idle, ask, now } = this.deps;
    const { state, figures } = now();
    if (idle.level !== 'awake' || (state !== 'active' && state !== 'recovering')) return figures;
    if (this.held === null || Date.now() - this.held.at >= FIGURES_EVERY_MS) this.held = { at: Date.now(), figures: ask('figures').then((f) => f as UniverseFigures, () => figures) };
    return this.held.figures;
  }

  /** What every form of the page is made of: a sample is taken at every read. */
  private async view() {
    const { settings, usage, meter, publisher, admission, idle, ledger, store } = this.deps;
    const { gateway, metrics, recovery } = this.deps.now();
    usage.sample();
    const { prices } = settings;
    const month = usage.monthSplit();
    const cost = costOf(month.all, prices);
    const facts = publisher.lastFacts;
    const budgets = this.budgets();
    const [{ bytes: databaseBytes, documents }, figures] = [await this.database(), await this.figures()];
    const asideKept = recovery ? null : await store.keptAside();
    const hour = { people: usdPerHour(month.people, prices), without: usdPerHour(together(month.alone, month.asleep), prices) };
    const memory = heldMemory();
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
      databaseBytes,
      cost,
      budgets,
      passP95Ms: metrics?.passP95 ?? null,
      load: admission.load.limits,
      memory,
      isolateHeap: metrics ? { used: metrics.heapUsedBytes, limit: settings.isolateHeapMb * 1024 * 1024 } : null,
      asleepBytes: idle.numbers.asleepBytes,
      aloneS: idle.numbers.aloneS,
      forcedRests: idle.numbers.forcedRests,
      groundWaits: metrics?.ground.waits ?? null,
      goals: metrics?.goals ?? null,
      setAside: asideKept,
      usdPerHourWithout: hour.without,
    });
    return { cost, budgets, triggers, hour, month, days: usage.days(), figures, documents, asideKept, memory, today: ledger.day(), yesterday: ledger.day(1) };
  }

  private prometheus(view: Awaited<ReturnType<OpsRoutes['view']>>): string {
    const { usage, meter, idle, admission, publisher, store, cpuSeconds, egressBytes, leaving } = this.deps;
    const { state, gateway, metrics, recoveries } = this.deps.now();
    const mem = process.memoryUsage();
    const rate = meter.rate();
    const commit = store.stats.commitMs.slice().sort((a, b) => a - b);
    const one = (value: number | null) => [{ value }];
    return metricsText([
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
      { name: 'fto_shard_pass_p95_ms', help: 'The 95th percentile of the passes of the last ten seconds, ms: what new sessions are let in by.', type: 'gauge', samples: one(metrics?.passP95 ?? null) },
      { name: 'fto_admission_shut', help: '1 while nobody new is let in for the load.', type: 'gauge', samples: one(admission.load.why === null ? 0 : 1) },
      { name: 'fto_leaving_under_way', help: 'Ships under way that a deploy waits for (absent: none waits).', type: 'gauge', samples: one(leaving.view()?.underWay?.length ?? null) },
      { name: 'fto_goals', help: 'Goals by state.', type: 'gauge', samples: (['flying', 'waiting', 'held', 'mute'] as const).map((s) => ({ labels: { state: s }, value: metrics?.goals[s] ?? null })) },
      { name: 'fto_goal_faults_total', help: 'Faults of goals since the shard began.', type: 'counter', samples: one(metrics?.goals.faults ?? null) },
      { name: 'fto_objects', help: 'Vessels by how they are kept, and how many of them anybody may claim.', type: 'gauge', samples: (view.figures?.objects ?? []).flatMap((o) => [{ labels: { kept: o.cls, claimable: 'all' }, value: o.count }, { labels: { kept: o.cls, claimable: 'yes' }, value: o.claimable }]) },
      { name: 'fto_rows', help: 'Rows of the directory.', type: 'gauge', samples: one(view.figures?.rows ?? null) },
      { name: 'fto_pads_in_use', help: 'Pads by the phase they are in.', type: 'gauge', samples: [...new Set(view.figures?.pads.used.map((u) => u.phase))].map((phase) => ({ labels: { phase }, value: view.figures!.pads.used.filter((u) => u.phase === phase).length })) },
      { name: 'fto_launches_waiting', help: 'Launches that wait for a pad.', type: 'gauge', samples: one(view.figures?.queue.length ?? null) },
      { name: 'fto_documents', help: 'Documents in the store by kind.', type: 'gauge', samples: (view.documents ?? []).map((d) => ({ labels: { kind: d.kind }, value: d.count })) },
      { name: 'fto_documents_bytes', help: 'Their text, bytes.', type: 'gauge', samples: (view.documents ?? []).map((d) => ({ labels: { kind: d.kind }, value: d.bytes })) },
      { name: 'fto_deeds_today', help: 'What was done since midnight UTC (or the start), by kind.', type: 'gauge', samples: Object.entries(view.today).map(([deed, value]) => ({ labels: { deed }, value })) },
      { name: 'fto_usd_per_hour', help: 'What an hour of this service has cost this month, with somebody connected and without anybody.', type: 'gauge', samples: [{ labels: { people: 'yes' }, value: view.hour.people }, { labels: { people: 'no' }, value: view.hour.without }] },
      { name: 'fto_hours', help: 'Hours of this month by whom the process ran for.', type: 'gauge', samples: (['people', 'alone', 'asleep'] as const).map((ran) => ({ labels: { ran }, value: view.month[ran].seconds / 3600 })) },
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
  }

  private async page(): Promise<string> {
    const { name, build, idle, usage, settings, leaving, admission, ledger } = this.deps;
    const { state, metrics, asideRows, recovery, gateway } = this.deps.now();
    const view = await this.view();
    const online = gateway?.stats.online ?? 0;
    return opsText({
      role: name, build, state, at: new Date().toISOString(), idle: idle.lines(), memorySource: usage.memorySource, ...view, cannotSee: CANNOT_SEE, workspace: this.workspace,
      held: recovery ? { why: recovery.why, attempts: recovery.attempts, error: recovery.error, forS: (performance.now() - recovery.t0) / 1000 } : null,
      setAside: { now: asideRows, kept: view.asideKept },
      leaving: leaving.view(),
      door: { online, watching: gateway?.stats.watching ?? 0, cap: admission.cap, shut: admission.load.why, waiting: admission.queue.length(Date.now()), refused: gateway?.stats.refusedFull ?? 0, perAddress: settings.admissionQueue.perAddress },
      dayLines: dayLines(view.days, view.month, view.hour, settings.prices),
      universeLines: universeLines({ figures: view.figures, asleep: idle.level !== 'awake', metrics, documents: view.documents, failed: ledger.failed, today: view.today, yesterday: view.yesterday }),
    });
  }

  private async everything(): Promise<unknown> {
    const { name, build, instance, startedAt, settings, idle, leaving, ledger, meter, usage, egressBytes, publisher, api, planning, accounts, store, db, lease, shard, admission, ask } = this.deps;
    const view = await this.view();
    const { state, gateway, metrics, ready, rules, defsHash, asideRows, foreignTails, versions, lastDrain, recovery, lastRecovery, recoveries, stalls, flushNows, silentMs } = this.deps.now();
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
    return {
      role: name,
      instance,
      build,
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
      setAside: { now: asideRows.slice(0, 200), kept: view.asideKept },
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
      // What it holds, what was done, and the documents it is stored in.
      figures: view.figures,
      documents: view.documents,
      deeds: { today: view.today, yesterday: view.yesterday, failedGoals: ledger.failed },
      leaving: leaving.view(),
      // THE COST NUMBERS, THE BUDGETS AND THE TRIGGERS (27), and what this page cannot see.
      cost: view.cost,
      usage: { service: settings.service, month: usage.month(), split: view.month, days: view.days, usdPerHour: view.hour, rows: usage.counts, prices: settings.prices },
      egress: { ...egressBytes },
      budgets: view.budgets,
      triggers: view.triggers,
      cannotSee: CANNOT_SEE,
      workspace: this.workspace,
      admission: { cap: admission.cap, refusedFull: gateway?.stats.refusedFull ?? 0, watching: gateway?.stats.watching ?? 0, refusedWatching: gateway?.stats.refusedWatching ?? 0, operatorSwitch: settings.operatorSwitch, shut: admission.load.why, load: { ...admission.load.limits, passP95Ms: metrics?.passP95 ?? null, memory: view.memory }, perAddress: settings.admissionQueue.perAddress, queue: { waiting: admission.queue.length(Date.now()), placeS: admission.queue.placeSeconds(), retryMs: settings.admissionQueue.retryMs, ...admission.queue.counts } },
      // (The operator's door: wrong tokens; flush-now batches; the isolate's silence as the watch counts it.)
      operatorDoor: { refused: this.refused },
      flushNows,
      isolateWatch: { silentMs: Math.round(silentMs), boundMs: settings.isolateSilenceMs },
      publisher: { ...publisher.stats, pollAfterS: publisher.pollAfterS(), readers: publisher.readers(), requestsPerS: publisher.rate(), stretchedForS: publisher.stretchedForS(), requestBudget: settings.pub.requestBudget, addresses: publisher.addresses.addresses },
      api: { ...api.stats },
      accounts: { ...accounts.counts, slowHashes: { ...accounts.slow.counts }, challenges: { ...accounts.challenges.counts, outstanding: accounts.challenges.outstanding } },
      door: { trustedProxies: settings.trustedProxies.map((t) => t.text) },
    };
  }

  /** What became of a goal: its record as it is stored, its last lines, and the row of its ship. */
  private async goal(id: string): Promise<string | null> {
    const { db, ledger } = this.deps;
    const lines = ledger.goal(id);
    const { record, ship } = await db.use('reader', async (c) => {
      const found = (await c.query<{ body: string }>(`select body from directory_doc where tbl = 'goal' and key = $1`, [id])).rows[0]?.body ?? null;
      const doc = found === null ? null : (JSON.parse(found) as { craft?: string | null });
      const craft = doc?.craft ?? lines.map((l) => l.fields.craft).findLast((x) => typeof x === 'string') ?? null;
      const row = craft === null ? undefined : (await c.query<{ id: string; doc: string }>('select id, doc from vessel where strpos(doc, $1) > 0 order by state limit 1', [JSON.stringify(craft)])).rows[0];
      return { record: doc, ship: row ? { id: row.id, row: JSON.parse(row.doc) as unknown } : null };
    });
    return record === null && lines.length === 0 ? null : goalText({ id, record, lines, ship });
  }

  /** A request under the operator's paths: always answered. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, p: string): Promise<true> {
    const { settings, log, admission, accounts, seed, addressOf } = this.deps;
    if (!this.knows(req.headers['x-ops-token'])) {
      res.writeHead(404, { 'Content-Length': '0', 'Cache-Control': 'no-store' }).end();
      return true;
    }
    if (p === '/metrics') return text(res, this.prometheus(await this.view()), 'text/plain; version=0.0.4; charset=utf-8');
    if (p === '/ops') return text(res, await this.page());
    if (p === '/ops.json') return send(res, 200, await this.everything());
    if (p.startsWith('/ops/goal/')) {
      const said = await this.goal(decodeURIComponent(p.slice('/ops/goal/'.length))).catch((e: unknown) => `the database does not answer: ${(e as Error).message}\n`);
      return said === null ? send(res, 404, { error: 'no goal of that id is stored, and none has a line here' }) : text(res, said);
    }
    if (p === '/ops/allowance' && req.method === 'POST') {
      // A TEST RUN IS MANY PILOTS ON ONE MACHINE: more of them for one address, for an hour. (The cap of the lobby counts them like any others.)
      const body = (await readJson(req, 1024).catch(() => undefined)) as { sessions?: unknown; address?: unknown } | undefined;
      const { sessions, address = addressOf(req) } = body ?? {};
      if (typeof sessions !== 'number' || !Number.isInteger(sessions) || sessions < 1 || sessions > MOST_ALLOWED || typeof address !== 'string') return send(res, 400, { error: `sessions: a whole number up to ${MOST_ALLOWED}; address: whose, without it the asker's` });
      const until = new Date(admission.queue.allow(address, sessions, Date.now())).toISOString();
      log.warn('allowance', { address, sessions, until });
      return send(res, 200, { address, sessions, until });
    }
    if (p === '/ops/perf') {
      // WHAT PLAYERS' PERFORMANCE TESTS FOUND, and the key of a round of tests (tools/dev/perf-reports.ts).
      if (this.deps.now().state !== 'active') return send(res, 503, { error: 'standby' });
      if (req.method === 'POST') {
        const { batch, reports, hours } = ((await readJson(req, 1024).catch(() => undefined)) ?? {}) as { batch?: unknown; reports?: unknown; hours?: unknown };
        const made = this.deps.perf.makeRun(batch, reports, hours, Date.now());
        if (!made.ok) return send(res, 400, { error: made.reason });
        log.info('perf-run', { batch, reports, until: new Date(made.until).toISOString() });
        return send(res, 200, { batch, run: made.run, until: made.until });
      }
      const asked = new URL(req.url ?? '/', 'http://ops').searchParams;
      const before = Number(asked.get('before') ?? NaN);
      return send(res, 200, await this.deps.perf.list(asked.get('batch'), Number.isSafeInteger(before) ? before : null));
    }
    if (p === '/ops/workspace' && req.method === 'POST') {
      // The workspace reading that `deploy/stage.mjs status --push` posts (27): kept as posted, shown with its date.
      const reading = await readJson(req, 65_536).catch(() => undefined);
      if (reading === undefined) return send(res, 400, { error: 'The request is not JSON' });
      this.workspace = { at: new Date().toISOString(), reading };
      return send(res, 200, { kept: true, at: this.workspace.at });
    }
    if (p === '/ops/accounts' && req.method === 'POST') {
      // BULK ACCOUNT PROVISIONING (26: load-test bots share addresses). Refused unless the operator switch is on.
      if (!settings.operatorSwitch) return send(res, 403, { error: 'the operator switch is off' });
      if (this.deps.now().state !== 'active') return send(res, 503, { error: 'standby' });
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
      if (this.deps.now().state !== 'active') return send(res, 503, { error: 'standby' });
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
}
