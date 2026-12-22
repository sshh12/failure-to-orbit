/**
 * A THREAD'S TIME, BY WHAT IT WAS SPENT ON ("main-thread utilisation of game ...
 * is a metric: it is the trigger for moving to stage 2"). The utilisation is the event loop's own account
 * (`performance.eventLoopUtilization`: active against idle time of this thread); the SECTIONS are what the
 * roles on the thread time themselves (the batch writer between its awaits, the gateway's two directions, the
 * link's containers), synchronous stretches only and never nested, so their sum is at most the active time and
 * the rest of it is everything else on the thread (the HTTP routes, timers, the socket library, the collector).
 *
 * Everything is cumulative since the thread started: whoever reads it twice has a rate (`/ops.json` states both
 * the totals and the rate of the last minute).
 */
import { performance } from 'node:perf_hooks';

export interface MeterTotals {
  /** Wall time since the meter was made, and the event loop's active and idle time in it, ms. */
  wallMs: number;
  activeMs: number;
  idleMs: number;
  /** Milliseconds by section, and how often each was entered. */
  sections: Record<string, { ms: number; n: number }>;
}

export interface MeterRate {
  /** The seconds the rate is over (0: nothing was sampled yet). */
  seconds: number;
  /** The share of one core the thread was active. */
  utilisation: number;
  /** Milliseconds per second by section. */
  msPerS: Record<string, number>;
}

export class Meter {
  private readonly t0 = performance.now();
  private readonly elu0 = performance.eventLoopUtilization();
  private readonly sections = new Map<string, { ms: number; n: number }>();
  private readonly ring: MeterTotals[] = [];

  add(name: string, ms: number): void {
    const s = this.sections.get(name);
    if (s) {
      s.ms += ms;
      s.n++;
    } else this.sections.set(name, { ms, n: 1 });
  }

  /** Run a synchronous stretch and count it under `name`. */
  time<T>(name: string, fn: () => T): T {
    const t = performance.now();
    try {
      return fn();
    } finally {
      this.add(name, performance.now() - t);
    }
  }

  totals(): MeterTotals {
    const elu = performance.eventLoopUtilization(this.elu0);
    const sections: MeterTotals['sections'] = {};
    for (const [name, s] of [...this.sections.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) sections[name] = { ms: s.ms, n: s.n };
    return { wallMs: performance.now() - this.t0, activeMs: elu.active, idleMs: elu.idle, sections };
  }

  /** Keep the totals of now (call it on a timer: every few seconds); the last `keep` are held. */
  sample(keep = 13): void {
    this.ring.push(this.totals());
    if (this.ring.length > keep) this.ring.shift();
  }

  /** The rate between the oldest kept sample and now. */
  rate(): MeterRate {
    const from = this.ring[0];
    if (!from) return { seconds: 0, utilisation: 0, msPerS: {} };
    return rateBetween(from, this.totals());
  }
}

/** The rate between two readings of a meter's totals. */
export function rateBetween(from: MeterTotals, to: MeterTotals): MeterRate {
  const seconds = (to.wallMs - from.wallMs) / 1000;
  if (!(seconds > 0)) return { seconds: 0, utilisation: 0, msPerS: {} };
  const msPerS: Record<string, number> = {};
  for (const [name, s] of Object.entries(to.sections)) msPerS[name] = (s.ms - (from.sections[name]?.ms ?? 0)) / seconds;
  const active = to.activeMs - from.activeMs;
  const idle = to.idleMs - from.idleMs;
  return { seconds, utilisation: active + idle > 0 ? active / (active + idle) : 0, msPerS };
}
