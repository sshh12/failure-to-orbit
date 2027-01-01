/** The world's own things: taken where they stand, left, home again when nobody looks; strips that are kept clear, and places that are held for whoever is on their way. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, EarthworkDef, LaunchSiteDef } from '@/core/contracts/defs';
import { WORLD_OWNER } from '@/core/contracts/ids';
import type { FrameRef } from '@/core/contracts/frames';
import type { EnterRequest } from '@/core/contracts/things';
import type { View } from '@/core/contracts/view';
import type { TimeRequest } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { ServerMessage } from '@/core/contracts/wire';
import { worldDefs, type WorldFiles } from '@/core/defs/world';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { standPerson } from '@/sim/island';
import { vesselOf } from '@/sim/settlement/anchor';
import { standing as shapeOf } from '@/sim/settlement/build';
import { craftDocOf } from '@/sim/settlement/craft';
import { makersFor } from '@/sim/settlement/makers';
import { assembleVessel, seededCraftIds } from '@/sim/vessel';
import { WorldRoster } from '@/sim/world/roster';
import { bookFirst, bookingsOf, groundAbout, type Place } from '@/universe/bookings';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import type { UniverseHost } from '@/universe/host';
import { padsOf } from '@/universe/pads';
import { tow } from '@/universe/range';
import { TPS } from '@/universe/records';
import type { Settlements } from '@/universe/settlements';
import type { Universe } from '@/universe/universe';
import { makeRig, type Rig } from '../unit/server/rig';
import { flatTerrain, loadLibrary } from '../unit/session/fixtures';

const LEVEL = 12;
const DEG = Math.PI / 180;
/** Where the port of these tests is: on a coast of nobody's. */
const AT = { latDeg: -31.4, lonDeg: 17.2 };
/** Of entries: unused this long, s, and nobody nearer than this, m. */
const IDLE = 60;
const SIGHT = 300;

let shipped: DefLibrary;
let defs: DefLibrary;
let body: string;

/** The shipped vehicles in a world of our own: carts by a quay, planes by a field, a boat that sails round and round with a cart on it. */
function port(lib: DefLibrary): DefLibrary {
  const like = Object.values(lib.sites)[0]!;
  const field = { kind: 'area', id: 'field', east: 0, north: 2000, length: 1200, width: 30, headingDeg: 70, heights: [LEVEL, LEVEL], surface: 'asphalt', markings: { kind: 'runway', designators: ['07', '25'] } } as unknown as EarthworkDef;
  const site = { ...like, id: 'port', name: 'Port', location: { ...like.location, ...AT, pads: {} }, pads: [], standing: undefined, recoveryZones: [], earthworks: [field] } as unknown as LaunchSiteDef;
  const place = (id: string, name: string, east: number, north: number, count: number, spacing: number, headingDeg = 0): WorldFiles['places'][string] => ({ id, name, frame: { site: 'port', east, north }, spots: { origin: [0, 0, 0], count, spacing }, headingDeg, for: 'anyone', fallback: null, camera: null, picture: false });
  const files: WorldFiles = {
    routes: { round: { id: 'round', body: like.bodyId, points: [[3000, 3000], [6000, 3000], [6000, 6000], [3000, 6000]].map(([east, north]) => ({ site: 'port', east: east!, north: north! })), turnRadius: 400 } },
    rosters: {
      port: {
        id: 'port',
        entries: [
          { id: 'carts', name: 'Cart', vehicle: 'jeep', home: { at: 'stands', count: 3 }, idle: IDLE, sight: SIGHT, out: 2 },
          { id: 'planes', name: 'Plane', vehicle: 'utility-plane', home: { at: 'apron', count: 2 }, idle: IDLE, sight: SIGHT, out: 2 },
          { id: 'boat', name: 'The boat', vehicle: 'rescue-boat', home: { route: 'round', speed: 4 }, idle: IDLE, sight: SIGHT, out: 1 },
        ],
      },
    },
    places: { stands: place('stands', 'Stands', 0, 0, 3, 3), apron: place('apron', 'Apron', 0, 1000, 2, 30), quay: place('quay', 'Quay', 3, -3.5, 10, 1), hangar: place('hangar', 'Hangar', -3, 1001, 10, 1.2, 90), 'hangar-2': place('hangar-2', 'Hangar 2', 27, 1001, 10, 1.2, 90), hill: place('hill', 'Hill', 3000, -1000, 10, 2), yard: place('yard', 'Yard', 90, 0, 10, 2), tower: place('tower', 'Tower', 0, 1880, 10, 2) },
  };
  const out = { ...lib, sites: { ...lib.sites, port: site } };
  const own = worldDefs(files, out, (file, what) => {
    throw new Error(`${file}: ${what}`);
  });
  const both = lib.world!;
  out.world = { routes: { ...both.routes, ...own.routes }, roster: { ...both.roster, ...own.roster }, places: { ...both.places, ...own.places }, waiting: both.waiting };
  return out;
}

beforeAll(async () => {
  shipped = await loadLibrary();
  defs = port(shipped);
  body = defs.sites['port']!.bodyId;
});

