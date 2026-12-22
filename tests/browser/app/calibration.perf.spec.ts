/**
 * THE CALIBRATION IN THE GAME (app-integration-1; ARCHITECTURE 23, 24; src/app/calibration.ts, graphics.ts,
 * game.ts `firstCalibration`), in real Chrome on the discrete GPU at 2560 x 1440, under the GPU lock:
 *
 *  1. FROM A CLEAN PROFILE: the title stands on the starting preset of the adapter's class and is never held by
 *     the calibration; the title's key opens the hub; when the shots' data is resident the shell's side state
 *     `calibrate` is entered BY THE PAGE (`Shell.calibrate()`): one plate, no key reaching the menu under it, a
 *     second call refused. The result on the reference GPU is ULTRA at the display's own pixels, stored under
 *     the adapter's fingerprint; the result's card says so; and THE CHOSEN PROFILE IS THE ONE IN FORCE IN FLIGHT,
 *     read back from the render core on the pad. A second load of the same profile starts on the stored record
 *     and begins no calibration; Settings > Graphics shows it, a change there is applied and stored as the
 *     player's own, and "Run the calibration again" flies it again (its shots are the pictures).
 *  2. WITH THE GPU BALLAST FLAG (`&ballast=`: a march over every internal pixel, about 7 ms at the starting
 *     preset): a LOWER profile is chosen, its confirmation holds with the governor off, and in flight on the pad
 *     with the governor on the frame holds 60 frames a second at quality scale 1.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/calibration.perf.spec.ts --project=perf
 *
 * Record: out/app-integration-1/calibration.json. Pictures: out/screens/app-integration-1/calibration-*.png
 * (looked at; docs/handoff/app-integration-1.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, expectNominalClock, measureHarnessClock, NOMINAL_FRAME_MS, openPage, saveScreenshot, test, withGpuLock } from '../harness';
import { heroSettled, hooks, key, settle, waitMain } from './menuDriver';

test.use({ viewport: { width: 2560, height: 1440 } });
test.setTimeout(30 * 60_000);

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const OUT = path.join(ROOT, 'out', 'app-integration-1');
const SHOTS = 'app-integration-1';
const BOOT_MS = 300_000;
const NATIVE_PIXEL_CAP = 1000;
const record: Record<string, unknown> = {};
const save = (): void => {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'calibration.json');
  const before = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  fs.writeFileSync(file, JSON.stringify({ ...before, ...record }, null, 1));
};

type Calibration = NonNullable<ReturnType<NonNullable<Window['__calibration']>>>;
const calibration = (page: Page): Promise<Calibration> => page.evaluate(() => window.__calibration!()!);
const graphics = (page: Page) => page.evaluate(() => window.__graphics!());
const side = async (page: Page): Promise<string[]> => ((await page.evaluate(() => window.__menu!.hooks())) as { side: string[] }).side;

/** Until the page has begun its calibration by itself; says what it waited for (the shots' data, the scene). */
async function waitRunning(page: Page, timeoutMs: number): Promise<number> {
  const t0 = Date.now();
  let said = '';
  for (;;) {
    const c = await calibration(page);
    if (c.running) return (Date.now() - t0) / 1000;
    const line = `data ${c.needs.have} of ${c.needs.total}${c.needs.failed.length > 0 ? `, ${c.needs.failed.length} failed` : ''}${c.needs.absent.length > 0 ? `, ${c.needs.absent.length} not on this page` : ''}, resident ${c.resident}; still arriving: ${(await page.evaluate(() => window.__app!.arriving())).join(', ') || 'nothing'}`;
    if (line !== said) console.log(`  waiting for the first calibration: ${line}`);
    said = line;
    if (Date.now() - t0 > timeoutMs) throw new Error(`the page began no calibration in ${timeoutMs / 1000} s (${line}; due ${c.due})`);
    await page.waitForTimeout(500);
  }
}

/** Until the run is over; a picture of every shot on the way when `pictures` names a prefix (taken once per shot, a second into it). */
async function waitDone(page: Page, timeoutMs: number, pictures: string | null): Promise<void> {
  const t0 = Date.now();
  const taken = new Set<string>();
  for (;;) {
    const c = await calibration(page);
    if (!c.running) return;
    if (pictures !== null && c.shot !== null && !taken.has(c.shot)) {
      taken.add(c.shot);
      await page.waitForTimeout(1500);
      if ((await calibration(page)).shot === c.shot) await saveScreenshot(page, SHOTS, `${pictures}-${c.shot}`);
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`the calibration did not end in ${timeoutMs / 1000} s: ${c.progress.slice(-3).join(' | ')}`);
    await page.waitForTimeout(100);
  }
}

