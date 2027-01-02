/** Coming into the world and going out of it: on a deck, on the ground, in a truck, in a ship that has been somewhere since; and what a launch puts on a pad. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Access } from '@/core/contracts/assembly';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { SpawnRequest } from '@/core/contracts/session';
import { DEFAULT_ACCESS, type EnterRequest } from '@/core/contracts/things';
import type { ClientMessage } from '@/core/contracts/wire';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { goAfloat } from '@/sim/person/afloat';
import { facing } from '@/sim/person/heading';
import { findCraft } from '@/universe/access';
import type { WayIn } from '@/universe/enter';
import type { UniverseHost } from '@/universe/host';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { hipsAt, personMoved, seatsIn } from '@/universe/persons';
import type { SpawnAnswer } from '@/universe/pads';
import { restoreUniverse, Universe } from '@/universe/universe';
import { formDef, partDef } from '../unit/assembly/build';
import { makeRig, type Rig } from '../unit/server/rig';
import { flatTerrain } from '../unit/session/fixtures';
import { circular, craft, EPOCH, LIGHT_FACTS, world } from './fixtures';
import { auditing, stateDiff } from './restore-audit';

/** What its owner says of a craft that anybody may fly. */
const ANYONE: Access = { use: 'anyone', take: 'anyone', edit: 'owner' };

/** The ground everywhere, m over the reference radius. */
const GROUND = 12;

interface Coast {
  u: Universe;
  time: ManualTime;
  storage: MemoryStorage;
  defs: DefLibrary;
  system: BodySystem;
  /** The ground is not in memory yet. */
  bare: boolean;
}

let defs: DefLibrary;
let system: BodySystem;
beforeAll(async () => {
  ({ defs, system } = await world());
});

function coast(): Coast {
  const c: Coast = { time: new ManualTime(1_000_000, 1_900_000_000_000), storage: new MemoryStorage(), defs, system, bare: false, u: null as never };
  c.u = new Universe({ defs, system, rules: defs.rules!['default']!, time: c.time, storage: c.storage, epochTick: EPOCH, ground: () => (c.bare ? null : GROUND) });
  return auditing(c);
}

/** The server goes down and comes back; what it knows is what its store holds. */
function deploy(c: Coast): void {
  c.u.flush();
  const stored = c.storage.read()!;
  c.time = new ManualTime(c.time.upMs(), c.time.wallMs() + 60_000);
  c.storage = new MemoryStorage(Infinity, stored);
  c.u = restoreUniverse({ defs, system, rules: defs.rules!['default']!, time: c.time, storage: c.storage, epochTick: EPOCH, ground: () => (c.bare ? null : GROUND) }, stored);
  c.u.restarted(false);
}

function wait(c: Coast, seconds: number): void {
  c.time.advance(seconds * 1000);
  c.u.run();
}

function comeIn(c: Coast, who: string, request: WayIn): { ok: true; say: string | null } {
  if (!c.u.pilots.has(who)) c.u.connect(who, who.toUpperCase());
  const now = c.u.enter(who, request);
  if ('wait' in now || !now.ok) throw new Error(`${who} is not in the world: ${JSON.stringify(now)}`);
  return now;
}

/** Out of the browser, and out of mind. */
function logOff(c: Coast, who: string): void {
  c.u.socketLost(who);
  wait(c, c.u.rules.disconnect.reconnectGrace + 1);
  expect(c.u.pilots.has(who)).toBe(false);
}

const person = (c: Coast, who: string) => c.u.persons.get(who)!.doc;
const looks = (c: Coast, who: string): Vec3 => facing({ ...person(c, who), values: [] });
const seat = (c: Coast, who: string) => c.u.pilots.get(who)?.seatAt?.item ?? null;
const startOf = (c: Coast) => defs.world!.places[c.u.rules.enter!.start]!;

/** `metres` along the ground from where somebody stands, to the north. */
function northOf(c: Coast, who: string, metres: number): Vec3 {
  const { p } = person(c, who);
  const up = v3.normalize(p);
  return v3.scale(v3.normalize(v3.addScaled(p, v3.normalize(v3.reject(v3.unitZ(), up)), metres)), v3.len(p));
}

/** The owner of a craft lets everybody fly it. */
const lend = (c: Coast, id: string): void => void (findCraft(c.u, id)!.craft.access = ANYONE);

/** A truck stands at a point of the ground. */
function park(c: Coast, id: string, owner: string | null, bodyId: string, at: Vec3): void {
  const r = v3.len(at);
  c.u.addPassive({ id, kind: 'ship', crafts: [craft(id, owner, { vehicleId: 'pickup', command: false })], tick: c.u.liveTick(), bodyId, landed: true, r: { x: Math.asin(at.z / r), y: Math.atan2(at.y, at.x), z: r - system.body(bodyId).radius }, v: v3.zero(), radius: 3, massKg: 2000, foot: { reach: new Array<number>(8).fill(1), on: [], by: [] } });
}

const KESTREL = 'solstice-kestrel';
function orbit(c: Coast, id: string, owner: string, km = 7_000, vehicleId = KESTREL): void {
  const { rootId } = system;
  const body = Object.values(defs.sites)[0]!.bodyId;
  const s = circular(system.body(body).mu, km * 1000);
  expect(rootId).not.toBe(body);
  c.u.addPassive({ id, kind: 'ship', crafts: [craft(id, owner, { vehicleId, name: id.toUpperCase() })], tick: c.u.liveTick(), bodyId: body, landed: false, r: s.r, v: s.v, radius: 5, massKg: 10_000 });
}

