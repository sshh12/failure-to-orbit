/**
 * A vehicle that stands ready on its pad with nobody aboard: stepping out and coming back, ordering one, who may board
 * it, what it yields to, and the ones a site keeps standing. On rows, without islands.
 */
import { describe, expect, it } from 'vitest';
import type { BoardAccess } from '@/core/contracts/net';
import { MemoryStorage } from '@/universe/memory';
import { shipsOf } from '@/universe/messages';
import { padsOf, withdrawPad } from '@/universe/pads';
import type { VehicleFacts } from '@/universe/records';
import { restoreUniverse, Universe } from '@/universe/universe';
import { EPOCH, HEAVY_FACTS, LIGHT_FACTS, pick, rig, rulesWith, TPS, type Rig } from './fixtures';

const SITE = 'ka-lae';
const padsFor = (rg: Rig, cls: string): string[] => [...padsOf(rg.u).values()].filter((p) => p.siteId === SITE && p.class === cls).map((p) => p.padId);
const stateOf = (rg: Rig, padId: string) => rg.u.padStates(SITE).find((p) => p.padId === padId)!;

let reqId = 0;
function launch(rg: Rig, accountId: string, pad: string, facts: VehicleFacts = LIGHT_FACTS) {
  rg.u.connect(accountId, accountId.toUpperCase());
  return rg.u.spawn(accountId, ++reqId, { vehicleId: facts.vehicleId, site: SITE, pad, slot: { kind: 'live' }, name: `${accountId}'s` }, facts);
}
function seated(rg: Rig, accountId: string, pad: string, facts: VehicleFacts = LIGHT_FACTS): string {
  const a = launch(rg, accountId, pad, facts);
  if (a.state !== 'seated') throw new Error(`${accountId} is not seated: ${a.state}`);
  rg.u.flownTo(accountId);
  return a.vesselId;
}
function order(rg: Rig, accountId: string, access: BoardAccess = 'owner', pad: string | null = null, facts: VehicleFacts = LIGHT_FACTS) {
  rg.u.connect(accountId, accountId.toUpperCase());
  return rg.u.prepare(accountId, { site: SITE, pad, name: 'Ready', access }, facts);
}
function ordered(rg: Rig, accountId: string, access: BoardAccess = 'owner', pad: string | null = null): { vesselId: string; padId: string } {
  const a = order(rg, accountId, access, pad);
  if (!a.ok) throw new Error(a.reason);
  return a;
}
const texts = (rg: Rig, accountId: string): string[] => pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes(accountId)).map((n) => n.text);

describe('stepping out of a vehicle that stands on its pad', () => {
  it('leaves it standing ready with nobody aboard and no island; its pilot walks back in and has the whole stay again', async () => {
    const rg = await rig();
    const pad = padsFor(rg, 'light')[0]!;
    const id = seated(rg, 'ann', pad);
    rg.wait(200);
    rg.effects();
    expect(rg.u.leave('ann').ok).toBe(true);
    expect(texts(rg, 'ann').join(' ')).toContain(`stands ready on pad ${pad}`);
    expect(stateOf(rg, pad)).toMatchObject({ state: 'prepared', vesselId: id, vehicleId: LIGHT_FACTS.vehicleId, accountId: 'ann', access: 'owner' });
    expect(rg.u.vessel(id)).toMatchObject({ status: 'passive', landed: true, islandId: null });
    expect(rg.u.islands.size).toBe(0);
    rg.wait(1800);
    expect(rg.u.attach('ann', id)).toMatchObject({ ok: true, vesselId: id });
    expect(stateOf(rg, pad)).toMatchObject({ state: 'occupied', access: null });
    rg.wait(rg.u.rules.pads.maxStay - 1);
    expect(rg.u.vessels.has(id)).toBe(true);
    rg.wait(2);
    expect(rg.u.vessels.has(id)).toBe(false);
  });

  it('a pilot who loses the connection keeps it: after the grace of the seat it stands ready', async () => {
    const rg = await rig();
    const pad = padsFor(rg, 'light')[0]!;
    const id = seated(rg, 'ann', pad);
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(stateOf(rg, pad)).toMatchObject({ state: 'prepared', vesselId: id });
    rg.u.connect('ann');
    expect(rg.u.attach('ann', id).ok).toBe(true);
  });

  it('one nobody had flown to, or whose engines burn, goes back to the hangar', async () => {
    const rg = await rig();
    const [a, b] = padsFor(rg, 'light') as [string, string];
    const unflown = launch(rg, 'ann', a);
    rg.u.leave('ann');
    expect(unflown.state === 'seated' && rg.u.vessels.has(unflown.vesselId)).toBe(false);
    const burning = seated(rg, 'bob', b);
    rg.u.padAction(burning, rg.u.liveTick(), true, true, true);
    rg.u.leave('bob');
    expect(rg.u.vessels.has(burning)).toBe(false);
    expect(stateOf(rg, b).state).toBe('free');
  });
});

