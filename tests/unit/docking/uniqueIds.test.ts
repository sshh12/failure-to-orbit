/**
 * VESSEL AND CRAFT IDS UNIQUE BY CONSTRUCTION (the design docs/requests/contact-docking-14.design.md
 * section 6; src/sim/vessel/ident.ts). REVIEW 3's FINDING 1 AND THE DESIGN'S WAYS AS CASES OF THE PACKAGE:
 *  - the reviewer's `p-ids` I1, I2, I3 (another wreck's cover welded into a tower and cut off, the tower's own cover in another
 *    island, destroyed, or a member), the designer's `d-names` N2 (two wrecks' covers through one tower), N3 (a counted
 *    generation after a destruction), N4 (the root's name taken by another wreck's root) and way 5 (a `+2` name twice) - made
 *    by the island's own operations (a weld is a `remove` and a `replace` with the welded vessel's bytes; a cut a `split`
 *    stating the ids the vessel package makes), each given to a replica of the island too;
 *  - the reviewer's `p-ids2` (the shared pile with the panel of another wreck), flown by the island's own rules;
 *  - THE GOLDEN FLIGHT'S KIND: every vessel of the ten stage events of the mission stack (the launch clamps' cut and weld among
 *    them, S7) states nothing of its identity - its bytes are what they were.
 * Ids are held as THE LAW: no vessel id and no craft id named two craft; `Island.idGuard` 0.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { createIsland, decodeIsland, type AdvanceReport, type Island, type IslandDeps, type IslandOp } from '@/sim/island';
import { cloneVessel, encodeVessel, identStated, separateVessel, type StepContext, type Vessel } from '@/sim/vessel';
import { weldDebris } from '@/sim/vessel/weld';
import { blob, loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { controls, loadLibrary as loadVesselLibrary, runAll } from '../sim-vessel/helpers';
import { stageScenario } from '../sim-vessel/scenarios';
import { stagingScene } from './roundTrip';
import { debrisOf, islandOf, pileTheWeldRuleTakes, shedPieces, wreckRules } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
let tower: Vessel;
let cover: Vessel;
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
  cover = pieces[0]!;
  tower = pieces.find((p) => p.mp.mass > 3000 && p.mp.mass <= 5000)!;
});

const deps = (): IslandDeps => ({ ...s.deps, rules: wreckRules({}, { islandVesselBudget: 64 }) });
const ctx = (): StepContext => ({ ut: 0, env: null, instant: false, events: [], spawned: [] });

/** An island (and a replica of it, given every operation the island reports) with the pieces of the named wrecks, each 300 m from the last. */
function islands(members: readonly [Vessel, string][]): { i: Island; r: Island } {
  const i = createIsland(deps(), { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  members.forEach(([piece, wreck], k) => i.add(debrisOf(piece, wreck, { x: 0, y: 300 * k, z: 0 })));
  i.recordOps = true;
  return { i, r: decodeIsland(deps(), i.encode(), { mode: 'predict' }) };
}

/** An operation on the island, and on its replica as a replica takes one: reported, with the island's checksum. */
function op(x: { i: Island; r: Island }, vesselId: string, body: (i: Island) => IslandOp): void {
  const checksum = x.i.applyOp(body(x.i));
  x.r.applyReported({ tick: x.i.tick, vesselId, body: body(x.r), checksum });
}

/** A WELD as the island makes one: `ends` into `base`, on copies (the absorbed piece put beside the base, at rest to it), then a `remove` and a `replace` with the welded vessel's bytes. */
function weld(x: { i: Island; r: Island }, baseId: string, endsId: string): void {
  const base = cloneVessel(x.i.member(baseId)!.vessel);
  const ends = cloneVessel(x.i.member(endsId)!.vessel);
  ends.r = { x: base.r.x + 6, y: base.r.y, z: base.r.z };
  ends.v = { ...base.v };
  ends.q = { ...base.q };
  ends.w = { ...base.w };
  weldDebris(base, ends);
  const bytes = encodeVessel(base, { defsHash: hashLibrary(s.defs) });
  op(x, endsId, (i) => ({ op: 'remove', slot: i.member(endsId)!.slot, reason: 'removed' }));
  op(x, baseId, (i) => ({ op: 'replace', slot: i.member(baseId)!.slot, vessel: blob(bytes) }));
}

/** A CUT: the part `name` of member `id` off its parent, by a `split` stating the ids the vessel package makes (on a copy). Returns them. */
function cut(x: { i: Island; r: Island }, id: string, name: string): string[] {
  const v = x.i.member(id)!.vessel;
  const k = v.parts.findIndex((p) => p.instanceId === name);
  expect(k, `${id} holds ${name}`).toBeGreaterThan(0);
  const ids = separateVessel(cloneVessel(v), [k], [], ctx()).map((p) => p.id);
  op(x, id, (i) => ({ op: 'split', slot: i.member(id)!.slot, cutJoints: [k], newVesselIds: ids }));
  return ids;
}

/** A member gone from both (`reason` 'destroyed' or 'left'). */
const gone = (x: { i: Island; r: Island }, id: string, reason: 'destroyed' | 'left'): void => op(x, id, (i) => ({ op: 'remove', slot: i.member(id)!.slot, reason }));

const craftsOf = (i: Island, id: string): string[] => i.member(id)!.vessel.crafts.map((c) => `${c.craftId} < ${c.parent} @ ${c.root}`);

/** THE LAW over islands: no two vessels share a vessel id or a craft id; the replica is the server to the hash; no guard. */
function lawful(x: { i: Island; r: Island }, also: readonly Island[] = []): void {
  const all = [x.i, ...also].flatMap((i) => i.members.map((m) => m.vessel));
  const ids = all.map((v) => v.id);
  const crafts = all.flatMap((v) => v.crafts.map((c) => c.craftId));
  expect(new Set(ids).size, ids.join(' ')).toBe(ids.length);
  expect(new Set(crafts).size, crafts.join(' ')).toBe(crafts.length);
  expect(x.r.hash()).toBe(x.i.hash());
  for (const i of [x.i, x.r, ...also]) expect(i.idGuard).toBe(0);
}

describe("review 3's finding 1 and the design's ways, by the island's own operations (a replica given every one)", () => {
  it("p-ids I1: alpha's cover lives in another island; beta's cover welded into alpha's tower and cut off is `beta~apex-cover~2` (craft `alpha.beta@apex-cover@2`); alpha's cover then enters this island, the piece the other: four vessels, four ids, four craft ids", () => {
    const x = islands([[tower, 'alpha'], [cover, 'beta']]);
    const other = createIsland(deps(), { id: 'i-2', tick: x.i.tick, bodyId: 'earth' });
    other.add(debrisOf(cover, 'alpha', { x: 0, y: 900, z: 0 }));
    weld(x, 'alpha~les', 'beta~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover')).toEqual(['beta~apex-cover~2']);
    expect(craftsOf(x.i, 'beta~apex-cover~2')).toEqual(['alpha.beta@apex-cover@2 < alpha.les @ apex-cover']);
    lawful(x, [other]);
    // alpha's cover enters this island (by value), the piece the other one: accepted both ways.
    const a = other.remove('alpha~apex-cover', 'left')!;
    x.i.add(cloneVessel(a));
    const piece = x.i.remove('beta~apex-cover~2', 'left')!;
    other.add(cloneVessel(piece));
    const ids = [...x.i.members, ...other.members].map((m) => m.vessel.id).sort();
    expect(ids).toEqual(['alpha~apex-cover', 'alpha~les', 'beta~apex-cover~2']);
    const crafts = [...x.i.members, ...other.members].flatMap((m) => m.vessel.crafts.map((c) => c.craftId));
    expect(new Set(crafts).size).toBe(crafts.length);
  });

  it("p-ids I2 and I3: alpha's cover destroyed first, or a member - the piece is `beta~apex-cover~2` either way (the old island: `alpha~apex-cover`, `alpha~apex-cover~2`)", () => {
    for (const fate of ['destructed', 'a member'] as const) {
      const x = islands([[tower, 'alpha'], [cover, 'beta'], [cover, 'alpha']]);
      if (fate === 'destructed') gone(x, 'alpha~apex-cover', 'destroyed');
      weld(x, 'alpha~les', 'beta~apex-cover');
      expect(cut(x, 'alpha~les', 'apex-cover'), fate).toEqual(['beta~apex-cover~2']);
      lawful(x);
    }
  });

  it("d-names N2: gamma's cover through the same tower after beta's: `gamma~apex-cover~2`, craft `alpha.gamma@apex-cover@2` (the old island: both `alpha~apex-cover`, both craft `alpha.les.apex-cover`)", () => {
    const x = islands([[tower, 'alpha'], [cover, 'beta'], [cover, 'gamma']]);
    weld(x, 'alpha~les', 'beta~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover')).toEqual(['beta~apex-cover~2']);
    weld(x, 'alpha~les', 'gamma~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover')).toEqual(['gamma~apex-cover~2']);
    expect(craftsOf(x.i, 'gamma~apex-cover~2')).toEqual(['alpha.gamma@apex-cover@2 < alpha.les @ apex-cover']);
    lawful(x);
  });

  it("d-names N3: alpha's own cover welded and cut (`alpha~apex-cover~2`, craft `alpha.alpha@apex-cover@2`), that piece destroyed, beta's cover welded and cut: `beta~apex-cover~2` - not the destroyed piece's id", () => {
    const x = islands([[tower, 'alpha'], [cover, 'alpha'], [cover, 'beta']]);
    weld(x, 'alpha~les', 'alpha~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover')).toEqual(['alpha~apex-cover~2']);
    expect(craftsOf(x.i, 'alpha~apex-cover~2')).toEqual(['alpha.alpha@apex-cover@2 < alpha.les @ apex-cover']);
    gone(x, 'alpha~apex-cover~2', 'destroyed');
    weld(x, 'alpha~les', 'beta~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover')).toEqual(['beta~apex-cover~2']);
    lawful(x);
  });

  it("d-names N4: alpha's tower loses its root part; beta's tower welded into it takes the name `les+2` (S6: the base craft's root name is taken); cut, the piece is `beta~les~2` (craft `alpha.beta@les@2`) and the vessel object keeps `alpha~les` and its craft `alpha.les`", () => {
    const x = islands([[tower, 'alpha'], [tower, 'beta']]);
    op(x, 'alpha~les', (i) => ({ op: 'destroy', slot: i.member('alpha~les')!.slot, parts: [0], cause: 'impact' }));
    expect(x.i.member('alpha~les')!.vessel.parts.map((p) => p.instanceId)).toEqual(['les-jettison-motor']);
    weld(x, 'alpha~les', 'beta~les');
    expect(x.i.member('alpha~les')!.vessel.parts.map((p) => p.instanceId)).toEqual(['les-jettison-motor', 'les+2', 'les-jettison-motor+2']);
    expect(cut(x, 'alpha~les', 'les+2')).toEqual(['beta~les~2']);
    expect(craftsOf(x.i, 'beta~les~2')).toEqual(['alpha.beta@les@2 < alpha.les @ les+2']);
    expect(craftsOf(x.i, 'alpha~les')).toEqual(['alpha.les < alpha @ les']);
    lawful(x);
  });

  it("way 5: a `+2` name twice - beta's cover welded into a tower that holds alpha's own (`apex-cover+2`), cut, gone; gamma's the same way: `beta~apex-cover~2`, then `gamma~apex-cover~2`", () => {
    const x = islands([[tower, 'alpha'], [cover, 'alpha'], [cover, 'beta'], [cover, 'gamma']]);
    weld(x, 'alpha~les', 'alpha~apex-cover');
    weld(x, 'alpha~les', 'beta~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover+2')).toEqual(['beta~apex-cover~2']);
    gone(x, 'beta~apex-cover~2', 'left');
    weld(x, 'alpha~les', 'gamma~apex-cover');
    expect(cut(x, 'alpha~les', 'apex-cover+2')).toEqual(['gamma~apex-cover~2']);
    lawful(x);
  });

  it("p-ids2: the shared pile with the panel of ANOTHER wreck, flown by the island's own rules - the re-broken panel is `other~fairing#panel0~2` (the old island: `pile~fairing#panel0`, the id of the pile's own panel)", () => {
    const scene = pileTheWeldRuleTakes(s, pieces);
    for (const m of scene.members) {
      if (m.vessel.id !== 'pile~fairing#panel0') continue;
      const c = m.vessel.crafts[0]!;
      c.parent = 'other';
      c.craftId = `other.${c.root}`;
      m.vessel.id = 'other~fairing#panel0';
    }
    const island = islandOf(s.deps, scene);
    island.recordOps = true;
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (let k = 0; k < scene.ticks; k++) {
      island.step();
      for (const m of island.members) {
        if (m.vessel.crafts.length !== 1) continue;
        const was = seen.get(m.vessel.id);
        if (was !== undefined && was !== m.vessel.crafts[0]!.craftId) twice.push(`${m.vessel.id} at +${k}`);
        seen.set(m.vessel.id, m.vessel.crafts[0]!.craftId);
      }
    }
    expect(seen.has('other~fairing#panel0~2')).toBe(true);
    expect(seen.get('other~fairing#panel0~2')).toBe('pile.other@fairing#panel0@2');
    expect(seen.has('pile~fairing#panel0')).toBe(false);
    expect(twice).toEqual([]);
    expect(island.idGuard).toBe(0);
  });
});

