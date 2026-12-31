/**
 * ONE TANK FOR SHIPS OF ALL CLOCKS, and what is left when the sun has set. Whoever pumps, however it ends and whenever the server
 * dies: what is in the tank, in the ships and on its way is the same all the time. On a world without air and on one with it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { SettlementAsk, SettlementDoc, SettlementModule, SettlementOpResult } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import type { StoredUniverse } from '@/core/contracts/universe';
import { homeMoonId } from '@/core/defs/home';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { KWH } from '@/sim/assembly';
import { BodyFrames } from '@/sim/island';
import { vesselOf } from '@/sim/settlement/anchor';
import { portsOf, standing } from '@/sim/settlement/build';
import { craftDocOf } from '@/sim/settlement/craft';
import { makersFor } from '@/sim/settlement/makers';
import { readPower, tankOf } from '@/sim/settlement/state';
import { assembleVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { dockMerge } from '@/sim/vessel/dock';
import type { LineAnswer, LineAsk } from '@/universe/exchange';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { Settlements } from '@/universe/settlements';
import { applyBatch, copyStored, emptyStored } from '@/universe/stored';
import { restoreUniverse } from '@/universe/universe';
import { setAside } from '../../server/shard/setAside';
import { rocketTruck, withBoxes } from '../unit/docking/stacks';
import { flatTerrain } from '../unit/session/fixtures';
import { loadLibrary, setup } from '../unit/sim-island/helpers';
import { DAY, EPOCH, rulesWith, TPS } from './fixtures';
import { hostRig, type HostRig } from './hostRig';
import { wireExact } from './replica';

const rules = rulesWith({ expiry: { craftRetention: 1e9 } });
const FUEL = ['LOX', 'CH4'] as const;
/** What the ships burn, as shares of the mass. */
const LOX = 18 / 23;
/** kg/s through the port of a ship. */
const RATE = 200;
/** From the middle of a room to that of the next, m. */
const APART = 8.5;

let base: DefLibrary;
beforeAll(async () => {
  base = await loadLibrary();
});

/** The library with a room that has tanks in its walls, one with batteries, and a ship with an engine, a port and room for 10 t. */
function library(): { defs: DefLibrary; air: string } {
  const truck = rocketTruck(base);
  const ring = base.parts['port-h-door']!;
  const port = ring.modules.find((m) => m.type === 'dockingPort')!;
  if (port.type !== 'dockingPort') throw new Error('no port');
  const nose = { ...ring.attachNodes.find((n) => n.id === port.node)!, pos: [0, 3, 0], dir: [0, 1, 0] } as PartDef['attachNodes'][number];
  const engine = truck.part!.modules!.find((m) => m.type === 'engine')!;
  if (engine.type !== 'engine') throw new Error('no engine');
  const tank = (resource: string, capacity: number): NonNullable<PartDef['resources']>[number] => ({ resource, capacity, tankBottomY: -2, tankHeight: 4 });
  const ship = {
    ...truck,
    part: {
      ...truck.part,
      attachNodes: [nose],
      resources: [tank('LOX', 10_000 * LOX), tank('CH4', 10_000 * (1 - LOX))],
      modules: [...truck.part!.modules!.filter((m) => m !== engine), { ...engine, propellants: [{ resource: 'LOX', ratio: 18 }, { resource: 'CH4', ratio: 5 }] }, { ...port, id: 'port', transfer: { ...port.transfer, maxRate: RATE } }],
    },
  } satisfies Parameters<typeof withBoxes>[1][string];
  const boxes = withBoxes(base, { ship });
  // (Every ring of a room has a valve in its pipe.)
  const form = ring.form!;
  boxes.parts['port-h-door'] = {
    ...ring,
    modules: [...ring.modules, { type: 'drive', id: 'valve', joint: 'valve', rate: 1, soft: 0.25, stop: 'person', presets: { shut: 0, open: 1 } }, { type: 'valve', joint: 'valve' }] as PartDef['modules'],
    form: { ...form, joints: [...form.joints, { ...form.joints[0]!, id: 'valve', range: [0, 1], channel: 'valve' }], doors: [...form.doors, { id: port.id!, zoneA: '@parent', zoneB: 'lip', at: [0.9, 0.12, -1.05], up: [0, 0, 1], width: 0.1, height: 0.1, joint: 'valve' }] },
  } as PartDef;
  const like = (vehicle: string, id: string, part: (p: PartDef) => PartDef): Pick<DefLibrary, 'parts' | 'vehicles'> => {
    const v = boxes.vehicles[vehicle]!;
    const root = v.parts[0]!;
    const vehicles: Record<string, VehicleDef> = { [id]: { ...v, id, name: id, parts: [{ ...root, def: id }, ...v.parts.slice(1)] } };
    return { parts: { [id]: { ...part(boxes.parts[root.def]!), id } }, vehicles };
  };
  const made = [
    like('module-node', 'tanks', (p) => ({ ...p, resources: [tank('LOX', 30_000), tank('CH4', 10_000)] })),
    // (1 kWh for each of its loads' first hour, and a garden and a lock beside them.)
    like('module-ops', 'works', (p) => ({
      ...p,
      crossfeed: true,
      resources: [tank('LOX', 30_000), tank('CH4', 10_000)],
      modules: [...p.modules, { type: 'battery', id: 'cells', kWh: 14 }, { type: 'generator', id: 'panels', source: 'sun', kW: 20 }, { type: 'load', id: 'garden', kW: 5, shed: 'garden' }, { type: 'load', id: 'pumps', kW: 4, shed: 'locks' }] as PartDef['modules'],
    })),
  ];
  const home = homeMoonId(boxes)!;
  const air = Object.keys(boxes.bodies).find((id) => boxes.bodies[id]!.atmosphere && id !== boxes.bodies[home]!.parent && boxes.bodies[id]!.surface !== 'none' && boxes.bodies[id]!.radius > 3e6 && boxes.bodies[id]!.radius < 4e6)!;
  return { defs: { ...boxes, parts: Object.assign({}, boxes.parts, ...made.map((m) => m.parts)), vehicles: Object.assign({}, boxes.vehicles, ...made.map((m) => m.vehicles)) }, air };
}

