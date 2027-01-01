/**
 * The schema of one lobby. One Postgres schema per lobby; every connection of a role sets `search_path` to it
 * (`./pool.ts`). THREE VERSIONS, each for what it bounds:
 *
 *   TABLES_VERSION   the tables below and the directory's own records in them, kept in `meta.tables`. A lobby of an older one is
 *                    brought here by `MIGRATIONS`, step by step in one transaction; where a step is missing it is refused until
 *                    an operator wipes it (nothing here drops a lobby)
 *   FLIGHT_VERSION   the bytes of flights under way, kept with each (`island_ckpt.flight`) and in `meta.flight`. A flight of
 *                    another version cannot go on: its ships go back to where they last rested (server/shard/setAside.ts)
 *   a document's     `format`, in each document (src/universe/documents.ts): read and brought up to date one by one
 *
 * The directory's state reaches a store through the storage contract of src/core/contracts/universe.ts (`DirectoryWrite`,
 * `StoredUniverse`): the keyed state of the directory and of its host are DOCUMENTS that src/universe alone makes and
 * reads, and "numbers must come back to the bit, the sign of a zero included" (a `jsonb` keeps neither). So:
 *
 *   directory_doc   every document of `DIRECTORY_TABLES`, as text (`server/doc.ts`), under (tbl, key)
 *   vessel          `doc`: the `VesselRow` as text, the source a restart reads; `parked`: the vessel itself as a document
 *                   (`VesselDoc`): where it last could be put away, never empty while the vessel exists; `state` a copy for SQL
 *   vessel_removed  the ids that were removed, with the reason (an id is never issued again)
 *   clock, pad_slot derived from the `clock` / `padInterval` events of a batch
 *   outage          the outages a restart noted (U19)
 *   store_head      the last durable batch of the storage contract: its number and the up-time and wall time
 *                   it was handed over at (a restored directory goes on from them)
 *   set_aside       the rows no start could read, kept whole for an operator (server/shard/setAside.ts)
 *   session_input   per account, the client's own number of its last input whose journal row is durable, and
 *                   the session it is of (what a resume after a restart retires; beside the storage contract:
 *                   the universe numbers an account's inputs itself, the wire speaks the client's numbers)
 *   device_ticket   by the hash of a ticket, the account an installed app may join once
 *   field_report    what a device said of itself (a fault, a measured picture), newest kept, without a name
 *   perf_report     what a player's performance test found, newest kept, without a name; `run`: the operator's round it was sent for
 *
 * `island_jrnl` holds CHUNKS: the journal rows of one island in one transaction, packed and deflated (15.3: "a
 * journal chunk"), `seq` the first row's number and `seq_to` the last's, `build` the build that wrote them (a tail of
 * another build is replayed, and its island set aside when it replays to other vessels). `island_ckpt` holds one row per
 * island that is open. The writer deletes what a checkpoint covers with the checkpoint, and both of an island that closes
 * (`./store.ts`): neither table ever holds more than the flights in progress and their last minute of play.
 */
import type pg from 'pg';
import { ISLAND_CODEC_VERSION } from '@/sim/island/codec';
import { CODEC_VERSION } from '@/sim/vessel/codec';

export const TABLES_VERSION = 17;
/** `MIGRATIONS[n]`: from tables n to n + 1. */
export const MIGRATIONS: Record<number, readonly string[]> = {};
/** What wrote the bytes of an island: its codec and that of the vessels in it. */
export const FLIGHT_VERSION = `${ISLAND_CODEC_VERSION}.${CODEC_VERSION}`;

/** `vessel.state` (15.2: passive | reserved | cruising | island | tombstone), from the row's status. */
export const VESSEL_STATE: Record<string, number> = { passive: 0, attended: 1, cruising: 2, unattended: 3, reduced: 4, tombstone: 5 };

