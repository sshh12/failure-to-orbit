/** What stands on wheels stays where it was left: on a hill, on a ship in a swell, and with the brakes off where it is nearly level. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math';
import { Car, deck, PARKED, parkedOn, placeOn, slope, SURFACES, SWELL, turning, VEHICLES, type Vehicle } from './car';

const all = Object.entries(VEHICLES);
const moon = (v: Vehicle): boolean => v.g < 5;
const home = (v: Vehicle) => SURFACES[moon(v) ? 'regolith' : 'concrete']!;
const moved = (c: Car, from: { x: number; y: number; z: number }): number => v3.dist(c.r, from);

describe('a parked vehicle', () => {
  it.each(all)('%s stands level on its springs, at the height it was made for', (_name, v) => {
    const c = new Car(v, { ground: home(v) }).run(20, PARKED);
    expect(c.r.z).toBeCloseTo(v.comHeight, 2);
    expect(c.lean).toBeLessThan(1.5);
    expect(c.load / (v.mass * v.g)).toBeCloseTo(1, 3);
  });

  it.each(all)('%s stays within a millimetre for a minute on a steep hill, whichever way it points', (_name, v) => {
    const steep = moon(v) ? 15 : 17;
    for (const floor of [slope(steep), slope(-steep), slope(0, steep)]) {
      const c = new Car(v, { ground: home(v), floor }).run(20, PARKED);
      const left = v3.clone(c.r);
      c.run(60, PARKED);
      expect(moved(c, left)).toBeLessThan(0.001);
      expect(v3.len(c.v)).toBeLessThan(1e-6);
    }
  });

  it('the heavy cross-country car holds a 31 degree grade', () => {
    const c = new Car(VEHICLES.heavy, { floor: slope(31) }).run(10, PARKED);
    const left = v3.clone(c.r);
    c.run(60, PARKED);
    expect(moved(c, left)).toBeLessThan(0.001);
  });

  it.each(all)('%s stands with its brakes off where the ground is nearly level', (_name, v) => {
    const c = new Car(v, { ground: home(v), floor: slope(0.4) }).run(10, {});
    const left = v3.clone(c.r);
    c.run(60, {});
    expect(moved(c, left)).toBeLessThan(0.001);
  });

  it.each(['light', 'truck', 'tractor'] as const)('%s stays within a millimetre on the deck of a ship that rolls, and of one that turns', (name) => {
    for (const pose of [deck, turning]) {
      const c = parkedOn(pose, VEHICLES[name], SURFACES['deck-nonskid']!, 15).run(SWELL, PARKED);
      const left = placeOn(pose, c);
      c.run(SWELL, PARKED);
      expect(v3.dist(placeOn(pose, c), left)).toBeLessThan(0.001);
    }
  });
});
