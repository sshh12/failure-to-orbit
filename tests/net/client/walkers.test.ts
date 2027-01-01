/**
 * TWO PEOPLE WITHOUT A SHIP, each on a page of their own, against the product's shard behind the product's gateway: they come in at one
 * place, walk, find each other, one of them takes a car's wheel and gets out again, the server is restarted under them, and it has
 * nothing left to do when both have gone. Everything they do goes through the calls a page has.
 */
import { expect, it } from 'vitest';
import { createFollowRig, createMapRig, createStationRig, createViewManager, createWalkRig, type ViewFrame } from '@/camera';
import type { Person } from '@/core/contracts/person';
import type { CameraInput } from '@/core/contracts/render';
import type { StandRequest } from '@/core/contracts/session';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { WorldRoster } from '@/sim/world/roster';
import { LEVEL, yard } from '../../universe/yard';
import { Feet, groundOf, other, themselves, TURN } from './harness/feet';
import { makeShardRig, type ShardRig } from './harness/shard';
import { type Bot, library, profileOf, World } from './harness/world';

const RTT = profileOf('rtt150');
/** Nobody sees themselves jump by less, m. */
const UNSEEN = 0.02;
const QUAY: StandRequest = { kind: 'place', place: 'quay' };

/** People are where their last step left them: thirty a second. */
const stepOf = ({ account, frame }: Pick<Person, 'account' | 'frame'>, tick: number): string => `${account}@${Math.floor(tick / 4)} in ${JSON.stringify(frame)}`;

class Scene {
  /** Where the server had somebody at the end of a step, by their name and the tick. */
  private readonly true = new Map<string, Vec3>();
  private readonly shown: { key: string; p: Vec3 }[] = [];
  /** Where on the ground the server had somebody, step by step. */
  private readonly ways = new Map<string, Vec3[]>();

  private constructor(readonly world: World<ShardRig>) {}

  /** `parked`: ships that nobody is aboard of, so many m east of the quay. */
  static async new(...parked: number[]): Promise<Scene> {
    const defs = yard(await library());
    const { bodyId, location: { latDeg, lonDeg } } = defs.sites['yard']!;
    const lander = defs.scenarios['qa-lunar-surface']!;
    const eastDeg = (m: number): number => m / (defs.bodies[bodyId]!.radius * Math.cos(latDeg * DEG)) / DEG;
    defs.scenarios = { ...defs.scenarios, ...Object.fromEntries(parked.map((m) => [`at-${m}`, { ...lander, startUt: defs.scenarios['qa-leo']!.startUt, start: { kind: 'landed', bodyId, latDeg, lonDeg: lonDeg + eastDeg(m) } }])) };
    const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [defs.sites['yard']!.bodyId]: LEVEL } }, makeShardRig);
    await world.server.start();
    for (const m of parked) await world.server.addScenarioCraft(`at-${m}`, 'cat', { seated: false });
    return new Scene(world);
  }

  page(who: string): { bot: Bot; feet: Feet } {
    const bot = this.world.addBot(who, RTT);
    bot.onFrame = (_s, { replica }) => {
      const person = replica.island?.person(who)?.person;
      if (person && person.mode !== 'station') this.shown.push({ key: stepOf(person, replica.island!.tick), p: { ...person.p } });
    };
    return { bot, feet: new Feet(this.world.defs, bot.session) };
  }

  async run(seconds: number, until?: () => boolean): Promise<void> {
    await this.world.run(seconds, () => {
      for (const { island } of this.world.server.host.islands.values()) for (const { person } of island.persons) {
        const key = stepOf(person, island.tick);
        if (!this.true.has(key) && person.frame.kind === 'body') this.ways.set(person.account, [...(this.ways.get(person.account) ?? []), { ...person.p }]);
        this.true.set(key, { ...person.p });
      }
      return until?.() ?? false;
    });
  }

  /** How far a place on the ground is from the way the server had somebody go in the last second, m. */
  beside(who: string, p: Vec3): number {
    const way = this.ways.get(who)!.slice(-31);
    return Math.min(
      ...way.map((b, i) => {
        const a = way[Math.max(0, i - 1)]!;
        const d = v3.sub(b, a);
        const l = v3.lenSq(d);
        return v3.dist(p, v3.addScaled(a, d, l === 0 ? 0 : Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), d) / l))));
      }),
    );
  }

  /** The furthest that somebody was drawn on their own page from where the server had them, m, and how many steps were compared; `who`: of one page alone. */
  off(who = ''): { largest: number; compared: number } {
    const off = this.shown.filter(({ key }) => key.startsWith(who)).flatMap(({ key, p }) => {
      const there = this.true.get(key);
      return there === undefined ? [] : [v3.dist(there, p)];
    });
    return { largest: Math.max(...off), compared: off.length };
  }

  async come({ bot }: { bot: Bot }, request: StandRequest): Promise<void> {
    let said: { ok: boolean } | null = null;
    void bot.session.universe.enter(request).then((r) => (said = r));
    let ready = false;
    void bot.session.ready.then(() => (ready = true));
    await this.run(10, () => ready && said !== null);
    expect(said).toEqual(expect.objectContaining({ ok: true }));
    expect(ready).toBe(true);
    await this.run(1);
  }
}

