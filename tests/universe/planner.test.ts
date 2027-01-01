/** The planner beside the shard: ways are looked at and made while everybody flies on, and its thread is there only while somebody asks. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlightPlan, Goal, PlanAnswer } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Booking } from '@/core/contracts/things';
import type { GoalMessage, GoalsMessage } from '@/core/contracts/wire';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { v3 } from '@/core/math/vec3';
import { plan as here } from '@/plan/plan';
import { groundOf } from '@/plan/world';
import type { Seed } from '../../server/link/messages';
import { atOnce } from '../../server/shard/agentHost';
import type { PlanFrom, Planner, PlanTurn } from '../../server/shard/agents';
import { PlannerThread } from '../../server/shard/planner';
import { timed } from '../support/speed';
import { countryDefs, landOf, placeOf, worldIn } from '../unit/plan/country';
import { standing, Yard } from '../unit/plan/yard';
import { flatTerrain, loadLibrary } from '../unit/session/fixtures';
import { makeRig, type Rig } from '../unit/server/rig';

const defs = await loadLibrary();
const PASS_MS = 1000 / 30;
const PEOPLE = ['ann', 'bob', 'cas'];
/** Stages of the lander that are used up when it is at the Moon. */
const LANDER = 5;
const TO_THE_MOON: Goal = { kind: 'reach', at: { kind: 'point', body: 'moon', lat: 0.0105, lon: 0.4087 }, arrive: 'stop' };

const threadOf = (): PlannerThread => new PlannerThread({ defsDir: 'data/defs', log: () => undefined });
const shared = threadOf();

/** A server with three players on it, each with their page open. */
class Universe {
  private cmd = 0;
  private constructor(readonly rig: Rig) {}

  static async with(plan: Planner): Promise<Universe> {
    const rig = await makeRig(null, { rules: 'default', terrain: flatTerrain(defs, { earth: -100, moon: 0 }), plan });
    PEOPLE.forEach((who, i) => rig.tell({ t: 'open', session: i + 1, accountId: `acc-${who}`, callsign: who.toUpperCase(), token: `tok-${who}`, resume: false }));
    const u = new Universe(rig);
    // (The ground of the launch site comes in once somebody asks for a pad there.)
    u.looks(1);
    await rig.run(1);
    return u;
  }

  ask(session: number, ask: GoalMessage['ask']): number {
    this.rig.client(session, { type: 'goal', cmdId: ++this.cmd, ask });
    return this.cmd;
  }

