/**
 * What the service worker keeps and what it answers (sw.ts gives it the browser's own parts). The page comes from the network
 * whenever that is quick, everything whose name holds its hash from here first, and all else is the network's business.
 *
 * A BUILD IS KEPT WHOLE OR NOT AT ALL: its page and all that its menu needs lie in one cache, filled before the worker counts
 * as installed. So the page that opens without a network never names a file that is not here.
 *
 * WHICH BUILD IS UP is the server's word alone: a build that was here before may be an old page the edge still holds, or the
 * one the operator has gone back to.
 */

/** The build a worker was made with (tools/server/swPlugin.ts). */
export interface KeptBuild {
  /** As the build's page names it (`BUILD_META`): one that names another belongs to another build, also when it runs the same program. */
  hash: string;
  /** Hashed files the menu needs. */
  start: string[];
  /** Files the menu needs whose names say nothing of their contents. */
  beside: string[];
}

export interface KeeperParts {
  build: KeptBuild;
  origin: string;
  caches: Pick<CacheStorage, 'open' | 'keys' | 'delete' | 'match'>;
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
  wait(ms: number): Promise<void>;
  now(): number;
  /** The first half of the SHA-256, as packs are named. */
  hash(bytes: ArrayBuffer): Promise<string>;
  /** Most bytes of packs. */
  packBytes: number;
}

export interface Keeper {
  /** Keep this build; rejects when a file did not come or another build is up by now (the browser tries again at a later visit). */
  install(): Promise<void>;
  /** Forget every build but this one and the one before it, whose pages may still be open. */
  activate(): Promise<void>;
  /** A page too old for the server loads anew now: it is given this worker's page, not one the edge still holds. */
  openNext(): void;
  /** Null: not a request this worker answers. `later`: work that may outlive the answer. */
  answer(request: Request, preload: Promise<Response | undefined> | undefined, later: (work: Promise<unknown>) => void): Promise<Response> | null;
}

/** The meta element of a built page that names its build. */
export const BUILD_META = 'fto-build';

const BUILDS = 'fto-build-';
const PACKS = 'fto-packs';
/** (Never held by the edge: whoever asks for it hears from the server.) */
const PAGE = '/index.html';
/** The network has this long to bring the page, and the server as long again to say which build is up, ms. */
const PAGE_MS = 1000;
/** From that word to the page's request, ms. */
const OPEN_MS = 10_000;

const HASHED = /^\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/;
const PACK = /^\/pack\/([0-9a-f]{32})\.pack$/;
const REFRESHED = /^\/(icons\/|manifest\.webmanifest$)/;
/** (What an answer varies by is how it was compressed, and that is undone here.) */
const BY_ADDRESS: CacheQueryOptions = { ignoreVary: true };

const buildOf = (page: string): string | null => new RegExp(`<meta name="${BUILD_META}" content="([^"]+)"`).exec(page)?.[1] ?? null;

