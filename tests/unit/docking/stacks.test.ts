/**
 * CARGO STACKS. What is put down on a deck, on the ground or on other cargo stays where it was put, comes to rest with
 * all that leans on it, and gets up again when what carried it goes.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { controls, input, islandAt, loadLibrary, PILOT, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { box, DECK_TOP, floatingHull, heldHull, leanOf, rocketTruck, seenFrom, stackOn, yardSetup } from './stacks';

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  s = yardSetup(defs, { truck: rocketTruck(defs), box: { mass: 2000, size: [2, 2, 1], feet: true }, crate: { mass: 1250, size: [2.5, 2.5, 1] }, pallet: { mass: 125, size: [15, 15, 1] }, block: { mass: 1e7, size: [15, 15, 15] } });
});

const FOUR = ['container', 'container', 'container', 'container'];
const run = (island: Island, seconds: number): void => {
  for (let i = 0; i < seconds * 120; i++) island.step();
};
const asleep = (island: Island, ids: readonly string[]): boolean => ids.every((id) => island.member(id)!.vessel.hold?.kind === 'asleep');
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
        const holds = ids.map((id) => island.member(id)!.vessel.hold?.kind ?? null);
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

  it('on a hull afloat in the swell: they stay put, asleep on the hull, which goes on moving', () => {
    const island = floatingHull(s, 20);
    const ids = stackOn(s, 'earth', island, FOUR);
    run(island, 10);
    expect(asleep(island, ids)).toBe(true);
    expect(island.member('hull')!.vessel.hold).toBeNull();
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
    server.remove('s0', 'removed');
    replica.remove('s0', 'removed');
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
    expect((island as IslandImpl).pass.memory().length).toBeGreaterThanOrEqual(4);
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

describe('cargo asleep on a truck that drives off', () => {
  // (The cargo is stepped after the truck or before it, by the order of their ids; at the Earth's equator the ground is 4 m on when the second is stepped.)
  for (const body of ['moon', 'earth']) {
    for (const [cart, cargo] of [['a-truck', 'z-box'], ['z-truck', 'a-box']] as const) {
      for (const start of ['the stage key', 'the throttle'] as const) {
        it(`${body}, ${cart} under ${cargo}, by ${start}: the cargo falls off and lies on the ground`, () => {
          const land = { ...s, deps: { ...s.deps, terrain: setup(s.defs).deps.terrain } };
          let island = islandAt(land, body);
          island.add(box(land, body, 'truck', cart, 0.47), { pilot: PILOT, attended: true });
          island.add(box(land, body, 'box', cargo, 0.47 + 0.3 + 0.5 + 0.02));
          run(island, 6);
          expect(asleep(island, [cart, cargo])).toBe(true);
          const say = (throttle: number): void => void island.applyInput(input(island.tick, { kind: 'controls', vesselId: cart, controls: controls({ throttle }), sasHold: null }));
          const press = (): void => void island.applyInput(input(island.tick, { kind: 'command', vesselId: cart, command: { kind: 'stage' } }));
          if (start === 'the throttle') {
            press();
            run(island, 6);
            expect(asleep(island, [cart, cargo]), 'lit, at no throttle').toBe(true);
          }
          say(1);
          if (start === 'the stage key') press();
          // (An island read from bytes between the press and the step goes on alike.)
          const copy = decodeIsland(land.deps, island.encode());
          copy.step();
          island.step();
          expect(copy.hash()).toBe(island.hash());
          expect([cart, cargo].map((id) => island.member(id)!.vessel.hold?.kind ?? null)).toEqual([null, null]);
          run(island, 2);
          say(0);
          run(island, 20);
          island = decodeIsland(land.deps, island.encode());
          expect(v3.dist(island.member(cart)!.vessel.r, island.member(cargo)!.vessel.r)).toBeGreaterThan(5);
          const lies = island.member(cargo)!.vessel;
          expect(lies.hold?.kind).toBe('asleep');
          expect(v3.len(lies.r) - s.system.body(body).radius, 'its height over the ground').toBeLessThan(0.8);
        });
      }
    }
  }
});

describe('a pile handed to another holder', () => {
  it('stays asleep, whichever of it goes first, and still knows what it stands on there', () => {
    for (const order of [['s0', 's1', 's2', 's3'], ['s3', 's1', 's0', 's2']]) {
      const from = heldHull(s, 'earth');
      const ids = stackOn(s, 'earth', from, FOUR);
      run(from, 5);
      const to = createIsland(s.deps, { id: 'other', tick: from.tick, bodyId: 'earth', mode: 'authoritative' });
      for (const id of ['hull', ...order]) to.add(from.remove(id, 'left')!);
      run(to, 1);
      expect(asleep(to, ids)).toBe(true);
      to.remove('s1', 'removed');
      expect(ids.filter((id) => id !== 's1').map((id) => to.member(id)!.vessel.hold?.kind ?? null)).toEqual(['asleep', null, null]);
    }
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
