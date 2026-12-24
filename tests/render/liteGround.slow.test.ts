/** The long way: five kilometres of road and twenty of flight on a phone's one worker. */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { hasGround, ride, travel, wayOf } from './groundRide';

const defs = await loadDefs(fsDefSource('data/defs'));
const home = defs.bodies[Object.values(defs.sites)[0]!.bodyId]!;

describe.skipIf(!hasGround(home))('over the ground of the home body', () => {
  it('five kilometres of road at 15 m/s: no hole, and the wheels never 3 cm off what is drawn', async () => {
    const trip = await travel(await ride(defs, home), home, wayOf(defs, home), 15, 5000, 2.2);
    console.log(`road: ${JSON.stringify(trip)}`);
    expect(trip.holes).toBe(0);
    expect(trip.wheels).toBeLessThan(0.03);
  }, 600_000);

  it('twenty kilometres at 250 m/s: no hole', async () => {
    const trip = await travel(await ride(defs, home), home, wayOf(defs, home, true), 250, 20_000, 150);
    console.log(`flight: ${JSON.stringify(trip)}`);
    expect(trip.holes).toBe(0);
  }, 600_000);
});
