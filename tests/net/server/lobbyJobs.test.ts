/** The operator's jobs on a lobby (deploy/roles/lobby.ts): neither touches one a game process holds, a wipe leaves nothing, a restore never merges into a lobby. */
import pg from 'pg';
import { expect, it } from 'vitest';
import { restoreLobby, wipeLobby } from '../../../deploy/roles/lobby';
import { scratchLobby } from './stack';

it('a wipe waits for no one: refused while the lobby is held or its name is not given, then the whole schema goes', async () => {
  const lobby = await scratchLobby('wipe');
  const schema = lobby.db.schema;
  const said: string[] = [];
  const say = (event: string): void => void said.push(event);
  const log = { info: say, warn: say, error: say } as unknown as Parameters<typeof wipeLobby>[1];
  const env = { DATABASE_URL: lobby.url, LOBBY_SCHEMA: schema, WIPE: schema };
  const bucket = { bucket: 'none', endpoint: 'http://127.0.0.1:1', region: 'x', accessKeyId: 'k', secretAccessKey: 's', pathStyle: true };
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  const there = async (): Promise<number> => (await c.query('select 1 from pg_namespace where nspname = $1', [schema])).rowCount!;
  try {
    expect(await wipeLobby(env, log)).toBe(3);
    expect(await restoreLobby(env, log, bucket)).toBe(3);
    await lobby.db.close();
    expect(await wipeLobby({ ...env, WIPE: 'lobby' }, log)).toBe(2);
    expect(await restoreLobby(env, log, bucket)).toBe(2);
    expect(await there()).toBe(1);
    expect(await wipeLobby(env, log)).toBe(0);
    expect(await there()).toBe(0);
    expect(said).toEqual(['lobby-in-use', 'lobby-in-use', 'wipe-refused', 'restore-refused', 'lobby-wiped']);
  } finally {
    await c.query(`drop schema if exists ${schema} cascade`);
    await c.end();
  }
});
