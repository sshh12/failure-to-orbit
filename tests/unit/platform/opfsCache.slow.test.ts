/**
 * The OPFS cache on an in-memory stand-in of the origin-private file system and of Web Locks (Node has neither): the
 * next visit, what a crash or a full disk leaves, the budget, and a second tab. The real OPFS is exercised by
 * tests/browser/platform/packs.spec.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { openOpfsCache, type FsDirHandle, type FsFileHandle, type LockManagerLike } from '../../../src/terrain/opfsCache';
import { createPackTileSource } from '../../../src/terrain/packSource';
import { createLocalPackFetch, LOCAL_PACK_LIST_URL } from '../../../tools/pack/localPacks';
import { packSet } from '../../../tools/pack/packer';
import { syntheticTileRoot } from '../../../tools/terrain-core/fixtures';

/** A directory of files with synchronous access handles; `quota` bounds the bytes it holds. */
class MemDir implements FsDirHandle {
  files = new Map<string, Uint8Array>();
  dirs = new Map<string, MemDir>();
  quota = Infinity;
  used(): number {
    return [...this.files.values()].reduce((n, b) => n + b.length, 0);
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFileHandle> {
    if (!this.files.has(name)) {
      if (!o?.create) throw new Error('not found');
      this.files.set(name, new Uint8Array(0));
    }
    return {
      createSyncAccessHandle: async () => ({
        read: (into, { at }) => {
          const part = this.files.get(name)!.subarray(at, at + into.length);
          into.set(part);
          return part.length;
        },
        write: (from, { at }) => {
          const old = this.files.get(name)!;
          const next = new Uint8Array(Math.max(old.length, at + from.length));
          if (this.used() - old.length + next.length > this.quota) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
          next.set(old);
          next.set(from, at);
          this.files.set(name, next);
          return from.length;
        },
        getSize: () => this.files.get(name)!.length,
        flush: () => undefined,
        close: () => undefined,
      }),
    };
  }
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDirHandle> {
    let d = this.dirs.get(name);
    if (!d) {
      if (!o?.create) throw new Error('not found');
      this.dirs.set(name, (d = new MemDir()));
    }
    return d;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name)) throw new Error('not found');
  }
  async *keys(): AsyncIterable<string> {
    yield* [...this.files.keys()];
  }
}

/** Web Locks: a held name keeps the next caller waiting until it is let go or the caller's signal ends the wait. */
function memLocks(): LockManagerLike {
  const held = new Map<string, Promise<void>>();
  return {
    async request(name, { signal }, run) {
      const refused = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));
      refused.catch(() => undefined);
      while (held.has(name)) await Promise.race([held.get(name), refused]);
      const done = run();
      held.set(name, done);
      await done;
      held.delete(name);
    },
  };
}

const H = 'ab'.repeat(16);
const key = (offset: number, length: number): string => `${H}.${offset}.${length}`;
const bytes = (n: number, v = 7): Uint8Array => new Uint8Array(n).map((_, i) => (v * (i + 1)) & 0xff);
/** What the visits of these tests leave: the directory outlives the cache that was never closed. */
const visit = (root: MemDir, maxBytes = 1e6) => openOpfsCache({ maxBytes, root, locks: null });

