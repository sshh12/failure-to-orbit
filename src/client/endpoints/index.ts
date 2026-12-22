/**
 * THE ENDPOINT DOCUMENT: a client has no server address compiled in. It is given
 * the URL of `/endpoints.json` and nothing else. The document is `{ v, build, gate[], api[], pub[], bootPack }`,
 * each list an ORDERED list of candidates. This module is the reader and the candidate logic; the app's boot,
 * the menu's poller, the bots and the test harness all find the universe through it.
 *
 * THE RULES.
 *   - The document is read at boot and READ AGAIN BEFORE EVERY CONNECTION ATTEMPT of the socket, and on 429,
 *     5xx or a network failure from the publisher or the API. A read that fails keeps the last document (a
 *     client that never had one cannot connect, and tries again with the session layer's backoff).
 *   - The candidates of a list are tried in order. The socket starts at the first candidate of the document
 *     as it now reads; a gateway that refused with `standby` (a stage move: the new service is listed first
 *     and not serving yet), or one that could not be reached, is followed by the next candidate AT ONCE, in
 *     the document as it now reads, round the list.
 *   - An HTTP request (the API, the publisher) goes to the candidate that last answered; a 429, a 5xx or a
 *     network failure reads the document again and moves to the next candidate, until every candidate was
 *     tried once; then the last answer (or failure) is the caller's, with its Retry-After.
 *
 * Nothing here reads a clock or decides when to try again: that is the session layer's (its backoff) and the
 * poller's (`pollAfterS`, Retry-After). No DOM: `fetch`, the socket opener and the scheduler are given.
 */
import { CLOSE, type CloseInfo, type Scheduler, type Transport, type TransportHandler, type TransportState } from '@/net';

export interface EndpointDocument {
  v: number;
  /** The build the services run (a client of another build is refused at the Hello: "a new version is ready"). */
  build: string;
  /** Gateways (`ws://` / `wss://`), the API and the publisher (`http://` / `https://`), each in the order to try. */
  gate: string[];
  api: string[];
  pub: string[];
  bootPack: { url: string; hash: string; bytes: number };
}

export type EndpointList = 'gate' | 'api' | 'pub';

/** The part of a `fetch` response this module reads (the platform's `Response` is one). */
export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The platform's `fetch`, or a test's handler. Rejects on a network failure. */
export type HttpFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => Promise<HttpResponse>;

export class EndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointError';
  }
}

/** A limit of the server turned the request away (429): the message is its own sentence, for the player. */
export class TurnedAway extends Error {
  constructor(
    message: string,
    readonly retryAfterS: number,
  ) {
    super(message);
    this.name = 'TurnedAway';
  }

  /** The answer as that error; null when it is none, or does not say why. */
  static by = async (res: HttpResponse): Promise<TurnedAway | null> => {
    const said = res.status === 429 ? ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error : null;
    return typeof said === 'string' ? new TurnedAway(said, retryAfterSeconds(res) ?? 0) : null;
  };
}

/** The document as its JSON reads; throws `EndpointError` with what is wrong. */
export function parseEndpointDocument(json: unknown): EndpointDocument {
  const bad = (what: string): never => {
    throw new EndpointError(`the endpoint document is not usable: ${what}`);
  };
  if (typeof json !== 'object' || json === null) return bad('not an object');
  const d = json as Record<string, unknown>;
  const list = (name: EndpointList): string[] => {
    const v = d[name];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) return bad(`"${name}" is not a list of addresses`);
    return [...(v as string[])];
  };
  if (typeof d['v'] !== 'number') return bad('"v" is not a number');
  if (typeof d['build'] !== 'string') return bad('"build" is not a string');
  const pack = d['bootPack'] as Record<string, unknown> | null | undefined;
  if (typeof pack !== 'object' || pack === null || typeof pack['url'] !== 'string' || typeof pack['hash'] !== 'string' || typeof pack['bytes'] !== 'number') return bad('"bootPack" is not { url, hash, bytes }');
  return { v: d['v'], build: d['build'], gate: list('gate'), api: list('api'), pub: list('pub'), bootPack: { url: pack['url'], hash: pack['hash'], bytes: pack['bytes'] } };
}

