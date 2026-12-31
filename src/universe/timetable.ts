/**
 * The timetable of one pad: non-overlapping tick intervals on the pad's own
 * clock, ACROSS ALL CLOCKS. There is no per-clock copy of a pad: a tick range of a pad is used once, by
 * whichever clock gets there first. That is what makes the launch complex `pads x 3600 / cycle` slots per
 * wall hour for ever (the far end of the cohort horizon sweeps fresh ticks at 1x) plus a one-time reservoir
 * of `pads x horizon / cycle` (the tick range that lies ahead of the live clock when the crowd arrives).
 *
 * A slot is `cycle` ticks (`UniverseRules.pads.meanCycle`): a spawn at tick t needs [t, t + cycle) free.
 * The interval then follows what the vehicle really does: it grows while the ticks after it are free and
 * ends with clearance plus safing; where another interval follows, the stay ends there (a roll-back,
 * never an overlap).
 */
import type { AccountId, OwnerId, PrincipalId } from '@/core/contracts/ids';
import type { BoardAccess } from '@/core/contracts/net';

export interface PadInterval {
  fromTick: number;
  /** One past the last tick of the interval. */
  toTick: number;
  vesselId: string | null;
  accountId: AccountId | null;
  /** Who of the account holds it, where that is one of its goals. */
  principal?: PrincipalId;
  clockId: string;
  /**
   * 'warming': BOOKED BEFORE THE SEAT, the pad's ground made ready by the host (no
   * vessel yet, the account's waiting request is served by it, `QueueEntry.pad`); 'reserved': seated, not flown to;
   * 'occupied': flown to; 'prepared': a vehicle stands ready with nobody aboard; 'safing': cleared, safing runs;
   * 'done': history.
   */
  phase: 'warming' | 'reserved' | 'occupied' | 'prepared' | 'safing' | 'done';
  /**
   * WHAT THE INTERVAL'S TIMERS ARE MADE OF (pads.armInterval; review 1, finding 1). Every timer of a pad
   * belongs to ONE interval and is a function of these fields, so a directory restored from its store arms
   * them again from the interval alone.
   *   seatedUpMs        up-time of the seat: the hold of an unflown seat counts from it;
   *   flownUpMs         up-time the session flew to the craft: the up-time cap of the stay counts from it;
   *   stayDeadlineTick  the tick of the pad's clock the longest stay ends at (with its extension when
   *                     `stayExtended`); the roll-back is at the earlier of it and a safing before `toTick`;
   *   graceUntilUpMs    up-time the pad's disconnect grace ends at, while the session's socket is lost.
   */
  seatedUpMs: number;
  flownUpMs: number | null;
  stayDeadlineTick: number | null;
  stayExtended: boolean;
  graceUntilUpMs: number | null;
  /** Ticks the count (the pilot armed) and the engines began at; null when they have not, or were stopped again. */
  countTick: number | null;
  hotTick: number | null;
  /**
   * A VEHICLE THAT STANDS READY (null: it was never prepared).
   *   access      who may take its seat, and has it then; null: it stays its owner's, and its own access says who may;
   *   ownerId     whose it is while nobody has flown it; null: the site's;
   *   by          'order': asked for by its owner; 'site': the site keeps one there; 'pilot': its pilot stepped out;
   *   sinceUpMs   up-time it has stood ready since;
   *   yieldUpMs   up-time it goes back to the hangar at because a launch waits for the pad; null while nobody does.
   */
  ready: { access: BoardAccess | null; ownerId: OwnerId | null; by: 'order' | 'site' | 'pilot'; sinceUpMs: number; yieldUpMs: number | null } | null;
}

/**
 * WHAT NAMES AN INTERVAL WITHIN ITS PAD, for ever: the vehicle that stands in it (an id is never reused, and a
 * vehicle is seated once); an interval without one, its first tick. (NOT the first tick alone: an interval
 * that was cut to nothing, [t, t), does not keep the next one from being booked at t.) A timer of the
 * interval and its document in the store carry this name (`interval/<site>/<pad>@<name>`).
 */
export const intervalName = (interval: PadInterval): string => interval.vesselId ?? `#${interval.fromTick}`;

export class PadTimetable {
  /** Intervals in tick order. */
  readonly intervals: PadInterval[] = [];

  /** `changed`: told of every interval that was booked, moved or taken out (the directory writes it ahead: `interval/<pad>@<fromTick>`). */
  constructor(private readonly changed: ((interval: PadInterval) => void) | null = null) {}

