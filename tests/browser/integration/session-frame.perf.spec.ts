/**
 * THE SESSION IN THE APP'S FRAME (session-switch: the honest form of the gate's line "the integrated budget
 * within 3 % on the frame's median"). The budget table's pages fly the fake session (labs/integration without
 * `sim=real`): nothing of src/session runs in them, so the table cannot see what a session costs. What a
 * session costs a player is main-thread time of the APP's frame, in its `sim` stage. This spec is the
 * instrument for it and asserts nothing about a budget.
 *
 * The app's page with the real session, governor off, 2560 x 1440, under the GPU lock:
 *  - at the pad (scenario lunar-direct, the stack standing on its mount, 1x: two steps a frame at 60 Hz),
 *  - in low orbit (scenario qa-leo, coasting, 1x),
 *  - in low orbit at 4x physics warp (eight steps a frame).
 * Per view and page load: the app's own timing of its frame function (src/app/timing.ts) over a trace of
 * SESSION_FRAME_FRAMES consecutive frames (default 600): the median and the mean of the whole frame function
 * and of its `sim` stage. SESSION_FRAME_LOADS fresh page loads (default 5); the file and the log give every
 * load, the median load and the range. SESSION_FRAME_LABEL names the run (an A/B has one label per arm:
 * the arms' pages are two commits, served one after the other by two runs of this spec).
 *
 *   SESSION_FRAME_LABEL=<arm> node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/integration/session-frame.perf.spec.ts --project=perf
 *
 * Output: out/session-switch/session-frame-<label>.json.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, test, waitIdle, withGpuLock } from '../harness';

test.use({ viewport: { width: 2560, height: 1440 } });
test.setTimeout(60 * 60_000);

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const OUT = path.join(ROOT, 'out', 'session-switch');
const LABEL = (process.env.SESSION_FRAME_LABEL ?? 'run').replace(/[^a-z0-9-]/gi, '-');
const LOADS = Math.max(1, Number(process.env.SESSION_FRAME_LOADS ?? 5));
const FRAMES = Math.max(120, Math.min(4000, Number(process.env.SESSION_FRAME_FRAMES ?? 600)));
const BOOT_MS = 300_000;

interface View {
  name: string;
  page: string;
  /** The physics warp the view is measured at. */
  warp: number;
}

const VIEWS: readonly View[] = [
  { name: 'pad, 1x', page: '/?scenario=lunar-direct&governor=off&mute=1&capturepill=0', warp: 1 },
  { name: 'low orbit, 1x', page: '/?scenario=qa-leo&governor=off&mute=1&capturepill=0', warp: 1 },
  { name: 'low orbit, 4x physics warp', page: '/?scenario=qa-leo&governor=off&mute=1&capturepill=0', warp: 4 },
];

interface Sample {
  view: string;
  load: number;
  frames: number;
  /** The whole frame function, ms. */
  frameMedian: number;
  frameMean: number;
  /** Its `sim` stage (the session's advance and snapshot), ms. */
  simMedian: number;
  simMean: number;
  /** The clock rate the trace ran at and the vessels of the snapshot, as the app states them. */
  warpFactor: number;
  vessels: number;
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? Number.NaN : s[Math.floor((s.length - 1) / 2)]!;
};
const mean = (xs: readonly number[]): number => (xs.length === 0 ? Number.NaN : xs.reduce((a, x) => a + x, 0) / xs.length);

/** Who holds the machine's slots now (the gate's own words), for the record of what ran beside the measurement. */
const machineLoad = (): string => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'dev', 'heavy.mjs'), '--status'], { encoding: 'utf8', timeout: 30_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().replace(/\s+/g, ' ');
};

/** Raise the physics warp with the app's own key until the clock runs at `factor`. */
async function warpTo(page: Page, factor: number): Promise<void> {
  for (let presses = 0; presses < 8; presses++) {
    const now = await page.evaluate(() => window.__app!.brief().warpFactor);
    if (now >= factor) break;
    await page.keyboard.press('Period');
    await page.evaluate(() => window.__test!.waitFrames(4));
  }
  expect(await page.evaluate(() => window.__app!.brief().warpFactor), `the clock rate asked for (${factor}x)`).toBe(factor);
}

