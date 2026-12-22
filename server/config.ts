/**
 * The settings of the server roles, read once from the environment (docs/ARCHITECTURE.md 16.2: every limit of a
 * stage is a variable). A setting that has no safe default is asked for by name: a role that would have to
 * guess refuses to start.
 */
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CHECKPOINT_CADENCE, type CheckpointCadence } from '@/core/contracts/universe';
import { trustedProxiesFor, type TrustedProxy } from './address';

export type Env = Record<string, string | undefined>;

export interface ServerSettings {
  databaseUrl: string;
  /** The lobby's schema (15.2: one schema per lobby). */
  schema: string;
  /** The rule set of the lobby by its id in the library, or the path of a rules document of a rehearsal (completed against the defaults). */
  rules: string;
  rulesFile: string | null;
  /** The lobby's epoch: the live tick at first start (5.2). Read only when the store is empty. */
  epochTick: number;
  defsDir: string;
  /** A tree of plain tile files to stand on (development); null: the packs the clients read (server/shard/tiles.ts). */
  tilesDir: string | null;
  /** Where the bytes read from the packs are kept on disk, and at most how many. */
  tileCacheDir: string;
  tileCacheBytes: number;
  /** The decoded-tile store's cap, bytes (10.5: 256 MB at stage 0). */
  tileStoreBytes: number;
  /**
   * A port of its own for the gateway, only where it is stated (`GATE_PORT`): the gateway accepts sockets on the
   * process's one port through the entry's upgrade hook (16.1), and on this one as well when it is set.
   */
  gatePort: number | null;
  host: string;
  /**
   * THE WRITER'S INTERVAL (15.1, 15.3): how old a batch may be when it is durable, ms, counted from its hand-over
   * (250: the kill row's "at most 250 ms re-run"), and what the writer keeps of it beside the commit it measures
   * (`BATCH_MARGIN_MS`, 50: the control tick whose step a batch holds and the grain of a timer). A transaction
   * begins when its oldest batch is `batchMs - reserve` old, the reserve built from what is measured on the host
   * (server/db/reserve.ts: a control tick + the largest of the recent commits + the 99th percentile of the writer's own
   * timer's lateness) and never less than `batchMarginMs + (the recent commits' 95th percentile)`, the floor.
   */
  batchMs: number;
  batchMarginMs: number;
  /**
   * THE CLOCKS NEVER RUN FAR AHEAD OF WHAT IS DURABLE (the lead's decision on review 1, finding 1): how long the
   * oldest batch handed to the writer may stay unwritten before every clock is frozen, ms (500: one batch in
   * flight and one being made). A writer that waits is then a freeze the pilots are told of, never a loss.
   */
  durableBoundMs: number;
  /** How long a `DROP` of the retention rule may wait for its lock before it is given up until the next sweep, ms (200: under the bound above). */
  retentionLockTimeoutMs: number;
  /** The lease's renewal interval, ms (6.2: one UPDATE every 5 s). */
  leaseRenewMs: number;
  /** How often a role in standby asks for the lease, ms. */
  standbyPollMs: number;
  /** How often what the gateway holds for a shard is sent, ms (a quarter of a control tick by default). */
  linkFlushMs: number;
  /**
   * WHERE THE UNIVERSE STANDS IN THIS PROCESS (the directory seam's stage 5; `ISLAND_WORKERS`). `0`: ONE isolate
   * holds the universe and its host with the islands, and the main thread the gateway and the writer (the shape
   * of stages 0 and 1 until the seam). `1`: THE ONE `Universe` ON THE MAIN THREAD, beside the gateway and the
   * writer, and the islands in ONE worker isolate behind the directory's port (server/shard/split.ts). More than
   * one worker is not built (the endpoint hands every effect to the one host that drains).
   */
  islandWorkers: 0 | 1;
  cadence: CheckpointCadence;
  /** Seconds between the heartbeat batches of a universe in which nothing flies (6.2: with the metrics sample, every 30 s). */
  idleHeartbeatS: number;
  /**
   * THE IDLE STATE (6.2). `idleLevel`: WARM keeps the worker isolate and the launch bodies' pyramids; LIGHT also
   * ends the isolate (the process holds the lease and its sockets, and starts an isolate from the store for the
   * first socket or the directory's earliest timer). `idleReleaseS`: how long nothing must fly, nobody be
   * connected and no vessel be on a clock before the residencies are let go (ten minutes). `readyAheadS`: how long
   * before the directory's earliest timer the ground (and at the light level the isolate) is back.
   */
  idleLevel: 'warm' | 'light';
  idleReleaseS: number;
  readyAheadS: number;
  /** The trailing lane's batch, ticks (6.2; server/shard/lanes.ts): it comes into play only where the lobby's rules state a `lagCap` above 0, which no rule set of the library does. */
  trailingBatchTicks: number;
  /** The operator's token for /ops and the metrics (absent: both answer 404; at least `OPS_TOKEN_MIN` characters). */
  opsToken: string | null;
  /**
   * SOCKETS THAT HAVE NO WELCOME YET (review 1, finding 10): how many may stand at once in all and from one
   * address. One beyond is refused before its upgrade (503). The admission cap counts sessions; this bounds what
   * a sender that opens sockets and says nothing can hold of the process's memory until the loss timeout ends them.
   */
  socketsBeforeWelcome: number;
  socketsBeforeWelcomePerAddress: number;
  /** THE OPERATOR SWITCH (16.2, 28.7): bulk provisioning, the fault commands and a lifted admission cap. On for rehearsal environments and the local stack only. */
  operatorSwitch: boolean;
  /** Accounts one address may create in an hour, and recovery codes it may try (26); days between two renames (25). */
  accountsPerAddressHour: number;
  recoverPerAddressHour: number;
  /** The slow hash of a recovery code as a bounded resource (review 1, finding 4): how many run at once and how many more may wait; beyond, 429. */
  slowHashesAtOnce: number;
  slowHashesWaiting: number;
  /**
   * THE HANDSHAKE's WAY TO POSTGRES, BOUNDED (review 2, finding 11: every `auth` of any socket was one query on the spare
   * connection, queued without a bound, with no statement timeout, and nothing counted attempts per address): proofs an
   * address may present in a minute (`AUTH_PER_ADDRESS_MINUTE`; beyond, the socket is refused `rateLimited` without a
   * query), the handshakes' queries that may wait on the spare connection at once (`AUTH_QUEUE_MAX`; beyond, refused the
   * same way), and the statement timeouts of the spare and reader connections, ms (`SPARE_STATEMENT_TIMEOUT_MS`,
   * `READER_STATEMENT_TIMEOUT_MS`).
   */
  authPerAddressMinute: number;
  authQueueMax: number;
  statementTimeoutMs: { spare: number; reader: number };
  /**
   * WHO MAY NAME A CLIENT'S ADDRESS (`TRUSTED_PROXIES`; server/address.ts): the peers whose forwarding header is
   * believed. Default: none, every limit is counted on the socket's own address. What Railway's edge sends, and
   * from where, is unverified: deploy-loadtest's to establish, and this is then a variable of the deployment.
   */
  trustedProxies: TrustedProxy[];
  renameDays: number;
  /**
   * THE ADMISSION CAP (16.2: 20 at stage 0): sessions beyond it are refused `full`. Null: LIFTED, which only the
   * operator switch allows (a rehearsal's compute ramps): a role told `ADMISSION_CAP=off` with the switch off
   * refuses to start.
   */
  admissionCap: number | null;
  /** THE ADMISSION QUEUE (server/gate/admission.ts): how often a refused client asks again, what a place is estimated to take before two have been seen to free, and the longest queue kept. */
  admissionQueue: { retryMs: number; fallbackPlaceS: number; maxWaiting: number };
  /**
   * LIVENESS (review 1, finding 14). `isolateSilenceMs`: a shard isolate that has work (it did not say idle or
   * frozen) and reports nothing for this long is a fault: the process ends without draining and recovers from
   * the store (0: not watched). `drainMaxS`: the longest a drain waits for its freeze and its last batch; past it
   * the process ends as after a crash, and every island comes back at its durable tick (the platform's own
   * deadline, where it states one, is kept as well).
   */
  isolateSilenceMs: number;
  drainMaxS: number;
  /** How often the log states the refusals that moved (failed recoveries, wrong operator tokens, refused sockets, the publisher's and the API's refusals), s (review 1, finding 13: one line a minute while a counter moves). */
  refusalLogS: number;
  /**
   * NO POSE OF A MEMBER WHOSE OUTCOME IS DUE OR UNSENT, BOTH RULES UNDER ONE SETTING (`WITHHOLD_POSES`): the host
   * states no pose of a member whose outcome is due (`MessagesOptions.withholdDuePoses` of src/universe, in the
   * shard), and the gateway's session layer leaves a member whose outcome a session has not been sent out of
   * that session's keys and deltas (`ServerConfig.withholdPoses` of src/net). `WITHHOLD_POSES=on` turns both on.
   * OFF BY DEFAULT IN THIS FILE (the lead's word of 2026-12-03 is to turn it on by default, with the setting
   * below: the hand-off's section 0 says why builder 9 did not commit that line and who does).
   */
  withholdPoses: boolean;
  /**
   * THE COMPACT CONTACT OUTCOME (`COMPACT_OUTCOMES`; contact-docking's 9788028f, docs/requests/server-persistence-9.md):
   * the shard's islands report a contact that changed nothing but a member's state in the island codec's state
   * form (about 230 bytes where a whole member is 2,760). `COMPACT_OUTCOMES=on` turns it on. OFF BY DEFAULT IN
   * THIS FILE (as the setting above: the two go on together, and the stream the client's line was flown on is both).
   */
  compactOutcomes: boolean;
  /** How often a connected pilot is sent its ships without a change of a seat, s (My Ships states the orbit; a deployment's setting, not a rule: review 1, finding 15). */
  shipsEveryS: number;
  /** How far beyond a pad's blend radius the ground is held final under a site's pads, m (the same finding: a number of the terrain's residency, stated by the deployment). */
  padGroundMarginM: number;
  /** What `live.json` says of this lobby beyond what its directory knows. */
  lobbyName: string;
  lobbyRegion: string;
  /**
   * THE PUBLISHER (13.1, 29.2): `pollAfterS` and its maximum, s; the request budget a second and the multiple of it
   * beyond which an anonymous request is refused; the daily byte budget of anonymous requests for the public
   * documents and of the anonymous API routes (16.2: 2 GB and 1 GB at stage 0), and what one address may draw
   * of each in a window.
   */
  pub: { pollS: number; pollMaxS: number; requestBudget: number; refuseFactor: number; cacheMs: number; bytesPerDay: number; perAddressBytes: number; perAddressWindowS: number; tokenRequestsPerS: number; tokenBurst: number };
  api: { bytesPerDay: number; perAddressBytes: number; perAddressWindowS: number; tokenRequestsPerS: number; tokenBurst: number };
  /** THE LIST PRICES of the cost lines (ARCHITECTURE 30): dollars per vCPU-month, per GB-month of memory and per GB of egress; the hours of a month (29.2: 730). */
  prices: { vcpuMonth: number; gbMonth: number; egressGb: number; monthHours: number };
  /** The name this process's usage is written under in `usage_hour` (one row per hour and service). */
  service: string;
}

