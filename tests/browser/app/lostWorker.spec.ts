/**
 * A LINE THAT LOSES THE FILES OF ALL WORKERS AT FIRST: the game comes up all the same, with its ground, its ship and its cabin.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/lostWorker.spec.ts --project=functional
 */
import { devices } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';

/** From the first time a file is asked for, ms: every worker that wants it by then has lost it. */
const LOST_MS = 600;

test('a phone that lost the file of every worker still has ground, ship and cabin', async ({ browser }) => {
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const since = new Map<string, number>();
  const lost: string[] = [];
  // (As a build names them, and as the development server does.)
  await context.route(/\/\w*[wW]orker(-[\w-]+\.js|\.ts\?worker_file)/, (route) => {
    const file = new URL(route.request().url()).pathname;
    if (!since.has(file)) since.set(file, Date.now());
    if (Date.now() - since.get(file)! > LOST_MS) return route.continue();
    lost.push(file);
    return route.abort('connectionfailed');
  });
  const page = await context.newPage();
  await page.goto(appUrl('/?scenario=lunar-direct'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 90_000 });
  await page.evaluate(() => window.__test!.setView('cockpit'));
  // (The ground's, the ships' and the cabin's, which is asked for when the camera is inside.)
  for (const name of ['worker', 'modelWorker', 'cabinWorker']) await expect.poll(() => lost.some((f) => new RegExp(`/${name}[-.]`).test(f)), `${name} was lost`).toBe(true);
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 40_000 });
  await page.evaluate(() => window.__test!.waitFrames(30));
  await saveScreenshot(page, 'lite', 'lost-workers');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});