describe('at a place', () => {
  it('ten who follow one link in one second stand on the deck, none in another; the eleventh is told where they are instead', () => {
    const c = coast();
    const place = startOf(c);
    const many = Array.from({ length: 10 }, (_, i) => `p${i}`);
    for (const who of many) {
      expect(comeIn(c, who, { kind: 'place', place: place.id }).say).toBeNull();
      wait(c, 0.1);
    }
    const at = many.map((who) => person(c, who));
    expect(new Set(at.map((d) => JSON.stringify(d.frame))).size).toBe(1);
    expect(at[0]!.frame).toMatchObject({ kind: 'part' });
    for (const [i, a] of at.entries()) for (const b of at.slice(i + 1)) expect(v3.dist(a.p, b.p)).toBeGreaterThan(0.8);
    const late = comeIn(c, 'late', { kind: 'place', place: place.id });
    expect(late.say).toBe(`There is no room at ${place.name}: you are at ${defs.world!.places[place.fallback!]!.name}`);
    // Whoever goes makes room.
    c.u.leave('p3');
    comeIn(c, 'next', { kind: 'place', place: place.id });
    expect(person(c, 'next').p).toEqual(at[3]!.p);
    expect(person(c, 'next').frame).toEqual(at[3]!.frame);
  });

  it('on the ground nobody comes in before the ground is there, nor inside what stands on it', () => {
    const c = coast();
    const ashore = Object.values(defs.world!.places).find((p) => 'body' in p.frame && p.spots.count > 5)!;
    c.bare = true;
    c.u.connect('ann', 'ANN');
    const first = c.u.enter('ann', { kind: 'place', place: ashore.id });
    expect(first).toMatchObject({ wait: 'ground' });
    expect(c.u.pilots.get('ann')!.clockId).toBeNull();
    c.bare = false;
    comeIn(c, 'ann', { kind: 'place', place: ashore.id });
    const { frame, p } = person(c, 'ann');
    expect(v3.len(p) - system.body((frame as { body: string }).body).radius).toBeCloseTo(GROUND, 6);
    c.u.leave('ann');
    park(c, 'truck', null, (frame as { body: string }).body, p);
    comeIn(c, 'bob', { kind: 'place', place: ashore.id });
    expect(v3.dist(person(c, 'bob').p, p)).toBeGreaterThan(1);
  });

  it('where a thing of the world stands nobody is put: they stand beside it', () => {
    const c = coast();
    // The stands of what is always there are places too.
    const taken = Object.values(defs.world!.roster).flatMap((e) => ('at' in e.home && e.home.count >= defs.world!.places[e.home.at]!.spots.count ? [e.home.at] : []));
    expect(taken.length).toBeGreaterThan(0);
    for (const [i, place] of taken.entries()) expect(comeIn(c, `v${i}`, { kind: 'place', place }).say).toContain(defs.world!.places[place]!.name);
  });

  it('a place that is not there yet leads to where everybody begins', () => {
    const c = coast();
    expect(comeIn(c, 'ann', { kind: 'place', place: 'the-moon-base' }).say).toBe(`That place is not there: you are at ${startOf(c).name}`);
  });

  it('from the menu once in ten seconds; who is in the world goes on at once', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    comeIn(c, 'ann', { kind: 'place', place: defs.world!.places[startOf(c).fallback!]!.id });
    c.u.leave('ann');
    expect(c.u.enter('ann', { kind: 'last' })).toEqual({ ok: false, reason: 'You came in a moment ago: you can again in 10 s', instead: null });
    wait(c, 10);
    expect(comeIn(c, 'ann', { kind: 'last' }).say).toBeNull();
  });
});

