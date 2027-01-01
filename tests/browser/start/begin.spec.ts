/**
 * The way in, on the production build of the local stack: a link to a place, one press, and the player stands there. First with none
 * of the planet's files to be had, then over a slow line.
 *
 *   npm run e2e:multiplayer -- tests/browser/start     (pictures: out/screens/start)
 */
import fs from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import { quat } from '../../../src/core/math/quat';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot } from '../harness';
import { hooks, key, settle, waitMain, waitState } from '../app/menuDriver';
import { flight, press, test } from '../multiplayer/players';

const SHOTS = 'start';
const PLACE = 'west-field';
/** What a phone has on a bad day. */
const SLOW = { bits: 1.6e6, latency: 150 };

const told = <T>(file: string): T => JSON.parse(fs.readFileSync(process.env[file]!, 'utf8')) as T;

const reads = (page: Page) => page.locator('[data-testid="begin"]');
/** Somebody is on their feet, and it is them that the keys move. */
const stands = (page: Page): Promise<unknown> =>
  page.waitForFunction(() => window.__menu?.hooks()['main'] === 'flight' && window.__test?.state()?.viewer?.person?.mode === 'stand', undefined, { polling: 50, timeout: 120_000 });

/** Where they are on the ground, which turns. */
async function whereabouts(page: Page): Promise<Vec3> {
  const at = await page.evaluate(() => {
    const s = window.__test!.state()!;
    const own = s.people!.find((p) => p.own)!;
    const body = s.bodies.find((b) => own.frame.kind === 'body' && b.id === own.frame.body)!;
    return { p: own.poseRoot.p, r: body.rRoot, q: body.qFixedToRoot };
  });
  return quat.rotate(quat.conj(at.q), v3.sub(at.p, at.r));
}

async function firstVisit(page: Page, callsign: string): Promise<void> {
  await page.goto(appUrl(`/?mute=1&at=${PLACE}`), { waitUntil: 'commit' });
  await reads(page).waitFor({ state: 'visible', timeout: 60_000 });
  await page.keyboard.press('Enter');
  const field = page.locator('[data-focus="callsign"]');
  await field.waitFor({ state: 'visible', timeout: 60_000 });
  await field.fill(callsign);
  await page.locator('[data-focus="callsign-confirm"]:not([aria-disabled="true"])').click({ timeout: 30_000 });
}

/** Neither the bucket nor the page's own server hands out a file of the planet: the one refuses, the other cannot be reached. What was asked for in vain. */
async function blocked(context: BrowserContext): Promise<string[]> {
  const bucket = new URL(told<{ urls: { bucket: string } }>('STACK_STATE').urls.bucket).origin;
  const first = told<{ bootPack: { url: string } }>('STACK_ENDPOINTS').bootPack.url;
  const inVain: string[] = [];
  await context.route(
    (url) => url.origin === bucket || url.href === first || url.pathname.startsWith('/p/'),
    (route) => {
      const url = route.request().url();
      inVain.push(url);
      return new URL(url).pathname.startsWith('/p/') ? route.abort('connectionrefused') : route.fulfill({ status: 403, headers: { 'access-control-allow-origin': '*' }, body: '' });
    },
  );
  return inVain;
}

