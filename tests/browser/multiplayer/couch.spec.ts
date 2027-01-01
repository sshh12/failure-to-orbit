/**
 * Somebody on the pad gets up from their couch, walks a step in the cabin and sits down again, with nothing but keys: what the
 * page shows and what the keys do are those of where they are, and a key held while sitting down does not steer the ship.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import type { Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { settle, waitState } from '../app/menuDriver';
import { arrive, choosesCallsign, inFlight, press, SHOTS, test } from './players';

const SHIP = 'meridian-egret';

const now = (page: Page) =>
  page.evaluate(() => {
    const s = window.__test!.state()!;
    return { station: s.viewer?.station?.station ?? null, stands: s.viewer?.person !== null && s.viewer?.station === null, pitch: s.appliedControls.pitch, view: window.__test!.camera!()?.mode ?? null };
  });
/** The instruments of a place that is no ship. */
const reads = (page: Page) => page.locator('[data-testid="place-reads"]');
const line = (page: Page) => page.locator('[data-testid="use-line"]');

test('CLARA gets up in the cabin of her ship and sits down again by keys, and the key she holds steers nothing', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const clara = await arrive(browser, 'CLARA');
  const { page } = clara;
  await press(page, 'launch');
  await choosesCallsign(clara);
  await waitState(page, 'deploy/vehicle');
  await press(page, `vehicle-${SHIP}`);
  await settle(page, 30);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await settle(page, 30);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await press(page, 'launch-commit');
  await inFlight(clara);

  // In the couch: the ship's instruments, and what F does.
  await expect.poll(async () => (await now(page)).station, { timeout: 30_000 }).not.toBeNull();
  const couch = (await now(page)).station;
  await expect(line(page)).toBeVisible();
  await expect(reads(page)).toBeHidden();
  await settle(page, 60);
  await saveScreenshot(page, SHOTS, 'couch-1-sits');

  // Up.
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).stands, { timeout: 20_000, message: 'she stands' }).toBe(true);
  await expect(reads(page)).toBeVisible();
  await expect(page.locator('.hud .bottom')).toBeHidden();
  await expect.poll(async () => (await now(page)).view).toBe('walk');
  await settle(page, 90);
  await saveScreenshot(page, SHOTS, 'couch-2-stands');

  // Down again, with a key held that pitches a ship.
  await expect(line(page)).toBeVisible();
  await page.keyboard.down('KeyW');
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).station, { timeout: 20_000, message: 'she sits' }).not.toBeNull();
  await expect(reads(page)).toBeHidden();
  for (let i = 0; i < 10; i++) {
    await settle(page, 12);
    expect((await now(page)).pitch, 'the key she held while she sat down').toBe(0);
  }
  await saveScreenshot(page, SHOTS, 'couch-3-sits-again');
  await page.keyboard.up('KeyW');
  await settle(page, 12);
  await page.keyboard.down('KeyW');
  await expect.poll(async () => (await now(page)).pitch, { timeout: 10_000, message: 'pressed anew it steers' }).toBeLessThan(-0.9);
  await page.keyboard.up('KeyW');

  // And once more up, by the same key.
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).stands, { timeout: 20_000, message: 'she stands' }).toBe(true);
  console.log(`couch ${couch}; pictures in out/screens/${SHOTS}`);
  expect(clara.errors).toEqual([]);
});
