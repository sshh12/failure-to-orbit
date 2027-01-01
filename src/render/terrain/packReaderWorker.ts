/// <reference lib="webworker" />
/**
 * THE PAGE'S ONE READER OF PACKS, as a module worker (src/terrain/packReader.ts has the why; sharedReader.ts
 * starts it). It owns the pack source: the pack list, the indexes, the origin-private cache (this context is its
 * one writer), the boot pack once the page hands it over, and a memory of recent reads. The page and every tile
 * worker ask it through message ports; it does no decoding and no baking, so a read is never behind a bake or
 * behind a long task of the page. A read waits for the network for as long as it is away.
 */
import { workerArrived } from '@/core/pageWorker';
import { openOpfsCache, opfsAvailable } from '@/terrain/opfsCache';
import { servePackReader, type PackSpec, type ReaderPacing, type ReaderPort } from '@/terrain/packReader';
import { createPackTileSource } from '@/terrain/packSource';
import { untilReached } from '@/terrain/patience';

export interface ReaderInit {
  t: 'init';
  /** The description, its pack list's address absolute. */
  spec: PackSpec;
  /** Bytes of recent reads kept in memory. */
  memoryBytes: number;
  /** How the answers are paced on every port (packReader.ts `ReaderPacing`); absent or null: each answer a message of its own, at once. */
  pacing?: ReaderPacing | null;
}

/** Connections a browser opens to a host that speaks HTTP/1.1, as buckets do: a request beyond them would wait in the browser, where no neighbour joins it. */
const HOST_CONNECTIONS = 6;

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
scope.onmessage = (ev: MessageEvent<ReaderInit>): void => {
  const { spec, memoryBytes, pacing = null } = ev.data;
  const source = createPackTileSource({
    packListUrl: spec.packListUrl,
    // A cache is an accelerator only: where the origin-private file system is missing the reader reads without one.
    cache: spec.cache && opfsAvailable() ? openOpfsCache({ maxBytes: spec.cache.maxBytes }) : null,
    memoryCacheBytes: memoryBytes,
    maxConcurrent: HOST_CONNECTIONS,
  });
  // From here on every message of this scope is a request (packReader.ts replaces the handler).
  servePackReader(untilReached(source, (ms) => new Promise((resolve) => setTimeout(resolve, ms))), scope as unknown as ReaderPort, pacing);
};
