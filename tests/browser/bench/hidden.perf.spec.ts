/**
 * A tab that is REALLY hidden (capability-settings, review finding 3): `document.visibilityState` is 'hidden'
 * and the browser draws no frame in it, while the calibration waits, says so, stores nothing, and goes on
 * when the tab is shown again; hidden under a shot, the shot is flown again; hidden under every flight of a
 * shot, the calibration is aborted and nothing is stored (so no score can be sent: the score is read from
 * the stored record only).
 *
 * WHY THIS SPEC STARTS ITS OWN CHROME. A page that Playwright launches is kept "focused and visible" by
 * `Emulation.setFocusEmulationEnabled` on Playwright's own DevTools session; switching it off on a second
 * session changes nothing (runs 6 and 7 of 2026-12-01: another tab in front, a tab activated in the window
 * and a minimised window all left `document.visibilityState` at 'visible', headless and headed). So the
 * installed Chrome is started here as a player's browser is (the harness's WebGPU flags, WITHOUT its flags
 * against backgrounding and occlusion) and attached to with `connectOverCDP(..., { noDefaults: true })`,
 * which leaves the default context without Playwright's overrides: no focus emulation. Then, in this order
 * until `document.visibilityState` reads 'hidden':
 *   1. another tab of the same window is brought to the front (`Page.bringToFront`);
 *   2. a tab created over the protocol is activated (`Target.createTarget`, `Target.activateTarget`);
 *   3. the window is minimised (`Browser.setWindowBounds`).
 * First in new-headless Chrome, and when nothing hides the page there, in a headed window (E2E_HEADED=1 goes
 * straight to the headed window). The test FAILS when no way hides the page: there is no emulated stand-in.
 * Which browser and which way it was is in the log and in out/capability-settings/calibration.json
 * (`hiddenTab.how`). The Chrome it starts is closed and its profile directory removed, whatever happens.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/bench/hidden.perf.spec.ts --project=perf
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { CalibrationResult } from '@/bench';
import { chromeArgs } from '../chromeArgs';
import { assertDiscreteGpu, expect, openPage, test, withGpuLock } from '../harness';

test.setTimeout(30 * 60_000);

const OUT = path.resolve(import.meta.dirname, '..', '..', '..', 'out', 'capability-settings');
const CHROME = [process.env.E2E_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter((p): p is string => !!p);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const state = (page: Page): Promise<string> => page.evaluate(() => document.visibilityState);
const until = async (page: Page, want: string, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await state(page)) === want) return true;
  return (await state(page)) === want;
};

interface Launched {
  mode: 'new headless' | 'headed';
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

/** The installed Chrome as a player's (no flag against backgrounding or occlusion), attached to without Playwright's overrides. */
async function launch(headed: boolean): Promise<Launched> {
  const exe = CHROME.find((p) => fs.existsSync(p));
  if (!exe) throw new Error(`no Chrome at ${CHROME.join(' or ')} (E2E_CHROME_PATH names another)`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-hidden-'));
  const args = [...chromeArgs().filter((a) => !/background|Occlusion/i.test(a)), '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=2560,1440', ...(headed ? [] : ['--headless=new']), 'about:blank'];
  const child: ChildProcess = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const close = async (browser?: Browser): Promise<void> => {
    await browser?.close().catch(() => undefined);
    child.kill();
    await sleep(1500);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let err = '';
      const timer = setTimeout(() => reject(new Error(`Chrome gave no DevTools address in 30 s: ${err.slice(-400)}`)), 30_000);
      child.stderr!.on('data', (d: Buffer) => {
        err += d.toString();
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('exit', (code) => reject(new Error(`Chrome exited (${code}) before it listened: ${err.slice(-400)}`)));
    });
    const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    const context = browser.contexts()[0]!;
    const page = context.pages()[0] ?? (await context.newPage());
    await page.setViewportSize({ width: 2560, height: 1440 });
    return { mode: headed ? 'headed' : 'new headless', browser, context, page, close: () => close(browser) };
  } catch (e) {
    await close();
    throw e;
  }
}

interface Hider {
  how: string;
  hide(): Promise<void>;
  show(): Promise<void>;
}

/** Find a way that really hides `page`, leave it SHOWN, and return the way; null (with what was tried) when none does. */
async function hider(l: Launched, tried: string[]): Promise<Hider | null> {
  const { context, page, browser } = l;
  const check = async (h: Hider): Promise<Hider | null> => {
    await h.hide();
    const hidden = await until(page, 'hidden', 4000);
    await h.show();
    const shown = await until(page, 'visible', 4000);
    tried.push(`${l.mode}, ${h.how}: hidden ${hidden}, shown again ${shown}`);
    return hidden && shown ? h : null;
  };
  // 1. Another tab of the window in front.
  const other = await context.newPage();
  await other.goto('about:blank');
  await page.bringToFront();
  const byPage = await check({ how: 'another tab brought to the front', hide: () => other.bringToFront(), show: () => page.bringToFront() });
  if (byPage) return byPage;
  await other.close();
  // 2. A tab created and activated over the protocol.
  const cdp = await browser.newBrowserCDPSession();
  const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: { targetId: string; type: string; url: string }[] };
  const self = targetInfos.find((t) => t.type === 'page' && t.url === page.url());
  if (self) {
    const { targetId } = (await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: true })) as { targetId: string };
    const byTab = await check({
      how: 'a tab activated over the protocol',
      hide: async () => void (await cdp.send('Target.activateTarget', { targetId })),
      show: async () => void (await cdp.send('Target.activateTarget', { targetId: self.targetId })),
    });
    if (byTab) return byTab;
    await cdp.send('Target.closeTarget', { targetId });
  }
  // 3. The window minimised.
  const own = await context.newCDPSession(page);
  const { windowId } = (await own.send('Browser.getWindowForTarget')) as { windowId: number };
  return check({
    how: 'the window minimised',
    hide: async () => void (await own.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })),
    show: async () => void (await own.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })),
  });
}

