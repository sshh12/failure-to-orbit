/**
 * TEN PEOPLE IN ONE TOWN, each on a page of their own against the product's shard behind the product's gateway, over a line of 150 ms
 * that shakes and loses two messages in a hundred: they walk about, two of them drive, and meanwhile the town is built on and its doors
 * open. What a page is sent in that time is little, and when everybody stands still again all ten show the same town, with everybody in
 * the same place.
 *
 *   NET=1 npx vitest run tests/net/server/ten.slow.test.ts
 */
import { expect, it } from 'vitest';
import type { SettlementChange, SettlementDeed, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { SimSnapshot } from '@/core/contracts/sim';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import { placePose } from '@/sim/settlement/plan';
import { WorldRoster } from '@/sim/world/roster';
import { moduleOfClass } from '../../unit/settlement/kit';
import { LEVEL, yard } from '../../universe/yard';
import { Feet, groundOf, themselves, TURN } from '../client/harness/feet';
import { lineOf, sampleOf } from '../client/harness/riders';
import { makeShardRig, type ShardRig } from '../client/harness/shard';
import { type Bot, library, World } from '../client/harness/world';

const NAMES = ['ann', 'bob', 'cat', 'dan', 'eli', 'fay', 'gus', 'hal', 'ida', 'joy'] as const;
const DRIVERS = 2;
const TOWN = 'first-light';
const MODULES = 30;
/** Somebody goes about for so long, s, and every so often something is built, s. */
const ABOUT_S = 60;
const BUILT_EVERY_S = 6;
/** Of the line of each, on average, bytes a second. */
const MOST = 12_000;
/** The middle of a module over the ground, m. */
const HIGH = 2.4;
/** Nobody goes further from where they came in, m. */
const FIELD = 25;
/** Where two pages have a thing is the same place within so much, m. */
const SAME = 0.005;

/** The server's towns, with what a test needs of their own: to open one, and to have a change happen to it. */
interface Builder {
  open(doc: SettlementDoc): void;
  readonly all: Map<string, { doc: SettlementDoc }>;
  commit(k: unknown, change: SettlementChange): void;
  order(id: string, deed: SettlementDeed): unknown;
}

interface Page {
  name: string;
  bot: Bot;
  feet: Feet;
}

const open = ({ bot: { last } }: Page): SimSnapshot => last!;

it('ten pages in a town that is being built: 12 kB/s each at the most, and all of them show the same in the end', async () => {
  const defs = yard(await library());
  const { bodyId, location: { latDeg, lonDeg } } = defs.sites['yard']!;
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [bodyId]: LEVEL } }, makeShardRig);
  const { server } = world;
  await server.start();
  const origin = { lat: latDeg * DEG, lon: lonDeg * DEG, heading: 0 };
  const { radius } = defs.bodies[bodyId]!;
  const moduleAt = (craft: string, east: number, north: number): SettlementModule => {
    const { p, q } = placePose(origin, { at: [east, north], headingDeg: 0 }, radius, radius + LEVEL + HIGH);
    return { ...moduleOfClass('module-hab', craft, 'ann'), p: v3.toTuple(p), q: quat.toTuple(q) };
  };
  const place = (k: number): SettlementModule => moduleAt(`m${k}`, 14 * ((k % 8) - 3.5), 50 + 14 * Math.floor(k / 8));
  const modules = Array.from({ length: MODULES }, (_, k) => place(k));
  const town: SettlementDoc = { format: 1, id: TOWN, name: 'First Light', body: bodyId, revision: 1, plan: null, site: { id: null, ...origin }, owner: 'ann', access: modules[0]!.access, modules, links: [], claims: [] };
  const towns = (server.core as unknown as { towns: Builder }).towns;
  towns.open(town);

  const pages: Page[] = [];
  for (const [i, name] of NAMES.entries()) {
    const bot = world.addBot(name, lineOf(7 + i), 5, true);
    const page = { name, bot, feet: new Feet(defs, bot.session) };
    let said: { ok: boolean } | null = null;
    void bot.session.universe.enter({ kind: 'place', place: 'quay' }).then((r) => (said = r));
    let ready = false;
    void bot.session.ready.then(() => (ready = true));
    await world.run(10, () => ready && said !== null);
    expect(said, `${name}: ${JSON.stringify(said)}`).toMatchObject({ ok: true });
    pages.push(page);
    // (They make room for the next.)
    page.feet.go(1, 0, Math.round((i / NAMES.length) * TURN));
    await world.run(2);
    page.feet.go(0);
  }

  const own = (p: Page): Vec3 => groundOf(open(p), themselves(open(p)));
  const cars = (s: SimSnapshot): { id: string; p: Vec3 }[] => {
    const body = s.bodies.find((b) => b.id === bodyId)!;
    const all = [...s.vessels.map((v) => ({ id: v.id, p: v.rRoot })), ...(s.standing ?? []).filter((x) => x.settlement === null).map((x) => ({ id: x.craft, p: x.poseRoot.p }))];
    return all.map(({ id, p }) => ({ id, p: quat.rotateInv(body.qFixedToRoot, v3.sub(p, body.rRoot)) }));
  };
  const roster = new WorldRoster(defs, { slot: () => null, ground: () => LEVEL, settlement: () => null });
  for (const [i, page] of pages.slice(0, DRIVERS).entries()) {
    const { p: car } = roster.homeInBody('cars', 2 * i, 0)!;
    page.bot.onFrame = (s) => page.feet.towards(s, car);
    await world.run(20, () => page.feet.offer(open(page), 'sit') !== undefined);
    await world.run(0.5);
    page.bot.onFrame = null;
    page.feet.go(0);
    page.feet.use(open(page), 'sit');
    await world.run(5);
    expect(page.bot.session.seatState, page.name).toMatchObject({ kind: 'seated' });
  }

  // Everybody goes about, now this way and now that, and back before they are far off.
  const road = [...controlProfiles(defs).values()].find((p) => p.def.id === 'road')!;
  const middle = own(pages[DRIVERS]!);
  const up = v3.normalize(middle);
  const went = new Map<string, number>();
  for (const [i, { name, bot, feet }] of pages.entries()) {
    const dice = new Prng(31 + i);
    const drives = i < DRIVERS;
    let next = 0;
    let levers: Readonly<Record<string, number>> = {};
    let was: Vec3 | null = null;
    went.set(name, 0);
    bot.onFrame = (s) => {
      const at = drives ? cars(s).find((c) => c.id === s.activeVesselId)!.p : groundOf(s, themselves(s));
      if (was) went.set(name, went.get(name)! + v3.dist(was, at));
      const ahead = was ? v3.sub(at, was) : v3.zero();
      was = at;
      const back = v3.sub(middle, at);
      const far = v3.len(back) > FIELD;
      if (s.time.myTick >= next) {
        next = s.time.myTick + 40 + Math.floor(dice.next() * 160);
        levers = { steer: (dice.next() - 0.5) * 1.2, drive: 0.2 + 0.4 * dice.next(), brake: dice.next() < 0.2 ? 0.5 : 0 };
        if (!drives && !far) feet.go(dice.next() < 0.3 ? 0 : 1, 0, Math.floor((dice.next() - 0.5) * 0.5 * TURN));
      }
      if (!drives) {
        if (far) feet.towards(s, middle);
        return;
      }
      const now = { ...levers, ...(far ? { steer: v3.dot(v3.cross(ahead, back), up) > 0 ? -1 : 1 } : {}), ...(60 * v3.len(ahead) > 6 ? { drive: 0 } : {}) };
      const stands = bot.session.replica.island?.seatOf(name)?.station?.controls.values;
      bot.session.setHands({ profile: road.number, values: sampleOf(road.def, now, stands) });
    };
  }
  const sent = new Map(pages.map((p) => [p.name, p.bot.link.flatMap((l) => l.log).length]));
  const from = world.scheduler.now();
  let built = 0;
  for (let t = 0; t < ABOUT_S; t += BUILT_EVERY_S) {
    await world.run(BUILT_EVERY_S);
    // Another module comes, one that stood goes, and the door of a third opens.
    const k = towns.all.get(TOWN)!;
    towns.commit(k, { settlement: TOWN, revision: k.doc.revision + 1, add: [place(MODULES + built)], remove: [`m${built}`] });
    towns.order(TOWN, { op: 'drive', key: { craft: `m${MODULES - 1 - built}`, part: 'a' }, joint: 'door', to: 'open', by: 'bob' });
    built += 1;
  }
  const seconds = (world.scheduler.now() - from) / 1000;
  const rate = pages.map((p) => p.bot.link.flatMap((l) => l.log).slice(sent.get(p.name)).filter((u) => u.dir === 'down').reduce((sum, u) => sum + u.bytes, 0) / seconds);
  expect(Math.max(...rate), rate.map(Math.round).join(', ')).toBeLessThan(MOST);
  for (const [name, far] of went) expect(far, name).toBeGreaterThan(30);

  // Everybody lets go.
  for (const [i, { name, bot, feet }] of pages.entries()) {
    bot.onFrame = null;
    if (i >= DRIVERS) feet.go(0);
    else bot.session.setHands({ profile: road.number, values: sampleOf(road.def, { brake: 1 }, bot.session.replica.island?.seatOf(name)?.station?.controls.values) });
  }
  await world.run(6);

  // What a page shows of the town, of whoever is there and of what they drive, by name: where it is, and what of it has moved.
  const seen = (p: Page): Map<string, { p: Vec3; moved: string }> => {
    const s = open(p);
    const body = s.bodies.find((b) => b.id === bodyId)!;
    const on = (x: Vec3): Vec3 => quat.rotateInv(body.qFixedToRoot, v3.sub(x, body.rRoot));
    const stands = (s.standing ?? []).filter((x) => x.settlement === TOWN);
    return new Map([
      ...stands.map((x) => [x.craft, { p: on(x.poseRoot.p), moved: JSON.stringify(x.channels) }] as const),
      ...s.people!.map((x) => [x.id, { p: on(x.poseRoot.p), moved: x.mode }] as const),
      ...cars(s).filter((c) => v3.dist(c.p, middle) < 200).map((c) => [c.id, { p: c.p, moved: '' }] as const),
    ]);
  };
  const { doc } = towns.all.get(TOWN)!;
  expect(doc.modules.map((m) => m.craft).sort()).toEqual(Array.from({ length: MODULES }, (_, k) => `m${k + built}`).sort());
  const first = seen(pages[0]!);
  expect([...first.keys()]).toEqual(expect.arrayContaining([...doc.modules.map((m) => m.craft), ...NAMES]));
  expect(first.get(`m${MODULES - 1}`)!.moved).not.toBe(first.get(`m${MODULES}`)!.moved);
  for (const m of doc.modules) expect(v3.dist(first.get(m.craft)!.p, v3.fromTuple(m.p)), m.craft).toBeLessThan(SAME);
  for (const page of pages) {
    const there = seen(page);
    expect([...there.keys()].sort(), page.name).toEqual([...first.keys()].sort());
    for (const [id, { p, moved }] of there) {
      expect(v3.dist(p, first.get(id)!.p), `${id} on the page of ${page.name}`).toBeLessThan(SAME);
      expect(moved, `${id} on the page of ${page.name}`).toBe(first.get(id)!.moved);
    }
  }
  world.finish();
}, 1_200_000);
