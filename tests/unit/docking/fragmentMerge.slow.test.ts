/**
 * FRAGMENT MERGING UNDER THE ISLAND'S VESSEL BUDGET (the lead's note of 2026-12-01; the simulation's half:
 * `weldDebris` of src/sim/vessel/weld.ts, `mergeFragments` of src/sim/island/welds.ts, `Island.protect`).
 *
 *  - THE WELD: two free pieces with a relative velocity and their own spins become one rigid object: the mass,
 *    the centre of mass, the linear momentum and the angular momentum about the common centre of mass are the
 *    pair's, every part stands where it stood, and an instance id the base already had is renamed.
 *  - THE RULE in an island over its budget: debris only (never the piloted craft, a craft that was launched as
 *    one, a member the host protects, a piece out of reach), the lightest first into the nearest, by id; mass
 *    and momentum of the island's debris as in the island that welds nothing; the lineage in the report; the
 *    same island whatever order its members were put in; a replica that is sent the operations holds the
 *    server's hash.
 *  - 200 MEMBERS: what the island does at the first control tick, and the cost of a step before and after.
 */
import { holdHere } from '@/sim/support/hold';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { contactTuning } from '@/sim/contact/tuning';
import { createIsland, decodeIsland, isDebris, type AdvanceReport, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { cloneVessel, computeMassProps, type Vessel } from '@/sim/vessel';
import { combinedMomentum, momentumOf, type Momentum } from '@/sim/vessel/dock';
import { singleCraftVesselId } from '@/sim/vessel/ids';
import { weldDebris } from '@/sim/vessel/weld';
import { input, islandAt, loadLibrary, orbiter, PILOT, protect as protectMember, replicaAgrees, setup, TICK0, type Setup } from '../sim-island/helpers';

/** The same rules with nothing to weld for: the vessel budget and the pair budget out of reach (the island that welds nothing). */
const unwelded = (d: IslandDeps): IslandDeps => ({ ...d, rules: { ...d.rules, docking: { ...d.rules.docking, islandVesselBudget: 1e9 }, contact: { ...d.rules.contact, contactPairBudget: 1e9 } } });

const EARTH_MU = 3.986004418e14;
const LEO = 6_371_000 + 400_000;
const SPEED = Math.sqrt(EARTH_MU / LEO);
const FRAGMENT_MERGE_MASS = contactTuning(DEFAULT_UNIVERSE_RULES).fragmentMergeMass;

let s: Setup;
/**
 * Pieces the stack sheds when it is staged, debris with a lineage: `pieces`, the ones a weld may absorb (at most
 * the rules' `fragmentMergeMass`: an apex cover of 60 kg, four fairing panels of 1.5 t, an escape tower of 3.8 t),
 * lightest first; `heavy`, the lightest of the others (a capsule adapter of 12 t).
 */
let pieces: Vessel[];
let heavy: Vessel;
beforeAll(async () => {
  s = setup(await loadLibrary());
  const island = islandAt(s, 'earth');
  island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, LEO), { pilot: PILOT, attended: true });
  for (let press = 0; press < 9; press++) {
    island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
    for (let i = 0; i < 70; i++) island.step();
  }
  const all = island.members
    .map((m) => m.vessel)
    .filter((v) => v.crafts[0]!.parent !== null && isDebris(v) && v.hold === null)
    .map((v) => cloneVessel(v))
    .sort((a, b) => a.mp.mass - b.mp.mass);
  pieces = all.filter((v) => v.mp.mass <= FRAGMENT_MERGE_MASS);
  heavy = all.find((v) => v.mp.mass > FRAGMENT_MERGE_MASS)!;
});

/** A copy of a piece as the piece of another wreck: its own craft and vessel ids, at a place and a velocity relative to the orbit's point. */
function debris(piece: Vessel, wreck: string, at: Vec3, dv: Vec3 = v3.zero(), spin: Vec3 = v3.zero()): Vessel {
  const v = cloneVessel(piece);
  const craft = v.crafts[0]!;
  craft.parent = wreck;
  craft.craftId = `${wreck}.${craft.root}`;
  v.id = singleCraftVesselId(craft);
  v.r = v3.add({ x: LEO, y: 0, z: 0 }, at);
  v.v = v3.add({ x: 0, y: SPEED, z: 0 }, dv);
  v.w = v3.clone(spin);
  v.hold = null;
  v.surface = 'none';
  computeMassProps(v);
  return v;
}

