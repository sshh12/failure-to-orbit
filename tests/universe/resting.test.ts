/** A universe full of parked things: who flies there meets and sees what is near, nobody pays for the rest, and the public census stays small. */
import { describe, expect, it } from 'vitest';
import type { CensusDocument } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { ClientCensus } from '@/client/net';
import { decodeDocument, encodeDocument } from '@/net';
import { nearAttitude } from '@/net/codec/quant';
import { FarSet, IslandEnv } from '@/sim/island';
import { holdOnGround, structureOf } from '@/sim/vessel';
import { CensusBook, HostMessages, relevantIdsOf } from '@/universe/messages';
import { orbiter } from '../unit/sim-island/helpers';
import { circular, rig, TPS, type Rig } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';

/** A place on the ground, metres north and east of a point of the moon. */
const SITE = { latitude: 0.3, longitude: 0.5 };
const place = (rg: Rig, north: number, east: number) => {
  const radius = rg.system.body(rg.moon).radius;
  return { latitude: SITE.latitude + north / radius, longitude: SITE.longitude + east / (radius * Math.cos(SITE.latitude)) };
};

/** A real vessel parked on the ground, or `height` metres above it at rest over it. */
function stand(rg: HostRig, id: string, owner: string | null, north: number, east: number, height = 0, stages = CAPSULE): void {
  const { latitude, longitude } = place(rg, north, east);
  const body = rg.system.body(rg.moon);
  const vessel = orbiter(rg.defs, id, stages, body.mu, body.radius + 10);
  const up = { x: Math.cos(latitude) * Math.cos(longitude), y: Math.cos(latitude) * Math.sin(longitude), z: Math.sin(latitude) };
  const ut = rg.u.liveTick() / TPS;
  vessel.r = quat.rotate(rg.system.orientation(rg.moon, ut), v3.scale(up, body.radius + 2 + height));
  vessel.v = v3.cross(rg.system.spin(rg.moon), vessel.r);
  if (height === 0) holdOnGround(vessel, rg.host.frames.aim(new IslandEnv(rg.host.terrain, null), rg.moon, vessel.r, ut));
  for (const c of vessel.crafts) c.ownerId = owner;
  if (owner !== null) rg.u.account(owner);
  rg.host.enter(vessel, rg.moon, rg.u.liveTick());
}

/** A field of parked ships: `side` by `side`, `apart` metres from each other, north and east of the site. */
function field(rg: HostRig, side: number, apart: number): string[] {
  const ids: string[] = [];
  for (let n = 0; n < side; n++) for (let e = 0; e < side; e++) {
    const id = `p-${n}-${e}`;
    stand(rg, id, 'owner', n * apart, e * apart);
    ids.push(id);
  }
  return ids;
}

