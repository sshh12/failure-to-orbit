/** CARGO ASLEEP ON A PARKED TRUCK is still there, and still asleep, when the truck's pilot has come and gone, and when another pilot has passed by. */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { createIsland } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { box, truck, yardSetup } from '../unit/docking/stacks';
import { loadLibrary, setup } from '../unit/sim-island/helpers';
import { Restless } from '@/universe/host/forcedRest';
import { padsOf } from '@/universe/pads';
import { DAY, EPOCH, pick, TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const HOLDS = ['asleep', 'asleep', 'asleep'];

async function yard(bodyId: string, ids: readonly [string, string, string], aheadTicks = 0, site: ((rg: HostRig) => Vec3) | null = null): Promise<{ rg: HostRig; put: (v: Vessel, owner: string) => void; hop: () => Vessel; beside: () => Vessel; holds: () => (string | null)[]; state: () => unknown }> {
  const defs = await loadLibrary();
  const y = yardSetup(defs, { truck: truck(defs) });
  const s = { ...y, deps: { ...y.deps, terrain: setup(y.defs).deps.terrain } };
  const rg = await hostRig(undefined, {}, { defs: s.defs, system: s.system, epochTick: EPOCH });
  const tick = rg.u.liveTick() + aheadTicks;
  // Put down and left to fall asleep, up to this moment.
  const SETTLE = 8 * 120;
  const island = createIsland(s.deps, { id: 'yard', tick: tick - SETTLE, bodyId, mode: 'authoritative' });
  const spot = site?.(rg);
  for (const [i, id] of ids.entries()) {
    const v = box(s, bodyId, id.includes('truck') ? 'truck' : 'container', id, 1.42 + 2.52 * i);
    if (spot) {
      // The same pile, on another place of the body.
      const turn = quat.fromTo(v3.normalize(v.r), quat.rotate(rg.host.frames.orientAt(bodyId, (tick - SETTLE) / TPS), spot));
      v.r = quat.rotate(turn, v.r);
      v.q = quat.normalize(quat.mul(turn, v.q));
      v.v = v3.cross(s.system.body(bodyId).spin, v.r);
    }
    island.add(v);
  }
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
  const beside = (): Vessel => {
    const at = createIsland(s.deps, { id: 'beside', tick: tick - SETTLE, bodyId, mode: 'authoritative' });
    const v = box(s, bodyId, 'truck', 'a-beside', 1.42);
    const away = 30 / s.system.body(bodyId).radius;
    const r = v3.len(v.r);
    v.r = { x: r * Math.cos(away), y: r * Math.sin(away), z: 0 };
    v.v = v3.cross(s.system.body(bodyId).spin, v.r);
    at.add(v);
    for (let i = 0; i < SETTLE; i++) at.step();
    return at.remove('a-beside')!;
  };
  return { rg, put, hop, beside, holds: () => ids.map((id) => find(id).hold?.kind ?? null), state: () => [ids.map((id) => rg.u.vessels.get(id)?.status), rg.fates] };
}

describe('a truck parked with two containers asleep on it', () => {
  for (const body of ['moon', 'earth']) {
    for (const ids of [['a-truck', 'm-low', 'z-top'], ['z-truck', 'm-low', 'a-top']] as const) {
      it(`${body}, ${ids.join(' ')}: its pilot sits in it, and leaves`, async () => {
        const w = await yard(body, ids);
        expect(w.holds()).toEqual(HOLDS);
        w.rg.seat('ann', ids[0]);
        // They have met: nothing is held apart, no contact is off.
        expect([...w.rg.u.islandOf(ids[0])!.clearing.keys()]).toEqual([]);
        await w.rg.fly(6);
        expect(w.rg.seen.filter((e) => e.kind === 'clearing')).toEqual([]);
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

  it('days ahead of the live clock: it goes home with its cargo, which would hang in the air without it', async () => {
    const w = await yard('moon', ['a-truck', 'm-low', 'z-top'], 3 * DAY);
    const { u, host } = w.rg;
    w.rg.seat('ann', 'a-truck');
    await w.rg.fly(1);
    const ids = ['a-truck', 'm-low', 'z-top'];
    const places = (): Vec3[] => ids.map((id) => host.vesselOf(id)!.vessel.hold!.p);
    const was = places();
    expect(u.timeRequest('ann', u.tickOf(u.clocks.get(u.pilots.get('ann')!.clockId!)!), { kind: 'home' })).toMatchObject({ ok: true, clockId: 'live' });
    await w.rg.fly(3);
    expect(w.holds()).toEqual(HOLDS);
    for (const id of ids) expect(Math.abs(u.headOf(u.vessel(id)!) - u.liveTick()), id).toBeLessThan(5 * TPS);
    places().forEach((p, i) => expect(v3.dist(p, was[i]!), ids[i]).toBeLessThan(1e-3));
    expect(w.rg.fates).toEqual([]);
    host.dispose();
  });

  // The truck, or the container between, is taken away while nobody is near; then somebody comes to sit in a truck beside it.
  for (const [gone, left] of [['b-truck', ['m-low', 'z-top']], ['m-low', ['b-truck', 'z-top']]] as const)
    it(`what stood on ${gone} comes down when somebody is near again: nothing hangs in the air`, async () => {
      const w = await yard('moon', ['b-truck', 'm-low', 'z-top']);
      const { u, host } = w.rg;
      const height = (id: string): number => v3.len(host.vesselOf(id)!.vessel.hold!.p);
      const was = left.map(height);
      u.remove(gone, 'recovered', true);
      host.settle();
      await w.rg.fly(1);
      w.put(w.beside(), 'bob');
      w.rg.seat('bob', 'a-beside');
      await w.rg.fly(12);
      expect(left.map((id) => host.vesselOf(id)!.vessel.hold?.kind)).toEqual(['asleep', 'asleep']);
      const fell = left.map((id, i) => was[i]! - height(id));
      if (gone === 'b-truck') for (const f of fell) expect(f).toBeGreaterThan(1);
      else {
        expect(fell[0]).toBeCloseTo(0, 1);
        expect(fell[1]).toBeCloseTo(2.52, 0);
      }
      expect(w.rg.fates.map((f) => f.reason)).toEqual(['recovered']);
      // It stands on what it came down on, and is woken no more.
      w.rg.u.leave('bob');
      await w.rg.fly(10);
      const now = left.map(height);
      w.rg.seat('bob', 'a-beside');
      await w.rg.fly(5);
      expect(left.map(height)).toEqual(now);
      host.dispose();
    });

  it('a pile that would not come to rest is put to rest as one: what stood on the container that is gone comes down', async () => {
    const ids = ['b-truck', 'm-low', 'z-top'] as const;
    const w = await yard('moon', ids);
    const { u, host } = w.rg;
    w.rg.seat('ann', 'b-truck');
    await w.rg.fly(1);
    for (const id of ids) {
      const v = host.vesselOf(id)!.vessel;
      v.hold = null;
      v.restTimer = 0;
    }
    // (The island rested: the second before is flown now as well.)
    await w.rg.fly(0.25);
    expect(w.holds()).toEqual([null, null, null]);
    u.leave('ann');
    expect(new Restless().look(host, { restS: 0, allS: 7200 }).map((v) => `${v.vesselId} ${v.now}`).sort()).toEqual(ids.map((id) => `${id} held`));
    expect(w.rg.island('b-truck')).toBeNull();
    expect(w.holds()).toEqual(HOLDS);
    const height = (id: string): number => v3.len(host.vesselOf(id)!.vessel.hold!.p);
    const was = height('z-top');
    u.remove('m-low', 'recovered', true);
    host.settle();
    await w.rg.fly(1);
    w.put(w.beside(), 'bob');
    w.rg.seat('bob', 'a-beside');
    await w.rg.fly(12);
    expect(was - height('z-top')).toBeCloseTo(2.52, 0);
    host.dispose();
  });

  it('a truck whose stand is gone comes down as its own pilot boards it', async () => {
    const w = await yard('moon', ['a-low', 'm-mid', 'z-truck']);
    const top = (): Vec3 => w.rg.host.vesselOf('z-truck')!.vessel.r;
    const was = v3.len(top());
    w.rg.u.remove('m-mid', 'recovered', true);
    w.rg.host.settle();
    w.rg.seat('ann', 'z-truck');
    await w.rg.fly(8);
    expect(was - v3.len(top())).toBeCloseTo(2.52, 0);
    expect(w.rg.fates.map((f) => f.vesselId)).toEqual(['m-mid']);
    w.rg.host.dispose();
  });

  for (const boarded of [false, true])
    it(`left on the mount of a pad${boarded ? ' by a pilot who sits in it' : ''}: the range tows it with its load, as it stands`, async () => {
      const pad = (rg: HostRig) => [...padsOf(rg.u).values()].find((p) => p.parking !== null && p.bodyId === 'earth' && p.latitude > 0)!;
      const w = await yard('earth', ['b-truck', 'm-low', 'z-top'], 0, (rg) => dirFromLatLon(pad(rg).latitude, pad(rg).longitude));
      const { u, host } = w.rg;
      const at = pad(w.rg);
      const ids = ['b-truck', 'm-low', 'z-top'];
      const spots = (): Vec3[] => ids.map((id) => host.vesselOf(id)!.vessel.hold!.p);
      const was = spots();
      if (boarded) {
        w.rg.seat('ann', 'b-truck');
        await w.rg.fly(1);
        await w.rg.fly(u.rules.pads.restRecoveryTime + 1);
      } else w.rg.wait(u.rules.pads.restRecoveryTime + 1);
      u.recoverResting();
      host.settle();
      expect(pick(w.rg.seen, 'towed').map((e) => e.vesselId).sort()).toEqual(ids);
      const now = spots();
      const radius = w.rg.system.body('earth').radius;
      for (const r of now) expect(v3.dist(v3.normalize(r), dirFromLatLon(at.latitude, at.longitude)) * radius).toBeGreaterThan(at.towRadius);
      // Each at its height, and one over the other as before.
      for (let i = 0; i < 3; i++) expect(v3.len(now[i]!)).toBeCloseTo(v3.len(was[i]!), 2);
      for (let i = 1; i < 3; i++) expect(v3.dist(now[i]!, now[0]!)).toBeCloseTo(v3.dist(was[i]!, was[0]!), 3);
      expect(w.holds()).toEqual(HOLDS);
      // The driver comes back: nothing falls, nothing is pushed apart.
      w.rg.seen.length = 0;
      w.rg.seat('ann', 'b-truck');
      await w.rg.fly(6);
      expect(w.holds()).toEqual(HOLDS);
      expect(pick(w.rg.seen, 'clearing')).toEqual([]);
      expect(w.rg.fates).toEqual([]);
      const then = spots();
      for (let i = 0; i < 3; i++) expect(v3.dist(then[i]!, now[i]!)).toBeLessThan(0.05);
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