interface Game {
  a: Rig;
  u: Universe;
  host: UniverseHost;
}
const of = (a: Rig): Game => ({ a, ...(({ dir, host }) => ({ u: dir.u, host }))(a.core as unknown as { dir: { u: Universe }; host: UniverseHost }) });
const game = async (ground: Partial<TerrainProvider> = {}): Promise<Game> => of(await makeRig(null, { defs, upMs: 3_600_000, terrain: { ...flatTerrain(defs, { [body]: LEVEL }), ...ground } }));

let asked = 100;
const sessions = new Map<string, number>();
async function open(g: Game, who: string): Promise<number> {
  const n = ++asked;
  sessions.set(who, n);
  g.a.tell({ t: 'open', session: n, accountId: who, callsign: who.toUpperCase(), token: `${who}-${n}`, resume: false });
  await g.a.run(0.2);
  return n;
}
function ask(g: Game, who: string, request: EnterRequest): number {
  g.a.client(sessions.get(who)!, { type: 'enter', reqId: ++asked, request });
  return asked;
}
async function come(g: Game, who: string, request: EnterRequest): Promise<ServerMessage & { type: 'entered' } extends { result: infer R } ? R : never> {
  if (!g.u.pilots.get(who)?.connected) await open(g, who);
  const req = ask(g, who, request);
  await g.a.run(1);
  return g.a.seat(sessions.get(who)!, req)!.result as never;
}
const look = (g: Game, who: string, view: View): void => g.a.client(sessions.get(who)!, { type: 'view', seq: ++asked, view });
const told = <T extends ServerMessage['type']>(g: Game, who: string, type: T): Extract<ServerMessage, { type: T }>[] => (g.a.messages.get(sessions.get(who)!) ?? []).filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
const things = (g: Game, who: string) => told(g, who, 'worldThings').at(-1)!.slots;
/** Out of the browser, and out of the world. */
async function gone(g: Game, who: string): Promise<void> {
  g.a.client(sessions.get(who)!, { type: 'exit', reqId: ++asked });
  await g.a.run(0.2);
  g.a.tell({ t: 'lost', session: sessions.get(who)!, over: false });
  await g.a.run(0.2);
}
/** Time goes by, a few seconds at a time. */
async function wait(g: Game, seconds: number): Promise<void> {
  for (let s = 0; s < seconds; s += 5) await g.a.jump(5);
}

const rowOf = (g: Game, craft: string) => [...g.u.vessels.values()].find((r) => r.status !== 'tombstone' && r.crafts.some((c) => c.craftId === craft));
const pointOf = (g: Game, craft: string): Vec3 => {
  const r = rowOf(g, craft)!;
  const far = g.u.system.body(r.bodyId).radius + r.z;
  return { x: far * Math.cos(r.x) * Math.cos(r.y), y: far * Math.cos(r.x) * Math.sin(r.y), z: far * Math.sin(r.x) };
};
/** Somebody drove it there and got out. (Metres from the port, east and north.) */
function driven(g: Game, craft: string, east: number, north: number): void {
  const { radius } = g.u.system.body(body);
  const latitude = AT.latDeg * DEG + north / radius;
  const to = { latitude, longitude: AT.lonDeg * DEG + east / (radius * Math.cos(AT.latDeg * DEG)) };
  expect(tow(g.u, rowOf(g, craft)!, { bodyId: body, stand: () => to, off: 'here', said: () => '' }, g.u.liveTick())).not.toEqual([]);
  g.host.settle();
}
/** What the player reads of what they asked of their clock: null, it is done. */
async function time(g: Game, who: string, request: TimeRequest): Promise<string | null> {
  const cmdId = ++asked;
  g.a.client(sessions.get(who)!, { type: 'time', cmdId, tick: g.u.liveTick(), request });
  await g.a.run(1);
  const said = g.a.said.find((m) => m.t === 'cmd' && m.cmdId === cmdId);
  if (said?.t !== 'cmd') throw new Error(`${who} was told nothing`);
  return said.ok ? null : said.reason!;
}
/** Somebody walked there. */
function walked(g: Game, who: string, at: { body: string; p: Vec3 }): void {
  put(g, who, { kind: 'body', body: at.body }, at.p);
}
/** They are there: in the island they are in, and on paper. */
function put(g: Game, who: string, frame: FrameRef, p: Vec3): void {
  for (const { island } of g.host.islands.values()) {
    const s = island.person(who);
    if (s !== null) expect(standPerson(island, { ...s.person, frame, p: { ...p } })).toBe(true);
  }
  Object.assign(g.u.persons.get(who)!.doc, { frame: { ...frame }, p: { ...p } });
}
/** Where things are at home, for whoever has all the ground. */
const everywhere = (lib: DefLibrary): WorldRoster => new WorldRoster(lib, { slot: () => null, ground: () => LEVEL, settlement: () => null });
/** Something of somebody's that stands there. */
function standing(g: Game, id: string, on: string, at: { x: number; y: number; z: number }): void {
  const craft = { craftId: id, parent: null, ownerId: 'eve', vehicleId: 'pickup', name: id, command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 };
  g.u.addPassive({ id, kind: 'ship', crafts: [craft], tick: g.u.liveTick(), bodyId: on, landed: true, r: at, v: v3.zero(), radius: 3, massKg: 2000, foot: { reach: new Array<number>(8).fill(2), on: [], by: [] } }, g.u.live.id);
}
/** A room of somebody's is set down there and made a town. What they read; null: it stands. */
function built(g: Game, who: string, id: string, at: { lat: number; lon: number }): string | null {
  const make = makersFor(defs);
  const v = assembleVessel(defs, 'module-hab', { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: who, joinedTick: 0, ids: seededCraftIds() } });
  const doc = { ...craftDocOf(defs, v, 0), slot: null };
  const up = dirFromLatLon(at.lat, at.lon);
  const p = v3.scale(up, g.u.system.body(body).radius + LEVEL - shapeOf({ ...doc, p: [0, 0, 0], q: [0, 0, 0, 1] }, make).box[2]!);
  const vessel = vesselOf({ ...doc, p: v3.toTuple(p), q: quat.toTuple(quat.fromTo(v3.new(0, 0, 1), up)) }, make);
  vessel.id = id;
  delete vessel.crafts[0]!.solo;
  vessel.r = quat.rotate(g.host.frames.orientAt(body, g.u.liveTick() / TPS), vessel.anchor!.rFixed);
  g.host.enter(vessel, body, g.u.liveTick());
  const { towns } = g.a.core as unknown as { towns: Settlements };
  const answer = towns.ask(who, null, { op: 'anchor', vesselId: id, settlement: null, slot: null });
  return answer.ok ? null : answer.reason;
}
/** Metres from the port, east and north, as a place on its body. */
const placeAt = (east: number, north: number): { lat: number; lon: number } => {
  const { radius } = defs.bodies[body]!;
  return { lat: AT.latDeg * DEG + north / radius, lon: AT.lonDeg * DEG + east / (radius * Math.cos(AT.latDeg * DEG)) };
};
const camera = (east: number, north: number): View => {
  const { radius } = defs.bodies[body]!;
  const lat = AT.latDeg * DEG + north / radius;
  const lon = AT.lonDeg * DEG + east / (radius * Math.cos(AT.latDeg * DEG));
  const far = radius + LEVEL + 20;
  return { mode: 'free', clock: 'live', frame: { kind: 'body', body }, pos: [far * Math.cos(lat) * Math.cos(lon), far * Math.cos(lat) * Math.sin(lon), far * Math.sin(lat)], vel: [0, 0, 0] };
};

