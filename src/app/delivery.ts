/**
 * THE CLIENT'S SIDE OF DELIVERY: where this page reads its baked data from.
 *
 * A page is told one thing, the endpoint document (`/endpoints.json`: `{ v, build, gate[], api[], pub[],
 * bootPack }`), and nothing of a server is compiled in. From it:
 *
 *   - THE PACK LIST: `<api candidate>/packs.json`, the first candidate of the document that answers it. The page
 *     then reads every tile and every file of a set from content-addressed packs (`createPackTileSource`,
 *     src/terrain/packSource.ts, with the origin-private cache in front: what a visit has read the next one has):
 *     THE PAGE'S ONE READER
 *     (src/render/terrain/sharedReader.ts: a worker) for the height authority and the bridge, and the same
 *     description (`TileSourceSpec`) for the terrain feature and its workers, which names the same reader, so
 *     that what is drawn and what is collided with are the same bytes, read once.
 *   - THE BOOT PACK (`bootPack: { url, hash, bytes }`): fetched once, checked against its length and its
 *     SHA-256, and handed to the pack source, which answers what it holds from memory. It saves time and holds nothing
 *     that the packs do not: a start goes on without one that is refused or of which nothing comes.
 *   - THE DEV SERVER'S PAGE does not ask (boot.ts: `import.meta.env.DEV`; `&endpoints=1` asks, for a stack that
 *     serves its page with `--page=dev`): it has the plain tile tree, and without a stack its `/endpoints.json` is a
 *     404 that every console would show. A built page always asks: a deployment's shell role serves the document.
 *   - NO ENDPOINT DOCUMENT (a built page on a server that has none answers 404), or a document none of whose API
 *     candidates serves a pack list (the combined shape of the local stack today: the game role has no
 *     `/packs.json` yet): the plain files under `/tiles`, as the dev server serves them. `reason` says which,
 *     the console says it once, and a page that has neither says both in its fatal word.
 *
 * THE FILE-SET BRIDGE (`bridgeFileSets`). Three features still read by URL what a deployment serves only as
 * packs: the sky (`/sky/manifest.json`, the star catalogue, the six Milky Way faces), the cloud layer and the
 * light probe (`/tiles/index.json`, `/tiles/<set>/manifest.json`, `/tiles/<set>/globals/<file>`). Until they
 * read file sets themselves (theirs to do, with the low mips first), this
 * page answers exactly those addresses from the pack source (`file(set, path)`), so that the production page
 * draws the same sky and the same clouds as the dev server's. It serves the page's own origin, GET only, the
 * two prefixes named in `BRIDGED`, and nothing when the page reads plain files. Every answer is counted
 * (`report().bridge`): the megabytes each of those features costs a first visit are read from there.
 */
import { parseEndpointDocument, type EndpointDocument } from '@/client/endpoints';
import type { PackList, TileManifest, TileSource, TileSourceSpec } from '@/core/contracts/terrain';
import type { TileKey } from '@/core/geo/cubeSphere';
import { askAgain, OutOfReach, refusal } from '@/core/patience';
import { sharedPackReader } from '@/render/terrain/sharedReader';
import { createFetchTileSource } from '@/terrain';
import { opfsAvailable } from '@/terrain/opfsCache';
import type { PackSpec } from '@/terrain/packReader';
import { createPackTileSource, type PackSourceStats, type PackTileSource } from '@/terrain/packSource';
import { untilReached } from '@/terrain/patience';
import { ENDPOINTS_URL } from './deliveryAhead';
import { fetchInPieces, type FileStore } from './load/pieces';
import type { LoadQueue } from './load/queue';

export { ENDPOINTS_URL };
/** The plain tile tree of a page without packs (tools/server/dataPlugin.ts). */
export const PLAIN_TILES_URL = '/tiles';
/** The origin-private cache of pack bytes, bytes: a session reads some 500 MB, a flight to another body and back about three times that. */
export const PACK_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
/** The address prefixes the bridge answers, and the set a path under each is read from (`null`: the path's first segment names the set). */
export const BRIDGED: readonly { prefix: string; set: string | null }[] = [
  { prefix: '/sky/', set: 'sky' },
  { prefix: '/tiles/', set: null },
];