type Outcome = { ok: true; result: CalibrationResult } | { ok: false; name: string; message: string };
const start = (page: Page): Promise<Outcome> =>
  page.evaluate(() =>
    window.__bench!.calibrate().then(
      (result) => ({ ok: true as const, result }),
      (e: Error) => ({ ok: false as const, name: e.name, message: e.message }),
    ),
  );
/** What the page shows and holds now (asked by a timer-driven evaluate: a hidden page has no animation frames). */
const look = (page: Page): Promise<{ visibility: string; frame: number; phases: string[]; info: string; stored: boolean }> =>
  page.evaluate(() => ({
    visibility: document.visibilityState,
    frame: window.__lab!.renderer.frameContext?.frameIndex ?? 0,
    phases: window.__bench!.progress.map((p) => `${p.phase}:${p.index}:${p.label}`),
    info: document.getElementById('info')!.textContent ?? '',
    stored: window.__bench!.stored() !== null,
  }));
/** Until the n-th flight of the shot with this step index has begun to load (each flight reports "loading the scene" once). */
const flight = (page: Page, index: number, n: number): Promise<unknown> =>
  page.waitForFunction(([i, count]) => window.__bench!.progress.filter((p) => p.index === i && /loading the scene/.test(p.label)).length >= count!, [index, n] as const, { timeout: 120_000, polling: 100 });

