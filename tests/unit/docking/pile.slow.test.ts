/**
 * THE PILE: THE COST BACKSTOP OF CONTACT (the lead's order of 2026-12-03; `IslandImpl.weldTouching`, the rules'
 * `contactPairBudget`; docs/handoff/contact-docking.md section 12). What a wreck costs is its pairs in contact,
 * not its members: when the step that ends at a control tick solved more pairs than the budget, pieces of debris
 * that touch are welded, the pair that is slowest at its contact first, until the pairs are no more than it.
 *
 *  - THE RULE on a scene made for it: which pairs weld and in which order, what is never welded (the piloted
 *    craft, a craft that was launched as one, a piece the host protects), mass and momentum as in the island
 *    that welds nothing, the lineage and the two operations of every weld, a weld that comes later.
 *  - MEMORYLESS: the island decoded at any tick before the control tick welds what the island that was never
 *    encoded welds; the same island whatever order its members were put in.
 *  - A REPLICA that is sent the operations is the server.
 *  - THE STATE COPY'S RING ACROSS A WELD (a weld is a structural operation: the state refused, restored through
 *    the bytes of the shape), authoritative and on a replica; and the same across a weld of the vessel budget.
 *  - SEEDED WRECKS that weld by both rules, in both modes: the server beside the island decoded from its bytes
 *    of every tick, a replica beside the server.
 *  - THE LINE: 200 pieces and a piloted craft in a dense cloud, and the same 30 m apart (counts asserted, times
 *    printed: the cost is measured by tools/sim/pileCost.ts through the gate).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { contactTuning } from '@/sim/contact/tuning';
import { createIsland, decodeIsland, isStateOutcome, type AdvanceReport, type AppliedOp, type Island, type IslandDeps, type MergedFragment } from '@/sim/island';
import { cloneVessel, vesselClearance, type Vessel } from '@/sim/vessel';
import { momentumOf } from '@/sim/vessel/dock';
import { applyStamped, loadLibrary, orbiter, PILOT, protect, replicaAgrees, setup, stepBoth, TICK0, type Setup } from '../sim-island/helpers';
import { ringProof } from '../sim-island/stateRing';
import { cloud, COVER_THICKNESS, debrisOf, EARTH_MU, LEO, shedPieces, wreckRules } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
/** The lightest piece: an apex cover, a disc of 60 kg. */
let cover: Vessel;
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
  cover = pieces[0]!;
});

const rel = (a: number, b: number): number => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);
const weldsOf = (reports: readonly AdvanceReport[]): MergedFragment[] => reports.flatMap((r) => r.merged ?? []);
const short = (id: string): string => id.split('~')[0]!;

/** Mass, linear momentum and angular momentum about the orbit's point of every member. */
function totals(island: Island): { mass: number; linear: Vec3; angular: Vec3 } {
  const origin = { x: LEO, y: 0, z: 0 };
  let mass = 0;
  let linear = v3.zero();
  let angular = v3.zero();
  for (const m of island.members) {
    const p = momentumOf(m.vessel);
    mass += p.mass;
    linear = v3.add(linear, p.linear);
    angular = v3.add(angular, v3.add(p.angular, v3.cross(v3.sub(p.com, origin), p.linear)));
  }
  return { mass, linear, angular };
}

/** The steps to the next control tick, that tick's included. */
function toControlTick(island: Island): AdvanceReport[] {
  const out: AdvanceReport[] = [];
  do out.push(island.step());
  while (island.tick % 4 !== 0);
  return out;
}

// ------------------------------------------------------------------------------------------ the scene

/** How fast each cover of the stack slides along x, m/s: the pairs of neighbours at 0.04, 0.01, 0.06, 0.02 and 0.07 m/s. */
const SLIDE = [0, 0.04, 0.05, 0.11, 0.13, 0.2];
/** Covers stacked this far apart are 2 mm in each other: they touch, and nothing is pushed apart (the slop is 5 mm). */
const STEP_Y = COVER_THICKNESS - 0.002;
const PROTECTED = 'wreck-p0';

/**
 * THE SCENE, eleven members and EIGHT PAIRS IN CONTACT: six apex covers stacked face to face, each sliding over
 * the one below at its own speed (`wreck-00` to `wreck-05`); the piloted capsule lying on the top one, 1 mm/s
 * from it (the slowest pair of all); 40 m off a cover that was LAUNCHED as a craft (`hulk`, no lineage) with a
 * cover on it at 2 mm/s; 20 m from those a cover the host PROTECTS with one on it at 3 mm/s. And one cover more
 * (`wreck-late`) 3 cm under the stack, coming up at 5 cm/s: it touches after half a second.
 */
