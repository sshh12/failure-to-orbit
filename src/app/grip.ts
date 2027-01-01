/** How strong a ship's thrusters are, which nobody tells the page: seen by what a push has done. */
import { clamp } from '@/core/math/scalar';

export interface GripBounds {
  /** What is taken for it until it has been seen. */
  first: number;
  least: number;
  most: number;
  /** The push at full strength, s, that shows it. */
  seen: number;
}

export interface Grip {
  /** What a full push gives, each second. */
  readonly value: number;
  /** In every frame: how hard the ship is pushed, -1..1, by whoever, and how fast it goes that way. `at`: seconds of a steady clock. */
  see(push: number, rate: number, at: number): void;
  /** What comes next has nothing to do with what was. The strength is kept. */
  breaks(): void;
}

export function createGrip({ first, least, most, seen }: GripBounds): Grip {
  let value = first;
  let was: { rate: number; at: number } | null = null;
  let pushed = 0;
  let gained = 0;
  return {
    get value() {
      return value;
    },
    see(push, rate, at) {
      // (Looked at twice in one moment: what has changed since is seen with the next.)
      if (was && at === was.at) return;
      const dt = was ? at - was.at : 0;
      if (was && dt > 0 && dt < 0.5) {
        // (Only a push that goes one way says anything.)
        if (push * pushed < 0) pushed = gained = 0;
        pushed += push * dt;
        gained += rate - was.rate;
        if (Math.abs(pushed) > seen) {
          if (gained * pushed > 0) value = clamp((value + gained / pushed) / 2, least, most);
          pushed = gained = 0;
        }
      }
      was = { rate, at };
    },
    breaks() {
      was = null;
      pushed = gained = 0;
    },
  };
}
