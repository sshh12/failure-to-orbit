/**
 * Others on foot and in their seats, as a page shows them: over the product's shard and gateway and a line of 150 ms, on a ship that
 * rides the swell, at every rate of the clock; what is said of who is in a room that is shut; and who has a number after another had it.
 *
 *   NET=1 npx vitest run tests/net/client/people.test.ts
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameRef, Pose } from '@/core/contracts/frames';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { stepsOf as wire } from '@/core/controls/bind';
import { packControls } from '@/core/controls/pack';
import { personRulesOf } from '@/core/defs/controls';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { inForce, tickAt } from '@/client/link/clock';
import { ClientLink } from '@/client/link';
import { createNetStores, NetSession } from '@/client/net';
import { type Drawn, DrawnFrames, partFrame } from '@/client/net/frames';
import { Oneself } from '@/client/net/oneself';
import { DEG } from '@/core/math/scalar';
import type { PersonKeyMessage, ServerMessage } from '@/core/contracts/wire';
import { type ClientSession, createLoopbackPair, injectTransport, PERSON_MODES } from '@/net';
import { roundTripProfile } from '@/net/injector/model';
import { utOfTick } from '@/sim/clock';
import { applyPose, landedPose, statePose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, seededCraftIds } from '@/sim/vessel';
import { IslandStream } from '@/universe/messages';
import { hostRig, type HostRig } from '../../universe/hostRig';
import { controlProfiles } from '@/sim/control/stations';
import { frameIn, type Island, type IslandInput } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { goAfloat, HIPS, onFeet } from '@/sim/person/afloat';
import { encodePerson } from '@/sim/person/codec';
import { sameFrame } from '@/sim/person/frames';
import { facing, headingOf, uprightIn } from '@/sim/person/heading';
import { presenceAt } from '@/sim/person/presence';
import { sinCos } from '@/sim/person/turns';
import { clockState, reanchor } from '@/universe/clock';
import type { HostImpl } from '@/universe/host';
import { absorb } from '@/universe/host/absorb';
import { giveInput } from '@/universe/host/journal';
import { box, type BoxKind, DECK, DECK_TOP, yardSetup } from '../../unit/docking/stacks';
import type { Setup } from '../../unit/sim-island/helpers';
import { makeShardRig, type ShardRig } from './harness/shard';
import { Told } from './harness/told';
import { type Bot, library, profileOf, type ProfileName, World } from './harness/world';

/** The ground is everywhere this deep under the sea, m. */
const DEEP = 4000;
const DECK_FRAME: FrameRef = { kind: 'part', craft: 'hull', part: 'box' };

/** A ship of 100,000 t with a seat in her. */
function hull(defs: DefLibrary): BoxKind {
  const seat = Object.values(defs.parts).flatMap((p) => p.modules).find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  const buoyancy: NonNullable<BoxKind['buoyancy']> = [];
  for (let i = 0; i < 12; i++) for (const side of [-1, 1]) buoyancy.push({ pos: [12.5 * side, -137.5 + 25 * i, -2], radius: 12.47 });
  return { mass: 1e8, size: DECK, buoyancy, part: { modules: [seat] } };
}

interface Hands { moveX?: number; moveY?: number; turn?: number; run?: boolean }

/** Where somebody was at the end of each step, as the server had them. */
interface Way {
  presence: number;
  frame: FrameRef;
  p: Vec3;
}

/** A ship at sea on the product's server, people on her deck, and pages that look at them. */
class AtSea {
  readonly ways = new Map<string, Way[]>();
  private readonly hands = new Map<string, (me: Person) => Hands>();
  private seq = 0;

  private constructor(
    readonly world: World<ShardRig>,
    readonly defs: DefLibrary,
  ) {}

  static async begin(): Promise<AtSea> {
    const base = await library();
    const yard = yardSetup(base, { hull: hull(base), truck: { mass: 2e4, size: [6, 6, 1], feet: true } }).defs;
    const earth = yard.bodies['earth']!;
    const defs: DefLibrary = { ...yard, bodies: { ...yard.bodies, earth: { ...earth, ocean: { ...earth.ocean!, seaLevel: DEEP } } } };
    const world = await World.on({ scenario: 'qa-leo', rules: { ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(defs) }, defs }, makeShardRig);
    await world.server.start();
    const at = new AtSea(world, defs);
    at.put('hull', box({ defs, system: at.u.system } as Setup, 'earth', 'hull', 'hull', DEEP + 1));
    return at;
  }

  get u() {
    return this.world.server.u;
  }
  get host() {
    return this.world.server.host;
  }
  get island(): Island {
    return this.host.islandOfMember('hull')!.island;
  }

  put(id: string, vessel: ReturnType<typeof box>): void {
    const { u, host } = this;
    vessel.crafts.forEach((c) => {
      c.ownerId = 'helm';
      c.joinedTick = u.liveTick();
    });
    u.account('helm');
    host.enter(vessel, 'earth', u.liveTick(), u.live.id, { seated: id === 'hull' });
    host.settle();
  }

  /** Somebody at a place of the deck, x to the right and y ahead. */
  comes(name: string, x: number, y: number, more: Partial<Person> = {}): void {
    const { u } = this;
    u.account(name);
    const person: Person = {
      id: name, account: name, frame: DECK_FRAME, mode: 'stand', p: { x, y, z: DECK_TOP }, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
      timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
      body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
    };
    const { values: _hands, ...doc } = person;
    u.persons.set(name, { doc: { ...structuredClone(doc), format: 1, name: name.toUpperCase(), look: {}, clockId: u.live.id, tick: this.island.tick, upMs: u.up, home: null }, island: null, goneUpMs: null });
    this.give(name, { kind: 'enter', person: encodePerson(person) });
  }

  give(account: string, word: object): void {
    const host = this.host as unknown as HostImpl;
    const h = this.host.islandOfMember('hull')!;
    const r = giveInput(host, h, { ...word, tick: h.island.tick, accountId: account, seq: ++this.seq } as unknown as IslandInput);
    expect(r, JSON.stringify(word)).toMatchObject({ accepted: true });
    if (r.report) absorb(host, h, r.report);
  }

  /** Time goes by, and `flight` draws thirty times a second. */
  async draws(flight: NetSession, seconds: number): Promise<SimSnapshot[]> {
    const out: SimSnapshot[] = [];
    for (let i = 0; i < seconds * 30; i++) {
      await this.run(1 / 30);
      if (flight.hasIsland && !flight.replica.island) continue;
      await flight.terrainPending();
      await flight.documents.unpacked();
      flight.advance(1 / 30);
      out.push(flight.snapshot());
    }
    return out;
  }

