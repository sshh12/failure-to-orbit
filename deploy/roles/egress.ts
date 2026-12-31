/**
 * The egress meter: bytes sent to the internet, counted in process per route, with a
 * daily budget per route and a share of it per client address, both reset at 00:00 UTC. One instance per process,
 * created by the program entry and handed to every role, so the budgets of one process are counted in one place.
 *
 * Every number is a setting. The meter admits a response before its first byte (`admit`: its length is
 * reserved against the route's daily budget and the address's share, and a stream slot is taken), so the
 * budgets are a hard stop however many responses run at once; `settle` gives back what an aborted response did
 * not send. It reports a snapshot for /ops and the capacity report. Time is injected (tests move the clock).
 * Counted: body bytes. Not counted: response headers (a few hundred bytes a response).
 */

import { DayShare, LATE_SHARE, spentWords } from '../../server/pub/budget';

export interface EgressOptions {
  /** Route -> daily byte budget. A route without one is metered but never refused. */
  budgets: Record<string, number>;
  /** Route -> the most of its day that one client address is sent, bytes. */
  perAddress?: Record<string, number>;
  /** The routes of small answers, of which an address gets less once half of the day is spent (`LATE_SHARE`). */
  small?: readonly string[];
  now?: () => number;
  /** Route -> concurrent responses allowed in the process and per client address. */
  streams?: Record<string, { total: number; perAddress: number }>;
  /** Told once a day for each route and limit that refuses: the operator's only sign that players are turned away. */
  refusing?: (route: string, limit: AdmissionRefusal, opensInS: number) => void;
}

export type AdmissionRefusal = 'budget' | 'address' | 'streams';

/** An admitted response: its bytes are counted already; `settle` gives back the unsent part and the slot. */
export interface Admission {
  bytes: number;
  settle(sent: number): void;
}

export interface RouteSnapshot {
  used: number;
  budget: number | null;
  refused: number;
  requests: number;
}

export interface EgressSnapshot {
  day: string;
  routes: Record<string, RouteSnapshot>;
  /** Seconds until the counters reset. */
  resetInS: number;
}

export class EgressMeter {
  private day = '';
  private readonly used = new Map<string, number>();
  private readonly refused = new Map<string, number>();
  private readonly requests = new Map<string, number>();
  private readonly shares: Record<string, DayShare>;
  /** The refusals of today that were told (`EgressOptions.refusing`). */
  private readonly told = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly o: EgressOptions) {
    this.now = o.now ?? (() => Date.now());
    this.shares = Object.fromEntries(Object.entries(o.perAddress ?? {}).map(([route, bytes]) => [route, new DayShare(bytes, this.now)]));
  }

  private roll(): void {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.used.clear();
      this.refused.clear();
      this.requests.clear();
      this.told.clear();
    }
  }

  /** Seconds until the next 00:00 UTC (the Retry-After of a spent budget). */
  secondsToReset(): number {
    const t = this.now();
    const next = Math.floor(t / 86_400_000) * 86_400_000 + 86_400_000;
    return Math.max(1, Math.ceil((next - t) / 1000));
  }

  /** Is the route's daily budget still open? (Bytes already sent today below the budget.) */
  open(route: string): boolean {
    this.roll();
    const b = this.o.budgets[route];
    return b === undefined || (this.used.get(route) ?? 0) < b;
  }

  /** A request was refused (budget or address limit). */
  refuse(route: string): void {
    this.roll();
    this.refused.set(route, (this.refused.get(route) ?? 0) + 1);
    this.requests.set(route, (this.requests.get(route) ?? 0) + 1);
  }

  /** Bytes were sent on the route (to `address`, when known). */
  record(route: string, bytes: number, address?: string): void {
    this.roll();
    this.used.set(route, (this.used.get(route) ?? 0) + bytes);
    if (address !== undefined) this.shares[route]?.add(address, bytes);
  }

  /**
   * Admission with a hard stop: the response's length is reserved against the route's daily budget, the
   * address's share of it and the concurrent-stream caps BEFORE a byte is sent, so concurrent admissions can never
   * pass the budget (bytes reserved count as used). Returns null and counts a refusal when it does not fit,
   * with the reason. `settle(sent)` gives back what was not sent (an aborted stream) and frees the stream slot;
   * it must be called exactly once.
   */
  admit(route: string, bytes: number, address?: string): Admission | null {
    this.roll();
    const b = this.o.budgets[route];
    const share = this.shares[route];
    const caps = this.o.streams?.[route];
    const used = this.used.get(route) ?? 0;
    const late = b !== undefined && used >= b / 2 && this.o.small?.includes(route) === true;
    let reason: AdmissionRefusal | null = null;
    if (b !== undefined && used + bytes > b) reason = 'budget';
    else if (share && address !== undefined && share.use(address) + bytes > share.bytes * (late ? LATE_SHARE : 1)) reason = 'address';
    else if (caps && (this.streams.get(route) ?? 0) >= caps.total) reason = 'streams';
    else if (caps && address !== undefined && (this.addressStreams.get(`${route}\n${address}`) ?? 0) >= caps.perAddress) reason = 'streams';
    if (reason) {
      this.refuse(route);
      this.lastRefusal = reason;
      const once = `${route} ${reason}`;
      if (!this.told.has(once)) {
        this.told.add(once);
        this.o.refusing?.(route, reason, this.refusal().retryAfterS);
      }
      return null;
    }
    this.request(route);
    this.record(route, bytes, address);
    const key = `${route}\n${address ?? ''}`;
    this.streams.set(route, (this.streams.get(route) ?? 0) + 1);
    if (address !== undefined) this.addressStreams.set(key, (this.addressStreams.get(key) ?? 0) + 1);
    const day = this.day;
    let settled = false;
    return {
      bytes,
      settle: (sent: number) => {
        if (settled) return;
        settled = true;
        this.streams.set(route, Math.max(0, (this.streams.get(route) ?? 1) - 1));
        if (address !== undefined) {
          const n = (this.addressStreams.get(key) ?? 1) - 1;
          if (n > 0) this.addressStreams.set(key, n);
          else this.addressStreams.delete(key);
        }
        if (sent > bytes) {
          // More than reserved (a document larger than its estimate): charged now, to today's counters.
          this.record(route, sent - bytes, address);
          return;
        }
        const unsent = bytes - sent;
        if (unsent === 0) return;
        this.roll();
        // Give back what was not sent, on the day it was reserved in.
        if (this.day !== day) return;
        this.used.set(route, Math.max(0, (this.used.get(route) ?? 0) - unsent));
        if (address !== undefined) share?.add(address, -unsent);
      },
    };
  }

  /** Why the last `admit` refused. */
  lastRefusal: AdmissionRefusal | null = null;

  /** What the last refused client is told: what happened and when it ends, and the seconds until then. */
  refusal(): { text: string; retryAfterS: number } {
    if (this.lastRefusal === 'streams') return { text: 'Too many downloads at once. Try again in a few seconds.', retryAfterS: 5 };
    const retryAfterS = this.secondsToReset();
    return { text: spentWords(this.lastRefusal === 'address' ? 'address' : 'day', retryAfterS), retryAfterS };
  }

  private readonly streams = new Map<string, number>();
  private readonly addressStreams = new Map<string, number>();

  /** Streams in flight on a route (for tests and /ops). */
  inFlight(route: string): number {
    return this.streams.get(route) ?? 0;
  }

  /** Count a request (the bytes come with `record`). */
  request(route: string): void {
    this.roll();
    this.requests.set(route, (this.requests.get(route) ?? 0) + 1);
  }

  snapshot(): EgressSnapshot {
    this.roll();
    const routes: Record<string, RouteSnapshot> = {};
    const names = new Set([...Object.keys(this.o.budgets), ...this.used.keys(), ...this.requests.keys()]);
    for (const r of [...names].sort()) {
      routes[r] = { used: this.used.get(r) ?? 0, budget: this.o.budgets[r] ?? null, refused: this.refused.get(r) ?? 0, requests: this.requests.get(r) ?? 0 };
    }
    return { day: this.day, routes, resetInS: this.secondsToReset() };
  }
}

