/**
 * WHAT THE UNIVERSE HOLDS, FOR ITS OPERATOR: made when `/ops` asks, and once more when the server lies down, so that the page of a
 * server that sleeps says it too.
 */
import type { KeepClass } from '@/core/contracts/things';
import { isClaimable, keepOfVessel } from '@/universe/keep';
import { padsOf } from '@/universe/pads';
import { TPS } from '@/universe/records';
import type { Universe } from '@/universe/universe';

export interface UniverseFigures {
  /** The rows of the directory, those that only say what became of a vessel among them. */
  rows: number;
  tombstones: number;
  objects: { cls: KeepClass; count: number; claimable: number }[];
  pads: { free: number; withdrawn: string[]; used: { pad: string; phase: string; holder: string | null; vessel: string | null; endsInS: number }[] };
  /** Launches that wait for a pad. `etaS`: as whoever waits was last told. */
  queue: { who: string; site: string; vehicle: string; position: number; etaS: number }[];
  /** Whoever is ahead of everybody's clock, and has to come home yet. */
  ahead: { clock: string; aheadS: number; vessels: number }[];
}

export function figuresOf(u: Universe): UniverseFigures {
  const objects = new Map<KeepClass, { cls: KeepClass; count: number; claimable: number }>();
  let tombstones = 0;
  for (const rec of u.vessels.values()) {
    if (rec.status === 'tombstone') {
      tombstones++;
      continue;
    }
    const { cls } = keepOfVessel(u, rec);
    const o = objects.get(cls) ?? { cls, count: 0, claimable: 0 };
    objects.set(cls, o);
    o.count++;
    if (isClaimable(u, rec)) o.claimable++;
  }
  const pads: UniverseFigures['pads'] = { free: 0, withdrawn: [], used: [] };
  for (const pad of padsOf(u).values()) {
    if (pad.withdrawn) pads.withdrawn.push(pad.key);
    const held = pad.timetable.intervals.filter((i) => i.phase !== 'done');
    if (held.length === 0 && !pad.withdrawn) pads.free++;
    for (const i of held) {
      const clock = u.clockOf(i.clockId);
      pads.used.push({ pad: pad.key, phase: i.phase, holder: i.principal ?? i.accountId, vessel: i.vesselId, endsInS: clock ? Math.round((i.toTick - u.tickOf(clock)) / TPS) : 0 });
    }
  }
  const live = u.liveTick();
  return {
    rows: u.vessels.size,
    tombstones,
    objects: [...objects.values()].sort((a, b) => b.count - a.count),
    pads,
    queue: u.queue.map((q) => ({ who: q.principal, site: q.request.site, vehicle: q.request.vehicleId, position: q.toldPosition, etaS: Math.max(0, Math.round((q.toldReadyUpMs - u.up) / 1000)) })),
    ahead: [...u.clocks.values()].filter((c) => c !== u.live && c.vessels.size > 0).map((c) => ({ clock: c.id, aheadS: Math.round((u.tickOf(c) - live) / TPS), vessels: c.vessels.size })),
  };
}
