/**
 * The decode sweep at start: before a universe is made of what the store held, every stored document of a vessel is read and every
 * flight under way decoded. What another flight version wrote is not looked at: it cannot go on, whatever it holds. The rows
 * that cannot be read are named; the core sets each aside (`./setAside.ts`) and opens the universe without them.
 *
 * It keeps nothing it read (the restore reads again what it needs) and does not replay a journal: an island whose
 * journal cannot be replayed is found by the restore (`UnreadableRow`) and set aside the same way.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { StoredUniverse, StoredValue } from '@/core/contracts/universe';
import { decodeIsland, type IslandDeps } from '@/sim/island';
import { decodeVessel, libraryResolver } from '@/sim/vessel';
import { readDocument, VESSEL_DOCUMENT, vesselOf } from '@/universe/documents';
import { flightOfFar } from '@/universe/host/store';
import { FLIGHT_VERSION } from '../db/schema';

/** A stored row that cannot be read: where it is (`parked`, a vessel at rest or on its orbit, and `far`, one under way outside every island, by vessel id; `island_ckpt` by island id) and why. */
export interface RefusedRow {
  table: 'parked' | 'far' | 'island_ckpt';
  key: string;
  error: string;
}

export interface DecodeSweepReport {
  /** Documents read, and flights decoded: islands, and vessels under way outside them. */
  vessels: number;
  checkpoints: number;
  flights: number;
  /** Names that documents hold and this build's definitions do not. */
  dropped: number;
  refused: RefusedRow[];
  ms: number;
}

export function decodeSweep(defs: DefLibrary, stored: StoredUniverse, islandDeps: IslandDeps, now: () => number): DecodeSweepReport {
  const t0 = now();
  const resolver = libraryResolver(defs);
  const report: DecodeSweepReport = { vessels: 0, checkpoints: 0, flights: 0, dropped: 0, refused: [], ms: 0 };
  const refuse = (table: RefusedRow['table'], key: string, e: unknown): void => void report.refused.push({ table, key, error: e instanceof Error ? e.message : String(e) });
  const far = stored.rows.get('far') ?? new Map<string, StoredValue>();
  for (const id of [...stored.parked.keys()].sort()) {
    try {
      const read = readDocument(VESSEL_DOCUMENT, stored.parked.get(id)!);
      if (!read.ok) throw new Error(read.error);
      report.dropped += vesselOf(read.doc, defs).dropped.length;
      report.vessels++;
    } catch (e) {
      // (Of a vessel that flies it is only what it would go back to: the flight goes on, and its next document is a new one.)
      if (far.has(id) && flightOfFar(far.get(id)!) === null) refuse('parked', id, e);
      else stored.parked.delete(id);
    }
  }
  for (const id of [...far.keys()].sort()) {
    const bytes = flightOfFar(far.get(id)!);
    if (bytes === null) continue;
    try {
      decodeVessel(bytes, { resolver });
      report.flights++;
    } catch (e) {
      refuse('far', id, e);
    }
  }
  for (const id of [...stored.islands.keys()].sort()) {
    const { checkpoint, flight } = stored.islands.get(id)!;
    if (!checkpoint || checkpoint.bytes === null) continue;
    try {
      if (flight !== undefined && flight !== FLIGHT_VERSION) throw new Error(`it was written by flight version ${flight} and this build flies ${FLIGHT_VERSION}`);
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
