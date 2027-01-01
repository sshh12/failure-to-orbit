/**
 * WHEN TO LET GO OF THE BALL. A ship that is twisted rolls on after the thumb has lifted, until its thrusters have stopped it. So a
 * thumb is told by where the ship will come to rest, not by where it is: which way to twist, and when that is enough.
 */
import { clamp } from '@/core/math/scalar';

/** So near to zero, degrees, is near enough to let go. */
const THERE = 0.5;
/** A ship that rolls slower than this, degrees a second, stands still. */
const STILL = 1;
/** A thumb lifts this long after it is told to, s. */
const HEARS = 0.4;
/** How fast the thrusters turn the ship, degrees a second each second: what is taken for it until it has been seen, the bounds, and the push at full strength, s, that shows it. */
const GRIP = { first: 3, least: 0.05, most: 60, seen: 0.15 };

export interface RollNow {
  /** What the ship is to roll yet, degrees, clockwise positive. */
  toGo: number;
  /** The latches take it as it is. */
  within: boolean;
  /** How fast it rolls, degrees a second, clockwise positive; and how hard it is pushed round, -1..1, by whoever. */
  rate: number;
  push: number;
  /** A thumb is on the ball. */
  held: boolean;
  /** The docking has come to where a roll is asked for. */
  asked: boolean;
  /** The ports meet before a twist could be brought to its end. */
  soon: boolean;
  /** Seconds of a steady clock. */
  at: number;
}

export interface Turn {
  /** Twist now: clockwise 1; 0: not, or not any more. */
  way: number;
  /** It rolls, and stops by itself; or a thumb that was told to twist is on the ball yet. */
  rolls: boolean;
  /** From when a twist was asked for until the ship stands still where it should: nothing else is asked for while the thumb is on its way. */
  begun: boolean;
  held: boolean;
}

export function createRollCoach(): (now: RollNow | null) => Turn | null {
  let grip = GRIP.first;
  let way = 0;
  let begun = false;
  let was: RollNow | null = null;
  let pushed = 0;
  let gained = 0;
  return (now) => {
    if (!now) {
      was = null;
      way = pushed = gained = 0;
      begun = false;
      return null;
    }
    const dt = was ? now.at - was.at : 0;
    if (was && dt > 0 && dt < 0.5) {
      // (Only a push that goes one way says anything.)
      if (now.push * pushed < 0) pushed = gained = 0;
      pushed += now.push * dt;
      gained += now.rate - was.rate;
      if (Math.abs(pushed) > GRIP.seen) {
        if (gained * pushed > 0) grip = clamp((grip + gained / pushed) / 2, GRIP.least, GRIP.most);
        pushed = gained = 0;
      }
    }
    was = now;
    const { toGo, rate, held } = now;
    // Where it stops, from zero, when the thumb is told to lift.
    const hears = held ? HEARS : 0;
    const then = rate + now.push * grip * hears;
    const short = toGo - ((rate + then) / 2) * hears - (then * Math.abs(then)) / (2 * grip);
    const still = Math.abs(rate) < STILL;
    if (way !== 0 && short * way < THERE) way = 0;
    // (From rest only: a thumb that has not lifted yet would answer an arrow that turns round, and the ship swing for good.)
    // (And when it is asked for only: a ship that still turns to face the other comes to roll by that.)
    if (way === 0 && still && now.asked && !now.within) way = Math.sign(short);
    const twisted = begun && held;
    begun = !now.soon && (way !== 0 || twisted || (begun && !still));
    return { way, rolls: !still || twisted, begun, held };
  };
}
