/**
 * THE GAME ON A PHONE'S PAGE: the lite renderer's chunk alone is asked for, the ship on the pad can be flown, and the views a
 * pilot changes to are drawn. The device is this computer's with a phone's screen and user agent: what a phone's own GPU says
 * is held by tests/unit/render-lite, under the compatibility rules.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/lite.spec.ts --project=functional
 */
import { devices } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';

test('a phone gets the lite renderer, flies off the pad and looks round', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const asked: string[] = [];
  context.on('request', (r) => asked.push(new URL(r.url()).pathname));
  const page = await context.newPage();
  await page.goto(appUrl('/?scenario=lunar-direct'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 90_000 });
  expect(await page.evaluate(() => document.documentElement.dataset['graphics'])).toBe('lite');
  expect(asked.filter((p) => /fullPicture|render\/core\/renderer/.test(p)), 'the full renderer was not asked for').toEqual([]);
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 40_000 });
  await saveScreenshot(page, 'lite', 'pad');

  const height = (): Promise<number> => page.evaluate(() => window.__test!.state()!.readouts!.altitudeAsl);
  const start = await height();
  await page.evaluate(() => {
    window.__test!.setControls({ throttle: 1 });
    window.__test!.commands!.stage();
  });
  await page.waitForFunction((h) => window.__test!.state()!.readouts!.altitudeAsl > h + 50, start, { timeout: 30_000 });
  await saveScreenshot(page, 'lite', 'launch');

  for (const view of ['cockpit', 'map', 'chase'] as const) {
    await page.evaluate((v) => window.__test!.setView(v), view);
    const before = await page.evaluate(() => window.__app!.frames());
    await page.waitForFunction((n) => window.__app!.frames() > n + 60, before, { timeout: 30_000 });
    await saveScreenshot(page, 'lite', view);
  }
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});
