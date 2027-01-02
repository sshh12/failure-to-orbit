/**
 * The controls follow the person: somebody at the keys of a page walks to a car, sits down at its wheel and gets up again, with
 * the product's server behind it. What they press goes to where they are, and to nothing they have left.
 */
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createEmbodiment, type Embodiment } from '@/app/embodiment';
import type { GameFrame, GameScene } from '@/app/gamePart';
import { createGoalDesk, type GoalDesk } from '@/app/goalDesk';
import { createHandPlaces } from '@/app/handPlace';
import { createThumbs, type Thumbs } from '@/app/thumbs';
import type { Aboard } from '@/app/universeLink';
import type { Controls } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { SimSnapshot } from '@/core/contracts/sim';
import { profileOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createInputSystem } from '@/input';
import { WATCH_RATES } from '@/client/net';
import { MapController } from '@/map';
import type { WatchedFrom } from '@/shell';
import type { DockingCardView } from '@/ui';
import { WorldRoster } from '@/sim/world/roster';
import { Feet, groundOf, themselves } from '../../net/client/harness/feet';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { type Bot, library, profileOf as lineOf, World } from '../../net/client/harness/world';
import { Thumbs as Fingers } from '../../support/headlessThumbs';
import { openPage, type HeadlessPage } from '../../support/headlessPage';
import type { HostImpl } from '@/universe/host';
import { walksIn } from '@/universe/host/inputs';
import { LEVEL, yard } from '../../universe/yard';
import { menuCamera } from '../camera/onlook';
import { EGRET, meet, portState, waits, type Friend } from '../client/meetScene';

let fleet: DefLibrary;
let defs: DefLibrary;
beforeAll(async () => {
  fleet = await library();
  defs = yard(fleet);
});

/** The page of somebody in the shared universe: on the quay, a few steps from three cars in a row, or in the couch of their ship. */
class AtTheKeys {
  readonly page: HeadlessPage = openPage('', { width: 852, height: 393 });
  readonly notes: string[] = [];
  /** What the page said of the hands, newest last. */
  readonly sent: (Controls | null)[] = [];
  readonly person: Embodiment;
  /** What is on the glass, of a page that is held in the hands, and the fingers on it. */
  readonly glass: Thumbs | null;
  readonly fingers = new Fingers(this.page, null as never);
  /** The docking card as they read it. */
  card: DockingCardView | null = null;
  /** What the page is told beside what the server says. */
  told: Partial<SimSnapshot['readouts']> = {};
  /** Somebody takes them by the hand: the page hears nothing of it. */
  led = false;
  /** Their goals, which the server keeps. */
  readonly goals: GoalDesk | null;
  shown!: SimSnapshot;
  private frames = 0;
  private readonly input;

