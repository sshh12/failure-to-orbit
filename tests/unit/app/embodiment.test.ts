/**
 * The controls follow the person: somebody at the keys of a page walks to a car, sits down at its wheel and gets up again, with
 * the product's server behind it. What they press goes to where they are, and to nothing they have left.
 */
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createEmbodiment, type Embodiment } from '@/app/embodiment';
import type { GameFrame, GameScene } from '@/app/gamePart';
import { createHandPlaces } from '@/app/handPlace';
import type { Controls } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { SimSnapshot } from '@/core/contracts/sim';
import { profileOf } from '@/core/defs/controls';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createInputSystem } from '@/input';
import { WorldRoster } from '@/sim/world/roster';
import { Feet, groundOf, themselves } from '../../net/client/harness/feet';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { type Bot, library, profileOf as lineOf, World } from '../../net/client/harness/world';
import { openPage, type HeadlessPage } from '../../support/headlessPage';
import type { HostImpl } from '@/universe/host';
import { walksIn } from '@/universe/host/inputs';
import { LEVEL, yard } from '../../universe/yard';
import { EGRET, meet, portState } from '../client/meetScene';

let fleet: DefLibrary;
let defs: DefLibrary;
beforeAll(async () => {
  fleet = await library();
  defs = yard(fleet);
});

/** The page of somebody in the shared universe: on the quay, a few steps from three cars in a row, or in the couch of their ship. */
class AtTheKeys {
  readonly page: HeadlessPage = openPage('');
  readonly notes: string[] = [];
  /** What the page said of the hands, newest last. */
  readonly sent: (Controls | null)[] = [];
  readonly person: Embodiment;
  /** Somebody takes them by the hand: the page hears nothing of it. */
  led = false;
  shown!: SimSnapshot;
  private frames = 0;
  private readonly input;

  constructor(
    readonly world: World<ShardRig>,
    readonly bot: Bot,
    { defs: known = defs, callsign = null, led = null }: { defs?: DefLibrary; callsign?: string | null; led?: PartKey | null } = {},
  ) {
    const { session } = bot;
    this.shown = bot.last!;
    const places = createHandPlaces(known);
    const canvas = this.page.canvas as unknown as HTMLCanvasElement;
    this.input = createInputSystem(canvas, { scheme: places.craft });
    const link = callsign === null ? null : new Proxy(session, { get: (at, name) => (name === 'identity' ? { callsign: () => callsign } : ((it: unknown) => (typeof it === 'function' ? it.bind(at) : it))(Reflect.get(at, name, at))) });
    const sim = new Proxy(session, {
      get: (at, name) => {
        if (name === 'active') return at;
        if (name === 'setHands') return (c: Controls | null) => (this.sent.push(c), at.setHands(c));
        const it = Reflect.get(at, name, at) as unknown;
        return typeof it === 'function' ? it.bind(at) : it;
      },
    });
    const scene = {
      deps: { canvas, defs: known, menu: undefined, settings: { view: 'chase', deterministic: false, paused: false } },
      input: this.input, places, link, sim, home: null, terrain: world.clientTerrain(), hud: null, goalDesk: led && { pilot: { engaged: false }, goals: { port: led }, hands: (c: unknown) => c }, picture: null, view: null, paused: false, deterministic: false, frames: 0,
      timings: { mark: () => undefined },
      notify: (m: string) => void this.notes.push(m),
      snapshot: () => this.shown,
    } as unknown as GameScene;
    const person = (this.person = createEmbodiment(scene));
    bot.onFrame = (s) => {
      this.shown = s;
      if (this.led) return;
      const now = (++this.frames * 1000) / 60;
      const seat = person.take(now);
      const f = { now, realDt: 1 / 60, displayMs: 1000 / 60, held: false, inMenu: false, input: this.input.sample(now / 1000, seat), flightMenuPressed: false, advancing: true, shown: s, menuCamera: null } as GameFrame;
      person.input(f);
      person.steer(f);
      person.view(f);
      person.frame(f);
    };
  }

  /** One key, as long as a tap takes. */
  async tap(code: string): Promise<void> {
    this.page.hold(code, true);
    await this.world.run(0.08);
    this.page.hold(code, false);
    await this.world.run(0.08);
  }