export function createKeeper(o: KeeperParts): Keeper {
  const own = BUILDS + o.build.hash;
  const beside = new Set(o.build.beside);
  let openAt = -Infinity;
  /** Packs moved to the young end of their cache by this worker already. */
  const used = new Set<string>();
  let pruning: Promise<void> = Promise.resolve();

  /** (A browser that is out of room gives the packs' back: they are the most, and the least missed.) */
  const put = async (name: string, address: string, response: Response): Promise<void> => {
    const again = response.clone();
    try {
      await (await o.caches.open(name)).put(address, response);
    } catch {
      await o.caches.delete(PACKS);
      if (name !== PACKS) await (await o.caches.open(name)).put(address, again);
    }
  };

  const fetched = async (address: string, init?: RequestInit): Promise<Response> => {
    const res = await o.fetch(address, init);
    if (!res.ok) throw new Error(`${address} answered ${res.status}`);
    return res;
  };

  /** The stored page; `marked`: it says of itself that it did not come from the network, so that it waits for one before it loads the game. */
  const ownPage = async (marked: boolean): Promise<Response | null> => {
    const kept = await (await o.caches.open(own)).match(PAGE, BY_ADDRESS);
    if (!kept) return null;
    const text = await kept.text();
    return new Response(marked ? text.replace('<html', '<html data-kept') : text, { headers: kept.headers });
  };
  const keepPage = async (res: Response): Promise<void> => {
    const text = await res.text();
    if (buildOf(text) !== o.build.hash) return;
    const headers = new Headers(res.headers);
    for (const name of ['content-encoding', 'content-length', 'etag']) headers.delete(name);
    await put(own, PAGE, new Response(text, { headers }));
  };

  const wasBefore = async (page: string): Promise<boolean> => {
    const builds = (await o.caches.keys()).filter((name) => name.startsWith(BUILDS));
    return builds.slice(0, builds.indexOf(own)).includes(`${BUILDS}${buildOf(page)}`);
  };
  /** What `work` brings in time, or null. */
  const inTime = (work: Promise<Response>): Promise<Response | null> => Promise.race([work.catch(() => null), o.wait(PAGE_MS).then(() => null)]);

  const page = async (request: Request, preload: Promise<Response | undefined> | undefined, later: (work: Promise<unknown>) => void): Promise<Response> => {
    if (o.now() - openAt < OPEN_MS) {
      openAt = -Infinity;
      const mine = await ownPage(false);
      if (mine) return mine;
    }
    const network = (async () => (await preload) ?? (await o.fetch(request)))();
    let up = await inTime(network);
    if (!up || up.status >= 500) return (await ownPage(true)) ?? network;
    if (up.status !== 200) return up;
    if (await wasBefore(await up.clone().text())) up = (await inTime(fetched(PAGE, { cache: 'no-cache' }))) ?? up;
    later(keepPage(up.clone()).catch(() => undefined));
    return up;
  };

  const hashed = async (request: Request, address: string, later: (work: Promise<unknown>) => void): Promise<Response> => {
    const mine = await (await o.caches.open(own)).match(address, BY_ADDRESS);
    if (mine) return mine;
    // (Kept by the build before: what did not change moves on to this one's, before that one is forgotten.)
    const res = (await o.caches.match(address, BY_ADDRESS)) ?? (await o.fetch(request));
    if (res.status === 200) later(put(own, address, res.clone()).catch(() => undefined));
    return res;
  };

  /** The oldest go until the rest fits: a cache lists its entries in the order they were put there. */
  const prune = async (): Promise<void> => {
    const cache = await o.caches.open(PACKS);
    const packs = await Promise.all((await cache.keys()).map(async (key) => ({ key, bytes: Number((await cache.match(key, BY_ADDRESS))?.headers.get('content-length') ?? 0) })));
    let bytes = packs.reduce((a, p) => a + p.bytes, 0);
    for (const { key, bytes: its } of packs) {
      if (bytes <= o.packBytes) return;
      await cache.delete(key, BY_ADDRESS);
      bytes -= its;
    }
  };
  /** Kept only when its bytes are those its name says: under this name nothing else would ever be asked for again. */
  const keepPack = async (address: string, hash: string, res: Response): Promise<void> => {
    const bytes = await res.arrayBuffer();
    if ((await o.hash(bytes)) !== hash) return;
    const headers = new Headers(res.headers);
    headers.delete('content-encoding');
    headers.set('content-length', String(bytes.byteLength));
    await put(PACKS, address, new Response(bytes, { headers }));
    pruning = pruning.then(prune, prune);
    await pruning;
  };
  const pack = async (request: Request, address: string, hash: string, later: (work: Promise<unknown>) => void): Promise<Response> => {
    const cache = await o.caches.open(PACKS);
    const kept = await cache.match(address, BY_ADDRESS);
    const first = !used.has(hash);
    used.add(hash);
    if (kept) {
      if (first) {
        const young = kept.clone();
        later(cache.delete(address, BY_ADDRESS).then(() => put(PACKS, address, young)).catch(() => undefined));
      }
      return kept;
    }
    const res = await o.fetch(request);
    if (res.status === 200) later(keepPack(address, hash, res.clone()).catch(() => undefined));
    return res;
  };

  const refreshed = async (address: string, later: (work: Promise<unknown>) => void): Promise<Response> => {
    const kept = await o.caches.match(address, BY_ADDRESS);
    const news = fetched(address, { cache: 'no-cache' }).then(async (res) => {
      await put(own, address, res.clone()).catch(() => undefined);
      return res;
    });
    if (!kept) return news;
    later(news.catch(() => undefined));
    return kept;
  };

  return {
    async install() {
      const res = await fetched(PAGE, { cache: 'no-store' });
      const again = res.clone();
      if (buildOf(await res.text()) !== o.build.hash) throw new Error('another build is up by now');
      await Promise.all([
        ...o.build.start.map(async (address) => put(own, address, (await o.caches.match(address, BY_ADDRESS)) ?? (await fetched(address)))),
        ...o.build.beside.map(async (address) => put(own, address, await fetched(address, { cache: 'no-cache' }))),
      ]);
      await keepPage(again);
    },
    async activate() {
      const others = (await o.caches.keys()).filter((name) => name.startsWith(BUILDS) && name !== own);
      await Promise.all(others.slice(0, -1).map((name) => o.caches.delete(name)));
    },
    openNext() {
      openAt = o.now();
    },
    answer(request, preload, later) {
      const url = new URL(request.url);
      if (request.method !== 'GET' || url.origin !== o.origin || request.headers.has('range')) return null;
      const { pathname } = url;
      if (request.mode === 'navigate') return pathname === '/' || pathname === PAGE ? page(request, preload, later) : null;
      if (url.search !== '') return null;
      if (beside.has(pathname) || REFRESHED.test(pathname)) return refreshed(pathname, later);
      if (HASHED.test(pathname)) return hashed(request, pathname, later);
      const hash = PACK.exec(pathname)?.[1];
      return hash === undefined ? null : pack(request, pathname, hash, later);
    },
  };
}