interface Site {
  rg: HostRig;
  towns(): Settlements;
  /** A craft put down asleep, `days` ahead, its tanks filled to a share. `onNose`: an empty tank room of theirs that is docked to its nose. */
  put(id: string, vehicle: string, owner: string, east: number, north: number, days?: number, full?: number, onNose?: string): void;
  ask(who: string, op: SettlementAsk): SettlementOpResult;
  town(): SettlementDoc;
  /** A line between a ship and the tank, through the ring at this end of it. */
  line(ship: string, by: string, more?: Partial<LineAsk>): LineAnswer;
  /** Pass by pass; `each` after every one. */
  go(seconds: number, each?: () => void): Promise<void>;
  restart(stored: StoredUniverse): Promise<void>;
  /** The vessel a craft is in, whatever it is docked to. */
  ship(craft: string): Vessel;
  /** kg of propellant in a craft, in the town's tank, set aside for ships and not pumped or pumped and not booked, and all of it, the depot's own when it has been lifted. */
  aboard(id: string): number;
  inTank(): number;
  underWay(): number;
  all(): number;
}

async function site(which: 'moon' | 'air' = 'moon', ships: readonly string[] = ['ann-ship', 'bob-ship']): Promise<Site> {
  const [LAT, LON] = [12 * DEG, 40 * DEG];
  const { defs: made, air } = library();
  const body = which === 'moon' ? homeMoonId(made)! : air;
  const slot = (id: string, accepts: string, y: number, join: TownPlan['slots'][number]['join'] = []): TownPlan['slots'][number] => ({ id, accepts: [accepts], at: [0, y], headingDeg: 0, join, after: [] });
  const row: TownPlan = {
    id: 'row',
    name: 'A row',
    sites: [{ id: 'here', name: 'Here', body, lat: LAT / DEG, lon: LON / DEG, headingDeg: 0, spots: [] }],
    orbit: null,
    slots: [slot('hub', 'node', 0), slot('home', 'room', APART, [{ slot: 'hub', socket: 'a', own: 'b' }])],
    spots: [],
  };
  const defs: DefLibrary = { ...made, plans: { ...made.plans, row } };
  const { system } = setup(defs);
  const make = makersFor(defs);
  let stored: StoredUniverse | null = null;
  let held: { of: unknown; towns: Settlements } | null = null;
  const towns = (): Settlements => (held?.of === rg.u ? held : (held = { of: rg.u, towns: new Settlements(rg.u, stored) })).towns;
  const rg: HostRig = await hostRig(rules, { shared: true, settlements: (id, revision) => towns().body(id, revision) }, { defs, system, epochTick: EPOCH });
  towns().attach(rg.host);
  const { radius } = system.body(body);
  const up = v3.new(Math.cos(LAT) * Math.cos(LON), Math.cos(LAT) * Math.sin(LON), Math.sin(LAT));
  const east0 = v3.normalize(v3.cross(v3.new(0, 0, 1), up));
  const turn = quat.fromBasis(east0, v3.cross(up, east0), up);
  const spot = (east: number, north: number, height: number): { p: Vec3; q: Quat } => {
    const dir = v3.normalize(v3.add(v3.scale(up, radius), quat.rotate(turn, v3.new(east, north, 0))));
    return { p: v3.scale(dir, radius + height), q: quat.normalize(quat.mul(quat.fromTo(up, dir), turn)) };
  };
  const town = (): SettlementDoc => towns().documents()[0]!;
  const TANK: PartKey = { craft: 'depot', part: 'hull' };
  const s: Site = {
    rg,
    towns,
    town,
    put(id, vehicle, owner, east, north, days = 0, full = 0, onNose) {
      if (!rg.u.crews.has(owner)) rg.u.account(owner);
      const made = (craftId: string, of: string, share: number): Vessel => {
        const craft = assembleVessel(defs, of, { stagesAlreadyFired: 0, craft: { craftId, ownerId: owner, joinedTick: 0, ids: seededCraftIds() } });
        for (const p of craft.parts) p.resources = (p.def.resources ?? []).map((r) => r.capacity * share);
        return craft;
      };
      const v = made(id, vehicle, full);
      const doc: SettlementModule = { ...craftDocOf(defs, v, 0), name: id, p: [0, 0, 0], q: [0, 0, 0, 1], slot: null };
      const at = spot(east, north, -standing(doc, make).box[2]!);
      const vessel = vesselOf({ ...doc, p: v3.toTuple(at.p), q: quat.toTuple(at.q) }, make);
      vessel.id = id;
      delete vessel.crafts[0]!.solo;
      const tick = rg.u.liveTick() + days * DAY;
      vessel.r = quat.rotate(rg.host.frames.orientAt(body, tick / TPS), vessel.anchor!.rFixed);
      if (onNose !== undefined) {
        const load = made(onNose, 'tanks', 0);
        const { hold, anchor: at, surface, v: speed, w } = vessel;
        const nose = portsOf(vessel.parts, id)[0]!;
        const ring = portsOf(load.parts, onNose).find((f) => f.key.part === 'b')!;
        const rot = quat.fromTo(ring.out, v3.scale(nose.out, -1));
        const part = (x: Vessel, name: string): number => x.parts.findIndex((p) => p.instanceId === name);
        dockMerge(vessel, load, part(vessel, nose.key.part), part(load, 'b'), tick, { pos: v3.sub(nose.at, quat.rotate(rot, ring.at)), rot });
        Object.assign(vessel, { id, hold, anchor: at, surface, v: speed, w });
      }
      rg.host.enter(vessel, body, tick);
    },
    ask(who, op) {
      if (!rg.u.pilots.has(who)) rg.u.connect(who, who);
      return towns().ask(who, towns().documents()[0]?.id ?? null, op);
    },
    line: (ship, by, more = {}) => towns().exchange.start({ own: { craft: ship, part: 'box' }, host: { craft: 'depot', part: 'a' }, tank: TANK, way: 'take', mix: null, kg: null, by, ...more }),
    go: (seconds, each) =>
      rg.fly(seconds, () => {
        towns().pass();
        each?.();
      }),
    async restart(from) {
      stored = from;
      await rg.restore(stored);
      towns().attach(rg.host);
      rg.host.settle();
    },
    ship(craft) {
      const on = rg.u.carriers.of(craft);
      if (on?.kind !== 'vessel') throw new Error(`${craft} is in no vessel`);
      const id = on.vesselId;
      const h = rg.host.islandOfMember(id);
      return h && !rg.host.clonesOf(h.id).includes(id) ? h.island.member(id)!.vessel : rg.host.farObject(id)!.object.vessel;
    },
    aboard(id) {
      const { parts, crafts } = s.ship(id);
      return parts.filter((p) => crafts[p.craft]!.craftId === id).reduce((sum, p) => sum + (p.def.resources ?? []).reduce((t, r, k) => t + (FUEL.some((f) => f === r.resource) ? p.resources[k]! : 0), 0), 0);
    },
    inTank() {
      const { town: t, state } = towns().inside(town().id)!;
      return FUEL.reduce((sum, r) => sum + (tankOf(t, state, TANK, r)?.kg ?? 0), 0);
    },
    underWay: () =>
      towns()
        .now(town().id)!
        .state!.held.reduce((sum, h) => {
          const left = s.ship(h.by).flows.find((f) => f.id === h.id)?.left ?? Math.abs(h.kg);
          return sum + (h.kg > 0 ? left : -h.kg - left);
        }, 0),
    all: () => s.inTank() + s.underWay() + (rg.u.carriers.of('depot')?.kind === 'vessel' ? s.aboard('depot') : 0) + ships.reduce((sum, id) => sum + s.aboard(id), 0),
  };
  return s;
}

