/** A clock as the server states it (`ClockState`), read at an instant of the directory's up-time. */
import { TICKS_PER_SECOND, type ClockState } from '@/core/contracts/net';

/** The schedule in force at `upMs`: a pending change whose time has come is the schedule anchored at it, until the server states the clock again. */
export function inForce(c: ClockState, upMs: number): ClockState {
  const p = c.pending;
  return p === null || upMs < p.upMs ? c : { ...c, tick0: p.tick, anchorUpMs: p.upMs, rate: p.rate, pending: null };
}

/** The schedule's tick at `upMs`, fractional: `clockTickAt` before its floor. With a pending change the old rate up to it (never past its tick), the new one from it. */
export function tickAt(c: ClockState, upMs: number): number {
  const p = c.pending;
  let t: number;
  if (p !== null && upMs >= p.upMs) t = p.tick + (p.rate * TICKS_PER_SECOND * (upMs - p.upMs)) / 1000;
  else {
    t = c.tick0 + (c.rate * TICKS_PER_SECOND * (upMs - c.anchorUpMs)) / 1000;
    if (p !== null && t > p.tick) t = p.tick;
  }
  return c.untilTick === null ? t : Math.min(c.untilTick, t);
}
