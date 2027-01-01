/** What a session is told of the place it looks at, whoever it is and whether or not anybody of its own is there. */
import { describe, expect, it, vi } from 'vitest';
import { ClientCensus, Documents, FrameTable as PageFrames, NearSet } from '@/client/net';
import type { NearSetMessage } from '@/core/contracts/wire';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createIsland, TerrainPolicy } from '@/sim/island';
import { hearPieces } from '@/sim/modules/told';
import { makersFor } from '@/sim/settlement/makers';
import { FrameTable } from '@/universe/frameTable';
import { HostMessages } from '@/universe/messages';
import type { NearTier } from '@/universe/near';
import { box, DECK_TOP, hullOf, truck, yardSetup } from '../unit/docking/stacks';
import { loadLibrary } from '../unit/sim-island/helpers';
import { EPOCH, TPS } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { place, stand } from './parked';
import { NEAR_GRIDS } from './replica';

type Entry = NearSetMessage['entries'][number];
const said = (t: NearTier, is: Entry['is']): string[] => (t.set?.entries ?? []).filter((e) => e.is === is).map((e) => e.id).sort();
const sampled = (t: NearTier): string[] => [...(t.near?.vessels ?? []), ...(t.far?.vessels ?? [])].map((v) => v.id).sort();
const options = { reach: 5_000, nearBand: 2_000, ...NEAR_GRIDS };

/** A place on the ground in the frame of its body. */
function ground(rg: HostRig, north: number, east: number): Vec3 {
  const { latitude, longitude } = place(rg, north, east);
  return v3.scale({ x: Math.cos(latitude) * Math.cos(longitude), y: Math.cos(latitude) * Math.sin(longitude), z: Math.sin(latitude) }, rg.system.body(rg.moon).radius);
}

