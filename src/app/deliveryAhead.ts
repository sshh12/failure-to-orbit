/**
 * WHERE THE DATA COMES FROM, AND THE BOOT PACK, ASKED FOR BY THE PAGE'S ENTRY (the cold start's first seconds).
 *
 * Run c12 (the staged start, 50 Mbit/s and 20 ms): the program ran at 1.32 s and asked for the endpoint document
 * then - BEHIND the definitions' files, some 120 of which were still queued on the page's six connections: the
 * document and the pack list took 1.01 s, the boot pack was asked for at 2.33 s and was with the reader at
 * 3.99 s, and the terrain's start, which reads nothing before the pack is in, stood for 1.58 s of the 3.12 s the
 * first stage took. The link meanwhile carried the definitions' last files and little else.
 *
 * Here the entry (main.ts, the small chunk) asks AT ONCE, before the definitions' files and beside the program's
 * download: the endpoint document, unless the page holds it (a deployed page does); and when that answers, the pack list of its first API candidate and the server's
 * status of its first publisher (what the page's link needs before its socket). THE BOOT
 * PACK IS ASKED FOR WHEN THE PROGRAM HAS ARRIVED (`programArrived()`: the entry calls it when the program's
 * chunk is in): asked for with the document (run c14) its 8 MB shared the link with the program's 4 MB - the
 * program ran at 2.02 s where it ran at 1.32 s, the title on black stood at 3.72 s and 14.2 MB where it stood at
 * 3.5 s and 5.1 MB, and the pack was with the reader 0.3 s sooner. `fetch` is what `resolveDelivery` is handed in
 * place of the platform's: it answers those addresses from the requests made ahead - each once, with the
 * answer they got, a failure included; the document twice, for the delivery and for the link - and everything else from
 * the platform. The delivery's own checks (the
 * document's shape, the pack's length and hash) are what they were: this module reads only the two addresses
 * it needs out of the document and decides nothing.
 *
 * THE PACK'S BYTES ARE READ HERE AS THEY ARRIVE (a response nobody reads stalls when the browser's pipe is full)
 * and handed over whole.
 *
 * Part of the entry chunk: it imports nothing of the program (tests/unit/app/entry.test.ts).
 */
type FetchFn = typeof fetch;

/** Where the page asks for the endpoint document (the shell role and the stack's dev server serve it there). */
export const ENDPOINTS_URL = '/endpoints.json';

/** The endpoint document as the shell wrote it into the page (deploy/roles/shell.ts); null: this page has none. */
export function endpointsOfPage(doc: Pick<Document, 'getElementById'> = document): string | null {
  return doc.getElementById('fto-endpoints')?.textContent ?? null;
}

/** True on the dev server's unbundled page (Vite states it at build time: a production build has `DEV` false). */
export function servedByDevServer(): boolean {
  return (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true;
}

export interface DeliveryAhead {
  /** The platform's `fetch`, with the endpoint document, the first pack list and the boot pack answered from the requests made ahead. */
  fetch: FetchFn;
  /**
   * Resolved when the endpoint document has answered and the pack list is on its way (or there is none): the
   * definitions' files are queued behind these two small requests, not in front.
   */
  issued: Promise<void>;
  /**
   * THE PROGRAM HAS ARRIVED: the boot pack is asked for now (when the document has answered; once). Not before:
   * asked for with the document, its megabytes shared the link with the program's and the program ran 0.7 s
   * later (run c14: at 2.02 s where it ran at 1.32; the title on black at 3.72 s and 14.2 MB where it was at
   * 3.5 s and 5.1 MB) for a pack that was with the reader 0.3 s sooner. The title on black is the first thing a
   * visitor sees (the lead's word): the pack's megabytes cross behind the program's.
   */
  programArrived(): void;
}

/** The address a request is for, absolute. */
function hrefOf(input: RequestInfo | URL, pageUrl: string): string | null {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, pageUrl).href;
  } catch {
    return null;
  }
}

