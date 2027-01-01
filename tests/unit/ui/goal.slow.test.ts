/** What takes long to come to: a climb with a crew aboard is broken off while Auto or the guide has it, hands come to the lever where there is no way back, and a way is worked out for seconds. */
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { KEYS } from '../../support/headlessThumbs';
import { ThreadWorker } from '../../support/threadWorker';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { AUTO, find, fly, flyInHands, GUIDE, on, orbit, page, row, sees, tap, type Flight } from './goalPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => page.close());

const step = (): string => sees('.gstep');
const seconds = (s: number): Promise<void> => page.frames(s * 30, 1000 / 30);

it.each(['Auto', 'Guide me'])('brings the crew down when the climb is broken off under %s, and says who does it', async (who) => {
  const { game, errors } = await fly(defs, 'fleet-solstice-kestrel');
  const up = (): number => game.snapshot().readouts.verticalSpeed;
  await tap(AUTO);
  await tap(orbit('earth'));
  await tap(on('auto'));
  await seconds(340);
  if (who === 'Guide me') {
    await tap(AUTO);
    await tap('[data-focus="goal-step-other"]');
    await tap(orbit('earth'));
    await tap(on('guide'));
    expect(step()).toContain('GUIDE');
  }
  const before = up();
  await page.key('Backspace', 60);
  await seconds(1);
  expect(step()).toBe('');
  expect(sees(AUTO)).toContain('Take the controls');
  await seconds(60);
  expect(sees(`${GUIDE} .gtitle`)).toBe('Bringing the crew down');
  // (Coasting it would lose about 150 m/s in that time, and on its way to orbit no more.)
  expect(up()).toBeLessThan(before - 220);
  expect(errors).toEqual([]);
  // The ship can be taken back, and a goal given again.
  await tap(AUTO);
  expect(sees(AUTO)).toMatch(/^Auto/);
  game.stop();
}, 120_000);

/** Auto brakes toward the ground. */
async function braking<F extends Flight>(flight: F): Promise<F> {
  const { game } = flight;
  await tap(row('site reach'));
  await tap(on('auto'));
  for (let i = 0; i < 600 && !(step().includes('Braking to land') && game.snapshot().readouts.throttle > 0.3); i++) await seconds(1);
  await seconds(4);
  expect(step()).toMatch(/AUTO +Braking to land/);
  return flight;
}

it('asks a hand at the lever twice where there is no way back, and a key that is held asks once', async () => {
  const flight = await fly(defs, 'qa-powered-descent');
  await tap(AUTO);
  await braking(flight);
  await page.key('KeyZ', 20);
  expect(sees('.toasts')).toContain('Press again to take over.');
  await page.frames(10);
  expect(step()).toMatch(/AUTO +Braking to land/);
  await page.key('ShiftLeft', 6);
  await page.frames(5);
  expect(step()).toContain('You have the ship.');
  flight.game.stop();
}, 120_000);

it('asks a thumb at the lever twice as well', async () => {
  const flight = await flyInHands(defs, 'qa-powered-descent');
  const { t } = flight;
  await t.tap('auto');
  await braking(flight);
  const pull = async (): Promise<void> => {
    t.down(1, 'lever');
    for (let i = 0; i < 10; i++) {
      t.by(1, 0, 6);
      await page.frames(2);
    }
    t.up(1);
    await page.frames(30);
  };
  await pull();
  expect(step()).toMatch(/AUTO +Braking to land/);
  expect(step()).not.toMatch(KEYS);
  expect(sees('.toasts')).toContain('Tap again to take over.');
  await pull();
  expect(step()).toContain('You have the ship.');
  t.game.stop();
}, 120_000);

describe('a way that takes seconds to work out', () => {
  /** Asks for an orbit of the Earth far beyond the Moon, over the Moon. */
  async function far(Worker: unknown): Promise<Flight> {
    vi.stubGlobal('Worker', Worker);
    vi.stubGlobal('crossOriginIsolated', true);
    const flight = await fly(defs, 'qa-powered-descent');
    await tap(AUTO);
    const [, highest] = page.uiRoot.querySelectorAll(`[data-row="body earth orbit"] input`);
    highest!.value = '637000';
    page.send(highest!, 'change');
    await tap(orbit('earth'));
    return flight;
  }
  const way = (): string => sees('.goal-panel');

  it('leaves the picture and the ship going meanwhile, and Auto then flies it', async () => {
    const { game, errors } = await far(ThreadWorker);
    const from = game.snapshot().simUt;
    let frames = 0;
    while (way().includes('Working out the way') && frames < 5000) {
      await sleep(5);
      await page.frames(1, 5);
      frames++;
    }
    expect(way()).toMatch(/About \d+ in \d+.*Climb to orbit/);
    // (Made on the page, it would be there with the frame that began it.)
    expect(frames).toBeGreaterThan(20);
    expect(game.snapshot().simUt).toBeGreaterThan(from + 0.05);
    find(on('auto'))!.click();
    const under = /AUTO +(?!Working)\S/;
    for (let i = 0; i < 5000 && !under.test(step()); i++) {
      await sleep(5);
      await page.frames(1, 5);
    }
    expect(step()).toMatch(under);
    expect(errors).toEqual([]);
    game.stop();
  }, 120_000);

  it('is worked out all the same where the worker for it does not come', async () => {
    const { game } = await far(
      class {
        postMessage(): void {}
        terminate(): void {}
      },
    );
    expect(way()).toContain('Working out the way');
    await seconds(6);
    expect(way()).toMatch(/About \d+ in \d+.*Climb to orbit/);
    game.stop();
  }, 120_000);
});
