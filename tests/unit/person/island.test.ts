/** People in an island: aboard craft that dock, part and stage, in a town, on ladders and in seats, and through a save and a replay. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { FormDef, ZoneDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { JournalRow } from '@/core/contracts/universe';
import type { JointDrive, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import { stepsOf as wire } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import { type AdvanceReport, decodeIsland, type Island, type IslandInput } from '@/sim/island';
import { wayFromStation } from '@/sim/island/boarding';
import type { IslandImpl } from '@/sim/island/island';
import { somebody as somebodyIn } from '@/sim/island/persons';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { encodePerson } from '@/sim/person/codec';
import { placeIn } from '@/sim/person/frames';
import { bodyOf } from '@/sim/settlement/build';
import { makersFor } from '@/sim/settlement/makers';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { replayJournal } from '@/universe/host/replay';
import { arm, meet, middle } from '../docking/dockScenes';
import { craft, FERRY, lowOrbit, STATION } from '../docking/scenes';
import { moduleOfClass, random } from '../settlement/kit';
import { input, islandAt, loadLibrary, PILOT, setup, type Setup, TICK0 } from '../sim-island/helpers';
import { inSite, LAT, LON, near, siteOn, TOWN, type Site } from '../sim-island/town';

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  s = setup(defs);
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(defs) } };
});

// ------------------------------------------------------------------------------------------------------------- people

const part = (craftId: string, id: string): FrameRef => ({ kind: 'part', craft: craftId, part: id });

const somebody = (account: string, frame: FrameRef, p: Vec3, up: Vec3, more: Partial<Person> = {}): Person => ({
  id: account, account, frame, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
});

const enter = (island: Island, person: Person): void => {
  expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(person) } as never, person.account))).toMatchObject({ accepted: true });
};
const personOf = (island: Island, account: string): Person => island.person(account)!.person as Person;

interface Hands { moveX?: number; moveY?: number; turn?: number; run?: boolean; jump?: boolean }
/** What the hands of somebody on foot ask from now on. */
function hands(island: Island, account: string, h: Hands): IslandInput {
  const { def, number } = controlProfiles(s.defs).get('body')!;
  const values = def.channels.map((c) => {
    if (c.id === 'buttons') return (h.jump ? 1 : 0) + (h.run ? 2 : 0);
    const asked = (h as Record<string, number | undefined>)[c.id] ?? 0;
    return c.range === 'angle' ? asked : wire(c, asked);
  });
  return input(island.tick, { kind: 'controls', station: 0, controls: { profile: number, values } } as never, account);
}
const ask = (island: Island, account: string, h: Hands): void => expect(island.applyInput(hands(island, account, h))).toMatchObject({ accepted: true });

/** Somebody with nothing better to do: another way every half second, running now and then, and jumping. */
const strolling = (dice: () => number): Hands => ({ moveX: dice() * 2 - 1, moveY: dice() * 2 - 1, turn: Math.floor(dice() * 65536), run: dice() < 0.3, jump: dice() < 0.1 });

const deed = (island: Island, account: string, op: PersonOp): void => expect(island.applyInput(input(island.tick, { kind: 'person', account, op } as never, 'host'))).toMatchObject({ accepted: true });
const inZone = (zones: readonly ZoneDef[], p: Vec3, slack: number): boolean =>
  zones.some((z) => z.pieces.some(({ at, size }) => Math.abs(p.x - at[0]) <= size[0] / 2 + slack && Math.abs(p.y - at[1]) <= size[1] / 2 + slack && Math.abs(p.z - at[2]) <= size[2] / 2 + slack));

// ------------------------------------------------------------------------------------------------------------- aboard

/** A room of 2.4 by 2.4 by 2.2 m with walls, a floor and a ceiling, its middle at `y` along its part, which is up. */
function roomAt(id: string, y: number): FormDef {
  const slab = (at: [number, number, number], size: [number, number, number]): FormDef['solids'][number] => ({ kind: 'box', at, size, surface: 'panel' }) as FormDef['solids'][number];
  return {
    id, envelope: { min: [-1.5, y - 1.4, -1.5], max: [1.5, y + 1.4, 1.5] },
    solids: [slab([0, y - 1.25, 0], [3, 0.3, 3]), slab([0, y + 1.25, 0], [3, 0.3, 3]), slab([-1.35, y, 0], [0.3, 2.8, 3]), slab([1.35, y, 0], [0.3, 2.8, 3]), slab([0, y, -1.35], [3, 2.8, 0.3]), slab([0, y, 1.35], [3, 2.8, 0.3])],
    joints: [], drive: [], ladders: [], doors: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest: {},
    zones: [{ id: 'room', pieces: [{ at: [0, y, 0], size: [2.4, 2.2, 2.4] }], up: [0, 1, 0], volume: 12, sealed: true, sound: '', light: '' }],
  };
}

