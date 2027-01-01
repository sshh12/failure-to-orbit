/**
 * THE PERFORMANCE TEST IN A BROWSER: by a link on a phone's page with a slowed processor, which sends its report without a press
 * where the address is a stack's, also that of a page that died; over the loss of the graphics card; and by hand on the full
 * renderer, left in the middle.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/perfTest.perf.spec.ts --project=perf
 *   npm run stack -- --page=build -- node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/perfTest.perf.spec.ts --project=perf
 */
import fs from 'node:fs';
import { devices, type BrowserContext, type Page } from '@playwright/test';
import { readReport, type PerfReport } from '@/core/perf/report';
import { newReport as newProbe } from '@/probe/report';
import { heroSettled, hooks } from './menuDriver';
import { appUrl, expect, saveScreenshot, test } from '../harness';

const state = (page: Page): Promise<string | undefined> => page.evaluate(() => document.documentElement.dataset['perf']);
const over = (page: Page, timeout: number): Promise<unknown> => page.waitForFunction(() => ['finished', 'sent', 'unsent'].includes(document.documentElement.dataset['perf'] ?? ''), undefined, { timeout });
async function report(page: Page): Promise<PerfReport> {
  const read = readReport(JSON.parse(await page.getByTestId('perf-report').inputValue()));
  if (!read.ok) throw new Error(read.why);
  return read.report;
}
const told = (r: PerfReport): string => JSON.stringify(r.rounds.map((x) => [x.renderer, x.setting, x.scenes.map((s) => [s.id, s.cut, s.loaded, s.missing.join('+'), ...s.frame, s.gpu.by, s.gpu.all, s.draws, s.pipelines])]));

/** As most phones are: the browser does not time the graphics card. `__devices`: every one the page was given. */
const untimed = (context: BrowserContext): Promise<unknown> =>
  context.addInitScript(() => {
    const given: GPUDevice[] = [];
    Object.assign(window, { __devices: given });
    const features = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'features')!.get!;
    Object.defineProperty(GPUAdapter.prototype, 'features', { configurable: true, get: function (this: GPUAdapter) { return new Set([...(features.call(this) as GPUSupportedFeatures)].filter((f) => f !== 'timestamp-query')); } });
    const ask = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (d) {
      const device = await ask.call(this, d);
      given.push(device);
      return device;
    };
  });
const atScene = (page: Page, n: number): Promise<unknown> => page.waitForFunction((k) => new RegExp(`^${k} of`).test(document.querySelector('[data-testid="perf-words"]')?.textContent ?? ''), n, { timeout: 240_000 });

