import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Leg, LegModel, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { bodyOf, inOrbit } from '../body';
import { coast } from './coast';

/** Between two asks for the same thing, s. */
const AGAIN = 2;
/** Where nobody can say when it will be, it is planned again this often, s: the way may be free by then. */
const LOOKS = 5;

/** Where a craft that does nothing is at `tick`, later or earlier: carried round by the ground it stands on, or along its path. */
export function idle(s: PlanState, w: PlanWorld, tick: number): PlanState {
  const body = bodyOf(w, s.body);
  if (!s.landed || body === null) return coast.predict(s, { params: { until: tick, facing: null } } as unknown as Leg, w).after;
  const turn = quat.fromRotVec(v3.scale(body.spin, (tick - s.tick) / TICKS_PER_SECOND));
  return { ...s, tick, r: quat.rotate(turn, s.r), v: quat.rotate(turn, s.v), q: quat.normalize(quat.mul(turn, s.q)) };
}

export const waitFor: LegModel = {
  kind: 'wait-for',
  applies: (s, _caps, w) => {
    const body = bodyOf(w, s.body);
    if (body === null) return 'Nobody knows the body it is at.';
    return s.landed || inOrbit(s, body) ? null : 'It cannot wait here: it would come down.';
  },
  predict: (s, l, w) => {
    const until = Math.max(s.tick, l.clock.until ?? s.tick);
    return { after: idle(s, w, until), need: { dv: { mean: 0, sigma: 0 }, time: (until - s.tick) / TICKS_PER_SECOND, ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    const { until, warp } = l.clock;
    // (On everybody's clock, for something nobody hurries: nobody has to sit there for that.)
    const { rests = false } = l.params as { rests?: boolean };
    // (Afloat in orbit it has to stop turning first: no clock is skipped with a craft that spins.)
    const floats = until === null ? null : coast.fly({ ...l, params: { until, facing: null } });
    let begun: number | null = null;
    let asked = -Infinity;
    return {
      step: (view: PlanView, out) => {
        const { tick, state } = view;
        begun ??= tick;
        if (floats !== null && warp && !state.landed) return floats.step(view, out);
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        // (An aircraft pulls a little even at idle.)
        if (state.landed && view.caps.air !== null) Object.assign(out.channels, { power: 0, brake: 1 });
        if (tick >= (until ?? begun + LOOKS * TICKS_PER_SECOND)) return 'done';
        if ((warp || rests) && until !== null && tick - asked >= AGAIN * TICKS_PER_SECOND) {
          out.time = rests ? { kind: 'park', untilUpMs: null } : { kind: 'jump', tick: until };
          asked = tick;
        }
        return 'going';
      },
    };
  },
};
