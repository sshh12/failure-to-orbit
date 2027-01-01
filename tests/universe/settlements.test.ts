/**
 * TOWNS THAT GROW WHILE PEOPLE ARE IN THEM: what is set down is anchored and stands on every clock, what is in its way is named or
 * steps aside, what is lifted is a craft again, and a server that dies at any moment comes back with every craft in one place.
 * On the real modules, on a world without air and on one with it.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { DriveModuleDef } from '@/core/contracts/machines';
import type { Person, PersonDoc, PersonRules } from '@/core/contracts/person';
import type { SettlementAsk, SettlementDoc, SettlementModule, SettlementOpResult } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import type { StoredUniverse } from '@/core/contracts/universe';
import { homeMoonId } from '@/core/defs/home';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import { HIPS } from '@/sim/person/afloat';
import { encodePerson } from '@/sim/person/codec';
import { vesselOf } from '@/sim/settlement/anchor';
import { standing } from '@/sim/settlement/build';
import { craftDocOf } from '@/sim/settlement/craft';
import { makersFor } from '@/sim/settlement/makers';
import { assembleVessel, computeMassProps, dockMerge, seededCraftIds, snapPose, structureOf, type Vessel } from '@/sim/vessel';
import { crewsOf } from '@/universe/access';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { Settlements, TOWN_RULES } from '@/universe/settlements';
import { applyBatch, copyStored, emptyStored } from '@/universe/stored';
import { islandInput, stamp } from '@/universe/islands';
import { padsOf } from '@/universe/pads';
import { standAt } from '@/universe/persons';
import { restoreUniverse } from '@/universe/universe';
import { truck, withBoxes } from '../unit/docking/stacks';
import { loadLibrary, setup } from '../unit/sim-island/helpers';
import { partIndex } from '../unit/sim-vessel/dockingFixtures';
import { DAY, EPOCH, LIGHT_FACTS, rulesWith, TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import type { Universe } from '@/universe/universe';
import type { UniverseHost } from '@/universe/host';
import { board } from '../support/words';
import { makeRig, type Rig } from '../unit/server/rig';
import { WantedOut } from '../../server/shard/out/documents';
import type { ShardSession } from '../../server/shard/out/out';
import type { ServerMessage } from '@/core/contracts/wire';

const PERSON = JSON.parse(readFileSync(new URL('../../data/defs/rules/persons.json', import.meta.url), 'utf8')) as PersonRules;
const rules = rulesWith({ expiry: { craftRetention: 1e9 }, person: PERSON });
const HAB = 'module-hab';
const NODE = 'module-node';

/** Two rooms in a row with their tunnel, as a plan has it; laid out from one place. */
const slot = (id: string, accepts: string, y: number, join: TownPlan['slots'][number]['join'] = [], outline?: [number, number, number, number]): TownPlan['slots'][number] => ({ id, accepts: [accepts], at: [0, y], headingDeg: 0, join, after: [], ...(outline ? { outline } : {}) });
const APART = 8.5;
const planOn = (body: string, LAT: number, LON: number): TownPlan => ({
  id: 'row',
  name: 'A row',
  sites: [{ id: 'here', name: 'Here', body, lat: LAT / DEG, lon: LON / DEG, headingDeg: 0, spots: [] }],
  orbit: null,
  slots: [slot('hub', 'node', 0), slot('home', 'room', APART, [{ slot: 'hub', socket: 'a', own: 'b' }]), slot('wide', 'room', 60, [], [-9, -9, 9, 9])],
  spots: [],
});

interface Site {
  rg: HostRig;
  body: string;
  towns(): Settlements;
  /** The place `east` and `north` of the plan's origin, on the ground. */
  spot(east: number, north: number, up?: number): { p: Vec3; q: Quat };
  /** A craft put down there, asleep, `days` ahead. */
  put(id: string, vehicle: string, owner: string, east: number, north: number, days?: number): Vessel;
  /** The same in the air over it, awake. */
  over(id: string, owner: string, east: number, north: number, up: number, clockId?: string, vehicle?: string): void;
  walks(who: string, east: number, north: number, clockId: string): void;
  ask(who: string, id: string | null, op: SettlementAsk): SettlementOpResult;
  go(seconds: number): Promise<void>;
  /** The process dies and starts again from what the store held. */
  restart(stored?: StoredUniverse): Promise<void>;
  /** How high over the ground a vessel's middle is, m. */
  high(id: string): number;
}

let base: DefLibrary;
beforeAll(async () => {
  base = await loadLibrary();
});

