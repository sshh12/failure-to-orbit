/**
 * WHAT THE ENTRY ASKS FOR AHEAD OF THE PROGRAM FOR THE DELIVERY (src/app/deliveryAhead.ts), with a platform
 * `fetch` that the test answers by hand: the endpoint document at once; the first pack list and the boot pack
 * when it has answered; `issued` then; each of the three answered ONCE from those requests - a failure included -
 * and everything else from the platform; nothing ahead on a page that asks for no document, no pack on one that
 * takes none; the pack's bytes whole; and, with the real delivery on top, a boot pack that is checked and with
 * the reader without a second request.
 */
import { describe, expect, it } from 'vitest';
import { resolveDelivery } from '@/app/delivery';
import { deliveryAhead, ENDPOINTS_URL } from '@/app/deliveryAhead';

const PAGE = 'https://game.example/?menu=1';
const DOC_URL = 'https://game.example/endpoints.json';
const WAKE_URL = 'https://api.example/wake';
const LIST_URL = 'https://api.example/packs.json';
const PACK_URL = 'https://game.example/boot/abc.pack';
const PACK = new Uint8Array(4096).map((_, i) => (i * 7) & 255);

const documentOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ v: 1, build: 'b1', gate: [], api: ['https://api.example', 'https://api2.example'], pub: [], bootPack: { url: '/boot/abc.pack', hash: 'abc', bytes: PACK.byteLength }, ...over });

/** A platform fetch whose every request waits for the test's answer; `asked` is the order of the requests. */
function platform() {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const waiting = new Map<string, { resolve(r: Response): void; reject(e: Error): void }[]>();
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push({ url, init });
    return new Promise<Response>((resolve, reject) => {
      const list = waiting.get(url) ?? [];
      list.push({ resolve, reject });
      waiting.set(url, list);
    });
  }) as typeof fetch;
  const answer = (url: string, body: BodyInit | null, status = 200): void => waiting.get(url)!.shift()!.resolve(new Response(body, { status }));
  const fail = (url: string, why: string): void => waiting.get(url)!.shift()!.reject(new Error(why));
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  return { fetchFn, asked, answer, fail, settle };
}

