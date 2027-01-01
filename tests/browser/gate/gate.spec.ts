/**
 * The capability gate in real Chrome, on the development page: a device that can draw nothing - a phone or a computer without
 * WebGPU, a graphics process that never answers, a card that gives no device - opens the menu, which works and says why, and never
 * asks for the program; a program that does not arrive ends on a page with Reload, never on the boot screen; where no script runs
 * the boot screen itself says what the game needs; and on this machine the report is handed over and the app loads. The BUILT page
 * is tests/browser/gate/built.spec.ts.
 * Pictures: out/screens/gate/*.png.
 */
import { devices, type BrowserContext, type Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';

/** What only a page that draws asks for. */
const PICTURE = /\/src\/(render|sim|session|app\/(boot|game|litePicture|fullPicture)\.ts)|\/tiles\/|\/sky\/|\/defs\/bodies/;

/** The menu stands on the page without a picture: it says `why`, and its screens open. */
async function menuWithoutPicture(context: BrowserContext, name: string, why: RegExp, path = '/'): Promise<{ page: Page; requests: string[]; seconds: number }> {
  const page = await context.newPage();
  const requests: string[] = [];
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  const t0 = Date.now();
  await page.goto(appUrl(path));
  await page.getByTestId('begin').waitFor({ state: 'visible', timeout: 60_000 });
  await expect(page.getByTestId('boot-progress')).toContainText(why, { timeout: 60_000 });
  const seconds = (Date.now() - t0) / 1000;
  await saveScreenshot(page, 'gate', name);
  expect(await page.locator('#fto-gate').count(), 'no page in the way').toBe(0);
  await expect(page.locator('#fatal')).toBeHidden();
  await page.getByTestId('begin').click({ force: true });
  await expect(page.getByTestId('begin')).toBeHidden({ timeout: 20_000 });
  await saveScreenshot(page, 'gate', `${name}-menu`);
  await expect(page.locator('#ui-root')).toContainText('Settings');
  return { page, requests, seconds };
}
const withoutWebGpu = (context: BrowserContext) => context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true }));

for (const [name, device] of [['a phone', devices['Pixel 7 landscape']], ['a computer', { viewport: { width: 1280, height: 720 } }]] as const) {
  test(`${name} without WebGPU has the menu, which says why, and never asks for the program`, async ({ browser }) => {
    const context = await browser.newContext(device);
    await withoutWebGpu(context);
    const { page, requests } = await menuWithoutPicture(context, `no-webgpu-${name.slice(2)}`, /no WebGPU|keeps WebGPU/);
    expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('none');
    expect(requests.filter((p) => PICTURE.test(p)), 'requests of what draws').toEqual([]);
    expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
    await context.close();
  });
}

test('a graphics process that never answers leaves the menu after about 8 s', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    navigator.gpu.requestAdapter = () => new Promise<GPUAdapter | null>(() => undefined);
  });
  const { seconds } = await menuWithoutPicture(context, 'no-answer', /did not answer within 8 seconds/);
  expect(seconds).toBeGreaterThan(7.5);
  expect(seconds).toBeLessThan(20);
  await context.close();
});

test('a graphics card that gives no device after all leaves the menu as it stands', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    GPUAdapter.prototype.requestDevice = () => Promise.reject(new DOMException('no memory for it', 'OperationError'));
  });
  await menuWithoutPicture(context, 'no-device', /gives this page no graphics card/);
  await context.close();
});

/** Opens the page and waits for the gate's own page over it. */
async function openFailed(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate', { timeout: 30_000 });
  return page;
}

test('a program that does not arrive ends on a page with Reload, and Reload asks for it again', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  let asked = 0;
  await context.route('**/src/app/main.ts*', (route) => {
    asked++;
    return route.abort('failed');
  });
  const page = await openFailed(context);
  await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('loadFailed');
  expect(await page.evaluate(() => window.__ftoGate!.report.result)).toBe('full');
  expect(await page.locator('#boot-splash').count()).toBe(0);
  await saveScreenshot(page, 'gate', 'loadFailed');
  expect(asked).toBe(1);
  await page.locator('#fto-gate button[data-action="reload"]').click();
  await page.waitForSelector('#fto-gate', { timeout: 30_000 });
  expect(asked).toBe(2);
  await context.close();
});