/** `at`: beside a launch pad instead. */
async function site(which: 'moon' | 'air', at?: { body: string; lat: number; lon: number }, expiry: Partial<typeof rules.expiry> = {}): Promise<Site> {
  const [LAT, LON] = at ? [at.lat * DEG, at.lon * DEG] : [12 * DEG, 40 * DEG];
  const boxes = withBoxes(base, { truck: truck(base) });
  const body = at ? at.body : which === 'moon' ? homeMoonId(boxes)! : Object.keys(boxes.bodies).find((id) => boxes.bodies[id]!.atmosphere && id !== boxes.bodies[homeMoonId(boxes)!]!.parent && boxes.bodies[id]!.surface !== 'none' && boxes.bodies[id]!.radius > 3e6 && boxes.bodies[id]!.radius < 4e6)!;
  const spar: VehicleDef = { ...boxes.vehicles[NODE]!, id: 'test-spar', slotClass: 'spar' };
  // (On wheels, with somebody's seat.)
  const seated = { ...boxes.parts['jeep']!, id: 'test-jeep', modules: [...boxes.parts['jeep']!.modules, ...boxes.parts['truck']!.modules] };
  const jeep: VehicleDef = { ...boxes.vehicles['jeep']!, id: 'test-jeep', parts: [{ ...boxes.vehicles['jeep']!.parts[0]!, def: 'test-jeep' }] };
  const defs: DefLibrary = { ...boxes, parts: { ...boxes.parts, 'test-jeep': seated }, vehicles: { ...boxes.vehicles, 'test-spar': spar, 'test-jeep': jeep }, plans: { ...boxes.plans, row: planOn(body, LAT, LON) } };
  const { system } = setup(defs);
  const make = makersFor(defs);
  let stored: StoredUniverse | null = null;
  let held: { of: unknown; towns: Settlements } | null = null;
  const towns = (): Settlements => (held?.of === rg.u ? held : (held = { of: rg.u, towns: new Settlements(rg.u, stored) })).towns;
  const rg: HostRig = await hostRig({ ...rules, expiry: { ...rules.expiry, ...expiry } }, { shared: true, settlements: (id, revision) => towns().body(id, revision) }, { defs, system, epochTick: EPOCH });
  towns().attach(rg.host);
  const { radius, spin } = system.body(body);
  const up = v3.new(Math.cos(LAT) * Math.cos(LON), Math.cos(LAT) * Math.sin(LON), Math.sin(LAT));
  const east0 = v3.normalize(v3.cross(v3.new(0, 0, 1), up));
  const turn = quat.fromBasis(east0, v3.cross(up, east0), up);
  const spot: Site['spot'] = (east, north, height = 0) => {
    const dir = v3.normalize(v3.add(v3.scale(up, radius), quat.rotate(turn, v3.new(east, north, 0))));
    return { p: v3.scale(dir, radius + height), q: quat.normalize(quat.mul(quat.fromTo(up, dir), turn)) };
  };
  const built = (id: string, vehicle: string, owner: string): { doc: SettlementModule; bottom: number } => {
    if (!rg.u.crews.has(owner)) rg.u.account(owner);
    const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: owner, joinedTick: 0, ids: seededCraftIds() } });
    const doc: SettlementModule = { ...craftDocOf(defs, v, 0), p: [0, 0, 0], q: [0, 0, 0, 1], slot: null };
    // (Its solids, or the feet and wheels it stands on.)
    return { doc, bottom: Math.min(standing(doc, make).box[2]!, ...structureOf(v).feet.map((f) => f.z)) };
  };
  const enter = (id: string, vessel: Vessel, tick: number, clockId?: string): void => {
    // (It was never in a town: it is called what its craft is.)
    vessel.id = id;
    delete vessel.crafts[0]!.solo;
    vessel.r = quat.rotate(rg.host.frames.orientAt(body, tick / TPS), vessel.r);
    rg.host.enter(vessel, body, tick, clockId);
  };
  return {
    rg,
    body,
    towns,
    spot,
    put(id, vehicle, owner, east, north, days = 0) {
      const { doc, bottom } = built(id, vehicle, owner);
      const at = spot(east, north, -bottom);
      const vessel = vesselOf({ ...doc, name: `${owner} ${id}`, p: v3.toTuple(at.p), q: quat.toTuple(at.q) }, body, make);
      vessel.r = vessel.hold!.p;
      enter(id, vessel, rg.u.liveTick() + days * DAY);
      return vessel;
    },
    over(id, owner, east, north, height, clockId = 'live', vehicle = 'truck') {
      const { doc, bottom } = built(id, vehicle, owner);
      const at = spot(east, north, height - bottom);
      const tick = rg.u.tickOf(rg.u.clocks.get(clockId)!);
      const vessel = vesselOf({ ...doc, p: v3.toTuple(at.p), q: quat.toTuple(at.q) }, body, make);
      vessel.hold = null;
      vessel.surface = 'none';
      const turned = rg.host.frames.orientAt(body, tick / TPS);
      vessel.r = at.p;
      vessel.q = quat.normalize(quat.mul(turned, at.q));
      vessel.v = v3.cross(spin, quat.rotate(turned, at.p));
      vessel.w = quat.rotateInv(vessel.q, spin);
      enter(id, vessel, tick, clockId);
    },
    walks(who, east, north, clockId) {
      const { p } = spot(east, north);
      rg.u.account(who);
      const doc = { format: 1, id: `p-${who}`, account: who, name: who.toUpperCase(), frame: { kind: 'body', body }, mode: 'stand', p, up: v3.normalize(p), v: v3.zero(), q: null, hold: null, body: { suit: 'suit' }, clockId, tick: rg.u.tickOf(rg.u.clocks.get(clockId)!), upMs: rg.u.up } as unknown as PersonDoc;
      rg.u.persons.set(doc.id, { doc, island: null, goneUpMs: null });
    },
    ask: (who, id, op) => {
      if (!rg.u.pilots.has(who)) rg.u.connect(who, who);
      return towns().ask(who, id, op);
    },
    go: (seconds) => rg.fly(seconds, () => towns().pass()),
    async restart(from) {
      rg.u.flush(true);
      stored = from ?? rg.storage.read()!;
      await rg.restore(stored);
      towns().attach(rg.host);
      rg.host.settle();
    },
    high(id) {
      const { vessel, bodyId } = rg.host.vesselOf(id)!;
      if (bodyId !== body) throw new Error('it is elsewhere');
      return v3.len(vessel.r) - radius;
    },
  };
}

const said = (r: SettlementOpResult): string => (r.ok ? 'done' : r.reason);
const FOUND: SettlementAsk = { op: 'found', plan: 'row', at: null, name: 'First Light', owner: 'ann' };
const anchor = (vesselId: string, slot: string | null = null): SettlementAsk => ({ op: 'anchor', vesselId, settlement: null, slot });
const townOf = (s: Site): SettlementDoc => s.towns().documents()[0]!;
/** Every place a craft is in, as a store has it. */
function placesOf(stored: StoredUniverse, craft: string): string[] {
  const out: string[] = [];
  for (const v of stored.vessels.values()) if (v.status !== 'tombstone' && v.crafts.some((c) => c.craftId === craft)) out.push(v.vesselId);
  for (const [key, text] of stored.rows.get('settlement')!) if (!key.includes('@') && (JSON.parse(text as string) as SettlementDoc).modules.some((m) => m.craft === craft)) out.push(key);
  return out;
}