describe('a vehicle ordered to stand ready', () => {
  it('is boarded by its owner alone, or by anyone, and is then the boarder\'s; stepping out gives it back', async () => {
    const rg = await rig();
    const mine = ordered(rg, 'ann');
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', mine.vesselId)).toMatchObject({ ok: false, reason: 'Only its owner may board it' });
    const open = ordered(rg, 'cat', 'anyone');
    rg.effects();
    expect(rg.u.attach('bob', open.vesselId).ok).toBe(true);
    expect(texts(rg, 'cat')).toEqual([`BOB has boarded your Ready on pad ${open.padId}`]);
    expect(rg.u.vessel(open.vesselId)!.crafts[0]!.ownerId).toBe('bob');
    expect(rg.u.removedWhileAway('cat')).toEqual([]);
    expect(rg.u.leave('bob').ok).toBe(true);
    expect(rg.u.vessel(open.vesselId)!.crafts[0]!.ownerId).toBe('cat');
    expect(stateOf(rg, open.padId)).toMatchObject({ state: 'prepared', accountId: 'cat', access: 'anyone' });
  });

  it('has one word for who may fly it: what its owner says in My Ships holds on the pad, and the other way round', async () => {
    const rg = await rig();
    const fly = (take: BoardAccess) => {
      const ship = shipsOf(rg.u, 'ann', []).ships[0]!;
      expect(rg.u.manage('ann', { kind: 'thing', craft: ship.craftId, access: { ...ship.access, take } })).toEqual({ ok: true });
    };
    const says = (): BoardAccess => shipsOf(rg.u, 'ann', []).ships[0]!.access.take;
    const { vesselId, padId } = ordered(rg, 'ann', 'anyone');
    expect(says()).toBe('anyone');
    fly('owner');
    expect([says(), stateOf(rg, padId).access]).toEqual(['owner', 'owner']);
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', vesselId)).toMatchObject({ ok: false, reason: 'Only its owner may board it' });
    fly('anyone');
    expect([says(), stateOf(rg, padId).access]).toEqual(['anyone', 'anyone']);
    expect(rg.u.attach('bob', vesselId).ok).toBe(true);
    // It is his now, and his alone to fly until he says otherwise; he steps out, and it is hers as she left it.
    expect(shipsOf(rg.u, 'bob', []).ships[0]!.access.take).toBe('owner');
    expect(rg.u.leave('bob').ok).toBe(true);
    expect([says(), stateOf(rg, padId).access]).toEqual(['anyone', 'anyone']);
  });

  it('is boarded in the present where another vehicle has its pad at the later time that was asked for', async () => {
    const rg = await rig();
    const pad = padsFor(rg, 'light')[0]!;
    const mine = launch(rg, 'ann', pad);
    rg.u.connect('bob', 'BOB');
    const later = rg.u.spawn('bob', ++reqId, { vehicleId: LIGHT_FACTS.vehicleId, site: SITE, pad, slot: { kind: 'cohort', tick: rg.u.liveTick() + rg.u.rules.time.cohortBucket * TPS }, name: 'B' }, LIGHT_FACTS);
    if (mine.state !== 'seated' || later.state !== 'seated') throw new Error('not seated');
    expect(rg.u.vessel(later.vesselId)!.pad).toBe(rg.u.vessel(mine.vesselId)!.pad);
    rg.u.flownTo('ann');
    rg.u.leave('ann');
    expect(stateOf(rg, pad)).toMatchObject({ state: 'prepared', vesselId: mine.vesselId });
    expect(rg.u.attach('ann', mine.vesselId, later.clockId)).toMatchObject({ ok: true, clockId: 'live' });
  });

  it('nobody boards one that somebody sits in', async () => {
    const rg = await rig();
    const open = ordered(rg, 'ann', 'anyone');
    rg.u.connect('bob');
    rg.u.connect('cat');
    expect(rg.u.attach('bob', open.vesselId).ok).toBe(true);
    expect(rg.u.attach('cat', open.vesselId).ok).toBe(false);
    expect(rg.u.vessel(open.vesselId)!.crafts[0]!.ownerId).toBe('bob');
  });

  it('is bounded: one for each pilot, and one pad of a class always stays free for launches; its owner sends it back', async () => {
    const rg = await rig();
    const mine = ordered(rg, 'ann');
    expect(order(rg, 'ann')).toMatchObject({ ok: false });
    const heavy = padsFor(rg, 'heavy');
    let stood = 0;
    for (let i = 0; i < heavy.length + 1; i++) if (order(rg, `h${i}`, 'owner', null, HEAVY_FACTS).ok) stood++;
    expect(stood).toBeGreaterThan(0);
    expect(stood).toBeLessThan(heavy.length);
    expect(launch(rg, 'zoe', heavy[0]!, HEAVY_FACTS).state).toBe('seated');
    expect(rg.u.abandon('bob', mine.vesselId)).toBe(false);
    expect(rg.u.abandon('ann', mine.vesselId)).toBe(true);
    expect(rg.u.vessels.has(mine.vesselId)).toBe(false);
    expect(stateOf(rg, mine.padId).state).toBe('free');
    expect(order(rg, 'ann').ok).toBe(true);
  });

  it('is asked to give way to a launch that waits; nobody waiting, it stays past its time', async () => {
    const rg = await rig();
    const p = rg.u.rules.pads;
    const heavy = padsFor(rg, 'heavy');
    const ready = order(rg, 'ann', 'owner', null, HEAVY_FACTS);
    if (!ready.ok) throw new Error(ready.reason);
    rg.wait(p.preparedStay + 60);
    expect(rg.u.vessels.has(ready.vesselId)).toBe(true);
    rg.effects();
    for (const pad of heavy) if (pad !== ready.padId) seated(rg, `p-${pad}`, pad, HEAVY_FACTS);
    const waits = launch(rg, 'zoe', heavy[0]!, HEAVY_FACTS);
    expect(waits.state).toBe('queued');
    expect(texts(rg, 'ann').join(' ')).toContain(`A launch waits for pad ${ready.padId}`);
    // The other pads' pilots are rolled back sooner than its notice ends: it is not needed any more, and stays.
    for (let s = 0; s < p.maxStay + 20 && rg.u.pilots.get('zoe')!.vesselId === null; s += 10) rg.wait(10);
    expect(rg.u.pilots.get('zoe')!.vesselId).not.toBeNull();
    rg.wait(p.preparedNotice);
    expect(rg.u.vessels.has(ready.vesselId)).toBe(true);
  });

  it('goes back to the hangar when its notice is over and a launch still waits', async () => {
    const rg = await rig(rulesWith({ pads: { preparedNotice: 60 } }));
    const heavy = padsFor(rg, 'heavy');
    const ready = order(rg, 'ann', 'owner', null, HEAVY_FACTS);
    if (!ready.ok) throw new Error(ready.reason);
    for (const pad of heavy) if (pad !== ready.padId) seated(rg, `p-${pad}`, pad, HEAVY_FACTS);
    expect(launch(rg, 'zoe', ready.padId, HEAVY_FACTS)).toMatchObject({ state: 'queued', etaSeconds: 60 });
    rg.wait(59);
    expect(rg.u.vessels.has(ready.vesselId)).toBe(true);
    rg.wait(2);
    expect(rg.u.vessels.has(ready.vesselId)).toBe(false);
    expect(stateOf(rg, ready.padId)).toMatchObject({ state: 'reserved', accountId: 'zoe' });
  });

  it('one a pilot only stepped out of gives way sooner: after the hold of a seat', async () => {
    const rg = await rig();
    const heavy = padsFor(rg, 'heavy');
    const ids = heavy.map((pad, i) => seated(rg, `p${i}`, pad, HEAVY_FACTS));
    expect(launch(rg, 'zoe', heavy[0]!, HEAVY_FACTS).state).toBe('queued');
    rg.u.leave('p0');
    expect(stateOf(rg, heavy[0]!).state).toBe('prepared');
    rg.wait(rg.u.rules.pads.reservationHold + 1);
    expect(rg.u.vessels.has(ids[0]!)).toBe(false);
    expect(stateOf(rg, heavy[0]!)).toMatchObject({ state: 'reserved', accountId: 'zoe' });
  });

  it('is not kept from a launch that waits by pilots who step out and in again', async () => {
    const rg = await rig();
    const p = rg.u.rules.pads;
    const heavy = padsFor(rg, 'heavy');
    const crew = heavy.map((pad, i) => ({ pilot: `p${i}`, id: seated(rg, `p${i}`, pad, HEAVY_FACTS) }));
    expect(launch(rg, 'zoe', heavy[0]!, HEAVY_FACTS).state).toBe('queued');
    let waited = 0;
    for (; waited < 2 * p.maxStay && rg.u.pilots.get('zoe')!.vesselId === null; waited += 40) {
      rg.wait(40);
      for (const { pilot, id } of crew) if (rg.u.leave(pilot).ok) rg.u.attach(pilot, id);
    }
    expect(rg.u.pilots.get('zoe')!.vesselId).not.toBeNull();
    expect(waited).toBeLessThanOrEqual(p.maxStay + 40);
    // An ordered one has its notice and one stay, whoever sits in it meanwhile.
    const own = await rig();
    const ready = order(own, 'ann', 'owner', null, HEAVY_FACTS);
    if (!ready.ok) throw new Error(ready.reason);
    for (const pad of heavy) if (pad !== ready.padId) withdrawPad(own.u, SITE, pad);
    expect(launch(own, 'zoe', ready.padId, HEAVY_FACTS).state).toBe('queued');
    for (waited = 0; waited < 4000 && own.u.pilots.get('zoe')!.vesselId === null; waited += 100) {
      own.wait(100);
      own.u.leave('ann');
      own.u.attach('ann', ready.vesselId);
    }
    expect(own.u.pilots.get('zoe')!.vesselId).not.toBeNull();
    expect(waited).toBeLessThanOrEqual(p.preparedNotice + p.maxStay + 100);
  });

  it('tells its pilot how long it stands there yet: what is left of the first stay when they step out and in again while a launch waits', async () => {
    const rg = await rig();
    const p = rg.u.rules.pads;
    const heavy = padsFor(rg, 'heavy');
    const ids = heavy.map((pad, i) => seated(rg, `p${i}`, pad, HEAVY_FACTS));
    const until = (): number | null => shipsOf(rg.u, 'p0', []).ships[0]!.padUntilTick;
    expect(until()).toBe(rg.u.liveTick() + p.maxStay * TPS);
    expect(launch(rg, 'zoe', heavy[0]!, HEAVY_FACTS).state).toBe('queued');
    rg.wait(200);
    expect(rg.u.leave('p0').ok).toBe(true);
    expect(until()).toBeNull();
    rg.wait(5);
    expect(rg.u.attach('p0', ids[0]!).ok).toBe(true);
    const left = (until()! - rg.u.liveTick()) / TPS;
    expect(left).toBeLessThan(p.maxStay - 200);
    rg.wait(left - 1);
    expect(rg.u.vessels.has(ids[0]!)).toBe(true);
    rg.wait(2);
    expect(rg.u.vessels.has(ids[0]!)).toBe(false);
  });

  it('where pilots have left one on every pad of a class, the first of them makes way for a launch at once', async () => {
    const rg = await rig();
    const heavy = padsFor(rg, 'heavy');
    const ids = heavy.map((pad, i) => seated(rg, `p${i}`, pad, HEAVY_FACTS));
    heavy.forEach((_, i) => {
      rg.u.leave(`p${i}`);
      rg.wait(1);
    });
    // Nobody asks for a pad: each of them stays for its pilot.
    expect(heavy.map((pad) => stateOf(rg, pad).state)).toEqual(heavy.map(() => 'prepared'));
    expect(launch(rg, 'zoe', heavy[1]!, HEAVY_FACTS).state).toBe('queued');
    rg.wait(1);
    expect(rg.u.pilots.get('zoe')!.vesselId).not.toBeNull();
    expect(ids.map((id) => rg.u.vessels.has(id))).toEqual(ids.map((_, i) => i > 0));
  });

  it('stands there after a restart of the server, for the same pilots and the same time', async () => {
    const rg = await rig();
    const ready = ordered(rg, 'ann', 'anyone');
    const left = seated(rg, 'bob', padsFor(rg, 'light').find((p) => p !== ready.padId)!);
    rg.u.leave('bob');
    rg.wait(600);
    rg.u.flush(true);
    const before = rg.u.padStates(SITE);
    const deps = { defs: rg.defs, system: rg.system, rules: rg.u.rules, time: rg.time, epochTick: EPOCH };
    const back = restoreUniverse({ ...deps, storage: new MemoryStorage(Infinity, rg.storage.read()!) }, rg.storage.read()!);
    expect(back.padStates(SITE)).toEqual(before);
    back.connect('cat');
    expect(back.attach('cat', ready.vesselId).ok).toBe(true);
    back.connect('bob');
    expect(back.attach('bob', left).ok).toBe(true);
  });
});

