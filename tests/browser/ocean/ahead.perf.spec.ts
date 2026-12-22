/**
 * THE SEA SEEN FROM LOW DOWN FOR THE FIRST TIME STALLS NOTHING (in the app's menu the
 * first craft on its pad stood for one frame of 8.6 to 10.4 s with no script in it - the ocean's four shader
 * modules and pipelines `ocean.fieldBake`, `ocean.fieldMip`, `ocean.surface`, `ocean.reactive` were made at their
 * first use, each pipeline with the synchronous creation).
 *
 * A page starts HIGH over the open sea (400 km: the near field has never been active), settles, and then CUTS to
 * 2 m above the water, as the menu's first turntable does. From the page's first script on, every
 * `createShaderModule` and `create*Pipeline[Async]` of the page is kept with its label, its time and whether it
 * was called inside a frame callback (requestAnimationFrame), and every display interval (the time between two
 * frames' timestamps) is kept from the cut on. Held:
 *
 *  - every pipeline of the ocean was created with the ASYNCHRONOUS call before the page settled, and the
 *    synchronous call of the same label came only after it (the device answers it from its cache);
 *  - nothing with the ocean's label is created after the page has settled, and nothing of the ocean's is ever
 *    created inside a frame;
 *  - no display interval of 33 ms or more from the cut on (the harness clock is asserted nominal first);
 *  - the near field is active and drawn a moment after the cut (the first frame with the pipelines is a frame
 *    of the near sea: patches drawn).
 *
 * Twice: in the ocean lab (the ocean alone: every interval is the ocean's) and in the integration lab (every
 * package, the page the image gate's sea views are drawn on); there, creations and long intervals of other
 * packages are printed by label and belong to their owners - the test fails on the ocean's own.
 * `OCEAN_AHEAD_REPORT=1` prints and asserts nothing (to take the numbers of a commit before the cure).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, expectNominalClock, measureHarnessClock, openPage, test, waitIdle, withGpuLock } from '../harness';

test.describe.configure({ timeout: 10 * 60_000 });
test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });

const REPORT_ONLY = process.env.OCEAN_AHEAD_REPORT === '1';

interface Made {
  kind: string;
  label: string;
  at: number;
  inFrame: boolean;
}
interface Watch {
  made: Made[];
  frames: number[];
}

/** Before any script of the page: keep every module and pipeline the page creates, and every frame's timestamp. */
async function watch(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w: Watch & { depth: number } = { made: [], frames: [], depth: 0 };
    (window as unknown as { __oceanAhead: typeof w }).__oceanAhead = w;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb: FrameRequestCallback): number =>
      raf((t) => {
        if (w.frames[w.frames.length - 1] !== t) w.frames.push(t);
        w.depth++;
        try {
          cb(t);
        } finally {
          w.depth--;
        }
      });
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    for (const kind of ['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        w.made.push({ kind: kind.replace('create', ''), label: d.label ?? '(no label)', at: performance.now(), inFrame: w.depth > 0 });
        return create.call(this, d);
      };
    }
  });
}

const read = (page: Page): Promise<Watch & { now: number }> =>
  page.evaluate(() => {
    const w = (window as unknown as { __oceanAhead: Watch }).__oceanAhead;
    return { made: [...w.made], frames: [...w.frames], now: performance.now() };
  });

const isOcean = (m: Made): boolean => m.label.startsWith('ocean.') && !m.label.startsWith('ocean.fingerprint');
const line = (m: Made): string => `${m.kind} ${m.label} at ${m.at.toFixed(0)} ms${m.inFrame ? ' IN A FRAME' : ''}`;

interface Outcome {
  page: string;
  before: Made[];
  after: Made[];
  intervals: number[];
  cutAt: number;
  nearAfter: { active: boolean; patches: number };
}

async function descend(page: Page, url: string, cut: () => Promise<void>, near: () => Promise<{ active: boolean; patches: number }>): Promise<Outcome> {
  await watch(page);
  await openPage(page, url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await waitIdle(page, 30, 300_000);
  const high = await near();
  expect(high.active, 'from 400 km the near field is not active (the page has not seen the low sea yet)').toBe(false);
  const settled = await read(page);
  await cut();
  // Three seconds of the low sea, by the page's own frames.
  await page.evaluate(() => window.__test!.waitFrames(180));
  const end = await read(page);
  const nearAfter = await near();
  const frames = end.frames.filter((t) => t >= settled.frames[settled.frames.length - 1]!);
  const intervals = frames.slice(1).map((t, i) => t - frames[i]!);
  return { page: url, before: settled.made, after: end.made.slice(settled.made.length), intervals, cutAt: settled.now, nearAfter };
}

function report(name: string, o: Outcome): { longest: number; long: number[] } {
  const sorted = [...o.intervals].sort((a, b) => a - b);
  const longest = sorted[sorted.length - 1] ?? 0;
  const long = o.intervals.filter((d) => d >= 33);
  const oceanBefore = o.before.filter(isOcean);
  console.log(`[ahead] ${name}: ${o.before.length} modules and pipelines created before the page settled, ${oceanBefore.length} of them the ocean's:`);
  for (const m of oceanBefore) console.log(`[ahead] ${name}:   ${line(m)}`);
  console.log(`[ahead] ${name}: created after the page settled (the cut to 2 m and three seconds of the low sea): ${o.after.length === 0 ? 'NOTHING' : ''}`);
  for (const m of o.after) console.log(`[ahead] ${name}:   ${line(m)}`);
  console.log(
    `[ahead] ${name}: ${o.intervals.length} display intervals from the cut on: median ${(sorted[sorted.length >> 1] ?? 0).toFixed(2)} ms, longest ${longest.toFixed(1)} ms, ${long.length} of 33 ms or more${long.length ? ` (${long.map((d) => d.toFixed(0)).join(', ')} ms)` : ''}; the near field afterwards: ${o.nearAfter.active ? 'active' : 'NOT ACTIVE'}, ${o.nearAfter.patches} patches`,
  );
  const dir = path.join(process.cwd(), 'out', 'screens', 'ocean');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `ahead-${name}.json`), JSON.stringify({ ...o, longest, long }, null, 1));
  return { longest, long };
}