  /** From here on their hands do what `how` says. */
  moves(name: string, how: (me: Person) => Hands): void {
    this.hands.set(name, how);
  }

  page(name: string, profile: ProfileName): Bot {
    return this.world.addBot(name, profileOf(profile, 3));
  }

  /** The link of a page that still shows its menu: it is on line, and the flight is put on it when the game is loaded. */
  menu(accountId: string): { link: ClientLink; flight(): NetSession } {
    const { world: w } = this;
    const link = new ClientLink({
      scheduler: w.scheduler,
      connect: () => {
        const [page, server] = createLoopbackPair(w.scheduler);
        w.server.accept(server);
        return injectTransport(page, profileOf('rtt150', 3), w.scheduler, [], {});
      },
      identity: { accountId, sign: () => new Uint8Array([1, 2, 3, 4]) },
      build: w.server.build, defsHash: w.server.defsHash, random: () => 0.5, stores: createNetStores(w.rules),
    });
    link.start();
    return { link, flight: () => new NetSession({ link, defs: w.defs, terrain: w.clientTerrain(), canonicalCut: w.server.cut }) };
  }

  person(name: string): Person {
    return this.island.person(name)!.person as Person;
  }

  /** Time goes by: thirty times a second everybody's hands are asked, and what the server made of them is written down. */
  async run(seconds: number, each?: () => void): Promise<void> {
    for (let i = 0; i < seconds * 30; i++) {
      for (const [name, how] of this.hands) this.steer(name, how(this.person(name)));
      await this.world.run(1 / 30);
      this.write();
      each?.();
    }
  }

  private readonly last = new Map<string, string>();
  private steer(name: string, h: Hands): void {
    const controls = this.held(h);
    if (this.last.get(name) === String(controls)) return;
    this.last.set(name, String(controls));
    const r = this.host.input(name, { kind: 'sample', vesselId: '', station: 0, controls }, this.island.tick);
    expect(r, name).toMatchObject({ acceptance: { accepted: true }, receipt: { accepted: true } });
  }

  /** What hands do, as it goes over the wire. */
  held(h: Hands): Uint8Array {
    const { def } = controlProfiles(this.defs).get('body')!;
    const values = def.channels.map((c) => {
      if (c.id === 'buttons') return h.run ? 2 : 0;
      const asked = (h as Record<string, number | undefined>)[c.id] ?? 0;
      return c.range === 'angle' ? asked : wire(c, asked);
    });
    const bytes = new Uint8Array(256);
    return bytes.slice(0, packControls(def, values, bytes));
  }

  /** The count of steps of the server now. */
  now(): number {
    const { clock } = this;
    return presenceAt(clock, tickAt(clock, this.u.up));
  }

  get clock() {
    const h = this.host.islandOfMember('hull')!;
    return clockState(this.u.clocks.get(h.clockId)!, String, () => false);
  }

  private write(): void {
    for (const { person } of this.island.persons) {
      const way = this.ways.get(person.account) ?? [];
      this.ways.set(person.account, way);
      for (const { tick, after } of (this.island as IslandImpl).walks.walk(person.account).steps) {
        const presence = presenceAt(this.clock, tick);
        if (presence > (way.at(-1)?.presence ?? -Infinity)) way.push({ presence, frame: after.frame, p: { ...after.p } });
      }
    }
  }
}

/** A place in the picture as somebody on the deck has it. */
function onDeck(s: SimSnapshot, at: Vec3): Vec3 {
  const v = s.vessels.find((x) => x.crafts.some((c) => c.id === 'hull'))!;
  const part = v.parts[0]!;
  return quat.rotateInv(part.localRot, v3.sub(quat.rotateInv(v.q, v3.sub(at, v.rRoot)), part.localPos));
}

/** How far a place is from the way somebody went between two counts, and whether they stood still all the while. */
function beside(way: readonly Way[], p: Vec3, from: number, to: number): { off: number; stood: boolean } {
  let off = Infinity;
  let stood = true;
  let i = way.findLastIndex((w) => w.presence <= from);
  for (i = Math.max(0, i); i < way.length && (i === 0 || way[i - 1]!.presence < to); i++) {
    const b = way[i]!;
    const a = way[Math.max(0, i - 1)]!;
    const d = v3.sub(b.p, a.p);
    const l = v3.lenSq(d);
    if (l > 0) stood = false;
    const u = l === 0 ? 0 : Math.max(0, Math.min(1, v3.dot(v3.sub(p, a.p), d) / l));
    off = Math.min(off, v3.dist(p, v3.addScaled(a.p, d, u)));
  }
  return { off, stood };
}

/** Somebody who strolls about the deck, stands about, looks round and runs now and then, and stays off its edge. */
function stroller(seed: number): (me: Person) => Hands {
  const dice = new Prng(seed);
  let left = 0;
  let [angle, turn, sway, stands, run] = [0, 0, 0, true, false];
  const sc = { s: 0, c: 1 };
  return (me) => {
    if (left-- <= 0) {
      left = 12 + Math.floor(dice.next() * 40);
      stands = !stands && dice.next() < 0.4;
      angle = Math.abs(me.p.x) > 11 || Math.abs(me.p.y) > 40 ? Math.atan2(-me.p.y, -me.p.x) : dice.next() * 2 * Math.PI;
      run = dice.next() < 0.3;
      sway = (dice.next() - 0.5) * 900;
    }
    if (stands) return { turn };
    turn = (turn + Math.round(sway) + 65536) % 65536;
    const axes = uprightIn(me.frame, me.up);
    const way = { x: Math.cos(angle), y: Math.sin(angle), z: 0 };
    const [x, y] = [v3.dot(axes.right, way), v3.dot(axes.ahead, way)];
    sinCos((me.base + turn) & 65535, sc);
    return { turn, run, moveX: x * sc.c - y * sc.s, moveY: x * sc.s + y * sc.c };
  };
}

const NAMES = ['ann', 'bob', 'cat', 'dan', 'eli', 'fay', 'gus', 'hal', 'ida', 'joy'];
const others = (s: SimSnapshot): readonly PersonSnapshot[] => (s.people ?? []).filter((p) => !p.own);