/**
 * WHAT WAITS UNTIL THE PAGE LETS IT HAVE THE LINK (a page with a menu; arrivals.ts decides when): files that the features
 * ask for of themselves and draw a smaller copy, or nothing that shows, without. From then on each has its turns in the
 * page's queue, behind everything a player needs. By group, the addresses and how many are read at once: each is held whole
 * until it is decoded.
 */
export const HELD = {
  /** The materials of the grounds, which are drawn in their photographs' colours without. */
  ground: { test: /^\/assets\/terrain\/[^/]+\/[^/]+\.webp$/, atOnce: 6 },
  /** The crafts' and the pads' full maps; the reduced copies beside them are not held. */
  maps: { test: /^\/assets\/vehicle\/[^/]+\.(?:png|webp|jpg|ktx2)$/, atOnce: 4 },
  /** The clouds' full cover; the reduced one is drawn until it is in. */
  clouds: { test: /^\/tiles\/[^/]+\/globals\/cloudCoverage\.[a-z0-9]+$/, atOnce: 1 },
  /** The Milky Way's faces, which show nothing on a sunlit planet. */
  milkyWay: { test: /^\/sky\/milkyway-/, atOnce: 2 },
} as const;
export type HeldGroup = keyof typeof HELD;

/** Whoever answers a held address: the page's reader, which has the line's room itself, or the platform's `fetch`. */
type Answerer = { read(): Promise<Response> } | { fetch(init: RequestInit): Promise<Response> };

interface Gate {
  /** Resolves when nothing of the group is waiting or under way. */
  open(): Promise<void>;
  send(pathname: string, from: Answerer): Promise<Response>;
}

/** Keeps what is handed to it until it is opened, then sends it through the queue in that order, `atOnce` at a time. */
function heldGate(atOnce: number, queue: LoadQueue, kept: Promise<FileStore | null>): Gate {
  let isOpen = false;
  let next = 0;
  let out = 0;
  const waiting: (() => void)[] = [];
  let emptied: (() => void)[] = [];
  const pump = (): void => {
    while (isOpen && out < atOnce && waiting.length > 0) {
      out++;
      waiting.shift()!();
    }
    if (!isOpen || out > 0 || waiting.length > 0) return;
    for (const done of emptied) done();
    emptied = [];
  };
  return {
    open() {
      isOpen = true;
      return new Promise((resolve) => {
        emptied.push(resolve);
        pump();
      });
    },
    async send(pathname, from) {
      const by = next++;
      await new Promise<void>((go) => {
        waiting.push(go);
        pump();
      });
      try {
        const key = `${pathname}#${by}`;
        if ('fetch' in from) return await fetchInPieces(queue, { path: pathname, key, lane: 'better', by, ask: from.fetch, kept: await kept });
        return await queue.ask({ key, lane: 'better', by, bytes: 0, part: true, elsewhere: true, run: () => from.read() });
      } finally {
        out--;
        pump();
      }
    },
  };
}

type FetchFn = typeof fetch;

export interface DeliveryReport {
  kind: 'pack' | 'fetch';
  /** Why the page reads plain files (null on packs). */
  reason: string | null;
  /** The build the endpoint document names; null without a document. */
  build: string | null;
  packListUrl: string | null;
  /** The origin-private cache is in front of the network. */
  cache: boolean;
  /** The boot pack as fetched and checked: its bytes and the time from the request to the check's end, ms (`packs.fromBoot` counts the reads it answered). */
  bootPack: { bytes: number; ms: number } | null;
  /**
   * The page's ONE reader of packs (the height authority, the bridge, the terrain feature and its workers),
   * its counters as this page last heard them (`Delivery.readStats()` asks for them
   * now); null on plain files.
   */
  packs: PackSourceStats | null;
  /** 'reader': the page's shared reader worker; 'own': a source of this thread's (a page whose workers cannot be started); null on plain files. */
  reader: 'reader' | 'own' | null;
  /** What the bridge answered, per prefix: requests, bytes, and the largest files by address. */
  bridge: { prefix: string; requests: number; bytes: number; notFound: number }[];
  bridgedFiles: { url: string; bytes: number; ms: number }[];
  /** What the height authority asked of its source, and what it has been answered (the status line's count). */
  heights: { asked: number; answered: number; bytes: number };
}