describe.each(['moon', 'air'] as const)('a town on a world: %s', (world) => {
  it('stands on every clock from the moment a module is anchored, and both who are hours apart stand on one roof', async () => {
    const s = await site(world);
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    s.put('car-ann', 'truck', 'ann', 40, 0);
    rg.seat('ann', 'car-ann');
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    expect(rg.u.row('hab')).toBeFalsy();
    const roof = standing(townOf(s).modules[0]!, makersFor(rg.u.defs)).box;
    const top = roof[5]! - roof[2]!;
    // Bob comes down on it three days ahead, Cat in the present.
    s.put('mule-bob', 'truck', 'bob', -60, 0, 3);
    const { clockId } = rg.seat('bob', 'mule-bob');
    s.over('car-bob', 'bob', 0, 0, top + 0.3, clockId);
    s.over('car-cat', 'cat', 0, 0, top + 0.3);
    rg.u.leave('bob');
    rg.seat('bob', 'car-bob', clockId);
    rg.seat('cat', 'car-cat');
    await s.go(6);
    // (An island whose crafts sleep stands at the tick at which they fell asleep: the clocks say how far apart they are.)
    expect(rg.u.tickOf(rg.u.clocks.get(clockId)!) - rg.u.liveTick()).toBe(3 * DAY);
    for (const id of ['car-bob', 'car-cat']) expect(rg.island(id)!.fixtures.map((f) => [f.id, f.revision])).toEqual([[townOf(s).id, townOf(s).revision]]);
    expect(s.high('car-bob')).toBeGreaterThan(top + 0.5);
    expect(s.high('car-bob')).toBeCloseTo(s.high('car-cat'), 2);
    expect(rg.fates.filter((f) => f.reason !== 'anchored')).toEqual([]);
  }, 60_000);

  it('is not built where a lander stands three days ahead: it is refused by name', async () => {
    const s = await site(world);
    s.put('hab', HAB, 'ann', 0, 0);
    s.put('heron', 'truck', 'bob', 1, 0, 3);
    expect(said(s.ask('ann', null, anchor('hab')))).toMatch(/^bob's .*heron stands there, 3 days ahead$/);
    expect(s.towns().documents()).toEqual([]);
    expect(s.rg.u.vessel('hab')).toBeTruthy();
  });

  it('puts whoever walks where a module will unfold on the ground beside it, on whatever clock they are', async () => {
    const s = await site(world);
    const { rg } = s;
    s.put('car-bob', 'truck', 'bob', 200, 0, 3);
    const { clockId } = rg.seat('bob', 'car-bob');
    expect(said(s.ask('ann', null, FOUND))).toBe('done');
    s.put('hab', HAB, 'ann', 0, 60);
    s.walks('bob', 7, 60, clockId);
    s.walks('cat', 20, 60, 'live');
    const stood = rg.u.persons.get('p-cat')!.doc.p;
    expect(said(s.ask('ann', townOf(s).id, anchor('hab', 'wide')))).toBe('done');
    const { p } = rg.u.persons.get('p-bob')!.doc;
    const from = quat.rotateInv(s.spot(0, 60).q, v3.sub(p, s.spot(0, 60).p));
    expect(Math.max(Math.abs(from.x), Math.abs(from.y))).toBeGreaterThan(9 + PERSON.size.r - 0.06);
    expect(Math.hypot(from.x, from.y)).toBeLessThan(12);
    expect(v3.len(p) - rg.u.system.body(s.body).radius).toBeCloseTo(0, 3);
    expect(rg.u.persons.get('p-cat')!.doc.p).toEqual(stood);
  });

  it('does not let anybody in through its walls: who comes in beside somebody at its wall stands outside too', async () => {
    const s = await site(world);
    const { u } = s.rg;
    Object.assign(u, { ground: () => 0 });
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const [hab] = townOf(s).modules;
    const { box } = standing(hab!, makersFor(u.defs));
    // Close to the long side, with the module where the first to come would stand.
    const at = s.spot(box[3]! + 0.6, 0);
    const up = v3.normalize(at.p);
    standAt(u, u.pilots.get('ann')!, { frame: { kind: 'body', body: s.body }, p: at.p, up, ahead: quat.rotate(at.q, v3.new(0, -1, 0)) }, 'live');
    const friends = ['bob', 'cat', 'dan', 'eve'];
    for (const who of friends) {
      u.connect(who, who);
      expect(u.enter(who, { kind: 'beside', account: 'ann' })).toMatchObject({ ok: true });
    }
    for (const who of friends) {
      const { p } = u.persons.get(who)!.doc;
      expect(v3.dist(p, at.p), who).toBeLessThan(4);
      expect(quat.rotateInv(quat.fromTuple(hab!.q), v3.sub(p, v3.fromTuple(hab!.p))).x, who).toBeGreaterThan(box[3]!);
    }
  });

  it('is not made of a craft somebody sits in', async () => {
    const s = await site(world);
    s.put('car', 'truck', 'ann', 0, 0);
    s.rg.seat('ann', 'car');
    expect(said(s.ask('ann', null, anchor('car')))).toBe('You are still inside');
  });

  it('lifts a module once, however often it is asked, and it can be anchored again', async () => {
    const s = await site(world);
    const { rg } = s;
    const was = s.put('hab', HAB, 'ann', 0, 0).hold!.p;
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const { id } = townOf(s);
    expect(said(s.ask('ann', id, { op: 'lift', craft: 'hab' }))).toBe('done');
    expect(said(s.ask('ann', id, { op: 'lift', craft: 'hab' }))).toBe(`It does not stand in ${townOf(s).name}`);
    const there = [...rg.u.vessels.values()].filter((v) => v.crafts.some((c) => c.craftId === 'hab'));
    expect(there).toHaveLength(1);
    expect(there[0]!.crafts[0]).toMatchObject({ ownerId: 'ann' });
    expect(v3.dist(rg.host.vesselOf(there[0]!.id)!.vessel.hold!.p, was)).toBeLessThan(1e-6);
    await s.go(1);
    expect(said(s.ask('ann', null, anchor(there[0]!.id)))).toBe('done');
    expect(townOf(s)).toMatchObject({ id, modules: [{ craft: 'hab', owner: 'ann' }] });
    expect(rg.fates.every((f) => f.reason === 'anchored')).toBe(true);
  });
});

/** How high the roof of a module is over what it stands on, m. */
const roofOf = (s: Site, craft: string): number => {
  const { box } = standing(townOf(s).modules.find((m) => m.craft === craft)!, makersFor(s.rg.u.defs));
  return box[5]! - box[2]!;
};

describe.each([['moon', 'truck'], ['air', 'truck'], ['moon', 'test-jeep']] as const)('what stands on a roof: %s, %s', (world, vehicle) => {
  it('keeps the module where it is, with somebody at the wheel or nobody, days ahead or now', async () => {
    const s = await site(world);
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const { id } = townOf(s);
    s.put('mule', 'truck', 'bob', -200, 0, 3);
    const { clockId } = rg.seat('bob', 'mule');
    s.over('car-bob', 'bob', 0, 0, roofOf(s, 'hab') + 0.1, clockId, vehicle);
    rg.u.leave('bob');
    rg.seat('bob', 'car-bob', clockId);
    await s.go(8);
    const high = s.high('car-bob');
    const lift = (): string => said(s.ask('ann', id, { op: 'lift', craft: 'hab' }));
    expect(lift()).toMatch(/^BOB's .* stands on it, 3 days ahead$/);
    rg.u.leave('bob');
    // (Its driver gone, it comes home to the present with them.)
    await s.go(1);
    expect(rg.u.row('car-bob')).toMatchObject({ status: 'passive', landed: true });
    expect(lift()).toMatch(/^BOB's .* stands on it$/);
    expect(s.high('car-bob')).toBeCloseTo(high, 2);
    rg.u.remove('car-bob', 'recovered', true);
    rg.host.settle();
    expect(lift()).toBe('done');
  }, 60_000);

  it('comes down when the module under it is lost, though nobody is near', async () => {
    const s = await site(world);
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const { id } = townOf(s);
    s.put('beside', 'truck', 'cat', 30, 0);
    const beside = s.high('beside');
    s.put('mule', 'truck', 'bob', -200, 0, 3);
    const { clockId } = rg.seat('bob', 'mule');
    const top = roofOf(s, 'hab');
    s.over('car-bob', 'bob', 0, 0, top + 0.1, clockId, vehicle);
    s.over('car-dan', 'dan', 0, -40, 0.1, 'live', vehicle);
    s.over('car-cat', 'cat', 0, 0, top + 0.1, 'live', vehicle);
    rg.u.leave('bob');
    for (const [who, car, clock] of [['bob', 'car-bob', clockId], ['cat', 'car-cat', null], ['dan', 'car-dan', null]] as const) rg.seat(who, car, clock);
    await s.go(8);
    for (const who of ['bob', 'cat', 'dan']) rg.u.leave(who);
    await s.go(1);
    const cars = ['car-bob', 'car-cat'];
    const ground = s.high('car-dan');
    for (const car of cars) {
      expect(rg.u.row(car)).toMatchObject({ status: 'passive', landed: true });
      expect(s.high(car)).toBeGreaterThan(ground + top - 0.5);
    }
    s.towns().report(id, { key: { craft: 'hab', part: 'hull' }, zone: '', damage: 1.2, by: 'car' });
    s.towns().pass();
    rg.host.settle();
    expect(townOf(s).modules).toEqual([]);
    await s.go(1);
    // (On their way down the server stops: they go on from there.)
    await s.restart();
    await s.go(12);
    for (const car of cars) {
      expect(rg.u.row(car), car).toMatchObject({ status: 'passive', landed: true });
      expect(s.high(car), car).toBeLessThan(ground + 0.6);
    }
    expect(s.high('beside')).toBeCloseTo(beside, 6);
    expect(rg.seen.some((e) => e.kind === 'notice' && e.accountIds.includes('ann') && /is destroyed$/.test(e.text))).toBe(true);
  }, 60_000);
});

describe('an evening of building, and a server that is killed', () => {
  it('has every craft in one place at every batch, and goes on from each', async () => {
    const s = await site('moon');
    const { rg } = s;
    const crafts = ['hub', 'hab', 'store'];
    s.put('car-ann', 'truck', 'ann', 30, 0);
    s.put('car-bob', 'truck', 'bob', -30, 0, 3);
    rg.seat('ann', 'car-ann');
    rg.seat('bob', 'car-bob');
    s.put('hub', NODE, 'ann', 0, 0);
    s.put('hab', HAB, 'ann', 0, APART);
    s.put('store', 'module-store', 'ann', 25, 25);
    rg.u.flush();
    const first = rg.storage.batches.length;
    const step = async (op: SettlementAsk): Promise<void> => {
      expect(said(s.ask('ann', townOf(s)?.id ?? null, op))).toBe('done');
      rg.u.flush();
      // (What stands beside a new module wakes, and must lie still again before it can be anchored.)
      await s.go(3);
      rg.u.flush();
    };
    await step(FOUND);
    await step(anchor('hub', 'hub'));
    await step(anchor('hab', 'home'));
    expect(townOf(s).links).toHaveLength(1);
    await step(anchor('store'));
    s.towns().order(townOf(s).id, { op: 'drive', key: { craft: 'hub', part: 'l' }, joint: 'door', to: 'open', by: 'ann' });
    await s.go(0.3);
    await step({ op: 'lift', craft: 'store' });
    await step({ op: 'edit', craft: null, name: 'Second Light' });
    const { batches } = rg.storage;
    const last = townOf(s);
    expect(batches.length - first).toBeGreaterThan(8);

    const stored = emptyStored();
    const kills: StoredUniverse[] = [];
    batches.forEach((b, i) => {
      applyBatch(stored, b);
      if (i < first) return;
      for (const c of crafts) expect(placesOf(stored, c), `${c} after batch ${b.seq}`).toHaveLength(1);
      kills.push(copyStored(stored));
    });
    for (const kill of kills) {
      await s.restart(kill);
      const doc = s.towns().documents()[0];
      for (const c of crafts) {
        const on = rg.u.carriers.of(c);
        expect(on?.kind === 'settlement').toBe(doc?.modules.some((m) => m.craft === c) ?? false);
        expect(on).not.toBeNull();
      }
      await s.go(0.3);
      const now = s.towns().documents()[0];
      if (now && now.modules.length > 0) for (const car of ['car-ann', 'car-bob']) expect(rg.island(car)!.fixtures.map((f) => f.revision)).toEqual([now.revision]);
    }
    expect(townOf(s)).toEqual(last);
  }, 120_000);

  it('goes back to the ground that was there when an island was last written down', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    s.put('store', 'module-store', 'ann', 20, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const box = standing(townOf(s).modules[0]!, makersFor(rg.u.defs)).box;
    s.over('car-bob', 'bob', 0, 0, box[5]! - box[2]! + 0.2);
    rg.seat('bob', 'car-bob');
    await s.go(2);
    const high = s.high('car-bob');
    expect(said(s.ask('ann', null, anchor('store')))).toBe('done');
    await s.go(1);
    // (The journal from before the store was anchored is replayed on the town of then: `restore` throws when it does not end alike.)
    await s.restart();
    expect(s.high('car-bob')).toBeCloseTo(high, 3);
    await s.go(1);
    expect(s.high('car-bob')).toBeCloseTo(high, 3);
    expect(rg.island('car-bob')!.fixtures).toMatchObject([{ revision: townOf(s).revision }]);
  }, 60_000);
});

describe('doors', () => {
  it('no message opens one: only a deed of the server does, and then it moves on every clock', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hub', NODE, 'ann', 0, 0);
    s.put('car-ann', 'truck', 'ann', 30, 0);
    s.put('car-bob', 'truck', 'bob', -30, 0, 3);
    rg.seat('ann', 'car-ann');
    rg.seat('bob', 'car-bob');
    expect(said(s.ask('ann', null, anchor('hub')))).toBe('done');
    const { id } = townOf(s);
    const open = { op: 'drive', key: { craft: 'hub', part: 'a' }, joint: 'door', to: 'open', by: 'ann' } as const;
    for (const deed of [open, { op: 'mend', key: open.key, by: 'ann' }, { op: 'vacate', craft: 'hub' }, { op: 'constructor' }]) {
      expect(said(s.ask('ann', id, deed as unknown as SettlementAsk))).toBe('The game cannot do that yet');
    }
    expect(s.towns().now(id)!.state!.drives).toEqual([]);
    await s.go(0.2);
    expect(said(s.towns().order(id, open))).toBe('done');
    await s.go(3);
    for (const car of ['car-ann', 'car-bob']) expect(rg.island(car)!.fixtures[0]!.drives).toMatchObject([{ key: open.key, joint: 'door', from: 0, to: 0.62 }]);
    expect(said(s.towns().order(id, { ...open, joint: 'nothing' }))).toBe('Nothing moves there');
    expect(said(s.towns().order(id, { ...open, to: 'half' }))).toBe('It does not go there');
  }, 60_000);

  it('a hundred people who look at a town hear of a door that opens, and the server writes it down once', async () => {
    const s = await site('moon');
    s.put('hub', NODE, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hub')))).toBe('done');
    await s.go(0.2);
    const { id } = townOf(s);
    const wanted = new WantedOut(s.towns().sources);
    s.towns().onState = (town) => wanted.stirred(town);
    const people = Array.from({ length: 100 }, () => ({}) as ShardSession);
    const heard = (nowMs: number): ServerMessage[] =>
      people.flatMap((p) => {
        const out: ServerMessage[] = [];
        if (wanted.due(p, nowMs)) wanted.push(p, out);
        return out;
      });
    for (const p of people) {
      wanted.holds(p, id);
      wanted.want(p, [{ kind: 'settlement', id, revision: 0 }, { kind: 'settlementState', id, revision: 0 }]);
    }
    const written = vi.spyOn(JSON, 'stringify');
    try {
      expect(heard(0)).toHaveLength(200);
      expect(written.mock.calls.length).toBeLessThanOrEqual(2);
      expect(said(s.towns().order(id, { op: 'drive', key: { craft: 'hub', part: 'a' }, joint: 'door', to: 'open', by: 'ann' }))).toBe('done');
      written.mockClear();
      const told = heard(2000);
      expect(told).toHaveLength(100);
      expect(told.every((m) => m.type === 'document' && m.kind === 'settlementState' && m.revision === s.towns().now(id)!.state!.seq)).toBe(true);
      expect(written.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      written.mockRestore();
    }
  }, 60_000);

  it('what turns in a town goes as fast as its maker says', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('ops', 'module-ops', 'ann', 0, 0);
    s.put('car-ann', 'truck', 'ann', 30, 0);
    rg.seat('ann', 'car-ann');
    expect(said(s.ask('ann', null, anchor('ops')))).toBe('done');
    await s.go(0.2);
    const { id } = townOf(s);
    const [key, joint] = [{ craft: 'ops', part: 'hull' }, 'dish-tilt'];
    const turned = (): number => {
      const [at, still] = [joint, 'dish-turn'].map((j) => s.towns().frame({ kind: 'part', ...key, joint: j })!.q);
      return v3.len(quat.toRotVec(quat.mul(quat.conj(still!), at!)));
    };
    const { rate } = rg.u.defs.parts[rg.u.defs.vehicles['module-ops']!.parts[0]!.def]!.modules.find((m) => m.type === 'drive' && m.joint === joint) as DriveModuleDef;
    expect(said(s.towns().order(id, { op: 'drive', key, joint, to: 60, by: 'ann' }))).toBe('done');
    await s.go(1);
    const from = turned();
    await s.go(2);
    expect((turned() - from) / 2).toBeCloseTo(rate, 1);
    await s.go(3);
    expect(turned()).toBeCloseTo(60 * DEG, 3);
  }, 60_000);

  it('a hand on one opens it for everybody, but only the hand of who may', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hub', NODE, 'cat', 0, 0);
    s.put('car-ann', 'truck', 'ann', 30, 0);
    s.put('car-bob', 'truck', 'bob', -30, 0, 3);
    rg.seat('ann', 'car-ann');
    rg.seat('bob', 'car-bob');
    expect(said(s.ask('cat', null, anchor('hub')))).toBe('done');
    expect(said(s.ask('cat', townOf(s).id, { op: 'edit', craft: 'hub', access: { use: 'owner', take: 'owner', edit: 'owner' } }))).toBe('done');
    await s.go(0.2);
    const island = rg.island('car-ann')!;
    const say = (accountId: string, what: object): void => {
      const rec = rg.u.islands.get(island.id)!;
      islandInput(rg.u, rec, { ...stamp(rec, island.tick), accountId, ...what } as IslandInput);
      rg.host.settle();
    };
    const up = { x: 0, y: 0, z: 1 };
    for (const [account, x] of [['cat', 0.3], ['dan', -0.3]] as const) {
      const person = { id: account, account, frame: { kind: 'part', craft: 'hub', part: 'hull' }, mode: 'stand', p: { x, y: 2, z: -1.05 }, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0, timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null, body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [] };
      say(account, { kind: 'enter', person: encodePerson(person as unknown as Person) });
    }
    const open = (account: string): void => {
      const offer = island.offers(account).find((o) => o.verb === 'open')!;
      expect(offer.blocked, account).toBe(account === 'cat' ? null : 'Its owner lets nobody else do that');
      say(account, { kind: 'act', station: 0, action: 0, arg: { kind: 'use', key: offer.key, verb: offer.verb, item: offer.item } });
    };
    open('dan');
    await s.go(2);
    expect(s.towns().now(townOf(s).id)!.state!.drives).toEqual([]);
    open('cat');
    await s.go(3);
    for (const car of ['car-ann', 'car-bob']) expect(rg.island(car)!.fixtures[0]!.drives, car).toMatchObject([{ key: { craft: 'hub' }, joint: 'door', to: 0.62 }]);
  }, 60_000);

  it('a ship that stands ready lets the same people in by hand as from the menu', async () => {
    for (const [access, who, mates, lets] of [['crew', 'a friend', false, true], ['anyone', 'a stranger', false, true], ['owner', 'a crew mate', true, false]] as const) {
      const { rg } = await site('moon');
      const { u } = rg;
      for (const a of ['ann', 'bob']) u.connect(a, a.toUpperCase());
      if (access === 'crew') for (const [a, b] of [['ann', 'bob'], ['bob', 'ann']] as const) u.account(a).links.add(b);
      if (mates) u.crews = crewsOf([{ format: 1, id: 'both', name: 'Both', members: { ann: 'lead', bob: 'member' }, invited: {} }]);
      const ready = u.prepare('ann', { site: 'ka-lae', pad: null, name: 'Ready', access }, LIGHT_FACTS);
      if (!ready.ok) throw new Error(ready.reason);
      const { craftId } = u.vessel(ready.vesselId)!.crafts[0]!;
      for (const act of ['use', 'take'] as const) expect(rg.host.rights('bob', craftId, act), `${who}: ${act}`).toBe(lets);
      expect(rg.host.rights('bob', craftId, 'edit'), who).toBe(false);
      expect(u.attach('bob', ready.vesselId).ok, who).toBe(lets);
    }
  }, 60_000);

  it('two rooms are parted when both doors are shut', async () => {
    const s = await site('moon');
    s.put('hub', NODE, 'ann', 0, 0);
    s.put('hab', HAB, 'ann', 0, APART);
    expect(said(s.ask('ann', null, FOUND))).toBe('done');
    const { id } = townOf(s);
    expect(said(s.ask('ann', id, anchor('hub', 'hub')))).toBe('done');
    expect(said(s.ask('ann', id, anchor('hab', 'home')))).toBe('done');
    const [a, b] = [{ craft: 'hub', part: 'a' }, { craft: 'hab', part: 'b' }];
    const door = (to: string): SettlementOpResult => s.towns().order(id, { op: 'drive', key: a, joint: 'door', to, by: 'ann' });
    expect(said(door('open'))).toBe('done');
    await s.go(3);
    expect(said(s.ask('ann', id, { op: 'part', a, b }))).toBe('Shut both doors first');
    expect(said(door('shut'))).toBe('done');
    await s.go(3);
    expect(said(s.ask('ann', id, { op: 'part', a, b }))).toBe('done');
    expect(townOf(s).links).toEqual([]);
    expect(said(s.ask('ann', id, { op: 'join', a, b }))).toBe('done');
    expect(townOf(s).links).toHaveLength(1);
  }, 60_000);
});

describe('whose it is', () => {
  it('a guest changes nothing, a crew builds on together, and what stands counts for whoever placed it', async () => {
    const s = await site('moon');
    const { rg } = s;
    rg.u.crews = crewsOf([{ format: 1, id: 'crew', name: 'Moon Crew', members: { ann: 'lead', ben: 'member' }, invited: {} }]);
    expect(said(s.ask('ann', null, { ...FOUND, owner: 'crew' }))).toBe('done');
    const { id } = townOf(s);
    s.put('hub', NODE, 'ben', 0, 0);
    s.put('hab', HAB, 'eve', 0, APART);
    expect(said(s.ask('eve', id, anchor('hab', 'home')))).toBe('This town belongs to another crew');
    expect(said(s.ask('ben', id, anchor('hub', 'hub')))).toBe('done');
    expect(said(s.ask('eve', id, { op: 'lift', craft: 'hub' }))).toBe('hub belongs to ben'.replace('hub', townOf(s).modules[0]!.name));
    expect(rg.u.towns!.placedBy('ben')).toBe(1);
    expect(said(s.ask('eve', null, { ...FOUND, at: { ...townOf(s).site!, body: s.body, heading: 0 }, plan: null, owner: 'eve' }))).toMatch(/^First Light is too near/);
  });

  it('whoever founds for a crew has no more empty places than one who founds for themselves', async () => {
    const s = await site('moon', undefined, { structureSlots: 3 });
    s.rg.u.crews = crewsOf([{ format: 1, id: 'crew', name: 'Moon Crew', members: { ann: 'lead', ben: 'member' }, invited: {} }]);
    const at = (n: number): SettlementAsk => ({ op: 'found', plan: null, at: { body: s.body, lat: 0.1 * n, lon: 0.5, heading: 0 }, name: `Place ${n}`, owner: 'crew' });
    for (const n of [1, 2, 3]) expect(said(s.ask('ann', null, at(n)))).toBe('done');
    for (const who of ['ann', 'ben']) expect(said(s.ask(who, null, at(4)))).not.toBe('done');
    expect(said(s.ask('eve', null, { ...at(4), owner: 'eve' } as SettlementAsk))).toBe('done');
  });

  it('an empty place is forgotten after a month, and one with a module never', async () => {
    const s = await site('moon');
    const { rg } = s;
    expect(said(s.ask('ann', null, FOUND))).toBe('done');
    await s.restart();
    expect(s.towns().documents()).toHaveLength(1);
    rg.wait(TOWN_RULES.emptyMs / 1000 + 1);
    expect(s.towns().documents()).toEqual([]);
    expect(said(s.ask('ann', null, FOUND))).toBe('done');
    s.put('hub', NODE, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hub', 'hub')))).toBe('done');
    rg.wait(TOWN_RULES.emptyMs / 1000 + 1);
    expect(townOf(s).modules).toHaveLength(1);
  });

  it('a module on the ground is scrapped when nobody is near, and never out of a town', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hub', NODE, 'ann', 0, 0);
    s.put('hab', HAB, 'ann', 60, 0);
    s.walks('bob', 50, 0, 'live');
    expect(said(s.ask('ann', null, anchor('hub')))).toBe('done');
    expect(s.towns().scrap('ann', 'hub')).toBe(`It stands in ${townOf(s).name}: lift it first`);
    expect(s.towns().scrap('ann', 'hab')).toMatch(/^BOB is only 10 m away$/);
    rg.u.persons.delete('p-bob');
    expect(s.towns().scrap('ann', 'hab')).toBeNull();
    expect(rg.u.carriers.of('hab')).toBeNull();
  });
});

describe('a launch pad', () => {
  it('is nobody\'s building ground, nor is what stands beside it', async () => {
    const place = Object.values(base.sites).find((x) => x.pads.length > 0)!;
    const at = padsOf((await hostRig(rules)).u).get(`${place.id}/${place.pads[0]!.id}`)!;
    const s = await site('moon', { body: place.bodyId, lat: at.latitude / DEG, lon: at.longitude / DEG });
    s.put('hab', HAB, 'ann', at.towRadius, 0);
    s.put('store', 'module-store', 'ann', at.towRadius + 3000, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toMatch(/^Too near a launch pad/);
    expect(s.towns().documents()).toEqual([]);
    expect(said(s.ask('ann', null, anchor('store')))).toBe('done');
  });
});

describe('blows', () => {
  it('are summed to one change, can be mended, and take a module and its tunnel at the last', async () => {
    const s = await site('moon');
    expect(said(s.ask('ann', null, FOUND))).toBe('done');
    s.put('hub', NODE, 'ann', 0, 0);
    s.put('hab', HAB, 'ann', 0, APART);
    const { id } = townOf(s);
    expect(said(s.ask('ann', id, anchor('hub', 'hub')))).toBe('done');
    expect(said(s.ask('ann', id, anchor('hab', 'home')))).toBe('done');
    const before = townOf(s).revision;
    const key = { craft: 'hub', part: 'a' };
    const hit = (part: string, damage: number): void => s.towns().report(id, { key: { ...key, part }, zone: '', damage, by: 'car' });
    hit('a', 0.2);
    hit('a', 0.2);
    hit('l', 0.3);
    s.towns().pass();
    expect(townOf(s).revision).toBe(before + 1);
    const partsOf = (craft: string): SettlementModule['parts'] => townOf(s).modules.find((m) => m.craft === craft)!.parts;
    expect(partsOf('hub')).toMatchObject({ a: { damage: 0.4 }, l: { damage: 0.3 } });
    expect(said(s.towns().order(id, { op: 'mend', key: { ...key, part: 'l' }, by: 'ann' }))).toBe('done');
    expect(partsOf('hub')['l']?.damage ?? 0).toBe(0);
    hit('a', 0.7);
    s.towns().pass();
    expect(partsOf('hub')).toMatchObject({ a: { damage: 1 } });
    // What rubs on a wreck says nothing new.
    const { revision } = townOf(s);
    hit('a', 1);
    s.towns().pass();
    expect(townOf(s).revision).toBe(revision);
    // With its hull goes the whole module, and the tunnel to it.
    hit('hull', 1.2);
    s.towns().pass();
    expect(townOf(s)).toMatchObject({ revision: revision + 1, modules: [{ craft: 'hab' }], links: [] });
    expect(s.rg.u.carriers.of('hub')).toBeNull();
  });

  it('that take a crew\'s module are told to everybody in the crew', async () => {
    const s = await site('moon');
    s.rg.u.crews = crewsOf([{ format: 1, id: 'crew', name: 'Moon Crew', members: { ann: 'lead', ben: 'member' }, invited: {} }]);
    s.put('hab', HAB, 'crew', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    s.towns().report(townOf(s).id, { key: { craft: 'hab', part: 'hull' }, zone: '', damage: 1.2, by: 'car' });
    await s.go(1);
    expect(s.rg.seen.flatMap((e) => (e.kind === 'notice' && /is destroyed$/.test(e.text) ? e.accountIds : [])).sort()).toEqual(['ann', 'ben']);
  });

  it.each([
    ['is', { mode: 'stand', q: null }],
    ['floats', { mode: 'float', q: quat.identity() }],
  ] as const)('put whoever %s in a room that is lost on the ground where it was', async (_, how) => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    s.walks('bob', 0, 30, 'live');
    const bob = rg.u.persons.get('p-bob')!;
    rg.u.persons.set('p-bob', { ...bob, doc: { ...bob.doc, ...how, frame: { kind: 'part', craft: 'hab', part: 'hull' }, p: v3.new(1, 0, 0.5) } });
    const was = rg.u.present!.whereIs('p-bob')!.p;
    s.towns().report(townOf(s).id, { key: { craft: 'hab', part: 'hull' }, zone: '', damage: 2, by: 'car' });
    s.towns().pass();
    const now = rg.u.present!.whereIs('p-bob')!;
    expect(now.bodyId).toBe(s.body);
    expect(v3.dist(v3.normalize(now.p), v3.normalize(was)) * v3.len(was)).toBeLessThan(0.01);
    expect(v3.len(now.p) - rg.u.system.body(s.body).radius).toBeCloseTo(0, 3);
    expect(rg.u.persons.get('p-bob')!.doc).toMatchObject({ mode: 'stand', q: null });
  });

  it('do not put whoever floats there among others into the ground', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    s.put('car-ann', 'truck', 'ann', 40, 0);
    rg.seat('ann', 'car-ann');
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    await s.go(1);
    const { id } = rg.island('car-ann')!;
    s.walks('bob', 0, 30, 'live');
    const bob = rg.u.persons.get('p-bob')!;
    rg.u.persons.set('p-bob', { ...bob, island: id, doc: { ...bob.doc, mode: 'float', q: quat.identity(), frame: { kind: 'part', craft: 'hab', part: 'hull' }, p: v3.new(1, 0, 0.5) } });
    s.towns().report(townOf(s).id, { key: { craft: 'hab', part: 'hull' }, zone: '', damage: 2, by: 'car' });
    s.towns().pass();
    const put = rg.journal(id).flatMap((row) => (row.kind === 'input' && (row.input as IslandInput).kind === 'person' ? [(row.input as { op: { op: string; p: Vec3 } }).op] : [])).filter((op) => op.op === 'frame');
    expect(put).toHaveLength(1);
    // Their hips are where the island has them, and their feet on the ground.
    expect(v3.len(put[0]!.p) - rg.u.system.body(s.body).radius).toBeCloseTo(HIPS, 3);
  });

  it('are told to an island once, however often it is looked at', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    s.put('car-ann', 'truck', 'ann', 40, 0);
    rg.seat('ann', 'car-ann');
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    await s.go(1);
    const told = (): number => rg.journal(rg.island('car-ann')!.id).filter((row) => row.kind === 'input' && (row.input as IslandInput).kind === 'fixture').length;
    const before = told();
    s.towns().report(townOf(s).id, { key: { craft: 'hab', part: 'hull' }, zone: '', damage: 0.2, by: 'car' });
    s.towns().pass();
    s.towns().pass();
    expect(told()).toBe(before + 1);
    expect(rg.island('car-ann')!.fixtures).toMatchObject([{ revision: townOf(s).revision }]);
  });

  it('come from what falls out of the sky with nobody aboard, however fast its time goes', async () => {
    const s = await site('moon');
    const { rg } = s;
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    const { id } = townOf(s);
    s.put('mule', 'truck', 'bob', -200, 0, 3);
    const { clockId } = rg.seat('bob', 'mule');
    // (While it falls for three minutes the ground turns away under it, by a third of w g t^3.)
    const { mu, radius, spin } = rg.u.system.body(s.body);
    const g = mu / radius ** 2;
    const drift = (v3.len(spin) * g * (60_000 / g) ** 1.5) / 3;
    s.over('car-bob', 'bob', -drift, 0, 30_000, clockId);
    rg.u.leave('bob');
    rg.seat('bob', 'car-bob', clockId);
    await s.go(0.5);
    rg.u.leave('bob');
    await s.go(5);
    expect(rg.events.filter((e) => e.type === 'collision' && JSON.stringify(e).includes(id))).not.toEqual([]);
    expect(townOf(s).revision).toBeGreaterThan(2);
  }, 60_000);
});

describe('a station', () => {
  it('has its first piece in place by its orbit, the next by its dock, and neither when they are lost', async () => {
    const s = await site('moon');
    const { rg } = s;
    const plan = rg.u.defs.plans!['first-station']!;
    const body = rg.u.system.body(plan.orbit!.body);
    const piece = (id: string, vehicle: string, lean: number): Vessel => {
      rg.u.account('ann');
      const v = assembleVessel(rg.u.defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: 'ann', joinedTick: 0, ids: seededCraftIds() } });
      const pole = v3.normalize(body.spin);
      const node = v3.normalize(v3.cross(pole, v3.new(0, 1, 0)));
      const way = quat.rotate(quat.fromAxisAngle(node, lean * DEG), v3.cross(pole, node));
      const r = body.radius + plan.orbit!.altitude;
      v.r = v3.scale(node, r);
      v.v = v3.scale(way, Math.sqrt(body.mu / r));
      v.hold = null;
      v.surface = 'none';
      computeMassProps(v);
      return v;
    };
    const spar = piece('spar', 'test-spar', plan.orbit!.inclinationDeg);
    const node = piece('node', NODE, plan.orbit!.inclinationDeg);
    const [b, a] = [partIndex(spar, 'spar/b'), partIndex(node, 'node/a')];
    dockMerge(spar, node, b, a, rg.u.liveTick(), snapPose(spar, node, b, a));
    computeMassProps(spar);
    rg.host.enter(spar, body.id, rg.u.liveTick());
    rg.host.enter(piece('tilted', 'test-spar', plan.orbit!.inclinationDeg + 3), body.id, rg.u.liveTick());

    expect(said(s.ask('ann', null, { op: 'found', plan: plan.id, at: null, name: 'Ring', owner: 'ann' }))).toBe('done');
    const { id } = townOf(s);
    expect(said(s.ask('ann', id, { op: 'fill', slot: 'spar', craft: 'tilted' }))).toBe("Its orbit is tilted 3 degrees from the plan's");
    expect(said(s.ask('ann', id, { op: 'fill', slot: 'spar', craft: 'spar' }))).toBe('done');
    expect(townOf(s).filled).toEqual({ spar: 'spar' });
    s.towns().pass();
    expect(townOf(s).filled).toEqual({ spar: 'spar', 'node-1': 'node' });
    await s.restart();
    expect(townOf(s).filled).toEqual({ spar: 'spar', 'node-1': 'node' });
    rg.u.remove(rg.u.carriers.of('node')!.kind === 'vessel' ? (rg.u.carriers.of('node') as { vesselId: string }).vesselId : '', 'destroyed', true);
    rg.host.settle();
    rg.wait(2);
    s.towns().pass();
    expect(townOf(s).filled).toEqual({});
  });
});