  /** Until they sit, or stand. */
  async until(mode: 'station' | 'stand'): Promise<void> {
    await this.world.run(6, () => themselves(this.shown).mode === mode && (this.shown.viewer!.station !== null) === (mode === 'station'));
    expect(themselves(this.shown).mode).toBe(mode);
  }

  /** To one of the cars, as far as its door. */
  async walkTo(car: number): Promise<void> {
    const roster = new WorldRoster(defs, { slot: () => null, ground: () => LEVEL, settlement: () => null });
    const [first, next, to] = [0, 1, car].map((i) => roster.homeInBody('cars', i, 0)!.p) as [Vec3, Vec3, Vec3];
    const side = v3.normalize(v3.cross(v3.normalize(first), v3.sub(next, first)));
    // (Nobody walks through a car: round them, on the side they are on.)
    const aside = v3.scale(side, 4 * Math.sign(v3.dot(side, v3.sub(groundOf(this.shown, themselves(this.shown)), first))));
    const way = [...(car === 0 ? [] : [first, to].map((p) => v3.add(p, aside))), to];
    const { session } = this.bot;
    const feet = new Feet(defs, session);
    this.led = true;
    // (How far somebody has turned is counted from where the hands that turn them began.)
    session.setHands(null);
    for (const p of way)
      await this.world.run(15, () => {
        const s = this.bot.last!;
        feet.towards(s, p);
        return v3.dist(p, groundOf(s, themselves(s))) < 2.6;
      });
    feet.go(0);
    await this.world.run(0.5);
    session.setHands(null);
    this.led = false;
    await this.world.run(0.5);
    expect(this.shown.viewer!.offers[0]).toMatchObject({ verb: 'sit', key: { craft: `cars#${car}` } });
  }

  /** What the server has of a control of the wheel of a car. */
  asked(car: string, channel: string): number {
    const { vessel } = this.world.server.host.islandOfMember(car)!.island.member(car)!;
    const station = vessel.parts.flatMap((p) => p.stations ?? []).find((s) => s.station === 'driver');
    // (Nobody has sat there yet: nothing is asked.)
    return station === undefined ? 0 : station.controls.values[profileOf(defs, 'road').channels.findIndex((c) => c.id === channel)]!;
  }
}

let open: AtTheKeys | null = null;
const others: Bot[] = [];
function close(): void {
  open?.person.stop?.();
  open?.bot.session.dispose();
  open?.page.close();
  open = null;
  for (const bot of others.splice(0)) bot.session.dispose();
}
afterEach(close);

async function come(): Promise<{ g: AtTheKeys; world: World<ShardRig> }> {
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [defs.sites['yard']!.bodyId]: LEVEL } }, makeShardRig);
  await world.server.start();
  const bot = world.addBot('ann', lineOf('rtt150'));
  await stand(world, bot);
  const g = (open = new AtTheKeys(world, bot));
  await world.run(0.5);
  return { g, world };
}

async function stand(world: World<ShardRig>, bot: Bot): Promise<void> {
  let there = false;
  void bot.session.universe.enter({ kind: 'place', place: 'quay' });
  void bot.session.ready.then(() => (there = true));
  await world.run(10, () => there);
  await world.run(1);
}

it('whoever walks up to a wheel with a key held does not drive off by it: the key counts when it is pressed anew', async () => {
  const { g, world } = await come();
  const from = groundOf(g.shown, themselves(g.shown));
  g.page.hold('KeyW', true);
  await world.run(0.6);
  expect(v3.dist(groundOf(g.shown, themselves(g.shown)), from)).toBeGreaterThan(0.5);
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  const car = g.shown.activeVesselId!;
  for (let t = 0; t < 2; t += 0.1) {
    await world.run(0.1);
    expect(g.asked(car, 'drive')).toBe(0);
  }
  g.page.hold('KeyW', false);
  await world.run(0.2);
  g.page.hold('KeyW', true);
  await world.run(1);
  expect(g.asked(car, 'drive')).toBe(127);
}, 120_000);