describe('the vehicles a site keeps standing', () => {
  it('stand there from the start for anybody; the next one rolls out a while after the last was taken', async () => {
    const base = await rig();
    const standing = base.defs.sites[SITE]!.standing!;
    expect(standing.length).toBeGreaterThan(0);
    const facts = (vehicleId: string): VehicleFacts => ({ ...LIGHT_FACTS, vehicleId });
    const u = new Universe({ defs: base.defs, system: base.system, rules: base.u.rules, time: base.time, storage: base.storage, epochTick: EPOCH, vehicleFacts: facts });
    const rg: Rig = { ...base, u };
    u.tendStanding();
    rg.wait(1);
    const { pad, vehicle } = standing[0]!;
    const there = stateOf(rg, pad);
    expect(there).toMatchObject({ state: 'prepared', vehicleId: vehicle, access: 'anyone', accountId: null });
    // It does not go while nobody comes, and nothing of the universe has to wake for it.
    expect(u.nextDueUpMs()).toBeNull();
    rg.wait(rg.u.rules.pads.preparedStay * 2);
    expect(stateOf(rg, pad).vesselId).toBe(there.vesselId);
    u.connect('ann');
    expect(u.attach('ann', there.vesselId!).ok).toBe(true);
    expect(u.vessel(there.vesselId!)!.crafts[0]!.ownerId).toBe('ann');
    // She never launches: it is rolled back, the pad stands empty for a while, and the next one comes.
    rg.wait(rg.u.rules.pads.maxStay + 1);
    expect(stateOf(rg, pad).state).toBe('free');
    rg.wait(rg.u.rules.pads.rollOutTime + 1);
    const next = stateOf(rg, pad);
    expect(next).toMatchObject({ state: 'prepared', vehicleId: vehicle });
    expect(next.vesselId).not.toBe(there.vesselId);
  });
});

