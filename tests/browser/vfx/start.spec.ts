/**
 * vfx, THE START (twenty-six pipelines made synchronously in the effects' start, and the
 * display stood 1.2 s behind it with no long task). On the vfx lab's pad scene:
 *
 *  1. THE START CREATES NO PIPELINE SYNCHRONOUSLY: inside the feature's start (`lab.start:vfx`) the device is
 *     asked for no pipeline by the synchronous calls; every pipeline of the effects is created by the
 *     asynchronous call first, and the synchronous creation that follows (the shader library's build for keeps,
 *     answered from the device's cache) never comes before it. The lift-off is then in the picture.
 *  2. FRAMES BESIDE THE CREATION DRAW NOTHING OF THE EFFECTS, AND THE FEATURE IS BUSY: with the engines burning
 *     the pipelines are made again as a start makes them (`restartPipelines`: the shared chunk registered
 *     again) while the page's frames run. Frame by frame until they exist: no plume, no light of the effects,
 *     never idle; then the plume is back. Nothing is created synchronously before its asynchronous creation.
 *  3. A SHADER THAT DOES NOT COMPILE ENDS IN THE PAGE'S ERROR LIST (what `expectNoErrors` reads), under the
 *     shader's name, and the page settles: no capture waits for ever on effects that will never be.
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/vfx/start.spec.ts --project=functional
 */
import type { Page } from '@playwright/test';
import { assertRealImage, expect, expectNoErrors, saveScreenshot, test } from '../harness';
import { openLab } from './helpers';

test.setTimeout(10 * 60_000);

interface Made {
  kind: string;
  label: string;
  at: number;
}
const isSync = (m: Made): boolean => m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline';

/** Every pipeline the device is asked for, with its label and the moment. */
async function watchPipelines(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const made: { kind: string; label: string; at: number }[] = [];
    Object.assign(window, { __vfxMade: made });
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    for (const kind of ['createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        made.push({ kind, label: d.label ?? '(no label)', at: performance.now() });
        return create.call(this, d);
      };
    }
  });
}
const madeOf = (page: Page): Promise<Made[]> => page.evaluate(() => (window as unknown as { __vfxMade: Made[] }).__vfxMade.slice());
/** The synchronous creations that no asynchronous creation of the same pipeline came before. */
const notAhead = (made: Made[]): string[] => made.filter((m, i) => isSync(m) && !made.slice(0, i).some((x) => !isSync(x) && x.label === m.label)).map((m) => m.label);

test('the effects start without creating a pipeline synchronously, and the lift-off is in the picture', async ({ page, pageLog }) => {
  await watchPipelines(page);
  await openLab(page, 'scene=pad');
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  const start = await page.evaluate(() => {
    const s = performance.getEntriesByName('lab.start:vfx')[0];
    return s ? { from: s.startTime, to: s.startTime + s.duration } : null;
  });
  expect(start, "the lab noted the effects' start").not.toBeNull();
  const made = await madeOf(page);
  const mine = made.filter((m) => m.label.startsWith('vfx.'));
  const inStart = made.filter((m) => m.at >= start!.from && m.at < start!.to);
  expect(inStart.filter(isSync).map((m) => m.label), 'no pipeline is created synchronously inside the start').toEqual([]);
  const asyncLabels = new Set(mine.filter((m) => !isSync(m)).map((m) => m.label));
  expect(asyncLabels.size, `the effects' pipelines are created asynchronously (${[...asyncLabels].join(', ')})`).toBe(26);
  expect(notAhead(mine), 'every synchronous creation follows the asynchronous creation of the same pipeline').toEqual([]);
  expect(await page.evaluate(() => window.__vfx!.feature.debug.stats().drawable), 'the effects draw').toBe(1);

  // What is then drawn: the lift-off, eight seconds in.
  await page.evaluate(() => window.__vfx!.runTo(8));
  await page.evaluate(() => window.__test!.waitFrames(30));
  const st = await page.evaluate(() => window.__vfx!.feature.debug.stats());
  expect(st.plumeInstances).toBeGreaterThan(0);
  expect(st.smoke).toBe(1);
  expect(st.particles).toBeGreaterThan(0);
  const shot = await saveScreenshot(page, 'vfx', 'start-pad-lift-off');
  assertRealImage(shot.stats, 'start-pad-lift-off', { minNonBlack: 0.3, minStd: 4, minBuckets: 20 });
  await expectNoErrors(page, pageLog);
  console.log(`[vfx] the effects' start: ${mine.filter((m) => !isSync(m)).length} pipelines created asynchronously (${asyncLabels.size} labels), ${inStart.filter(isSync).length} synchronously in the start, ${mine.filter(isSync).length} built for keeps afterwards; the start took ${Math.round(start!.to - start!.from)} ms`);
});

