/**
 * WHERE A SHARD'S GROUND COMES FROM. The defining property: the server and its clients read THE SAME TILES, or a ship
 * lands on ground its pilot does not see.
 *
 *   packs       (production, and the local stack) the packs of the list this process hands its clients, by range from
 *               the bucket, the mirror behind it, with a bounded cache on disk (`./tileCache.ts`).
 *   a directory (`TILES_DIR`, development) a tree of plain tile files. Where the process also hands out a pack list the
 *               two must be of one bake, or the role refuses to start.
 *
 * A read that fails on every mirror is asked again for `GIVE_UP_AFTER_MS`: the simulation waits for ground it needs, and
 * a bucket that stumbles is a pause where an error would end the process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type { PackList, TileSource } from '@/core/contracts/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createPackTileSource } from '@/terrain/packSource';
import { openTileCache } from './tileCache';

/** What an isolate is told of its tiles: plain data and a port, over which it asks the process for the pack list. */
export type TileSupply = { kind: 'dir'; root: string } | { kind: 'packs'; list: MessagePort; cacheDir: string; cacheBytes: number };

/** The process's side of the same: `list` is the entry's pack-list service, the one that answers `/packs.json`. */
export type TileOrigin = { kind: 'dir'; root: string } | { kind: 'packs'; list: () => Promise<PackList>; cacheDir: string; cacheBytes: number };

/** The bucket answers in tens of milliseconds from beside it: one that takes this long is passed over for the mirror. */
const REQUEST_TIMEOUT_MS = 4000;
const RETRY_FIRST_MS = 250;
const RETRY_MOST_MS = 4000;
const GIVE_UP_AFTER_MS = 120_000;
/** Whole slices kept while the mirror stands in for the bucket (the default is a page's 64 MB). */
const SLICE_CACHE_BYTES = 16 * 1024 * 1024;

/** The tile sets of a directory by the contentHash of their manifests. */
function setsOfDirectory(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(root).sort()) {
    const file = path.join(root, name, 'manifest.json');
    if (fs.existsSync(file)) out[name] = (JSON.parse(fs.readFileSync(file, 'utf8')) as { contentHash: string }).contentHash;
  }
  return out;
}

const setsOfList = (list: PackList): Record<string, string> => Object.fromEntries(Object.entries(list.sets).flatMap(([name, s]) => (s.contentHash === null ? [] : [[name, s.contentHash] as const])));

/** THE GROUND IN FORCE (`StatusDocument.tiles`). Throws where a directory and the pack list the clients are handed are not of one bake. */
export async function tilesInForce(origin: TileOrigin, handedOut: (() => Promise<PackList>) | null): Promise<Record<string, string>> {
  if (origin.kind === 'packs') return setsOfList(await origin.list());
  const own = setsOfDirectory(origin.root);
  const theirs = handedOut ? setsOfList(await handedOut()) : {};
  const other = Object.keys(own).filter((name) => theirs[name] !== undefined && theirs[name] !== own[name]);
  if (other.length > 0) throw new Error(`TILES_DIR ${origin.root} and the pack list this server hands its clients are of different bakes (${other.map((n) => `${n}: ${own[n]} here, ${theirs[n]} there`).join('; ')}): the ground would not be the one the pilots see. Leave TILES_DIR out, or pack and upload these sets`);
  return own;
}

/** What a new isolate is handed of `origin`, and what of it is transferred: an isolate asks for the pack list over a port of its own. */
export function supplyOf(origin: TileOrigin): { tiles: TileSupply; transfer: MessagePort[] } {
  if (origin.kind === 'dir') return { tiles: origin, transfer: [] };
  const { port1, port2 } = new MessageChannel();
  port1.on('message', (id: number) => {
    origin.list().then(
      (list) => port1.postMessage({ id, list }),
      (e: unknown) => port1.postMessage({ id, error: (e as Error).message }),
    );
  });
  port1.unref();
  return { tiles: { kind: 'packs', list: port2, cacheDir: origin.cacheDir, cacheBytes: origin.cacheBytes }, transfer: [port2] };
}

