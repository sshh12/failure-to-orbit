/**
 * THE HUD'S LATER LOOKS RASTERED AHEAD (flight-ui-11's B35; src/ui/hud/hud.ts `warm`,
 * src/ui/hud/warmRoots.ts). Chrome's GPU process compiles a raster pipeline (Skia Graphite on D3D11,
 * `CreatePipelineAsyncEvent::InitializeImpl` labelled `RP((...`) for each kind of paint the first time a frame
 * rasters it, and the frame's raster waits for it: 33 to 77 ms in the mission's `tli:align` when the HUD first
 * showed its burn panel and its maneuver hold (app-integration-1, run m9's trace).
 *
 * Two arms on the flight-ui lab, each in a browser of its own (a fresh profile: no pipeline of the other arm's),
 * traced from the page's start: `&warm=0` (no warm-up) and the HUD as it ships (warm copies at its mount). The
 * lab's low orbit stands for the flight's first frames; once the HUD has drawn 90 frames (and the warm-up is done)
 * the mark `hud:later` is set and the looks a flight shows later are turned on one after another, 20 frames
 * apart: the staging lock, a maneuver node due in seconds (the burn panel, pulsing) held by SAS maneuver, the
 * Moon targeted, a prediction on the landing target's panel, a skin near its limit (the entry panel), two
 * notifications, the map view, the cockpit view, the key help, the mission failed. Per arm: the raster pipelines
 * compiled before the mark and after it, by label, and the longest raster waits after it. THE LINE (the lead's
 * decision, flight-view round 2: the wait a frame feels, not a count of compiles): with the warm-up, NO RASTER FLUSH
 * AFTER THE MARK WAITS LONGER THAN HALF A FRAME AT 60 HZ (8.3 ms; `RasterDecoderImpl::DoEndRasterCHROMIUM::Flush`);
 * the count of pipelines compiled after the mark is printed (a partial repaint's 'w/ msaa load' variants of 0.0 to
 * 0.2 ms each remain), and every box of the warm copies lies inside their frame (`warm.outside` 0: Chrome rasters
 * nothing outside it). The arm without the warm-up says what the warm-up moved. A perf spec of its own class: it
 * asserts a wait, so it is flown in class gpu, three flights (`--repeat-each=3`), all under the line.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/flight-ui/hudWarm.spec.ts --project=functional --repeat-each=3
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { chromeArgs } from '../chromeArgs';
import { assertDiscreteGpu, expect, openPage, test } from '../harness';

test.setTimeout(15 * 60_000);

const OUT = path.resolve('out', 'scratch', 'flight-view', 'hud-warm-traces');

interface Compile {
  atMs: number;
  ms: number;
  label: string;
}
interface TraceEvent {
  name?: string;
  ph?: string;
  ts: number;
  dur?: number;
  args?: { label?: unknown };
}
/** Half a frame at 60 Hz, ms: the longest a raster flush after the mark may wait with the warm-up. */
const HALF_FRAME_MS = 8.3;

interface Arm {
  warm: boolean;
  hook: { state: string; roots: number; shownAt: number | null; removedAt: number | null; outside: number; outsideWhat: readonly string[] };
  before: Compile[];
  after: Compile[];
  rasterWaitsAfter: number[];
  steps: { name: string; atMs: number }[];
}

const isRaster = (label: string): boolean => label.startsWith('RP((');

