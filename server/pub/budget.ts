/**
 * THE BYTE BUDGETS OF THE ROUTES THAT NEED NO ADMISSION (docs/ARCHITECTURE.md 13.1, 16.2, 26): bytes sent to
 * anonymous requests are counted per route and UTC day against a daily budget, and per client address in a
 * sliding window. Both are settings. The counting is in process and reset at 00:00 UTC; the day's use is handed
 * back at a start from `usage_hour` (`restore`), so that a restart does not open a spent budget again.
 *
 * WHY THIS IS NOT THE ENTRY'S EGRESS METER: the meter the program entry hands a role (deploy/roles/egress.ts,
 * not this package's) holds the budgets of the static roles and one `public` budget for whatever no role meters
 * itself; it has no budget for a route of the game. Every byte counted here is ALSO recorded on that meter under
 * the route's name (`documents`, `api`), so the per-route egress of section 27 is in one place.
 */

/** Bytes per UTC day against a budget. */
export class DayBudget {
  private day = '';
  private usedBytes = 0;
  /** Requests refused today because the budget was spent. */
  refused = 0;
  /** UTC days on which the budget was spent, newest last (at most eight are kept: the trigger looks at a week). */
  readonly spentDays: string[] = [];

  constructor(
    readonly bytesPerDay: number,
    private readonly now: () => number,
  ) {}

  private roll(): void {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d === this.day) return;
    this.day = d;
    this.usedBytes = 0;
    this.refused = 0;
  }

  /** What a start read back of today's use (`usage_hour`): never less than what was counted since. */
  restore(bytesToday: number): void {
    this.roll();
    if (bytesToday > this.usedBytes) this.usedBytes = bytesToday;
    this.mark();
  }

  get used(): number {
    this.roll();
    return this.usedBytes;
  }

  /** Whether another response may be sent to an anonymous request today. */
  get open(): boolean {
    return this.used < this.bytesPerDay;
  }

  /** From half of the budget the publisher tells its readers to come back as seldom as it may (13.1). */
  get half(): boolean {
    return this.used >= this.bytesPerDay / 2;
  }

  add(bytes: number): void {
    this.roll();
    this.usedBytes += bytes;
    this.mark();
  }

  private mark(): void {
    if (this.usedBytes < this.bytesPerDay || this.spentDays[this.spentDays.length - 1] === this.day) return;
    this.spentDays.push(this.day);
    if (this.spentDays.length > 8) this.spentDays.shift();
  }

  refuse(): void {
    this.roll();
    this.refused++;
  }

  /** Days of the last seven (today included) on which the budget was spent. */
  spentInWeek(): number {
    const from = new Date(this.now() - 6 * 86_400_000).toISOString().slice(0, 10);
    return this.spentDays.filter((d) => d >= from).length;
  }

  /** Seconds until 00:00 UTC, when the count starts again. */
  secondsToReset(): number {
    const t = this.now();
    return Math.max(1, Math.ceil((Math.floor(t / 86_400_000) * 86_400_000 + 86_400_000 - t) / 1000));
  }
}

/** Bytes per client address in a sliding window of whole minutes. */
export class AddressWindow {
  private readonly byAddress = new Map<string, Map<number, number>>();
  refused = 0;

  constructor(
    readonly bytes: number,
    readonly windowS: number,
    private readonly now: () => number,
    private readonly maxAddresses = 10_000,
  ) {}

  use(address: string): number {
    const m = this.byAddress.get(address);
    if (!m) return 0;
    const first = Math.floor(this.now() / 60_000) - Math.ceil(this.windowS / 60) + 1;
    let n = 0;
    for (const [minute, bytes] of m) {
      if (minute >= first) n += bytes;
      else m.delete(minute);
    }
    if (m.size === 0) this.byAddress.delete(address);
    return n;
  }

  open(address: string): boolean {
    return this.use(address) < this.bytes;
  }

  add(address: string, bytes: number): void {
    let m = this.byAddress.get(address);
    if (!m) {
      // (The oldest address goes first: the map is bounded whatever arrives.)
      if (this.byAddress.size >= this.maxAddresses) this.byAddress.delete(this.byAddress.keys().next().value!);
      this.byAddress.set(address, (m = new Map()));
    }
    const minute = Math.floor(this.now() / 60_000);
    m.set(minute, (m.get(minute) ?? 0) + bytes);
  }

  refuse(): void {
    this.refused++;
  }

  get addresses(): number {
    return this.byAddress.size;
  }
}

/**
 * THE BUDGET OF ONE LIVE SESSION'S TOKEN (review 1, finding 9). A request that carries the token of a session
 * whose socket stands is outside the ANONYMOUS budgets (a player in flight keeps the census when the day's
 * bytes are spent), and it was outside every budget: 2,425 of 2,425 served at 400 a second from one tab. It
 * has a rate of its own: `perS` requests a second after a burst of `burst` (what a client that obeys
 * `pollAfterS` needs, several times over); beyond it the request is refused 429.
 */
export class TokenRate {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  refused = 0;

  constructor(
    readonly perS: number,
    readonly burst: number,
    private readonly now: () => number,
    private readonly maxTokens = 10_000,
  ) {}

  /** True when the token's request may be served (and it is counted). */
  take(token: string): boolean {
    const now = this.now();
    let b = this.buckets.get(token);
    if (!b) {
      // (Bounded: the tokens of sessions that went are let go, the fullest buckets first: they were idle longest.)
      if (this.buckets.size >= this.maxTokens) for (const [k, v] of this.buckets) if (now - v.at > 60_000 || this.buckets.size >= this.maxTokens) this.buckets.delete(k);
      b = { tokens: this.burst, at: now };
      this.buckets.set(token, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perS);
    b.at = now;
    if (b.tokens < 1) {
      this.refused++;
      return false;
    }
    b.tokens -= 1;
    return true;
  }
}

/** Events per client address: `burst` at once, refilled at `perHour` (account creation). */
export class AddressRate {
  private readonly buckets = new Map<string, { left: number; at: number }>();

  constructor(
    readonly perHour: number,
    readonly burst: number,
    private readonly maxAddresses = 10_000,
  ) {}

  /** Null when the address may go on (and the event is counted); else the seconds until it may. */
  take(address: string, now: number): number | null {
    const perMs = this.perHour / 3_600_000;
    const b = this.buckets.get(address);
    const left = Math.min(this.burst, b ? b.left + Math.max(0, now - b.at) * perMs : this.burst);
    // (Written again, the address is the newest of the map; the oldest goes when it is full.)
    this.buckets.delete(address);
    if (this.buckets.size >= this.maxAddresses) this.buckets.delete(this.buckets.keys().next().value!);
    const allowed = left >= 1;
    this.buckets.set(address, { left: allowed ? left - 1 : left, at: now });
    return allowed ? null : Math.max(1, Math.ceil((1 - left) / perMs / 1000));
  }
}

/** Events per client address in a sliding window (recovery attempts, proofs). */
export class AddressCount {
  private readonly byAddress = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly maxAddresses = 10_000,
  ) {}

  /** Null when the address may go on (and the event is counted); else the seconds until its oldest event leaves the window. */
  take(address: string, now: number): number | null {
    const recent = (this.byAddress.get(address) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.byAddress.set(address, recent);
      return Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000));
    }
    recent.push(now);
    if (!this.byAddress.has(address) && this.byAddress.size >= this.maxAddresses) this.byAddress.delete(this.byAddress.keys().next().value!);
    this.byAddress.set(address, recent);
    return null;
  }
}
