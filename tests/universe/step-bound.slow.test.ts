/**
 * THE RULES' BOUND OF AN ISLAND'S WORK ON A HOST OF A SHARED UNIVERSE (request universe-directory-36; the lead's
 * decisions of 2026-12-08: the number is a rules field, `contact.islandWorkPerTick`, read by every host of a shared
 * universe and by no `LocalSession`; and THE ALLOWANCE ACCUMULATES, with no floor of a step a pass;
 * `HostOptions.shared`, switches `host.work.rules`, `host.work.pairs`, `host.work.bucket`).
 *
 * THE SCENES are the review's two of finding [5] (tools/sim/pileCost.ts `PILE_SCENES=review`), entered by value on a
 * host 60 m ahead of Ann's capsule: its 400 pieces of debris 8 m apart (the 10 m panels in each other: the island's
 * own backstop welds them at a control tick), and its 200 pieces each LAUNCHED AS A CRAFT (nobody's debris: nothing
 * may be welded; about 2,540 units of cost a step against the rules' 833 a tick, 3,332 a pass - request universe-directory-49
 * C; it was about 3,500 of F17's count against 69 a tick). Bob flies his ferry 30
 * km away: a second island with a pilot. Passes at the server's control rate (4 ticks: 33.3 ms), the rules' number
 * as it stands, nothing passed by the caller.
 *
 *   on time         Bob's island stands at its due tick after every pass and is never behind (counts, no clock)
 *   THE LAW         in ANY window of N passes the work of Ann's island is at most the N passes' allowances and one
 *                   step (the larger of a pass's allowance and its dearest step); the 200 craft step at most once a
 *                   pass (a quarter of real time), the 400 pieces once in many passes; behind and told, the lag stated
 *   replay          the island replayed from its checkpoint and journal is the live island
 */
import { describe, expect, it } from 'vitest';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { encodeMessage } from '@/net/codec/framing';
import { replayJournal, workOf } from '@/universe/host';
import { clockMessageOf } from '@/universe/messages';
import { TPS } from '@/universe/records';
import { switchRulesOff } from '@/universe/ruleSwitch';
import { debrisOf, shedPieces } from '../unit/docking/wreckScenes';
import { controls, setup } from '../unit/sim-island/helpers';
import { CAPSULE, FERRY, hostRig } from './hostRig';
import { rule } from './mutation';

const PASS_MS = (CONTROL_TICK_STEPS * 1000) / TPS;

interface Pass {
  /** Ann's island: its tick before and after the call, the tick it was due at, the work and the steps of the call, the call's allowance, its members, whether it is behind. */
  before: number;
  tick: number;
  due: number;
  work: number;
  steps: number;
  allowance: number;
  members: number;
  behind: boolean;
  /** Bob's island after the call: its tick and the tick it was due at, whether it is behind. */
  bob: { tick: number; due: number; behind: boolean };
}

interface Flight {
  passes: Pass[];
  perTick: number;
  clockText: string | null;
  live: string;
  replayed: string;
  /** Ann's own clock as the wire states it after the flight (`clockMessageOf`): its limit's vessels, and whether it encodes. */
  clock: { limitedBy: string | null; vessels: number; encodes: string };
}

