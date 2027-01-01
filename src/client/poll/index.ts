/**
 * THE POLLER OF THE PUBLIC DOCUMENTS (14 tier C2): what is the same for every
 * viewer comes over HTTP from the publisher (`pub` of the endpoint document), never over the socket.
 *
 *   live.json        presence, lobbies, the feed, the pads with the wait per class: the menu's picture. Polled
 *                    while the poller runs and the tab is visible, every `pollAfterS` of the document itself
 *                    (4 s by default) with jitter. It fills `ClientStores.presence`, `feed` and `pads`.
 *   census/<soi>     the public census of a sphere of influence: a snapshot, then sequence-numbered deltas
 *                    (`?since=<seq>`), polled ONLY WHILE THE MAP IS OPEN on that sphere. It fills
 *                    `ClientStores.census` through `ClientCensus` (merged with the socket's relevant set).
 *
 * THE PUBLISHER'S WORD IS OBEYED: the next request of a document is `pollAfterS` after the last answer; a 429
 * waits its `Retry-After` (and the request goes to the next candidate first: `Endpoints.request`); THE LAST
 * DOCUMENT IS KEPT MEANWHILE and `state` says 'busy', which the menu words as "the lobby is busy". A failure
 * of every candidate doubles the wait up to `MAX_BACKOFF_S`.
 *
 * The census travels in the wire's document codec (`decodeDocument` of src/net); live.json is JSON, the
 * `LiveDocument` of src/core/contracts/net.ts (the publisher's and the poller's one type since the lead's
 * decision on request lead-15: every member is in every document, so the poller's own type with its optional
 * members is gone). A body that is not that document (no `pollAfterS`, a member that is no list) is a failed
 * request: the last picture stays. A SESSION THAT LIVES IS NO ANONYMOUS READER: its token goes with live.json
 * as it goes with the census (server-persistence's hand-off, section 0: such a request is never refused and
 * is outside the day's anonymous budget).
 */
import type { BodyId } from '@/core/contracts/defs';
import type { LiveDocument, LobbySummary } from '@/core/contracts/net';
import type { CensusDocument } from '@/core/contracts/wire';
import type { Scheduler } from '@/net';
import type { Endpoints } from '../endpoints';
import type { ClientCensus } from '../link/census';
import type { NetStores } from '../link/stores';

export type { LiveDocument };

/** True when a parsed body is the publisher's `LiveDocument` (every member present, of its kind). */
export function isLiveDocument(x: unknown): x is LiveDocument {
  if (typeof x !== 'object' || x === null) return false;
  const d = x as Partial<Record<keyof LiveDocument, unknown>>;
  return typeof d.pollAfterS === 'number' && typeof d.summary === 'object' && d.summary !== null && Array.isArray(d.lobbies) && Array.isArray(d.feed) && Array.isArray(d.pads);
}

export type PollState =
  /** Not polled now (the poller is stopped, the tab is hidden, the map is closed). */
  | 'idle'
  /** The last request was answered with a document. */
  | 'ok'
  /** The publisher answered 429: the last document is kept. */
  | 'busy'
  /** No candidate could be reached, or every one failed: the last document is kept. */
  | 'unreachable';

/** The wait when a document does not say, s (13.1: 4 s by default), and the longest wait after failures, s. */
export const DEFAULT_POLL_S = 4;
export const MAX_BACKOFF_S = 30;
/** The share of a wait that jitter adds or takes (13.1: "every 3 to 5 s with jitter" about 4 s). */
const JITTER = 0.25;

export interface PollerOptions {
  endpoints: Endpoints;
  scheduler: Scheduler;
  /** [0, 1) for the jitter. */
  random: () => number;
  stores: NetStores;
  census: ClientCensus;
  /** The census document of a response's bytes (`decodeDocument` of src/net); null when they are none. */
  decodeCensus: (bytes: Uint8Array) => CensusDocument | null;
  /** The token of a live session, sent with every request of a public document (a player in flight is not an anonymous reader, 13.1); null: none. */
  sessionToken?: () => string | null;
}