describe('where one was', () => {
  it('off and on again over a restart: the same spot, looking the same way', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    expect(person(c, 'ann').frame).toMatchObject({ craft: expect.stringContaining(String((startOf(c).frame as { roster: string }).roster)) });
    // She walks to the rail and turns round.
    const { p, base } = person(c, 'ann');
    const walked = { ...person(c, 'ann'), p: v3.add(p, { x: 1.5, y: 6, z: 0 }), base: (base + 20_000) & 0xffff, values: [] };
    wait(c, 1);
    expect(personMoved(c.u, 'ann', c.u.liveTick(), walked)).toBe(true);
    const looked = looks(c, 'ann');
    logOff(c, 'ann');
    deploy(c);
    expect(c.u.pilots.has('ann')).toBe(false);
    expect(comeIn(c, 'ann', { kind: 'last' }).say).toBeNull();
    expect(person(c, 'ann').frame).toEqual(walked.frame);
    expect(v3.dist(person(c, 'ann').p, walked.p)).toBeLessThan(1e-9);
    expect(v3.dot(looks(c, 'ann'), looked)).toBeGreaterThan(0.99999);
  });

  it('whoever left while they floated is back where they floated, and no higher each time', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'place', place: startOf(c).id });
    const { p } = person(c, 'ann');
    for (let i = 0; i < 3; i++) {
      const floats = { ...structuredClone(person(c, 'ann')), values: [] };
      goAfloat(floats);
      wait(c, 1);
      expect(personMoved(c.u, 'ann', c.u.liveTick(), floats)).toBe(true);
      logOff(c, 'ann');
      comeIn(c, 'ann', { kind: 'last' });
      expect(person(c, 'ann').q).toBeNull();
      expect(v3.dist(person(c, 'ann').p, p)).toBeLessThan(1e-6);
    }
  });

  it('a restart while they are there: they are there when the page is back, with no request', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    comeIn(c, 'bob', { kind: 'last' });
    const { p } = person(c, 'ann');
    deploy(c);
    c.u.connect('ann', 'ANN');
    expect(c.u.pilots.get('ann')).toMatchObject({ clockId: c.u.live.id, vesselId: null });
    expect(person(c, 'ann').p).toEqual(p);
    comeIn(c, 'late', { kind: 'last' });
    expect(v3.dist(person(c, 'late').p, p)).toBeGreaterThan(0.8);
  });

  it('what the store holds is all there is to know of the people', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    comeIn(c, 'bob', { kind: 'last' });
    logOff(c, 'bob');
    orbit(c, 'ship', 'cid');
    comeIn(c, 'cid', { kind: 'station', craft: 'ship' });
    c.u.flush();
    const back = restoreUniverse({ defs, system, rules: c.u.rules, time: new ManualTime(c.time.upMs(), c.time.wallMs()), storage: new MemoryStorage(), epochTick: EPOCH }, c.storage.read()!);
    expect(stateDiff(c.u, back)).toEqual([]);
    expect(back.persons.size).toBe(3);
  });

  it('in the seat of a ship that has flown on since; when somebody has it, in another one, and they are told', () => {
    const c = coast();
    orbit(c, 'ship', 'ann');
    lend(c, 'ship');
    comeIn(c, 'ann', { kind: 'station', craft: 'ship' });
    comeIn(c, 'bob', { kind: 'station', craft: 'ship', station: 'ms' });
    expect([seat(c, 'ann'), seat(c, 'bob')]).toEqual(['cdr', 'ms']);
    logOff(c, 'bob');
    wait(c, 4000);
    comeIn(c, 'bob', { kind: 'last' });
    expect([seat(c, 'bob'), c.u.pilots.get('bob')!.vesselId]).toEqual(['ms', 'ship']);
    logOff(c, 'bob');
    comeIn(c, 'cid', { kind: 'station', craft: 'ship', station: 'ms' });
    expect(comeIn(c, 'bob', { kind: 'last' }).say).toBe('Your seat is taken: you are in another one of SHIP');
    expect(seat(c, 'bob')).toBe('plt');
    // The capsule has three seats and nowhere to stand.
    logOff(c, 'bob');
    comeIn(c, 'dot', { kind: 'station', craft: 'ship', station: 'plt' });
    expect(comeIn(c, 'bob', { kind: 'last' }).say).toBe(`There is no room left aboard SHIP: you are at ${startOf(c).name}`);
  });

  it('when the ship is gone they are told what became of it, and are where they live, else where everybody begins', () => {
    const c = coast();
    orbit(c, 'ship', 'ann');
    comeIn(c, 'ann', { kind: 'station', craft: 'ship' });
    logOff(c, 'ann');
    c.u.remove('ship', 'burnedUp');
    expect(comeIn(c, 'ann', { kind: 'last' }).say).toBe(`SHIP burned up: you are at ${startOf(c).name}`);
    // She has a bunk on the ship she stands on now.
    const { frame } = person(c, 'ann');
    const { craft: home } = frame as { craft: string };
    person(c, 'ann').home = { craft: home, part: 'island' };
    orbit(c, 'other', 'ann', 7_400);
    comeIn(c, 'ann', { kind: 'station', craft: 'other' });
    logOff(c, 'ann');
    c.u.remove('other', 'impact');
    expect(comeIn(c, 'ann', { kind: 'last' }).say).toBe('OTHER crashed: you are where you live');
    expect(person(c, 'ann').frame).toEqual({ kind: 'part', craft: home, part: 'island' });
  });

  it('somebody whose person this build cannot read comes in like somebody new', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    logOff(c, 'ann');
    c.u.flush();
    const stored = c.storage.read()!;
    stored.rows.get('person')!.set('ann', '{"format":1,"id":"ann"}');
    c.u = restoreUniverse({ defs, system, rules: c.u.rules, time: c.time, storage: new MemoryStorage(Infinity, stored), epochTick: EPOCH, ground: () => GROUND }, stored);
    expect(c.u.persons.has('ann')).toBe(false);
    expect(comeIn(c, 'ann', { kind: 'last' }).say).toBeNull();
    expect(person(c, 'ann').mode).toBe('stand');
  });
});

describe('beside a friend', () => {
  it('a step away on the same deck; not aboard what they may not board, nor beside whoever is not there', () => {
    const c = coast();
    comeIn(c, 'ann', { kind: 'last' });
    expect(comeIn(c, 'bob', { kind: 'beside', account: 'ann' }).say).toBeNull();
    const far = v3.dist(person(c, 'ann').p, person(c, 'bob').p);
    expect(far).toBeGreaterThan(1);
    expect(far).toBeLessThan(3);
    expect(person(c, 'bob').frame).toEqual(person(c, 'ann').frame);
    orbit(c, 'ship', 'ann');
    comeIn(c, 'ann', { kind: 'station', craft: 'ship' });
    expect(comeIn(c, 'bob', { kind: 'beside', account: 'ann' }).say).toBe(`You may not board SHIP, where ANN is: you are at ${startOf(c).name}`);
    lend(c, 'ship');
    expect(comeIn(c, 'bob', { kind: 'beside', account: 'ann' }).say).toBeNull();
    expect(c.u.pilots.get('bob')).toMatchObject({ vesselId: 'ship', clockId: c.u.pilots.get('ann')!.clockId });
    c.u.leave('ann');
    expect(c.u.enter('bob', { kind: 'beside', account: 'ann' })).toMatchObject({ ok: false, reason: 'ANN is not in the world now' });
    expect(c.u.enter('bob', { kind: 'beside', account: 'constructor' })).toMatchObject({ ok: false });
  });
});

