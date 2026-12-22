/**
 * The capability gate in real Chrome (frontend-ux 9.7 and 14), on the development page:
 * the block pages for a phone (device emulation), a browser without WebGPU (navigator.gpu taken away before
 * the page runs) and an adapter without a required feature (the real adapter wrapped), each with no request
 * for the main bundle or any tile in the network log; a graphics process that never answers and a program
 * that does not arrive end on a page with Reload, never on the boot screen (review finding 2); where no
 * script runs the boot screen itself says what the game needs; and on this machine a pass that loads the app
 * with the report handed over. The BUILT page is tests/browser/gate/built.spec.ts.
 * Pictures: out/screens/capability-settings/gate-<reason>.png (looked at).
 */
import { devices, type BrowserContext, type Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import { FORBIDDEN } from './builtPage';

async function openBlocked(context: BrowserContext, reason: string, timeout = 30_000): Promise<{ page: Page; requests: string[] }> {
  const page = await context.newPage();
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(appUrl('/'));
  await page.waitForSelector(`#fto-gate[data-reason="${reason}"]`, { timeout });
  // A stray request would show before the network has been quiet for 500 ms.
  await page.waitForLoadState('networkidle');
  return { page, requests };
}

async function checkBlockPage(page: Page, requests: string[], reason: string, headline: RegExp): Promise<void> {
  expect(requests.filter((u) => FORBIDDEN.test(new URL(u).pathname)), 'requests of the main bundle or data').toEqual([]);
  await expect(page.locator('#fto-gate h1')).toHaveText(headline);
  await expect(page.locator('#fto-gate button[data-action="copy-report"]')).toBeVisible();
  const handoff = await page.evaluate(() => window.__ftoGate!);
  expect(handoff.report.pass).toBe(false);
  expect(handoff.report.reason).toBe(reason);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe(`blocked:${reason}`);
  expect(await page.evaluate(() => window.__test === undefined)).toBe(true);
  expect(await page.locator('#boot-splash').count()).toBe(0);
  const shot = await saveScreenshot(page, 'capability-settings', `gate-${reason}`);
  expect(shot.stats.maxLuma).toBeGreaterThan(150);
}

test('a phone gets the mobile block page and never the main bundle', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  const { page, requests } = await openBlocked(context, 'mobile');
  await checkBlockPage(page, requests, 'mobile', /desktop computer/i);
  await expect(page.locator('#fto-gate a', { hasText: 'E-mail me the link' })).toHaveAttribute('href', /^mailto:/);
  await context.close();
});

test('a browser without WebGPU gets the noWebGpu block page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  const { page, requests } = await openBlocked(context, 'noWebGpu');
  await checkBlockPage(page, requests, 'noWebGpu', /no WebGPU/i);
  await context.close();
});

test('an adapter without texture-compression-bc gets the missingFeature block page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    const gpu = navigator.gpu;
    const real = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (opts?: GPURequestAdapterOptions) => {
      const a = await real(opts);
      if (!a) return a;
      const features = new Set([...a.features].filter((f) => f !== 'texture-compression-bc'));
      return { features, limits: a.limits, info: a.info, requestDevice: (d?: GPUDeviceDescriptor) => a.requestDevice(d) } as unknown as GPUAdapter;
    };
  });
  const { page, requests } = await openBlocked(context, 'missingFeature');
  await checkBlockPage(page, requests, 'missingFeature', /missing something/i);
  await expect(page.locator('#fto-gate')).toContainText('texture-compression-bc');
  await context.close();
});

test('a graphics process that never answers ends on the deviceFailed page with Reload and safe mode, in about 8 s', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    const gpu = navigator.gpu;
    const real = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (opts?: GPURequestAdapterOptions) => {
      const a = await real(opts);
      if (!a) return a;
      return { features: a.features, limits: a.limits, info: a.info, requestDevice: () => new Promise<GPUDevice>(() => {}) } as unknown as GPUAdapter;
    };
  });
  const t0 = Date.now();
  const { page, requests } = await openBlocked(context, 'deviceFailed');
  const waited = (Date.now() - t0) / 1000;
  await checkBlockPage(page, requests, 'deviceFailed', /could not be started/i);
  await expect(page.locator('#fto-gate')).toContainText('was not created within 8 seconds');
  await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
  await expect(page.locator('#fto-gate a[data-action="safe"]')).toHaveAttribute('href', /[?&]safe=1/);
  expect(waited).toBeGreaterThan(7.5);
  expect(waited).toBeLessThan(14);
  console.log(`[gate] a device request that never settles: the deviceFailed page after ${waited.toFixed(1)} s`);
  await context.close();
});

