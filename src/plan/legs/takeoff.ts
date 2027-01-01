import type { Leg, LegEnd, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { v3, type Vec3 } from '@/core/math/vec3';
import { BURNS, burnt, climbOut, inSpace, later, needs, onward, overGround, Switches, type Wings } from '../laws/air';
import { courseOf, headedFor, lieOn, strips, type Way } from '../laws/funnel';

/** What a start from a runway is told. */
export interface Start {
  way: Way;
  air: Wings;
  fuel: string | null;
}

/** It is off once it is so high over what it left, m, and this much faster than its stall. */
export const OFF = { height: 60, speed: 1.2 } as const;
/** Back to the middle of the strip over what it rolls in so many s, and no fewer m than this. */
const BACK = 4;
const LEAST_BACK = 80;
/** With this share of the strip behind it and not this share of the speed to lift off, it stops. */
const TRIED = 0.6;
const ENOUGH = 0.7;
const STILL = 1;

const told = (leg: Leg): Start => leg.params as unknown as Start;

class Pilot {
  private readonly switches = new Switches();
  private from: number | null = null;
  private stops = false;

  constructor(private readonly p: Start) {}

  step(view: PlanView, out: LegOutput): LegEnd {
    const { way, air } = this.p;
    const { state: s } = view;
    const own = overGround(way.turns, s);
    const lie = lieOn(way, own, strips(way, s.tick));
    this.from ??= lie.ahead;
    const course = courseOf(lie, own);
    if (s.landed) this.stops ||= lie.ahead < (1 - TRIED) * this.from && own.speed < ENOUGH * air.rotate;
    if (this.stops) {
      out.channels['power'] = 0;
      out.channels['brake'] = 1;
      out.say = 'It gets no faster and stops.';
      return own.speed < STILL ? { no: 'It does not get fast enough on this runway.' } : 'going';
    }
    out.channels['brake'] = 0;
    this.switches.want(view, out, 'engine', true);
    this.switches.want(view, out, 'park', false);
    if (s.landed) this.switches.flaps(view, out, 1);
    climbOut(view, out, this.switches, headedFor(course, lie.off, Math.max(LEAST_BACK, BACK * own.speed)), s.landed ? 0 : lie.height);
    return !s.landed && lie.height > OFF.height && own.speed > OFF.speed * air.stall ? 'done' : 'going';
  }
}

/** The craft in the air so far ahead of where it stood, as a plan expects it. */
export function airborne(s: PlanState, { turns }: Pick<Way, 'turns'>, air: Wings, fuel: string | null, along: Vec3, seconds: number, m: number): ReturnType<LegModel['predict']> {
  const kg = burnt(air, s.kg, BURNS.full * seconds, OFF.height);
  const own = overGround(turns, s);
  const gone = later(s, fuel, kg, seconds);
  const up = v3.normalize(own.p);
  const level = v3.normalize(v3.reject(along, up));
  const p = onward(own.p, level, m, turns.radius, own.height + 1.1 * OFF.height);
  const v = v3.scale(v3.normalize(v3.reject(level, v3.normalize(p))), air.rotate);
  const have = fuel === null ? Infinity : (s.resources[fuel] ?? 0);
  return { after: { ...gone, ...inSpace(turns, gone.tick, p, v), alt: 1.1 * OFF.height, landed: false, frame: { kind: 'orbit', body: s.body } }, need: needs(fuel, Math.min(kg, have), seconds) };
}

/** s from the middle of the run to where it is off. */
const LIFTS = 15;

/** Along a runway and off it. */
export const takeoff: LegModel = {
  kind: 'takeoff',
  applies: (s, caps) => (caps.air === null ? 'It has no wings.' : s.landed ? null : 'It is in the air already.'),
  predict: (s, leg) => {
    const { way, air, fuel } = told(leg);
    const lie = lieOn(way, overGround(way.turns, s), strips(way, s.tick));
    return airborne(s, way, air, fuel, lie.along, (2 * air.takeoff) / air.rotate + LIFTS, air.takeoff + LIFTS * air.rotate);
  },
  fly: (leg) => {
    const pilot = new Pilot(told(leg));
    return { step: (view, out) => pilot.step(view, out) };
  },
};