const rel = (a: number, b: number): number => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);

describe('the weld of free debris', () => {
  it('two pieces with a relative velocity and their own spins become one: mass, centre of mass, linear and angular momentum of the pair, every part where it stood, a colliding instance id renamed', () => {
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    expect(heavy.mp.mass).toBeGreaterThan(FRAGMENT_MERGE_MASS);
    const light = pieces[0]!;
    const a = debris(heavy, 'wreck-a', { x: 0, y: 0, z: 0 }, { x: 0.2, y: -0.1, z: 0.05 }, { x: 0.02, y: -0.05, z: 0.01 });
    const b = debris(light, 'wreck-b', { x: 6, y: -3, z: 2 }, { x: -1.5, y: 0.7, z: 0.4 }, { x: -0.3, y: 0.1, z: 0.2 });
    b.q = quat.normalize({ x: 0.3, y: -0.2, z: 0.5, w: 0.78 });
    // A third: the same piece again, so that every instance id of it is one the base has.
    const c = debris(heavy, 'wreck-c', { x: -4, y: 5, z: -1 }, { x: 0.3, y: 0.3, z: -0.2 }, { x: 0.1, y: 0.1, z: -0.1 });
    const before: Momentum = combinedMomentum([momentumOf(a), momentumOf(b), momentumOf(c)]);
    const where = (v: Vessel): Vec3[] => v.parts.map((p) => v3.add(v.r, quat.rotate(v.q, p.pos)));
    const stood = [...where(a), ...where(b), ...where(c)];
    const count = a.parts.length + b.parts.length + c.parts.length;
    const first = weldDebris(a, b);
    const second = weldDebris(a, c);
    expect(first.craftId).toBe(`wreck-b.${light.crafts[0]!.root}`);
    expect(first.parent).toBe('wreck-b');
    expect(second.renamed.length).toBe(heavy.parts.length);
    expect(b.parts).toHaveLength(0);
    expect(a.parts).toHaveLength(count);
    expect(a.crafts).toHaveLength(1);
    expect(new Set(a.parts.map((p) => p.instanceId)).size).toBe(count);
    // Every parent stands before its child, and every part is of the one craft.
    a.parts.forEach((p, i) => {
      expect(p.parent).toBeLessThan(i);
      expect(p.craft).toBe(0);
    });
    const after = momentumOf(a);
    expect(rel(after.mass, before.mass)).toBeLessThan(1e-14);
    expect(v3.dist(after.com, before.com)).toBeLessThan(1e-8);
    expect(v3.dist(after.linear, before.linear) / v3.len(before.linear)).toBeLessThan(1e-14);
    expect(v3.dist(after.angular, before.angular) / v3.len(before.angular)).toBeLessThan(1e-9);
    const now = where(a);
    let moved = 0;
    for (let i = 0; i < count; i++) moved = Math.max(moved, v3.dist(now[i]!, stood[i]!));
    expect(moved).toBeLessThan(1e-8);
    console.log(`the weld: ${count} parts of three pieces in one; mass ${after.mass.toFixed(1)} kg; linear momentum to ${(v3.dist(after.linear, before.linear) / v3.len(before.linear)).toExponential(1)}, angular to ${(v3.dist(after.angular, before.angular) / v3.len(before.angular)).toExponential(1)} relative; the parts within ${moved.toExponential(1)} m of where they stood`);
  });

  it('refuses what is not free debris of one craft each', () => {
    const a = debris(pieces[0]!, 'wreck-a', v3.zero());
    const b = debris(pieces[0]!, 'wreck-b', { x: 3, y: 0, z: 0 });
    b.hold = holdHere('asleep');
    expect(() => weldDebris(a, b)).toThrow(/free debris/);
    expect(() => weldDebris(a, a)).toThrow(/itself/);
  });
});

