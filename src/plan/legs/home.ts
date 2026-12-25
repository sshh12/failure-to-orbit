import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel } from '@/core/contracts/plan';
import { bodyOf } from '../body';
import { idle } from './wait-for';

/** Between two asks, s: somebody may stand where it is to appear, and walk on. */
const AGAIN = 3;
/** So near to it, s, a clock is the live one. */
const THERE = 1;

/** Back to everybody's time. A craft that is ahead of it is put where it would be now had it done nothing since. */
export const home: LegModel = {
  kind: 'home',
  applies: (s, _caps, w) => (bodyOf(w, s.body) === null ? 'Nobody knows the body it is at.' : null),
  predict: (s, _l, w) => ({ after: idle(s, w, w.liveTick), need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} } }),
  fly: () => {
    let asked = -Infinity;
    return {
      step: ({ tick, value }, out) => {
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        if (Math.abs(value('ahead')) < THERE) return 'done';
        if (Math.abs(tick - asked) >= AGAIN * TICKS_PER_SECOND) {
          out.time = { kind: 'home' };
          asked = tick;
        }
        return 'going';
      },
    };
  },
};