const said = (r: SettlementOpResult | LineAnswer): string => (r.ok ? 'done' : r.reason);
const started = (r: LineAnswer): Extract<LineAnswer, { ok: true }> => {
  if (!r.ok) throw new Error(r.reason);
  return r;
};
const anchor = (vesselId: string): SettlementAsk => ({ op: 'anchor', vesselId, settlement: null, slot: null });

/** A depot with 12 t in it, Ann beside it in the present and Bob in her place three days ahead, both with empty tanks. */
async function depot(which: 'moon' | 'air' = 'moon', [east, north] = [0, -16]): Promise<Site> {
  const s = await site(which);
  s.put('depot', 'tanks', 'ann', 0, 0, 0, 0.3);
  s.put('ann-ship', 'ship', 'ann', east, north);
  s.put('bob-ship', 'ship', 'bob', 0, -16, 3);
  expect(said(s.ask('ann', anchor('depot')))).toBe('done');
  expect(said(s.ask('ann', { op: 'edit', craft: 'depot', access: { use: 'anyone', take: 'anyone', edit: 'owner' } }))).toBe('done');
  s.rg.seat('ann', 'ann-ship');
  s.rg.seat('bob', 'bob-ship');
  await s.go(0.5);
  expect(s.rg.island('bob-ship')!.tick - s.rg.island('ann-ship')!.tick).toBe(3 * DAY);
  return s;
}