async function flight(scene: 'pieces' | 'craft', passes: number): Promise<Flight> {
  const rg = await hostRig(undefined, { recordOps: true, padDuties: false, shared: true });
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), CAPSULE);
  rg.parked('gamma', 'bob', 30_000, undefined, FERRY);
  // THE REVIEW'S LATTICE (pileCost.ts `lattice`): ten by ten by as many layers as it takes, 8 m apart, the builders' drift and spin.
  const light = shedPieces(setup(rg.defs)).filter((p) => p.mp.mass <= 5000);
  const rng = new Prng(2026);
  const count = scene === 'craft' ? 200 : 400;
  const speed = Math.sqrt(rg.mu / rg.leo);
  for (let k = 0; k < count; k++) {
    const at = { x: 8 * (k % 10), y: 60 + 8 * (Math.floor(k / 10) % 10), z: 8 * Math.floor(k / 100) };
    const name = scene === 'craft' ? 'ship' : 'wreck';
    const dv = { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) };
    const spin = { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) };
    const v = debrisOf(light[k % light.length]!, `${name}-${String(k).padStart(3, '0')}`, v3.zero(), dv, spin);
    v.r = v3.add({ x: rg.leo, y: 0, z: 0 }, at);
    v.v = v3.add({ x: 0, y: speed, z: 0 }, dv);
    if (scene === 'craft') {
      v.crafts[0]!.parent = null;
      v.crafts[0]!.craftId = `${name}${k}`;
      v.id = `${name}${k}`;
    }
    rg.host.enter(v, rg.earth, rg.u.liveTick());
  }
  const a = rg.seat('ann', 'alpha');
  const b = rg.seat('bob', 'gamma');
  // BOB FLIES (a tenth of his throttle): his island is integrated at every tick and never rests, so "at its due tick" is a step at every tick.
  expect(rg.host.input('bob', { kind: 'controls', vesselId: 'gamma', controls: controls({ throttle: 0.1 }), sasHold: null }).acceptance.accepted).toBe(true);
  const checkpoint = rg.host.checkpoint(a.islandId)!;
  const contact = rg.u.rules.contact;
  const out: Flight = { passes: [], perTick: contact.islandWorkPerTick, clockText: null, live: '', replayed: '', clock: { limitedBy: null, vessels: 0, encodes: '' } };
  const upTick = (): number => Math.floor((rg.time.upMs() * TPS) / 1000);
  let given: number | null = null;
  for (let k = 0; k < passes; k++) {
    const h = rg.host.islands.get(a.islandId);
    if (!h) throw new Error(`pass ${k}: Ann's island ${a.islandId} is gone`);
    const work = workOf(h.island, contact);
    const steps = h.island.counters.steps;
    const before = h.island.tick;
    const at = upTick();
    rg.time.advance(PASS_MS);
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const plan = plans.find((p) => p.islandId === a.islandId)!;
    // (The pass's allowance as the host gives it: the rules' number for every tick of up-time since the pass before;
    // at the first, for the ticks the island was asked to go.)
    const allowance: number = contact.islandWorkPerTick * (given === null ? Math.max(1, plan.dueTick - before) : upTick() - at);
    given = allowance;
    const hb = rg.host.islands.get(b.islandId)!;
    const planB = plans.find((p) => p.islandId === b.islandId)!;
    out.passes.push({ before, tick: h.island.tick, due: plan.dueTick, work: workOf(h.island, contact) - work, steps: h.island.counters.steps - steps, allowance, members: h.island.members.length, behind: h.behind, bob: { tick: hb.island.tick, due: planB.dueTick, behind: hb.behind } });
    // HER CLOCK ON THE WIRE WHILE HER ISLAND IS BEHIND (request universe-directory-42 (2)): an island of more than 64 vessels
    // that fell behind named every one in its clock's limit, and the wire's `TimeLimit` carries 64 at most - the shard's pass
    // threw encoding it. Taken at the last pass that leaves the island behind (in the rules' units of cost a pile of 200 that
    // steps once a pass holds real time again between two of its steps: `behind` alternates, as ./step-work.test.ts says).
    if (h.behind) {
      const own = clockMessageOf(rg.u, 'ann', 'own');
      out.clock.limitedBy = own?.clock.limitedBy?.kind ?? null;
      out.clock.vessels = own?.clock.limitedBy?.vesselIds.length ?? 0;
      try {
        if (own) encodeMessage(own);
        out.clock.encodes = 'encodes';
      } catch (e) {
        out.clock.encodes = String(e);
      }
    }
  }
  // WHAT ANN IS TOLD (U18): the notice of her island's falling behind, as the directory said it to her.
  const told = (rg.seen as readonly { kind: string; notice?: string; text?: string; accountIds?: readonly string[] }[]).find((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds?.includes('ann'));
  out.clockText = told?.text ?? null;
  const h = rg.host.islands.get(a.islandId)!;
  out.live = h.island.hash();
  out.replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(a.islandId, checkpoint.journalIndex), { canonicalCut: h.island.canonicalCut }).hash();
  rg.host.dispose();
  return out;
}

/**
 * What every flight holds: Bob on time at every pass; THE LAW - in any window of N passes Ann's work is at most the
 * window's allowances and one step (the larger of a pass's allowance and the dearest step of the flight); the replay
 * is the live island. Returns the dearest step.
 */
function holds(f: Flight): number {
  for (const [k, p] of f.passes.entries()) expect(p.bob, `pass ${k}: Bob's island at its due tick, not behind`).toEqual({ tick: p.bob.due, due: p.bob.due, behind: false });
  const step = Math.max(...f.passes.map((p) => (p.steps > 0 ? p.work / p.steps : 0)), ...f.passes.map((p) => p.allowance));
  const work = [0];
  const given = [0];
  for (const p of f.passes) {
    work.push(work[work.length - 1]! + p.work);
    given.push(given[given.length - 1]! + p.allowance);
  }
  for (let i = 0; i < f.passes.length; i++) {
    // (+1e-6: the work is in the rules' units of cost, sums of weighed counts in floating point.)
    for (let j = i + 1; j <= f.passes.length; j++) expect(work[j]! - work[i]!, `passes ${i} to ${j - 1}: the work within the allowances and one step`).toBeLessThanOrEqual(given[j]! - given[i]! + step + 1e-6);
  }
  expect(f.replayed).toBe(f.live);
  return step;
}

/** How far Ann's island stands behind the live clock after each pass, ticks (Bob's island holds the live clock; both began at one tick). */
const lag = (p: Pass): number => p.bob.tick - p.tick;
const says = (f: Flight): string =>
  `steps ${f.passes.reduce((n, p) => n + p.steps, 0)} in ${f.passes.length} passes (at passes ${f.passes.flatMap((p, k) => (p.steps > 0 ? [`${k}x${p.steps}`] : [])).join(' ')}); work of a stepping pass ${[...new Set(f.passes.filter((p) => p.steps > 0).map((p) => p.work))].join(' ')}; members ${[...new Set(f.passes.map((p) => p.members))].join(' ')}; lag after the last pass ${lag(f.passes[f.passes.length - 1]!)} ticks`;