it('two pages without a ship stand, walk, meet, take a wheel, are where they were after a restart, and leave nothing running', async () => {
  const g = await Scene.new();
  const { server, defs } = g.world;
  const [ann, bob] = [g.page('ann'), g.page('bob')];
  const own = ({ bot }: { bot: Bot }): Vec3 => groundOf(bot.last!, themselves(bot.last!));
  await g.come(ann, QUAY);
  await g.come(bob, QUAY);

  // Both stand there, know it, and find each other within a few steps.
  for (const { bot } of [ann, bob]) {
    expect(bot.session.seatState).toEqual({ kind: 'onFoot' });
    expect(bot.last!.activeVesselId).toBeNull();
    expect(bot.last!.viewer).toMatchObject({ mode: 'ride', station: null, person: { mode: 'stand' } });
    expect(v3.dist(themselves(bot.last!).poseRoot.p, other(bot.last!)!.poseRoot.p)).toBeLessThan(5);
  }
  expect(other(ann.bot.last!)!.id).toBe('bob');
  expect(server.host.islands.size).toBe(1);

  // Each walks, on their own page at once, and nobody is pulled back by the server.
  const began = own(ann);
  ann.feet.go(1);
  await g.run(0.1);
  expect(v3.len(themselves(ann.bot.last!).velocity)).toBeGreaterThan(0);
  await g.run(1.4);
  expect(v3.dist(own(ann), began)).toBeGreaterThan(1);
  ann.feet.go(1, 0, TURN / 2);
  bob.feet.go(0.5, 0.5, 9000);
  await g.run(1);
  ann.feet.go(0);
  bob.feet.go(0);
  await g.run(1.5);
  expect(g.off().compared).toBeGreaterThan(100);
  expect(g.off().largest).toBeLessThan(UNSEEN);
  expect(server.host.islands.size).toBe(1);

  // The server goes down and comes back: nobody was moved, and both walk on.
  const were = [ann, bob].map(own);
  await server.restart(5);
  await g.run(8);
  for (const [i, page] of [ann, bob].entries()) {
    expect(v3.dist(server.u.present!.whereIs(['ann', 'bob'][i]!)!.p, were[i]!)).toBeLessThan(1e-3);
    expect(v3.dist(own(page), were[i]!)).toBeLessThan(1e-3);
    expect(other(page.bot.last!)).toBeDefined();
  }

  // To the car, into it, to its wheel, and out of it again.
  const { p: car } = new WorldRoster(defs, { slot: () => null, ground: () => LEVEL, settlement: () => null }).homeInBody('cars', 0, 0)!;
  await g.run(10, () => {
    ann.feet.towards(ann.bot.last!, car);
    return ann.feet.offer(ann.bot.last!, 'sit') !== undefined;
  });
  ann.feet.go(0);
  await g.run(0.5);
  ann.feet.use(ann.bot.last!, 'sit');
  await g.run(6);
  expect(ann.bot.session.seatState).toMatchObject({ kind: 'seated' });
  expect(ann.bot.last!.activeVesselId).not.toBeNull();
  expect(ann.bot.last!.viewer!.station).not.toBeNull();
  expect(themselves(ann.bot.last!).mode).toBe('station');
  expect(other(bob.bot.last!)!.mode).toBe('station');
  ann.feet.use(ann.bot.last!, 'leave');
  await g.run(5);
  expect(ann.bot.session.seatState).toEqual({ kind: 'onFoot' });
  expect(ann.bot.last!.activeVesselId).toBeNull();
  const out = own(ann);
  ann.feet.go(-1);
  await g.run(1);
  ann.feet.go(0);
  await g.run(1);
  expect(v3.dist(own(ann), out)).toBeGreaterThan(0.5);
  expect(g.off().largest).toBeLessThan(UNSEEN);

  // Both go.
  for (const { bot } of [ann, bob]) void bot.session.universe.detach();
  await g.run(12);
  expect(server.host.islands.size).toBe(0);
  for (const { bot } of [ann, bob]) bot.session.dispose();
});

