/**
 * GUIDE ME, all the way: somebody who does nothing but what the card says, with the keys it shows and with the hands of a beginner, brings a
 * ship from its pad into orbit, whatever they are late with, and one from its orbit down to the ground.
 */
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { createHandPlaces } from '@/app/handPlace';
import { keyNames, type ControlNames } from '@/input';
import { keyCap } from '@/input/labels';
import type { Scheme } from '@/input/schemes';
import { under } from '../app/page';
import { Fingers, HANDS } from '../pilot/novice';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { AUTO, find, fly, GUIDE, on, orbit, page, row, sees, tap, type Flight } from './goalPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

const FRAME = 1 / 30;
/** A key whose card is still there after so long is pressed again, s. */
const AGAIN = 6;

let defs: DefLibrary;
let scheme: Scheme;
let names: ControlNames;
beforeAll(async () => {
  defs = await loadLibrary();
  scheme = createHandPlaces(defs).craft;
  names = keyNames(scheme);
});
afterEach(() => page.close());

interface Shown {
  verb: string;
  code: string;
  button: boolean;
}

/** The key on the card. */
function shown(): Shown | null {
  const cap = sees(`${GUIDE} .gkeys .kbd`);
  if (cap === '') return null;
  const codes = scheme.modes.flatMap((m) => [...m.acts.flatMap((a) => [a.key, ...a.ring.map(([code]) => code)]), ...m.binds.flatMap((b) => b.keys.map(([code]) => code))]);
  const code = codes.find((c) => c !== null && keyCap(c) === cap)!;
  return { verb: sees(`${GUIDE} .gkeys`).split(' ')[0]!, code, button: 'press' in under(names, cap) };
}

/** Does what the card says until something is so, for `seconds` at the most. */
async function follow(hand: keyof typeof HANDS, seconds: number, until: () => boolean): Promise<boolean> {
  const fingers = new Fingers<Shown>(HANDS[hand], 1);
  let [down, last]: [string | null, number] = [null, -Infinity];
  for (let t = 0; t < seconds && !until(); t += FRAME) {
    const key = shown();
    const doing = fingers.at(key ? `${sees(`${GUIDE} .gtitle`).replace(/\d+/g, '')} ${key.verb} ${key.code}` : '', key, key !== null && !key.button, t);
    if (doing?.act.button && (doing.first || t - last > AGAIN)) {
      last = t;
      page.hold(doing.act.code, true);
      page.hold(doing.act.code, false);
    }
    const holds = doing && !doing.act.button && (doing.act.verb === 'Hold' || fingers.tapping(t)) ? doing.act.code : null;
    if (holds !== down) {
      if (down) page.hold(down, false);
      if (holds) page.hold(holds, true);
      down = holds;
    }
    const skip = '[data-focus="goal-step-skip"]';
    if (sees(skip) !== '') find(skip)!.click();
    await page.frames(1, FRAME * 1000);
  }
  return until();
}

const inOrbit = ({ game }: Flight) => (): boolean => {
  const { periapsisAltitude, throttle } = game.snapshot().readouts;
  return periapsisAltitude > 150_000 && throttle === 0;
};

it.each(['slow', 'rough'] as const)('leads %s hands from the pad to orbit', async (hand) => {
  const flight = await fly(defs, 'fleet-azimuth-pathfinder');
  await tap(AUTO);
  await tap(orbit('earth'));
  await tap(on('guide'));
  expect(await follow(hand, 900, () => inOrbit(flight)() || sees(GUIDE).includes('The way is lost'))).toBe(true);
  expect(sees(GUIDE)).not.toContain('The way is lost');
  expect(find('.gstep')!.written()).toContain('GUIDE');
  expect(flight.errors).toEqual([]);
}, 300_000);

it('has slow hands bring a heavy ship about in orbit within two minutes, and then skips what there is to wait for', async () => {
  const flight = await fly(defs, 'qa-lunar-orbit');
  await tap(AUTO);
  await tap(row('site reach'));
  await tap(on('guide'));
  const from = flight.game.snapshot().simUt;
  expect(await follow('slow', 120, () => flight.game.snapshot().simUt - from > 1800)).toBe(true);
  expect(flight.errors).toEqual([]);
}, 300_000);

it('leads slow hands down to the ground, and has Auto catch the ship where a hand is too slow for the last of it', async () => {
  const flight = await fly(defs, 'qa-powered-descent');
  await tap(AUTO);
  await tap(row('site reach'));
  await tap(on('guide'));
  const own = flight.game.snapshot().activeVesselId;
  const height = (): number => flight.game.snapshot().readouts.altitudeRadar;
  let byHand = Infinity;
  const down = (): boolean => {
    if (sees('.gstep').includes('GUIDE')) byHand = Math.min(byHand, height());
    const s = flight.game.snapshot();
    return s.activeVesselId !== own || s.vessels.find((v) => v.id === own)?.situation === 'landed';
  };
  expect(await follow('slow', 1800, down)).toBe(true);
  expect(flight.game.snapshot().vessels.find((v) => v.id === own)?.situation).toBe('landed');
  expect(byHand).toBeLessThan(2000);
  expect(flight.errors).toEqual([]);
}, 900_000);