export interface Delivery {
  readonly kind: 'pack' | 'fetch';
  /** The description handed to the terrain feature (and by it to its workers). */
  readonly spec: TileSourceSpec;
  /** The height authority's source: the same description, made here, counted (`heights`). */
  readonly source: TileSource;
  /** The same source uncounted, for whoever reads tiles that are not the height authority's (the calibration's data, calibration.ts). */
  readonly files: TileSource;
  readonly endpoints: EndpointDocument | null;
  readonly reason: string | null;
  /** What was asked of `source` and what it has answered, live (tiles and files; the bytes answered). */
  readonly heights: Readonly<DeliveryReport['heights']>;
  /** The boot pack as it arrives, live: bytes received of its total; `done` at once on a page that takes none. */
  readonly boot: Readonly<{ received: number; total: number; done: boolean }>;
  /**
   * Ask for the boot pack now (once; every read of `source` and of the bridge asks too and waits for it). The boot
   * calls it when the title is on the page: the pack is with the reader BEFORE the terrain feature starts its
   * workers, which then read from it what it holds. Resolves without it when it is not to be had. Rejects with the pack's
   * word when it is not the stated one.
   */
  begin(): Promise<void>;
  /** A held group (`HELD`, a page made with a `queue`) has its turns from now on. Resolves when none of it is waiting or under way; at once on any other page. */
  let(group: HeldGroup): Promise<void>;
  /** The bake of a tile set this page reads (its manifest's content hash), known before any of its data is in. */
  bakeOf(tileset: string): Promise<string | null>;
  /** The reader's counters asked for now (a worker's requests: no network panel of the page shows them); null on plain files. */
  readStats(): Promise<PackSourceStats | null>;
  /** The reader keeps so many bytes of recent reads from now on. */
  keepInMemory(bytes: number): void;
  report(): DeliveryReport;
  /** Take the bridge away (the page's `fetch` is the platform's again). */
  dispose(): void;
}

export interface DeliveryOptions {
  /** The platform's `fetch` (a test's handler). */
  fetch: FetchFn;
  /** The page's address: relative addresses of the document resolve against it. */
  pageUrl: string;
  /**
   * False: the endpoint document is not asked for, and the page reads plain tile files. The dev server's page
   * says this (boot.ts): without a stack it has no document, and asking would be a 404 in every console.
   */
  askEndpoints?: boolean;
  /** False: no boot pack is fetched (`&bootpack=0`: what the pack costs and saves is measured with and without). */
  bootPack?: boolean;
  /** False: no origin-private cache (`&packcache=0`). */
  cache?: boolean;
  /**
   * The page's queue (the menu path): the addresses of `HELD` are answered after `let(group)` and in their turn, and the reader
   * keeps to the queue's room on the line. Absent: at once (the direct path waits for the sky's cube before its reveal).
   */
  queue?: LoadQueue;
  /** Where the held files of the page's own server are kept for the next visit. */
  kept?: Promise<FileStore | null>;
  /** Bytes the reader keeps on the disk (default `PACK_CACHE_BYTES`) and in its memory (default: its own choice). */
  cacheBytes?: number;
  memoryBytes?: number;
  /**
   * The page's reader of a pack description (default: `sharedPackReader` of src/render/terrain, the reader worker
   * the terrain feature and its tile workers read through); null where a page's workers cannot be started.
   */
  reader?: (spec: PackSpec) => (PackTileSource & { readStats?(): Promise<PackSourceStats> }) | null;
  /** The boot pack as it arrives (bytes received of its total; `done` when it is checked and in memory): the status line's step. */
  onBootPack?: (received: number, total: number, done: boolean) => void;
  /** SHA-256 of bytes as lower-case hex (default: the platform's `crypto.subtle`). */
  sha256?: (bytes: Uint8Array) => Promise<string>;
  /** A clock, ms (default `performance.now`). */
  now?: () => number;
  /** Where the bridge is installed (default `globalThis`); a test hands its own object. */
  scope?: { fetch: FetchFn };
  /** Said once, in the player's console: which path the page reads from. */
  log?: (line: string) => void;
}