describe('the place a session looks at', () => {
  it('is nowhere until it says so; then what is about it is told, and with another place what is near both is not told again', async () => {
    const rg = await hostRig();
    for (const [i, north] of [0, 4_000, 8_000].entries()) stand(rg, `p-${i}`, 'owner', north, 0);
    await rg.fly(0.2);
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    expect(feed.near('ann', options).set).toBeNull();

    feed.look('ann', { mode: 'follow', craft: 'p-0' });
    expect(said(feed.near('ann', options), 'rest')).toEqual(['p-0', 'p-1']);
    feed.look('ann', { mode: 'follow', craft: 'p-2' });
    const moved = feed.near('ann', options);
    expect(said(moved, 'rest')).toEqual(['p-2']);
    expect(said(moved, 'gone')).toEqual(['p-0']);

    // The same place by its coordinates on the ground, and as a point that does not turn with the body.
    const at = ground(rg, 8_000, 0);
    const tick = rg.u.liveTick();
    feed.look('ann', { mode: 'free', clock: rg.u.live.id, frame: { kind: 'body', body: rg.moon }, pos: [at.x, at.y, at.z], vel: [0, 0, 0] });
    expect(feed.near('ann', options).set).toBeNull();
    const r = quat.rotate(rg.host.frames.orientAt(rg.moon, tick / TPS), at);
    feed.look('ann', { mode: 'free', clock: rg.u.live.id, frame: { kind: 'orbit', body: rg.moon }, pos: [r.x, r.y, r.z], vel: [0, 0, 0] });
    expect(feed.near('ann', options).set).toBeNull();

    feed.look('ann', { mode: 'follow', craft: 'no such craft' });
    expect(said(feed.near('ann', options), 'gone')).toEqual(['p-1', 'p-2']);
  });

  it('is where one\'s own person is, once there is one', async () => {
    const rg = await hostRig();
    stand(rg, 'far-off', 'owner', 100_000, 0);
    stand(rg, 'beside', 'owner', 3_000, 0);
    stand(rg, 'own', 'ann', 0, 0, 300, FERRY);
    await rg.fly(0.2);
    const feed = new HostMessages(rg.host);
    rg.u.connect('ann', 'ANN');
    feed.look('ann', { mode: 'follow', craft: 'far-off' });
    expect(said(feed.near('ann', options), 'rest')).toEqual(['far-off']);
    rg.seat('ann', 'own');
    await rg.fly(0.2);
    const tier = feed.near('ann', options);
    expect([said(tier, 'rest'), said(tier, 'gone')]).toEqual([['beside'], ['far-off']]);
  });

  it('shows a craft that is falling as it moves, and says where it stands when it has come down', async () => {
    const rg = await hostRig();
    stand(rg, 'mark', 'owner', 0, 0);
    stand(rg, 'hopper', 'bob', 1_000, 0, 3);
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    feed.look('ann', { mode: 'follow', craft: 'mark' });
    rg.seat('bob', 'hopper');
    await rg.fly(0.2);
    expect(sampled(feed.near('ann', options))).toEqual(['hopper']);
    let landed: NearTier | null = null;
    for (let k = 0; k < 300 && landed === null; k++) {
      await rg.fly(0.2);
      const tier = feed.near('ann', { ...options, far: k % 3 === 0 });
      if (said(tier, 'rest').includes('hopper')) landed = tier;
      else expect(sampled(tier)).toContain('hopper');
    }
    expect(landed).not.toBeNull();
    expect(sampled(landed!)).not.toContain('hopper');
    await rg.fly(2);
    expect(feed.near('ann', options)).toEqual({ frames: null, set: null, origins: [], near: null, far: null });
  });

  it.each(['on the ground', 'in orbit'])('stays where the pilot\'s own ship ended, %s, until they go or some minutes have passed', async (where) => {
    const rg = await hostRig();
    const begin = (own: string, beside: string, k: number): void => {
      if (where === 'in orbit') {
        rg.ship(own, 'ann', { x: 0, y: 0, z: 20_000 * k });
        rg.ship(beside, 'owner', { x: 0, y: 3_000, z: 20_000 * k });
      } else {
        stand(rg, own, 'ann', 20_000 * k, 0, 0, FERRY);
        stand(rg, beside, 'owner', 20_000 * k, 3_000);
      }
    };
    const feed = new HostMessages(rg.host);
    // (Less than the ground turns away under a place that does not turn with it.)
    const near = { ...options, reach: 3_500 };
    const here = new Set<string>();
    const listen = (): void => {
      for (const e of feed.near('ann', near).set?.entries ?? []) if (e.is === 'gone') here.delete(e.id);
        else here.add(e.id);
    };
    const end = async (own: string): Promise<void> => {
      rg.u.remove(own, 'destroyed', true);
      rg.host.settle();
      await rg.fly(1, listen);
    };
    begin('first', 'neighbour', 0);
    rg.seat('ann', 'first');
    await rg.fly(1, listen);
    expect([...here]).toEqual(['neighbour']);
    await end('first');
    await rg.fly(240, listen);
    expect([...here]).toEqual(['neighbour']);
    await rg.fly(90, listen);
    expect([...here]).toEqual([]);
    expect(feed.stream.looks('ann')).toBe(false);

    begin('second', 'other', 1);
    rg.seat('ann', 'second');
    await rg.fly(1, listen);
    await end('second');
    expect([...here]).toEqual(['other']);
    feed.leaves('ann');
    await rg.fly(1, listen);
    expect([...here]).toEqual([]);
  });

  it('says how a ship is built once, again when it has parted, and the same of what came off it', async () => {
    const rg = await hostRig();
    rg.ship('s', 'bob', undefined, undefined, FERRY);
    rg.seat('bob', 's');
    rg.run(0.2);
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    feed.look('ann', { mode: 'follow', craft: 's' });
    const built = (t: NearTier): Map<string, number> => new Map(t.set?.entries.flatMap((e) => (e.is === 'came' ? [[e.id, e.revision] as const] : [])));
    const first = built(feed.near('ann', options));
    expect([...first.keys()]).toEqual(['s']);
    rg.run(2);
    expect(built(feed.near('ann', options)).size).toBe(0);

    rg.host.input('bob', { kind: 'command', vesselId: 's', command: { kind: 'stage' } });
    const after = new Map<string, number>();
    for (let k = 0; k < 50; k++) {
      rg.run(0.2);
      for (const [id, revision] of built(feed.near('ann', options))) after.set(id, revision);
    }
    expect(after.size).toBeGreaterThan(1);
    expect(after.get('s')).not.toBe(first.get('s'));
    // (A page that asks for what it was told of gets just that.)
    for (const [id, revision] of after) expect(feed.stream.structures.source(id)).toMatchObject({ revision });
    // (Its motors have burnt out by now.)
    rg.run(2);
    expect(built(feed.near('ann', options)).size).toBe(0);
  });

  it('says where the moving pieces of a craft stand: as they move, all of them now and then, and once of a craft at rest', async () => {
    const rg = await hostRig();
    stand(rg, 's', 'bob', 0, 0, 300, FERRY);
    rg.seat('bob', 's');
    await rg.fly(0.2);
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    feed.look('ann', { mode: 'follow', craft: 's' });
    const { vessel } = rg.island('s')!.member('s')!;
    let legs: Float64Array | null = null;
    /** How often something was said of its legs in so many seconds, and where they were said to stand meanwhile, from 0 to 1. */
    const listen = async (seconds: number): Promise<number[]> => {
      const heard: number[] = [];
      for (let k = 0; k < seconds * 20; k++) {
        await rg.fly(0.05);
        const said = feed.near('ann', options).near?.vessels.find((v) => v.id === 's')?.channels;
        if (!said) continue;
        legs = hearPieces(vessel, said, legs);
        heard.push(legs![0]! / 255);
      }
      return heard;
    };
    const stowed = await listen(4);
    expect(stowed.length).toBeGreaterThan(2);
    expect(stowed.length).toBeLessThan(6);
    expect(Math.max(...stowed)).toBe(0);
    expect(rg.host.input('bob', { kind: 'command', vesselId: 's', command: { kind: 'legs' } })).toMatchObject({ receipt: { accepted: true, outcome: { ok: true } } });
    const going = await listen(6);
    expect(going.some((x) => x > 0.1 && x < 0.9)).toBe(true);
    expect(going.at(-1)).toBe(1);

    const ashore = await hostRig();
    stand(ashore, 'p', 'owner', 0, 0, 0, FERRY);
    await ashore.fly(0.2);
    ashore.u.connect('ann', 'ANN');
    const there = new HostMessages(ashore.host);
    there.look('ann', { mode: 'follow', craft: 'p' });
    const [rests] = there.near('ann', options).set!.entries.filter((e) => e.is === 'rest');
    expect(hearPieces(ashore.host.vesselOf('p')!.vessel, rests!.channels!, null)).toHaveLength(1);
  });

  it('is told bit by bit where the line is thin, the nearest first', async () => {
    const rg = await hostRig();
    for (let i = 0; i < 60; i++) stand(rg, `p-${String(i).padStart(2, '0')}`, 'owner', i * 80, 0);
    await rg.fly(0.2);
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    feed.look('ann', { mode: 'follow', craft: 'p-00' });
    const order: string[] = [];
    for (let k = 0; k < 200; k++) {
      const tier = feed.near('ann', { ...options, far: k % 10 === 0, budget: 4_000, pass: rg.u.up + k * 50 });
      if (k === 0) expect(said(tier, 'rest').length).toBeLessThan(30);
      for (const e of tier.set?.entries ?? []) if (e.is === 'rest') order.push(e.id);
    }
    expect(order).toHaveLength(60);
    expect(order.slice(0, 10).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `p-0${i}`));
  });

  it('full of parked craft, costs a host that has just started only the look at those it can tell of', async () => {
    const rg = await hostRig();
    for (let i = 0; i < 60; i++) stand(rg, `p-${i}`, 'owner', i * 80, 0);
    await rg.fly(0.2);
    await rg.restore();
    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    feed.look('ann', { mode: 'follow', craft: 'p-0' });
    const read = vi.spyOn(rg.host, 'heldAs');
    const told = said(feed.near('ann', { ...options, budget: 4_000 }), 'rest');
    expect(told.length).toBeGreaterThan(3);
    expect([...new Set(read.mock.calls.map(([id]) => id))].sort()).toEqual(told);
  });
});

