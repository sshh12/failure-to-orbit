/**
 * The picture changes its renderer while the game goes on: from the first, simple one to the full one behind it, back by the
 * player's choice or when it is too much, and on another graphics card when the browser has lost one.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGame, type Game } from '@/app/game';
import type { GameDeps } from '@/app/gamePart';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEVICE_CLASSES, NOTHING_REMEMBERED } from '@/app/device/tier';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { gameDeps, type HeadlessGame } from '../../support/headlessGame';
import { openPage, type HeadlessPage } from '../../support/headlessPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

const PAD = 'scenario=fleet-azimuth-pathfinder';

let defs: DefLibrary;
let page: HeadlessPage;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => page.close());

interface Played extends HeadlessGame {
  game: Game;
}

async function open(query: string, pictures: Partial<GameDeps['picture']> = {}): Promise<Played> {
  page = openPage(query);
  const h = await gameDeps(page, defs, query, {}, pictures);
  let game: Game | null = null;
  let failed: Error | null = null;
  createGame(h.deps).then(
    (made) => (game = made),
    (e: Error) => (failed = e),
  );
  await page.until(() => game !== null || failed !== null, 100);
  if (failed) throw failed;
  await page.until(() => !game!.loading, 600);
  return Object.assign(h, { game: game! });
}
const settings = (h: HeadlessGame) => h.deps.menu!.entry.settings.graphics!;

describe('the simple picture and the full one', () => {
  it('the first picture is the simple one; the full one takes over by itself behind it', async () => {
    const h = await open('', { goesOn: true });
    expect(h.picture.last!.by).toBe('lite');
    expect(settings(h).view().preset).toBe('lite');
    expect(await page.until(() => h.picture.last!.by === 'full', 3000)).toBe(true);
    await page.frames(120);
    // The last frame of the simple one was drawn beside the full one, and none of the full one's is missing after it.
    const lastLite = h.picture.drawn.map((d) => d.by).lastIndexOf('lite');
    expect(h.picture.drawn.slice(lastLite + 1).every((d) => d.by === 'full')).toBe(true);
    expect(h.picture.drawn[lastLite + 1]!.snapshot).toBe(h.picture.drawn[lastLite]!.snapshot);
    expect(settings(h).presets).toEqual(['lite', 'low', 'high']);
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it('no part of the full one starts before the levels this card will have are in force', async () => {
    const h = await open('', { goesOn: true });
    const ofLite = h.picture.started.length;
    expect(await page.until(() => h.picture.last!.by === 'full', 3000)).toBe(true);
    expect(h.picture.startedBeforeLevels).toBe(ofLite);
    expect(h.picture.started.length).toBe(2 * ofLite);
  });

  it('the full one has the craft and the pad of the menu before it is seen, and only then the whole fleet and the other pads', async () => {
    const h = await open('', { goesOn: true });
    const times = (): Record<string, number> => {
      const n: Record<string, number> = {};
      for (const x of h.picture.asked) if (/^(craft|pad) /.test(x)) n[x] = (n[x] ?? 0) + 1;
      return n;
    };
    await page.until(() => document.documentElement.dataset['graphics'] === 'full', 3000);
    const before = times();
    const twice = Object.keys(before).filter((x) => before[x] === 2);
    expect(twice).toEqual([expect.stringMatching(/^craft (?!all)/), expect.stringMatching(/^pad /)]);
    expect(before['craft all']).toBe(1);
    await page.frames(120);
    const all = times();
    expect(Object.keys(all).length).toBeGreaterThan(3);
    for (const what of Object.keys(all)) expect(all[what], what).toBe(2);
    h.game.stop();
  });

  it('the full one stands back while the menu waits for the place the player has chosen, and goes on behind it', async () => {
    const h = await open('', { goesOn: true });
    h.picture.featureMs = 200;
    const begun = h.picture.started.length;
    await page.until(() => h.picture.started.length > begun, 3000);
    h.picture.settled = false;
    await page.key('Enter');
    await page.key('Enter');
    expect(await page.until(() => h.menu!.stageHeld(), 300)).toBe(true);
    // (What has begun to start is not broken off.)
    await page.frames(20);
    const before = h.picture.started.length;
    await page.frames(120);
    expect(h.menu!.stageHeld()).toBe(true);
    expect(h.picture.started.length).toBe(before);
    expect(h.picture.last!.by).toBe('lite');
    h.picture.settled = true;
    expect(await page.until(() => document.documentElement.dataset['graphics'] === 'full', 600)).toBe(true);
    h.game.stop();
  });

  it('the player goes to one and back at any time, without loading the page again', async () => {
    const h = await open('');
    await page.frames(300);
    expect(h.picture.last!.by).toBe('lite');
    let there = false;
    void settings(h).apply({ preset: 'full' }).then(() => (there = true));
    expect(await page.until(() => there, 600)).toBe(true);
    await page.frames(5);
    expect(h.picture.last!.by).toBe('full');
    there = false;
    void settings(h).apply({ preset: 'lite' }).then(() => (there = true));
    expect(await page.until(() => there, 600)).toBe(true);
    await page.frames(5);
    expect(h.picture.last!.by).toBe('lite');
    expect(settings(h).presets).toEqual(['lite', 'full']);
    expect(page.reloads).toBe(0);
    h.game.stop();
  });

  it('the full one goes when it is too much for the card, and the settings say why', async () => {
    const h = await open('', { goesOn: true });
    await page.until(() => h.picture.last!.by === 'full', 3000);
    h.picture.tooSlow = 'full';
    expect(await page.until(() => h.picture.last!.by === 'lite' && settings(h).presets.length === 1, 3000)).toBe(true);
    expect(settings(h).calibration.unavailable).toMatch(/too much/);
    await page.frames(600);
    expect(h.picture.last!.by).toBe('lite');
    h.game.stop();
  });

  it('a card that runs out of memory while both are held, or as the full one fades in, keeps the simple one, and the settings say why', async () => {
    for (const shown of [false, true]) {
      const h = await open('', { goesOn: true });
      const seen = (by: string): boolean => h.picture.drawn.some((d) => d.by === by);
      expect(await page.until(() => (shown ? document.documentElement.dataset['graphics'] === 'full' : seen('full')), 3000)).toBe(true);
      expect(document.documentElement.dataset['graphics']).toBe(shown ? 'full' : 'lite');
      h.picture.runOut();
      expect(await page.until(() => settings(h).view().preset === 'lite' && settings(h).presets.length === 1, 600)).toBe(true);
      await page.frames(300);
      expect(h.picture.last!.by).toBe('lite');
      expect(document.documentElement.dataset['graphics']).toBe('lite');
      expect(settings(h).calibration.unavailable).toMatch(/out of memory/);
      expect(h.stopped).toBeNull();
      h.game.stop();
      page.close();
    }
    page = openPage('');
  });

  it('a full one that fails before anybody has seen it does not stop the game', async () => {
    const h = await open('', { goesOn: true });
    h.picture.drawing = (by) => {
      if (by === 'full') throw new Error('an unseen fault');
    };
    expect(await page.until(() => h.errors.length > 0, 3000)).toBe(true);
    expect(h.errors).toEqual([expect.stringMatching(/unseen fault/)]);
    const { length } = h.picture.drawn;
    await page.frames(120);
    expect(h.picture.drawn.length).toBe(length + 120);
    expect(h.picture.last!.by).toBe('lite');
    expect(settings(h).calibration.unavailable).toMatch(/did not start/);
    expect(h.stopped).toBeNull();
    h.game.stop();
  });

  it('a card the full one was too much for on an earlier visit stays with the simple one, says so, and the player may try again', async () => {
    const h = await open('', { heldBack: true });
    await page.frames(300);
    expect(h.picture.last!.by).toBe('lite');
    expect(settings(h).presets).toEqual(['lite', 'full']);
    expect(settings(h).calibration.unavailable).toMatch(/earlier visit/);
    void settings(h).apply({ preset: 'full' });
    expect(await page.until(() => h.picture.last!.by === 'full', 600)).toBe(true);
    h.game.stop();
  });

  it('a phone too slow for a class, and then for the smallest one too, does not climb back to it', async () => {
    const noted: object[] = [];
    const h = await open('', { best: 'lite', device: { cls: 'P1', budget: DEVICE_CLASSES.P1, why: '' }, visits: { before: { ...NOTHING_REMEMBERED, fell: 'P2' }, note: (found) => void noted.push(found) } });
    h.picture.tooSlow = 'lite';
    await page.frames(25 * 60);
    expect(noted).toContainEqual({ held: false });
    expect(noted.some((n) => 'fell' in n)).toBe(false);
    h.game.stop();
  });

  it('a full one that does not start leaves the simple one on the screen', async () => {
    const h = await open('', { goesOn: true, load: () => Promise.reject(new Error('no such chunk')) });
    expect(await page.until(() => h.errors.length > 0, 600)).toBe(true);
    const { length } = h.picture.drawn;
    await page.frames(30);
    expect(h.picture.drawn.length).toBe(length + 30);
    expect(settings(h).presets).toEqual(['lite']);
    h.game.stop();
  });
});

describe('a graphics card that is lost', () => {
  it('the craft flies on, and the picture is back on another one', async () => {
    const h = await open(PAD);
    await page.key('ShiftLeft', 90);
    await page.key('Space');
    await page.frames(200);
    const { ut } = h.game.snapshot();
    const seen = h.picture.drawn.length;
    h.picture.loseDevice();
    expect(await page.until(() => h.picture.drawn.length > seen + 3, 120)).toBe(true);
    await page.frames(120);
    expect(h.game.snapshot().ut).toBeGreaterThan(ut + 1.5);
    expect(h.game.snapshot().readouts.verticalSpeed).toBeGreaterThan(0);
    expect(h.stopped).toBeNull();
    expect(page.reloads).toBe(0);
    h.game.stop();
  });

  it('lost while the picture goes back to the simple one, the game goes on with one picture', async () => {
    const h = await open('', { goesOn: true });
    await page.until(() => document.documentElement.dataset['graphics'] === 'full', 3000);
    await page.frames(120);
    // (The renderer that is on its way when the card goes takes long to start, and is put away after the other has come.)
    h.picture.featureMs = 300;
    void settings(h).apply({ preset: 'lite' });
    await page.frames(12);
    h.picture.featureMs = 0;
    const seen = h.picture.drawn.length;
    h.picture.loseDevice();
    expect(await page.until(() => h.picture.drawn.length > seen + 3, 120)).toBe(true);
    await page.frames(300);
    expect(h.stopped).toBeNull();
    expect(h.picture.drawn.length).toBeGreaterThan(seen + 300);
    expect(h.picture.last!.by).toBe('lite');
    h.game.stop();
  });

  it('lost again within a minute, the page is loaded anew, and holds less', async () => {
    const h = await open(PAD);
    h.picture.loseDevice();
    const seen = h.picture.drawn.length;
    await page.until(() => h.picture.drawn.length > seen + 3, 120);
    h.picture.loseDevice();
    await page.until(() => page.reloads > 0 || h.stopped !== null, 120);
    expect(page.reloads + (h.stopped ? 1 : 0)).toBe(1);
    h.game.stop();
  });

  it('a browser that gives no other one ends the page as before', async () => {
    const h = await open(PAD);
    h.picture.gives = false;
    h.picture.loseDevice();
    expect(await page.until(() => page.reloads > 0 || h.stopped !== null, 1200)).toBe(true);
    h.game.stop();
  });
});