describe('the rules\' bound of an island\'s work on a host of a shared universe (request universe-directory-36)', () => {
  rule(['host.work.rules', 'host.work.pairs', 'host.work.bucket'], 'THE REVIEW\'S 200 CRAFT IN ONE PILE BESIDE A SECOND ISLAND: on a shared host, by the rules\' number, Ann\'s island steps once in many passes (in any window of N passes its work is at most N allowances and one step), is behind and told; Bob\'s island is at its due tick after every pass; the replay is the live island', async () => {
    const f = await flight('craft', 60);
    console.log(`step-bound, the 200 craft: ${says(f)}`);
    expect(f.passes[0]!.members, 'the pile is admitted at the first pass').toBeGreaterThanOrEqual(201);
    expect(f.clockText).toBe('Behind: this island cannot hold real time');
    // AN ISLAND OF MORE THAN 64 VESSELS BEHIND: its clock's limit is its own situation and names no vessel; the clock
    // message encodes (request universe-directory-42 (2): it named all 201, and the wire's 64 threw the shard's pass).
    expect(f.clock).toEqual({ limitedBy: 'held', vessels: 0, encodes: 'encodes' });
    holds(f);
    // THE PILE IS HELD BY ITS COST (request universe-directory-49 C: the weights' units, 833 a tick): a step of the pile
    // weighs more than two ticks' allowance (about 2,540 units: 4.6 for the step, 1.8 for each of its free vessel steps,
    // 19.3 for each on the pair path), so it makes at most one step in a pass of four ticks - it holds a quarter of real
    // time. (Under F17's count and 69 a tick it was more than ten passes' allowance, and stepped once in many passes.)
    const pileStep = Math.max(...f.passes.map((p) => (p.steps > 0 ? p.work / p.steps : 0)));
    expect(pileStep, 'the pile\'s step in units of cost').toBeGreaterThan(2 * f.perTick);
    const asked = f.passes.reduce((n, p) => n + Math.max(0, p.due - p.before), 0);
    expect(f.passes.reduce((n, p) => n + p.steps, 0), `the pile's steps against the ${asked} ticks its passes asked`).toBeLessThan(asked / 2);
  }, 600_000);

  rule(['host.work.rules', 'host.work.bucket'], 'THE REVIEW\'S 400 PIECES BESIDE A SECOND ISLAND: the pile steps once in many passes until the island\'s own backstop welds it, then oftener; Ann\'s island is behind and told while Bob\'s is at its due tick after every pass, and in any window of N passes her work is at most N allowances and one step; the replay is the live island', async () => {
    const f = await flight('pieces', 320);
    console.log(`step-bound, the 400 pieces: ${says(f)}`);
    expect(f.clockText).toBe('Behind: this island cannot hold real time');
    holds(f);
    // THE BACKSTOP WELDED IT within the flight, and the island steps oftener after.
    const welded = f.passes.findIndex((p) => p.members < 401);
    expect(welded, 'the pass the pile was welded in').toBeGreaterThan(0);
    expect(f.passes.slice(welded + 1).reduce((n, p) => n + p.steps, 0)).toBeGreaterThan(f.passes.slice(0, welded + 1).reduce((n, p) => n + p.steps, 0));
  }, 600_000);

  // THE LEAD'S FACT (3) OF F19 (the server's builder 17): with the bound OFF the review's pile's island stood ONE STRIDE PAST
  // its due tick in 1 of 90 passes of the server's step-bound case. Held here at the universe's level (F20): the same pile
  // and Bob, 90 passes of a control tick with no bound, after every pass each island at or short of the tick its plan was
  // due at - never past it.
  it('THE REVIEW\'S 200 CRAFT WITH THE BOUND OFF: after every one of 90 passes no island stands past the tick its plan was due at (Ann\'s pile and Bob\'s flight)', async () => {
    const back = switchRulesOff(['host.work.rules']);
    try {
      const f = await flight('craft', 90);
      console.log(`step-bound, the 200 craft with the bound off: ${says(f)}; Ann's lead over her due tick at most ${Math.max(...f.passes.map((p) => p.tick - p.due))}, Bob's ${Math.max(...f.passes.map((p) => p.bob.tick - p.bob.due))}`);
      for (const [k, p] of f.passes.entries()) {
        expect(p.tick, `pass ${k}: Ann's island stands at ${p.tick}, due at ${p.due}`).toBeLessThanOrEqual(p.due);
        expect(p.bob.tick, `pass ${k}: Bob's island stands at ${p.bob.tick}, due at ${p.bob.due}`).toBeLessThanOrEqual(p.bob.due);
      }
    } finally {
      back();
    }
  }, 600_000);
});
