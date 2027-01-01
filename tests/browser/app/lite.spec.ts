/**
 * THE GAME ON A PHONE'S PAGE: the lite renderer's chunk alone is asked for, the ship on the pad can be flown, and the views a
 * pilot changes to are drawn. The device is this computer's with a phone's screen and user agent: what a phone's own GPU says
 * is held by tests/unit/render-lite, under the compatibility rules.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/lite.spec.ts --project=functional
 */
import { devices } from '@playwright/test';
import { hooks, heroSettled } from './menuDriver';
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
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 40_000 });
  await saveScreenshot(page, 'lite', 'pad');
  // (By its chunk in a build, by its files from a development server.)
  expect(asked.filter((p) => /fullPicture|render\/core\/(index|renderer)/.test(p)), 'the full renderer was not asked for').toEqual([]);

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

test('a computer with an adapter of the compatibility mode only plays with the lite renderer', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const ask = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = (o?: GPURequestAdapterOptions) => ((o as { featureLevel?: string } | undefined)?.featureLevel === 'compatibility' ? ask(o) : Promise.resolve(null));
  });
  const page = await context.newPage();
  await page.goto(appUrl('/?scenario=lunar-direct'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 90_000 });
  expect(await page.evaluate(() => document.documentElement.dataset['graphics'])).toBe('lite');
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 40_000 });
  for (const view of ['cockpit', 'map', 'chase'] as const) {
    await page.evaluate((v) => window.__test!.setView(v), view);
    const before = await page.evaluate(() => window.__app!.frames());
    await page.waitForFunction((n) => window.__app!.frames() > n + 120, before, { timeout: 30_000 });
    await saveScreenshot(page, 'lite', `compatibility-${view}`);
  }
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

test('a tap on the title opens the menu, whole on the phone\'s screen', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.getByTestId('begin').waitFor({ state: 'visible', timeout: 60_000 });
  // (The words let a tap through to the page behind them: anywhere will do.)
  await page.getByTestId('begin').tap({ force: true });
  // (The menu is there before the program, and the program's hooks with it.)
  await page.waitForFunction(() => window.__menu !== undefined && (window.__menu.hooks() as { state?: string }).state !== 'title', undefined, { timeout: 60_000 });
  await heroSettled(page);
  await saveScreenshot(page, 'lite', 'menu');
  expect((await hooks(page)).modal).toBeNull();
  await expect(page.locator('.sh-small-window')).toBeHidden();
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});