test('a program that arrives and throws as it starts ends on the load-failure page, not on "Still loading"', async ({ browser }) => {
  for (const [name, body, said] of [
    ['an exception as the module runs', 'throw new Error("boom as it starts");', /The game stopped as it started: boom as it starts\./],
    ['a rejection nobody handles', 'Promise.reject(new Error("the definitions did not parse"));', /The game stopped as it started: the definitions did not parse\./],
  ] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.route('**/src/app/main.ts*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body }));
    const page = await context.newPage();
    const t0 = Date.now();
    await page.goto(appUrl('/'));
    await page.waitForSelector('#fto-gate', { timeout: 30_000 });
    // At once, not after the boot screen's 12 s.
    expect((Date.now() - t0) / 1000, name).toBeLessThan(10);
    await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
    await expect(page.locator('#fto-gate')).toContainText(said);
    await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
    expect(await page.locator('#boot-splash').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('loadFailed');
    if (name === 'an exception as the module runs') await saveScreenshot(page, 'gate', 'startFailed');
    await context.close();
  }
  // A program that has started (it took the boot screen away) owns its errors: a later one shows no gate page.
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.route('**/src/app/main.ts*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'document.getElementById("boot-splash").remove(); window.__started = true; setTimeout(() => { throw new Error("later, in the game"); }, 300);' }));
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.waitForFunction(() => (window as unknown as { __started?: boolean }).__started === true, undefined, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  expect(await page.locator('#fto-gate').count()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('full');
  await context.close();
});

test("a page whose files the server's daily limits hold back says which limit and when it ends, before the program and after it", async ({ browser }) => {
  const why = 'Your network address has been sent all it may be in a day. This opens again at 00:00 UTC, in 5 h.';
  for (const [file, box] of [['main', '#fto-gate'], ['boot', '#fatal-message']] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.route(`**/src/app/${file}.ts*`, (route) => route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '3600' }, body: JSON.stringify({ error: why, retryAfterS: 3600 }) }));
    const page = await context.newPage();
    await page.goto(appUrl('/'));
    await expect(page.locator(box), file).toContainText(why, { timeout: 30_000 });
    await saveScreenshot(page, 'gate', `turnedAway-${file}`);
    await context.close();
  }
});

test('a fault in play is not laid to a limit that has refused something beside it', async ({ browser }) => {
  const why = 'The game has sent out all it may in a day. This opens again at 00:00 UTC, in 5 h.';
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.route('**/packs.json', (route) => route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '3600' }, body: JSON.stringify({ error: why, retryAfterS: 3600 }) }));
  const page = await context.newPage();
  await page.goto(appUrl('/?governor=off&mute=1&capturepill=0'));
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 60_000 });
  await page.evaluate(async () => {
    await window.__test!.ready;
    // (The browser's list of requests holds 250; the development page asks for more.)
    performance.clearResourceTimings();
    await (await fetch('/packs.json')).text();
    const listed = (): boolean => performance.getEntriesByType('resource').some((e) => e.name.endsWith('/packs.json') && (e as PerformanceResourceTiming).responseStatus === 429);
    while (!listed()) await new Promise((resolve) => setTimeout(resolve, 50));
    GPUQueue.prototype.submit = () => {
      throw new Error('the graphics device is gone');
    };
  });
  await expect(page.locator('#fatal-message')).toContainText('Something in the game went wrong', { timeout: 30_000 });
  await page.waitForTimeout(1500);
  await expect(page.locator('#fatal-message')).toContainText('Something in the game went wrong');
  await context.close();
});

test('where no script runs the boot screen says what the game needs after 12 s', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  // The boot module never arrives: nothing takes the boot screen away.
  await context.route('**/src/gate/boot.ts*', (route) => route.abort('failed'));
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  const opacity = (): Promise<string> => page.evaluate(() => getComputedStyle(document.querySelector('#boot-splash > p')!).opacity);
  expect(await opacity()).toBe('0');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#boot-splash > p')!).opacity === '1', undefined, { timeout: 25_000 });
  await expect(page.locator('#boot-splash > p')).toContainText('up-to-date browser with WebGPU');
  await expect(page.locator('#boot-splash > p a')).toHaveAttribute('href', '');
  await saveScreenshot(page, 'gate', 'boot-help');
  await context.close();
});

test('on this machine the gate finds everything, hands the report over and loads the app', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(appUrl('/?governor=off&mute=1&capturepill=0'));
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 60_000 });
  const handoff = await page.evaluate(() => window.__ftoGate!);
  expect(handoff.report.result).toBe('full');
  expect(handoff.report.vendor).toBe(process.env.E2E_GPU_VENDOR ?? 'nvidia');
  expect(handoff.report.adapterClass).toBe('discrete');
  expect(handoff.report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  expect(handoff.context.browser).toMatch(/^(Chrome|Edge) \d+$/);
  expect(handoff.context.displayBucket).toBeGreaterThan(38);
  expect(handoff.ms).toBeLessThan(2000);
  expect(await page.locator('#fto-gate').count()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('full');
  // The gate's module came before the app's.
  const gateAt = requests.findIndex((u) => u.includes('/src/gate/'));
  const appAt = requests.findIndex((u) => u.includes('/src/app/main.ts'));
  expect(gateAt).toBeGreaterThanOrEqual(0);
  expect(appAt).toBeGreaterThan(gateAt);
  console.log(`[gate] pass in ${handoff.ms.toFixed(0)} ms: ${handoff.report.vendor} ${handoff.report.architecture}, ${handoff.report.browser}, key ${handoff.report.fingerprint}, display ${handoff.report.displayPx.join(' x ')} (bucket ${handoff.context.displayBucket})`);
});
