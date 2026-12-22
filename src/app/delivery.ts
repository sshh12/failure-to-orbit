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
 *     SHA-256, and handed to the pack source, which answers what it holds from memory.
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
import type { TileManifest, TileSource, TileSourceSpec } from '@/core/contracts/terrain';
import type { TileKey } from '@/core/geo/cubeSphere';
import { sharedPackReader } from '@/render/terrain/sharedReader';
import { createFetchTileSource } from '@/terrain';
import { opfsAvailable } from '@/terrain/opfsCache';
import type { PackSpec } from '@/terrain/packReader';
import { createPackTileSource, type PackSourceStats, type PackTileSource } from '@/terrain/packSource';
import { askAgain, OutOfReach, untilReached } from '@/terrain/patience';
import { ENDPOINTS_URL } from './deliveryAhead';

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
 * WHAT THE BRIDGE HOLDS BACK ON A PAGE THAT OFFERS ITS KEY BEFORE IT IS NEEDED (the menu path; request
 * app-integration-26, item 4, and the lead's T3: nothing waits without need): the Milky Way's six faces, 134.5 MB
 * that the sky asks for in one go at its start and that nothing shows on the title's sunlit planet. Asked for
 * with the rest they shared the link with what the first frame and the title's key wait for (run c8). The
 * bridge answers them when the page says `release()` (the key is offered and the home body's heights are in).
 * It goes with the bridge, when the sky reads its stages itself.
 */
export const HELD_BACK: readonly RegExp[] = [/^\/sky\/milkyway-/];

/**
 * WHAT WAITS FOR THE HERO ON A PAGE WITH A MENU: THE FULL MAPS of the crafts and the pads (public/assets/vehicle/*,
 * 95 MB: seconds of the link). Their reduced copies (`/assets/vehicle/coarse/`) are not held: they are the hero's,
 * and the mesh store asks them first. The bridge sends the held addresses while the page says `fullMaps(true)` (the
 * turntable's craft drawn on its ground, or a flight, and never on the way to a pad, whose ground needs the link:
 * game.ts); the store shows the reduced copies meanwhile and refines in place when they are in.
 */
export const HELD_FOR_HERO: readonly RegExp[] = [/^\/assets\/vehicle\/[^/]+\.(?:png|webp|jpg|ktx2)$/];
/** Full maps on the link at once: what a flight to a pad finds under way when it sets off is over in a moment. */
const MAPS_AT_ONCE = 4;

/** Sends what is handed to it in order, `atOnce` answers under way at a time, and nothing new while it is shut. */
function pacedGate(atOnce: number): { set(open: boolean): void; send(ask: () => Promise<Response>): Promise<Response> } {
  let open = false;
  let out = 0;
  const waiting: (() => void)[] = [];
  const pump = (): void => {
    while (open && out < atOnce && waiting.length > 0) {
      out++;
      waiting.shift()!();
    }
  };
  return {
    set(on) {
      open = on;
      pump();
    },
    async send(ask) {
      await new Promise<void>((go) => {
        waiting.push(go);
        pump();
      });
      try {
        // (Read to its end here: a place is free when the bytes are in, not when the answer begins.)
        const r = await ask();
        return new Response(await r.blob(), { status: r.status, statusText: r.statusText, headers: r.headers });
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
   * workers, which then read from it what it holds. Rejects with the pack's word when it is not the stated one.
   */
  begin(): Promise<void>;
  /** What the bridge held back (`HELD_BACK`, a page made with `holdBack`) is answered from now on; nothing to do on any other page. */
  release(): void;
  /** Whether the full maps (`HELD_FOR_HERO`, a page made with `holdBack`) may take the link now; nothing to do on any other page. */
  fullMaps(may: boolean): void;
  /** The reader's counters asked for now (a worker's requests: no network panel of the page shows them); null on plain files. */
  readStats(): Promise<PackSourceStats | null>;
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
   * True: the bridge answers the addresses of `HELD_BACK` only after `release()` and those of `HELD_FOR_HERO` only
   * while `fullMaps(true)` (the menu path, whose key is offered before they are needed). False or absent: at once
   * (the direct path waits for the sky's cube before its reveal).
   */
  holdBack?: boolean;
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
  const res = await fetchFn(url, { cache: 'no-cache' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the endpoint document ${url} answered HTTP ${res.status}`);
  return parseEndpointDocument(await res.json());
}

/** The first API candidate of the document that serves a pack list; null when none does (`tried` says which were asked). */
export async function findPackList(fetchFn: FetchFn, doc: EndpointDocument, pageUrl: string): Promise<{ url: string | null; tried: string[] }> {
  const tried: string[] = [];
  for (const base of doc.api) {
    const url = new URL('/packs.json', new URL(base, pageUrl)).href;
    tried.push(url);
    try {
      const res = await fetchFn(url, { cache: 'no-cache' });
      if (res.ok) return { url, tried };
    } catch {
      // A candidate that cannot be reached is followed by the next one (the document's order).
    }
  }
  return { url: null, tried };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A server that says to come back later than this has spent its day's allowance: the player is told, not kept waiting, s. */
const WAITED_OUT_S = 60;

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
  if (!res.ok) {
    const passes = (res.status >= 500 || res.status === 429) && Number(res.headers.get('retry-after') ?? 0) <= WAITED_OUT_S;
    throw new (passes ? OutOfReach : Error)(`the boot pack ${url} answered HTTP ${res.status}`);
  }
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
  /** Addresses answered only after `until` (the page's `release()`); absent: none is held. */
  held?: { test(pathname: string): boolean; until: Promise<void> },
  /** Addresses the bridge does not answer itself, handed to the platform when `send` lets them (the page's `fullMaps()`); absent: none. */
  passedLater?: { test(pathname: string): boolean; send(ask: () => Promise<Response>): Promise<Response> },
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
        return held && held.test(pathname) ? held.until.then(read) : read();
      }
      if (passedLater && passedLater.test(url.pathname)) return passedLater.send(() => platform.call(scope, input, init));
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
      release: () => undefined,
      fullMaps: () => undefined,
      readStats: () => Promise.resolve(null),
      report: () => ({ kind: 'fetch', reason, build: endpoints?.build ?? null, packListUrl: null, cache: false, bootPack: null, packs: null, reader: null, bridge: [], bridgedFiles: [], heights: { ...heights } }),
      dispose: () => undefined,
    };
  };

  if (o.askEndpoints === false) return plain(null, 'the dev server serves plain tile files, and its endpoint document was not asked for (&endpoints=1 asks)');
  const endpoints = await readEndpointDocument(o.fetch, new URL(ENDPOINTS_URL, o.pageUrl).href);
  if (!endpoints) return plain(null, 'this page serves no endpoint document');
  const list = await findPackList(o.fetch, endpoints, o.pageUrl);
  if (list.url === null) return plain(endpoints, `the endpoint document names no address that serves a pack list: asked ${list.tried.join(', ') || 'none (its "api" list is empty)'}`);

  const cache = (o.cache ?? true) && opfsAvailable();
  const spec: TileSourceSpec = { kind: 'pack', packListUrl: list.url, cache: cache ? { kind: 'opfs', maxBytes: PACK_CACHE_BYTES } : null };
  // ONE READER FOR THE PAGE: the same description the terrain feature gets
  // names the same reader worker, so the height authority, the bridge, the feature and its tile workers read
  // every byte range once, the boot pack handed over here answers all of them, and the reader is the
  // origin-private cache's one writer (what the terrain reads is kept for the next visit). A page whose workers
  // cannot be started reads through a source of this thread's, without the cache, and says so.
  const shared = (o.reader ?? sharedPackReader)({ packListUrl: list.url, cache: spec.cache ?? null });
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
  const begin = (): Promise<void> =>
    (begun ??= wantBoot
      ? (async () => {
          const t0 = now();
          o.onBootPack?.(0, boot.total, false);
          const read = (): Promise<Uint8Array> =>
            fetchBootPack(o.fetch, endpoints.bootPack, o.pageUrl, o.sha256 ?? subtleSha256, (n) => {
              boot.received = n;
              o.onBootPack?.(n, boot.total, false);
            });
          const bytes = await askAgain(read, sleep, (e) => e instanceof OutOfReach);
          packs.addBootPack(bytes);
          bootPack = { bytes: bytes.byteLength, ms: now() - t0 };
          boot.done = true;
          o.onBootPack?.(bytes.byteLength, boot.total, true);
          log(`[app] delivery: the boot pack, ${(bootPack.bytes / 1e6).toFixed(1)} MB in ${(bootPack.ms / 1000).toFixed(2)} s`);
        })()
      : Promise.resolve());
  const gated: TileSource & Pick<PackTileSource, 'sets'> = {
    manifest: (tileset) => begin().then(() => packs.manifest(tileset)),
    tile: (tileset, layer, key, first) => begin().then(() => packs.tile(tileset, layer, key, first)),
    file: (tileset, relPath) => begin().then(() => packs.file(tileset, relPath)),
    sets: () => packs.sets(),
  };
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  if (!o.holdBack) release();
  const maps = pacedGate(MAPS_AT_ONCE);
  const bridge = bridgeFileSets(
    o.scope ?? (globalThis as { fetch: FetchFn }),
    gated,
    o.pageUrl,
    now,
    { test: (pathname) => HELD_BACK.some((r) => r.test(pathname)), until: released },
    o.holdBack ? { test: (pathname) => HELD_FOR_HERO.some((r) => r.test(pathname)), send: maps.send } : undefined,
  );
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
    release: () => release(),
    fullMaps: (may) => maps.set(may),
    readStats: () => (packs.readStats ? packs.readStats() : Promise.resolve(packs.stats())),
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
