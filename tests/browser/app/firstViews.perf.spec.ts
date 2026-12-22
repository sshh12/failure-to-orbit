/**
 * B24 OF THE TRAILER EFFORT: FIRST-USE
 * HITCHES OF 450 TO 550 ms AT THE FIRST EXTERIOR VIEW - the take `c11-onetake-pad`: a flight begun in the cabin,
 * then the chase view; deterministic, and a pre-warm (`view:chase` 4 s, then `view:cockpit`) removed it.
 *
 * The direct path begun in the cabin (`?scenario=lunar-direct&view=cockpit`, the page idle), then the session's
 * first switch of each kind - to the chase view, to the map, back to the chase view - each a leg of its own: the
 * display's intervals, every interval of 33 ms or more with what the page noted of it (`longIntervals`), the
 * page's slowest frames by hook, what the device was asked to make in the leg, and with `FIRSTVIEWS_TRACE=1` a
 * Chrome trace of the processes' own events (out/scratch/app-integration-1/traces/firstviews-<run>-<n>.json, the
 * leg's beginning marked `legs:begin:<n>`; out/scratch/app-integration-1/trace-legs.mjs reads it with this log).
 *
 * A FINDING, NOT A LINE: nothing is asserted but that each switch was made (the line of "the page never stalls" is
 * legs.perf.spec.ts's, on the production page in the gate's gpu-quiet class).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/firstViews.perf.spec.ts --project=perf
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertDiscreteGpu, expect, openPage, test, withGpuLock } from '../harness';
import { gpuMadeBetween, longFrameLine, mainThreadSince, recordGpuMade, slowFrameLine, watchMainThread } from './menuDriver';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
test.setTimeout(10 * 60_000);

const RUN = (process.env.FIRSTVIEWS_RUN ?? '').replace(/[^A-Za-z0-9]+/g, '-') || 'run';
const TRACE = process.env.FIRSTVIEWS_TRACE === '1';
const TRACE_CATEGORIES = ['toplevel', 'gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'gpu.service', 'viz', 'devtools.timeline', 'blink.user_timing', 'v8.gc'];

test('the first views of a flight begun in the cabin: every display interval of 33 ms or more at each first switch, named', async ({ page }) => {
  await recordGpuMade(page, { textures: true });
  const legs: { leg: string; frames: number; longest: number; of33: number; long: { atS: number; ms: number; made: string[]; previousFrameMs: number }[]; slowest: string[]; browser: string[] }[] = [];
  const traceDir = path.resolve('out', 'scratch', 'app-integration-1', 'traces');
  await withGpuLock(async () => {
    await openPage(page, '/?scenario=lunar-direct&view=cockpit&mute=1&scale=1&governor=off', { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    expect(await page.evaluate(() => window.__app!.viewMode()), 'the flight begins in the cabin').toBe('cockpit');
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000, polling: 250 });
    let n = 0;
    for (const [mode, leg] of [
      ['chase', 'the first exterior view (the cabin to the chase view)'],
      ['map', 'the first map'],
      ['chase', 'back from the map to the chase view'],
    ] as const) {
      n++;
      if (TRACE) {
        fs.mkdirSync(traceDir, { recursive: true });
        await page.context().browser()!.startTracing(page, { path: path.join(traceDir, `firstviews-${RUN}-${n}.json`), categories: TRACE_CATEGORIES });
      }
      await watchMainThread(page);
      const from = await page.evaluate((k) => {
        performance.mark(`legs:begin:${k}`);
        return performance.now();
      }, n);
      await page.evaluate((m) => window.__test!.setView(m), mode);
      await page.waitForFunction((m) => window.__app!.viewMode() === m && !window.__app!.viewBlending(), mode, { timeout: 20_000 });
      const f = await page.evaluate(() => window.__app!.frames());
      await page.waitForFunction((t) => window.__app!.frames() >= t, f + 120, { timeout: 30_000 });
      const m = await mainThreadSince(page);
      const to = await page.evaluate(() => performance.now());
      const made = await gpuMadeBetween(page, from, to);
      const long = await page.evaluate(([a, b]) => window.__app!.longIntervals().filter((l) => l.at > a && l.at <= b), [from, to] as const);
      if (TRACE) await page.context().browser()!.stopTracing();
      const sorted = [...m.intervals].sort((a, b) => a - b);
      const row = {
        leg,
        frames: m.intervals.length,
        longest: Number((sorted[sorted.length - 1] ?? 0).toFixed(1)),
        of33: m.intervals.filter((ms) => ms >= 33).length,
        long: long.map((l) => ({ atS: Number(((l.at - from) / 1000).toFixed(2)), ms: Number(l.ms.toFixed(1)), made: made.filter((x) => x.at > l.at - l.ms && x.at <= l.at).map((x) => x.line), previousFrameMs: Number(l.previousFrameMs.toFixed(1)) })),
        slowest: m.slowest.slice(0, 3).map(slowFrameLine),
        browser: m.longFrames.map(longFrameLine),
      };
      legs.push(row);
      // (The lines read as the legs spec's: out/scratch/app-integration-1/trace-legs.mjs takes this log.)
      console.log(`legs: ${leg}: ${row.frames} frames, the longest ${row.longest} ms, ${row.of33} of 33 ms or more`);
      for (const s of row.slowest) console.log(`legs:   ${s}`);
      for (const l of row.long) console.log(`legs:   ${l.ms} ms at ${l.atS} s (frame -, screen ""): the frame function before it took ${l.previousFrameMs} ms${l.made.length > 0 ? ` | the device was asked for ${l.made.length} thing(s): ${l.made.slice(0, 6).join('; ')}` : ''}`);
      for (const b of row.browser) console.log(`legs:     the browser's record: ${b}`);
      if (TRACE) console.log(`legs:   traced: ${path.join(traceDir, `firstviews-${RUN}-${n}.json`)} (the leg begins at the mark legs:begin:${n})`);
    }
  });
  const out = path.resolve('out', 'app-integration-1');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `first-views-${RUN}.json`), JSON.stringify({ when: new Date().toISOString(), trace: TRACE, legs, errors: await page.evaluate(() => [...window.__test!.errors]) }, null, 2));
});
