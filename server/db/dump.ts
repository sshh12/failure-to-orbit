/**
 * What a dump of a lobby selects, what marks that anything changed, and the tools' arguments. The jobs are
 * deploy/roles/dump.ts and deploy/roles/lobby.ts.
 *
 * A dump is the lobby's whole schema, read in one snapshot. Nothing is left out: the journal and the checkpoints are the
 * last minute of the flights in progress and no more (./schema.ts), and without them a restored flight is a row with no
 * craft. So a restored lobby starts as after a crash at the moment of the copy.
 *
 * The marker, `meta.change_seq`, moves in every transaction that wrote anything but the lease's row, the head of a
 * heartbeat batch and `usage_hour` (./store.ts, server/roles/game.ts `write`): an idle universe uploads nothing.
 */

export interface DumpPlan {
  schema: string;
  /** Whether the lobby's `meta` exists (a first start has none yet): one row, `t` null when it does not. */
  markerExistsSql: string;
  /** The marker as text: one row, `value`. */
  markerSql: string;
  /** `pg_dump`'s arguments for a copy of this lobby into `file` (custom format), then the connection. */
  pgDumpArgs(file: string, databaseUrl: string): string[];
  /** `pg_restore`'s arguments for putting `file` into a database that holds no lobby of this name, whole or not at all. */
  pgRestoreArgs(file: string, databaseUrl: string): string[];
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** The plan of a lobby's dump. The schema's name is written into SQL and into arguments, so anything but a plain lower-case identifier is refused. */
export function dumpPlan(schema: string): DumpPlan {
  if (!IDENTIFIER.test(schema)) throw new Error(`dump: "${schema}" is not a lobby schema's name (lower-case letters, digits and underscores)`);
  return {
    schema,
    markerExistsSql: `select to_regclass('${schema}.meta') as t`,
    markerSql: `select value::text as value from ${schema}.meta where key = 'change_seq'`,
    pgDumpArgs: (file, databaseUrl) => ['--format=custom', '--no-owner', '--no-privileges', `--schema=${schema}`, `--file=${file}`, databaseUrl],
    pgRestoreArgs: (file, databaseUrl) => ['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', `--dbname=${databaseUrl}`, file],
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
