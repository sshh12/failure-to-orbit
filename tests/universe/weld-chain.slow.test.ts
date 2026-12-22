/**
 * A CHAIN OF WELDS IN ONE REPORT (review 4 of contact-docking, finding N1; `UniverseHost.absorb`, `welded`; switch
 * `host.weldChain`). The island welds by its budget, and within ONE advance a piece may be born, take pieces and be welded
 * on itself: a piece that had a row, welded into such a piece, was handed to the directory with an `into` that never had a
 * row; the directory refused the weld (`lineage.weld`), the host said "not followed", and the row stood - unattended, saying
 * the vessel is in the island, no member there, for good. A CURE HOLDS (the reviewer's words, the lead's now): EVERY PIECE A
 * REPORT SAYS WAS WELDED ENDS AS A TOMBSTONE NAMING THE VESSEL THAT HOLDS ITS PARTS AT THE END OF THAT REPORT (the chain
 * followed through pieces that never had a row), or with no successor where that holder is gone in the same report; and at
 * the end of the flight every row that names an island is a member of it and every member has its row.
 *
 * THE FLIGHTS: the reviewer's probe `q-host` (out/scratch/contact-docking-review-4/q-host.test.ts), 6 craft of one vehicle
 * (the stack, four stages fired) crashed about one point beside Ann's capsule through a host, the island's vessel budget 12,
 * 30 s in passes of 100 ms; its seeds that left a row standing on 87f85248 (47514, 102947, 158380).
 */
import { describe, expect } from 'vitest';
import { Prng } from '@/core/math/hash';
import type { AdvanceReport } from '@/sim/island';
import { wreckRules } from '../unit/docking/wreckScenes';
import { FERRY, hostRig } from './hostRig';
import { rule } from './mutation';

interface Flown {
  /** Welds of a report whose `into` was itself welded on in that report (the chain), and what each welded piece's row ended as. */
  chains: string[];
  /** What did not hold. */
  faults: string[];
}

async function crash(seed: number, craft: number, budget: number): Promise<Flown> {
  const rng = new Prng(seed);
  const rg = await hostRig(wreckRules({}, { islandVesselBudget: budget }), { recordOps: true, padDuties: false, shared: false });
  rg.ship('ann-cap', 'ann', { x: 0, y: 0, z: 150 });
  for (let k = 0; k < craft; k++) {
    const dir = { x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5 };
    const l = Math.hypot(dir.x, dir.y, dir.z) || 1;
    const d = 25 + 35 * rng.next();
    const v = 15 + 105 * rng.next();
    rg.ship(`f${String.fromCharCode(97 + k)}`, null, { x: (dir.x / l) * d, y: (dir.y / l) * d, z: (dir.z / l) * d }, { x: (-dir.x / l) * v, y: (-dir.y / l) * v, z: (-dir.z / l) * v }, FERRY);
  }
  const out: Flown = { chains: [], faults: [] };
  // Every report's welds: the piece, where the report's own later welds put its parts at its end, and whether that holder is a member then.
  const ends: { islandId: string; vesselId: string; holder: string; member: boolean; chain: boolean }[] = [];
  rg.host.taps.push({
    advanced: (islandId: string, report: AdvanceReport) => {
      const merged = report.merged ?? [];
      if (merged.length === 0) return;
      const into = new Map(merged.map((w) => [w.vesselId, w.intoVesselId] as const));
      const island = rg.host.islands.get(islandId)?.island;
      for (const w of merged) {
        let holder = w.intoVesselId;
        for (let guard = 0; into.has(holder) && guard < merged.length; guard++) holder = into.get(holder)!;
        ends.push({ islandId, vesselId: w.vesselId, holder, member: !!island?.member(holder), chain: holder !== w.intoVesselId });
      }
    },
  } as never);
  rg.seat('ann', 'ann-cap');
  for (let k = 0; k < 300; k++) {
    rg.time.advance(100);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
  }
  // EVERY WELDED PIECE THAT HAD A ROW: a tombstone naming its holder at the end of its report (or none, the holder gone).
  for (const e of ends) {
    const row = rg.u.vessels.get(e.vesselId);
    if (!row) continue;
    const line = `"${e.vesselId}" welded into ${e.chain ? 'a chain ending in ' : ''}"${e.holder}"${e.member ? '' : ' (gone in that report)'}: its row ${row.status}, merged into ${row.mergedInto}`;
    if (e.chain) out.chains.push(line);
    if (row.status !== 'tombstone' || (e.member && row.mergedInto !== e.holder)) out.faults.push(line);
  }
  // AT THE END: every row that names an island of the host is its member, and every member has its row there.
  for (const [islandId, h] of rg.host.islands) {
    for (const m of h.island.members) {
      const row = rg.u.vessels.get(m.vessel.id);
      if (!row || row.islandId !== islandId) out.faults.push(`member "${m.vessel.id}" of ${islandId}: its row ${row ? `says ${row.islandId} (${row.status})` : 'is none'}`);
    }
  }
  for (const [id, row] of rg.u.vessels) {
    if (row.islandId === null || !rg.host.islands.has(row.islandId)) continue;
    if (!rg.host.islands.get(row.islandId)!.island.member(id)) out.faults.push(`the row "${id}" (${row.status}) says island ${row.islandId}: no such member`);
  }
  rg.host.dispose();
  return out;
}

describe('a chain of welds in one report (review 4 of contact-docking, finding N1)', () => {
  rule('host.weldChain', 'EVERY PIECE A REPORT WELDS ENDS AS A TOMBSTONE NAMING THE VESSEL THAT HOLDS ITS PARTS AT THE END OF THAT REPORT, THE CHAIN FOLLOWED THROUGH PIECES THAT NEVER HAD A ROW; AT THE END OF EACH FLIGHT EVERY ROW THAT NAMES AN ISLAND IS ITS MEMBER AND EVERY MEMBER HAS ITS ROW (the reviewer\'s q-host, 6 craft, a vessel budget of 12, its three seeds)', async () => {
    const faults: string[] = [];
    let chains = 0;
    for (const seed of [47514, 102947, 158380]) {
      const f = await crash(seed, 6, 12);
      chains += f.chains.length;
      for (const x of f.faults) faults.push(`seed ${seed}: ${x}`);
    }
    expect(faults, faults.join('\n')).toEqual([]);
    // (The chain was flown: welds into a piece the same report welded on.)
    expect(chains).toBeGreaterThan(0);
  }, 600_000);
});
