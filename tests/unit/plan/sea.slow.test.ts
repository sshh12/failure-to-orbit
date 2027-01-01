/** Ships that somebody sends to a berth, to a place or off again: whether they get there, how softly, and what becomes of them when a hand takes the helm. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEG, TWO_PI, wrapPi } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { random } from '../settlement/kit';
import { loadLibrary } from '../sim-island/helpers';
import { act, FACE, harbour, holdOf, type Lie, seen } from '../sim-modules/harbour';
import { berthAt, berthOff, HAND, Voyage } from './seafaring';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const BOAT = 'rescue-boat';
const TUG = 'harbour-tug';
const CARRIER = 'fleet-carrier';
/** s within which every one of these voyages is over. */
const LONG = 2400;
const SLOW = 180_000;

/** So many ships anywhere round a pier, bow to anywhere, at up to nine tenths of their speed. */
function voyages(vehicle: string, count: number, far: number, seed: number): (readonly [vehicle: string, lie: Lie, span: number])[] {
  const { length, topSpeed } = defs.vehicles[vehicle]!.handling as Record<string, number>;
  const chance = random(seed);
  return Array.from({ length: count }, () => {
    const [round, off] = [chance() * TWO_PI, 200 + 2.5 * length! + chance() * far];
    return [vehicle, { x: off * Math.cos(round), y: off * Math.sin(round), heading: chance() * TWO_PI, speed: 0.9 * chance() * topSpeed! }, Math.floor(chance() * 10)] as const;
  });
}

const told = ({ x, y, heading = 0, speed = 0 }: Lie, span: number): string => `from ${x.toFixed(0)}, ${y.toFixed(0)}, bow ${(heading / DEG).toFixed(0)}, ${speed.toFixed(1)} m/s, to span ${span}`;

/** She lies at the span asked for, came to it as a ship should and was into nothing. */
function isLaid(voyage: Voyage, span: number, what: string, softly = 0.15): void {
  expect(voyage.end, what).toEqual({ kind: 'done' });
  expect(voyage.held, what).toBe('moored');
  expect(voyage.touch, `m/s on to the fenders, ${what}`).toBeLessThan(softly);
  expect(voyage.nearest, `m from the pier, ${what}`).toBeGreaterThan(0);
  expect(Math.abs(berthOff(voyage, span)), `m from the middle of the berth, ${what}`).toBeLessThan(Math.max(5, voyage.length / 8));
}

describe('a ship that is sent to a berth', () => {
  it.each([
    [BOAT, 22, 2500, 11],
    [TUG, 16, 1500, 12],
    [CARRIER, 12, 2500, 13],
  ])('lies there softly, whence she comes: %s, %i times', (vehicle, count, far, seed) => {
    for (const [, lie, span] of voyages(vehicle, count, far, seed)) {
      const voyage = new Voyage(harbour(defs), vehicle, lie);
      expect(voyage.auto(berthAt(span))).toMatchObject({ ok: true });
      voyage.run(LONG);
      isLaid(voyage, span, `${vehicle} ${told(lie, span)}`, 0.1);
    }
  }, 600_000);
});

describe('a ship that is left close to a pier', () => {
  it.each<[string, string, Lie, number]>([
    ['goes slowly past its head and would turn into it', BOAT, { x: -75, y: -178, heading: 71 * DEG, speed: 2.6 }, 3],
    ['lies behind it, too close to turn', CARRIER, { x: -95, y: -60, heading: 185 * DEG }, 4],
    ['has to go round its end', CARRIER, { x: -202, y: -207, heading: 325 * DEG }, 6],
    ['comes to its berth from behind it', CARRIER, { x: -319, y: 41.4, heading: 211 * DEG }, 1],
    ['comes askew to its berth', CARRIER, { x: 417, y: -475, heading: 320 * DEG }, 4],
    ['runs along it at some speed', CARRIER, { x: -269, y: 44, heading: 177 * DEG, speed: 6.8 }, 5],
  ])('%s, and is laid at it without a scratch: %s', (_how, vehicle, lie, span) => {
    const voyage = new Voyage(harbour(defs), vehicle, lie);
    expect(voyage.auto(berthAt(span))).toMatchObject({ ok: true });
    voyage.run(LONG);
    isLaid(voyage, span, `${vehicle} ${told(lie, span)}`);
  }, SLOW);

  it('comes round to its berth also where half of its water is not known yet when it sets out', () => {
    const voyage = new Voyage(harbour(defs), BOAT, { x: -900, y: 0, heading: 90 * DEG, speed: 11 });
    const { route } = voyage.world;
    voyage.world.route = (...asked) => {
      const way = route(...asked);
      return 'why' in way ? way : { ...way, unseen: 60 };
    };
    expect(voyage.auto(berthAt(5))).toMatchObject({ ok: true });
    voyage.run(LONG);
    isLaid(voyage, 5, BOAT);
  }, SLOW);
});

