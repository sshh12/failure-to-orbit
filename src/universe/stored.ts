/**
 * WHAT A STORE HOLDS, AS CODE (review 1, finding 3): the rules by which a
 * batch of `DirectoryWrite`s becomes the `StoredUniverse` a restart reads, stated once. `MemoryStorage` is this
 * file and nothing else; a store over a database is held to it by `tests/universe/storage-contract.ts`
 * (the same batches, the same `StoredUniverse`).
 *
 * And the documents of the keyed state (`DirectoryWrite` of kind `row`): `encodeDoc` turns a record of the
 * directory into a `StoredValue` (a set as its members in order, a map as its entries in key order, so that
 * two directories that hold the same state write the same document whatever order things happened in),
 * `decodeDoc` turns it back.
 */
import { DIRECTORY_TABLES, type DirectoryTable, type DirectoryWrite, type StoredUniverse, type StoredValue } from '@/core/contracts/universe';

export interface Batch {
  seq: number;
  upMs: number;
  wallMs: number;
  writes: DirectoryWrite[];
}

/** A store that holds nothing yet. */
export function emptyStored(): StoredUniverse {
  const rows = new Map<DirectoryTable, Map<string, StoredValue>>();
  for (const table of DIRECTORY_TABLES) rows.set(table, new Map());
  return { seq: 0, upMs: 0, wallMs: 0, vessels: new Map(), removed: new Map(), worldlines: new Map(), rows, islands: new Map(), dyn: new Map(), outages: [] };
}

/** Apply one batch, whole (the rules of `DirectoryWrite`). Batches are applied in `seq` order; one that is not after `stored.seq` was applied before (facts are idempotent, 15.4) and is passed over. */
export function applyBatch(stored: StoredUniverse, batch: Batch): void {
  if (batch.seq <= stored.seq) return;
  for (const w of batch.writes) {
    switch (w.kind) {
      case 'vessel':
        stored.vessels.set(w.row.vesselId, w.row);
        stored.rows.get('mirror')!.delete(w.row.vesselId);
        break;
      case 'removed':
        stored.vessels.delete(w.vesselId);
        stored.worldlines.delete(w.vesselId);
        stored.rows.get('mirror')!.delete(w.vesselId);
        stored.rows.get('chain')!.delete(w.vesselId);
        stored.removed.set(w.vesselId, { reason: w.reason, wallMs: w.wallMs });
        break;
      case 'worldline': {
        const list = stored.worldlines.get(w.row.vesselId);
        if (list) list.push(w.row);
        else stored.worldlines.set(w.row.vesselId, [w.row]);
        break;
      }
      case 'forecastDiscarded':
        stored.worldlines.delete(w.vesselId);
        break;
      case 'row': {
        const table = stored.rows.get(w.table)!;
        if (w.row === null) table.delete(w.key);
        else table.set(w.key, w.row);
        break;
      }
      case 'journal': {
        if (w.row.seq === undefined) break;
        let island = stored.islands.get(w.row.islandId);
        if (!island) stored.islands.set(w.row.islandId, (island = { checkpoint: null, journal: [] }));
        island.journal.push(w.row);
        break;
      }
      case 'checkpoint': {
        const c = w.checkpoint;
        if (c.bytes === null) {
          stored.islands.delete(c.islandId);
          break;
        }
        let island = stored.islands.get(c.islandId);
        if (!island) stored.islands.set(c.islandId, (island = { checkpoint: null, journal: [] }));
        island.checkpoint = c;
        let n = 0;
        while (n < island.journal.length && island.journal[n]!.seq! < c.journalSeq) n++;
        if (n > 0) island.journal.splice(0, n);
        break;
      }
      case 'dyn':
        if (w.bytes === null) stored.dyn.delete(w.vesselId);
        else stored.dyn.set(w.vesselId, w.bytes);
        break;
      case 'outage':
        stored.outages.push({ fromWallMs: w.fromWallMs, toWallMs: w.toWallMs });
        break;
      case 'holder':
      case 'reservation':
      case 'account':
      case 'clock':
      case 'padInterval':
        // Events: the state they tell of is a `vessel` write or a `row` of the same batch.
        break;
    }
  }
  stored.seq = batch.seq;
  stored.upMs = batch.upMs;
  stored.wallMs = batch.wallMs;
}

/** A copy of what a store holds that shares nothing with it but the journal rows, the checkpoints' bytes and the vessel rows (none of which is ever changed in place). */
export function copyStored(s: StoredUniverse): StoredUniverse {
  const rows = new Map<DirectoryTable, Map<string, StoredValue>>();
  for (const [table, docs] of s.rows) rows.set(table, new Map(docs));
  const islands: StoredUniverse['islands'] = new Map();
  for (const [id, island] of s.islands) islands.set(id, { checkpoint: island.checkpoint, journal: [...island.journal] });
  const worldlines: StoredUniverse['worldlines'] = new Map();
  for (const [id, list] of s.worldlines) worldlines.set(id, [...list]);
  return { seq: s.seq, upMs: s.upMs, wallMs: s.wallMs, vessels: new Map(s.vessels), removed: new Map(s.removed), worldlines, rows, islands, dyn: new Map(s.dyn), outages: [...s.outages] };
}

