/**
 * The pack kind of TileSource: tile bytes read by HTTP range from content-addressed packs
 * through an ordered mirror list. Works unchanged on the main thread, in module workers and in Node (it only
 * needs `fetch`, `AbortSignal.timeout` and, for the optional cache, the origin-private file system).
 *
 * - The pack list (from `packListUrl`) names the mirrors in order, each mirror's addressing mode (`ranges` of
 *   `/p/<hash>` or fixed aligned `slices` `/p/<hash>/<S>/<n>` of S = `sliceBytes`) and every set's index object. The
 *   mode and the slice size come from the list; nothing of either is compiled in.
 * - Index objects are read lazily, in blocks of INDEX_BLOCK: the header's first, then those of a section (at most
 *   4096 records of one level and face) when a tile of it is first asked for. The coarse levels' sections are a few
 *   bytes each and lie side by side, so one block holds what would be dozens of requests.
 * - What is wanted waits until a request may leave (at most `maxConcurrent` are out), what a player waits for (`first`)
 *   before the rest and else the oldest first, and takes its neighbours in the pack with it: ranges closer than
 *   `coalesceGapBytes` are merged into one of at most `maxRangeBytes`. The slower the link answers, the more is merged.
 *   A long file goes in pieces, one at a time, so nothing waits for the whole of it. In slice mode a range maps to the
 *   slices it touches, and fetched slices are kept in memory (`sliceCacheBytes`) for the neighbours that follow.
 * - Failover, per request: the next mirror is tried on 429, any 5xx, a timeout or network error, a 404 for an
 *   object the index promises, any other 4xx, and a body whose length is not the one the index implies; a
 *   403 (an expired signature) first refreshes the pack list ONCE and retries the same mirror, then moves on.
 *   On a mirror of presigned URLs a network error gets the same single refresh first: the bucket's 403 for an
 *   expired URL carries no CORS headers, so a page sees it only as a network error.
 *   A mirror that failed (a 403 that persists after the refresh included) is put behind the others for the
 *   next PENALTY_READS reads. A request's time allowance is `timeoutMs` plus its bytes at `minBytesPerSecond`.
 * - A refreshed list that names another index object for a set (a release) drops what was read of the set:
 *   its index is read again from the new object. The status and the body
 *   length are checked against the offset and length known from the index; Content-Range is never read (it
 *   is not a CORS-safelisted response header).
 * - The optional cache is keyed by content address (`<hash>.<offset>.<length>`), so a changed URL never
 *   causes a re-download. It only accelerates: a cache that cannot open, or any error of one, is a miss.
 * - A boot pack (FPB1) can be added: its tiles and files are served from memory, set by set, WHERE THE SET IS THE ONE IN
 *   FORCE: a boot pack of another bake (its manifest's contentHash is not the pack list's) is passed over, because
 *   coarse levels of one bake under fine levels of another are ground that nobody else stands on.
 */
import type { TileManifest, TileSource } from '../core/contracts/terrain';
import { layerHasTile } from '../core/contracts/terrain';
import type { TileKey } from '../core/geo/cubeSphere';
import { OutOfReach } from '../core/patience';
import type { ByteCache } from './opfsCache';
import {
  bootTileKey,
  decodeBootPack,
  decodeIndexHeader,
  decodeRecord,
  groupOrdinal,
  groupSet,
  indexHeaderLength,
  layerRange,
  recordBytes,
  validatePackList,
  type GroupSet,
  type PackList,
  type PackListMirror,
  type TilePackIndex,
} from './packIndex';
import { validateTileManifest } from './tileSource';

/** Reads after a failure during which a mirror is tried after the others. */
export const PENALTY_READS = 64;
/** The most reads between two askings for a newer list that did not help: addresses may have expired while the network was away. */
const RENEWAL_READS_MOST = 1024;
/** How soon a list that is due and could not be read is asked for again, ms. */
const LIST_RETRY_MS = 60_000;
/** Index objects are read in blocks of this size (the header usually fits the first). */
const INDEX_BLOCK = 64 * 1024;
/** Index blocks kept for the sections beside the ones read. */
const INDEX_BLOCKS_KEPT = 32;
/** With so many bytes on their way the link is what is short; with fewer, the connections are. */
const FULL_LINK_BYTES = 8 * 1024 * 1024;
/** A read that waits for its answer and not for its bytes: a mask, a block of an index. */
const SMALL_READ_BYTES = 64 * 1024;
/** For what is `first`, while the link has room, a gap of so many `coalesceGapBytes` costs less than a request of its own. */
const FIRST_GAPS = 2;
/** What is longer than this (a global map), or than the room on the line, is fetched in pieces of it. */
const PIECE_BYTES = 4 * 1024 * 1024;
/** However narrow the line, a request asks for as much as this. */
const ROOM_LEAST = 32 * 1024;
/** The largest read the memory of recent reads keeps (tiles and index sections; not a sky face or a global map). */
export const MEMORY_ENTRY_MAX_BYTES = 1024 * 1024;