/** Seconds a response asks the client to wait (`Retry-After` as a number of seconds); null when it says none. */
export function retryAfterSeconds(res: HttpResponse): number | null {
  const raw = res.headers.get('retry-after');
  if (raw === null) return null;
  const s = Number(raw);
  return Number.isFinite(s) && s >= 0 ? s : null;
}

/** What a request through the candidates came to. */
export type HttpOutcome =
  | { ok: true; response: HttpResponse; base: string }
  /** Every candidate answered 429 or 5xx, or could not be reached: the last answer (null: a network failure), what it asked to wait, and the answer itself where there was one (its body says why: `{ error }`). */
  | { ok: false; status: number | null; retryAfterS: number | null; tried: string[]; last: HttpResponse | null };

export class Endpoints {
  private doc: EndpointDocument | null = null;
  /** The candidate of each HTTP list that last answered. */
  private readonly preferred: Record<'api' | 'pub', string | null> = { api: null, pub: null };
  /** How often the document was read, and how often a read failed (the last document was kept). */
  reads = 0;
  failedReads = 0;

  constructor(
    /** The one address a client is given. */
    readonly url: string,
    private readonly fetch: HttpFetch,
  ) {}

  /** The document last read; null before the first read succeeded. */
  get current(): EndpointDocument | null {
    return this.doc;
  }

  /** Read the document again. A read that fails keeps the last document; without one it throws. */
  async read(): Promise<EndpointDocument> {
    this.reads++;
    try {
      const res = await this.fetch(this.url, { headers: { 'cache-control': 'no-cache' } });
      if (res.status !== 200) throw (await TurnedAway.by(res)) ?? new EndpointError(`the endpoint document answered ${res.status}`);
      this.doc = parseEndpointDocument(await res.json());
    } catch (e) {
      this.failedReads++;
      if (!this.doc) throw e instanceof Error ? e : new EndpointError(String(e));
    }
    return this.doc;
  }

  /**
   * One HTTP request to the API or the publisher (`path` begins with '/'). The candidate that last answered
   * first; on 429, 5xx or a network failure the document is read again and the next candidate is tried.
   */
  async request(list: 'api' | 'pub', path: string, init?: Parameters<HttpFetch>[1]): Promise<HttpOutcome> {
    if (!this.doc) await this.read();
    const tried: string[] = [];
    let status: number | null = null;
    let retryAfterS: number | null = null;
    let last: HttpResponse | null = null;
    for (;;) {
      const candidates = this.doc ? this.doc[list] : [];
      const held = this.preferred[list];
      const ordered = held !== null && candidates.includes(held) ? [held, ...candidates.filter((c) => c !== held)] : candidates;
      const base = ordered.find((c) => !tried.includes(c));
      if (base === undefined) return { ok: false, status, retryAfterS, tried, last };
      tried.push(base);
      try {
        const response = await this.fetch(base + path, init);
        if (response.status !== 429 && response.status < 500) {
          this.preferred[list] = base;
          return { ok: true, response, base };
        }
        status = response.status;
        retryAfterS = retryAfterSeconds(response);
        last = response;
      } catch {
        status = null;
        retryAfterS = null;
        last = null;
      }
      // (This candidate is busy, broken or gone: a stage move or a new publisher is in the document as it now reads.)
      if (this.preferred[list] === base) this.preferred[list] = null;
      await this.read().catch(() => undefined);
    }
  }

