/**
 * cold-start, the vehicle's textures, measured by themselves on the vehicle lab's pad
 * scene (the craft on its pad, the launch complex round it) over an emulated 50 Mbit/s link with the HTTP
 * cache off:
 *   - WHAT IS ASKED AND IN WHICH ORDER: every map of the scene costs two requests, its reduced copy and the
 *     map; every reduced copy has arrived before the first full map is asked for (counted and asserted);
 *   - THE MEGABYTES before the first frame that shows the craft from textures (the reduced copies) and behind
 *     it (the full maps), with the moments printed, not asserted;
 *   - TWO PICTURES from one camera: the scene on its reduced copies (nothing unseen, the page not idle) and at
 *     rest on the full maps (out/screens/cold-start/vehicle-pad-coarse.png, vehicle-pad-full.png);
 *   - THE UPLOADS: pieces and images written, the most pieces in a frame and the longest frame's upload time
 *     (printed).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/cold-start/vehicleTextures.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDiscreteGpu, assertRealImage, expect, expectNoErrors, saveScreenshot, test } from '../harness';
import { openLab } from '../vehicle/lab';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
test.setTimeout(10 * 60_000);

interface Asked {
  url: string;
  coarse: boolean;
  /** Milliseconds since the navigation: asked, and whole. */
  asked: number;
  done: number;
  bytes: number;
}

test('the pad scene: reduced copies first, the full maps in their place; megabytes and moments', async ({ page, pageLog }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 20, downloadThroughput: (50e6 / 8) | 0, uploadThroughput: (50e6 / 8) | 0 });

  const t0 = Date.now();
  const asked = new Map<string, Asked>();
  const isTexture = (url: string): boolean => /\/assets\/vehicle\/.*\.png(\?|$)/.test(url);
  page.on('request', (r) => {
    if (isTexture(r.url())) asked.set(r.url(), { url: new URL(r.url()).pathname, coarse: r.url().includes('/vehicle/coarse/'), asked: Date.now() - t0, done: -1, bytes: 0 });
  });
  page.on('requestfinished', (r) => {
    const a = asked.get(r.url());
    if (!a) return;
    a.done = Date.now() - t0;
    void r.sizes().then((s) => (a.bytes = s.responseBodySize));
  });

  // (The camera of the vehicle package's `pad-stack-tower-15m`: the stack's skin and the tower from 15 m.)
  await openLab(page, 'scene=pad&sun=205,40&eye=5,-62,-19.5&at=0,-55,0&fov=72');
  await assertDiscreteGpu(page);
  const ready = Date.now() - t0;

  // Every map of the scene is on screen from its reduced copy at least; the full maps are still on the link.
  await page.waitForFunction(() => {
    const l = window.__veh!.textures().loads;
    return l.total > 0 && l.unseen === 0;
  }, undefined, { timeout: 120_000 });
  const coarseSeen = Date.now() - t0;
  const atCoarse = await page.evaluate(() => ({ t: window.__veh!.textures(), idle: window.__test!.isIdle() }));
  expect(atCoarse.t.loads.pending, 'the full maps are still arriving when every reduced copy is on screen').toBeGreaterThan(0);
  expect(atCoarse.idle, 'a page on its reduced copies is not idle').toBe(false);
  await page.evaluate(() => window.__test!.waitFrames(40));
  const coarseShot = await saveScreenshot(page, 'cold-start', 'vehicle-pad-coarse');
  assertRealImage(coarseShot.stats, 'vehicle-pad-coarse', { minNonBlack: 0.5, minStd: 6, minBuckets: 30 });
  const stillCoarse = await page.evaluate(() => window.__veh!.textures().loads.pending);

  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 240_000 });
  const idle = Date.now() - t0;
  await page.evaluate(() => window.__test!.waitFrames(72));
  const fullShot = await saveScreenshot(page, 'cold-start', 'vehicle-pad-full');
  assertRealImage(fullShot.stats, 'vehicle-pad-full', { minNonBlack: 0.5, minStd: 6, minBuckets: 30 });
  const atRest = await page.evaluate(() => window.__veh!.textures());
  await expectNoErrors(page, pageLog);

  const list = [...asked.values()];
  const coarse = list.filter((a) => a.coarse);
  const full = list.filter((a) => !a.coarse);
  // Two requests a map, none twice, each reduced copy beside its map.
  expect(list.every((a) => a.done >= 0), 'every texture request finished').toBe(true);
  expect(coarse.length).toBe(full.length);
  expect(coarse.map((a) => a.url.replace('/coarse/', '/')).sort()).toEqual(full.map((a) => a.url).sort());
  expect(atRest.loads).toEqual({ pending: 0, total: atRest.loads.total, unseen: 0 });
  expect(atRest.uploads.images).toBe(coarse.length + full.length);
  // COARSE FIRST: the last reduced copy is whole before the first full map is asked for.
  const lastCoarseDone = Math.max(...coarse.map((a) => a.done));
  const firstFullAsked = Math.min(...full.map((a) => a.asked));
  expect(firstFullAsked, 'no full map is asked for while a reduced copy is on its way').toBeGreaterThanOrEqual(lastCoarseDone);

  const mb = (xs: Asked[]): number => xs.reduce((s, a) => s + a.bytes, 0) / 1e6;
  const report = {
    scene: 'labs/vehicle pad scene (the craft on its pad, the launch complex), 50 Mbit/s, 20 ms, HTTP cache off',
    maps: full.length,
    requests: list.length,
    coarseMB: +mb(coarse).toFixed(2),
    fullMB: +mb(full).toFixed(2),
    seconds: { pageReady: +(ready / 1000).toFixed(2), firstTextureAsked: +(Math.min(...list.map((a) => a.asked)) / 1000).toFixed(2), lastCoarseWhole: +(lastCoarseDone / 1000).toFixed(2), everyMapOnScreen: +(coarseSeen / 1000).toFixed(2), idleOnFullMaps: +(idle / 1000).toFixed(2) },
    pendingAtTheCoarsePicture: stillCoarse,
    uploads: atRest.uploads,
  };
  const out = path.join(repoRoot, 'out', 'cold-start');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'vehicleTextures.json'), JSON.stringify(report, null, 2));
  console.log(`[cold-start] the vehicle's textures: ${JSON.stringify(report)}`);
});
