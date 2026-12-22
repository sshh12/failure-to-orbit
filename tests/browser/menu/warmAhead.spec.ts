/**
 * THE NEXT SCREENS RASTERED AHEAD (shell.ts `warmAhead`): Chrome compiles a raster pipeline
 * (Skia Graphite on D3D11, `CreatePipelineAsyncEvent::InitializeImpl` labelled `RP((...` in its GPU process) for each
 * kind of paint the first time a frame rasters it, and its raster waits for the compile; at the title's key the hub
 * and "Choose a craft" stood 50 to 100 ms three times (app-integration-1, run l2t).
 *
 *   1. THE COMPILES MOVE BEFORE THE KEY. Arms on the shell lab, each in a browser of its own (a fresh profile:
 *      no pipeline of another arm's), traced from the page's start to 60 frames after "Choose a craft": `&warm=0`,
 *      the page as it ships, and (for comparison) its warm roots drawn at an opacity of 0.001. The title, the key
 *      as soon as the warm-up is done (arms on) or the title offers it
 *      (arm off), Enter to the hub, Enter to "Choose a craft". Per arm: the raster pipelines compiled before the key
 *      and after it, by label, and the longest wait of the GPU process's raster after the key. Every raster
 *      pipeline the arm off compiles after the key is compiled before the key in the arm on.
 *   1b. (menu-round, item 7) THE WARM-UP COMES BEFORE THE SCENE IS BUILT - the lab's shell ticks during the boot as
 *      the app's does, and the warm-up no longer waits for the scene's first frame: the warm roots go in before
 *      `lab:scene` (every feature started: the lab's stand-in for the app's first frame), and with the warm-up NO
 *      raster pipeline is compiled after it. Per arm, the title, the warm-up, the scene built (T1) and Play (T2) on
 *      the page's clock (traces: out/scratch/menu-round/warm-traces/).
 *   2. NOTHING OF IT IS SEEN OR MET: once done, no warm root is left; the shell's focus, scrims and state are those
 *      of the title before it; and a root of the warm kind (`.sh-root.sh-warm`) holding a bright full-screen panel
 *      changes no pixel of a frame-exact title (`deterministic=1&reduced=1&live=0`: two pictures without it are
 *      identical first).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/warmAhead.spec.ts --project=functional
 *   (class gpu: it traces the GPU process; it asserts no time)
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { chromeArgs } from '../chromeArgs';
import { assertDiscreteGpu, expect, openPage, test } from '../harness';
import { hooks, waitState } from './menuPage';

test.setTimeout(20 * 60_000);

const OUT = path.resolve('out', 'scratch', 'menu-round', 'warm-traces');

interface Compile {
  atMs: number;
  ms: number;
  label: string;
}

interface Arm {
  mode: Mode;
  /**
   * The lab's boot on the page's clock, ms (menu-round, item 7; labs/shell/main.ts marks): the title up (`lab:title`), the
   * scene built - the lab's stand-in for the app's first frame of the scene, T1 (`lab:scene`) - and Play offered, T2
   * (`lab:play`).
   */
  boot: { title: number | null; warm: number | null; scene: number | null; play: number | null };
  /** Raster pipelines compiled after the scene was built (the moving title and after: none may be, with the warm-up). */
  afterScene: Compile[];
  before: Compile[];
  after: Compile[];
  /** The longest waits of the GPU process's raster (`DoEndRasterCHROMIUM`) after the key, ms. */
  rasterWaitsAfter: number[];
  rasterWaitsBefore: number[];
  warmHook: { state: string; screens: string[]; pictures: number; shownAt: number | null; removedAt: number | null };
}

const isRaster = (label: string): boolean => label.startsWith('RP((');

