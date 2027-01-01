import type { CraftId } from '@/core/contracts/ids';
import type { Leg, LegEnd, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { v3, type Vec3 } from '@/core/math/vec3';
import { BURNS, burnt, climbOut, inSpace, later, needs, onward, onWheels, overGround, Switches, type Wings } from '../laws/air';
import { clearAhead, courseOf, headedFor, lieOn, strips, type Lie, type Way } from '../laws/funnel';

/** What a start from a runway is told. */
export interface Start {
  way: Way;
  air: Wings;
  fuel: string | null;
  /** Who may get in its way. */
  others: CraftId[];
}

/** It is off once it is so high over what it left, m, and this much faster than its stall. */
export const OFF = { height: 60, speed: 1.2 } as const;
/** Back to the middle of the strip over what it rolls in so many s, and no fewer m than this. */
const BACK = 4;
const LEAST_BACK = 80;
/** With this share of the strip behind it and not this share of the speed to lift off, it stops. */
const TRIED = 0.6;
const ENOUGH = 0.7;
/** An engine that has not moved it by then, s, does not. */
const STARTS = 90;
const STILL = 1;
/** It stands so far before whoever is on the strip, m. From full power it takes this much more than a landing does. */
const ROOM = 60;
const FROM_FULL = 1.2;

const told = (leg: Leg): Start => leg.params as unknown as Start;

class Pilot {
  private readonly switches = new Switches();
  private from: { ahead: number; tick: number } | null = null;
  private stops: 'slow' | 'taken' | null = null;

  constructor(private readonly p: Start) {}

  step(view: PlanView, out: LegOutput): LegEnd {
    const { way, air } = this.p;
    const { state: s } = view;
    const own = overGround(way.turns, s);
    const lie = lieOn(way, own, strips(way, s.tick));
    this.from ??= { ahead: lie.ahead, tick: s.tick };
    const { ahead, tick } = this.from;
    const course = courseOf(lie, own);
    const rolls = onWheels(s);
    const isSlow = (lie.ahead < (1 - TRIED) * ahead && own.speed < ENOUGH * air.rotate) || (s.landed && s.tick - tick > STARTS * TICKS_PER_SECOND);
    if (rolls) this.stops ??= this.isBlocked(view, lie, own.speed) ? 'taken' : isSlow ? 'slow' : null;
    if (this.stops !== null) {
      out.channels['power'] = 0;
      out.channels['brake'] = 1;
      const still = s.landed && own.speed < STILL;
      if (this.stops === 'taken') {
        out.say = 'Somebody is on the runway: it stops.';
        return still ? 'again' : 'going';
      }
      out.say = 'It gets no faster and stops.';
      return still ? { no: 'It does not get fast enough on this runway.' } : 'going';
    }
    out.channels['brake'] = 0;
    this.switches.want(view, out, 'engine', true);
    this.switches.want(view, out, 'park', false);
    if (rolls) this.switches.flaps(view, out, 1);
    climbOut(view, out, this.switches, headedFor(course, lie.off, Math.max(LEAST_BACK, BACK * own.speed)), rolls ? 0 : lie.height);
    return !rolls && lie.height > OFF.height && own.speed > OFF.speed * air.stall ? 'done' : 'going';
  }

  /** Somebody has come on to the strip ahead. Whoever can neither stop before them nor be off by then is better slow; whoever can only be off goes on. */
  private isBlocked(view: PlanView, lie: Lie, speed: number): boolean {
    const { way, air, others } = this.p;
    const room = clearAhead(way, lie, view.tick, others.map((id) => view.craft(id))) - ROOM;
    if (room === Infinity) return false;
    const stops = FROM_FULL * (speed / air.approach) ** 2 * air.land;
    const lifts = (1 - (speed / air.rotate) ** 2) * air.takeoff;
    return stops < room || lifts > room;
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
  applies: (s, caps) => (caps.air === null ? 'It has no wings.' : onWheels(s) ? null : 'It is in the air already.'),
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
