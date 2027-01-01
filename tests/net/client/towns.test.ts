/**
 * A TOWN ON THE PAGE OF SOMEBODY WHO COMES TO IT. The product's shard and gateway on one side, the product's session on the other, and
 * a line of 150 ms between them; on foot, the server's island and the page's over the same line.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { FrameRef } from '@/core/contracts/frames';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person } from '@/core/contracts/person';
import type { SettlementChange, SettlementDoc, SettlementModule, SettlementState } from '@/core/contracts/settlement';
import type { PersonSnapshot, StandingSnapshot } from '@/core/contracts/viewer';
import type { ServerMessage } from '@/core/contracts/wire';
import { personRulesOf } from '@/core/defs/controls';
import { jointPose } from '@/core/form/pose';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Documents } from '@/client/net';
import { Towns } from '@/client/net/towns';
import { utOfTick } from '@/sim/clock';
import { BodyFrames, type Island } from '@/sim/island';
import { encodePerson } from '@/sim/person/codec';
import { sinCos } from '@/sim/person/turns';
import { uprightIn } from '@/sim/person/heading';
import { bodyOf, standing } from '@/sim/settlement/build';
import { applyChange } from '@/sim/settlement/change';
import { makersFor } from '@/sim/settlement/makers';
import { placePose } from '@/sim/settlement/plan';
import { readPower, type Town } from '@/sim/settlement/state';
import type { Settlements } from '@/universe/settlements';
import { copyStored } from '@/universe/stored';
import { WantedOut } from '../../../server/shard/out/documents';
import type { ShardSession } from '../../../server/shard/out/out';
import { islandAt, loadLibrary, setup, TICK0, type Setup } from '../../unit/sim-island/helpers';
import { lander, LAT, LON, siteOn, type Site } from '../../unit/sim-island/town';
import { moduleOfClass } from '../../unit/settlement/kit';
import { come, type Hands, Line, personOf, somebody } from './harness/onFoot';
import { makeShardRig, type ShardRig } from './harness/shard';
import { type Bot, library, profileOf, World } from './harness/world';

const TOWN = 'first-light';
const MOON = 'moon';
const PILOT = 'ann';
const HAB = 'module-hab';
const ORIGIN = { lat: LAT * DEG, lon: LON * DEG, heading: 0 };
/** The floor of a module over its origin, and its origin over the ground, m. */
const FLOOR = -1.05;
const HIGH = 2.4;

let s: Setup;
let site: Site;
/** Half the width and half the length of a module, m. */
let half: { x: number; y: number };

beforeAll(async () => {
  s = setup(await loadLibrary());
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(s.defs) } };
  site = siteOn(s, MOON);
  const { box } = standing(moduleOfClass(HAB, 'x', 'x'), makersFor(s.defs));
  half = { x: box[3]!, y: box[4]! };
});

function moduleAt(craft: string, east: number, north: number, kind = HAB): SettlementModule {
  const { p, q } = placePose(ORIGIN, { at: [east, north], headingDeg: 0 }, site.radius, site.radius + HIGH);
  return { ...moduleOfClass(kind, craft, PILOT), p: v3.toTuple(p), q: quat.toTuple(q) };
}
const townOf = (modules: SettlementModule[]): SettlementDoc => ({ format: 1, id: TOWN, name: 'First Light', body: MOON, revision: 1, plan: null, site: { id: null, ...ORIGIN }, owner: PILOT, access: modules[0]!.access, modules, links: [], claims: [] });
/** Side by side and end to end about a point, `gap` between them. */
const block = (x0: number, y0: number, across: number, along: number, gap: number): SettlementModule[] =>
  Array.from({ length: across * along }, (_, k) => moduleAt(`m${k}`, x0 + (2 * half.x + gap) * ((k % across) - (across - 1) / 2), y0 + (2 * half.y + gap) * (Math.floor(k / across) - (along - 1) / 2)));

// ------------------------------------------------------------------------------------------------------- from a ship

/** What a page heard, by message. */
interface Heard {
  atMs: number;
  type: ServerMessage['type'];
  what: string;
  bytes: number;
}

class Visit {
  readonly heard: Heard[] = [];
  private constructor(readonly world: World<ShardRig>, readonly bot: Bot) {}

