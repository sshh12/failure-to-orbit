import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, PlanState } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { spotAt } from '../laws/landing';
import { cannotLand, Lander, looked, needOf, spent, type DownTo } from './brake';

/** Straight down onto the spot, until it rests on its legs with everything off. */
export const touchdown: LegModel = {
  kind: 'touchdown',
  applies: cannotLand,
  predict: (s, leg, _w, noise) => {
    const params = leg.params as unknown as DownTo;
    const ahead = looked(s, leg, noise);
    const up = v3.normalize(ahead.r);
    const after: PlanState = {
      ...spent(s, params, ahead.dv - ahead.short),
      tick: Math.round(ahead.t * TICKS_PER_SECOND),
      frame: { kind: 'body', body: s.body },
      r: v3.scale(up, v3.len(spotAt(params, ahead.t)) + params.craft.below),
      v: v3.cross(v3.fromTuple(params.spin), ahead.r),
      q: quat.fromTo(v3.unitY(), up),
      w: v3.zero(),
      alt: 0,
      landed: true,
      configuration: { ...s.configuration, legs: true, rcs: false },
    };
    return { after, need: needOf(s, after, ahead) };
  },
  fly: (leg) => {
    const pilot = new Lander(leg.params as unknown as DownTo);
    return { step: (view, out) => pilot.step(view, out, false) };
  },
};
