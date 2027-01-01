import type { Leg, LegEnd, LegModel, LegOutput, PlanView } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { climbOut, compass, overGround, Switches, type Turns, type Wings } from '../laws/air';
import { noseOf } from '../laws/funnel';
import { airborne, OFF } from './takeoff';

/** What a start from a catapult is told. */
export interface Shot {
  turns: Turns;
  air: Wings;
  fuel: string | null;
}

/** What the launch bar does, as the flyer sees it. */
const ON = 1;
const SHOT = 2;
/** The catapult has this long to take a craft, and to shoot it off once its engines give all they have, s. */
const TAKES = 15;
const SHOOTS = 20;
/** Full power comes up in so many s. */
const SPOOLS = 4;
/** m the craft is along by the time it is off, and s. */
const GOES = 1500;
const LASTS = 25;

const told = (leg: Leg): Shot => leg.params as unknown as Shot;

class Pilot {
  private readonly switches = new Switches();
  private from: number | null = null;
  private on: number | null = null;
  private shot = false;
  private deck = 0;
  private course = 0;

  constructor(private readonly p: Shot) {}

  step(view: PlanView, out: LegOutput): LegEnd {
    const { turns, air } = this.p;
    const { state: s, tick } = view;
    const own = overGround(turns, s);
    const bar = view.value('bar');
    const since = (at: number): number => (tick - at) / TICKS_PER_SECOND;
    this.from ??= tick;
    this.shot ||= bar === SHOT || (!s.landed && own.speed > air.stall);
    if (!this.shot) {
      this.deck = own.height;
      this.course = compass(own.up, noseOf(s, turns));
      this.switches.want(view, out, 'engine', true);
      this.switches.want(view, out, 'park', false);
      this.switches.flaps(view, out, 2);
      if (bar !== ON) {
        if (since(this.from) > TAKES) return { no: 'No catapult takes it: it has to stand on a free shuttle and look along the track.' };
        this.switches.push(view, out, 'catapult');
        return 'going';
      }
      this.on ??= tick;
      out.channels['power'] = 1;
      if (since(this.on) > SHOOTS) return { no: 'The catapult does not shoot it off: it is too heavy for this wind, or somebody is on the track.' };
      if (since(this.on) > SPOOLS) this.switches.push(view, out, 'launch');
      return 'going';
    }
    const over = own.height - this.deck;
    climbOut(view, out, this.switches, this.course, over);
    return over > OFF.height && own.speed > OFF.speed * air.stall ? 'done' : 'going';
  }
}

/** On to the catapult it stands at, full power, off the deck and up. */
export const catapult: LegModel = {
  kind: 'catapult',
  applies: (s, caps) => (caps.air?.launchBar !== true ? 'It has no launch bar.' : s.landed ? null : 'It is in the air already.'),
  predict: (s, leg) => {
    const { turns, air, fuel } = told(leg);
    return airborne(s, { turns }, air, fuel, noseOf(s, turns), LASTS, GOES);
  },
  fly: (leg) => {
    const pilot = new Pilot(told(leg));
    return { step: (view, out) => pilot.step(view, out) };
  },
};