describe('aboard', () => {
  it('two ships dock, part and stage: everybody is in the room they were in', () => {
    const plain = [FERRY, STATION].map((id) => craft(s.defs, id, id, lowOrbit(s.defs, 'earth', 400e3), v3.zero()));
    const parts = { ...s.defs.parts };
    const rooms = new Map<string, FormDef>();
    for (const [v, instance] of [[plain[0]!, 'sc-capsule'], [plain[1]!, 'sc-core']] as const) {
      const def = v.parts.find((p) => p.instanceId === instance)!.def;
      const form = roomAt(def.id, (def.bounds.yMin + def.bounds.yMax) / 2);
      parts[def.id] = { ...def, form };
      rooms.set(instance, form);
    }
    const defs = { ...s.defs, parts };
    const with_ = { ...s, defs, deps: { ...s.deps, defs } };
    const orbit = lowOrbit(defs, 'earth', 400e3);
    const island = islandAt(with_, 'earth');
    const station = craft(defs, STATION, 'station', orbit, v3.zero());
    const ferry = craft(defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
    const [pa, pb] = [arm(station, 'sc-c-port-1'), arm(ferry, 'sc-port')];
    meet(station, pa, ferry, pb, middle(pa, pb));
    island.add(station);
    island.add(ferry, { pilot: PILOT, attended: true });
    const floor = (instance: string): Vec3 => ({ x: 0, y: rooms.get(instance)!.zones[0]!.pieces[0]!.at[1] - 1.1, z: 0 });
    const people = [['ann', 'visitor', 'sc-capsule', 0.4], ['bob', 'visitor', 'sc-capsule', -0.5], ['cat', 'station', 'sc-core', 0]] as const;
    for (const [account, craftId, instance, x] of people) enter(island, somebody(account, part(craftId, instance), v3.add(floor(instance), { x, y: 0, z: 0 }), v3.unitY()));
    const dice = random(7);
    const whereEverybodyIs = (what: string): void => {
      for (const [account, , instance] of people) {
        const { frame, p } = personOf(island, account);
        expect(frame, `${account}, ${what}`).toMatchObject({ kind: 'part', part: instance });
        const holder = island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === (frame as { craft: string }).craft));
        expect(holder?.vessel.parts.some((q) => q.instanceId === instance), `${account}'s room is in the craft they are in, ${what}`).toBe(true);
        expect(inZone(rooms.get(instance)!.zones, p, 0.02), `${account} at ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)}, ${what}`).toBe(true);
        expect(holder!.attended, `${account}'s craft, ${what}`).toBe(true);
      }
    };
    const live = (seconds: number, what: string, until: (r: AdvanceReport) => boolean = () => false): boolean => {
      for (let i = 0; i < seconds * 120; i++) {
        if (island.tick % 60 === 0) for (const [account] of people) ask(island, account, strolling(dice));
        const r = island.step();
        if (island.tick % 4 === 0) whereEverybodyIs(what);
        if (until(r)) return true;
      }
      return false;
    };
    const press = (command: object): void => expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: '', command } as never))).toMatchObject({ outcome: { ok: true } });
    let port = '';
    expect(live(40, 'docking', (r) => r.events.some((e) => e.type === 'docked' && ((port = e.partId), true)))).toBe(true);
    expect(island.members).toHaveLength(1);
    live(3, 'docked');
    press({ kind: 'undock', portId: port });
    expect(island.members).toHaveLength(2);
    live(3, 'undocked');
    press({ kind: 'stage' });
    live(4, 'staged');
    expect(island.members.length).toBeGreaterThan(2);
  });
});

// ------------------------------------------------------------------------------------------------------------- a town

const KINDS = ['module-hab', 'module-node', 'module-commons', 'module-store'];
/** The middle of a module over the ground, and how far one is from the next with their door rings face to face, m. */
const HIGH = 2.4;
const PITCH = 6.6;
/** A street of modules, face to face. */
function street(site: Site): SettlementDoc {
  const modules = KINDS.map((kind, i): SettlementModule => ({ ...moduleOfClass(kind, `m${i}`, 'crew'), p: v3.toTuple(inSite(site, 0, i * PITCH, HIGH)), q: quat.toTuple(site.q) }));
  return { format: 1, id: TOWN, name: 'First Light', body: site.body, revision: 1, plan: null, site: null, owner: 'crew', access: modules[0]!.access, modules, links: [], claims: [] } as unknown as SettlementDoc;
}
/** Its inner doors open; those at both ends stay shut. */
function openDoors(island: Island): void {
  const ring = (i: number, port: string): JointDrive => ({ key: { craft: `m${i}`, part: port }, joint: 'door', from: 0, to: 0.62, rate: 0.5, at: { tick: island.tick } });
  const drives = KINDS.slice(1).flatMap((_, i) => [ring(i, 'a'), ring(i + 1, 'b')]);
  expect(island.applyInput(input(island.tick, { kind: 'fixtureState', id: TOWN, stateSeq: 1, patch: { drives } } as never, 'host'))).toMatchObject({ accepted: true });
}
function inTown(site: Site): Setup {
  const body = bodyOf(street(site), makersFor(s.defs));
  return { ...s, deps: { ...s.deps, settlements: (id, revision) => (id === TOWN && revision === 1 ? body : null) } };
}

