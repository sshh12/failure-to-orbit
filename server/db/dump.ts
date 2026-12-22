/**
 * THE DUMP OF A LOBBY, AS FAR AS THE SCHEMA KNOWS (docs/ARCHITECTURE.md 15.3; brief `server-persistence`: "the
 * hourly job of platform-delivery gets its real content from you"). The job itself is platform-delivery's role
 * (deploy/roles/dump.ts: the due rule, the upload, the copies it keeps); what a dump must SELECT, what marks that
 * anything changed, and how a dump is put back are the schema's, stated here once (request platform-delivery-3,
 * its option (b): deploy/ may import server/, never the reverse).
 *
 * WHAT IS SELECTED, AND WHAT IS LEFT OUT. Everything of the lobby's schema (15.2: one schema per lobby; the job's
 * connection has the database's default search path, so every name is qualified) EXCEPT THE ROWS OF
 *   island_jrnl, island_ckpt   the flights' journal and checkpoints: partitioned (by the hour; by five minutes),
 *                              so the rows are in the PARTITIONS and the exclusion names the children as well;
 *                              they are the bulk of a busy lobby (15.3) and worth nothing a day later;
 *   usage_hour                 the cost accumulators: rewritten every thirty seconds, never a reason to dump.
 * The tables themselves, the partitions' definitions and every other row are in: the accounts and their keys,
 * the directory's documents, the vessels with their `dyn`, the craft, the pad intervals, the worldlines, the
 * removed vessels, the events of thirty days, the lease's row and the store's head.
 *
 * THE MARKER. `meta.change_seq` moves in every transaction that wrote anything but the lease's row, the head of a
 * heartbeat batch and `usage_hour` (server/db/store.ts, server/roles/game.ts `write`). A dump whose marker is
 * the newest copy's is skipped: an idle universe uploads nothing (15.3; the role's `decide`).
 *
 * THE COPIES KEPT, AND THE UPLOAD BUDGET (the role's `retention` and `decide`; restated, not decided here): the
 * newest 24 copies, the newest of each of the last 14 UTC days and the newest of each of the last 8 ISO weeks
 * (at most 24 + 14 + 8 = 46 copies, fewer where they coincide); and the interval between two dumps is the
 * shortest of 1, 2, 3, 4, 6, 8, 12 and 24 hours at which a day of dumps of the newest copy's size stays inside
 * `DUMP_BUDGET_BYTES_PER_DAY` (1.5 GB: 62 MB a dump hourly, 1.5 GB a dump once a day), and never past the
 * budget of the day already used.
 *
 * THE RESTORE'S ORDER (`RESTORE_ORDER`; the restore tool is this list carried out): into an EMPTY database only;
 * the cluster's start check first (encoding, locale provider, durability); `pg_restore` of the copy in one
 * transaction; then the lobby is started as after a crash, and the start's own decode sweep is the test that
 * every stored vessel reads under this build. What a restored lobby holds of a flight that was in progress when
 * the copy was made is its vessel's row and no checkpoint: `restoredFromDump` (below) is what the read of such a
 * store must be given, and what the directory makes of it is held by tests/unit/server/dump.test.ts.
 *
 * WHAT NEEDS THE PINNED IMAGE (nothing here runs a binary): `pg_dump` and `pg_restore` of the server's major
 * version (the host stack's embedded Windows bundle has neither), so: the copy's size, how long it takes beside
 * a pilot in flight and the retention rule's drops (review 1, finding 2: the drop gives way within its lock
 * timeout), `--exclude-table-data-and-children` as PostgreSQL 16 and later read it, and the restore into an
 * empty database with the directory's own read after it.
 */
import type { StoredUniverse } from '@/core/contracts/universe';

/** The partitioned tables whose rows a dump leaves out (with their partitions), and the plain ones. */
export const DUMP_EXCLUDED = { dataAndChildren: ['island_jrnl', 'island_ckpt'], data: ['usage_hour'] } as const;

/** The copies the job keeps (the role's `retention`), restated for whoever reads the plan. */
export const DUMP_COPIES = { hourly: 24, daily: 14, weekly: 8 } as const;

