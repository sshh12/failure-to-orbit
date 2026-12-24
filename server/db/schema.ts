/**
 * The schema of one lobby. One Postgres schema per lobby; every connection of a role sets `search_path` to it
 * (`./pool.ts`). It has one version: a change of a statement below, or of a document of the directory that a restart
 * reads, raises `TABLES_VERSION`, and a database of another version is refused until an operator wipes it (nothing here
 * drops anything).
 *
 * WHAT IS HERE BEYOND THE TABLE OF 15.2, AND WHY. The directory's state reaches a store through the storage
 * contract of src/core/contracts/universe.ts (`DirectoryWrite`, `StoredUniverse`), which was settled after 15.2
 * was written: the keyed state of the directory and of its host are DOCUMENTS that src/universe alone makes and
 * reads, and "numbers must come back to the bit, the sign of a zero included" (a `jsonb` keeps neither). So:
 *
 *   directory_doc   every document of `DIRECTORY_TABLES`, as text (`server/doc.ts`), under (tbl, key)
 *   vessel.doc      the `VesselRow` as text: the source a restart reads. The columns of 15.2 beside it are
 *                   copies for SQL (the dump's reader, /ops, a census query); nothing reads them back into a row
 *   vessel_dyn      `vessel.dyn` of 15.2 in a table of its own: the contract keeps a vessel's bytes whether or
 *                   not its row stands (a `removed` write does not delete them: the host that wrote them does)
 *   set_aside       rows a start could not read, with everything the store held of their ships
 *   vessel_removed  the ids that were removed, with the reason (15.2's tombstones: an id is never issued again)
 *   craft, clock, pad_slot   derived from the `vessel` rows and the `clock` / `padInterval` events of a batch
 *   outage          the outages a restart noted (U19)
 *   store_head      the last durable batch of the storage contract: its number and the up-time and wall time
 *                   it was handed over at (a restored directory goes on from them)
 *   set_aside       the rows no start could read, kept whole for an operator (server/shard/setAside.ts)
 *   session_input   per account, the client's own number of its last input whose journal row is durable, and
 *                   the session it is of (what a resume after a restart retires; beside the storage contract:
 *                   the universe numbers an account's inputs itself, the wire speaks the client's numbers)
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

/** The version of `TABLES` and of the directory's documents in them. */
const TABLES_VERSION = 11;
/** Of all a lobby holds: a start that cannot read the bytes of any flight or ship would set every one of them aside. */
export const SCHEMA_VERSION = `${TABLES_VERSION}.${ISLAND_CODEC_VERSION}.${CODEC_VERSION}`;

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
  `create table vessel (
     id text primary key, kind text not null, state smallint not null, holder text not null, epoch bigint not null,
     reserved_by text, reserved_epoch bigint, reserved_tick float8,
     merged_into text, split_into text[], lineage_tick float8,
     head_tick float8 not null, mass real, bounding_radius real, pad text,
     clock_id text, island_id text, expires_at timestamptz, row_version bigint not null,
     doc text not null)`,
  `create table vessel_dyn (vessel_id text primary key, codec_version int not null, defs_hash text not null, enc smallint not null, dyn bytea not null)`,
  `create table vessel_removed (vessel_id text primary key, reason text not null, wall_ms float8 not null)`,
  `create table craft (
     id text primary key, vessel_id text not null, owner_account text, slot_account text, vehicle_id text, vehicle_hash text,
     design jsonb, name text, joined_tick float8, policy jsonb, advance_limit_ticks float8, station bool not null default false,
     abandoned_by text)`,
  `create index craft_vessel on craft (vessel_id)`,
  `create index craft_owner on craft (owner_account)`,
  `create table worldline (ord bigserial primary key, vessel_id text not null, tick_start float8 not null, tick_end float8 not null, kind smallint not null, body_id text not null, data text not null)`,
  `create index worldline_vessel on worldline (vessel_id, ord)`,
  `create table clock (id text primary key, kind smallint not null, tick0 float8 not null, anchor_uptime_ms float8 not null, rate float8 not null, until_tick float8, members jsonb)`,
  `create table pad_slot (site_id text not null, pad_id text not null, vessel_id text not null, tick_from float8 not null, tick_to float8, account_id text, state smallint not null, primary key (site_id, pad_id, vessel_id))`,
  `create table island_ckpt (
     island_id text primary key, tick float8 not null, epoch bigint not null, journal_seq bigint not null,
     codec_version int not null, defs_hash text not null, enc smallint not null, state bytea not null, host text not null, at timestamptz not null)`,
  `create table island_jrnl (
     island_id text not null, seq bigint not null, seq_to bigint not null, tick_from float8 not null, tick_to float8 not null,
     rows int not null, data bytea not null, at timestamptz not null, build text, primary key (island_id, seq))`,
  `create table plan (craft_id text not null, account_id text not null, nodes jsonb, target jsonb, primary key (craft_id, account_id))`,
  `create table rules (version int primary key, doc jsonb not null, activated_at timestamptz not null default now())`,
  `create table report (id bigserial primary key, at timestamptz not null default now(), reporter text, subject text, kind text, context jsonb)`,
  `create table lease (name text primary key, holder text not null, token bigint not null, renewed_at timestamptz not null)`,
  `create table usage_hour (hour timestamptz not null, service text not null, gb_seconds float8 not null default 0, vcpu_seconds float8 not null default 0, egress_bytes jsonb not null default '{}'::jsonb, seconds float8 not null default 0, primary key (hour, service))`,
  `create table meta (key text primary key, value bigint not null)`,
  `insert into meta (key, value) values ('change_seq', 0)`,
  `create table directory_doc (tbl text not null, key text not null, body text not null, primary key (tbl, key))`,
  `create table outage (ord bigserial primary key, from_wall_ms float8 not null, to_wall_ms float8 not null)`,
  `create table store_head (id int primary key check (id = 1), seq bigint not null, up_ms float8 not null, wall_ms float8 not null)`,
  // The number of a pilot's last durable input, in the client's own numbering, with the session it is of: written in the
  // transaction of the batch that holds the input's journal row, one row per account.
  `create table session_input (account_id text primary key, session text not null, seq bigint not null)`,
  // Rows no start could read, kept whole for an operator (server/shard/setAside.ts); `data` is the container of server/pack.ts.
  `create table set_aside (tbl text not null, key text not null, at timestamptz not null, build text, error text not null, vessels text[] not null, enc smallint not null, data bytea not null, primary key (tbl, key))`,
  `create table schema_version (version text primary key, created_at timestamptz not null default now())`,
];

