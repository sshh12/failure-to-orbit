/**
 * CARGO STACKS. What is put down on a deck, on the ground or on other cargo stays where it was put, comes to rest with
 * all that leans on it, and gets up again when what carried it goes.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { utOfTick } from '@/sim/clock';
import { decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { islandAt, loadLibrary, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { box, DECK_TOP, floatingHull, heldHull, leanOf, seenFrom, stackOn, yardSetup } from './stacks';

let s: Setup;
beforeAll(async () => {
  s = yardSetup(await loadLibrary(), { crate: { mass: 1250, size: [2.5, 2.5, 1] }, pallet: { mass: 125, size: [15, 15, 1] }, block: { mass: 1e7, size: [15, 15, 15] } });
});

const FOUR = ['container', 'container', 'container', 'container'];
const run = (island: Island, seconds: number): void => {
  for (let i = 0; i < seconds * 120; i++) island.step();
};
const asleep = (island: Island, ids: readonly string[]): boolean => ids.every((id) => island.member(id)!.vessel.hold === 'asleep');
/** The stack stands: every box at its height over the deck and over the point it was put at, upright, within 5 mm. */
function stands(island: Island, ids: readonly string[], base = 'hull', top = DECK_TOP, height = 2.5): void {
  ids.forEach((id, k) => {
    const at = seenFrom(island, base, id);
    expect(Math.abs(at.z - (top + (k + 0.5) * height)), `${id} height ${at.z}`).toBeLessThan(0.005);
    expect(Math.hypot(at.x, at.y), `${id} beside its place`).toBeLessThan(0.005);
    expect(leanOf(island, base, id), `${id} leans`).toBeLessThan(0.001);
  });
}

describe('four containers one on another', () => {
  for (const body of ['moon', 'earth']) {
    it(`on a held deck, ${body}: they stand, and fall asleep from the bottom up`, () => {
      const island = heldHull(s, body);
      const ids = stackOn(s, body, island, FOUR);
      for (let i = 0; i < 5 * 120; i++) {
        island.step();
        // (Nothing sleeps on what is awake.)
        const holds = ids.map((id) => island.member(id)!.vessel.hold);
        expect(holds.indexOf(null) >= 0 && holds.lastIndexOf('asleep') > holds.indexOf(null), `+${i}: ${holds.join()}`).toBe(false);
      }
      expect(asleep(island, ids)).toBe(true);
      stands(island, ids);
    });

    it(`on the ground, ${body}: they stand and fall asleep`, () => {
      const land = { ...s, deps: { ...s.deps, terrain: setup(s.defs).deps.terrain } };
      const island = islandAt(land, body);
      const ids = FOUR.map((kind, k) => {
        island.add(box(land, body, kind, `s${k}`, 1.25 + 0.17 + k * 2.52));
        return `s${k}`;
      });
      run(island, 6);
      expect(asleep(island, ids)).toBe(true);
      stands(island, ids, 's0', -1.25);
    });
  }

  it('on a hull afloat in the swell: they stay put, awake (what they stand on moves)', () => {
    const island = floatingHull(s, 20);
    const ids = stackOn(s, 'earth', island, FOUR);
    run(island, 10);
    expect(ids.some((id) => island.member(id)!.vessel.hold !== null)).toBe(false);
    stands(island, ids);
  });

  it('when the lowest is taken away the others get up in that tick, come down and sleep again; a replica is told', () => {
    const server = heldHull(s, 'moon');
    const ids = stackOn(s, 'moon', server, FOUR);
    run(server, 5);
    expect(asleep(server, ids)).toBe(true);
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const left = ids.slice(1);
    server.remove('s0');
    replica.remove('s0');
    for (const id of left) expect(server.member(id)!.vessel.hold, id).toBeNull();
    const pending: AppliedOp[] = [];
    const told = new Set<string>();
    for (let i = 0; i < 10 * 120; i++) for (const o of stepBoth(server, replica, pending).server.ops) if (o.body.op === 'outcome' && o.body.outcomes.includes('awake')) told.add(o.vesselId);
    expect([...told].sort()).toEqual(left);
    expect(asleep(server, left)).toBe(true);
    // One on another again, a container lower (having dropped 2.5 m they need not lie as square as they were).
    left.forEach((id, k) => expect(Math.abs(seenFrom(server, 'hull', id).z - (DECK_TOP + (k + 0.5) * 2.5)), id).toBeLessThan(0.01));
    expect(asleep(replica, left)).toBe(true);
  });

  it('an island restored while they settle goes on as the one that was never encoded', () => {
    const island = heldHull(s, 'earth');
    const ids = stackOn(s, 'earth', island, FOUR);
    run(island, 1);
    expect((island as IslandImpl).contactMemory().length).toBeGreaterThanOrEqual(4);
    const copy = decodeIsland(s.deps, island.encode());
    expect(copy.hash()).toBe(island.hash());
    for (let i = 0; i < 4 * 120; i++) {
      island.step();
      copy.step();
      if (i % 20 === 0) expect(copy.hash(), `${utOfTick(island.tick)}`).toBe(island.hash());
    }
    expect(asleep(copy, ids)).toBe(true);
    expect(copy.hash()).toBe(island.hash());
  });
});

describe('80,000 to 1', () => {
  it('a crate of 1,250 kg lies still on a 100,000 t hull', () => {
    const island = floatingHull(s, 20);
    const ids = stackOn(s, 'earth', island, ['crate']);
    run(island, 10);
    stands(island, ids, 'hull', DECK_TOP, 1);
  });

  for (const ground of ['held', 'afloat'] as const) {
    it(`a block of 10,000 t on a pallet of 125 kg does not sink through it, on a deck that is ${ground}`, () => {
      const island = ground === 'held' ? heldHull(s, 'earth') : floatingHull(s, 20);
      const [pallet, block] = stackOn(s, 'earth', island, ['pallet', 'block']) as [string, string];
      run(island, 8);
      expect(Math.abs(seenFrom(island, 'hull', pallet).z - (DECK_TOP + 0.5))).toBeLessThan(0.01);
      expect(Math.abs(seenFrom(island, 'hull', block).z - (DECK_TOP + 8.5))).toBeLessThan(0.02);
      expect(leanOf(island, 'hull', block)).toBeLessThan(0.002);
    });
  }
});

describe('what a pile tells', () => {
  it('boxes that tumble over each other tell a collision of a pair about once a second, not at every bounce', () => {
    const island = heldHull(s, 'moon');
    const ids = stackOn(s, 'moon', island, FOUR);
    // Let go askew: they fall over each other.
    ids.forEach((id, k) => {
      const v = island.member(id)!.vessel;
      v.w = { x: 0.6 + 0.2 * k, y: 0.3 * k, z: 0 };
      v.r = { x: v.r.x + 2 * k, y: v.r.y + 0.6 * (k % 2), z: v.r.z };
    });
    const told = new Map<string, number>();
    const SECONDS = 15;
    for (let i = 0; i < SECONDS * 120; i++) {
      for (const e of island.step().events) {
        if (e.type !== 'collision') continue;
        expect(e.partsDestroyed).toEqual([]);
        const pair = `${e.vesselId} ${e.otherVesselId}`;
        told.set(pair, (told.get(pair) ?? 0) + 1);
      }
    }
    expect(told.size).toBeGreaterThan(4);
    for (const [pair, n] of told) expect(n, pair).toBeLessThanOrEqual(SECONDS);
    run(island, 20);
    expect(asleep(island, ids)).toBe(true);
  });
});
