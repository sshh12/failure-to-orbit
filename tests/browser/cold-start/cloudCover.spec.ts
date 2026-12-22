/**
 * cold-start, the cloud map, measured by itself
 * on the atmosphere lab: the planet's cloud deck from 800 km, the menu's height.
 *
 * The lab reads the dev server's plain files, whose manifest names no reduced cover (the baked set is not
 * touched: tools/pack/derived.ts). So this spec answers the two addresses a PACKED set answers with the
 * derived files themselves, as they are on disk (data/cache/pack-derived/earth: `tools/pack/cli.ts derive`):
 * the manifest that names `cloudCoverageCoarse`, and the reduced cover. The loader, the layer and the files
 * are the real ones.
 *
 *   1. COARSE FIRST: the reduced cover is asked for and shown before the full map is asked for (counted); with
 *      the full map held back the layer DRAWS (the status says one map loaded, one refining) and the page is
 *      NOT idle; with the full map in, it has taken the cover's place and the page is idle. Megabytes of each;
 *      two pictures (out/screens/cold-start/cloud-cover-coarse.png, cloud-cover-full.png).
 *   2. AT REST THE PICTURE IS THE ONE OF A PAGE THAT NEVER SAW A REDUCED COVER: the frame-exact capture of the
 *      page that loaded cover then map, against the capture of a page that loaded the map alone: no pixel differs.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/cold-start/cloudCover.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, assertRealImage, captureReference, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const derived = path.join(repoRoot, 'data', 'cache', 'pack-derived', 'earth');
const COVER = 'globals/cloudCoverage-2048.png';
test.skip(!fs.existsSync(path.join(derived, COVER)), 'needs the derived cover (npx tsx tools/pack/cli.ts derive --sets=earth)');
test.setTimeout(10 * 60_000);

// The menu's height over the open Pacific, the sun 40 degrees up, looking down along the track.
const VIEW = 'view=8,-140,800000,120,-40&sun=120,40&governor=off&hud=0';

interface Asked {
  path: string;
  asked: number;
  done: number;
  bytes: number;
}

/** Answer the packed set's two addresses with the derived files; returns the release of the full map and the log of the cloud requests. */
async function serveDerived(page: Page, holdFull: boolean): Promise<{ release(): void; asked: Asked[] }> {
  const asked: Asked[] = [];
  const t0 = Date.now();
  let release = (): void => {};
  const released = holdFull ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
  const note = (p: string): Asked => {
    const a = { path: p, asked: Date.now() - t0, done: -1, bytes: 0 };
    asked.push(a);
    return a;
  };
  await page.route('**/tiles/earth/manifest.json*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: fs.readFileSync(path.join(derived, 'manifest.json')) }));
  await page.route(`**/tiles/earth/${COVER}*`, async (route) => {
    const a = note(COVER);
    const body = fs.readFileSync(path.join(derived, COVER));
    await route.fulfill({ status: 200, contentType: 'image/png', body });
    a.done = Date.now() - t0;
    a.bytes = body.length;
  });
  await page.route('**/tiles/earth/globals/cloudCoverage.png*', async (route) => {
    const a = note('globals/cloudCoverage.png');
    await released;
    const response = await route.fetch();
    const body = await response.body();
    await route.fulfill({ response, body });
    a.done = Date.now() - t0;
    a.bytes = body.length;
  });
  return { release: () => release(), asked };
}

const coverage = (page: Page): Promise<{ loaded: number; total: number; refining: number }> => page.evaluate(() => window.__atmo!.feature.status().coverage);

test('the cloud layer draws on the reduced cover first and the full map takes its place', async ({ page, pageLog }) => {
  const served = await serveDerived(page, true);
  await openPage(page, `/labs/atmosphere/?${VIEW}`);
  await assertDiscreteGpu(page);

  // On the reduced cover: drawn, and not idle (the full map is held back by the spec).
  await page.waitForFunction(() => {
    const c = window.__atmo!.feature.status().coverage;
    return c.total === 1 && c.loaded === 1;
  }, undefined, { timeout: 120_000 });
  expect(await coverage(page)).toEqual({ loaded: 1, total: 1, refining: 1 });
  await page.evaluate(() => window.__test!.waitFrames(90));
  expect(await page.evaluate(() => window.__atmo!.feature.isIdle!()), 'the layer on its reduced cover is not idle').toBe(false);
  expect(await page.evaluate(() => window.__test!.isIdle()), 'the page is not idle while the full map is on its way').toBe(false);
  const coarse = await saveScreenshot(page, 'cold-start', 'cloud-cover-coarse');
  assertRealImage(coarse.stats, 'cloud-cover-coarse', { minNonBlack: 0.5, minStd: 6, minBuckets: 30 });
  // Asked so far: the cover, whole, and then the full map, which waits.
  expect(served.asked.map((a) => a.path)).toEqual([COVER, 'globals/cloudCoverage.png']);
  expect(served.asked[0]!.done, 'the cover was whole before the full map was asked for').toBeLessThanOrEqual(served.asked[1]!.asked);
  expect(served.asked[1]!.done).toBe(-1);

  served.release();
  await page.waitForFunction(() => window.__atmo!.feature.status().coverage.refining === 0, undefined, { timeout: 120_000 });
  expect(await coverage(page)).toEqual({ loaded: 1, total: 1, refining: 0 });
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  await page.evaluate(() => window.__test!.waitFrames(90));
  const full = await saveScreenshot(page, 'cold-start', 'cloud-cover-full');
  assertRealImage(full.stats, 'cloud-cover-full', { minNonBlack: 0.5, minStd: 6, minBuckets: 30 });
  await expectNoErrors(page, pageLog);
  // One request each, none twice.
  expect(served.asked.map((a) => a.path)).toEqual([COVER, 'globals/cloudCoverage.png']);

  const report = {
    page: `/labs/atmosphere/?${VIEW}`,
    coverMB: +(served.asked[0]!.bytes / 1e6).toFixed(2),
    fullMB: +(served.asked[1]!.bytes / 1e6).toFixed(2),
    secondsOfA50MbitLink: { cover: +((served.asked[0]!.bytes * 8) / 50e6).toFixed(2), full: +((served.asked[1]!.bytes * 8) / 50e6).toFixed(2) },
  };
  fs.mkdirSync(path.join(repoRoot, 'out', 'cold-start'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'out', 'cold-start', 'cloudCover.json'), JSON.stringify(report, null, 2));
  console.log(`[cold-start] the cloud cover: ${JSON.stringify(report)}`);
});

test('at rest the picture is the one of a page that loaded the full map alone: no pixel differs', async ({ page, pageLog }) => {
  const url = `/labs/atmosphere/?${VIEW}&deterministic=1&paused=1`;
  // The map alone, as the dev server's manifest has it.
  await openPage(page, url);
  await assertDiscreteGpu(page);
  const alone = await captureReference(page, 64, 'the page that loaded the full map alone');
  expect(await coverage(page)).toEqual({ loaded: 1, total: 1, refining: 0 });
  await expectNoErrors(page, pageLog);

  // Cover first, then the map.
  const served = await serveDerived(page, false);
  await openPage(page, url);
  const both = await captureReference(page, 64, 'the page that loaded the reduced cover first');
  expect(served.asked.map((a) => a.path)).toEqual([COVER, 'globals/cloudCoverage.png']);
  expect(await coverage(page)).toEqual({ loaded: 1, total: 1, refining: 0 });
  await expectNoErrors(page, pageLog);

  const a = PNG.sync.read(alone.image);
  const b = PNG.sync.read(both.image);
  expect([b.width, b.height]).toEqual([a.width, a.height]);
  let differ = 0;
  for (let i = 0; i < a.data.length; i += 4) if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) differ++;
  console.log(`[cold-start] the cloud cover at rest: ${differ} of ${a.width * a.height} pixels differ between the page that loaded the reduced cover first and the page that loaded the full map alone`);
  expect(differ).toBe(0);
});
