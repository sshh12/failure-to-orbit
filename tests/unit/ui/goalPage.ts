/** A flight on a page without a browser, and a finger on what is written there about goals. (A test that uses it gives the page flat ground.) */
import { expect } from 'vitest';
import { createGame, SLOTS, type Game } from '@/app/game';
import { createGoalDesk } from '@/app/goalDesk';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Planner } from '@/session/practiceGoal';
import { gameDeps } from '../../support/headlessGame';
import { openInHands, type Thumbs } from '../../support/headlessThumbs';
import { openPage, type Box, type HeadlessPage } from '../../support/headlessPage';

export interface Flight {
  game: Game;
  page: HeadlessPage;
  errors: string[];
}

export let page: HeadlessPage;

/** The page at an address; `page` is this one from now on. */
export const opens = (query: string, size?: { width: number; height: number }): HeadlessPage => (page = openPage(query, size));

const slotsWith = (planner?: Planner): typeof SLOTS => (planner ? { ...SLOTS, goalDesk: (g) => createGoalDesk(g, { planner }) } : SLOTS);

/** A flight on a page, once its goals can be asked for. */
export async function fly(defs: DefLibrary, scenario: string, { planner, size }: { planner?: Planner; size?: { width: number; height: number } } = {}): Promise<Flight> {
  const query = `scenario=${scenario}`;
  opens(query, size);
  const { deps, errors } = await gameDeps(page, defs, query);
  const [game] = await Promise.all([createGame(deps, slotsWith(planner)), page.frames(3)]);
  expect(await page.until(() => !game.loading && find('.goal-panel') !== null, 4000)).toBe(true);
  await page.frames(5);
  return { game, page, errors };
}

/** The same on a phone, held in the hands; or on a computer whose screen takes fingers as well. */
export async function flyInHands(defs: DefLibrary, scenario: string, size?: { width: number; height: number }, phone = true, planner?: Planner): Promise<Flight & { t: Thumbs }> {
  const opened = await openInHands(defs, `scenario=${scenario}`, size, phone, slotsWith(planner));
  ({ page } = opened);
  expect(await page.until(() => find('.goal-panel') !== null, 4000)).toBe(true);
  await page.frames(5);
  return { game: opened.t.game, page, errors: opened.h.errors, t: opened.t };
}

export const find = (selector: string): Box | null => page.uiRoot.querySelector(selector);

/** What is written there, if it is shown at all. */
export function sees(selector: string): string {
  for (let e = find(selector); e; e = e.parentNode) if (e.hidden) return '';
  return find(selector)?.written() ?? '';
}

/** A finger on a control that is there to be pressed. */
export async function tap(selector: string): Promise<void> {
  // (Pressed again at once, the round button would have been pressed once.)
  if (selector === AUTO) await page.frames(40);
  expect(sees(selector), `${selector} can be pressed`).not.toBe('');
  find(selector)!.click();
  await page.frames(5);
}

/**
 * The same finger comes down so many frames later on what is there by then: in the same place, or `dx` beside it. `still`: what lies
 * where it came down before. (Nothing is laid out on this page.)
 */
export async function tapsAgain(on: Box, after = 10, dx = 0, still: Box | null = null): Promise<void> {
  await page.frames(after);
  Object.assign(document, { elementFromPoint: () => still });
  const at = { clientX: 200 + dx, clientY: 300, pointerType: 'touch', pointerId: 5, timeStamp: page.now(), detail: 1 };
  page.send(on, 'pointerdown', at);
  page.send(on, 'pointerup', at);
  page.send(on, 'click', at);
}

export const AUTO = '.gpilot';
export const row = (id: string): string => `[data-focus="goal-row ${id}"]`;
export const on = (id: string): string => `[data-focus="goal-${id}"]`;
export const orbit = (body: string): string => row(`body ${body} orbit`);
export const GUIDE = '[data-testid="guide"]';
