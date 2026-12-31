/** What holds a load. That it holds one is a link of the vessel, and where the load goes with it is ../vessel/branch.ts; the module says that it is shut. */
import type { LatchModuleState } from '@/core/contracts/machines';
import { CONTROL_TICKS, nearestTick } from '../clock';
import { moveBranches } from '../vessel/branch';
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
  create: () => ({ type: 'latch', closed: false, held: [0, 0, 0, 0, 0, 0, 1] }),
  fields: () => [fast('closed', 'bool', SAVED), inner('held', 'f64', { length: 7, save: true })],
  fit(s, { part, mod, state }) {
    s.fitted.latch.push({ part, mod, state });
  },
  set: {
    // (The load broke off, or was let go of by the link alone.)
    settle(vessel) {
      vessel.parts.forEach((p, i) => {
        for (const m of p.modules) if (m.type === 'latch' && m.closed && !vessel.links.some((l) => l.join === 'latch' && l.a === i)) m.closed = false;
      });
    },
  },
};
