/** Whoever comes back after an hour finds the vehicle where they left it. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math';
import { Car, deck, PARKED, parkedOn, placeOn, slope, SURFACES, SWELL, turning, VEHICLES } from './car';

describe('an hour later', () => {
  it.each(Object.entries(VEHICLES))('%s has not crept down the hill', (_name, v) => {
    const moon = v.g < 5;
    const c = new Car(v, { ground: SURFACES[moon ? 'regolith' : 'concrete']!, floor: slope(moon ? 15 : 17, 3) }).run(30, PARKED);
    const left = v3.clone(c.r);
    c.run(3600, PARKED);
    expect(v3.dist(c.r, left)).toBeLessThan(1e-5);
  });

  it('the heavy cross-country car has not crept down a 31 degree grade', () => {
    const c = new Car(VEHICLES.heavy, { floor: slope(31) }).run(30, PARKED);
    const left = v3.clone(c.r);
    c.run(3600, PARKED);
    expect(v3.dist(c.r, left)).toBeLessThan(1e-5);
  });

  it.each([
    ['rolls', deck],
    ['turns', turning],
  ] as const)('a tractor has not wandered over the deck of a ship that %s', (_what, pose) => {
    const c = parkedOn(pose, VEHICLES.tractor, SURFACES['deck-nonskid']!, 15).run(SWELL, PARKED);
    const left = placeOn(pose, c);
    c.run(40 * SWELL, PARKED);
    expect(v3.dist(placeOn(pose, c), left)).toBeLessThan(0.001);
  });
});
