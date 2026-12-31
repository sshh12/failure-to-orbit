/**
 * `pub`, THE ONE PUBLISHER: the documents that are the same for every
 * viewer, over HTTP, never over a socket. It is one module: it runs inside `game` today, inside `dir` in the
 * split, and is what `ROLES=pub` starts as a service of its own behind the CDN later. It holds no game rule:
 * the directory builds a document when it is asked (`DocumentSource`), this module caches it for a second,
 * says when to ask again and bounds what it sends.
 *
 *   GET /live.json        `LiveDocument` (JSON): presence, the lobby, the feed ticker, every pad
 *   GET /status.json      `StatusDocument` (JSON)
 *   GET /census/<soi>     the bytes of `encodeDocument(CensusSnapshotDocument)`; with `?since=<seq>` the delta from
 *                         that sequence number, or the snapshot when the base is no longer kept
 *
 * WHAT BOUNDS IT (each number a setting, `PublisherSettings`):
 *   1. A document is built at most once a second (the cache), and never while nobody asks.
 *   2. THE REQUEST BUDGET (50 a second at stage 0) protects the thread: every document carries `pollAfterS`,
 *      4 s while the readers' requests fit the budget and stretched up to 30 s when they do not. The stretch is
 *      what brings the readers BACK INSIDE the budget: the publisher estimates how many readers poll it (each
 *      request counts for the interval its reader was told, summed over the last 30 s) and tells them the
 *      interval at which that many readers make exactly the budget. Beyond FOUR TIMES the budget in one second
 *      an anonymous request is answered 429 with `Retry-After`. ONE SENDER HAS A RATE OF ITS OWN BEFORE THAT, and
 *      what it is refused there is counted in nothing that others share.
 *   3. THE BYTE BUDGETS protect the bill (./budget.ts `RouteBytes`): a day's bytes for strangers with a share of it
 *      per address (a fifth of it once half of the day is spent: `LATE_SHARE`), and another for signed-in pilots
 *      (`authorization: Bearer <token>`) with a share per account: a player in flight keeps the census for the map when
 *      strangers have spent theirs. From half of the strangers' day `pollAfterS` is at its maximum; once it is spent a
 *      request is answered 429 until 00:00 UTC.
 *   4. `/status.json` IS THE LAST TO GO: a page cannot start without it, it is a few hundred bytes, and it is built once
 *      a second whoever asks. It is outside the shared request budget, and a tenth more than the day's bytes is kept for it.
 *
 * The module speaks in plain values (`PubRequest` -> `PubResponse`): the role that holds it writes the
 * response, and a test drives five hundred readers through it without a socket.
 */
import { gzipSync } from 'node:zlib';
import type { LiveDocument, LobbySummary, StatusDocument } from '@/core/contracts/net';
import type { CensusDocument } from '@/core/contracts/wire';
import type { CensusAnswer, LiveAnswer, LobbyFacts, StatusAnswer } from '../link/messages';
import { accountOfToken } from '../gate/sessionToken';
import { RequestRate, RouteBytes, type DayBudget, type RouteByteSettings } from './budget';

export interface PublisherSettings extends RouteByteSettings {
  /** `pollAfterS` while the requests fit the budget, and its maximum, s (13.1: 4 and 30). */
  pollS: number;
  pollMaxS: number;
  /** Requests a second the publisher is meant to carry (50 at stage 0), and the multiple of it beyond which an anonymous request is refused (4). */
  requestBudget: number;
  refuseFactor: number;
  /** How long a built document is served, ms (1000). */
  cacheMs: number;
  /** Requests a second one signed-in account, and one address without a session, are served after a burst; beyond, 429. */
  tokenRequestsPerS: number;
  tokenBurst: number;
  addressRequestsPerS: number;
  addressBurst: number;
}

export const PUBLISHER_DEFAULTS: PublisherSettings = { pollS: 4, pollMaxS: 30, requestBudget: 50, refuseFactor: 4, cacheMs: 1000, bytesPerDay: 2e9, perAddressBytesPerDay: 50e6, sessionBytesPerDay: 1e9, perAccountBytesPerDay: 100e6, tokenRequestsPerS: 5, tokenBurst: 20, addressRequestsPerS: 10, addressBurst: 40 };

