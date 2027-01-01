/** A phone held upright while Auto flies: what flies by hand leaves the glass, and is all back in the frame in which Auto has the ship no longer. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import type { Thumbs } from '../../support/headlessThumbs';
import type { Box } from '../../support/headlessPage';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { find, flyInHands, on, orbit, page, row, sees, tap } from './goalPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => page.close());

const PAD = 'fleet-azimuth-pathfinder';
const LANDER = 'fleet-egret-lunar';
const DESCENT = 'qa-powered-descent';
const UPRIGHT = { width: 393, height: 852 };
const HANDS = ['stick', 'lever', 'main', 'steady', 'a', 'b'];

const glass = (t: Thumbs): string[] => t.glass.querySelectorAll('.g-c').map((e) => e.getAttribute('data-slot')!).sort();
const step = (): string => sees('.gstep');
const flies = (): boolean => /AUTO/.test(step());

/** A lander that comes down seven kilometres up. */
function low(): DefLibrary {
  const s = defs.scenarios[DESCENT]!;
  if (s.start?.kind !== 'state') throw new Error('the descent starts from a state');
  const up = v3.normalize(v3.fromTuple(s.start.r));
  const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  const start = { ...s.start, r: v3.toTuple(v3.scale(up, 1_744_400)), v: v3.toTuple(v3.add(v3.scale(up, -50), v3.scale(east, 25))) };
  return { ...defs, scenarios: { ...defs.scenarios, [DESCENT]: { ...s, start } } };
}

/** The phone is held another way. */
function turn(width: number, height: number): void {
  page.uiRoot.size = { width, height };
  Object.assign(window, { innerWidth: width, innerHeight: height });
  page.send(window as unknown as Box, 'resize');
}

/** The first touch of a screen that keys were used with brings the glass. */
async function touched(t: Thumbs): Promise<void> {
  t.down(1, { x: 200, y: 300 });
  await page.frames(2);
  t.up(1);
  await page.frames(3);
}

/** The map so near that there is ground all over the glass. */
async function closeIn(t: Thumbs): Promise<void> {
  for (let i = 0; i < 12; i++) {
    t.down(1, { x: 180, y: 420 }).down(2, { x: 210, y: 420 });
    await page.frames(1);
    for (let k = 1; k <= 10; k++) {
      t.by(1, -15, 0).by(2, 15, 0);
      await page.frames(1);
    }
    t.up(1).up(2);
    await page.frames(2);
  }
}

/** Two taps, the second finger down so many frames after the first; and time enough to see what becomes of them. */
async function twice(t: Thumbs, at: { x: number; y: number }, apart: number, ms = 1000 / 60): Promise<void> {
  t.down(1, at);
  await page.frames(1, ms);
  t.up(1);
  if (apart > 1) await page.frames(apart - 1, ms);
  t.down(2, at);
  await page.frames(1, ms);
  t.up(2);
  await page.frames(120);
}

/** On the pad, with Auto told to fly to orbit; what the glass had before. */
async function toOrbit(size = UPRIGHT, phone = true): Promise<{ t: Thumbs; before: string[]; errors: string[] }> {
  const { t, errors } = await flyInHands(defs, PAD, size, phone);
  if (!phone) await touched(t);
  const before = glass(t);
  expect(before).toEqual(expect.arrayContaining(HANDS));
  await t.tap('auto');
  await tap(orbit('earth'));
  await tap(on('auto'));
  expect(flies()).toBe(true);
  return { t, before, errors };
}

/** For so many frames: whenever Auto does not fly, everything is there. */
async function watched(t: Thumbs, before: readonly string[], frames: number): Promise<void> {
  for (let i = 0; i < frames; i++) {
    await page.frames(1);
    if (!flies()) expect(glass(t), step()).toEqual(expect.arrayContaining([...before]));
  }
}

