/**
 * A SHARD'S WORKER ISOLATE (docs/ARCHITECTURE.md 6.2, 10.5, 16.1): its own definition library, its own terrain
 * authority, one `ShardCore`, and the loop that asks it for a pass and SLEEPS to the next boundary (never
 * spinning; an idle universe sleeps to its earliest timer and is woken by what arrives).
 *
 * The terrain authority reads the plain-file tile tree (`TILES_DIR`), which is what the host stack has.
 */
import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import type { UniverseRules } from '@/core/contracts/net';
import type { CheckpointCadence } from '@/core/contracts/universe';
import { fsDefSource } from '@/core/defs/fsSource';
import { completeRules, loadDefs, validateRules } from '@/core/defs/loader';
import { createTerrainProvider } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import fs from 'node:fs';
import type { FromShard, ToShard } from '../link/messages';
import { portLink } from '../link/port';
import { ShardCore, type ShardSettings } from './core';
import { shardTerrainOptions } from './ground';

export interface IsolateInit {
  kind: string;
  name: string;
  defsDir: string;
  tilesDir: string;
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

export async function runIsolate(): Promise<void> {
  const init = workerData as IsolateInit;
  const port = parentPort;
  if (!port) throw new Error('shard isolate: started outside a worker thread');
  const link = portLink<ToShard, FromShard>(port);
  const log = (event: string, fields?: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'info', event, role: init.name, thread: 'isolate', ...fields })}\n`);
  try {
    const defs = await loadDefs(fsDefSource(path.resolve(init.defsDir)));
    const rules = lobbyRules(init, log);
    const terrain = await createTerrainProvider(defs, createFsTileSource(path.resolve(init.tilesDir)), shardTerrainOptions(init.tileStoreBytes));
    const core = new ShardCore({
      defs,
      terrain,
      settings: shardSettings(init, rules),
      now: () => performance.now(),
      wall: () => Date.now(),
      send: (messages) => link.send(messages),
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
