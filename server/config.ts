/**
 * The settings of the server roles, read once from the environment (every limit of a
 * stage is a variable). A setting that has no safe default is asked for by name: a role that would have to
 * guess refuses to start.
 */
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CHECKPOINT_CADENCE, type CheckpointCadence } from '@/core/contracts/universe';
import { trustedProxiesFor, type TrustedProxy } from './address';
import type { ApiSettings } from './api/api';
import type { AdmissionSettings } from './gate/admission';
import type { PublisherSettings } from './pub/publisher';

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
  /** How far the tile store may grow while several landings pin more than `tileStoreBytes`; it shrinks back after them. */
  tileStoreMaxBytes: number;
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
   * How long the oldest batch handed to the writer may stay unwritten before every clock is frozen, ms. Until then a
   * slow commit delays only what waits for it (decisions, acknowledgements) and the flights go on; it is also the most
   * flight a crash can take back. Below the time a client gives a lever sample before it takes it for lost
   * (`INPUT_LOST_MS`, src/client/net/netSession.ts).
   */
  durableBoundMs: number;
  /** The lease's renewal interval, ms (6.2: one UPDATE every 5 s). */
  leaseRenewMs: number;
  /** How often a role in standby asks for the lease, ms. */
  standbyPollMs: number;
  /** How often what the gateway holds for a shard is sent, ms (a quarter of a control tick by default). */
  linkFlushMs: number;
  cadence: CheckpointCadence;
  /** Seconds between the heartbeat batches of a universe in which nothing flies (6.2: with the metrics sample, every 30 s). */
  idleHeartbeatS: number;
  /**
   * THE IDLE STATE (`roles/idle.ts`). `idleLevel`: LIGHT ends the shard's isolate when the server sleeps (the process holds
   * the lease and its sockets, and starts an isolate from the store for the first socket or the first timer it is wanted
   * for); WARM keeps the isolate and the launch bodies' ground. `idleReleaseS`: how long nothing must fly, nobody be
   * connected and no flight be on a clock before that (ten minutes); `idleAfterTimerS`: the same where a timer woke the
   * server and nobody came. `readyAheadS`: how long before the timer everything is back. `sleepAheadS`: with a timer due
   * sooner it is not worth lying down.
   */
  idleLevel: 'warm' | 'light';
  idleReleaseS: number;
  idleAfterTimerS: number;
  readyAheadS: number;
  sleepAheadS: number;
  /** With nobody connected, a ship that stands and will not rest for this long is put to rest where it is; after the second, one that still moves at all: in the air it waits there for somebody (src/universe/host/forcedRest.ts). */
  forcedRestS: number;
  forcedRestAllS: number;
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
  /**
   * Accounts one address may create: `accountsBurst` at once (a household, a class, a party behind one address),
   * refilled at `accountsPerAddressHour`; the recovery codes it may try in an hour.
   */
  accountsPerAddressHour: number;
  accountsBurst: number;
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
   * believed. Default: none, every limit is counted on the socket's own address.
   */
  trustedProxies: TrustedProxy[];
  /** Days between two renames of an account. */
  renameDays: number;
  /**
   * THE ADMISSION CAP (16.2: 20 at stage 0): sessions beyond it are refused `full`. Null: LIFTED, which only the
   * operator switch allows (a rehearsal's compute ramps): a role told `ADMISSION_CAP=off` with the switch off
   * refuses to start.
   */
  admissionCap: number | null;
  /** THE ADMISSION QUEUE (server/gate/admission.ts): how often a refused client asks again, what a place is estimated to take before two have been seen to free, the longest queue kept, and the pilots who may be in at once from one address. */
  admissionQueue: AdmissionSettings;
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
   * THE COMPACT CONTACT OUTCOME (`COMPACT_OUTCOMES`; contact-docking's 9788028f):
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
   * THE PUBLISHER AND THE API (server/pub/publisher.ts, server/api/api.ts): the pace of the readers, what one address
   * and one account may ask a second, and the bytes a UTC day: of strangers with a share of it per address, of
   * signed-in pilots with a share of it per account (server/pub/budget.ts `RouteBytes`).
   */
  pub: PublisherSettings;
  api: ApiSettings;
  /** THE LIST PRICES of the cost lines: dollars per vCPU-month, per GB-month of memory and per GB of egress; the hours of a month (29.2: 730). */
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

function idleLevelOf(env: Env): 'warm' | 'light' {
  const v = env.IDLE_LEVEL ?? 'light';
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
  if (on && production) throw new Error(`OPERATOR_SWITCH=on in an environment that names itself "${named}": the operator switch (bulk provisioning, the fault commands, a lifted admission cap) is for rehearsal environments and the local stack only`);
  // THE OPERATOR IS NEVER BLIND WHERE IT MATTERS (review 2, finding 5 (a)): without a token /ops, /ops.json and /metrics
  // answer 404, and the thresholds a human reads there are read by nobody. A process that names itself production refuses
  // to start without one, as it does without `TRUSTED_PROXIES`.
  if (token === null && production) throw new Error(`OPS_TOKEN is needed in an environment that names itself "${named}": without it the operator's door (/ops, /ops.json, /metrics) answers 404 and nobody can see the server. Set a token of at least ${OPS_TOKEN_MIN} characters (deploy/railway/provision.mjs makes one)`);
  return { opsToken: token, operatorSwitch: on };
}

/** `ADMISSION_CAP`: a whole number of sessions (20 by default), or `off` for none, which needs the operator switch. */
function admissionCapOf(env: Env): number | null {
  const v = env.ADMISSION_CAP;
  if (v === 'off') {
    if (env.OPERATOR_SWITCH !== 'on') throw new Error('ADMISSION_CAP=off lifts the admission cap: only a rehearsal environment with OPERATOR_SWITCH=on may');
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
  const accountsPerAddressHour = numberOf(env, 'ACCOUNTS_PER_ADDRESS_HOUR', 30);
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
    tileStoreMaxBytes: numberOf(env, 'TILE_STORE_MAX_MB', 768) * 1024 * 1024,
    gatePort: env.GATE_PORT === undefined || env.GATE_PORT === '' ? null : numberOf(env, 'GATE_PORT', 0),
    host: env.HOST ?? '0.0.0.0',
    batchMs: numberOf(env, 'BATCH_MS', 250),
    batchMarginMs: numberOf(env, 'BATCH_MARGIN_MS', 50),
    durableBoundMs: numberOf(env, 'DURABLE_BOUND_MS', 3000),
    leaseRenewMs: numberOf(env, 'LEASE_RENEW_MS', 5000),
    standbyPollMs: numberOf(env, 'STANDBY_POLL_MS', 1000),
    linkFlushMs: numberOf(env, 'LINK_FLUSH_MS', 8),
    cadence: { ...DEFAULT_CHECKPOINT_CADENCE },
    idleHeartbeatS: numberOf(env, 'IDLE_HEARTBEAT_S', 30),
    idleLevel: idleLevelOf(env),
    idleReleaseS: numberOf(env, 'IDLE_RELEASE_S', 600),
    idleAfterTimerS: numberOf(env, 'IDLE_AFTER_TIMER_S', 60),
    readyAheadS: numberOf(env, 'IDLE_READY_AHEAD_S', 60),
    sleepAheadS: numberOf(env, 'IDLE_SLEEP_AHEAD_S', 120),
    forcedRestS: numberOf(env, 'FORCED_REST_S', 900),
    forcedRestAllS: numberOf(env, 'FORCED_REST_ALL_S', 7200),
    trailingBatchTicks: numberOf(env, 'TRAILING_BATCH_TICKS', 30),
    ...operatorDoorOf(env),
    socketsBeforeWelcome: numberOf(env, 'SOCKETS_BEFORE_WELCOME', 256),
    socketsBeforeWelcomePerAddress: numberOf(env, 'SOCKETS_BEFORE_WELCOME_PER_ADDRESS', 16),
    accountsPerAddressHour,
    accountsBurst: numberOf(env, 'ACCOUNTS_PER_ADDRESS_BURST', Math.ceil((accountsPerAddressHour * 2) / 3)),
    recoverPerAddressHour: numberOf(env, 'RECOVER_PER_ADDRESS_HOUR', 10),
    slowHashesAtOnce: numberOf(env, 'SLOW_HASHES_AT_ONCE', 2),
    slowHashesWaiting: numberOf(env, 'SLOW_HASHES_WAITING', 8),
    authPerAddressMinute: numberOf(env, 'AUTH_PER_ADDRESS_MINUTE', 60),
    authQueueMax: numberOf(env, 'AUTH_QUEUE_MAX', 32),
    statementTimeoutMs: { spare: numberOf(env, 'SPARE_STATEMENT_TIMEOUT_MS', 5000), reader: numberOf(env, 'READER_STATEMENT_TIMEOUT_MS', 120_000) },
    trustedProxies: trustedProxiesFor(env.TRUSTED_PROXIES, env.ENVIRONMENT ?? env.RAILWAY_ENVIRONMENT_NAME ?? ''),
    renameDays: numberOf(env, 'RENAME_DAYS', 30),
    admissionCap: admissionCapOf(env),
    admissionQueue: { retryMs: numberOf(env, 'ADMISSION_RETRY_MS', 5000), fallbackPlaceS: numberOf(env, 'ADMISSION_PLACE_S', 300), maxWaiting: numberOf(env, 'ADMISSION_QUEUE_MAX', 500), perAddress: numberOf(env, 'SESSIONS_PER_ADDRESS', 8), sockets: { bytesPerDay: numberOf(env, 'SOCKET_BYTES_PER_DAY', 3e9), perAccountBytesPerDay: numberOf(env, 'SOCKET_PER_ACCOUNT_BYTES_PER_DAY', 0.5e9), slowBytesPerS: numberOf(env, 'SOCKET_SLOW_BYTES_PER_S', 8000) } },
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
      perAddressBytesPerDay: numberOf(env, 'PUB_PER_ADDRESS_BYTES_PER_DAY', 50e6),
      sessionBytesPerDay: numberOf(env, 'PUB_SESSION_BYTES_PER_DAY', 1e9),
      perAccountBytesPerDay: numberOf(env, 'PUB_PER_ACCOUNT_BYTES_PER_DAY', 100e6),
      tokenRequestsPerS: numberOf(env, 'PUB_TOKEN_REQUESTS_PER_S', 5),
      tokenBurst: numberOf(env, 'PUB_TOKEN_BURST', 20),
      addressRequestsPerS: numberOf(env, 'PUB_ADDRESS_REQUESTS_PER_S', 10),
      addressBurst: numberOf(env, 'PUB_ADDRESS_BURST', 40),
    },
    api: {
      bytesPerDay: numberOf(env, 'API_BYTES_PER_DAY', 0.5e9),
      perAddressBytesPerDay: numberOf(env, 'API_PER_ADDRESS_BYTES_PER_DAY', 5e6),
      sessionBytesPerDay: numberOf(env, 'API_SESSION_BYTES_PER_DAY', 0.5e9),
      perAccountBytesPerDay: numberOf(env, 'API_PER_ACCOUNT_BYTES_PER_DAY', 50e6),
      tokenRequestsPerS: numberOf(env, 'API_TOKEN_REQUESTS_PER_S', 2),
      tokenBurst: numberOf(env, 'API_TOKEN_BURST', 10),
    },
    prices: { vcpuMonth: numberOf(env, 'PRICE_VCPU_MONTH', 20), gbMonth: numberOf(env, 'PRICE_GB_MONTH', 10), egressGb: numberOf(env, 'PRICE_EGRESS_GB', 0.05), monthHours: numberOf(env, 'PRICE_MONTH_HOURS', 730) },
    service: env.USAGE_SERVICE ?? 'game',
  };
}