function hold(name: string, o: Outcome, r: { longest: number; long: number[] }, othersToo: boolean): void {
  if (REPORT_ONLY) return;
  const ocean = o.before.filter(isOcean);
  // Every pipeline of the ocean: asynchronously first, and the synchronous call of that label only afterwards.
  const pipelines = new Set(ocean.filter((m) => m.kind !== 'ShaderModule').map((m) => m.label));
  for (const label of ['ocean.fieldBake', 'ocean.fieldMip', 'ocean.surface', 'ocean.reactive']) expect([...pipelines], `${name}: the ocean's pipelines created before the page settled`).toContain(label);
  for (const label of pipelines) {
    const of = ocean.filter((m) => m.label === label && m.kind !== 'ShaderModule');
    const firstAsync = of.findIndex((m) => m.kind.endsWith('Async'));
    const firstSync = of.findIndex((m) => !m.kind.endsWith('Async'));
    expect(firstAsync, `${name}: ${label} is created with the asynchronous call (${of.map((m) => m.kind).join(', ')})`).toBeGreaterThanOrEqual(0);
    if (firstSync >= 0) expect(firstSync, `${name}: ${label} is created asynchronously BEFORE any synchronous call answers it from the cache (${of.map((m) => m.kind).join(', ')})`).toBeGreaterThan(firstAsync);
  }
  expect(o.before.concat(o.after).filter((m) => isOcean(m) && m.inFrame).map(line), `${name}: nothing of the ocean's is created inside a frame`).toEqual([]);
  expect(o.after.filter(isOcean).map(line), `${name}: nothing of the ocean's is created after the page has settled`).toEqual([]);
  expect(o.nearAfter.active, `${name}: the near field is active after the cut`).toBe(true);
  expect(o.nearAfter.patches, `${name}: the near sea is drawn after the cut`).toBeGreaterThan(0);
  if (othersToo) {
    expect(o.after.map(line), `${name}: nothing at all is created after the page has settled`).toEqual([]);
    expect(r.longest, `${name}: the longest display interval from the cut on (33 ms: two frames of the display)`).toBeLessThan(33);
  }
}

test('the ocean alone: from 400 km the page cuts to 2 m over the sea - no display interval of 33 ms, nothing created after the start', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    const clock = await measureHarnessClock(page);
    if (!REPORT_ONLY) expectNominalClock(clock);
    const o = await descend(
      page,
      '/labs/ocean/?preset=leo',
      () => page.evaluate(() => window.__ocean!.setCamera({ alt: 2, heading: 20, pitch: -9, fov: 60 })),
      () =>
        page.evaluate(() => ({
          active: window.__ocean!.ocean!.debug.nearField().bodyIndex >= 0,
          patches: window.__lab!.renderer.perfSnapshot().counters['ocean.patches'] ?? 0,
        })),
    );
    const r = report('ocean-lab', o);
    hold('ocean-lab', o, r, true);
    await expectNoErrors(page, pageLog);
  });
});

test('every package: from 400 km the page cuts to 2 m over the open Pacific - nothing of the ocean is created after the start, no interval of 33 ms', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    const clock = await measureHarnessClock(page);
    if (!REPORT_ONLY) expectNominalClock(clock);
    const o = await descend(
      page,
      '/labs/integration/?scene=lowOrbit&body=earth&lat=8&lon=-140&alt=400000&heading=120&pitch=-20&sun=120,40&sunsite=earth,8,-140&hud=0&governor=off&vehicle=meridian-lunar',
      () =>
        page.evaluate(() => {
          const camera = window.__lab!.camera as unknown as { spec: { type: string; alt: number } };
          if (camera.spec.type !== 'surface') throw new Error('the page has no surface camera');
          camera.spec = { ...camera.spec, alt: 2 };
        }),
      () =>
        page.evaluate(() => {
          const ocean = window.__integration!.handles['ocean.createOceanFeature'] as { debug: { nearField(): { bodyIndex: number } } };
          return { active: ocean.debug.nearField().bodyIndex >= 0, patches: window.__lab!.renderer.perfSnapshot().counters['ocean.patches'] ?? 0 };
        }),
    );
    const r = report('integration-lab', o);
    hold('integration-lab', o, r, false);
    // The other packages' share of the way down is printed above, by label. The intervals are everybody's:
    // the line is the game's, and it is the sea's first sight that used to break it.
    if (!REPORT_ONLY) expect(r.longest, 'integration-lab: the longest display interval from the cut on (33 ms: two frames of the display)').toBeLessThan(33);
    await expectNoErrors(page, pageLog);
  });
});
