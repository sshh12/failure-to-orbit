/** What holds a load. That it holds one is a link of the vessel, and where the load goes with it is ../vessel/branch.ts; the module says that it is shut. */
import type { LatchModuleState } from '@/core/contracts/machines';
import { CONTROL_TICKS, nearestTick } from '../clock';
import { moveBranches, settleLatches } from '../vessel/branch';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { fast, inner, type KindOf, SAVED } from './kind';

export interface LatchRef {
  readonly part: number;
  readonly mod: number;
  readonly state: LatchModuleState;
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    latch: LatchRef;
  }
}

/** In a vessel's step, once a control tick: what its latches hold goes where they go. */
export function carryLoads(v: Vessel, ut: number): void {
  const tick = nearestTick(ut);
  if (tick % CONTROL_TICKS === 0) moveBranches(v, structureOf(v), tick);
}

export const latch: KindOf<'latch'> = {
  type: 'latch',
  create: () => ({ type: 'latch', closed: false, load: null, held: [0, 0, 0, 0, 0, 0, 1] }),
  fields: () => [fast('closed', 'bool', SAVED), inner('load', 'text', { none: true, save: true }), inner('held', 'f64', { length: 7, save: true })],
  fit(s, { part, mod, state }) {
    s.fitted.latch.push({ part, mod, state });
  },
  set: {
    settle: settleLatches,
  },
};