  static async at(x: number, y: number, height: number, v: Vec3, ...docs: SettlementDoc[]): Promise<Visit> {
    const defs = await library();
    const world = await World.on({ scenario: 'qa-powered-descent', defs, rules: { ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(defs) } }, makeShardRig);
    await world.server.start();
    const visit = new Visit(world, world.addBot(PILOT, profileOf('rtt150')));
    const line = visit.bot.line as unknown as { receive(m: ServerMessage): void };
    const receive = line.receive.bind(visit.bot.line);
    line.receive = (m) => {
      if (m.type === 'document') visit.heard.push({ atMs: world.scheduler.now(), type: m.type, what: `${m.kind}/${m.id}`, bytes: m.blob.bytes.length });
      receive(m);
    };
    for (const doc of docs) (visit.towns as unknown as { open(doc: SettlementDoc): void }).open(doc);
    await world.run(0.2);
    visit.put('lander', x, y, height, v);
    await world.seat(visit.bot, 'lander');
    return visit;
  }

  get towns(): Settlements {
    return (this.world.server.core as unknown as { towns: Settlements }).towns;
  }

  /** A lander over the site, now. */
  put(id: string, x: number, y: number, height: number, v: Vec3): void {
    const { host, u } = this.world.server;
    const vessel = lander(s, site, x, y, height, v, id);
    const tick = u.liveTick();
    const turn = quat.mul(host.frames.orientAt(MOON, tick / TICKS_PER_SECOND), quat.conj(s.system.orientation(MOON, utOfTick(TICK0))));
    vessel.r = quat.rotate(turn, vessel.r);
    vessel.v = quat.rotate(turn, vessel.v);
    vessel.q = quat.normalize(quat.mul(turn, vessel.q));
    for (const c of vessel.crafts) c.ownerId = PILOT;
    u.account(PILOT);
    host.enter(vessel, MOON, tick, u.live.id, { seated: true });
    host.settle();
  }

  change(change: Partial<SettlementChange>): void {
    const k = (this.towns as unknown as { all: Map<string, { doc: SettlementDoc }> }).all.get(TOWN)!;
    (this.towns as unknown as { commit(k: unknown, change: SettlementChange): void }).commit(k, { settlement: TOWN, revision: k.doc.revision + 1, ...change });
  }

  /** The share of what its lamps want that a module gets, as the server has it. */
  light(craft: string): number {
    const { all, townOf } = this.towns as unknown as { all: Map<string, { state: SettlementState }>; townOf(k: unknown): Town };
    const k = all.get(TOWN)!;
    const town = townOf.call(this.towns, k);
    return readPower(town, k.state, this.world.server.u.up).find((net) => net.zones.some((z) => town.rooms.zones[z]!.craft === craft))!.served.light;
  }

  /** What stands of towns: the world has things of its own standing about. */
  get standing(): readonly StandingSnapshot[] {
    return (this.bot.last?.standing ?? []).filter((x) => x.settlement !== null);
  }

  /** The pilot's ship on her page, east, north and up of the site. */
  get ship(): Vec3 {
    const { island } = this.bot.session.replica;
    const p = quat.rotateInv(s.system.orientation(MOON, utOfTick(island!.tick)), island!.stateOf('lander')!.r);
    return quat.rotateInv(site.q, v3.addScaled(p, site.up, -site.radius));
  }

  /** Where the page draws a thing, in the axes of the body. */
  placeOf(x: StandingSnapshot): Vec3 {
    const b = this.bot.last!.bodies.find((o) => o.id === x.body)!;
    return quat.rotateInv(b.qFixedToRoot, v3.sub(x.poseRoot.p, b.rRoot));
  }

  documents(from = 0): Heard[] {
    return this.heard.filter((h) => h.atMs >= from);
  }
}

const nothingWrong = ({ world, bot }: Visit): void => {
  world.finish();
  expect(bot.hashes.compared).toBeGreaterThan(100);
  expect(bot.hashes.first).toEqual([]);
  expect(bot.hashes.different).toBe(0);
  expect(Math.max(0, ...bot.session.correctionLog.map((c) => c.size))).toBeLessThan(0.05);
};

