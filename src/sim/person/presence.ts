/**
 * WHAT IS SAID OF PEOPLE TO WHOEVER SEES THEM, as both ends read it: the count of their steps, and what they wear and do in six bits.
 *
 * People live by real time, thirty steps a second at any rate of the clock, and their steps are counted: PRESENCE. A place between two
 * samples is a place between two counts, so nobody walks a thousand times as fast because the ship's clock does. The count is
 * made of the clock's schedule alone, so nobody has to be told where it stands. It goes on over a change of rate to within a step or two.
 */
import type { ClockState } from '@/core/contracts/net';
import type { Person, PersonBody, PersonMode } from '@/core/contracts/person';
import type { Quat } from '@/core/math/quat';
import { cutStride } from '../island/schedule';
import { bodyOf } from './afloat';

/** Steps of people in a second of real time. */
export const STEPS_PER_SECOND = 30;

export type Pace = Pick<ClockState, 'tick0' | 'anchorUpMs' | 'rate'> & { pending?: ClockState['pending'] };

/** The count at a tick of a clock; whole at the ticks that steps end at. */
export function presenceAt(clock: Pace, tick: number): number {
  const next = clock.pending ?? null;
  const { tick0, anchorUpMs, rate } = next !== null && tick >= next.tick ? { tick0: next.tick, anchorUpMs: next.upMs, rate: next.rate } : clock;
  const stride = cutStride(rate);
  return Math.ceil((anchorUpMs * STEPS_PER_SECOND) / 1000) + tick / stride - Math.floor(tick0 / stride);
}

const HELMET = 1;
const LAMP = 2;
/** The other bits say how badly they are hurt, in so many steps. */
const HURT = 4;
const HURTS = 15;

/** In these somebody keeps the up they came with, whatever weighs and however the room lies. */
const HELD: ReadonlySet<PersonMode> = new Set<PersonMode>(['float', 'ladder', 'path']);

/** The axes of their body (x right, y ahead, z up), in a mode where nobody else could say which way is up for them; null: they are upright there. */
export const attitudeOf = (p: Person): Quat | null => (HELD.has(p.mode) ? bodyOf(p) : null);

/** What of somebody is seen from outside beside how they move. */
export type Seen = Pick<PersonBody, 'helmet' | 'lamp' | 'hurt'>;

export const flagsOf = ({ helmet, lamp, hurt }: Seen): number => (helmet ? HELMET : 0) | (lamp ? LAMP : 0) | (HURT * Math.min(HURTS, Math.ceil(hurt * HURTS)));

export const seenBy = (flags: number): Seen => ({ helmet: (flags & HELMET) !== 0, lamp: (flags & LAMP) !== 0, hurt: Math.floor(flags / HURT) / HURTS });
