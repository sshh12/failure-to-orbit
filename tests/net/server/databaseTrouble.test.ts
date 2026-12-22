/** A game process whose database misbehaves without going away: it waits, says why, and never plays without being the one directory. */
import { expect, it } from 'vitest';
import { gameProcess, scratchLobby, until } from './stack';

type Lobby = Awaited<ReturnType<typeof scratchLobby>>;

/** An empty universe with a game process on it that plays. */
async function playing(tag: string): Promise<{ lobby: Lobby; game: Awaited<ReturnType<typeof gameProcess>>; ready: (yes: boolean, within: number) => Promise<number>; end: () => Promise<void> }> {
  const lobby = await scratchLobby(tag);
  await lobby.lease.release();
  // (An idle universe says it is alive once a second: there is always a batch to write.)
  const game = await gameProcess(lobby.schema, { IDLE_HEARTBEAT_S: '1' });
  const ready = (yes: boolean, within: number): Promise<number> => until(`the game to be ${yes ? '' : 'not '}ready`, async () => ((await game.status('/readyz')) === 200) === yes || game.exit() !== null, within);
  await ready(true, 120_000);
  return { lobby, game, ready, end: async () => (await game.end(), await lobby.dispose()) };
}

/** Every commit of the lobby runs `body` first. */
const onCommit = (lobby: Lobby, body: string): Promise<unknown> =>
  lobby.db.use('spare', async (c) => {
    await c.query(`create or replace function ${lobby.schema}.trouble() returns trigger language plpgsql as $$ begin ${body} return new; end $$`);
    await c.query('create or replace trigger trouble before insert or update on store_head for each row execute function trouble()');
  });

it('a full disk: every flight is held and the operator reads why; with room again the game goes on where it was, in the same process', async () => {
  const { lobby, game, ready, end } = await playing('full');
  try {
    await onCommit(lobby, `raise exception 'could not extend file: No space left on device' using errcode = 'disk_full';`);
    await ready(false, 10_000);
    await until('several attempts', async () => /attempt ([6-9]|\d\d)/.test(await game.ops()), 20_000);
    expect(await game.ops()).toMatch(/HELD FOR THE DATABASE.*\n {2}the database says: could not extend file: No space left on device/);
    expect(await game.status('/healthz')).toBe(200);
    await onCommit(lobby, '');
    await ready(true, 10_000);
    expect(game.exit()).toBeNull();
    expect(await game.ops()).not.toContain('HELD');
  } finally {
    await end();
  }
});

it('the lease session dies twice, the second time while the game recovers from the first: it plays again only with the lock in its hand', async () => {
  const { lobby, game, ready, end } = await playing('twice');
  /** The backend that has the lobby's advisory lock. */
  const holder = (): Promise<number | null> =>
    lobby.db.use('spare', async (c) => (await c.query<{ pid: number }>(`select pid from pg_locks where locktype = 'advisory' and granted and objid::bigint = (hashtext($1)::bigint & 4294967295)`, [`${lobby.schema}/directory`])).rows[0]?.pid ?? null);
  const token = (): Promise<number> => lobby.db.use('spare', async (c) => Number((await c.query<{ token: string }>('select token from lease')).rows[0]!.token));
  const kill = (pid: number): Promise<unknown> => lobby.db.use('spare', (c) => c.query('select pg_terminate_backend($1)', [pid]));
  try {
    // (Slow commits: the recovery stands at the batches it kept long enough to lose the session again.)
    await onCommit(lobby, 'perform pg_sleep(1);');
    const before = await token();
    const first = await holder();
    await kill(first!);
    await until('the lease to be taken again', async () => (await token()) > before, 10_000, 10);
    const second = await holder();
    expect(second).not.toBe(first);
    await kill(second!);
    await until('the second session to be gone', async () => (await holder()) !== second, 5_000, 10);
    await onCommit(lobby, '');
    await ready(true, 20_000);
    expect(game.exit()).toBeNull();
    expect(await holder()).not.toBeNull();
  } finally {
    await end();
  }
});
