import type { Leg, LegEnd, LegModel, LegOutput, PlanView } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Over } from '../laws/air';
import { astray, isLast, type Lie } from '../laws/funnel';
import { Descent, type Down, expected, taken } from './final';

/** Whoever is so far past the wires, m, and so high over the deck, has not been held. (Wheels that only brush a deck at speed tell nobody.) */
const PAST = 80;
const OFF = 6;
/** It stands when it has gone no faster than this over the strip, m/s, for so long, s. */
const STILL = 0.6;
const STANDS = 1;
/** s it rolls, for a plan; a wire stops it in so many. */
const ROLLS = 30;
const CAUGHT = 6;

const told = (leg: Leg): Down => leg.params as unknown as Down;

class Touch extends Descent {
  private looked = false;
  private still: number | null = null;

  protected down(view: PlanView, out: LegOutput, own: Over, lie: Lie): LegEnd {
    const { air, hook } = this.d;
    if (view.state.landed) {
      if (lie.speed > STILL) this.still = null;
      else this.still ??= view.tick;
      if (this.still === null || view.tick - this.still < STANDS * TICKS_PER_SECOND) return 'going';
      // (The wire is let go of, nothing hangs out behind it, and its brakes hold it there.)
      this.switches.want(view, out, 'park', true);
      if (hook) out.acts.push({ action: 'hook', arg: { kind: 'none' } });
      return 'done';
    }
    this.still = null;
    if (hook && lie.left < -PAST && lie.height > OFF) this.goRound('No wire held it: it goes round again.', lie, own);
    else if (!this.looked && isLast(lie)) {
      this.looked = true;
      const why = this.isTaken(view, lie) ? taken(hook) : astray(lie, own.speed, air, hook);
      if (why !== null) this.goRound(why, lie, own);
    }
    return 'going';
  }
}

/** Over the beginning of the strip, on to it, and until the craft stands. */
export const touch: LegModel = {
  kind: 'touch',
  applies: (_s, caps) => (caps.air === null ? 'It has no wings.' : null),
  predict: (s, leg) => {
    const d = told(leg);
    return d.hook ? expected(s, d, CAUGHT + 15, -60, 2, 0, true) : expected(s, d, ROLLS + 15, -Math.min(0.8 * d.way.length, d.air.land), 2, 0, true);
  },
  fly: (leg) => {
    const pilot = new Touch(told(leg));
    return { step: (view, out) => pilot.step(view, out) };
  },
};
