/**
 * A HOST KILLED AT EVERY POINT BETWEEN TWO BATCHES OF A WRECK, ITS DIRECTORY LIVING (review 4 of contact-docking, N2; the
 * lead's law of 2026-12-15: A RESTORED ISLAND FLIES TO THE DIRECTORY'S TICK BEFORE IT REPORTS, AND THE DIRECTORY NEVER HEARS
 * FROM IT A HEAD OLDER THAN THE ONE IT HOLDS - `UniverseHost.flyTo`, switch `hostGone.flyTo`).
 *
 * THE SHAPE (15.4, a worker isolate dying): the host dies with what it wrote since the last batch in none (`hostGone`, rule 4:
 * withdrawn) while the directory keeps what it took from that host's reports - births, welds, ends, heads: THE DIRECTORY A
 * BATCH AHEAD OF THE STORE - and another host takes the islands from the store (`restoreIslands`). Review 4 made it by hand
 * (its probe q-host, KILL=1 without the flush) and the server's builder 20 named the product's road to it (the islands in a
 * worker, `ISLAND_WORKERS=1`; tests/unit/server/killAnyBatch.test.ts holds the one-isolate shape, where the directory dies
 * with its host). Before the law the restored island reported from the batch: the directory followed it back and it flew
 * the lost interval again AND REPORTED IT AGAIN - on f82c6ce7 the reviewer's flights threw "head of X would decrease (U1)"
 * and births were refused ("issued before to a vessel that is gone"); the first wrong row is traced in the hand-off, F25.
 *
 * THE WRECK: review 4's q-host scene - craft of one vehicle (the stack, four stages fired) crashed about one point beside
 * Ann's capsule, by value through a SHARED host (the product's: the canonical cut, the work bound), the island's vessel
 * budget 12, passes of ONE TICK of up-time (every point at which a host can be found dead is a pass boundary). A reference
 * flight finds THE BATCHES OF THE WRECK - consecutive batches of the store between which the island bore pieces AND welded
 * them (the identity scheme's counts in flight) - and the host is killed, in a flight of its own, AT EVERY TICK BETWEEN THEM,
 * without a flush; the flight goes on three seconds. READ AT EACH: nothing thrown, no birth refused, at the end every row that
 * names an island of the host a member of it and every member its row (F24's end-of-flight check), `idGuard` 0 - and that the
 * directory's record never went back (the restored island said where it stands at the tick its dead host last reported).
 * Over a mirror too (every word of the host a message; the server's worker shape).
 */
import { describe, expect } from 'vitest';
import { Prng } from '@/core/math/hash';
import type { AdvanceReport } from '@/sim/island';
import { wreckRules } from '../unit/docking/wreckScenes';
import { TPS } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import type { PortKind } from './portRig';

/** The reviewer's q-host: its seed, craft and budget (a flight that threw on f82c6ce7: the hand-off, F25). */
const SEED = Number(process.env.KILL_SEED ?? 63352);
const CRAFT = 6;
const BUDGET = 12;
/** Ticks flown before the window is looked for, at most; and after each kill. */
const FLIGHT_TICKS = 12 * TPS;
const AFTER_TICKS = 3 * TPS;

interface Flown {
  thrown: string | null;
  /** Births the directory refused, in words (`log` 'born'), and counted by the host. */
  refused: string[];
  /** What did not hold at the end (rows and members). */
  odds: string[];
  idGuard: number;
  /** After each pass: the store's batches, and the island's births and welds in it. */
  ticks: { batches: number; born: number; welds: number }[];
  /** The directory's record of the island went back at the restore (ticks), and rows rolled back / entered again. */
  back: number;
  rolledBack: number;
}