describe("THE GOLDEN FLIGHT'S KIND: a flight without a weld states nothing of any vessel's identity (S7: the launch clamps' cut and weld take back their rise)", () => {
  it('every vessel of the ten stage events of the mission stack states no origin, no count and no solo id - flown on a second after each press', async () => {
    const defs = await loadVesselLibrary();
    for (let index = 0; index < 10; index++) {
      const sc = stageScenario(defs, index);
      runAll(sc.vessels, sc.env, 1, controls({ throttle: sc.throttle }));
      for (const v of sc.vessels) expect(identStated(v), `stage ${index}: ${v.id}`).toBe(false);
    }
  });

  it('LIFT-OFF FROM THE PAD (the clamps let go: their cut and their weld in one stage action) and a staging, the stack coming down on its pad (the round-trip sweep\'s flight, 19 s): no member of the island at any tick states anything of its identity - the launch clamps\' vessel among them', () => {
    const f = stagingScene(s).flight();
    const seen = new Set<string>();
    let last: AdvanceReport | null = null;
    for (let k = 0; k < 19 * 120; k++) {
      f.drive?.(f.island, k, last);
      last = f.island.step();
      for (const m of f.island.members) {
        seen.add(m.vessel.id);
        if (identStated(m.vessel)) throw new Error(`tick +${k}: ${m.vessel.id} states its identity`);
      }
    }
    expect([...seen].some((id) => /clamp/.test(id)), [...seen].join(' ')).toBe(true);
    expect(f.island.idGuard).toBe(0);
  });
});