test('a program that does not arrive ends on a page with Reload, and Reload asks for it again', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  let asked = 0;
  await context.route('**/src/app/main.ts*', (route) => {
    asked++;
    return route.abort('failed');
  });
  const { page } = await openBlocked(context, 'loadFailed');
  await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('loadFailed');
  expect(await page.evaluate(() => window.__ftoGate!.report.pass)).toBe(true);
  expect(await page.locator('#boot-splash').count()).toBe(0);
  await saveScreenshot(page, 'capability-settings', 'gate-loadFailed');
  expect(asked).toBe(1);
  await page.locator('#fto-gate button[data-action="reload"]').click();
  await page.waitForSelector('#fto-gate[data-reason="loadFailed"]', { timeout: 30_000 });
  expect(asked).toBe(2);
  await context.close();
});

test('a program that arrives and throws as it starts ends on the load-failure page, not on "Still loading" (review 2, finding 9d)', async ({ browser }) => {
  for (const [name, body, said] of [
    ['an exception as the module runs', 'throw new Error("boom as it starts");', /the game stopped as it started: boom as it starts\./],
    ['a rejection nobody handles', 'Promise.reject(new Error("the definitions did not parse"));', /the game stopped as it started: the definitions did not parse\./],
  ] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.route('**/src/app/main.ts*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body }));
    const page = await context.newPage();
    const t0 = Date.now();
    await page.goto(appUrl('/'));
    await page.waitForSelector('#fto-gate[data-reason="loadFailed"]', { timeout: 30_000 });
    // At once, not after the boot screen's 12 s.
    expect((Date.now() - t0) / 1000, name).toBeLessThan(10);
    await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
    await expect(page.locator('#fto-gate')).toContainText(said);
    await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
    expect(await page.locator('#boot-splash').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('loadFailed');
    if (name === 'an exception as the module runs') await saveScreenshot(page, 'capability-settings', 'gate-startFailed');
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
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('pass');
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
    await saveScreenshot(page, 'capability-settings', `gate-turnedAway-${file}`);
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
  await expect(page.locator('#boot-splash > p')).toContainText('up-to-date desktop Chrome or Edge');
  await expect(page.locator('#boot-splash > p a')).toHaveAttribute('href', '');
  await saveScreenshot(page, 'capability-settings', 'gate-boot-help');
  await context.close();
});

test('on this machine the gate passes, hands the report over and loads the app', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(appUrl('/?governor=off&mute=1&capturepill=0&safe=1'));
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 60_000 });
  const handoff = await page.evaluate(() => window.__ftoGate!);
  expect(handoff.report.pass).toBe(true);
  expect(handoff.report.vendor).toBe(process.env.E2E_GPU_VENDOR ?? 'nvidia');
  expect(handoff.report.adapterClass).toBe('discrete');
  expect(handoff.report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  expect(handoff.context.browser).toMatch(/^(Chrome|Edge) \d+$/);
  expect(handoff.context.displayBucket).toBeGreaterThan(38);
  expect(handoff.safe).toBe(true);
  expect(handoff.ms).toBeLessThan(2000);
  expect(await page.locator('#fto-gate').count()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.dataset['gate'])).toBe('pass');
  // The gate's module came before the app's.
  const gateAt = requests.findIndex((u) => u.includes('/src/gate/'));
  const appAt = requests.findIndex((u) => u.includes('/src/app/main.ts'));
  expect(gateAt).toBeGreaterThanOrEqual(0);
  expect(appAt).toBeGreaterThan(gateAt);
  console.log(`[gate] pass in ${handoff.ms.toFixed(0)} ms: ${handoff.report.vendor} ${handoff.report.architecture}, ${handoff.report.browser}, key ${handoff.report.fingerprint}, display ${handoff.report.displayPx.join(' x ')} (bucket ${handoff.context.displayBucket})`);
});