export interface SchemaState {
  schema: string;
  version: string;
  /** Whether this call made the lobby (its database held none). */
  created: boolean;
}

const IDENT = /^[a-z_][a-z0-9_]{0,48}$/;

/** A schema name is a setting; it is put into statements, so it is held to plain identifiers. */
export function checkedIdent(name: string, what: string): string {
  if (!IDENT.test(name)) throw new Error(`${what} "${name}" must be a plain lower-case identifier`);
  return name;
}

/**
 * The version of the lobby the database holds, null where it holds none; one this build does not read is refused. A new
 * process asks before it calls itself healthy, so that a release of another version leaves the running one in place.
 */
export async function lobbyVersion(c: pg.Client | pg.PoolClient, schemaName: string): Promise<string | null> {
  const schema = checkedIdent(schemaName, 'the lobby schema');
  const tables = (await c.query<{ name: string }>('select tablename as name from pg_tables where schemaname = $1', [schema])).rows.map((r) => r.name);
  if (tables.length === 0) return null;
  const found = tables.includes('schema_version') ? (await c.query<{ version: string }>(`select version from ${schema}.schema_version`)).rows[0]?.version : undefined;
  if (found !== SCHEMA_VERSION) {
    throw new Error(
      `the lobby ${schema} is of ${found === undefined ? 'a schema without a version' : `schema version ${found}`} and this build reads version ${SCHEMA_VERSION} only: ` +
        `wipe it (the operator's job \`wipe\` with WIPE=${schema}; on the local stack \`npm run stack -- --fresh\`), or start the build that wrote it`,
    );
  }
  return found;
}

/**
 * The lobby's schema, made in one transaction where the database holds none. One of another version is refused, with
 * nothing changed. Only the holder of the writer lease calls it: a standby writes nothing.
 */
export async function openSchema(c: pg.Client | pg.PoolClient, schemaName: string): Promise<SchemaState> {
  const schema = checkedIdent(schemaName, 'the lobby schema');
  await c.query('create extension if not exists citext');
  const found = await lobbyVersion(c, schema);
  if (found !== null) {
    await c.query(`set search_path to ${schema}, public`);
    return { schema, version: found, created: false };
  }
  await c.query('begin');
  try {
    await c.query(`create schema if not exists ${schema}`);
    await c.query(`set search_path to ${schema}, public`);
    for (const s of TABLES) await c.query(s);
    await c.query('insert into schema_version (version) values ($1)', [SCHEMA_VERSION]);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw new Error(`the lobby ${schema} could not be made: ${(e as Error).message}`);
  }
  return { schema, version: SCHEMA_VERSION, created: true };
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