/** The directory, asked for a document (in `game`: the shard's isolate over the role link). */
export interface DocumentSource {
  live(): Promise<LiveAnswer>;
  status(): Promise<StatusAnswer>;
  census(soi: string, since: number | null): Promise<CensusAnswer>;
}

/** What the process knows of its lobby and the directory does not. */
export interface LobbyIdentity {
  id: string;
  name: string;
  region: string;
  kind: LobbySummary['kind'];
  build: string;
  defsHash: string;
  /** The ground in force: tile set -> contentHash. */
  tiles: Record<string, string>;
  /** The admission cap; null: lifted (a rehearsal with the operator switch on). */
  softCap: number | null;
  /** The server is busy: whoever comes waits in the queue, however few are in. */
  busy: boolean;
  timeModelSummary: string;
}

export interface PublisherDeps {
  settings: PublisherSettings;
  /** Wall clock, ms. */
  now: () => number;
  /** Null while the process cannot ask its directory (standby, starting, draining): `status.json` still answers. */
  source: () => DocumentSource | null;
  state: () => StatusDocument['state'];
  lobby: () => LobbyIdentity;
  /** Whether a bearer token is the token of a session whose socket stands. */
  liveSession: (token: string) => boolean;
  encodeCensus: (document: CensusDocument) => Uint8Array;
  /** Bytes that left: out of the anonymous day (the egress route `documents`) or out of the pilots' (`documents.session`). */
  sent: (bytes: number, address: string, anonymous: boolean) => void;
}

export interface PubRequest {
  method: string;
  /** The path without its query, and the query's `since`. */
  path: string;
  since: string | null;
  authorization: string | null;
  acceptsGzip: boolean;
  address: string;
}

export interface PubResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface PublisherStats {
  requests: number;
  served: number;
  /** Served out of the bytes of signed-in pilots. */
  servedSession: number;
  builds: number;
  refusedRate: number;
  refusedBytes: number;
  refusedAddress: number;
  /** Refused because the request's account was past its own rate. */
  refusedToken: number;
  /** A document the directory could not be asked for (standby, starting, draining, or no answer in time). */
  unavailable: number;
  bytes: number;
  bytesAnonymous: number;
  /** Census snapshots answered from the bytes encoded for the same snapshot before, and census requests whose base the directory no longer keeps, answered by the sphere's snapshot of the second without asking for a build. */
  snapshotsReused: number;
  basesNotKept: number;
}