/**
 * The daily budgets, each a variable: the client build's files, the boot pack, the packs mirror and `public`, every
 * other public response of any role (the page, the endpoint document, /healthz: metered by the program entry); the
 * share of them that one address may take; and the concurrent responses of the mirror and the boot pack.
 *
 * WHAT ONE ADDRESS MAY TAKE never stops a player: a build is 175 MB, of which a first visit fetches some 130, and a
 * visit after a deploy fetches at least the program (7.5 MB, named by its content). Eight players behind one address,
 * each with a whole build and four such returns in a day, take 8 x (175 + 4 x 7.5) MB = 1.64 GB; one player whose
 * browser keeps nothing takes 5 x 175 MB = 0.88 GB in five visits. The page itself is some 25 kB a visit: 1 MB for forty
 * visits, against the 10 MB that are left of an address's share when half of the day is spent.
 */
export function shellBudgetsFromEnv(env: Record<string, string | undefined>): EgressOptions {
  const num = (name: string, def: number): number => {
    const v = env[name];
    if (v === undefined || v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number of bytes, not ${v}`);
    return n;
  };
  return {
    budgets: {
      client: num('EGRESS_CLIENT_BYTES_PER_DAY', 10e9),
      boot: num('EGRESS_BOOT_BYTES_PER_DAY', 1e9),
      mirror: num('EGRESS_MIRROR_BYTES_PER_DAY', 4e9),
      public: num('EGRESS_PUBLIC_BYTES_PER_DAY', 2e9),
    },
    // (The boot pack has none: past its day it is a redirect to the bucket's copy, and nobody is turned away.)
    perAddress: {
      client: num('EGRESS_CLIENT_PER_ADDRESS_BYTES_PER_DAY', 2e9),
      mirror: num('EGRESS_MIRROR_PER_ADDRESS_BYTES_PER_DAY', 1.5e9),
      public: num('EGRESS_PUBLIC_PER_ADDRESS_BYTES_PER_DAY', 50e6),
    },
    small: ['public'],
    // A client keeps at most 24 requests in flight (src/terrain/packSource.ts), so 32 per address never
    // refuses one well-behaved client; a start asks for the boot pack and the few packs of its place at once.
    streams: {
      mirror: { total: num('MIRROR_MAX_STREAMS', 128), perAddress: num('MIRROR_MAX_STREAMS_PER_ADDRESS', 32) },
      boot: { total: num('BOOT_MAX_STREAMS', 64), perAddress: num('BOOT_MAX_STREAMS_PER_ADDRESS', 12) },
    },
  };
}

/** The variable that sets the limit which refused: what the operator raises. */
export const variableOf = (route: string, limit: AdmissionRefusal): string => (limit === 'streams' ? `${route.toUpperCase()}_MAX_STREAMS` : `EGRESS_${route.toUpperCase()}_${limit === 'address' ? 'PER_ADDRESS_' : ''}BYTES_PER_DAY`);
