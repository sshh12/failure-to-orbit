/**
 * THE REPORT UNDER WAY: what the island says of an advance (`AdvanceReport`), and the operations it records.
 */
import type { SimEvent } from '@/core/contracts/sim';
import type { StructuralRecord } from '../vessel/types';
import type { AdvanceReport, AppliedOp } from './api';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { checksumOfVessel, opFromRecord } from './ops';
import { following } from './twins';

export function emptyReport(): AdvanceReport {
  return { events: [], ops: [], commands: [], departures: [], arrivals: [], replan: [], incompleteTerrain: false, held: false, frameChange: null };
}

/** Fold the report of an input that was applied at once into the report of the advance it happened in. */
export function mergeReports(into: AdvanceReport, from: AdvanceReport): void {
  for (const e of from.events) into.events.push(e);
  for (const o of from.ops) into.ops.push(o);
  for (const c of from.commands) into.commands.push(c);
  for (const d of from.departures) into.departures.push(d);
  for (const a of from.arrivals) into.arrivals.push(a);
  for (const id of from.replan) into.replan.push(id);
  if (from.frameChange) into.frameChange = from.frameChange;
  if (from.strikes) (into.strikes ??= []).push(...from.strikes);
  if (from.broken) (into.broken ??= []).push(...from.broken);
  if (from.deeds) (into.deeds ??= []).push(...from.deeds);
  if (from.orders) (into.orders ??= []).push(...from.orders);
  if (from.atHome) (into.atHome ??= []).push(...from.atHome);
  if (from.merged) for (const m of from.merged) (into.merged ??= []).push(m);
}

export function begin(island: IslandImpl): AdvanceReport {
  island.report = island.carried;
  island.carried = emptyReport();
  return island.report;
}

export function end(island: IslandImpl): AdvanceReport {
  const r = island.report;
  island.report = emptyReport();
  return r;
}

/** The structural changes of a member's step as operations: each by the id the vessel had before it, stamped with the tick the step ends at. */
export function reportRecords(island: IslandImpl, rec: Rec, records: readonly StructuralRecord[]): void {
  const follow = following(island);
  for (const r of records) {
    const applied: AppliedOp = { tick: island.tick + 1, vesselId: r.vesselId, body: opFromRecord(r, rec.slot), checksum: rec.vessel.destroyed || rec.vessel.parts.length === 0 ? null : checksumOfVessel(rec.vessel) };
    pushOp(island, applied);
    if (follow) {
      island.opSource.set(applied, rec);
      if (r.op === 'destroy') island.opBorn.set(applied, r.newVesselIds);
    }
  }
}

/** An operation this island executed goes into the report under way; one it made itself (not a reported one it applied) is remembered while its stamp is the latest. */
export function pushOp(island: IslandImpl, op: AppliedOp): void {
  island.report.ops.push(op);
  if (island.applyingReported) return;
  if (island.own.length > 0 && island.own[0]!.tick !== op.tick) island.own.length = 0;
  island.own.push(op);
}

export function pushEvents(island: IslandImpl, events: readonly SimEvent[]): void {
  for (const e of events) island.report.events.push(e);
}