/** One trace of FRAMES consecutive frames of the app's frame function. */
async function trace(page: Page): Promise<{ total: number[]; sim: number[] }> {
  return page.evaluate(async (frames) => {
    const app = window.__app!;
    const first = app.frames();
    app.startCpuTrace(frames);
    while (app.frames() < first + frames + 2) await window.__test!.waitFrames(8);
    const t = app.takeCpuTrace();
    if (!t) throw new Error('session-frame: the app kept no trace');
    return { total: t.total, sim: t.sim };
  }, FRAMES);
}

test("the session in the app's frame: the frame function and its sim stage at the pad and in orbit", async ({ page }) => {
  const samples: Sample[] = [];
  const beside = { start: machineLoad(), end: '' };
  await withGpuLock(async () => {
    for (let load = 1; load <= LOADS; load++) {
      for (const view of VIEWS) {
        // The two orbit views are one page load: the 4x trace follows the 1x trace of the same flight.
        const samePage = view.warp > 1 && samples.at(-1)?.view === 'low orbit, 1x' && samples.at(-1)?.load === load;
        if (!samePage) {
          await openPage(page, view.page, { timeoutMs: BOOT_MS });
          if (samples.length === 0) await assertDiscreteGpu(page);
          await waitIdle(page, 8, BOOT_MS);
        }
        if (view.warp > 1) await warpTo(page, view.warp);
        await page.evaluate(() => window.__test!.waitFrames(30));
        const t = await trace(page);
        const brief = await page.evaluate(() => {
          const b = window.__app!.brief();
          return { warpFactor: b.warpFactor, vessels: b.vessels, paused: b.paused };
        });
        expect(brief.paused, `${view.name}: the flight runs`).toBe(false);
        expect(t.total.length, `${view.name}: frames traced`).toBeGreaterThanOrEqual(FRAMES);
        const sample: Sample = { view: view.name, load, frames: t.total.length, frameMedian: median(t.total), frameMean: mean(t.total), simMedian: median(t.sim), simMean: mean(t.sim), warpFactor: brief.warpFactor, vessels: brief.vessels };
        samples.push(sample);
        console.log(`[session-frame ${LABEL}] load ${load} of ${LOADS}, ${view.name}: the frame function median ${sample.frameMedian.toFixed(3)} ms, mean ${sample.frameMean.toFixed(3)} ms; its sim stage median ${sample.simMedian.toFixed(4)} ms, mean ${sample.simMean.toFixed(4)} ms (${sample.frames} frames, ${sample.vessels} vessel(s), ${sample.warpFactor}x)`);
      }
    }
  });
  beside.end = machineLoad();
  const spread = VIEWS.map((view) => {
    const of = (pick: (s: Sample) => number): { median: number; min: number; max: number; loads: number[] } => {
      const xs = samples.filter((s) => s.view === view.name).map(pick);
      return { median: median(xs), min: Math.min(...xs), max: Math.max(...xs), loads: xs };
    };
    return { view: view.name, frameMedian: of((s) => s.frameMedian), frameMean: of((s) => s.frameMean), simMedian: of((s) => s.simMedian), simMean: of((s) => s.simMean) };
  });
  for (const s of spread) {
    console.log(
      `[session-frame ${LABEL}] ${s.view}, ${LOADS} load(s): the frame function's median ${s.frameMedian.median.toFixed(3)} ms (${s.frameMedian.min.toFixed(3)} to ${s.frameMedian.max.toFixed(3)}); ` +
        `the sim stage's mean ${s.simMean.median.toFixed(4)} ms (${s.simMean.min.toFixed(4)} to ${s.simMean.max.toFixed(4)}), median ${s.simMedian.median.toFixed(4)} ms (${s.simMedian.min.toFixed(4)} to ${s.simMedian.max.toFixed(4)})`,
    );
  }
  console.log(`[session-frame ${LABEL}] beside the measurement, at its start: ${beside.start.slice(0, 600)} | at its end: ${beside.end.slice(0, 600)}`);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `session-frame-${LABEL}.json`), JSON.stringify({ at: new Date().toISOString(), label: LABEL, commit: process.env.FTO_HARNESS_COMMIT ?? null, viewport: [2560, 1440], frames: FRAMES, loads: LOADS, spread, beside, samples }, null, 2));
  expect(samples.length).toBe(VIEWS.length * LOADS);
});