const line = (c: Calibration): string => {
  const l = c.last;
  if (!l) return 'no run';
  return `${l.outcome} ${l.preset.toUpperCase()} at ${l.displayPx?.join(' x ')}; probe ${l.probe ? `${l.probe.gpuP95.toFixed(2)} ms at ${l.probe.seed}, shots flown at ${l.probe.start}` : 'none'}; shots ${l.shots.map((s) => `${s.id} ${s.gpuP95.toFixed(2)} ms (${s.frames} frames)`).join(', ')}; confirmation ${l.confirm ? `${l.confirm.measuredP95.toFixed(2)} ms p95 of ${l.confirm.budgetMs.toFixed(2)} (holds under ${l.confirm.holdMs.toFixed(2)}: ${l.confirm.held}; ${l.confirm.runs} flight(s), ${l.confirm.steps} step(s) down, re-solve ${l.confirm.resolved})` : 'none'}; predicted worst ${l.predictedWorstMs?.toFixed(2)} of ${l.limitMs?.toFixed(2)} ms; CPU score ${l.cpuScore?.toFixed(1) ?? 'none'}; ${((l.wallMs ?? 0) / 1000).toFixed(1)} s; stored ${JSON.stringify(l.stored)}; notes ${JSON.stringify(l.notes)}`;
};