describe('fragment merging in an island over its vessel budget', () => {
  const BUDGET = 6;
  const deps = (): IslandDeps => ({ ...s.deps, rules: { ...DEFAULT_UNIVERSE_RULES, docking: { ...DEFAULT_UNIVERSE_RULES.docking, islandVesselBudget: BUDGET } } });

  /**
   * The members of the scene, sixteen: the piloted capsule, a craft that was launched as one and is a wreck, a
   * piece of 12 t (too heavy to be absorbed; it may take others), twelve light pieces within reach of each
   * other, one light piece 400 m off.
   */
  const COUNT = 16;
  function members(): { vessel: Vessel; pilot?: string }[] {
    const light = pieces[0]!;
    const out: { vessel: Vessel; pilot?: string }[] = [{ vessel: orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -40, z: 0 }), pilot: PILOT }];
    const hulk = debris(light, 'hulk', { x: 0, y: 12, z: 6 });
    hulk.crafts[0]!.parent = null;
    hulk.crafts[0]!.craftId = 'hulk';
    hulk.id = 'hulk';
    out.push({ vessel: hulk });
    out.push({ vessel: debris(heavy, 'wreck-heavy', { x: 14, y: 9, z: 0 }) });
    const rng = new Prng(7);
    // (The two lightest kinds of piece, an apex cover of 60 kg and a fairing panel of 1.5 t: twelve of them are 9.4 t, and no
    // object they make on the way is above the mass threshold before it is the last.)
    for (let k = 0; k < 12; k++) {
      const at = { x: 4 * (k % 3), y: 6 * Math.floor(k / 3), z: 3 * (k % 2) };
      out.push({ vessel: debris(pieces[k % 2]!, `wreck-${String(k).padStart(2, '0')}`, at, { x: 0.4 * (rng.next() - 0.5), y: 0.4 * (rng.next() - 0.5), z: 0.4 * (rng.next() - 0.5) }, { x: 0.1 * (rng.next() - 0.5), y: 0.1 * (rng.next() - 0.5), z: 0 }) });
    }
    out.push({ vessel: debris(light, 'wreck-far', { x: 0, y: 400, z: 0 }) });
    return out;
  }

  function build(order: (n: number) => number[] = (n) => [...Array(n).keys()], protect: string[] = [], d: IslandDeps = deps()): Island {
    const island = createIsland(d, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    island.recordOps = true;
    const all = members();
    for (const i of order(all.length)) island.add(all[i]!.vessel, all[i]!.pilot ? { pilot: all[i]!.pilot, attended: true } : {});
    for (const id of protect) protectMember(island, id);
    return island;
  }

  /** Mass, linear momentum and angular momentum about the orbit's point of the members that are debris. */
  function debrisTotals(island: Island): { mass: number; linear: Vec3; angular: Vec3; count: number } {
    const origin = { x: LEO, y: 0, z: 0 };
    let mass = 0;
    let linear = v3.zero();
    let angular = v3.zero();
    let count = 0;
    for (const m of island.members) {
      if (m.pilot !== null) continue;
      const p = momentumOf(m.vessel);
      mass += p.mass;
      linear = v3.add(linear, p.linear);
      angular = v3.add(angular, v3.add(p.angular, v3.cross(v3.sub(p.com, origin), p.linear)));
      count++;
    }
    return { mass, linear, angular, count };
  }

  const toControlTick = (island: Island): AdvanceReport[] => {
    const out: AdvanceReport[] = [];
    do out.push(island.step());
    while (island.tick % 4 !== 0);
    return out;
  };

  it('welds debris down to the budget at the first control tick, lightest into nearest: never the piloted craft, a launched craft, a protected piece or a piece out of reach; the lineage, the event and the two operations of every weld; mass and momentum as in the island that welds nothing', () => {
    const island = build((n) => [...Array(n).keys()], ['wreck-03~' + pieces[3 % 2]!.crafts[0]!.root]);
    const kept = island.members.find((m) => m.vessel.id.startsWith('wreck-03~'))!.vessel.id;
    // The same island with nothing to weld for (review 2's protection cap: protecting every piece, as this did, is refused
    // past the contact pair budget): it welds nothing, and is what the debris would be.
    const plain = build(undefined, [], unwelded(deps()));
    expect(island.members).toHaveLength(COUNT);
    const reports = toControlTick(island);
    toControlTick(plain);
    expect(plain.members).toHaveLength(COUNT);
    const merged = reports.flatMap((r) => r.merged ?? []);
    // Sixteen members, a budget of six: ten welds would do; the twelve light pieces less the protected one can make eleven.
    expect(island.members).toHaveLength(BUDGET);
    expect(merged).toHaveLength(COUNT - BUDGET);
    const ids = island.members.map((m) => m.vessel.id);
    for (const id of ['alpha', 'hulk', kept]) expect(ids).toContain(id);
    expect(ids.some((id) => id.startsWith('wreck-far~'))).toBe(true);
    // No piece above the mass threshold was absorbed (the 12 t piece is a member still, with or without others' parts).
    expect(merged.every((m) => m.mass <= FRAGMENT_MERGE_MASS)).toBe(true);
    expect(ids.some((id) => id.startsWith('wreck-heavy~'))).toBe(true);
    // The protected piece took no part either.
    expect(island.member(kept)!.vessel.parts.length).toBe(plain.member(kept)!.vessel.parts.length);
    expect(merged.every((m) => m.vesselId !== kept && m.intoVesselId !== kept && m.parent !== null && m.craftId.startsWith('wreck-'))).toBe(true);
    // What every pilot is told, and what a replica is sent, of each weld.
    const events = reports.flatMap((r) => r.events).filter((e) => e.type === 'vesselRemoved');
    expect(events.map((e) => e.vesselId)).toEqual(merged.map((m) => m.vesselId));
    expect(events.every((e) => e.type === 'vesselRemoved' && e.reason === 'limit')).toBe(true);
    const ops = reports.flatMap((r) => r.ops);
    expect(ops.filter((o) => o.body.op === 'remove').map((o) => o.vesselId)).toEqual(merged.map((m) => m.vesselId));
    expect(ops.filter((o) => o.body.op === 'replace').map((o) => o.vesselId)).toEqual(merged.map((m) => m.intoVesselId));
    expect(reports.flatMap((r) => r.departures).map((d) => `${d.vesselId} ${d.reason} ${d.vessel.parts.length}`)).toEqual(merged.map((m) => `${m.vesselId} removed ${m.parts}`));
    // Mass and momentum of the debris: the island that welded nothing has the same.
    const a = debrisTotals(island);
    const b = debrisTotals(plain);
    expect(a.count).toBe(BUDGET - 1);
    expect(rel(a.mass, b.mass)).toBeLessThan(1e-13);
    expect(v3.dist(a.linear, b.linear) / v3.len(b.linear)).toBeLessThan(1e-13);
    expect(v3.dist(a.angular, b.angular) / v3.len(b.angular)).toBeLessThan(1e-9);
    // At the budget nothing more is welded.
    const later = toControlTick(island);
    expect(later.flatMap((r) => r.merged ?? [])).toEqual([]);
    const bytes = ops.filter((o) => o.body.op === 'replace').reduce((n, o) => n + (o.body.op === 'replace' ? o.body.vessel.bytes.length : 0), 0);
    console.log(`fragment merging, ${COUNT} members over a budget of ${BUDGET}: ${merged.length} welds at the first control tick (${merged.map((m) => `${m.parts}p ${m.mass.toFixed(0)}kg`).join(', ')}); the merged objects ${island.members.filter((m) => m.vessel.parts.length > 3 && m.pilot === null).map((m) => `${m.vessel.parts.length} parts`).join(', ')}; ${bytes} B of replaced vessels for a replica`);
  });

  it('is the same island whatever order its members were put in, and again from the same calls', () => {
    const a = build();
    const b = build((n) => [...Array(n).keys()].reverse());
    const c = build();
    for (const island of [a, b, c]) for (let i = 0; i < 12; i++) island.step();
    expect(b.hash()).toBe(a.hash());
    expect(c.hash()).toBe(a.hash());
    expect(a.members).toHaveLength(BUDGET);
  });

  it('a replica that is sent the operations holds the server\'s hash at the control tick of the welds, and is the server by the law of a contact\'s outcomes after (the pieces drift into each other)', () => {
    const server = build();
    const replica = decodeIsland(deps(), server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let welds = 0;
    let exact = 0;
    for (let i = 0; i < 40; i++) {
      const report = server.step();
      for (const op of report.ops) pending.push(op);
      replica.step();
      while (pending.length > 0 && pending[0]!.tick <= replica.tick) replica.applyReported(pending.shift()!);
      if (report.merged) {
        welds += report.merged.length;
        expect(replica.hash(), `the control tick of the welds, +${i}`).toBe(server.hash());
      }
      if (server.tick % 4 !== 0) continue;
      expect(replicaAgrees(server, replica), `control tick +${i}`).toBeNull();
      if (replica.hash() === server.hash()) exact++;
    }
    expect(exact).toBeGreaterThan(4);
    expect(welds).toBe(COUNT - BUDGET);
    expect(replica.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    // The replica welds nothing by itself: over the budget it waits for the server's word.
    const alone = decodeIsland(deps(), build().encode(), { mode: 'predict' });
    for (let i = 0; i < 12; i++) alone.step();
    expect(alone.members).toHaveLength(COUNT);
  });
});

describe('200 members', () => {
  it('a cloud of 200 pieces beside a piloted craft: the first control tick welds it down to the budget of 64; the cost of a step before and after', () => {
    const cloud = (island: Island): void => {
      island.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -60, z: 0 }), { pilot: PILOT, attended: true });
      const rng = new Prng(2026);
      for (let k = 0; k < 200; k++) {
        // A lattice 8 m apart, ten by ten by two, each piece with up to 0.3 m/s of its own.
        const at = { x: 8 * (k % 10), y: 8 * (Math.floor(k / 10) % 10), z: 8 * Math.floor(k / 100) };
        island.add(debris(pieces[k % pieces.length]!, `wreck-${String(k).padStart(3, '0')}`, at, { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) }, { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) }));
      }
    };
    const island = createIsland(s.deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    island.recordOps = true;
    cloud(island);
    // (The island that welds nothing: nothing to weld for. Protecting every piece is refused past the contact pair budget.)
    const plain = createIsland(unwelded(s.deps), { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    cloud(plain);
    expect(island.members).toHaveLength(201);
    const us = (fn: () => void): number => {
      const t0 = process.hrtime.bigint();
      fn();
      return Number(process.hrtime.bigint() - t0) / 1000;
    };
    const median = (xs: number[]): number => xs.slice().sort((a, b) => a - b)[xs.length >> 1]!;
    // The steps to the first control tick: the last of them welds.
    let merged = 0;
    let weldTick = 0;
    let bytes = 0;
    while (island.tick % 4 !== 0 || merged === 0) {
      let report: AdvanceReport | null = null;
      const t = us(() => {
        report = island.step();
      });
      const r = report as AdvanceReport | null;
      if (r?.merged) {
        merged += r.merged.length;
        weldTick = t;
        for (const o of r.ops) if (o.body.op === 'replace') bytes += o.body.vessel.bytes.length;
      }
      if (island.tick - TICK0 > 8) break;
    }
    expect(island.members).toHaveLength(64);
    expect(merged).toBe(201 - 64);
    expect(island.member('alpha')).not.toBeNull();
    for (let i = 0; i < 9; i++) plain.step();
    expect(plain.members).toHaveLength(201);
    // The cost of a step, each island alone, the same ticks.
    const before: number[] = [];
    const after: number[] = [];
    for (let i = 0; i < 120; i++) {
      before.push(us(() => void plain.step()));
      after.push(us(() => void island.step()));
    }
    expect(island.members).toHaveLength(64);
    const parts = island.members.map((m) => m.vessel.parts.length).sort((a, b) => b - a);
    console.log(`200 pieces and a piloted craft: ${merged} welds at the first control tick (that step ${(weldTick / 1000).toFixed(1)} ms; ${bytes} B of replaced vessels for a replica); 64 members after, the largest of ${parts[0]}, ${parts[1]} and ${parts[2]} parts; a step ${median(before).toFixed(0)} us with 201 members and no weld, ${median(after).toFixed(0)} us with the 64`);
    expect(median(after)).toBeLessThan(median(before));
  }, 300_000);
});