test('frames beside the creation of the pipelines draw nothing of the effects, and the feature is busy until they exist', async ({ page, pageLog }) => {
  await watchPipelines(page);
  await openLab(page, 'scene=pad');
  await page.evaluate(() => window.__vfx!.runTo(3));
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  const burning = await page.evaluate(() => ({ clusters: window.__vfx!.feature.debug.clusters().length, lights: window.__vfx!.feature.debug.lights().length }));
  expect(burning.clusters, 'the engines burn before the pipelines are made again').toBeGreaterThan(0);
  expect(burning.lights).toBeGreaterThan(0);
  const before = (await madeOf(page)).length;

  // The pipelines again, as a start makes them, with the page's frames running: frame by frame until they exist.
  const log = await page.evaluate(
    () =>
      new Promise<{ drawable: number; idle: boolean; clusters: number; lights: number }[]>((resolve) => {
        const frames: { drawable: number; idle: boolean; clusters: number; lights: number }[] = [];
        const lab = window.__vfx!;
        lab.feature.debug.restartPipelines();
        const look = (): void => {
          const s = lab.feature.debug.stats();
          frames.push({ drawable: s.drawable ?? 0, idle: lab.feature.isIdle?.() ?? true, clusters: lab.feature.debug.clusters().length, lights: lab.feature.debug.lights().length });
          // (The first look may still see the frame of before the call.)
          if ((frames.length > 2 && s.drawable === 1 && (lab.feature.isIdle?.() ?? true)) || frames.length >= 1800) resolve(frames);
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
  );
  const waiting = log.filter((f) => f.drawable === 0);
  expect(waiting.length, 'frames ran beside the creation').toBeGreaterThan(0);
  expect(waiting.filter((f) => f.idle), 'the feature is busy in every frame that waits for the pipelines').toEqual([]);
  expect(waiting.filter((f) => f.clusters !== 0 || f.lights !== 0), 'no frame that waits draws a plume or lights the pad').toEqual([]);
  const last = log[log.length - 1]!;
  expect({ drawable: last.drawable, idle: last.idle }, 'the pipelines exist again').toEqual({ drawable: 1, idle: true });
  expect(last.clusters, 'the plume is back').toBe(burning.clusters);
  const again = (await madeOf(page)).slice(before).filter((m) => m.label.startsWith('vfx.'));
  expect(new Set(again.filter((m) => !isSync(m)).map((m) => m.label)).size, 'the pipelines that include the chunk were created again, asynchronously').toBeGreaterThanOrEqual(18);
  expect(notAhead(again), 'none of them synchronously before its asynchronous creation').toEqual([]);
  await expectNoErrors(page, pageLog);
  console.log(`[vfx] the pipelines made again beside the frames: ${waiting.length} frames drew nothing of the effects and were busy, of ${log.length}; ${again.filter((m) => !isSync(m)).length} asynchronous creations`);
});

test('a shader of the effects that does not compile ends in the page\'s error list, and the page settles', async ({ page }) => {
  await openLab(page, 'scene=pad');
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  expect(await page.evaluate(() => window.__test!.errors.length), 'no error before').toBe(0);
  await page.evaluate(() => window.__vfx!.feature.debug.restartPipelines('\nfn broken() -> f32 { return this_is_not_declared; }\n'));
  await page.waitForFunction(() => window.__test!.errors.length > 0, undefined, { timeout: 120_000 });
  await page.waitForFunction(() => window.__vfx!.feature.isIdle?.() ?? true, undefined, { timeout: 120_000 });
  const errors = await page.evaluate(() => window.__test!.errors.slice(0, 40));
  expect(
    errors.some((e) => /shader compile error in vfx\./.test(e) && /this_is_not_declared/.test(e)),
    `the compile error is in the page's error list under the shader's name: ${errors.slice(0, 3).join(' | ')}`,
  ).toBe(true);
  console.log(`[vfx] a shader that does not compile: ${errors.length} line(s) in the page's error list; the first: ${errors[0]!.slice(0, 200)}`);
});