test('with none of the planet\'s files to be had a player comes in, walks, and lifts off from a pad', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const inVain = await blocked(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await firstVisit(page, 'EDDA');
    await stands(page);
    await assertDiscreteGpu(page);
    await settle(page, 60);
    await saveScreenshot(page, SHOTS, 'blocked-1-stands');

    // Two steps, and what she sees of herself is where the server has her: she is not put back.
    const from = await whereabouts(page);
    await page.keyboard.down('KeyW');
    await page.waitForTimeout(2500);
    await page.keyboard.up('KeyW');
    await page.waitForTimeout(1500);
    const walked = v3.dist(await whereabouts(page), from);
    expect(walked).toBeGreaterThan(2);
    expect(walked).toBeLessThan(20);
    await saveScreenshot(page, SHOTS, 'blocked-2-walked');

    // To a pad by the menu, and up.
    await key(page, 'Escape', 'flightMenu');
    await press(page, 'fm-leave');
    await waitMain(page, 'hub');
    await settle(page, 6);
    if ((await hooks(page)).modal === 'offerCode') {
      await page.waitForFunction(() => window.__menu!.hooks()['modalReady']);
      await press(page, 'modal-secondary');
    }
    await press(page, 'launch');
    await waitState(page, 'deploy/vehicle');
    await key(page, 'Enter', 'deploy/pad');
    await key(page, 'Enter', 'deploy/briefing');
    await press(page, 'launch-commit');
    await waitMain(page, 'flight', 180_000);
    const { kind, mine } = await flight(page);
    expect(kind).toBe('net');
    expect(mine).not.toBeNull();
    // (What cannot be undone is dead for the first second at a new place.)
    await page.waitForTimeout(1500);
    await saveScreenshot(page, SHOTS, 'blocked-3-on-the-pad');
    const height = () => page.evaluate(() => window.__test!.state()!.readouts.altitudeAsl);
    const ground = await height();
    await page.keyboard.press('KeyC');
    await page.keyboard.press('Space');
    await expect.poll(height, { timeout: 60_000 }).toBeGreaterThan(ground + 30);
    await saveScreenshot(page, SHOTS, 'blocked-4-up');
    expect(errors).toEqual([]);
    expect(inVain.length, 'the page asked for the planet').toBeGreaterThan(0);
    const { bootPack, packs } = await page.evaluate(() => window.__delivery!());
    expect(bootPack).toBeNull();
    expect(Object.values(packs!.bytesReceived).reduce((a, b) => a + b, 0)).toBe(0);
  } finally {
    await saveScreenshot(page, SHOTS, 'blocked-last').catch(() => undefined);
    await context.close();
  }
});

test('over a slow line the title can be pressed and the player stands at the place before the planet is here', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  try {
    // She has been here before, and her browser kept nothing but who she is.
    const before = await context.newPage();
    await blocked(context);
    await firstVisit(before, 'FREYA');
    await stands(before);
    await before.close({ runBeforeUnload: false });
    await context.unrouteAll();
    // (Nobody may come in twice within ten seconds.)
    await new Promise((resolve) => setTimeout(resolve, 11_000));

    const page = await context.newPage();
    const line = await context.newCDPSession(page);
    await line.send('Network.enable');
    await line.send('Network.clearBrowserCache');
    await line.send('Network.emulateNetworkConditions', { offline: false, downloadThroughput: SLOW.bits / 8, uploadThroughput: SLOW.bits / 8, latency: SLOW.latency });
    const files = new Map<string, { url: string; bytes: number; done: number }>();
    const t0 = Date.now();
    line.on('Network.requestWillBeSent', (e) => {
      if (e.request.url.startsWith('http')) files.set(e.requestId, { url: new URL(e.request.url).pathname, bytes: 0, done: 0 });
    });
    line.on('Network.dataReceived', (e) => {
      const f = files.get(e.requestId);
      if (f) f.bytes += e.encodedDataLength;
    });
    line.on('Network.loadingFinished', (e) => {
      const f = files.get(e.requestId);
      if (f) Object.assign(f, { bytes: Math.max(f.bytes, e.encodedDataLength), done: Date.now() - t0 });
    });
    const now = (what: string) => {
      const all = [...files.values()];
      const moment = { what, seconds: (Date.now() - t0) / 1000, kilobytes: all.reduce((n, f) => n + f.bytes, 0) / 1000, requests: all.length };
      console.log(`${what}: ${moment.seconds.toFixed(1)} s, ${moment.kilobytes.toFixed(0)} kB, ${moment.requests} requests`);
      return moment;
    };
    await page.goto(appUrl(`/?mute=1&at=${PLACE}`), { waitUntil: 'commit' });
    await reads(page).waitFor({ state: 'visible', timeout: 60_000 });
    const title = now('the title can be pressed');
    await page.keyboard.press('Enter');
    await stands(page);
    const control = now('the player stands');
    for (const f of [...files.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 40)) console.log(`  ${(f.bytes / 1000).toFixed(0).padStart(6)} kB  ${f.done === 0 ? 'on its way' : `${(f.done / 1000).toFixed(1)} s`}  ${f.url}`);
    await saveScreenshot(page, SHOTS, 'slow-stands');
    fs.mkdirSync('out/start', { recursive: true });
    fs.writeFileSync('out/start/begin.json', JSON.stringify({ title, control, files: [...files.values()] }, null, 2));
    // (Just above what it is today: most of the wait for control is the program itself.)
    expect(title.kilobytes).toBeLessThan(400);
    expect(title.seconds).toBeLessThan(3);
    expect(control.kilobytes).toBeLessThan(2800);
    expect(control.requests).toBeLessThan(65);
    expect(control.seconds).toBeLessThan(18);
  } finally {
    await context.close();
  }
});
