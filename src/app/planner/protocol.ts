/** What the page and the planner's worker say to each other, and the memory in which the worker reads what it asked for. */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { Capabilities, Goal, PlanAnswer, PlanState } from '@/core/contracts/plan';
import type { WorldQuestion } from '@/plan/world';

/** What a plan reads of the definitions. Shapes and looks are most of a part, and no plan asks for them. */
export type PlannerDefs = Pick<DefLibrary, 'bodies' | 'rootBodyId' | 'vehicles' | 'resources'> & { parts: Record<string, Omit<PartDef, 'form' | 'look' | 'collision'>> };
export interface PlanAsk {
  state: PlanState;
  caps: Capabilities;
  goal: Goal;
  now: number;
  liveTick: number;
}
export type ToPlanner = { t: 'defs'; defs: PlannerDefs; told: SharedArrayBuffer } | { t: 'ask'; ask: PlanAsk };
export type FromPlanner = { t: 'ready' } | { t: 'question'; question: WorldQuestion } | { t: 'answer'; answer: PlanAnswer } | { t: 'broke'; error: string };

/** The memory: how many answers there have been, how long the last one is (`UNTOLD`: there is none), and from `TEXT` on its words. */
export const COUNT = 0;
export const LENGTH = 1;
export const UNTOLD = -1;
export const TEXT = 8;
/** (The ground of a few hundred places takes 100 kB.) */
export const MEMORY = 1 << 20;
