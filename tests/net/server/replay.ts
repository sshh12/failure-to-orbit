/**
 * THE STORE REPLAYED OUTSIDE THE GAME PROCESS (review 1, finding 8: "no island's state is compared with anything
 * outside the process"). While the game process is DOWN nothing writes, so a suite reads the lobby's store on a
 * connection of its own (the server's own `PgStore.read`, the read of a restart) and restores it in a `ShardCore`
 * of the TEST process over the same tile tree and the same library: every open island from its last durable
 * checkpoint with its journal replayed, as the process that starts next will. What comes back is what the next
 * process's `ready` must state, island by island, to the tick and the hash; and the members of every island, so
 * that a vessel that is in two islands' checkpoints, or in a checkpoint and by value outside every island
 * (`vessel_dyn`), is seen.
 *
 * THE REPLAY RUNS THE SUITE'S src/sim AND src/universe: on a working tree where another builder has uncommitted
 * edits of them it is not the served commit's code. A proof run is flown through the lead's at-head tool:
 *
 *   ... npm run stack -- --fresh --rules=default -- node tools/dev/at-head.mjs -- npx vitest run tests/net/server/kill.test.ts
 */
import path from 'node:path';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { DEFAULT_CHECKPOINT_CADENCE } from '@/core/contracts/universe';
import { createTerrainProvider } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { Db } from '../../../server/db/pool';
import { PgStore } from '../../../server/db/store';
import type { FromShard, IslandLine } from '../../../server/link/messages';
import { ShardCore } from '../../../server/shard/core';
import { shardTerrainOptions } from '../../../server/shard/ground';
import { repoRoot } from '../../../tools/sim/realWorld';
import { stackState } from './stack';

export interface Replayed {
  /** The store's head when it was read. */
  seq: number;
  /** Every open island as the replay restored it: where the next process must stand. */
  islands: { islandId: string; tick: number; hash: string; seq: number; members: string[] }[];
  restoredInexact: string[];
  /** Vessels that are members of two islands, and vessels that are a member of an island AND stored by value outside every island. */
  inTwoIslands: string[];
  inAnIslandAndByValue: string[];
  ms: number;
}

let terrain: Promise<TerrainProvider> | null = null;

/** The server's terrain authority over the stack's tile tree, made once a suite (the home bodies stay held between replays). */
function terrainOf(defs: DefLibrary): Promise<TerrainProvider> {
  terrain ??= createTerrainProvider(defs, createFsTileSource(path.resolve(repoRoot, process.env.TILES_DIR ?? 'data/tiles')), shardTerrainOptions(256 * 2 ** 20));
  return terrain;
}

/** Read the lobby's store and restore it in this process. CALL IT ONLY WHILE THE GAME PROCESS IS DOWN. */
export async function replayStore(defs: DefLibrary, schema = 'lobby'): Promise<Replayed> {
  const t0 = performance.now();
  const db = new Db({ url: stackState().postgres.url, schema, appName: 'suite-replay' });
  let stored;
  let inputs;
  try {
    const store = new PgStore({ db, leaseName: 'directory', token: () => null, intervalMs: 250, codec: () => ({ vessel: 0, island: 0, defsHash: '' }), wallMs: () => Date.now() });
    stored = await store.read();
    inputs = stored ? await store.readSessionInputs() : [];
  } finally {
    await db.close();
  }
  if (!stored) return { seq: 0, islands: [], restoredInexact: [], inTwoIslands: [], inAnIslandAndByValue: [], ms: performance.now() - t0 };
  const said: FromShard[] = [];
  const core = new ShardCore({
    defs,
    terrain: await terrainOf(defs),
    settings: { rulesName: 'default', rulesDoc: null, epochTick: 0, cadence: DEFAULT_CHECKPOINT_CADENCE, idleHeartbeatS: 5, idleReleaseS: 600, readyAheadS: 60, trailingBatchTicks: 30, shipsEveryS: 10, padGroundMarginM: Number(process.env.STACK_GAME_PAD_GROUND_MARGIN_M ?? 600) },
    now: () => performance.now(),
    wall: () => Date.now(),
    send: (messages) => void said.push(...messages),
    log: () => undefined,
  });
  core.receive([{ t: 'start', stored, buildChanged: false, inputs }]);
  await core.pass();
  const fatal = said.find((m) => m.t === 'fatal' || m.t === 'setAside');
  if (fatal) throw new Error(`the replay of the store did not open: ${JSON.stringify(fatal).slice(0, 600)}`);
  const ready = said.find((m): m is Extract<FromShard, { t: 'ready' }> => m.t === 'ready');
  if (!ready) throw new Error('the replay of the store said no `ready`');
  // (`ready` states every island as it was restored, before anything is said to it: its tick, its hash, its members.)
  const lines: IslandLine[] = ready.islands;
  const seen = new Map<string, number>();
  for (const l of lines) for (const id of l.members) seen.set(id, (seen.get(id) ?? 0) + 1);
  return {
    seq: stored.seq,
    islands: lines.map((i) => ({ islandId: i.islandId, tick: i.tick, hash: i.hash, seq: i.seq, members: i.members })).sort((a, b) => (a.islandId < b.islandId ? -1 : 1)),
    restoredInexact: ready.restoredInexact,
    inTwoIslands: [...seen].filter(([, n]) => n > 1).map(([id]) => id).sort(),
    inAnIslandAndByValue: [...stored.dyn.keys()].filter((id) => seen.has(id)).sort(),
    ms: performance.now() - t0,
  };
}