describe('people on a ship at sea, over 150 ms', () => {
  for (const profile of ['rtt150', 'rtt150-stalls'] as const) {
    it(`ten walk about her deck: each foot is where the server had it, to 5 mm (${profile})`, async () => {
      const at = await AtSea.begin();
      await at.world.run(20);
      const helm = at.page('helm', profile);
      await at.world.seat(helm, 'hull');
      NAMES.forEach((name, i) => {
        at.comes(name, (i % 5) * 4 - 8, Math.floor(i / 5) * 12 - 6);
        at.moves(name, stroller(i + 1));
      });
      await at.run(4);
      const off: number[] = [];
      const seen = new Map<string, Vec3>();
      let [slid, fewest, rolled] = [0, Infinity, 0];
      helm.onFrame = (s) => {
        const people = others(s);
        fewest = Math.min(fewest, people.length);
        const now = at.now();
        const v = s.vessels.find((x) => x.crafts.some((c) => c.id === 'hull'))!;
        rolled = Math.max(rolled, v3.len(v.w));
        for (const { id, poseRoot, frame } of people) {
          expect(frame).toEqual(DECK_FRAME);
          const p = onDeck(s, poseRoot.p);
          const { off: d, stood } = beside(at.ways.get(id)!, p, now - 24, now - 2);
          off.push(d);
          const was = seen.get(id);
          if (stood && was) slid = Math.max(slid, v3.dist(p, was));
          seen.set(id, p);
        }
      };
      await at.run(30);
      off.sort((a, b) => a - b);
      const share = (q: number): number => off[Math.floor(q * (off.length - 1))]!;
      const late = off.filter((d) => d > 0.005).length / off.length;
      console.log(`${profile}: ${off.length} pictures of ten people; off the way they went 50 % ${(share(0.5) * 1000).toFixed(2)} mm, 99 % ${(share(0.99) * 1000).toFixed(2)} mm, most ${(share(1) * 1000).toFixed(1)} mm; past 5 mm ${(late * 100).toFixed(3)} %; who stands moves ${(slid * 1000).toFixed(2)} mm; the ship turns at up to ${rolled.toExponential(1)} rad/s`);
      expect(fewest).toBe(10);
      expect(rolled).toBeGreaterThan(0);
      expect(late).toBeLessThan(profile === 'rtt150' ? 1e-9 : 0.01);
      expect(slid).toBeLessThan(0.001);
    }, 300_000);
  }

  it('who is on foot themselves: their hands reach the server for the tick they are stamped for, and once a second it says where it has them and what it has heard', async () => {
    const at = await AtSea.begin();
    await at.world.run(5);
    const ann = at.page('ann', 'rtt150');
    await at.world.run(3);
    at.comes('ann', 0, -20);
    at.comes('bob', 4, -20);
    // (She did not come in by the directory: she is put on the clock of the ship by hand.)
    at.u.pilots.get('ann')!.clockId = at.host.islandOfMember('hull')!.clockId;
    const words: PersonKeyMessage[] = [];
    const line = ann.line as unknown as { receive(m: ServerMessage): void; client: ClientSession };
    const receive = line.receive.bind(ann.line);
    line.receive = (m) => {
      if (m.type === 'personKey') words.push(m);
      receive(m);
    };
    await at.run(2);
    expect(words.at(-1)).toMatchObject({ heard: 0, person: { account: 'ann', mode: 'stand' } });
    expect([...ann.line.people.entries.values()].map((e) => e.name).sort()).toEqual(['ANN', 'BOB']);
    const stood = v3.clone(at.person('ann').p);
    const stamp = Math.floor(at.island.tick / 4) * 4 + 4;
    line.client.input(0, at.held({ moveY: 1 }), stamp);
    await at.run(3);
    const seq = words.at(-1)!.heard;
    expect(seq).toBeGreaterThan(0);
    // She set off at the step after the stamp, though it came a tenth of a second late.
    const off = at.ways.get('ann')!.find((w) => v3.dist(w.p, stood) > 1e-3)!;
    expect(off.presence).toBe(presenceAt(at.clock, stamp + 4));
    expect(v3.dist(words.at(-1)!.person.p, stood)).toBeGreaterThan(1.5);
  }, 120_000);

  it('a seat taken from the menu while the game still loads: the ship is never drawn without who was about all the while, on foot or in a seat, and nor in the next flight', async () => {
    const at = await AtSea.begin();
    await at.world.run(5);
    at.comes('ann', 0, -20);
    at.comes('bob', 4, -20);
    at.moves('bob', stroller(2));
    const { link, flight } = at.menu('helm');
    await at.run(2);
    let seated = false;
    void link.universe.attach('hull').then((r) => (seated = r.ok));
    await at.run(4);
    expect(seated).toBe(true);
    for (let i = 0; i < 2; i++) {
      const page = flight();
      const withShip = (await at.draws(page, 2)).filter((s) => s.vessels.length > 0);
      expect(withShip.length).toBeGreaterThan(30);
      for (const s of withShip) expect((s.people ?? []).map((p) => [p.name, p.own, p.mode]).sort()).toEqual([['ANN', false, 'stand'], ['BOB', false, 'stand'], ['HELM', true, 'station']]);
      page.dispose();
    }
  }, 120_000);

  it('whoever has left costs the server nothing: what befalls those they saw is kept for nobody', async () => {
    const at = await AtSea.begin();
    await at.world.run(5);
    at.comes('ann', 0, -20);
    const helm = at.page('helm', 'rtt150');
    await at.world.seat(helm, 'hull');
    await at.run(2);
    expect(others(helm.last!).map((p) => p.name)).toEqual(['ANN']);
    helm.line.leave();
    await at.world.run(1);
    at.give('ann', { kind: 'person', account: 'ann', op: { op: 'frame', frame: DECK_FRAME, p: { x: 1, y: -20, z: DECK_TOP }, v: v3.zero() } });
    expect(at.world.server.feed.peopleWait('helm')).toBe(false);
  }, 60_000);

  it('a line that breaks and is back: everybody is there once in every picture, and is somebody, before, meanwhile and after', async () => {
    const at = await AtSea.begin();
    await at.world.run(5);
    const helm = at.page('helm', 'rtt150');
    await at.world.seat(helm, 'hull');
    NAMES.forEach((name, i) => {
      at.comes(name, (i % 5) * 4 - 8, Math.floor(i / 5) * 12 - 6);
      at.moves(name, stroller(i + 1));
    });
    await at.run(3);
    const seen: string[][] = [];
    helm.onFrame = (s) => seen.push(others(s).map((p) => p.id).sort());
    await at.run(1);
    helm.socket.disconnect();
    await at.run(8);
    expect(helm.session.stores.link.get().state).toBe('online');
    expect(new Set(seen.map(String))).toEqual(new Set([String(NAMES)]));
    const now = at.now();
    for (const { id, poseRoot } of others(helm.last!)) expect(beside(at.ways.get(id)!, onDeck(helm.last!, poseRoot.p), now - 24, now).off, id).toBeLessThan(0.005);
  }, 300_000);
});