interface Line {
  timer: ReturnType<Scheduler['setTimer']> | null;
  state: PollState;
  /** Failures in a row (the backoff's exponent), and whether a request is out. */
  failures: number;
  busy: boolean;
  /** The last request carried no session's token. */
  stranger: boolean;
  /** Requests made, documents taken, 429s obeyed. */
  requests: number;
  taken: number;
  throttled: number;
}

const line = (): Line => ({ timer: null, state: 'idle', failures: 0, busy: false, stranger: false, requests: 0, taken: 0, throttled: 0 });

export class PublicPoller {
  private running = false;
  private hidden = false;
  private readonly live = line();
  private readonly spheres = new Map<BodyId, Line>();

  constructor(private readonly o: PollerOptions) {}

  /** The menu is up (or a flight wants the presence): live.json is polled from now. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.wake();
  }

  stop(): void {
    this.running = false;
    this.clear(this.live);
    for (const l of this.spheres.values()) this.clear(l);
  }

  /** The tab was hidden or shown: nothing is polled while it is hidden, and everything at once when it is back. */
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    if (hidden) {
      this.clear(this.live);
      for (const l of this.spheres.values()) this.clear(l);
    } else this.wake();
  }

  /** A session was opened: what was refused to a stranger until her limit ends is asked for again at once, with the session's token. */
  signedIn(): void {
    const { presence } = this.o.stores;
    presence.set({ ...presence.get(), lobbies: this.toMe(presence.get().lobbies) });
    for (const l of [this.live, ...this.spheres.values()]) {
      if (l.state !== 'busy') continue;
      this.o.scheduler.clearTimer(l.timer);
      l.timer = null;
    }
    this.wake();
  }

  /** The map is open on these spheres of influence (none: the map is closed, no census is polled and the documents' entries leave the store). */
  setMap(bodies: readonly BodyId[]): void {
    for (const [soi, l] of this.spheres) {
      if (bodies.includes(soi)) continue;
      this.clear(l);
      this.spheres.delete(soi);
      this.o.census.dropSphere(soi);
    }
    for (const soi of bodies) if (!this.spheres.has(soi)) this.spheres.set(soi, line());
    this.o.stores.census.set(this.o.census.get());
    this.wake();
  }

  liveState(): PollState {
    return this.live.state;
  }

  censusState(soi: BodyId): PollState {
    return this.spheres.get(soi)?.state ?? 'idle';
  }

  /** Requests made, documents taken and 429s obeyed, of live.json and of every census together. */
  get counts(): { live: { requests: number; taken: number; throttled: number }; census: { requests: number; taken: number; throttled: number } } {
    const census = { requests: 0, taken: 0, throttled: 0 };
    for (const l of this.spheres.values()) {
      census.requests += l.requests;
      census.taken += l.taken;
      census.throttled += l.throttled;
    }
    return { live: { requests: this.live.requests, taken: this.live.taken, throttled: this.live.throttled }, census };
  }

  private clear(l: Line): void {
    this.o.scheduler.clearTimer(l.timer);
    l.timer = null;
    l.state = 'idle';
  }

  private active(): boolean {
    return this.running && !this.hidden;
  }

  /** Every line that should be polled and has neither a timer nor a request out asks now. */
  private wake(): void {
    if (!this.active()) return;
    if (this.live.timer === null && !this.live.busy) void this.pollLive();
    for (const [soi, l] of this.spheres) if (l.timer === null && !l.busy) void this.pollCensus(soi, l);
  }

  private again(l: Line, seconds: number, ask: () => void): void {
    if (!this.active()) return;
    const wait = seconds * (1 + JITTER * (2 * this.o.random() - 1));
    l.timer = this.o.scheduler.setTimer(Math.max(0, wait * 1000), () => {
      l.timer = null;
      if (this.active()) ask();
    });
  }

  /** What a failed request waits: the publisher's Retry-After when it gave one, else a doubling backoff. */
  private failed(l: Line, status: number | null, retryAfterS: number | null): number {
    l.failures++;
    if (status === 429) {
      l.state = 'busy';
      l.throttled++;
      // (The session opened while the stranger's request was out.)
      if (l.stranger && (this.o.sessionToken?.() ?? null) !== null) return 0;
    } else l.state = 'unreachable';
    return retryAfterS ?? Math.min(MAX_BACKOFF_S, DEFAULT_POLL_S * 2 ** Math.min(6, l.failures - 1));
  }

  private async pollLive(): Promise<void> {
    const l = this.live;
    l.busy = true;
    l.requests++;
    let wait = DEFAULT_POLL_S;
    try {
      const token = this.o.sessionToken?.() ?? null;
      l.stranger = token === null;
      const out = await this.o.endpoints.request('pub', '/live.json', token !== null ? { headers: { authorization: `Bearer ${token}` } } : undefined);
      if (!out.ok) wait = this.failed(l, out.status, out.retryAfterS);
      else if (out.response.status !== 200) wait = this.failed(l, out.response.status, null);
      else {
        const doc: unknown = await out.response.json();
        if (!isLiveDocument(doc)) wait = this.failed(l, null, null);
        else {
          this.takeLive(doc);
          l.failures = 0;
          l.taken++;
          l.state = 'ok';
          if (doc.pollAfterS > 0) wait = doc.pollAfterS;
        }
      }
    } catch {
      wait = this.failed(l, null, null);
    }
    l.busy = false;
    this.again(l, wait, () => void this.pollLive());
  }

  /** The lobbies as they are to this reader: `queued` is said to whoever is not in yet, and a pilot who is in may launch. */
  private toMe(lobbies: readonly LobbySummary[]): readonly LobbySummary[] {
    if ((this.o.sessionToken?.() ?? null) === null) return lobbies;
    return lobbies.map((l) => (l.status === 'queued' ? { ...l, status: 'open' } : l));
  }

  private takeLive(doc: LiveDocument): void {
    const s = this.o.stores;
    s.presence.set({ lobbies: this.toMe(doc.lobbies), summary: doc.summary });
    // (The whole ticker and every pad of every site: each replaces what the store holds.)
    s.feed.set(doc.feed);
    s.pads.set(doc.pads);
  }

  private async pollCensus(soi: BodyId, l: Line): Promise<void> {
    l.busy = true;
    l.requests++;
    let wait = DEFAULT_POLL_S;
    let now = false;
    try {
      const seq = this.o.census.seqOf(soi);
      const token = this.o.sessionToken?.() ?? null;
      l.stranger = token === null;
      const out = await this.o.endpoints.request('pub', `/census/${encodeURIComponent(soi)}${seq !== null ? `?since=${seq}` : ''}`, token !== null ? { headers: { authorization: `Bearer ${token}` } } : undefined);
      if (!out.ok) wait = this.failed(l, out.status, out.retryAfterS);
      else if (out.response.status !== 200) wait = this.failed(l, out.response.status, null);
      else {
        const doc = this.o.decodeCensus(new Uint8Array(await out.response.arrayBuffer()));
        if (!doc || doc.soi !== soi) wait = this.failed(l, null, null);
        else {
          const outcome = this.o.census.document(doc);
          // (A delta against a state this client does not hold: what it holds of the sphere is dropped and the snapshot is asked for at once.)
          if (outcome === 'needSnapshot') {
            this.o.census.dropSphere(soi);
            now = true;
          }
          this.o.stores.census.set(this.o.census.get());
          l.failures = 0;
          l.taken++;
          l.state = 'ok';
          if (doc.pollAfterS > 0) wait = doc.pollAfterS;
        }
      }
    } catch {
      wait = this.failed(l, null, null);
    }
    l.busy = false;
    if (this.spheres.get(soi) !== l) return;
    this.again(l, now ? 0 : wait, () => void this.pollCensus(soi, l));
  }
}

/** Weak-client mode (`UniverseRules.planning.weakClientCpuScore`): a client whose calibration score is below the rule's plans on the server and takes the lighter paths. No score, or no threshold in the rules: not weak. */
export function isWeakClient(cpuScore: number | null | undefined, weakClientCpuScore: number | null): boolean {
  return cpuScore != null && weakClientCpuScore !== null && cpuScore < weakClientCpuScore;
}
