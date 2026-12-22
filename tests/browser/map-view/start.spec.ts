/**
 * map-view, THE START (the overlay's four pipelines were made synchronously in the map's
 * start, and the display was late by 183 and 67 ms behind it with no long task). On the map lab:
 *
 *  1. THE START CREATES NO PIPELINE SYNCHRONOUSLY: inside the feature's start (`lab.start:map`) the device is
 *     asked for no pipeline by the synchronous calls; each of the four is created by the asynchronous call
 *     first, and the synchronous creation that follows (the shader library's build for keeps, answered from the
 *     device's cache) never comes before it. The map is then drawn: lines, icons and labels.
 *  2. FRAMES BESIDE THE CREATION DRAW NO OVERLAY, AND THE FEATURE IS BUSY (`?ahead=frames`: the lab's frames run
 *     while the pipelines are created, as the game's do): no frame draws the overlay before the pipelines
 *     exist, none is idle before, and from the first frame that draws every frame does.
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/map-view/start.spec.ts --project=functional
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
interface StartFrame {
  frame: number;
  drawn: boolean;
  idle: boolean;
}
const LABELS = ['map.glyphs', 'map.icons', 'map.lineCasings', 'map.lines'];
const isSync = (m: Made): boolean => m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline';

async function watchPipelines(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const made: { kind: string; label: string; at: number }[] = [];
    Object.assign(window, { __mapMade: made });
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

async function read(page: Page): Promise<{ made: Made[]; start: { from: number; to: number } | null; log: StartFrame[]; stats: { drawn: boolean; gpu: { points: number; icons: number; glyphs: number } | null } }> {
  return page.evaluate(() => {
    const lab = (window as unknown as { __mapLab: { startLog(): StartFrame[]; stats(): { drawn: boolean; gpu: { points: number; icons: number; glyphs: number } | null } } }).__mapLab;
    const s = performance.getEntriesByName('lab.start:map')[0];
    return { made: (window as unknown as { __mapMade: Made[] }).__mapMade.slice(), start: s ? { from: s.startTime, to: s.startTime + s.duration } : null, log: lab.startLog(), stats: lab.stats() };
  });
}

/** The pipelines: none synchronous in the start, the four asynchronous, each synchronous creation after its asynchronous one. */
function expectAhead(got: Awaited<ReturnType<typeof read>>): Made[] {
  expect(got.start, "the lab noted the map's start").not.toBeNull();
  const mine = got.made.filter((m) => m.label.startsWith('map.'));
  const inStart = got.made.filter((m) => m.at >= got.start!.from && m.at < got.start!.to);
  expect(inStart.filter(isSync).map((m) => m.label), 'no pipeline is created synchronously inside the start').toEqual([]);
  expect([...new Set(mine.filter((m) => !isSync(m)).map((m) => m.label))].sort(), 'the four pipelines are created asynchronously').toEqual(LABELS);
  const notAhead = mine.filter((m, i) => isSync(m) && !mine.slice(0, i).some((x) => !isSync(x) && x.label === m.label));
  expect(notAhead.map((m) => m.label), 'every synchronous creation follows the asynchronous creation of the same pipeline').toEqual([]);
  return mine;
}

test('the map starts without creating a pipeline synchronously, and its lines, icons and labels are drawn', async ({ page, pageLog }) => {
  await watchPipelines(page);
  await openLab(page, 'scene=synthetic&quiet=1');
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  await page.evaluate(() => window.__test!.waitFrames(10));
  const got = await read(page);
  const mine = expectAhead(got);
  // The lab's frames begin when the pipelines exist (as every lab's): each one draws the overlay.
  expect(got.log.length).toBeGreaterThan(0);
  expect(got.log.filter((f) => !f.drawn || !f.idle), 'every frame of the lab draws the overlay and is idle').toEqual([]);
  expect(got.stats.drawn).toBe(true);
  expect(got.stats.gpu!.points, 'orbit lines').toBeGreaterThan(100);
  expect(got.stats.gpu!.icons, 'markers').toBeGreaterThan(0);
  expect(got.stats.gpu!.glyphs, 'labels').toBeGreaterThan(0);
  const shot = await saveScreenshot(page, 'map-view', 'start-synthetic');
  assertRealImage(shot.stats, 'start-synthetic', { minNonBlack: 0.02, minStd: 2, minBuckets: 8 });
  await expectNoErrors(page, pageLog);
  console.log(`[map-view] the map's start: ${mine.filter((m) => !isSync(m)).length} pipelines created asynchronously, ${mine.filter(isSync).length} built for keeps afterwards, none synchronously in the start (${Math.round(got.start!.to - got.start!.from)} ms)`);
});

test('frames beside the creation of the pipelines draw no overlay, and the feature is busy until they exist', async ({ page, pageLog }) => {
  await watchPipelines(page);
  await openLab(page, 'scene=synthetic&quiet=1&ahead=frames');
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
  await page.evaluate(() => window.__test!.waitFrames(10));
  const got = await read(page);
  expectAhead(got);
  const firstDrawn = got.log.findIndex((f) => f.drawn);
  expect(firstDrawn, 'the overlay is drawn once the pipelines exist').toBeGreaterThanOrEqual(0);
  const waiting = got.log.slice(0, firstDrawn);
  expect(waiting.filter((f) => f.idle), 'the feature is busy in every frame that waits for the pipelines').toEqual([]);
  expect(got.log.slice(firstDrawn).filter((f) => !f.drawn), 'from the first frame that draws, every frame draws').toEqual([]);
  expect(got.log[got.log.length - 1]!.idle).toBe(true);
  // When the last pipeline was asked for and the first frame of the lab: the frames ran beside the creation.
  const asked = got.made.filter((m) => m.label.startsWith('map.') && !isSync(m));
  await expectNoErrors(page, pageLog);
  console.log(`[map-view] frames beside the creation: ${waiting.length} frame(s) drew no overlay and were busy before the first that drew (frame ${firstDrawn} of ${got.log.length}); the four were asked for at ${asked.map((m) => Math.round(m.at)).join(', ')} ms`);
});