const TABLES: readonly string[] = [
  `create table account (
     id uuid primary key, callsign citext not null unique, created_at timestamptz not null default now(),
     last_session_at timestamptz, session_count int not null default 0, settings jsonb not null default '{}'::jsonb,
     flags int not null default 0, renamed_at timestamptz)`,
  `create table credential (
     id bigserial primary key, account_id uuid not null references account(id) on delete cascade, kind text not null,
     public_key bytea not null, label text, added_at timestamptz not null default now(), revoked_at timestamptz)`,
  `create index credential_account on credential (account_id)`,
  `create table recovery (account_id uuid primary key references account(id) on delete cascade, code_hash text not null, rotated_at timestamptz not null default now())`,
  // An account is found by its code (`POST /api/recover` names no account).
  `create unique index recovery_code on recovery (code_hash)`,
  `create table vessel (id text primary key, state smallint not null, doc text not null, parked text)`,
  `create table vessel_removed (vessel_id text primary key, reason text not null, wall_ms float8 not null)`,
  `create table clock (id text primary key, kind smallint not null, tick0 float8 not null, anchor_uptime_ms float8 not null, rate float8 not null, until_tick float8, members jsonb)`,
  `create table pad_slot (site_id text not null, pad_id text not null, vessel_id text not null, tick_from float8 not null, tick_to float8, account_id text, state smallint not null, primary key (site_id, pad_id, vessel_id))`,
  `create table island_ckpt (
     island_id text primary key, tick float8 not null, epoch bigint not null, journal_seq bigint not null,
     flight text not null, enc smallint not null, state bytea not null, host text not null, at timestamptz not null)`,
  `create table island_jrnl (
     island_id text not null, seq bigint not null, seq_to bigint not null, tick_from float8 not null, tick_to float8 not null,
     rows int not null, data bytea not null, at timestamptz not null, build text, flight text not null, primary key (island_id, seq))`,
  `create table rules (version int primary key, doc jsonb not null, activated_at timestamptz not null default now())`,
  `create table report (id bigserial primary key, at timestamptz not null default now(), reporter text, subject text, kind text, context jsonb)`,
  `create table lease (name text primary key, holder text not null, token bigint not null, renewed_at timestamptz not null)`,
  `create table usage_hour (hour timestamptz not null, service text not null, gb_seconds float8 not null default 0, vcpu_seconds float8 not null default 0, egress_bytes jsonb not null default '{}'::jsonb, seconds float8 not null default 0, primary key (hour, service))`,
  `create table meta (key text primary key, value text not null)`,
  `insert into meta (key, value) values ('change_seq', '0')`,
  `create table directory_doc (tbl text not null, key text not null, body text not null, primary key (tbl, key))`,
  `create table outage (ord bigserial primary key, from_wall_ms float8 not null, to_wall_ms float8 not null)`,
  `create table store_head (id int primary key check (id = 1), seq bigint not null, up_ms float8 not null, wall_ms float8 not null)`,
  // The number of a pilot's last durable input, in the client's own numbering, with the session it is of: written in the
  // transaction of the batch that holds the input's journal row, one row per account.
  `create table session_input (account_id text primary key, session text not null, seq bigint not null)`,
  // Rows no start could read, kept whole for an operator (server/shard/setAside.ts); `data` is the container of server/pack.ts.
  `create table set_aside (tbl text not null, key text not null, at timestamptz not null, build text, error text not null, vessels text[] not null, enc smallint not null, data bytea not null, primary key (tbl, key))`,
  `create table device_ticket (hash bytea primary key, account_id uuid not null references account(id) on delete cascade, expires timestamptz not null)`,
  `create index device_ticket_account on device_ticket (account_id)`,
  `create table field_report (id bigserial primary key, at timestamptz not null default now(), kind text not null, code text, body jsonb not null)`,
  `create table perf_report (id bigserial primary key, at timestamptz not null default now(), code text not null unique, batch text, run text, commit text, body text not null)`,
  `create index perf_report_run on perf_report (run) where run is not null`,
];

/** What wrote a lobby. */
export interface LobbyVersion {
  tables: number;
  flight: string;
}

export interface SchemaState extends LobbyVersion {
  schema: string;
  /** Whether this call made the lobby (its database held none). */
  created: boolean;
  /** The flight version the lobby was left with: flights under way go on when it is this build's. */
  leftBy: string;
}

const IDENT = /^[a-z_][a-z0-9_]{0,48}$/;

/** A schema name is a setting; it is put into statements, so it is held to plain identifiers. */
export function checkedIdent(name: string, what: string): string {
  if (!IDENT.test(name)) throw new Error(`${what} "${name}" must be a plain lower-case identifier`);
  return name;
}

/** The steps that bring a lobby of `tables` to this build; null where one is missing. */
function wayFrom(tables: number, migrations: typeof MIGRATIONS): readonly string[] | null {
  if (!Number.isInteger(tables) || tables > TABLES_VERSION) return null;
  const out: string[] = [];
  for (let n = tables; n < TABLES_VERSION; n++) {
    const step = migrations[n];
    if (step === undefined) return null;
    out.push(...step);
  }
  return out;
}

/**
 * The versions of the lobby the database holds, null where it holds none; one whose tables this build can neither read nor
 * bring up to date is refused. A new process asks before it calls itself healthy, so that a release that cannot take the
 * lobby leaves the running one in place.
 */