/**
 * An arm: 'off' (`&warm=0`), 'on' (the page as it ships: warm roots drawn at 0.001), or 'held' - the warm roots
 * at an opacity of 0 held by a running opacity animation (a style of the test's over the shell's: does Chrome
 * raster a layer that a running animation could reveal, at 0?). Run j8 (pages of feb274d3) flew opacity 0 with
 * will-change: it moved NONE of the six compiles after the key; 0.001 moved five.
 */
type Mode = 'off' | 'on' | 'held';

async function flyArm(mode: Mode): Promise<Arm> {
  const warm = mode !== 'off';
  const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL ?? 'chrome', headless: !process.env.E2E_HEADED, args: chromeArgs() });
  try {
    const context = await browser.newContext({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
    const page: Page = await context.newPage();
    if (mode === 'held') {
      await page.addInitScript(() => {
        document.addEventListener('DOMContentLoaded', () => {
          const s = document.createElement('style');
          s.textContent = '@keyframes fl-held { from { opacity: 0; } to { opacity: 0; } } .sh-root.sh-warm { opacity: 0 !important; animation: fl-held 10s linear infinite !important; }';
          document.head.append(s);
        });
      });
    }
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, `warm-${mode}.json`);
    await browser.startTracing(page, { path: file, categories: ['gpu', 'gpu.dawn', 'blink.user_timing'] });
    await openPage(page, `/labs/shell/?governor=off&live=0${warm ? '' : '&warm=0'}`, { timeoutMs: 600_000 });
    await assertDiscreteGpu(page);
    await waitState(page, 'title');
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="begin"]')?.hidden === false, undefined, { timeout: 600_000 });
    const titleHooks = await hooks(page);
    if (warm) await page.waitForFunction(() => window.__shell!.hooks().warm.state === 'done', undefined, { timeout: 120_000 });
    await page.evaluate(() => window.__test!.waitFrames(30));
    const boot = await page.evaluate(() => {
      const at = (n: string): number | null => performance.getEntriesByName(n)[0]?.startTime ?? null;
      return { title: at('lab:title'), scene: at('lab:scene'), play: at('lab:play') };
    });
    const after = await hooks(page);
    expect(await page.evaluate(() => document.querySelectorAll('.sh-warm').length), 'no warm root is left').toBe(0);
    expect({ state: after.state, focus: after.focus, scrimRects: after.scrimRects, modal: after.modal }, "the title's state, focus and scrims after the warm-up").toEqual({ state: titleHooks.state, focus: titleHooks.focus, scrimRects: titleHooks.scrimRects, modal: titleHooks.modal });
    const key = await page.evaluate(() => {
      performance.mark('warm:key');
      return performance.now();
    });
    await page.keyboard.press('Enter');
    await waitState(page, 'hub/play');
    await page.evaluate(() => window.__test!.waitFrames(30));
    await page.keyboard.press('Enter');
    await waitState(page, 'deploy/vehicle');
    await page.evaluate(() => window.__test!.waitFrames(60));
    await browser.stopTracing();

    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { traceEvents?: TraceEvent[] } | TraceEvent[];
    const ev = Array.isArray(raw) ? raw : (raw.traceEvents ?? []);
    const mark = ev.find((e) => e.name === 'warm:key');
    if (!mark) throw new Error('the key\'s mark is not in the trace');
    const toPage = (ts: number): number => key + (ts - mark.ts) / 1000;
    const compiles = ev
      .filter((e) => e.ph === 'X' && e.name === 'CreatePipelineAsyncEvent::InitializeImpl' && typeof e.args?.label === 'string' && isRaster(e.args.label))
      .map((e) => ({ atMs: Number((toPage(e.ts) - key).toFixed(1)), ms: Number(((e.dur ?? 0) / 1000).toFixed(1)), label: String(e.args!.label).trim() }));
    const waits = ev.filter((e) => e.ph === 'X' && e.name === 'RasterDecoderImpl::DoEndRasterCHROMIUM::Flush').map((e) => ({ at: toPage(e.ts) - key, ms: (e.dur ?? 0) / 1000 }));
    const round = (x: number | null): number | null => (x === null ? null : Number(x.toFixed(1)));
    return {
      mode,
      boot: { title: round(boot.title), warm: round(after.warm.shownAt), scene: round(boot.scene), play: round(boot.play) },
      afterScene: boot.scene === null ? compiles : compiles.filter((c) => key + c.atMs >= boot.scene!),
      before: compiles.filter((c) => c.atMs < 0),
      after: compiles.filter((c) => c.atMs >= 0),
      rasterWaitsAfter: waits.filter((w) => w.at >= 0).map((w) => Number(w.ms.toFixed(1))).sort((a, b) => b - a).slice(0, 5),
      rasterWaitsBefore: waits.filter((w) => w.at < 0).map((w) => Number(w.ms.toFixed(1))).sort((a, b) => b - a).slice(0, 5),
      warmHook: { ...after.warm, shownAt: after.warm.shownAt === null ? null : Number((after.warm.shownAt - key).toFixed(1)), removedAt: after.warm.removedAt === null ? null : Number((after.warm.removedAt - key).toFixed(1)) },
    };
  } finally {
    await browser.close();
  }
}

