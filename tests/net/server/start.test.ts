/**
 * How long the universe is away when its server starts again with thousands of parked ships in the database: from the
 * moment the new process may take the universe over to the moment it plays, with every ship there. On a lobby of its own.
 *
 *   npm run stack -- -- npm run test:net -- tests/net/server/start.test.ts
 */
import pg from 'pg';
import { expect, it } from 'vitest';
import type { Seed } from '../../../server/link/messages';
import { seed } from './script';
import { gameProcess, scratchLobby, stackState, until, type GameProcess } from './stack';

const SHIPS = 3000;
const BATCH = 250;
const BOUND_MS = 2000;

/** The process's log line of `event`. */
function logged(game: GameProcess, event: string): { t: string; [field: string]: unknown } {
  const line = game.log().split(/\r?\n/).find((l) => l.includes(`"event":"${event}"`));
  if (!line) throw new Error(`the game's log has no "${event}" line:\n${game.log().slice(-2000)}`);
  return JSON.parse(line) as { t: string };
}

/** Ships by value, as pilots leave them: parts, tanks, a conic. Each on a place of its own. */
const parked = (from: number): Seed[] =>
  Array.from({ length: BATCH }, (_, i) => {
    const altitude = 400_000 + 2000 * ((from + i) % 100);
    return {
      form: 'vehicles',
      orbit: { bodyId: 'earth', periapsisAltitude: altitude, apoapsisAltitude: altitude, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: ((from + i) * 360) / SHIPS },
      crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null }],
    };
  });

interface Universe {
  vessels: number;
  rows: { id: string; kind: string; status: string; crafts: unknown[] }[];
}

const universeOf = async (game: GameProcess): Promise<Universe> => ((await (await fetch(`${game.url}/ops.json`, { headers: { 'x-ops-token': game.token } })).json()) as { universe: Universe }).universe;
const shipsOf = (u: Universe): unknown[] => u.rows.map(({ id, kind, status, crafts }) => ({ id, kind, status, crafts }));

async function start(schema: string): Promise<GameProcess> {
  const game = await gameProcess(schema, { OPERATOR_SWITCH: 'on' });
  await until('the game process to play', async () => (await game.status('/readyz')) === 200 || game.exit() !== null, 120_000);
  logged(game, 'active');
  return game;
}

/** Every row of one lobby into another that is new, as a dump and its restore carry them (there is no pg_dump beside the embedded Postgres). */
async function copyLobby(from: string, to: string): Promise<void> {
  const c = new pg.Client({ connectionString: stackState().postgres.url });
  await c.connect();
  try {
    // (Rows that name one another arrive in any order.)
    await c.query('set session_replication_role = replica');
    const columns = (await c.query<{ t: string; col: string; serial: boolean }>(`select table_name as t, column_name as col, coalesce(column_default like 'nextval(%', false) as serial from information_schema.columns where table_schema = $1 order by table_name, ordinal_position`, [from])).rows;
    for (const t of new Set(columns.map((x) => x.t))) {
      await c.query(`truncate ${to}.${t} cascade`);
      await c.query(`insert into ${to}.${t} select * from ${from}.${t}`);
    }
    for (const { t, col } of columns.filter((x) => x.serial)) await c.query(`select setval(pg_get_serial_sequence('${to}.${t}', '${col}'), greatest((select max(${col}) from ${to}.${t}), 1))`);
  } finally {
    await c.end();
  }
}

it(`a server that starts again has ${SHIPS} parked ships back from the database within ${BOUND_MS / 1000} s, and so has one on a copy of it`, async () => {
  const lobby = await scratchLobby('start');
  const copy = await scratchLobby('copy');
  for (const l of [lobby, copy]) await l.lease.release();
  let game = await start(lobby.schema);
  try {
    for (let n = 0; n < SHIPS; n += BATCH) await seed(parked(n), game);
    const before = await universeOf(game);
    expect(before.vessels).toBeGreaterThanOrEqual(SHIPS);
    await game.drain();
    await copyLobby(lobby.schema, copy.schema);
    for (const [what, schema] of [['its own database', lobby.schema], ['the copy', copy.schema]] as const) {
      game = await start(schema);
      const awayMs = Date.parse(logged(game, 'active').t) - Date.parse(logged(game, 'prepared').t);
      console.log(`${SHIPS} ships from ${what}: ${awayMs} ms from ready to take over to playing, ${logged(game, 'lease-held').readMs} ms of it the read and ${logged(game, 'active').restoreMs} ms the restore`);
      const after = await universeOf(game);
      expect(after.vessels).toBe(before.vessels);
      expect(shipsOf(after)).toEqual(shipsOf(before));
      expect(game.log()).not.toContain('row-set-aside');
      expect(awayMs).toBeLessThan(BOUND_MS);
      await game.drain();
    }
  } finally {
    await game.end();
    await lobby.dispose();
    await copy.dispose();
  }
}, 300_000);
