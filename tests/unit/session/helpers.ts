/**
 * Flights for the session suites: the scripted mission pilot on a session made by a given factory, on the
 * real tiles, with what the suites read of it (the comparison with the single-clock host, which is gone,
 * was made with these flights: what both hosts had is pinned in local.test.ts and mission.test.ts).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { createMissionPilot, runHeadless, type RunResult } from '@/pilot';
import { diagnosticsOf, type DebrisFate, type LocalUniverseSession } from '@/session';
import { createRealTerrain, loadLibrary } from './fixtures';

export type SessionFactory = (defs: DefLibrary, scenarioId: string, options: { terrain: TerrainProvider }) => LocalSession;

export interface Flown {
  sim: LocalSession;
  run: RunResult;
  hash: string;
  debris: readonly DebrisFate[];
  /** Called at every control tick of the flight, in order. */
  ticks: number;
}

const scratch = new DataView(new ArrayBuffer(8));
/** The float64 bit pattern of a number, 16 hex digits. */
export function bits(x: number): string {
  scratch.setFloat64(0, x);
  return scratch.getUint32(0).toString(16).padStart(8, '0') + scratch.getUint32(4).toString(16).padStart(8, '0');
}

/** Body, position, velocity, attitude and mass of a vessel as bit patterns. */
export const stateBits = (v: VesselSnapshot): string => [v.bodyId, v.r.x, v.r.y, v.r.z, v.v.x, v.v.y, v.v.z, v.q.x, v.q.y, v.q.z, v.q.w, v.mass].map((x) => (typeof x === 'number' ? bits(x) : x)).join(' ');

export const activeOf = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id === s.activeVesselId)!;

/**
 * What is NOT consistent between the directory, its host and the session, as sentences (empty = consistent):
 * every row has one holder and a status that goes with it, the passive count and index, every clock lists
 * what is on it, every island record has its island with the same members, every vessel the directory holds
 * is held by value in a far set, the pilot sits where the clock says, and the live clock reads the session's
 * tick. (The structural invariants of the universe's fuzzer, tests/universe/fuzz.test.ts, over a host of real
 * islands.)
 */
