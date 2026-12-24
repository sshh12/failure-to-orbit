/** Amounts that change on a straight line between two events. A line is written anew only when something happens to it, so its value at an instant does not depend on who looked before. */
import type { Linear } from '@/core/contracts/assembly';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { clamp } from '@/core/math/scalar';

/** The clock a set of lines runs on: a vessel's ticks or the up-time of what stands. Times on it are plain numbers. */
export interface LineClock {
  perSecond: number;
  /** The number of an anchor on this clock. */
  read(at: Linear['at']): number;
  at(t: number): Linear['at'];
}

const wrong = (): never => {
  throw new Error('a line of the other clock');
};
export const TICKS: LineClock = { perSecond: TICKS_PER_SECOND, read: (at) => ('tick' in at ? at.tick : wrong()), at: (tick) => ({ tick }) };
export const UP_TIME: LineClock = { perSecond: 1000, read: (at) => ('upMs' in at ? at.upMs : wrong()), at: (upMs) => ({ upMs }) };

/** The value at `t`. The limits are those of the thing: a tank is never fuller than full. */
export const lineAt = (l: Linear, clock: LineClock, t: number, lo = 0, hi = Infinity): number => (l.rate === 0 ? l.value : clamp(l.value + (l.rate * (t - clock.read(l.at))) / clock.perSecond, lo, hi));
