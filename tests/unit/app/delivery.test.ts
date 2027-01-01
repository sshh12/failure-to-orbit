/**
 * The client's side of delivery (src/app/delivery.ts): which source a page reads from by what it serves, the boot
 * pack's check, and the bridge that answers the features' plain addresses from the packs' file sets.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLoadQueue } from '@/app/load';
import { BRIDGED, bridgeFileSets, fetchBootPack, findPackList, readEndpointDocument, resolveDelivery } from '@/app/delivery';
import { deliveryAhead } from '@/app/deliveryAhead';

const PAGE = 'http://page.test/';
const DOC = { v: 1, build: 'b1', gate: ['ws://gate.test'], api: ['http://api-a.test', 'http://api-b.test'], pub: ['http://pub.test'], bootPack: { url: '/boot/x.pack', hash: '', bytes: 0 } };
const sha256 = async (bytes: Uint8Array): Promise<string> => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

/** A `fetch` over a table of addresses; every address asked for is kept. */
function server(routes: Record<string, () => Response>): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    const route = routes[url];
    if (!route) return new Response('not found', { status: 404 });
    return route();
  }) as typeof fetch;
  return { fetch: fetchFn, asked };
}

describe('the endpoint document', () => {
  it('is null on a page that serves none, the document where it is served, an error for any other answer', async () => {
    const s = server({ 'http://page.test/endpoints.json': () => json(DOC), 'http://busy.test/endpoints.json': () => new Response('', { status: 503 }), 'http://odd.test/endpoints.json': () => json({ v: 1 }) });
    expect(await readEndpointDocument(s.fetch, 'http://none.test/endpoints.json')).toBeNull();
    expect((await readEndpointDocument(s.fetch, 'http://page.test/endpoints.json'))?.api).toEqual(DOC.api);
    await expect(readEndpointDocument(s.fetch, 'http://busy.test/endpoints.json')).rejects.toThrow('HTTP 503');
    await expect(readEndpointDocument(s.fetch, 'http://odd.test/endpoints.json')).rejects.toThrow('not usable');
  });

  it('gives the pack list of the first API candidate that serves one, in the order of the document', async () => {
    const s = server({ 'http://api-b.test/packs.json': () => json({ v: 1, sets: { earth: { index: 'i', indexBytes: 1, contentHash: 'e1' } } }) });
    expect(await findPackList(s.fetch, DOC, PAGE)).toEqual({ url: 'http://api-b.test/packs.json', tried: ['http://api-a.test/packs.json', 'http://api-b.test/packs.json'], bakes: { earth: 'e1' } });
    expect((await findPackList(server({}).fetch, DOC, PAGE)).url).toBeNull();
  });
});