function members(): { vessel: Vessel; pilot?: string }[] {
  const flat = (v: Vessel): Vessel => {
    v.q = quat.identity();
    return v;
  };
  const out: { vessel: Vessel; pilot?: string }[] = [];
  for (let k = 0; k < SLIDE.length; k++) out.push({ vessel: flat(debrisOf(cover, `wreck-0${k}`, { x: 0, y: k * STEP_Y, z: 0 }, { x: SLIDE[k]!, y: 0, z: 0 })) });
  const top = out[out.length - 1]!.vessel;
  // The capsule, let down onto the top cover until it is 2 mm in it.
  const capsule = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: top.r.y + 12, z: 0 }, { x: SLIDE[SLIDE.length - 1]! + 0.001, y: 0, z: 0 });
  capsule.r.y -= vesselClearance(top, capsule) + 0.002;
  out.push({ vessel: capsule, pilot: PILOT });
  const hulk = flat(debrisOf(cover, 'hulk', { x: 40, y: 0, z: 0 }));
  hulk.crafts[0]!.parent = null;
  hulk.crafts[0]!.craftId = 'hulk';
  hulk.id = 'hulk';
  out.push({ vessel: hulk });
  out.push({ vessel: flat(debrisOf(cover, 'wreck-h1', { x: 40, y: STEP_Y, z: 0 }, { x: 0.002, y: 0, z: 0 })) });
  out.push({ vessel: flat(debrisOf(cover, PROTECTED, { x: 40, y: 20, z: 0 })) });
  out.push({ vessel: flat(debrisOf(cover, 'wreck-p1', { x: 40, y: 20 + STEP_Y, z: 0 }, { x: 0.003, y: 0, z: 0 })) });
  out.push({ vessel: flat(debrisOf(cover, 'wreck-late', { x: 0, y: -COVER_THICKNESS - 0.03, z: 0 }, { x: 0, y: 0.05, z: 0 })) });
  return out;
}

/** The pairs the scene's island may solve in a step before it welds: the first control tick finds eight. */
const BUDGET = 5;
const sceneRules = (): UniverseRules => wreckRules({ contactPairBudget: BUDGET });
const sceneDeps = (rules: UniverseRules = sceneRules()): IslandDeps => ({ ...s.deps, rules });

/** What a host sets on the scene's island, made or decoded (none of it is state): the operations recorded, the one piece protected. */
function dress(island: Island, serve = false): Island {
  island.recordOps = true;
  island.compactOutcomes = serve;
  for (const m of island.members) if (short(m.vessel.id) === PROTECTED) protect(island, m.vessel.id);
  return island;
}