  /** Looks at the way of a new ship from its pad to a landing on the Moon. */
  looks(session: number): number {
    return this.ask(session, { kind: 'preview', enter: { kind: 'craft', vehicle: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Lander' }, tasks: [{ craft: 'mine', goal: TO_THE_MOON }] });
  }

  sends(session: number, craft: string, ...goals: Goal[]): number {
    return this.ask(session, { kind: 'set', id: null, enter: null, tasks: goals.map((goal) => ({ craft, goal })), after: [], coast: 'live' });
  }

  /** Ships in a round orbit that nobody flies, one after the other round it, each the next player's. `fired`: stages they have used up. */
  async ships(count: number, vehicleId: string, fired: number, body: string, altitude: number): Promise<string[]> {
    const orbit = { bodyId: body, periapsisAltitude: altitude, apoapsisAltitude: altitude, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0 };
    const seeds = Array.from({ length: count }, (_, i): Seed => ({ form: 'vehicles', orbit: { ...orbit, trueAnomalyDeg: (i * 360) / count }, crafts: [{ vehicleId, stagesAlreadyFired: fired, ownerId: `acc-${PEOPLE[i % PEOPLE.length]!}` }] }));
    const { made } = await this.rig.seed(...seeds);
    return made.map((m) => (m.ok ? m.craftIds[0]! : m.error));
  }

  /** What is booked from here on, for a server that keeps no books yet. */
  get books(): Omit<Booking, 'by'>[] {
    const booked: Omit<Booking, 'by'>[] = [];
    const { pilot } = (this.rig.core as unknown as { house: { pilot: { bookings: object } } }).house;
    pilot.bookings = { ...pilot.bookings, book: (_by: string, places: typeof booked) => (booked.push(...places), null) };
    return booked;
  }

  /** What the page of a player shows. */
  page(session: number): GoalsMessage | undefined {
    return this.rig.messages.get(session)?.filter((m): m is GoalsMessage => m.type === 'goals').at(-1);
  }

  /** All that the page was told of the way that was asked for. */
  told(session: number, cmdId: number): PlanAnswer[] {
    return (this.rig.messages.get(session) ?? []).flatMap((m) => (m.type === 'goals' && m.plan?.cmdId === cmdId ? m.plan.answer : []));
  }

  /** The way that was asked for, as soon as the page has it. */
  way(session: number, cmdId: number): PlanAnswer | null {
    return this.told(session, cmdId)[0] ?? null;
  }

  get flying(): number {
    return PEOPLE.reduce((n, _, i) => n + (this.page(i + 1)?.goals ?? []).filter((g) => g.state === 'flying' && g.leg !== null).length, 0);
  }

  /** Time as it goes by for a player, a pass every thirtieth of a second. Returns how long it took and the longest pass, ms. */
  async lives(seconds: number, until: () => boolean): Promise<{ took: number; longest: number }> {
    const began = performance.now();
    let longest = 0;
    for (let due = began; !until() && due < began + seconds * 1000; due += PASS_MS) {
      await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())));
      const pass = performance.now();
      await this.rig.run(1 / 31);
      longest = Math.max(longest, performance.now() - pass);
    }
    return { took: performance.now() - began, longest };
  }
}
const middle = (xs: number[]): number => xs.sort((a, b) => a - b)[xs.length >> 1]!;

/** What a shard asks its planner when somebody looks at a way to the Moon. */
const [state, caps, world, goal, now] = await (async () => {
  let asked: PlanFrom | undefined;
  const u = await Universe.with((from) => {
    asked = from() as PlanFrom;
    return here(...asked);
  });
  u.looks(1);
  await u.rig.run(0.1);
  return asked!;
})();
const EASY: Extract<Goal, { kind: 'orbit' }> = { kind: 'orbit', body: 'earth', pe: 200e3, ap: 200e3, plane: 'any' };
/** The same asked of a planner by hand. */
const asks = (thread: PlannerThread, turn: PlanTurn, to: Goal = EASY, where = world): Promise<PlanAnswer> => Promise.resolve(thread.plan(() => [state, caps, where, to, now], turn));
const flight = (name: string): PlanTurn => ({ name, looks: false });
const look = (name: string): PlanTurn => ({ name, looks: true });

/** The clocks of the planner stand still but for what the test moves them by. */
const holdClocks = (): unknown => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
afterEach(() => void vi.useRealTimers());