describe('a ship that comes to a town of ten modules', () => {
  it('is stopped by a wall and stands before it, on her page where the server has her', async () => {
    const wall = 14;
    const visit = await Visit.at(wall - half.x - 5.2 - 1.2, 0, 1.5, { x: 1, y: 0.1, z: 2 }, townOf(block(wall, 0, 1, 10, 0.05)));
    let farthest = -Infinity;
    visit.bot.onFrame = () => (farthest = Math.max(farthest, visit.ship.x));
    await visit.world.run(8);
    expect(visit.standing).toHaveLength(10);
    // (Her feet stand out 6.8 m round about, 4.8 + 0.4 along an axis.)
    expect(farthest).toBeLessThan(wall - half.x - 4);
    expect(farthest).toBeGreaterThan(wall - half.x - 7.5);
    nothingWrong(visit);
  }, 120_000);

  it('comes down on a roof and stands on it', async () => {
    const visit = await Visit.at(0, 0, 8, { x: 0, y: 0, z: 0 }, townOf(block(0, 0, 5, 2, 0.05)));
    const before = visit.ship.z;
    await visit.world.run(10);
    const stands = visit.ship.z;
    await visit.world.run(1);
    expect(before - stands).toBeGreaterThan(1);
    expect(before - stands).toBeLessThan(6);
    expect(Math.abs(visit.ship.z - stands)).toBeLessThan(0.02);
    nothingWrong(visit);
  }, 120_000);
});