function scene(rules: UniverseRules = sceneRules(), order: (n: number) => number[] = (n) => [...Array(n).keys()]): Island {
  const island = createIsland(sceneDeps(rules), { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  const all = members();
  for (const i of order(all.length)) island.add(all[i]!.vessel, all[i]!.pilot ? { pilot: all[i]!.pilot, attended: true } : {});
  return dress(island);
}

describe('the cost backstop of contact: pieces of debris that touch are welded when the step solved more pairs than the rules allow', () => {
  it('eight pairs in contact over a budget of five: the three slowest pairs of debris weld at the first control tick, slowest first, lighter into heavier; never the piloted craft, a launched craft or a protected piece; mass and momentum as in the island that welds nothing', () => {
    const island = scene();
    // The same island under rules that allow every pair: what the members would be.
    const plain = scene(wreckRules({ contactPairBudget: 1000 }));
    expect(island.members).toHaveLength(12);
    const pairs0 = island.counters.contactPairs;
    const reports = toControlTick(island);
    toControlTick(plain);
    expect(reports).toHaveLength(4);
    // Every step of the four solved the eight pairs (the late cover is not there yet).
    expect(island.counters.contactPairs - pairs0).toBe(4 * 8);
    expect(weldsOf(reports.slice(0, 3))).toEqual([]);
    const merged = weldsOf(reports);
    // 0.01 m/s (covers 1 and 2: equal mass, the lower id stays), 0.02 m/s (3 and 4), then cover 0 into the pair 1+2
    // (0.043 m/s where they touch: the lighter into the heavier); the pairs of 0.07 m/s and more are left.
    expect(merged.map((m) => `${short(m.vesselId)} into ${short(m.intoVesselId)}`)).toEqual(['wreck-02 into wreck-01', 'wreck-04 into wreck-03', 'wreck-00 into wreck-01']);
    expect(merged.every((m) => m.rule === 'contact' && m.parts === 1 && m.parent !== null && rel(m.mass, cover.mp.mass) < 1e-12)).toBe(true);
    expect(island.members.map((m) => short(m.vessel.id))).toEqual(['alpha', 'hulk', 'wreck-01', 'wreck-03', 'wreck-05', 'wreck-h1', 'wreck-late', 'wreck-p0', 'wreck-p1']);
    expect(island.members.map((m) => m.vessel.parts.length)).toEqual([island.member('alpha')!.vessel.parts.length, 1, 3, 2, 1, 1, 1, 1, 1]);
    // What every pilot is told and what a replica is sent of each weld, as under the vessel budget.
    const events = reports.flatMap((r) => r.events).filter((e) => e.type === 'vesselRemoved');
    expect(events.map((e) => e.vesselId)).toEqual(merged.map((m) => m.vesselId));
    expect(events.every((e) => e.type === 'vesselRemoved' && e.reason === 'limit')).toBe(true);
    const ops = reports.flatMap((r) => r.ops);
    expect(ops.filter((o) => o.body.op === 'remove').map((o) => o.vesselId)).toEqual(merged.map((m) => m.vesselId));
    expect(ops.filter((o) => o.body.op === 'replace').map((o) => o.vesselId)).toEqual(merged.map((m) => m.intoVesselId));
    expect(reports.flatMap((r) => r.departures).map((d) => `${d.vesselId} ${d.reason}`)).toEqual(merged.map((m) => `${m.vesselId} removed`));
    // Mass and momentum: the island that welded nothing has the same, at the same tick.
    const a = totals(island);
    const b = totals(plain);
    expect(plain.members).toHaveLength(12);
    expect(rel(a.mass, b.mass)).toBeLessThan(1e-13);
    expect(v3.dist(a.linear, b.linear) / v3.len(b.linear)).toBeLessThan(1e-13);
    expect(v3.dist(a.angular, b.angular) / v3.len(b.angular)).toBeLessThan(1e-9);
    // Five pairs now: at the budget, nothing more is welded while nothing new touches.
    const next = island.counters.contactPairs;
    const later = toControlTick(island);
    expect(weldsOf(later)).toEqual([]);
    expect(island.counters.contactPairs - next).toBe(4 * BUDGET);
    console.log(`the cost backstop, 8 pairs over a budget of ${BUDGET}: ${merged.map((m) => `${short(m.vesselId)} into ${short(m.intoVesselId)}`).join(', ')}; mass to ${rel(a.mass, b.mass).toExponential(1)}, linear momentum to ${(v3.dist(a.linear, b.linear) / v3.len(b.linear)).toExponential(1)}, angular to ${(v3.dist(a.angular, b.angular) / v3.len(b.angular)).toExponential(1)} of the island that welds nothing`);
  });

  it('a piece that comes inside the margin later makes a sixth pair: at the control tick after it does, the slowest pair THAT TOUCHES is welded (not the newcomer, which does not touch yet), and the pairs are at the budget again', () => {
    const island = scene();
    const first = weldsOf(toControlTick(island));
    expect(first).toHaveLength(3);
    let late: MergedFragment[] = [];
    let at = -1;
    let pairs = 0;
    for (let k = 4; k < 200 && late.length === 0; k++) {
      const before = island.counters.contactPairs;
      late = island.step().merged ?? [];
      pairs = island.counters.contactPairs - before;
      at = k;
    }
    // The step that ended at this control tick solved six pairs: the five that were left and the late cover's.
    expect(pairs).toBe(BUDGET + 1);
    expect(late).toHaveLength(1);
    expect(late[0]!.rule).toBe('contact');
    // Of the pairs of debris that touch (the two that were left in the stack) the slower: the top cover into the pair 3+4.
    expect(`${short(late[0]!.vesselId)} into ${short(late[0]!.intoVesselId)}`).toBe('wreck-05 into wreck-03');
    expect(island.member(late[0]!.intoVesselId)!.vessel.parts).toHaveLength(3);
    expect(island.tick % 4).toBe(0);
    // (3 cm at 5 cm/s, and the margin of a centimetre: a third of a second.)
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(60);
    // From there the late cover comes to touch, and nothing more is welded: it was counted already.
    let more = 0;
    let most = 0;
    for (let k = 0; k < 80; k++) {
      const before = island.counters.contactPairs;
      more += island.step().merged?.length ?? 0;
      most = Math.max(most, island.counters.contactPairs - before);
    }
    expect(more).toBe(0);
    expect(most).toBe(BUDGET);
    expect(island.members).toHaveLength(8);
  });

  it('under rules that allow the eight pairs nothing is welded; a predicting island welds nothing by itself', () => {
    const plain = scene(wreckRules({ contactPairBudget: 8 }));
    expect(weldsOf(toControlTick(plain))).toEqual([]);
    expect(plain.members).toHaveLength(12);
    const alone = decodeIsland(sceneDeps(), scene().encode(), { mode: 'predict' });
    for (let i = 0; i < 12; i++) expect(alone.step().merged).toBeUndefined();
    expect(alone.members).toHaveLength(12);
  });

  it('MEMORYLESS: the island decoded at every tick before the control tick welds what the island that was never encoded welds; and it is the same island whatever order its members were put in', () => {
    const live = scene();
    const twins: Island[] = [];
    // (Not the `outcome` operations: what an island follows of its replicas is not state, and a decoded island tells the members in contact whole.)
    const told = (r: AdvanceReport): string => JSON.stringify([r.merged ?? [], r.ops.filter((o) => o.body.op !== 'outcome').map((o) => `${o.body.op}:${o.vesselId}`), r.events.map((e) => e.type)]);
    let welds = 0;
    for (let k = 0; k < 84; k++) {
      twins.push(dress(decodeIsland(sceneDeps(), live.encode())));
      const report = live.step();
      welds += report.merged?.length ?? 0;
      const want = `${told(report)} ${live.hash()}`;
      for (const [n, twin] of twins.entries()) expect(`${told(twin.step())} ${twin.hash()}`, `decoded at +${n}, step +${k}`).toBe(want);
      // (Each twin goes eight steps: across the control tick after it was decoded, and the next.)
      if (twins.length > 8) twins.shift();
    }
    expect(welds).toBe(4);
    const reversed = scene(sceneRules(), (n) => [...Array(n).keys()].reverse());
    const again = scene();
    for (let k = 0; k < 84; k++) {
      reversed.step();
      again.step();
    }
    expect(reversed.hash()).toBe(live.hash());
    expect(again.hash()).toBe(live.hash());
  });

  it('a replica that is sent the operations holds every welded object to the bit at the control tick of its weld (and the server\'s hash at the first, where every member in contact is told whole), and is the server by the law of a contact\'s outcomes all the way, with the state form off and on', () => {
    for (const compact of [false, true]) {
      const server = scene();
      server.compactOutcomes = compact;
      const replica = decodeIsland(sceneDeps(), server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      let welds = 0;
      for (let k = 0; k < 100; k++) {
        const both = stepBoth(server, replica, pending);
        if (both.server.merged) {
          // (At the first control tick every member in contact is told whole for the first time: one hash. With the
          // state form on a member that is within the tolerances is not told at all; and later the members that lie
          // in contact are within the tolerances. The welded object is the blob it was replaced by, always.)
          if (welds === 0 && !compact) expect(replica.hash(), `the control tick of the first welds, +${k}`).toBe(server.hash());
          welds += both.server.merged.length;
          for (const m of both.server.merged) {
            const a = server.member(m.intoVesselId)!.vessel;
            const b = replica.member(m.intoVesselId)!.vessel;
            expect(replica.member(m.vesselId), m.vesselId).toBeNull();
            expect(b.parts.map((p) => p.instanceId)).toEqual(a.parts.map((p) => p.instanceId));
            expect([v3.dist(a.r, b.r), v3.dist(a.v, b.v), v3.dist(a.w, b.w), Math.abs(a.q.w - b.q.w)], `${m.intoVesselId} at +${k}`).toEqual([0, 0, 0, 0]);
          }
        }
        if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `control tick +${k}, the state form ${compact ? 'on' : 'off'}`).toBeNull();
      }
      expect(welds).toBe(4);
      expect(replica.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    }
  });
});

// ------------------------------------------------------------------------------- the state copy's ring

describe('the state copy across a weld (a weld is a structural operation: a state is of one shape and refused on another)', () => {
  const told = (island: Island, r: AdvanceReport): string => `${r.events.map((e) => e.type).join()} / ${r.ops.map((o) => `${o.body.op}:${o.vesselId}${o.body.op === 'outcome' ? `:${o.body.member.length}` : ''}`).join()} / ${(r.merged ?? []).map((m) => `${m.vesselId}>${m.intoVesselId}:${m.rule}`).join()} / ${island.members.map((m) => m.vessel.id).join()} / ${island.hash()}`;
  const serving = (island: Island): Island => dress(island, true);
  /** The scene's welds: the first control tick's (the step of index 3) and the late cover's. */
  function plan(): { late: number } {
    const island = scene();
    for (let k = 0; k < 200; k++) if (island.step().merged && k > 3) return { late: k };
    throw new Error('the late cover is not welded');
  }
  /** Rollbacks that are made whatever the seed says: across each weld's tick, from both sides. */
  const across = (late: number): Map<number, number> =>
    new Map([
      [3, 1],
      [4, 3],
      [6, 7],
      [late, 1],
      [late + 1, 4],
      [late + 5, 11],
    ]);

  it('authoritative, the operations recorded and the state form on: rolled back across both welds from both sides and at seeded ticks, the island is the island decoded from its bytes of that tick', () => {
    const p = plan();
    const proof = ringProof({ deps: sceneDeps(), mode: 'authoritative', island: serving(scene()), dress: serving, ticks: p.late + 40, seed: 31, chance: 0.3, force: across(p.late), tick: (i) => told(i, i.step()) });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members).toHaveLength(8);
    // Through the bytes of the shape across each weld; in place everywhere else.
    expect(proof.decoded).toBeGreaterThanOrEqual(6);
    expect(proof.inPlace).toBeGreaterThan(proof.decoded);
    console.log(`the state copy across the welds of the cost backstop (authoritative): the late weld at +${p.late}, ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island`);
  });

  it('the same as a replica follows it, the predict mode: every `remove` and `replace` taken again at its stamp', () => {
    const p = plan();
    const server = serving(scene());
    const replica = decodeIsland(sceneDeps(), server.encode(), { mode: 'predict' });
    const before: AppliedOp[][] = [];
    const after: AppliedOp[][] = [];
    const proof = ringProof({
      deps: sceneDeps(),
      mode: 'predict',
      island: replica,
      // (To a control tick: there a replica is the server by the law of a contact's outcomes.)
      ticks: 4 * Math.ceil((p.late + 40) / 4),
      seed: 32,
      chance: 0.3,
      force: across(p.late),
      before: (k) => {
        const t0 = server.tick;
        const r = server.step();
        before[k] = r.ops.filter((o) => o.tick <= t0);
        after[k] = r.ops.filter((o) => o.tick > t0);
      },
      tick: (i, k) => {
        for (const op of before[k]!) i.applyReported(op);
        const r = i.step();
        for (const op of after[k]!) i.applyReported(op);
        return told(i, r);
      },
    });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    expect(replicaAgrees(server, proof.island)).toBeNull();
    expect(proof.decoded).toBeGreaterThanOrEqual(6);
    console.log(`the state copy across the welds of the cost backstop (a replica): ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island`);
  });

  it('and across the welds of the vessel budget (twelve members over a budget of six, nothing over the pair budget), authoritative', () => {
    const rules = wreckRules({ contactPairBudget: 1000 }, { islandVesselBudget: 6 });
    const dressed = (island: Island): Island => dress(island, true);
    const island = dressed(scene(rules));
    const proof = ringProof({
      deps: sceneDeps(rules),
      mode: 'authoritative',
      island,
      dress: dressed,
      ticks: 40,
      seed: 33,
      chance: 0.3,
      force: new Map([
        [3, 1],
        [4, 3],
        [6, 7],
      ]),
      tick: (i) => told(i, i.step()),
    });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members.length).toBeLessThan(12);
    expect(proof.decoded).toBeGreaterThanOrEqual(3);
    console.log(`the state copy across the welds of the vessel budget: ${12 - proof.island.members.length} welds, ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again`);
  });
});

// ----------------------------------------------------------------------------------- seeded wrecks

describe('seeded wrecks that weld by both rules, in both modes', () => {
  const SEEDS = Number(process.env.PILE_SEEDS ?? 24);
  const TICKS = 64;

  /**
   * A wreck by seed: a piloted capsule and 8 to 15 pieces (apex covers, fairing panels, escape towers) thrown into
   * a box small enough that they lie in and against each other, each with up to 0.25 m/s and 0.1 rad/s of its
   * own; one of them protected; a vessel budget of 4, 6 or the default, a pair budget of 1, 3 or 6.
   */
  function wreck(seed: number): { deps: IslandDeps; make: () => Island; dressed: (island: Island) => Island; vesselBudget: number; pairBudget: number } {
    const rng = new Prng(seed * 9973 + 5);
    const pick = <T>(xs: readonly T[]): T => xs[Math.min(xs.length - 1, Math.floor(rng.next() * xs.length))]!;
    const vesselBudget = pick([4, 6, 64]);
    const pairBudget = pick([1, 3, 6]);
    const deps = sceneDeps(wreckRules({ contactPairBudget: pairBudget }, { islandVesselBudget: vesselBudget }));
    const light = pieces.filter((p) => p.mp.mass <= 5000);
    const count = 8 + Math.floor(8 * rng.next());
    const box = 3 + 9 * rng.next();
    const made: Vessel[] = [];
    for (let k = 0; k < count; k++) {
      const v = debrisOf(pick(light), `wreck-${String(k).padStart(2, '0')}`, { x: box * rng.next(), y: box * rng.next(), z: box * rng.next() }, { x: 0.5 * (rng.next() - 0.5), y: 0.5 * (rng.next() - 0.5), z: 0.5 * (rng.next() - 0.5) }, { x: 0.2 * (rng.next() - 0.5), y: 0.2 * (rng.next() - 0.5), z: 0 });
      v.q = quat.normalize({ x: rng.next() - 0.5, y: rng.next() - 0.5, z: rng.next() - 0.5, w: rng.next() + 0.1 });
      made.push(v);
    }
    const capsuleAt = { x: -6 - 20 * rng.next(), y: box * rng.next(), z: 0 };
    const kept = made[Math.floor(rng.next() * made.length)]!.id;
    const dressed = (island: Island): Island => {
      island.recordOps = true;
      island.compactOutcomes = seed % 2 === 0;
      if (island.member(kept) !== null) protect(island, kept);
      return island;
    };
    const make = (): Island => {
      const island = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
      island.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, capsuleAt), { pilot: PILOT, attended: true });
      for (const v of made) island.add(cloneVessel(v));
      return dressed(island);
    };
    return { deps, make, dressed, vesselBudget, pairBudget };
  }

  it(`${SEEDS} wrecks, ${TICKS} ticks each: THE SERVER beside the island decoded from its bytes of every tick (the same report, lineage and hash of the next step), and A REPLICA beside the server (the server's hash at the tick of every weld, the law of a contact's outcomes at every control tick)`, () => {
    const failures: string[] = [];
    let byContact = 0;
    let byBudget = 0;
    let welding = 0;
    let weldTicks = 0;
    /** `outcomeLost` calls on a member followed through a contact and on one that is not; the whole outcomes they brought. */
    let lostFollowed = 0;
    let lostUnfollowed = 0;
    let lostTold = 0;
    /** Outcome operations the replica was not given (`outcomeLost` told after the step that made them). */
    let lostDropped = 0;
    /** Seed 22's replica bore its apex cover piece (named as the server names it at every step it had it). */
    let namedCover = false;
    // (What is compared of a report: the lineage, the structural operations, the events, the departures. NOT the
    // `outcome` operations: what an island follows of its replicas is not state, and one decoded from its bytes tells
    // the members in contact whole where the island that was never encoded tells some in the state form or not at all.)
    const told = (r: AdvanceReport): string => JSON.stringify([r.merged ?? [], r.ops.filter((o) => o.body.op !== 'outcome').map((o) => `${o.body.op}:${o.vesselId}`), r.events.map((e) => e.type), r.departures.map((d) => d.vesselId)]);
    for (let seed = 1; seed <= SEEDS; seed++) {
      const w = wreck(seed);
      const server = w.make();
      const replica = decodeIsland(w.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      let welds = 0;
      // A SENDER THAT DID NOT DELIVER AN OUTCOME (`Island.outcomeLost`), BOTH WAYS:
      //  - THE OPERATION IS DROPPED (the review's note; builder 12): at random an `outcome` operation (written at a control
      //    tick) is NOT GIVEN TO THE REPLICA, and its sender is told after the step that made it: the whole one is due by the
      //    NEXT control tick, and until then the replica has not been sent everything about that member (`replicaAgrees`
      //    excuses it at the tick of the loss, and at no other);
      //  - THE WORD WITHOUT A LOSS, at random, on any member (followed through a contact or not: a call that does nothing
      //    is the shape to look for); on the replica, a predicting island, the call does nothing.
      // THE LAW: THE NEXT OUTCOME OF THE MEMBER IS WHOLE - never a state form, which would be laid over a state the replica
      // never had - AND ONE IS WRITTEN BY THE NEXT CONTROL TICK: the replica that missed the dropped one is then the server
      // by the law (`replicaAgrees` below, at every control tick).
      const lostRng = new Prng(seed * 7717 + 3);
      /** Each member said lost, with the control tick its whole outcome is due by. */
      const lost = new Map<string, number>();
      let dropped: string[] = [];
      try {
        for (let k = 0; k < TICKS; k++) {
          const twin = w.dressed(decodeIsland(w.deps, server.encode()));
          if (lostRng.next() < 0.35) {
            const ids = server.members.map((m) => m.vessel.id);
            const id = ids[Math.min(ids.length - 1, Math.floor(lostRng.next() * ids.length))]!;
            if (server.inContact(id)) lostFollowed++;
            else lostUnfollowed++;
            server.outcomeLost(id);
            if (!lost.has(id)) lost.set(id, Math.ceil((server.tick + 1) / 4) * 4);
            replica.outcomeLost(id);
            if (replica.outcomePending(id)) throw new Error(`step +${k}: a predicting island has an outcome due of "${id}" after outcomeLost`);
          }
          // (stepBoth, with the drop: the server steps; what it reports goes to the replica but the dropped outcomes.)
          const report = server.step();
          dropped = [];
          for (const op of report.ops) {
            if (op.body.op === 'outcome' && lost.has(op.vesselId)) {
              if (isStateOutcome(op.body.member)) throw new Error(`step +${k}: "${op.vesselId}" was said lost and is told in a state form`);
              lost.delete(op.vesselId);
              lostTold++;
            } else if (op.body.op === 'outcome' && lostRng.next() < 0.3) {
              dropped.push(op.vesselId);
              continue;
            }
            pending.push(op);
          }
          for (const id of dropped) {
            server.outcomeLost(id);
            lost.set(id, server.tick + 4);
            lostDropped++;
          }
          applyStamped(replica, pending);
          replica.step();
          applyStamped(replica, pending);
          const both = { server: report };
          for (const id of [...lost.keys()]) if (server.member(id) === null) lost.delete(id);
          const overdue = [...lost].filter(([, due]) => due <= server.tick).map(([id]) => id);
          if (overdue.length > 0) throw new Error(`step +${k}: said lost and not told whole by the control tick it was due by: ${overdue.join(', ')}`);
          const want = `${told(both.server)} ${server.hash()}`;
          const got = `${told(twin.step())} ${twin.hash()}`;
          if (got !== want) throw new Error(`step +${k}: the island decoded before it answers\n  ${got.slice(0, 600)}\nwhere the island that was never encoded answered\n  ${want.slice(0, 600)}`);
          for (const m of both.server.merged ?? []) {
            welds++;
            if (m.rule === 'contact') byContact++;
            else byBudget++;
          }
          if (both.server.merged) {
            weldTicks++;
            // (Not one hash there since the debris tolerances: a piece that touches and was not welded is within them, not
            // told. THE WELDED OBJECTS are the server's to the bit, the retired ids the server's, and the law holds below.)
            for (const m of both.server.merged) {
              const a = server.member(m.intoVesselId)?.vessel;
              const b = replica.member(m.intoVesselId)?.vessel;
              // (A piece welded into one that was itself welded on in the same control tick is in the last one.)
              if (!a) continue;
              if (!b || replica.member(m.vesselId) !== null || a.parts.length !== b.parts.length || v3.dist(a.r, b.r) !== 0 || v3.dist(a.v, b.v) !== 0 || v3.dist(a.w, b.w) !== 0 || a.q.w !== b.q.w) throw new Error(`step +${k}: the replica has not the server's welded object "${m.intoVesselId}" to the bit at the tick of its weld`);
            }
            if (replica.retiredIds().join() !== server.retiredIds().join()) throw new Error(`step +${k}: the replica has not retired the ids the server has`);
          }
          if (server.tick % 4 === 0) {
            // (A member whose outcome of this very tick was dropped is the one thing the replica was not sent: excused here only.)
            const wrong = replicaAgrees(server, replica, new Set(dropped));
            if (wrong !== null) throw new Error(`step +${k}: ${wrong}`);
          }
          // (THE NAME OF A PIECE TOLD WHOLE, builder 12: seed 22's apex cover, which a whole outcome named as its parent's vehicle.)
          const cover = replica.member('wreck-04~apex-cover')?.vessel;
          if (seed === 22 && cover && server.member('wreck-04~apex-cover') !== null && cover.name !== 'Kestrel apex cover') throw new Error(`step +${k}: the replica's apex cover is named "${cover.name}"`);
          if (seed === 22 && cover) namedCover = true;
        }
        // Never the piloted craft; what is left is no more members than the budget, or nothing more may be welded.
        if (server.member('alpha') === null) throw new Error('the piloted craft is gone');
      } catch (e) {
        failures.push(`seed ${seed} (vessel budget ${w.vesselBudget}, pair budget ${w.pairBudget}): ${e instanceof Error ? e.message : String(e)}`);
      }
      if (welds > 0) welding++;
    }
    expect(failures).toEqual([]);
    expect(namedCover, 'seed 22 makes the apex cover piece "wreck-04~apex-cover"').toBe(true);
    console.log(`seeded wrecks: ${SEEDS} of ${TICKS} ticks, ${welding} that weld; ${byContact} welds of pieces that touch (the pair budget), ${byBudget} of the vessel budget, at ${weldTicks} control ticks; every step beside the island decoded before it, a replica beside the server: 0 differences`);
    expect(welding).toBeGreaterThan(SEEDS / 2);
    expect(byContact).toBeGreaterThan(SEEDS);
    expect(byBudget).toBeGreaterThan(0);
    // Members said lost of both kinds, each told whole by the next control tick (one that was welded or left before it is gone).
    console.log(`seeded wrecks, a sender that did not deliver outcomes (outcomeLost): ${lostDropped} outcome operations DROPPED (not given to the replica); the word without a loss ${lostFollowed} times on a member followed through a contact, ${lostUnfollowed} on one the island does not follow; ${lostTold} whole outcomes for them, no state form`);
    expect(lostDropped).toBeGreaterThan(SEEDS);
    expect(lostFollowed).toBeGreaterThan(SEEDS);
    expect(lostUnfollowed).toBeGreaterThan(SEEDS);
    expect(lostTold).toBeGreaterThan((lostDropped + lostFollowed + lostUnfollowed) / 2);
  }, 600_000);

  it('the state copy on a ring over the seeded wrecks, in both modes: rolled back at seeded ticks (across the welds among them), the island is the island decoded from its bytes of that tick', () => {
    const told = (island: Island, r: AdvanceReport): string => `${r.ops.map((o) => `${o.body.op}:${o.vesselId}`).join()} / ${(r.merged ?? []).map((m) => `${m.vesselId}>${m.intoVesselId}:${m.rule}`).join()} / ${island.members.length} / ${island.hash()}`;
    const sum = { rollbacks: 0, inPlace: 0, decoded: 0, ticks: 0 };
    const failures: string[] = [];
    for (let seed = 1; seed <= Math.min(SEEDS, 12); seed++) {
      const w = wreck(seed);
      // Authoritative on the odd seeds; a replica fed the server's operations on the even ones.
      if (seed % 2 === 1) {
        const proof = ringProof({ deps: w.deps, mode: 'authoritative', island: w.make(), dress: w.dressed, ticks: 40, seed: seed * 13, chance: 0.5, depth: 8, tick: (i) => told(i, i.step()) });
        for (const f of proof.failures) failures.push(`seed ${seed}, authoritative: ${f}`);
        sum.rollbacks += proof.rollbacks;
        sum.inPlace += proof.inPlace;
        sum.decoded += proof.decoded;
        sum.ticks += proof.ticks;
        continue;
      }
      const server = w.make();
      const before: AppliedOp[][] = [];
      const after: AppliedOp[][] = [];
      const proof = ringProof({
        deps: w.deps,
        mode: 'predict',
        island: decodeIsland(w.deps, server.encode(), { mode: 'predict' }),
        ticks: 40,
        seed: seed * 13,
        chance: 0.5,
        depth: 8,
        before: (k) => {
          const t0 = server.tick;
          const r = server.step();
          before[k] = r.ops.filter((o) => o.tick <= t0);
          after[k] = r.ops.filter((o) => o.tick > t0);
        },
        tick: (i, k) => {
          for (const op of before[k]!) i.applyReported(op);
          const r = i.step();
          for (const op of after[k]!) i.applyReported(op);
          return told(i, r);
        },
      });
      for (const f of proof.failures) failures.push(`seed ${seed}, a replica: ${f}`);
      sum.rollbacks += proof.rollbacks;
      sum.inPlace += proof.inPlace;
      sum.decoded += proof.decoded;
      sum.ticks += proof.ticks;
    }
    expect(failures).toEqual([]);
    expect(sum.decoded).toBeGreaterThan(6);
    console.log(`the state copy on a ring over the seeded wrecks: ${sum.rollbacks} rollbacks (${sum.inPlace} in place, ${sum.decoded} through the bytes of a shape a weld left behind), ${sum.ticks} ticks flown again beside the decoded island`);
  }, 600_000);
});

