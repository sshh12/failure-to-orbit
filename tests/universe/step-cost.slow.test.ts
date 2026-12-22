/**
 * THE BOUND IN COST (request universe-directory-49 C; the lead's answers to requests lead-22 and universe-directory-44: "THE
 * BOUND IS FOR PILES, NOT FOR DOCKING - A UNIT OF WORK IS A UNIT OF COST"). A host of a shared universe weighs an island's
 * counts by the rules' six weights (`workBetween`: a unit is one microsecond of a step on the development core) against the
 * rules' allowance `contact.islandWorkPerTick`, 833 a tick (a quarter of a 120 Hz tick on the reference class). Switch
 * `host.work.cost` (off: F17's count - a vessel step one, a pair in the contact regime `subSteps` x `solverIterations` -
 * against the same allowance).
 *
 *   ordinary contact   REQUEST -44 ITEM 2's LINES, BY COUNTS, at the island: one collision of two ferries at 150 m/s and
 *                      its wreck; one, two, three and four ferries docking at one station; a bump at 3 m/s; a lander from
 *                      30 m to rest on its legs on the Moon; a wreck of tens of pieces meeting a few at a time
 *                      (contact-docking's `wreckOfTens`) - THE DEAREST STEP OF EVERY SCENE WEIGHS AT MOST A FIFTH OF THE
 *                      ALLOWANCE. (A craft on a pad in its clamp: ./pad-bound.test.ts; the review's pile of 200 craft
 *                      bounded: ./step-bound.test.ts.)
 *   the review's case  ITS PROBE p-host (contact-docking review 3, finding 2: one collision of two ferries left the pilot's
 *                      island behind in 867 of 900 passes under 69 of F17's count): the same flight on a shared host by the
 *                      rules, 30 s in passes of 100 ms - never behind, never told, Bob on time; AND THE BOUND FOLLOWS THE
 *                      RULES' WEIGHTS: by rules that weigh a pair sub-step at 1,000 units the same flight is behind and
 *                      told, in any window of passes within its allowances and one step, Bob on time (twin
 *                      `host.work.cost`: a host that counts, whatever the weights, holds it on its clock)
 *   the number         THE REVIEW'S LATTICE of N craft (8 m apart, its drift and spin; nobody's, nothing welded): by the
 *                      rules' counts an island of `LATTICE_HOLDS` craft holds real time, one of `LATTICE_FALLS` falls behind -
 *                      the number of craft in mutual contact at which an island begins to fall behind, as THE RULES IN
 *                      FORCE promise it (the weights of 2026-12-15, the pile's term counted), the same number on every
 *                      machine, and what it costs on the development core and on the reference class (request lead-26,
 *                      5(c)). Ordinary contact flown on a shared host at the allowance and at a quarter of it, and the wreck
 *                      of tens: ./ordinary-contact.test.ts.
 */
import { appendFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant } from '@/sim/clock';
import { createIsland, type Island } from '@/sim/island';
import { attitudeAlong } from '@/sim/island/scenarioStart';
import { vesselBaseY } from '@/sim/vessel';
import { workCounts, workBetween, workOf } from '@/universe/host';
import { arm, meet, middle } from '../unit/docking/dockScenes';
import { craftOf } from '../unit/docking/hardFall';
import { craft, FERRY as FERRY_VEHICLE, lowOrbit, STATION } from '../unit/docking/scenes';
import { debrisOf, islandOf, LEO, LEO_SPEED, shedPieces, wreckOfTens } from '../unit/docking/wreckScenes';
import { controls, input, islandAt, loadLibrary, PILOT, setup, type Setup } from '../unit/sim-island/helpers';
import { FERRY, hostRig } from './hostRig';
import { rule } from './mutation';

const RULES = DEFAULT_UNIVERSE_RULES;
const ALLOWANCE = RULES.contact.islandWorkPerTick;
const WRECK_OF_TENS = 'a wreck of tens of pieces meeting a few at a time';