describe('the OPFS cache', () => {
  it('the next visit finds what the last one read, though the page went without a word', async () => {
    const root = new MemDir();
    const first = await visit(root);
    for (let i = 0; i < 40; i++) await first.put(key(i * 1000, 501 + i), bytes(501 + i, i + 1));
    expect(await first.get(key(3000, 504))).toEqual(bytes(504, 4));
    const next = await visit(root);
    expect(next.usage()).toEqual(first.usage());
    for (let i = 0; i < 40; i++) expect(await next.get(key(i * 1000, 501 + i))).toEqual(bytes(501 + i, i + 1));
    expect(await next.get(key(7, 501))).toBeNull();
    await next.put(key(99_000, 64), bytes(64));
    expect(await (await visit(root)).get(key(99_000, 64))).toEqual(bytes(64));
  });

  it('bytes that are not what was written are a miss, and can be written again', async () => {
    const root = new MemDir();
    const c = await visit(root);
    await c.put(key(0, 100), bytes(100));
    await c.put(key(100, 50), bytes(50, 3));
    const [name, file] = [...root.dirs.get('fto-packs')!.files][0]!;
    // The last bytes never reached the disk; a byte of the first entry is another.
    const damaged = file.slice(0, file.length - 10);
    damaged[file.length - 120]! ^= 1;
    root.dirs.get('fto-packs')!.files.set(name, damaged);
    const next = await visit(root);
    expect(await next.get(key(0, 100))).toBeNull();
    expect(await next.get(key(100, 50))).toBeNull();
    await next.put(key(0, 100), bytes(100));
    expect(await next.get(key(0, 100))).toEqual(bytes(100));
    expect(await (await visit(root)).get(key(0, 100))).toEqual(bytes(100));
  });

  it('keeps to its budget, the oldest entries out first', async () => {
    const c = await visit(new MemDir(), 4000);
    for (let i = 0; i < 100; i++) await c.put(key(i * 100, 100), bytes(100, i + 1));
    expect(c.usage().bytes).toBeLessThanOrEqual(4000);
    expect(c.usage().bytes).toBeGreaterThan(2000);
    expect(await c.get(key(0, 100))).toBeNull();
    expect(await c.get(key(9900, 100))).toEqual(bytes(100, 100));
  });

  it('a full disk costs entries, never a read', async () => {
    const root = new MemDir();
    const c = await visit(root, 4000);
    for (let i = 0; i < 25; i++) await c.put(key(i * 100, 100), bytes(100, i + 1));
    const dir = root.dirs.get('fto-packs')!;
    dir.quota = dir.used();
    for (let i = 25; i < 40; i++) await c.put(key(i * 100, 100), bytes(100, i + 1));
    expect(await c.get(key(3900, 100))).toEqual(bytes(100, 40));
    expect(dir.used()).toBeLessThanOrEqual(dir.quota);
  });

  it('through the pack source: a cache whose every call throws, or that never opened, is a miss, never a failed read', async () => {
    const tiles = await syntheticTileRoot();
    const packs = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-opfs-'));
    try {
      await packSet({ dir: path.join(tiles, 'fixture-moon'), set: 'fixture-moon', type: 'tiles', out: packs });
      const k = { face: 1 as const, level: 1, x: 0, y: 1 };
      const want = await createFsTileSource(tiles).tile('fixture-moon', 'height', k);
      const broken = { get: async () => Promise.reject(new Error('boom')), put: async () => Promise.reject(new Error('boom')), usage: () => ({ entries: 0, bytes: 0 }), close: async () => undefined };
      for (const cache of [broken, Promise.reject(new Error('no opfs'))]) {
        const src = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: createLocalPackFetch(packs), cache });
        const got = await src.tile('fixture-moon', 'height', k);
        expect(Buffer.from(got!).equals(Buffer.from(want!))).toBe(true);
        expect(src.stats().cacheErrors).toBeGreaterThan(0);
        expect(src.stats().fromNetwork).toBeGreaterThan(0);
      }
    } finally {
      fs.rmSync(packs, { recursive: true, force: true });
    }
  });

  it('a second tab opens none; once the first has gone, the next one has what it wrote', async () => {
    const root = new MemDir();
    const locks = memLocks();
    const a = await openOpfsCache({ maxBytes: 1e6, root, locks });
    await a.put(key(0, 100), bytes(100));
    await expect(openOpfsCache({ maxBytes: 1e6, root, locks })).rejects.toThrow();
    // A reload: the new page opens while the old one still holds the lock.
    const reloaded = openOpfsCache({ maxBytes: 1e6, root, locks });
    await a.close();
    expect(await (await reloaded).get(key(0, 100))).toEqual(bytes(100));
  });
});