function need(env: Env, key: string): string {
  const v = env[key];
  if (v === undefined || v === '') throw new Error(`${key} is needed`);
  return v;
}

function numberOf(env: Env, key: string, fallback: number): number {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, not "${v}"`);
  return n;
}

function islandWorkersOf(env: Env): 0 | 1 {
  const v = env.ISLAND_WORKERS ?? '0';
  if (v !== '0' && v !== '1') throw new Error(`ISLAND_WORKERS must be 0 (one isolate holds the universe and its islands) or 1 (the universe on the main thread, the islands in a worker), not "${v}"`);
  return v === '1' ? 1 : 0;
}

function idleLevelOf(env: Env): 'warm' | 'light' {
  const v = env.IDLE_LEVEL ?? 'warm';
  if (v !== 'warm' && v !== 'light') throw new Error(`IDLE_LEVEL must be warm or light, not "${v}"`);
  return v;
}

/** The shortest operator token a role starts with (review 1, finding 11: a token of one character was accepted). */
export const OPS_TOKEN_MIN = 16;

/**
 * THE OPERATOR'S DOOR AS THE ENVIRONMENT STATES IT (review 1, finding 11): a token shorter than `OPS_TOKEN_MIN`
 * is refused at the start (an absent one closes the door: /ops and the metrics answer 404); and THE SWITCH IS
 * REFUSED WHERE THE ENVIRONMENT NAMES ITSELF PRODUCTION (`ENVIRONMENT`, else the platform's own
 * `RAILWAY_ENVIRONMENT_NAME`): "never on production" is then a refusal of the process, not a habit of whoever
 * writes the variables.
 */
function operatorDoorOf(env: Env): { opsToken: string | null; operatorSwitch: boolean } {
  const token = env.OPS_TOKEN === undefined || env.OPS_TOKEN === '' ? null : env.OPS_TOKEN;
  if (token !== null && token.length < OPS_TOKEN_MIN) throw new Error(`OPS_TOKEN must be at least ${OPS_TOKEN_MIN} characters (it has ${token.length}): leave it out to close the operator's door`);
  const on = env.OPERATOR_SWITCH === 'on';
  const named = (env.ENVIRONMENT ?? env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  const production = named === 'production' || named === 'prod';
  if (on && production) throw new Error(`OPERATOR_SWITCH=on in an environment that names itself "${named}": the operator switch (bulk provisioning, the fault commands, a lifted admission cap) is for rehearsal environments and the local stack only (ARCHITECTURE 16.2, 28.7)`);
  // THE OPERATOR IS NEVER BLIND WHERE IT MATTERS (review 2, finding 5 (a)): without a token /ops, /ops.json and /metrics
  // answer 404, and the thresholds a human reads there are read by nobody. A process that names itself production refuses
  // to start without one, as it does without `TRUSTED_PROXIES` (the runbook seals a generated token).
  if (token === null && production) throw new Error(`OPS_TOKEN is needed in an environment that names itself "${named}": without it the operator's door (/ops, /ops.json, /metrics) answers 404 and nobody can see the server. Set a token of at least ${OPS_TOKEN_MIN} characters (the runbook generates and seals one)`);
  return { opsToken: token, operatorSwitch: on };
}

/** `ADMISSION_CAP`: a whole number of sessions (20 by default), or `off` for none, which needs the operator switch. */
function admissionCapOf(env: Env): number | null {
  const v = env.ADMISSION_CAP;
  if (v === 'off') {
    if (env.OPERATOR_SWITCH !== 'on') throw new Error('ADMISSION_CAP=off lifts the admission cap: only a rehearsal environment with OPERATOR_SWITCH=on may (ARCHITECTURE 16.2, 26)');
    return null;
  }
  const n = numberOf(env, 'ADMISSION_CAP', 20);
  if (!Number.isInteger(n) || n < 1) throw new Error(`ADMISSION_CAP must be a whole number of sessions or "off", not "${v}"`);
  return n;
}

/** The lobby's schema (15.2: one schema per lobby): the game role's and the dump job's one reading of it (review 2, finding 6). */
export function lobbySchemaOf(env: Env): string {
  return env.LOBBY_SCHEMA ?? 'lobby';
}

export function settingsFromEnv(env: Env): ServerSettings {
  const epoch = Number(need(env, 'LOBBY_EPOCH_TICK'));
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error(`LOBBY_EPOCH_TICK must be a whole tick, not "${env.LOBBY_EPOCH_TICK}"`);
  return {
    databaseUrl: need(env, 'DATABASE_URL'),
    schema: lobbySchemaOf(env),
    rules: env.RULES ?? 'default',
    rulesFile: env.RULES_FILE ?? null,
    epochTick: epoch,
    defsDir: env.DEFS_DIR ?? 'data/defs',
    tilesDir: env.TILES_DIR || null,
    tileCacheDir: env.TILE_CACHE_DIR ?? path.join(os.tmpdir(), 'fto-tiles'),
    tileCacheBytes: numberOf(env, 'TILE_CACHE_MB', 1024) * 1024 * 1024,
    tileStoreBytes: numberOf(env, 'TILE_STORE_MB', 256) * 1024 * 1024,
    gatePort: env.GATE_PORT === undefined || env.GATE_PORT === '' ? null : numberOf(env, 'GATE_PORT', 0),
    host: env.HOST ?? '0.0.0.0',
    batchMs: numberOf(env, 'BATCH_MS', 250),
    batchMarginMs: numberOf(env, 'BATCH_MARGIN_MS', 50),
    durableBoundMs: numberOf(env, 'DURABLE_BOUND_MS', 500),
    retentionLockTimeoutMs: numberOf(env, 'RETENTION_LOCK_TIMEOUT_MS', 200),
    leaseRenewMs: numberOf(env, 'LEASE_RENEW_MS', 5000),
    standbyPollMs: numberOf(env, 'STANDBY_POLL_MS', 1000),
    linkFlushMs: numberOf(env, 'LINK_FLUSH_MS', 8),
    islandWorkers: islandWorkersOf(env),
    cadence: { ...DEFAULT_CHECKPOINT_CADENCE },
    idleHeartbeatS: numberOf(env, 'IDLE_HEARTBEAT_S', 30),
    idleLevel: idleLevelOf(env),
    idleReleaseS: numberOf(env, 'IDLE_RELEASE_S', 600),
    readyAheadS: numberOf(env, 'IDLE_READY_AHEAD_S', 60),
    trailingBatchTicks: numberOf(env, 'TRAILING_BATCH_TICKS', 30),
    ...operatorDoorOf(env),
    socketsBeforeWelcome: numberOf(env, 'SOCKETS_BEFORE_WELCOME', 256),
    socketsBeforeWelcomePerAddress: numberOf(env, 'SOCKETS_BEFORE_WELCOME_PER_ADDRESS', 16),
    accountsPerAddressHour: numberOf(env, 'ACCOUNTS_PER_ADDRESS_HOUR', 5),
    recoverPerAddressHour: numberOf(env, 'RECOVER_PER_ADDRESS_HOUR', 10),
    slowHashesAtOnce: numberOf(env, 'SLOW_HASHES_AT_ONCE', 2),
    slowHashesWaiting: numberOf(env, 'SLOW_HASHES_WAITING', 8),
    authPerAddressMinute: numberOf(env, 'AUTH_PER_ADDRESS_MINUTE', 60),
    authQueueMax: numberOf(env, 'AUTH_QUEUE_MAX', 32),
    statementTimeoutMs: { spare: numberOf(env, 'SPARE_STATEMENT_TIMEOUT_MS', 5000), reader: numberOf(env, 'READER_STATEMENT_TIMEOUT_MS', 120_000) },
    trustedProxies: trustedProxiesFor(env.TRUSTED_PROXIES, env.ENVIRONMENT ?? env.RAILWAY_ENVIRONMENT_NAME ?? ''),
    renameDays: numberOf(env, 'RENAME_DAYS', 30),
    admissionCap: admissionCapOf(env),
    admissionQueue: { retryMs: numberOf(env, 'ADMISSION_RETRY_MS', 5000), fallbackPlaceS: numberOf(env, 'ADMISSION_PLACE_S', 300), maxWaiting: numberOf(env, 'ADMISSION_QUEUE_MAX', 500) },
    isolateSilenceMs: numberOf(env, 'ISOLATE_SILENCE_MS', 5000),
    drainMaxS: numberOf(env, 'DRAIN_MAX_S', 40),
    refusalLogS: numberOf(env, 'REFUSAL_LOG_S', 60),
    withholdPoses: env.WITHHOLD_POSES === 'on',
    compactOutcomes: env.COMPACT_OUTCOMES === 'on',
    shipsEveryS: numberOf(env, 'SHIPS_EVERY_S', 10),
    padGroundMarginM: numberOf(env, 'PAD_GROUND_MARGIN_M', 600),
    lobbyName: env.LOBBY_NAME ?? 'Public',
    lobbyRegion: env.LOBBY_REGION ?? 'local',
    pub: {
      pollS: numberOf(env, 'PUB_POLL_S', 4),
      pollMaxS: numberOf(env, 'PUB_POLL_MAX_S', 30),
      requestBudget: numberOf(env, 'PUB_REQUESTS_PER_S', 50),
      refuseFactor: numberOf(env, 'PUB_REFUSE_FACTOR', 4),
      cacheMs: numberOf(env, 'PUB_CACHE_MS', 1000),
      bytesPerDay: numberOf(env, 'PUB_BYTES_PER_DAY', 2e9),
      perAddressBytes: numberOf(env, 'PUB_PER_ADDRESS_BYTES', 20e6),
      perAddressWindowS: numberOf(env, 'PUB_PER_ADDRESS_WINDOW_S', 600),
      tokenRequestsPerS: numberOf(env, 'PUB_TOKEN_REQUESTS_PER_S', 5),
      tokenBurst: numberOf(env, 'PUB_TOKEN_BURST', 20),
    },
    api: {
      bytesPerDay: numberOf(env, 'API_BYTES_PER_DAY', 1e9),
      perAddressBytes: numberOf(env, 'API_PER_ADDRESS_BYTES', 2e6),
      perAddressWindowS: numberOf(env, 'API_PER_ADDRESS_WINDOW_S', 600),
      tokenRequestsPerS: numberOf(env, 'API_TOKEN_REQUESTS_PER_S', 2),
      tokenBurst: numberOf(env, 'API_TOKEN_BURST', 10),
    },
    prices: { vcpuMonth: numberOf(env, 'PRICE_VCPU_MONTH', 20), gbMonth: numberOf(env, 'PRICE_GB_MONTH', 10), egressGb: numberOf(env, 'PRICE_EGRESS_GB', 0.05), monthHours: numberOf(env, 'PRICE_MONTH_HOURS', 730) },
    service: env.USAGE_SERVICE ?? 'game',
  };
}