describe('a ship whose helm somebody takes while she turns to her berth', () => {
  it.each([
    [BOAT, { rudder: 1, bells: 0.15 }],
    [TUG, { rudder: -1, bells: -0.3 }],
    [CARRIER, { rudder: 1, bells: 0.3, sway: -1 }],
  ])('is theirs, and lies there all the same once they let go and press Auto: %s', (vehicle, levers) => {
    const span = 5;
    const voyage = new Voyage(harbour(defs), vehicle, { x: 700, y: 400, heading: -120 * DEG, speed: 4 });
    expect(voyage.auto(berthAt(span))).toMatchObject({ ok: true });
    for (let t = 0; voyage.said.at(-1) !== 'Coming alongside' && t < LONG; t++) voyage.run(1);
    const before = voyage.place.heading;
    for (let t = 0; Math.abs(wrapPi(voyage.place.heading - before)) < 15 * DEG && t < 120; t++) voyage.run(1);

    voyage.hand(levers);
    voyage.run(10);
    expect(voyage.end).toMatchObject({ kind: 'held' });
    voyage.run(20);
    expect(voyage.held, 'nobody lays her alongside now').toBeUndefined();
    voyage.hand({});
    voyage.run(5);

    expect(voyage.auto(berthAt(span))).toMatchObject({ ok: true });
    voyage.run(LONG);
    isLaid(voyage, span, vehicle);
  }, SLOW);
});

describe('a ship at her berth', () => {
  /** From the south end of the pier to the north end. */
  function moves(vehicle: string, ...others: { vehicle: string; lie: Lie }[]): Voyage {
    const voyage = new Voyage(harbour(defs), vehicle, { x: 300, y: -260, heading: 0 }, ...others);
    expect(voyage.auto(berthAt(0))).toMatchObject({ ok: true });
    voyage.run(LONG);
    isLaid(voyage, 0, vehicle);
    expect(voyage.auto(berthAt(9))).toMatchObject({ ok: true });
    voyage.run(LONG);
    isLaid(voyage, 9, vehicle);
    return voyage;
  }

  it('is taken off it and laid at another, past one that lies between', () => {
    const { beam } = defs.vehicles[TUG]!.handling as { beam: number };
    const voyage = moves(BOAT, { vehicle: TUG, lie: { x: FACE + beam / 2 + 0.3, y: 16 } });
    expect(holdOf(voyage.island, TUG), 'who lies there still does').toBe('moored');
    const { p } = seen(voyage.h, voyage.island, TUG);
    expect(p.y).toBeCloseTo(16, 0);
    const taken = voyage.auto(berthAt(5));
    expect(taken).toMatchObject({ ok: false, reason: 'Another ship lies at that berth.' });
  }, SLOW);

  it('is as great as she may be', () => void moves(CARRIER), SLOW);
});

describe('a ship on the open water', () => {
  it('sails to a place behind the pier, round its end, and lies still there', () => {
    const voyage = new Voyage(harbour(defs), BOAT, { x: 500, y: 0, heading: -90 * DEG, speed: 8 });
    expect(voyage.auto({ kind: 'reach', at: voyage.placeAt(-400, 0), arrive: 'stop' })).toMatchObject({ ok: true });
    voyage.run(LONG);
    expect(voyage.end).toEqual({ kind: 'done' });
    expect(Math.hypot(voyage.place.x + 400, voyage.place.y), 'm from there').toBeLessThan(25);
    expect(v3.len(voyage.way), 'm/s').toBeLessThan(0.5);
    expect(voyage.nearest, 'm from the pier').toBeGreaterThan(10);
  }, SLOW);

  it('heaves her anchor up before she goes', () => {
    const voyage = new Voyage(harbour(defs), TUG, { x: 900, y: 0, heading: 0 });
    act(voyage.h, voyage.island, HAND, 'anchor', 1);
    voyage.run(60);
    expect(voyage.held, 'she rides to it').toBe('moored');
    const answer = voyage.auto({ kind: 'reach', at: voyage.placeAt(900, 800), arrive: 'pass' });
    expect(answer.ok && answer.plan.legs.map((l) => l.say.next)).toEqual(['Heave the anchor up', 'Sail 800 m']);
    voyage.run(LONG);
    expect(voyage.end).toEqual({ kind: 'done' });
    expect(Math.hypot(voyage.place.x - 900, voyage.place.y - 800), 'm from there').toBeLessThan(60);
    expect(v3.len(voyage.way), 'm/s, as she only passes').toBeGreaterThan(3);
  }, SLOW);

  it('comes to rest where nobody has anywhere for her to go', () => {
    const voyage = new Voyage(harbour(defs), TUG, { x: 2000, y: 0, heading: 0, speed: 5 });
    expect(voyage.auto({ kind: 'hold', seconds: null })).toMatchObject({ ok: true });
    voyage.run(300);
    expect(v3.len(voyage.way), 'm/s').toBeLessThan(0.5);
  }, SLOW);
});
