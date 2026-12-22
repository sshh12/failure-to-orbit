/**
 * A SHARD'S WORKER ISOLATE (docs/ARCHITECTURE.md 6.2, 10.5, 16.1): its own definition library, its own terrain
 * authority, one `ShardCore`, and the loop that asks it for a pass and SLEEPS to the next boundary (never
 * spinning; an idle universe sleeps to its earliest timer and is woken by what arrives).
 *
 * It loads its library and the ground of the launch bodies BEFORE THE LEASE IS TAKEN and says `prepared`: a deployment
 * whose definitions or tiles cannot be read is found out while the process it would replace still flies everybody, and
 * the takeover itself is a restore from memory.
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import path from 'node:path';
import type { UniverseRules } from '@/core/contracts/net';
import type { CheckpointCadence } from '@/core/contracts/universe';
import { fsDefSource } from '@/core/defs/fsSource';
import { completeRules, loadDefs, validateRules } from '@/core/defs/loader';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { BodyFrames } from '@/sim/island/frames';
import { createTerrainProvider } from '@/terrain';
import fs from 'node:fs';
import type { FromShard, ToShard } from '../link/messages';
import { portLink } from '../link/port';
import { ShardCore, type ShardSettings } from './core';
import { homeGround, shardTerrainOptions } from './ground';
import { IslandThread, type SplitMemory } from './split';
import { shardTiles, type TileSupply } from './tiles';

export interface IsolateInit {
  kind: string;
  name: string;
  defsDir: string;
  tiles: TileSupply;
  tileStoreBytes: number;
  rules: string;
  rulesFile: string | null;
  epochTick: number;
  cadence: CheckpointCadence;
  idleHeartbeatS: number;
  idleReleaseS: number;
  readyAheadS: number;
  trailingBatchTicks: number;
  shipsEveryS: number;
  padGroundMarginM: number;
  compactOutcomes: boolean;
  withholdPoses: boolean;
}

/** The slot a launch body is held under from the preparation until the shard's own hold of it stands. */
const preparedSlot = (bodyId: string): string => `shard/prepared:${bodyId}`;
/** How often a shard whose pass waits for tiles says that it waits, ms (the process ends one that says nothing: `ISOLATE_SILENCE_MS`). */
const WAITING_EVERY_MS = 1000;

/** The lobby's rule set by a shard's start settings: a set of the library by name, or a rehearsal's document outside the library (`rulesFile`), completed against the defaults like the library's own. */
export function lobbyRules(init: Pick<IsolateInit, 'rules' | 'rulesFile'>, log: (event: string, fields?: Record<string, unknown>) => void): { rulesName: string; rulesDoc: UniverseRules | null } {
  if (!init.rulesFile) return { rulesName: init.rules, rulesDoc: null };
  const file = path.resolve(init.rulesFile);
  const stated = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete stated.$comment;
  const doc: UniverseRules = completeRules(stated, file);
  validateRules(doc, file);
  // (The library stays as it is: its hash is what a client's is compared with. The rules reach a client in the `rules` message.)
  log('rules-file', { file: init.rulesFile, id: doc.id });
  return { rulesName: doc.id, rulesDoc: doc };
}

/** A shard's settings of what an isolate is started with and the lobby's rules. */
export function shardSettings(init: Omit<IsolateInit, 'kind'>, rules: { rulesName: string; rulesDoc: UniverseRules | null }): ShardSettings {
  return { ...rules, epochTick: init.epochTick, cadence: init.cadence, idleHeartbeatS: init.idleHeartbeatS, idleReleaseS: init.idleReleaseS, readyAheadS: init.readyAheadS, trailingBatchTicks: init.trailingBatchTicks, shipsEveryS: init.shipsEveryS, padGroundMarginM: init.padGroundMarginM, compactOutcomes: init.compactOutcomes, withholdPoses: init.withholdPoses };
}

/** What an isolate that holds the islands alone is started with (`./split.ts`): the port and the memory it shares with the directory's thread, and the lobby's rules as that thread read them. */
export interface IslandIsolateInit extends IsolateInit {
  port: MessagePort;
  memory: SplitMemory;
  lobby: { rulesName: string; rulesDoc: UniverseRules | null };
}

/**
 * A SHARD'S ISOLATE THAT HOLDS THE ISLANDS ALONE (`./split.ts`, `IslandThread`): its own definition library and
 * terrain authority, as every isolate; the universe stands on the process's main thread, which drives the passes
 * and is called through the blocking exchange. An error before the core stands ends the thread (its starter
 * hears the thread's error); one of a pass is said through the exchange.
 */
export async function runIslandIsolate(): Promise<void> {
  const init = workerData as IslandIsolateInit;
  const defs = await loadDefs(fsDefSource(path.resolve(init.defsDir)));
  const terrain = await createTerrainProvider(defs, shardTiles(init.tiles, () => undefined).source, shardTerrainOptions(init.tileStoreBytes));
  new IslandThread({ defs, terrain, settings: shardSettings(init, init.lobby), port: init.port, memory: init.memory, now: () => performance.now() });
}

export async function runIsolate(): Promise<void> {
  const init = workerData as IsolateInit;
  const port = parentPort;
  if (!port) throw new Error('shard isolate: started outside a worker thread');
  const link = portLink<ToShard, FromShard>(port);
  const log = (event: string, fields?: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'info', event, role: init.name, thread: 'isolate', ...fields })}\n`);
  try {
    const defs = await loadDefs(fsDefSource(path.resolve(init.defsDir)));
    const rules = lobbyRules(init, log);
    const tiles = shardTiles(init.tiles, log);
    const terrain = await createTerrainProvider(defs, tiles.source, shardTerrainOptions(init.tileStoreBytes));
    const t0 = performance.now();
    const launch = homeGround(new BodyFrames(createBodySystem(defs), terrain)).launch;
    for (const id of launch) {
      const r = await terrain.loadBody(id, preparedSlot(id));
      if (!r.ok) throw new Error(`shard: the ground of the launch body "${id}" does not fit the tile store (TILE_STORE_MB)`);
    }
    link.send([{ t: 'prepared', ms: performance.now() - t0 }]);
    setInterval(() => {
      const forMs = tiles.waitingMs();
      if (forMs !== null && forMs >= WAITING_EVERY_MS) link.send([{ t: 'waiting', forMs }]);
    }, WAITING_EVERY_MS).unref();
    const core = new ShardCore({
      defs,
      terrain,
      settings: shardSettings(init, rules),
      now: () => performance.now(),
      wall: () => Date.now(),
      send: (messages) => {
        link.send(messages);
        // (The shard holds the launch bodies itself now: this hold would keep their pinned pads past a rest.)
        if (messages.some((m) => m.t === 'ready')) for (const id of launch) terrain.release(preparedSlot(id));
      },
      log,
    });
    let wake: (() => void) | null = null;
    core.onWake = () => wake?.();
    link.onBatch((messages) => core.receive(messages));
    for (;;) {
      const wait = await core.pass();
      if (wait <= 0) {
        // (Behind its boundary: the next pass at once, after whatever arrived meanwhile is taken in.)
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = Number.isFinite(wait) ? setTimeout(done, wait) : null;
        function done(): void {
          if (timer !== null) clearTimeout(timer);
          wake = null;
          resolve();
        }
        // Something arrived: an idle shard carries it out at once; a running one at its next boundary.
        wake = core.idle || !Number.isFinite(wait) ? done : null;
      });
    }
  } catch (e) {
    const error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
    link.send([{ t: 'fatal', error }]);
    log('isolate-fatal', { error });
  }
}