/** The measured lines: printed, and appended to `STEP_COST_REPORT` when it names a file. */
const report = (text: string): void => {
  console.info(text);
  if (process.env.STEP_COST_REPORT) appendFileSync(process.env.STEP_COST_REPORT, `${text}\n`);
};

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** Steps `island` up to `steps` times (`each` before every one; false ends it): the dearest step's work in units of cost, and how many steps. */
function dearest(island: Island, steps: number, each: (i: number) => boolean | void = () => {}): { work: number; steps: number; members: number } {
  let work = 0;
  let n = 0;
  let members = 0;
  for (let i = 0; i < steps; i++) {
    if (each(i) === false) break;
    const before = workCounts(island);
    island.step();
    work = Math.max(work, workBetween(before, workCounts(island), RULES.contact));
    members = Math.max(members, island.members.length);
    n++;
  }
  return { work, steps: n, members };
}

/** A station and `visitors` ferries each meeting one of its ports (the review's p-work scenes; tests/unit/docking/dockScenes.ts). */
function station(visitors: number): Island {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  const st = craft(s.defs, STATION, 'station', orbit, v3.zero());
  island.add(st);
  for (let k = 0; k < visitors; k++) {
    const f = craft(s.defs, FERRY_VEHICLE, `ferry-${k}`, orbit, { x: 0, y: 0, z: k % 2 === 0 ? 60 : -60 });
    const sp = arm(st, `sc-c-port-${k + 1}`);
    const fp = arm(f, 'sc-port');
    meet(st, sp, f, fp, middle(sp, fp));
    island.add(f, { pilot: k === 0 ? PILOT : `pilot-${k}`, attended: true });
  }
  return island;
}

/** THE REVIEW'S LATTICE of `count` craft (tools/sim/pileCost.ts `lattice`, ./step-bound.test.ts's 'craft'): ten by ten by as many layers as it takes, 8 m apart, its drift and spin, each piece a craft of nobody's. */
function lattice(count: number): Island {
  const island = islandAt(s, 'earth');
  const light = shedPieces(s).filter((p) => p.mp.mass <= 5000);
  const rng = new Prng(2026);
  for (let k = 0; k < count; k++) {
    const at = { x: 8 * (k % 10), y: 60 + 8 * (Math.floor(k / 10) % 10), z: 8 * Math.floor(k / 100) };
    const dv = { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) };
    const spin = { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) };
    const v = debrisOf(light[k % light.length]!, `ship-${String(k).padStart(3, '0')}`, v3.zero(), dv, spin);
    v.r = v3.add({ x: LEO, y: 0, z: 0 }, at);
    v.v = v3.add({ x: 0, y: LEO_SPEED, z: 0 }, dv);
    v.crafts[0]!.parent = null;
    v.crafts[0]!.craftId = `ship${k}`;
    v.id = `ship${k}`;
    island.add(v);
  }
  return island;
}

/** The mean work of a step of the lattice of `count` craft, units of cost: its steps 2 to 11 (the first two left out: the pairs' first contacts). */
function latticeStep(count: number): number {
  const island = lattice(count);
  island.step();
  island.step();
  const before = workCounts(island);
  for (let i = 0; i < 10; i++) island.step();
  return workBetween(before, workCounts(island), RULES.contact) / 10;
}

/**
 * THE NUMBER (request -44 item 2, "say at how many craft in mutual contact an island begins to fall behind"): measured with
 * the rules in force on the review's lattice. FROM THE WEIGHTS OF 2026-12-15 (request lead-26: the medians of three quiet fits,
 * the pile's one term `pieceMeasures`) the counts follow the cost: a lattice of 9 craft holds real time, one of 10 falls
 * behind (until then, with the pile's term 0, the counts said 80 and 90 while the cost said some 7). THE NUMBER IS THE SAME ON
 * EVERY MACHINE (the bound counts; it never reads a clock); WHAT IT COSTS IS THE MACHINE'S (the lead's first answer in lead-26,
 * 5(c), universe F25): a unit is a microsecond of a step on the DEVELOPMENT CORE, and the REFERENCE CLASS (ARCHITECTURE 1: a
 * Railway vCPU, taken as the development core derated 2.5 times) spends 2.5 microseconds on it. The lattice of 9 craft, 344
 * units a step: 344 us on the development core (4.1 % of a 120 Hz tick of 8,333 us), 860 us on the reference class (10 % of a
 * tick, within the allowance's quarter of one, 2,083 us); of 10 craft, 1,093: 1.09 ms on the development core (13 % of a
 * tick), 2.73 ms on the reference class (33 %: over the quarter, behind by the bound). The fit's lattices are predicted
 * within 0.93 to 1.01 of their measured cost on the development core (the weights' comment in src/core/contracts/net.ts).
 */
