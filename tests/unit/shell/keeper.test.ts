/** What a return visit gets: from the network when it is quick, from the device otherwise, and never half of a build. */
import { beforeEach, describe, expect, it } from 'vitest';
import { BUILD_META, createKeeper, type Keeper, type KeptBuild } from '@/sw/keeper';
import { hashOf } from './pageHost';

const ORIGIN = 'https://page.example';

/** A browser's caches: each lists its entries in the order they were put there; `room`: the bytes it takes before it refuses. */
class Caches {
  readonly all = new Map<string, Map<string, { body: Uint8Array<ArrayBuffer>; headers: Headers }>>();
  room = Infinity;
  private bytes(): number {
    return [...this.all.values()].flatMap((c) => [...c.values()]).reduce((a, e) => a + e.body.length, 0);
  }
  private read(name: string, key: string): Response | undefined {
    const e = this.all.get(name)?.get(key);
    return e && new Response(e.body, { headers: e.headers });
  }
  // eslint-disable-next-line @typescript-eslint/require-await
  open = async (name: string): Promise<Cache> => {
    if (!this.all.has(name)) this.all.set(name, new Map());
    const at = (r: RequestInfo | URL): string => new URL(typeof r === 'string' ? r : (r as Request).url, ORIGIN).pathname;
    return {
      match: (r: RequestInfo) => Promise.resolve(this.read(name, at(r))),
      put: async (r: RequestInfo, res: Response) => {
        const body = new Uint8Array(await res.arrayBuffer());
        if (this.bytes() + body.length > this.room) throw new DOMException('full', 'QuotaExceededError');
        const entries = this.all.get(name) ?? this.all.set(name, new Map()).get(name)!;
        entries.delete(at(r));
        entries.set(at(r), { body, headers: new Headers(res.headers) });
      },
      delete: (r: RequestInfo) => Promise.resolve(this.all.get(name)?.delete(at(r)) ?? false),
      keys: () => Promise.resolve([...(this.all.get(name)?.keys() ?? [])].map((k) => new Request(ORIGIN + k))),
    } as unknown as Cache;
  };
  keys = (): Promise<string[]> => Promise.resolve([...this.all.keys()]);
  delete = (name: string): Promise<boolean> => Promise.resolve(this.all.delete(name));
  match = (r: RequestInfo | URL): Promise<Response | undefined> => {
    const key = new URL(typeof r === 'string' ? r : (r as Request).url, ORIGIN).pathname;
    for (const name of this.all.keys()) if (this.all.get(name)!.has(key)) return Promise.resolve(this.read(name, key));
    return Promise.resolve(undefined);
  };
}

const FONT = '/assets/ui/fonts/a.woff2';
const mainOf = (n: number): string => `/assets/main-${n}aaaaaaa.js`;
const buildOf = (n: number): KeptBuild => ({ hash: `h${n}`, start: [mainOf(n), '/assets/link-shared00.js'], beside: [FONT] });
const pageOf = (n: number, words = ''): string => `<!doctype html><html lang="en"><meta name="fto-main" content="${mainOf(n)}"><meta name="${BUILD_META}" content="h${n}">${words}</html>`;

let caches: Caches;
/** The page's server: path -> body, or a status, or what never comes. */
let site: Map<string, string | Uint8Array<ArrayBuffer> | number | 'silence'>;
let online: boolean;
let asked: string[];
let clock: number;
let later: Promise<unknown>[];

const fetched = (input: Request | string): Promise<Response> => {
  const { pathname } = new URL(typeof input === 'string' ? input : input.url, ORIGIN);
  asked.push(pathname);
  if (!online) return Promise.reject(new TypeError('Failed to fetch'));
  const got = site.get(pathname) ?? 404;
  if (got === 'silence') return new Promise(() => undefined);
  if (typeof got === 'number') return Promise.resolve(new Response('', { status: got }));
  return Promise.resolve(new Response(got, { headers: { 'Cross-Origin-Embedder-Policy': 'require-corp', 'Content-Encoding': 'br', 'Content-Length': '3' } }));
};

const worker = (n: number, packBytes = 1e6, build = buildOf(n)): Keeper =>
  createKeeper({ build, origin: ORIGIN, caches, fetch: fetched, wait: () => new Promise((r) => setTimeout(r, 5)), now: () => clock, hash: (b) => Promise.resolve(hashOf(new Uint8Array(b))), packBytes });