const subtleSha256 = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** The endpoint document of this page; null when the page serves none (404). Any other answer that is not the document is an error. */
export async function readEndpointDocument(fetchFn: FetchFn, url: string): Promise<EndpointDocument | null> {
  const cut = (e: unknown): never => {
    throw new OutOfReach(`the endpoint document ${url} did not arrive: ${(e as Error).message}`);
  };
  const res = await fetchFn(url, { cache: 'no-cache' }).catch(cut);
  if (res.status === 404) return null;
  if (!res.ok) throw refusal(`the endpoint document ${url}`, res);
  return parseEndpointDocument(JSON.parse(await res.text().catch(cut)));
}

/**
 * The first API candidate of the document that serves a pack list; null when each of them says that it has none (`tried` says which
 * were asked). A candidate that gives no answer has not said so: `OutOfReach`, for whoever asks to ask again.
 */
export async function findPackList(fetchFn: FetchFn, doc: EndpointDocument, pageUrl: string): Promise<{ url: string | null; tried: string[]; bakes: Record<string, string | null> }> {
  const tried: string[] = [];
  let silent: Error | null = null;
  for (const base of doc.api) {
    const url = new URL('/packs.json', new URL(base, pageUrl)).href;
    tried.push(url);
    try {
      const res = await fetchFn(url, { cache: 'no-cache' });
      if (res.ok) {
        const { sets } = (await res.json()) as Partial<Pick<PackList, 'sets'>>;
        return { url, tried, bakes: Object.fromEntries(Object.entries(sets ?? {}).map(([id, s]) => [id, s.contentHash])) };
      }
      if (res.status !== 404) silent ??= refusal(`the pack list ${url}`, res);
    } catch (e) {
      // A candidate that cannot be reached is followed by the next one (the document's order).
      silent ??= new OutOfReach(`the pack list ${url} did not arrive: ${(e as Error).message}`);
    }
  }
  if (silent) throw silent;
  return { url: null, tried, bakes: {} };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The server of the boot pack does not give it. */
class NotGiven extends Error {}
/** So long without a new byte of the boot pack nobody waits for it any more, ms. */
const BOOT_SILENCE_MS = 15_000;

/** The boot pack's bytes, checked against the length and the hash the endpoint document states. */
export async function fetchBootPack(
  fetchFn: FetchFn,
  pack: EndpointDocument['bootPack'],
  pageUrl: string,
  sha256: (bytes: Uint8Array) => Promise<string>,
  onProgress?: (received: number) => void,
): Promise<Uint8Array> {
  const url = new URL(pack.url, pageUrl).href;
  const cut = (e: unknown): never => {
    throw new OutOfReach(`the boot pack ${url} did not arrive: ${(e as Error).message}`);
  };
  const res = await fetchFn(url).catch(cut);
  // (A server whose limits this page has used up has nothing else for it either: that stays the last word.)
  if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new NotGiven(`the boot pack ${url} answered HTTP ${res.status}`);
  if (!res.ok) throw refusal(`the boot pack ${url}`, res);
  let bytes: Uint8Array;
  const reader = res.body?.getReader();
  if (reader) {
    // Read as it arrives: the status line counts the bytes.
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read().catch(cut);
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(received);
    }
    bytes = new Uint8Array(received);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.byteLength;
    }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer().catch(cut));
    onProgress?.(bytes.byteLength);
  }
  if (bytes.byteLength !== pack.bytes) throw new Error(`the boot pack ${url} is ${bytes.byteLength} bytes; the endpoint document states ${pack.bytes}`);
  const hash = await sha256(bytes);
  if (!hash.startsWith(pack.hash)) throw new Error(`the boot pack ${url} does not have the hash the endpoint document states (${pack.hash}; its SHA-256 begins ${hash.slice(0, pack.hash.length)})`);
  return bytes;
}