it.each([
  { stalled: 800, held: 0.3 },
  { stalled: 1100, held: 0.6 },
  { stalled: 1400, held: 0.9 },
])('who lets go of a key while the line holds everything up for $stalled ms stands still, on their page as on the server', async ({ stalled, held }) => {
  const g = await Scene.new();
  const ann = g.page('ann');
  await g.come(ann, QUAY);
  let mine: Person | null = null;
  const seen = ann.bot.onFrame;
  ann.bot.onFrame = (s, page) => {
    seen?.(s, page);
    mine = page.replica.island?.person('ann')?.person ?? null;
  };
  ann.bot.socket.stall('up', stalled);
  ann.feet.go(1);
  await g.run(held);
  ann.feet.go(0);
  await g.run(4);
  const stood = groundOf(ann.bot.last!, themselves(ann.bot.last!));
  let furthest = 0;
  await g.run(4, () => {
    furthest = Math.max(furthest, v3.dist(groundOf(ann.bot.last!, themselves(ann.bot.last!)), stood));
    return false;
  });
  const theirs = [...g.world.server.host.islands.values()][0]!.island.person('ann')!.person;
  expect(mine!.values).toEqual(theirs.values);
  expect(theirs.values.every((v) => v === 0)).toBe(true);
  expect(v3.dist(mine!.p, theirs.p)).toBeLessThan(1e-3);
  expect(furthest).toBeLessThan(1e-3);
  ann.bot.session.dispose();
});

it('whoever puts the page away in the middle of a walk stands still there, and walks on when it is taken out again', async () => {
  const g = await Scene.new();
  const ann = g.page('ann');
  await g.come(ann, QUAY);
  const there = (): Person => [...g.world.server.host.islands.values()][0]!.island.person('ann')!.person;
  const away = (on: boolean): void => {
    ann.bot.hidden = on;
    ann.bot.session.away(on);
  };
  ann.feet.go(1, 0, 9000);
  await g.run(1);
  const began = { ...there().p };
  const looks = there().seenTurn;
  away(true);
  await g.run(1);
  const stood = { ...there().p };
  expect(v3.dist(stood, began)).toBeLessThan(1);
  await g.run(5);
  expect(v3.dist(there().p, stood)).toBeLessThan(1e-3);
  expect(there().seenTurn).toBe(looks);
  away(false);
  ann.feet.go(1);
  await g.run(3);
  expect(v3.dist(there().p, stood)).toBeGreaterThan(1);
  ann.bot.session.dispose();
});