  /**
   * The socket opener of a session (`NetSessionOptions.connect`): the document is read again before every
   * attempt, then `open` is called with the gateway to try. The transport returned stands 'connecting' while
   * the document is read.
   */
  connector(open: (gateUrl: string) => Transport, scheduler: Pick<Scheduler, 'setTimer'>): (attempt: number, nextCandidate: boolean) => Transport {
    let lastUrl: string | null = null;
    let lastOpened = true;
    return (_attempt, nextCandidate) => {
      const follow = nextCandidate || !lastOpened;
      const t = new DeferredTransport(async () => {
        const doc = await this.read();
        if (doc.gate.length === 0) throw new EndpointError('the endpoint document lists no gateway');
        const at = lastUrl !== null ? doc.gate.indexOf(lastUrl) : -1;
        const url = follow && at >= 0 ? doc.gate[(at + 1) % doc.gate.length]! : doc.gate[0]!;
        lastUrl = url;
        lastOpened = false;
        return open(url);
      }, (fn) => void scheduler.setTimer(0, fn));
      t.onOpened = () => (lastOpened = true);
      this.lastGate = () => lastUrl;
      return t;
    };
  }

  private lastGate: () => string | null = () => null;

  /** The gateway the newest connection attempt went to (for the link panel and the tests); null before the first. */
  get gate(): string | null {
    return this.lastGate();
  }
}

/**
 * A transport that is 'connecting' until an asynchronous step has produced the real one (the read of the
 * endpoint document), and is that one from then on. A failure of the step closes it as a network failure.
 */
export class DeferredTransport implements Transport {
  private inner: Transport | null = null;
  private handler: TransportHandler | null = null;
  private closed: CloseInfo | null = null;
  private cancelled = false;
  onOpened: (() => void) | null = null;

  /**
   * `later` runs a function in a timer task of its own. THE CLOSE OF THE SOCKET IS TOLD THROUGH IT, one task
   * after it happened: a gateway in standby sends its refusal and closes, the session layer answers the
   * refusal with "the next candidate, now" (a backoff of zero), and its driver lets time pass BEFORE it hands
   * a transport event to the session (`ClientDriver.enter`: `tick`, then the event). A close that arrives in
   * the task after the refusal therefore finds the session already waiting for the NEXT socket, is taken for
   * the loss of that one, and the fall-back that should be instant costs a backoff and a second refusal
   * (measured: 4.3 s where it is 0.6 s). Told a task later, the close finds the old socket replaced and is
   * dropped by the driver, as a close of a socket nobody waits for should be. (Request server-persistence-4,
   * item 6: the cure belongs in the driver.)
   */
  constructor(make: () => Promise<Transport>, later: (fn: () => void) => void) {
    make().then(
      (inner) => {
        if (this.cancelled) {
          inner.close(CLOSE.normal, 'cancelled');
          return;
        }
        this.inner = inner;
        inner.setHandler({
          open: () => {
            this.onOpened?.();
            this.handler?.open?.();
          },
          frame: (bytes) => this.handler?.frame(bytes),
          close: (info) => later(() => this.handler?.close(info)),
        });
        // (A transport that was made open, as a loopback's end is, never calls `open`.)
        if (inner.state === 'open') {
          this.onOpened?.();
          this.handler?.open?.();
        }
      },
      (e: unknown) => {
        if (this.cancelled) return;
        this.closed = { code: CLOSE.abnormal, reason: e instanceof Error ? e.message : String(e), clean: false };
        this.handler?.close(this.closed);
      },
    );
  }

  get kind(): string {
    return this.inner ? this.inner.kind : 'deferred';
  }

  get state(): TransportState {
    if (this.inner) return this.inner.state;
    return this.closed || this.cancelled ? 'closed' : 'connecting';
  }

  get bufferedAmount(): number {
    return this.inner ? this.inner.bufferedAmount : 0;
  }

  setHandler(handler: TransportHandler): void {
    this.handler = handler;
  }

  send(frame: Uint8Array): void {
    this.inner?.send(frame);
  }

  close(code?: number, reason?: string): void {
    if (this.inner) {
      this.inner.close(code, reason);
      return;
    }
    if (this.cancelled || this.closed) return;
    this.cancelled = true;
    this.handler?.close({ code: code ?? CLOSE.normal, reason: reason ?? '', clean: true });
  }
}