async function flyArm(warm: boolean): Promise<Arm> {
  const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL ?? 'chrome', headless: !process.env.E2E_HEADED, args: chromeArgs() });
  try {
    const context = await browser.newContext({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
    const page: Page = await context.newPage();
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, `hud-warm-${warm ? 'on' : 'off'}-${test.info().repeatEachIndex}.json`);
    await browser.startTracing(page, { path: file, categories: ['gpu', 'gpu.dawn', 'blink.user_timing'] });
    await openPage(page, `/labs/flight-ui/?scene=lowOrbit&view=chase${warm ? '' : '&warm=0'}`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.waitForFunction(() => window.__flightUi!.frameCount() >= 90, undefined, { timeout: 120_000 });
    if (warm) await page.waitForFunction(() => window.__flightUi!.hudWarm().state === 'done', undefined, { timeout: 60_000 });
    const hook = await page.evaluate(() => window.__flightUi!.hudWarm());
    expect(await page.evaluate(() => document.querySelectorAll('.hud-warm').length), 'no warm copy is left').toBe(0);
    const mark = await page.evaluate(() => {
      performance.mark('hud:later');
      return performance.now();
    });
    const steps: { name: string; atMs: number }[] = [];
    const step = async (name: string, act: () => Promise<unknown>): Promise<void> => {
      steps.push({ name, atMs: Number(((await page.evaluate(() => performance.now())) - mark).toFixed(1)) });
      await act();
      await page.evaluate(() => window.__test!.waitFrames(20));
    };
    await step('staging lock', () => page.evaluate(() => window.__flightUi!.setLate({ lockout: true })));
    await step('maneuver node due in 4 s, SAS maneuver', () =>
      page.evaluate(() => {
        const c = window.__test!.commands!;
        const id = c.addNode(window.__test!.state()!.ut + 4);
        c.setNode(id, { dv: { prograde: 40, normal: 0, radial: 0 } });
        c.setSasMode('maneuver');
      }),
    );
    await step('Moon targeted', () => page.evaluate(() => window.__test!.commands!.setTarget({ kind: 'body', id: 'moon' })));
    await step('prediction on the landing target', () => page.evaluate(() => window.__flightUi!.setLate({ predicted: 'entry' })));
    await step('skin near its limit (entry panel)', () => page.evaluate(() => window.__flightUi!.setLate({ thermal: true })));
    await step('notifications', () =>
      page.evaluate(() => {
        window.__flightUi!.notify('Staging interlock', 'caution');
        window.__flightUi!.notify('Entered the Moon’s sphere of influence', 'info');
      }),
    );
    await step('map view', () => page.evaluate(() => window.__test!.setView('map')));
    await step('cockpit view', () => page.evaluate(() => window.__test!.setView('cockpit')));
    await step('chase view', () => page.evaluate(() => window.__test!.setView('chase')));
    await step('key help', () => page.keyboard.press('Backquote'));
    await step('key help closed', () => page.keyboard.press('Backquote'));
    await step('mission failed', () => page.evaluate(() => window.__flightUi!.setLate({ failed: true })));
    await page.evaluate(() => window.__test!.waitFrames(60));
    await browser.stopTracing();

    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { traceEvents?: TraceEvent[] } | TraceEvent[];
    const ev = Array.isArray(raw) ? raw : (raw.traceEvents ?? []);
    const m = ev.find((e) => e.name === 'hud:later');
    if (!m) throw new Error("the mark 'hud:later' is not in the trace");
    const rel = (ts: number): number => Number(((ts - m.ts) / 1000).toFixed(1));
    const compiles = ev
      .filter((e) => e.ph === 'X' && e.name === 'CreatePipelineAsyncEvent::InitializeImpl' && typeof e.args?.label === 'string' && isRaster(e.args.label))
      .map((e) => ({ atMs: rel(e.ts), ms: Number(((e.dur ?? 0) / 1000).toFixed(1)), label: String(e.args!.label).trim() }));
    const waits = ev.filter((e) => e.ph === 'X' && e.name === 'RasterDecoderImpl::DoEndRasterCHROMIUM::Flush' && e.ts >= m.ts).map((e) => Number(((e.dur ?? 0) / 1000).toFixed(1)));
    return {
      warm,
      hook: { ...hook, shownAt: hook.shownAt === null ? null : Number((hook.shownAt - mark).toFixed(1)), removedAt: hook.removedAt === null ? null : Number((hook.removedAt - mark).toFixed(1)) },
      before: compiles.filter((c) => c.atMs < 0),
      after: compiles.filter((c) => c.atMs >= 0),
      rasterWaitsAfter: waits.sort((a, b) => b - a).slice(0, 5),
      steps,
    };
  } finally {
    await browser.close();
  }
}

test("the HUD's later looks are rastered at its mount: no raster flush waits longer than half a frame when a flight first shows them", async () => {
  const off = await flyArm(false);
  const on = await flyArm(true);
  console.log(`[hud-warm] FLIGHT ${test.info().repeatEachIndex + 1}`);
  for (const a of [off, on]) {
    console.log(`[hud-warm] arm ${a.warm ? 'ON' : 'OFF'}: the warm-up ${JSON.stringify(a.hook)} (ms from the mark hud:later)`);
    console.log(`[hud-warm]   raster pipelines compiled before the mark: ${a.before.length}; after it: ${a.after.length} (${a.after.reduce((t, c) => t + c.ms, 0).toFixed(1)} ms); the longest raster waits after it ${a.rasterWaitsAfter.join(', ')} ms (the line: ${HALF_FRAME_MS} ms)`);
    for (const c of a.after) {
      const at = [...a.steps].reverse().find((s) => s.atMs <= c.atMs);
      console.log(`[hud-warm]   after the mark +${c.atMs} ms (${at ? at.name : 'before the first step'}), ${c.ms} ms: ${c.label}`);
    }
    if (a.warm && a.hook.shownAt !== null) for (const c of a.before.filter((x) => x.atMs >= a.hook.shownAt! - 50 && x.atMs <= a.hook.removedAt! + 200)) console.log(`[hud-warm]   at the warm-up ${c.atMs} ms, ${c.ms} ms: ${c.label}`);
  }
  fs.writeFileSync(path.join(OUT, `hud-warm-arms-${test.info().repeatEachIndex}.json`), JSON.stringify({ off, on }, null, 2));
  expect(on.hook.state, 'the warm-up ran').toBe('done');
  expect(on.hook.roots).toBeGreaterThan(0);
  expect(on.hook.outside, `boxes of the warm copies with no part in their frame (not rastered): ${on.hook.outsideWhat.join(' | ')}`).toBe(0);
  expect(off.hook.state).toBe('off');
  expect(on.rasterWaitsAfter[0] ?? 0, `the longest raster flush after the mark, with the warm-up (compiles after it: ${on.after.map((c) => `${c.atMs} ms ${c.ms} ms ${c.label}`).join(' | ')})`).toBeLessThanOrEqual(HALF_FRAME_MS);
});
