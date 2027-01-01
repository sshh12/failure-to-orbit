/**
 * WHICH LEG IS RIGHT FROM HERE. A ladder is a list read from the goal backwards: the first rung whose case it is answers, with a leg, with
 * 'done', or with why it cannot be. It is asked again from the state each leg is expected to end in, so a plan from the pad and one from
 * half way come from the same lines. A rung looks at the state and never at what was planned before.
 */
import type { Capabilities, FlightPlan, Goal, Leg, PlanState, PlanWorld, Primitive } from '@/core/contracts/plan';

/** A leg as a ladder asks for it: what it costs is worked out by its model, how likely it is by the planner. */
export type LegDraft = Omit<Leg, 'need' | 'odds'> & {
  /** The place that must be free while it is flown. */
  book?: Pick<FlightPlan['books'][number], 'place' | 'span'>;
  /** A whole sentence for the player who starts it. */
  warn?: string;
};

export type GoalOf<K extends Goal['kind']> = Extract<Goal, { kind: K }>;

/** Why not, in one sentence; what is missing, all of it; what could be done instead. */
export interface No {
  no: string;
  missing?: string[];
  instead?: Goal;
}

/** `began`: the tick the plan is made at. Null: not this rung's case, ask the next. */
export type Rung<G extends Goal = Goal> = (s: PlanState, caps: Capabilities, w: PlanWorld, goal: G, began: number) => LegDraft | No | 'done' | null;
export type Ladder<G extends Goal = Goal> = readonly Rung<G>[];

/** Asks each rung in turn. A ladder without an answer has no way from this state. */
export function climb<G extends Goal>(ladder: Ladder<G>, ...[s, caps, w, goal, began]: Parameters<Rung<G>>): LegDraft | No | 'done' {
  for (const rung of ladder) {
    const answer = rung(s, caps, w, goal, began);
    if (answer !== null) return answer;
  }
  return { no: 'I find no way from here.' };
}

/** A ladder nobody has built: every goal it would lead to is refused in these words. */
export const notBuilt = (what: string): Ladder => [() => ({ no: `The autopilot cannot ${what} yet.` })];

/** What a leg of each kind is by its nature, unless its ladder says otherwise. */
const PRIMITIVE: Readonly<Record<string, Primitive>> = {
  'wait-for': 'configure',
  configure: 'configure',
  ascend: 'powered',
  coast: 'coast',
  burn: 'powered',
  'close-in': 'path',
  'clear-off': 'path',
  'approach-axis': 'path',
  dock: 'contact',
  brake: 'powered',
  touchdown: 'contact',
  entry: 'path',
  chutes: 'contact',
  takeoff: 'contact',
  catapult: 'contact',
  cruise: 'path',
  final: 'path',
  touch: 'contact',
  drive: 'path',
  park: 'contact',
  'cast-off': 'contact',
  steam: 'path',
  berth: 'contact',
  unload: 'contact',
  'lift-load': 'contact',
  'set-down': 'contact',
  pump: 'configure',
  home: 'configure',
};

/** A leg with what is not said left free. `now` and `next`: how the step card names it while it flies and before. */
export function leg(kind: string, now: string, next: string, more: Partial<LegDraft> & Pick<LegDraft, 'entry' | 'exit'>): LegDraft {
  return {
    kind,
    needs: [],
    at: null,
    primitive: PRIMITIVE[kind] ?? 'configure',
    params: {},
    guards: [],
    abort: null,
    clock: { warp: false, until: null },
    say: { now, next },
    ...more,
  };
}
