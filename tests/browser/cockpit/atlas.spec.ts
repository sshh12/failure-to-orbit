/**
 * THE LABEL ATLAS PAINTED IN THE CABIN'S WORKER AND COPIED IN BANDS IS THE ATLAS AS IT WAS.
 * On the cockpit lab: the atlas the feature holds - painted on the worker's OffscreenCanvas with the system's fonts
 * (atlas.ts), transferred as an ImageBitmap, copied a band of 256 rows a frame - against the atlas made as the
 * feature made it until cockpit-24 - painted on the page's main thread and copied whole - texel for texel of
 * its first level (the mip chain is generated from it by the core's one generator). And the upload's record: no
 * step over its budget, the atlas's rows copied once.
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/cockpit/atlas.spec.ts --project=functional
 */
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';

test.setTimeout(6 * 60_000);

test('the label atlas from the worker, copied in bands, is texel for texel the one the main thread painted and copied whole', async ({ page, pageLog }) => {
  const workers: string[] = [];
  page.on('worker', (w) => workers.push(w.url()));
  await openPage(page, '/labs/cockpit/?scene=leo&view=cockpit&aim=switches&hud=0&governor=off', { timeoutMs: 180_000 });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  const check = await page.evaluate(() => window.__cockpit!.atlasCheck());
  const upload = await page.evaluate(() => (window.__cockpit!.stats() as unknown as { upload: { step: string; bytes: number; rows: number; ms: number }[] }).upload);
  console.log(`[cockpit-24] the atlas: ${JSON.stringify(check)}`);
  console.log(`[cockpit-24] the upload: ${upload.length} steps; the largest ${Math.max(...upload.map((s) => s.bytes))} bytes; rows ${upload.reduce((a, s) => a + s.rows, 0)}; main-thread ms by step: ${upload.map((s) => `${s.step.split(',')[0]} ${s.ms.toFixed(2)}`).join('; ')}`);
  expect(workers.filter((u) => /cabinWorker/.test(u)).length, 'a worker built and painted the cabin').toBe(1);
  expect(check.inked, 'the atlas has its labels').toBeGreaterThan(100_000);
  expect({ differing: check.differing, maxDiff: check.maxDiff, firstAt: check.firstAt }, 'no texel differs').toEqual({ differing: 0, maxDiff: 0, firstAt: null });
  expect(Math.max(...upload.map((s) => s.bytes)), 'no step over its budget').toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(Math.max(...upload.map((s) => s.rows))).toBeLessThanOrEqual(256);
  expect(upload.reduce((a, s) => a + s.rows, 0), "the atlas's rows copied once").toBe(check.height);
  await expectNoErrors(page, pageLog);
});
