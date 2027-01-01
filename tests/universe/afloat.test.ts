/** WHAT STANDS ON A SHIP AT SEA: it goes where the ship goes, whoever is there to see it, and it has not come to land. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createIsland, type Island } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import type { Vessel } from '@/sim/vessel';
import { Restless } from '@/universe/host/forcedRest';
import { ObjectivesObserver } from '@/universe/objectives';
import { box, DECK_TOP, heldHull, hullOf, rocketTruck, truck, yardSetup } from '../unit/docking/stacks';
import { loadLibrary, type Setup } from '../unit/sim-island/helpers';
import { EPOCH } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import { wireExact } from './replica';

let lib: DefLibrary;
beforeAll(async () => {
  lib = await loadLibrary();
});

/** A hull afloat with an engine that its stage key lights, and a truck asleep on its deck; its pilot is Ann. */
async function atSea(): Promise<{ rg: HostRig; of: (id: string) => Vessel; lies: () => Vec3 }> {
  const { part } = rocketTruck(lib);
  const modules = part!.modules!.map((m) => (m.type === 'engine' ? { ...m, thrustVac: 2e7, thrustSL: 2e7 } : m));
  const resources = part!.resources!.map((r) => ({ ...r, capacity: 5e6 }));
  const hull = { ...hullOf(1e8), part: { modules, resources }, stages: rocketTruck(lib).stages! };
  const y = yardSetup(lib, { hull, truck: truck(lib) });
  const rg = await hostRig(undefined, { terrain: y.deps.terrain }, { defs: y.defs, system: y.system, epochTick: EPOCH });
  const tick = rg.u.liveTick();
  const island = createIsland(y.deps, { id: 'sea', tick: tick - 40 * 120, bodyId: 'earth', mode: 'authoritative' });
  const ship = box(y, 'earth', 'hull', 'hull', 1);
  island.add(ship);
  for (let i = 0; i < 30 * 120; i++) island.step();
  island.add(box(y, 'earth', 'truck', 'truck', DECK_TOP + 1.27, ship));
  for (let i = 0; i < 10 * 120; i++) island.step();
  rg.u.account('ann');
  for (const v of ['truck', 'hull'].map((id) => island.remove(id)!).reverse()) {
    for (const c of v.crafts) c.ownerId = 'ann';
    rg.host.enter(v, 'earth', tick);
  }
  rg.seat('ann', 'hull');
  await rg.fly(8);
  const of = (id: string): Vessel => rg.host.vesselOf(id)!.vessel;
  return { rg, of, lies: () => quat.rotateInv(of('hull').q, v3.sub(of('truck').r, of('hull').r)) };
}

describe('nobody is there, and a truck sleeps on a ship at sea', () => {
  it('while the ship is under power the truck goes on with it, however long that takes', async () => {
    const { rg, of, lies } = await atSea();
    rg.host.input('ann', { kind: 'controls', vesselId: 'hull', controls: wireExact({ throttle: 1 }), sasHold: null });
    rg.host.input('ann', { kind: 'command', vesselId: 'hull', command: { kind: 'stage' } });
    await rg.fly(4);
    expect(of('hull').thrust).toBeGreaterThan(0);
    const was = lies();
    rg.u.leave('ann');
    await rg.fly(1);
    expect(new Restless().look(rg.host, { restS: 0, allS: 7200 })).toEqual([]);
    expect(of('truck').hold).toMatchObject({ kind: 'asleep', frame: { kind: 'part', craft: 'hull' } });
    await rg.fly(2);
    expect(v3.dist(lies(), was)).toBeLessThan(0.01);
    rg.host.dispose();
  });

  it('the ship that only rolls in the swell is put to rest with it: both stand where they stood, one on the other', async () => {
    const { rg, of, lies } = await atSea();
    const was = lies();
    rg.u.leave('ann');
    await rg.fly(1);
    const put = new Restless().look(rg.host, { restS: 0, allS: 7200 });
    expect(put.map((p) => [p.vesselId, p.now]).sort()).toEqual([['hull', 'held'], ['truck', 'held']]);
    expect(['hull', 'truck'].map((id) => of(id).hold)).toMatchObject([{ kind: 'asleep', frame: { kind: 'body' } }, { kind: 'asleep', frame: { kind: 'body' } }]);
    expect(v3.dist(lies(), was)).toBeLessThan(0.01);
    expect(rg.u.vessels.get('truck')?.foot?.on).toEqual(['hull']);
    expect(rg.fates).toEqual([]);
    // Somebody comes back to the ship: the truck is still on its deck.
    rg.seat('ann', 'hull');
    await rg.fly(10);
    expect(v3.dist(lies(), was)).toBeLessThan(0.05);
    rg.host.dispose();
  });
});

describe('the objectives of a craft that is to land', () => {
  const onLand = { kind: 'touchdown', bodyId: 'earth', surface: 'land', settleTime: 2 };
  function watched(s: Setup, island: Island): { rest: () => string[] } {
    const hull = island.member('hull')!.vessel;
    const v = box(s, 'earth', 'truck', 'truck', DECK_TOP + 1.5, hull);
    island.add(v);
    const told: SimEvent[] = [];
    const scenario = { ...Object.values(s.defs.scenarios)[0]!, milestones: [{ id: 'on-land', title: 'On land', trigger: onLand }] } as unknown as ScenarioDef;
    const o = new ObjectivesObserver(s.defs, scenario, 'truck', {
      frames: (island as IslandImpl).frames,
      terrain: s.deps.terrain,
      ut: () => island.ut,
      vesselOf: () => v.id,
      islandOf: () => island,
      patches: () => [],
      facts: () => ({ incompleteQueries: 0, terrainWarpClamps: 0, vesselCount: 2 }),
      resting: () => [],
      emit: (e) => void told.push(e),
    });
    return {
      rest: () => {
        for (let i = 0; i < 10 * 120; i++) {
          island.step();
          o.observe(1 / 120, false);
        }
        expect(v.hold?.kind).toBe('asleep');
        return told.flatMap((e) => (e.type === 'milestone' ? [e.milestone.id] : []));
      },
    };
  }

  it('are met on what stands on land, and not on a ship afloat, awake or asleep on its deck', () => {
    const s = yardSetup(lib, { truck: truck(lib) });
    const afloat = createIsland(s.deps, { id: 'sea', tick: EPOCH, bodyId: 'earth', mode: 'authoritative' });
    afloat.add(box(s, 'earth', 'hull', 'hull', 1));
    for (let i = 0; i < 20 * 120; i++) afloat.step();
    expect(watched(s, afloat).rest()).toEqual([]);
    expect(watched(s, heldHull(s, 'earth')).rest()).toEqual(['on-land']);
  });
});
