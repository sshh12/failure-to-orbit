/**
 * Content-addressed byte cache for the pack source, in the origin-private file system: what a visit has read, the next
 * one does not download.
 *
 * Keys are content addresses, `<object hash>.<offset>.<length>` (a byte range of an immutable pack or index object), so
 * another day's signature or another mirror never causes a second download, and an entry is never stale.
 *
 * Layout: one directory of numbered SEGMENTS, each a file that is only ever appended to: a table of SEGMENT_ENTRIES
 * entries (address, place, checksum), then the bytes. A file per entry cost several milliseconds an entry to write and
 * a look at every file to open; a segment costs a copy to write and one read of its table to open. Past `maxBytes` the
 * oldest segment goes whole.
 *
 * An entry is written behind its bytes and carries their checksum, so whatever a crash leaves is a miss. Every error of
 * the cache is a miss on get and nothing on put: it can make a read slower, never fail it.
 *
 * It needs synchronous access handles, which only a dedicated worker has, and one context at a time holds the
 * directory (a Web Lock): a second tab opens no cache. A page that reloads finds the lock still held for a moment, so
 * opening waits for it, at most LOCK_WAIT_MS.
 */

/** What the pack source needs of a cache. */
export interface ByteCache {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Entries and bytes held. */
  usage(): { entries: number; bytes: number };
  close(): Promise<void>;
}

export const OPFS_CACHE_DIR = 'fto-packs';
/** A segment takes entries until it holds this many bytes (a small cache: a quarter of it), or its table is full. */
const SEGMENT_BYTES = 64 * 1024 * 1024;
const SEGMENT_ENTRIES = 4096;
/** The hash (16 bytes), then the entry's offset in its object, its length, its place in the segment and its checksum (u32 each). */
const ENTRY_BYTES = 32;
const TABLE_BYTES = SEGMENT_ENTRIES * ENTRY_BYTES;
const LOCK_WAIT_MS = 500;
const KEY_RE = /^([0-9a-f]{32})\.(\d+)\.(\d+)$/;

/** The length an entry's key promises, or null for a name that is not a content address. */
export function keyLength(key: string): number | null {
  const m = KEY_RE.exec(key);
  return m ? Number(m[3]) : null;
}

/** Minimal shape of the OPFS API used here (the DOM library is not visible to headless code). */
export interface FsSyncFile {
  read(buffer: Uint8Array, o: { at: number }): number;
  write(buffer: Uint8Array, o: { at: number }): number;
  getSize(): number;
  flush(): void;
  close(): void;
}
export interface FsFileHandle {
  createSyncAccessHandle(): Promise<FsSyncFile>;
}
export interface FsDirHandle {
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFileHandle>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDirHandle>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}
interface StorageLike {
  getDirectory(): Promise<FsDirHandle>;
}
/** The part of the Web Locks API used here. */
export interface LockManagerLike {
  request(name: string, options: { signal: AbortSignal }, callback: () => Promise<void>): Promise<void>;
}

const navigatorLike = (): { storage?: StorageLike; locks?: LockManagerLike } => (globalThis as { navigator?: { storage?: StorageLike; locks?: LockManagerLike } }).navigator ?? {};

/** Whether this context has the origin-private file system (a browser page or worker). */
export const opfsAvailable = (): boolean => typeof navigatorLike().storage?.getDirectory === 'function';

function opfsRoot(): Promise<FsDirHandle> {
  if (!opfsAvailable()) return Promise.reject(new Error('opfs cache: the origin-private file system is not available here (a browser page or worker is needed)'));
  return navigatorLike().storage!.getDirectory();
}

/** Take the lock and hold it until the function this resolves to is called, or the context ends. */
function takeLock(locks: LockManagerLike, name: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    locks.request(name, { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, () => new Promise<void>((release) => resolve(release))).catch(reject);
  });
}

export interface OpfsCacheOptions {
  maxBytes: number;
  dirName?: string;
  /** Injected for tests: the OPFS root and the lock manager (default: the browser's; null = no locking). */
  root?: FsDirHandle;
  locks?: LockManagerLike | null;
}

function checksum(bytes: Uint8Array): number {
  const b = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  const words = new Uint32Array(b.buffer, b.byteOffset, b.length >>> 2);
  let h = b.length | 0;
  for (let i = 0; i < words.length; i++) h = (Math.imul(h, 31) + words[i]!) | 0;
  for (let i = words.length * 4; i < b.length; i++) h = (Math.imul(h, 31) + b[i]!) | 0;
  return h >>> 0;
}

interface Segment {
  id: number;
  file: FsSyncFile;
  /** Entries of its table taken, and where its next bytes go. */
  count: number;
  end: number;
  keys: string[];
}

