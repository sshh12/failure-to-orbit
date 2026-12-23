/** CARGO ASLEEP ON A PARKED TRUCK is still there, and still asleep, when the truck's pilot has come and gone, and when another pilot has passed by. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { createIsland } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { box, truck, yardSetup } from '../unit/docking/stacks';
import { loadLibrary, setup } from '../unit/sim-island/helpers';
import { DAY, EPOCH } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const HOLDS = ['asleep', 'asleep', 'asleep'];

async function yard(bodyId: string, ids: readonly [string, string, string], aheadTicks = 0): Promise<{ rg: HostRig; put: (v: Vessel, owner: string) => void; hop: () => Vessel; holds: () => (string | null)[]; state: () => unknown }> {
  const defs = await loadLibrary();
  const y = yardSetup(defs, { truck: truck(defs) });
  const s = { ...y, deps: { ...y.deps, terrain: setup(y.defs).deps.terrain } };
  const rg = await hostRig(undefined, {}, { defs: s.defs, system: s.system, epochTick: EPOCH });
  const tick = rg.u.liveTick() + aheadTicks;
  // Put down and left to fall asleep, up to this moment.
  const SETTLE = 8 * 120;
  const island = createIsland(s.deps, { id: 'yard', tick: tick - SETTLE, bodyId, mode: 'authoritative' });
  island.add(box(s, bodyId, 'truck', ids[0], 1.42));
  island.add(box(s, bodyId, 'container', ids[1], 1.42 + 2.52));
  island.add(box(s, bodyId, 'container', ids[2], 1.42 + 5.04));
  for (let i = 0; i < SETTLE; i++) island.step();
  const put = (v: Vessel, owner: string): void => {
    for (const c of v.crafts) c.ownerId = owner;
    rg.u.account(owner);
    rg.host.enter(v, bodyId, tick);
  };
  for (const id of ids) put(island.remove(id)!, 'ann');
  const find = (id: string): Vessel => rg.host.vesselOf(id)!.vessel;
  const hop = (): Vessel => {
    const v = box(s, bodyId, 'truck', 'a-hopper', 20);
    // 2.5 km down the line, thrown over the pile: 40 s in the Moon's gravity.
    const away = 2500 / s.system.body(bodyId).radius;
    const r = v3.len(v.r);
    v.r = { x: r * Math.cos(away), y: r * Math.sin(away), z: 0 };
    v.v = v3.add(v3.cross(s.system.body(bodyId).spin, v.r), { x: 40, y: -90, z: 0 });
    return v;
  };
  return { rg, put, hop, holds: () => ids.map((id) => find(id).hold), state: () => [ids.map((id) => rg.u.vessels.get(id)?.status), rg.fates] };
}

describe('a truck parked with two containers asleep on it', () => {
  for (const body of ['moon', 'earth']) {
    for (const ids of [['a-truck', 'm-low', 'z-top'], ['z-truck', 'm-low', 'a-top']] as const) {
      it(`${body}, ${ids.join(' ')}: its pilot sits in it, and leaves`, async () => {
        const w = await yard(body, ids);
        expect(w.holds()).toEqual(HOLDS);
        w.rg.seat('ann', ids[0]);
        await w.rg.fly(6);
        expect(w.rg.island(ids[0])!.members).toHaveLength(3);
        expect(w.holds()).toEqual(HOLDS);
        w.rg.u.leave('ann');
        await w.rg.fly(15);
        expect(w.rg.island(ids[0])).toBeNull();
        expect(w.holds()).toEqual(HOLDS);
        expect(w.state()).toEqual([['passive', 'passive', 'passive'], []]);
        w.rg.host.dispose();
      });
    }
  }

  it('days ahead of the live clock: it does not go home from under its cargo, which would hang in the air', async () => {
    const w = await yard('moon', ['a-truck', 'm-low', 'z-top'], 3 * DAY);
    const { u, host } = w.rg;
    w.rg.seat('ann', 'a-truck');
    await w.rg.fly(1);
    // (Loaded while she sits in it: nothing keeps the three from touching.)
    const island = u.islandOf('a-truck')!;
    for (const pair of island.clearing.values()) u.effect({ kind: 'clearing', islandId: island.id, a: pair.a, b: pair.b, later: pair.later, on: false, accel: 0, tick: island.tick });
    island.clearing.clear();
    host.settle();
    await w.rg.fly(3);
    const no = u.timeRequest('ann', u.tickOf(u.clocks.get(u.pilots.get('ann')!.clockId!)!), { kind: 'home' });
    expect(no).toMatchObject({ ok: false, reason: expect.stringMatching(/container stands in this place/) });
    await w.rg.fly(3);
    expect(w.holds()).toEqual(HOLDS);
    for (const id of ['a-truck', 'm-low', 'z-top']) expect(u.headOf(u.vessel(id)!), id).toBeGreaterThan(u.liveTick() + 2 * DAY);
    host.dispose();
  });

  it('another pilot passes overhead: the islands become one, and the pile sleeps on', async () => {
    const w = await yard('moon', ['b-truck', 'm-low', 'z-top']);
    // (Of two islands the one with the lowest id aboard is kept: the pile is what moves.)
    w.put(w.hop(), 'bob');
    w.rg.seat('bob', 'a-hopper');
    const was = w.rg.seat('ann', 'b-truck').islandId;
    let together = 0;
    const seen = new Set<string>();
    await w.rg.fly(25, () => {
      const h = w.rg.host.islandOfMember('b-truck')!;
      seen.add(h.id);
      if (h.island.member('a-hopper')) together++;
      expect(w.holds()).toEqual(HOLDS);
    });
    expect(together, 'tenths of a second in one island').toBeGreaterThan(10);
    expect(seen.has(was)).toBe(true);
    expect([...seen], 'the island the pile is in').toHaveLength(2);
    expect(w.rg.fates).toEqual([]);
    w.rg.host.dispose();
  });
});
