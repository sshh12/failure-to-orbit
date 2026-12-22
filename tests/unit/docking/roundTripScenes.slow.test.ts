/**
 * AN ISLAND'S STATE IS ITS BYTES, IN THE PACKAGE'S OTHER SCENES (request contact-docking-13; builder 20; the harness and the
 * law: roundTrip.ts). Each scene flown as it is and with its island encoded and decoded before every tick: at every tick
 * the two are the same bytes, to the scene's counted bound. THE SCENES: the shared wreck scenes (wreckScenes.ts: the wreck
 * of tens of outcomes, the pile the weld rule takes, the pile a host welds), a dock and an undock in low orbit, a craft at
 * rest on its pad held by its clamps, lift-off from the pad and a staging (the stack comes down on its pad: a break-up on
 * the ground), splashdowns on the Earth's sea, and the golden flight's touchdown on legs and lift-off from them, by value.
 * Each asserts that it went through what it is there for. `ROUND_TRIP_TABLE=<file>`: one line a scene written there.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { dockUndockScene, flown, flyRoundTrip, lineOf, padScene, SHARED, sharedScene, splashScene, stagingScene, touchdownLiftOffScene } from './roundTrip';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const TIMEOUT = 300_000;

describe('the shared wreck scenes, round-tripped at every tick', () => {
  for (const [name, make, shows] of SHARED) {
    it(name, () => {
      const r = flown(flyRoundTrip(sharedScene(s, name, make)));
      expect(r.differs, lineOf(r)).toBeNull();
      expect(r.events[shows] ?? 0, lineOf(r)).toBeGreaterThan(0);
    }, TIMEOUT);
  }
});

describe('docking, the pad, staging, the sea and the legs, round-tripped at every tick', () => {
  it('a dock and an undock in low orbit', () => {
    const r = flown(flyRoundTrip(dockUndockScene(s)));
    expect(r.differs, lineOf(r)).toBeNull();
    expect(r.events['docked'] ?? 0, lineOf(r)).toBe(1);
    expect(r.events['undocked'] ?? 0, lineOf(r)).toBe(1);
  }, TIMEOUT);

  it('a craft at rest on its pad, held by its clamps', () => {
    const r = flown(flyRoundTrip(padScene(s)));
    expect(r.differs, lineOf(r)).toBeNull();
    expect(r.ticks, lineOf(r)).toBe(1200);
  }, TIMEOUT);

  it('lift-off from the pad and a staging; the stack comes down on its pad', () => {
    const r = flown(flyRoundTrip(stagingScene(s)));
    expect(r.differs, lineOf(r)).toBeNull();
    expect(r.members, lineOf(r)).toBeGreaterThan(1);
    expect(r.events['partDestroyed'] ?? 0, lineOf(r)).toBeGreaterThan(0);
  }, TIMEOUT);

  // At 3 m/s the capsule floats; at 9 m/s it meets the sea over its parts' water tolerances and is destroyed.
  for (const [speed, shows] of [
    [3, 'splash'],
    [9, 'partDestroyed'],
  ] as const) {
    it(`a splashdown at ${speed} m/s`, () => {
      const r = flown(flyRoundTrip(splashScene(s, speed)));
      expect(r.differs, lineOf(r)).toBeNull();
      expect(r.events[shows] ?? 0, lineOf(r)).toBeGreaterThan(0);
    }, TIMEOUT);
  }

  for (const speed of [2.5, 3.8]) {
    it(`a touchdown at ${speed} m/s on legs and a lift-off from them`, () => {
      const r = flown(flyRoundTrip(touchdownLiftOffScene(s, speed)));
      expect(r.differs, lineOf(r)).toBeNull();
      expect(r.events['touchdown'] ?? 0, lineOf(r)).toBeGreaterThan(0);
      expect(r.members, lineOf(r)).toBeGreaterThan(1);
    }, TIMEOUT);
  }
});
