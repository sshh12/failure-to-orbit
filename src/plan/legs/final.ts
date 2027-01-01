import type { CraftId } from '@/core/contracts/ids';
import type { Leg, LegEnd, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { v3 } from '@/core/math/vec3';
import { BURNS, burnt, climbOut, inSpace, later, needs, type Over, overGround, Switches, type Wings } from '../laws/air';
import { astray, courseOf, GATE, glide, isBefore, type Lie, lieOn, strips, type Way } from '../laws/funnel';

/** What the way down to a strip is told. */
export interface Down {
  way: Way;
  air: Wings;
  /** It comes down on a deck, into a wire. */
  hook: boolean;
  fuel: string | null;
  /** Who may be on the strip when it gets there. */
  others: CraftId[];
}

/** Going round, a craft is rid of the strip so high over it, m; then it asks for the way on. */
const ROUND = 120;

/** The last part of a flight: down a glide path and on to the strip, or up again. What both its legs do. */
export abstract class Descent {
  protected readonly switches = new Switches();
  /** Why it goes round, once it does; and the course it goes. */
  private round: { why: string; course: number } | null = null;

  constructor(protected readonly d: Down) {}

  step(view: PlanView, out: LegOutput): LegEnd {
    const { way, air, hook } = this.d;
    const own = overGround(way.turns, view.state);
    const lie = lieOn(way, own, strips(way, view.tick, (id) => view.craft(id)));
    if (this.round === null) {
      const word = this.down(view, out, own, lie);
      if (this.round === null) {
        out.setPoints.push(glide(way, air));
        this.switches.flaps(view, out, 2);
        this.switches.want(view, out, 'gear', false);
        this.switches.want(view, out, 'engine', true);
        if (hook) this.switches.want(view, out, 'hook', true);
        return word;
      }
    }
    const { why, course } = this.round;
    out.say = why;
    climbOut(view, out, this.switches, course, lie.height);
    return lie.height > ROUND ? 'again' : 'going';
  }

  /** What is to be looked at on the way. */
  protected abstract down(view: PlanView, out: LegOutput, own: Over, lie: Lie): LegEnd;

  /** Somebody has come on to the strip since the plan was made, or is about to. */
  protected isTaken(view: PlanView, lie: Lie): boolean {
    const { way, others } = this.d;
    const at = strips(way, view.tick, (id) => view.craft(id));
    return others.some((id) => isBefore(way, lie, view.tick, view.craft(id), at));
  }

  protected goRound(why: string, lie: Lie, own: Over): void {
    this.round = { why, course: courseOf(lie, own) };
  }
}

export const taken = (deck: boolean): string => `Somebody is on the ${deck ? 'deck' : 'runway'}: it goes round again.`;

/** So long before the strip it is asked once more whether that is free, s. */
const ASKS = 28;

class Approach extends Descent {
  private far = false;

  protected down(view: PlanView, _out: LegOutput, own: Over, lie: Lie): LegEnd {
    const { air, hook } = this.d;
    const asks = this.far && lie.left < ASKS * air.approach;
    this.far = lie.left > ASKS * air.approach;
    if (lie.height < GATE) {
      const why = this.isTaken(view, lie) ? taken(hook) : astray(lie, own.speed, air, hook);
      if (why === null) return 'done';
      this.goRound(why, lie, own);
    }
    return asks ? 'again' : 'going';
  }
}

const told = (leg: Leg): Down => leg.params as unknown as Down;

/** The craft over a place of a strip's line, as a plan expects it. */
export function expected(s: PlanState, { way, fuel, air }: Down, seconds: number, left: number, height: number, speed: number, landed: boolean): { after: PlanState; need: Leg['need'] } {
  const kg = burnt(air, s.kg, BURNS.down * seconds);
  const gone = later(s, fuel, kg, seconds);
  const at = strips(way, gone.tick);
  const lie = lieOn(way, overGround(way.turns, { ...gone, r: s.r }), at);
  const p = v3.addScaled(v3.addScaled(lie.aim, lie.along, -left), lie.up, height);
  const v = v3.addScaled(at.v, lie.along, speed);
  const have = fuel === null ? Infinity : (s.resources[fuel] ?? 0);
  return { after: { ...gone, ...inSpace(way.turns, gone.tick, p, v), alt: landed ? 0 : height, landed, frame: { kind: landed ? 'body' : 'orbit', body: s.body } }, need: needs(fuel, Math.min(kg, have), seconds) };
}

const cannot = (s: PlanState, wings: Wings | null): string | null => (wings === null ? 'It has no wings.' : s.landed ? 'It stands on the ground.' : null);

/** Down the glide path until the strip is right ahead. Whether the craft can go on from there is looked at then. */
export const final: LegModel = {
  kind: 'final',
  applies: (s, caps) => cannot(s, caps.air),
  predict: (s, leg) => {
    const d = told(leg);
    const own = overGround(d.way.turns, s);
    const { left } = lieOn(d.way, own, strips(d.way, s.tick));
    const gate = (0.95 * GATE) / Math.tan(d.way.glide);
    return expected(s, d, Math.max(0, left - gate) / d.air.approach, gate, 0.95 * GATE, d.air.approach, false);
  },
  fly: (leg) => {
    const pilot = new Approach(told(leg));
    return { step: (view, out) => pilot.step(view, out) };
  },
};