describe('what the store holds', () => {
  it('a town no build here reads stays in the store and the universe opens without it', async () => {
    const s = await site('moon');
    s.put('hab', HAB, 'ann', 0, 0);
    expect(said(s.ask('ann', null, anchor('hab')))).toBe('done');
    s.rg.u.flush();
    const stored = s.rg.storage.read()!;
    const { id } = townOf(s);
    stored.rows.get('settlement')!.set(id, '{"format":99}');
    const storage = new MemoryStorage(Infinity, stored, true);
    const u = restoreUniverse({ defs: s.rg.u.defs, system: s.rg.u.system, rules, time: new ManualTime(stored.upMs, stored.wallMs), storage, epochTick: EPOCH, shared: true }, stored);
    expect(new Settlements(u, stored).documents()).toEqual([]);
    expect(u.effects.some((e) => e.kind === 'log' && e.detail.startsWith(id))).toBe(true);
    u.flush(true);
    expect(storage.read()!.rows.get('settlement')!.get(id)).toBe('{"format":99}');
  });
});

describe('on the server', () => {
  it('a module is anchored by a message, the island beside it is told, and both are as they were after a restart', async () => {
    const a = await makeRig(null, { rules: 'default' });
    const { defs, body } = { defs: base, body: homeMoonId(base)! };
    const inside = (r: Rig): { host: UniverseHost; port: Universe } => r.core as unknown as { host: UniverseHost; port: Universe };
    const { host, port: u } = inside(a);
    const make = makersFor(defs);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    await a.run(0.2);
    for (const [id, vehicle, east] of [['hab', HAB, 0], ['car', 'solstice-kestrel', 60]] as const) {
      const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: 'acc-1', joinedTick: 0, ids: seededCraftIds() } });
      const doc: SettlementModule = { ...craftDocOf(defs, v, 0), p: [0, 0, 0], q: [0, 0, 0, 1], slot: null };
      const up = v3.normalize(v3.new(1, east / u.system.body(body).radius, 0.2));
      const p = v3.scale(up, u.system.body(body).radius - standing(doc, make).box[2]!);
      const vessel = vesselOf({ ...doc, p: v3.toTuple(p), q: quat.toTuple(quat.fromTo(v3.new(0, 0, 1), up)) }, body, make);
      vessel.id = id;
      delete vessel.crafts[0]!.solo;
      vessel.r = quat.rotate(host.frames.orientAt(body, u.liveTick() / TPS), vessel.hold!.p);
      host.enter(vessel, body, u.liveTick());
    }
    a.client(1, board(1, 'car'));
    await a.run(1);
    expect(a.seat(1, 1)?.result).toMatchObject({ ok: true, craft: 'car' });
    a.client(1, { type: 'manage', cmdId: 7, ask: { kind: 'settlement', settlement: null, op: anchor('hab') } }, { type: 'manage', cmdId: 8, ask: { kind: 'scrap', craft: 'hab' } });
    await a.run(1);
    const answers = a.said.filter((m) => m.t === 'cmd');
    expect(answers).toMatchObject([{ cmdId: 7, ok: true }, { cmdId: 8, ok: false }]);
    const [id] = [...a.stored.rows.get('settlement')!.keys()] as [string];
    a.client(1, { type: 'want', docs: [{ kind: 'settlement', id, revision: 0 }] });
    await a.run(0.5);
    expect((a.messages.get(1) ?? []).filter((m) => m.type === 'document')).toMatchObject([{ kind: 'settlement', id }]);
    const has = (r: Rig): unknown => [...inside(r).host.islands.values()].map((h) => h.island.fixtures.map((f) => [f.id, f.revision]));
    expect(has(a)).toEqual([[[id, 2]]]);
    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.1);
    const b = await a.restart(20);
    expect(b.last('ready')).toMatchObject({ restored: true, restoredInexact: [] });
    expect(has(b)).toEqual([[[id, 2]]]);
    expect(inside(b).port.carriers.of('hab')).toEqual({ kind: 'settlement', settlement: id });
  }, 60_000);
});