it('keys, views and words are those of where one is, and what was left hears nothing more', async () => {
  const { g, world } = await come();
  const { person } = g;
  const reads = (): unknown => [person.seat!.kind, person.seat!.place.scheme.id, person.seat!.place.scheme.strip[0], person.views.mode];
  expect(reads()).toEqual(['body', 'body', 'air', 'walk']);
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  const first = g.shown.activeVesselId!;
  await world.run(1);
  expect(reads()).toEqual(['station', 'road', 'roadSpeed', 'chase']);
  await g.tap('KeyV');
  await world.run(1);
  expect(person.views.mode).toBe('eyes');

  await g.tap('KeyF');
  await g.until('stand');
  await world.run(1);
  expect(reads()).toEqual(['body', 'body', 'air', 'walk']);
  g.page.hold('KeyS', true);
  await world.run(1);
  expect(g.asked(first, 'drive')).toBe(0);
  g.page.hold('KeyS', false);

  await g.walkTo(1);
  await g.tap('KeyF');
  await g.until('station');
  const second = g.shown.activeVesselId!;
  expect(second).not.toBe(first);
  await world.run(1);
  // (The view is the one they drove from before.)
  expect(reads()).toEqual(['station', 'road', 'roadSpeed', 'eyes']);
  g.page.hold('KeyW', true);
  await world.run(1);
  expect([g.asked(first, 'drive'), g.asked(second, 'drive')]).toEqual([0, 127]);
}, 180_000);

it('a seat the server does not give leaves one standing, with the reason and with legs that still walk', async () => {
  const { g, world } = await come();
  await g.walkTo(0);
  const seat = g.shown.viewer!.offers.find((o) => o.verb === 'sit')!;
  // Somebody else is quicker, by less than it takes to be told.
  const bob = world.addBot('bob', lineOf('rtt0'));
  await stand(world, bob);
  const stood = groundOf(g.shown, themselves(g.shown));
  const taken = { kind: 'station', craft: 'cars#0', station: seat.item! } as const;
  void bob.session.universe.enter(taken);
  await g.tap('KeyF');
  await world.run(2);
  expect(themselves(g.shown).mode).toBe('stand');
  expect(g.shown.viewer!.station).toBeNull();
  expect(v3.dist(groundOf(g.shown, themselves(g.shown)), stood)).toBeLessThan(0.05);
  expect(g.notes).toEqual(['Somebody sits there']);
  g.page.hold('KeyS', true);
  await world.run(1.5);
  expect(v3.dist(groundOf(g.shown, themselves(g.shown)), stood)).toBeGreaterThan(0.5);
  bob.session.dispose();
}, 120_000);

it('a press for the seat counts at whatever moment it comes, also of somebody who has just begun to walk', async () => {
  const { g, world } = await come();
  await g.walkTo(0);
  const { session } = g.bot;
  const sits = g.shown.viewer!.offers.find((o) => o.verb === 'sit')!;
  const press = (verb: string): void => void session.act('use', { kind: 'use', key: sits.key, verb, item: sits.item });
  const missed: string[] = [];
  for (let frame = 0; frame < 12 && missed.length === 0; frame++) {
    await world.run(1 + frame / 60);
    g.page.hold('KeyW', true);
    press('sit');
    await world.run(5, () => themselves(g.shown).mode === 'station');
    g.page.hold('KeyW', false);
    if (themselves(g.shown).mode !== 'station') missed.push(`${frame} frames on`);
    press('leave');
    await world.run(5, () => themselves(g.shown).mode === 'stand');
  }
  expect(missed).toEqual([]);
}, 180_000);

/** Where the server has Ann on the ground. */
const onServer = (world: World<ShardRig>): Vec3 => ({ ...walksIn(world.server.host as HostImpl, 'ann')!.island.person('ann')!.person.p });

