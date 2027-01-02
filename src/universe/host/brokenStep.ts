/**
 * A CRAFT WHOSE STEP COULD NOT BE FLOWN (`AdvanceReport.broken`): its island went over the step, and the operator is told. With nobody
 * aboard it is put to rest where it is, as after a forced rest (./forcedRest.ts), so that it is not flown into the same numbers for
 * ever; with somebody aboard, or on the deck of another, it flies on.
 */
import type { AdvanceReport } from '@/sim/island';
import { landed } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import type { HostedIsland } from './api';
import { onGround, restHere } from './forcedRest';

export interface BrokenFlight {
  vesselId: string;
  name: string;
  /** The tick of the step that was not taken. */
  tick: number;
  /** The numbers of the craft that were none, by their place in it; none of them: the step alone went wrong. */
  what: string[];
  now: 'held' | 'coasting' | 'waiting' | 'flown on';
}

/** A craft is told of once in this time, s. */
const TOLD_EVERY = 60;
/** News nobody takes is kept up to this many. */
const KEPT = 64;

export function tendBroken(host: HostImpl, h: HostedIsland, report: AdvanceReport): void {
  for (const { vesselId, tick, what } of report.broken ?? []) {
    const v = h.island.member(vesselId)?.vessel;
    if (v === undefined) continue;
    const alone = host.u.pilotsAboard(vesselId).length === 0 && h.island.ridesOn(vesselId) === null && !h.island.members.some((m) => h.island.ridesOn(m.vessel.id) === vesselId);
    const down = onGround(v);
    if (alone && down && !landed(v)) host.still(h, [vesselId]);
    const now = (alone && restHere(host, h, vesselId, down)) || 'flown on';
    if (tick - (host.brokenTold.get(vesselId) ?? -Infinity) < TOLD_EVERY * TPS) continue;
    host.brokenTold.set(vesselId, tick);
    host.brokenNews.push({ vesselId, name: v.name, tick, what: what.slice(0, 16), now });
    if (host.brokenNews.length > KEPT) host.brokenNews.shift();
  }
}
