/**
 * Small pure pieces of the session layer: the gateway's rate limits (every bound a
 * `UniverseRules.limits` field) and the client's reconnect backoff (13.6).
 */
import { WARP_LEVELS } from '@/core/contracts/defs';
import { WIRE_CONSTANTS, type TimeRequest } from '@/core/contracts/net';

/** Messages a second of the kinds the rules have no number for: what a hand can need, with room. A view moves five times a second; the rest are asks. */
export const PER_SECOND = { view: 5, want: 8, manage: 5, goal: 5, rates: 2, away: 5 } as const;

/** Admits at most `max` events in any window of `windowMs` (a sliding window over event times). */
export class RateWindow {
  private times: number[] = [];

  constructor(
    public max: number,
    public windowMs: number,
  ) {}

  /** Admit an event at `nowMs` (true) or refuse it (false, nothing recorded). */
  admit(nowMs: number): boolean {
    const from = nowMs - this.windowMs;
    let drop = 0;
    while (drop < this.times.length && this.times[drop]! <= from) drop++;
    if (drop) this.times.splice(0, drop);
    if (this.times.length >= this.max) return false;
    this.times.push(nowMs);
    return true;
  }

  /** From when the window holds no event (its last event's time plus the window; -Infinity when it never admitted one): a window that is empty is the same as a new one. */
  emptyAt(): number {
    const last = this.times[this.times.length - 1];
    return last === undefined ? -Infinity : last + this.windowMs;
  }

  /** When the next event would be admitted (now when there is room). */
  nextFreeAt(nowMs: number): number {
    const from = nowMs - this.windowMs;
    const live = this.times.filter((t) => t > from);
    if (live.length < this.max) return nowMs;
    return live[live.length - this.max]! + this.windowMs;
  }
}

/**
 * THE TIME-REQUEST WINDOW COUNTS WHAT THE DIRECTORY COUNTS (the lead's law F2 of request
 * universe-directory-55: WHAT SLOWS OR STOPS TIME IS NEVER REFUSED FOR RATE, and stepping the warp ladder key by key is
 * ordinary play). Both session layers kept a window of `limits.timeMessages` in `limits.timeMessageWindow` that counted every
 * `time` message, so the seventh press in ten seconds - a STOP and a HOLD included - was refused. The directory's classes
 * (src/universe/timeRules.ts `timeCharge`), applied here from what a session sees of the requests themselves:
 *   FREE, never counted: `reply`, `unlink`, `follow`, `hold` on, and a `setRate` at or below the last rate this session sent
 *     (1x before any): a lower rate, the same, a stop;
 *   A CLIMB: a `setRate` above it, and `hold` off (from 0 to 1x). The first climb of a window begins a walk; a climb above
 *     every rate asked since the walk began, inside the window, is not counted; one at or below that top is counted;
 *   COUNTED: `link`, `meet`, `askAdvance`, `jumpToTick`, `jumpToClock`, `warpTo`.
 * A session cannot tell a raise of a bound member of a shared clock (a proposal, which the directory counts) from her own:
 * it lets it through as a climb, and the directory answers it. A window looser than the directory's is right: the directory
 * is the authority; one that refuses what the directory would take is the finding.
 */
export class TimeWindow {
  /** The counted requests' window (what a refusal's wait is read from). */
  readonly counted: RateWindow;
  /** The rate of the last `setRate` this session let through (1x before any). */
  private lastRate = 1;
  private walk: { sinceMs: number; top: number } | null = null;

  constructor(
    max: number,
    private readonly windowMs: number,
  ) {
    this.counted = new RateWindow(max, windowMs);
  }

  /** Let `request` through at `nowMs` (true) or refuse it for rate (false, nothing recorded). */
  admit(request: TimeRequest, nowMs: number): boolean {
    const rate = request.kind === 'setRate' ? WARP_LEVELS[Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(request.warpIndex)))]! : 1;
    let ok: boolean;
    switch (request.kind) {
      case 'reply':
      case 'unlink':
      case 'follow':
        return true;
      case 'hold':
        if (request.on) return true;
        ok = this.climb(1, nowMs);
        break;
      case 'setRate':
        ok = rate <= this.lastRate ? true : this.climb(rate, nowMs);
        if (ok) this.lastRate = rate;
        break;
      default:
        ok = this.counted.admit(nowMs);
    }
    return ok;
  }

  private climb(rate: number, nowMs: number): boolean {
    if (this.walk === null || nowMs - this.walk.sinceMs >= this.windowMs) {
      this.walk = { sinceMs: nowMs, top: rate };
      return true;
    }
    if (rate > this.walk.top) {
      this.walk.top = rate;
      return true;
    }
    return this.counted.admit(nowMs);
  }
}

/** While a session's seat is held its attempts wait no longer than this one (2 s: `backoffMs`). */
export const HELD_ATTEMPT = 2;

/**
 * The wait before reconnect attempt `attempt` (0 = the first retry): 0.5, 1, 2, 4, 8 s, then every 15 s,
 * each spread by +/- `reconnectJitter` with `random()` in [0, 1) so a restart does not bring every client
 * back in the same millisecond.
 */
export function backoffMs(attempt: number, random: () => number): number {
  const list = WIRE_CONSTANTS.reconnectBackoffMs;
  const base = attempt < list.length ? list[attempt]! : WIRE_CONSTANTS.reconnectSteadyMs;
  const j = WIRE_CONSTANTS.reconnectJitter;
  return Math.round(base * (1 - j + 2 * j * random()));
}