it('whoever opens the map while they walk comes to a stop, and looks where they looked when it is shut', async () => {
  const { g, world } = await come();
  const at = (): Vec3 => groundOf(g.shown, themselves(g.shown));
  const heading = (): number => g.shown.viewer!.person!.heading;
  // (They have turned: what the hands have counted of it is not theirs to lose.)
  g.page.hold('ArrowRight', true);
  await world.run(0.7);
  g.page.hold('ArrowRight', false);
  await world.run(0.5);
  const looked = heading();
  g.page.hold('KeyW', true);
  await world.run(1);
  await g.tap('KeyM');
  await world.run(1);
  expect(g.person.views.mode).toBe('map');
  const stopped = at();
  const there = onServer(world);
  g.page.hold('KeyW', false);
  await world.run(3);
  expect(v3.dist(at(), stopped)).toBeLessThan(0.05);
  expect(v3.dist(onServer(world), there)).toBeLessThan(0.05);
  expect(heading()).toBeCloseTo(looked, 3);

  await g.tap('KeyM');
  await world.run(1.5);
  expect(g.person.views.mode).toBe('walk');
  expect(heading()).toBeCloseTo(looked, 3);
  g.page.hold('KeyW', true);
  await world.run(1);
  expect(v3.dist(at(), stopped)).toBeGreaterThan(0.5);
}, 120_000);

/** Ann in the couch of an Egret in orbit, whose cabin offers to let its air out; Bob's is so many metres ahead. */
async function inOrbit(gap: number, led = false): Promise<{ g: AtTheKeys; world: World<ShardRig>; port: string }> {
  const { world, ann, bob } = await meet(fleet, { ann: EGRET, bob: EGRET }, { gap, rules: fleet.rules!['default']! });
  others.push(bob.bot);
  const g = (open = new AtTheKeys(world, ann.bot, { defs: fleet, callsign: ann.bot.last!.vessels.find((v) => v.id === ann.vesselId)!.helm.callsign, led: led ? { craft: ann.craftId, part: EGRET.nose } : null }));
  await world.run(1);
  expect(g.shown.viewer!.offers[0]).toMatchObject({ label: 'Let the air out', hold: 1.5 });
  return { g, world, port: ann.port };
}

it('a tap of Use docks with the ship that is near, whatever the cabin offers', async () => {
  const { g, world, port } = await inOrbit(40);
  expect(g.person.docking.card).toMatchObject({ action: { label: 'Dock' } });
  expect(g.person.use!.line).toBeNull();
  await g.tap('KeyF');
  await world.run(2);
  expect(g.person.docking.card!.title).toMatch(/^Docking with /);
  expect(portState(g.shown, port)!.armed).toBe(true);
  await g.tap('KeyF');
  await world.run(2);
  expect(g.person.docking.card).toMatchObject({ action: { label: 'Dock' } });
  expect(portState(g.shown, port)!.armed).toBe(false);
}, 120_000);

it('a tap of Use opens the port that the guide asks for; with nothing else to do it is the cabin that is offered, and that must be held', async () => {
  const led = await inOrbit(1000, true);
  await led.g.tap('KeyF');
  await led.world.run(1);
  expect(portState(led.g.shown, led.port)!.armed).toBe(true);
  close();

  const { g, world, port } = await inOrbit(1000);
  expect(g.person.use).toMatchObject({ line: { text: 'Use Let the air out' }, hold: 1.5 });
  const sent = vi.spyOn(g.bot.session, 'act');
  await g.tap('KeyF');
  await world.run(2);
  expect(sent).not.toHaveBeenCalled();
  await world.run(3);
  g.page.hold('KeyF', true);
  await world.run(2);
  expect(sent.mock.calls.map(([action]) => action)).toEqual(['use']);
  expect(portState(g.shown, port)!.armed).toBe(false);
}, 180_000);

it('whoever walks up to a car, far from any ship of theirs, has it in the picture before they sit down and after', async () => {
  const { g, world } = await come();
  const cars = (): string[] => {
    const eye = g.shown.viewer!.eyeRoot.p;
    const standing = (g.shown.standing ?? []).filter((t) => v3.dist(t.poseRoot.p, eye) < 40).map((t) => t.craft);
    const used = g.shown.vessels.filter((v) => v3.dist(v.rRoot, eye) < 40).flatMap((v) => v.crafts.map((c) => c.id));
    return [...standing, ...used].sort();
  };
  const all = ['cars#0', 'cars#1', 'cars#2'];
  await g.walkTo(0);
  await world.run(2);
  expect(cars()).toEqual(all);
  await g.tap('KeyF');
  await g.until('station');
  expect(cars()).toEqual(all);
}, 120_000);
