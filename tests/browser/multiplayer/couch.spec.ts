/**
 * Somebody walks to a car, sits down at its wheel and gets out again, with nothing but keys: what the page shows and what the keys
 * do are those of where they are, and a key held while sitting down does not drive off.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { settle } from '../app/menuDriver';
import { arrive, launch, SHOTS, test } from './players';

/** People come in here in one row with the cars. */
const FIELD = 'west-field';
const CAR = 'jeeps-west#0';
/** It has a cabin with things in it to use. */
const CREWED = 'solstice-egret';
const ROAD = JSON.parse(fs.readFileSync('data/defs/controls/road.json', 'utf8')) as { channels: { id: string }[] };
const DRIVE = ROAD.channels.findIndex((c) => c.id === 'drive');

const now = (page: Page) =>
  page.evaluate((drive) => {
    const s = window.__test!.state()!;
    const station = s.viewer?.station ?? null;
    return { at: station?.key.craft ?? null, drive: station?.controls.values[drive] ?? null, stands: s.viewer?.person?.mode === 'stand', speed: s.readouts.speedSurface, view: window.__test!.camera!()?.mode ?? null };
  }, DRIVE);
/** The instruments of a place that is no ship, those of a ship, and what F does. */
const reads = (page: Page) => page.locator('[data-testid="place-reads"]');
const ship = (page: Page) => page.locator('.hud .bottom');
const line = (page: Page) => page.locator('[data-testid="use-line"]');

/** Round to the right until the seat is what F does. */
async function turnsToTheSeat(page: Page): Promise<void> {
  await page.keyboard.down('ArrowRight');
  await expect(line(page)).toContainText('Drive', { timeout: 20_000 });
  // (It is offered from a little beyond the edge of the picture on.)
  await page.waitForTimeout(350);
  await page.keyboard.up('ArrowRight');
  await settle(page, 30);
  await expect(line(page)).toContainText('Drive');
}

test('CLARA walks to a car, sits down at its wheel and gets out by keys, and the key she holds drives nothing', async ({ browser }) => {
  const clara = await arrive(browser, 'CLARA');
  const { page } = clara;
  await launch(clara, 0);
  await expect(ship(page)).toBeVisible();

  // From her ship onto her feet.
  expect(await page.evaluate((place) => window.__test!.enter!({ kind: 'place', place }), FIELD)).toMatchObject({ ok: true });
  await expect.poll(async () => (await now(page)).stands, { timeout: 60_000, message: 'she stands in the field' }).toBe(true);
  await expect(reads(page)).toBeVisible();
  await expect(ship(page)).toBeHidden();
  await expect.poll(async () => (await now(page)).view).toBe('walk');
  await settle(page, 120);
  await saveScreenshot(page, SHOTS, 'couch-1-stands');

  // Along the row as far as the first car, and up to its seat.
  await page.keyboard.down('KeyD');
  await expect(line(page)).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(800);
  await page.keyboard.up('KeyD');
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(1800);
  await page.keyboard.up('KeyW');
  await turnsToTheSeat(page);
  await saveScreenshot(page, SHOTS, 'couch-2-at-the-car');

  // In, with a key held that walks here and drives there.
  await page.keyboard.down('KeyW');
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).at, { timeout: 20_000, message: 'she sits' }).toBe(CAR);
  await expect(line(page)).toContainText('Leave');
  for (let i = 0; i < 10; i++) {
    await settle(page, 12);
    expect((await now(page)).drive, 'the key she held while she sat down').toBe(0);
  }
  await saveScreenshot(page, SHOTS, 'couch-3-sits');
  await page.keyboard.up('KeyW');
  await settle(page, 12);
  await page.keyboard.down('KeyW');
  await expect.poll(async () => (await now(page)).drive, { timeout: 10_000, message: 'pressed anew it drives' }).toBeGreaterThan(100);
  await expect.poll(async () => (await now(page)).speed, { timeout: 10_000, message: 'and off she goes' }).toBeGreaterThan(2);
  await page.keyboard.up('KeyW');
  await page.keyboard.down('Space');
  await expect(line(page)).not.toContainText('hold', { timeout: 20_000 });
  await page.keyboard.up('Space');

  // And out, by the same key.
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).stands, { timeout: 20_000, message: 'she stands' }).toBe(true);
  expect((await now(page)).at).toBeNull();
  await expect.poll(async () => (await now(page)).view).toBe('walk');
  await settle(page, 60);
  await saveScreenshot(page, SHOTS, 'couch-4-stands-again');
  expect(clara.errors).toEqual([]);
});

test('in a crewed ship, what F does is written clear of the instruments, from outside and from the couch', async ({ browser }) => {
  const dora = await arrive(browser, 'DORA');
  const { page } = dora;
  await launch(dora, 0, CREWED);
  await settle(page, 60);
  await expect(line(page)).toBeVisible();
  const use = (await line(page).boundingBox())!;
  const speed = (await page.locator('.hud .bottom .speed').boundingBox())!;
  expect(use.y + use.height).toBeLessThanOrEqual(speed.y);
  await saveScreenshot(page, SHOTS, 'couch-0-ship-from-outside');
  // In the cabin the instruments are the panel's own, and the line stands below its displays.
  await page.keyboard.press('KeyV');
  await expect.poll(async () => (await now(page)).view).toBe('cockpit');
  await settle(page, 90);
  await expect(line(page)).toBeVisible();
  expect((await line(page).boundingBox())!.y).toBeGreaterThan(speed.y);
  await saveScreenshot(page, SHOTS, 'couch-0-ship-from-the-couch');
  expect(dora.errors).toEqual([]);
});