const MIME: Record<string, string> = { json: 'application/json', png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg' };

/**
 * Answer the bridged addresses of `scope.fetch` from the pack source. Returns the counters and the function that
 * takes the bridge away.
 */
export function bridgeFileSets(
  scope: { fetch: FetchFn },
  packs: Pick<PackTileSource, 'file' | 'sets'>,
  pageUrl: string,
  now: () => number,
  /** The gate an address waits at, whoever answers it; null: none. */
  gateOf: (pathname: string) => Pick<Gate, 'send'> | null = () => null,
): { counts: DeliveryReport['bridge']; files: DeliveryReport['bridgedFiles']; remove(): void } {
  const platform = scope.fetch;
  const origin = new URL(pageUrl).origin;
  const counts = BRIDGED.map((b) => ({ prefix: b.prefix, requests: 0, bytes: 0, notFound: 0 }));
  const files: DeliveryReport['bridgedFiles'] = [];
  const answer = async (at: number, set: string, rel: string, url: string): Promise<Response> => {
    const count = counts[at]!;
    count.requests++;
    const t0 = now();
    try {
      // The listing of the baked tile sets (the dev server generates it): here, the sets the pack list offers.
      const bytes = set === 'index.json' && rel === '' ? new TextEncoder().encode(JSON.stringify({ tilesets: await packs.sets() })) : await packs.file(set, rel);
      count.bytes += bytes.byteLength;
      files.push({ url, bytes: bytes.byteLength, ms: now() - t0 });
      const ext = /\.([a-z0-9]+)$/i.exec(rel === '' ? set : rel)?.[1]?.toLowerCase() ?? '';
      return new Response(bytes as BodyInit, { status: 200, headers: { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Length': String(bytes.byteLength) } });
    } catch (e) {
      // What the packs do not hold is not there: the answer a server gives for a file it does not have, with the reason.
      count.notFound++;
      return new Response(e instanceof Error ? e.message : String(e), { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  };
  const bridged: FetchFn = (input, init) => {
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL | null = null;
    try {
      url = new URL(raw, pageUrl);
    } catch {
      url = null;
    }
    if (url && method === 'GET' && url.origin === origin) {
      for (let i = 0; i < BRIDGED.length; i++) {
        const b = BRIDGED[i]!;
        if (!url.pathname.startsWith(b.prefix)) continue;
        const rest = decodeURIComponent(url.pathname.slice(b.prefix.length));
        const pathname = url.pathname;
        const slash = rest.indexOf('/');
        const read = (): Promise<Response> => (b.set !== null ? answer(i, b.set, rest, pathname) : answer(i, slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? '' : rest.slice(slash + 1), pathname));
        return gateOf(pathname)?.send(pathname, { read }) ?? read();
      }
      const gate = gateOf(url.pathname);
      if (gate) return gate.send(url.pathname, { fetch: (more) => platform.call(scope, input, { ...init, ...more, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...Object.fromEntries(new Headers(more.headers)) } }) });
    }
    return platform.call(scope, input, init);
  };
  scope.fetch = bridged;
  return {
    counts,
    files,
    remove() {
      if (scope.fetch === bridged) scope.fetch = platform;
    },
  };
}

/** A tile source with what was asked of it and what it has answered counted (the height authority's progress on the status line). */
function counted(source: TileSource, heights: DeliveryReport['heights']): TileSource {
  const count = <T extends Uint8Array | null>(p: Promise<T>): Promise<T> => {
    heights.asked++;
    return p.then((bytes) => {
      heights.answered++;
      heights.bytes += bytes?.byteLength ?? 0;
      return bytes;
    });
  };
  return {
    manifest: (tileset: string): Promise<TileManifest> => source.manifest(tileset),
    tile: (tileset: string, layer: string, key: TileKey, first?: boolean) => count(source.tile(tileset, layer, key, first)),
    file: (tileset: string, relPath: string) => count(source.file(tileset, relPath)),
  };
}

/** Decide where this page reads its baked data from, and make the height authority's source. */
export async function resolveDelivery(o: DeliveryOptions): Promise<Delivery> {
  const now = o.now ?? (() => performance.now());
  const log = o.log ?? ((line: string) => console.info(line));
  const heights: DeliveryReport['heights'] = { asked: 0, answered: 0, bytes: 0 };
  const plain = (endpoints: EndpointDocument | null, reason: string): Delivery => {
    log(`[app] delivery: plain tile files under ${PLAIN_TILES_URL} (${reason})`);
    const spec: TileSourceSpec = { kind: 'fetch', baseUrl: PLAIN_TILES_URL };
    const files = createFetchTileSource(PLAIN_TILES_URL);
    return {
      kind: 'fetch',
      spec,
      source: counted(files, heights),
      files,
      endpoints,
      reason,
      heights,
      boot: { received: 0, total: 0, done: true },
      begin: () => Promise.resolve(),
      let: () => Promise.resolve(),
      bakeOf: async (tileset) => (await files.manifest(tileset)).contentHash,
      readStats: () => Promise.resolve(null),
      keepInMemory: () => undefined,
      report: () => ({ kind: 'fetch', reason, build: endpoints?.build ?? null, packListUrl: null, cache: false, bootPack: null, packs: null, reader: null, bridge: [], bridgedFiles: [], heights: { ...heights } }),
      dispose: () => undefined,
    };
  };

  if (o.askEndpoints === false) return plain(null, 'the dev server serves plain tile files, and its endpoint document was not asked for (&endpoints=1 asks)');
  // (A start waits for a server that is waking up or a line that dropped a request: the plain files are a development server's.)
  const patiently = <T,>(ask: () => Promise<T>): Promise<T> => askAgain(ask, sleep, (e) => e instanceof OutOfReach);
  const endpoints = await patiently(() => readEndpointDocument(o.fetch, new URL(ENDPOINTS_URL, o.pageUrl).href));
  if (!endpoints) return plain(null, 'this page serves no endpoint document');
  const list = await patiently(() => findPackList(o.fetch, endpoints, o.pageUrl));
  if (list.url === null) return plain(endpoints, `the endpoint document names no address that serves a pack list: asked ${list.tried.join(', ') || 'none (its "api" list is empty)'}`);

  const cache = (o.cache ?? true) && opfsAvailable();
  const spec: TileSourceSpec = { kind: 'pack', packListUrl: list.url, cache: cache ? { kind: 'opfs', maxBytes: o.cacheBytes ?? PACK_CACHE_BYTES } : null, ...(o.memoryBytes !== undefined ? { memoryBytes: o.memoryBytes } : {}) };
  // ONE READER FOR THE PAGE: the same description the terrain feature gets
  // names the same reader worker, so the height authority, the bridge, the feature and its tile workers read
  // every byte range once, the boot pack handed over here answers all of them, and the reader is the
  // origin-private cache's one writer (what the terrain reads is kept for the next visit). A page whose workers
  // cannot be started reads through a source of this thread's, without the cache, and says so.
  const shared = (o.reader ?? sharedPackReader)({ packListUrl: list.url, cache: spec.cache ?? null, ...(spec.memoryBytes !== undefined ? { memoryBytes: spec.memoryBytes } : {}) });
  const packs: PackTileSource & { readStats?(): Promise<PackSourceStats> } = shared ?? untilReached(createPackTileSource({ packListUrl: list.url, cache: null }), sleep);
  if (!shared) log('[app] delivery: no reader worker on this page; the packs are read on the main thread, without the origin-private cache');
  const wantBoot = o.bootPack ?? true;
  const boot = { received: 0, total: wantBoot ? endpoints.bootPack.bytes : 0, done: !wantBoot };
  let bootPack: DeliveryReport['bootPack'] = null;
  // THE BOOT PACK IS ASKED FOR BY `begin()`, not here: this function is awaited before the title (it is two small
  // requests), and the pack's megabytes must not share the link with the program's last files and the
  // definitions. The boot calls `begin()` when the title is on the page; every read of the source and of the
  // bridge calls it too and waits for it, so nothing the pack holds is read twice.
  let begun: Promise<void> | null = null;
  const bootOver = (): void => {
    boot.done = true;
    o.onBootPack?.(boot.received, boot.total, true);
  };
  const withoutBoot = (why: string): void => {
    if (boot.done) return;
    bootOver();
    log(`[app] delivery: ${why}: the page goes on without it and reads the packs themselves`);
  };
  const takeBoot = async (): Promise<void> => {
    const t0 = now();
    o.onBootPack?.(0, boot.total, false);
    const read = (): Promise<Uint8Array> =>
      fetchBootPack(o.fetch, endpoints.bootPack, o.pageUrl, o.sha256 ?? subtleSha256, (n) => {
        boot.received = n;
        if (!boot.done) o.onBootPack?.(n, boot.total, false);
      });
    try {
      const bytes = await askAgain(read, sleep, (e) => e instanceof OutOfReach && !boot.done);
      packs.addBootPack(bytes);
      bootPack = { bytes: bytes.byteLength, ms: now() - t0 };
      bootOver();
      log(`[app] delivery: the boot pack, ${(bootPack.bytes / 1e6).toFixed(1)} MB in ${(bootPack.ms / 1000).toFixed(2)} s`);
    } catch (e) {
      if (!(e instanceof NotGiven)) throw e;
      withoutBoot(e.message);
    }
  };
  /** Nothing of the pack comes. (What is under way all the same is taken when it is in.) */
  const bootSilent = async (): Promise<void> => {
    for (let had = -1; had !== boot.received; ) {
      had = boot.received;
      await sleep(BOOT_SILENCE_MS);
    }
    withoutBoot(`nothing of the boot pack has come for ${BOOT_SILENCE_MS / 1000} s`);
  };
  const begin = (): Promise<void> => (begun ??= wantBoot ? Promise.race([takeBoot(), bootSilent()]) : Promise.resolve());
  const gated: TileSource & Pick<PackTileSource, 'sets'> = {
    manifest: (tileset) => begin().then(() => packs.manifest(tileset)),
    tile: (tileset, layer, key, first) => begin().then(() => packs.tile(tileset, layer, key, first)),
    file: (tileset, relPath) => begin().then(() => packs.file(tileset, relPath)),
    sets: () => packs.sets(),
  };
  const readStats = (): Promise<PackSourceStats> => (packs.readStats ? packs.readStats() : Promise.resolve(packs.stats()));
  const { queue } = o;
  queue?.carrier({
    allow: (onWay) => packs.limit({ onWay }),
    read: async () => {
      const s = await readStats();
      return { received: Object.values(s.bytesReceived).reduce((a, b) => a + b, 0), onWay: s.onWay };
    },
  });
  const groups = queue ? (Object.keys(HELD) as HeldGroup[]) : [];
  const gates = new Map(queue ? groups.map((g) => [g, heldGate(HELD[g].atOnce, queue, o.kept ?? Promise.resolve(null))]) : []);
  const bridge = bridgeFileSets(o.scope ?? (globalThis as { fetch: FetchFn }), gated, o.pageUrl, now, (pathname) => gates.get(groups.find((g) => HELD[g].test.test(pathname))!) ?? null);
  log(`[app] delivery: packs from ${list.url}${cache ? ', cached in the origin-private file system' : ''}${wantBoot ? '' : ', no boot pack'}`);
  return {
    kind: 'pack',
    spec,
    source: counted(gated, heights),
    files: gated,
    endpoints,
    reason: null,
    heights,
    boot,
    begin,
    let: (group) => gates.get(group)?.open() ?? Promise.resolve(),
    bakeOf: (tileset) => Promise.resolve(list.bakes[tileset] ?? null),
    readStats,
    keepInMemory: (bytes) => packs.limit({ memory: bytes }),
    report: () => ({
      kind: 'pack',
      reason: null,
      build: endpoints.build,
      packListUrl: list.url,
      cache,
      bootPack,
      packs: packs.stats(),
      reader: shared ? 'reader' : 'own',
      bridge: bridge.counts.map((c) => ({ ...c })),
      bridgedFiles: bridge.files.map((f) => ({ ...f })),
      heights: { ...heights },
    }),
    dispose: () => bridge.remove(),
  };
}
