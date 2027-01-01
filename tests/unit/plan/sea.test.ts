/** What a player who sends a ship somewhere is told before she casts off. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, Resolved } from '@/core/contracts/plan';
import { TWO_PI } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { capabilitiesOf } from '@/plan/state';
import { random } from '../settlement/kit';
import { loadLibrary } from '../sim-island/helpers';
import { FACE, harbour, type Lie, SEA } from '../sim-modules/harbour';
import { berthAt, Voyage } from './seafaring';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const BOAT = 'rescue-boat';
const TUG = 'harbour-tug';
const CARRIER = 'fleet-carrier';
const TAKEN = 'Another ship lies at that berth.';

/** One that lies at the pier, its middle `y` m north of that of the pier. */
const lying = (vehicle: string, y: number): { vehicle: string; lie: Lie } => ({ vehicle, lie: { x: FACE + (defs.vehicles[vehicle]!.handling as { beam: number }).beam / 2 + 0.3, y } });
const next = (voyage: Voyage, goal: Goal): unknown => {
  const answer = voyage.auto(goal);
  return answer.ok ? answer.plan.legs.map((l) => l.say.next) : answer.reason;
};

describe('the plan of a ship', () => {
  it('takes her to a berth in two steps, and says how far and how long that is', () => {
    const boat = new Voyage(harbour(defs), BOAT, { x: 1500, y: 0, heading: 0 });
    const answer = boat.auto(berthAt(5));
    expect(answer.ok && answer.plan.legs.map((l) => l.say.next)).toEqual(['Sail 1.4 km to the berth', 'Come alongside']);
    expect(answer.ok && answer.plan.total.time, 's').toBeGreaterThan(200);
    expect(answer.ok && answer.plan.total.time, 's').toBeLessThan(900);
  });

  it.each<[string, string, [vehicle: string, y: number][], number, unknown]>([
    ['a great ship lies at it', BOAT, [[CARRIER, 16]], 5, TAKEN],
    ['the bow of a great ship lies at it, whose middle is far off', TUG, [[CARRIER, 16]], 8, TAKEN],
    ['a great ship lies at it and a small one is nearer', BOAT, [[CARRIER, 140], [TUG, -60]], 5, TAKEN],
    ['a small ship lies where the end of a great one would come', CARRIER, [[TUG, 140]], 5, TAKEN],
    ['a ship lies at the next one', BOAT, [[TUG, 49.5]], 5, ['Sail 1.4 km to the berth', 'Come alongside']],
  ])('knows whether a berth is taken where %s: %s', (_how, vehicle, others, span, says) => {
    const voyage = new Voyage(harbour(defs), vehicle, { x: 1500, y: 0, heading: 0 }, ...others.map(([id, y]) => lying(id, y)));
    expect(next(voyage, berthAt(span))).toEqual(says);
  });

  it.each([
    [BOAT, 5, []],
    [CARRIER, 5, []],
    [BOAT, 6, ['Cast off', 'Come alongside']],
    [CARRIER, 9, ['Cast off', 'Come alongside']],
  ])('has a ship that lies at span 5 stay there or cast off: %s, sent to span %i', (vehicle, span, says) => {
    const ship = new Voyage(harbour(defs), vehicle, lying(vehicle, 16).lie);
    for (let t = 0; ship.held === undefined && t < 60; t++) ship.run(1);
    expect(ship.held).toBe('moored');
    expect(next(ship, berthAt(span))).toEqual(says);
  });

  it.each([BOAT, TUG, CARRIER])('is there wherever a hand has left her beside a pier, on any heading and with any way on: %s', (vehicle) => {
    const { length, topSpeed } = defs.vehicles[vehicle]!.handling as Record<string, number>;
    const chance = random(77);
    const voyage = (lie: Lie): Voyage => new Voyage(harbour(defs), vehicle, lie);
    for (let n = 0; n < 60; ) {
      const lie = { x: (chance() - 0.5) * (240 + 3 * length!), y: (chance() - 0.5) * (500 + length!), heading: chance() * TWO_PI, speed: Math.max(0, chance() - 0.4) * topSpeed! };
      const ship = voyage(lie);
      if (ship.clear < 3) continue;
      n++;
      expect(ship.auto(berthAt(Math.floor(chance() * 10))), JSON.stringify(lie)).toMatchObject({ ok: true });
    }
  });

  it('leads a great ship round a pier as well clear of it as she likes', () => {
    const chance = random(3);
    const ship = new Voyage(harbour(defs), CARRIER, { x: -1500, y: 0, heading: 0 });
    const { world } = ship;
    const caps = capabilitiesOf(defs, ship.vessel);
    const at = (x: number, y: number): Vec3 => (world.resolve(ship.placeAt(x, y), 0) as Resolved).p;
    const pier = Array.from({ length: 11 }, (_, k) => at(8, 33 * (k - 5)));
    for (let n = 0; n < 12; n++) {
      const [from, to] = [at(-300 - 600 * chance(), 900 * (chance() - 0.5)), at(500 + 600 * chance(), 900 * (chance() - 0.5))];
      const way = world.route('sea', SEA, from, to, { ...caps, sea: { ...caps.sea!, beam: caps.sea!.beam + 96, turnRadius: 100 } });
      if ('why' in way) throw new Error(way.why);
      const places = way.points.slice(1).flatMap((b, i) => Array.from({ length: 41 }, (_, k) => v3.lerp(way.points[i]!, b, k / 40)));
      // (Half of her and 48 m of water.)
      expect(Math.min(...places.flatMap((p) => pier.map((q) => v3.dist(p, q)))), 'm from her middle to that of the pier').toBeGreaterThan(68);
    }
  });

  it.each<[string, Goal, string]>([
    ['another ship lies there', berthAt(5), TAKEN],
    ['the pier is gone', berthAt(77), 'That craft is not there any more.'],
  ])('is refused in words where %s', (_why, goal, words) => {
    const boat = new Voyage(harbour(defs), BOAT, { x: 1500, y: 0, heading: 0 }, { vehicle: TUG, lie: { x: FACE + 6, y: 16 } });
    expect(boat.auto(goal)).toMatchObject({ ok: false, reason: words });
  });

  it('is refused where nobody gets to in one day', () => {
    const boat = new Voyage(harbour(defs), BOAT, { x: 1500, y: 0, heading: 0 });
    expect(boat.auto({ kind: 'reach', at: boat.placeAt(150e3, 0), arrive: 'stop' })).toMatchObject({ ok: false, reason: expect.stringContaining('100 km') });
  });
});