/** From the hub's Play tab to control on the pad, by keyboard (the keys of menu.spec.ts). */
async function flyToThePad(page: Page, turntablePicture: string): Promise<void> {
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  // (The first craft the player sees after the calibration: the turntable, on the pad the shots flew from.)
  await saveScreenshot(page, SHOTS, turntablePicture);
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  await key(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
  await page.keyboard.press('Enter');
  await waitMain(page, 'flight', 180_000);
  await settle(page, 120);
}

test('from a clean profile: the first Play flies the calibration when its data is resident, chooses Ultra on the reference GPU, stores it for this adapter, and the chosen profile is in force in flight; a second load starts on it; Settings shows and changes it', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    const t0 = Date.now();
    await openPage(page, '/?mute=1', { timeoutMs: BOOT_MS });
    const titleS = (Date.now() - t0) / 1000;
    await assertDiscreteGpu(page);
    // THE TITLE IS NOT HELD BY THE CALIBRATION: Play is offered on the starting preset, nothing was flown, and
    // nothing of the shots' data was asked for before it.
    const atTitle = { g: await graphics(page), c: await calibration(page), h: await hooks(page) };
    console.log(`title after ${titleS.toFixed(1)} s: ${JSON.stringify({ state: atTitle.g.state, pixelCap: atTitle.g.applied?.pixelCap })}; calibration ${JSON.stringify({ due: atTitle.c.due, running: atTitle.c.running, needs: { have: atTitle.c.needs.have, total: atTitle.c.needs.total } })}`);
    expect(atTitle.h.main).toBe('title');
    expect(atTitle.g.state!.origin).toBe('seed');
    expect(atTitle.g.state!.calibrationDue).toBe('firstRun');
    expect(atTitle.g.state!.preset, 'the starting preset of a discrete adapter').toBe('high');
    expect(atTitle.c.due).toBe(true);
    expect(atTitle.c.running).toBe(false);
    expect(atTitle.c.last).toBeNull();
    expect(await page.evaluate(() => window.__menu!.calibrate()), 'the title cannot show the plate: the entry is refused').toBe(false);

    // THE FIRST PLAY: the hub; the page begins the calibration by itself once the shots' data is in.
    await key(page, 'Enter', 'hub/play');
    const waitedS = await waitRunning(page, 300_000);
    console.log(`the first calibration began ${waitedS.toFixed(1)} s after the title's key`);
    expect(await side(page), 'the shell is in its side state').toContain('calibrate');
    await expect(page.locator('[data-testid="calibrating"]')).toBeVisible();
    // NO KEY REACHES THE MENU UNDER THE PLATE, and a second call is refused.
    const under = (await hooks(page)).state;
    for (const code of ['KeyE', 'Enter', 'ArrowDown', 'Escape']) {
      await page.keyboard.press(code);
      expect((await hooks(page)).state, `${code} under the plate`).toBe(under);
    }
    expect(await page.evaluate(() => window.__menu!.calibrate()), 'a second call while a run is in flight').toBe(false);
    expect((await hooks(page)).main).toBe('hub');
    await waitDone(page, 240_000, null);

    const done = await calibration(page);
    const g = await graphics(page);
    console.log(`THE FIRST CALIBRATION: ${line(done)}`);
    console.log(`  its lines: ${done.progress.join(' | ')}`);
    console.log(`  each shot's wait for its scene: ${done.idleLog.map((x) => `${x.shot} ${x.s.toFixed(2)} s ${x.busy.join('+') || 'idle'}`).join('; ')}`);
    record['clean'] = { titleS, waitedS, calibration: done, graphics: g };
    save();
    expect(done.last?.outcome).toBe('calibrated');
    expect(done.last?.preset, 'the reference GPU gets Ultra').toBe('ultra');
    expect(done.last?.confirm?.held).toBe(true);
    expect(done.last?.stored).toMatchObject({ origin: 'calibration', preset: 'ultra', pixelCap: NATIVE_PIXEL_CAP });
    expect(done.due, 'no first run is due any more').toBe(false);
    expect(g.state).toMatchObject({ preset: 'ultra', origin: 'calibration', stale: [], overrides: [] });
    expect(g.applied?.pixelCap, 'the renderer has the display\'s own pixels in force').toBe(NATIVE_PIXEL_CAP);
    // STORED UNDER THE ADAPTER'S FINGERPRINT (the gate's key).
    const stored = await page.evaluate(() => {
      const key = window.__graphics!().state!.adapterKey;
      const raw = Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? '').find((v) => v.includes('"origin":"calibration"')) ?? '';
      return { key, gateKey: window.__ftoGate?.report.fingerprint ?? null, holdsKey: raw.includes(JSON.stringify(key)), bytes: raw.length };
    });
    console.log(`  stored: ${JSON.stringify(stored)}`);
    expect(stored.holdsKey, 'the record is stored under the adapter\'s key').toBe(true);
    if (stored.gateKey !== null) expect(stored.key).toBe(stored.gateKey);

    // The result's card, in the menu; then the menu is the player's again.
    expect((await side(page)).includes('calibrate')).toBe(false);
    await page.waitForFunction(() => (window.__menu!.hooks() as { modal: string | null }).modal === 'calibrated', undefined, { timeout: 30_000 });
    await heroSettled(page);
    await saveScreenshot(page, SHOTS, 'calibration-result-card');
    await page.waitForFunction(() => (window.__menu!.hooks() as { modalReady: boolean }).modalReady, undefined, { timeout: 30_000 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (window.__menu!.hooks() as { modal: string | null }).modal === null, undefined, { timeout: 30_000 });

    // THE CHOSEN PROFILE IS THE ONE IN FORCE IN FLIGHT, read back from the render core on the pad.
    await flyToThePad(page, 'calibration-after-turntable');
    const inFlight = await graphics(page);
    console.log(`in flight on the pad:${JSON.stringify({ state: inFlight.state, pixelCap: inFlight.applied?.pixelCap, governor: inFlight.governor })}`);
    expect(inFlight.applied, 'the profile in force in flight is the one the calibration stored').toEqual(g.applied);
    expect(inFlight.state!.preset).toBe('ultra');
    expect(inFlight.governor.renderScaleMax, 'the cap is the display\'s own pixels').toBe(1);
    record['cleanInFlight'] = inFlight;
    save();
    await saveScreenshot(page, SHOTS, 'calibration-flight-ultra');
    await expectNoErrors(page, pageLog);

    // A SECOND LOAD OF THE SAME PROFILE: the record is there before the title; no calibration is begun.
    await openPage(page, '/?mute=1', { timeoutMs: BOOT_MS });
    const again = { g: await graphics(page), c: await calibration(page) };
    console.log(`second load, at the title: ${JSON.stringify({ state: again.g.state, pixelCap: again.g.applied?.pixelCap, due: again.c.due })}`);
    expect(again.g.state).toMatchObject({ preset: 'ultra', origin: 'calibration', calibrationDue: 'none' });
    expect(again.g.applied?.pixelCap).toBe(NATIVE_PIXEL_CAP);
    expect(again.c.due).toBe(false);
    await key(page, 'Enter', 'hub/play');
    await page.waitForTimeout(3000);
    expect((await calibration(page)).running, 'a calibrated machine is not calibrated again unasked').toBe(false);
    expect((await calibration(page)).needs.total, 'and none of its data is asked for').toBe(0);

    // SETTINGS > GRAPHICS shows it, changes it (the player's own choice, applied and stored), goes back, and flies it again.
    for (let i = 0; i < 8 && (await hooks(page)).state !== 'hub/settings'; i++) {
      await page.keyboard.press('KeyE');
      await settle(page, 10);
    }
    expect((await hooks(page)).state).toBe('hub/settings');
    await page.locator('[data-focus="sec-graphics"]').click();
    await expect(page.locator('[data-testid="graphics-profile"]')).toBeVisible();
    await heroSettled(page);
    const profileWords = (await page.locator('[data-testid="graphics-profile"]').innerText()).replace(/\s+/g, ' ');
    console.log(`Settings > Graphics says: ${profileWords}`);
    expect.soft(profileWords.toLowerCase()).toContain('ultra');
    expect.soft(profileWords.toLowerCase()).toContain('calibrated');
    await saveScreenshot(page, SHOTS, 'calibration-settings-ultra');
    // A change by the screen's own controls: the preset's row has the focus when the page opens and its levels
    // stand in the strip; a click on the level "Medium" applies it. (A click on the ROW steps its value, and a
    // change asked for while one is being applied is not taken: runs k1 and k2 clicked the row first and got Low.)
    await page.locator('[data-focus^="level-"]', { hasText: /medium/i }).first().click();
    await page.waitForFunction(() => window.__graphics!().state!.preset !== 'ultra', undefined, { timeout: 30_000 }).catch(() => undefined);
    await settle(page, 90);
    const changed = await graphics(page);
    console.log(`after a change on the screen: ${JSON.stringify({ state: changed.state, pixelCap: changed.applied?.pixelCap })}`);
    expect.soft(changed.state!.preset, 'the change is in force').toBe('medium');
    expect.soft(changed.applied?.pixelCap).toBe(1.6);
    expect.soft(changed.state!.overrides.length, 'and is the player\'s own choice').toBeGreaterThan(0);
    await saveScreenshot(page, SHOTS, 'calibration-settings-changed');
    record['changed'] = changed;
    // Back to the calibration's values (the screen's own control and its card).
    await page.locator('[data-focus="set-reset"]').click();
    await page.waitForFunction(() => (window.__menu!.hooks() as { modal: string | null; modalReady: boolean }).modalReady, undefined, { timeout: 30_000 }).catch(() => undefined);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__graphics!().state!.preset === 'ultra', undefined, { timeout: 30_000 }).catch(() => undefined);
    const back = await graphics(page);
    expect.soft(back.state, 'back to what the calibration chose').toMatchObject({ preset: 'ultra', overrides: [] });
    // "Run the calibration again": its card, then the flights; these are the pictures of the shots.
    await page.locator('[data-focus="set-calibrate"]').click();
    await page.waitForFunction(() => (window.__menu!.hooks() as { modalReady: boolean }).modalReady, undefined, { timeout: 30_000 });
    await page.keyboard.press('Enter');
    await waitRunning(page, 120_000);
    await expect(page.locator('[data-testid="calibrating"]')).toBeVisible();
    await waitDone(page, 240_000, 'calibration-shot');
    const rerun = await calibration(page);
    console.log(`THE RUN FROM SETTINGS (pictures taken during it): ${line(rerun)}`);
    record['rerun'] = rerun;
    save();
    expect.soft(rerun.last?.outcome).toBe('calibrated');
    expect.soft((await graphics(page)).state!.origin).toBe('calibration');
    await expectNoErrors(page, pageLog);
  });
});

