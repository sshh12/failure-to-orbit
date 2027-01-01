/**
 * THE PUMPS OF A VESSEL AS THEY MOVE ITS MASS. What runs between its crafts is brought to a tick at once (../assembly/flow.ts); the
 * vessel is then heavier at one end and lighter at the other, about the same centre of mass, with the momentum it had.
 */
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { endFlow, type FlowAsk, type FlowEnd, flowEnds, routeFlows, settleFlows, startFlow } from '../assembly/flow';
import type { ReachInput } from '../assembly/types';
import type { Flow } from '@/core/contracts/assembly';
import type { SimEvent } from '@/core/contracts/sim';
import type { ResourceId } from '@/core/contracts/defs';
import { applyTensor, computeMassProps } from './massProps';
import type { Vessel } from './types';

/** (No port of a vessel has a valve somebody could have shut.) */
export const pipesOf = (v: Vessel): ReachInput => ({ assemblies: [v], berths: [], shut: () => false });

/** What the pilots are told of a pump that has ended, or was stopped. */
export const flowEnded = (v: Vessel, ut: number, flow: Flow, why: FlowEnd['why'] | 'stopped', resource: ResourceId | null): SimEvent => ({ type: 'flowEnded', ut, vesselId: v.id, from: flow.from, to: flow.to, why, resource });

/** Bring the tanks to `tick`. To be called before anything burns, reads or parts what is pumped. Returns the pumps that have ended. */
export function pump(v: Vessel, tick: number): FlowEnd[] {
  const flows = v.flows;
  if (flows.length === 0) return [];
  // (A vessel that has come to a clock that is behind its last goes on from here.)
  for (const f of flows) f.settled = Math.min(f.settled, tick);
  const runs = flows.some((f) => f.settled < tick && f.rate > 0);
  if (!runs) return settleFlows(pipesOf(v), flows, tick);
  computeMassProps(v);
  const { com } = v.mp;
  const spin = applyTensor(v.mp.i, v.w);
  const r = v3.add(v.r, quat.rotate(v.q, com));
  const u = v3.add(v.v, quat.rotate(v.q, v3.cross(v.w, com)));
  const ends = settleFlows(pipesOf(v), flows, tick);
  if (ends.length > 0) ends.push(...routeFlows(pipesOf(v), flows));
  computeMassProps(v);
  if (v.hold === null) {
    v.w = applyTensor(v.mp.inv, spin);
    v.r = v3.sub(r, quat.rotate(v.q, v.mp.com));
    v.v = v3.sub(u, quat.rotate(v.q, v3.cross(v.w, v.mp.com)));
  }
  return ends;
}

/** The first tick at which one ends by itself; null = none does. */
export const pumpEnds = (v: Vessel): number | null => flowEnds(pipesOf(v), v.flows);

/** Start one at `tick`; a string is the sentence why not. */
export function startPump(v: Vessel, ask: FlowAsk, tick: number, name: (r: ResourceId) => string): Flow | string {
  pump(v, tick);
  return startFlow(pipesOf(v), v.flows, ask, tick, name);
}

/** Stop one at `tick`; null = it runs no more. */
export function stopPump(v: Vessel, id: number, tick: number): Flow | null {
  pump(v, tick);
  const flow = v.flows.find((f) => f.id === id && f.rate > 0);
  if (flow === undefined) return null;
  endFlow(v.flows, flow);
  routeFlows(pipesOf(v), v.flows);
  return flow;
}

/** The tank at the other end of its line is booked, or there is none any more: nothing is left of the pump. Null = there was none; else whether it still ran. */
export function dropPump(v: Vessel, id: number, tick: number): { flow: Flow; ran: boolean } | null {
  const ran = stopPump(v, id, tick) !== null;
  const at = v.flows.findIndex((f) => f.id === id);
  return at < 0 ? null : { flow: v.flows.splice(at, 1)[0]!, ran };
}