describe('the planner beside the shard', () => {
  timed('has a way to the Moon on the page within a second while twelve goals fly, and no pass is late for it', async () => {
    const u = await Universe.with(shared.plan);
    const ships = await u.ships(12, 'solstice-kestrel', 1, 'earth', 300e3);
    ships.forEach((ship, i) => u.sends((i % PEOPLE.length) + 1, ship, { kind: 'orbit', body: 'earth', pe: 400e3 + i * 20e3, ap: 400e3 + i * 20e3, plane: 'any' }));
    await u.lives(20, () => u.flying === 12);
    expect(u.flying).toBe(12);
    // (One of three may meet with whatever else the machine does.)
    const looks: { took: number; longest: number }[] = [];
    for (const session of [1, 2, 3]) {
      const cmd = u.looks(session);
      looks.push(await u.lives(10, () => u.way(session, cmd) !== null));
      expect(u.way(session, cmd)).toMatchObject({ ok: true, plan: { goal: TO_THE_MOON } });
    }
    expect(middle(looks.map((l) => l.took))).toBeLessThan(1000);
    expect(middle(looks.map((l) => l.longest))).toBeLessThan(PASS_MS);
    expect(u.flying).toBe(12);
  });

  it('flies what was wished for first when the wish that came while it was planned cannot be', async () => {
    const u = await Universe.with(shared.plan);
    const [ship] = await u.ships(1, 'solstice-kestrel', 1, 'earth', 300e3);
    u.sends(1, ship!, EASY);
    const second = u.sends(1, ship!, { ...EASY, pe: 50e3, ap: 60e3 });
    await u.lives(10, () => u.way(1, second) !== null);
    expect(u.way(1, second)).toMatchObject({ ok: false });
    await u.lives(10, () => u.flying === 1);
    expect(u.page(1)!.goals).toMatchObject([{ craft: ship, state: 'flying', tasks: [{ goal: EASY }] }]);
  });

  it('books nothing for a goal that was called off while it was planned', async () => {
    const u = await Universe.with(shared.plan);
    const booked = u.books;
    const [ship] = await u.ships(1, 'meridian-lunar', LANDER, 'moon', 100e3);
    for (const calledOff of [true, false]) {
      const cmd = u.sends(1, ship!, TO_THE_MOON);
      await u.rig.run(0.1);
      if (calledOff) u.ask(1, { kind: 'cancel', id: u.page(1)!.goals[0]!.id });
      await u.rig.run(0.1);
      // (Its thread has come to the goal's plan before this one.)
      await asks(shared, flight('behind it'));
      await u.lives(10, () => calledOff || u.way(1, cmd) !== null);
      expect(booked.length > 0).toBe(!calledOff);
    }
  });

  it('answers as the shard would have answered itself', async () => {
    expect(await asks(shared, look('ann'), goal)).toEqual(here(state, caps, world, goal, now));
  });

  it('finds the way for a car that the shard would have found itself', async () => {
    const country = await countryDefs();
    const [land, port] = [landOf(country), placeOf(country)];
    const { sky } = new Yard(country, land, 'earth', [standing(country, land, 'earth', 'jeep', { p: port.at(899, -120), heading: -2.55 })]).rest(2);
    const where = { ...sky.world, ways: worldIn(country, { terrain: land }).ways };
    const ask = [sky.state('car'), sky.caps('car'), where, { kind: 'reach', at: { kind: 'place', id: 'east-field' }, arrive: 'stop' }, sky.island.tick] as const;
    const answer = await shared.plan(() => [...ask], look('ann'));
    expect(answer).toMatchObject({ ok: true });
    expect(answer).toEqual(here(...ask));
  });

  it('has no thread any more a minute after its last plan, and a new one for the next who asks', async () => {
    holdClocks();
    const thread = threadOf();
    expect(thread.running).toBe(false);
    for (const name of ['a', 'b']) {
      expect(await asks(thread, flight(name))).toMatchObject({ ok: true });
      vi.advanceTimersByTime(59_000);
      expect(thread.running).toBe(true);
    }
    vi.advanceTimersByTime(2000);
    expect(thread.running).toBe(false);
    // (The first plan of the new one comes to no end: whoever waits behind it has theirs all the same.)
    const [endless, next] = [asks(thread, flight('a')), asks(thread, flight('b'))];
    vi.advanceTimersByTime(20_000);
    await expect(endless).rejects.toThrow('no end');
    expect(await next).toMatchObject({ ok: true });
  });

  it('goes on to the next plan after one that breaks', async () => {
    const torn = { ...world, near: () => { throw new Error('the map is torn'); } };
    const [broken, next] = [asks(shared, flight('a'), goal, torn), asks(shared, flight('b'))];
    await expect(broken).rejects.toThrow('the map is torn');
    expect(await next).toMatchObject({ ok: true });
  });

  it('gives those who only look their turn between those who fly, and turns away who comes when many wait', async () => {
    const order: string[] = [];
    const waits = async (turn: PlanTurn): Promise<void> => {
      const { ok } = await asks(shared, turn);
      order.push(ok ? turn.name : `not ${turn.name}`);
    };
    await Promise.all([...['f1', 'f2', 'f3'].map((name) => waits(flight(name))), ...Array.from({ length: 9 }, (_, i) => waits(look(`l${i + 1}`)))]);
    expect(order.join(' ')).toBe('not l9 f1 l1 f2 l2 f3 l3 l4 l5 l6 l7 l8');
  });

  it('makes only the last of the ways that somebody looks at in a row', async () => {
    holdClocks();
    // (Only then is there a ship put on its pad for it.)
    let stood = 0;
    const [first, second, third] = [1, 2, 3].map(() => Promise.resolve(shared.plan(() => (stood++, [state, caps, world, EASY, now]), look('bob'))));
    expect(await second).toMatchObject({ ok: false });
    expect(await first).toMatchObject({ ok: true });
    expect(stood).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(await third).toMatchObject({ ok: true });
    expect(stood).toBe(2);
  });

  it('goes on to the next look after one that has nothing to look at', async () => {
    const [lost, broken, next] = [
      shared.plan(() => ({ ok: false, reason: 'The ship is lost.', missing: [], instead: null }), look('cas')),
      shared.plan(() => { throw new Error('no such pad'); }, look('dan')),
      asks(shared, look('eve')),
    ];
    expect(await lost).toMatchObject({ reason: 'The ship is lost.' });
    await expect(broken).rejects.toThrow('no such pad');
    expect(await next).toMatchObject({ ok: true });
  });
});