export interface PackSourceOptions {
  packListUrl: string;
  /** A ready cache, a promise of one (opened lazily by the caller), or null for none. */
  cache?: ByteCache | Promise<ByteCache> | null;
  /** Injected fetch (tests count requests with it); defaults to the global one. */
  fetch?: typeof fetch;
  /**
   * Per request, plus the time the request's bytes take at `minBytesPerSecond`: a mirror that does not answer
   * in time is failed over. Default 15 s.
   */
  timeoutMs?: number;
  /** The slowest link a request's time allowance is scaled for. Default 256 KiB/s (an 8 MiB range: 15 + 32 s). */
  minBytesPerSecond?: number;
  /** Neighbouring wanted ranges closer than this are fetched as one. Default 64 KiB. */
  coalesceGapBytes?: number;
  /** Largest merged range. Default 8 MiB. */
  maxRangeBytes?: number;
  /** Slices kept in memory in slice mode. Default 64 MiB. */
  sliceCacheBytes?: number;
  /** Microtask turns a batch waits for siblings before it is sent. Default 3. */
  batchTurns?: number;
  /**
   * Requests in flight at once, over all mirrors. Default 24. More than the host's connections (a browser opens six to
   * a host that speaks HTTP/1.1) would wait in the browser, where nothing merges them any more.
   */
  maxConcurrent?: number;
  /**
   * Bytes of recent reads kept in memory (least recently used out first; entries of at most
   * `MEMORY_ENTRY_MAX_BYTES`), in front of the cache and the network. Default 0: none. A source that SEVERAL
   * readers share (packReader.ts: the page's one reader, asked by eight tile workers whose bakes read each
   * other's neighbours) sets it, so that a byte range crosses the link once however many ask for it.
   */
  memoryCacheBytes?: number;
  /**
   * Wall clock in ms, injected by the caller (src/terrain reads no clock). With it, the pack list is fetched
   * again once it is older than its `refreshAfterS`; without it, only after a 403.
   */
  now?: () => number;
}

interface ListState {
  doc: PackList;
  base: string;
  gen: number;
}

/** Counters of what crossed the network (a test and the capacity report read them). */
export interface PackSourceStats {
  /** HTTP requests sent, per mirror id, and for the pack list. */
  requests: Record<string, number>;
  /** Body bytes received per mirror id. */
  bytesReceived: Record<string, number>;
  /** Failures per mirror id and reason (`429`, `5xx`, `404`, `403`, `timeout`, `network`, `length`, `4xx`). */
  failures: Record<string, Record<string, number>>;
  /** Bytes the callers asked for that were not in memory or the cache (what had to cross the network). */
  bytesNeeded: number;
  /** Reads answered from the boot pack, the cache, the network. */
  fromBoot: number;
  fromCache: number;
  fromNetwork: number;
  /** Reads answered from the memory of recent reads (`memoryCacheBytes`), and the bytes it holds now. */
  fromMemory: number;
  memoryBytes: number;
  /** Bytes of the requests that are out now. */
  onWay: number;
  packListLoads: number;
  /** Cache operations that failed (each was treated as a miss or a no-op; a cache that did not open counts 1). */
  cacheErrors: number;
  /** Sets of the boot pack that are of another bake than the pack list's: read from the packs instead. */
  bootSetsRefused: string[];
}

/** What a source may take of the line and of memory, bytes; what is left out stays as it is. */
export interface SourceLimits {
  /** On their way at once. One request may always be, of `ROOM_LEAST` at the least. */
  onWay?: number;
  /** Recent reads kept. */
  memory?: number;
}

export interface PackTileSource extends TileSource {
  limit(to: SourceLimits): void;
  /** A byte range of a plain file of a set (for example the low mips at the end of a sky face). */
  fileRange(set: string, relPath: string, from: number, length: number): Promise<Uint8Array>;
  /** Serve the tiles and files of a boot pack (FPB1 bytes, already verified by the caller) from memory. */
  addBootPack(bytes: Uint8Array): void;
  /** The pack list in force. */
  packList(): Promise<PackList>;
  /** Names of the sets the pack list offers. */
  sets(): Promise<string[]>;
  stats(): PackSourceStats;
}

interface SetState {
  header: TilePackIndex;
  indexHash: string;
  /** (kind, level, face) -> section numbers. */
  sectionsBy: Map<string, number[]>;
  sectionData: Map<number, Promise<DataView>>;
  groupSets: Map<string, GroupSet>;
  /** layer -> [kind number, position in the kind]. */
  layerKind: Map<string, [number, number]>;
}

interface Want {
  key: string;
  hash: string;
  offset: number;
  length: number;
  /** The pieces of a long one that are here, and their bytes. */
  pieces: Uint8Array[];
  have: number;
  resolve: (b: Uint8Array) => void;
  reject: (e: unknown) => void;
}

class MirrorError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