describe('the deck of a ship that nobody steers', () => {
  it('is in the picture from beyond the reach while somebody sits at the wheel of a car on it, and the car stands on it', async () => {
    const lib = await loadLibrary();
    const s = yardSetup(lib, { hull: hullOf(1e8), truck: truck(lib) });
    const rg = await hostRig(undefined, { terrain: s.deps.terrain }, { defs: s.defs, system: s.system, epochTick: EPOCH });
    const tick = rg.u.liveTick();
    const sea = createIsland(s.deps, { id: 'sea', tick: tick - 32 * TPS, bodyId: 'earth', mode: 'authoritative' });
    sea.add(box(s, 'earth', 'hull', 'hull', 1));
    for (let i = 0; i < 30 * TPS; i++) sea.step();
    sea.add(box(s, 'earth', 'truck', 'truck', DECK_TOP + 1.27, sea.member('hull')!.vessel));
    for (let i = 0; i < 2 * TPS; i++) sea.step();
    const car = sea.member('truck')!.vessel;
    car.crafts[0]!.ownerId = 'bob';
    rg.u.account('bob');
    for (const id of ['hull', 'truck']) rg.host.enter(sea.remove(id)!, 'earth', tick);
    rg.seat('bob', 'truck');
    await rg.fly(0.5);

    rg.u.connect('ann', 'ANN');
    const feed = new HostMessages(rg.host);
    const { r } = rg.host.vesselOf('hull')!.vessel;
    feed.look('ann', { mode: 'free', clock: rg.u.live.id, frame: { kind: 'body', body: 'earth' }, pos: v3.toTuple(v3.add(quat.rotateInv(rg.host.frames.orientAt('earth', rg.u.liveTick() / TPS), r), { x: 0, y: 20_000, z: 0 })), vel: [0, 0, 0] });
    const table = new PageFrames();
    const now = (): number => rg.u.up;
    const documents: Documents = new Documents({ arrived: (_kind, id) => page.arrived(id), want: () => undefined, now, makers: makersFor(s.defs) });
    const page: NearSet = new NearSet({ frames: rg.host.frames, policy: new TerrainPolicy(s.deps.terrain), defs: s.defs, census: new ClientCensus(), limits: rg.u.rules.limits, table, now, clock: () => ({ serverTick: rg.u.liveTick(), rate: 1 }), documents, own: () => null });
    const listen = async (seconds: number): Promise<NearTier[]> => {
      const heard: NearTier[] = [];
      for (let k = 0; k < seconds * 20; k++) {
        await rg.fly(0.05);
        const tier = feed.near('ann', { ...options, far: k % 10 === 0 });
        heard.push(tier);
        if (tier.frames) table.handlers.frames!(tier.frames);
        if (tier.set) page.set(tier.set, now());
        for (const o of tier.origins) page.origin(o);
        for (const m of [tier.near, tier.far]) if (m) page.band(m, now(), rg.u.liveTick(), () => false);
      }
      return heard;
    };
    await listen(2);
    const at = page.statesAt(rg.u.liveTick());
    const [hull, seen] = [at.get('hull')!, at.get('truck')!];
    expect(seen.drawn).toBe(true);
    expect(quat.rotateInv(hull.q, v3.sub(seen.r, hull.r)).z).toBeCloseTo(DECK_TOP + 1.25, 1);

    // The driver goes: nobody is aboard any more, and there is nothing to see out there.
    rg.u.leave('bob');
    expect((await listen(1)).flatMap((t) => said(t, 'gone')).sort()).toEqual(['hull', 'truck']);
  }, 60_000);
});