interface TraceEvent {
  name?: string;
  ph?: string;
  ts: number;
  dur?: number;
  args?: { label?: unknown };
}

test('the hub and "Choose a craft" are rastered while the title stands: their raster pipelines exist before the key', async () => {
  const off = await flyArm('off');
  const on = await flyArm('on');
  const held = await flyArm('held');
  for (const a of [off, on, held]) {
    const s = (x: number | null): string => (x === null ? '-' : `${(x / 1000).toFixed(2)} s`);
    console.log(`[warm] arm ${a.mode.toUpperCase()}: THE BOOT - the title ${s(a.boot.title)}, the warm roots in ${s(a.boot.warm)}, THE SCENE BUILT (T1 of the lab) ${s(a.boot.scene)}, PLAY (T2) ${s(a.boot.play)}`);
    console.log(`[warm]   raster pipelines compiled after the scene was built: ${a.afterScene.length}${a.afterScene.length > 0 ? ` (${a.afterScene.map((c) => `${c.atMs} ms from the key, ${c.ms} ms: ${c.label}`).join('; ')})` : ''}`);
    console.log(`[warm] arm ${a.mode.toUpperCase()}: the warm-up ${JSON.stringify(a.warmHook)} (ms from the key)`);
    console.log(`[warm]   raster pipelines compiled before the key: ${a.before.length}; after it: ${a.after.length}; the longest raster waits after the key ${a.rasterWaitsAfter.join(', ')} ms, before it ${a.rasterWaitsBefore.join(', ')} ms`);
    for (const c of a.after) console.log(`[warm]   after the key  +${c.atMs} ms, ${c.ms} ms: ${c.label}`);
    if (a.mode !== 'off') for (const c of a.before.filter((x) => a.warmHook.shownAt !== null && x.atMs >= a.warmHook.shownAt - 50)) console.log(`[warm]   at the warm-up ${c.atMs} ms, ${c.ms} ms: ${c.label}`);
  }
  for (const a of [on, held]) {
    const after = new Set(a.after.map((c) => c.label));
    console.log(`[warm] arm ${a.mode}: of the arm off's compiles after the key, ${off.after.filter((c) => !after.has(c.label)).length} of ${off.after.length} are not compiled after the key here`);
  }
  expect(off.warmHook.state, 'the arm off has no warm-up').toBe('off');
  expect(on.warmHook.state).toBe('done');
  expect(on.warmHook.screens).toEqual(['hub/play', 'deploy/vehicle']);
  expect(off.after.length, 'the arm off compiles raster pipelines at the key (the finding)').toBeGreaterThan(0);
  const onBefore = new Set(on.before.map((c) => c.label));
  const onAfter = new Set(on.after.map((c) => c.label));
  const moved = off.after.filter((c) => onBefore.has(c.label) && !onAfter.has(c.label)).map((c) => c.label);
  const notMoved = off.after.filter((c) => !moved.includes(c.label)).map((c) => c.label);
  console.log(`[warm] of the arm off's ${off.after.length} compiles after the key, ${moved.length} are before the key with the warm-up; not moved: ${JSON.stringify(notMoved)}`);
  expect(notMoved, 'every raster pipeline the key compiled is compiled before it with the warm-up').toEqual([]);
  // Menu-round, item 7: the warm-up comes before the scene is built (the app: before its first frame), so that nothing
  // of it falls on the moving title.
  expect(on.boot.warm !== null && on.boot.scene !== null && on.boot.warm < on.boot.scene, 'the warm roots went in before the scene was built').toBe(true);
  expect(on.afterScene.map((c) => c.label), 'no raster pipeline is compiled after the scene was built, with the warm-up').toEqual([]);
});