describe('at a station', () => {
  it('of a truck a step away, not of one 50 m away, from the menu as little as on foot', () => {
    const c = coast();
    const ashore = Object.values(defs.world!.places).find((p) => 'body' in p.frame && p.spots.count > 5)!;
    comeIn(c, 'ann', { kind: 'place', place: ashore.id });
    const { body } = person(c, 'ann').frame as { body: string };
    park(c, 'near', 'ann', body, northOf(c, 'ann', 3));
    park(c, 'far', 'ann', body, northOf(c, 'ann', 50));
    const away = { ok: false, reason: 'You are too far away: go there first', instead: null };
    expect(c.u.enter('ann', { kind: 'station', craft: 'far', station: 'driver' })).toEqual(away);
    expect(c.u.enter('ann', { kind: 'station', craft: 'far' })).toEqual(away);
    c.u.leave('ann');
    wait(c, 10);
    expect(c.u.enter('ann', { kind: 'station', craft: 'far', station: 'driver' })).toEqual(away);
    // Whoever was never in the world is where everybody begins, and that is not here.
    c.u.connect('new', 'NEW');
    expect(c.u.enter('new', { kind: 'station', craft: 'near', station: 'mate' })).toMatchObject({ ok: false });
    comeIn(c, 'ann', { kind: 'station', craft: 'near', station: 'driver' });
    expect(c.u.pilots.get('ann')).toMatchObject({ vesselId: 'near', seatAt: { key: { craft: 'near', part: 'chassis' }, item: 'driver' } });
    expect(person(c, 'ann')).toMatchObject({ mode: 'station', frame: { kind: 'part', craft: 'near', part: 'chassis' } });
  });

  it('a ship of their own is flown from the menu wherever it is, though its cabin has a shape; nobody else gets in from afar', () => {
    const c = coast();
    for (const who of ['ann', 'bob']) comeIn(c, who, { kind: 'last' });
    orbit(c, 'ferry', 'ann', 7_000, 'solstice-egret');
    expect(c.u.enter('bob', { kind: 'station', craft: 'ferry' })).toMatchObject({ ok: false });
    lend(c, 'ferry');
    expect(c.u.enter('bob', { kind: 'station', craft: 'ferry' })).toMatchObject({ ok: false, reason: 'You are too far away: go there first' });
    // A cabin without a shape is flown from anywhere, by whoever may.
    orbit(c, 'plover', 'ann', 7_200);
    for (const seat of [{}, { station: 'ms' }]) expect(c.u.enter('bob', { kind: 'station', craft: 'plover', ...seat })).toMatchObject({ ok: false, reason: 'PLOVER is not yours to take' });
    lend(c, 'plover');
    comeIn(c, 'bob', { kind: 'station', craft: 'plover' });
    expect(c.u.pilots.get('bob')).toMatchObject({ vesselId: 'plover' });
    comeIn(c, 'ann', { kind: 'station', craft: 'ferry' });
    expect(c.u.pilots.get('ann')).toMatchObject({ vesselId: 'ferry' });
    expect(person(c, 'ann')).toMatchObject({ mode: 'station', frame: { kind: 'part', craft: 'ferry' } });
  });

  it('one hand at a wheel; a stranger rides along and drives when the owner lets anybody; from the wheel to the next seat with one word', () => {
    const c = coast();
    const ashore = Object.values(defs.world!.places).find((p) => 'body' in p.frame && p.spots.count > 5)!;
    for (const who of ['ann', 'bob']) comeIn(c, who, { kind: 'place', place: ashore.id });
    park(c, 'truck', 'ann', (person(c, 'ann').frame as { body: string }).body, northOf(c, 'ann', 2));
    comeIn(c, 'ann', { kind: 'station', craft: 'truck', station: 'driver' });
    comeIn(c, 'bob', { kind: 'station', craft: 'truck', station: 'mate' });
    expect(seat(c, 'bob')).toBe('mate');
    expect(c.u.enter('bob', { kind: 'station', craft: 'truck', station: 'driver' })).toMatchObject({ ok: false, reason: 'truck is not yours to take' });
    lend(c, 'truck');
    expect(c.u.enter('bob', { kind: 'station', craft: 'truck', station: 'driver' })).toMatchObject({ ok: false, reason: 'Somebody sits there' });
    expect(c.u.enter('bob', { kind: 'station', craft: 'truck', station: 'roof' })).toMatchObject({ ok: false });
    const { station } = c.u.pilots.get('ann')!;
    comeIn(c, 'ann', { kind: 'station', craft: 'truck', station: 'back-l' });
    expect(c.u.pilots.get('ann')).toMatchObject({ vesselId: 'truck', seatAt: { item: 'back-l' } });
    expect(c.u.pilots.get('ann')!.station).not.toBe(station);
    comeIn(c, 'bob', { kind: 'station', craft: 'truck', station: 'driver' });
    expect(seat(c, 'bob')).toBe('driver');
  });

  it('of another ship: they leave the one they are in, and it goes on without them', () => {
    const c = coast();
    orbit(c, 'one', 'ann');
    orbit(c, 'two', 'ann', 7_500);
    comeIn(c, 'ann', { kind: 'station', craft: 'one' });
    comeIn(c, 'ann', { kind: 'station', craft: 'two' });
    expect(c.u.pilots.get('ann')!.vesselId).toBe('two');
    expect(c.u.vessel('one')!.status).toBe('passive');
    comeIn(c, 'ann', { kind: 'last' });
    expect(c.u.pilots.get('ann')!.vesselId).toBe('two');
  });
});