const put = (n: number): void => {
  site.set('/', pageOf(n));
  site.set('/index.html', pageOf(n));
  for (const f of buildOf(n).start) site.set(f, `code ${f}`);
};

/** What a page gets for an address; null: the worker leaves it to the browser. */
async function get(k: Keeper, path: string, o: { navigate?: boolean; headers?: Record<string, string>; method?: string } = {}): Promise<Response | null> {
  const request = new Request(ORIGIN + path, { headers: o.headers, method: o.method });
  if (o.navigate) Object.defineProperty(request, 'mode', { value: 'navigate' });
  const answer = await (k.answer(request, undefined, (work) => later.push(work)) ?? null);
  return answer;
}
const opened = async (k: Keeper): Promise<string> => (await get(k, '/?app', { navigate: true }))!.text();
const settled = async (): Promise<void> => {
  while (later.length > 0) await later.shift();
};
const installed = async (n: number): Promise<Keeper> => {
  put(n);
  const k = worker(n);
  await k.install();
  return k;
};

beforeEach(() => {
  caches = new Caches();
  site = new Map([[FONT, 'type']]);
  online = true;
  asked = [];
  clock = 0;
  later = [];
});

describe('a page that was here before', () => {
  it('OPENS WITHOUT A NETWORK with its menu, and knows that it did', async () => {
    const k = await installed(1);
    online = false;
    const page = (await get(k, '/?app', { navigate: true }))!;
    expect(page.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    expect(page.headers.get('content-encoding')).toBeNull();
    expect(await page.text()).toBe(pageOf(1).replace('<html', '<html data-kept'));
    for (const f of [...buildOf(1).start, FONT]) expect((await get(k, f))!.status, f).toBe(200);
  });

  it('comes from the network when that is there within a second, else from the device: a slow line and a server that is being replaced are no network', async () => {
    const k = await installed(1);
    site.set('/', pageOf(1, 'news'));
    expect(await opened(k)).toBe(pageOf(1, 'news'));
    for (const trouble of ['silence', 502] as const) {
      site.set('/', trouble);
      expect(await opened(k)).toContain('data-kept');
    }
    // (What the server says to somebody it turns away is for them to read.)
    site.set('/', 429);
    expect((await get(k, '/', { navigate: true }))!.status).toBe(429);
  });

  it('keeps the newest page of its own build and never one whose files it has not', async () => {
    const k = await installed(1);
    site.set('/', pageOf(1, 'other endpoints'));
    await opened(k);
    await settled();
    put(2);
    await opened(k);
    await settled();
    online = false;
    expect(await opened(k)).toContain('other endpoints');
  });

  it('is not left half kept: a file that does not come, or another build under the address, and nothing changes', async () => {
    await installed(1);
    put(2);
    site.delete(mainOf(2));
    await expect(worker(2).install()).rejects.toThrow(/404/);
    put(3);
    await expect(worker(2).install()).rejects.toThrow(/another build/);
    online = false;
    expect(await opened(worker(1))).toContain(mainOf(1));
  });
});

describe('a new version', () => {
  it('takes over what did not change, and leaves the build before to the pages that are open', async () => {
    const first = await installed(1);
    asked = [];
    const second = await installed(2);
    expect(asked).not.toContain('/assets/link-shared00.js');
    await second.activate();
    online = false;
    // A page of the first build, now with the second worker.
    expect((await get(second, mainOf(1)))!.status).toBe(200);
    online = true;
    const third = await installed(3);
    await third.activate();
    expect(await caches.keys()).toEqual(['fto-build-h2', 'fto-build-h3']);
    void first;
  });

  it('is what a page gets that is too old for the server, whatever the network says; and once it is here the edge brings no older one back', async () => {
    await installed(1);
    const second = await installed(2);
    site.set('/', 'silence');
    second.openNext();
    clock += 500;
    expect(await opened(second)).toBe(pageOf(2));
    site.set('/', pageOf(1));
    expect(await opened(second)).toBe(pageOf(2));
    site.set('/', pageOf(3));
    expect(await opened(second)).toBe(pageOf(3));
  });

  it('THAT IS TAKEN BACK IS GONE WITH THE NEXT VISIT: the page is the one its server has now, though this device knew it before', async () => {
    const first = await installed(1);
    const second = await installed(2);
    await second.activate();
    put(1);
    for (let visit = 0; visit < 2; visit++) expect(await opened(second)).toBe(pageOf(1));
    // (The older page still works, and so it is what one gets when the server does not say which is up.)
    for (const trouble of ['silence', 502] as const) {
      site.set('/index.html', trouble);
      expect(await opened(second)).toBe(pageOf(1));
    }
    put(1);
    await first.install();
    await first.activate();
    online = false;
    expect(await opened(first)).toContain(mainOf(1));
  });

  it('of the same program with other definitions is a version like any other: its page comes from the network, and is never kept with files that are not its own', async () => {
    const facts = (n: number): string => `/assets/menu-facts-${n}bbbbbbb.json`;
    const version = (n: number): KeptBuild => ({ hash: `defs${n}`, start: [mainOf(1), facts(n)], beside: [FONT] });
    const release = (n: number): string => {
      const page = `<!doctype html><html lang="en"><meta name="fto-main" content="${mainOf(1)}"><meta name="fto-menu-facts" content="${facts(n)}"><meta name="${BUILD_META}" content="defs${n}"></html>`;
      for (const path of ['/', '/index.html']) site.set(path, page);
      for (const file of version(n).start) site.set(file, `code ${file}`);
      return page;
    };
    release(1);
    const first = worker(1, 1e6, version(1));
    await first.install();
    const page = release(2);
    expect(await opened(first)).toBe(page);
    await settled();
    online = false;
    expect(await opened(first)).toContain(facts(1));
    online = true;
    const second = worker(1, 1e6, version(2));
    await second.install();
    expect(await opened(second)).toBe(page);
    await settled();
    online = false;
    expect(await opened(second)).toContain(facts(2));
    expect((await get(second, facts(2)))!.status).toBe(200);
  });
});

describe('files under a hash', () => {
  it('are fetched once', async () => {
    const k = await installed(1);
    site.set('/assets/map-bbbbbbbb.js', 'the map');
    for (let i = 0; i < 3; i++) {
      expect(await (await get(k, '/assets/map-bbbbbbbb.js'))!.text()).toBe('the map');
      await settled();
    }
    expect(asked.filter((p) => p.includes('map-'))).toHaveLength(1);
  });

  it('are packs only when their bytes are what the name says, and the ones used last stay when there is no more room', async () => {
    const packs = ['a', 'b', 'c', 'd'].map((c) => new Uint8Array(400).fill(c.charCodeAt(0)));
    const urls = packs.map((p) => `/pack/${hashOf(p)}.pack`);
    urls.forEach((u, i) => site.set(u, packs[i]!));
    const k = worker(1, 1200);
    const use = async (keeper: Keeper, i: number): Promise<void> => {
      expect((await (await get(keeper, urls[i]!))!.arrayBuffer()).byteLength).toBe(400);
      await settled();
    };
    for (const i of [0, 1, 2]) await use(k, i);
    // The next visit uses the first again; then a fourth comes.
    const next = worker(1, 1200);
    await use(next, 0);
    await use(next, 3);
    expect([...caches.all.get('fto-packs')!.keys()]).toEqual([urls[2], urls[0], urls[3]]);
    const wrong = `/pack/${'0'.repeat(32)}.pack`;
    site.set(wrong, 'something else');
    await get(next, wrong);
    await settled();
    expect(caches.all.get('fto-packs')!.has(wrong)).toBe(false);
  });

  it('push the packs out when the browser has no more room', async () => {
    const k = await installed(1);
    const pack = new Uint8Array(5000);
    site.set(`/pack/${hashOf(pack)}.pack`, pack);
    await get(k, `/pack/${hashOf(pack)}.pack`);
    await settled();
    caches.room = 5500;
    site.set('/assets/map-bbbbbbbb.js', 'm'.repeat(1000));
    await get(k, '/assets/map-bbbbbbbb.js');
    await settled();
    expect(caches.all.get('fto-packs')?.size ?? 0).toBe(0);
    expect(caches.all.get('fto-build-h1')!.has('/assets/map-bbbbbbbb.js')).toBe(true);
  });
});

it('everything else is left to the browser', async () => {
  const k = await installed(1);
  for (const path of ['/endpoints.json', '/version.json', '/device', '/status.json', '/defs/x.json', '/assets/vehicle/hull.png', '/assets/map-bbbbbbbb.js?v=1']) expect(await get(k, path), path).toBeNull();
  expect(await get(k, '/probe', { navigate: true })).toBeNull();
  expect(await get(k, mainOf(1), { headers: { Range: 'bytes=0-9' } })).toBeNull();
  expect(await get(k, '/', { method: 'POST' })).toBeNull();
});
