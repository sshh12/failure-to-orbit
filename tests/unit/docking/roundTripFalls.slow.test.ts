/**
 * AN ISLAND'S STATE IS ITS BYTES, IN THE GROUND'S CONTACTS (builder 20; the harness and the law:
 * roundTrip.ts). Every flight is flown as it is and with its island encoded and decoded before every tick: at every tick
 * the two are the same bytes, from the start to rest (or to the flight's counted bound).
 *
 * THE REQUEST'S CASE: the pile (server-persistence builder 17's scene on a bare island: a lander 10 m over the Moon at rest
 * in the inertial axes, another 20, 22, 26 or 36 m over it). The lower one meets the ground sliding, two of its legs give
 * way by their lateral limit and it slides and comes to rest on what is left of them. UNTIL builder 20 a collapsed leg's pad
 * stood where the legs' module last placed it before the collapse (`legFootLocal(def, l, 1)`: footStowed + (footDeployed -
 * footStowed) x 1, at y -8.600000000000001 m on this lander) while a structure built again - a decoded island - stood it at
 * `footDeployed` (-8.6 m): the island decoded from the bytes of the tick of the collapse stepped to other last bits of the
 * crushed legs' contact force, and of the craft's velocity, attitude, rate, g load and proper acceleration (the first tick:
 * the one after the collapse, +159 at 22 m). The legs' module now places every locked leg's pad at every step, a collapsed
 * one's too (src/sim/modules/legs.ts).
 *
 * THE SWEEP: the hard falls of hardFall.ts - the scenario lander, the lander at touchdown mass and the capsule, from every
 * height of its table on the Moon and at the same impact speeds on the Earth, and the client's own start.
 * `ROUND_TRIP_TABLE=<file>`: one line a flight written there.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { HEIGHTS, type CraftKind } from './hardFall';
import { fallScene, flown, flyRoundTrip, gearOutScene, lineOf, pileScene } from './roundTrip';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const TIMEOUT = 300_000;

describe("the request's case: the pile, a lander sliding on its collapsed legs", () => {
  for (const height of [20, 22, 26, 36]) {
    it(`the upper lander ${height} m over the Moon: the same bytes at every tick, round-tripped or not`, () => {
      const r = flown(flyRoundTrip(pileScene(s, height)));
      expect(r.differs, lineOf(r)).toBeNull();
      // The scene reaches the request's state: a lander resting on a collapsed leg in ground contact.
      expect(r.crushedContact, lineOf(r)).toBeGreaterThan(0);
    }, TIMEOUT);
  }
});

it('an aircraft whose wheels come out over another craft: the same bytes at every tick, round-tripped or not', () => {
  const r = flown(flyRoundTrip(gearOutScene(s)));
  expect(r.differs, lineOf(r)).toBeNull();
  expect(r.events['touchdown'] ?? 0, lineOf(r)).toBeGreaterThan(0);
}, TIMEOUT);

const CRAFTS: readonly CraftKind[] = ['scenario lander', 'touchdown lander', 'capsule'];

for (const body of ['moon', 'earth'] as const) {
  describe(`the hard falls on the ${body}, round-tripped at every tick`, () => {
    for (const craft of CRAFTS) {
      for (const height of HEIGHTS) {
        it(`${craft}, ${height} m`, () => {
          const r = flown(flyRoundTrip(fallScene(s, { body, craft, height })));
          expect(r.differs, lineOf(r)).toBeNull();
          expect(r.events['touchdown'] ?? 0, lineOf(r)).toBeGreaterThan(0);
        }, TIMEOUT);
      }
    }
  });
}

describe("the client's start (the scenario lander's origin at rest over the Moon), round-tripped at every tick", () => {
  for (const height of [30, 225, 1000]) {
    it(`origin ${height} m`, () => {
      const r = flown(flyRoundTrip(fallScene(s, { body: 'moon', craft: 'scenario lander', height, clientStart: true })));
      expect(r.differs, lineOf(r)).toBeNull();
      expect(r.events['touchdown'] ?? 0, lineOf(r)).toBeGreaterThan(0);
    }, TIMEOUT);
  }
});
