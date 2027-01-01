/**
 * Somebody gets up from behind a wheel, turns round and sits down again, with nothing but keys: what the page shows and what the
 * keys do are those of where they are, and a key held while sitting down does not drive off.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { settle } from '../app/menuDriver';
import { arrive, launch, SHOTS, test } from './players';

const CAR = 'jeeps-east#0';
const ROAD = JSON.parse(fs.readFileSync('data/defs/controls/road.json', 'utf8')) as { channels: { id: string }[] };
const DRIVE = ROAD.channels.findIndex((c) => c.id === 'drive');

const now = (page: Page) =>
  page.evaluate((drive) => {
    const s = window.__test!.state()!;
    const station = s.viewer?.station ?? null;
    return { at: station?.key.craft ?? null, drive: station?.controls.values[drive] ?? null, stands: s.viewer?.person?.mode === 'stand', view: window.__test!.camera!()?.mode ?? null };
  }, DRIVE);
/** The instruments of a place that is no ship, those of a ship, and what F does. */
const reads = (page: Page) => page.locator('[data-testid="place-reads"]');
const ship = (page: Page) => page.locator('.hud .bottom');
const line = (page: Page) => page.locator('[data-testid="use-line"]');

test('CLARA gets up from behind a wheel and sits down again by keys, and the key she holds drives nothing', async ({ browser }) => {
  const clara = await arrive(browser, 'CLARA');
  const { page } = clara;
  await launch(clara, 0);
  await expect(ship(page)).toBeVisible();

  // From her ship to a car on its stand.
  expect(await page.evaluate((craft) => window.__test!.enter!({ kind: 'station', craft }), CAR)).toMatchObject({ ok: true });
  await expect.poll(async () => (await now(page)).at, { timeout: 60_000, message: 'she is at the wheel' }).toBe(CAR);
  await expect(reads(page)).toBeVisible();
  await expect(ship(page)).toBeHidden();
  await expect(line(page)).toContainText('Leave');
  await settle(page, 120);
  await saveScreenshot(page, SHOTS, 'couch-1-sits');

  // Out of it.
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).stands, { timeout: 20_000, message: 'she stands' }).toBe(true);
  expect((await now(page)).at).toBeNull();
  await expect.poll(async () => (await now(page)).view).toBe('walk');

  // Round to the car, until its seat is what F does.
  await page.keyboard.down('ArrowRight');
  await expect(line(page)).toContainText('Drive', { timeout: 20_000 });
  await page.keyboard.up('ArrowRight');
  await settle(page, 60);
  await saveScreenshot(page, SHOTS, 'couch-2-stands');
  await expect(reads(page)).toBeVisible();
  await expect(line(page)).toContainText('Drive');

  // Down again, with a key held that walks here and drives there.
  await page.keyboard.down('KeyW');
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).at, { timeout: 20_000, message: 'she sits' }).toBe(CAR);
  for (let i = 0; i < 10; i++) {
    await settle(page, 12);
    expect((await now(page)).drive, 'the key she held while she sat down').toBe(0);
  }
  await saveScreenshot(page, SHOTS, 'couch-3-sits-again');
  await page.keyboard.up('KeyW');
  await settle(page, 12);
  await page.keyboard.down('KeyW');
  await expect.poll(async () => (await now(page)).drive, { timeout: 10_000, message: 'pressed anew it drives' }).toBeGreaterThan(100);
  await page.keyboard.up('KeyW');

  // And once more out, by the same key.
  await page.keyboard.press('KeyF');
  await expect.poll(async () => (await now(page)).stands, { timeout: 20_000, message: 'she stands' }).toBe(true);
  expect(clara.errors).toEqual([]);
});