// (Up to a kilometre apart they are in one island, and beyond it each in their own.)
for (const { where, place, islands, within } of [
  { where: 'beside each other', place: 'quay', islands: 1, within: 0.01 },
  { where: 'a kilometre apart, in an island of their own each', place: 'meadow', islands: 2, within: 0.05 },
]) {
  it(`two pages see each other walk, turn and stop where the server has them, ${where}`, async () => {
    const g = await Scene.new();
    const [ann, bob] = [g.page('ann'), g.page('bob')];
    await g.come(ann, QUAY);
    await g.come(bob, { kind: 'place', place });
    await g.run(1);
    expect(g.world.server.host.islands.size).toBe(islands);
    const seen = new Map<string, { off: number; way: number; last: Vec3 | null; pictures: number }>();
    for (const [{ bot }, name] of [[ann, 'bob'], [bob, 'ann']] as const) {
      const x = { off: 0, way: 0, last: null as Vec3 | null, pictures: 0 };
      seen.set(name, x);
      const before = bot.onFrame;
      bot.onFrame = (s, b) => {
        before?.(s, b);
        expect(s.people!.map((p) => [p.id, p.own]).sort()).toEqual([['ann', name === 'bob'], ['bob', name === 'ann']]);
        const p = groundOf(s, other(s)!);
        x.off = Math.max(x.off, g.beside(name, p));
        x.way += x.last === null ? 0 : v3.dist(p, x.last);
        x.last = p;
        x.pictures++;
      };
    }
    ann.feet.go(1);
    bob.feet.go(0.5, 0.5, 9000);
    await g.run(2);
    ann.feet.go(1, 0, 20_000);
    bob.feet.go(0);
    await g.run(1);
    bob.feet.go(1, 0, TURN / 2);
    await g.run(2);
    ann.feet.go(0);
    bob.feet.go(0);
    await g.run(2);
    // Whoever looks round as they go has other hands in every picture, and their page does not go over the walk again for each of them.
    const again = (): number[] => [ann, bob].map(({ bot }) => bot.session.replica.stats.rollbacks);
    const were = again();
    await g.run(2, () => {
      ann.feet.go(1, 0, 90);
      bob.feet.go(0.5, 0.5, -90);
      return false;
    });
    for (const [i, n] of again().entries()) expect(n - were[i]!).toBeLessThan(5);
    for (const [name, { off, way, pictures }] of seen) {
      console.log(`${where}: ${name} went ${way.toFixed(1)} m in ${pictures} pictures of the other page, at most ${(off * 1000).toFixed(1)} mm off their way`);
      expect(pictures, name).toBeGreaterThan(300);
      expect(way, name).toBeGreaterThan(2);
      expect(off, name).toBeLessThan(within);
    }
    for (const { bot } of [ann, bob]) bot.session.dispose();
  }, 120_000);
}

it('whoever walks into somebody shoves them on their page as the server does, and nobody is in the way where somebody has been', async () => {
  const g = await Scene.new();
  const [ann, bob] = [g.page('ann'), g.page('bob')];
  await g.come(bob, QUAY);
  await g.come(ann, QUAY);
  const serverHas = (who: string): Vec3 => ({ ...[...g.world.server.host.islands.values()][0]!.island.person(who)!.person.p });
  /** How far from there the other is on ann's page, when both stand, m. */
  const wrong = (): number => v3.dist(ann.bot.session.replica.island!.person('bob')!.person.p, serverHas('bob'));
  const walk = async (who: { bot: Bot; feet: Feet }, to: Vec3, seconds: number): Promise<void> => {
    who.feet.towards(who.bot.last!, to);
    await g.run(seconds);
    who.feet.go(0);
    await g.run(1);
  };
  // (The way a hand is turned counts from its first word.)
  for (const { feet } of [ann, bob]) feet.go(0);
  await g.run(0.5);
  const [from, stood] = [serverHas('ann'), serverHas('bob')];
  const away = v3.normalize(v3.sub(from, stood));
  await walk(ann, v3.addScaled(from, away, 30), 2);
  await walk(ann, stood, 4);
  const shoved = serverHas('bob');
  expect(v3.dist(shoved, stood)).toBeGreaterThan(0.5);
  expect(wrong()).toBeLessThan(0.01);
  expect(g.off('ann').largest).toBeLessThan(UNSEEN);

  // He goes straight away from her, and she walks over where he was.
  await walk(bob, v3.addScaled(shoved, v3.normalize(v3.sub(shoved, serverHas('ann'))), 30), 4);
  expect(v3.dist(serverHas('bob'), shoved)).toBeGreaterThan(4);
  expect(wrong()).toBeLessThan(0.01);
  const before = serverHas('ann');
  await walk(ann, shoved, 1.5);
  expect(v3.dist(serverHas('ann'), before)).toBeGreaterThan(2);
  expect(g.off('ann').largest).toBeLessThan(UNSEEN);

  // He stands somewhere else by then, and there she walks into him.
  const there = serverHas('bob');
  await walk(ann, there, 4);
  expect(v3.dist(serverHas('bob'), there)).toBeGreaterThan(0.5);
  expect(wrong()).toBeLessThan(0.01);
  console.log(`ann walked into somebody twice and was at most ${(1000 * g.off('ann').largest).toFixed(1)} mm from where the server had her, bob on his page ${(1000 * g.off('bob').largest).toFixed(0)} mm`);
  for (const { bot } of [ann, bob]) bot.session.dispose();
}, 60_000);