describe('a field of parked ships', () => {
  it('whoever hovers over it is in one island with those in reach and with no other, sees those in range, and is told of a station and a target wherever they stand', async () => {
    const rg = await hostRig();
    const ids = field(rg, 12, 700);
    stand(rg, 'depot', 'owner', 300_000, 0);
    rg.u.row('depot')!.crafts[0]!.station = true;
    rg.u.writeRow(rg.u.row('depot')!);
    stand(rg, 'mark', 'owner', 400_000, 0);
    stand(rg, 'visitor', 'ann', 2_100, 2_100, 300, FERRY);
    rg.seat('ann', 'visitor');
    rg.u.setTarget('ann', 'mark');
    await rg.fly(0.2);
    const far = (id: string): number => {
      const at = rg.host.farObject(id);
      const s = at ? rg.host.farStateAt(at.far, at.object, rg.u.liveTick()) : rg.host.memberStateAt(rg.host.islandOfMember(id)!, rg.host.islandOfMember(id)!.island.member(id)!, rg.u.liveTick());
      return v3.dist(s.r, rg.island('visitor')!.stateOf('visitor')!.r);
    };
    const inReach = ids.filter((id) => far(id) - structureOf(rg.host.vesselOf(id)!.vessel).boundingRadius < 950);
    expect(inReach.length).toBeGreaterThan(1);
    const members = rg.island('visitor')!.members.map((m) => m.vessel.id);
    expect(members).toEqual(expect.arrayContaining(inReach));
    // (A member brings in what is near it: the field is a chain of neighbours 700 m apart, all within a kilometre of the next.)
    const joined = new Set(members);
    for (const id of ids) {
      const near = members.some((m) => m !== id && v3.dist(rg.island('visitor')!.stateOf(m)!.r, joined.has(id) ? rg.island('visitor')!.stateOf(id)!.r : rg.host.farObject(id)!.object.vessel.r) < 900);
      expect(joined.has(id), id).toBe(near);
    }
    const relevant = relevantIdsOf(rg.u, 'ann', 3_000);
    expect(relevant).toEqual(expect.arrayContaining(['depot', 'mark', 'visitor']));
    for (const id of ids) expect(relevant.includes(id), id).toBe(far(id) <= 3_000);
  });

  it('the near tier names what rests within reach and the target beyond it, and nothing else', async () => {
    const rg = await hostRig();
    const ids = field(rg, 6, 4_000);
    stand(rg, 'mark', 'owner', 200_000, 0);
    stand(rg, 'visitor', 'ann', 2_000, 2_000, 300, FERRY);
    rg.seat('ann', 'visitor');
    rg.u.setTarget('ann', 'mark');
    await rg.fly(0.2);
    const tier = new HostMessages(rg.host).near('ann', { reach: 9_000, nearBand: 1e6, attitude: nearAttitude });
    const me = rg.island('visitor')!.stateOf('visitor')!.r;
    const tick = rg.u.liveTick();
    const within = ids.filter((id) => { const at = rg.host.farObject(id)!; return v3.dist(rg.host.farStateAt(at.far, at.object, tick).r, me) <= 9_000; });
    expect(within.length).toBeGreaterThan(3);
    expect(within.length).toBeLessThan(ids.length);
    expect(tier.near!.vessels.map((v) => v.vesselId).sort()).toEqual([...within, 'mark'].sort());
    // Between two samples of the far band only what stands close is stated; the far band states the others when it is due.
    const feed = new HostMessages(rg.host);
    const close = ids.filter((id) => { const at = rg.host.farObject(id)!; return v3.dist(rg.host.farStateAt(at.far, at.object, tick).r, me) <= 5_000; });
    const options = { reach: 9_000, nearBand: 5_000, attitude: nearAttitude };
    const between = feed.near('ann', { ...options, far: false });
    expect(between.near!.vessels.map((v) => v.vesselId).sort()).toEqual([...close].sort());
    expect(between.far).toBeNull();
    const due = feed.near('ann', { ...options, far: true });
    expect(due.near!.vessels.map((v) => v.vesselId).sort()).toEqual([...close].sort());
    expect(due.far!.vessels.map((v) => v.vesselId).sort()).toEqual([...within.filter((id) => !close.includes(id)), 'mark'].sort());
  });

  it('is not looked at by those who fly elsewhere, nor by a universe with nobody in it', async () => {
    const rg = await hostRig();
    field(rg, 10, 20_000);
    rg.ship('traveller', 'ann', v3.zero(), v3.zero(), FERRY);
    await rg.fly(0.5);
    const sync = FarSet.prototype.sync;
    let looks = 0;
    FarSet.prototype.sync = function (o, tick) {
      if (o.resting) looks++;
      sync.call(this, o, tick);
    };
    try {
      await rg.fly(3);
      rg.seat('ann', 'traveller');
      await rg.fly(3);
    } finally {
      FarSet.prototype.sync = sync;
    }
    expect(looks).toBe(0);
  });
});