test('a really hidden tab: the calibration waits and says so, stores nothing, flies a shot again, and aborts when every flight was hidden', async () => {
  await withGpuLock(async () => {
    const tried: string[] = [];
    let l: Launched | null = null;
    let h: Hider | null = null;
    for (const headed of process.env.E2E_HEADED ? [true] : [false, true]) {
      l = await launch(headed);
      try {
        await openPage(l.page, '/labs/bench/', { timeoutMs: 240_000 });
        await assertDiscreteGpu(l.page);
        h = await hider(l, tried);
      } catch (e) {
        await l.close();
        throw e;
      }
      if (h) break;
      await l.close();
      l = null;
    }
    if (!l || !h) throw new Error(`no way hid the page: ${tried.join('; ')}`);
    const { page } = l;
    try {
      console.log(`[hidden] ${l.mode} Chrome without focus emulation; the tab is hidden by: ${h.how} (tried: ${tried.join('; ')})`);
      expect((await page.evaluate(() => window.__bench!.warmUp())).failed).toEqual([]);
      await page.evaluate(() => window.__bench!.forget());

      // A. Hidden before the start: it waits, says so, draws nothing, stores nothing.
      await h.hide();
      expect(await until(page, 'hidden', 4000)).toBe(true);
      const before = await look(page);
      const first = start(page);
      await page.waitForFunction(() => window.__bench!.progress.some((p) => p.phase === 'waiting'), undefined, { timeout: 20_000, polling: 250 });
      await sleep(3000);
      const waiting = await look(page);
      expect(waiting.visibility).toBe('hidden');
      expect(waiting.phases).toEqual(['waiting:1:bring this tab to the front to go on']);
      expect(waiting.info).toMatch(/paused · bring this tab to the front/);
      expect(waiting.stored).toBe(false);
      // A hidden tab gets no animation frame: next to nothing was drawn in three seconds (a visible one draws about 180).
      expect(waiting.frame - before.frame).toBeLessThan(10);

      // B. Shown: it goes on. Hidden again under the second shot's first flight: that shot is flown again.
      await h.show();
      await flight(page, 3, 1);
      await sleep(1500);
      await h.hide();
      expect(await until(page, 'hidden', 4000)).toBe(true);
      const under = await look(page);
      await sleep(1500);
      const still = await look(page);
      expect(still.visibility).toBe('hidden');
      expect(still.stored).toBe(false);
      await h.show();
      const done = await first;
      const after = await look(page);
      expect(done.ok).toBe(true);
      const result = (done as Extract<Outcome, { ok: true }>).result;
      const flights3 = after.phases.filter((p) => /^shot:3:.*loading the scene/.test(p)).length;
      console.log(`[hidden] A: ${waiting.frame - before.frame} frames drawn in 3 s hidden, "${waiting.info.split('\n').pop()}"; B: hidden under shot 3 (${under.phases.at(-1)}), flights of shot 3: ${flights3}; result ${result.outcome} ${result.preset}, frames ${result.shots.map((s) => s.frames).join('/')}, cpuScore ${result.cpuScore}; stored ${after.stored}`);
      expect(flights3).toBeGreaterThanOrEqual(2);
      expect(result.outcome).toBe('calibrated');
      expect(result.preset).toBe('ultra');
      expect(result.shots.every((s) => s.frames >= 60)).toBe(true);
      expect(after.stored).toBe(true);

      // C. A machine that was never calibrated, and a tab hidden under EVERY flight of a shot: aborted, nothing stored.
      await page.evaluate(() => window.__bench!.forget());
      expect((await look(page)).stored).toBe(false);
      const second = start(page);
      let hiddenFlights = 0;
      for (let n = 1; n <= 4; n++) {
        // (The calibration ends under us after the last flight: the wait for a further one is then cut short by its result.)
        const begun = await Promise.race([flight(page, 2, n).then(() => true), second.then(() => false)]);
        if (!begun) break;
        await sleep(1200);
        await h.hide();
        expect(await until(page, 'hidden', 4000)).toBe(true);
        hiddenFlights++;
        await sleep(800);
        await h.show();
        expect(await until(page, 'visible', 4000)).toBe(true);
      }
      const aborted = await second;
      const end = await look(page);
      console.log(`[hidden] C: hidden under ${hiddenFlights} flights of shot 2 -> ${aborted.ok ? 'a result' : `${aborted.name}: ${aborted.message}`}; stored ${end.stored}`);
      expect(aborted.ok).toBe(false);
      expect(aborted).toMatchObject({ name: 'CalibrationAborted' });
      expect((aborted as Extract<Outcome, { ok: false }>).message).toMatch(/not visible/);
      expect(hiddenFlights).toBe(3);
      // Nothing stored: the app reads the score it sends from the stored record, so nothing is sent either.
      expect(end.stored).toBe(false);
      expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);

      const file = path.join(OUT, 'calibration.json');
      const record = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
      record['hiddenTab'] = { browser: l.mode, how: h.how, tried, waiting: { framesIn3s: waiting.frame - before.frame, visibility: waiting.visibility, phases: waiting.phases, info: waiting.info, stored: waiting.stored }, underShot: { visibility: still.visibility, flightsOfShot3: flights3, stored: still.stored }, result, storedAfter: after.stored, aborted: { hiddenFlights, outcome: aborted, stored: end.stored } };
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(record, null, 2));
    } finally {
      await l.close();
    }
  });
});