/** Where somebody's soles are from the site: east, north and up of the ground, m. */
function seenFromSite(island: Island, site: Site, frame: FrameRef, p: Vec3): Vec3 {
  if (frame.kind === 'body') return quat.rotateInv(site.q, v3.addScaled(p, site.up, -site.radius));
  expect(frame.kind).toBe('part');
  const { craft: id, part: name } = frame as PartKey;
  const m = island.members.find((x) => x.vessel.crafts.some((c) => c.craftId === id));
  if (m === undefined) {
    // (A hull lies as its module does, and only hulls and their rings are walked on.)
    const module = makersFor(s.defs).craft(street(site).modules[Number(id.slice(1))]!).parts.find((q) => q.instanceId === name)!;
    return v3.add({ x: 0, y: Number(id.slice(1)) * PITCH, z: HIGH }, v3.add(module.pos, quat.rotate(module.rot, p)));
  }
  const on = m.vessel.parts.find((q) => q.instanceId === name && m.vessel.crafts[q.craft]!.craftId === id)!;
  const x = v3.add(m.vessel.r, quat.rotate(m.vessel.q, v3.add(on.pos, quat.rotate(on.rot, p))));
  return quat.rotateInv(site.q, v3.addScaled(quat.rotateInv(s.system.orientation(site.body, utOfTick(island.tick)), x), site.up, -site.radius));
}

/** Everything of the island to a tick, as whoever runs it does. */
function to(island: Island, tick: number, each: (r: AdvanceReport) => void = () => {}): void {
  while (island.tick < tick) {
    const before = island.tick;
    if (!island.mustIntegrate()) each(island.advanceTo(tick));
    if (island.tick === before) each(island.step());
  }
}

describe('in a town', () => {
  it('ten people about it for five minutes: nobody comes through a wall, or under a floor or the ground', () => {
    const site = siteOn(s, 'earth');
    const island = islandAt(inTown(site), 'earth');
    island.canonicalCut = true;
    near(island, 1);
    openDoors(island);
    const names = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const indoors = (name: string): boolean => Number(name[1]) < 6;
    const end = (KINDS.length - 1) * PITCH;
    names.forEach((name, i) => {
      if (indoors(name)) enter(island, somebody(name, part(`m${i % KINDS.length}`, 'hull'), { x: i < 4 ? 0 : 0.35, y: i < 4 ? 0 : 0.7, z: -1.05 }, v3.unitZ()));
      else enter(island, somebody(name, { kind: 'body', body: 'earth' }, inSite(site, i % 2 ? 6 : -6, 4 * (i - 6), 0), site.up));
    });
    const dice = random(11);
    const walked = new Map(names.map((n) => [n, 0]));
    const been = new Map(names.map((n) => [n, new Set<string>()]));
    const last = new Map(names.map((n) => [n, seenFromSite(island, site, personOf(island, n).frame, personOf(island, n).p)]));
    for (const stop = island.tick + 300 * 120; island.tick < stop; ) {
      for (const name of names) if (dice() < 0.25) ask(island, name, strolling(dice));
      to(island, island.tick + 60);
      for (const name of names) {
        const { frame, p } = personOf(island, name);
        const at = seenFromSite(island, site, frame, p);
        const where = `${name} at ${at.x.toFixed(2)} ${at.y.toFixed(2)} ${at.z.toFixed(2)} of ${JSON.stringify(frame)}, ${((island.tick - TICK0) / 120).toFixed(1)} s`;
        if (indoors(name)) {
          expect(Math.abs(at.x), where).toBeLessThan(2.1);
          expect(at.y, where).toBeGreaterThan(-PITCH / 2);
          expect(at.y, where).toBeLessThan(end + PITCH / 2);
          expect(at.z, where).toBeGreaterThan(HIGH - 1.05 - 0.02);
          expect(at.z, where).toBeLessThan(HIGH + 1.05);
        } else {
          expect(at.z, where).toBeGreaterThan(-0.02);
          expect(Math.abs(at.x) < 2 && at.y > -2.6 && at.y < end + 2.6 && at.z > 0.5 && at.z < HIGH + 1.5, where).toBe(false);
        }
        walked.set(name, walked.get(name)! + v3.dist(at, last.get(name)!));
        last.set(name, at);
        if (frame.kind === 'part') been.get(name)!.add(frame.craft);
      }
    }
    // They were not held still: everybody went about, and some through the open doors.
    for (const [name, way] of walked) expect(way, name).toBeGreaterThan(15);
    expect(Math.max(...[...been].filter(([n]) => indoors(n)).map(([, m]) => m.size))).toBeGreaterThan(1);
  });

  it('through the doors from one end of the street to the other, and not through the last one, which is shut', () => {
    const site = siteOn(s, 'earth');
    const island = islandAt(inTown(site), 'earth');
    near(island, 1);
    openDoors(island);
    enter(island, somebody('ann', part('m0', 'hull'), { x: 0, y: 0, z: -1.05 }, v3.unitZ()));
    // (Straight on is the way her room points when nobody has turned.)
    for (let i = 0; i < 60; i++) {
      if (i % 10 === 0) ask(island, 'ann', { moveY: 1 });
      to(island, island.tick + 60);
    }
    const { frame, p } = personOf(island, 'ann');
    expect(frame).toMatchObject({ craft: `m${KINDS.length - 1}` });
    expect(seenFromSite(island, site, frame, p).y).toBeLessThan((KINDS.length - 0.5) * PITCH);
  });
});

// --------------------------------------------------------------------------------------------- ladders, seats, a crash