describe('one of the world\'s things', () => {
  it('stands as a vessel exactly where it stood when somebody takes its seat, and everybody is told that its place is empty', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    expect(things(g, 'ann')).toEqual([]);
    const home = g.u.roster.homeInBody('carts', 0, g.u.liveTick())!;
    expect(await come(g, 'ann', { kind: 'station', craft: 'carts#0' })).toMatchObject({ ok: true, craft: 'carts#0' });
    expect(things(g, 'ann')).toMatchObject([{ entry: 'carts', k: 0, n: 0, state: 'out' }]);
    // It is lent: it is the world's as before.
    expect(rowOf(g, 'carts#0')!.crafts[0]!.ownerId).toBe(WORLD_OWNER);
    const { vessel } = g.host.islandOfMember(rowOf(g, 'carts#0')!.id)!.island.member(rowOf(g, 'carts#0')!.id)!;
    const turned = g.u.system.orientation(body, g.u.tickOf(g.u.live) / 120);
    expect(v3.dist(pointOf(g, 'carts#0'), home.p)).toBeLessThan(0.1);
    // It has not turned, fallen or been set down on its nose.
    const axis = (x: number, y: number, z: number): number => v3.dot(quat.rotate(vessel.q, { x, y, z }), quat.rotate(turned, quat.rotate(home.q, { x, y, z })));
    expect(axis(0, 1, 0)).toBeGreaterThan(0.999);
    expect(axis(0, 0, 1)).toBeGreaterThan(0.999);
    await g.a.run(5);
    expect(v3.dist(pointOf(g, 'carts#0'), home.p)).toBeLessThan(0.1);
  });

  it('from where nobody could reach it, it is not to be had', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'hill' });
    expect(await come(g, 'ann', { kind: 'station', craft: 'carts#0' })).toMatchObject({ ok: false, reason: 'You are too far away: go there first' });
    expect(g.u.slots.size).toBe(0);
  });

  it('is taken by whoever came in elsewhere and walked up to it; from halfway there it is too far', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'yard' });
    expect(g.u.roster.homeInBody('carts', 0, g.u.liveTick())).toBeNull();
    expect(await come(g, 'ann', { kind: 'station', craft: 'carts#0' })).toMatchObject({ ok: false, reason: 'You are too far away: go there first' });
    walked(g, 'ann', everywhere(defs).homeInBody('carts', 1, 0)!);
    expect(await come(g, 'ann', { kind: 'station', craft: 'carts#1' })).toMatchObject({ ok: true, craft: 'carts#1' });
  });

  it('every one of the shipped world that stands on the ground is taken by a player who walks there from where everybody begins', async () => {
    const all = everywhere(shipped);
    const grounded = all.entries.filter((e) => 'at' in e.home && !('roster' in shipped.world!.places[e.home.at]!.frame));
    expect(grounded.length).toBeGreaterThan(0);
    const g = of(await makeRig(null, { defs: shipped, upMs: 3_600_000, terrain: flatTerrain(shipped, Object.fromEntries(Object.keys(shipped.bodies).map((id) => [id, LEVEL]))) }));
    for (const { id } of grounded) {
      await come(g, id, { kind: 'last' });
      const home = all.homeInBody(id, 0, 0);
      if (!home) continue;
      walked(g, id, home);
      expect(await come(g, id, { kind: 'station', craft: `${id}#0` }), id).toMatchObject({ ok: true, craft: `${id}#0` });
    }
  });

  it('whoever drives it stays in everybody\'s present, and reads why', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    await come(g, 'ann', { kind: 'station', craft: 'carts#0' });
    const day = g.u.liveTick() + 86_400 * 120;
    for (const request of [{ kind: 'jumpToTick', tick: day }, { kind: 'warpTo', tick: day }, { kind: 'setRate', warpIndex: 4 }, { kind: 'hold', on: true }] as TimeRequest[]) expect(await time(g, 'ann', request), request.kind).toBe('Cart is the world\'s and stays in the present');
    expect(await time(g, 'ann', { kind: 'setRate', warpIndex: 0 })).toBeNull();
    expect(g.u.pilots.get('ann')!.clockId).toBe(g.u.live.id);
    expect(rowOf(g, 'carts#0')!.headTick).toBeLessThanOrEqual(g.u.liveTick());
  });

  it('two climb into the same plane at the same moment: one has it, the other is told', async () => {
    const g = await game();
    for (const who of ['ann', 'bob']) await come(g, who, { kind: 'place', place: 'hangar' });
    // (Which of the two seats is whose is asked for, or both would fly.)
    const seat = ((): string => {
      const { frame } = g.u.persons.get('ann')!.doc;
      expect(frame.kind).toBe('body');
      return defs.parts[defs.vehicles['utility-plane']!.parts[0]!.def]!.form!.stations[0]!.id;
    })();
    const reqs = ['ann', 'bob'].map((who) => ask(g, who, { kind: 'station', craft: 'planes#0', station: seat }));
    await g.a.run(1);
    const [ann, bob] = [g.a.seat(sessions.get('ann')!, reqs[0])!.result, g.a.seat(sessions.get('bob')!, reqs[1])!.result];
    expect(ann).toMatchObject({ ok: true, craft: 'planes#0' });
    expect(bob).toMatchObject({ ok: false, reason: 'Somebody sits there' });
    expect([...g.u.vessels.values()].filter((r) => r.crafts.some((c) => c.craftId === 'planes#0'))).toHaveLength(1);
  });

  it('left somewhere it goes home: not while somebody stands by it, not while somebody looks at its place, and then at once', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    await come(g, 'ann', { kind: 'station', craft: 'carts#0' });
    await gone(g, 'ann');
    await come(g, 'bob', { kind: 'place', place: 'hill' });
    driven(g, 'carts#0', 3020, -1000);
    await wait(g, 5 * IDLE);
    expect(things(g, 'bob')).toMatchObject([{ state: 'out' }]);
    // Bob walks off and leaves a camera at the stands: it is gone from the hill only when that is gone too.
    await come(g, 'bob', { kind: 'place', place: 'hangar' });
    look(g, 'bob', camera(0, 0));
    await wait(g, 2 * IDLE);
    expect(rowOf(g, 'carts#0')).toBeDefined();
    look(g, 'bob', { mode: 'ride' });
    await wait(g, 10);
    expect(rowOf(g, 'carts#0')).toBeUndefined();
    expect(things(g, 'bob')).toEqual([]);
    // Nobody is told that something was lost.
    expect(told(g, 'bob', 'feed').flatMap((m) => m.events).filter((e) => e.kind !== 'online')).toEqual([]);
    // It is there to be taken again, under its old name.
    await come(g, 'bob', { kind: 'place', place: 'quay' });
    expect(await come(g, 'bob', { kind: 'station', craft: 'carts#0' })).toMatchObject({ ok: true, craft: 'carts#0' });
    expect(v3.dist(pointOf(g, 'carts#0'), g.u.roster.homeInBody('carts', 0, g.u.liveTick())!.p)).toBeLessThan(0.1);
  });

  it('stays while somebody looks on from a room of a town near by', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    expect(built(g, 'ann', 'hab', placeAt(3100, -1000))).toBeNull();
    await come(g, 'ann', { kind: 'station', craft: 'carts#0' });
    await gone(g, 'ann');
    await come(g, 'bob', { kind: 'place', place: 'hangar' });
    look(g, 'bob', { mode: 'follow', craft: 'hab' });
    driven(g, 'carts#0', 3020, -1000);
    await wait(g, 3 * IDLE);
    expect(rowOf(g, 'carts#0')).toBeDefined();
    look(g, 'bob', { mode: 'ride' });
    await wait(g, 10);
    expect(rowOf(g, 'carts#0')).toBeUndefined();
  });

  it('where something stands on its own place it goes to another empty one of the same kind, and what was at home there takes over its own', async () => {
    const g = await game();
    for (const [i, who] of ['ann', 'bob'].entries()) {
      await come(g, who, { kind: 'place', place: i === 0 ? 'hangar' : 'hangar-2' });
      expect(await come(g, who, { kind: 'station', craft: `planes#${i}` })).toMatchObject({ ok: true });
      await gone(g, who);
      driven(g, `planes#${i}`, 3000 + 200 * i, 6000);
    }
    const home = g.u.roster.homeInBody('planes', 0, g.u.liveTick())!.p;
    standing(g, 'crate', body, { x: Math.asin(home.z / v3.len(home)), y: Math.atan2(home.y, home.x), z: LEVEL });
    await come(g, 'cid', { kind: 'place', place: 'hill' });
    await wait(g, 2 * IDLE);
    expect(rowOf(g, 'planes#0')).toBeUndefined();
    expect(g.u.roster.find('planes#0')).toMatchObject({ k: 1, state: 'home' });
    // The other one has nowhere to go: it stays where it is.
    expect(rowOf(g, 'planes#1')).toBeDefined();
    expect(things(g, 'cid').find((s) => s.k === 0)).toMatchObject({ n: 1, state: 'out' });
  });

  it('there are only so many outside: the one left longest goes home for the next, and if every one is used that is what one reads', async () => {
    const g = await game();
    for (const [i, who] of ['ann', 'bob', 'cid'].entries()) {
      await come(g, who, { kind: 'place', place: 'quay' });
      if (i < 2) expect(await come(g, who, { kind: 'station', craft: `carts#${i}` })).toMatchObject({ ok: true });
    }
    const third = await come(g, 'cid', { kind: 'station', craft: 'carts#2' });
    expect(third).toMatchObject({ ok: false });
    expect((third as { reason: string }).reason).toMatch(/is out: try again when one is back$/);
    await gone(g, 'ann');
    driven(g, 'carts#0', 3000, 5000);
    expect(await come(g, 'cid', { kind: 'station', craft: 'carts#2' })).toMatchObject({ ok: true, craft: 'carts#2' });
    expect(rowOf(g, 'carts#0')).toBeUndefined();
    // Its place is before their eyes: it is not there yet, and is when they are gone.
    await wait(g, 20);
    expect(things(g, 'cid').find((s) => s.k === 0)).toMatchObject({ n: 0, state: 'away' });
    for (const who of ['bob', 'cid']) await gone(g, who);
    await come(g, 'eve', { kind: 'place', place: 'hangar' });
    await wait(g, 10);
    expect(things(g, 'eve').some((s) => s.k === 0)).toBe(false);
  });

  it('what was destroyed is there again minutes later under another name, and not before anybody\'s eyes', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    await come(g, 'ann', { kind: 'station', craft: 'carts#1' });
    await gone(g, 'ann');
    await come(g, 'bob', { kind: 'place', place: 'quay' });
    g.u.remove(rowOf(g, 'carts#1')!.id, 'destroyed', true);
    g.host.settle();
    await wait(g, 10);
    expect(things(g, 'bob')).toMatchObject([{ entry: 'carts', k: 1, n: 3, state: 'away' }]);
    await wait(g, 400);
    expect(things(g, 'bob')).toMatchObject([{ state: 'away' }]);
    await come(g, 'bob', { kind: 'place', place: 'hill' });
    await wait(g, 10);
    expect(things(g, 'bob')).toMatchObject([{ entry: 'carts', k: 1, n: 3, state: 'home' }]);
    await come(g, 'bob', { kind: 'place', place: 'quay' });
    expect(await come(g, 'bob', { kind: 'station', craft: 'carts#1' })).toMatchObject({ ok: false, reason: 'No such ship' });
    await come(g, 'bob', { kind: 'place', place: 'quay' });
    expect(await come(g, 'bob', { kind: 'station', craft: 'carts#3' })).toMatchObject({ ok: true, craft: 'carts#3' });
  });

  it('under way it cannot be taken: whoever tries is told so and nothing is changed', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    const seat = defs.parts[defs.vehicles['rescue-boat']!.parts[0]!.def]!.form!.stations[0]!;
    put(g, 'ann', { kind: 'part', craft: 'boat#0', part: defs.vehicles['rescue-boat']!.parts[0]!.id }, v3.zero());
    const answer = await come(g, 'ann', { kind: 'station', craft: 'boat#0', station: seat.id });
    expect(answer).toMatchObject({ ok: false, reason: 'The boat is under way: it cannot be taken from here' });
    expect(g.u.slots.size).toBe(0);
  });

  it('over a restart it is where it was left, and what the world has at home keeps no server awake', async () => {
    const g = await game();
    expect(g.u.nextWaking()).toBeNull();
    await come(g, 'ann', { kind: 'place', place: 'quay' });
    await come(g, 'ann', { kind: 'station', craft: 'carts#0' });
    await gone(g, 'ann');
    await g.a.run(g.u.rules.disconnect.reconnectGrace + 2);
    driven(g, 'carts#0', 3020, -1000);
    await g.a.run(1);
    const where = pointOf(g, 'carts#0');
    const waking = g.u.nextWaking();
    const b = of(await g.a.restart(30));
    expect(pointOf(b, 'carts#0')).toEqual(where);
    expect(b.u.slots.get('carts/0')).toMatchObject({ state: 'out', n: 0 });
    // (The dates things of anybody's expire on are all there is.)
    expect(waking === null || waking.upMs - g.u.up > 86_400_000).toBe(true);
    // The first who looks finds it at home: it has been left for long enough, and they come in elsewhere.
    b.a.skipWall(2 * IDLE);
    await come(b, 'bob', { kind: 'place', place: 'hangar' });
    await wait(b, 10);
    expect(rowOf(b, 'carts#0')).toBeUndefined();
    expect(b.u.slots.size).toBe(0);
  });
});

