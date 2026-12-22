/**
 * The decode sweep at start: before a universe is made of what the store held, every stored vessel and every island
 * checkpoint is decoded under the library this build runs, through the migration registry of the vessel codec. The rows
 * that do not decode are named; the core sets each aside (`./setAside.ts`) and opens the universe without them.
 *
 * It keeps nothing it decoded (the restore decodes again what it needs) and does not replay a journal: an island whose
 * journal cannot be replayed is found by the restore (`UnreadableRow`) and set aside the same way.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { StoredUniverse } from '@/core/contracts/universe';
import { decodeIsland, type IslandDeps } from '@/sim/island';
import { decodeVessel, libraryResolver } from '@/sim/vessel';
import type { MigrationRegistry } from '@/sim/vessel/migrations';

/** A stored row that cannot be read: where it is (`vessel_dyn` by vessel id, `island_ckpt` by island id) and why. */
export interface RefusedRow {
  table: 'vessel_dyn' | 'island_ckpt';
  key: string;
  error: string;
}

export interface DecodeSweepReport {
  /** Blobs decoded: vessels (`dyn`) and island checkpoints, and their bytes. */
  vessels: number;
  checkpoints: number;
  bytes: number;
  /** How many vessel blobs each codec version wrote (the version in the blob's header). */
  versions: Record<string, number>;
  /** Vessels that were brought forward by the registry (a part's definition changed since), with the parts' steps. */
  migrated: { key: string; parts: { part: string; defId: string; steps: string[] }[] }[];
  /** Vessels written under another library hash than this build's (their definitions' presentation changed, or a migration ran). */
  otherLibrary: number;
  refused: RefusedRow[];
  ms: number;
}

export function decodeSweep(defs: DefLibrary, defsHash: string, stored: StoredUniverse, islandDeps: IslandDeps, now: () => number, migrations?: MigrationRegistry): DecodeSweepReport {
  const t0 = now();
  const resolver = libraryResolver(defs);
  const report: DecodeSweepReport = { vessels: 0, checkpoints: 0, bytes: 0, versions: {}, migrated: [], otherLibrary: 0, refused: [], ms: 0 };
  const refuse = (table: RefusedRow['table'], key: string, e: unknown): void => void report.refused.push({ table, key, error: e instanceof Error ? e.message : String(e) });
  for (const id of [...stored.dyn.keys()].sort()) {
    const bytes = stored.dyn.get(id)!;
    report.bytes += bytes.length;
    try {
      const decoded = decodeVessel(bytes, migrations ? { resolver, migrations } : { resolver });
      report.vessels++;
      const v = String(decoded.report.version);
      report.versions[v] = (report.versions[v] ?? 0) + 1;
      if (decoded.report.defsHash !== defsHash) report.otherLibrary++;
      if (decoded.report.migrated.length > 0) report.migrated.push({ key: id, parts: decoded.report.migrated.map((m) => ({ part: m.part, defId: m.defId, steps: m.steps })) });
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
  report.ms = now() - t0;
  return report;
}