describe('two docked ships of one owner', () => {
  const docked = async (): Promise<{ a: Rig; A: string; B: string; sits: () => { answered: unknown; directory: unknown; island: unknown; person: unknown }; ask: (request: EnterRequest) => Promise<void> }> => {
    const a = await makeRig(null);
    a.tell({ t: 'open', session: 1, accountId: 'ann', callsign: 'ANN', token: 'ann-1', resume: false });
    await a.run(0.5);
    const { made } = await a.seed({ form: 'vehicles', orbit: { bodyId: Object.values(defs.sites)[0]!.bodyId, periapsisAltitude: 700_000, apoapsisAltitude: 700_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 }, crafts: ['A', 'B'].map((name) => ({ vehicleId: KESTREL, stagesAlreadyFired: 4, ownerId: 'ann', name })) });
    const pair = made[0]!;
    if (!('craftIds' in pair)) throw new Error('not made');
    const [A, B] = pair.craftIds as [string, string];
    const { dir, host } = a.core as unknown as { dir: { u: Universe }; host: UniverseHost };
    let reqId = 0;
    return {
      a, A, B,
      async ask(request) {
        a.client(1, { type: 'enter', reqId: ++reqId, request });
        await a.run(1);
      },
      sits() {
        const { result } = a.seat(1, reqId)!;
        const pilot = dir.u.pilots.get('ann')!;
        const there = host.islandOfMember(pilot.vesselId!)!.island.seatOf('ann');
        return { answered: result.ok && result.craft, directory: [pilot.seatAt!.key.craft, pilot.seatAt!.item], island: there && [there.craftId, there.item], person: (dir.u.persons.get('ann')!.doc.frame as { craft: string }).craft };
      },
    };
  };
  const inCraft = (craft: string, item = 'cdr') => ({ answered: craft, directory: [craft, item], island: [craft, item], person: craft });

  it('whoever asks for one of them by its craft alone is in that one, and says so everywhere: at first, coming back, and from one to the other', async () => {
    const { a, A, B, ask, sits } = await docked();
    await ask({ kind: 'station', craft: B });
    expect(sits()).toEqual(inCraft(B));
    // From one to the other without getting out; asked for again, they stay where they sit.
    await ask({ kind: 'station', craft: A });
    expect(sits()).toEqual(inCraft(A));
    await ask({ kind: 'station', craft: B, station: 'ms' });
    await ask({ kind: 'station', craft: B });
    expect(sits()).toEqual(inCraft(B, 'ms'));
    // The helm has moved to the other one meanwhile: each is still the one that was asked for.
    a.client(1, { type: 'exit', reqId: 90 });
    await a.run(1);
    await ask({ kind: 'station', craft: A });
    expect(sits()).toEqual(inCraft(A));
    a.client(1, { type: 'exit', reqId: 91 });
    await a.run(1);
    await ask({ kind: 'station', craft: B });
    expect(sits()).toEqual(inCraft(B));
    a.client(1, { type: 'exit', reqId: 92 });
    await a.run(10);
    await ask({ kind: 'last' });
    expect(sits()).toEqual(inCraft(B));
  });
});

it('a crowd that comes in at one place at once waits for its ground once, and takes no room of the grounds that others stand on', async () => {
  const terrain = flatTerrain(defs);
  const a = await makeRig(null, { terrain });
  const ashore = Object.values(defs.world!.places).find((p) => 'body' in p.frame && p.spots.count >= 10)!;
  const many = Array.from({ length: 10 }, (_, i) => i + 1);
  for (const n of many) a.tell({ t: 'open', session: n, accountId: `p${n}`, callsign: `P${n}`, token: `t${n}`, resume: false });
  await a.run(0.2);
  for (const n of many) a.client(n, { type: 'enter', reqId: 1, request: { kind: 'place', place: ashore.id } });
  await a.run(1);
  expect(many.map((n) => a.seat(n, 1)?.result.ok)).toEqual(many.map(() => true));
  // (The island they are in then keeps the ground under each of them, which is there.)
  expect(terrain.requests.filter((slot) => slot.startsWith('shard/spot'))).toHaveLength(1);
});