describe('a strip', () => {
  /** Ann took a plane and left it on the runway; Bob is the one who comes. */
  async function left(): Promise<Game> {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'hangar' });
    expect(await come(g, 'ann', { kind: 'station', craft: 'planes#0' })).toMatchObject({ ok: true });
    await gone(g, 'ann');
    driven(g, 'planes#0', 20, 2000);
    return g;
  }
  const field: Place = { kind: 'strip', site: 'port', id: 'field', from: 'start' };
  const aside = (g: Game, craft = 'planes#0'): number => {
    const east = (rowOf(g, craft)!.y - AT.lonDeg * DEG) * Math.cos(AT.latDeg * DEG) * g.u.system.body(body).radius;
    const north = (rowOf(g, craft)!.x - AT.latDeg * DEG) * g.u.system.body(body).radius - 2000;
    return Math.abs(east * Math.cos(70 * DEG) - north * Math.sin(70 * DEG));
  };

  it('what is left on it is beside it a minute later', async () => {
    const g = await left();
    await come(g, 'bob', { kind: 'place', place: 'tower' });
    await wait(g, 20);
    expect(aside(g)).toBeLessThan(15);
    expect(g.u.strips.wordOf('port', 'field')).toMatch(/^The strip is being cleared, \d+ s$/);
    await wait(g, 50);
    expect(aside(g)).toBeGreaterThan(20);
    expect(g.u.strips.wordOf('port', 'field')).toBeNull();
  });

  it('while the ground beside it cannot be read everybody plays on, and it is cleared once it can be', async () => {
    let away = true;
    const held = new Set<string>();
    const g = await game({
      loadDisc: async (_body, _dir, _radius, slot) => {
        held.add(slot);
        if (away && slot.startsWith('shard/spot:')) throw new Error('the bucket is away');
        return { ok: true };
      },
      release: (slot) => void held.delete(slot),
    });
    await open(g, 'ann');
    standing(g, 'truck', body, { x: AT.latDeg * DEG + 2000 / g.u.system.body(body).radius, y: AT.lonDeg * DEG, z: LEVEL });
    await wait(g, 70);
    await g.a.run(5);
    expect(g.u.strips.wordOf('port', 'field')).toBe('The strip is being cleared');
    expect(await come(g, 'bob', { kind: 'place', place: 'quay' })).toMatchObject({ ok: false });
    // The operator reads why, and what was read in vain is not kept.
    expect(g.a.logged.filter((l) => l['event'] === 'ground-fault').at(-1)!['error']).toContain('the bucket is away');
    expect([...held].filter((slot) => slot.startsWith('shard/spot:'))).toEqual([]);
    away = false;
    await g.a.run(5);
    expect(g.u.strips.wordOf('port', 'field')).toBeNull();
    expect(await come(g, 'bob', { kind: 'place', place: 'quay' })).toMatchObject({ ok: true });
  });

  it('it is gone before the next one lands: whoever books the strip waits for no minute', async () => {
    const g = await left();
    await come(g, 'bob', { kind: 'place', place: 'tower' });
    expect(bookingsOf(g.u).book({ place: field, by: 'bob', span: { upMs: [g.u.up, g.u.up + 600_000] } })).toMatchObject({ ok: true });
    await wait(g, 8);
    expect(aside(g)).toBeGreaterThan(20);
    expect(g.u.strips.wordOf('port', 'field')).toBeNull();
    // It stands level, on the ground, in the host's world too.
    const row = rowOf(g, 'planes#0')!;
    expect(Math.abs(row.z - LEVEL)).toBeLessThan(5);
  });

  it('it is cleared too for one who flies on with nobody connected', async () => {
    const g = await game();
    await g.a.run(1);
    standing(g, 'truck', body, { x: AT.latDeg * DEG + 2000 / g.u.system.body(body).radius, y: AT.lonDeg * DEG, z: LEVEL });
    await wait(g, 100);
    expect(aside(g, 'truck')).toBeLessThan(1);
    bookingsOf(g.u).book({ place: field, by: 'goal-1', span: { upMs: [g.u.up, g.u.up + 600_000] } });
    // (The ground beside the strip has to be loaded for it: a look or two more.)
    for (let i = 0; i < 5; i++) await wait(g, 5);
    expect(aside(g, 'truck')).toBeGreaterThan(17);
    expect(g.u.strips.wordOf('port', 'field')).toBeNull();
  });

  it('what is left on it is put into nobody\'s town beside it', async () => {
    const other = await left();
    await come(other, 'bob', { kind: 'place', place: 'tower' });
    await wait(other, 70);
    const { x: lat, y: lon } = rowOf(other, 'planes#0')!;
    const g = await left();
    await come(g, 'bob', { kind: 'place', place: 'tower' });
    expect(built(g, 'bob', 'hab', { lat, lon })).toBeNull();
    await wait(g, 70);
    const row = rowOf(g, 'planes#0')!;
    expect(aside(g)).toBeGreaterThan(20);
    expect(v3.dist(dirFromLatLon(row.x, row.y), dirFromLatLon(lat, lon)) * g.u.system.body(body).radius).toBeGreaterThan(row.radius);
  });

  it('no town is built on it, nor where a thing of the world has its place, whether that is there or out', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'hangar' });
    expect(built(g, 'ann', 'hab-1', placeAt(20, 2000))).toMatch(/^Too near a runway/);
    expect(built(g, 'ann', 'hab-2', placeAt(0, 1000))).toBe('Plane has its place here');
    await come(g, 'ann', { kind: 'station', craft: 'planes#0' });
    await gone(g, 'ann');
    await come(g, 'bob', { kind: 'place', place: 'hangar' });
    driven(g, 'planes#0', 0, 1500);
    expect(built(g, 'bob', 'hab-3', placeAt(0, 1000))).toBe('Plane has its place here');
    expect(built(g, 'bob', 'hab-4', placeAt(0, 1100))).toBeNull();
  });

  it('nothing is taken from under somebody: they are asked for, and whoever comes reads why', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'hangar' });
    await come(g, 'ann', { kind: 'station', craft: 'planes#0' });
    const row = rowOf(g, 'planes#0')!;
    await gone(g, 'ann');
    driven(g, 'planes#0', 20, 2000);
    await come(g, 'bob', { kind: 'place', place: 'tower' });
    walked(g, 'bob', { body, p: pointOf(g, 'planes#0') });
    await g.a.run(2);
    expect(await come(g, 'bob', { kind: 'station', craft: 'planes#0' })).toMatchObject({ ok: true });
    await wait(g, 90);
    expect(rowOf(g, 'planes#0')?.id).toBe(row.id);
    expect(aside(g)).toBeLessThan(15);
    expect(g.u.strips.wordOf('port', 'field')).toMatch(/is on the strip$/);
  });
});

