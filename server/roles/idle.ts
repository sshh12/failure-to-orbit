/**
 * THE SLEEPING SERVER. With nobody online and nothing under way the shard's isolate is ended: what stays is the main thread
 * with its sockets, its lease, its clock and one timer.
 *
 *   awake     somebody is connected, something flies, or the last of either is not long ago
 *   falling   the shard was asked whether it may end (`ToShard` `sleep`)
 *   asleep    no isolate. The universe is in the store and its up-time goes on here: nothing is interrupted, a parked ship
 *             coasts on as the row it is, and what falls due meanwhile is done at the next wake at its own instant
 *   waking    an isolate starts and restores the universe: for a socket, a page that is being opened (`GET /wake`), an
 *             operator, or `readyAheadS` before the first timer the server is wanted for
 *
 * What arrives between `falling` and `awake` is kept by the caller and handed over when `level` is `awake` again. This module
 * decides when; what is done is the caller's (`IdleDeps`), and so are the clocks.
 */
import type { ShardMetrics } from '../link/messages';
import type { ForcedRest } from '@/universe/host/forcedRest';

export type Level = 'awake' | 'falling' | 'asleep' | 'waking';
export type WakeReason = 'socket' | 'page' | 'operator' | 'timer';

export interface IdleSettings {
  /** Whether the server sleeps at all. */
  sleeps: boolean;
  /** How long nothing must be under way first, s; the second where a timer woke the server and nobody came. */
  releaseS: number;
  afterTimerS: number;
  /** How long before a timer the universe is back; with one due sooner than `sleepAheadS` the server stays up, s. */
  readyAheadS: number;
  sleepAheadS: number;
}

export interface IdleDeps {
  settings: IdleSettings;
  /** The universe's up-time, ms: the process counts it on while the universe sleeps. */
  upMs: () => number;
  /** A monotonic clock, ms. */
  now: () => number;
  timer: (ms: number, fn: () => void) => () => void;
  /** What of the process's own keeps the server up now: a socket, a question, a database that is away; null: nothing. */
  busy: () => string | null;
  /** The database is away: a wake waits for it for as long as it takes, as a server that is awake does. */
  storeAway: () => boolean;
  /** Ask the shard whether it may end: `slept` or `refused` is told of its answer. */
  ask: (aheadMs: number) => void;
  /** End the shard, once everything it said is durable. */
  end: () => Promise<void>;
  /** Start the shard and restore the universe: `ready` is told when it stands. */
  start: () => void;
  /** `level` is `awake` again: what was kept for the shard goes to it. */
  back: () => void;
  /** The shard does not answer: the process cannot go on. */
  fault: (why: string) => void;
  memoryBytes: () => number;
  log: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
}

/** After a refusal, or while the process itself is busy, it is asked again no sooner than this, ms. */
const ASK_AGAIN_MS = 30_000;
/** A page that is opened again and again wakes the server, or keeps it up, once in this time, ms. */
const PAGE_EVERY_MS = 10_000;
/** A shard that answers nothing for this long is stuck, ms. (A start may wait two minutes for ground: `shard/tiles.ts`.) */
const ANSWER_MS = 20_000;
const START_MS = 180_000;
/** How often a start that has not come back is looked at, ms. */
const START_LOOK_MS = 5000;
/** Longer than this and a pilot has waited, ms; more memory than this and the server is not asleep, bytes; nobody there for longer than this and somebody should look, ms. */
const SLOW_WAKE_MS = 6000;
const ASLEEP_BYTES = 200e6;
/** The system takes some seconds to have back what an ended isolate held: before this the reading says nothing of the sleep, ms. */
const SETTLE_MS = 15_000;
const ALONE_MS = 3_600_000;
/** A timer of the platform holds no more than 24 days: a longer wait is made in days. */
const DAY_MS = 86_400_000;

export class IdleServer {
  private at: Level = 'awake';
  private over = false;
  private sinceMs: number;
  private rest: ShardMetrics['rest'] = { calmSinceUpMs: null, aloneSinceUpMs: null, holds: null };
  /** The universe is wanted from this up-time on, whoever is seen of it: it woke, or a page is being opened. */
  private wantedAtUp = -Infinity;
  private notBefore = -Infinity;
  private wokeBy: WakeReason | null = null;
  private came = false;
  private wanted: WakeReason | null = null;
  private wakes: { upMs: number; kind: string } | null = null;
  private pageAt = -Infinity;
  private cancel: (() => void) | null = null;
  private saidBig = false;
  private aloneSaidMs = 0;
  private refusal: string | null = null;
  private readonly memory: { awake: number | null; asleep: number | null } = { awake: null, asleep: null };
  private readonly counts = { sleeps: 0, wakes: { socket: 0, page: 0, operator: 0, timer: 0 }, forcedRests: 0 };
  private lastWake: { why: WakeReason; ms: number; at: string; asleepS: number } | null = null;
  private lastForced: (ForcedRest & { at: string }) | null = null;

  constructor(private readonly deps: IdleDeps) {
    this.sinceMs = deps.now();
  }