describe('where a page reads from', () => {
  it('plain tile files when the page serves no endpoint document, with the reason', async () => {
    const lines: string[] = [];
    const d = await resolveDelivery({ fetch: server({}).fetch, pageUrl: PAGE, log: (l) => lines.push(l), scope: { fetch: server({}).fetch } });
    expect(d.kind).toBe('fetch');
    expect(d.spec).toEqual({ kind: 'fetch', baseUrl: '/tiles' });
    expect(d.reason).toBe('this page serves no endpoint document');
    expect(d.boot.done).toBe(true);
    expect(lines.join(' ')).toContain('plain tile files');
  });

  it('plain tile files without a request when the page says not to ask (the dev server\'s page)', async () => {
    const s = server({ 'http://page.test/endpoints.json': () => json(DOC) });
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, askEndpoints: false, log: () => undefined, scope: { fetch: s.fetch } });
    expect([d.kind, s.asked]).toEqual(['fetch', []]);
    expect(d.reason).toContain('&endpoints=1');
  });

  it('plain tile files when no API candidate serves a pack list, naming the addresses asked', async () => {
    const d = await resolveDelivery({ fetch: server({ 'http://page.test/endpoints.json': () => json(DOC) }).fetch, pageUrl: PAGE, log: () => undefined, scope: { fetch: server({}).fetch } });
    expect(d.kind).toBe('fetch');
    expect(d.endpoints?.build).toBe('b1');
    expect(d.reason).toContain('http://api-a.test/packs.json, http://api-b.test/packs.json');
  });

  it('packs from a server that is still waking up: a request it dropped or could not serve yet is asked again', async () => {
    const asked = { document: 0, list: 0 };
    const s = server({
      'http://page.test/endpoints.json': () => (++asked.document === 1 ? new Response('', { status: 502 }) : json({ ...DOC, api: ['http://api-a.test'] })),
      'http://api-a.test/packs.json': () => {
        if (++asked.list === 1) throw new TypeError('Failed to fetch');
        return asked.list === 2 ? new Response('', { status: 503 }) : json({ v: 1 });
      },
    });
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, bootPack: false, log: () => undefined, scope: { fetch: s.fetch }, reader: () => null });
    expect([d.kind, asked]).toEqual(['pack', { document: 2, list: 3 }]);
  });

  it('stops at a server that has nothing more to give today, and does not look for the ground in plain files', async () => {
    const s = server({ 'http://page.test/endpoints.json': () => json({ ...DOC, api: ['http://api-a.test'] }), 'http://api-a.test/packs.json': () => new Response('', { status: 429, headers: { 'Retry-After': '3600' } }) });
    await expect(resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, log: () => undefined, scope: { fetch: s.fetch } })).rejects.toThrow('HTTP 429');
  });

  it('packs when a pack list is served: the same description for the feature, the boot pack asked for with the first read and refused when its hash is not the stated one', async () => {
    const pack = new Uint8Array([1, 2, 3, 4]);
    const doc = { ...DOC, bootPack: { url: '/boot/x.pack', hash: '0'.repeat(32), bytes: 4 } };
    const s = server({ 'http://page.test/endpoints.json': () => json(doc), 'http://api-a.test/packs.json': () => json({ v: 1 }), 'http://page.test/boot/x.pack': () => new Response(pack) });
    const scope = { fetch: s.fetch };
    const seen: [number, number, boolean][] = [];
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope, onBootPack: (r, t, done) => seen.push([r, t, done]) });
    expect(d.kind).toBe('pack');
    expect(d.spec).toEqual({ kind: 'pack', packListUrl: 'http://api-a.test/packs.json', cache: null });
    expect(d.boot).toEqual({ received: 0, total: 4, done: false });
    expect(s.asked).not.toContain('http://page.test/boot/x.pack');
    await expect(d.source.manifest('earth')).rejects.toThrow('does not have the hash');
    expect(s.asked).toContain('http://page.test/boot/x.pack');
    expect(seen[0]).toEqual([0, 4, false]);
    expect(d.report().bootPack).toBeNull();
    // The bridge stands on the scope while the page reads packs, and goes with `dispose`.
    expect(scope.fetch).not.toBe(s.fetch);
    d.dispose();
    expect(scope.fetch).toBe(s.fetch);
  });
});

it('a network that is away while the boot pack is read delays the page and does not end it', async () => {
  const pack = new Uint8Array([1, 2, 3, 4]);
  const doc = { ...DOC, bootPack: { url: '/boot/x.pack', hash: (await sha256(pack)).slice(0, 32), bytes: 4 } };
  let tries = 0;
  const s = server({
    'http://page.test/endpoints.json': () => json(doc),
    'http://api-a.test/packs.json': () => json({ v: 1 }),
    'http://page.test/boot/x.pack': () => {
      if (++tries === 1) throw new TypeError('Failed to fetch');
      return tries === 2 ? new Response('', { status: 503 }) : new Response(pack);
    },
  });
  const handed: number[] = [];
  const reader = { addBootPack: (bytes: Uint8Array) => void handed.push(...bytes) };
  const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope: { fetch: s.fetch }, cache: false, reader: () => reader as never });
  await d.begin();
  expect(handed).toEqual([1, 2, 3, 4]);
  expect(d.boot).toEqual({ received: 4, total: 4, done: true });
});

