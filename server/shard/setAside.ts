/**
 * A stored row that cannot be read is set aside: the ships it holds leave the universe, their owners are told why, and
 * what the store held of them is kept whole in a table of its own (`set_aside`) for an operator. One such row must never
 * keep everybody else out.
 */
import type { DirectoryTable, StoredUniverse, StoredValue, VesselRow } from '@/core/contracts/universe';
import type { DirectoryPort } from '@/universe/port';
import { pack } from '../pack';
import type { RefusedRow } from './decodeSweep';

/** What the store keeps of a row that was set aside: where it was, why it could not be read, the ships that went with it, and `pack` of everything the store held of them. */
export interface SetAsideRow extends RefusedRow {
  vessels: string[];
  data: Uint8Array;
}

/**
 * Take `row` out of `stored` (which a host is restored from next) and its ships out of the universe, which stands
 * restored from the same store and has no host yet. What the host's own documents say of them goes too, in the store as
 * well: the next start must not find them.
 */
export function setAside(u: DirectoryPort, stored: StoredUniverse, row: RefusedRow): SetAsideRow {
  const island = row.table === 'island_ckpt' ? stored.islands.get(row.key) : undefined;
  const heldBy = (v: VesselRow): string | null => (v.holder.kind === 'island' ? v.holder.islandId : null);
  // (A vessel stored by value although an island holds it is the island's: only the value goes.)
  const lost = [...stored.vessels.values()].filter((v) => (island ? heldBy(v) === row.key : v.vesselId === row.key && heldBy(v) === null));
  const lostIds = new Set(lost.map((v) => v.vesselId));
  const documents: { table: DirectoryTable; key: string; doc: StoredValue }[] = [];
  const take = (table: DirectoryTable, of: (key: string, doc: StoredValue) => boolean): void => {
    const docs = stored.rows.get(table);
    for (const [key, doc] of [...(docs ?? [])]) {
      if (!of(key, doc)) continue;
      documents.push({ table, key, doc });
      docs!.delete(key);
      u.write({ kind: 'row', table, key, row: null });
    }
  };
  take('far', (key) => lostIds.has(key));
  take('hosted', (key) => island !== undefined && key === row.key);
  take('host', (key) => {
    const at = key.indexOf('/');
    if (at < 0) return false;
    const [kind, id] = [key.slice(0, at), key.slice(at + 1)];
    // (`seq/` is keyed by account, `near/` by island, every other kind by vessel.)
    return kind === 'near' ? island !== undefined && id === row.key : kind !== 'seq' && lostIds.has(id);
  });
  const dyn = [...new Set([...lostIds, ...(island ? [] : [row.key])])].flatMap((id) => (stored.dyn.has(id) ? [{ id, bytes: stored.dyn.get(id)! }] : []));
  for (const d of dyn) {
    stored.dyn.delete(d.id);
    u.write({ kind: 'dyn', vesselId: d.id, bytes: null });
  }
  if (island) {
    stored.islands.delete(row.key);
    const c = island.checkpoint;
    u.write({ kind: 'checkpoint', checkpoint: { islandId: row.key, epoch: c?.epoch ?? 0, tick: c?.tick ?? 0, journalSeq: (island.journal.at(-1)?.seq ?? (c?.journalSeq ?? 0) - 1) + 1, bytes: null, host: null } });
  }
  for (const id of [...lostIds].sort()) u.remove(id, 'unreadable', true);
  return { ...row, vessels: [...lostIds].sort(), data: pack({ vessels: lost, dyn, island: island ?? null, documents }) };
}