interface Built {
  at: number;
  status: number;
  type: string;
  raw: Uint8Array;
  gz: Uint8Array | null;
  pollAfterS: number;
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' };
export const PREFLIGHT: Record<string, string> = { ...CORS, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Max-Age': '600', 'Content-Length': '0' };
const WINDOW_S = 30;
/** Below this a body is sent as it is (the gzip container would add to it). */
const GZIP_FROM = 256;
/** Distinct census requests kept in one cache lifetime; beyond it a delta is answered by its sphere's snapshot. */
const CACHE_KEYS = 256;

export function lobbySummaryOf(id: LobbyIdentity, facts: LobbyFacts, state: StatusDocument['state']): LobbySummary {
  // (An empty lobby takes one however busy the server is: `LoadGate.cap`.)
  const full = id.softCap !== null && (facts.online >= id.softCap || (id.busy && facts.online > 0));
  return {
    id: id.id,
    name: id.name,
    kind: id.kind,
    region: id.region,
    rttMs: null,
    online: facts.online,
    softCap: id.softCap ?? Number.MAX_SAFE_INTEGER,
    flying: facts.flying,
    shipsSaved: facts.shipsSaved,
    stations: facts.stations,
    liveTick: facts.liveTick,
    rulesId: facts.rulesId,
    rulesVersion: facts.rulesVersion,
    timeModelSummary: id.timeModelSummary,
    status: state !== 'open' ? 'maintenance' : full ? 'queued' : 'open',
    position: null,
    etaSeconds: null,
    // (Whether THIS reader's build is the lobby's is the reader's to say: it compares `StatusDocument.build` and `defsHash`.)
    buildCompatible: true,
  };
}

export class Publisher {
  readonly bytes: RouteBytes;
  readonly stats: PublisherStats = { requests: 0, served: 0, servedSession: 0, builds: 0, refusedRate: 0, refusedBytes: 0, refusedAddress: 0, refusedToken: 0, unavailable: 0, bytes: 0, bytesAnonymous: 0, snapshotsReused: 0, basesNotKept: 0 };
  private readonly accountRate: RequestRate;
  private readonly addressRate: RequestRate;
  private readonly cache = new Map<string, { at: number; built: Promise<Built | null> }>();
  /** Per sphere: the bases the directory's book still keeps (its last answer's word), and the snapshot as last encoded. */
  private readonly censusKept = new Map<string, { from: number; to: number }>();
  private readonly censusSnapshots = new Map<string, { seq: number; wallMs: number; pollAfterS: number; built: Built }>();
  /** Per second of the last `WINDOW_S`: requests, and the sum of the intervals their readers were told. */
  private readonly seconds = new Map<number, { requests: number; told: number }>();
  private firstRequestAt: number | null = null;
  /** Since when `pollAfterS` has been above its base, ms of wall time; null while it is not (the trigger for `pub` behind the CDN, 16.2). */
  private stretchedSince: number | null = null;
  /** The last facts the directory stated (what /ops reads without asking again). */
  lastFacts: LobbyFacts | null = null;

  constructor(private readonly deps: PublisherDeps) {
    const st = deps.settings;
    this.bytes = new RouteBytes(st, deps.now);
    this.accountRate = new RequestRate(st.tokenRequestsPerS, st.tokenBurst, deps.now);
    this.addressRate = new RequestRate(st.addressRequestsPerS, st.addressBurst, deps.now);
  }

  /** The anonymous day. */
  get day(): DayBudget {
    return this.bytes.day;
  }

  /** How many addresses it was sent to today (what /ops states). */
  get addresses(): { addresses: number } {
    return { addresses: this.bytes.addresses.keys };
  }

  private second(now: number): { requests: number; told: number } {
    const s = Math.floor(now / 1000);
    let b = this.seconds.get(s);
    if (!b) {
      for (const k of this.seconds.keys()) if (k <= s - WINDOW_S) this.seconds.delete(k);
      this.seconds.set(s, (b = { requests: 0, told: 0 }));
    }
    return b;
  }

  /** How many readers poll, estimated: each request of the last 30 s counts for the interval its reader was told. */
  readers(now = this.deps.now()): number {
    if (this.firstRequestAt === null) return 0;
    const s = Math.floor(now / 1000);
    let told = 0;
    for (const [k, b] of this.seconds) if (k > s - WINDOW_S) told += b.told;
    const span = Math.min(WINDOW_S, Math.max(this.deps.settings.pollS, (now - this.firstRequestAt) / 1000));
    return told / span;
  }

  /** Requests a second over the last ten seconds. */
  rate(now = this.deps.now()): number {
    const s = Math.floor(now / 1000);
    let n = 0;
    for (const [k, b] of this.seconds) if (k > s - 10 && k <= s) n += b.requests;
    return n / 10;
  }

  /** What a document built now tells its readers. */
  pollAfterS(now = this.deps.now()): number {
    const st = this.deps.settings;
    // (The interval at which the estimated readers make the budget; a tenth of slack, so that readers who just fit it are not moved by the estimate's own noise.)
    const need = this.readers(now) / st.requestBudget;
    const p = this.day.half ? st.pollMaxS : need <= st.pollS * 1.1 ? st.pollS : Math.min(st.pollMaxS, Math.ceil(need));
    if (p > st.pollS) this.stretchedSince ??= now;
    else this.stretchedSince = null;
    return p;
  }

  /** For how long the stretch has been on, s (0: it is not). */
  stretchedForS(now = this.deps.now()): number {
    return this.stretchedSince === null ? 0 : (now - this.stretchedSince) / 1000;
  }

  private refuse(status: number, error: string, retryAfterS: number, address: string): PubResponse {
    const body = Buffer.from(JSON.stringify({ error, retryAfterS }));
    // (A refusal's few bytes are metered as a session's are: counted, and outside the budget they would otherwise close for good.)
    this.deps.sent(body.length, address, false);
    this.stats.bytes += body.length;
    return { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': String(retryAfterS), 'Content-Length': String(body.length) }, body };
  }

  private async build(route: 'live' | 'status' | 'census', soi: string, since: number | null, pollAfterS: number): Promise<Built | null> {
    const d = this.deps;
    const at = d.now();
    const json = (value: unknown): Built => ({ at, status: 200, type: 'application/json; charset=utf-8', raw: Buffer.from(JSON.stringify(value)), gz: null, pollAfterS });
    const source = d.source();
    this.stats.builds++;
    if (route === 'status') {
      // (A process that cannot ask its directory still says what it is: a client reads `maintenance` and waits.)
      const id = d.lobby();
      const facts = source ? (this.lastFacts = (await source.status()).lobby) : this.lastFacts;
      const doc: StatusDocument = { pollAfterS, state: d.state(), build: id.build, defsHash: id.defsHash, rulesId: facts?.rulesId ?? '', rulesVersion: facts?.rulesVersion ?? 0, liveTick: facts?.liveTick ?? 0, tiles: id.tiles, online: facts?.online ?? 0, softCap: id.softCap ?? Number.MAX_SAFE_INTEGER };
      return json(doc);
    }
    if (!source) return null;
    if (route === 'live') {
      const a = await source.live();
      this.lastFacts = a.lobby;
      const doc: LiveDocument = { pollAfterS, summary: a.summary, lobbies: [lobbySummaryOf(d.lobby(), a.lobby, d.state())], feed: a.feed, pads: a.pads };
      return json(doc);
    }
    const a = await source.census(soi, since);
    if (!a.document) return { at, status: 404, type: 'application/json; charset=utf-8', raw: Buffer.from(JSON.stringify({ error: 'No such sphere of influence' })), gz: null, pollAfterS };
    if (a.kept) this.censusKept.set(soi, a.kept);
    // A SNAPSHOT IS ENCODED ONCE (review 1, finding 7: 52 ms of this thread at the object cap, and it was encoded
    // again for every distinct base that the directory answered with it): the snapshot of a sphere at a sequence
    // number and an instant is one document, whichever request it answers.
    if (a.document.type === 'censusSnapshot') {
      const have = this.censusSnapshots.get(soi);
      if (have && have.seq === a.document.seq && have.wallMs === a.document.wallMs && have.pollAfterS === pollAfterS) {
        this.stats.snapshotsReused++;
        return { ...have.built, at };
      }
      const built: Built = { at, status: 200, type: 'application/octet-stream', raw: d.encodeCensus({ ...a.document, pollAfterS }), gz: null, pollAfterS };
      this.censusSnapshots.set(soi, { seq: a.document.seq, wallMs: a.document.wallMs, pollAfterS, built });
      return built;
    }
    return { at, status: 200, type: 'application/octet-stream', raw: d.encodeCensus({ ...a.document, pollAfterS }), gz: null, pollAfterS };
  }

  private cached(key: string, now: number, build: () => Promise<Built | null>): Promise<Built | null> {
    const have = this.cache.get(key);
    if (have && now - have.at < this.deps.settings.cacheMs) return have.built;
    for (const [k, c] of this.cache) if (now - c.at >= this.deps.settings.cacheMs) this.cache.delete(k);
    const built = build().catch(() => null);
    this.cache.set(key, { at: now, built });
    return built;
  }

  private lobbyList: { at: number; value: Promise<LobbySummary[] | null> } | null = null;

  /** The lobby list (the API's `GET /api/lobbies`): this publisher's one lobby, asked of the directory at most once in a cache lifetime; null while it cannot be asked. */
  lobbies(): Promise<LobbySummary[] | null> {
    const d = this.deps;
    const now = d.now();
    if (this.lobbyList && now - this.lobbyList.at < d.settings.cacheMs) return this.lobbyList.value;
    const source = d.source();
    const value: Promise<LobbySummary[] | null> = source
      ? source.status().then(
          (a) => [lobbySummaryOf(d.lobby(), (this.lastFacts = a.lobby), d.state())],
          () => null,
        )
      : Promise.resolve(null);
    this.lobbyList = { at: now, value };
    return value;
  }

  /** A request for one of the publisher's routes; null for a path that is not one of them. */
  async handle(req: PubRequest): Promise<PubResponse | null> {
    let census: string | null = null;
    if (req.path.startsWith('/census/')) {
      try {
        census = decodeURIComponent(req.path.slice('/census/'.length));
      } catch {
        // (A path that is no URL encoding names no sphere: not one of the publisher's routes.)
        census = '';
      }
    }
    const route = req.path === '/live.json' ? 'live' : req.path === '/status.json' ? 'status' : census !== null && census !== '' && !census.includes('/') ? 'census' : null;
    if (route === null) return null;
    if (req.method === 'OPTIONS') return { status: 204, headers: PREFLIGHT, body: new Uint8Array(0) };
    if (req.method !== 'GET' && req.method !== 'HEAD') return { status: 405, headers: { ...CORS, Allow: 'GET, OPTIONS', 'Content-Length': '0' }, body: new Uint8Array(0) };
    const d = this.deps;
    const st = d.settings;
    const now = d.now();
    this.firstRequestAt ??= now;
    const second = this.second(now);
    this.stats.requests++;
    const token = req.authorization !== null && /^Bearer \S+$/.test(req.authorization) ? req.authorization.slice(7) : null;
    const account = token !== null && d.liveSession(token) ? accountOfToken(token) : null;
    if (!(account !== null ? this.accountRate.take(account) : this.addressRate.take(req.address))) {
      if (account !== null) this.stats.refusedToken++;
      else this.stats.refusedAddress++;
      return this.refuse(429, 'Too many requests at once: trying again in a second', 1, req.address);
    }
    second.requests++;
    const tell = this.pollAfterS(now);
    const payer = this.bytes.payer(account);
    if (payer === null) {
      if (route !== 'status' && second.requests > st.refuseFactor * st.requestBudget) {
        this.stats.refusedRate++;
        second.told += tell;
        return this.refuse(429, `The lobby is busy: trying again in ${tell} seconds`, tell, req.address);
      }
      const no = this.bytes.refusal(req.address, route === 'status');
      if (no) {
        if (no.of === 'day') this.stats.refusedBytes++;
        else this.stats.refusedAddress++;
        second.told += st.pollMaxS;
        return this.refuse(429, no.reason, no.retryAfterS, req.address);
      }
    }
    const since = route === 'census' && req.since !== null && /^\d{1,15}$/.test(req.since) ? Number(req.since) : null;
    let key = route === 'census' ? `census/${census}/${since ?? ''}` : route;
    // (More distinct bases than the cache holds in a second: the snapshot is every reader's answer.)
    if (route === 'census' && since !== null && !this.cache.has(key) && this.cache.size >= CACHE_KEYS) key = `census/${census}/`;
    // A BASE THE DIRECTORY NO LONGER KEEPS IS THE SNAPSHOT'S QUESTION (review 1, finding 7: one build for every
    // distinct base a reader named): by the range the directory's last answer for the sphere stated, such a
    // request shares the snapshot's entry of the second, and nothing is asked for it.
    if (route === 'census' && since !== null && key !== `census/${census}/`) {
      const kept = this.censusKept.get(census ?? '');
      if (kept && (since < kept.from || since > kept.to)) {
        key = `census/${census}/`;
        this.stats.basesNotKept++;
      }
    }
    const built = await this.cached(key, now, () => this.build(route, census ?? '', key.endsWith('/') ? null : since, tell));
    if (!built) {
      this.stats.unavailable++;
      second.told += st.pollS;
      return this.refuse(503, 'The lobby is not open', st.pollS, req.address);
    }
    second.told += built.pollAfterS;
    let body = built.raw;
    const headers: Record<string, string> = { ...CORS, 'Content-Type': built.type, 'Cache-Control': built.status === 200 ? 'public, max-age=1, s-maxage=1' : 'no-store', Vary: 'Accept-Encoding, Authorization' };
    if (req.acceptsGzip && built.raw.length >= GZIP_FROM) {
      body = built.gz ??= gzipSync(built.raw);
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = String(body.length);
    this.stats.served++;
    this.stats.bytes += body.length;
    if (payer !== null) this.stats.servedSession++;
    else this.stats.bytesAnonymous += body.length;
    this.bytes.add(payer, req.address, body.length);
    d.sent(body.length, req.address, payer === null);
    return { status: built.status, headers, body: req.method === 'HEAD' ? new Uint8Array(0) : body };
  }
}
