/**
 * THE ADMISSION QUEUE ("admission never beyond the configured cap"; `LinkState` 'queued' with a position and an estimate). A new session of an account that is not in is
 * refused `full` once the lobby holds as many sessions as the cap allows, and the refusal says WHERE THE ACCOUNT
 * STANDS: `queue: { position, etaSeconds }` and when to ask again (`retryAfterMs`). The queue is the gateway's and
 * holds no socket: a waiting client closes its socket and asks again, as the session layer's client half does on
 * a refusal that carries `retryAfterMs`.
 *
 *   - AN ACCOUNT KEEPS ITS PLACE for as long as it keeps asking: an entry that has not asked again within
 *     `lapseMs` (three retry intervals) is forgotten, and a client that comes back later starts at the end.
 *   - A FREED PLACE IS THE HEAD'S: while accounts wait, a place that frees is held for the first of them, the next
 *     for the second, and an account that never waited (or stands farther back than there are free places) is
 *     refused with its position although the lobby is under its cap. Nobody jumps the queue by asking at the
 *     right moment. The hold ends when the head lapses.
 *   - THE ESTIMATE is what was measured: the mean time between the last places that freed (sessions that ended
 *     and were not taken over) times the account's position; until two have freed in this process's life, the
 *     setting `fallbackPlaceS` a place.
 *
 * A resume, and a new session of an account that is in (a take-over), are never asked here: the caller admits
 * them. With the cap lifted (null: the operator switch) everybody is admitted and nothing is kept.
 * Pure: the clock is the caller's.
 */
export interface AdmissionSettings {
  /** How long a refused client waits before it asks again, ms. */
  retryMs: number;
  /** What a place is estimated to take while fewer than two have been seen to free, s. */
  fallbackPlaceS: number;
  /** The longest queue kept (an account beyond it is refused with the queue's length as its position and is not remembered). */
  maxWaiting: number;
  /** Pilots who may be in at once from one client address (a household, a LAN party): one machine cannot fill the lobby. */
  perAddress: number;
  /** Those who only look on (absent: `WATCH_SETTINGS`). */
  watch?: WatchSettings;
  /** What those who are in may be sent over their sockets (absent: no daily limit, a test's gateway). */
  sockets?: SocketBytes;
}

/** HOW MANY MAY LOOK ON AT ONCE: in all, of one account and from one address. They take no place of a player's and wait in no queue. */
export interface WatchSettings {
  total: number;
  perAccount: number;
  perAddress: number;
  /** How long a refused one waits before it asks again, ms. */
  retryMs: number;
}

export const WATCH_SETTINGS: WatchSettings = { total: 40, perAccount: 4, perAddress: 12, retryMs: 15_000 };

/**
 * THE SOCKETS' BYTES OF A UTC DAY, of one account and of all together. PAST EITHER A PILOT IS SLOWED, NOT TURNED AWAY: at
 * `slowBytesPerS` a ship still flies among others, so whoever spends the day shuts the game for nobody.
 */
export interface SocketBytes {
  bytesPerDay: number;
  perAccountBytesPerDay: number;
  slowBytesPerS: number;
}

/** What the server may be under for one more to be let in: the 95th percentile of its passes, ms, and the share of its memory limit it holds. */
export interface LoadLimits {
  passMs: number;
  memoryShare: number;
}

export const LOAD_LIMITS: LoadLimits = { passMs: 16, memoryShare: 0.8 };

/** Null: not known (nothing is stepped; the machine states no limit). */
export interface Load {
  passP95Ms: number | null;
  memory: { held: number; limit: number } | null;
}

/** The door opens again when the load is this much below what shut it: it does not swing with every sample. */
const OPENS_AT = 0.9;

/**
 * THE CAP FOLLOWS THE LOAD. While the passes are long or the memory is nearly full nobody new is let in, however few are there: they
 * wait in the queue, and whoever is in stays in. An empty lobby always takes one.
 */
export class LoadGate {
  /** Why nobody is let in now; null: the cap alone counts. */
  why: string | null = null;

  constructor(readonly limits: LoadLimits) {}

  /** True when the door has shut or opened. */
  look({ passP95Ms, memory }: Load): boolean {
    const { passMs, memoryShare } = this.limits;
    const by = this.why === null ? 1 : OPENS_AT;
    const why =
      passP95Ms !== null && passP95Ms >= passMs * by
        ? `one pass in twenty takes ${passP95Ms.toFixed(1)} ms or more (limit ${passMs})`
        : memory !== null && memory.held >= memory.limit * memoryShare * by
          ? `${Math.round(memory.held / 1e6)} of ${Math.round(memory.limit / 1e6)} MB of memory are held (limit ${Math.round(memoryShare * 100)} %)`
          : null;
    const changed = (why === null) !== (this.why === null);
    this.why = why;
    return changed;
  }