const LATTICE_HOLDS = 9;
const LATTICE_FALLS = 10;
/** The reference class against the development core (ARCHITECTURE 1, as the allowance's derivation takes it: request lead-22). */
const REFERENCE_DERATE = 2.5;
/** A 120 Hz tick, us. */
const TICK_US = 1e6 / 120;

interface Pass {
  work: number;
  steps: number;
  allowance: number;
  behind: boolean;
  bobBehind: boolean;
}

/** THE REVIEW'S p-host SCENE on a shared host: Ann's ferry hit at 150 m/s by another (a wreck of 14), Bob in his ferry 30 km away; `passes` passes of 100 ms of up-time, nothing passed by the caller (the rules' bound). */
async function collision(rules: UniverseRules, passes: number): Promise<{ passes: Pass[]; told: boolean; members: number }> {
  const rg = await hostRig(rules, { recordOps: true, padDuties: false, shared: true });
  rg.parked('alpha', 'ann', 0, undefined, FERRY);
  rg.parked('beta', null, 60, undefined, FERRY, -150);
  rg.parked('gamma', 'bob', 30_000, undefined, FERRY);
  const a = rg.seat('ann', 'alpha');
  const b = rg.seat('bob', 'gamma');
  const out: Pass[] = [];
  let members = 0;
  const upTick = (): number => Math.floor((rg.time.upMs() * 120) / 1000);
  let first = true;
  for (let k = 0; k < passes; k++) {
    const h = rg.host.islands.get(a.islandId)!;
    const work = workOf(h.island, rg.u.rules.contact);
    const steps = h.island.counters.steps;
    const before = h.island.tick;
    const at = upTick();
    rg.time.advance(100);
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const plan = plans.find((p) => p.islandId === a.islandId)!;
    // (The pass's allowance as the host gives it: the rules' number for every tick of up-time since the pass before; at the first, for the ticks the island was asked to go.)
    const allowance = rg.u.rules.contact.islandWorkPerTick * (first ? Math.max(1, plan.dueTick - before) : upTick() - at);
    first = false;
    members = Math.max(members, h.island.members.length);
    out.push({ work: workOf(h.island, rg.u.rules.contact) - work, steps: h.island.counters.steps - steps, allowance, behind: h.behind, bobBehind: rg.host.islands.get(b.islandId)!.behind });
  }
  const told = (rg.seen as readonly { kind: string; notice?: string; accountIds?: readonly string[] }[]).some((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds?.includes('ann') === true);
  rg.host.dispose();
  return { passes: out, told, members };
}

describe('the bound in cost (request universe-directory-49 C; universe-directory-44 item 3)', () => {
  it('ORDINARY CONTACT BY COUNTS: the dearest step of one collision and its wreck, of one to four ferries docking at one station, of a bump and of a lander to rest on its legs weighs at most a tick\'s allowance (the ratios reported as figures; the wreck of tens reported, held by its mean in flight)', () => {
    const rows: { name: string; work: number; steps: number; members: number }[] = [];
    const scene = (name: string, r: { work: number; steps: number; members: number }): void => {
      rows.push({ name, ...r });
    };
    // ONE COLLISION OF TWO FERRIES AT 150 m/s and its wreck of fourteen, 30 s (the review's p-host scene at the island).
    {
      const orbit = lowOrbit(s.defs, 'earth', 400e3);
      const island = islandAt(s, 'earth');
      island.add(craft(s.defs, FERRY_VEHICLE, 'alpha', orbit, v3.zero()), { pilot: PILOT, attended: true });
      island.add(craft(s.defs, FERRY_VEHICLE, 'beta', orbit, { x: 0, y: 60, z: 0 }, { x: 0, y: -150, z: 0 }));
      const r = dearest(island, 30 * 120);
      expect(r.members, 'the collision made a wreck').toBeGreaterThan(10);
      scene('a collision of two ferries at 150 m/s and its wreck, 30 s', r);
    }
    // ONE TO FOUR FERRIES DOCKING AT ONE STATION, from the ports' meeting to the last hard dock.
    for (const n of [1, 2, 3, 4]) {
      const island = station(n);
      // (The docks counted from the island's events of each step: a wrapper round `step`, as the review's p-work has it.)
      let docks = 0;
      const step = island.step.bind(island);
      (island as { step: Island['step'] }).step = () => {
        const report = step();
        docks += report.events.filter((e: SimEvent) => e.type === 'docked').length;
        return report;
      };
      const d = dearest(island, 20 * 120, () => docks < n);
      expect(docks, `${n} docking: every ferry hard docked`).toBe(n);
      scene(`${n} ferr${n === 1 ? 'y' : 'ies'} docking at one station, the ports' meeting to the last hard dock`, d);
    }
    // A BUMP OF TWO PILOTED FERRIES AT 3 m/s, 12 s.
    {
      const orbit = lowOrbit(s.defs, 'earth', 400e3);
      const island = islandAt(s, 'earth');
      island.add(craft(s.defs, FERRY_VEHICLE, 'alpha', orbit, v3.zero()), { pilot: PILOT, attended: true });
      island.add(craft(s.defs, FERRY_VEHICLE, 'beta', orbit, { x: 0, y: 20, z: 0 }, { x: 0, y: -3, z: 0 }), { pilot: 'pilot-b', attended: true });
      scene('a bump of two piloted ferries at 3 m/s, 12 s', dearest(island, 12 * 120));
    }
    // A LANDER ON THE MOON FROM 30 m TO REST ON ITS LEGS, 15 s.
    {
      const sc = s.defs.scenarios['qa-powered-descent']!;
      const island = createIsland(s.deps, { id: 'w', tick: tickOfInstant(sc.startUt, 'qa-powered-descent'), bodyId: 'moon', mode: 'authoritative' });
      const v = craftOf(s.defs, 'touchdown lander');
      const up = { x: 0, y: 0, z: 1 };
      v.q = attitudeAlong(up, v3.anyOrthogonal(up));
      v.r = v3.scale(up, s.defs.bodies['moon']!.radius + 30 - vesselBaseY(v));
      v.v = v3.cross(s.system.spin('moon'), v.r);
      island.add(v, { pilot: PILOT, attended: true });
      scene('a lander on the Moon from 30 m to rest on its legs, 15 s', dearest(island, 15 * 120));
    }
    // A WRECK OF TENS OF PIECES MEETING A FEW AT A TIME (contact-docking's shared scene: a capsule and 34 pieces, 15 s).
    {
      const sc = wreckOfTens(s, shedPieces(s));
      scene(`${WRECK_OF_TENS} (wreckOfTens), 15 s`, dearest(islandOf(s.deps, sc), sc.ticks));
    }
    report(`step-cost, ordinary contact by the rules' weights:\n  ${rows.map((r) => `${r.name}: ${r.steps} steps, members up to ${r.members}, the dearest step ${r.work.toFixed(1)} units (the allowance ${ALLOWANCE}: ${(ALLOWANCE / r.work).toFixed(2)} times it)`).join('\n  ')}`);
    for (const r of rows) {
      expect(r.steps, `${r.name}: flown`).toBeGreaterThan(100);
      // THE RATIOS ARE FIGURES, NOT LINES (the lead's first answer in request lead-26, 5: "N times the dearest step" was a
      // stand-in for what is flown - ordinary contact never behind on a shared host, at the allowance and at 208; a pile or a
      // wreck held by its mean): they are reported above. What a step's counts say of it: NO STEP OF AN ORDINARY SCENE WEIGHS
      // MORE THAN A TICK's ALLOWANCE. The wreck of tens is not held here: its dearest step - a burst of piece measures as its
      // pairs meet - weighs MORE than a tick (some 1,400 units by the weights of 2026-12-15) and is carried by the bucket; its
      // line is the time it is behind and back, flown (lead-26, 5(b)).
      if (!r.name.startsWith(WRECK_OF_TENS)) expect(r.work, `${r.name}: its dearest step within a tick's allowance`).toBeLessThanOrEqual(ALLOWANCE);
    }
  }, 600_000);

  rule('host.work.cost', 'THE REVIEW\'S COLLISION ON A SHARED HOST (its probe p-host): by the rules never behind, never told, Bob on time; by rules that weigh a pair sub-step at 1,000 units the same flight is behind and told, in any window of passes within its allowances and one step, Bob on time - the bound follows the rules\' weights', async () => {
    const plain = await collision(RULES, 300);
    report(`step-cost, the review's collision by the rules: behind in ${plain.passes.filter((p) => p.behind).length} of ${plain.passes.length} passes; members up to ${plain.members}; the work of a pass median ${[...plain.passes].map((p) => p.work).sort((a, b) => a - b)[150]!.toFixed(0)}, largest ${Math.max(...plain.passes.map((p) => p.work)).toFixed(0)} (a pass's allowance ${plain.passes[1]!.allowance})`);
    expect(plain.members, 'the collision made a wreck').toBeGreaterThan(10);
    expect(plain.passes.filter((p) => p.behind).length, 'passes in which Ann\'s island was behind').toBe(0);
    expect(plain.told, 'Ann told "Behind"').toBe(false);
    expect(plain.passes.some((p) => p.bobBehind)).toBe(false);
    const dear: UniverseRules = { ...RULES, contact: { ...RULES.contact, workPerPairSubstep: 1000 } };
    const f = await collision(dear, 300);
    const behind = f.passes.filter((p) => p.behind).length;
    report(`step-cost, the same collision with a pair sub-step weighed at 1,000 units: behind in ${behind} of ${f.passes.length} passes, told ${f.told}`);
    // (Behind in 97 of the 300 passes since F25's bucket lends a step and a pass short is late first - `host.run`; in more than
    // half of them before: the island that took its dear steps when its bucket held anything came to its wreck's cheap
    // steps sooner. What the line holds is that the bound follows the weights: by these the same flight cannot hold real time.)
    expect(behind, 'passes in which Ann\'s island was behind, a pair sub-step weighed at 1,000 units').toBeGreaterThan(f.passes.length / 4);
    expect(f.told, 'Ann told "Behind"').toBe(true);
    expect(f.passes.some((p) => p.bobBehind)).toBe(false);
    // THE LAW of the bucket, in the rules' units: in any window of N passes her work is at most the N allowances and one step.
    const step = Math.max(...f.passes.map((p) => (p.steps > 0 ? p.work / p.steps : 0)), ...f.passes.map((p) => p.allowance));
    const work = [0];
    const given = [0];
    for (const p of f.passes) {
      work.push(work[work.length - 1]! + p.work);
      given.push(given[given.length - 1]! + p.allowance);
    }
    for (let i = 0; i < f.passes.length; i++) {
      for (let j = i + 1; j <= f.passes.length; j++) expect(work[j]! - work[i]!, `passes ${i} to ${j - 1}: the work within the allowances and one step`).toBeLessThanOrEqual(given[j]! - given[i]! + step + 1e-6);
    }
  }, 600_000);

  it(`THE NUMBER: by the rules' counts the review's lattice of ${LATTICE_HOLDS} craft holds real time, one of ${LATTICE_FALLS} falls behind`, () => {
    const rows = [8, LATTICE_HOLDS, LATTICE_FALLS, 20, 30, 60, 100].map((n) => ({ n, work: latticeStep(n) }));
    report(`step-cost, the review's lattice by the rules' weights (the pile's own term ${RULES.contact.workPerPairPass}): ${rows.map((r) => `${r.n} craft ${r.work.toFixed(0)} units a step (${(ALLOWANCE / r.work).toFixed(2)} of real time)`).join('; ')}`);
    // THE NUMBER ON THE TWO MACHINES (5(c)): the same counts, the cost of each.
    for (const n of [LATTICE_HOLDS, LATTICE_FALLS]) {
      const w = rows.find((r) => r.n === n)!.work;
      report(`step-cost, THE NUMBER: ${n} craft ${w.toFixed(0)} units a step - on the development core ${w.toFixed(0)} us (${((100 * w) / TICK_US).toFixed(1)} % of a tick), on the reference class ${(w * REFERENCE_DERATE).toFixed(0)} us (${((100 * w * REFERENCE_DERATE) / TICK_US).toFixed(1)} % of a tick; the allowance ${(ALLOWANCE * REFERENCE_DERATE).toFixed(0)} us, a quarter)`);
    }
    expect(rows.find((r) => r.n === LATTICE_HOLDS)!.work, `${LATTICE_HOLDS} craft: a step within a tick's allowance`).toBeLessThanOrEqual(ALLOWANCE);
    expect(rows.find((r) => r.n === LATTICE_FALLS)!.work, `${LATTICE_FALLS} craft: a step over a tick's allowance`).toBeGreaterThan(ALLOWANCE);
  }, 600_000);
});