  /** Index of the first interval whose end is after `tick`. */
  private firstEndingAfter(tick: number): number {
    let lo = 0;
    let hi = this.intervals.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.intervals[mid]!.toTick > tick) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** The interval of that name (`intervalName`), or null. */
  named(name: string): PadInterval | null {
    return this.intervals.find((i) => intervalName(i) === name) ?? null;
  }

  /** The interval that contains `tick`, or null. */
  at(tick: number): PadInterval | null {
    const i = this.intervals[this.firstEndingAfter(tick)];
    return i && i.fromTick <= tick ? i : null;
  }

  /** The first interval that starts after `tick`, or null. */
  nextAfter(tick: number): PadInterval | null {
    let i = this.firstEndingAfter(tick);
    while (i < this.intervals.length && this.intervals[i]!.fromTick <= tick) i++;
    return this.intervals[i] ?? null;
  }

  /** True when [fromTick, fromTick + length) overlaps no interval. */
  isFree(fromTick: number, length: number): boolean {
    const i = this.intervals[this.firstEndingAfter(fromTick)];
    return !i || i.fromTick >= fromTick + length;
  }

  /** The first tick at or after `fromTick` from which `length` ticks are free (`ignore`: an interval that does not count). */
  firstFree(fromTick: number, length: number, ignore: PadInterval | null = null): number {
    let t = fromTick;
    for (let i = this.firstEndingAfter(t); i < this.intervals.length; i++) {
      const it = this.intervals[i]!;
      if (it === ignore) continue;
      if (it.fromTick >= t + length) break;
      t = Math.max(t, it.toTick);
    }
    return t;
  }

  /** Book [fromTick, fromTick + length). Throws when it would overlap: the caller asks `isFree` first. */
  book(fromTick: number, length: number, who: { vesselId: string | null; accountId: AccountId | null; principal?: PrincipalId; clockId: string; upMs?: number }): PadInterval {
    if (!this.isFree(fromTick, length)) throw new Error(`pad timetable: [${fromTick}, ${fromTick + length}) overlaps an interval`);
    const interval: PadInterval = { fromTick, toTick: fromTick + length, vesselId: who.vesselId, accountId: who.accountId, ...(who.principal === undefined || who.principal === who.accountId ? {} : { principal: who.principal }), clockId: who.clockId, phase: 'reserved', seatedUpMs: who.upMs ?? 0, flownUpMs: null, stayDeadlineTick: null, stayExtended: false, graceUntilUpMs: null, countTick: null, hotTick: null, ready: null };
    this.intervals.splice(this.firstEndingAfter(fromTick), 0, interval);
    this.changed?.(interval);
    return interval;
  }

  /**
   * Move the end of an interval to `toTick`, never past the start of the interval after it and never before
   * its own start. Returns the end it got.
   */
  setEnd(interval: PadInterval, toTick: number): number {
    const index = this.intervals.indexOf(interval);
    const next = index >= 0 ? this.intervals[index + 1] : undefined;
    let end = Math.max(interval.fromTick, toTick);
    if (next && end > next.fromTick) end = next.fromTick;
    interval.toTick = end;
    this.changed?.(interval);
    return end;
  }

  /** Take an interval out (a roll-back before anything stood on the pad leaves no history). */
  remove(interval: PadInterval): void {
    const index = this.intervals.indexOf(interval);
    if (index >= 0) this.intervals.splice(index, 1);
    this.changed?.(interval);
  }

  /**
   * Drop history that ended before `tick` (nothing can book before the live clock), BUT THE NEWEST OF IT: the pad
   * is the launch pad of the vehicle of its last finished interval until another vehicle's interval has begun
   * there (`pads.launchedFrom`: range safety does not count it for that vehicle, 9.4), and that interval is what
   * says so. It goes when a later one has ended; a pad holds at most one finished interval that nothing follows.
   */
  prune(tick: number): void {
    let n = 0;
    while (n < this.intervals.length && this.intervals[n]!.toTick <= tick && this.intervals[n]!.phase === 'done') n++;
    n--;
    if (n > 0) for (const gone of this.intervals.splice(0, n)) this.changed?.(gone);
  }

  /** No two intervals overlap and they are in order: the invariant of 5.9, checked by the suites. */
  consistent(): boolean {
    for (let i = 1; i < this.intervals.length; i++) if (this.intervals[i]!.fromTick < this.intervals[i - 1]!.toTick) return false;
    return this.intervals.every((i) => i.toTick >= i.fromTick);
  }
}
