/**
 * Page zoom as Chromium really reports it (review 2 of capability-settings, finding 6), and the gate's
 * calibration context under it. The reviewer could not set page zoom over the test protocol (the protocol's
 * scale factor is pinch zoom, and keys sent to a page do not reach the browser's own shortcuts). HOW THE
 * VALUES ARE OBTAINED HERE: Chrome is started on a fresh profile whose Preferences file sets the zoom level
 * before the first page opens (`partition.default_zoom_level`, and the same level for the page server's
 * host under `partition.per_host_zoom_levels`: what Ctrl + and the zoom menu write; a level is
 * log(zoom) / log(1.2)), with no viewport emulation, so the page is zoomed as a player's is. The page is the
 * development page with the program replaced by an empty module: the gate runs for real and nothing else.
 *
 * Asserted: the zoom took (the device pixel ratio is the unzoomed one times the zoom); `screen.width` and
 * `screen.height` do NOT change with it; the gate's display bucket is the same at every zoom (it was 44,
 * 45, 46, 43, 42 for a 2560 x 1440 screen at 1.1, 1.25, 1.5, 0.9, 0.75). The values go to
 * out/capability-settings/zoom.json and are the fixture of tests/unit/bench/gate.test.ts.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/gate/zoom.spec.ts --project=functional
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { chromeArgs } from '../chromeArgs';
import { appUrl, expect, test } from '../harness';

test.setTimeout(10 * 60_000);
// No emulation at all: a device scale factor forced by the test runner would hide what the zoom does to the ratio.
test.use({ viewport: null, deviceScaleFactor: undefined });

const OUT = path.resolve(import.meta.dirname, '..', '..', '..', 'out', 'capability-settings');
const ZOOMS = [1, 1.1, 1.25, 1.5, 0.9, 0.75];

interface Row {
  zoom: number;
  screen: [number, number];
  avail: [number, number];
  dpr: number;
  inner: [number, number];
  outer: [number, number];
  reportDisplayPx: [number, number];
  reportDpr: number;
  bucket: number;
  gate: string;
}

test('page zoom moves the device pixel ratio and not the screen; the gate display bucket does not move with it', async () => {
  const rows: Row[] = [];
  const host = new URL(appUrl('/')).hostname;
  for (const zoom of ZOOMS) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-zoom-'));
    const level = Math.log(zoom) / Math.log(1.2);
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ partition: { default_zoom_level: { x: level }, per_host_zoom_levels: { x: { [host]: { last_modified: '13370000000000000', zoom_level: level } } } } }));
    const context = await chromium.launchPersistentContext(profile, { channel: process.env.E2E_CHANNEL ?? 'chrome', headless: !process.env.E2E_HEADED, args: [...chromeArgs(), '--window-size=1600,900'], viewport: null, deviceScaleFactor: undefined });
    try {
      // The program is not what is looked at here: an empty module in its place (the gate asks for it after its pass).
      await context.route('**/src/app/main.ts*', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'window.__programAsked = true;' }));
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(appUrl('/'));
      await page.waitForFunction(() => window.__ftoGate !== undefined, undefined, { timeout: 60_000 });
      rows.push(
        await page.evaluate(
          (z): Row => ({
            zoom: z,
            screen: [screen.width, screen.height],
            avail: [screen.availWidth, screen.availHeight],
            dpr: window.devicePixelRatio,
            inner: [window.innerWidth, window.innerHeight],
            outer: [window.outerWidth, window.outerHeight],
            reportDisplayPx: window.__ftoGate!.report.displayPx,
            reportDpr: window.__ftoGate!.report.dpr,
            bucket: window.__ftoGate!.context.displayBucket,
            gate: document.documentElement.dataset['gate'] ?? '',
          }),
          zoom,
        ),
      );
    } finally {
      await context.close();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    }
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'zoom.json'), JSON.stringify({ at: new Date().toISOString(), how: 'a fresh Chrome profile per zoom with partition.default_zoom_level and per_host_zoom_levels set in Default/Preferences; no viewport emulation', rows }, null, 2));
  const base = rows[0]!;
  /** What the bucket was made of before: the screen times the ratio. */
  const was = (r: Row): number => Math.round(2 * Math.log2(Math.round(r.screen[0] * r.dpr) * Math.round(r.screen[1] * r.dpr)));
  for (const r of rows) console.log(`[zoom] ${Math.round(100 * r.zoom)} %: screen ${r.screen.join(' x ')} (available ${r.avail.join(' x ')}), devicePixelRatio ${r.dpr.toFixed(4)}, inner ${r.inner.join(' x ')}, outer ${r.outer.join(' x ')}; the report's displayPx ${r.reportDisplayPx.join(' x ')}; display bucket ${r.bucket} (screen x ratio gave ${was(r)}); gate ${r.gate}`);
  for (const r of rows) {
    // The zoom took: the ratio is the unzoomed one times the zoom (Chrome's zoom steps are exact to a few parts in a thousand).
    expect(r.dpr / base.dpr, `zoom ${r.zoom}: the device pixel ratio`).toBeCloseTo(r.zoom, 1);
    expect(Math.abs(r.dpr / base.dpr - r.zoom), `zoom ${r.zoom}: the device pixel ratio`).toBeLessThan(0.03);
    // The screen does not move with the zoom; the window's CSS size does.
    expect(r.screen, `zoom ${r.zoom}: screen`).toEqual(base.screen);
    expect(Math.abs(r.inner[0] * r.zoom - base.inner[0]), `zoom ${r.zoom}: inner width`).toBeLessThan(4);
    // And so the gate's bucket is the same at every zoom.
    expect(r.bucket, `zoom ${r.zoom}: display bucket`).toBe(base.bucket);
    expect(r.reportDpr).toBe(r.dpr);
  }
  // What it was: the screen times the ratio moved the bucket at the larger steps.
  expect(new Set(rows.map(was)).size).toBeGreaterThan(1);
});