describe('a wish that has no plan yet', () => {
  const HOLDS: Goal = { kind: 'hold', seconds: 5 };
  const IMPOSSIBLE: Goal = { ...EASY, pe: 50e3, ap: 60e3 };
  const HIGHER: Goal = { ...EASY, pe: 500e3, ap: 500e3 };

  /** A ship on its first goal, and a planner that from now on answers when it is told to. */
  async function under(first: Goal, ...then: Goal[]) {
    const waiting: (() => void)[] = [];
    let slow = false;
    const u = await Universe.with((from, turn) => (slow ? new Promise((answer) => waiting.push(() => answer(atOnce(from, turn)))) : atOnce(from, turn)));
    const [ship] = await u.ships(1, 'solstice-kestrel', 1, 'earth', 300e3);
    u.sends(1, ship!, first, ...then);
    await u.rig.run(1);
    slow = true;
    return {
      u, ship: ship!, waiting,
      goals: () => u.page(1)!.goals,
      /** The oldest plan is there, `most` times, and the server has made something of it. */
      answers: async (most = 1): Promise<void> => {
        for (let i = 0; i < most && waiting.length > 0; i++) {
          waiting.shift()!();
          await u.rig.run(0.1);
        }
      },
    };
  }

  /** The goal has asked whether it is there, and then something else is asked of its ship. */
  async function asItEnds(wish: Goal) {
    const s = await under(HOLDS);
    for (let i = 0; i < 40 && s.waiting.length === 0; i++) await s.u.rig.run(0.25);
    expect(s.waiting).toHaveLength(1);
    const cmd = s.u.sends(1, s.ship, wish);
    await s.u.rig.run(0.1);
    // (The answer to the goal's own question: it is there.)
    await s.answers();
    expect(s.u.told(1, cmd)).toEqual([]);
    return { ...s, cmd };
  }

  it('is flown though the goal it was to replace has come to its end', async () => {
    const { u, ship, cmd, goals, answers } = await asItEnds(HIGHER);
    await answers(5);
    expect(u.told(1, cmd)).toMatchObject([{ ok: true }]);
    await u.rig.run(4);
    await answers(5);
    expect(goals()).toMatchObject([{ craft: ship, state: 'flying', tasks: [{ goal: HIGHER }] }]);
  });

  it('leaves that goal done when there is no way to it', async () => {
    const { u, cmd, goals, answers } = await asItEnds(IMPOSSIBLE);
    expect(goals()).not.toMatchObject([{ state: 'done' }]);
    await answers(5);
    expect(u.told(1, cmd)).toMatchObject([{ ok: false }]);
    expect(goals()).toMatchObject([{ state: 'done', tasks: [{ goal: HOLDS }] }]);
  });

  it('is given up with a word when the ship is held or the goal called off', async () => {
    for (const kind of ['hold', 'cancel'] as const) {
      const { u, ship, goals, answers } = await under(HIGHER);
      const cmd = u.sends(1, ship, EASY);
      await u.rig.run(0.1);
      u.ask(1, { kind, id: goals()[0]!.id });
      await u.rig.run(0.1);
      await answers(5);
      expect(u.told(1, cmd)).toMatchObject([{ ok: false }]);
      expect(goals()).toMatchObject(kind === 'hold' ? [{ state: 'held', tasks: [{ goal: HIGHER }] }] : []);
    }
  });

  it('is flown when the one after it cannot be, and gives way when that can: each has one answer', async () => {
    for (const [after, flown] of [[IMPOSSIBLE, EASY], [HIGHER, HIGHER]] as const) {
      const { u, ship, goals, answers } = await under({ ...EASY, pe: 400e3, ap: 400e3 });
      const [first, second] = [u.sends(1, ship, EASY), u.sends(1, ship, after)];
      await u.rig.run(0.1);
      await answers(5);
      expect(u.told(1, first)).toMatchObject([{ ok: flown === EASY }]);
      expect(u.told(1, second)).toMatchObject([{ ok: flown === after }]);
      expect(goals()).toMatchObject([{ state: 'flying', tasks: [{ goal: flown }] }]);
    }
  });

  it('leaves that goal done when it is taken back, before there is a way to it and after', async () => {
    for (const found of [false, true]) {
      const { u, cmd, goals, answers } = await asItEnds(HIGHER);
      if (found) await answers(5);
      expect(goals()).toMatchObject([{ tasks: [{ goal: found ? HIGHER : HOLDS }] }]);
      u.ask(1, { kind: 'takeBack', cmdId: cmd });
      await u.rig.run(0.1);
      await answers(5);
      await u.rig.run(4);
      expect(goals()).toMatchObject([{ state: 'done', tasks: [{ goal: HOLDS }] }]);
    }
  });

  it('is taken back alone: the one after it goes on, and when that cannot be the ship flies on as it did', async () => {
    const FIRST = { ...EASY, pe: 400e3, ap: 400e3 };
    for (const [after, flown] of [[HIGHER, HIGHER], [IMPOSSIBLE, FIRST]] as const) {
      const { u, ship, goals, answers } = await under(FIRST);
      const [first, second] = [u.sends(1, ship, EASY), u.sends(1, ship, after)];
      await u.rig.run(0.1);
      u.ask(1, { kind: 'takeBack', cmdId: first });
      await u.rig.run(0.1);
      await answers(5);
      expect(u.told(1, first)).toMatchObject([{ ok: false }]);
      expect(u.told(1, second)).toMatchObject([{ ok: after === HIGHER }]);
      expect(goals()).toMatchObject([{ state: 'flying', tasks: [{ goal: flown }] }]);
    }
  });

  it('is for the task the goal is at when the plan comes', async () => {
    const { u, goals, answers, waiting } = await under(HOLDS, HIGHER);
    for (let i = 0; i < 40 && waiting.length === 0; i++) await u.rig.run(0.25);
    const cmd = u.ask(1, { kind: 'resume', id: goals()[0]!.id });
    await u.rig.run(0.1);
    // (It has stayed for as long as it was to, and goes on to its orbit.)
    await answers();
    expect(goals()).toMatchObject([{ task: 1 }]);
    await answers(5);
    expect(u.told(1, cmd)).toMatchObject([{ ok: true, plan: { goal: HIGHER } }]);
  });

  it('harms nobody when its plan breaks what takes it up', async () => {
    const { u, goals, waiting } = await under(HIGHER);
    const { id } = goals()[0]!;
    u.ask(1, { kind: 'hold', id });
    await u.rig.run(0.1);
    waiting.length = 0;
    const house = (u.rig.core as unknown as { house: { pilot: { plan: Planner } } }).house;
    const { plan } = house.pilot;
    house.pilot.plan = () => Promise.resolve({ ok: true, plan: { legs: [], books: [] } } as unknown as PlanAnswer);
    u.ask(1, { kind: 'resume', id });
    await u.rig.run(1);
    expect(u.page(1)!.goals).toMatchObject([{ state: 'held' }]);
    house.pilot.plan = plan;
    const cmd = u.ask(1, { kind: 'resume', id });
    await u.rig.run(3);
    waiting.shift()!();
    await u.rig.run(1);
    expect(u.told(1, cmd)).toMatchObject([{ ok: true }]);
  });
});