it('whoever walks where ships stand about is told of them once', async () => {
  const g = await Scene.new(60, 300);
  const ann = g.page('ann');
  await g.come(ann, QUAY);
  // (The car they got out of stays with them, and a ship that it reaches may be out of theirs.)
  await g.come(ann, { kind: 'station', craft: 'cars#0', station: 'mate' });
  await g.run(2);
  ann.feet.use(ann.bot.last!, 'leave');
  await g.run(5);
  const { replica } = ann.bot.session;
  expect(replica.island!.members).toHaveLength(3);
  const sent = (): number => [...g.world.server.feed.entersOf('ann').values()].reduce((a, b) => a + b, 0);
  const [began, were] = [groundOf(ann.bot.last!, themselves(ann.bot.last!)), sent()];
  ann.feet.go(-1);
  await g.run(5);
  expect(v3.dist(groundOf(ann.bot.last!, themselves(ann.bot.last!)), began)).toBeGreaterThan(3);
  expect(g.off().largest).toBeLessThan(UNSEEN);
  expect(replica.island!.members).toHaveLength(3);
  expect(sent()).toBe(were);
  ann.bot.session.dispose();
}, 60_000);

it('a page whose player only rides along gets them up again, and says why when a press comes to nothing', async () => {
  const g = await Scene.new();
  const ann = g.page('ann');
  const { session } = ann.bot;
  /** What the server says of a press, once it does; null: it was done. */
  const answer = async (press: { ok: boolean; cmdId?: number; reason?: string }): Promise<string | null> => {
    expect(press).toMatchObject({ ok: true, pending: true });
    let said: { ok: boolean; reason?: string }[] = [];
    const seen = ann.bot.onFrame;
    ann.bot.onFrame = (s, bot) => {
      seen?.(s, bot);
      said = [...said, ...s.events.flatMap((e) => (e.type === 'commandResult' && e.cmdId === press.cmdId ? [e] : []))];
    };
    await g.run(2);
    ann.bot.onFrame = seen;
    expect(said.length).toBe(1);
    return said[0]!.ok ? null : said[0]!.reason!;
  };
  await g.come(ann, QUAY);
  await g.come(ann, { kind: 'station', craft: 'cars#0', station: 'mate' });
  await g.run(2);
  expect(themselves(ann.bot.last!).mode).toBe('station');
  expect(ann.bot.last!.viewer!.station).toBeNull();
  // They look out of the seat's eye, turn their head there, and are on no feet.
  const beside = createStationRig({ defs: g.world.defs });
  expect([beside, createWalkRig({ defs: g.world.defs })].map((rig) => rig.isAvailable(ann.bot.last!))).toEqual([true, false]);
  const [ahead, aside] = [0, 1].map((yaw) => beside.update(ann.bot.last!, { yaw, pitch: 0, zoom: 1 }, 0));
  expect(v3.dist(ahead!.positionRoot, ann.bot.last!.viewer!.eyeRoot.p)).toBeLessThan(1e-6);
  expect(quat.angleBetween(ahead!.qViewToRoot, aside!.qViewToRoot)).toBeCloseTo(1, 6);
  // Hands that would walk move neither them nor the car.
  ann.feet.go(1);
  await g.run(1);
  expect(themselves(ann.bot.last!).mode).toBe('station');
  ann.feet.go(0);
  const way = ann.feet.offer(ann.bot.last!, 'leave')!;
  expect(await answer(session.act('use', { kind: 'use', key: way.key, verb: 'leave', item: way.item }))).toBeNull();
  await g.run(4);
  expect(session.seatState).toEqual({ kind: 'onFoot' });
  expect(themselves(ann.bot.last!).mode).toBe('stand');
  expect(await answer(session.act('use', { kind: 'use', key: way.key, verb: 'sit', item: 'nowhere' }))).toEqual(expect.any(String));
  expect(themselves(ann.bot.last!).mode).toBe('stand');
  session.dispose();
});

