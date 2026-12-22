/**
 * THE BYTE BUDGETS OF THE ROUTES THAT NEED NO ADMISSION: bytes sent to
 * anonymous requests are counted per route and UTC day against a daily budget, and per client address against its
 * share of it; a signed-in pilot's are counted by account and in a daily total of their own (`RouteBytes`). All are
 * settings. The counting is in process and reset at 00:00 UTC; the day's use is handed back at a start from
 * `usage_hour` (`restore`), so that a restart does not open a spent budget again.
 *
 * WHY THIS IS NOT THE ENTRY'S EGRESS METER: the meter the program entry hands a role (deploy/roles/egress.ts,
 * not this package's) holds the budgets of the static roles and one `public` budget for whatever no role meters
 * itself; it has no budget for a route of the game. Every byte counted here is ALSO recorded on that meter under
 * the route's name (`documents`, `api`), so the per-route egress of section 27 is in one place.
 */

const midnight = (seconds: number): string => {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `00:00 UTC, in ${minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`}`;
};

/** A day's limit in the player's words: whose it is (everybody's, or her address's share of it) and when it ends. */
export function spentWords(of: 'day' | 'address', seconds: number): string {
  return `${of === 'day' ? 'The game has sent out all it may in a day' : 'Your network address has been sent all it may be in a day'}. This opens again at ${midnight(seconds)}.`;
}

/** The same for a pilot in the game, who is slowed and not turned away. */
export function slowedWords(of: 'day' | 'account', seconds: number): string {
  return `${of === 'day' ? 'The game has sent its pilots as much as it may in a day at full rate' : 'You have been sent as much as one pilot may be in a day at full rate'}. You can fly on, but the ships around you are updated less often until ${midnight(seconds)}.`;
}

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

  /** Whether another response may be sent today. */
  get open(): boolean {
    return this.used < this.bytesPerDay;
  }

  /** Whether a SMALL one may, which a page cannot start without: a tenth more than the day's budget is kept for those. */
  get openToSmall(): boolean {
    return this.used < 1.1 * this.bytesPerDay;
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

/**
 * WHAT ONE ADDRESS MAY TAKE OF A DAY'S SMALL ANSWERS ONCE HALF OF THE DAY IS SPENT, a part of its share: the second half is
 * kept for addresses that have had little, or as many scripts as there are shares in a day would close the route, and
 * with it the start of the game, for everybody. (Not for the build's files and the packs, of which one household needs
 * its whole share.)
 */
export const LATE_SHARE = 1 / 5;

/** Bytes per key (a client address, an account) and UTC day: the most that one of them may take of what everybody shares. */
export class DayShare {
  private day = 0;
  private readonly byKey = new Map<string, number>();

  constructor(
    readonly bytes: number,
    private readonly now: () => number,
    private readonly maxKeys = 10_000,
  ) {}

  private roll(): void {
    const day = Math.floor(this.now() / 86_400_000);
    if (day === this.day) return;
    this.day = day;
    this.byKey.clear();
  }

  use(key: string): number {
    this.roll();
    return this.byKey.get(key) ?? 0;
  }

  /** Whether the key may be sent more; `late`: half of the day that is shared is spent (`LATE_SHARE`). */
  open(key: string, late = false): boolean {
    return this.use(key) < (late ? this.bytes * LATE_SHARE : this.bytes);
  }

  /** Bytes sent to the key; negative: given back (a response that ended early). */
  add(key: string, bytes: number): void {
    const used = this.use(key);
    // (The oldest key goes first: the map is bounded whatever arrives.)
    if (!this.byKey.has(key) && this.byKey.size >= this.maxKeys) this.byKey.delete(this.byKey.keys().next().value!);
    this.byKey.set(key, Math.max(0, used + bytes));
  }

  get keys(): number {
    return this.byKey.size;
  }
}

export interface RouteByteSettings {
  /** Bytes a UTC day to anonymous requests, and the most of them that one client address is sent. */
  bytesPerDay: number;
  perAddressBytesPerDay: number;
  /** Bytes a UTC day to the requests of signed-in pilots, and the most of them that one account is sent. */
  sessionBytesPerDay: number;
  perAccountBytesPerDay: number;
}

/**
 * WHO PAYS FOR A RESPONSE. A signed-in pilot has bytes of her own (counted by account, so that a new session does not
 * reset them, and in one daily total), so strangers cannot spend what a player in flight reads. Past either she is
 * served as everybody else is: by her address's share of the day's budget.
 */
export class RouteBytes {
  readonly day: DayBudget;
  readonly addresses: DayShare;
  readonly sessions: DayBudget;
  readonly accounts: DayShare;

  constructor(settings: RouteByteSettings, now: () => number) {
    this.day = new DayBudget(settings.bytesPerDay, now);
    this.addresses = new DayShare(settings.perAddressBytesPerDay, now);
    this.sessions = new DayBudget(settings.sessionBytesPerDay, now);
    this.accounts = new DayShare(settings.perAccountBytesPerDay, now);
  }

  /** The account that pays for the next response, or null: the address does, out of the anonymous budget. */
  payer(account: string | null): string | null {
    return account !== null && this.sessions.open && this.accounts.open(account) ? account : null;
  }

  /**
   * Why the anonymous day pays for no more to `address`, in the player's words; null while it does. `small`: an answer a
   * page cannot start without (`openToSmall`).
   */
  refusal(address: string, small: boolean): { of: 'day' | 'address'; reason: string; retryAfterS: number } | null {
    const dayOpen = small ? this.day.openToSmall : this.day.open;
    if (dayOpen && this.addresses.open(address, this.day.half)) return null;
    const ends = this.day.secondsToReset();
    const of = dayOpen ? 'address' : 'day';
    if (of === 'day') this.day.refuse();
    return { of, reason: spentWords(of, ends), retryAfterS: Math.min(ends, 3600) };
  }

  add(payer: string | null, address: string, bytes: number): void {
    if (payer !== null) {
      this.sessions.add(bytes);
      this.accounts.add(payer, bytes);
    } else {
      this.day.add(bytes);
      this.addresses.add(address, bytes);
    }
  }
}

/**
 * REQUESTS A SECOND OF ONE KEY (an account, a client address): `perS` after a burst of `burst`, which is what a client
 * that obeys `pollAfterS` needs several times over; beyond it the request is refused 429.
 */
export class RequestRate {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  refused = 0;

  constructor(
    readonly perS: number,
    readonly burst: number,
    private readonly now: () => number,
    private readonly maxKeys = 10_000,
  ) {}

  /** True when the key's request may be served (and it is counted). */
  take(key: string): boolean {
    const now = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      // (Bounded: the keys that went quiet are let go, then the oldest.)
      if (this.buckets.size >= this.maxKeys) for (const [k, v] of this.buckets) if (now - v.at > 60_000 || this.buckets.size >= this.maxKeys) this.buckets.delete(k);
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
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
