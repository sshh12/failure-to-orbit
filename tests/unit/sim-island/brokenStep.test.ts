/** One number of a ship that is none must not take the server, the ship or its neighbours with it: the ship stands where its orbit has it. */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { invalidateStructure } from '@/sim/vessel/structure';
import { applyStamped, input, islandAt, loadLibrary, orbiter, PILOT, replicaAgrees, setup, controls, type Setup } from './helpers';

/** The stages gone that leave a ship with an engine and propellant. */
const FERRY = 4;

describe('a ship whose step comes to numbers no ship can have', () => {
  let s: Setup;
  let mu: number;
  let leo: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    leo = s.system.body('earth').radius + 400_000;
  });

  const pair = (): Island => {
    const island = islandAt(s, 'earth');
    island.recordOps = true;
    island.add(orbiter(s.defs, 'ann', FERRY, mu, leo), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'bob', FERRY, mu, leo, { x: 0, y: 60, z: 0 }), { attended: true });
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'ann', controls: controls({ roll: 0.2 }), sasHold: null }));
    for (let k = 0; k < 40; k++) island.step();
    return island;
  };

  const spoilt: [string, (v: Vessel) => void, string[]][] = [
    ['its speed is no number', (v) => void (v.v.x = NaN), ['v.x']],
    ['its attitude is no number', (v) => void (v.q.w = NaN), ['q.w']],
    ['it is faster than light', (v) => void (v.v.y = 1e12), []],
    [
      'what is left in a tank is no number',
      (v) => {
        v.parts.find((p) => p.resources.length > 0)!.resources[0] = NaN;
        invalidateStructure(v);
      },
      [expect.stringMatching(/^parts\..+\.resources\.0$/) as string],
    ],
  ];
  it.each(spoilt)('stays on its orbit beside its neighbour and is told of once: %s', (_what, spoil, named) => {
    const island = pair();
    const whole = pair();
    const page = decodeIsland(s.deps, island.encode(), { mode: 'predict' });
    const at = island.tick;
    spoil(island.member('ann')!.vessel);
    const told = [];
    const pending: AppliedOp[] = [];
    for (let k = 0; k < 120; k++) {
      const report = island.step();
      whole.step();
      told.push(...(report.broken ?? []));
      pending.push(...report.ops);
      applyStamped(page, pending);
      page.step();
      applyStamped(page, pending);
    }
    expect(told).toEqual([{ vesselId: 'ann', tick: expect.any(Number) as number, what: named }]);
    expect(told[0]!.tick - at).toBeLessThan(2);
    for (const id of ['ann', 'bob']) {
      expect(v3.dist(island.stateOf(id)!.r, whole.stateOf(id)!.r), id).toBeLessThan(0.05);
      expect(v3.dist(island.stateOf(id)!.v, whole.stateOf(id)!.v), id).toBeLessThan(0.05);
      expect(island.member(id)!.vessel.parts).toHaveLength(whole.member(id)!.vessel.parts.length);
    }
    expect(replicaAgrees(island, page)).toBeNull();
  });
});
