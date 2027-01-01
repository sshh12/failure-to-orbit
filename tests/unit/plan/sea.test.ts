/** What a player who sends a ship somewhere is told before she casts off. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal } from '@/core/contracts/plan';
import { loadLibrary } from '../sim-island/helpers';
import { FACE, harbour } from '../sim-modules/harbour';
import { berthAt, Voyage } from './seafaring';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const BOAT = 'rescue-boat';
const TUG = 'harbour-tug';

describe('the plan of a ship', () => {
  it('takes her to a berth in two steps, and says how far and how long that is', () => {
    const boat = new Voyage(harbour(defs), BOAT, { x: 1500, y: 0, heading: 0 });
    const answer = boat.auto(berthAt(5));
    expect(answer.ok && answer.plan.legs.map((l) => l.say.next)).toEqual(['Sail 1.4 km to the berth', 'Come alongside']);
    expect(answer.ok && answer.plan.total.time, 's').toBeGreaterThan(200);
    expect(answer.ok && answer.plan.total.time, 's').toBeLessThan(900);
  });

  it.each<[string, Goal, string]>([
    ['another ship lies there', berthAt(5), 'Another ship lies at that berth.'],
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
