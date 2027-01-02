/**
 * The way in, on the production build of the local stack: a link to a place, one press, and the player stands there. First with none
 * of the planet's files to be had, then while the server is still waking up, then over a slow line.
 *
 *   npm run e2e:multiplayer -- tests/browser/start     (pictures: out/screens/start)
 */
import fs from 'node:fs';
import type { BrowserContext } from '@playwright/test';
import { v3 } from '../../../src/core/math/vec3';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot } from '../harness';
import { key, settle, waitMain, waitState } from '../app/menuDriver';
import { flight, press, test as amongPlayers } from '../multiplayer/players';
import { begin, comeIn, firstVisit, LINK, stands, whereabouts } from './arrive';
import { emulate, LINES } from './line';

const SHOTS = 'start';

/**
 * Every test has a browser of its own: one whose last page closed while its full renderer was still being compiled gives the next page
 * no graphics before that is done, and that would be counted as the start.
 */
const test = amongPlayers.extend({
  context: async ({ playwright, launchOptions, channel, headless }, use) => {
    const browser = await playwright.chromium.launch({ ...launchOptions, channel, headless });
    try {
      await use(await browser.newContext({ viewport: { width: 1280, height: 720 } }));
    } finally {
      await browser.close();
    }
  },
});
/** (Taken for good once somebody has it.) */
const named = (name: string): string => `${name}-${Date.now() % 1e5}`;

const told = <T>(file: string): T => JSON.parse(fs.readFileSync(process.env[file]!, 'utf8')) as T;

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

test('with none of the planet\'s files to be had a player comes in, walks, and lifts off from a pad', async ({ context }) => {
  const inVain = await blocked(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await firstVisit(page, named('EDDA'));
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
  }
});

test('a server that is still waking up does not hold the title back, and lets the player in when it is up', async ({ page }) => {
  // (As one that slept does: it takes the socket at once, and says nothing on it before its universe stands.)
  const WAKES_MS = 10_000;
  const from = Date.now();
  const awake = new Promise((resolve) => setTimeout(resolve, WAKES_MS));
  await page.routeWebSocket(/./, (socket) => {
    const server = socket.connectToServer();
    server.onMessage(async (message) => {
      await awake;
      socket.send(message);
    });
  });
  await page.goto(appUrl(LINK), { waitUntil: 'commit' });
  await begin(page).waitFor({ state: 'visible' });
  expect(Date.now() - from).toBeLessThan(WAKES_MS / 2);
  const coming = comeIn(page, named('GERDA'));
  await expect(page.locator('#ui-root')).toContainText('Connecting to the universe. One moment.');
  await saveScreenshot(page, SHOTS, 'asleep-1-waits');
  await coming;
  await stands(page);
  console.log(`the player stands ${((Date.now() - from) / 1000).toFixed(1)} s after the page was opened, ${((Date.now() - from - WAKES_MS) / 1000).toFixed(1)} s after the server was up`);
  await saveScreenshot(page, SHOTS, 'asleep-2-stands');
});

test('over a slow line the title can be pressed and the player stands at the place before the planet is here', async ({ context }) => {
  try {
    // She has been here before, and her browser kept nothing but who she is.
    const before = await context.newPage();
    await blocked(context);
    await firstVisit(before, named('FREYA'));
    await stands(before);
    await before.close({ runBeforeUnload: false });
    await context.unrouteAll();
    // (Nobody may come in twice within ten seconds.)
    await new Promise((resolve) => setTimeout(resolve, 11_000));

    const page = await context.newPage();
    await (await context.newCDPSession(page)).send('Network.clearBrowserCache');
    const line = await emulate(page, LINES['slow 4G']);
    const t0 = Date.now();
    const now = (what: string) => {
      const moment = { what, seconds: (Date.now() - t0) / 1000, kilobytes: line.kilobytes(), requests: line.files.length };
      console.log(`${what}: ${moment.seconds.toFixed(1)} s, ${moment.kilobytes.toFixed(0)} kB, ${moment.requests} requests`);
      return moment;
    };
    await page.goto(appUrl(LINK), { waitUntil: 'commit' });
    await begin(page).waitFor({ state: 'visible', timeout: 60_000 });
    const title = now('the title can be pressed');
    await page.keyboard.press('Enter');
    await stands(page);
    const control = now('the player stands');
    const files = line.files.sort((a, b) => b.bytes - a.bytes);
    for (const f of files.slice(0, 40)) console.log(`  ${(f.bytes / 1000).toFixed(0).padStart(6)} kB  ${f.done === 0 ? 'on its way' : `${((f.done - t0) / 1000).toFixed(1)} s`}  ${f.url}`);
    await saveScreenshot(page, SHOTS, 'slow-stands');
    fs.mkdirSync('out/start', { recursive: true });
    fs.writeFileSync('out/start/begin.json', JSON.stringify({ title, control, files }, null, 2));
    expect(files.filter((f) => /fullPicture/.test(f.url)).map((f) => f.url), 'the renderer of later').toEqual([]);
    // (A little over what it is today: whoever adds to the start meets these, and takes as much away or moves what they add behind it.)
    expect(title.kilobytes).toBeLessThan(285);
    expect(title.requests).toBeLessThan(30);
    expect(title.seconds).toBeLessThan(2.5);
    expect(control.kilobytes).toBeLessThan(2100);
    expect(control.requests).toBeLessThan(45);
    expect(control.seconds).toBeLessThan(12.5);
  } finally {
    for (const page of context.pages()) await saveScreenshot(page, SHOTS, 'slow-last').catch(() => undefined);
  }
});