describe.each(['moon', 'air'] as const)('the tank of a town, on a world: %s', (world) => {
  it('gives two ships that are three days apart each kilogram once', async () => {
    const s = await depot(world);
    const all = s.all();
    expect(all).toBeCloseTo(12_000, 6);
    // Ann asks for 7 t, Bob for all he has room for: three days ahead he finds what she leaves him now.
    expect(started(s.line('ann-ship', 'ann', { kg: 7000 })).kg).toBe(7000);
    const bob = started(s.line('bob-ship', 'bob'));
    expect(bob.mix.map((m) => m.resource)).toEqual(['LOX', 'CH4']);
    // (The tank was filled 3 to 1 and ships burn 18 to 5: the oxygen is the first to go.)
    expect(bob.kg).toBeCloseTo((9000 - 7000 * LOX) / LOX, 6);
    expect(s.inTank()).toBeCloseTo(12_000 - 7000 - bob.kg, 6);
    expect(said(s.line('bob-ship', 'bob', { host: { craft: 'depot', part: 'b' } }))).toBe('There is no Liquid oxygen left');
    let least = Infinity;
    await s.go(30, () => {
      expect(s.all()).toBeCloseTo(all, 5);
      least = Math.min(least, s.inTank());
    });
    expect(s.aboard('ann-ship')).toBeGreaterThan(29.8 * RATE);
    expect(s.aboard('ann-ship')).toBeLessThan(30.2 * RATE);
    expect(least).toBeGreaterThanOrEqual(0);
    await s.go(10, () => expect(s.all()).toBeCloseTo(all, 5));
    expect(s.aboard('ann-ship')).toBeCloseTo(7000, 5);
    expect(s.aboard('bob-ship')).toBeCloseTo(bob.kg, 5);
    expect(s.underWay()).toBe(0);
    expect(s.towns().now(s.town().id)!.state!.held).toEqual([]);
    expect(s.rg.events.filter((e) => e.type === 'flowEnded').map((e) => e.type === 'flowEnded' && e.why)).toEqual(['done', 'done']);
  }, 60_000);

  it('gets back what a ship has not taken when the line is let go in the middle, and the next one has it', async () => {
    const s = await depot(world);
    const all = s.all();
    const { id } = started(s.line('ann-ship', 'ann', { kg: 7000 }));
    await s.go(10);
    const at = s.aboard('ann-ship');
    expect(at).toBeGreaterThan(9.8 * RATE);
    expect(at).toBeLessThan(10.2 * RATE);
    expect(s.towns().exchange.stop(id)).toBe(true);
    expect(s.towns().exchange.stop(id)).toBe(false);
    expect(s.inTank()).toBeCloseTo(all - s.aboard('ann-ship'), 5);
    await s.go(5);
    expect(s.aboard('ann-ship')).toBeCloseTo(at, 5);
    expect(s.ship('ann-ship').flows).toEqual([]);
    expect(started(s.line('bob-ship', 'bob', { kg: 9000 })).kg).toBeGreaterThan(7000);
    await s.go(1, () => expect(s.all()).toBeCloseTo(all, 5));
  }, 60_000);

  it('takes what ships bring, and keeps room for it meanwhile', async () => {
    const s = await site(world);
    s.put('depot', 'tanks', 'ann', 0, 0, 0, 0.9);
    s.put('ann-ship', 'ship', 'ann', 0, -16, 0, 0.5);
    s.put('bob-ship', 'ship', 'bob', 0, -16, 3, 0.5);
    expect(said(s.ask('ann', anchor('depot')))).toBe('done');
    s.rg.seat('ann', 'ann-ship');
    s.rg.seat('bob', 'bob-ship');
    await s.go(0.5);
    const all = s.all();
    // 3 t of oxygen and 1 t of methane still go in. Bringing something asks nobody's leave.
    expect(started(s.line('bob-ship', 'bob', { way: 'bring', kg: 3000, mix: [{ resource: 'LOX', share: LOX }, { resource: 'CH4', share: 1 - LOX }] })).kg).toBe(3000);
    const ann = started(s.line('ann-ship', 'ann', { way: 'bring', mix: [{ resource: 'LOX', share: 1 }] }));
    expect(ann.kg).toBeCloseTo(3000 - 3000 * LOX, 6);
    expect(s.inTank()).toBeCloseTo(36_000, 6);
    await s.go(20, () => expect(s.all()).toBeCloseTo(all, 5));
    expect(s.inTank()).toBeCloseTo(36_000 + 3000 + ann.kg, 5);
    expect(said(s.line('ann-ship', 'ann', { way: 'bring', mix: [{ resource: 'LOX', share: 1 }] }))).toBe('The tank for Liquid oxygen is full');
  }, 60_000);
});

