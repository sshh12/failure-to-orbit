/** WHO IS UNDER WATCH: a craft that something is about to break, and nobody who comes down as gently as the craft was made for. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { DECK_TOP, floatingHull, hullOf, yardSetup } from '../docking/stacks';
import { onDeck } from '../sim-modules/roads';
import { islandAt, loadLibrary, type Setup, setup } from './helpers';
import { block, Documents, lander, near, siteOn, withTown } from './town';

let lib: DefLibrary;
let yard: Setup;
beforeAll(async () => {
  lib = await loadLibrary();
  yard = yardSetup(lib, { hull: hullOf(1e8) });
});

/** A craft of some kind over the deck of a ship, going `way` against her (her axes, m/s). */
function over(vehicle: string, height: number, way: Vec3): { island: Island; id: string } {
  const island = floatingHull(yard, 2);
  const hull = island.member('hull')!.vessel;
  const v = onDeck(yard, hull, DECK_TOP + height, vehicle, 0, -60);
  v.v = v3.add(v.v, quat.rotate(hull.q, way));
  island.add(v);
  return { island, id: v.id };
}
const watched = (island: Island, id: string): boolean => island.closeToOutcome(id);

describe('over the deck of a ship', () => {
  it('a jet that sinks onto her at four metres a second, as they all do, is flown by hand to the wires', () => {
    for (const height of [0.5, 2, 6]) {
      const { island, id } = over('carrier-jet', height, { x: 0, y: 60, z: -4 });
      expect(watched(island, id), `${height} m up`).toBe(false);
      expect(watched(island, 'hull')).toBe(false);
    }
  });

  it('one that comes down twice as hard is watched, and the ship under it is not', () => {
    const { island, id } = over('carrier-jet', 8, { x: 0, y: 60, z: -8 });
    expect(watched(island, id)).toBe(true);
    expect(watched(island, 'hull')).toBe(false);
  });

  it('one that is two seconds and more away is not watched yet', () => {
    const { island, id } = over('carrier-jet', 30, { x: 0, y: 60, z: -8 });
    expect(watched(island, id)).toBe(false);
  });

  it('a car that is driven on her never is, by the watch of the steps either', () => {
    const { island, id } = over('jeep', 0, { x: 0, y: 12, z: 0 });
    for (let i = 0; i < 240; i++) {
      island.step();
      if (i > 12) expect(island.member(id)!.thresholdWatch, `tick ${i}`).toBe(false);
    }
  });
});

describe('over the ground and beside a wall', () => {
  it.each([[30, true], [6, true], [2, false]])('a lander that falls at %f m/s, a second and a half off the ground: watched %s', (speed, is) => {
    const s = setup(lib);
    const site = siteOn(s, 'moon');
    const island = islandAt(s, 'moon');
    island.add(lander(s, site, 0, 0, 3 + 1.5 * speed, { x: 0, y: 0, z: -speed }));
    island.step();
    expect(watched(island, island.members[0]!.vessel.id)).toBe(is);
  });

  it('one that drifts along over the plain at any speed is not, and one that drifts at a wall is', () => {
    const s = setup(lib);
    const site = siteOn(s, 'moon');
    const w = withTown(s, new Documents(block(site, 14, 0, 2, 3)));
    const going = (x: number, height: number): boolean => {
      const island = islandAt(w, 'moon');
      expect(near(island, 1).accepted).toBe(true);
      island.add(lander(s, site, 0, 0, height, { x, y: 0, z: 0 }));
      island.step();
      return watched(island, island.members[0]!.vessel.id);
    };
    expect(going(-20, 12)).toBe(false);
    expect(going(5, 3)).toBe(true);
    expect(going(0.2, 3)).toBe(false);
  });
});