export async function lobbyVersion(c: pg.Client | pg.PoolClient, schemaName: string, migrations: typeof MIGRATIONS = MIGRATIONS): Promise<LobbyVersion | null> {
  const schema = checkedIdent(schemaName, 'the lobby schema');
  const names = (await c.query<{ name: string }>('select tablename as name from pg_tables where schemaname = $1', [schema])).rows.map((r) => r.name);
  if (names.length === 0) return null;
  const meta = new Map(names.includes('meta') ? (await c.query<{ key: string; value: string }>(`select key, value from ${schema}.meta`)).rows.map((r) => [r.key, r.value]) : []);
  const found = meta.get('tables');
  if (found === undefined || wayFrom(Number(found), migrations) === null) {
    throw new Error(
      `the lobby ${schema} has ${found === undefined ? 'tables without a version' : `tables of version ${found}`} and this build reads version ${TABLES_VERSION}: ` +
        `wipe it (the operator's job \`wipe\` with WIPE=${schema}; on the local stack \`npm run stack -- --fresh\`), or start the build that wrote it`,
    );
  }
  return { tables: Number(found), flight: meta.get('flight') ?? '' };
}

/**
 * The lobby's schema, made in one transaction where the database holds none and brought up to date in one where its tables are
 * older. One this build knows no way to is refused, with nothing changed. Only the holder of the writer lease calls it: a
 * standby writes nothing but what it flies (./handover.ts).
 */
export async function openSchema(c: pg.Client | pg.PoolClient, schemaName: string, migrations: typeof MIGRATIONS = MIGRATIONS): Promise<SchemaState> {
  const schema = checkedIdent(schemaName, 'the lobby schema');
  await c.query('create extension if not exists citext');
  const found = await lobbyVersion(c, schema, migrations);
  if (found === null || found.tables !== TABLES_VERSION || found.flight !== FLIGHT_VERSION) {
    await c.query('begin');
    try {
      if (found === null) await c.query(`create schema if not exists ${schema}`);
      await c.query(`set local search_path to ${schema}, public`);
      for (const s of found === null ? TABLES : wayFrom(found.tables, migrations)!) await c.query(s);
      await c.query(`insert into meta (key, value) values ('tables', $1), ('flight', $2) on conflict (key) do update set value = excluded.value`, [String(TABLES_VERSION), FLIGHT_VERSION]);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      throw new Error(`the lobby ${schema} could not be ${found === null ? 'made' : `brought from tables ${found.tables} to ${TABLES_VERSION}`}: ${(e as Error).message}`);
    }
  }
  await c.query(`set search_path to ${schema}, public`);
  return { schema, tables: TABLES_VERSION, flight: FLIGHT_VERSION, created: found === null, leftBy: found?.flight ?? FLIGHT_VERSION };
}

/**
 * THE START CHECK (15.2): the directory refuses a database whose `server_encoding` is not UTF8 or whose locale
 * provider is not the built-in one, at every stage and on the local stack. (A WIN1252 cluster cannot hold a ship
 * name outside that code page, and `citext` uniqueness would follow another collation than production's.)
 */
export async function startCheck(c: pg.Client | pg.PoolClient): Promise<{ serverVersionNum: number; serverEncoding: string; localeProvider: string; locale: string | null; fsync: string; synchronousCommit: string }> {
  const r = await c.query<{ v: string; enc: string; prov: string; loc: string | null; fsync: string; sc: string }>(
    `select current_setting('server_version_num') as v, current_setting('server_encoding') as enc,
            d.datlocprovider as prov, coalesce(d.datlocale, d.datcollate) as loc,
            current_setting('fsync') as fsync, current_setting('synchronous_commit') as sc
       from pg_database d where d.datname = current_database()`,
  );
  const row = r.rows[0]!;
  const provider = row.prov === 'b' ? 'builtin' : row.prov === 'i' ? 'icu' : row.prov === 'c' ? 'libc' : row.prov;
  const facts = { serverVersionNum: Number(row.v), serverEncoding: row.enc, localeProvider: provider, locale: row.loc, fsync: row.fsync, synchronousCommit: row.sc };
  // WHAT "DURABLE" RESTS ON (review 1, finding 14): a commit this server tells its pilots of must have reached the
  // disk. A cluster that does not sync, or that answers a commit before its record is flushed, is refused.
  if (facts.fsync === 'off' || facts.synchronousCommit === 'off') {
    throw new Error(`start check: this database runs with fsync=${facts.fsync} and synchronous_commit=${facts.synchronousCommit}; an acknowledged batch must be on the disk: both must be on`);
  }
  if (facts.serverEncoding !== 'UTF8' || facts.localeProvider !== 'builtin') {
    throw new Error(`start check: this database is ${facts.serverEncoding} with the ${facts.localeProvider} locale provider; the directory needs UTF8 and the built-in provider (initdb --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8)`);
  }
  return facts;
}