/** The flight; `killAt`: after the pass of that index the host dies (no flush), its islands go to another, the flight goes on. */
async function flight(kind: PortKind, killAt: number | null): Promise<Flown> {
  const rng = new Prng(SEED);
  const rg: HostRig = await hostRig(wreckRules({}, { islandVesselBudget: BUDGET }), { recordOps: true, padDuties: false, shared: true, port: kind });
  rg.ship('ann-cap', 'ann', { x: 0, y: 0, z: 150 });
  for (let k = 0; k < CRAFT; k++) {
    const dir = { x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5 };
    const l = Math.hypot(dir.x, dir.y, dir.z) || 1;
    const d = 25 + 35 * rng.next();
    const v = 15 + 105 * rng.next();
    rg.ship(`f${String.fromCharCode(97 + k)}`, null, { x: (dir.x / l) * d, y: (dir.y / l) * d, z: (dir.z / l) * d }, { x: (-dir.x / l) * v, y: (-dir.y / l) * v, z: (-dir.z / l) * v }, FERRY);
  }
  const out: Flown = { thrown: null, refused: [], odds: [], idGuard: 0, ticks: [], back: 0, rolledBack: 0 };
  let born = 0;
  let welds = 0;
  const tap = {
    advanced: (_islandId: string, report: AdvanceReport) => {
      born += report.arrivals.length;
      welds += (report.merged ?? []).length;
    },
  };
  rg.host.taps.push(tap as never);
  rg.seat('ann', 'ann-cap');
  const base = rg.time.upMs();
  const end = killAt === null ? FLIGHT_TICKS : killAt + 1 + AFTER_TICKS;
  try {
    for (let k = 0; k < end; k++) {
      rg.time.advance(base + ((k + 1) * 1000) / TPS + 0.001 - rg.time.upMs());
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      out.ticks.push({ batches: rg.storage.batches.length, born, welds });
      if (k === killAt) {
        // THE HOST DIES WITH WHAT IT WROTE SINCE THE LAST BATCH; THE DIRECTORY LIVES, A BATCH AHEAD OF THE STORE.
        const records = new Map([...rg.u.islands.values()].map((i) => [i.id, i.tick] as const));
        const { held } = rg.hostDies();
        rg.hostGone();
        await rg.restoreIslands(held);
        rg.host.taps.push(tap as never);
        rg.host.settle();
        for (const [id, tick] of records) {
          const now = rg.u.islands.get(id);
          if (now) out.back = Math.max(out.back, tick - now.tick);
        }
      }
    }
  } catch (e) {
    out.thrown = (e as Error).message.slice(0, 300);
  }
  for (const e of rg.seen) {
    if (e.kind === 'log' && e.what === 'born') out.refused.push(e.detail.slice(0, 240));
    if (e.kind === 'removed' && e.reason === 'rolledBack') out.rolledBack++;
  }
  if (out.thrown === null) {
    for (const [islandId, h] of rg.host.islands) {
      out.idGuard += h.island.idGuard;
      for (const m of h.island.members) {
        const row = rg.u.vessels.get(m.vessel.id);
        if (rg.u.islands.get(islandId)?.copies.has(m.vessel.id) && row && row.status !== 'tombstone') continue;
        if (!row || row.islandId !== islandId) out.odds.push(`member "${m.vessel.id}" of ${islandId}: its row ${row ? `says island ${row.islandId} (${row.status})` : 'is none'}`);
      }
    }
    for (const [id, row] of rg.u.vessels) {
      if (row.islandId === null || !rg.host.islands.has(row.islandId) || rg.host.islands.get(row.islandId)!.island.member(id)) continue;
      out.odds.push(`the row "${id}" (${row.status}) says island ${row.islandId}: no such member`);
    }
  }
  rg.host.dispose();
  return out;
}

/** The ticks (pass indices) between the two batches of the reference flight's wreck: the first window between consecutive batches in which pieces were born and welded. */
function window(ref: Flown): { from: number; to: number; born: number; welds: number } {
  const t = ref.ticks;
  for (let k = 1; k < t.length; k++) {
    if (t[k]!.batches === t[k - 1]!.batches) continue;
    // A batch was written in pass k: the window runs to the next pass that writes one.
    let j = k + 1;
    while (j < t.length && t[j]!.batches === t[k]!.batches) j++;
    if (j >= t.length) break;
    const born = t[j]!.born - t[k]!.born;
    const welds = t[j]!.welds - t[k]!.welds;
    if (born > 0 && welds > 0) return { from: k, to: j, born, welds };
  }
  throw new Error('no window between two batches with births and welds in the reference flight');
}

for (const kind of ['direct', 'mirror'] as const) {
  describe(`a host killed at every point between two batches of a wreck, its directory living (review 4's N2; the host ${kind === 'direct' ? "in the directory's isolate" : 'over a mirror'})`, () => {
    rule('hostGone.flyTo', `review 4's q-host wreck (seed ${SEED}, ${CRAFT} craft, budget ${BUDGET}) on a shared host, passes of a tick: killed without a flush AT EVERY TICK BETWEEN TWO BATCHES in which the island bore pieces and welded them - at each, nothing thrown, no birth refused, the directory's record never back, and at the end every row naming an island its member and every member its row`, async () => {
      const ref = await flight(kind, null);
      expect(ref.thrown, 'the reference flight').toBeNull();
      const w = window(ref);
      const lines: string[] = [];
      const bad: string[] = [];
      for (let k = w.from; k < w.to; k++) {
        const f = await flight(kind, k);
        lines.push(`kill after pass ${k}: ${f.thrown ? `THREW ${f.thrown}` : 'no throw'}, ${f.refused.length} births refused, ${f.odds.length} rows at odds, back ${f.back} ticks, ${f.rolledBack} rolled back, idGuard ${f.idGuard}`);
        if (f.thrown !== null || f.refused.length > 0 || f.odds.length > 0 || f.back > 0 || f.idGuard > 0) bad.push(`after pass ${k}: ${f.thrown ?? ''} ${f.refused[0] ?? ''} ${f.odds[0] ?? ''} back ${f.back}`);
      }
      console.info(`kill-between (${kind}), the window passes ${w.from} to ${w.to - 1} (${w.born} born, ${w.welds} welded between the two batches):\n  ${lines.join('\n  ')}`);
      expect(w.to - w.from, 'kills in the window').toBeGreaterThanOrEqual(4);
      expect(bad, bad.join('\n')).toEqual([]);
    }, 900_000);
  });
}