it('a server that has given out all it may today ends the start with a word instead of an endless wait', async () => {
  const s = server({
    'http://page.test/endpoints.json': () => json(DOC),
    'http://api-a.test/packs.json': () => json({ v: 1 }),
    [new URL(DOC.bootPack.url, PAGE).href]: () => new Response('', { status: 429, headers: { 'retry-after': '18000' } }),
  });
  const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope: { fetch: s.fetch }, cache: false, reader: () => ({ addBootPack: () => undefined }) as never });
  await expect(d.begin()).rejects.toThrow('HTTP 429');
});

describe('a start without its boot pack', () => {
  afterEach(() => void vi.useRealTimers());
  const PACK = new Uint8Array([1, 2, 3, 4]);

  /** A page that is starting: it asks for a planet's first file at once, and is told how that went. */
  const starts = async (pack: () => Promise<Response>, ahead = false) => {
    vi.useFakeTimers();
    const s = server({ 'http://page.test/endpoints.json': () => json({ ...DOC, bootPack: { url: '/boot/x.pack', hash: (createHash('sha256').update(PACK).digest('hex')).slice(0, 32), bytes: 4 } }), 'http://api-a.test/packs.json': () => json({ v: 1 }), 'http://api-a.test/wake': () => new Response('') });
    const platform = ((input: RequestInfo | URL, init?: RequestInit) => (String(input) === 'http://page.test/boot/x.pack' ? pack() : s.fetch(input, init))) as typeof fetch;
    const early = ahead ? deliveryAhead(platform, PAGE, { askEndpoints: true, bootPack: true }) : null;
    early?.programArrived();
    await early?.issued;
    const handed: number[] = [];
    const lines: string[] = [];
    const reader = { addBootPack: (bytes: Uint8Array) => void handed.push(...bytes), manifest: (set: string) => Promise.resolve(`the manifest of ${set}`) };
    const d = await resolveDelivery({ fetch: early?.fetch ?? platform, pageUrl: PAGE, sha256, log: (l) => lines.push(l), scope: { fetch: s.fetch }, cache: false, reader: () => reader as never });
    const seen = { d, handed, lines, file: null as unknown };
    d.source.manifest('earth').then((m) => (seen.file = m), (e: unknown) => (seen.file = e));
    return seen;
  };

  it.each([403, 404])('goes on with the files the pack is made of when the pack is refused (%i), and says so', async (status) => {
    const page = await starts(() => Promise.resolve(new Response('', { status })));
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.file).toBe('the manifest of earth');
    expect(page.d.boot.done).toBe(true);
    expect(page.lines.join(' ')).toContain(`HTTP ${status}`);
  });

  it.each([
    ['never answers', () => new Promise<Response>(() => undefined)],
    ['lets no page read its refusal', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['stops in the middle', () => Promise.resolve(new Response(new ReadableStream({ start: (c) => c.enqueue(PACK.slice(0, 2)) })))],
  ])('goes on when the server of the pack %s', async (_, pack) => {
    const page = await starts(pack);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.file).toBe('the manifest of earth');
    expect(page.d.boot.done).toBe(true);
    expect(page.lines.join(' ')).toContain('without');
  });

  it('takes the pack all the same when it comes late', async () => {
    let come: (r: Response) => void = () => undefined;
    const page = await starts(() => new Promise((resolve) => (come = resolve)));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.handed).toEqual([]);
    come(new Response(PACK));
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.handed).toEqual([...PACK]);
  });

  it('waits for a pack that comes in slowly, whoever asked for it', async () => {
    const slowly = (): Promise<Response> =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            async start(c) {
              for (const b of PACK) {
                await new Promise((resolve) => setTimeout(resolve, 9000));
                c.enqueue(new Uint8Array([b]));
              }
              c.close();
            },
          }),
        ),
      );
    for (const ahead of [false, true]) {
      const page = await starts(slowly, ahead);
      await vi.advanceTimersByTimeAsync(30_000);
      expect([page.file, page.d.boot.received], String(ahead)).toEqual([null, 3]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect([page.file, page.handed], String(ahead)).toEqual(['the manifest of earth', [...PACK]]);
    }
  });
});

