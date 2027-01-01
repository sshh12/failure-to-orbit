/**
 * The whole game on a page without a browser: a craft flown from its pad by the keyboard, practice from the title to a pad and
 * back, what a page says when a frame can no longer be drawn - and the game without any one of its parts, which goes on with
 * what the others do.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGame, SLOTS, type Game } from '@/app/game';
import type { GameSlots } from '@/app/gamePart';
import type { DefLibrary } from '@/core/contracts/defs';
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

/** Opens the page at `query` and plays until the picture at its start is final. */
async function open(query: string, slots: GameSlots = SLOTS): Promise<Played> {
  page = openPage(query);
  const h = await gameDeps(page, defs, query);
  let game: Game | null = null;
  let failed: Error | null = null;
  createGame(h.deps, slots).then(
    (made) => (game = made),
    (e: Error) => (failed = e),
  );
  await page.until(() => game !== null || failed !== null, 100);
  if (failed) throw failed;
  await page.until(() => !game!.loading, 600);
  return Object.assign(h, { game: game! });
}

const without = (...left: (keyof GameSlots)[]): GameSlots => Object.fromEntries(Object.entries(SLOTS).filter(([name]) => !left.includes(name as keyof GameSlots)));
const screen = (h: HeadlessGame): string => (h.menu!.shell.machine.state() as { main: string }).main;

/** From the title to a pad, by the choice that is offered on every screen, and until the craft is the player's. */
async function launch(h: HeadlessGame): Promise<void> {
  for (let i = 0; i < 8 && screen(h) !== 'transit'; i++) {
    await page.key('Enter');
    await page.frames(20);
  }
  expect(await page.until(() => screen(h) === 'flight', 2000)).toBe(true);
}

/** Full power and the first stage, as a player does it; the height gained in the eight seconds after, m: the pad holds it until the engines push. */
async function climb({ game }: Played): Promise<number> {
  const from = game.snapshot().readouts.altitudeAsl;
  // (A key that went down before the craft was there is not meant for it.)
  await page.frames(1);
  await page.key('ShiftLeft', 90);
  await page.key('Space');
  await page.frames(480);
  return game.snapshot().readouts.altitudeAsl - from;
}

describe('the game on its page', () => {
  it('holds the craft on its pad until the picture stands, then flies as the keys say', async () => {
    page = openPage(PAD);
    const h = await gameDeps(page, defs, PAD);
    const game = await Promise.all([createGame(h.deps), page.frames(3)]).then(([g]) => g);
    const start = game.snapshot().ut;
    await page.key('Space');
    expect(game.loading).toBe(true);
    expect(game.snapshot().ut).toBe(start);
    expect(await page.until(() => !game.loading, 200)).toBe(true);

    expect(await climb({ ...h, game })).toBeGreaterThan(20);
    expect(page.uiRoot.written()).toContain('Stages');

    await page.key('Escape');
    const { ut } = game.snapshot();
    await page.frames(30);
    expect(game.snapshot().ut).toBe(ut);
    expect(page.uiRoot.written()).toContain('PAUSED');
    expect(h.errors).toEqual([]);
    game.stop();
  });

  it('leads from the title to a practice pad, and back to the menu', async () => {
    const h = await open('');
    expect(screen(h)).toBe('title');
    await launch(h);
    expect(h.game.hud.visible).toBe(true);
    expect(await climb(h)).toBeGreaterThan(20);

    await page.key('Escape');
    await page.frames(2);
    expect(h.game.hud.visible).toBe(false);
    page.uiRoot.querySelector('[data-focus="fm-leave"]')!.click();
    await page.frames(20);
    expect(screen(h)).toBe('hub');
    expect(h.game.snapshot().activeVesselId).toBeNull();
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it("takes a key for the flight menu or for the flight, never for both: Esc closes it again, and the Space on 'Resume' fires no stage", async () => {
    const h = await open('');
    await launch(h);
    // (A key that went down before the craft was there is not meant for it.)
  await page.frames(1);
  await page.key('ShiftLeft', 90);
    for (const [code, then] of [['Escape', 'flightMenu'], ['Escape', 'flight'], ['Escape', 'flightMenu'], ['Space', 'flight']] as const) {
      await page.key(code);
      await page.frames(2);
      expect(screen(h)).toBe(then);
    }
    await page.frames(240);
    expect(h.game.snapshot().readouts.thrust).toBe(0);
    h.game.stop();
  });

  it('says so and lets go when a frame cannot be drawn', async () => {
    const h = await open(PAD);
    h.game.renderer.render = () => {
      throw new Error('no such buffer');
    };
    await page.frames(30);
    expect(h.stopped!.said.title).toBe('The game stopped');
    expect(h.errors).toEqual(['frame: no such buffer']);
    const { framesDone } = h;
    await page.frames(10);
    expect(h.framesDone).toBe(framesDone);
    h.stopped!.leave();
    expect(page.reloads).toBe(1);
  });
});

describe('the game without one of its parts', () => {
  it.each(['hud', 'goalDesk', 'watching', 'picture', 'begin'] as const)('%s: the craft still flies from its pad', async (left) => {
    const h = await open(PAD, without(left));
    expect(await climb(h)).toBeGreaterThan(20);
    if (left !== 'picture') expect(h.picture.last!.snapshot.readouts.altitudeAsl).toBe(h.game.snapshot().readouts.altitudeAsl);
    expect(page.uiRoot.written().includes('Stages')).toBe(left !== 'hud');
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it('embodiment: nobody is at the controls, and the scripted pilot flies the craft all the same', async () => {
    const h = await open('scenario=lunar-direct&pilot=1', without('embodiment'));
    expect(await page.until(() => h.game.snapshot().milestones.length > 0, 3000)).toBe(true);
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it.each([{ left: ['embodiment'] }, { left: ['hud', 'goalDesk', 'watching'] }] as const)('$left: the menu still leads to a pad', async ({ left }) => {
    const h = await open('', without(...left));
    await launch(h);
    expect(h.game.snapshot().vessels).toHaveLength(1);
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it('picture: the menu still opens its screens, over nothing', async () => {
    const h = await open('', without('picture'));
    await page.key('Enter');
    await page.frames(20);
    expect(screen(h)).toBe('hub');
    expect(page.uiRoot.written()).toContain('Practice');
    expect(h.errors).toEqual([]);
    h.game.stop();
  });

  it('several at once: a session, a picture and the keys', async () => {
    const h = await open(PAD, without('hud', 'goalDesk', 'watching', 'begin'));
    expect(await climb(h)).toBeGreaterThan(20);
    expect(h.picture.drawn.length).toBeGreaterThan(300);
    h.game.stop();
  });
});