export const RESTORE_ORDER = [
  'the database is EMPTY: no schema of the lobby\'s name exists (a restore never merges into a lobby that lives)',
  'the start check of the cluster: UTF8, the built-in locale provider, fsync and synchronous_commit on (server/db/schema.ts)',
  'pg_restore of the copy, whole or not at all (--single-transaction --exit-on-error), without owners and privileges',
  'the lease\'s row is the copy\'s: the process that starts takes the token after it, as after any restart',
  'the game role is started: it reads the store (no journal, no checkpoint: no island is open), runs the decode sweep and opens; a row it cannot read is set aside and named',
  'the directory\'s own read is the test: every passive record of the copy is there (tests/unit/server/dump.test.ts on the host; the same with a real copy in the pinned image)',
] as const;

export interface DumpPlan {
  schema: string;
  /** Whether the lobby's `meta` exists (a first start has none yet): one row, `t` null when it does not. */
  markerExistsSql: string;
  /** The marker as text: one row, `value`. */
  markerSql: string;
  /** `pg_dump`'s arguments for a copy of this lobby into `file` (custom format), then the connection. */
  pgDumpArgs(file: string, databaseUrl: string): string[];
  /** `pg_restore`'s arguments for putting `file` into the EMPTY database of the connection. */
  pgRestoreArgs(file: string, databaseUrl: string): string[];
  /** The tables whose rows are left out, qualified: the partitioned ones with their children, the plain ones. */
  excluded: { dataAndChildren: string[]; data: string[] };
  restoreOrder: readonly string[];
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** The plan of a lobby's dump. The schema's name is a plain lower-case identifier (it is the lobby's, 15.2), refused otherwise: it is written into SQL and into arguments. */
export function dumpPlan(schema: string): DumpPlan {
  if (!IDENTIFIER.test(schema)) throw new Error(`dump: "${schema}" is not a lobby schema's name (lower-case letters, digits and underscores)`);
  const q = (table: string): string => `${schema}.${table}`;
  const excluded = { dataAndChildren: DUMP_EXCLUDED.dataAndChildren.map(q), data: DUMP_EXCLUDED.data.map(q) };
  return {
    schema,
    markerExistsSql: `select to_regclass('${q('meta')}') as t`,
    markerSql: `select value::text as value from ${q('meta')} where key = 'change_seq'`,
    pgDumpArgs: (file, databaseUrl) => [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      `--schema=${schema}`,
      ...excluded.dataAndChildren.map((t) => `--exclude-table-data-and-children=${t}`),
      ...excluded.data.map((t) => `--exclude-table-data=${t}`),
      `--file=${file}`,
      databaseUrl,
    ],
    pgRestoreArgs: (file, databaseUrl) => ['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', `--dbname=${databaseUrl}`, file],
    excluded,
    restoreOrder: RESTORE_ORDER,
  };
}

/** What asks the database a question (a `pg` client, or a pooled one). */
interface Asks {
  query<R extends object = Record<string, unknown>>(text: string): Promise<{ rows: R[] }>;
}

/** The lobby's change marker as text, or null where the lobby has no `meta` yet (a database before its first start). */
export async function readMarker(c: Asks, schema: string): Promise<string | null> {
  const plan = dumpPlan(schema);
  const exists = (await c.query<{ t: string | null }>(plan.markerExistsSql)).rows[0];
  if (!exists || exists.t === null) return null;
  return (await c.query<{ value: string }>(plan.markerSql)).rows[0]?.value ?? '0';
}

/**
 * WHAT A STORE RESTORED FROM A DUMP HOLDS, of what it held when the copy was made: everything but the journal and
 * the checkpoints. The read of such a store finds no island (`islands` is empty); the vessels, their rows and
 * `dyn`, the documents, the worldlines and the removals are as they were. (The host's stand-in for a real copy:
 * the same selection, made on the read's own value.)
 */
export function restoredFromDump(stored: StoredUniverse): StoredUniverse {
  return { ...stored, islands: new Map() };
}