test('a warm root, as the shell styles it, moves no pixel of what it lies over', async ({ page }) => {
  // The shipped rule, as the shell lab's page computes it for an element of the warm kind.
  await openPage(page, '/labs/shell/?governor=off&live=0&warm=0', { timeoutMs: 600_000 });
  await waitState(page, 'title');
  const rule = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.className = 'sh-root sh-warm';
    document.body.append(probe);
    const cs = getComputedStyle(probe);
    const r = { opacity: cs.opacity, willChange: cs.willChange, contain: cs.contain };
    probe.remove();
    return r;
  });
  console.log(`[warm] the warm root's style: ${JSON.stringify(rule)}`);
  // A still page (no clock, no animation): every level of every channel under it, a photo-like noise and text.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.setContent(`<html><body style="margin:0;background:#000"><canvas id="c" width="1280" height="720" style="display:block"></canvas>
    <p style="position:fixed;left:40px;top:300px;margin:0;font:600 48px sans-serif;color:#e8e2d8">Choose a craft · 12 345 m/s</p></body></html>`);
  await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const x = c.getContext('2d')!;
    const img = x.createImageData(1280, 720);
    let s = 12345;
    for (let i = 0; i < img.data.length; i += 4) {
      const p = i / 4;
      const col = p % 1280;
      const row = Math.floor(p / 1280);
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      img.data[i] = col % 256;
      img.data[i + 1] = row % 256;
      img.data[i + 2] = (s >>> 24) & 255;
      img.data[i + 3] = 255;
    }
    x.putImageData(img, 0, 0);
  });
  const frames = (n: number): Promise<void> => page.evaluate((k) => new Promise<void>((r) => { let i = 0; const f = (): void => { if (++i >= k) r(); else requestAnimationFrame(f); }; requestAnimationFrame(f); }), n);
  await frames(5);
  const a1 = await page.screenshot();
  await frames(5);
  const a2 = await page.screenshot();
  expect(a1.equals(a2), 'the still page is still').toBe(true);
  await page.evaluate((r) => {
    const f = document.createElement('div');
    f.style.cssText = `position:fixed;inset:0;opacity:${r.opacity};will-change:${r.willChange};contain:${r.contain}`;
    const panel = document.createElement('div');
    panel.style.cssText = 'position:absolute;inset:40px;border-radius:12px;background:linear-gradient(90deg,#fff,#f80,#000);box-shadow:0 0 40px #fff';
    f.append(panel);
    document.body.append(f);
  }, rule);
  await frames(5);
  const b = await page.screenshot();
  let differing = b.length === a2.length ? 0 : -1;
  if (differing === 0) for (let i = 0; i < b.length; i++) if (b[i] !== a2[i]) differing++;
  console.log(`[warm] a warm root (a bright panel, white to orange to black, and its glow) over every level of the page: ${differing} bytes of the PNG differ (-1: another length)`);
  expect(differing, 'the PNG with a warm root over the page is the PNG without it, byte for byte').toBe(0);
});