describe('a craft that is nobody\'s', () => {
  it('is the first pilot\'s who boards it, if they have room for it', async () => {
    const rg = await rig();
    const pad = padsOf(rg.u).get(`${SITE}/${padsFor(rg, 'light')[0]}`)!;
    const parked = (id: string) => rg.u.addPassive({ id, kind: 'ship', crafts: [{ craftId: id, parent: null, ownerId: null, vehicleId: 'jeep-test', name: id, command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude + 0.001, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 900 });
    parked('jeep');
    rg.u.connect('ann');
    expect(rg.u.attach('ann', 'jeep').ok).toBe(true);
    expect(rg.u.vessel('jeep')!.crafts[0]!.ownerId).toBe('ann');
    rg.u.connect('bob');
    expect(rg.u.attach('bob', 'jeep').ok).toBe(false);
  });

  it('is flown by its finder alone, though whoever lost it had let anyone fly it', async () => {
    const rg = await rig(rulesWith({ expiry: { craftRetention: 3600 } }));
    const pad = padsOf(rg.u).get(`${SITE}/${padsFor(rg, 'light')[0]}`)!;
    rg.u.connect('ann');
    rg.u.addPassive({ id: 'jeep', kind: 'ship', crafts: [{ craftId: 'jeep', parent: null, ownerId: 'ann', vehicleId: 'jeep-test', name: 'Jeep', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0, access: { use: 'anyone', take: 'anyone', edit: 'owner' } }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude + 0.001, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 900 });
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    rg.wait(3601);
    rg.u.connect('bob');
    expect(rg.u.attach('bob', 'jeep').ok).toBe(true);
    expect(shipsOf(rg.u, 'bob', []).ships[0]).toMatchObject({ craftId: 'jeep', access: { take: 'owner' } });
  });
});