it('what the page is told: on their feet, where, and the same when it is loaded again', async () => {
  const a = await makeRig(null);
  const ashore = Object.values(defs.world!.places).find((p) => 'body' in p.frame && p.spots.count > 5)!;
  const open = (session: number, rig = a): void => rig.tell({ t: 'open', session, accountId: 'ann', callsign: 'ANN', token: `ann-${session}`, resume: false });
  open(1);
  await a.run(0.2);
  a.client(1, { type: 'enter', reqId: 6, request: { kind: 'place', place: 'constructor' } });
  await a.run(0.2);
  expect(a.seat(1, 6)!.result).toEqual({ ok: false, reason: 'No such place: constructor', instead: null });
  a.client(1, { type: 'enter', reqId: 7, request: { kind: 'place', place: ashore.id } });
  await a.run(1);
  const here = { ok: true, clockId: 'live', person: 0, station: 0, profile: 'body', craft: null, say: null };
  expect(a.seat(1, 7)!.result).toMatchObject(here);
  a.client(1, { type: 'enter', reqId: 8, request: { kind: 'last' } });
  await a.run(0.5);
  expect(a.seat(1, 8)!.result).toMatchObject(here);
  a.tell({ t: 'lost', session: 1, over: false });
  await a.run(1);
  const b = await a.restart(20);
  open(2, b);
  await b.run(0.5);
  expect(b.last('opened')).toMatchObject({ ok: true, seat: { clockId: 'live', craft: null, station: 0 } });
});