describe('a line to a town', () => {
  it('ends when a pilot leaves the ship, and when the ship lights its engine: the rest is in the tank again', async () => {
    const s = await depot('moon', [16, 0]);
    const all = s.all();
    started(s.line('ann-ship', 'ann', { kg: 5000 }));
    started(s.line('bob-ship', 'bob', { kg: 3000 }));
    await s.go(5);
    expect(s.rg.u.leave('bob')).toEqual({ ok: true });
    s.rg.host.settle();
    await s.go(0.2);
    const bob = s.aboard('bob-ship');
    expect(bob).toBeGreaterThan(4.8 * RATE);
    expect(bob).toBeLessThan(5.3 * RATE);
    expect(s.inTank()).toBeCloseTo(all - bob - 5000, 5);
    s.rg.host.input('ann', { kind: 'controls', vesselId: 'ann-ship', controls: wireExact({ throttle: 1 }), sasHold: null });
    s.rg.host.input('ann', { kind: 'command', vesselId: 'ann-ship', command: { kind: 'stage' } });
    await s.go(0.2);
    expect(s.underWay()).toBe(0);
    expect(s.ship('ann-ship').flows).toEqual([]);
    const taken = all - bob - s.inTank();
    expect(taken).toBeGreaterThan(5.1 * RATE);
    expect(taken).toBeLessThan(5.5 * RATE);
    expect(s.aboard('ann-ship')).toBeLessThan(taken);
    expect(s.rg.events.flatMap((e) => (e.type === 'flowEnded' ? [[e.vesselId, e.why]] : []))).toEqual([['ann-ship', 'burn']]);
    // It has gone, and nothing more of it is missed.
    const left = s.inTank();
    await s.go(5);
    expect(s.inTank()).toBe(left);
  }, 60_000);

  it('parts when the ship is out of its reach', async () => {
    const s = await depot();
    const all = s.all();
    started(s.line('ann-ship', 'ann'));
    await s.go(2);
    const v = s.ship('ann-ship');
    const { rFixed, qFixed } = v.anchor!;
    v.anchor = { rFixed: v3.add(rFixed, quat.rotate(qFixed, v3.new(0, -40, 0))), qFixed };
    s.towns().pass();
    expect(s.underWay()).toBe(0);
    const at = s.aboard('ann-ship');
    expect(s.inTank()).toBeCloseTo(all - at, 5);
  }, 60_000);

  it('goes with the part of the ship it is at when that undocks in the middle of it, and ends when nobody is with that part: the rest is in the tank again', async () => {
    const s = await site('moon', ['ann-ship', 'pod']);
    s.put('depot', 'tanks', 'ann', 0, 0, 0, 0.3);
    s.put('ann-ship', 'ship', 'ann', 0, -20, 0, 0, 'pod');
    expect(said(s.ask('ann', anchor('depot')))).toBe('done');
    s.rg.seat('ann', 'ann-ship');
    await s.go(0.5);
    const all = s.all();
    expect(started(s.line('pod', 'ann', { own: { craft: 'pod', part: 'a' }, kg: 6000 })).kg).toBe(6000);
    await s.go(4, () => expect(s.all()).toBeCloseTo(all, 5));
    expect(s.aboard('pod')).toBeGreaterThan(500);
    const undock = s.rg.host.input('ann', { kind: 'command', vesselId: s.ship('ann-ship').id, command: { kind: 'undock', portId: 'ann-ship/box' } });
    expect(undock.receipt?.outcome).toMatchObject({ ok: true });
    expect(s.ship('pod').crafts).toHaveLength(1);
    expect(s.all()).toBeCloseTo(all, 5);
    await s.go(3, () => expect(s.all()).toBeCloseTo(all, 5));
    expect(s.ship('pod').flows).toEqual([]);
    expect(s.ship('ann-ship').flows).toEqual([]);
    expect(s.underWay()).toBe(0);
    const pod = s.aboard('pod');
    expect(pod).toBeLessThan(6000);
    expect(s.aboard('ann-ship')).toBe(0);
    expect(s.inTank()).toBeCloseTo(all - pod, 5);
    await s.go(1);
    expect(s.aboard('pod')).toBe(pod);
  }, 60_000);

  it('keeps the module it is at where it is, and the ship at the end of it a ship', async () => {
    const s = await depot();
    const { id } = started(s.line('bob-ship', 'bob'));
    expect(said(s.ask('ann', { op: 'lift', craft: 'depot' }))).toBe("BOB's bob-ship is docked to it, 3 days ahead");
    expect(said(s.line('ann-ship', 'ann'))).toBe('done');
    await s.go(0.2);
    expect(s.towns().exchange.at(s.town().id).map((x) => x.ship).sort()).toEqual(['ann-ship', 'ann-ship', 'bob-ship', 'bob-ship']);
    s.towns().exchange.stop(id);
    expect(said(s.ask('ann', { op: 'lift', craft: 'depot' }))).toBe('ann-ship is docked to it');
  }, 60_000);

  it('ends when a valve on the way is shut, and when the ring between the tank and the port is wrecked', async () => {
    const s = await site('moon', ['ann-ship']);
    s.put('hub', 'module-node', 'ann', 0, 0);
    s.put('works', 'works', 'ann', 0, APART, 0, 0.3);
    s.put('ann-ship', 'ship', 'ann', 0, -16);
    s.rg.seat('ann', 'ann-ship');
    expect(said(s.ask('ann', { op: 'found', plan: 'row', at: null, name: 'First Light', owner: 'ann' }))).toBe('done');
    expect(said(s.ask('ann', { op: 'anchor', vesselId: 'hub', settlement: null, slot: 'hub' }))).toBe('done');
    expect(said(s.ask('ann', { op: 'anchor', vesselId: 'works', settlement: null, slot: 'home' }))).toBe('done');
    const line = (): LineAnswer => s.line('ann-ship', 'ann', { host: { craft: 'hub', part: 'b' }, tank: { craft: 'works', part: 'hull' } });
    const [a, b] = [{ craft: 'hub', part: 'a' }, { craft: 'works', part: 'b' }];
    const valves = (to: string): void => {
      for (const key of [a, b]) expect(said(s.towns().order(s.town().id, { op: 'drive', key, joint: 'valve', to, by: 'ann' }))).toBe('done');
    };
    /** kg that have come aboard by the time nothing comes any more. */
    const came = async (): Promise<number> => {
      const before = s.aboard('ann-ship');
      await s.go(3);
      const after = s.aboard('ann-ship');
      await s.go(1);
      expect(s.aboard('ann-ship')).toBe(after);
      expect(s.ship('ann-ship').flows).toEqual([]);
      expect(s.towns().now(s.town().id)!.state!.held).toEqual([]);
      return after - before;
    };
    expect(said(line())).toBe('No pipe leads from works to this port');
    valves('open');
    await s.go(2);
    expect(said(line())).toBe('done');
    await s.go(2);
    valves('shut');
    expect(await came()).toBeLessThan(2.1 * RATE);
    valves('open');
    await s.go(2);
    expect(said(line())).toBe('done');
    await s.go(2);
    s.towns().report(s.town().id, { key: a, zone: 'lip', damage: 5, by: 'ann-ship' });
    expect(await came()).toBeLessThan(1.1 * RATE);
    expect(said(line())).toBe('No pipe leads from works to this port');
  }, 60_000);

  it('gives nothing without leave, and ends when leave is taken back', async () => {
    const s = await depot();
    const all = s.all();
    const access = (take: 'owner' | 'anyone'): SettlementAsk => ({ op: 'edit', craft: 'depot', access: { use: 'anyone', take, edit: 'owner' } });
    started(s.line('bob-ship', 'bob'));
    await s.go(2);
    expect(said(s.ask('ann', access('owner')))).toBe('done');
    await s.go(0.2);
    expect(s.ship('bob-ship').flows).toEqual([]);
    expect(s.inTank()).toBeCloseTo(all - s.aboard('bob-ship'), 5);
    expect(said(s.line('bob-ship', 'bob'))).toBe('depot is not yours to take from');
    expect(said(s.line('ann-ship', 'ann'))).toBe('done');
  }, 60_000);

  it('brings no more once the tank is destroyed', async () => {
    const s = await depot();
    started(s.line('ann-ship', 'ann'));
    await s.go(2);
    s.towns().report(s.town().id, { key: { craft: 'depot', part: 'hull' }, zone: 'hull', damage: 5, by: 'bob-ship' });
    await s.go(0.2);
    const at = s.aboard('ann-ship');
    expect(at).toBeLessThan(2.5 * RATE);
    await s.go(3);
    expect(s.aboard('ann-ship')).toBeCloseTo(at, 6);
    expect(s.ship('ann-ship').flows).toEqual([]);
  }, 60_000);

  it('is refused in words', async () => {
    const s = await depot();
    s.put('far-ship', 'ship', 'cat', 0, -80);
    s.put('cat-ship', 'ship', 'cat', 8, -16);
    s.put('lone-ship', 'ship', 'cat', -8, -16);
    s.rg.seat('cat', 'cat-ship');
    await s.go(0.5);
    const why = (ship: string, more: Partial<LineAsk> = {}): string => said(s.line(ship, 'cat', more));
    expect(why('nobody')).toBe('That ship is not there any more');
    expect(why('cat-ship', { tank: { craft: 'none', part: 'hull' } })).toBe('There is no such tank');
    expect(why('cat-ship', { tank: { craft: 'depot', part: 'a' } })).toBe('There is no tank for Liquid oxygen');
    expect(why('cat-ship', { host: { craft: 'depot', part: 'hull' } })).toBe('There is no port there');
    expect(why('cat-ship', { mix: [{ resource: 'LH2', share: 1 }] })).toMatch(/no tank for/);
    expect(why('cat-ship', { mix: [{ resource: 'LOX', share: 0.4 }] })).toBe('Say what to pump, in shares of one whole');
    expect(why('cat-ship', { kg: 0 })).toBe('Say how much');
    expect(why('cat-ship', { way: 'bring' })).toBe('cat-ship has nothing depot has room for');
    expect(why('cat-ship')).toBe('done');
    expect(said(s.line('ann-ship', 'ann'))).toBe('cat-ship is at this port');
    // Three days ahead nobody is at it.
    expect(said(s.line('bob-ship', 'bob', { kg: 100 }))).toBe('done');
    expect(s.all()).toBeLessThanOrEqual(12_000 + 1e-6);
  }, 60_000);
});