describe('a look at a launch', () => {
  it('of what no pad takes says so', async () => {
    const u = await Universe.with(atOnce);
    const said = async (vehicle: string): Promise<unknown> => {
      const cmdId = u.ask(1, { kind: 'preview', enter: { kind: 'craft', vehicle, site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'It' }, tasks: [{ craft: 'mine', goal: EASY }] });
      await u.rig.run(0.1);
      return u.way(1, cmdId) ?? u.rig.said.find((m) => m.t === 'cmd' && m.session === 1 && m.cmdId === cmdId);
    };
    for (const vehicle of ['jeep', 'utility-plane', 'harbour-tug', 'module-hab']) expect(await said(vehicle)).toMatchObject({ ok: false, reason: 'This vehicle does not fly from a launch pad' });
    expect(await said('solstice-kestrel')).toMatchObject({ ok: true });
  });
});

describe('the world of a plan', () => {
  it('has the slopes of the ground that is loaded and only the heights of what is not', () => {
    const { radius } = defs.bodies['moon']!;
    const STEEP = 0.2;
    const flat = flatTerrain(defs);
    // (It rises to the north, and is loaded north of the equator.)
    const terrain: TerrainProvider = {
      ...flat,
      heightAt: (_body, dir) => STEEP * radius * dirToLatLon(dir).lat,
      stableHeightAt: () => 70,
      residency: (body, dir) => ({ ...flat.residency(body, dir), complete: dirToLatLon(dir).lat > 0 }),
    };
    const ground = groundOf(defs, terrain);
    expect(ground('moon', 0.01, 1)!.slope).toBeCloseTo(Math.atan(STEEP), 3);
    expect(ground('moon', -0.01, 1)).toMatchObject({ height: 70, slope: 0, rough: 0 });
  });

  it('keeps the place of a landing for when the ship is to come down, by the time that all clocks share', async () => {
    const made: FlightPlan[] = [];
    const u = await Universe.with((from, turn) => {
      const answer = atOnce(from, turn) as PlanAnswer;
      if (answer.ok) made.push(answer.plan);
      return answer;
    });
    const booked = u.books;
    const [ship] = await u.ships(1, 'meridian-lunar', LANDER, 'moon', 100e3);
    const { upMs } = await u.rig.state();
    u.sends(1, ship!, TO_THE_MOON);
    await u.rig.run(0.1);
    expect(booked.length).toBeGreaterThan(0);
    const down = upMs + made.at(-1)!.total.time * 1000;
    for (const { place, span } of booked) {
      expect(place).toEqual(TO_THE_MOON.kind === 'reach' && TO_THE_MOON.at);
      expect('upMs' in span && span.upMs[0] < down && down < span.upMs[1]).toBe(true);
    }
  });
});
