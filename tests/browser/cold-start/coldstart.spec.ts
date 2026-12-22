/**
 * THE COLD START, WITH THE READER'S BYTES (cold-start, item 4): the app's measurement (tests/browser/app/
 * coldstart.spec.ts: a clean profile, 50 Mbit/s and 20 ms, the production build on the local stack) with what
 * that one cannot see added to every mark - the requests and the bytes of the page's ONE READER OF PACKS, a
 * worker (`window.__packReaders()`, src/render/terrain/sharedReader.ts). The page's emulated link DOES throttle
 * a worker's requests (tests/browser/cold-start/ranges.spec.ts measured it), but the page's network events do not
 * have them: the reader's bytes are counted here from its own counters, and the share of the link's time they
 * are is stated beside each mark.
 *
 *   STACK_NAME=fto-cold-start node tools/dev/heavy.mjs --class=gpu -- npm run stack -- --page=build --shape=split -- npx playwright test tests/browser/cold-start/coldstart.spec.ts --project=functional
 *
 * Marks: the title (the shell's wordmark and status line), the first frame of the scene, THE PLANET (the terrain
 * feature reports every tile the menu's view wants resident), PLAY (the boot's own word), and what arrived after.
 * The report: out/cold-start/coldstart.json; the pictures: out/screens/cold-start/.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PackSourceStats } from '../../../src/terrain/packSource';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot, test } from '../harness';

test.setTimeout(15 * 60_000);

const LINK = { downloadThroughput: (50e6 / 8) | 0, uploadThroughput: (50e6 / 8) | 0, latency: 20 };
type Readers = { packListUrl: string; stats: PackSourceStats }[];
declare global {
  interface Window {
    __packReaders?: () => Promise<Readers>;
  }
}

test('cold start at 50 Mbit/s from a clean profile, the reader counted: the title, the planet, Play, and what arrives after', async ({ page }) => {
  test.skip(!process.env.STACK_URL, 'the cold start is measured on the production build the local stack serves (npm run stack -- --page=build --shape=split -- ...)');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, ...LINK });
  const urls = new Map<string, string>();
  const done: { t: number; bytes: number; path: string }[] = [];
  let t0 = 0;
  cdp.on('Network.requestWillBeSent', (e) => void urls.set(e.requestId, e.request.url));
  cdp.on('Network.loadingFinished', (e) => {
    const url = urls.get(e.requestId);
    if (url === undefined || url.startsWith('data:') || url.startsWith('blob:')) return;
    done.push({ t: (Date.now() - t0) / 1000, bytes: e.encodedDataLength, path: new URL(url).pathname });
  });

  const extra = process.env.COLDSTART_QUERY ?? '';
  const query = `mute=1${extra ? `&${extra}` : ''}`;
  t0 = Date.now();
  const seconds = (): number => (Date.now() - t0) / 1000;
  const marks: Record<string, number> = {};
  await page.goto(appUrl(`/?${query}`), { waitUntil: 'commit' });
  await page.waitForSelector('[data-shell] [data-testid="boot-progress"], [data-shell] [data-testid="begin"], #fatal.visible', { state: 'attached', timeout: 300_000 });
  expect(await page.locator('#fatal.visible').count(), `the page could not start: ${await page.locator('#fatal-message').textContent()}`).toBe(0);
  marks['THE TITLE (wordmark and status line)'] = seconds();
  await saveScreenshot(page, 'cold-start', 'coldstart-title');

  // The status line and the reader's counters, four times a second, until each mark.
  const statusLine: { t: number; words: string }[] = [];
  const reader: { t: number; requests: number; bytes: number; fromBoot: number; fromMemory: number; fromCache: number; fromNetwork: number }[] = [];
  const sample = async (): Promise<void> => {
    const words = ((await page.locator('[data-shell] [data-testid="boot-progress"]').first().textContent({ timeout: 2000 }).catch(() => null)) ?? '').replace(/\s+/g, ' ').trim();
    if (words !== '' && statusLine[statusLine.length - 1]?.words !== words) statusLine.push({ t: Number(seconds().toFixed(1)), words });
    const readers = await page.evaluate(() => window.__packReaders?.() ?? []).catch(() => [] as Readers);
    const sum = (f: (s: PackSourceStats) => number): number => readers.reduce((a, r) => a + f(r.stats), 0);
    const of = (rec: Record<string, number>, skip?: string): number => Object.entries(rec).reduce((a, [k, n]) => a + (k === skip ? 0 : n), 0);
    reader.push({ t: seconds(), requests: sum((s) => of(s.requests, 'packList')), bytes: sum((s) => of(s.bytesReceived)), fromBoot: sum((s) => s.fromBoot), fromMemory: sum((s) => s.fromMemory), fromCache: sum((s) => s.fromCache), fromNetwork: sum((s) => s.fromNetwork) });
  };
  const until = async (what: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 600_000;
    for (;;) {
      await sample();
      if (await page.evaluate(what)) return;
      expect(await page.locator('#fatal.visible').count(), `the page stopped before ${label}: ${await page.locator('#fatal-message').textContent()}`).toBe(0);
      if (Date.now() > deadline) throw new Error(`cold start: ${label} was not reached in 600 s; the status line said: ${statusLine[statusLine.length - 1]?.words ?? '(nothing)'}`);
      await page.waitForTimeout(250);
    }
  };
  await until(() => (window.__app?.frames() ?? 0) > 0, 'the first frame of the scene');
  marks['first frame of the scene'] = seconds();
  await saveScreenshot(page, 'cold-start', 'coldstart-first-frame');
  // THE PLANET: every tile the menu's view wants of the body under the camera is resident (the terrain step of the
  // boot is done: the feature is idle - which also waits for the level loaded ahead, so this mark is an upper bound).
  await until(() => window.__boot?.().steps.find((s) => s.id === 'terrain')?.endMs != null, 'the planet (the terrain feature idle)');
  marks['THE PLANET (the terrain feature idle)'] = seconds();
  await saveScreenshot(page, 'cold-start', 'coldstart-planet');
  await until(() => window.__boot?.().active === false, 'Play');
  marks['PLAY (the view is final)'] = seconds();
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 60_000 });
  await assertDiscreteGpu(page);
  await saveScreenshot(page, 'cold-start', 'coldstart-play');
  // What arrives after Play: ten more seconds of both counters.
  const playAt = seconds();
  while (seconds() < playAt + 10) {
    await sample();
    await page.waitForTimeout(500);
  }
  marks['ten seconds after Play'] = seconds();

  const mb = (n: number): number => Number((n / 1e6).toFixed(2));
  const pageBytesAt = (t: number): number => done.filter((d) => d.t <= t).reduce((a, d) => a + d.bytes, 0);
  const readerAt = (t: number): (typeof reader)[number] => [...reader].reverse().find((r) => r.t <= t) ?? { t: 0, requests: 0, bytes: 0, fromBoot: 0, fromMemory: 0, fromCache: 0, fromNetwork: 0 };
  const report = {
    page: 'the local stack (production build)',
    link: "50 Mbit/s, 20 ms: the page's own requests and, through the same throttle, the reader's (a worker's)",
    query,
    marks: Object.fromEntries(
      Object.entries(marks).map(([k, t]) => {
        const r = readerAt(t);
        return [k, { seconds: Number(t.toFixed(2)), pageMegabytes: mb(pageBytesAt(t)), pageRequests: done.filter((d) => d.t <= t).length, readerMegabytes: mb(r.bytes), readerRequests: r.requests, megabytes: mb(pageBytesAt(t) + r.bytes), readerLinkSecondsAt50Mbit: Number((r.bytes / LINK.downloadThroughput).toFixed(1)) }];
      }),
    ),
    readerAtEnd: reader[reader.length - 1] ?? null,
    boot: await page.evaluate(() => window.__boot!().steps.map((s) => ({ id: s.id, from: s.startMs === null ? null : Math.round(s.startMs) / 1000, to: s.endMs === null ? null : Math.round(s.endMs) / 1000, done: s.done, total: s.total }))),
    statusLine,
    delivery: await page.evaluate(() => {
      const d = window.__delivery?.() ?? null;
      return d === null ? null : { ...d, bridgedFiles: [...d.bridgedFiles].sort((a, b) => b.bytes - a.bytes).slice(0, 16) };
    }),
    readers: await page.evaluate(() => window.__packReaders?.() ?? []),
    errors: await page.evaluate(() => [...window.__test!.errors]),
  };
  for (const [k, m] of Object.entries(report.marks)) console.log(`cold start: ${k}: ${m.seconds} s; the page ${m.pageMegabytes} MB in ${m.pageRequests} requests, the reader ${m.readerMegabytes} MB in ${m.readerRequests} requests (${m.readerLinkSecondsAt50Mbit} s of a 50 Mbit/s link); ${m.megabytes} MB together`);
  console.log(`cold start, the reader at the end: ${JSON.stringify(report.readerAtEnd)}`);
  console.log(`cold start, the boot's steps: ${JSON.stringify(report.boot)}`);
  console.log(`cold start, the status line: ${statusLine.map((s) => `${s.t} s "${s.words}"`).join(' | ')}`);
  const out = path.resolve('out', 'cold-start');
  fs.mkdirSync(out, { recursive: true });
  const tag = extra ? `-${extra.replace(/[^A-Za-z0-9]+/g, '-')}` : '';
  fs.writeFileSync(path.join(out, `coldstart${tag}.json`), JSON.stringify(report, null, 2));
  expect.soft(report.errors, 'no error on the page').toEqual([]);
  expect.soft(report.delivery?.kind, 'the production page reads packs').toBe('pack');
  expect(report.readers.length, 'the page has one reader of packs').toBe(1);
});