// ------------------------------------------------------------------------------------------ the line

describe('200 pieces and a piloted craft (the line of the lead\'s order)', () => {
  const us = (fn: () => void): number => {
    const t0 = process.hrtime.bigint();
    fn();
    return Number(process.hrtime.bigint() - t0) / 1000;
  };
  const pct = (xs: readonly number[], p: number): number => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;

  it('in a dense cloud (8 m apart, the panels in each other): the first control tick welds what touches down to the pair budget and then the nearest down to the vessel budget; from there the step solves no more pairs than the budget allows', () => {
    const budget = contactTuning(s.deps.rules).contactPairBudget;
    const island = cloud(s.deps, pieces, 8);
    island.recordOps = true;
    expect(island.members).toHaveLength(201);
    const rows: { us: number; pairs: number; welds: MergedFragment[] }[] = [];
    for (let k = 0; k < 124; k++) {
      const pairs0 = island.counters.contactPairs;
      let report: AdvanceReport | null = null;
      const t = us(() => {
        report = island.step();
      });
      rows.push({ us: t, pairs: island.counters.contactPairs - pairs0, welds: (report as AdvanceReport | null)?.merged ?? [] });
    }
    // Before the first control tick the pile as it is: more than a hundred pairs in contact.
    expect(rows[0]!.pairs).toBeGreaterThan(100);
    expect(rows.slice(0, 3).flatMap((r) => r.welds)).toEqual([]);
    const first = rows[3]!.welds;
    expect(first.filter((m) => m.rule === 'contact').length).toBeGreaterThan(60);
    expect(first.length).toBe(201 - 64);
    expect(island.member('alpha')).not.toBeNull();
    // From the first control tick on: the step's pairs within the budget (a pair that comes to touch between two
    // control ticks is over it for those ticks at most: the largest count is said, and bounded).
    const after = rows.slice(4);
    const over = after.filter((r) => r.pairs > budget).length;
    expect(pct(after.map((r) => r.pairs), 0.5)).toBeLessThanOrEqual(budget);
    expect(over).toBeLessThanOrEqual(after.length / 10);
    expect(Math.max(...after.map((r) => r.pairs))).toBeLessThanOrEqual(2 * budget);
    expect(island.members.length).toBeLessThanOrEqual(64);
    const second = rows.slice(7);
    console.log(
      `200 pieces and a piloted craft, dense: ${rows[0]!.pairs} pairs in contact, a step ${(pct(rows.slice(0, 3).map((r) => r.us), 0.5) / 1000).toFixed(1)} ms before the first control tick; THE FIRST CONTROL TICK ${(rows[3]!.us / 1000).toFixed(1)} ms: ${first.length} welds (${first.filter((m) => m.rule === 'contact').length} of pieces that touch, ${first.filter((m) => m.rule === 'budget').length} of the vessel budget); ` +
        `from the second control tick on (${second.length} steps): median ${(pct(second.map((r) => r.us), 0.5) / 1000).toFixed(2)} ms, p99 ${(pct(second.map((r) => r.us), 0.99) / 1000).toFixed(2)}, the largest ${(Math.max(...second.map((r) => r.us)) / 1000).toFixed(2)}; pairs a step at most ${Math.max(...after.map((r) => r.pairs))} (${over} steps over the budget of ${budget}); ${after.flatMap((r) => r.welds).length} welds after the first control tick; ${island.members.length} members at the end`,
    );
  }, 300_000);

  it('the same 200 pieces 30 m apart: nothing touches, nothing is in reach, nothing is welded', () => {
    const island = cloud(s.deps, pieces, 30);
    island.recordOps = true;
    const t: number[] = [];
    let welds = 0;
    for (let k = 0; k < 44; k++) {
      let report: AdvanceReport | null = null;
      t.push(us(() => {
        report = island.step();
      }));
      welds += (report as AdvanceReport | null)?.merged?.length ?? 0;
    }
    expect(welds).toBe(0);
    expect(island.members).toHaveLength(201);
    expect(island.counters.contactPairs).toBe(0);
    console.log(`200 pieces and a piloted craft, 30 m apart: no pair in contact, no weld, a step ${(pct(t.slice(4), 0.5) / 1000).toFixed(2)} ms (median)`);
  }, 300_000);
});