const LIST_URL = 'http://pack-list.invalid/packs.json';

/** A `fetch` that asks the process for the pack list and the network for everything else. */
function fetchWithList(port: MessagePort): typeof fetch {
  const waiting = new Map<number, (r: { list?: PackList; error?: string }) => void>();
  let next = 0;
  port.on('message', (m: { id: number; list?: PackList; error?: string }) => {
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  return async (input, init) => {
    if (input !== LIST_URL) return fetch(input, init);
    const id = ++next;
    const answer = await new Promise<{ list?: PackList; error?: string }>((resolve) => {
      waiting.set(id, resolve);
      port.postMessage(id);
    });
    return answer.list ? Response.json(answer.list) : new Response(answer.error ?? '', { status: 503 });
  };
}

export interface ShardTiles {
  source: TileSource;
  /** How long the oldest read under way has waited, ms; null with none under way. */
  waitingMs(): number | null;
}

/** The same source, each read asked again while it fails, and the reads under way counted. */
export function patiently(source: TileSource, o: { now: () => number; log: (event: string, fields: Record<string, unknown>) => void; sleep?: (ms: number) => Promise<void> }): ShardTiles {
  const sleep = o.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const since = new Map<number, number>();
  let serial = 0;
  let saidAt = -Infinity;
  const read = async <T>(what: string, ask: () => Promise<T>): Promise<T> => {
    const id = ++serial;
    const t0 = o.now();
    since.set(id, t0);
    try {
      for (let wait = RETRY_FIRST_MS; ; wait = Math.min(RETRY_MOST_MS, wait * 2)) {
        try {
          return await ask();
        } catch (e) {
          const forMs = o.now() - t0;
          if (forMs + wait > GIVE_UP_AFTER_MS) throw e;
          // (A bucket that is away fails every read there is: one line a second says so.)
          if (o.now() - saidAt >= 1000) {
            saidAt = o.now();
            o.log('tiles-retry', { what, forMs: Math.round(forMs), reads: since.size, error: (e as Error).message.slice(0, 300) });
          }
          await sleep(wait);
        }
      }
    } finally {
      since.delete(id);
    }
  };
  return {
    source: {
      manifest: (set) => read(`${set}/manifest`, () => source.manifest(set)),
      tile: (set, layer, key) => read(`${set}/${layer}/${key.face}/${key.level}/${key.x}/${key.y}`, () => source.tile(set, layer, key)),
      file: (set, file) => read(`${set}/${file}`, () => source.file(set, file)),
    },
    waitingMs() {
      for (const t0 of since.values()) return o.now() - t0;
      return null;
    },
  };
}

/** The isolate's tile source. */
export function shardTiles(supply: TileSupply, log: (event: string, fields: Record<string, unknown>) => void): ShardTiles {
  const now = (): number => performance.now();
  // (A file that is not there will not be there in a minute: a directory is read once.)
  if (supply.kind === 'dir') return { source: createFsTileSource(path.resolve(supply.root)), waitingMs: () => null };
  const cache = openTileCache(supply.cacheDir, supply.cacheBytes);
  cache.then(
    (c) => log('tile-cache', { dir: supply.cacheDir, maxBytes: supply.cacheBytes, ...c.usage() }),
    (e: unknown) => log('tile-cache-off', { dir: supply.cacheDir, error: (e as Error).message }),
  );
  return patiently(createPackTileSource({ packListUrl: LIST_URL, fetch: fetchWithList(supply.list), cache, now: () => Date.now(), timeoutMs: REQUEST_TIMEOUT_MS, minBytesPerSecond: 1024 * 1024, sliceCacheBytes: SLICE_CACHE_BYTES }), { now, log });
}