describe('a place that is booked', () => {
  it('ten who go to one field come down at ten places, none in another\'s', async () => {
    const { u } = await game();
    const { radius } = u.system.body(body);
    const about = { body, lat: 0.3, lon: -1.1 };
    const got = Array.from({ length: 10 }, (_, i) => bookFirst(u, groundAbout(u, about, 1000), `goal-${i}`, { upMs: [u.up, u.up + 600_000] }) as Extract<Place, { kind: 'point' }>);
    const at = got.map((p) => ({ x: radius * Math.cos(p.lat) * Math.cos(p.lon), y: radius * Math.cos(p.lat) * Math.sin(p.lon), z: radius * Math.sin(p.lat) }));
    for (const [i, a] of at.entries()) for (const b of at.slice(i + 1)) expect(v3.dist(a, b)).toBeGreaterThanOrEqual(100);
    expect(Math.max(...at.map((a) => v3.dist(a, at[0]!)))).toBeLessThan(350);
  });

  it('nobody is sent down on what stands there, however high or low the ground is, nor on a thing of the world\'s', async () => {
    const g = await game();
    const { u } = g;
    const span = { upMs: [u.up, u.up + 600_000] as [number, number] };
    const other = Object.values(defs.bodies).find((b) => b.id !== body && b.terrain)!.id;
    const far = (on: string, a: { lat: number; lon: number }, b: { lat: number; lon: number }): number => v3.dist(dirFromLatLon(a.lat, a.lon), dirFromLatLon(b.lat, b.lon)) * u.system.body(on).radius;
    const about = { body: other, lat: 0.0105, lon: 0.4087 };
    standing(g, 'lander', other, { x: about.lat, y: about.lon, z: -1930 });
    const beside = bookFirst(u, groundAbout(u, about, 500), 'goal-1', span) as Extract<Place, { kind: 'point' }>;
    expect(far(other, beside, about)).toBeGreaterThan(50);
    expect(far(other, beside, about)).toBeLessThan(110);
    // (Nobody has been there: its ground is not loaded.)
    const { p } = everywhere(defs).homeInBody('planes', 0, 0)!;
    const stand = { body, lat: Math.asin(p.z / v3.len(p)), lon: Math.atan2(p.y, p.x) };
    expect(u.roster.homeInBody('planes', 0, u.liveTick())).toBeNull();
    expect(far(body, bookFirst(u, groundAbout(u, stand, 500), 'goal-2', span) as Extract<Place, { kind: 'point' }>, stand)).toBeGreaterThan(50);
  });

  it('nobody is sent down on the roofs of a town', async () => {
    const g = await game();
    await come(g, 'ann', { kind: 'place', place: 'hill' });
    const about = placeAt(3300, -1000);
    expect(built(g, 'ann', 'hab', about)).toBeNull();
    const beside = bookFirst(g.u, groundAbout(g.u, { body, ...about }, 500), 'goal-1', { upMs: [g.u.up, g.u.up + 600_000] }) as Extract<Place, { kind: 'point' }>;
    expect(v3.dist(dirFromLatLon(beside.lat, beside.lon), dirFromLatLon(about.lat, about.lon)) * g.u.system.body(body).radius).toBeGreaterThan(50);
  });

  it('of two who ask for later than a place can be held one has it, and is told until when', async () => {
    const { u } = await game();
    const b = bookingsOf(u);
    const place: Place = { kind: 'point', body, lat: 0.1, lon: 0.2 };
    const span = { upMs: [u.up + 35 * 60_000, u.up + 60 * 60_000] as [number, number] };
    expect(b.book({ place, by: 'ann', span })).toEqual({ ok: true, until: u.up + 30 * 60_000 });
    expect(b.book({ place, by: 'bob', span })).toEqual({ ok: false, by: 'ann', until: u.up + 30 * 60_000 });
  });

  it('is held against who counts in ticks and who counts in up-time alike', async () => {
    const { u } = await game();
    const b = bookingsOf(u);
    const place: Place = { kind: 'slot', settlement: 'town', slot: 'one' };
    const live = u.liveTick();
    expect(b.book({ place, by: 'ann', span: { ticks: [live, live + 600 * 120] } })).toEqual({ ok: true, until: live + 600 * 120 });
    const answer = b.book({ place, by: 'bob', span: { upMs: [u.up, u.up + 60_000] } });
    expect(answer).toMatchObject({ ok: false, by: 'ann' });
    expect(Math.abs(answer.until - (u.up + 600_000))).toBeLessThan(50);
    expect(b.free(place, { upMs: [u.up + 601_000, u.up + 700_000] }, 'bob')).toBe(true);
  });

  it('whoever holds it longer does not take it from the next', async () => {
    const { u } = await game();
    const b = bookingsOf(u);
    const place: Place = { kind: 'strip', site: 'port', id: 'field', from: 'start' };
    b.book({ place, by: 'ann', span: { upMs: [u.up, u.up + 60_000] } });
    expect(b.extend(place, 'ann', u.up + 120_000)).toBe(u.up + 120_000);
    b.book({ place, by: 'bob', span: { upMs: [u.up + 150_000, u.up + 300_000] } });
    expect(b.extend(place, 'ann', u.up + 200_000)).toBe(u.up + 120_000);
    expect(b.extend(place, 'cid', u.up + 200_000)).toBeNull();
  });

  it('is somebody\'s until they let it go, and is told by whom and until when; from the other end of a runway too', async () => {
    const { u } = await game();
    const b = bookingsOf(u);
    const strip = (from: 'start' | 'end'): Place => ({ kind: 'strip', site: 'port', id: 'field', from });
    const span = { upMs: [u.up, u.up + 60_000] as [number, number] };
    expect(b.book({ place: strip('start'), by: 'ann', span })).toEqual({ ok: true, until: u.up + 60_000 });
    expect(b.book({ place: strip('end'), by: 'bob', span })).toEqual({ ok: false, by: 'ann', until: u.up + 60_000 });
    expect(b.free(strip('end'), { upMs: [u.up + 60_000, u.up + 90_000] }, 'bob')).toBe(true);
    b.release('ann');
    expect(b.free(strip('end'), span, 'bob')).toBe(true);
  });

  it('one who is dead lets go: a booking reaches half an hour, over a restart too', async () => {
    const g = await game();
    const place: Place = { kind: 'point', body, lat: 0.1, lon: 0.2 };
    expect(bookingsOf(g.u).book({ place, by: 'goal-1', span: { upMs: [g.u.up, g.u.up + 86_400_000] } })).toMatchObject({ ok: true });
    bookingsOf(g.u).extend(place, 'goal-1', g.u.up + 2 * 86_400_000);
    await g.a.run(0.5);
    const b = of(await g.a.restart(5));
    await open(b, 'bob');
    const hour = (): { upMs: [number, number] } => ({ upMs: [b.u.up, b.u.up + 3_600_000] });
    expect(bookingsOf(b.u).free(place, hour(), 'bob')).toBe(false);
    await b.a.jump(1000);
    // (Who still comes says so, and has it.)
    expect(bookingsOf(b.u).free(place, hour(), 'bob')).toBe(false);
    await b.a.jump(1000);
    expect(bookingsOf(b.u).book({ place, by: 'bob', span: hour() })).toMatchObject({ ok: true });
    bookingsOf(b.u).extend(place, 'goal-1', b.u.up + 60_000);
    expect(bookingsOf(b.u).free(place, hour(), 'cid')).toBe(false);
  });

  it('of a pad its timetable is asked, and nobody comes down beside one that is taken', async () => {
    const { u } = await game();
    const pad = [...padsOf(u).values()][0]!;
    const slot: Place = { kind: 'slot', settlement: pad.siteId, slot: pad.padId };
    const near: Place = { kind: 'point', body: pad.bodyId, lat: pad.latitude, lon: pad.longitude };
    const now = { upMs: [u.up, u.up + 1000] as [number, number] };
    const before = bookingsOf(u).free(slot, now, 'bob');
    expect(before).toBe(pad.timetable.isFree(Math.floor(u.liveTick()), 120));
    pad.timetable.intervals.push({ ...({} as (typeof pad.timetable.intervals)[number]), fromTick: 0, toTick: Infinity, accountId: 'ann' });
    expect(bookingsOf(u).free(slot, now, 'bob')).toBe(false);
    expect(bookingsOf(u).free(near, now, 'bob')).toBe(false);
    expect(bookingsOf(u).free({ ...near, lat: pad.latitude + 0.01 } as Place, now, 'bob')).toBe(true);
  });
});