export function inconsistencies(s: LocalUniverseSession): string[] {
  const u = s.directory;
  const host = s.universeHost;
  const out: string[] = [];
  let passive = 0;
  for (const [id, rec] of u.vessels) {
    if (rec.id !== id) out.push(`row ${id} carries the id ${rec.id}`);
    if (!u.issuedIds.has(id)) out.push(`${id} lives without having been issued`);
    if (rec.status === 'tombstone') continue;
    if (rec.status === 'passive') passive++;
    if (rec.islandId !== null) {
      const island = u.islands.get(rec.islandId);
      if (!island || !island.vessels.has(id)) out.push(`${id} names the holder ${rec.islandId}, which does not hold it`);
      if (rec.status !== 'attended' && rec.status !== 'unattended') out.push(`${id} is ${rec.status} and held by an island`);
      if (island && rec.clockId !== island.clockId) out.push(`${id} is on clock ${rec.clockId} in an island of ${island.clockId}`);
      if (!host.islands.get(rec.islandId)?.island.member(id)) out.push(`${id} is the island ${rec.islandId}'s in the directory, and the island does not hold the vessel`);
    } else {
      if (rec.status === 'attended' || rec.status === 'unattended') out.push(`${id} is ${rec.status} and held by nobody`);
      // The directory's own: by value in a far set, or (an admitted copy of an island of its clock) the vessel itself in that island.
      if (!host.farObject(id) && !host.islandOfMember(id)) out.push(`${id} (${rec.status}) is the directory's and the host holds no vessel for it`);
    }
    if (rec.status === 'passive') {
      const indexed = (u.shells.get(rec.bodyId)?.has(id) ?? false) || u.wanderers.has(id) || u.resting.has(id);
      if (!indexed) out.push(`passive ${id} is in neither index of its body`);
      if (rec.clockId !== null && !u.fateWatch.get(rec.clockId)?.has(id)) out.push(`passive ${id} names the clock ${rec.clockId} that does not watch it`);
    } else {
      const clock = rec.clockId ? u.clocks.get(rec.clockId) : null;
      if (!clock || !clock.vessels.has(id)) out.push(`${id} (${rec.status}) is on no clock that lists it`);
    }
    if (rec.reservation && !u.islands.has(rec.reservation.islandId)) out.push(`${id} is reserved by ${rec.reservation.islandId}, which is gone`);
    if (rec.headTick > s.tick) out.push(`the head of ${id} (${rec.headTick}) is past the clock (${s.tick})`);
  }
  if (passive !== u.passiveCount) out.push(`the passive count is ${u.passiveCount}, there are ${passive} passive rows`);
  for (const island of u.islands.values()) {
    if (!u.clocks.has(island.clockId)) out.push(`island ${island.id} is on clock ${island.clockId}, which is gone`);
    for (const id of island.vessels) if (u.vessels.get(id)?.islandId !== island.id) out.push(`island ${island.id} lists ${id}, which it does not hold`);
    const hosted = host.islands.get(island.id);
    if (!hosted) {
      out.push(`island ${island.id} of the directory has no island at the host`);
      continue;
    }
    if (hosted.island.bodyId !== island.bodyId) out.push(`island ${island.id} is about ${hosted.island.bodyId}, its record says ${island.bodyId}`);
    if (hosted.island.tick < island.tick) out.push(`island ${island.id} stands at ${hosted.island.tick}, its record at ${island.tick}`);
    for (const m of hosted.island.members) if (!island.vessels.has(m.vessel.id) && !island.copies.has(m.vessel.id)) out.push(`island ${island.id} holds ${m.vessel.id}, which its record does not list`);
  }
  for (const id of host.islands.keys()) if (!u.islands.has(id)) out.push(`the host has an island ${id} the directory does not know`);
  for (const o of s.far.objects) if (!o.removed && !u.vessels.has(o.vessel.id)) out.push(`the far set holds ${o.vessel.id}, which has no row`);
  for (const clock of u.clocks.values()) {
    for (const m of clock.members.values()) if (u.pilots.get(m.accountId)?.clockId !== clock.id) out.push(`${m.accountId} is a member of ${clock.id} and sits elsewhere`);
  }
  for (const p of u.pilots.values()) {
    if (p.clockId !== null && !u.clocks.get(p.clockId)?.members.has(p.accountId)) out.push(`${p.accountId} sits on ${p.clockId}, which does not list it`);
    if (p.vesselId !== null && !u.vessel(p.vesselId)) out.push(`${p.accountId} sits in ${p.vesselId}, which is gone`);
  }
  if (u.liveTick() !== s.tick) out.push(`the live clock reads ${u.liveTick()}, the session ${s.tick}`);
  return out;
}

/** Fly `scenarioId` with the mission pilot until `untilMilestone` is on record (or the pilot is done). */
export async function flyOn(make: SessionFactory, scenarioId: string, untilMilestone: string | null, onTick?: (s: SimSnapshot, controlTick: number) => void): Promise<Flown> {
  const defs = await loadLibrary();
  const terrain = await createRealTerrain(defs);
  const sim = make(defs, scenarioId, { terrain });
  const pilot = createMissionPilot(defs, sim.scenario, {});
  let ticks = 0;
  const run = await runHeadless(sim, pilot, {
    maxSimTime: 14 * 86400,
    onTick: (s) => onTick?.(s, ticks++),
    ...(untilMilestone !== null ? { until: (s: SimSnapshot) => s.milestones.some((m) => m.id === untilMilestone) } : {}),
  });
  return { sim, run, hash: sim.stateHash(), debris: diagnosticsOf(sim).debrisLog(), ticks };
}