test('with the GPU ballast flag: a lower profile is chosen, its confirmation holds, and in flight on the pad it holds 60 frames a second with the governor at its top', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    const clock = await measureHarnessClock(page);
    await openPage(page, '/?mute=1&ballast=3000', { timeoutMs: BOOT_MS });
    await assertDiscreteGpu(page);
    const atTitle = await graphics(page);
    expect(atTitle.state!.calibrationDue).toBe('firstRun');
    await settle(page, 120);
    const ballastMs = await page.evaluate(() => window.__ballast!.ms());
    console.log(`the ballast: ${await page.evaluate(() => window.__ballast!.iterations())} iterations, ${ballastMs?.toFixed(2)} ms at the title on ${atTitle.state!.preset} (${atTitle.applied?.pixelCap} MP)`);
    expect(ballastMs, 'the ballast is drawn').toBeGreaterThan(2);

    await key(page, 'Enter', 'hub/play');
    const waitedS = await waitRunning(page, 300_000);
    await waitDone(page, 300_000, null);
    const done = await calibration(page);
    const g = await graphics(page);
    console.log(`WITH THE BALLAST (began ${waitedS.toFixed(1)} s after the key): ${line(done)}`);
    console.log(`  the profile in force: ${JSON.stringify({ state: g.state, pixelCap: g.applied?.pixelCap, levels: g.applied?.levels })}`);
    record['ballast'] = { ballastMs, waitedS, calibration: done, graphics: g };
    save();
    expect(done.last?.outcome).toBe('calibrated');
    expect(done.last?.preset, 'a lower profile than the reference run\'s').not.toBe('ultra');
    expect(done.last?.confirm?.held, 'its confirmation holds with the governor off').toBe(true);
    expect(done.last!.confirm!.measuredP95).toBeLessThanOrEqual(done.last!.confirm!.holdMs);
    expect(g.state!.origin).toBe('calibration');

    await page.waitForFunction(() => (window.__menu!.hooks() as { modal: string | null; modalReady: boolean }).modal === 'calibrated' && (window.__menu!.hooks() as { modalReady: boolean }).modalReady, undefined, { timeout: 30_000 });
    await saveScreenshot(page, SHOTS, 'calibration-ballast-result-card');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (window.__menu!.hooks() as { modal: string | null }).modal === null, undefined, { timeout: 30_000 });

    // IN FLIGHT, on the pad, the governor on: the chosen profile is in force and the frame holds.
    await flyToThePad(page, 'calibration-ballast-turntable');
    await settle(page, 240);
    await page.evaluate(() => window.__app!.resetPerf());
    await settle(page, 600);
    const perf = await page.evaluate(() => {
      const p = window.__perf!;
      return { raf: p.raf, gpu: p.gpu, cpu: p.cpu };
    });
    const inFlight = await graphics(page);
    console.log(`in flight on the pad with the ballast: frame interval p50 ${perf.raf.p50.toFixed(2)} ms, p99 ${perf.raf.p99.toFixed(2)}, max ${perf.raf.max.toFixed(1)}, ${perf.raf.over33ms} of ${perf.raf.count} at 33 ms or more; GPU p95 ${perf.gpu.p95.toFixed(2)} ms; main thread p95 ${perf.cpu.p95.toFixed(2)} ms; governor ${JSON.stringify(inFlight.governor)}; harness clock ${clock.hz.toFixed(2)} Hz`);
    record['ballastInFlight'] = { perf, graphics: inFlight, clock };
    save();
    expect(inFlight.applied, 'the profile in force in flight is the one the calibration stored').toEqual(g.applied);
    expect(inFlight.governor.atFloor).toBe(false);
    expect(inFlight.governor.qualityScale, 'the governor trims nothing').toBe(1);
    expect(inFlight.governor.renderScale).toBeCloseTo(inFlight.governor.renderScaleMax, 6);
    expect(perf.gpu.p95, 'the GPU frame is inside its budget').toBeLessThanOrEqual(inFlight.governor.budgetMs);
    // 60 frames a second, judged on the 60 Hz clock it is stated for.
    expectNominalClock(clock);
    expect(Math.abs(perf.raf.p50 - NOMINAL_FRAME_MS), 'the median frame interval is the display\'s').toBeLessThanOrEqual(0.01 * NOMINAL_FRAME_MS + 0.2);
    expect(perf.raf.over33ms / perf.raf.count, 'dropped frames').toBeLessThanOrEqual(0.005);
    await saveScreenshot(page, SHOTS, 'calibration-ballast-flight');
    await expectNoErrors(page, pageLog);
  });
});