describe('what a page has of a town', () => {
  it('is where it stands, and a door that somebody else opens is seen to open as the server has it', async () => {
    const visit = await Visit.at(25, 0, 1, v3.zero(), townOf(block(0, 0, 5, 2, 0.6)));
    await visit.world.run(2);
    const { doc } = visit.towns.now(TOWN)!;
    expect(visit.standing.map((x) => x.craft).sort()).toEqual(doc.modules.map((m) => m.craft).sort());
    for (const x of visit.standing) {
      expect(v3.dist(visit.placeOf(x), v3.fromTuple(doc.modules.find((m) => m.craft === x.craft)!.p)), x.craft).toBeLessThan(1e-4);
      expect(x).toMatchObject({ settlement: TOWN, vehicleId: HAB, owner: PILOT, channels: {} });
      expect(Math.abs(x.power! - visit.light(x.craft)), `the light of ${x.craft}`).toBeLessThan(0.02);
      expect(x.parts).toBe(visit.standing[0]!.parts);
    }

    const door = { craft: 'm3', part: 'a' };
    const leaf = (): Vec3 | null => {
      const x = visit.standing.find((o) => o.craft === door.craft)!;
      const part = x.parts.find((p) => p.instanceId === door.part)!;
      const { names } = part.channels!;
      return jointPose(s.defs.parts[part.def]!.form!, 'door', { names, values: Float64Array.from(x.channels[door.part] ?? part.channels!.values) }, { p: v3.zero(), q: quat.identity() }).p;
    };
    const shut = leaf()!;
    const others = visit.standing.filter((x) => x.craft !== door.craft).map((x) => x.channels);
    expect(visit.towns.order(TOWN, { op: 'drive', key: door, joint: 'door', to: 'open', by: 'ben' })).toMatchObject({ ok: true });
    const ways: number[] = [];
    visit.bot.onFrame = () => ways.push(v3.dist(leaf()!, shut));
    await visit.world.run(5);
    const [open] = ways.slice(-1);
    expect(open).toBeGreaterThan(0.5);
    // (It is seen on its way, and never goes back.)
    expect(new Set(ways.filter((w) => w > 0.01 && w < open! - 0.01)).size).toBeGreaterThan(10);
    expect(ways.every((w, i) => i === 0 || w >= ways[i - 1]! - 1e-9)).toBe(true);
    const there = visit.towns.frame({ kind: 'part', ...door, joint: 'door' })!;
    const rest = visit.towns.frame({ kind: 'part', ...door })!;
    expect(v3.dist(there.p, rest.p)).toBeCloseTo(v3.len(v3.add(shut, v3.scale(v3.normalize(v3.sub(leaf()!, shut)), open!))), 3);
    // Nothing else of the town is another thing for it.
    visit.standing.filter((x) => x.craft !== door.craft).forEach((x, i) => expect(x.channels).toBe(others[i]));
  }, 120_000);

  it('has people in it: who is in a room is seen standing on its floor once its door is open, and no more when it is shut', async () => {
    const visit = await Visit.at(25, 0, 1, v3.zero(), townOf(block(0, 0, 5, 2, 0.6)));
    await visit.world.run(2);
    const { host, u } = visit.world.server;
    const key = { craft: 'm3', part: 'hull' };
    const p = { x: 0, y: 0, z: FLOOR + 0.02 };
    const { values: _hands, ...who } = { ...somebody({ kind: 'part', ...key }, p, v3.unitZ()), id: 'bob', account: 'bob' };
    u.account('bob');
    u.persons.set('bob', { doc: { ...who, format: 1, name: 'Bob', look: {}, clockId: u.live.id, tick: u.liveTick(), upMs: u.up, home: null }, island: null, goneUpMs: null });
    const h = host.islandOfMember('lander')!;
    host.rouse(h);
    expect(h.island.applyInput({ kind: 'enter', person: encodePerson({ ...who, values: [] }), tick: h.island.tick, accountId: 'host', seq: 0 } as never)).toMatchObject({ accepted: true });
    const bob = (): PersonSnapshot | undefined => visit.bot.last!.people!.find((x) => x.id === 'bob');
    await visit.world.run(2);
    expect(bob()).toBeUndefined();
    const door = (to: 'open' | 'shut'): void => void expect(visit.towns.order(TOWN, { op: 'drive', key: { craft: 'm3', part: 'a' }, joint: 'door', to, by: 'ben' })).toMatchObject({ ok: true });
    door('open');
    await visit.world.run(5);
    expect(bob()).toMatchObject({ name: 'Bob', own: false, mode: 'stand', frame: { kind: 'part', ...key } });
    const room = visit.towns.frame({ kind: 'part', ...key })!;
    const body = visit.bot.last!.bodies.find((b) => b.id === MOON)!;
    const { p: at, q } = bob()!.poseRoot;
    expect(v3.dist(quat.rotateInv(body.qFixedToRoot, v3.sub(at, body.rRoot)), v3.add(room.p, quat.rotate(room.q, h.island.person('bob')!.person.p)))).toBeLessThan(1e-3);
    expect(v3.angle(quat.rotateInv(body.qFixedToRoot, quat.rotate(q, v3.unitZ())), quat.rotate(room.q, v3.unitZ())) / DEG).toBeLessThan(0.1);
    door('shut');
    await visit.world.run(5);
    expect(bob()).toBeUndefined();
  }, 120_000);

  it('grows by a module that is set down while the page looks on, and she stands against that as well', async () => {
    const visit = await Visit.at(25, 0, 1, v3.zero(), townOf(block(0, 0, 3, 3, 0.6)));
    await visit.world.run(2);
    const before = new Map(visit.standing.map((x) => [x.craft, x]));
    const from = visit.world.scheduler.now();
    visit.change({ add: [moduleAt('new', 0, 40)] });
    await visit.world.run(1);
    expect(visit.standing).toHaveLength(10);
    const added = visit.standing.find((x) => x.craft === 'new')!;
    expect(v3.dist(visit.placeOf(added), v3.fromTuple(moduleAt('new', 0, 40).p))).toBeLessThan(1e-4);
    // Nobody has to build again what was there.
    for (const x of visit.standing) if (x !== added) expect(x).toMatchObject({ revision: before.get(x.craft)!.revision });
    expect(visit.bot.session.replica.island!.fixtures[0]!.body!.modules.map((m) => m.craft)).toContain('new');
    expect(visit.documents(from).map((d) => d.what)).not.toContain(`settlement/${TOWN}`);
    visit.change({ remove: ['new'] });
    await visit.world.run(1);
    expect(visit.standing.some((x) => x.craft === 'new')).toBe(false);
    nothingWrong(visit);
  }, 120_000);

  it('of a hundred modules is told once, in less than 100 kB, and costs a picture less than two milliseconds', async () => {
    const kinds = [HAB, 'module-store', 'module-ops', 'module-commons', 'module-node'];
    const big = townOf(Array.from({ length: 100 }, (_, i) => moduleAt(`m${i}`, 14 * (i % 10), 14 * Math.floor(i / 10), kinds[i % 5])));
    const costOf = async (...docs: SettlementDoc[]): Promise<{ visit: Visit; ms: number }> => {
      const visit = await Visit.at(-20, 60, 1, v3.zero(), ...docs);
      await visit.world.run(6);
      visit.bot.cost = { advance: [], snapshot: [] };
      await visit.world.run(5);
      const mid = (of: number[]): number => of.sort((a, b) => a - b)[of.length >> 1]!;
      const { advance, snapshot } = visit.bot.cost;
      return { visit, ms: mid(advance.map((a, i) => a + snapshot[i]!)) };
    };
    const { ms: alone } = await costOf();
    const { visit, ms } = await costOf(big);
    expect(visit.standing).toHaveLength(100);
    const all = visit.documents();
    const sum = all.reduce((n, d) => n + d.bytes, 0);
    expect(sum).toBeLessThan(100_000);
    expect(ms - alone).toBeLessThan(2);
    expect(visit.documents(visit.world.scheduler.now() - 5000)).toEqual([]);
  }, 180_000);

  it.each([
    ['before they are back', 0],
    ['after they are back', 6],
  ])('is what the server has after it died and lost the last thing that was built, when somebody builds anew %s', async (_, later) => {
    const visit = await Visit.at(25, 0, 1, v3.zero(), townOf(block(0, 0, 5, 2, 0.6)));
    const { world, bot } = visit;
    await world.run(2);
    const kept = copyStored(world.server.store);
    visit.change({ add: [moduleAt('lost', 0, 40)] });
    await world.run(1);
    expect(visit.standing.map((x) => x.craft)).toContain('lost');
    world.server.store = kept;
    await world.server.restart(4);
    await world.run(later);
    visit.change({ add: [moduleAt('real', 0, 60)] });
    await world.run(8);
    const there = visit.towns.now(TOWN)!.doc.modules.map((m) => m.craft).sort();
    expect(there).toContain('real');
    expect(visit.standing.map((x) => x.craft).sort()).toEqual(there);
    // (And so are the walls.)
    expect(bot.session.replica.island!.fixtures[0]!.body!.modules.map((m) => m.craft).sort()).toEqual(there);
  }, 120_000);

  it('is never seen beyond the room it says it takes, whatever its joints do', async () => {
    const kinds = [HAB, 'module-store', 'module-ops', 'module-commons', 'module-node'];
    const visit = await Visit.at(-20, 0, 1, v3.zero(), townOf(kinds.map((kind, i) => moduleAt(kind, 14 * i, 0, kind))));
    await visit.world.run(2);
    const make = makersFor(s.defs);
    expect(visit.standing).toHaveLength(kinds.length);
    for (const x of visit.standing) {
      const own = standing(visit.towns.now(TOWN)!.doc.modules.find((m) => m.craft === x.craft)!, make);
      let farthest = 0;
      for (const { of, set, p, q } of own.sets) {
        const form = of.def.form;
        if (!form) continue;
        const ends = form.joints.map((j) => (j.curve ? [j.curve[0]![0], j.curve[j.curve.length - 1]![0]] : (j.range ?? [0, 0])) as [number, number]);
        for (let share = 0; share <= 1; share += 1 / 16) {
          const channels = { names: form.joints.map((j) => j.channel), values: Float64Array.from(ends, ([a, b]) => a + (b - a) * share) };
          for (const g of set.groups) {
            if (g.pieces.length === 0) continue;
            const at = g.joint === 0 ? { p: v3.zero(), q: quat.identity() } : jointPose(form, form.joints[g.joint - 1]!.id, channels, { p: v3.zero(), q: quat.identity() });
            const b = g.tree.bounds;
            for (let k = 0; k < 8; k++) {
              const corner = v3.add(at.p, quat.rotate(at.q, { x: b[k & 1 ? 3 : 0]!, y: b[k & 2 ? 4 : 1]!, z: b[k & 4 ? 5 : 2]! }));
              farthest = Math.max(farthest, v3.dist(v3.add(p, quat.rotate(q, corner)), own.sets[0]!.p));
            }
          }
        }
      }
      expect(x.radius, x.craft).toBeGreaterThan(farthest);
      expect(x.radius, x.craft).toBeLessThan(2 * farthest);
    }
  }, 120_000);

  it('is nothing far away from it, and nothing any more for whoever has gone', async () => {
    const visit = await Visit.at(25, 0, 1, v3.zero(), townOf(block(0, 0, 5, 2, 0.6)));
    await visit.world.run(2);
    const { session } = visit.bot;
    expect(session.documents.newest(TOWN)).not.toBeNull();
    visit.put('away', 60_000, 0, 1, v3.zero());
    await visit.world.seat(visit.bot, 'away');
    await visit.world.run(14);
    expect(visit.standing).toEqual([]);
    expect(session.documents.newest(TOWN)).toBeNull();
    expect(session.documents.state(TOWN)).toBeNull();
    const from = visit.world.scheduler.now();
    visit.change({ add: [moduleAt('new', 0, 40)] });
    visit.towns.order(TOWN, { op: 'drive', key: { craft: 'm3', part: 'a' }, joint: 'door', to: 'open', by: 'ben' });
    await visit.world.run(3);
    expect(visit.documents(from)).toEqual([]);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------- on foot

/** The page's side of a town: its documents, as the server's desk hands them, half a round trip late. */
async function onFoot(doc: SettlementDoc, at: Vec3): Promise<{ line: Line; build(module: SettlementModule): Promise<void>; feet(of: Person): Vec3; towards(me: Person, way: { x: number; y: number }, run?: boolean): Hands }> {
  const make = makersFor(s.defs);
  let now = doc;
  const past = new Map([[doc.revision, doc]]);
  const wanted = new WantedOut({ settlement: () => ({ revision: now.revision, text: JSON.stringify(now) }) });
  const session = {} as ShardSession;
  let line: Line | null = null;
  const documents = new Documents({
    makers: make, now: () => 0, arrived: () => undefined,
    want(docs) {
      wanted.want(session, docs);
      hear();
    },
  });
  const hear = (): void => {
    const out: ServerMessage[] = [];
    if (wanted.due(session, 0)) wanted.push(session, out);
    for (const m of out) if (m.type === 'document') documents.handlers.document!(m);
  };
  const towns = new Towns({ documents, makers: make, system: s.system, frames: new BodyFrames(s.system, s.deps.terrain), island: () => line?.replica.island ?? null, now: () => 0, up: () => 0, utOf: () => null });
  const deps = { ...s.deps, settlements: (id: string, revision: number) => (id === TOWN && past.has(revision) ? bodyOf(past.get(revision)!, make) : null) };
  const server = islandAt({ ...s, deps }, MOON);
  const host = (what: object): void => expect(server.applyInput({ tick: server.tick, accountId: 'host', seq: 0, ...what } as never)).toMatchObject({ accepted: true });
  host({ kind: 'fixture', id: TOWN, revision: doc.revision });
  server.add(lander(s, site, -40, 0, 0.05, v3.zero()));
  while (server.tick < TICK0 + 3 * TICKS_PER_SECOND || server.tick % 4 !== 0) server.step();
  come(server, { kind: 'body', body: MOON }, v3.addScaled(quat.rotate(site.q, at), site.up, site.radius), site.up);
  for (let i = 0; i < TICKS_PER_SECOND; i++) server.step();
  line = new Line(s, server, { seed: 5 }, 'lander', { ...s.deps, settlements: towns.body });
  const pictured = line.picture.bind(line);
  line.picture = () => {
    pictured();
    documents.ask();
  };
  // (The document is asked for with the first picture, and no step is taken before it is there.)
  line.picture();
  await documents.unpacked();
  /** Where the axes of a frame stand in those of the body. */
  const axesOf = (ref: FrameRef): { p: Vec3; q: Quat } => {
    if (ref.kind !== 'part') return { p: v3.zero(), q: quat.identity() };
    const m = now.modules.find((x) => x.craft === ref.craft)!;
    const part = standing(m, make).parts.find((x) => x.instanceId === ref.part)!;
    const q = quat.fromTuple(m.q);
    return { p: v3.add(v3.fromTuple(m.p), quat.rotate(q, part.pos)), q: quat.mul(q, part.rot) };
  };
  return {
    line,
    async build(module) {
      const change: SettlementChange = { settlement: TOWN, revision: now.revision + 1, add: [module] };
      now = applyChange(now, change);
      past.set(now.revision, now);
      wanted.changed(change);
      hear();
      await documents.unpacked();
      line!.host({ kind: 'fixture', id: TOWN, revision: now.revision });
    },
    /** East, north and up of the site. */
    feet({ frame, p }) {
      const axes = axesOf(frame);
      return quat.rotateInv(site.q, v3.addScaled(v3.add(axes.p, quat.rotate(axes.q, p)), site.up, -site.radius));
    },
    /** Hands that take somebody the way `way` (east, north). */
    towards(me, way, run = false) {
      const mine = quat.rotateInv(axesOf(me.frame).q, quat.rotate(site.q, { x: way.x, y: way.y, z: 0 }));
      const axes = uprightIn(me.frame, me.up);
      const sc = { s: 0, c: 1 };
      sinCos(me.base & 65535, sc);
      const [x, y] = [v3.dot(axes.right, mine), v3.dot(axes.ahead, mine)];
      return { run, moveX: x * sc.c - y * sc.s, moveY: x * sc.s + y * sc.c };
    },
  };
}

/** A doorway and the way out of it, east, north and up of the site. */
const doorOf = (doc: SettlementDoc, craft: string, port: string): { at: Vec3; out: Vec3 } => {
  const m = doc.modules.find((x) => x.craft === craft)!;
  const face = standing(m, makersFor(s.defs)).ports.find((f) => f.key.part === port)!;
  const q = quat.mul(quat.conj(site.q), quat.fromTuple(m.q));
  return { at: v3.add(quat.rotateInv(site.q, v3.addScaled(v3.fromTuple(m.p), site.up, -site.radius)), quat.rotate(q, face.at)), out: quat.rotate(q, face.out) };
};
const speed = (island: Island): number => v3.len(personOf(island).v);

describe('somebody on foot in a town', () => {
  it('walks among ten modules for a minute, into their walls and along them, and is where the server has them', async () => {
    const doc = townOf(block(0, 0, 5, 2, 2));
    const { line, feet, towards } = await onFoot(doc, { x: 0, y: 0, z: 0 });
    const dice = new Prng(4);
    let [until, angle, held] = [-Infinity, 0, 0];
    line.hands = (me, tick) => {
      const at = feet(me);
      if (tick >= until) {
        until = tick + 60 + Math.floor(dice.next() * 240);
        angle = Math.hypot(at.x, at.y) > 18 ? Math.atan2(-at.y, -at.x) : dice.next() * 2 * Math.PI;
      }
      return towards(me, { x: Math.cos(angle), y: Math.sin(angle) }, tick % 960 < 480);
    };
    line.run(60, () => {
      if (speed(line.server) < 0.3) held++;
    });
    // (They came up against walls, again and again.)
    expect(held).toBeGreaterThan(60);
    expect(line.settled.size).toBeGreaterThan(1500);
    expect(line.furthest()).toBeLessThan(0.02);
    expect(line.ring.stats.corrections).toBe(0);
  }, 120_000);

  it('is kept in by a door that is shut, and goes out by it when somebody else has opened it', async () => {
    const doc = townOf(block(0, 0, 5, 2, 2));
    const m = doc.modules[2]!;
    const { at, out } = doorOf(doc, m.craft, 'a');
    const inside = quat.rotateInv(site.q, v3.addScaled(v3.fromTuple(m.p), site.up, -site.radius));
    const { line, feet, towards } = await onFoot(doc, { ...inside, z: inside.z + FLOOR + 0.05 });
    const past = (island: Island): number => v3.dot(v3.sub(feet(personOf(island)), at), out);
    line.hands = (me) => towards(me, out);
    line.run(8);
    expect(past(line.server)).toBeLessThan(0);
    expect(past(line.replica.island!)).toBeLessThan(0);
    expect(feet(line.mine).z).toBeGreaterThan(1);
    line.host({ kind: 'fixtureState', id: TOWN, stateSeq: 1, patch: { drives: [{ key: { craft: m.craft, part: 'a' }, joint: 'door', from: 0, to: 0.62, rate: 0.6, at: { tick: line.server.tick } }] } });
    line.run(6);
    expect(past(line.server)).toBeGreaterThan(1);
    expect(past(line.replica.island!)).toBeGreaterThan(1);
    expect(line.furthest()).toBeLessThan(0.02);
  }, 120_000);

  it('walks into a module that was set down in their way a moment ago', async () => {
    const doc = townOf(block(0, 40, 5, 2, 2));
    const { line, build, feet, towards } = await onFoot(doc, { x: 0, y: 0, z: 0 });
    line.hands = (me) => towards(me, { x: 1, y: 0 });
    line.run(1);
    await build(moduleAt('new', 14, 0));
    line.run(12);
    for (const island of [line.server, line.replica.island!]) {
      expect(feet(personOf(island)).x).toBeGreaterThan(14 - half.x - 2);
      expect(feet(personOf(island)).x).toBeLessThan(14 - half.x);
    }
    expect(line.furthest()).toBeLessThan(0.02);
  }, 120_000);
});