  /** How many may be in now, `online` of them there. (A cap that was lifted is lifted for the load too: a rehearsal looks for it.) */
  cap(most: number | null, online: number): number | null {
    return this.why === null || most === null ? most : Math.min(most, Math.max(1, online));
  }
}

export type AdmissionAnswer = { admit: true } | { admit: false; position: number; etaSeconds: number; retryAfterMs: number };

interface Entry {
  accountId: string;
  lastAt: number;
}

/** How many of the last freed places the estimate is made of. */
const FREED_KEPT = 16;
/** How long an allowance lasts, ms. */
const ALLOWED_MS = 3_600_000;

export class AdmissionQueue {
  private waiting: Entry[] = [];
  /** When the last places freed, ms, oldest first. */
  private readonly freedAt: number[] = [];
  readonly counts = { admitted: 0, admittedFromQueue: 0, refused: 0, lapsed: 0, heldForTheQueue: 0 };

  /** Addresses that may have more pilots in than the others, for a while. */
  private readonly allowed = new Map<string, { sessions: number; untilMs: number }>();

  constructor(readonly settings: AdmissionSettings) {}

  /** For the next hour so many pilots may be in from one address: a test run, all of it on one machine. Until when, ms. */
  allow(address: string, sessions: number, nowMs: number): number {
    const untilMs = nowMs + ALLOWED_MS;
    this.allowed.set(address, { sessions, untilMs });
    return untilMs;
  }

  /** How many pilots may be in at once from an address. */
  perAddress(address: string, nowMs: number): number {
    const more = this.allowed.get(address);
    if (more !== undefined && more.untilMs <= nowMs) this.allowed.delete(address);
    return more !== undefined && more.untilMs > nowMs ? Math.max(this.settings.perAddress, more.sessions) : this.settings.perAddress;
  }

  private get lapseMs(): number {
    return 3 * this.settings.retryMs;
  }

  private prune(nowMs: number): void {
    const before = this.waiting.length;
    this.waiting = this.waiting.filter((e) => nowMs - e.lastAt <= this.lapseMs);
    this.counts.lapsed += before - this.waiting.length;
  }

  /** How many accounts wait now. */
  length(nowMs: number): number {
    this.prune(nowMs);
    return this.waiting.length;
  }

  /** A session ended and its place is free (not a take-over: the account is still in). */
  freed(nowMs: number): void {
    this.freedAt.push(nowMs);
    if (this.freedAt.length > FREED_KEPT) this.freedAt.shift();
  }

  /** Seconds a place takes to free, as measured (the mean interval between the last freed places), else the fallback. */
  placeSeconds(): number {
    const n = this.freedAt.length;
    if (n < 2) return this.settings.fallbackPlaceS;
    return Math.max(1, (this.freedAt[n - 1]! - this.freedAt[0]!) / (n - 1) / 1000);
  }

  /**
   * A new session of `accountId` asks to be let in; `online` sessions stand and `cap` may (null: lifted).
   * Admitted, or refused with its place.
   */
  ask(accountId: string, online: number, cap: number | null, nowMs: number): AdmissionAnswer {
    if (cap === null) {
      this.waiting = [];
      this.counts.admitted++;
      return { admit: true };
    }
    this.prune(nowMs);
    const free = Math.max(0, cap - online);
    let at = this.waiting.findIndex((e) => e.accountId === accountId);
    if (at >= 0 ? at < free : this.waiting.length < free) {
      // A place is free for it: the head of the queue, or nobody waits ahead of the free places.
      if (at >= 0) {
        this.waiting.splice(at, 1);
        this.counts.admittedFromQueue++;
      }
      this.counts.admitted++;
      return { admit: true };
    }
    if (free > 0) this.counts.heldForTheQueue++;
    this.counts.refused++;
    if (at >= 0) this.waiting[at]!.lastAt = nowMs;
    else if (this.waiting.length < this.settings.maxWaiting) {
      this.waiting.push({ accountId, lastAt: nowMs });
      at = this.waiting.length - 1;
    } else at = this.waiting.length;
    // Its position among those that wait for a place that is not free yet (1: the next place that frees is its own).
    const position = Math.max(1, at + 1 - free);
    return { admit: false, position, etaSeconds: Math.round(position * this.placeSeconds()), retryAfterMs: this.settings.retryMs };
  }
}
