/** The platform lab's module worker: the same pack source code as the page, in a worker. */
import { openOpfsCache } from '@/terrain/opfsCache';
import { createPackTileSource } from '@/terrain/packSource';
import { digestTiles, type TileReq } from './shared';

interface Job {
  packListUrl: string;
  set: string;
  tiles: TileReq[];
  cacheBytes: number | null;
}

interface CacheProbe {
  kind: 'cache-probe';
  dirName: string;
  key: string;
  /** Put the entry when it is not there. */
  write: boolean;
}

self.onmessage = async (e: MessageEvent<Job | CacheProbe>) => {
  const t0 = performance.now();
  if ('kind' in e.data) {
    // (The worker keeps the cache open until it is terminated.)
    const { dirName, key, write } = e.data;
    const c = await openOpfsCache({ maxBytes: 1e6, dirName }).catch(() => null);
    if (write) await c?.put(key, new Uint8Array(1000).fill(5));
    self.postMessage({ got: (await c?.get(key))?.length ?? null });
    return;
  }
  try {
    const { packListUrl, set, tiles, cacheBytes } = e.data;
    const src = createPackTileSource({ packListUrl, cache: cacheBytes ? openOpfsCache({ maxBytes: cacheBytes }) : null });
    const hashes = await digestTiles(src, set, tiles);
    self.postMessage({ hashes, stats: src.stats(), ms: performance.now() - t0, isolated: self.crossOriginIsolated });
  } catch (err) {
    self.postMessage({ error: (err as Error).message });
  }
};
