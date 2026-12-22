/**
 * THE DECODE SWEEP AT START (docs/ARCHITECTURE.md 7.2, 15.4 "Load"): before a universe is made from what the
 * store held, EVERY STORED `dyn` AND EVERY ISLAND CHECKPOINT IS DECODED under the library this build runs.
 *
 * WHAT IT DECIDES: when any row does not decode THE LOBBY STAYS CLOSED and the rows are named (the table, the
 * key, the decoder's own sentence): the shard makes no universe, the gateway opens for nobody, `status.json`
 * says maintenance and `/ops` shows the list. Nothing is deleted and nothing is written: a row that does not
 * decode is somebody's ship, and the cure is the build before or a wipe, never a guess.
 *
 * WHAT IT DOES NOT DO: it keeps nothing it decoded (the restore that follows decodes again what it needs: a
 * vessel when a host first asks for it, an island at once); it does not replay a journal (a journal is valid
 * only for the build that wrote it: the restore says what it could not replay, `restoredInexact`).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { StoredUniverse } from '@/core/contracts/universe';
import { decodeIsland, type IslandDeps } from '@/sim/island';
import { decodeVessel, libraryResolver } from '@/sim/vessel';

/** A stored row that does not decode: where it is (`vessel_dyn` by vessel id, `island_ckpt` by island id) and why. */
export interface RefusedRow {
  table: 'vessel_dyn' | 'island_ckpt';
  key: string;
  error: string;
}

export interface DecodeSweepReport {
  ok: boolean;
  /** Blobs decoded: vessels (`dyn`) and island checkpoints, and their bytes. */
  vessels: number;
  checkpoints: number;
  bytes: number;
  /** Vessels written under another library hash than this build's (their definitions' presentation changed). */
  otherLibrary: number;
  refused: RefusedRow[];
  ms: number;
}

/** How many refused rows a report carries by name (the count is always whole: `refusedCount`). */
const NAMED_MAX = 200;

export function decodeSweep(defs: DefLibrary, defsHash: string, stored: StoredUniverse, islandDeps: IslandDeps, now: () => number): DecodeSweepReport & { refusedCount: number } {
  const t0 = now();
  const resolver = libraryResolver(defs);
  const report: DecodeSweepReport & { refusedCount: number } = { ok: true, vessels: 0, checkpoints: 0, bytes: 0, otherLibrary: 0, refused: [], refusedCount: 0, ms: 0 };
  const refuse = (table: RefusedRow['table'], key: string, e: unknown): void => {
    report.refusedCount++;
    if (report.refused.length < NAMED_MAX) report.refused.push({ table, key, error: e instanceof Error ? e.message : String(e) });
  };
  for (const id of [...stored.dyn.keys()].sort()) {
    const bytes = stored.dyn.get(id)!;
    report.bytes += bytes.length;
    try {
      const decoded = decodeVessel(bytes, { resolver });
      report.vessels++;
      if (decoded.report.defsHash !== defsHash) report.otherLibrary++;
    } catch (e) {
      refuse('vessel_dyn', id, e);
    }
  }
  for (const id of [...stored.islands.keys()].sort()) {
    const checkpoint = stored.islands.get(id)!.checkpoint;
    if (!checkpoint || checkpoint.bytes === null) continue;
    report.bytes += checkpoint.bytes.length;
    try {
      // (An island decoded here holds nothing once it is let go: it is not the island the restore makes.)
      decodeIsland(islandDeps, checkpoint.bytes).dispose();
      report.checkpoints++;
    } catch (e) {
      refuse('island_ckpt', id, e);
    }
  }
  report.ok = report.refusedCount === 0;
  report.ms = now() - t0;
  return report;
}
