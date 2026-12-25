import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, LegOutput, PartRef, PlanState } from '@/core/contracts/plan';
import { letGo } from '../state';

/** What a craft is to be made ready for what comes with. */
export interface Configuring {
  /** Lets go of this port of its own; null: of whichever joins it to `from`. */
  undock?: PartRef | null;
  from?: CraftId;
  /** How its switches are to stand, by their names in `PlanState.configuration`. */
  set?: Record<string, boolean>;
}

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
/** What one act takes, s. */
const TAKES = 1;

/** A leg may know only the craft it lets go of: a port without a name is whichever joins it to that one (`linkedPort` of ../flyer). */
const portOf = ({ undock, from }: Configuring): Act['arg'] => ({ kind: 'part', key: { craft: (undock?.craft as CraftId | undefined) ?? from ?? '', part: undock?.part ?? '' } });

function stepsOf(p: Configuring, s: PlanState): Step[] {
  const { dockedTo } = s;
  const steps: Step[] = p.undock === undefined ? [] : [{ act: { action: 'undock', arg: portOf(p) }, done: (now) => now.dockedTo !== dockedTo }];
  for (const [name, on] of Object.entries(p.set ?? {})) {
    const action = BUTTONS[name];
    if (action !== undefined) steps.push({ act: { action, arg: { kind: 'none' } }, done: (now) => now.configuration[name] === on });
  }
  return steps;
}

export const configure: LegModel = {
  kind: 'configure',
  applies: () => null,
  predict: (s, l) => {
    const p = l.params as Configuring;
    const { undock, set } = p;
    // (All of it happens where it is: the seconds count for the journey, not for the way it has come meanwhile.)
    const free = undock === undefined ? s : letGo(s);
    const after = { ...free, configuration: { ...free.configuration, ...set } };
    return { after, need: { dv: { mean: 0, sigma: 0 }, time: TAKES * stepsOf(p, s).length, ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    let steps: Step[] | null = null;
    let pressed: number | null = null;
    return {
      step: ({ tick, state: s }, out) => {
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        steps ??= stepsOf(l.params as Configuring, s);
        while (steps[0]?.done(s)) {
          steps.shift();
          pressed = null;
        }
        const next = steps[0];
        if (next === undefined) return 'done';
        if (pressed === null) {
          out.acts.push(next.act);
          pressed = tick;
        }
        return tick - pressed >= PATIENCE * TICKS_PER_SECOND ? 'done' : 'going';
      },
    };
  },
};
