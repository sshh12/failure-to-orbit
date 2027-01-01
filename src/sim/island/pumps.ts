/**
 * THE PUMPS OF AN ISLAND. They run between two crafts of one member, or through a line to a settlement's tank, and live in its
 * vessel (../vessel/pump.ts); here is when they are brought to the tick - at the head of every step, where a rails advance begins
 * and lands, before a member is parted - and who is told that one has ended. A replica runs them as its server does: it is sent
 * the start and the stop.
 */
import { dropPump, flowEnded, pump, startPump, stopPump } from '../vessel/pump';
import type { IslandInput } from './api';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { pushEvents } from './report';

export const NO_PUMP = 'No such pump';

export function settlePumps(island: IslandImpl, rec: Rec): void {
  const v = rec.vessel;
  if (v.flows.length === 0) return;
  pushEvents(island, pump(v, island.tick).map((e) => flowEnded(v, island.ut, e.flow, e.why, e.resource)));
}

export function settleAllPumps(island: IslandImpl): void {
  for (const rec of island.recs) settlePumps(island, rec);
  for (const s of island.shadows.values()) if (s.ok && s.tick === island.tick) pump(s.rec.vessel, island.tick);
}

/** `flow`: start, stop or forget a pump of `rec`. Whoever sent it has seen to it that they may. Null, or the sentence why not. */
export function pumpInput(island: IslandImpl, rec: Rec, input: Extract<IslandInput, { kind: 'flow' }>): string | null {
  const v = rec.vessel;
  settlePumps(island, rec);
  if ('stop' in input) {
    const flow = stopPump(v, input.stop, island.tick);
    if (flow === null) return NO_PUMP;
    pushEvents(island, [flowEnded(v, island.ut, flow, 'stopped', null)]);
    return null;
  }
  if ('drop' in input) {
    const dropped = dropPump(v, input.drop, island.tick);
    if (dropped === null) return NO_PUMP;
    if (dropped.ran) pushEvents(island, [flowEnded(v, island.ut, dropped.flow, 'parted', null)]);
    return null;
  }
  if (island.recs.some((r) => r.vessel.flows.some((f) => f.id === input.start.id))) return 'That pump runs already';
  const { resources } = island.deps.defs;
  const started = startPump(v, input.start, island.tick, (r) => resources[r]?.name ?? r);
  return typeof started === 'string' ? started : null;
}