describe('the delivery asked for by the entry', () => {
  it('asks for the endpoint document at once, for the first pack list when it has answered, and for the boot pack only when the program has arrived', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL]);
    expect(p.asked[0]!.init).toEqual({ cache: 'no-cache' });
    let issued = false;
    void ahead.issued.then(() => (issued = true));
    await p.settle();
    expect(issued).toBe(false);
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await p.settle();
    // The first API candidate's list is on its way; `issued` says so before it has answered. NO PACK YET: the
    // program's megabytes have the link.
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL]);
    expect(issued).toBe(true);
    ahead.programArrived();
    await p.settle();
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL, PACK_URL]);
    // Said twice, asked once.
    ahead.programArrived();
    await p.settle();
    expect(p.asked).toHaveLength(4);
  });

  it('the program arrives before the document has answered: the pack is asked for when the document answers', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    ahead.programArrived();
    await p.settle();
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL]);
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await p.settle();
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL, PACK_URL]);
  });

  it('a pack the delivery has already asked for itself is not asked for a second time', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await ahead.issued;
    // The delivery is quicker than the entry's word: its request is the platform's.
    void ahead.fetch(PACK_URL);
    ahead.programArrived();
    await p.settle();
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL, PACK_URL]);
  });

  it('answers from the requests made ahead, the document for its two readers and the others once, and everything else from the platform', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await ahead.issued;
    ahead.programArrived();
    await p.settle();
    p.answer(LIST_URL, JSON.stringify({ packs: [] }));
    p.answer(PACK_URL, PACK);
    // The delivery's own requests: no new request of the platform.
    const doc = await ahead.fetch(DOC_URL, { cache: 'no-cache' });
    expect(await doc.json()).toEqual(documentOf());
    const list = await ahead.fetch(new URL(LIST_URL), { cache: 'no-cache' });
    expect(list.ok).toBe(true);
    const pack = await ahead.fetch(PACK_URL);
    expect(new Uint8Array(await pack.arrayBuffer())).toEqual(PACK);
    // (The page's link reads the document as well.)
    expect(await (await ahead.fetch(DOC_URL)).json()).toEqual(documentOf());
    expect(p.asked).toHaveLength(4);
    // A later request for the same address is the platform's (the answer made ahead was taken): a page that asks whether
    // the server moved is told.
    void ahead.fetch(DOC_URL);
    // Another address, and another method on a known address, are the platform's.
    void ahead.fetch('https://api2.example/packs.json');
    void ahead.fetch('/defs/index.json');
    expect(p.asked.map((a) => a.url).slice(4)).toEqual([DOC_URL, 'https://api2.example/packs.json', '/defs/index.json']);
  });

  it("asks for the server's status with the pack list, so that the link's socket waits for no round trip more", async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: false });
    p.answer(DOC_URL, JSON.stringify(documentOf({ pub: ['https://pub.example'] })));
    await ahead.issued;
    await p.settle();
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL, 'https://pub.example/status.json']);
    p.answer('https://pub.example/status.json', JSON.stringify({ state: 'open' }));
    expect(await (await ahead.fetch('https://pub.example/status.json')).json()).toEqual({ state: 'open' });
    expect(p.asked).toHaveLength(4);
  });

  it('a failure of a request made ahead is the answer the delivery gets', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await ahead.issued;
    ahead.programArrived();
    await p.settle();
    p.fail(PACK_URL, 'the link went');
    // (A server that cannot be woken is the link's to tell of: the page loads on.)
    p.fail(WAKE_URL, 'offline');
    p.answer(LIST_URL, 'not here', 404);
    await expect(ahead.fetch(PACK_URL)).rejects.toThrow('the link went');
    expect((await ahead.fetch(LIST_URL)).status).toBe(404);
    // A pack the server does not have: its status, no bytes.
    const q = platform();
    const again = deliveryAhead(q.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    q.answer(DOC_URL, JSON.stringify(documentOf()));
    await again.issued;
    again.programArrived();
    await q.settle();
    q.answer(PACK_URL, 'gone', 404);
    expect((await again.fetch(PACK_URL)).status).toBe(404);
  });

  it('a page without a document, or with one that is not a document: nothing more is asked for, and `issued` resolves', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    p.answer(DOC_URL, 'no such file', 404);
    await ahead.issued;
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL]);
    expect((await ahead.fetch(DOC_URL, { cache: 'no-cache' })).status).toBe(404);

    const q = platform();
    const broken = deliveryAhead(q.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    q.answer(DOC_URL, '<html>not json</html>');
    await broken.issued;
    expect(q.asked).toHaveLength(1);
    // The delivery reads the same answer and says what is wrong with it.
    await expect((await broken.fetch(DOC_URL)).json()).rejects.toThrow();

    const r = platform();
    const unreachable = deliveryAhead(r.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    r.fail(DOC_URL, 'offline');
    await unreachable.issued;
    await expect(unreachable.fetch(DOC_URL)).rejects.toThrow('offline');
  });

  it('asks for nothing on a page that asks for no document, and for no pack on a page that takes none', async () => {
    const p = platform();
    const none = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: false, bootPack: true });
    await none.issued;
    expect(p.asked).toEqual([]);
    expect(none.fetch).toBe(p.fetchFn);

    const q = platform();
    const noPack = deliveryAhead(q.fetchFn, PAGE, { askEndpoints: true, bootPack: false });
    q.answer(DOC_URL, JSON.stringify(documentOf()));
    await noPack.issued;
    noPack.programArrived();
    await q.settle();
    expect(q.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL]);
  });

  it('with the real delivery on top: the document, the list and the pack are read from the entry\'s requests; the pack is checked and with the reader', async () => {
    const p = platform();
    const ahead = deliveryAhead(p.fetchFn, PAGE, { askEndpoints: true, bootPack: true });
    p.answer(DOC_URL, JSON.stringify(documentOf()));
    await ahead.issued;
    ahead.programArrived();
    await p.settle();
    p.answer(LIST_URL, JSON.stringify({ packs: [] }));
    p.answer(PACK_URL, PACK);
    const handed: Uint8Array[] = [];
    const reader = { addBootPack: (bytes: Uint8Array) => void handed.push(bytes), stats: () => ({}) } as unknown as NonNullable<ReturnType<NonNullable<Parameters<typeof resolveDelivery>[0]['reader']>>>;
    const delivery = await resolveDelivery({ fetch: ahead.fetch, pageUrl: PAGE, cache: false, reader: () => reader, sha256: async () => 'abcdef', scope: { fetch: p.fetchFn }, log: () => undefined });
    expect(delivery.kind).toBe('pack');
    expect(delivery.report().packListUrl).toBe(LIST_URL);
    await delivery.begin();
    expect(handed).toHaveLength(1);
    expect(handed[0]).toEqual(PACK);
    expect(delivery.boot).toMatchObject({ received: PACK.byteLength, total: PACK.byteLength, done: true });
    // Three requests of the platform in all: the entry's.
    expect(p.asked.map((a) => a.url)).toEqual([DOC_URL, WAKE_URL, LIST_URL, PACK_URL]);
    expect(ENDPOINTS_URL).toBe('/endpoints.json');
    delivery.dispose();
  });
});