it('a page looks out of the eyes of whoever walks, whichever way they look, and from the seat they take', async () => {
  const g = await Scene.new();
  const { defs } = g.world;
  const ann = g.page('ann');
  const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
  const views = createViewManager([createMapRig({ defs }), createWalkRig({ defs }), createFollowRig({ defs }), createStationRig({ defs })], { defs });
  await g.come(ann, QUAY);
  ann.feet.go(0);
  const film: { view: ViewFrame; eye: Vec3; right: Vec3 }[] = [];
  let pressed: 'cycleCamera' | 'toggleMap' | null = null;
  const seen = ann.bot.onFrame;
  ann.bot.onFrame = (s, bot) => {
    seen?.(s, bot);
    views.offer(s.viewer!.station ? ['eyes'] : ['walk', 'follow'], s);
    const view = views.update(s, IDLE, 1 / 60, pressed === null ? undefined : new Set([pressed]));
    pressed = null;
    const { rRoot: p, qFixedToRoot: q } = s.bodies.find((b) => b.id === s.frame.origin.bodyId)!;
    film.push({ view, eye: quat.rotateInv(q, v3.sub(view.camera.positionRoot, p)), right: quat.rotateInv(q, quat.rotate(view.camera.qViewToRoot, v3.unitX())) });
  };
  const shot = (): (typeof film)[number] => film.at(-1)!;
  await g.run(1);
  const { size } = personRulesOf(defs);
  const over = (): number => v3.dist(shot().view.camera.positionRoot, themselves(ann.bot.last!).poseRoot.p);
  expect(shot().view.camera).toMatchObject({ mode: 'walk', kind: 'external', insideVesselId: null });
  expect(over()).toBeCloseTo(size.eye, 2);

  // Straight up, and straight down: what was on their right stays there.
  const { right } = shot();
  for (const [tilt, way] of [[TURN / 4, 1], [-TURN / 2, -1]] as const) {
    ann.feet.go(0, 0, 0, tilt);
    await g.run(0.5);
    const { camera } = shot().view;
    const up = quat.rotate(themselves(ann.bot.last!).poseRoot.q, v3.unitZ());
    expect(v3.dot(quat.rotate(camera.qViewToRoot, v3.neg(v3.unitZ())), up) * way).toBeGreaterThan(0.999);
    expect(v3.dist(shot().right, right)).toBeLessThan(1e-3);
  }
  ann.feet.go(0, 0, 0, TURN / 4);
  await g.run(0.5);

  // Who walks is not shaken, and the eyes stay as high over the ground.
  film.length = 0;
  ann.feet.go(1);
  await g.run(2);
  ann.feet.go(0);
  await g.run(1);
  const jolts = film.slice(2).map(({ eye }, i) => v3.len(v3.add(v3.sub(eye, v3.scale(film[i + 1]!.eye, 2)), film[i]!.eye)));
  expect(v3.dist(film[0]!.eye, shot().eye)).toBeGreaterThan(1);
  expect(Math.max(...jolts)).toBeLessThan(0.02);
  expect(over()).toBeCloseTo(size.eye, 2);

  // With the map open they hear on where they stand.
  pressed = 'toggleMap';
  await g.run(1.5);
  expect(shot().view.camera.kind).toBe('map');
  expect(v3.dist(themselves(ann.bot.last!).poseRoot.p, shot().view.listener.positionVes)).toBeLessThan(2);
  pressed = 'toggleMap';
  await g.run(1.5);
  expect(shot().view.camera.mode).toBe('walk');

  // To the car's wheel: from there the view is the seat's, and on their feet it is their own again.
  const { p: car } = new WorldRoster(defs, { slot: () => null, ground: () => LEVEL, settlement: () => null }).homeInBody('cars', 0, 0)!;
  await g.run(10, () => {
    ann.feet.towards(ann.bot.last!, car);
    return ann.feet.offer(ann.bot.last!, 'sit') !== undefined;
  });
  ann.feet.go(0);
  await g.run(0.5);
  ann.feet.use(ann.bot.last!, 'sit');
  await g.run(6);
  const s = ann.bot.last!;
  expect(s.viewer!.station).not.toBeNull();
  const { camera } = shot().view;
  expect(camera.mode).toBe('eyes');
  expect(v3.dist(camera.positionRoot, s.viewer!.eyeRoot.p)).toBeLessThan(0.06);
  expect(v3.dist(camera.positionRoot, themselves(s).poseRoot.p)).toBeLessThan(2);
  expect(quat.angleBetween(camera.qViewToRoot, s.viewer!.eyeRoot.q) / DEG).toBeLessThan(0.1);
  ann.feet.use(s, 'leave');
  await g.run(5);
  expect(shot().view.camera.mode).toBe('walk');
  expect(over()).toBeCloseTo(size.eye, 2);
  ann.bot.session.dispose();
});
