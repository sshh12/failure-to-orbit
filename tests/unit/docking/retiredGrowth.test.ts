/**
 * THE IDENTITY IS BOUNDED BY THE PARTS ALIVE, NOT BY THE ISLAND'S LIFE (a part's origin and count, src/sim/vessel/ident.ts).
 * A wreck of two pieces of one lineage under a vessel budget of one (the cover is welded into the tower at every control
 * tick), the cover's part broken off again after each weld - its next count, `<cover>~<n>` - N times; then the two pieces
 * leave. After every weld the island's blob is the same size whatever N but for the digits of the count, the id made is
 * never one that ended, and when the pieces have left the island's bytes are what an island that never held them has at
 * that tick.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { createIsland, type AdvanceReport, type Island, type IslandDeps, type IslandOp } from '@/sim/island';
import { rootedOf, vesselClearance, type Vessel } from '@/sim/vessel';
import { loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { debrisOf, shedPieces, wreckRules } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

describe('the identity of an island\'s pieces, bounded', () => {
  it("a piece welded and broken off again N times: the island's blob is the same size after every weld but for the count's digits; the ids made never one that ended; the pieces gone, the island's bytes are those of an island that never held them", () => {
    const rules: UniverseRules = wreckRules({}, { islandVesselBudget: 1 });
    const deps: IslandDeps = { ...s.deps, rules };
    const island = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    island.recordOps = true;
    const before = island.encode({ names: false });
    const tower = debrisOf(pieces.find((p) => p.mp.mass > 3000 && p.mp.mass <= 5000)!, 'alpha', v3.zero());
    const cover = debrisOf(pieces[0]!, 'alpha', { x: 30, y: 0, z: 0 });
    cover.r.x -= vesselClearance(tower, cover) - 1;
    island.add(tower);
    island.add(cover);
    const coverId = cover.id;
    const coverRoot = cover.crafts[0]!.root;
    const toControlTick = (i: Island): AdvanceReport[] => {
      const reports: AdvanceReport[] = [];
      do reports.push(i.step());
      while (i.tick % 4 !== 0);
      return reports;
    };
    const countIn = (vesselId: string): number => {
      const v = island.member(vesselId)!.vessel;
      return rootedOf(v, v.parts.find((p) => p.instanceId === coverRoot)!);
    };
    const rows: string[] = [];
    const sizes: number[] = [];
    const ended = new Set<string>();
    let id = coverId;
    for (let n = 1; n <= 32; n++) {
      // THE WELD: the cover (under its n-th id) into the tower (two members over a budget of one).
      const welds = toControlTick(island).flatMap((r) => r.merged ?? []);
      expect(welds.map((w) => w.vesselId), `weld ${n}`).toEqual([id]);
      ended.add(id);
      // The cover's part in the tower, with its count: n pieces rooted.
      expect(countIn(tower.id), `after weld ${n}`).toBe(n);
      const blob = island.encode({ names: false }).length;
      sizes.push(blob);
      if ([1, 2, 4, 8, 16, 32].includes(n)) rows.push(`N ${n}: the island's blob ${blob} B (${blob - sizes[0]!} B since the first weld)`);
      // THE BREAK: the cover's part leaves the tower again, its next count.
      id = `${coverId}~${n + 1}`;
      expect(ended.has(id)).toBe(false);
      const welded = island.member(tower.id)!;
      const op: IslandOp = { op: 'split', slot: welded.slot, cutJoints: [welded.vessel.parts.findIndex((p) => p.instanceId === coverRoot)], newVesselIds: [id] };
      island.applyOp(op);
      expect(island.member(id), `the break ${n}`).not.toBeNull();
      expect(countIn(id)).toBe(n + 1);
      expect(island.member(id)!.vessel.crafts.map((c) => c.craftId)).toEqual([`alpha.alpha@${coverRoot}@${n + 1}`]);
    }
    console.log(`THE IDENTITY, BOUNDED (one weld and one break a control tick, a cover's id ${coverId.length} characters):\n  ${rows.join('\n  ')}\n  every weld: ${sizes.join(' ')}`);
    // THE BOUND: the blob does not grow with N. What differs from weld to weld is the state's own (a float the codec writes
    // by a tag of its own - an infinity, a zero - is shorter than one written whole), never a byte a weld: the count is one
    // byte up to 127.
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(16);
    expect(sizes[31]! - sizes[0]!).toBeLessThan(19);
    // THE PIECES LEAVE: the island's bytes are what they were before the pile came, but for its tick - those of an island that
    // never held them, made at the tick it stands at - to the byte.
    island.remove(tower.id, 'left');
    island.remove(id, 'left');
    const never = createIsland(deps, { id: 'i-1', tick: island.tick, bodyId: 'earth' });
    expect(island.encode({ names: false })).toEqual(never.encode({ names: false }));
    expect(island.encode({ names: false }).length).toBe(before.length);
    expect(island.idGuard).toBe(0);
  });
});