/** What went wrong on the page, but for models that this machine has no packs of: `data/` is not in git. */
const errors = async (page: Page): Promise<string[]> => (await page.evaluate(() => window.__test!.errors)).filter((e) => !/answered (404|503) for \/pack\//.test(e));

/** The key of a round on the stack this runs inside; null: there is none. */
async function roundKey(batch: string): Promise<string | null> {
  const { STACK_STATE, STACK_ENDPOINTS } = process.env;
  if (!STACK_STATE || !STACK_ENDPOINTS) return null;
  const { control } = JSON.parse(fs.readFileSync(STACK_STATE, 'utf8')) as { control: { token: string } };
  const { api } = JSON.parse(fs.readFileSync(STACK_ENDPOINTS, 'utf8')) as { api: string[] };
  const res = await fetch(`${api[0]}/ops/perf`, { method: 'POST', headers: { 'x-ops-token': control.token }, body: JSON.stringify({ batch, reports: 5, hours: 1 }) });
  return ((await res.json()) as { run: string }).run;
}

test('a link tests a slow phone by itself and ends with a mark and the report\'s id; a page that dies on the way is reported by the next', async ({ browser }, info) => {
  test.setTimeout(420_000);
  const key = await roundKey('gate-phone');
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  await untimed(context);
  const page = await context.newPage();
  await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const link = appUrl(`/?perftest=gate-phone${key ? `&key=${key}` : ''}`);
  await page.goto(link);
  await atScene(page, 2);
  await page.goto('about:blank');
  await page.goto(link);
  await over(page, 60_000);
  const died = await report(page);
  console.log(`died at ${died.at}: ${await state(page)}, ${told(died)}`);
  expect(died).toMatchObject({ batch: 'gate-phone', ended: null, rounds: [{ scenes: [{ id: 'menu' }] }] });
  expect(died.at).not.toBeNull();
  await page.waitForFunction((s) => document.documentElement.dataset['perf'] === s, key ? 'sent' : 'finished', { timeout: 30_000 });

  const from = Date.now();
  await page.goto(link);
  await page.waitForFunction(() => document.documentElement.dataset['perf'] === 'running', undefined, { timeout: 60_000 });
  await over(page, 390_000);
  const r = await report(page);
  await info.attach('report', { body: JSON.stringify(r), contentType: 'application/json' });
  console.log(`phone: ${Math.round((Date.now() - from) / 1000)} s, ${await state(page)}, ${told(r)}, said ${JSON.stringify(r.said)}`);
  await saveScreenshot(page, 'perf-test', 'phone-report');
  expect(r).toMatchObject({ batch: 'gate-phone', rounds: [{ renderer: 'lite', own: true }] });
  expect(['whole', 'time']).toContain(r.ended);
  const drawn = r.rounds[0]!.scenes.filter((s) => s.frames > 0);
  expect(drawn.length).toBeGreaterThan(2);
  expect(drawn.every((s) => s.gpu.by === 'queue' && s.gpu.all![0] > 0)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.dataset['perfId'])).toBe(r.id);
  expect(await state(page)).toBe(key ? 'sent' : 'finished');
  expect(await errors(page)).toEqual([]);
  await context.close();
});

test('a graphics card that is lost in a scene ends the test with a report of it, and the page goes on', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  await untimed(context);
  const page = await context.newPage();
  await page.goto(appUrl('/?perftest=gate-loss'));
  await atScene(page, 2);
  await page.waitForTimeout(1000);
  await page.evaluate(() => (window as unknown as { __devices: GPUDevice[] }).__devices.at(-1)!.destroy());
  await over(page, 40_000);
  const r = await report(page);
  console.log(`lost: ${r.took} s, ${told(r)}, said ${JSON.stringify(r.said)}`);
  expect(r).toMatchObject({ ended: 'broken', at: null, rounds: [{ scenes: [{ id: 'menu' }, { cut: 'lost' }] }] });
  expect(r.said).toContain('The browser lost the graphics card during the test.');
  const frames = await page.evaluate(() => window.__app!.frames());
  await page.waitForFunction((n) => window.__app!.frames() > n + 30, frames, { timeout: 20_000 });
  await saveScreenshot(page, 'perf-test', 'card-lost');
  await context.close();
});

test('the probe\'s page sends its run through the same door, after it has shown what it sends', async ({ page }) => {
  test.skip(!process.env.STACK_ENDPOINTS, 'there is no server to send to');
  const run = { ...newProbe(`G${Date.now().toString(36).slice(-5)}`.toUpperCase().replace(/[^A-Z]/g, 'X'), ''), at: null, said: ['seen by the gate'] };
  await page.addInitScript((r) => localStorage.setItem('fto.probe', r), JSON.stringify(run));
  await page.goto(appUrl('/probe.html'));
  await page.getByRole('button', { name: 'Send report' }).click();
  const read = readReport(JSON.parse(await page.locator('#report').inputValue()));
  expect(read).toMatchObject({ ok: true, report: { from: 'probe', said: ['seen by the gate'] } });
  await page.getByRole('button', { name: 'Send this' }).click();
  await expect(page.getByText('The report was sent.')).toBeVisible({ timeout: 30_000 });
});

