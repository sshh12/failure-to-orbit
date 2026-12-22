/**
 * Lab for the pack source (platform-delivery; tests/browser/platform). No drawing: a cross-origin-isolated page
 * that reads tiles through createTileSource({ kind: 'pack' }) on the main thread and in a module worker, with
 * or without the OPFS cache.
 * The spec drives it through window.__platform; the pack list URL comes from the spec (the local stack's).
 */
import { acquireGpu } from '@/core/gpu/device';
import { installTestApi } from '@/core/testing/testApi';
import type { TileKey } from '@/core/geo/cubeSphere';
import { OPFS_CACHE_DIR } from '@/terrain/opfsCache';
import { createPackTileSource, type PackSourceStats } from '@/terrain/packSource';
import { createTileSource } from '@/terrain/tileSource';
import { digestTiles, type TileReq } from './shared';

declare global {
  interface Window {
    __platform?: PlatformApi;
  }
}

export interface ReadResult {
  hashes: (string | null)[];
  stats: PackSourceStats;
  ms: number;
  isolated: boolean;
}

interface PlatformApi {
  readMain(packListUrl: string, set: string, tiles: TileReq[]): Promise<ReadResult>;
  readWorker(packListUrl: string, set: string, tiles: TileReq[], cacheBytes: number | null): Promise<ReadResult>;
  clearCache(): Promise<void>;
  /** A pack list held in the page (a blob: URL), for lists the spec builds (mirror only, expired URLs). */
  listUrl(listJson: string): string;
  /** Time to the first tile's bytes and to it decoded (an image layer through createImageBitmap). */
  firstTile(packListUrl: string, set: string, req: TileReq): Promise<{ bytesMs: number; decodedMs: number; bytes: number; stats: PackSourceStats }>;
  specFromCreateTileSource(packListUrl: string): Promise<string>;
  /** The bytes a worker finds in the OPFS cache of an entry another worker wrote, while that one holds the cache and after it is gone (null: a miss, or no cache). */
  cacheOfTwoWorkers(): Promise<{ whileHeld: number | null; after: number | null }>;
}

const info = document.getElementById('info')!;
const say = (s: string): void => {
  info.textContent = s;
};

window.__platform = {
  async readMain(packListUrl, set, tiles) {
    const t0 = performance.now();
    const src = createPackTileSource({ packListUrl });
    const hashes = await digestTiles(src, set, tiles);
    say(`main thread: ${tiles.length} tiles of ${set} in ${(performance.now() - t0).toFixed(0)} ms`);
    return { hashes, stats: src.stats(), ms: performance.now() - t0, isolated: crossOriginIsolated };
  },
  readWorker(packListUrl, set, tiles, cacheBytes) {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<ReadResult | { error: string }>) => {
        w.terminate();
        if ('error' in e.data) reject(new Error(e.data.error));
        else {
          say(`worker: ${tiles.length} tiles of ${set} in ${e.data.ms.toFixed(0)} ms`);
          resolve(e.data);
        }
      };
      w.onerror = (e) => reject(new Error(e.message));
      w.postMessage({ packListUrl, set, tiles, cacheBytes });
    });
  },
  async clearCache() {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OPFS_CACHE_DIR, { recursive: true }).catch(() => undefined);
  },
  listUrl(listJson) {
    return URL.createObjectURL(new Blob([listJson], { type: 'application/json' }));
  },
  async firstTile(packListUrl, set, [layer, face, level, x, y]) {
    const t0 = performance.now();
    const src = createPackTileSource({ packListUrl });
    const b = await src.tile(set, layer, { face: face as TileKey['face'], level, x, y });
    const bytesMs = performance.now() - t0;
    if (!b) throw new Error('no such tile');
    const bmp = await createImageBitmap(new Blob([new Uint8Array(b)], { type: 'image/webp' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    bmp.close();
    return { bytesMs, decodedMs: performance.now() - t0, bytes: b.length, stats: src.stats() };
  },
  async cacheOfTwoWorkers() {
    const key = `${'b'.repeat(32)}.0.1000`;
    const probe = (write: boolean): Promise<{ worker: Worker; got: number | null }> =>
      new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (e: MessageEvent<{ got: number | null }>) => resolve({ worker, got: e.data.got });
        worker.onerror = (e) => reject(new Error(e.message));
        worker.postMessage({ kind: 'cache-probe', dirName: 'fto-packs-lab', key, write });
      });
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('fto-packs-lab', { recursive: true }).catch(() => undefined);
    const first = await probe(true);
    const second = await probe(false);
    second.worker.terminate();
    // Ended as a page's reload ends it: without a word.
    first.worker.terminate();
    const third = await probe(false);
    third.worker.terminate();
    return { whileHeld: second.got, after: third.got };
  },
  async specFromCreateTileSource(packListUrl) {
    const src = createTileSource({ kind: 'pack', packListUrl });
    const m = await src.manifest('moon');
    return m.contentHash;
  },
};
// The harness contract (labs/template): the test API, the adapter report, ready. The lab draws nothing; the
// adapter is asserted because every browser spec runs on the real GPU.
const testApi = installTestApi({ kind: 'lab', name: 'platform', scenarioId: 'none' });
acquireGpu({ onError: testApi.reportError }).then(
  (gpu) => {
    testApi.setAdapter(gpu.report);
    say('pack source lab: ready');
    testApi.markReady(true);
  },
  (err: unknown) => {
    testApi.reportError(err instanceof Error ? err.message : String(err));
    testApi.markReady(false);
  },
);

export type { TileKey };