export function deliveryAhead(platform: FetchFn, pageUrl: string, opts: { /** False: the page reads plain files and asks for no document (the dev server's page). */ askEndpoints: boolean; /** False: no boot pack (`&bootpack=0`). */ bootPack: boolean; /** `endpointsOfPage()`. */ inPage?: string | null }): DeliveryAhead {
  if (!opts.askEndpoints) return { fetch: platform, issued: Promise.resolve(), programArrived: () => undefined };
  /** Address -> the answer asked for ahead, and how many readers it is for. */
  const ahead = new Map<string, { answer: Promise<Response>; readers: number }>();
  /** Addresses that were asked of the platform through `fetch` below: nothing is asked for ahead that the delivery has already asked for itself. */
  const passed = new Set<string>();
  let arrive: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const keep = (href: string, answer: Promise<Response>, readers = 1): void => {
    // (Awaited by the delivery when it asks; a failure nobody has asked about yet must not be unhandled.)
    answer.catch(() => undefined);
    ahead.set(href, { answer, readers });
  };
  /** A request of this module as a user-timing measure, `app.boot.<what>` (the cold-start spec reads them into its record). */
  const measured = <T>(what: string, work: Promise<T>): Promise<T> => {
    const from = performance.now();
    const done = (): void => void performance.measure(`app.boot.${what}`, { start: from, end: performance.now() });
    work.then(done, done);
    return work;
  };
  const documentUrl = new URL(ENDPOINTS_URL, pageUrl).href;
  const inPage = opts.inPage ?? null;
  const document = inPage !== null ? Promise.resolve(new Response(inPage, { headers: { 'Content-Type': 'application/json' } })) : measured('the endpoint document (asked for by the entry)', platform(documentUrl, { cache: 'no-cache' }));
  // (The delivery and the link each read the document's body themselves: each gets a copy that nobody has read.)
  keep(documentUrl, document.then((res) => res.clone()), 2);
  const issued = document
    .then(async (res) => {
      if (!res.ok) return;
      const doc = (await res.json()) as { api?: unknown; pub?: unknown; bootPack?: { url?: unknown } } | null;
      const api = Array.isArray(doc?.api) ? doc.api[0] : undefined;
      if (typeof api === 'string') {
        // (A server with nobody on it sleeps, and is some seconds in waking: it does that while the page loads. Nobody waits for the
        // answer. A page that holds the document has asked already: src/gate/wake.ts.)
        if (inPage === null) platform(new URL('/wake', new URL(api, pageUrl)).href).catch(() => undefined);
        const listUrl = new URL('/packs.json', new URL(api, pageUrl)).href;
        keep(listUrl, measured('the pack list (asked for by the entry)', platform(listUrl, { cache: 'no-cache' })));
      }
      const pub = Array.isArray(doc?.pub) ? doc.pub[0] : undefined;
      if (typeof pub === 'string') {
        // (The address as the link writes it: src/client/endpoints.)
        const statusUrl = new URL(`${pub}/status.json`, pageUrl).href;
        keep(statusUrl, measured("the server's status (asked for by the entry)", platform(statusUrl)));
      }
      const pack = doc?.bootPack?.url;
      if (opts.bootPack && typeof pack === 'string') {
        const packUrl = new URL(pack, pageUrl).href;
        // THE PACK, WHEN THE PROGRAM HAS ARRIVED (not awaited here: `issued` is the two small requests). Read whole
        // as it arrives, and handed over as a response of its own with the same status.
        void arrived.then(() => {
          if (passed.has(packUrl)) return;
          keep(
            packUrl,
            measured(
              "the boot pack's bytes (asked for by the entry when the program had arrived)",
              platform(packUrl).then(async (got) => new Response(got.ok ? await got.arrayBuffer() : null, { status: got.status, statusText: got.statusText })),
            ),
          );
        });
      }
    })
    // (A document that cannot be read or is not the document: the delivery says so when it asks; nothing more is asked for ahead.)
    .catch(() => undefined);
  return {
    issued,
    programArrived: () => arrive(),
    fetch(input, init) {
      const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      const href = method === 'GET' ? hrefOf(input, pageUrl) : null;
      const kept = href !== null ? ahead.get(href) : undefined;
      if (href !== null && kept) {
        if (--kept.readers > 0) return kept.answer.then((res) => res.clone());
        ahead.delete(href);
        return kept.answer;
      }
      if (href !== null) passed.add(href);
      return platform(input, init);
    },
  };
}