// ------------------------------------------------------------------------------------------------ on the ground, at any rate

const LANDER = 'heavy-lander';
const CABIN: FrameRef = { kind: 'part', craft: 'lander', part: 'sc-frame' };
const [LAT, LON] = [0.2, 0.4];

/** A lander on the ground and people about it, on a host whose clock may be told any rate, and a page for each who looks. */
class Yard {
  readonly ways = new Map<string, Way[]>();
  readonly stream: IslandStream;
  readonly pages: Page[] = [];
  private readonly hands = new Map<string, (me: Person) => Hands>();
  private seq = 0;

  private constructor(readonly h: HostRig) {
    this.stream = new IslandStream(h.host, { told: () => undefined });
  }

  /** `orbit`: she coasts about the body instead of standing on it. */
  static async begin({ orbit = false } = {}): Promise<Yard> {
    const defs = await library();
    const h = await hostRig({ ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(defs) }, { shared: true });
    h.u.account('eve');
    const vessel = assembleVessel(h.defs, LANDER, { stagesAlreadyFired: h.defs.vehicles[LANDER]!.stages.length, craft: { craftId: 'lander', joinedTick: 0, ids: seededCraftIds() } });
    for (const c of vessel.crafts) c.ownerId = 'eve';
    computeMassProps(vessel);
    const { mu, radius } = h.system.body(h.moon);
    const r = radius + 1e5;
    applyPose(vessel, orbit ? statePose({ kind: 'state', bodyId: h.moon, r: [r, 0, 0], v: [0, Math.sqrt(mu / r), 0], attitude: 'prograde' }) : landedPose(h.system, h.moon, LAT, LON, vessel, utOfTick(h.u.liveTick()), 0, 0.02));
    h.host.enter(vessel, h.moon, h.u.liveTick());
    h.seat('eve', 'lander');
    await h.fly(3);
    return new Yard(h);
  }

  get hosted() {
    return this.h.host.islandOfMember('lander')!;
  }
  get island(): Island {
    return this.hosted.island;
  }
  get clock() {
    return this.h.u.clocks.get(this.hosted.clockId)!;
  }

  /** An island in which nobody moves stands behind its clock: it is brought there. */
  wake(): void {
    this.h.host.rouse(this.hosted);
  }

  /** So many metres east and north of the lander, in the axes of the ground. */
  ground(east: number, north: number): Vec3 {
    const v = this.island.member('lander')!.vessel;
    const at = quat.rotateInv(this.h.system.orientation(this.h.moon, utOfTick(this.island.tick)), v.r);
    const up = v3.normalize(at);
    const e = v3.normalize(v3.cross(v3.unitZ(), up));
    return v3.scale(v3.normalize(v3.addScaled(v3.addScaled(at, e, east), v3.cross(up, e), north)), this.h.system.body(this.h.moon).radius + 0.02);
  }

  comes(name: string, frame: FrameRef, p: Vec3, up: Vec3, as: Partial<Person> = {}): void {
    const { u } = this.h;
    u.connect(name, name.toUpperCase());
    const { clock } = this;
    u.pilots.get(name)!.clockId = clock.id;
    const person: Person = {
      id: name, account: name, frame, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
      timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null,
      body: { suit: null, helmet: true, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...as,
    };
    const { values: _hands, ...doc } = person;
    u.persons.set(name, { doc: { ...structuredClone(doc), format: 1, name: name.toUpperCase(), look: {}, clockId: clock.id, tick: this.island.tick, upMs: u.up, home: null }, island: null, goneUpMs: null });
    this.give(name, { kind: 'enter', person: encodePerson(person) });
  }

  give(account: string, word: object): void {
    const host = this.h.host as unknown as HostImpl;
    const h = this.hosted;
    this.wake();
    const r = giveInput(host, h, { ...word, tick: h.island.tick, accountId: account, seq: ++this.seq } as unknown as IslandInput);
    expect(r, JSON.stringify(word)).toMatchObject({ accepted: true });
    if (r.report) absorb(host, h, r.report);
  }

  moves(name: string, how: (me: Person) => Hands): void {
    this.hands.set(name, how);
  }

  /** The time of the ship and everybody at her runs so fast from here on. */
  rate(rate: number): void {
    const { u } = this.h;
    reanchor(this.clock, u.up, Math.ceil(this.island.tick / (4 * rate)) * 4 * rate, rate, null, null);
    this.give('eve', { kind: 'rate', rate });
  }

  /** `foresees`: the page has the island as well, and with it the body of whoever looks. */
  look(name: string, foresees = false): Page {
    const page = new Page(this, name, asItIs(this), foresees);
    this.pages.push(page);
    return page;
  }

  /** `byHand`: the island is brought to its clock here, and not by a host that would put a ship on rails at such a rate. */
  async run(seconds: number, { byHand = false, each }: { byHand?: boolean; each?: () => void } = {}): Promise<void> {
    const { h } = this;
    for (let i = 0; i < seconds * 60; i++) {
      h.time.advance(i % 3 === 2 ? 16 : 17);
      if (i % 2 === 0) {
        for (const [name, how] of this.hands) {
          const { def, number } = controlProfiles(h.defs).get('body')!;
          const asked = how(this.island.person(name)!.person as Person) as Record<string, number | undefined>;
          this.give(name, { kind: 'controls', station: 0, controls: { profile: number, values: def.channels.map((c) => (c.id === 'buttons' ? 0 : c.range === 'angle' ? (asked[c.id] ?? 0) : wire(c, asked[c.id] ?? 0))) } });
        }
        const due = tickAt(clockState(this.clock, String, () => false), h.time.upMs());
        const goal = Math.floor(due / (4 * this.clock.rate)) * 4 * this.clock.rate;
        if (byHand) while (this.island.tick < goal) if (this.island.mustIntegrate()) this.island.step(); else this.island.advanceTo(goal);
        else await h.host.runAwaited({ upMs: h.time.upMs() });
        this.write();
        for (const p of this.pages) p.told();
      }
      for (const p of this.pages) p.picture();
      each?.();
    }
  }

  private write(): void {
    for (const { person } of this.island.persons) {
      const way = this.ways.get(person.account) ?? [];
      this.ways.set(person.account, way);
      for (const { tick, after } of (this.island as IslandImpl).walks.walk(person.account).steps) {
        const presence = presenceAt(this.clock, tick);
        if (presence > (way.at(-1)?.presence ?? -Infinity)) way.push({ presence, frame: after.frame, p: { ...after.p } });
      }
    }
  }
}

/** What a page has the server's people in: the parts of ships where they are drawn, and those ships in the picture. */
interface Drawing {
  /** The tick of the picture. */
  tick(): number;
  part(ref: Extract<FrameRef, { kind: 'part' }>): Drawn | null;
  vessels(): object[];
}

/** The lander as she stands on the server. */
const asItIs = (yard: Yard): Drawing => ({
  tick: () => yard.island.tick,
  part(ref) {
    const { vessel } = yard.island.member('lander')!;
    const state = partFrame(vessel, ref, { p: vessel.r, q: vessel.q, v: vessel.v, w: vessel.w }, yard.island.tick);
    return state && { bodyId: yard.h.moon, state };
  },
  vessels() {
    const { vessel: v } = yard.island.member('lander')!;
    const parts = v.parts.map((p) => ({ craftId: v.crafts[p.craft]!.craftId, instanceId: p.instanceId, def: p.def.id, localPos: p.pos, localRot: p.rot }));
    return [{ id: v.id, crafts: v.crafts.map((c) => ({ id: c.craftId })), parts, rRoot: v3.clone(v.r), q: { ...v.q }, properAccel: v3.clone(v.properAccel), translationMode: 'landed', bodyId: yard.h.moon }];
  },
});

/** A page of somebody in the yard: what the server says of the people about, 75 ms later, and the picture made of it. */
class Page {
  readonly places: DrawnFrames;
  private readonly page: Told;
  private readonly oneself: Oneself | null;
  shown: readonly PersonSnapshot[] = [];
  private beat = 0;
  /** The picture they were last put into. */
  last!: SimSnapshot;

