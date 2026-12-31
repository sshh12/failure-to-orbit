/**
 * THE PICTURE COMES, CHANGES AND COMES BACK, in real Chrome: a phone gets in and flies; the page's first, simple picture gives way
 * to the full one while the game goes on; and a graphics card that is lost in flight is got over on the page, within two seconds.
 * The device is this computer's: a phone is its screen, its touch and its user agent. The page is the built one.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/gate/picture.spec.ts --project=functional
 */
import { devices, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import { buildClientInMemory, serveBuild, type BuiltClient } from './builtPage';

interface Watched {
  /** Every device the page was given. */
  devices: GPUDevice[];
  /** The display's frames, and when the renderer on the screen became another one, on the page's clock, ms. */
  frames: number[];
  changes: { to: string; at: number }[];
}

let built: BuiltClient;
test.beforeAll(async () => {
  built = await buildClientInMemory(path.resolve(import.meta.dirname, '..', '..', '..'));
});

/** From the page's first moment on: its graphics devices, its frames, and which renderer is on the screen. */
const watched = async (context: BrowserContext): Promise<void> => {
  await serveBuild(context, built, new URL(appUrl('/')).origin);
  await context.addInitScript(() => {
    const w: Watched = { devices: [], frames: [], changes: [] };
    (window as unknown as { __watched: Watched }).__watched = w;
    const ask = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (d) {
      const device = await ask.call(this, d);
      w.devices.push(device);
      return device;
    };
    const tick = (at: number): void => {
      w.frames.push(at);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    new MutationObserver(() => {
      const to = document.documentElement.dataset['graphics'] ?? '';
      if (w.changes[w.changes.length - 1]?.to !== to) w.changes.push({ to, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-graphics'] });
  });
};
/** How long each step of the renderers' changes took, for the log. */
const steps = (page: Page): Promise<string> => page.evaluate(() => performance.getEntriesByType('measure').filter((m) => m.name.startsWith('app.picture.')).map((m) => `${m.name.slice(12)} ${(m.duration / 1000).toFixed(2)} s`).join('; '));
const height = (page: Page): Promise<number> => page.evaluate(() => window.__test!.state()!.readouts!.altitudeAsl);
const flying = async (page: Page): Promise<void> => {
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 180_000 });
  const start = await height(page);
  await page.evaluate(() => {
    window.__test!.setControls({ throttle: 1 });
    window.__test!.commands!.stage();
  });
  await page.waitForFunction((h) => window.__test!.state()!.readouts!.altitudeAsl > h + 50, start, { timeout: 30_000 });
};

test('a phone gets in with the simple picture, drawn every second frame of its display, and flies', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  await watched(context);
  const page = await context.newPage();
  await page.goto(appUrl('/?scenario=lunar-direct'));
  await flying(page);
  expect(await page.evaluate(() => [window.__ftoGate!.report.result, document.documentElement.dataset['graphics']])).toEqual(['lite', 'lite']);
  const share = await page.evaluate(async () => {
    const w = (window as unknown as { __watched: Watched }).__watched;
    const [drawn, shown] = [window.__app!.frames(), w.frames.length];
    await new Promise((r) => setTimeout(r, 3000));
    return (window.__app!.frames() - drawn) / (w.frames.length - shown);
  });
  expect(share).toBeGreaterThan(0.4);
  expect(share).toBeLessThan(0.6);
  await saveScreenshot(page, 'gate', 'phone-flies');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

test('the full picture takes over behind the menu without a stutter as it fades in, and the player goes back and forth', async ({ browser }) => {
  test.setTimeout(400_000);
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await watched(context);
  const page = await context.newPage();
  await page.goto(appUrl('/?mute=1'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 90_000 });
  expect(await page.evaluate(() => document.documentElement.dataset['graphics'])).toBe('lite');
  const ready = await page.evaluate(() => performance.now());
  await page.waitForFunction(() => document.documentElement.dataset['graphics'] === 'full', undefined, { timeout: 150_000 });
  await page.waitForTimeout(3000);
  await saveScreenshot(page, 'gate', 'picture-full');
  const told = await page.evaluate((from) => {
    const { frames, changes } = (window as unknown as { __watched: Watched }).__watched;
    const at = changes.find((c) => c.to === 'full')!.at;
    const longest = (from: number, to: number): number => {
      const inside = frames.filter((t) => t >= from && t <= to);
      return Math.max(...inside.slice(1).map((t, i) => t - inside[i]!));
    };
    return { fade: longest(at - 50, at + 700), behind: longest(at - 20_000, at), made: longest(from, at), at };
  }, ready);
  console.log(`[picture] lite to full at ${(told.at / 1000).toFixed(1)} s of the page; longest frame of the fade ${told.fade.toFixed(1)} ms, of the 20 s before it ${told.behind.toFixed(1)} ms, since the menu was there ${told.made.toFixed(1)} ms`);
  expect(told.fade).toBeLessThan(50);
  expect(told.made, 'the display does not stand still while the full picture is made behind the menu').toBeLessThan(250);

  // The player's own choice, on the settings' first row: the lowest preset is the simple picture.
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window.__menu!.hooks() as { main?: string }).main === 'hub', undefined, { timeout: 20_000 });
  for (let i = 0; i < 6 && !(await page.locator('[data-focus="sec-graphics"]').isVisible()); i++) {
    await page.keyboard.press('KeyE');
    await page.waitForTimeout(400);
  }
  await page.locator('[data-focus="sec-graphics"]').click();
  const picture = page.locator('[data-focus="set-preset"]');
  const now = async (kind: string): Promise<void> => {
    try {
      await page.waitForFunction((k) => document.documentElement.dataset['graphics'] === k, kind, { timeout: 150_000 });
    } finally {
      console.log(`[picture] ${await steps(page)}`);
    }
  };
  await expect(picture).toBeVisible();
  await picture.focus();
  for (let i = 0; i < 6 && !/lite/i.test(await picture.locator('.sh-value').innerText()); i++) {
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(1500);
  }
  await now('lite');
  await page.waitForTimeout(1500);
  await saveScreenshot(page, 'gate', 'picture-lite-chosen');
  await expect(picture.locator('.sh-value')).toHaveText(/lite/i);
  await picture.focus();
  await page.keyboard.press('ArrowRight');
  await now('full');
  await page.waitForTimeout(1500);
  await saveScreenshot(page, 'gate', 'picture-full-chosen');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

for (const [name, query, device] of [
  ['the full picture', '/?scenario=lunar-direct&mute=1&coredebug=1', { viewport: { width: 1600, height: 900 } }],
  ['a phone', '/?scenario=lunar-direct&mute=1&coredebug=1', devices['iPhone 14 Pro landscape']],
] as const) {
  test(`a graphics card that is lost in flight, on ${name}: the craft flies on, and is seen again within two seconds`, async ({ browser }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext(device);
    await watched(context);
    const page = await context.newPage();
    let loads = 0;
    page.on('load', () => loads++);
    await page.goto(appUrl(query));
    await flying(page);
    const before = await height(page);
    const file = name.replaceAll(' ', '-');
    await saveScreenshot(page, 'gate', `loss-${file}-before`);
    const at = await page.evaluate(() => performance.now());
    const back = await page.evaluate(async () => {
      const w = (window as unknown as { __watched: Watched }).__watched;
      const at = performance.now();
      document.documentElement.dataset['graphics'] = 'lost';
      w.devices[w.devices.length - 1]!.destroy();
      while (document.documentElement.dataset['graphics'] === 'lost') await new Promise((r) => requestAnimationFrame(r));
      const frames = window.__app!.frames();
      while (window.__app!.frames() < frames + 2) await new Promise((r) => requestAnimationFrame(r));
      const picture = performance.now() - at;
      const craft = (): { things: number; triangles: number } => (window.__features!['vessels'] as unknown as { stats: { things: number; triangles: number } }).stats;
      while (!(craft().things > 0 && craft().triangles > 0) && performance.now() - at < 15_000) await new Promise((r) => requestAnimationFrame(r));
      return { picture, ship: performance.now() - at };
    });
    await saveScreenshot(page, 'gate', `loss-${file}-back`);
    console.log(`[picture] ${name}: the card lost, the picture back after ${back.picture.toFixed(0)} ms, the ship in it after ${back.ship.toFixed(0)} ms (${await steps(page)})`);
    expect(back.ship).toBeLessThan(2000);
    // (The ground is made again.)
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 30_000, polling: 'raf' });
    const whole = await page.evaluate((t) => performance.now() - t, at);
    console.log(`[picture] ${name}: the craft, the pad and the ground are whole after ${(whole / 1000).toFixed(1)} s`);
    await saveScreenshot(page, 'gate', `loss-${file}-after`);
    expect(await page.evaluate(() => document.documentElement.dataset['graphics'])).toBe('lite');
    expect(await height(page)).toBeGreaterThan(before + 50);
    await expect(page.locator('#fatal')).toBeHidden();
    expect(loads).toBe(1);
    expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
    await context.close();
  });
}

test("the browser's graphics process ends in flight, as after a reset of the driver: the picture comes back on the page", async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  await watched(context);
  const page = await context.newPage();
  let loads = 0;
  page.on('load', () => loads++);
  await page.goto(appUrl('/?scenario=lunar-direct&mute=1'));
  await flying(page);
  const before = await height(page);
  await page.evaluate(() => (document.documentElement.dataset['graphics'] = 'lost'));
  const cdp = await browser.newBrowserCDPSession();
  const at = Date.now();
  await cdp.send('Browser.crashGpuProcess' as never).catch(() => undefined);
  // (Asked by the clock: the page may get no frames until the browser has a graphics process again.)
  await page.waitForFunction(() => document.documentElement.dataset['graphics'] === 'lite', undefined, { timeout: 15_000, polling: 100 });
  console.log(`[picture] the graphics process ended, the picture back after ${Date.now() - at} ms (${await steps(page)})`);
  await page.waitForFunction((h) => window.__test!.state()!.readouts!.altitudeAsl > h + 50, before, { timeout: 30_000, polling: 100 });
  await saveScreenshot(page, 'gate', 'loss-process-after');
  await expect(page.locator('#fatal')).toBeHidden();
  expect(loads).toBe(1);
  await context.close();
});
