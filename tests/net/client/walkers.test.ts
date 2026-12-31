/**
 * TWO PEOPLE WITHOUT A SHIP, each on a page of their own, against the product's shard behind the product's gateway: they come in at one
 * place, walk, find each other, one of them takes a car's wheel and gets out again, the server is restarted under them, and it has
 * nothing left to do when both have gone. Everything they do goes through the calls a page has.
 */
import { expect, it } from 'vitest';
import type { Person } from '@/core/contracts/person';
import type { StandRequest } from '@/core/contracts/session';
import { v3, type Vec3 } from '@/core/math/vec3';
import { WorldRoster } from '@/sim/world/roster';
import { LEVEL, yard } from '../../universe/yard';
import { Feet, groundOf, other, themselves, TURN } from './harness/onFoot';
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

  private constructor(readonly world: World<ShardRig>) {}

  static async new(): Promise<Scene> {
    const defs = yard(await library());
    const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [defs.sites['yard']!.bodyId]: LEVEL } }, makeShardRig);
    await world.server.start();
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
      for (const { island } of this.world.server.host.islands.values()) for (const { person } of island.persons) this.true.set(stepOf(person, island.tick), { ...person.p });
      return until?.() ?? false;
    });
  }

  /** The furthest that somebody was drawn on their own page from where the server had them, m, and how many steps were compared. */
  off(): { largest: number; compared: number } {
    const off = this.shown.flatMap(({ key, p }) => {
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