// ------------------------------------------------------------------------------------------- documents

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A record as a document. A `Set` becomes `{ $s: [...] }` with its members in order, a `Map` `{ $m: [[key,
 * value], ...] }` in key order (keys are strings), `undefined` members are left out, and `skip` names the
 * members of the record itself that are not part of the document (derived or transient ones).
 */
export function encodeDoc(value: unknown, skip: readonly string[] = []): StoredValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => encodeDoc(v));
  if (value instanceof Set) return { $s: [...value].map((v) => encodeDoc(v)).sort((a, b) => byKey(String(a), String(b))) };
  if (value instanceof Map) return { $m: [...value.entries()].sort((a, b) => byKey(String(a[0]), String(b[0]))).map(([k, v]) => [String(k), encodeDoc(v)]) };
  const out: { [key: string]: StoredValue } = {};
  for (const [k, v] of Object.entries(value as object)) if (v !== undefined && typeof v !== 'function' && !skip.includes(k)) out[k] = encodeDoc(v);
  return out;
}

/** The record of a document (`encodeDoc`'s inverse; the members that were skipped are the caller's to set). */
export function decodeDoc(doc: StoredValue): unknown {
  if (doc === null || typeof doc !== 'object') return doc;
  if (Array.isArray(doc)) return doc.map(decodeDoc);
  const keys = Object.keys(doc);
  if (keys.length === 1 && keys[0] === '$s') return new Set((doc.$s as StoredValue[]).map(decodeDoc));
  if (keys.length === 1 && keys[0] === '$m') return new Map((doc.$m as [string, StoredValue][]).map(([k, v]) => [k, decodeDoc(v)]));
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = decodeDoc(doc[k]!);
  return out;
}

/**
 * A document as the text two equal documents share: what the directory compares to know that a record it
 * touched did change. (The one difference it does not see is the sign of a zero: a document whose only change
 * is that is not written again. The tables that hold a state vector, `mirror` and `look`, are written at
 * every touch, without the comparison.)
 */
export function docText(doc: StoredValue): string {
  return JSON.stringify(doc);
}

/**
 * A copy of `value` as the document a store keeps (`StoredValue`), sharing nothing with it: a member that is
 * `undefined` is left out, and anything a store cannot keep to the bit (a number that is not finite, a typed
 * array, a map, a set, an instance of a class) THROWS with `where`. The suites' store copies every journal
 * input and every document through it, so that a host which hands the store something a database could not
 * read back fails there, and nothing a restore reads is an object the universe that wrote it still holds.
 */
export function copyDoc(value: unknown, where: string): StoredValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`stored: ${where} holds the number ${value}, which no document keeps`);
    return value;
  }
  if (Array.isArray(value)) return value.map((v, i) => copyDoc(v, `${where}[${i}]`));
  if (typeof value !== 'object') throw new Error(`stored: ${where} holds a ${typeof value}, which no document keeps`);
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new Error(`stored: ${where} holds a ${(value as object).constructor?.name ?? 'value of a class'}, which no document keeps`);
  const out: { [key: string]: StoredValue } = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = copyDoc(v, `${where}.${k}`);
  return out;
}

/** A batch as a store that shares nothing with its writer holds it: every document and journal input copied (`copyDoc`), every run of bytes its own. */
export function copyBatch(batch: Batch): Batch {
  const writes = batch.writes.map((w): DirectoryWrite => {
    switch (w.kind) {
      case 'row':
        return { ...w, row: w.row === null ? null : copyDoc(w.row, `${w.table}/${w.key}`) };
      case 'journal':
        return { kind: 'journal', row: { ...w.row, input: copyDoc(w.row.input, `the ${w.row.kind} row ${w.row.seq} of ${w.row.islandId}`), ...(w.row.bytes ? { bytes: w.row.bytes.slice() } : {}) } };
      case 'checkpoint':
        return { kind: 'checkpoint', checkpoint: { ...w.checkpoint, bytes: w.checkpoint.bytes ? w.checkpoint.bytes.slice() : null, host: copyDoc(w.checkpoint.host, `the checkpoint of ${w.checkpoint.islandId}`) } };
      case 'dyn':
        return { ...w, bytes: w.bytes ? w.bytes.slice() : null };
      default:
        return w;
    }
  });
  return { seq: batch.seq, upMs: batch.upMs, wallMs: batch.wallMs, writes };
}