describe('a depot that is taken away', () => {
  /** The lifted depot: what it holds, and what it weighs without that. */
  const lifted = (s: Site): { kg: number; dry: number } => {
    expect(said(s.ask('ann', { op: 'lift', craft: 'depot' }))).toBe('done');
    const kg = s.aboard('depot');
    return { kg, dry: s.ship('depot').mp.mass - kg };
  };
  const again = async (s: Site): Promise<void> => {
    s.rg.u.flush(true);
    await s.restart(s.rg.storage.read()!);
  };

  it.each([false, true])('has what ships have left in it, and stands somewhere again with no more (the server starts anew in between: %s)', async (restarts) => {
    const s = await depot();
    const all = s.all();
    const dry = s.town().modules[0]!.last!.kg - 12_000;
    started(s.line('ann-ship', 'ann', { kg: 7000 }));
    await s.go(36);
    expect(s.aboard('ann-ship')).toBeCloseTo(7000, 5);
    if (restarts) await again(s);
    const up = lifted(s);
    expect(up.kg).toBeCloseTo(5000, 5);
    expect(up.dry).toBeCloseTo(dry, 0);
    expect(s.all()).toBeCloseTo(all, 5);
    if (restarts) await again(s);
    expect(s.all()).toBeCloseTo(all, 5);
    expect(said(s.ask('ann', anchor(s.ship('depot').id)))).toBe('done');
    expect(s.inTank()).toBeCloseTo(5000, 5);
    expect(s.all()).toBeCloseTo(all, 5);
  }, 60_000);

  it('has what ships have brought to it', async () => {
    const s = await site('moon', ['ann-ship']);
    s.put('depot', 'tanks', 'ann', 0, 0, 0, 0.3);
    s.put('ann-ship', 'ship', 'ann', 0, -16, 0, 1);
    expect(said(s.ask('ann', anchor('depot')))).toBe('done');
    s.rg.seat('ann', 'ann-ship');
    await s.go(0.5);
    const all = s.all();
    started(s.line('ann-ship', 'ann', { way: 'bring', kg: 5000 }));
    await s.go(26);
    expect(s.underWay()).toBe(0);
    expect(lifted(s).kg).toBeCloseTo(17_000, 5);
    expect(s.all()).toBeCloseTo(all, 5);
  }, 60_000);

  it('has what a ship had not taken yet when that ship was destroyed', async () => {
    const s = await depot();
    started(s.line('ann-ship', 'ann', { kg: 7000 }));
    await s.go(3);
    const taken = s.aboard('ann-ship');
    expect(taken).toBeGreaterThan(2.8 * RATE);
    s.rg.u.remove('ann-ship', 'impact', true);
    s.rg.host.settle();
    expect(lifted(s).kg).toBeCloseTo(12_000 - taken, 5);
  }, 60_000);
});

