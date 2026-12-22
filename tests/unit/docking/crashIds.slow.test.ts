/**
 * REVIEW 3's `p-ids3` AND `p-ids4` AS CASES OF THE PACKAGE (request contact-docking-14, the design's section 6): seeded crashes
 * of craft OF ONE VEHICLE (the same part names) about one point, the wreckage left to the island's own rules (the weld rules
 * under the stated vessel budget, the crash law) - nothing made by hand. On the code before the step the reviewer found a vessel
 * id naming a second craft in 1 of 30, 3 of 20 and 0 of 10 flights of ferries, 4 / 12 / 1 of the stack's, and THROUGH A HOST a
 * call of the executor THROWING ("was issued before") in 4 of 30, 7 of 20, 6 of 20, 8 of 10 and 1 of 20 flights.
 *  - AT THE BARE ISLAND (`p-ids3`), both craft (the ferry of tests/unit/docking/scenes.ts, the stack of the host rig with four
 *    stages fired), her three sets each, 40 s: NO VESSEL ID NAMES A SECOND CRAFT and NO CRAFT ID COMES BACK once its craft is
 *    gone or names another (the craft ids alive, tick by tick: her check by vessel id alone was blind to both coming back
 *    together); no guard; and in a tenth of the flights a replica stepped beside the server bears its ids at every control tick.
 *  - THROUGH A HOST (`p-ids4`), the crashes entered by value beside a pilot's capsule, the executor in passes of 100 ms, her
 *    seven sets: NO CALL OF THE EXECUTOR THROWS AND THE DIRECTORY REFUSES NO BIRTH (`UniverseHost.refusedBirths` 0).
 * Bounded: every flight a counted number of steps or passes; every loop over a list.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Prng } from '@/core/math/hash';
import { createIsland, decodeIsland, type AdvanceReport, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { FERRY as RIG_FERRY, hostRig } from '../../universe/hostRig';
import { loadLibrary, orbiter, setup, stepBoth, TICK0, type Setup } from '../sim-island/helpers';
import { craft, FERRY, lowOrbit } from './scenes';
import { EARTH_MU, LEO, wreckRules } from './wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** On a sphere of 25 to 60 m about the point, each coming at it at 15 to 120 m/s (the reviewer's). */
function approach(rng: Prng): { at: { x: number; y: number; z: number }; dv: { x: number; y: number; z: number } } {
  const dir = { x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5 };
  const l = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const d = 25 + 35 * rng.next();
  const v = 15 + 105 * rng.next();
  return { at: { x: (dir.x / l) * d, y: (dir.y / l) * d, z: (dir.z / l) * d }, dv: { x: (-dir.x / l) * v, y: (-dir.y / l) * v, z: (-dir.z / l) * v } };
}

/** A crash at the bare island: the findings (an id that names a second craft, a craft id that came back), the welds, the vessels born. */
function crash(seed: number, ferries: number, budget: number, stack: boolean, withReplica: boolean): { findings: string[]; welds: number; born: number } {
  const rng = new Prng(seed);
  const deps: IslandDeps = { ...s.deps, rules: wreckRules({}, { islandVesselBudget: budget }) };
  const island: Island = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  for (let k = 0; k < ferries; k++) {
    const { at, dv } = approach(rng);
    const id = `f${String.fromCharCode(97 + k)}`;
    island.add(stack ? orbiter(s.defs, id, 4, EARTH_MU, LEO, at, dv) : craft(s.defs, FERRY, id, orbit, at, dv));
  }
  island.recordOps = true;
  const replica = withReplica ? decodeIsland(deps, island.encode(), { mode: 'predict' }) : null;
  const pending: AppliedOp[] = [];
  /** A vessel id of one craft: the craft it names. A craft id: what it is (its parent and root) and whether it is alive now. */
  const vesselOf = new Map<string, string>();
  const craftOf = new Map<string, { what: string; alive: boolean }>();
  const findings: string[] = [];
  let welds = 0;
  let born = 0;
  const note = (k: number): void => {
    const alive = new Set<string>();
    for (const m of island.members) {
      const v = m.vessel;
      if (v.crafts.length === 1) {
        const had = vesselOf.get(v.id);
        if (had === undefined) vesselOf.set(v.id, v.crafts[0]!.craftId);
        else if (had !== v.crafts[0]!.craftId) findings.push(`+${k}: vessel id "${v.id}" named ${had}, now ${v.crafts[0]!.craftId}`);
      }
      for (const c of v.crafts) {
        alive.add(c.craftId);
        const what = `${c.parent} > ${c.root}`;
        const had = craftOf.get(c.craftId);
        if (had === undefined) craftOf.set(c.craftId, { what, alive: true });
        else if (had.what !== what || !had.alive) findings.push(`+${k}: craft id "${c.craftId}" (${had.what}, ${had.alive ? 'alive' : 'gone'}) again as ${what}`);
        else had.alive = true;
      }
    }
    for (const [id, c] of craftOf) if (!alive.has(id)) c.alive = false;
  };
  note(0);
  for (let k = 0; k < 40 * 120 && island.members.length > 0; k++) {
    let r: AdvanceReport;
    if (replica !== null) {
      r = stepBoth(island, replica, pending).server;
      if (island.tick % 4 === 0) {
        const a = island.members.map((m) => `${m.vessel.id}:${m.vessel.crafts.map((c) => c.craftId).join('+')}`).join(' ');
        const b = replica.members.map((m) => `${m.vessel.id}:${m.vessel.crafts.map((c) => c.craftId).join('+')}`).join(' ');
        if (a !== b && findings.length < 8) findings.push(`+${k}: the replica bears ${b} where the server bears ${a}`);
      }
    } else r = island.step();
    welds += (r.merged ?? []).length;
    born += r.arrivals.length;
    note(k + 1);
    if (findings.length >= 8) break;
  }
  if (island.idGuard !== 0) findings.push(`the guard named ${island.idGuard} vessel(s) anew`);
  return { findings, welds, born };
}