describe('the numbers of the frames of a session', () => {
  it('a place on a body is told by the anchor in its neighbourhood, and a number stands for another place only when it was idle', () => {
    let now = 0;
    const table = new FrameTable(() => now);
    const first = table.placeOf('b', { x: 1000.25, y: 0, z: 0 }, 100)!;
    expect(table.placeOf('b', { x: 1050, y: 60, z: 0 }, 100)!.frame).toBe(first.frame);
    expect(table.take()!.entries).toEqual([{ index: first.frame, ref: { kind: 'body', body: 'b' }, anchor: { x: 1000, y: 0, z: 0 } }]);
    const frames = new Set([first.frame]);
    let k = 1;
    for (let place = table.placeOf('b', { x: 0, y: 1000 * k, z: 0 }, 100); place !== null; place = table.placeOf('b', { x: 0, y: 1000 * ++k, z: 0 }, 100)) frames.add(place.frame);
    expect(frames.size).toBe(k);
    // (A craft's part still gets a number of its own.)
    expect(frames.has(table.numberOf({ kind: 'part', craft: 'c', part: 'p' }))).toBe(false);
    now = 3000;
    expect(table.placeOf('b', { x: 0, y: 1000 * k, z: 0 }, 100)!.frame).toBe(first.frame);
  });
});