const LANDER = 'heavy-lander';
const FRAME = 'sc-frame';
/** A cargo lander on its legs on the ground, at the site's x and y. */
function landerAt(site: Site, id: string, x: number, y: number, world: Setup = s): Vessel {
  const vessel = assembleVessel(world.defs, LANDER, { stagesAlreadyFired: world.defs.vehicles[LANDER]!.stages.length, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  computeMassProps(vessel);
  const ut = utOfTick(TICK0);
  applyPose(vessel, landedPose(s.system, site.body, LAT, LON, vessel, ut, 0, 0.02));
  vessel.r = v3.add(vessel.r, quat.rotate(quat.mul(s.system.orientation(site.body, ut), site.q), { x, y, z: 0 }));
  vessel.v = v3.cross(s.system.spin(site.body), vessel.r);
  return vessel;
}
const cab = (): FormDef => s.defs.parts['straddle-lander']!.form!;
const doorOf = (island: Island, craftId: string) => {
  const p = island.member(craftId)!.vessel.parts.find((q) => q.instanceId === FRAME)!;
  return p.modules[p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === 'door')];
};
const sitDown = (island: Island, account: string, craftId: string, item: string): ReturnType<Island['applyInput']> =>
  island.applyInput(input(island.tick, { kind: 'station', account, vesselId: craftId, craftId, key: { craft: craftId, part: FRAME }, item, number: 1 } as never, account));

describe('on a ladder and in a seat', () => {
  const site = (): Site => siteOn(s, 'earth');

  it('up the ladder and off at its head, onto the floor of the cab', () => {
    const at = site();
    const island = islandAt(s, 'earth');
    island.add(landerAt(at, 'ship', 0, 0));
    to(island, island.tick + 5 * 120);
    const ladder = cab().ladders[0]!;
    enter(island, somebody('dan', part('ship', FRAME), v3.fromTuple(ladder.foot!), v3.unitY(), { mode: 'ladder', hold: { key: { craft: 'ship', part: FRAME }, item: ladder.id, s: 0 } }));
    ask(island, 'dan', { moveY: 1 });
    const from = island.tick;
    for (let i = 0; i < 20 * 30 && personOf(island, 'dan').mode !== 'stand'; i++) to(island, island.tick + 4);
    const { mode, p } = personOf(island, 'dan');
    expect(mode).toBe('stand');
    expect(v3.dist(p, v3.fromTuple(ladder.head!))).toBeLessThan(0.1);
    // Six metres at 0.9 m/s.
    expect((island.tick - from) / 120).toBeGreaterThan(5);
    expect((island.tick - from) / 120).toBeLessThan(10);
  });

  it('a seat is taken by its path: nobody else gets it meanwhile, and who has it flies the ship', () => {
    const at = site();
    const island = islandAt(s, 'earth');
    island.add(landerAt(at, 'ship', 0, 0));
    to(island, island.tick + 5 * 120);
    const pilot = cab().stations.find((x) => x.id === 'pilot')!;
    const sill = v3.fromTuple(pilot.paths[0]!.points[0]!);
    enter(island, somebody('eve', part('ship', FRAME), sill, v3.unitY()));
    enter(island, somebody('ann', part('ship', FRAME), v3.add(sill, { x: 0, y: 0, z: -0.6 }), v3.unitY()));
    enter(island, somebody('far', { kind: 'body', body: 'earth' }, inSite(at, 30, 0, 0), at.up));
    expect(sitDown(island, 'far', 'ship', 'mate')).toMatchObject({ accepted: false, reason: 'Too far away' });
    const r = sitDown(island, 'eve', 'ship', 'pilot');
    expect(r).toMatchObject({ accepted: true });
    const told = r.report!.deeds!.find((d) => d.kind === 'person')!;
    expect(told).toMatchObject({ account: 'eve', op: { op: 'station', item: 'pilot', station: 1 } });
    expect(sitDown(island, 'ann', 'ship', 'pilot')).toMatchObject({ accepted: false, reason: 'Somebody sits there' });
    expect(island.seatOf('eve')).toBeNull();
    const there = (told as { op: { from: number } }).op.from;
    expect((there - island.tick) / 120).toBeGreaterThan(0.5);
    to(island, there - 4);
    expect(island.seatOf('eve')).toBeNull();
    to(island, there);
    expect(island.seatOf('eve')).toMatchObject({ item: 'pilot', number: 1, vesselId: 'ship' });
    expect(island.member('ship')!.pilot).toBe('eve');
    expect(v3.dist(personOf(island, 'eve').p, v3.fromTuple(pilot.at))).toBeLessThan(1e-9);
    // Out again: the seat is free at once, and they stand where the path begins.
    deed(island, 'eve', { op: 'leave', frame: part('ship', FRAME), p: sill });
    expect(island.seatOf('eve')).toBeNull();
    expect(sitDown(island, 'ann', 'ship', 'pilot')).toMatchObject({ accepted: true });
    to(island, island.tick + 5 * 120);
    expect(personOf(island, 'eve').mode).toBe('stand');
    expect(v3.dist(personOf(island, 'eve').p, sill)).toBeLessThan(0.7);
    expect(island.member('ship')!.pilot).toBe('ann');
    // Whoever leaves the island leaves the seat too.
    expect(island.applyInput(input(island.tick, { kind: 'exit', account: 'ann' } as never, 'host'))).toMatchObject({ accepted: true, left: 'ship' });
    expect(island.person('ann')).toBeNull();
    expect(island.member('ship')!.pilot).toBeNull();
  });

  it('a goal that flies the ship keeps nobody out of its seat, and gets there itself while somebody is on the way to it or sits in it', () => {
    const GOAL = 'goal-1';
    const key = { craft: 'ship', part: FRAME };
    const { groups } = controlProfiles(s.defs).get(cab().stations.find((x) => x.id === 'pilot')!.profile!)!;
    const sill = v3.fromTuple(cab().stations.find((x) => x.id === 'pilot')!.paths[0]!.points[0]!);
    for (const comes of ['before', 'on the way', 'after'] as const) {
      const island = islandAt(s, 'earth');
      island.add(landerAt(site(), 'ship', 0, 0));
      to(island, island.tick + 5 * 120);
      enter(island, somebody('eve', part('ship', FRAME), sill, v3.unitY()));
      enter(island, somebody('ann', part('ship', FRAME), v3.add(sill, { x: 0, y: 0, z: -0.6 }), v3.unitY()));
      const goalComes = (): void => {
        expect(island.applyInput(input(island.tick, { kind: 'engage', key, item: 'pilot', goal: GOAL, groups: 2 ** groups.length - 1, confirm: false } as never, GOAL)), comes).toMatchObject({ accepted: true });
        expect(sitDown(island, GOAL, 'ship', 'pilot'), comes).toMatchObject({ accepted: true });
      };
      if (comes === 'before') goalComes();
      expect(sitDown(island, 'eve', 'ship', 'pilot'), comes).toMatchObject({ accepted: true });
      if (comes === 'on the way') goalComes();
      to(island, island.tick + 5 * 120);
      if (comes === 'after') goalComes();
      for (const who of ['eve', GOAL]) expect(island.seatOf(who), `${who}, the goal ${comes}`).toMatchObject({ item: 'pilot', vesselId: 'ship' });
      expect(island.member('ship')!.pilot, comes).toBe('eve');
      expect(sitDown(island, 'ann', 'ship', 'pilot'), comes).toMatchObject({ accepted: false, reason: 'Somebody sits there' });
      deed(island, 'eve', { op: 'leave', frame: part('ship', FRAME), p: sill });
      expect(island.member('ship')!.pilot, comes).toBe(GOAL);
      expect(island.seatOf(GOAL)!.station!.goal, comes).toBe(GOAL);
    }
  });

  const CAB = 'straddle-lander';
  /** The world with another cab: its pilot's way in may begin elsewhere, and its door may wait for something before it moves. */
  function cabWith(change: { begins?: [number, number, number]; doorWaits?: boolean }): Setup {
    const def = s.defs.parts[CAB]!;
    const stations = def.form!.stations.map((x) => (x.id === 'pilot' && change.begins ? { ...x, paths: x.paths.map((y) => ({ ...y, points: [change.begins!, ...y.points] })) } : x));
    const modules = def.modules.map((m) => (m.type === 'drive' && m.joint === 'door' && change.doorWaits ? { ...m, waits: { below: 500 } } : m));
    const defs = { ...s.defs, parts: { ...s.defs.parts, [CAB]: { ...def, modules, form: { ...def.form!, stations } } } };
    return { ...s, defs, deps: { ...s.deps, defs } };
  }
  /** Somebody at a place of a lander's cab, on the ground, with its door shut. */
  function atTheCab(world: Setup, p: Vec3): Island {
    const island = islandAt(world, 'earth');
    const ship = landerAt(site(), 'ship', 0, 0, world);
    island.add(ship);
    to(island, island.tick + 5 * 120);
    enter(island, somebody('ann', part('ship', FRAME), p, v3.unitY()));
    return island;
  }
  const PLATFORM = { x: 2, y: 6.05, z: 1.6 };

  it('nobody gets to a seat through a wall, a floor or a roof', () => {
    for (const [where, p] of [['on the roof', { x: 0.75, y: 8.25, z: 1.6 }], ['under the floor', { x: 0.75, y: 3.9, z: 1.6 }], ['before the windows', { x: 0.75, y: 6.05, z: 3.6 }]] as const) {
      const island = atTheCab(s, p);
      expect(sitDown(island, 'ann', 'ship', 'pilot'), where).toMatchObject({ accepted: false, reason: 'Something is in the way' });
      expect(island.member('ship')!.pilot, where).toBeNull();
    }
  });

  it('a shut door in the way opens for whoever sits down, and everybody is told; from inside it stays as it is', () => {
    for (const world of [s, cabWith({ begins: [2, 6.05, 1.6] })]) {
      const island = atTheCab(world, PLATFORM);
      const r = sitDown(island, 'ann', 'ship', 'pilot');
      expect(r).toMatchObject({ accepted: true });
      expect(r.report!.deeds).toMatchObject([{ kind: 'joint', key: { craft: 'ship', part: FRAME }, joint: 'door', to: 90 }, { kind: 'person', op: { op: 'station', item: 'pilot' } }]);
      // It is open about when they are in, not a minute later.
      to(island, island.tick + 3 * 120);
      expect(island.member('ship')!.pilot).toBe('ann');
      const door = doorOf(island, 'ship') as { since: number; rate: number };
      expect(90 / door.rate).toBeLessThan(2);
    }
    const inside = atTheCab(s, { x: 0.75, y: 6.05, z: 1.6 });
    expect(sitDown(inside, 'ann', 'ship', 'pilot').report!.deeds).toMatchObject([{ kind: 'person' }]);
    expect(doorOf(inside, 'ship')).toMatchObject({ to: 0 });
  });

  it('a door that waits for something lets nobody in or out until it is open', () => {
    const world = cabWith({ begins: [2, 6.05, 1.6], doorWaits: true });
    const island = atTheCab(world, PLATFORM);
    const swing = (joint: number): void => expect(island.applyInput(input(island.tick, { kind: 'joint', key: { craft: 'ship', part: FRAME }, joint: 'door', to: joint } as never, 'host'))).toMatchObject({ accepted: true });
    expect(sitDown(island, 'ann', 'ship', 'pilot')).toMatchObject({ accepted: false, reason: 'The door is shut' });
    swing(90);
    to(island, island.tick + 2 * 120);
    expect(sitDown(island, 'ann', 'ship', 'pilot')).toMatchObject({ accepted: true });
    to(island, island.tick + 5 * 120);
    expect(island.member('ship')!.pilot).toBe('ann');
    const out = () => wayFromStation(island as IslandImpl, somebodyIn(island as IslandImpl, 'ann')!);
    expect(out()).toMatchObject({ op: { op: 'leave', p: PLATFORM }, door: null });
    swing(0);
    to(island, island.tick + 2 * 120);
    expect(out()).toBe('The door is shut');
    // Whoever is inside already needs no door to sit down.
    const inside = atTheCab(world, { x: 0.75, y: 6.05, z: 1.6 });
    expect(sitDown(inside, 'ann', 'ship', 'pilot')).toMatchObject({ accepted: true });
    to(inside, inside.tick + 60);
    expect(personOf(inside, 'ann').p.x).toBeLessThan(0.8);
    to(inside, inside.tick + 5 * 120);
    expect(inside.member('ship')!.pilot).toBe('ann');
  });

  it('at any pace of the clock a seat is taken at the tick everybody was told, whether the island steps or coasts, and people walk no faster', () => {
    const rated = (island: Island, rate: number) => island.applyInput(input(island.tick, { kind: 'rate', rate } as never, 'host'));
    const told = (r: { report?: AdvanceReport }): number => (r.report!.deeds!.find((d) => d.kind === 'person') as { op: { from: number } }).op.from;
    const reached = (island: Island, steps: boolean): number => {
      const end = island.tick + 60 * 120 * island.rate;
      while (island.seatOf('ann') === null && island.tick < end) {
        const before = island.tick;
        if (!steps) island.advanceTo(end);
        if (island.tick === before) island.step();
      }
      return island.tick;
    };
    const INSIDE = { x: 0.75, y: 6.05, z: 1.6 };
    const took: number[] = [];
    for (const [rate, steps] of [[1, true], [4, true], [4, false], [100, false]] as const) {
      const island = atTheCab(s, INSIDE);
      rated(island, rate);
      // (Not at a tick of the grid.)
      for (let i = 0; i < 3; i++) island.step();
      const from = told(sitDown(island, 'ann', 'ship', 'pilot'));
      took.push(Math.round((from - island.tick) / 120 / rate * 10) / 10);
      expect(reached(island, steps), `${rate}, ${steps}`).toBe(from);
    }
    expect(took[1]).toBeCloseTo(took[0]!, 0);
    expect(took[2]).toBe(took[1]);

    // Another rate on the way: they are there at another tick, and that is told as well.
    for (const [first, then] of [[4, 1], [1, 4]] as const) {
      const island = atTheCab(s, INSIDE);
      rated(island, first);
      const before = told(sitDown(island, 'ann', 'ship', 'pilot'));
      for (let i = 0; i < 60; i++) island.step();
      const from = told(rated(island, then));
      expect(from).not.toBe(before);
      expect(reached(island, true)).toBe(from);
    }

    // The clock jumps past that tick: they sit when it has landed.
    const jumps = atTheCab(s, INSIDE);
    const end = told(sitDown(jumps, 'ann', 'ship', 'pilot')) + 120 * 120;
    expect(jumps.applyInput(input(jumps.tick, { kind: 'jump', toTick: end } as never, 'host'))).toMatchObject({ accepted: true });
    jumps.canonicalCut = true;
    to(jumps, end);
    expect(jumps.seatOf('ann')).toMatchObject({ item: 'pilot' });

    const walks = (rate: number): number => {
      const island = atTheCab(s, { x: -0.5, y: 6.05, z: 1.9 });
      rated(island, rate);
      const at = v3.clone(personOf(island, 'ann').p);
      ask(island, 'ann', { moveX: 0.3 });
      for (let i = 0; i < 96 * rate; i++) island.step();
      return v3.dist(personOf(island, 'ann').p, at);
    };
    const pace = walks(1);
    expect(pace).toBeGreaterThan(0.1);
    expect(walks(4)).toBeCloseTo(pace, 1);
  });

  it('a fall hurts by how deep it is, and one that nobody bears is the end of the way', () => {
    const at = site();
    const island = islandAt(s, 'earth');
    for (const [name, high] of [['low', 1.5], ['hurt', 5], ['lost', 12]] as const) enter(island, somebody(name, { kind: 'body', body: 'earth' }, inSite(at, high, 0, high), at.up, { mode: 'air' }));
    const deeds: { account: string; op: PersonOp }[] = [];
    to(island, island.tick + 4 * 120, (r) => deeds.push(...(r.deeds ?? []).flatMap((d) => (d.kind === 'person' ? [d] : []))));
    expect(deeds.map((d) => `${d.account} ${d.op.op}`)).toEqual(['hurt hurt', 'lost lost']);
    expect(personOf(island, 'low')).toMatchObject({ mode: 'stand', body: { hurt: 0 } });
    expect(personOf(island, 'lost')).toMatchObject({ mode: 'down', body: { hurt: 1 } });
    // They wake somewhere, and are well.
    deed(island, 'lost', { op: 'woke', frame: { kind: 'body', body: 'earth' }, p: inSite(at, 0, 20, 0) });
    to(island, island.tick + 2 * 120);
    expect(personOf(island, 'lost')).toMatchObject({ mode: 'stand', body: { hurt: 0 } });
  });

  it('an island saved while somebody climbs goes on as the one that was not', () => {
    const at = site();
    const island = islandAt(inTown(at), 'earth');
    near(island, 1);
    island.add(landerAt(at, 'ship', 20, 0));
    to(island, island.tick + 5 * 120);
    enter(island, somebody('dan', part('ship', FRAME), v3.fromTuple(cab().ladders[0]!.foot!), v3.unitY(), { mode: 'ladder', hold: { key: { craft: 'ship', part: FRAME }, item: 'ladder', s: 0 } }));
    enter(island, somebody('ann', { kind: 'body', body: 'earth' }, inSite(at, 6, 0, 0), at.up));
    enter(island, somebody('bob', part('m1', 'hull'), { x: 0, y: 0, z: -1.05 }, v3.unitZ()));
    for (const name of ['dan', 'ann', 'bob']) ask(island, name, { moveY: 1, turn: 9000 });
    to(island, island.tick + 3 * 120);
    expect(personOf(island, 'dan')).toMatchObject({ mode: 'ladder' });
    const again = decodeIsland(inTown(at).deps, island.encode());
    const state = island.saveState();
    expect(again.hash()).toBe(island.hash());
    const on = (i: Island): string => {
      to(i, i.tick + 60);
      ask(i, 'dan', { moveY: 1, turn: 9000 });
      ask(i, 'ann', { moveY: 1, turn: 30000, run: true });
      to(i, i.tick + 6 * 120);
      return i.hash();
    };
    const went = on(island);
    expect(on(again)).toBe(went);
    // Put back, it goes the same way once more; and people are part of what is compared.
    island.restoreState(state);
    ask(again, 'bob', { moveY: 1 });
    expect(on(island)).toBe(went);
    to(again, again.tick + 60);
    expect(again.hash()).not.toBe(went);
  });
});

describe('the island of a page', () => {
  it('walks its own player; the others stay where they were told to be, float on and get to their seats', () => {
    const at = siteOn(s, 'earth');
    const sill = v3.fromTuple(cab().stations.find((x) => x.id === 'pilot')!.paths[0]!.points[0]!);
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const [theirs, mine] = [null, 'ann'].map((page) => {
      const island = islandAt(s, 'earth');
      island.page = page;
      island.add(landerAt(at, 'ship', 0, 0));
      to(island, island.tick + 5 * 120);
      for (const [name, x] of [['ann', 20], ['bob', 24]] as const) enter(island, somebody(name, { kind: 'body', body: 'earth' }, inSite(at, x, 0, 0), at.up));
      enter(island, somebody('eve', part('ship', FRAME), sill, v3.unitY()));
      enter(island, somebody('dan', { kind: 'orbit', body: 'earth' }, v3.clone(orbit.r), v3.normalize(orbit.r), { mode: 'float', q: quat.identity(), v: v3.clone(orbit.v) }));
      for (const name of ['ann', 'bob']) ask(island, name, { moveY: 1 });
      expect(sitDown(island, 'eve', 'ship', 'pilot')).toMatchObject({ accepted: true });
      to(island, island.tick + 5 * 120);
      return island;
    }) as [Island, Island];
    const way = (island: Island, name: string, x: number): number => v3.dist(personOf(island, name).p, inSite(at, x, 0, 0));
    for (const [name, x] of [['ann', 20], ['bob', 24]] as const) expect(way(theirs, name, x), name).toBeGreaterThan(5);
    expect(personOf(mine, 'ann')).toEqual(personOf(theirs, 'ann'));
    expect(way(mine, 'bob', 24)).toBeLessThan(0.1);
    expect(v3.dist(personOf(mine, 'dan').p, personOf(theirs, 'dan').p)).toBeLessThan(0.001);
    expect(v3.dist(personOf(mine, 'dan').p, orbit.r)).toBeGreaterThan(30_000);
    for (const island of [theirs, mine]) expect(island.seatOf('eve')).toMatchObject({ item: 'pilot' });
  });

  it('has whoever its player walks into give way as they do on the server', () => {
    const at = siteOn(s, 'earth');
    const [theirs, mine] = [null, 'ann'].map((page) => {
      const island = islandAt(s, 'earth');
      island.page = page;
      for (const [name, x, y] of [['ann', 0, 0], ['bob', 0.1, 5]] as const) enter(island, somebody(name, { kind: 'body', body: 'earth' }, inSite(at, x, y, 0), at.up));
      to(island, island.tick + 60);
      ask(island, 'ann', { moveY: 1 });
      to(island, island.tick + 6 * 120);
      return island;
    }) as [Island, Island];
    expect(v3.dist(personOf(theirs, 'bob').p, inSite(at, 0.1, 5, 0))).toBeGreaterThan(0.3);
    for (const name of ['ann', 'bob']) expect(v3.dist(personOf(mine, name).p, personOf(theirs, name).p), name).toBeLessThan(1e-3);
  });
});

describe('the server is killed', () => {
  it('fifty seconds after a checkpoint: seats, doors and ships are as everybody saw them, and who walked is within a second of their place', () => {
    const site = siteOn(s, 'moon');
    const world = inTown(site);
    const island = islandAt(world, 'moon');
    island.canonicalCut = true;
    near(island, 1);
    island.add(landerAt(site, 'hopper', 25, 0));
    island.add(landerAt(site, 'stays', 25, 30));
    to(island, island.tick + 5 * 120);
    const walkers = ['ann', 'bob', 'cat'];
    enter(island, somebody('ann', { kind: 'body', body: 'moon' }, inSite(site, 8, 0, 0), site.up));
    enter(island, somebody('bob', { kind: 'body', body: 'moon' }, inSite(site, 8, 12, 0), site.up));
    enter(island, somebody('cat', part('m1', 'hull'), { x: 0, y: 0, z: -1.05 }, v3.unitZ()));
    enter(island, somebody('dan', part('stays', FRAME), v3.fromTuple(cab().ladders[0]!.foot!), v3.unitY(), { mode: 'ladder', hold: { key: { craft: 'stays', part: FRAME }, item: 'ladder', s: 0 } }));
    enter(island, somebody('eve', part('hopper', FRAME), v3.fromTuple(cab().stations[0]!.paths[0]!.points[0]!), v3.unitY()));
    const checkpoint = island.encode();
    // What a host keeps: every input but how people walk, what came of deeds, and a record of everybody once a second.
    const rows: JournalRow[] = [];
    const row = (i: IslandInput): void => void rows.push({ islandId: island.id, epoch: 0, kind: 'input', tick: island.tick, input: i, seq: rows.length });
    const deeds = (r: AdvanceReport | undefined): void => r?.deeds?.forEach(row);
    const given = (i: Parameters<typeof input>[1], account: string): void => {
      const word = input(island.tick, i, account);
      row(word);
      const r = island.applyInput(word);
      expect(r).toMatchObject({ accepted: true });
      deeds(r.report);
    };
    let records: Omit<Person, 'values'>[] = [];
    const dice = random(3);
    const start = island.tick;
    const kill = start + 50 * 120 + 100;
    while (island.tick < kill) {
      const t = (island.tick - start) / 120;
      if (Number.isInteger(t)) records = island.persons.map(({ person: { values: _hands, ...doc } }) => structuredClone(doc) as Omit<Person, 'values'>);
      if (Number.isInteger(t * 2)) for (const name of walkers) ask(island, name, strolling(dice));
      if (t === 47) ask(island, 'dan', { moveY: 1 });
      if (t === 3) given({ kind: 'joint', key: { craft: 'hopper', part: FRAME }, joint: 'door', to: 1.2 } as never, 'eve');
      if (t === 6) given({ kind: 'station', account: 'eve', vesselId: 'hopper', craftId: 'hopper', key: { craft: 'hopper', part: FRAME }, item: 'pilot', number: 1 } as never, 'eve');
      if (t === 12) given({ kind: 'controls', vesselId: 'hopper', controls: { pitch: 0, yaw: 0, roll: 0, translate: v3.zero(), throttle: 0.8 }, sasHold: null }, 'eve');
      to(island, Math.min(kill, island.tick + 30), deeds);
    }
    expect(seenFromSite(island, site, part('hopper', FRAME), v3.zero()).z, 'the ship has flown off').toBeGreaterThan(50);

    rows.push({ islandId: island.id, epoch: 0, kind: 'step', tick: island.tick, input: null, seq: rows.length });
    const again = replayJournal(world.deps, checkpoint, rows, { canonicalCut: true, people: records });

    expect(again.tick).toBe(island.tick);
    for (const id of ['hopper', 'stays']) {
      expect(again.member(id)!.vessel.r, id).toEqual(island.member(id)!.vessel.r);
      expect(again.member(id)!.pilot, id).toBe(island.member(id)!.pilot);
      expect(doorOf(again, id), id).toEqual(doorOf(island, id));
    }
    expect(doorOf(again, 'hopper')).toMatchObject({ to: 1.2 });
    expect(again.seatOf('eve')).toMatchObject({ vesselId: 'hopper', item: 'pilot', number: 1 });
    expect(personOf(again, 'eve')).toMatchObject({ mode: 'station', frame: part('hopper', FRAME), p: personOf(island, 'eve').p });
    for (const name of [...walkers, 'dan']) {
      const [was, is] = [island, again].map((i) => seenFromSite(i, site, personOf(i, name).frame, personOf(i, name).p));
      expect(v3.dist(was!, is!), name).toBeLessThan(3.5 + 1);
      expect(is!.z, name).toBeGreaterThan(-0.02);
    }
    expect(personOf(again, 'dan').mode).toBe('ladder');
    // And they go on.
    to(again, again.tick + 5 * 120);
    expect(again.persons).toHaveLength(5);
  });
});
