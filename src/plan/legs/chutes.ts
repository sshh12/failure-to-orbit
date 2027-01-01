import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, LegModel, PlanState, PlanView } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { airIn, flowAt, type AirOn, type Flow } from '../laws/entry';

type Canopy = NonNullable<NonNullable<Capabilities['space']>['chutes']>['opens'][number];

/** What a craft under canopies goes by. */
export interface Hanging {
  air: AirOn;
  /** m/s at the ground there under all of them, and that ground, m from the middle of the body. */
  sink: number;
  ground: number;
  /** The ground there is so high that it meets it faster than it bears: such landings have a record of their own. */
  why?: 'hard';
}

/** Under this share of what a canopy is safe under it is opened. */
const SAFE = 0.95;
/** Lower than this over the ground, m, or nearer to it than this, s, it is opened as long as the air does not tear it, and at the very last in any case. */
const ROOM = 2000;
const NEAR = 25;
const LAST = 8;
/** Between two presses, s: a drag of the first canopy is felt before the next is asked for. */
const AGAIN = 1.5;
/** A canopy shows so long after its press at the latest, s. */
const OPENS = 3;
/** From so many times the height its first canopy opens at it can still be steered to a place. */
const HIGH = 3;
/** Mean speed of the way down before the last canopy opens, in times the speed at the ground. */
const FASTER = 5;

/** The canopy the stage key opens next; null: none is left. */
const nextOf = ({ caps, value }: PlanView): Canopy | null => {
  const stage = value('stage');
  return caps.space?.chutes?.opens.find((c) => !(stage > c.stage)) ?? null;
};

const bears = (c: Canopy, { speed, mach, q }: Flow, share: number): boolean => q < share * c.q && speed < share * c.speed && mach < share * c.mach;

function due(view: PlanView, c: Canopy, flow: Flow): boolean {
  const { alt, r, v } = view.state;
  if (flow.height < c.under && bears(c, flow, SAFE)) return true;
  const down = -v3.dot(v, v3.normalize(r));
  const left = down > 0 ? alt / down : Infinity;
  return left < LAST || ((alt < ROOM || left < NEAR) && bears(c, flow, 1));
}

/** Whether the first canopy is to open now. */
export function opensIn(view: PlanView, flow: Flow): boolean {
  const c = nextOf(view);
  return c !== null && due(view, c, flow);
}

/** Under its canopies, each opened as soon as it is safe, down to the ground or the water. */
export const chutes: LegModel = {
  kind: 'chutes',
  applies: (s, caps) => {
    if (s.landed) return 'It stands on the ground.';
    return caps.space?.chutes ? null : 'It has no parachutes.';
  },
  predict: (s, l) => {
    const p = l.params as unknown as Hanging;
    const last = Math.min(s.alt, 4000);
    const time = Math.max(0, last / p.sink + (s.alt - last) / (FASTER * p.sink));
    const spin = v3.fromTuple(p.air.spin);
    const turned = quat.fromRotVec(v3.scale(spin, time));
    const r = v3.scale(quat.rotate(turned, v3.normalize(s.r)), p.ground);
    const after: PlanState = {
      ...s,
      tick: s.tick + Math.round(time * TICKS_PER_SECOND),
      frame: { kind: 'body', body: s.body },
      r,
      v: v3.cross(spin, r),
      q: quat.fromTo(v3.unitY(), v3.normalize(r)),
      w: v3.zero(),
      alt: 0,
      landed: true,
      configuration: { ...s.configuration, chutes: true, rcs: false },
    };
    return { after, need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    const air = airIn((l.params as unknown as Hanging).air);
    let begun: number | null = null;
    let pressed = -Infinity;
    let switched = -Infinity;
    return {
      step: (view, out) => {
        const { tick, state: s } = view;
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        if (s.landed) return 'done';
        const open = s.configuration['chutes'] === true;
        const next = nextOf(view);
        const since = (then: number): number => (tick - then) / TICKS_PER_SECOND;
        begun ??= tick;
        const flow = flowAt(air, s.r, s.v);
        // (What covered its shield has just gone: high up it has a better way down than to fall as it will.)
        if (!open && next !== null && view.caps.space?.glide && flow.height > HIGH * next.under) return 'done';
        // (One is cut a moment before the next opens.)
        if (next === null && !open && since(Math.max(pressed, begun)) > OPENS) return { no: 'It has no parachutes left.' };
        if (next !== null && since(pressed) > AGAIN && due(view, next, flow)) {
          out.acts.push({ action: 'stage', arg: { kind: 'none' } });
          pressed = tick;
        }
        // (It hangs: thrusters would only work against the lines.)
        if (open && s.configuration['rcs'] === true && since(switched) > AGAIN) {
          out.acts.push({ action: 'rcs', arg: { kind: 'none' } });
          switched = tick;
        }
        return 'going';
      },
    };
  },
};