  constructor(
    private readonly yard: Yard,
    readonly name: string,
    private readonly drawing = asItIs(yard),
    foresees = false,
  ) {
    const { h } = yard;
    this.places = new DrawnFrames(h.host.frames, [(ref) => drawing.part(ref)]);
    const clock = () => inForce(clockState(yard.clock, String, () => false), h.time.upMs());
    this.page = new Told({
      accountId: name, places: this.places, form: (id) => h.defs.parts[id]?.form ?? null, rules: () => h.u.rules.person, clock, now: () => h.time.upMs(), gravity: (id, r) => h.system.body(id).mu / (r * r),
    }, roundTripProfile(150).down, 5);
    this.oneself = foresees
      ? new Oneself({
          accountId: name, defs: h.defs, frames: h.host.frames, homes: { near: () => [], at: () => null, built: () => null }, town: () => null, rules: () => h.u.rules.person, island: () => yard.island,
          aside: () => null, before: () => null, entry: () => null, callsignOf: () => null,
        })
      : null;
  }

  get bytes(): number {
    return this.page.bytes;
  }

  say(messages: readonly ServerMessage[]): void {
    this.page.say(messages);
  }

  told(): void {
    const now = this.yard.h.time.upMs();
    const t = this.yard.stream.people(this.name, { modes: PERSON_MODES, pass: now, heard: 0, actsOnly: this.beat++ % 2 === 1 });
    this.say([t.persons, t.frames, ...t.ops, t.people, t.key].filter((m) => m !== null));
  }

  picture(): void {
    this.page.hear();
    this.places.tick = this.drawing.tick();
    this.last = this.snapshot();
    this.shown = this.page.seen.snapshot(this.last, this.oneself?.body(this.last, 0) ?? null);
  }

  /** The body and the ships in axes that do not turn. */
  private snapshot(): SimSnapshot {
    const { h } = this.yard;
    return { bodies: [{ id: h.moon, rRoot: v3.zero(), qFixedToRoot: h.system.orientation(h.moon, utOfTick(this.places.tick)) }], vessels: this.drawing.vessels() } as unknown as SimSnapshot;
  }

  of(id: string): PersonSnapshot | undefined {
    return this.shown.find((p) => p.id === id);
  }