describe('from a pad', () => {
  const LOADS = [{ bay: 'floor', vehicle: 'pallet', load: [{ bay: 'middle', vehicle: 'pickup', name: 'Beetle' }] }];

  /** The library with a lander that carries a pallet, and a truck that is held by its wheels. */
  function cargo(): DefLibrary {
    const at = (id: string, def: string, parent: string | null, more: Partial<VehicleDef['parts'][number]> = {}): VehicleDef['parts'][number] => ({ id, def, parent, stageGroup: 's', ...more });
    const file = (id: string, name: string, parts: VehicleDef['parts'], bay: NonNullable<VehicleDef['bays']>[number], more: Partial<VehicleDef> = {}): VehicleDef => ({ id, name, kind: 'launcher', parts, stageGroups: [{ id: 's', label: 'S' }], stages: [], abort: [], actionGroups: {}, crew: [], cameras: {}, cockpit: null, bays: [bay], ...more }) as unknown as VehicleDef;
    const pickup: PartDef = structuredClone(defs.parts['pickup']!);
    pickup.form!.sockets.push({ id: 'under', at: [0, 0, pickup.form!.envelope.min[2]], out: [0, 0, -1], up: [0, 1, 0], cls: 'wheels', size: 2 });
    const place = partDef('place', { dryMass: 20, bounds: { radius: 1, yMin: 0, yMax: 0.1 }, form: formDef('place', { envelope: { min: [-1, 0, -1], max: [1, 0.1, 1] }, sockets: [{ id: 'top', at: [0, 0.1, 0], out: [0, 1, 0], up: [0, 0, 1], cls: 'wheels', size: 2 }] }) });
    const deck = partDef('pallet', { dryMass: 1500, form: formDef('pallet', { envelope: { min: [-3, 0, -3], max: [3, 0.3, 3] }, sockets: [{ id: 'keel', at: [0, 0, 0], out: [0, -1, 0], up: [0, 0, 1], cls: 'keel-14', size: 2 }] }) });
    const pallet = file('pallet', 'Pallet', [at('deck', 'pallet', null), at('p2', 'place', 'deck', { position: [0, 0.3, 0] })], { id: 'middle', port: 'p2', join: 'latch', takes: { slotClass: null, maxKg: 3000, box: { min: [-1.2, 0, -3], max: [1.2, 3, 3] } } }, { kind: 'structure', slotClass: 'pallet' });
    const lander = file('mule', 'Mule', [at('bus', 'pathfinder-bus', null), at('tank', 'meridian-m3', 'bus', { position: [0, -14, 0] }), at('cradle', 'cargo-keel', 'bus', { position: [0, 2, 0] }), at('clamp', 'meridian-launch-clamp', 'tank', { position: [3.3, 0, 3.3] })], { id: 'floor', port: 'cradle', join: 'latch', takes: { slotClass: null, maxKg: 14_000, box: { min: [-4, 0, -4], max: [4, 5, 4] } } });
    return { ...defs, parts: { ...defs.parts, pickup, place, pallet: deck }, vehicles: { ...defs.vehicles, pallet, mule: lander } };
  }

  const pad = (): { site: string; pad: string } => {
    const site = Object.values(defs.sites)[0]!;
    return { site: site.id, pad: '' };
  };
  const launch = (more: Partial<Extract<EnterRequest, { kind: 'craft' }>> = {}): ClientMessage => ({ type: 'enter', reqId: 1, request: { kind: 'craft', vehicle: 'mule', site: pad().site, pad: null, slot: { kind: 'live' }, name: 'Long Haul', ...more } });

  it('a truck on a pallet in a lander is a craft of its own on the pad: its own id, its name, its owner\'s; and is the same one after a restart', async () => {
    const a = await makeRig(null, { defs: cargo() });
    a.tell({ t: 'open', session: 1, accountId: 'ann', callsign: 'ANN', token: 'ann-1', resume: false });
    await a.run(0.5);
    a.client(1, launch({ load: LOADS, access: ANYONE }));
    for (let i = 0; i < 100 && a.seat(1)?.result.ok === undefined; i++) await a.run(0.2);
    expect(a.seat(1)?.result).toMatchObject({ ok: true });
    await a.run(1);
    const row = async (rig = a) => (await rig.state()).rows.find((r) => r.crafts.some((x) => x.name === 'Long Haul'))!;
    const { crafts, pad: on, id } = await row();
    expect(on).not.toBeNull();
    expect(crafts.map((x) => [x.name, x.ownerId])).toEqual([['Long Haul', 'ann'], ['Pallet', 'ann'], ['Beetle', 'ann']]);
    expect(new Set([...crafts.map((x) => x.craftId), id]).size).toBe(4);
    expect(a.stored.vessels.get(id)!.crafts.map((x) => x.access?.take)).toEqual(['anyone', 'anyone', 'anyone']);
    const stands = (a.core as unknown as { host: UniverseHost }).host.islandOfMember(id)!.island.member(id)!.vessel;
    expect(stands.crafts.map((x) => [x.craftId, x.name])).toEqual(crafts.map((x) => [x.craftId, x.name]));
    const truck = stands.parts.find((p) => p.def.id === 'pickup')!;
    expect(stands.crafts[truck.craft]!.name).toBe('Beetle');
    const b = await a.restart(30);
    await b.run(1);
    expect((await row(b)).crafts.map((x) => x.craftId)).toEqual(crafts.map((x) => x.craftId));
  });

  it('what does not go up is refused with the reason, and nothing stands on the pad', async () => {
    const a = await makeRig(null, { defs: cargo() });
    a.tell({ t: 'open', session: 1, accountId: 'ann', callsign: 'ANN', token: 'ann-1', resume: false });
    await a.run(0.5);
    const refused = async (more: Parameters<typeof launch>[0]): Promise<string> => {
      const said = a.said.length;
      a.client(1, launch(more));
      await a.run(1);
      const m = a.said.slice(said).find((x) => x.t === 'entered');
      if (m?.t !== 'entered' || m.result.ok) throw new Error(`not refused: ${JSON.stringify(m)}`);
      return m.result.reason;
    };
    expect(await refused({ load: [{ bay: 'floor', vehicle: 'pickup' }] })).toMatch(/could hold it by/);
    expect(await refused({ load: [{ bay: 'hold', vehicle: 'pallet' }] })).toMatch(/hold/);
    expect(await refused({ load: [{ bay: 'floor', vehicle: 'pallet', load: [{ bay: 'middle', vehicle: 'constructor' }] }] })).toBe('No such vehicle: constructor');
    expect((await a.state()).rows.filter((r) => r.pad !== null && r.crafts.some((x) => x.ownerId === 'ann'))).toEqual([]);
  });

  it('whoever sits in a ship on its pad and asks for another gets it: the first goes back to the hangar', () => {
    const c = coast();
    c.u.connect('ann', 'ANN');
    const go = (reqId: number): SpawnAnswer => c.u.spawn('ann', reqId, { vehicleId: KESTREL, name: 'Curlew', site: pad().site, pad: '', slot: { kind: 'live' } }, { ...LIGHT_FACTS, vehicleId: KESTREL });
    expect(go(1)).toMatchObject({ state: 'seated' });
    const first = c.u.pilots.get('ann')!.vesselId!;
    expect(c.u.vessel(first)!.crafts[0]!.ownerId).toBe('ann');
    expect(go(3)).toMatchObject({ state: 'seated' });
    expect(c.u.vessels.get(first)).toBeUndefined();
    expect(c.u.pilots.get('ann')!.vesselId).not.toBe(first);
  });

  const up = (c: Coast, who: string, more: Partial<SpawnRequest> = {}): SpawnAnswer => {
    if (!c.u.pilots.has(who)) c.u.connect(who, who.toUpperCase());
    return c.u.spawn(who, 1, { vehicleId: KESTREL, name: 'Curlew', site: pad().site, pad: '', slot: { kind: 'live' }, ...more }, { ...LIGHT_FACTS, vehicleId: more.vehicleId ?? KESTREL });
  };
  /** They have flown to their rocket and step out of it on its pad; it is told whom it lets aboard. */
  const stepOut = (c: Coast, who: string): { craft: string; access: string | null } => {
    const craft = c.u.pilots.get(who)!.vesselId!;
    c.u.noteInput(who, c.u.liveTick());
    wait(c, 2);
    c.u.leave(who);
    wait(c, 11);
    return { craft, access: c.u.padStates(pad().site).find((p) => p.vesselId === craft)!.access };
  };

  it('one that anybody may take: also after its pilot stepped out of it, and it stays theirs', () => {
    const c = coast();
    up(c, 'ann', { access: ANYONE });
    const { craft, access } = stepOut(c, 'ann');
    expect(access).toBe('anyone');
    comeIn(c, 'bob', { kind: 'station', craft });
    expect(c.u.vessel(craft)!.crafts[0]!.ownerId).toBe('ann');
    c.u.leave('bob');
    wait(c, 11);
    expect(comeIn(c, 'bob', { kind: 'last' }).say).toBeNull();
    expect(c.u.pilots.get('bob')!.vesselId).toBe(craft);
    // One she says nothing of is hers alone.
    const d = coast();
    up(d, 'ann');
    const own = stepOut(d, 'ann');
    expect(own.access).toBe('owner');
    d.u.connect('bob', 'BOB');
    expect(d.u.enter('bob', { kind: 'station', craft: own.craft })).toMatchObject({ ok: false });
    expect(d.u.attach('bob', own.craft).ok).toBe(false);
    comeIn(d, 'ann', { kind: 'last' });
    expect(d.u.pilots.get('ann')!.vesselId).toBe(own.craft);
  });

  it('stands as long as its owner is there, whoever flew it meanwhile, and is theirs to come back to', () => {
    const c = coast();
    up(c, 'bob', { access: ANYONE });
    for (const who of ['ann', 'eve']) c.u.connect(who, who.toUpperCase());
    const { craft } = stepOut(c, 'bob');
    comeIn(c, 'ann', { kind: 'station', craft });
    expect([c.u.pilots.get('ann')!.vesselId, c.u.vessel(craft)!.crafts[0]!.ownerId]).toEqual([craft, 'bob']);
    c.u.leave('ann');
    wait(c, 11);
    comeIn(c, 'bob', { kind: 'last' });
    expect(c.u.pilots.get('bob')!.vesselId).toBe(craft);
    c.u.leave('bob');
    wait(c, c.u.rules.pads.preparedStay + 1);
    expect(c.u.vessels.has(craft)).toBe(true);
    // Who flew it is still here; its owner has gone home.
    logOff(c, 'bob');
    wait(c, c.u.rules.pads.preparedStay + 1);
    expect(c.u.vessels.has(craft)).toBe(false);
  });

  it('a stranger in a passenger\'s seat of one that stands on its pad has neither the ship nor the pad', () => {
    const c = coast();
    up(c, 'ann', { vehicleId: 'heavy-lander' });
    const { craft } = stepOut(c, 'ann');
    // He has walked up to it and climbed in.
    comeIn(c, 'bob', { kind: 'last' });
    const mate = seatsIn(c.u, craft).find((s) => s.item === 'mate')!;
    personMoved(c.u, 'bob', c.u.liveTick(), { ...person(c, 'bob'), frame: { kind: 'part', ...mate.key }, p: hipsAt(c.u, mate.key, 'mate').p, values: [] });
    comeIn(c, 'bob', { kind: 'station', craft, station: 'mate' });
    expect([c.u.pilots.get('bob')!.vesselId, seat(c, 'bob')]).toEqual([craft, 'mate']);
    const standing = () => c.u.padStates(pad().site).find((p) => p.vesselId === craft);
    expect(standing()).toMatchObject({ state: 'prepared', accountId: 'ann', access: 'owner' });
    comeIn(c, 'ann', { kind: 'station', craft });
    expect(standing()).toMatchObject({ state: 'occupied', accountId: 'ann' });
    c.u.leave('ann');
    c.u.leave('bob');
    expect(standing()).toMatchObject({ state: 'prepared', accountId: 'ann' });
    expect(c.u.vessel(craft)!.crafts[0]!.ownerId).toBe('ann');
  });

  it('one that is its owner\'s alone lets nobody else aboard, whatever it was before; whoever was in it is where everybody begins', () => {
    const c = coast();
    for (const who of ['ann', 'bob']) c.u.connect(who, who.toUpperCase());
    const ready = c.u.prepare('ann', { site: pad().site, pad: null, name: 'Ready', access: 'owner' }, { ...LIGHT_FACTS, vehicleId: KESTREL });
    if (!ready.ok) throw new Error(ready.reason);
    const only = { ok: false, reason: 'Only its owner may board it', instead: null };
    expect(c.u.enter('bob', { kind: 'station', craft: ready.vesselId })).toEqual(only);
    comeIn(c, 'ann', { kind: 'station', craft: ready.vesselId });
    lend(c, ready.vesselId);
    comeIn(c, 'bob', { kind: 'station', craft: ready.vesselId });
    c.u.leave('bob');
    c.u.leave('ann');
    expect(c.u.manage('ann', { kind: 'thing', craft: ready.vesselId, access: DEFAULT_ACCESS })).toEqual({ ok: true });
    wait(c, 11);
    expect(c.u.enter('bob', { kind: 'station', craft: ready.vesselId, station: 'cdr' })).toEqual(only);
    comeIn(c, 'bob', { kind: 'last' });
    expect(c.u.pilots.get('bob')).toMatchObject({ vesselId: null, clockId: 'live' });
  });

  it('from a time of one\'s own: the new ship is there, in the present, and the old one is left behind', async () => {
    const a = await makeRig(null);
    a.tell({ t: 'open', session: 1, accountId: 'ann', callsign: 'ANN', token: 'ann-1', resume: false });
    await a.run(0.5);
    const { made } = await a.seed({ form: 'vehicles', orbit: { bodyId: Object.values(defs.sites)[0]!.bodyId, periapsisAltitude: 700_000, apoapsisAltitude: 700_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 }, crafts: [{ vehicleId: KESTREL, stagesAlreadyFired: 4, ownerId: 'ann' }] });
    const old = made[0]!;
    if (!('craftIds' in old)) throw new Error('not made');
    a.client(1, { type: 'enter', reqId: 2, request: { kind: 'station', craft: old.craftIds[0]! } });
    await a.run(1);
    a.client(1, { type: 'time', cmdId: 1, tick: await a.liveTick(), request: { kind: 'setRate', warpIndex: 5 } });
    await a.run(5);
    expect((await a.state()).pilots[0]!.clockId).not.toBe('live');
    a.client(1, launch({ vehicle: KESTREL }));
    for (let i = 0; i < 100 && a.seat(1, 1)?.result.ok === undefined; i++) await a.run(0.2);
    expect(a.seat(1, 1)?.result).toMatchObject({ ok: true, clockId: 'live' });
    await a.run(5);
    const { rows, pilots } = await a.state();
    const row = rows.find((r) => r.id === pilots[0]!.vesselId)!;
    expect(row).toMatchObject({ status: 'attended', clockId: 'live' });
    expect(row.pad).not.toBeNull();
    expect(row.islandId).not.toBeNull();
    expect(rows.find((r) => r.crafts[0]!.craftId === old.craftIds[0])).toMatchObject({ status: 'passive' });
  });
});
