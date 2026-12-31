import type { CraftId, SettlementId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, LegOutput, PartRef, PlanState, PlanView } from '@/core/contracts/plan';
import { letGo } from '../state';

/** What a craft is to be made ready for what comes with. */
export interface Configuring {
  /** Lets go of this port of its own; null: of whichever joins it, or the load in its latch, to `from`. */
  undock?: PartRef | null;
  from?: CraftId;
  /** How its switches are to stand, by their names in `PlanState.configuration`. */
  set?: Record<string, boolean>;
  /** The stage under it goes, with what is left in its tanks. */
  stage?: true;
  /** All that is behind its shield goes, in so many stages: pressed until the shield is bare. */
  bare?: number;
  /** Told to the books of a place in orbit: this craft is what the slot waits for. */
  fill?: { settlement: SettlementId; slot: string; craft: CraftId };
}

/** Of the state such a craft is expected to end in: whether the books have it shows in them alone. */
export const FILLED = 'filled';
/** Likewise: the port that was named is free then, which the craft as others see it now does not show. */
export const UNDOCKED = 'undocked';

type Act = LegOutput['acts'][number];
interface Step {
  act: Act;
  /** Told by the craft as it is then: nothing here counts seconds or presses. */
  done(s: PlanState): boolean;
}

/** The button that turns a switch over. */
const BUTTONS: Readonly<Record<string, string>> = { legs: 'gear', rcs: 'rcs' };
/** What shows no answer after this long, s, will show none: the plan is made again from what is there. */
const PATIENCE = 5;
/** The books answer sooner than this, s, or are asked again. */
const ANSWER = 60;
/** What one act takes, s. */
const TAKES = 1;
/** Between two presses that bare a shield, s: what one lets go of is out of the way of the next. */
const APART = 1;
/** A stage has gone when so much of the mass has. */
const LIGHTER = 0.999;

/** A leg may know only the craft it lets go of: a port without a name is whichever joins it to that one (`linkedPort` of ../flyer). */
const portOf = ({ undock, from }: Configuring): Act['arg'] => ({ kind: 'part', key: { craft: (undock?.craft as CraftId | undefined) ?? from ?? '', part: undock?.part ?? '' } });

function stepsOf(p: Configuring, s: PlanState): Step[] {
  const from = p.from ?? s.dockedTo;
  const holds = (x: PlanState): boolean => from !== null && (x.dockedTo === from || x.loads.includes(from));
  const steps: Step[] = p.undock === undefined ? [] : [{ act: { action: 'undock', arg: portOf(p) }, done: (now) => !holds(now) && (holds(s) || now.kg < LIGHTER * s.kg) }];
  if (p.stage) steps.push({ act: { action: 'stage', arg: { kind: 'none' } }, done: (now) => now.kg < LIGHTER * s.kg });
  for (const [name, on] of Object.entries(p.set ?? {})) {
    const action = BUTTONS[name];
    if (action !== undefined) steps.push({ act: { action, arg: { kind: 'none' } }, done: (now) => now.configuration[name] === on });
  }
  return steps;
}

function withoutStage(s: PlanState): PlanState {
  const [first, ...stages] = s.stages;
  // (The last one may be an engine that stays aboard: nothing goes with it.)
  return first === undefined || (stages.length === 0 && !(first.dry > 0)) ? s : { ...s, kg: s.kg - first.left - first.dry, stages };
}

/** Presses the stage key until the shield is bare, but never on to a canopy. */
class Baring {
  /** The stage it pressed for last, and when. */
  private stage = -Infinity;
  private tick = -Infinity;
  private begun: number | null = null;

  step({ tick, caps, value }: PlanView, out: LegOutput): 'going' | 'done' {
    if (caps.space?.glide) return 'done';
    this.begun ??= tick;
    const stage = value('stage');
    const canopies = stage >= (caps.space?.chutes?.opens[0]?.stage ?? Infinity);
    if (!canopies && stage > this.stage && !(value('lock') > 0) && tick - this.tick >= APART * TICKS_PER_SECOND) {
      out.acts.push({ action: 'stage', arg: { kind: 'none' } });
      [this.stage, this.tick] = [stage, tick];
    }
    return tick - Math.max(this.tick, this.begun) >= PATIENCE * TICKS_PER_SECOND ? 'done' : 'going';
  }
}

export const configure: LegModel = {
  kind: 'configure',
  applies: () => null,
  predict: (s, l) => {
    const p = l.params as Configuring;
    const { undock, set, fill, bare = 0 } = p;
    // (All of it happens where it is: the seconds count for the journey, not for the way it has come meanwhile.)
    let free = p.stage ? withoutStage(s) : undock === undefined ? s : letGo(s, p.from);
    for (let i = 0; i < bare; i++) free = withoutStage(free);
    const after = { ...free, configuration: { ...free.configuration, ...set, ...(fill && { [FILLED]: true }), ...(undock && { [UNDOCKED]: true }) } };
    return { after, need: { dv: { mean: 0, sigma: 0 }, time: TAKES * (stepsOf(p, s).length + bare + (fill ? 1 : 0)), ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    const { fill, bare } = l.params as Configuring;
    const baring = bare === undefined ? null : new Baring();
    let asked: number | null = null;
    let steps: Step[] | null = null;
    let pressed: number | null = null;
    return {
      step: (view, out) => {
        const { tick, state: s } = view;
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        if (baring !== null) return baring.step(view, out);
        steps ??= stepsOf(l.params as Configuring, s);
        while (steps[0]?.done(s)) {
          steps.shift();
          pressed = null;
        }
        const next = steps[0];
        if (next === undefined && fill && asked === null) {
          out.ask = { settlement: fill.settlement, op: { op: 'fill', slot: fill.slot, craft: fill.craft } };
          asked = tick;
        }
        if (next === undefined) return asked !== null && tick - asked < ANSWER * TICKS_PER_SECOND ? 'going' : 'done';
        if (pressed === null) {
          out.acts.push(next.act);
          pressed = tick;
        }
        return tick - pressed >= PATIENCE * TICKS_PER_SECOND ? 'done' : 'going';
      },
    };
  },
};