describe('a server that is killed while ships pump', () => {
  /** What the next start reads when its build knows no island of the last: every ship goes back to its document. */
  const unread = (s: Site, from: StoredUniverse): StoredUniverse => {
    const { defs, system } = s.rg;
    const stored = copyStored(from);
    const storage = new MemoryStorage(Infinity, stored, true);
    const u = restoreUniverse({ defs, system, rules, time: new ManualTime(stored.upMs, stored.wallMs), storage, epochTick: EPOCH, shared: true }, stored);
    const frames = new BodyFrames(system, flatTerrain(defs), {}, rules.expiry.lostDistance);
    for (const key of [...stored.islands.keys()]) if (stored.islands.get(key)!.checkpoint?.bytes) setAside(u, frames, stored, { table: 'island_ckpt', key, error: 'another flight version' }, []);
    u.flush(true);
    return storage.read()!;
  };

  it('has every kilogram once, at whichever batch, and also when the next build cannot read the flights', async () => {
    const s = await depot();
    s.rg.host.checkpointAll();
    s.rg.u.flush();
    const all = s.all();
    const first = s.rg.storage.batches.length;
    // Ann takes and Bob brings back a part of what he took; he lets go in the middle.
    started(s.line('ann-ship', 'ann', { kg: 2000 }));
    const bob = started(s.line('bob-ship', 'bob', { kg: 3000 }));
    s.rg.u.flush();
    await s.go(4);
    s.rg.host.checkpointAll();
    s.rg.u.flush();
    await s.go(3);
    s.rg.u.flush();
    s.towns().exchange.stop(bob.id);
    s.rg.u.flush();
    started(s.line('bob-ship', 'bob', { way: 'bring', kg: 700 }));
    await s.go(1.5);
    s.rg.host.checkpointAll();
    s.rg.u.flush();
    await s.go(5);
    s.rg.u.flush();
    expect(s.all()).toBeCloseTo(all, 5);
    expect(s.aboard('ann-ship')).toBeCloseTo(2000, 5);

    const { batches } = s.rg.storage;
    const stored = emptyStored();
    const kills: { seq: number; stored: StoredUniverse }[] = [];
    batches.forEach((b, i) => {
      applyBatch(stored, b);
      if (i >= first - 1) kills.push({ seq: b.seq, stored: copyStored(stored) });
    });
    expect(kills.length).toBeGreaterThan(6);
    let [resumed, back] = [0, 0];
    for (const kill of kills) {
      await s.restart(copyStored(kill.stored));
      expect(s.all(), `after batch ${kill.seq}`).toBeCloseTo(all, 5);
      const { held } = s.towns().now(s.town().id)!.state!;
      const before = held.map((h) => s.aboard(h.by));
      await s.go(0.5);
      expect(s.all(), `after batch ${kill.seq}, half a second on`).toBeCloseTo(all, 5);
      // What was under way ran on: it is let go of now.
      const ran = held.filter((h) => s.towns().exchange.stop(h.id));
      expect(s.underWay()).toBe(0);
      expect(s.all(), `after batch ${kill.seq}, let go of`).toBeCloseTo(all, 5);
      resumed += ran.filter((h) => Math.abs(s.aboard(h.by) - before[held.indexOf(h)]!) > 0.4 * RATE).length;

      await s.restart(unread(s, kill.stored));
      await s.go(0.3);
      expect(s.town().modules).toHaveLength(1);
      expect(s.rg.u.vessels.get('ann-ship')!.islandId).toBeNull();
      expect(s.towns().now(s.town().id)!.state!.held).toEqual([]);
      expect(s.inTank() + s.aboard('ann-ship') + s.aboard('bob-ship'), `after batch ${kill.seq}, by the documents`).toBeCloseTo(all, 5);
      if (held.length > 0) back++;
    }
    expect(resumed).toBeGreaterThan(1);
    expect(back).toBeGreaterThan(1);
  }, 180_000);

  it.each(['take', 'bring'] as const)('has every kilogram once when a pilot steps out of a ship that pumps and is back before anything is written: %s', async (way) => {
    const s = await depot('moon', [16, 0]);
    const all = s.all();
    if (way === 'bring') {
      started(s.line('bob-ship', 'bob', { kg: 3000 }));
      await s.go(16);
    }
    s.rg.host.checkpointAll();
    s.rg.u.flush(true);
    started(s.line('bob-ship', 'bob', { way, kg: 2500 }));
    await s.go(4);
    expect(s.rg.u.leave('bob')).toEqual({ ok: true });
    s.rg.host.settle();
    s.towns().pass();
    expect(s.underWay()).toBe(0);
    s.rg.seat('bob', 'bob-ship');
    await s.go(0.5);
    s.rg.u.flush(true);
    expect(s.all()).toBeCloseTo(all, 5);
    await s.restart(unread(s, s.rg.storage.read()!));
    expect(s.all()).toBeCloseTo(all, 5);
  }, 60_000);

  it('has a ship in one place when it was put back by its document and boarded before anything is written', async () => {
    const s = await depot('moon', [16, 0]);
    const all = s.all();
    started(s.line('bob-ship', 'bob', { kg: 3000 }));
    await s.go(4);
    s.rg.host.checkpointAll();
    s.rg.u.flush(true);
    await s.restart(unread(s, s.rg.storage.read()!));
    s.towns().pass();
    s.rg.seat('bob', 'bob-ship');
    await s.go(0.5);
    s.rg.u.flush(true);
    const stored = s.rg.storage.read()!;
    expect([...(stored.rows.get('far')?.keys() ?? [])]).not.toContain('bob-ship');
    await s.restart(stored);
    expect(s.all()).toBeCloseTo(all, 5);
    expect(s.rg.host.farObject('bob-ship')).toBeNull();
  }, 60_000);

  it('has the ship whose pilot has gone while another is flown beside it, with all that is in it', async () => {
    const s = await depot('moon', [16, 0]);
    s.put('cat-ship', 'ship', 'cat', 8, -16);
    s.rg.seat('cat', 'cat-ship');
    started(s.line('ann-ship', 'ann'));
    await s.go(3);
    expect(s.rg.u.leave('ann')).toEqual({ ok: true });
    s.rg.host.settle();
    await s.go(1);
    const all = s.all();
    const aboard = s.aboard('ann-ship');
    expect(aboard).toBeGreaterThan(2.8 * RATE);
    const { x, y } = s.rg.u.vessels.get('ann-ship')!;
    s.rg.u.flush(true);
    await s.restart(unread(s, s.rg.storage.read()!));
    expect(s.aboard('ann-ship')).toBeCloseTo(aboard, 5);
    expect(s.all()).toBeCloseTo(all, 5);
    expect(s.rg.u.vessels.get('ann-ship')).toMatchObject({ status: 'passive', x, y });
    s.rg.seat('ann', 'ann-ship');
    await s.go(0.5);
    expect(s.aboard('ann-ship')).toBeCloseTo(aboard, 5);
  }, 60_000);
});