describe('the page\'s one reader (request app-integration-26, item 1)', () => {
  it('reads through the reader of the description the terrain feature gets, hands it the boot pack when the boot begins it, and reads nothing before', async () => {
    const pack = new Uint8Array([9, 8, 7, 6, 5]);
    const hash = (await sha256(pack)).slice(0, 32);
    const doc = { ...DOC, bootPack: { url: '/boot/y.pack', hash, bytes: 5 } };
    const s = server({ 'http://page.test/endpoints.json': () => json(doc), 'http://api-a.test/packs.json': () => json({ v: 1 }), 'http://page.test/boot/y.pack': () => new Response(pack) });
    const asked: string[] = [];
    const handed: Uint8Array[] = [];
    const specs: unknown[] = [];
    const reader = {
      manifest: (set: string) => (asked.push(`manifest ${set}`), Promise.resolve({ set } as never)),
      tile: () => Promise.resolve(null),
      file: (set: string, rel: string) => (asked.push(`file ${set}/${rel}`), Promise.resolve(new Uint8Array(3))),
      fileRange: () => Promise.resolve(new Uint8Array(0)),
      sets: () => Promise.resolve(['earth']),
      addBootPack: (bytes: Uint8Array) => void handed.push(bytes),
      stats: () => ({ fromBoot: 1 }) as never,
      readStats: () => Promise.resolve({ fromBoot: 2 } as never),
    };
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope: { fetch: s.fetch }, cache: false, reader: (spec) => (specs.push(spec), reader as never) });
    // The reader is asked for with the very description the feature and its workers get.
    expect(specs).toEqual([{ packListUrl: 'http://api-a.test/packs.json', cache: null }]);
    expect(d.spec).toEqual({ kind: 'pack', ...(specs[0] as object) });
    expect(d.report().reader).toBe('reader');
    expect(s.asked).not.toContain('http://page.test/boot/y.pack');
    // The boot begins the pack (the title is on the page): the reader has its bytes before anything is read.
    await d.begin();
    expect(handed.map((b) => [...b])).toEqual([[9, 8, 7, 6, 5]]);
    expect(d.boot).toEqual({ received: 5, total: 5, done: true });
    expect(asked).toEqual([]);
    await d.begin();
    expect(s.asked.filter((u) => u.endsWith('/boot/y.pack')).length).toBe(1);
    // The height authority's source and the uncounted one are the reader's; only the first is counted.
    await d.source.file('earth', 'a');
    await d.files.file('earth', 'b');
    expect(asked).toEqual(['file earth/a', 'file earth/b']);
    expect(d.heights).toMatchObject({ asked: 1, answered: 1, bytes: 3 });
    // The counters as last heard, and asked for now.
    expect(d.report().packs).toEqual({ fromBoot: 1 });
    expect(await d.readStats()).toEqual({ fromBoot: 2 });
    d.dispose();
  });

  it('a page that cannot start the reader reads the packs on its own thread, and says so', async () => {
    const s = server({ 'http://page.test/endpoints.json': () => json(DOC), 'http://api-a.test/packs.json': () => json({ v: 1 }) });
    const lines: string[] = [];
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: (l) => lines.push(l), scope: { fetch: s.fetch }, reader: () => null });
    expect([d.kind, d.report().reader]).toEqual(['pack', 'own']);
    expect(lines.join(' ')).toContain('no reader worker on this page');
    d.dispose();
  });
});