test('the full renderer plays every scene; a test that is left in the middle leaves the settings and the menu as they were', async ({ page }, info) => {
  test.setTimeout(480_000);
  await page.goto(appUrl('/'));
  await page.getByTestId('begin').waitFor({ state: 'visible', timeout: 90_000 });
  await page.getByTestId('begin').click({ force: true });
  await page.waitForFunction(() => window.__menu !== undefined && (window.__menu.hooks() as { state?: string }).state !== 'title', undefined, { timeout: 90_000 });
  await heroSettled(page);
  const open = async (): Promise<void> => {
    await page.locator('[data-focus="sec-performance"]').click();
    await page.getByRole('button', { name: 'Run performance test' }).click();
  };
  await page.locator('[data-focus="tab-settings"]').click();
  // (The page begins with lite graphics and goes on to full ones by itself.)
  await page.waitForFunction(() => document.documentElement.dataset['graphics'] === 'full', undefined, { timeout: 150_000 });
  const kept = (): Promise<string> => page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([k]) => !['fto.perf', 'fto-alive'].includes(k)).sort()));
  const before = { kept: await kept(), state: (await hooks(page)).state, graphics: await page.evaluate(() => document.documentElement.dataset['graphics']) };

  await open();
  await atScene(page, 3);
  await saveScreenshot(page, 'perf-test', 'full-running');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await over(page, 10_000);
  expect((await report(page)).ended).toBe('cancelled');
  await page.getByRole('button', { name: 'Close' }).click();
  await page.waitForTimeout(1000);
  await saveScreenshot(page, 'perf-test', 'full-after-cancel');
  expect({ kept: await kept(), state: (await hooks(page)).state, graphics: await page.evaluate(() => document.documentElement.dataset['graphics']) }).toEqual(before);

  await open();
  await over(page, 260_000);
  const r = await report(page);
  await info.attach('report', { body: JSON.stringify(r), contentType: 'application/json' });
  console.log(`full: ${r.took} s, ${told(r)}, said ${JSON.stringify(r.said)}`);
  await saveScreenshot(page, 'perf-test', 'full-report');
  expect(r.rounds[0]).toMatchObject({ renderer: 'full', own: true });
  expect(r.rounds[0]!.scenes.every((s) => s.cut === null || s.cut === 'loading')).toBe(true);
  expect(r.rounds[0]!.scenes[0], 'the menu stood there before the test began').toMatchObject({ id: 'menu', cut: null });
  if (process.env.STACK_ENDPOINTS) {
    await page.getByRole('button', { name: 'Send report' }).click();
    await page.waitForFunction(() => document.documentElement.dataset['perf'] === 'sent', undefined, { timeout: 30_000 });
  }
  expect(await errors(page)).toEqual([]);
});

test('a link for all settings draws in each preset and in the other renderer, and ends in the one the page had', async ({ page }, info) => {
  test.setTimeout(560_000);
  await page.goto(appUrl('/?perftest=gate-all&all'));
  await over(page, 540_000);
  const r = await report(page);
  await info.attach('report', { body: JSON.stringify(r), contentType: 'application/json' });
  console.log(`all: ${r.took} s, ${told(r)}, said ${JSON.stringify(r.said)}`);
  expect(r.ended).toBe('whole');
  expect(r.said).toEqual([]);
  expect(r.rounds.map((x) => `${x.renderer} ${x.setting}`).sort()).toEqual(['full high', 'full low', 'full medium', 'full ultra', 'lite automatic']);
  expect(r.rounds.every((x) => x.scenes.some((s) => s.frames > 0))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.dataset['graphics'])).toBe(r.rounds[0]!.renderer);
  expect(await page.evaluate(() => Object.keys(localStorage)), 'no choice of graphics was written down').not.toContain('fto.graphics.tier');
  expect(await errors(page)).toEqual([]);
});