describe('the public census of a full sphere', () => {
  /** A row of the directory at rest at a place of the moon. */
  const row = (rg: Rig, id: string, north: number, east: number, craft: { ownerId: string | null; command: boolean } = { ownerId: 'ann', command: true }): void => {
    const at = place(rg, north, east);
    rg.u.addPassive({ id, kind: craft.command ? 'ship' : 'wreck', crafts: [{ craftId: id, parent: null, ...craft, vehicleId: 'v', name: id, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: rg.moon, landed: true, r: { x: at.latitude, y: at.longitude, z: 0 }, v: v3.zero(), radius: 3, massKg: 1000 });
  };
  const wire = (d: CensusDocument): CensusDocument => {
    const back = decodeDocument(encodeDocument(d));
    if (!back.ok) throw new Error(back.error.code);
    return back.document;
  };

  it('names what there is while it is little, counts by its place what is more than it names, names it when there is room again, and a client that follows the changes holds what a new one is given', async () => {
    const rg = await rig();
    rg.u.account('ann');
    const book = new CensusBook(rg.u, 4, 64, { coasting: 2, atRest: 10 });
    const client = new ClientCensus();
    const follow = (): string[] => {
      const seq = client.seqOf(rg.moon);
      const d = seq === null ? null : book.delta(rg.moon, seq);
      client.document(wire(d ?? book.snapshot(rg.moon)));
      const fresh = new ClientCensus();
      const all = wire(book.snapshot(rg.moon));
      fresh.document(all);
      expect([...client.get().keys()].sort()).toEqual([...fresh.get().keys()].sort());
      expect(client.unlistedOf(rg.moon)).toEqual(fresh.unlistedOf(rg.moon));
      return [...client.get().keys()].sort();
    };
    for (let i = 0; i < 10; i++) row(rg, `r${i}`, i * 100, 0);
    expect(follow()).toHaveLength(10);
    expect(client.unlistedOf(rg.moon)).toBeNull();
    const first = Array.from({ length: 10 }, (_, i) => `r${i}`);
    // Two more than it names: eight and a half hundred kilometres north, in another cell. Who had a name keeps it.
    row(rg, 'r-far', 850_000, 0);
    row(rg, 'r-far2', 850_100, 0);
    expect(follow()).toEqual(first);
    expect(client.unlistedOf(rg.moon)).toEqual({ coasting: 0, atRest: [{ cell: expect.any(Number), count: 2 }] });
    // A station is named whatever stands around it, and leaves its place to another.
    rg.u.row('r3')!.crafts[0]!.station = true;
    rg.u.writeRow(rg.u.row('r3')!);
    expect(follow()).toHaveLength(11);
    expect(client.unlistedOf(rg.moon)!.atRest.map((c) => c.count)).toEqual([1]);
    rg.u.remove('r0', 'recovered', true);
    expect(follow()).toEqual([...first.slice(1), 'r-far', 'r-far2'].sort());
    expect(client.unlistedOf(rg.moon)).toBeNull();
  });

  it('a field of wreckage takes no parked ship out of it: the ships somebody owns are named first, the wrecks are counted', async () => {
    const rg = await rig();
    rg.u.account('ann');
    const book = new CensusBook(rg.u, 4, 64, { coasting: 10, atRest: 10 });
    const wreck = { ownerId: 'ann', command: false };
    for (let i = 0; i < 9; i++) row(rg, `wreck-${i}`, i * 100, 0, wreck);
    row(rg, 'left', 0, 500, { ownerId: null, command: true });
    const named = (): string[] => book.snapshot(rg.moon).entries.map((e) => e.vesselId);
    expect(named()).toHaveLength(10);
    // The ships come after the wrecks, and more wrecks after the ships.
    for (let i = 0; i < 6; i++) row(rg, `ship-${i}`, i * 100, 1_000);
    for (let i = 9; i < 40; i++) row(rg, `wreck-${i}`, i * 100, 0, wreck);
    expect(named()).toEqual(expect.arrayContaining(['left', ...Array.from({ length: 6 }, (_, i) => `ship-${i}`)]));
    expect(named()).toHaveLength(10);
    expect(book.snapshot(rg.moon).unlisted!.atRest.reduce((n, c) => n + c.count, 0)).toBe(37);
    // An abandoned ship gives way to one that is somebody's, and no wreck is named while a ship is not.
    for (let i = 6; i < 10; i++) row(rg, `ship-${i}`, i * 100, 1_000);
    expect(named()).toEqual(Array.from({ length: 10 }, (_, i) => `ship-${i}`));
  });

  it('is hardly larger at ten thousand things at rest than at two thousand', async () => {
    const rg = await rig();
    rg.u.account('ann');
    const book = new CensusBook(rg.u, 4, 64, { coasting: 100, atRest: 100 });
    const size = (): number => encodeDocument(book.snapshot(rg.moon)).length;
    for (let i = 0; i < 2_000; i++) row(rg, `r${i}`, (i % 50) * 10_000, Math.floor(i / 50) * 10_000);
    const some = size();
    for (let i = 2_000; i < 10_000; i++) row(rg, `r${i}`, (i % 50) * 10_000, (Math.floor(i / 50) % 40) * 10_000);
    expect(size()).toBeLessThan(some + 100);
    expect(some).toBeLessThan(10_000);
  });

  it('a pilot in flight is named among any number of coasting things', async () => {
    const rg = await rig();
    for (let i = 0; i < 5; i++) {
      const s = circular(rg.mu, 8_000_000 + i * 50_000);
      rg.u.addPassive({ id: `c${i}`, kind: 'ship', crafts: [{ craftId: `c${i}`, parent: null, ownerId: 'ann', vehicleId: 'v', name: `c${i}`, command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, r: s.r, v: s.v, radius: 3, massKg: 1000 });
    }
    const book = new CensusBook(rg.u, 4, 64, { coasting: 3, atRest: 3 });
    expect(book.snapshot(rg.earth)).toMatchObject({ entries: [{ vesselId: 'c0' }, { vesselId: 'c1' }, { vesselId: 'c2' }], unlisted: { coasting: 2, atRest: [] } });
    rg.u.connect('ann', 'ANN');
    expect(rg.u.attach('ann', 'c4', null).ok).toBe(true);
    expect(book.snapshot(rg.earth)).toMatchObject({ entries: [{ vesselId: 'c0' }, { vesselId: 'c1' }, { vesselId: 'c2' }, { vesselId: 'c4' }], unlisted: { coasting: 1 } });
  });
});
