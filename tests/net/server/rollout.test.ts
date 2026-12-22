/** A new game process beside the one that plays: healthy only when it could take the universe over (the platform stops the old one then). */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../../server/db/schema';
import { repoRoot } from '../../../tools/sim/realWorld';
import { scratchLobby, sleep, stackState } from './stack';

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

/** Whether a game process on `schema` becomes healthy or ends; it is gone afterwards. */
async function rollOut(schema: string): Promise<{ healthy: boolean; exit: number | null; log: string }> {
  const port = await freePort();
  const env = { ...process.env, ROLES: 'game', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: stackState().postgres.url, LOBBY_SCHEMA: schema, LOBBY_EPOCH_TICK: '112588900000', TILES_DIR: 'data/tiles' };
  const child = spawn(process.execPath, ['--import', 'tsx', 'deploy/main.ts'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise((r) => child.once('exit', r));
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (log += d.toString()));
  let healthy = false;
  while (!healthy && child.exitCode === null) {
    await sleep(100);
    healthy = (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.status === 200;
  }
  const exit = child.exitCode;
  child.kill();
  await ended;
  return { healthy, exit, log };
}

it('a release that reads another schema version never becomes healthy, so the running game stays; one of the same version waits for it', async () => {
  const lobby = await scratchLobby('rollout');
  try {
    // (The lobby's lock is held here, as by the process that plays.)
    expect(await rollOut(lobby.schema)).toMatchObject({ healthy: true });
    await lobby.db.use('spare', (c) => c.query('update schema_version set version = $1', [SCHEMA_VERSION - 1]));
    const other = await rollOut(lobby.schema);
    expect(other).toMatchObject({ healthy: false, exit: 1 });
    expect(other.log).toContain(`is of schema version ${SCHEMA_VERSION - 1} and this build reads version ${SCHEMA_VERSION} only: wipe it`);
  } finally {
    await lobby.dispose();
  }
});