export async function openOpfsCache(o: OpfsCacheOptions): Promise<ByteCache> {
  if (!(o.maxBytes > 0)) throw new Error('opfs cache: maxBytes must be positive');
  const root = o.root ?? (await opfsRoot());
  const dirName = o.dirName ?? OPFS_CACHE_DIR;
  const segmentBytes = Math.min(SEGMENT_BYTES, o.maxBytes / 4);
  const locks = o.locks === undefined ? (navigatorLike().locks ?? null) : o.locks;
  const release = locks ? await takeLock(locks, `fto-opfs-cache:${dirName}`) : (): void => undefined;

  const entries = new Map<string, { segment: Segment; at: number; length: number; sum: number }>();
  const segments: Segment[] = [];
  let total = 0;

  const forget = (key: string): void => {
    total -= entries.get(key)?.length ?? 0;
    entries.delete(key);
  };
  const openSegment = async (id: number): Promise<Segment> => {
    const file = await (await dir.getFileHandle(String(id), { create: true })).createSyncAccessHandle();
    const s: Segment = { id, file, count: 0, end: TABLE_BYTES, keys: [] };
    const table = new Uint8Array(TABLE_BYTES);
    file.read(table, { at: 0 });
    const v = new DataView(table.buffer);
    const size = file.getSize();
    for (; s.count < SEGMENT_ENTRIES; s.count++) {
      const e = s.count * ENTRY_BYTES;
      const length = v.getUint32(e + 20, true);
      const at = v.getUint32(e + 24, true);
      if (length === 0 || at + length > size) break;
      const hash = Array.from(table.subarray(e, e + 16), (b) => b.toString(16).padStart(2, '0')).join('');
      const key = `${hash}.${v.getUint32(e + 16, true)}.${length}`;
      s.end = Math.max(s.end, at + length);
      forget(key);
      entries.set(key, { segment: s, at, length, sum: v.getUint32(e + 28, true) });
      s.keys.push(key);
      total += length;
    }
    segments.push(s);
    return s;
  };

  const dropOldest = async (): Promise<void> => {
    const s = segments.shift()!;
    for (const key of s.keys) if (entries.get(key)?.segment === s) forget(key);
    s.file.close();
    await dir.removeEntry(String(s.id));
  };

  let dir: FsDirHandle;
  try {
    dir = await root.getDirectoryHandle(dirName, { create: true });
    const names: string[] = [];
    for await (const name of dir.keys()) names.push(name);
    const isSegment = (name: string): boolean => /^\d+$/.test(name);
    for (const name of names) if (!isSegment(name)) await dir.removeEntry(name).catch(() => undefined);
    for (const id of names.filter(isSegment).map(Number).sort((a, b) => a - b)) await openSegment(id);
  } catch (e) {
    for (const s of segments) s.file.close();
    release();
    throw e;
  }

  const write = async (key: string, bytes: Uint8Array): Promise<void> => {
    if (closed || entries.has(key)) return;
    try {
      let s = segments[segments.length - 1];
      if (!s || s.count === SEGMENT_ENTRIES || s.end - TABLE_BYTES >= segmentBytes) s = await openSegment((s?.id ?? 0) + 1);
      while (segments.length > 1 && total + bytes.length > o.maxBytes) await dropOldest();
      const [, hash, offset] = KEY_RE.exec(key)!;
      const entry = new Uint8Array(ENTRY_BYTES);
      const v = new DataView(entry.buffer);
      for (let i = 0; i < 16; i++) entry[i] = parseInt(hash!.slice(2 * i, 2 * i + 2), 16);
      const sum = checksum(bytes);
      v.setUint32(16, Number(offset), true);
      v.setUint32(20, bytes.length, true);
      v.setUint32(24, s.end, true);
      v.setUint32(28, sum, true);
      if (s.file.write(bytes, { at: s.end }) !== bytes.length || s.file.write(entry, { at: s.count * ENTRY_BYTES }) !== ENTRY_BYTES) throw new Error('opfs cache: a write was cut short');
      entries.set(key, { segment: s, at: s.end, length: bytes.length, sum });
      s.keys.push(key);
      s.count++;
      s.end += bytes.length;
      total += bytes.length;
    } catch {
      // The browser gives the origin less room than `maxBytes`: the oldest segment makes some for what comes next.
      if (segments.length > 1) await dropOldest().catch(() => undefined);
    }
  };

  let closed = false;
  /** Writes one after another: a new segment is opened once. */
  let writes: Promise<void> = Promise.resolve();
  return {
    async get(key) {
      const e = closed ? undefined : entries.get(key);
      if (!e) return null;
      const out = new Uint8Array(e.length);
      if (e.segment.file.read(out, { at: e.at }) === e.length && checksum(out) === e.sum) return out;
      forget(key);
      return null;
    },
    put(key, bytes) {
      if (keyLength(key) !== bytes.length || bytes.length === 0 || bytes.length > o.maxBytes) return Promise.resolve();
      return (writes = writes.then(() => write(key, bytes)));
    },
    usage: () => ({ entries: entries.size, bytes: total }),
    async close() {
      if (closed) return;
      closed = true;
      await writes;
      for (const s of segments) {
        s.file.flush();
        s.file.close();
      }
      release();
    },
  };
}