describe('Auto flies a phone that is held upright', () => {
  it('with one large button that gives the ship back, and Abort', async () => {
    const { t, before, errors } = await toOrbit();
    expect(glass(t).filter((s) => HANDS.includes(s))).toEqual([]);
    expect(glass(t)).toEqual(expect.arrayContaining(['auto', 'd', 'map', 'menu', 'strip']));
    // (Over the picture it would hide the ship that it is there to save the crew of.)
    expect(t.control('d')!.y).toBeLessThan(t.control('strip')!.y);
    const button = t.glass.querySelector('[data-slot="auto"]')!;
    expect(button.textContent).toBe('Take over');
    expect(Math.min(...[button.style['width'], button.style['height']].map((x) => Number.parseFloat(x!)))).toBeGreaterThanOrEqual(44);
    expect(await page.until(() => t.readouts.altitudeAsl > 250, 4000)).toBe(true);

    // Pressed twice in a hurry: the ship is the player's, and the second tap has fired nothing.
    const at = t.control('auto')!;
    const { nextStage } = t.game.snapshot().staging;
    await t.tap(at);
    expect(glass(t)).toEqual(before);
    await t.tap(at);
    await page.frames(30);
    expect(flies()).toBe(false);
    expect(glass(t)).toEqual(before);
    expect(t.game.snapshot().staging.nextStage).toBe(nextStage);
    expect(errors).toEqual([]);
    t.game.stop();
  });

  it.each([[1, 1000 / 60], [1, 80], [2, 1000 / 60], [12, 1000 / 60]])('a second tap undoes nothing, %i frames of %d ms after the first', async (apart, ms) => {
    const { t } = await toOrbit();
    expect(await page.until(() => t.readouts.altitudeAsl > 250, 4000)).toBe(true);
    await twice(t, t.control('auto')!, apart, ms);
    expect(flies(), 'taken').toBe(false);
    await twice(t, t.control('auto')!, apart, ms);
    expect(flies(), 'given back').toBe(true);
    // Held across, where Auto shares the ship from the start.
    turn(852, 393);
    await page.frames(40);
    await twice(t, t.control('auto')!, apart, ms);
    expect(flies(), 'taken, across').toBe(false);
    await twice(t, t.control('auto')!, apart, ms);
    expect(flies(), 'given back, across').toBe(true);
    t.game.stop();
  });

  it.each([4, 12, 30])('on the map a second tap is none on the ground that lies under the button, %i frames after the first', async (apart) => {
    const { t } = await flyInHands(defs, LANDER, UPRIGHT);
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    await t.tap('map');
    await page.frames(120);
    await closeIn(t);
    await twice(t, t.control('auto')!, apart);
    expect(flies()).toBe(false);
    expect(sees('.goal-panel')).toBe('');
    t.game.stop();
  });

  it('but a tap elsewhere on the map right after it is one on the map', async () => {
    const { t } = await flyInHands(defs, LANDER, UPRIGHT);
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    await t.tap('map');
    await page.frames(120);
    await closeIn(t);
    await t.tap('auto');
    expect(flies()).toBe(false);
    await t.tap({ x: 195, y: 330 });
    await page.frames(60);
    expect(sees('.goal-panel')).toContain('Where to?');
    t.game.stop();
  });

  it('nor is anything lost on a phone held across, where that button stands elsewhere than the one that gave the ship to Auto', async () => {
    const { t } = await flyInHands(defs, PAD, { width: 852, height: 393 });
    await t.tap('auto');
    await tap(orbit('earth'));
    await page.frames(40);
    find(on('auto'))!.click();
    await page.frames(4);
    expect(flies()).toBe(true);
    await t.tap('auto');
    await page.frames(30);
    expect(flies()).toBe(false);
    t.game.stop();
  });

  it('and the question where to stays open when Auto was tapped twice', async () => {
    const { t } = await flyInHands(defs, PAD, UPRIGHT);
    await twice(t, t.control('auto')!, 8);
    expect(sees('.goal-panel')).toContain('Where to?');
    t.game.stop();
  });

  it('and goes on when Auto was tapped twice to begin with', async () => {
    const { t } = await flyInHands(defs, PAD, UPRIGHT);
    await t.tap('auto');
    await tap(orbit('earth'));
    find(on('auto'))!.click();
    await page.frames(4);
    // (Take over stands where the finger was.)
    await t.tap('auto');
    await page.frames(30);
    expect(flies()).toBe(true);
    t.game.stop();
  });

  it('and it is all back when the ship is taken by an abort', async () => {
    const { t, before } = await toOrbit();
    expect(await page.until(() => t.readouts.altitudeAsl > 250, 4000)).toBe(true);
    await t.tap('d');
    // (One tap does nothing but say so.)
    expect(flies()).toBe(true);
    expect(page.uiRoot.written()).toContain('Hold Abort down, or tap it twice');
    await t.tap('d');
    await watched(t, before.filter((s) => s !== 'd' && s !== 'main'), 120);
    expect(flies()).toBe(false);
    t.game.stop();
  });

  it('also after the page has slept, whatever became of the flight meanwhile', async () => {
    const { t, before } = await toOrbit();
    await page.frames(60);
    await page.frames(1, 15 * 60_000);
    await watched(t, before.filter((s) => s !== 'd' && s !== 'main'), 60);
    if (flies()) await t.tap('auto');
    await watched(t, before.filter((s) => s !== 'd' && s !== 'main'), 10);
    expect(flies()).toBe(false);
    expect(t.control('stick')).not.toBeNull();
    t.game.stop();
  });

  it('while hands and Auto share the ship nothing is taken from the hands', async () => {
    const { t, before } = await toOrbit({ width: 852, height: 393 });
    // Held across there is room for it all.
    expect(glass(t)).toEqual(before);
    expect(await page.until(() => t.readouts.altitudeAsl > 2000, 6000)).toBe(true);
    t.down(1, 'stick').by(1, 24, 0);
    await page.frames(30);
    turn(393, 852);
    await page.frames(5);
    expect(glass(t)).toEqual(expect.arrayContaining(HANDS));
    t.up(1);
    await page.frames(60);
    expect(glass(t)).toEqual(expect.arrayContaining(HANDS));
    // Let go of for good, and either Auto has it all again or the player does.
    await page.frames(9 * 60);
    expect(glass(t).includes('stick')).toBe(!flies());
    t.game.stop();
  });

  it('on the way to a goal, which leaves the hands what they took until it needs it', async () => {
    const { t } = await flyInHands(defs, LANDER, UPRIGHT);
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    await page.frames(10);
    expect(flies()).toBe(true);
    expect(glass(t)).not.toContain('stick');
    turn(852, 393);
    await page.frames(5);
    t.down(1, 'stick').by(1, 24, 0);
    await page.frames(10);
    t.up(1);
    turn(393, 852);
    await page.frames(15 * 60);
    expect(glass(t), step()).toEqual(expect.arrayContaining(HANDS));
    t.game.stop();
  });

  it('in a landing it asks whether that is meant, and takes a second tap in the same place for a yes', async () => {
    const { t } = await flyInHands(low(), DESCENT, UPRIGHT);
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    expect(await page.until(() => /AUTO (Braking to land|Setting down)/.test(step()), 3000), step()).toBe(true);
    await page.frames(60);
    expect(glass(t)).not.toContain('stick');
    const at = t.control('auto')!;
    await t.tap(at);
    expect(page.uiRoot.written()).toContain('Tap again to take over');
    expect(flies()).toBe(true);
    await page.frames(60);
    await t.tap(at);
    await page.frames(30);
    expect(flies()).toBe(false);
    expect(glass(t)).toEqual(expect.arrayContaining(HANDS));
    t.game.stop();
  });

  it('in a landing two taps that come in frames that follow each other are a yes as well', async () => {
    const { t } = await flyInHands(low(), DESCENT, UPRIGHT);
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    expect(await page.until(() => /AUTO (Braking to land|Setting down)/.test(step()), 3000), step()).toBe(true);
    await page.frames(60);
    await twice(t, t.control('auto')!, 1);
    expect(flies()).toBe(false);
    t.game.stop();
  });

  it('the first tap on Auto counts, also on a glass that was away while Auto let go', async () => {
    const { t } = await toOrbit(UPRIGHT, false);
    expect(await page.until(() => t.readouts.altitudeAsl > 250, 4000)).toBe(true);
    // A key takes the ship.
    page.send(window as unknown as Box, 'keydown', { code: 'F4', key: 'F4' });
    page.send(window as unknown as Box, 'keyup', { code: 'F4', key: 'F4' });
    await page.frames(300);
    expect(flies()).toBe(false);
    await touched(t);
    await t.tap('auto');
    await page.frames(10);
    expect(flies(), step()).toBe(true);
    // The same key gives it back, and the first tap takes it.
    await page.frames(60);
    await t.tap('auto');
    await page.frames(60);
    expect(flies()).toBe(false);
    page.send(window as unknown as Box, 'keydown', { code: 'F4', key: 'F4' });
    page.send(window as unknown as Box, 'keyup', { code: 'F4', key: 'F4' });
    await page.frames(300);
    expect(flies(), step()).toBe(true);
    await touched(t);
    await t.tap('auto');
    await page.frames(10);
    expect(flies(), step()).toBe(false);
    t.game.stop();
  });

  it('the sheet that asks where to stays where it is while the keyboard is open', async () => {
    const { t } = await flyInHands(defs, PAD, { width: 800, height: 1220 });
    await t.tap('auto');
    const form = (): string | null => find('.goal')!.getAttribute('data-form');
    expect(form()).toBe('tall');
    find('.goal-km input')!.focus();
    turn(800, 780);
    expect(form()).toBe('tall');
    // Turned over with the keyboard open, and back.
    turn(1220, 430);
    expect(form()).toBe('desk');
    turn(800, 780);
    expect(form()).toBe('tall');
    t.game.stop();
  });

  it('nor does it on a phone held across, whose own bar comes back with the keyboard', async () => {
    const { t } = await flyInHands(defs, PAD, { width: 852, height: 393 });
    await t.tap('auto');
    find('.goal-km input')!.focus();
    turn(804, 180);
    expect(find('.goal')!.getAttribute('data-form')).toBe('wide');
    t.game.stop();
  });

  it('nothing is taken from under a finger', async () => {
    const { t, errors } = await flyInHands(defs, PAD, UPRIGHT);
    await t.tap('auto');
    await tap(orbit('earth'));
    t.down(1, 'lever');
    await page.frames(2);
    await tap(on('auto'));
    await page.frames(10);
    expect(glass(t)).toContain('lever');
    t.up(1);
    await page.frames(10);
    if (flies()) expect(glass(t)).not.toContain('lever');
    expect(errors).toEqual([]);
    t.game.stop();
  });
});
