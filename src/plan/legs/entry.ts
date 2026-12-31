import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, PlanState } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { aimAt, airIn, flowAt, liftFor, ride, sideFor, type Aimed, type AirOn, type Glide } from '../laws/entry';
import { opensIn } from './chutes';

/** All that a way down through air goes by. */
export interface Falling {
  /** Unit vector to the place at `at`, in axes of the sky: it turns on with its body. */
  to: Vec3Tuple;
  at: number;
  /** m over the reference radius at which it is to be over it, to open its canopies. */
  down: number;
  air: AirOn;
  glide: Glide;
  kg: number;
}

/** Between two looks at where it comes down, s. */
const LOOKS = 1;
/** Pressure from which on the air holds it at its angle better than its thrusters do, Pa. */
const THICK = 500;
/** Between two presses of the same button, s. */
const AGAIN = 1;

/** Unit vector to the place `tick`s on. */
const placeOf = ({ to, at, air }: Falling, tick: number): Vec3 => quat.rotate(quat.fromRotVec(v3.scale(v3.fromTuple(air.spin), (tick - at) / TICKS_PER_SECOND)), v3.fromTuple(to));

/** Through the air on its shield, steered by the side its lift points to, until the first canopy may open. */
export const entry: LegModel = {
  kind: 'entry',
  applies: (s, caps) => {
    if (s.landed) return 'It stands on the ground.';
    return caps.space?.glide ? null : 'It has no bare heat shield to fall on.';
  },
  predict: (s, l) => {
    const p = l.params as unknown as Falling;
    const { fall } = aimAt(airIn(p.air), p.glide, p.kg, s.r, s.v, placeOf(p, s.tick), 1, p.down);
    const after: PlanState = { ...s, tick: s.tick + Math.round(fall.t * TICKS_PER_SECOND), r: fall.r, v: fall.v, alt: Math.max(0, v3.len(fall.r) - v3.len(s.r) + s.alt), w: v3.zero(), stages: s.stages.map((x) => ({ ...x, lit: false })) };
    return { after, need: { dv: { mean: 0, sigma: 0 }, time: fall.t, ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    const p = l.params as unknown as Falling;
    const air = airIn(p.air);
    let aimed: { by: Aimed; tick: number } | null = null;
    let asked = -Infinity;
    return {
      step: (view, out) => {
        const { tick, state: s, caps } = view;
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        const flow = flowAt(air, s.r, s.v);
        if (s.landed || s.configuration['chutes'] || opensIn(view, flow)) return 'done';
        if (flow.height > air.top && v3.dot(s.r, s.v) > 0) return 'done';
        const glide = caps.space?.glide;
        if (!glide) return { no: 'It has no bare heat shield to fall on.' };
        if (aimed === null || tick - aimed.tick >= LOOKS * TICKS_PER_SECOND) {
          const to = placeOf(p, tick);
          aimed = { by: aimAt(air, glide, s.kg, s.r, s.v, to, sideFor(air, s.r, flow.wind, to, aimed?.by.steering.side ?? 1), p.down), tick };
        }
        const lift = liftFor(s.r, flow.wind, aimed.by.steering);
        Object.assign(out.channels, ride(s.q, s.w, glide, flow.wind, lift, caps.space!.turn, flow.q > THICK));
        out.aims = { axis: glide.into, dir: v3.toTuple(v3.normalize(flow.wind)) };
        if (s.configuration['rcs'] === false && tick - asked > AGAIN * TICKS_PER_SECOND) {
          out.acts.push({ action: 'rcs', arg: { kind: 'none' } });
          asked = tick;
        }
        return 'going';
      },
    };
  },
};