  get level(): Level {
    return this.at;
  }

  private to(level: Level): void {
    this.at = level;
    this.sinceMs = this.deps.now();
  }

  private after(ms: number, fn: () => void): void {
    this.cancel?.();
    if (this.over) return;
    this.cancel = this.deps.timer(Math.max(0, Math.min(ms, DAY_MS)), () => {
      this.cancel = null;
      fn();
    });
  }

  /** What the shard says of what holds it (`ShardMetrics.rest`), with how many are connected. */
  metrics(rest: ShardMetrics['rest'], sessions: number): void {
    this.rest = rest;
    if (sessions > 0) this.came = true;
    const aloneMs = rest.aloneSinceUpMs === null ? 0 : this.deps.upMs() - rest.aloneSinceUpMs;
    if (aloneMs < ALONE_MS) this.aloneSaidMs = 0;
    else if (rest.holds !== null && aloneMs - this.aloneSaidMs >= ALONE_MS) {
      this.aloneSaidMs = aloneMs;
      this.deps.log.warn('awake-without-people', { hours: Math.round(aloneMs / 360_000) / 10, holds: rest.holds });
    }
    if (this.at === 'awake') this.plan();
  }

  /** Lie down now, or say when to look again. */
  private plan(): void {
    const { settings } = this.deps;
    const calm = this.rest.calmSinceUpMs;
    if (!settings.sleeps || calm === null) {
      this.cancel?.();
      this.cancel = null;
      return;
    }
    const waitS = this.wokeBy === 'timer' && !this.came ? settings.afterTimerS : settings.releaseS;
    const left = Math.max(Math.max(calm, this.wantedAtUp) + waitS * 1000 - this.deps.upMs(), this.notBefore - this.deps.now());
    if (left > 0) return this.after(left, () => this.plan());
    const busy = this.deps.busy();
    if (busy !== null) return this.refused(busy);
    this.to('falling');
    this.wanted = null;
    this.after(ANSWER_MS, () => this.deps.fault('the shard was asked whether it may end and did not answer'));
    this.deps.ask(settings.sleepAheadS * 1000);
  }

  /** The shard, or the process itself, has something under way after all. */
  refused(why: string): void {
    this.refusal = why;
    this.notBefore = this.deps.now() + ASK_AGAIN_MS;
    if (this.at === 'falling') {
      this.to('awake');
      this.deps.back();
    }
    this.after(ASK_AGAIN_MS, () => this.plan());
  }

  /** The shard has nothing more to say; `wakes`: the first timer the universe is wanted for. */
  async slept(wakes: { upMs: number; kind: string } | null): Promise<void> {
    if (this.at !== 'falling') return;
    this.cancel?.();
    this.cancel = null;
    this.wakes = wakes;
    this.refusal = null;
    const calm = this.rest.calmSinceUpMs;
    const awakeBytes = this.deps.memoryBytes();
    await this.deps.end();
    if (this.over) return;
    this.to('asleep');
    this.counts.sleeps++;
    this.saidBig = false;
    this.memory.awake = awakeBytes;
    this.deps.log.info('sleep', { quietS: calm === null ? null : Math.round((this.deps.upMs() - calm) / 1000), wakesFor: wakes?.kind ?? null, inS: wakes === null ? null : Math.round((wakes.upMs - this.deps.upMs()) / 1000), awakeMB: Math.round(awakeBytes / 1e6) });
    if (this.wanted !== null) this.wake(this.wanted);
    else this.keepTime();
  }

  /** The one timer of a sleeping server. */
  private keepTime(): void {
    if (this.wakes === null) return;
    const left = this.wakes.upMs - this.deps.settings.readyAheadS * 1000 - this.deps.upMs();
    if (left > 0) this.after(left, () => this.keepTime());
    else this.wake('timer');
  }

  /** Somebody wants the universe: it wakes, or it stays up for as long again. */
  need(why: WakeReason): void {
    if (why === 'page') {
      if (this.deps.now() - this.pageAt < PAGE_EVERY_MS) return;
      this.pageAt = this.deps.now();
    }
    if (this.at === 'asleep') return this.wake(why);
    if (this.at === 'falling') this.wanted ??= why;
    this.came = true;
    this.wantedAtUp = this.deps.upMs();
    if (this.at === 'awake') this.plan();
  }

  private wake(why: WakeReason): void {
    const asleepS = Math.round((this.deps.now() - this.sinceMs) / 1000);
    this.to('waking');
    this.counts.wakes[why]++;
    this.wokeBy = why;
    this.came = why !== 'timer';
    this.wanted = null;
    this.lastWake = { why, ms: 0, at: new Date().toISOString(), asleepS };
    this.rest = { calmSinceUpMs: null, aloneSinceUpMs: null, holds: null };
    this.awaitStart(0);
    this.deps.start();
  }