describe('what the bridge holds back (the menu path)', () => {
  const reader = (asked: string[]) => ({
    manifest: () => Promise.resolve({} as never),
    tile: () => Promise.resolve(null),
    file: (set: string, rel: string) => (asked.push(`${set}/${rel}`), Promise.resolve(new Uint8Array(2))),
    fileRange: () => Promise.resolve(new Uint8Array(0)),
    sets: () => Promise.resolve(['sky']),
    addBootPack: () => undefined,
    limit: () => undefined,
    stats: () => ({}) as never,
  });
  const routes = { 'http://page.test/endpoints.json': () => json({ ...DOC, bootPack: { url: '/boot/x.pack', hash: '', bytes: 0 } }), 'http://api-a.test/packs.json': () => json({ v: 1 }) };

  /** The page's queue, and whether no player waits for anything. */
  const line = () => {
    const queue = createLoadQueue({ now: () => performance.now(), requests: 6, onWay: 4e6 });
    const calm = (on: boolean): void => queue.step({ calm: on, line: null });
    calm(true);
    return { queue, calm };
  };

  it('answers the Milky Way\'s faces and the clouds\' full cover only when the page lets them have the link, and the rest of the sky and the reduced cover at once', async () => {
    const asked: string[] = [];
    const s = server(routes);
    const scope = { fetch: s.fetch };
    const { queue, calm } = line();
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope, bootPack: false, queue, reader: () => reader(asked) as never });
    let cover: Response | null = null;
    void scope.fetch('/tiles/earth/globals/cloudCoverage.png').then((r) => (cover = r));
    expect((await scope.fetch('/tiles/earth/globals/cloudCoverage-2048.png')).status).toBe(200);
    let face: Response | null = null;
    void scope.fetch('/sky/milkyway-px.rgb9e5').then((r) => (face = r));
    expect((await scope.fetch('/sky/stars.f32')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect([face, cover, asked]).toEqual([null, null, ['earth/globals/cloudCoverage-2048.png', 'sky/stars.f32']]);
    await d.let('milkyWay');
    await new Promise((r) => setTimeout(r, 5));
    expect((face as Response | null)?.status).toBe(200);
    expect(cover).toBeNull();
    await d.let('clouds');
    await new Promise((r) => setTimeout(r, 5));
    expect((cover as Response | null)?.status).toBe(200);
    d.dispose();
  });

  it('hands the crafts\' and pads\' full maps to the network only while the page lets them have the link; their reduced copies and everything else at once', async () => {
    const asked: string[] = [];
    const s = server({ ...routes, 'http://page.test/assets/vehicle/coarse/steel_albedo.png': () => new Response('c'), 'http://page.test/assets/vehicle/steel_albedo.png': () => new Response('f'), 'http://page.test/assets/cockpit/detail.json': () => json({}) });
    const scope = { fetch: s.fetch };
    const { queue, calm } = line();
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope, bootPack: false, queue, reader: () => reader(asked) as never });
    let full: Response | null = null;
    void scope.fetch('http://page.test/assets/vehicle/steel_albedo.png').then((r) => (full = r));
    expect(await (await scope.fetch('http://page.test/assets/vehicle/coarse/steel_albedo.png')).text()).toBe('c');
    expect((await scope.fetch('http://page.test/assets/cockpit/detail.json')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect(full).toBeNull();
    expect(s.asked.some((u) => u.endsWith('/assets/vehicle/steel_albedo.png'))).toBe(false);
    // (Another group's turn is not theirs.)
    void d.let('milkyWay');
    await new Promise((r) => setTimeout(r, 5));
    expect(full).toBeNull();
    void d.let('maps');
    await new Promise((r) => setTimeout(r, 5));
    expect(await (full as Response | null)?.text()).toBe('f');
    // On the way to a pad the ground has the link: a map asked for then waits.
    calm(false);
    const before = s.asked.length;
    const next = scope.fetch('http://page.test/assets/vehicle/steel_albedo.png');
    await new Promise((r) => setTimeout(r, 5));
    expect(s.asked.length).toBe(before);
    calm(true);
    expect(await (await next).text()).toBe('f');
    d.dispose();
  });

  it('holds nothing back on a page that did not ask for it (the direct path waits for the sky\'s cube before its reveal)', async () => {
    const asked: string[] = [];
    const s = server(routes);
    const scope = { fetch: s.fetch };
    const d = await resolveDelivery({ fetch: s.fetch, pageUrl: PAGE, sha256, log: () => undefined, scope, bootPack: false, reader: () => reader(asked) as never });
    expect((await scope.fetch('/sky/milkyway-px.rgb9e5')).status).toBe(200);
    expect(asked).toEqual(['sky/milkyway-px.rgb9e5']);
    d.dispose();
  });
});