const addTo = (rec: Record<string, number>, key: string, n: number): void => {
  rec[key] = (rec[key] ?? 0) + n;
};

export function createPackTileSource(o: PackSourceOptions): PackTileSource {
  const doFetch: typeof fetch = o.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = o.timeoutMs ?? 15_000;
  const minRate = o.minBytesPerSecond ?? 256 * 1024;
  const timeoutFor = (bytes: number): number => timeoutMs + Math.ceil((bytes / minRate) * 1000);
  const gap = o.coalesceGapBytes ?? 64 * 1024;
  const maxRange = o.maxRangeBytes ?? 8 * 1024 * 1024;
  const sliceCacheBytes = o.sliceCacheBytes ?? 64 * 1024 * 1024;
  const batchTurns = o.batchTurns ?? 3;
  const maxConcurrent = o.maxConcurrent ?? 24;
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = (): Promise<void> => {
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => queue.push(resolve));
  };
  const release = (): void => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  let memoryBudget = o.memoryCacheBytes ?? 0;
  const stats: PackSourceStats = { requests: {}, bytesReceived: {}, failures: {}, bytesNeeded: 0, fromBoot: 0, fromCache: 0, fromNetwork: 0, fromMemory: 0, memoryBytes: 0, onWay: 0, packListLoads: 0, cacheErrors: 0, bootSetsRefused: [] };
  // The memory of recent reads: content address -> bytes, in order of last use (a Map keeps insertion order).
  const memory = new Map<string, Uint8Array>();
  const remember = (key: string, bytes: Uint8Array): void => {
    if (memoryBudget <= 0 || bytes.length > MEMORY_ENTRY_MAX_BYTES || bytes.length > memoryBudget || memory.has(key)) return;
    // A read is often a view into the buffer of a merged range: keep a copy of its own bytes, not that buffer.
    memory.set(key, bytes.length === bytes.buffer.byteLength ? bytes : bytes.slice());
    stats.memoryBytes += bytes.length;
    forgetOldest();
  };
  const forgetOldest = (): void => {
    for (const [k, b] of memory) {
      if (stats.memoryBytes <= memoryBudget) break;
      memory.delete(k);
      stats.memoryBytes -= b.length;
    }
  };
  const recall = (key: string): Uint8Array | null => {
    const b = memory.get(key);
    if (!b) return null;
    memory.delete(key);
    memory.set(key, b);
    return b;
  };
  let cache: ByteCache | null = null;
  // A cache is an accelerator only: one that cannot open, or any error of one, is a miss (never a failed read).
  const cacheReady: Promise<void> = Promise.resolve(o.cache ?? null).then(
    (c) => {
      cache = c;
    },
    () => {
      cache = null;
      stats.cacheErrors++;
    },
  );
  let list: Promise<ListState> | null = null;
  let listGeneration = 0;
  /** When the list is read again (only with an injected clock). */
  let listDueAt = Infinity;
  const objectBytes = new Map<string, number>();
  const sets = new Map<string, Promise<SetState>>();
  /** The index object each loaded set was read from (a refreshed list naming another one drops the set). */
  const setIndex = new Map<string, string>();
  const penalty = new Map<string, number>();
  let readCounter = 0;
  const boot = { tiles: new Map<string, Uint8Array>(), files: new Map<string, Uint8Array>(), ranges: new Map<string, Uint8Array>() };
  /** The contentHash the boot pack's manifest of a tile set states (a file set's manifest states none). */
  const bootBuiltFrom = new Map<string, string>();

  // ----------------------------------------------------------------------------------------- pack list
  /** The list, read anew. One that cannot be read leaves the one in force: what it names does not change. */
  const loadList = (): Promise<ListState> => {
    const before = list;
    const p = (async (): Promise<ListState> => {
      stats.packListLoads++;
      addTo(stats.requests, 'packList', 1);
      const r = await doFetch(o.packListUrl, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) }).catch((e: unknown) => {
        throw new OutOfReach(`pack list ${o.packListUrl}: ${(e as Error).message}`);
      });
      if (!r.ok) throw new OutOfReach(`pack list ${o.packListUrl}: HTTP ${r.status}`);
      // (No JSON: a body that broke off, or a network that answers with a page of its own.)
      const json: unknown = await r.json().catch((e: unknown) => {
        throw new OutOfReach(`pack list ${o.packListUrl}: body: ${(e as Error).message}`);
      });
      const doc = validatePackList(json);
      for (const s of Object.values(doc.sets)) objectBytes.set(s.index, s.indexBytes);
      // A set whose index object changed (a new release) or that the list no longer offers is read again.
      for (const [name, index] of setIndex) {
        if (doc.sets[name]?.index !== index) {
          setIndex.delete(name);
          sets.delete(name);
        }
      }
      if (o.now) listDueAt = o.now() + doc.refreshAfterS * 1000;
      return { doc, base: r.url || o.packListUrl, gen: ++listGeneration };
    })().catch((e: unknown) => {
      if (before) return before;
      list = null;
      throw e;
    });
    list = p;
    return p;
  };
  /** The list in force; fetched again once it is older than its `refreshAfterS` (only with an injected clock). */
  const getList = async (): Promise<ListState> => {
    const cur = await (list ?? loadList());
    if (!o.now || o.now() <= listDueAt) return cur;
    listDueAt = o.now() + LIST_RETRY_MS; // one refresh, however many readers notice at once
    return loadList();
  };
  /** What the boot pack holds of `set` under `key`, when it is of the bake in force. */
  const fromBoot = async (held: Map<string, Uint8Array>, set: string, key: string): Promise<Uint8Array | null> => {
    const b = held.get(key);
    if (!b) return null;
    const built = bootBuiltFrom.get(set);
    const inForce = built === undefined ? null : (await getList()).doc.sets[set]?.contentHash;
    if (built !== undefined && inForce !== built) {
      if (!stats.bootSetsRefused.includes(set)) stats.bootSetsRefused.push(set);
      return null;
    }
    stats.fromBoot++;
    return b;
  };
  /** Per mirror for which the list was read anew in vain so far: the read from which on it may be again, and how many reads that was. */
  const renewedFor = new Map<string, { next: number; pause: number }>();
  /**
   * A newer list than that of generation `gen`, for a mirror whose addresses may have expired: one shared refresh. Null
   * where there is none to have. A refresh that did not help is repeated ever more rarely: while a network is away every
   * read fails, and a server that is asked for its list by each of them refuses the page in the end.
   */
  const newerList = async (mirror: string, gen: number, read: number): Promise<ListState | null> => {
    for (let p = list; p !== null; p = list) {
      const cur = await p;
      if (cur.gen > gen) return cur;
      if (list === p) break;
    }
    const last = renewedFor.get(mirror);
    if (last && read < last.next) return null;
    const pause = last ? Math.min(RENEWAL_READS_MOST, last.pause * 2) : PENALTY_READS;
    renewedFor.set(mirror, { next: read + pause, pause });
    const next = await loadList();
    return next.gen > gen ? next : null;
  };

  const mirrorUrl = (m: PackListMirror, base: string, hash: string, slice: number | null): string => {
    // A slice URL names its size (/p/<hash>/<S>/<n>): the list's sliceBytes is the one source of truth for S.
    const raw = m.objects ? m.objects[hash] : `${m.base!}${hash}${slice === null ? '' : `/${m.sliceBytes!}/${slice}`}`;
    if (raw === undefined) throw new MirrorError('404', `mirror ${m.id} lists no URL for object ${hash}`);
    return new URL(raw, base).toString();
  };

  // ------------------------------------------------------------------------------------- one request
  const sizeOf = (hash: string): number => {
    const n = objectBytes.get(hash);
    if (n === undefined) throw new Error(`pack source: size of object ${hash} unknown (no index names it)`);
    return n;
  };

  /** One HTTP request for [start, end) of object `hash` from one mirror (ranges mode), or one whole slice (`whole` = its length). */
  const request = async (m: PackListMirror, url: string, hash: string, start: number, end: number, whole: number | null): Promise<Uint8Array> => {
    await acquire();
    try {
      return await requestNow(m, url, hash, start, end, whole);
    } finally {
      release();
    }
  };
  const requestNow = async (m: PackListMirror, url: string, hash: string, start: number, end: number, whole: number | null): Promise<Uint8Array> => {
    addTo(stats.requests, m.id, 1);
    let r: Response;
    try {
      const signal = AbortSignal.timeout(timeoutFor(whole ?? end - start));
      // A range past the browser's HTTP cache: that cache answers the ranges of one address strictly one after another,
      // and a pack is one address. What is worth keeping is in the source's own cache.
      r = await doFetch(url, whole === null ? { headers: { Range: `bytes=${start}-${end - 1}` }, cache: 'no-store', signal } : { signal });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      throw new MirrorError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network', `${m.id}: ${(e as Error).message}`);
    }
    if (r.status === 429) throw new MirrorError('429', `${m.id}: 429`);
    if (r.status >= 500) throw new MirrorError('5xx', `${m.id}: HTTP ${r.status}`);
    if (r.status === 404) throw new MirrorError('404', `${m.id}: 404 for an object the index promises`);
    if (r.status === 403) throw new MirrorError('403', `${m.id}: 403`);
    if (r.status >= 400) throw new MirrorError('4xx', `${m.id}: HTTP ${r.status}`);
    let body: Uint8Array;
    try {
      body = new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      const name = (e as { name?: string })?.name;
      throw new MirrorError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network', `${m.id}: body: ${(e as Error).message}`);
    }
    addTo(stats.bytesReceived, m.id, body.length);
    if (whole !== null) {
      if (r.status !== 200 || body.length !== whole) throw new MirrorError('length', `${m.id}: slice answered ${r.status} with ${body.length} bytes, expected 200 and ${whole}`);
      return body;
    }
    if (r.status === 206 && body.length === end - start) return body;
    // A server that ignores Range answers 200 with the whole object: usable only if it is exactly that.
    if (r.status === 200 && body.length === sizeOf(hash)) return body.subarray(start, end);
    throw new MirrorError('length', `${m.id}: answered ${r.status} with ${body.length} bytes for a range of ${end - start}`);
  };

  // Slice mode: in-memory slices (LRU by a counter) and in-flight dedup.
  const slices = new Map<string, { bytes: Uint8Array; used: number }>();
  const slicesInFlight = new Map<string, Promise<Uint8Array>>();
  let sliceBytesHeld = 0;
  let sliceSeq = 0;
  const keepSlice = (key: string, bytes: Uint8Array): void => {
    if (slices.has(key)) return;
    slices.set(key, { bytes, used: ++sliceSeq });
    sliceBytesHeld += bytes.length;
    if (sliceBytesHeld > sliceCacheBytes) {
      for (const [k, s] of [...slices.entries()].sort((a, b) => a[1].used - b[1].used)) {
        if (sliceBytesHeld <= sliceCacheBytes * 0.75) break;
        slices.delete(k);
        sliceBytesHeld -= s.bytes.length;
      }
    }
  };

  const viaMirror = async (m: PackListMirror, base: string, hash: string, start: number, end: number): Promise<Uint8Array> => {
    if (m.mode === 'ranges') return request(m, mirrorUrl(m, base, hash, null), hash, start, end, null);
    const S = m.sliceBytes!;
    const size = sizeOf(hash);
    const out = new Uint8Array(end - start);
    const n0 = Math.floor(start / S);
    const n1 = Math.floor((end - 1) / S);
    await Promise.all(
      Array.from({ length: n1 - n0 + 1 }, async (_, i) => {
        const n = n0 + i;
        const key = `${m.id}/${hash}/${S}/${n}`;
        let bytes = slices.get(key)?.bytes;
        if (bytes) slices.get(key)!.used = ++sliceSeq;
        else {
          let p = slicesInFlight.get(key);
          if (!p) {
            const len = Math.min(S, size - n * S);
            p = request(m, mirrorUrl(m, base, hash, n), hash, 0, len, len);
            slicesInFlight.set(key, p);
            p.then(
              (b) => {
                slicesInFlight.delete(key);
                keepSlice(key, b);
              },
              () => slicesInFlight.delete(key),
            );
          }
          bytes = await p;
        }
        const s0 = n * S;
        const a = Math.max(start, s0);
        const b = Math.min(end, s0 + bytes.length);
        out.set(bytes.subarray(a - s0, b - s0), a - start);
      }),
    );
    return out;
  };

  /** [start, end) of an object, failing over through the mirrors. */
  const fetchRange = async (hash: string, start: number, end: number): Promise<Uint8Array> => {
    const read = ++readCounter;
    let { doc, base, gen } = await getList();
    const tried: string[] = [];
    let refreshed = false;
    const order = doc.mirrors.map((m, i) => ({ m, i })).sort((a, b) => Number((penalty.get(a.m.id) ?? 0) > read) - Number((penalty.get(b.m.id) ?? 0) > read) || a.i - b.i);
    for (let j = 0; j < order.length; j++) {
      const id = order[j]!.m.id;
      const m = doc.mirrors.find((x) => x.id === id) ?? order[j]!.m;
      try {
        const bytes = await viaMirror(m, base, hash, start, end);
        renewedFor.delete(m.id);
        return bytes;
      } catch (e) {
        if (!(e instanceof MirrorError)) throw e;
        stats.failures[m.id] ??= {};
        addTo(stats.failures[m.id]!, e.reason, 1);
        tried.push(e.message);
        // An expired signature: fetch the list once more and retry this mirror with its new URL. A browser
        // cannot always SEE the 403: Railway's bucket sends its "Request has expired" answer without CORS
        // headers (measured 2026-11-12), so the page gets a network error. On a mirror of presigned URLs a
        // network error is therefore treated like a 403 once: one refresh, the same mirror, then the next.
        if ((e.reason === '403' || (e.reason === 'network' && m.objects !== undefined)) && !refreshed) {
          refreshed = true;
          const newer = await newerList(m.id, gen, read);
          if (newer) {
            ({ doc, base, gen } = newer);
            j--;
            continue;
          }
        }
        // Failed (a 403 that persists after the refresh included): behind the others for a while.
        penalty.set(m.id, read + PENALTY_READS);
      }
    }
    throw new OutOfReach(`pack source: object ${hash} [${start}, ${end}) failed on every mirror: ${tried.join('; ')}`);
  };

  // ------------------------------------------------------------------------------------------ batching
  /** What is wanted and has not left, in the order it was asked for. */
  let pending: Want[] = [];
  let scheduled = false;
  /** Merged ranges on their way, and their bytes. */
  let sending = 0;
  let bytesOnWay = 0;
  let room = Infinity;
  /** One request takes a quarter of the room at most: an answer comes at once, and all of it waits in front of the line's narrow place. */
  const requestBytes = (): number => Math.max(ROOM_LEAST, room / 4);
  const pieceBytes = (): number => Math.min(PIECE_BYTES, Math.floor(requestBytes()));
  const inPieces = (w: Want): boolean => w.have > 0 || w.length > pieceBytes();
  const inFlight = new Map<string, Promise<Uint8Array>>();
  const rangeKey = (hash: string, offset: number, length: number): string => `${hash}.${offset}.${length}`;
  /** The reads of `inFlight` that somebody asked for as `first`. */
  const urgent = new Set<string>();
  const hurry = (key: string): void => {
    if (inFlight.has(key)) urgent.add(key);
  };

  /**
   * The want whose turn it is; undefined while none may leave. On a full link every byte delays the others: small reads,
   * which wait for the answer and not for the bytes, go beside the large ones, and what nobody asked for as `first`
   * waits for what somebody did; a piece of a long file, which fills the link by itself, waits for it on any link.
   */
  const nextWant = (full: boolean): Want | undefined => {
    const first = pending.filter((w) => urgent.has(w.key));
    if (first.length > 0) return (full ? first.find((w) => w.length <= SMALL_READ_BYTES) : undefined) ?? first[0];
    if (urgent.size > 0) return full ? undefined : pending.find((w) => w.length <= PIECE_BYTES);
    return pending[0];
  };

  /** `next` and every other want whose range joins it, in the order of their offsets; taken out of `pending`. */
  const takeRun = (next: Want, gap: number): Want[] => {
    const most = Math.min(maxRange, requestBytes(), Math.max(ROOM_LEAST, room - bytesOnWay));
    const near = inPieces(next) ? [next] : pending.filter((w) => w.hash === next.hash && !inPieces(w)).sort((x, y) => x.offset - y.offset || x.length - y.length);
    let lo = near.indexOf(next);
    let hi = lo + 1;
    let start = next.offset;
    let end = next.offset + next.length;
    const joins = (w: Want | undefined): boolean => w !== undefined && w.offset <= end + gap && w.offset + w.length >= start - gap && Math.max(end, w.offset + w.length) - Math.min(start, w.offset) <= most;
    for (;;) {
      const w = joins(near[hi]) ? near[hi++]! : joins(near[lo - 1]) ? near[--lo]! : null;
      if (!w) break;
      start = Math.min(start, w.offset);
      end = Math.max(end, w.offset + w.length);
    }
    const run = near.slice(lo, hi);
    const taken = new Set(run);
    pending = pending.filter((w) => !taken.has(w));
    return run;
  };

  const flush = (): void => {
    scheduled = false;
    while (sending < maxConcurrent) {
      const full = bytesOnWay >= FULL_LINK_BYTES;
      const next = nextWant(full);
      if (!next) break;
      const piece = pieceBytes();
      const long = inPieces(next);
      if (sending > 0 && bytesOnWay + Math.min(next.length - next.have, piece) > room) break;
      const run = takeRun(next, urgent.has(next.key) && !full ? gap * FIRST_GAPS : gap);
      const start = run[0]!.offset + (long ? next.have : 0);
      const end = long ? Math.min(start + piece, next.offset + next.length) : run.reduce((m, w) => Math.max(m, w.offset + w.length), 0);
      sending++;
      stats.onWay = bytesOnWay += end - start;
      fetchRange(run[0]!.hash, start, end)
        .then(
          (bytes) => {
            if (!long) for (const w of run) w.resolve(bytes.subarray(w.offset - start, w.offset - start + w.length));
            else {
              next.pieces.push(bytes);
              next.have += bytes.length;
              if (next.have < next.length) pending.unshift(next);
              else {
                const all = new Uint8Array(next.length);
                let at = 0;
                for (const p of next.pieces) {
                  all.set(p, at);
                  at += p.length;
                }
                next.resolve(all);
              }
            }
          },
          (err) => {
            for (const w of run) w.reject(err);
          },
        )
        .finally(() => {
          sending--;
          stats.onWay = bytesOnWay -= end - start;
          if (pending.length > 0) schedule();
        });
    }
  };

  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    let p: Promise<void> = Promise.resolve();
    for (let i = 0; i < batchTurns; i++) p = p.then(() => undefined);
    void p.then(flush);
  };

  /** Bytes [offset, offset + length) of an immutable object: cache, then the network (batched). */
  const readBytes = (hash: string, offset: number, length: number, first = false): Promise<Uint8Array> => {
    const key = rangeKey(hash, offset, length);
    const held = recall(key);
    if (held) {
      stats.fromMemory++;
      return Promise.resolve(held);
    }
    const existing = inFlight.get(key);
    if (existing) {
      if (first) hurry(key);
      return existing;
    }
    const p = (async () => {
      await cacheReady;
      const c = cache;
      if (c) {
        const hit = await c.get(key).catch(() => {
          stats.cacheErrors++;
          return null;
        });
        if (hit) {
          stats.fromCache++;
          remember(key, hit);
          return hit;
        }
      }
      stats.fromNetwork++;
      stats.bytesNeeded += length;
      const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        pending.push({ key, hash, offset, length, pieces: [], have: 0, resolve, reject });
        schedule();
      });
      remember(key, bytes);
      // (Nobody waits for the cache to have it.)
      c?.put(key, bytes).catch(() => {
        stats.cacheErrors++;
      });
      return bytes;
    })();
    inFlight.set(key, p);
    if (first) hurry(key);
    const done = (): void => {
      inFlight.delete(key);
      // (The cache may have answered it: no request ends then, and a long file waits for this one.)
      if (urgent.delete(key) && urgent.size === 0 && pending.length > 0) schedule();
    };
    p.then(done, done);
    return p;
  };

  const blockRange = (hash: string, block: number): [offset: number, length: number] => [block * INDEX_BLOCK, Math.min(INDEX_BLOCK, sizeOf(hash) - block * INDEX_BLOCK)];
  /** The index blocks read last, or on their way. */
  const indexBlocks = new Map<string, Promise<Uint8Array>>();
  const indexBlock = (hash: string, block: number, first: boolean): Promise<Uint8Array> => {
    const range = blockRange(hash, block);
    const key = rangeKey(hash, ...range);
    const held = indexBlocks.get(key);
    if (held) {
      if (first) hurry(key);
      return held;
    }
    const read = readBytes(hash, ...range, first);
    indexBlocks.set(key, read);
    read.catch(() => indexBlocks.delete(key));
    if (indexBlocks.size > INDEX_BLOCKS_KEPT) indexBlocks.delete(indexBlocks.keys().next().value!);
    return read;
  };
  /** Bytes of an index object, read in whole blocks. */
  const readIndex = async (hash: string, offset: number, length: number, first = false): Promise<Uint8Array> => {
    const from = Math.floor(offset / INDEX_BLOCK);
    const last = Math.floor((offset + length - 1) / INDEX_BLOCK);
    const blocks = await Promise.all(Array.from({ length: last - from + 1 }, (_, i) => indexBlock(hash, from + i, first)));
    const at = offset - from * INDEX_BLOCK;
    if (blocks.length === 1) return blocks[0]!.subarray(at, at + length);
    const out = new Uint8Array(length);
    let done = -at;
    for (const b of blocks) {
      out.set(done < 0 ? b.subarray(-done, -done + length) : b.subarray(0, length - done), Math.max(0, done));
      done += b.length;
    }
    return out;
  };

  // ---------------------------------------------------------------------------------------- the sets
  const loadSet = async (set: string): Promise<SetState> => {
    // The list in force first: a list past its refreshAfterS is read again here, and a set whose index object
    // it changed is dropped (loadList), so this read already uses the new index.
    if (o.now) await getList();
    let p = sets.get(set);
    if (!p) {
      p = (async () => {
        const { doc } = await getList();
        const entry = doc.sets[set];
        if (!entry) throw new Error(`pack source: the pack list offers no set "${set}"`);
        setIndex.set(set, entry.index);
        const len = indexHeaderLength(await readIndex(entry.index, 0, 8));
        const header = decodeIndexHeader(await readIndex(entry.index, 8, len));
        if (header.set !== set) throw new Error(`pack source: index ${entry.index} is of set "${header.set}", not "${set}"`);
        for (const pk of header.packs) objectBytes.set(pk.hash, pk.bytes);
        const sectionsBy = new Map<string, number[]>();
        header.sections.forEach((s, i) => {
          const k = `${s.k}/${s.l}/${s.f}`;
          let l = sectionsBy.get(k);
          if (!l) sectionsBy.set(k, (l = []));
          l.push(i);
        });
        const layerKind = new Map<string, [number, number]>();
        header.kinds.forEach((k, ki) => k.layers.forEach((layer, li) => layerKind.set(layer, [ki, li])));
        return { header, indexHash: entry.index, sectionsBy, sectionData: new Map(), groupSets: new Map(), layerKind };
      })();
      p.catch(() => {
        if (sets.get(set) === p) sets.delete(set);
      });
      sets.set(set, p);
    }
    return p;
  };

  const section = (st: SetState, i: number, first: boolean): Promise<DataView> => {
    const s = st.header.sections[i]!;
    let p = st.sectionData.get(i);
    if (!p) {
      p = readIndex(st.indexHash, s.offset, s.bytes, first).then((b) => new DataView(b.buffer, b.byteOffset, b.byteLength));
      p.catch(() => st.sectionData.delete(i));
      st.sectionData.set(i, p);
    } else if (first) {
      for (let block = Math.floor(s.offset / INDEX_BLOCK); block * INDEX_BLOCK < s.offset + s.bytes; block++) hurry(rangeKey(st.indexHash, ...blockRange(st.indexHash, block)));
    }
    return p;
  };

  const readFile = async (set: string, relPath: string): Promise<Uint8Array> => {
    const rel = relPath.replace(/^\/+/, '');
    const b = await fromBoot(boot.files, set, `${set}/${rel}`);
    if (b) return b;
    const st = await loadSet(set);
    const e = st.header.files[rel];
    if (!e) throw new Error(`pack source: set "${set}" has no file ${rel}`);
    return readBytes(st.header.packs[e[0]]!.hash, e[1], e[2]);
  };

  /** The manifests read, with the index object of the set each belongs to. */
  const manifests = new Map<string, { index: string | undefined; read: Promise<TileManifest> }>();
  const manifest = async (set: string): Promise<TileManifest> => {
    const index = (await getList()).doc.sets[set]?.index;
    const held = manifests.get(set);
    if (held && held.index === index) return held.read;
    // The index is asked for beside it: what the boot pack holds waits for neither, and the first tile it does not
    // hold finds the index there.
    loadSet(set).catch(() => undefined);
    const read = readFile(set, 'manifest.json').then((b) => validateTileManifest(JSON.parse(new TextDecoder().decode(b)) as unknown, set));
    manifests.set(set, { index, read });
    read.catch(() => {
      if (manifests.get(set)?.read === read) manifests.delete(set);
    });
    return read;
  };

  return {
    manifest,
    async tile(set: string, layer: string, key: TileKey, first = false): Promise<Uint8Array | null> {
      const m = await manifest(set);
      const lm = m.layers[layer];
      if (!lm || !layerHasTile(lm, key)) return null;
      const b = await fromBoot(boot.tiles, set, bootTileKey(set, layer, key));
      if (b) return b;
      const st = await loadSet(set);
      const lk = st.layerKind.get(layer);
      if (!lk) throw new Error(`pack source: set "${set}" packs no layer ${layer}`);
      const [k, li] = lk;
      const gk = `${k}/${key.level}/${key.face}`;
      let gs = st.groupSets.get(gk);
      if (!gs) st.groupSets.set(gk, (gs = groupSet(m, st.header.kinds[k]!, key.level, key.face)));
      const ord = groupOrdinal(gs, key);
      const secs = st.sectionsBy.get(gk) ?? [];
      const si = secs.find((i) => {
        const s = st.header.sections[i]!;
        return ord >= s.first && ord < s.first + s.count;
      });
      if (ord < 0 || si === undefined) throw new Error(`pack source: ${set}/${layer} ${key.face}/${key.level}/${key.x}/${key.y} is promised by the manifest but not in the index`);
      const view = await section(st, si, first);
      const kind = st.header.kinds[k]!;
      const rec = decodeRecord(view, (ord - st.header.sections[si]!.first) * recordBytes(kind.layers.length), kind.layers.length);
      const r = layerRange(rec, li);
      if (!r) throw new Error(`pack source: ${set}/${layer} ${key.face}/${key.level}/${key.x}/${key.y} is promised by the manifest but absent from its group`);
      return readBytes(st.header.packs[rec.pack]!.hash, r.offset, r.length, first);
    },
    file: readFile,
    async fileRange(set, relPath, from, length) {
      const rel = relPath.replace(/^\/+/, '');
      const b = await fromBoot(boot.ranges, set, `${set}/${rel}@${from}+${length}`);
      if (b) return b;
      const st = await loadSet(set);
      const e = st.header.files[rel];
      if (!e) throw new Error(`pack source: set "${set}" has no file ${rel}`);
      if (from < 0 || from + length > e[2]) throw new Error(`pack source: ${set}/${rel} [${from}, ${from + length}) is outside the file`);
      return readBytes(st.header.packs[e[0]]!.hash, e[1] + from, length);
    },
    addBootPack(bytes) {
      const { header, data } = decodeBootPack(bytes);
      for (const e of header.entries) {
        const b = data.subarray(e.o, e.o + e.n);
        if ('layer' in e) boot.tiles.set(bootTileKey(e.set, e.layer, { face: e.face as TileKey['face'], level: e.level, x: e.x, y: e.y }), b);
        else if (e.from === undefined) {
          boot.files.set(`${e.set}/${e.path}`, b);
          if (e.path === 'manifest.json') {
            const { contentHash } = JSON.parse(new TextDecoder().decode(b)) as { contentHash?: string };
            if (contentHash) bootBuiltFrom.set(e.set, contentHash);
          }
        }
        else boot.ranges.set(`${e.set}/${e.path}@${e.from}+${e.n}`, b);
      }
    },
    limit(to) {
      if (to.memory !== undefined) {
        memoryBudget = to.memory;
        forgetOldest();
      }
      if (to.onWay === undefined) return;
      room = to.onWay;
      if (pending.length > 0) schedule();
    },
    packList: async () => (await getList()).doc,
    sets: async () => Object.keys((await getList()).doc.sets).sort(),
    stats: () => structuredClone(stats),
  };
}