  constructor(
    readonly world: World<ShardRig>,
    readonly bot: Bot,
    { defs: known = defs, callsign = null, led = null, byHand = false, goals = false, watches }: { defs?: DefLibrary; callsign?: string | null; led?: PartKey | null; byHand?: boolean; goals?: boolean; watches?: WatchedFrom } = {},
  ) {
    const { session } = bot;
    this.shown = bot.last!;
    if (byHand) Object.assign(window, { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
    const places = createHandPlaces(known);
    const canvas = this.page.canvas as unknown as HTMLCanvasElement;
    this.input = createInputSystem(canvas, { scheme: places.craft });
    const link = goals ? this.orders() : callsign === null ? null : new Proxy(session, { get: (at, name) => (name === 'identity' ? { callsign: () => callsign } : name === 'session' ? at : ((it: unknown) => (typeof it === 'function' ? it.bind(at) : it))(Reflect.get(at, name, at))) });
    const sim = new Proxy(session, {
      get: (at, name) => {
        if (name === 'active') return at;
        if (name === 'setHands') return (c: Controls | null) => (this.sent.push(c), at.setHands(c));
        const it = Reflect.get(at, name, at) as unknown;
        return typeof it === 'function' ? it.bind(at) : it;
      },
    });
    const scene = {
      deps: { canvas, uiRoot: this.page.uiRoot, defs: known, menu: undefined, settings: { view: 'chase', deterministic: false, paused: false, pilot: null, pilotWarp: true }, reportError: (m: string) => expect.unreachable(m) },
      input: this.input, places, link, sim, home: null, terrain: world.clientTerrain(), hud: null, goalDesk: led && { pilot: { engaged: false }, goals: { port: led }, hands: (c: unknown) => c }, picture: { features: { map: new MapController(known, { now: () => (this.frames * 1000) / 60 }), cockpitControls: {} } }, view: null, paused: false, deterministic: false, frames: 0,
      seat: watches ? { vesselId: null, name: 'the pad', watches } : null,
      timings: { mark: () => undefined },
      notify: (m: string) => void this.notes.push(m),
      snapshot: () => this.shown,
    } as unknown as GameScene;
    const glass = (this.glass = byHand ? createThumbs(scene, true) : null);
    if (glass) Object.assign(scene, { hud: { names: glass.names, words: glass.words, card: () => undefined, hud: { freeArea: () => null, root: this.page.uiRoot, phone: { boxes: null } }, obstacles: () => [] } });
    const desk = (this.goals = goals ? createGoalDesk(scene) : null);
    if (desk) Object.assign(scene, { goalDesk: desk });
    const person = (this.person = createEmbodiment(scene));
    Object.assign(scene, { embodiment: person });
    let begun: GameFrame | null = null;
    bot.onFrame = (snapshot) => {
      this.shown = { ...snapshot, readouts: { ...snapshot.readouts, ...this.told } };
      // (As in the game: the hands of a frame go by the picture before it, then the world moves, then the frame is drawn.)
      if (begun) {
        begun.shown = this.shown;
        desk?.frame(begun);
        person.view(begun);
        desk?.view();
        person.frame(begun);
        this.card = glass ? glass.docking(person.docking.card) : person.docking.card;
        glass?.frame();
      }
      begun = null;
      if (this.led) return;
      const now = (++this.frames * 1000) / 60;
      const seat = person.take(now);
      const f = { now, realDt: 1 / 60, displayMs: 1000 / 60, held: false, inMenu: false, input: this.input.sample(now / 1000, seat), flightMenuPressed: false, advancing: true, shown: this.shown, menuCamera: null } as GameFrame;
      person.input(f);
      glass?.input(f);
      desk?.input(f);
      person.steer(f);
      begun = f;
    };
  }

  /** What of the link the goals of the page go by, as the game's own has it. */
  private orders(): unknown {
    const { session, line } = this.bot;
    const aboard = (): Aboard | null => {
      const { island } = session;
      const seat = session.seatState.kind === 'seated' ? island.seatOf(line.accountId) : null;
      const vessel = seat && island.member(seat.vesselId)?.vessel;
      const env = seat && island.environmentOf(seat.vesselId);
      return vessel && env && seat.craftId !== null && seat.profile !== null ? { vessel, craft: seat.craftId, env, tick: island.tick } : null;
    };
    return { orders: line.orders, stores: line.stores, universe: line.universe, identity: { callsign: () => null }, session, aboard };
  }

  /** What stands on the sheet of goals; empty: it is not there. */
  get sheet(): string {
    const panel = this.page.uiRoot.querySelector('.goal-panel');
    return panel === null || panel.hidden ? '' : panel.written();
  }
  /** Where the flag of the place that was pointed at stands on the picture, px; null: there is none. */
  get flag(): { x: number; y: number } | null {
    const flag = this.page.uiRoot.querySelector('.goal-flag') as unknown as HTMLElement | null;
    const at = flag === null || flag.hidden ? null : /translate\((\S+)px, (\S+)px\)/.exec(flag.style.transform);
    return at && { x: Number(at[1]), y: Number(at[2]) };
  }
  /** One of its buttons. */
  async pick(what: string): Promise<void> {
    this.page.uiRoot.querySelector(`[data-focus="goal-${what}"]`)!.click();
    await this.world.run(0.1);
  }
  /** A click on the picture, at so much of its width and height. */
  async click(x: number, y: number): Promise<void> {
    const at = { pointerType: 'mouse', pointerId: 1, button: 0, clientX: x * 852, clientY: y * 393, movementX: 0, movementY: 0 };
    this.page.send(this.page.canvas, 'pointermove', { ...at, buttons: 0 });
    await this.world.run(0.05);
    this.page.send(this.page.canvas, 'pointerdown', { ...at, buttons: 1 });
    await this.world.run(0.05);
    this.page.send(this.page.canvas, 'pointerup', { ...at, buttons: 0 });
    await this.world.run(0.05);
  }

  /** A tap on the glass, as long as a thumb takes. */
  async touch(on: string): Promise<void> {
    this.fingers.down(9, on);
    await this.world.run(0.08);
    this.fingers.up(9);
    await this.world.run(0.08);
  }

  /** What a control on the glass is called; null: it is not there. */
  says(slot: string): string | null {
    return this.fingers.glass.querySelector(`[data-slot="${slot}"] .g-w`)?.textContent ?? null;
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
  open?.goals?.stop?.();
  open?.glass?.stop();
  open?.person.stop?.();
  open?.bot.session.dispose();
  open?.page.close();
  open = null;
  for (const bot of others.splice(0)) bot.session.dispose();
}
afterEach(close);

async function come(byHand = false, goals = false, known = defs): Promise<{ g: AtTheKeys; world: World<ShardRig> }> {
  const world = await World.on({ scenario: 'qa-leo', defs: known, rules: defs.rules!['default']!, heights: { [defs.sites['yard']!.bodyId]: LEVEL } }, makeShardRig);
  await world.server.start();
  const bot = world.addBot('ann', lineOf('rtt150'));
  await stand(world, bot);
  const g = (open = new AtTheKeys(world, bot, { defs: known, byHand, goals }));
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
async function inOrbit(gap: number, led = false, byHand = false): Promise<{ g: AtTheKeys; world: World<ShardRig>; port: string; bob: Friend }> {
  const { world, ann, bob } = await meet(fleet, { ann: EGRET, bob: EGRET }, { gap, rules: fleet.rules!['default']! });
  others.push(bob.bot);
  const g = (open = new AtTheKeys(world, ann.bot, { defs: fleet, callsign: ann.bot.last!.vessels.find((v) => v.id === ann.vesselId)!.helm.callsign, led: led ? { craft: ann.craftId, part: EGRET.nose } : null, byHand }));
  await world.run(1);
  expect(g.shown.viewer!.offers[0]).toMatchObject({ label: 'Let the air out', hold: 1.5 });
  return { g, world, port: ann.port, bob };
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

it('by thumb: in the cabin of a ship in flight the button says that it lets the air out', async () => {
  const { g } = await inOrbit(1000, false, true);
  expect(g.says('use')).toBe('Let the air out');
}, 120_000);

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

it('a car that has come to rest sets off every time its pedal is pressed, at whatever moment', async () => {
  const { g, world } = await come();
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  const car = g.shown.activeVesselId!;
  const at = (): Vec3 => {
    const earth = g.shown.bodies.find((b) => b.id === 'earth')!;
    return quat.rotate(quat.conj(earth.qFixedToRoot), v3.sub(g.shown.vessels.find((v) => v.id === car)!.rRoot, earth.rRoot));
  };
  const went: number[] = [];
  for (let press = 0; press < 8; press++) {
    await world.run(2.5 + press / 60);
    const from = at();
    g.page.hold('KeyW', true);
    await world.run(0.7);
    g.page.hold('KeyW', false);
    await world.run(1);
    went.push(v3.dist(at(), from));
  }
  expect(Math.min(...went)).toBeGreaterThan(0.1);
}, 180_000);

it('by thumb: the button for the car sits them down and the pedal drives it, and neither the thumb that walked nor a second tap in a hurry does', async () => {
  const { g, world } = await come(true);
  const { fingers } = g;
  const from = groundOf(g.shown, themselves(g.shown));
  expect([g.says('stick'), g.says('main'), g.says('lever'), g.says('use')]).toEqual(['Walk', 'Jump', null, null]);
  fingers.down(1, 'stick').by(1, 0, -50);
  await world.run(1);
  fingers.up(1);
  expect(v3.dist(groundOf(g.shown, themselves(g.shown)), from)).toBeGreaterThan(0.5);
  await g.walkTo(0);

  expect(g.says('use')).toBe('Drive');
  fingers.down(1, 'stick').by(1, 0, -50);
  await world.run(0.05);
  await g.touch('use');
  await g.until('station');
  await g.touch('use');
  const car = g.shown.activeVesselId!;
  for (let at = 0; at < 2; at += 0.1) {
    await world.run(0.1);
    expect(g.asked(car, 'drive')).toBe(0);
  }
  expect(themselves(g.shown).mode).toBe('station');
  fingers.up(1);

  expect([g.says('stick'), g.says('lever'), g.says('use')]).toEqual(['Drive', 'Pedal', 'Leave']);
  const { x, y } = fingers.control('lever')!;
  const start = g.shown.vessels.find((v) => v.id === car)!.rRoot;
  fingers.down(2, { x, y: y - 85 });
  await world.run(2);
  expect(g.asked(car, 'drive')).toBe(127);
  expect(v3.dist(g.shown.vessels.find((v) => v.id === car)!.rRoot, start)).toBeGreaterThan(1);
  fingers.moveTo(2, { x, y: y + 85 });
  await world.run(1);
  expect(g.asked(car, 'drive')).toBe(-127);
  fingers.up(2);
  await world.run(0.5);
  expect(g.asked(car, 'drive')).toBe(0);

  await g.touch('use');
  await g.until('stand');
  await world.run(0.2);
  expect(g.says('stick')).toBe('Walk');
}, 180_000);

it('by thumb: a ship that docks goes where the thumb holds her, stands still when it lets go, and a second tap in a hurry does not call it off', async () => {
  const { g, world, port, bob } = await inOrbit(25, false, true);
  const { fingers } = g;
  bob.bot.pilot = waits(bob.port, port);
  const closing = (): number => g.shown.readouts.docking!.closing;
  expect(g.says('use')).toBe('Dock');
  await g.touch('use');
  await world.run(0.1);
  await g.touch('use');
  await world.run(1);
  expect(g.card!.title).toMatch(/^Docking with /);
  expect(portState(g.shown, port)!.armed).toBe(true);
  expect(g.says('use')).toBe('Cancel');
  await world.run(120, () => g.shown.readouts.sasMode === 'portAlign' && g.shown.readouts.docking!.within.angle && Math.abs(closing()) < 0.02);
  if (g.says('lever') !== 'Push') await g.touch('b');
  await world.run(1);
  expect([g.says('stick'), g.says('lever')]).toEqual(['Slide', 'Push']);

  const before = g.shown.readouts.docking!.axial;
  const { x, y } = fingers.control('lever')!;
  fingers.down(2, { x, y: y - 85 });
  await world.run(8);
  expect(closing()).toBeGreaterThan(0.1);
  // (A speed is asked for, not a push: she does not go faster and faster.)
  const went = closing();
  await world.run(3);
  expect(closing()).toBeLessThan(1.1);
  expect(went).toBeLessThan(1.1);
  fingers.up(2);
  // (Her thrusters are weak: it takes them a while.)
  await world.run(20, () => Math.abs(closing()) < 0.01);
  await world.run(5);
  expect(Math.abs(closing())).toBeLessThan(0.01);
  expect(g.shown.readouts.docking!.axial).toBeLessThan(before);
  // By a key it is a push, and she glides on.
  g.page.hold('KeyK', true);
  await world.run(2);
  g.page.hold('KeyK', false);
  await world.run(3);
  expect(closing()).toBeLessThan(-0.03);
}, 300_000);

it.each(['keys', 'pad', 'thumb'])('the lever in the hand goes down when the plan has closed it, and the next pull opens the engine from there (%s)', async (device) => {
  const { g, world } = await inOrbit(1000, false, device === 'thumb');
  let trigger = 0;
  vi.stubGlobal('navigator', { ...navigator, getGamepads: () => (device === 'pad' ? [{ index: 0, id: 'pad', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 7 && trigger > 0, value: i === 7 ? trigger : 0 })) }] : []) });
  /** Up by so much, and the hand rests on it. */
  const pull = async (): Promise<void> => {
    if (device === 'keys') g.page.hold('ShiftLeft', true);
    else if (device === 'pad') trigger = 1;
    else g.fingers.down(2, 'lever').by(2, 0, -60);
    await world.run(1);
    if (device === 'keys') g.page.hold('ShiftLeft', false);
    trigger = 0;
    await world.run(0.1);
  };
  const hand = (): number => g.person.controller.throttle;
  await pull();
  const first = hand();
  expect(first).toBeGreaterThan(0.25);
  g.told = { leverClosed: true };
  await world.run(0.1);
  g.told = {};
  await world.run(1);
  expect(hand()).toBe(0);
  if (device === 'thumb') g.fingers.up(2);
  await pull();
  expect(hand()).toBeCloseTo(first, 1);
}, 120_000);

it('by thumb: whoever only looks on flies a camera from the pad, and has no hand in anything', async () => {
  const world = await World.on({ scenario: 'qa-leo', defs: fleet, heights: { earth: LEVEL } }, makeShardRig);
  await world.server.start();
  world.botOptions = () => ({ rates: WATCH_RATES });
  const bot = world.addBot('eve', lineOf('rtt50'));
  await world.run(2);
  const g = (open = new AtTheKeys(world, bot, { defs: fleet, callsign: 'eve', byHand: true, watches: { site: 'ka-lae', pad: 'lc-1' } }));
  const { person, fingers } = g;
  let arrived = false;
  const earth = g.shown.bodies.find((b) => b.id === 'earth')!.rRoot;
  person.handOver(menuCamera({ ...earth, x: earth.x + 9e6 }, quat.fromTo(v3.unitZ(), v3.unitX())), 3, () => (arrived = true), 'chase');
  await world.run(4);
  expect(arrived).toBe(true);
  expect([person.seat!.kind, person.views.mode, person.lookingOn.reading.speed]).toEqual(['watcher', 'free', expect.closeTo(0, 1)]);
  const pad = person.lookingOn.reading.height;
  expect(pad).toBeLessThan(200);
  expect([g.says('stick'), g.says('lever'), g.says('c'), g.says('use'), g.says('auto')]).toEqual(['Fly', 'Speed', 'Up', 'Focus', 'Follow']);

  const from = v3.sub(person.views.camera!.positionRoot, earth);
  fingers.down(1, 'c');
  await world.run(3);
  expect(person.lookingOn.reading.speed).toBeGreaterThan(30);
  fingers.up(1);
  fingers.down(2, 'stick').by(2, 0, -50);
  await world.run(3);
  fingers.up(2);
  await world.run(1);
  expect(person.lookingOn.reading.speed).toBeCloseTo(0, 1);
  expect(person.lookingOn.reading.height).toBeGreaterThan(pad + 50);
  expect(v3.dist(v3.sub(person.views.camera!.positionRoot, earth), from)).toBeGreaterThan(200);

  // Her ground is still held, and of a pilot there is nothing.
  expect(bot.session.whereabouts()).toMatchObject({ bodyId: 'earth' });
  expect(g.sent.filter((c) => c !== null)).toEqual([]);
  expect([world.server.u.pilots.size, world.server.host.islands.size]).toEqual([0, 0]);
  expect(g.notes).toEqual([]);
}, 120_000);

/** Their goals are on the page: the part that shows them comes by itself, on the clock of the machine. */
const loaded = async (g: AtTheKeys): Promise<void> => {
  await g.world.run(1);
  await vi.waitFor(() => expect(g.goals!.goals).not.toBeNull());
  await g.world.run(0.2);
};
/** Where a car has come to, over the ground. */
const placed = (g: AtTheKeys, car: string): Vec3 => {
  const v = g.shown.vessels.find((x) => x.id === car)!;
  const body = g.shown.bodies.find((b) => b.id === v.bodyId)!;
  return quat.rotateInv(body.qFixedToRoot, v3.sub(v.rRoot, body.rRoot));
};

it('at the wheel of a car Auto asks where to, drives there while the hands rest, and gives the wheel back to whoever turns it', async () => {
  const { g, world } = await come(false, true);
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  await loaded(g);
  const car = g.shown.activeVesselId!;
  const from = placed(g, car);
  await g.tap('F4');
  expect(g.notes).toEqual([]);
  expect(g.sheet).toContain('tap the ground');
  await g.click(0.3, 0.4);
  expect(g.sheet).toContain('Drive here');
  await g.pick('row spot reach');
  await world.run(5, () => g.sheet.includes('there in'));
  await g.pick('auto');
  await world.run(6);
  expect(g.sheet).toBe('');
  expect(g.person.auto).toMatchObject({ on: true, label: 'Take over' });
  expect(v3.dist(placed(g, car), from)).toBeGreaterThan(3);

  await g.tap('F4');
  await world.run(4);
  expect(g.person.auto).toMatchObject({ on: false, label: 'Auto' });
  const stood = placed(g, car);
  await world.run(2);
  expect(v3.dist(placed(g, car), stood)).toBeLessThan(0.1);

  await g.tap('F4');
  await world.run(2);
  expect(g.person.auto).toMatchObject({ on: true });
  g.page.hold('KeyS', true);
  g.page.hold('KeyA', true);
  await world.run(1);
  expect(g.person.auto).toMatchObject({ on: false });
  g.page.hold('KeyS', false);
  g.page.hold('KeyA', false);
  expect(g.notes).toEqual([]);
}, 180_000);

it('at the wheel of a car whose goals are still on their way Auto says so, and asks where to once they are here', async () => {
  let arrive = (): void => undefined;
  const file = new Promise<void>((done) => void (arrive = done));
  vi.doMock('@/app/goalPicker', async (real) => {
    await file;
    return real();
  });
  try {
    const { g } = await come(false, true);
    await g.walkTo(0);
    await g.tap('KeyF');
    await g.until('station');
    await g.tap('F4');
    expect(g.notes.splice(0)).toEqual(['Auto is still loading. Try again in a moment.']);
    arrive();
    await loaded(g);
    await g.tap('F4');
    expect(g.notes).toEqual([]);
    expect(g.sheet).toContain('tap the ground');
  } finally {
    arrive();
    vi.doUnmock('@/app/goalPicker');
  }
}, 180_000);

it('in the seat of an aircraft Auto asks where to as well', async () => {
  const { roster } = defs.world!;
  const { g, world } = await come(false, true, { ...defs, world: { ...defs.world!, roster: { ...roster, cars: { ...roster['cars']!, vehicle: 'utility-plane' } } } });
  void g.bot.session.universe.enter({ kind: 'station', craft: 'cars#0' });
  await g.until('station');
  await loaded(g);
  await g.tap('F4');
  await world.run(1);
  expect(g.notes).toEqual([]);
  expect(g.sheet).toContain('tap the ground');
  await g.click(0.3, 0.4);
  expect(g.sheet).toContain('Fly over it');
}, 180_000);

it('at the wheel of a car the flag stands on the ground that was clicked', async () => {
  const { g, world } = await come(false, true);
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  await loaded(g);
  await g.tap('F4');
  await world.run(1);
  for (const [x, y] of [[0.5, 0.58], [0.7, 0.5], [0.3, 0.4], [0.8, 0.8]] as const) {
    await g.click(x, y);
    expect(g.flag, `${x}, ${y}`).not.toBeNull();
    expect(Math.hypot(g.flag!.x - x * 852, g.flag!.y - y * 393), `${x}, ${y}`).toBeLessThan(3);
  }
}, 180_000);

it('by thumb: Auto is on the glass at a wheel and asks where to, and on their feet nobody has it', async () => {
  const { g, world } = await come(true, true);
  expect(g.says('auto')).toBeNull();
  await g.tap('F4');
  expect(g.notes.splice(0)).toEqual(['There is no autopilot for this yet.']);
  await g.walkTo(0);
  await g.touch('use');
  await g.until('station');
  await loaded(g);
  expect(g.says('auto')).toBe('Auto');
  await g.touch('auto');
  // (Two taps at once are one.)
  await g.touch('auto');
  await world.run(0.5);
  expect(g.sheet).toContain('tap the ground');
  expect(g.notes).toEqual([]);
}, 180_000);

it('whoever is on foot and taps the ground on the map is asked nothing: they sit at no controls', async () => {
  const { g, world } = await come(false, true);
  // (The goals are on the page of whoever has sat somewhere.)
  await g.walkTo(0);
  await g.tap('KeyF');
  await g.until('station');
  await loaded(g);
  const click = async (): Promise<void> => {
    await g.tap('KeyM');
    await world.run(2);
    expect(g.person.views.mode).toBe('map');
    await g.click(0.5, 0.65);
    await world.run(1.5);
  };
  await click();
  expect(g.sheet).toContain('where you pointed');
  await g.tap('F4');
  await g.tap('KeyM');
  await world.run(1);
  await g.tap('KeyF');
  await g.until('stand');
  await world.run(1);
  await click();
  expect(g.sheet).toBe('');
}, 180_000);