describe('the boot pack', () => {
  it('is its bytes when the length and the hash are the stated ones, and an error that says which is not', async () => {
    const bytes = new Uint8Array(1000).map((_, i) => i % 251);
    const hash = (await sha256(bytes)).slice(0, 32);
    const s = server({ 'http://page.test/boot/a.pack': () => new Response(bytes) });
    const progress: number[] = [];
    const got = await fetchBootPack(s.fetch, { url: '/boot/a.pack', hash, bytes: 1000 }, PAGE, sha256, (n) => progress.push(n));
    expect([...got]).toEqual([...bytes]);
    expect(progress[progress.length - 1]).toBe(1000);
    await expect(fetchBootPack(s.fetch, { url: '/boot/a.pack', hash, bytes: 999 }, PAGE, sha256)).rejects.toThrow('is 1000 bytes; the endpoint document states 999');
    await expect(fetchBootPack(s.fetch, { url: '/boot/b.pack', hash, bytes: 1000 }, PAGE, sha256)).rejects.toThrow('HTTP 404');
  });
});

describe('the file-set bridge', () => {
  const files: Record<string, Uint8Array> = { 'sky/manifest.json': new TextEncoder().encode('{"stars":1}'), 'earth/globals/cloudCoverage.png': new Uint8Array(5), 'earth/manifest.json': new TextEncoder().encode('{}') };
  const packs = {
    asked: [] as string[],
    file(set: string, rel: string): Promise<Uint8Array> {
      this.asked.push(`${set}/${rel}`);
      const f = files[`${set}/${rel}`];
      return f ? Promise.resolve(f) : Promise.reject(new Error(`pack source: ${set}/${rel} is not a file of the set`));
    },
    sets: () => Promise.resolve(['earth', 'moon', 'sky']),
  };

  it('answers the addresses of its two prefixes from the sets, on the page\'s own origin and for GET only', async () => {
    expect(BRIDGED.map((b) => b.prefix)).toEqual(['/sky/', '/tiles/']);
    // (What is not the bridge's reaches the platform's `fetch` as it was asked, the address unchanged.)
    const s = server({ '/assets/a.png': () => new Response('asset'), 'http://other.test/sky/manifest.json': () => new Response('theirs') });
    const scope = { fetch: s.fetch };
    const bridge = bridgeFileSets(scope, packs, PAGE, () => 0);

    expect(await (await scope.fetch('/sky/manifest.json')).json()).toEqual({ stars: 1 });
    const cloud = await scope.fetch('/tiles/earth/globals/cloudCoverage.png?v=abc');
    expect([cloud.status, cloud.headers.get('Content-Type'), (await cloud.arrayBuffer()).byteLength]).toEqual([200, 'image/png', 5]);
    expect(await (await scope.fetch(new URL('/tiles/index.json', PAGE))).json()).toEqual({ tilesets: ['earth', 'moon', 'sky'] });
    expect((await scope.fetch('/tiles/mars/manifest.json')).status).toBe(404);
    expect(packs.asked).toEqual(['sky/manifest.json', 'earth/globals/cloudCoverage.png', 'mars/manifest.json']);

    // Not the bridge's: another path, another origin, another method.
    expect(await (await scope.fetch('/assets/a.png')).text()).toBe('asset');
    expect(await (await scope.fetch('http://other.test/sky/manifest.json')).text()).toBe('theirs');
    expect((await scope.fetch('/sky/manifest.json', { method: 'POST' })).status).toBe(404);
    expect(s.asked).toEqual(['/assets/a.png', 'http://other.test/sky/manifest.json', '/sky/manifest.json']);

    expect(bridge.counts).toEqual([
      { prefix: '/sky/', requests: 1, bytes: 11, notFound: 0 },
      { prefix: '/tiles/', requests: 3, bytes: 5 + JSON.stringify({ tilesets: ['earth', 'moon', 'sky'] }).length, notFound: 1 },
    ]);
    expect(bridge.files.map((f) => f.url)).toEqual(['/sky/manifest.json', '/tiles/earth/globals/cloudCoverage.png', '/tiles/index.json']);
    bridge.remove();
    expect(scope.fetch).toBe(s.fetch);
  });
});