  /** The wake is under way; `spentMs`: how long it has been, counted from when the store last answered. */
  private awaitStart(spentMs: number): void {
    if (spentMs >= START_MS) return this.deps.fault('the universe did not come back from the store');
    this.after(START_LOOK_MS, () => this.awaitStart(this.deps.storeAway() ? 0 : spentMs + START_LOOK_MS));
  }

  /** The universe stands again. */
  ready(): void {
    if (this.at !== 'waking') return;
    this.cancel?.();
    this.cancel = null;
    const last = this.lastWake!;
    last.ms = Math.round(this.deps.now() - this.sinceMs);
    this.to('awake');
    this.wantedAtUp = this.deps.upMs();
    const said = { why: last.why, ms: last.ms, asleepS: last.asleepS, asleepMB: this.memory.asleep === null ? null : Math.round(this.memory.asleep / 1e6) };
    if (last.ms > SLOW_WAKE_MS) this.deps.log.warn('wake', { ...said, slow: true });
    else this.deps.log.info('wake', said);
    this.deps.back();
  }

  forcedRest(vessels: readonly ForcedRest[]): void {
    this.counts.forcedRests += vessels.length;
    const last = vessels.at(-1);
    if (last) this.lastForced = { ...last, at: new Date().toISOString() };
  }

  /** A sample of the process's memory. */
  sample(): void {
    if (this.at !== 'awake' && this.at !== 'asleep') return;
    if (this.at === 'asleep' && this.deps.now() - this.sinceMs < SETTLE_MS) return;
    const bytes = this.deps.memoryBytes();
    this.memory[this.at] = bytes;
    if (this.at === 'asleep' && bytes > ASLEEP_BYTES && !this.saidBig) {
      this.saidBig = true;
      this.deps.log.warn('asleep-memory', { MB: Math.round(bytes / 1e6), boundMB: ASLEEP_BYTES / 1e6 });
    }
  }

  /** The state for `/ops.json`. */
  view(): Record<string, unknown> {
    const alone = this.rest.aloneSinceUpMs;
    return { level: this.at, forS: Math.round((this.deps.now() - this.sinceMs) / 1000), wakesFor: this.at === 'asleep' ? this.wakes : null, aloneS: alone === null ? null : Math.round((this.deps.upMs() - alone) / 1000), holds: this.rest.holds, refusal: this.refusal, lastWake: this.lastWake, memoryBytes: { ...this.memory }, counts: { ...this.counts, wakes: { ...this.counts.wakes } }, lastForcedRest: this.lastForced };
  }

  /** The same for `/ops`, a line each. */
  lines(): string[] {
    const mb = (n: number | null): string => (n === null ? 'not measured' : `${Math.round(n / 1e6)} MB`);
    const alone = this.rest.aloneSinceUpMs;
    const w = this.lastWake;
    const f = this.lastForced;
    const forMin = (this.deps.now() - this.sinceMs) / 60_000;
    return [
      `THE SERVER IS ${this.at.toUpperCase()} for ${forMin.toFixed(1)} min${this.at === 'asleep' && this.wakes ? `; it wakes for ${this.wakes.kind} in ${Math.round((this.wakes.upMs - this.deps.upMs()) / 60_000)} min` : ''}`,
      `  last woken       ${w === null ? 'not since the start' : `by ${w.why} at ${w.at}, in ${(w.ms / 1000).toFixed(1)} s${w.ms > SLOW_WAKE_MS ? ' (ALARM: over 6 s)' : ''}, after ${Math.round(w.asleepS / 60)} min of sleep`}`,
      `  memory           awake ${mb(this.memory.awake)}, asleep ${mb(this.memory.asleep)}${(this.memory.asleep ?? 0) > ASLEEP_BYTES ? ' (ALARM: over 200 MB)' : ''}`,
      `  without people   ${alone === null ? 'no' : `${((this.deps.upMs() - alone) / 3_600_000).toFixed(1)} h; ${this.rest.holds ?? 'nothing moves'}`}${this.refusal !== null && this.at === 'awake' ? `; it did not lie down: ${this.refusal}` : ''}`,
      `  forced to rest   ${this.counts.forcedRests}${f ? `; last ${f.name} (${f.vesselId}) at ${f.at}, ${f.now} after ${Math.round(f.movedS / 60)} min: ${f.cause}${f.module === null ? '' : `, ${f.module} on ${f.parts.slice(0, 4).join(', ')}`}` : ''}`,
    ];
  }

  get numbers(): { level: Level; aloneS: number | null; wakes: Record<WakeReason, number>; lastWakeMs: number | null; forcedRests: number; awakeBytes: number | null; asleepBytes: number | null } {
    const alone = this.rest.aloneSinceUpMs;
    return { level: this.at, aloneS: alone === null ? null : (this.deps.upMs() - alone) / 1000, wakes: { ...this.counts.wakes }, lastWakeMs: this.lastWake?.ms ?? null, forcedRests: this.counts.forcedRests, awakeBytes: this.memory.awake, asleepBytes: this.memory.asleep };
  }

  /** The process ends: nothing is begun any more. */
  stop(): void {
    this.over = true;
    this.cancel?.();
    this.cancel = null;
  }
}
