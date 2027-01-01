/**
 * A stored row that cannot be read is set aside: what the store held of it is kept whole in a table of its own (`set_aside`) for an
 * operator, and the universe opens without it. A FLIGHT IS NOT ITS SHIPS: the vessels of an island that cannot go on (another
 * flight version wrote it, or its journal does not replay) go back to where they last could be put away, by their documents.
 * Only a vessel whose document cannot be read either leaves the universe, and what broke off a ship in flight. Every
 * owner is told. One such row must never keep everybody else out.
 */
import type { DirectoryTable, StoredUniverse, StoredValue, VesselRow } from '@/core/contracts/universe';
import type { BodyFrames } from '@/sim/island';
import { readDocument, VESSEL_DOCUMENT, writeDocument } from '@/universe/documents';
import { farAtRest, placeOf, type Return } from '@/universe/host/documents';
import type { HostedDoc } from '@/universe/host/store';
import type { DirectoryPort } from '@/universe/port';
import { pack } from '../pack';
import type { RefusedRow, UnreadDocument } from './decodeSweep';

/** What the store keeps of a row that was set aside: where it was, why it could not be read, the ships that left the universe with it, and `pack` of everything the store held of them. */
export interface SetAsideRow extends RefusedRow {
  vessels: string[];
  /** The ships that went back to where they last rested. */
  back: string[];
  data: Uint8Array;
}

/**
 * Take `row` out of `stored` (which a host is restored from next) and its flight out of the universe, which stands
 * restored from the same store and has no host yet. What the host's own documents say of it goes too, in the store as
 * well: the next start must not find them. `unread`: the documents of flights that the sweep could not read.
 */
export function setAside(u: DirectoryPort, frames: BodyFrames, stored: StoredUniverse, row: RefusedRow, unread: readonly UnreadDocument[]): SetAsideRow {
  const island = row.table === 'island_ckpt' ? stored.islands.get(row.key) : undefined;
  const heldBy = (v: VesselRow): string | null => (v.holder.kind === 'island' ? v.holder.islandId : null);
  const guests = island ? guestsOf(u, stored, row.key) : new Set<string>();
  const of = [...stored.vessels.values()].filter((v) => u.vessels.has(v.vesselId) && (island ? heldBy(v) === row.key || guests.has(v.vesselId) : v.vesselId === row.key));
  const ids = new Set(of.map((v) => v.vesselId));
  const documents: { table: DirectoryTable; key: string; doc: StoredValue }[] = [];
  const take = (table: DirectoryTable, has: (key: string) => boolean): void => {
    const docs = stored.rows.get(table);
    for (const [key, doc] of [...(docs ?? [])]) {
      if (!has(key)) continue;
      documents.push({ table, key, doc });
      docs!.delete(key);
      u.write({ kind: 'row', table, key, row: null });
    }
  };
  const orders = new Map(Array.from(stored.rows.get('host') ?? []).filter(([key]) => key.startsWith('order/')));
  take('far', (key) => ids.has(key));
  take('hosted', (key) => island !== undefined && key === row.key);
  take('host', (key) => {
    const at = key.indexOf('/');
    if (at < 0) return false;
    const [kind, id] = [key.slice(0, at), key.slice(at + 1)];
    // (`seq/` is keyed by account, `near/` by island, every other kind by vessel.)
    return kind === 'near' ? island !== undefined && id === row.key : kind !== 'seq' && ids.has(id);
  });
  const parked: { id: string; doc: string; error?: string }[] = [...ids].sort().flatMap((id) => (stored.parked.has(id) ? [{ id, doc: stored.parked.get(id)! }] : unread.filter((x) => x.id === id)));
  if (island) {
    stored.islands.delete(row.key);
    const c = island.checkpoint;
    u.write({ kind: 'checkpoint', checkpoint: { islandId: row.key, epoch: c?.epoch ?? 0, tick: c?.tick ?? 0, journalSeq: (island.journal.at(-1)?.seq ?? (c?.journalSeq ?? 0) - 1) + 1, bytes: null, host: null } });
  }
  const lost: string[] = [];
  const returned: string[] = [];
  const put = (table: DirectoryTable, key: string, doc: StoredValue): void => {
    if (!stored.rows.has(table)) stored.rows.set(table, new Map());
    stored.rows.get(table)!.set(key, doc);
    u.write({ kind: 'row', table, key, row: doc });
  };
  for (const id of [...ids].sort()) {
    const text = stored.parked.get(id);
    const back = text === undefined || row.table === 'parked' ? null : lastPlace(u, frames, id, text);
    if (back !== null) {
      // (A guest that stands on the ground is where its row says, and nobody was moved out of it.)
      if (!guests.has(id) || !back.landed) u.goBack(id, back);
      // (Its row may have gone all the same: a craft that stood on its pad may be back in the hangar.)
      if (!u.vessels.has(id)) continue;
      const order = orders.get(`order/${id}`) ?? 0;
      if (orders.has(`order/${id}`)) put('host', `order/${id}`, order);
      returned.push(id);
      const { headTick, clockId } = u.vessels.get(id)!;
      const doc = back.adrift ? { ...back.doc, tick: headTick } : back.doc;
      const written = writeDocument(VESSEL_DOCUMENT, doc);
      if (written !== text) {
        stored.parked.set(id, written);
        u.write({ kind: 'parked', vesselId: id, doc: written });
      }
      put('far', id, farAtRest(clockId ?? u.live.id, back.bodyId, doc.tick, doc.born, order as number));
      continue;
    }
    lost.push(id);
    stored.parked.delete(id);
    // (What broke off a ship in flight never rested anywhere: it goes as debris goes.)
    u.remove(id, back === null && text !== undefined && row.table !== 'parked' && !commands(u, id) ? 'expired' : 'unreadable', true);
  }
  return { ...row, vessels: lost, back: returned, data: pack({ vessels: of, parked, island: island ?? null, documents }) };
}

/** Vessels nobody flew that stood in the island as themselves, beside one that somebody did: no row of theirs names it, and the store has them nowhere else. */
function guestsOf(u: DirectoryPort, stored: StoredUniverse, islandId: string): ReadonlySet<string> {
  const copies = new Set((stored.rows.get('hosted')?.get(islandId) as HostedDoc | undefined)?.[8]);
  return new Set([...(u.islands.get(islandId)?.copies.keys() ?? [])].filter((id) => !copies.has(id)));
}

const commands = (u: DirectoryPort, id: string): boolean => u.vessels.get(id)!.crafts.some((c) => c.command);

function lastPlace(u: DirectoryPort, frames: BodyFrames, id: string, text: string): Return | null {
  const read = readDocument(VESSEL_DOCUMENT, text);
  if (!read.ok) return null;
  try {
    const place = placeOf(read.doc, u.defs, frames);
    // (What nobody is aboard of and nobody can command, on its way down through the air, goes as it was going.)
    return place === null || (!place.own && !commands(u, id)) || u.vessels.get(id)!.status === 'reduced' ? null : place;
  } catch {
    return null;
  }
}