describe("p-ids3: seeded crashes of craft of one vehicle at the bare island - no vessel id and no craft id names two craft", () => {
  for (const stack of [false, true]) {
    for (const [ferries, budget, seeds] of [
      [6, 12, 30],
      [10, 24, 20],
      [16, 64, 10],
    ] as const) {
      it(`${ferries} ${stack ? "of the host rig's stacks (four stages fired)" : 'ferries'}, a vessel budget of ${budget}, ${seeds} seeds of 40 s (a replica beside the server in a tenth of them)`, () => {
        const bad: string[] = [];
        let welds = 0;
        let born = 0;
        for (let seed = 1; seed <= seeds; seed++) {
          const r = crash(seed * 7919, ferries, budget, stack, seed % 10 === 1);
          welds += r.welds;
          born += r.born;
          if (r.findings.length > 0) bad.push(`seed ${seed * 7919}: ${r.findings.slice(0, 3).join(' | ')}`);
        }
        console.log(`p-ids3 ${ferries} ${stack ? 'stacks' : 'ferries'}, budget ${budget}: ${seeds} flights, ${born} vessels born, ${welds} welds; flights with a finding ${bad.length}`);
        expect(welds).toBeGreaterThan(0);
        expect(bad).toEqual([]);
      }, 600_000);
    }
  }
});

describe('p-ids4: the same crashes THROUGH A HOST beside a pilot - no call of the executor throws, the directory refuses no birth', () => {
  async function hosted(seed: number, ferries: number, budget: number, fired: number): Promise<{ thrown: string; refused: number; welds: number }> {
    const rng = new Prng(seed);
    const rg = await hostRig(wreckRules({}, { islandVesselBudget: budget }), { recordOps: true, padDuties: false, shared: false });
    rg.ship('ann-cap', 'ann', { x: 0, y: 0, z: 150 });
    for (let k = 0; k < ferries; k++) {
      const { at, dv } = approach(rng);
      rg.ship(`f${String.fromCharCode(97 + k)}`, null, at, dv, fired);
    }
    let welds = 0;
    rg.host.taps.push({ advanced: (_islandId: string, report: AdvanceReport) => void (welds += (report.merged ?? []).length) } as never);
    rg.seat('ann', 'ann-cap');
    let thrown = '';
    for (let k = 0; k < 400 && thrown === ''; k++) {
      rg.time.advance(100);
      try {
        await rg.host.runAwaited({ upMs: rg.time.upMs() });
      } catch (e) {
        thrown = `pass ${k}: ${(e as Error).message.slice(0, 200)}`;
      }
    }
    const refused = rg.host.refusedBirths;
    rg.host.dispose();
    return { thrown, refused, welds };
  }
  // Her sets: the two lowered budgets; under the rules' own budget (DEFAULT=1); few larger craft, two stages fired (BIG=1).
  for (const [ferries, budget, seeds, fired] of [
    [6, 12, 30, RIG_FERRY],
    [10, 24, 20, RIG_FERRY],
    [10, 64, 20, RIG_FERRY],
    [16, 64, 20, RIG_FERRY],
    [24, 64, 10, RIG_FERRY],
    [2, 64, 30, 2],
    [3, 64, 30, 2],
    [4, 64, 20, 2],
    [6, 64, 20, 2],
  ] as const) {
    it(`${ferries} craft (${fired} stages fired), a vessel budget of ${budget}, ${seeds} seeds of 40 s in passes of 100 ms`, async () => {
      const bad: string[] = [];
      let welds = 0;
      for (let seed = 1; seed <= seeds; seed++) {
        const r = await hosted(seed * 7919, ferries, budget, fired);
        welds += r.welds;
        if (r.thrown !== '' || r.refused !== 0) bad.push(`seed ${seed * 7919}: ${r.thrown || 'no throw'}; births refused ${r.refused}`);
      }
      console.log(`p-ids4 ${ferries} craft, budget ${budget}: ${seeds} flights through a host, ${welds} welds; flights with a throw or a refused birth ${bad.length}`);
      expect(bad).toEqual([]);
    }, 900_000);
  }
});
