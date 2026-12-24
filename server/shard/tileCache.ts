/**
 * A bounded cache of pack bytes on the process's own disk, in front of the bucket (`PackSourceOptions.cache`). A shard
 * that rests lets its ground go and reads it again when somebody comes, and a process the platform restarts reads all
 * of it: with this both are a disk read. It is an accelerator only. A key is a content address with its length in it, so
 * an entry is never stale and a file of another size (a write that was cut off) is a miss; every error is a miss.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { keyLength, type ByteCache } from '@/terrain/opfsCache';

/** The cache shrinks to this share of its bound when it passes it, so that not every write evicts. */
const KEEP = 0.9;

/**
 * What the system keeps in memory of the files under `paths` goes back to it: it is billed like the process's own memory,
 * and a server that sleeps reads none of them. Node has no call for this, so `dd` makes it, one file at a time: a second or
 * two for a full cache. Linux only; what is mapped or not written to the disk yet stays.
 */
export function dropPageCache(paths: readonly string[]): Promise<void> {
  if (process.platform !== 'linux') return Promise.resolve();
  return new Promise((resolve, reject) => {
    // (Without the image's LD_PRELOAD: two thousand short processes need no allocator with a thread of its own.)
    const child = spawn('find', [...paths, '-type', 'f', '-exec', 'dd', 'if={}', 'iflag=nocache', 'count=0', 'status=none', ';'], { stdio: 'ignore', env: { PATH: process.env.PATH } });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`find ended with ${code}`))));
  });
}

export async function openTileCache(dir: string, maxBytes: number): Promise<ByteCache> {
  await fs.mkdir(dir, { recursive: true });
  /** Key -> bytes, the least recently used first (a Map keeps insertion order). */
  const entries = new Map<string, number>();
  let bytes = 0;
  const found: { key: string; size: number; at: number }[] = [];
  for (const name of await fs.readdir(dir)) {
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    if (st.size === keyLength(name)) found.push({ key: name, size: st.size, at: st.mtimeMs });
    // (Only what this module writes: a cut-off entry. Anything else in the directory is not ours to remove.)
    else if (keyLength(name) !== null) await fs.rm(path.join(dir, name), { force: true });
  }
  const add = (key: string, size: number): void => {
    bytes += size - (entries.get(key) ?? 0);
    entries.delete(key);
    entries.set(key, size);
  };
  const forget = (key: string): void => {
    bytes -= entries.get(key) ?? 0;
    entries.delete(key);
  };
  const shrink = async (): Promise<void> => {
    if (bytes <= maxBytes) return;
    const out: string[] = [];
    for (const key of entries.keys()) {
      if (bytes <= maxBytes * KEEP) break;
      forget(key);
      out.push(key);
    }
    await Promise.all(out.map((key) => fs.rm(path.join(dir, key), { force: true })));
  };
  for (const f of found.sort((a, b) => a.at - b.at)) add(f.key, f.size);
  await shrink();
  let serial = 0;
  return {
    async get(key) {
      const size = entries.get(key);
      if (size === undefined) return null;
      const b = await fs.readFile(path.join(dir, key)).catch(() => null);
      if (!b || b.length !== size) {
        forget(key);
        return null;
      }
      if (entries.has(key)) add(key, size);
      return new Uint8Array(b.buffer, b.byteOffset, b.length);
    },
    async put(key, value) {
      if (entries.has(key) || value.length > maxBytes || value.length !== keyLength(key)) return;
      const tmp = path.join(dir, `${process.pid}-${++serial}.part`);
      try {
        await fs.writeFile(tmp, value);
        await fs.rename(tmp, path.join(dir, key));
      } catch (e) {
        await fs.rm(tmp, { force: true });
        throw e;
      }
      add(key, value.length);
      await shrink();
    },
    usage: () => ({ entries: entries.size, bytes }),
    close: () => Promise.resolve(),
  };
}
