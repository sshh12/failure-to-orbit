/**
 * THE START AS A NEW PLAYER MEETS IT, on the production build of the local stack: from the address to a key that can
 * be used, and, clicked through without a pause, to a ship that answers its pilot. With every moment, what had come
 * over the wire by then. Then the same page once more, as a return visit.
 *
 *   npm run stack -- --page=build --fresh -- node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/start.perf.spec.ts --project=perf
 *
 * The link is the browser's own emulation. It does not hold back WebSocket frames, which are small.
 */
import fs from 'node:fs';
import path from 'node:path';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot, test, withGpuLock } from '../harness';
import { waitMain, waitState } from './menuDriver';
import type { Page } from '@playwright/test';

const LINKS = {
  home: { name: 'a home connection (50 Mbit/s, 20 ms)', bits: 50e6, latency: 20 },
  '4g': { name: 'a phone connection (9 Mbit/s, 70 ms)', bits: 9e6, latency: 70 },
} as const;

interface Moment {
  what: string;
  seconds: number;
  megabytes: number;
  requests: number;
}

/** Seconds, bytes and requests since `open`, the pack reader's own requests included (a worker's are not in the page's events). */
async function clock(page: Page, link: (typeof LINKS)[keyof typeof LINKS]): Promise<{ open(): Promise<void>; mark(what: string): Promise<void>; moments: Moment[]; kinds: Record<string, number> }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, downloadThroughput: link.bits / 8, uploadThroughput: link.bits / 8, latency: link.latency });
  const urls = new Map<string, string>();
  const kinds: Record<string, number> = {};
  let bytes = 0;
  let requests = 0;
  let t0 = 0;
  cdp.on('Network.requestWillBeSent', (e) => void urls.set(e.requestId, e.request.url));
  cdp.on('Network.loadingFinished', (e) => {
    const url = urls.get(e.requestId);
    if (!url?.startsWith('http')) return;
    bytes += e.encodedDataLength;
    requests++;
    const kind = new URL(url).pathname.split('/').slice(1, 3).join('/').replace(/-[\w-]{8}\.\w+$/, '');
    kinds[kind] = (kinds[kind] ?? 0) + e.encodedDataLength;
  });
  const moments: Moment[] = [];
  return {
    moments,
    kinds,
    async open() {
      bytes = requests = 0;
      t0 = Date.now();
      await page.goto(appUrl('/'), { waitUntil: 'commit' });
    },
    async mark(what) {
      const seconds = (Date.now() - t0) / 1000;
      const sum = (r: Record<string, number>): number => Object.values(r).reduce((a, n) => a + n, 0);
      const readers = await page.evaluate(() => (window as unknown as { __packReaders?: () => Promise<{ stats: { requests: Record<string, number>; bytesReceived: Record<string, number> } }[]> }).__packReaders?.() ?? []);
      moments.push({
        what,
        seconds: Number(seconds.toFixed(1)),
        megabytes: Number(((bytes + readers.reduce((a, r) => a + sum(r.stats.bytesReceived), 0)) / 1e6).toFixed(1)),
        requests: requests + readers.reduce((a, r) => a + sum(r.stats.requests), 0),
      });
    },
  };
}

const usable = (focus: string): string => `[data-focus="${focus}"]:not([aria-disabled="true"])`;

for (const [id, link] of Object.entries(LINKS)) {
  test(`the start over ${link.name}`, async ({ playwright, launchOptions, channel, headless }) => {
    test.skip(!process.env.STACK_URL, 'the start is measured on the production build the local stack serves');
    test.setTimeout(10 * 60_000);
    await withGpuLock(async () => {
      // A browser of its own: one whose first page had the graphics card for a while may keep the next page waiting for it.
      const browser = await playwright.chromium.launch({ ...launchOptions, channel, headless });
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const page = await context.newPage();
      const c = await clock(page, link);
      const begin = page.locator('[data-testid="begin"]');
      await c.open();
      await page.waitForSelector('[data-shell], #fatal.visible, [role="alert"]:visible', { state: 'attached', timeout: 300_000 });
      expect(await page.locator('[data-shell]').count(), 'the page started').toBe(1);
      await c.mark('the title');
      await begin.waitFor({ state: 'visible', timeout: 300_000 });
      await c.mark('the key can be used');
      await page.keyboard.press('Enter');
      await waitState(page, 'hub/play');
      await page.locator(usable('launch')).first().click({ timeout: 120_000 });
      const callsign = page.locator(usable('callsign-confirm')).first();
      if (await callsign.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)) await callsign.click();
      await waitState(page, 'deploy/vehicle', 120_000);
      await c.mark('choose a craft');
      await page.keyboard.press('Enter');
      await waitState(page, 'deploy/pad');
      await page.keyboard.press('Enter');
      await waitState(page, 'deploy/briefing');
      await page.locator(usable('launch-commit')).first().click({ timeout: 120_000 });
      await c.mark('the launch is asked for');
      await waitMain(page, 'flight', 300_000);
      await c.mark('the ship answers its pilot');
      await saveScreenshot(page, 'start', `${id}-seated`);
      await assertDiscreteGpu(page);
      expect(await page.evaluate(() => window.__test!.sessionKind!())).toBe('net');
      const kinds = { ...c.kinds };
      const arrivals = await page.evaluate(() => window.__app!.arrivals().filter((r) => r.askedAt !== null));
      for (const r of arrivals) console.log(`${id}: ${r.moment}: ${r.what}: asked ${(r.askedAt! / 1000).toFixed(1)} s, in ${r.inAt === null ? '-' : `${(r.inAt / 1000).toFixed(1)} s`}`);
      // (The ground's materials come behind the ship.)
      await page.waitForTimeout(3000);
      await saveScreenshot(page, 'start', `${id}-seated-3s`);
      const first = [...c.moments];
      // A return visit, with the account and the caches of the first.
      c.moments.length = 0;
      await page.waitForTimeout(1000);
      page.on('dialog', (d) => void d.accept());
      await c.open();
      await begin.waitFor({ state: 'visible', timeout: 300_000 });
      await c.mark('a return visit: the key can be used');
      const record = { link: link.name, moments: [...first, ...c.moments], arrivals, megabytesByKind: Object.fromEntries(Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, Number((n / 1e6).toFixed(2))])) };
      for (const m of record.moments) console.log(`${id}: ${m.what}: ${m.seconds} s, ${m.megabytes} MB, ${m.requests} requests`);
      console.log(`${id}: page requests by kind, MB: ${JSON.stringify(record.megabytesByKind)}`);
      const dir = path.resolve('out', 'start');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${process.env.START_RUN ?? 'run'}-${id}.json`), JSON.stringify(record, null, 2));
      await browser.close();
    });
  });
}