  /** Where they are seen, in the axes of the ground. */
  onGround(id: string): Vec3 {
    const { h } = this.yard;
    return quat.rotateInv(h.system.orientation(h.moon, utOfTick(this.places.tick)), this.of(id)!.poseRoot.p);
  }
}

describe('people about a lander on the ground', () => {
  for (const rate of [1, 1000]) {
    it(`two walk about and see each other where they are, at ${rate}x`, async () => {
      const yard = await Yard.begin();
      for (const [name, east] of [['ann', -15], ['bob', -21]] as const) {
        const p = yard.ground(east, 0);
        yard.comes(name, { kind: 'body', body: yard.h.moon }, p, v3.normalize(p));
      }
      if (rate !== 1) yard.rate(rate);
      const [ann, bob] = [yard.look('ann'), yard.look('bob')];
      const from = yard.island.tick;
      await yard.run(1, { byHand: rate !== 1 });
      let t = 0;
      yard.moves('ann', () => ({ moveY: 1, turn: Math.floor(t * 9000) & 65535 }));
      yard.moves('bob', () => ({ moveY: t % 3 < 2 ? 1 : 0, turn: (65535 - Math.floor(t * 7000)) & 65535 }));
      const last = new Map<string, Vec3>();
      const way = new Map<string, number>();
      let [worst, fastest, looked] = [0, 0, 0];
      await yard.run(12, {
        byHand: rate !== 1,
        each: () => {
          t += 1 / 60;
          const now = presenceAt(yard.clock, tickAt(clockState(yard.clock, String, () => false), yard.h.time.upMs()));
          for (const [page, id] of [[ann, 'bob'], [bob, 'ann']] as const) {
            const p = page.onGround(id);
            worst = Math.max(worst, beside(yard.ways.get(id)!, p, now - 24, now - 2).off);
            const was = last.get(id);
            if (was) {
              fastest = Math.max(fastest, v3.dist(p, was) * 60);
              way.set(id, (way.get(id) ?? 0) + v3.dist(p, was));
            }
            last.set(id, p);
            looked++;
          }
        },
      });
      console.log(`${rate}x: ${yard.island.tick - from} ticks went by; ${looked} pictures, at most ${(worst * 1000).toFixed(2)} mm off the way they went; they went ${[...way].map(([id, m]) => `${id} ${m.toFixed(1)} m`).join(', ')} at up to ${fastest.toFixed(2)} m/s in the picture; ${(ann.bytes / 13).toFixed(0)} bytes a second to one of them`);
      expect(yard.island.tick - from).toBeGreaterThan(12 * 120 * rate * 0.99);
      expect(worst).toBeLessThan(0.005);
      for (const m of way.values()) expect(m).toBeGreaterThan(8);
      // (Nobody walks a thousand times as fast.)
      expect(fastest).toBeLessThan(4);
      expect(ann.of('bob')).toMatchObject({ name: 'BOB', own: false, helmet: true, frame: { kind: 'body', body: yard.h.moon } });
    }, 120_000);
  }

  it('whoever is in a cabin with its door shut is seen by those aboard and by nobody outside, until it opens', async () => {
    const yard = await Yard.begin();
    const p = yard.ground(-15, 0);
    yard.comes('ann', { kind: 'body', body: yard.h.moon }, p, v3.normalize(p));
    yard.comes('cat', CABIN, { x: 0, y: 6.06, z: 1.6 }, v3.unitY());
    yard.comes('dan', CABIN, { x: 0.5, y: 6.06, z: 1.6 }, v3.unitY());
    const [outside, aboard] = [yard.look('ann'), yard.look('dan')];
    await yard.run(2);
    expect(outside.shown.map((x) => x.id)).toEqual(['ann']);
    // (Eve sits at the wheel.)
    const everybody = ['ann', 'cat', 'dan', 'eve'];
    expect(aboard.shown.map((x) => x.id).sort()).toEqual(everybody);
    expect(aboard.of('eve')).toMatchObject({ mode: 'station', station: { key: { craft: 'lander', part: 'sc-frame' }, station: 'pilot' } });
    const door = (to: number): void => yard.give('eve', { kind: 'joint', key: { craft: 'lander', part: 'sc-frame' }, joint: 'door', to });
    door(90);
    await yard.run(4);
    expect(outside.shown.map((x) => x.id).sort()).toEqual(everybody);
    door(0);
    await yard.run(4);
    expect(outside.shown.map((x) => x.id)).toEqual(['ann']);
    expect(aboard.shown).toHaveLength(4);
  }, 60_000);

  it('whoever coasts in orbit sees everybody aboard all the while, also when nobody in the ship moves', async () => {
    const yard = await Yard.begin({ orbit: true });
    yard.comes('cat', CABIN, { x: 0, y: 6.06, z: 1.6 }, v3.unitY());
    const eve = yard.look('eve');
    await yard.run(1);
    let behind = 0;
    await yard.run(15, {
      each: () => {
        behind = Math.max(behind, yard.h.u.tickOf(yard.clock) - yard.island.tick);
        expect(eve.shown.map((x) => x.id).sort()).toEqual(['cat', 'eve']);
      },
    });
    // (The server has nothing to step meanwhile, and she goes at 1.6 km/s.)
    expect(behind).toBeGreaterThan(120);
  }, 60_000);

  it('whoever drifts up to a ship in orbit is seen turned as they are all the way, also where she is what they are beside from there on', async () => {
    const yard = await Yard.begin({ orbit: true });
    // (Somebody who moves aboard keeps her at the time of her clock.)
    yard.comes('cat', CABIN, { x: 0, y: 6.06, z: 1.6 }, v3.unitY());
    yard.wake();
    const { q: turn } = yard.island.member('lander')!.vessel;
    const ship = yard.island.stateOf('lander')!;
    const free: FrameRef = { kind: 'orbit', body: yard.h.moon };
    const loose = { frame: free, p: v3.zero(), base: 9000, seenTurn: 0, pitch: 0, q: null, up: v3.normalize(v3.new(0.3, 0.8, -0.5)), timers: {} } as unknown as Person;
    goAfloat(loose);
    const { q, up, base } = loose;
    const from = { p: quat.rotate(turn, v3.new(215, 6, 1.6)), v: quat.rotate(turn, v3.new(-3, 0.2, 0)) };
    yard.comes('gus', free, v3.add(ship.r, from.p), up, { mode: 'float', q, base, v: v3.add(ship.v, from.v) });
    const eve = yard.look('eve');
    await yard.run(1);
    const seen = (): Pose => {
      const ship = eve.last.vessels[0]!;
      const { p, q } = eve.of('gus')!.poseRoot;
      return { p: quat.rotateInv(ship.q, v3.sub(p, ship.rRoot)), q };
    };
    let was = seen();
    const frames = new Set<string>();
    let [turned, leapt] = [0, 0];
    await yard.run(15, {
      each: () => {
        const is = seen();
        turned = Math.max(turned, quat.angleBetween(is.q, was.q) / DEG);
        leapt = Math.max(leapt, v3.dist(is.p, was.p));
        was = is;
        frames.add(yard.island.person('gus')!.person.frame.kind);
      },
    });
    expect([...frames]).toEqual(['orbit', 'part']);
    const there = yard.island.person('gus')!.person as Person;
    const of = frameIn(yard.island, there.frame)!.r;
    const looks = quat.rotate(eve.of('gus')!.poseRoot.q, v3.unitX());
    expect(v3.angle(looks, quat.rotate(of, facing(there))) / DEG).toBeLessThan(0.5);
    expect(turned).toBeLessThan(0.5);
    // (They come at 3 m/s.)
    expect(leapt).toBeLessThan(0.1);
  }, 60_000);

  for (const foresees of [false, true]) {
    it(`whoever takes a seat goes the way into it and then sits there, for the others and on their own page, which ${foresees ? 'foresees them' : 'is only told of them'}`, async () => {
      const yard = await Yard.begin();
      yard.comes('cat', CABIN, { x: 0.6, y: 6.06, z: 1.6 }, v3.unitY());
      const [eve, cat] = [yard.look('eve'), yard.look('cat', foresees)];
      await yard.run(2);
      const key = { craft: 'lander', part: 'sc-frame' };
      yard.wake();
      yard.give('cat', { kind: 'person', account: 'cat', op: { op: 'station', key, item: 'mate', path: 'side', station: 2, from: Math.ceil(yard.island.tick / 4) * 4 + 240 } });
      const inShip = (page: Page): Vec3 => {
        const v = page.last.vessels[0]!;
        const part = v.parts.find((x) => x.instanceId === key.part)!;
        return quat.rotateInv(part.localRot, v3.sub(quat.rotateInv(v.q, v3.sub(page.of('cat')!.poseRoot.p, v.rRoot)), part.localPos));
      };
      const pages = [eve, cat].map((page) => ({ page, last: inShip(page), most: 0 }));
      await yard.run(5, {
        each: () => {
          for (const x of pages) {
            const p = inShip(x.page);
            x.most = Math.max(x.most, v3.dist(p, x.last));
            x.last = p;
          }
        },
      });
      const seat = v3.fromTuple(yard.h.defs.parts['straddle-lander']!.form!.stations.find((x) => x.id === 'mate')!.at);
      for (const { page, last, most } of pages) {
        expect(page.of('cat'), page.name).toMatchObject({ own: page === cat, mode: 'station', station: { key, station: 'mate' }, helmet: true });
        expect(v3.dist(last, seat), page.name).toBeLessThan(1e-3);
        // No leap on the way, which is 1.6 m long. (Whoever is only told of their own body hears of it once a second while it moves.)
        if (page === eve || foresees) expect(most, page.name).toBeLessThan(0.1);
      }
    }, 60_000);
  }

  // (A press is stamped as far ahead as the line of whoever presses is long, and by that their word and the step after it meet or do not.)
  for (const ahead of [0, 4, 8]) {
    it(`whoever takes the ladder from the ground, pressed ${ahead} ticks ahead, has hold of it all the way there for who is near and who is far`, async () => {
      const yard = await Yard.begin();
      const key = { craft: 'lander', part: 'sc-frame' }, ground: FrameRef = { kind: 'body', body: yard.h.moon };
      const ladder = yard.h.defs.parts['straddle-lander']!.form!.ladders[0]!;
      const [ship, moon] = [frameIn(yard.island, CABIN)!, frameIn(yard.island, ground)!];
      const before = v3.add(ship.o, quat.rotate(ship.r, v3.add(v3.fromTuple(ladder.foot!), v3.new(0.3, 0, 0.5))));
      const up = v3.normalize(quat.rotateInv(moon.r, v3.sub(before, moon.o)));
      yard.comes('cat', ground, v3.scale(up, yard.h.system.body(yard.h.moon).radius + 0.02), up);
      const off = yard.ground(-100, 0);
      yard.comes('dan', ground, off, v3.normalize(off));
      const pages = ['eve', 'dan'].map((name) => ({ page: yard.look(name), modes: new Set<string>(), last: null as Vec3 | null, most: 0 }));
      yard.moves('cat', () => ({}));
      await yard.run(2);
      const action = controlProfiles(yard.h.defs).get('body')!.def.actions.findIndex((x) => x.id === 'use');
      const press = { kind: 'act' as const, vesselId: '', station: 0, action, arg: { kind: 'use' as const, key, verb: 'climb' as const, item: ladder.id } };
      expect(yard.h.host.input('cat', press, yard.h.u.tickOf(yard.clock) + ahead)).toMatchObject({ acceptance: { accepted: true } });
      const each = (): void => {
        for (const x of pages) {
          const { mode, hold, poseRoot } = x.page.of('cat')!;
          x.modes.add(mode);
          if (mode !== 'stand') expect(hold?.item, x.page.name).toBe(ladder.id);
          const v = x.page.last.vessels[0]!, p = quat.rotateInv(v.q, v3.sub(poseRoot.p, v.rRoot));
          if (x.last !== null) x.most = Math.max(x.most, v3.dist(x.last, p));
          x.last = p;
        }
      };
      await yard.run(2, { each });
      yard.moves('cat', () => ({ moveY: 1 }));
      await yard.run(2, { each });
      for (const { page, modes, most } of pages) {
        expect(modes, page.name).toEqual(new Set(['stand', 'path', 'ladder']));
        expect(most, page.name).toBeLessThan(0.1);
      }
    }, 60_000);
  }
});

describe('from one thing onto another', () => {
  /** A ship that sails along a quay, and what the server says of whoever walks from one to the other. */
  async function quay() {
    const yard = await Yard.begin();
    const { h } = yard;
    const SPEED = 5;
    const start = yard.ground(-40, 0);
    const up = v3.normalize(start);
    const east = v3.normalize(v3.cross(v3.unitZ(), up));
    const north = v3.cross(up, east);
    const from = h.time.upMs();
    const seconds = (): number => (h.time.upMs() - from) / 1000;
    const pace = () => clockState(yard.clock, String, () => false);
    const tick = (): number => tickAt(pace(), h.time.upMs());
    const spin = h.host.frames.info(h.moon).spin;
    /** Her deck in the axes of the ground, x to the east and y up. */
    const turned = quat.fromBasis(east, up, v3.neg(north));
    const ship = () => {
      const at = h.host.frames.orientAt(h.moon, utOfTick(tick()));
      const r = quat.rotate(at, v3.addScaled(start, north, SPEED * seconds()));
      return { r, q: quat.mul(at, turned), v: v3.add(v3.cross(spin, r), quat.rotate(at, v3.scale(north, SPEED))) };
    };
    const page = new Page(yard, 'bob', {
      tick,
      part: ({ craft }) => {
        const { r, q, v } = ship();
        return craft === 'ship' ? { bodyId: h.moon, state: { o: r, r: q, v, w: quat.rotateInv(q, spin) } } : null;
      },
      vessels: () => {
        const { r, q } = ship();
        return [{ id: 'ship', crafts: [{ id: 'ship' }], parts: [{ craftId: 'ship', instanceId: 'deck', def: 'straddle-lander', localPos: v3.zero(), localRot: quat.identity() }], rRoot: r, q, properAccel: v3.zero(), translationMode: 'integrated', bodyId: h.moon }];
      },
    });
    const now = (): { tick: number; presence: number } => {
      const step = Math.floor(tick() / 4) * 4;
      return { tick: step, presence: presenceAt(pace(), step) };
    };
    return { yard, h, page, start, up, east, north, seconds, now, SPEED };
  }
  const DECK_OF: FrameRef = { kind: 'part', craft: 'ship', part: 'deck' };
  const ANN = { id: 'ann', account: 'ann', name: 'ANN', look: {}, suit: null };

  it('ann steps from a quay onto a ship that sails past, sits down in her and gets up: she is in every picture, and goes from place to place without a leap', async () => {
    const q = await quay();
    const { page, h } = q;
    const anchor = { x: Math.round(q.start.x), y: Math.round(q.start.y), z: Math.round(q.start.z) };
    // She walks to the east at 1.4 m/s; at 3 s she is over the side, where the deck is as high as the quay, and at 5 s at her seat.
    const walk = 1.4;
    const along = v3.addScaled(v3.scale(q.east, walk), q.north, q.SPEED);
    const onQuay = (t: number): Vec3 => v3.addScaled(v3.addScaled(q.start, q.north, 3 * q.SPEED), q.east, walk * (t - 3));
    const aboard = (t: number): Vec3 => ({ x: walk * (Math.min(t, 5) - 3), y: 0, z: 0 });
    let [step, said] = [0, 0];
    page.say([{ type: 'persons', entries: [{ slot: 5, ...ANN }] }, { type: 'frames', entries: [{ index: 1, ref: { kind: 'body', body: h.moon }, anchor }, { index: 2, ref: DECK_OF, anchor: null }] }]);
    let last: Vec3 | null = null;
    let [most, times] = [0, 0];
    await q.yard.run(9, {
      each: () => {
        const t = q.seconds();
        const { tick, presence } = q.now();
        const op = (body: PersonOp): void => page.say([{ type: 'personOp', tick, slot: 5, body }]);
        if (step === 0 && t >= 3) {
          step = 1;
          op({ op: 'frame', frame: DECK_OF, p: aboard(t), v: { x: walk, y: 0, z: 0 } });
        } else if (step === 1 && t >= 5) {
          step = 2;
          op({ op: 'station', key: { craft: 'ship', part: 'deck' }, item: 'pilot', path: '', station: 1, from: tick });
        } else if (step === 2 && t >= 7) {
          step = 3;
          op({ op: 'leave', frame: DECK_OF, p: aboard(t) });
        }
        if (++said % 3 === 0) {
          const s = { slot: 5, mode: PERSON_MODES.indexOf(step === 2 ? 'station' : 'stand'), flags: 0, heading: 0, pitch: 0, q: null };
          const p = step === 0 ? v3.sub(onQuay(t), anchor) : aboard(t);
          const v = step === 0 ? v3.scale(q.east, walk) : step === 1 ? { x: walk, y: 0, z: 0 } : null;
          page.say([{ type: 'people', tick, presence, samples: [step === 2 ? { ...s, frame: 2, p: null, v: null } : { ...s, frame: step === 0 ? 1 : 2, p, v }] }]);
        }
        page.picture();
        if (t < 0.5) return;
        expect(page.shown.map((x) => x.id), `at ${t.toFixed(2)} s`).toEqual(['ann']);
        const p = page.onGround('ann');
        if (last) most = Math.max(most, v3.dist(p, last));
        last = p;
        times++;
        if (t > 6 && t < 6.9) expect(page.of('ann')).toMatchObject({ mode: 'station', station: { key: { craft: 'ship', part: 'deck' }, station: 'pilot' } });
      },
    });
    console.log(`${times} pictures; she went at most ${(most * 100).toFixed(1)} cm from one to the next, of which the ship makes ${((v3.len(along) / 60) * 100).toFixed(1)}`);
    // (Drawn a quarter of a second in the past she would leap by more than a metre as the ship takes her; the seat is 6.7 m over the deck.)
    expect(most).toBeLessThan(0.4);
    expect(page.of('ann')).toMatchObject({ mode: 'stand', frame: DECK_OF, station: null });
  }, 60_000);

  it('whoever lets go of the floor when the weight goes, and stands on it again when it comes back, is where they were all the while', async () => {
    const q = await quay();
    const { page } = q;
    const ann = { frame: DECK_OF, mode: 'stand', p: v3.new(3, 0, 1), v: v3.zero(), base: 9000, seenTurn: 0, pitch: 0, q: null, up: v3.unitY(), timers: {} } as unknown as Person;
    const say = (): void => {
      const { tick, presence } = q.now();
      page.say([{ type: 'people', tick, presence, samples: [{ slot: 5, frame: 2, mode: PERSON_MODES.indexOf(ann.mode), flags: 0, p: v3.clone(ann.p), v: null, heading: ann.q ? 0 : headingOf(ann), pitch: 0, q: ann.q && { ...ann.q } }] }]);
    };
    const seen: { hips: Vec3; ahead: Vec3 }[] = [];
    const look = (): void => {
      page.picture();
      const x = page.of('ann');
      if (x === undefined) return;
      const ship = page.last.vessels[0]!;
      const { p, q: turn } = x.poseRoot;
      const hips = v3.addScaled(p, quat.rotate(turn, v3.unitZ()), x.q === null ? HIPS : 0);
      seen.push({ hips: quat.rotateInv(ship.q, v3.sub(hips, ship.rRoot)), ahead: quat.rotateInv(ship.q, quat.rotate(turn, v3.unitX())) });
    };
    page.say([{ type: 'frames', entries: [{ index: 2, ref: DECK_OF, anchor: null }] }, { type: 'persons', entries: [{ slot: 5, ...ANN }] }]);
    say();
    await q.yard.run(0.8, { each: look });
    goAfloat(ann);
    say();
    await q.yard.run(0.8, { each: look });
    expect(page.of('ann')).toMatchObject({ mode: 'float' });
    onFeet(ann);
    ann.mode = 'stand';
    say();
    await q.yard.run(0.8, { each: look });
    expect(page.of('ann')).toMatchObject({ mode: 'stand', q: null });
    expect(seen.length).toBeGreaterThan(100);
    for (const { hips, ahead } of seen) {
      expect(v3.dist(hips, seen[0]!.hips)).toBeLessThan(0.005);
      expect(v3.angle(ahead, seen[0]!.ahead) / DEG).toBeLessThan(0.5);
    }
  }, 60_000);

  it('a number that is somebody else\'s: whoever had it is gone, and the other is drawn where they are and not before that is known', async () => {
    const q = await quay();
    const { page } = q;
    const sample = (slot: number, x: number) => ({ slot, frame: 2, mode: 0, flags: 0, p: { x, y: 0, z: 0 }, v: null, heading: 0, pitch: 0, q: null });
    const say = (samples: ReturnType<typeof sample>[]): void => {
      const { tick, presence } = q.now();
      page.say([{ type: 'people', tick, presence, samples }]);
    };
    const wait = (seconds: number): Promise<void> => q.yard.run(seconds, { each: () => page.picture() });
    page.say([{ type: 'frames', entries: [{ index: 2, ref: DECK_OF, anchor: null }] }, { type: 'persons', entries: [{ slot: 5, ...ANN }] }]);
    say([sample(5, 1)]);
    await wait(0.5);
    expect(page.shown).toHaveLength(1);
    page.say([{ type: 'persons', entries: [{ slot: 5, id: 'cat', account: 'cat', name: 'CAT', look: {}, suit: null }] }]);
    await wait(0.5);
    expect(page.shown).toEqual([]);
    say([sample(5, 9)]);
    await wait(0.5);
    expect(page.shown.map((x) => x.name)).toEqual(['CAT']);
    const { vessels } = page.last;
    expect(v3.dist(vessels[0]!.rRoot, page.of('cat')!.poseRoot.p)).toBeCloseTo(9, 3);
    page.say([{ type: 'persons', entries: [{ slot: 5, id: '', account: '', name: '', look: {}, suit: null }] }]);
    await wait(0.5);
    expect(page.shown).toEqual([]);
  }, 60_000);
});
