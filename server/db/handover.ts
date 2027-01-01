/**
 * WHAT THE NEXT SERVER FLIES. A process that waits for the lease writes the flight version of its build, again and again while it
 * waits; the one that holds the lease learns from it, before it is told to stop, whether its flights go on in the next or end with it.
 */
import type { Db } from './pool';
import { FLIGHT_VERSION } from './schema';

const KEY = 'wanted_flight';
/** How often whoever waits says it, ms, and how old the word may be, s: one that came to nothing makes nobody wait. */
export const WANTED_EVERY_MS = 4000;
const WANTED_FOR_S = 15;

/** (The only thing a process writes without the lease. A lobby that is only just being made has no place for it yet.) */
export async function sayWanted(db: Db, flight = FLIGHT_VERSION): Promise<void> {
  await db.use('lease', async (c) => {
    const { rows } = await c.query<{ there: boolean }>(`select to_regclass('meta') is not null as there`);
    if (rows[0]!.there) await c.query(`insert into meta (key, value) values ($1, $2 || ' ' || extract(epoch from now())) on conflict (key) do update set value = excluded.value`, [KEY, flight]);
  });
}

/** The flight version of the process that waits for the lease now; null: none does. */
export async function readWanted(db: Db): Promise<string | null> {
  const { rows } = await db.use('lease', (c) => c.query<{ value: string; now: number }>('select value, extract(epoch from now())::float8 as now from meta where key = $1', [KEY]));
  const [flight, at] = rows[0]?.value.split(' ') ?? [];
  return flight !== undefined && rows[0]!.now - Number(at) < WANTED_FOR_S ? flight : null;
}
