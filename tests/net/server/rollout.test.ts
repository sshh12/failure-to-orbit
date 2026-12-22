/** A new game process beside the one that plays: healthy only when it could take the universe over (the platform stops the old one then). */
import { expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../../server/db/schema';
import { gameProcess, scratchLobby, until } from './stack';

it('a release that reads another schema version never becomes healthy, so the running game stays; one of the same version waits for it', async () => {
  // (The lobby's lock is held here, as by the process that plays.)
  const lobby = await scratchLobby('rollout');
  const rollOut = async (): Promise<{ healthy: boolean; exit: number | null; log: string }> => {
    const game = await gameProcess(lobby.schema);
    let healthy = false;
    await until('the new process to be healthy or gone', async () => (healthy = (await game.status('/healthz')) === 200) || game.exit() !== null, 120_000, 100);
    const said = { healthy, exit: game.exit(), log: game.log() };
    await game.end();
    return said;
  };
  try {
    expect(await rollOut()).toMatchObject({ healthy: true });
    await lobby.db.use('spare', (c) => c.query('update schema_version set version = $1', [SCHEMA_VERSION - 1]));
    const other = await rollOut();
    expect(other).toMatchObject({ healthy: false, exit: 1 });
    expect(other.log).toContain(`is of schema version ${SCHEMA_VERSION - 1} and this build reads version ${SCHEMA_VERSION} only: wipe it`);
  } finally {
    await lobby.dispose();
  }
});