describe('a town when the sun has set', () => {
  it('keeps everything on while its batteries last, then sheds the garden, work, comfort and the locks before the light, and has it all again at sunrise', async () => {
    const s = await site('moon', []);
    s.put('works', 'works', 'ann', 0, 0);
    expect(said(s.ask('ann', anchor('works')))).toBe('done');
    const power = (): ReturnType<typeof readPower>[number] => {
      const { town, state } = s.towns().inside(s.town().id)!;
      return readPower(town, state, s.rg.u.up)[0]!;
    };
    /** From quarter of an hour to quarter of an hour until it is so. */
    const until = (so: () => boolean): void => {
      for (let i = 0; !so(); i++) {
        if (i > 40 * 24 * 4) throw new Error('never');
        s.rg.wait(900);
      }
    };
    until(() => power().generated > 0);
    until(() => power().generated === 0);
    // 14 kW of loads on 14 kWh, some of it gone since the sun set.
    let p = power();
    expect(p.wanted).toBe(14);
    expect(p.stored).toBeGreaterThan(0.7 * 14 * KWH);
    expect(p.served).toEqual({ garden: 1, work: 1, comfort: 1, locks: 1, light: 1 });
    const { stored } = p;
    s.rg.wait(900);
    expect(power().stored).toBeCloseTo(stored - 14 * 900, 3);
    // (The server goes down and comes up: the charge has run on.)
    s.rg.u.flush(true);
    await s.restart(s.rg.storage.read()!);
    expect(power().stored).toBeCloseTo(stored - 14 * 900, 3);
    until(() => power().stored === 0);
    p = power();
    expect(p.served).toMatchObject({ garden: 0, work: 0, comfort: 0 });
    // What is left is what the air module has of its own, for light and locks alone.
    expect(p.served.locks).toBeGreaterThan(0);
    expect(p.served.light).toBeGreaterThan(0);
    expect(p.served.light).toBeLessThan(0.2);
    until(() => power().generated > 0);
    s.rg.wait(3 * 3600);
    expect(power().served).toEqual({ garden: 1, work: 1, comfort: 1, locks: 1, light: 1 });
    expect(power().stored).toBe(14 * KWH);
  }, 60_000);

  it('gives its small steady source to the light first, then to the locks, comfort and work, and to the garden last', async () => {
    const s = await site('moon', []);
    const groups = ['light', 'locks', 'comfort', 'work', 'garden'] as const;
    const lit: string[][] = [];
    for (const kW of [1, 5, 7, 9, 14]) {
      const id = `works-${kW}`;
      const defs = s.rg.u.defs;
      const works = defs.parts['works']!;
      const modules = works.modules.map((m) => (m.type === 'generator' ? { ...m, source: 'steady' as const, kW } : m)).filter((m) => m.type !== 'battery' && m.type !== 'air');
      defs.parts[id] = { ...works, id, modules };
      defs.vehicles[id] = { ...defs.vehicles['works']!, id, parts: [{ ...defs.vehicles['works']!.parts[0]!, def: id }] };
      s.put(id, id, 'ann', 20 * lit.length, 0);
      expect(said(s.ask('ann', anchor(id)))).toBe('done');
      const { town, state } = s.towns().inside(s.town().id)!;
      const net = readPower(town, state, s.rg.u.up).find((n) => n.generated === kW)!;
      lit.push(groups.filter((g) => net.served[g] === 1));
    }
    expect(lit).toEqual([['light'], ['light', 'locks'], ['light', 'locks', 'comfort'], ['light', 'locks', 'comfort', 'work'], [...groups]]);
  });
});
