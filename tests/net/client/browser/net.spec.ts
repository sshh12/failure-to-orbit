/**
 * THE CLIENT IN REAL CHROME (brief `netcode-client`: "the same client bundle runs in Node (bots) and in
 * Chrome"; the lead's order (vi-c)). The page is labs/net: a `NetSession` against the server half in a worker
 * of the page, over a message port with injected latency.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test -c tests/net/client/browser/playwright.config.ts
 *
 * The pages are a snapshot of HEAD: commit before a run. The page draws with canvas 2D and
 * uses no WebGPU, so no adapter is asserted; the run goes through the GPU gate as every Chrome run does.
 * Pictures go to out/screens/netcode-client/ and are LOOKED AT before a word about them is written.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { appUrl, expectNoErrors, openPage, saveScreenshot, test } from '../../../browser/harness';

const SCREENS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'out', 'screens', 'netcode-client');

function savePng(name: string, dataUrl: string | null): string | null {
  if (!dataUrl) return null;
  fs.mkdirSync(SCREENS, { recursive: true });
  const file = path.join(SCREENS, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
  return file;
}

const lab = <T>(page: Page, read: string): Promise<T> => page.evaluate(`(${read})(window.__netLab)`) as Promise<T>;

test('THE BUNDLE: a NetSession in Chrome flies 30 s of the ascent against the worker-hosted server half, and `window.__test.net()` reports', async ({ page, pageLog }) => {
  await openPage(page, '/labs/net/?mode=ascent&rtt=150', { timeoutMs: 120_000 });
  await page.waitForFunction(() => (window as any).__netLab.ready && (window as any).__netLab.flightSeconds >= 30, undefined, { timeout: 120_000 });
  const probe = await page.evaluate(() => window.__test!.net!());
  const stats = await lab<Record<string, any>>(page, '(l) => l.net()');
  const state = await lab<{ altitudeAsl: number; verticalSpeed: number; thrust: number }>(page, '(l) => l.flight()');
  const planned = await lab<{ patches: number; mainThreadMaxMs: number }>(page, '(l) => l.plan()');
  const after = await lab<Record<string, any>>(page, '(l) => l.net()');
  const phase = await lab<string>(page, '(l) => l.phase');
  const line =
    `Chrome ${await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0])}: ${stats.frames} frames in ${(await lab<number>(page, '(l) => l.flightSeconds')).toFixed(1)} s, the pilot in phase ${phase}, altitude ${state.altitudeAsl.toFixed(0)} m, climbing at ${state.verticalSpeed.toFixed(1)} m/s under ${(state.thrust / 1e6).toFixed(1)} MN; ` +
    `link ${probe!.link.state}; round trip ${stats.rttMs?.toFixed(1)} ms, input margin ${stats.inputMarginMs?.toFixed(1)} ms, lead ${stats.leadMs.toFixed(0)} ms; ` +
    `corrections ${stats.corrections.count} (the largest ${(stats.corrections.maxSize * 1000).toFixed(2)} mm), re-timed ${stats.retimed}, reversals ${stats.reversals}, resyncs asked ${stats.resyncsAsked}, islands entered ${stats.enters}; ` +
    `bytes by tier: island ${stats.bytes.island}, near ${stats.bytes.near}, relevant ${stats.bytes.relevant}, other ${stats.bytes.other} (the socket: ${stats.bytesIn} in, ${stats.bytesOut} out); durable tick ${stats.durableTick}; ` +
    `the session's frame (advance and snapshot) median ${stats.frameMs.p50.toFixed(3)} ms, p99 ${stats.frameMs.p99.toFixed(3)} ms, the longest ${stats.frameMs.max.toFixed(3)} ms; ` +
    `planning in its worker: ${planned.patches} patches, ${after.planning.calls} calls (${after.planning.byChoice.local} to the worker), the longest piece on the page's thread ${after.planning.mainThread.maxMs.toFixed(3)} ms`;
  console.log(line);
  await saveScreenshot(page, 'netcode-client', 'ascent-30s');
  expect(probe!.link.state, line).toBe('online');
  expect(stats.rttMs, line).toBeGreaterThan(120);
  expect(stats.rttMs, line).toBeLessThan(220);
  expect(stats.inputMarginMs, line).not.toBeNull();
  expect(stats.reversals, line).toBe(0);
  expect(stats.resyncsAsked, line).toBe(0);
  expect(stats.enters, line).toBe(1);
  // (The pilot's own craft is never put back by half a metre and nothing reads RESYNCED: a read-out until review 1, finding 11.)
  expect(probe!.maxCorrection, line).toBeLessThan(0.5);
  expect(stats.corrections.resynced, line).toBe(0);
  expect(stats.bytes.island, line).toBeGreaterThan(10_000);
  expect(stats.durableTick, line).toBeGreaterThan(0);
  expect(stats.bytesOut, line).toBeGreaterThan(500);
  // The stack left its pad under the scripted pilot.
  expect(state.thrust, line).toBeGreaterThan(1e6);
  expect(state.verticalSpeed, line).toBeGreaterThan(1);
  expect(planned.patches, line).toBeGreaterThan(0);
  expect(after.planning.byChoice.local, line).toBeGreaterThan(0);
  await expectNoErrors(page, pageLog);
});

for (const [rtt, drain] of [
  [0, 1],
  [150, 1],
  [300, 1],
  [150, 0],
] as const) {
  test(`A HARD LANDING at ${rtt} ms${drain ? '' : ' WITHOUT the drain'}: the fall and the break, frame by frame, with the film and the strobe saved`, async ({ page, pageLog }) => {
    const name = `landing-rtt${rtt}${drain ? '' : '-nodrain'}`;
    // (50 m up, at rest: the ground after eight seconds at 12.7 m/s, the hard end of the seeded landings. The craft is
    // entered when the session is online and the seat is asked for at once, so the last seconds are the pilot's.)
    await openPage(page, `/labs/net/?mode=landing&rtt=${rtt}&drain=${drain}&height=50&sink=0`, { timeoutMs: 120_000 });
    await page.waitForFunction(() => (window as any).__netLab.ready && (window as any).__netLab.flightSeconds >= 1.5, undefined, { timeout: 60_000 });
    await saveScreenshot(page, 'netcode-client', `${name}-falling`);
    await page.waitForFunction(() => (window as any).__netLab.phase === 'landed', undefined, { timeout: 90_000 });
    const r = await lab<Record<string, any>>(page, '(l) => l.landing()');
    await saveScreenshot(page, 'netcode-client', `${name}-wreck`);
    const film = savePng(`${name}-film`, await lab<string | null>(page, '(l) => l.film()'));
    const strobe = savePng(`${name}-strobe`, await lab<string | null>(page, '(l) => l.strobe()'));
    const stats = await lab<Record<string, any>>(page, '(l) => l.net()');
    const probe = await page.evaluate(() => window.__test!.net!());
    const frames = r.frames as { wallMs: number; tick: number; altitude: number; origin: number; ownParts: number; drainMs: number; leadMs: number; standing: boolean }[];
    const before = frames.filter((f) => f.wallMs < r.shownAtMs);
    const drained = Math.max(...frames.map((f) => f.drainMs));
    // THE PICTURE AGAINST THE SERVER'S CRAFT AT THE SAME TICK (not the same instant: the picture stands behind the server
    // under a watch): the largest difference of the drawn origin from the server's own record of that tick, m, over the
    // last second before the break is shown; and how far past the tick of the server's break the picture stood when it
    // showed it, ticks.
    const atTick = new Map<number, number>();
    for (const t of r.server as { tick: number; altitude: number }[]) atTick.set(t.tick, t.altitude);
    const offServer = before.filter((f) => f.wallMs > r.shownAtMs - 1000 && atTick.has(f.tick)).map((f) => Math.abs(f.origin - atTick.get(f.tick)!));
    const shownFrame = frames.find((f) => f.wallMs >= r.shownAtMs)!;
    const shownPast = shownFrame.tick - r.serverBrokeTick;
    const stoodFrames = frames.filter((f) => f.standing).length;
    // The picture against the server's own record at the same instant of the wall clock: how far behind (+) or ahead (-) the drawn origin is, m, in the last second before the break.
    const server = r.server as { wallMs: number; altitude: number; parts: number }[];
    const behind: number[] = [];
    for (const f of before.filter((x) => x.wallMs > r.shownAtMs - 1000)) {
      const s = server.reduce((best, x) => (Math.abs(x.wallMs - f.wallMs) < Math.abs(best.wallMs - f.wallMs) ? x : best), server[0]!);
      if (s && Math.abs(s.wallMs - f.wallMs) < 30) behind.push(f.origin - s.altitude);
    }
    const line =
      `round trip ${rtt} ms, drain ${drain ? 'on' : 'off'}: ${frames.length} frames; the server broke the craft at its tick ${r.serverBrokeTick}; the break was shown ${(r.shownAtMs - r.serverBrokeAtMs).toFixed(0)} ms after the server made it; ` +
      `the craft stood whole on screen for ${r.wholeAfterBreakMs.toFixed(0)} ms after it; the lowest point in the frame before the break ${r.altitudeBeforeBreak.toFixed(2)} m; the largest step of it between two frames ${r.largestStep.toFixed(3)} m; ` +
      `the picture's rate over each 200 ms from -2.5 s: ${(r.rates as { rate: number }[]).map((x) => x.rate.toFixed(2)).join(' ')}; the drain reached ${drained.toFixed(0)} ms (lead ${frames[0]!.leadMs.toFixed(0)} ms); ` +
      `in the last second the drawn origin was ${behind.length ? `${Math.min(...behind).toFixed(2)} to ${Math.max(...behind).toFixed(2)} m above the server's at the same instant` : 'not compared'}; parts of the pilot's craft before ${before[before.length - 1]?.ownParts}, after ${frames[frames.length - 1]!.ownParts}; ` +
      `corrections ${stats.corrections.count} (largest ${(stats.corrections.maxSize * 1000).toFixed(1)} mm; of the pilot's own craft ${(probe!.maxCorrection * 1000).toFixed(1)} mm), reversals ${stats.reversals}, RESYNCED ${stats.corrections.resynced}, resyncs asked ${stats.resyncsAsked}; ` +
      `THE PICTURE STOOD before a foreseen outcome ${stats.foreseen.stands} time(s), ${stats.foreseen.stoodMs.toFixed(0)} ms in all, the longest ${stats.foreseen.longestMs.toFixed(0)} ms (${stoodFrames} frames of the window; heard ${stats.foreseen.heard}, let go ${stats.foreseen.letGo}, looks ${stats.foreseen.looks}); the break was shown with the picture ${shownPast} ticks past the tick the server broke the craft at; ` +
      `the drawn origin against the server's craft AT THE SAME TICK in the last second: ${offServer.length} frames compared, the largest difference ${offServer.length ? Math.max(...offServer).toFixed(3) : '-'} m; film ${film}, strobe ${strobe}`;
    console.log(line);
    fs.writeFileSync(path.join(SCREENS, `${name}.json`), JSON.stringify(r));
    // A HARD LANDING DOES NOT SPEED UP BEFORE IT HITS (builder 6: the drain is spread over the time to the ground). The
    // picture's rate in the last half second before the break against its rate in the second before that: no higher
    // (it was 0.8 and then 1.0), and the picture ran slower than real time to the end.
    if (drain) {
      const windows = r.rates as { fromMs: number; rate: number }[];
      const mean = (xs: { rate: number }[]): number => xs.reduce((a, x) => a + x.rate, 0) / Math.max(1, xs.length);
      const early = windows.filter((x) => x.fromMs >= -1700 && x.fromMs <= -700);
      const last = windows.filter((x) => x.fromMs >= -550 && x.fromMs <= -250);
      expect(early.length, line).toBeGreaterThanOrEqual(4);
      expect(last.length, line).toBeGreaterThanOrEqual(1);
      expect(mean(last) - mean(early), line).toBeLessThan(0.05);
      expect(mean(last), line).toBeLessThan(0.99);
      // THE OWN CRAFT'S LINE IN CHROME (review 1, findings 2 and 11: these were read-outs, never assertions). The break is
      // shown as the picture comes to the tick the server broke the craft at, never before it and within two frames of
      // it; until then the picture IS the server's craft at the same tick (nothing is drawn past the event: no whole
      // craft sinking on below where the server's stood); the pilot's own craft is never put back by half a metre; the
      // island is never asked for again and nothing reads RESYNCED.
      expect(shownPast, line).toBeGreaterThanOrEqual(0);
      expect(shownPast, line).toBeLessThanOrEqual(4);
      expect(offServer.length, line).toBeGreaterThanOrEqual(3);
      // (TO ONE TICK OF THE FALL: a frame is drawn up to a tick behind the tick it names, the session's presentation lag,
      // and the craft comes down at 12.7 m/s: 0.11 m a tick. The first batch flown on this line read 0.087 to 0.091 m
      // against a bound of 0.05 m that forgot the lag. A craft flown through its break is metres off: 0.6 m and more
      // on the comparison page.)
      expect(Math.max(...offServer), line).toBeLessThan(0.15);
      expect(probe!.maxCorrection, line).toBeLessThan(0.5);
      expect(stats.resyncsAsked, line).toBe(0);
      expect(stats.corrections.resynced, line).toBe(0);
      expect(stats.foreseen.letGo, line).toBe(0);
    } else {
      // THE COMPARISON (neither rule): it must look wrong, and does: the craft is flown through its own break.
      expect(stats.foreseen.stands, line).toBe(0);
      expect(shownPast, line).toBeGreaterThan(4);
    }
    expect(r.shownAtMs, line).not.toBeNull();
    expect(r.serverBrokeAtMs, line).not.toBeNull();
    expect(frames.length, line).toBeGreaterThan(120);
    expect(stats.reversals, line).toBe(0);
    // Nothing is shown before the server made it.
    expect(r.shownAtMs - r.serverBrokeAtMs, line).toBeGreaterThanOrEqual(0);
    await expectNoErrors(page, pageLog);
  });
}

test('THE DEVICE IDENTITY IN REAL IndexedDB: the key is kept as a non-extractable CryptoKey, signs after a reload, the persistence request is answered, and two tabs find each other', async ({ page, context, pageLog }) => {
  await openPage(page, '/labs/net/?mode=identity');
  const first = await lab<Record<string, any>>(page, '(l) => ({ ...l.identity, duplicate: l.identity.duplicate(), duplicateEvents: l.identity.duplicateEvents() })');
  await saveScreenshot(page, 'netcode-client', 'identity-first-load');
  await page.reload();
  await page.waitForFunction(() => (window as any).__netLab?.identity != null, undefined, { timeout: 30_000 });
  const second = await lab<Record<string, any>>(page, '(l) => ({ ...l.identity, duplicate: l.identity.duplicate(), duplicateEvents: l.identity.duplicateEvents() })');
  // A second tab of the same profile.
  const other = await context.newPage();
  await other.goto(page.url());
  await other.waitForFunction(() => (window as any).__netLab?.identity != null, undefined, { timeout: 30_000 });
  await page.waitForFunction(() => (window as any).__netLab.identity!.duplicate(), undefined, { timeout: 15_000 });
  const firstTab = await lab<Record<string, any>>(page, '(l) => ({ duplicate: l.identity.duplicate(), events: l.identity.duplicateEvents() })');
  const secondTab = await other.evaluate(() => ({ duplicate: (window as any).__netLab.identity!.duplicate(), accountId: (window as any).__netLab.identity!.accountId, created: (window as any).__netLab.identity!.created }));
  const line =
    `first load: created ${first.created}, account ${first.accountId}, signature verified ${first.signatureVerified}; the stored private key: CryptoKey ${first.stored?.isCryptoKey}, type ${first.stored?.type}, extractable ${first.stored?.extractable}, export "${first.stored?.exportRefused}"; ` +
    `storage persisted ${first.persisted}, ephemeral ${first.ephemeral}, warn before the first ship ${first.mustWarn}; AFTER A RELOAD: created ${second.created}, the same account ${second.accountId === first.accountId}, signature verified ${second.signatureVerified}, extractable ${second.stored?.extractable}; ` +
    `TWO TABS: the first tab knows of a duplicate ${firstTab.duplicate} (${firstTab.events} event(s)), the second ${secondTab.duplicate}, the second holds the same account ${secondTab.accountId === first.accountId} without creating one (${!secondTab.created})`;
  console.log(line);
  expect(first.created, line).toBe(true);
  expect(first.signatureVerified, line).toBe(true);
  expect(first.stored, line).toMatchObject({ isCryptoKey: true, type: 'private', extractable: false });
  expect(first.stored.exportRefused, line).not.toBeNull();
  expect(second.created, line).toBe(false);
  expect(second.accountId, line).toBe(first.accountId);
  expect(second.signatureVerified, line).toBe(true);
  expect(second.stored, line).toMatchObject({ isCryptoKey: true, extractable: false });
  // What the browser answered to the persistence request decides the warning (and nothing else does).
  expect(first.mustWarn, line).toBe(first.ephemeral !== null);
  expect(first.ephemeral === null, line).toBe(first.persisted);
  expect(firstTab.duplicate, line).toBe(true);
  expect(secondTab.accountId, line).toBe(first.accountId);
  expect(secondTab.created, line).toBe(false);
  await expectNoErrors(page, pageLog);
  await other.close();
});

// ------------------------------------------------------------------------------------------ the hidden tab

/** The DevTools protocol over its socket, flat sessions (`sessionId` on a message). */
interface Cdp {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  close(): void;
}

function connectCdp(url: string): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const waits = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    ws.onopen = () =>
      resolve({
        send: (method, params = {}, sessionId) =>
          new Promise((res, rej) => {
            const n = ++id;
            waits.set(n, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
          }),
        close: () => ws.close(),
      });
    ws.onerror = () => reject(new Error(`no DevTools socket at ${url}`));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id === undefined) return;
      const w = waits.get(m.id);
      waits.delete(m.id);
      if (m.error) w?.reject(new Error(String(m.error.message)));
      else w?.resolve(m.result);
    };
  });
}

/**
 * HOW A TAB IS REALLY HIDDEN (review 1, the reviewer's method, taken over by builder 8). Playwright switches FOCUS
 * EMULATION on for every page it drives, in a DevTools session of its own that no other session can switch off,
 * and an emulated-active page is never hidden, whatever stands in front of it or whether its window is minimised
 * (builders 5 and 6: this test failed at its precondition under Playwright, headless and in a window). So this
 * test drives NO Playwright page: it starts the installed Chrome itself, in a window, with a profile of its own
 * and none of the harness's arguments (a tab behind another gets no animation frame and one timer a second, as
 * a player's does), speaks the DevTools protocol over its socket, and leaves the lab's tab as a player leaves
 * one: another tab of the same window comes to the front. The pages are the harness's (the snapshot of HEAD).
 */
test('A REALLY HIDDEN TAB FOR 60 s KEEPS THE BURN: no animation frame comes, the session lives on its worker timers, the server burns on, and the returning tab takes one fresh island', async () => {
  test.setTimeout(240_000);
  const exe = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']]
    .filter((d): d is string => !!d)
    .map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    .find((p) => fs.existsSync(p));
  expect(exe, 'an installed Chrome (the channel the batch flies)').toBeTruthy();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'netcode-client-hidden-'));
  const chrome = spawn(exe!, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,800', '--window-position=40,40', 'about:blank'], { stdio: 'ignore' });
  let cdp: Cdp | null = null;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(portFile), 'Chrome wrote its DevTools port').toBe(true);
    const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    cdp = await connectCdp(`ws://127.0.0.1:${port}${wsPath}`);
    const c = cdp;
    const { targetInfos } = await c.send('Target.getTargets');
    const first = (targetInfos as { targetId: string; type: string }[]).find((t) => t.type === 'page')!;
    const { sessionId: tab } = await c.send('Target.attachToTarget', { targetId: first.targetId, flatten: true });
    await c.send('Page.enable', {}, tab);
    await c.send('Runtime.enable', {}, tab);
    const ev = async <T>(expression: string): Promise<T> => {
      const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, tab);
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value as T;
    };
    // (A condition of the page, polled from here: a hidden page's own timers fire once a second, the protocol's evaluation does not wait for them.)
    const until = async (expression: string, ms: number, what: string): Promise<void> => {
      const end = Date.now() + ms;
      for (;;) {
        if (await ev<boolean>(`!!(${expression})`).catch(() => false)) return;
        if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms (boot ${await ev<string>('JSON.stringify(window.__netLab?.boot ?? null)').catch(() => '?')}, errors ${await ev<string>('JSON.stringify(window.__test?.errors ?? null)').catch(() => '?')})`);
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    await c.send('Page.navigate', { url: appUrl('/labs/net/?mode=burn&rtt=150') }, tab);
    await until('window.__netLab && window.__netLab.ready && window.__netLab.flightSeconds >= 4', 90_000, 'the burn page is up and has flown 4 s');
    const before = await ev<any>('window.__netLab.server()');
    const stats0 = await ev<any>('window.__netLab.net()');
    // THE TAB IS LEFT AS A PLAYER LEAVES IT: another tab of the same window comes to the front.
    const { targetId: other } = await c.send('Target.createTarget', { url: 'about:blank' });
    await until("document.visibilityState === 'hidden'", 15_000, 'the lab tab is hidden behind another tab of its window');
    // (Sixty seconds of the wall clock on the page's own record of its visibility.)
    await until("(() => { const v = window.__netLab.hidden().visibility; const last = v[v.length - 1]; return last.state === 'hidden' && performance.timeOrigin + performance.now() - last.wallMs >= 60000; })()", 120_000, 'sixty seconds hidden');
    const during = await ev<any>('window.__netLab.server()');
    const whileHidden = await ev<any>('window.__netLab.hidden()');
    await c.send('Target.activateTarget', { targetId: first.targetId });
    await until("document.visibilityState === 'visible'", 15_000, 'the lab tab is in front again');
    const frames0 = await ev<number>('window.__netLab.net().frames');
    await until(`window.__netLab.net().frames > ${frames0} + 180`, 30_000, '180 frames after the return');
    const after = await ev<any>('window.__netLab.server()');
    const report = await ev<any>('window.__netLab.hidden()');
    const stats = await ev<any>('window.__netLab.net()');
    const errors = await ev<string[]>('window.__test.errors');
    const shot = await c.send('Page.captureScreenshot', { format: 'png' }, tab);
    fs.mkdirSync(SCREENS, { recursive: true });
    fs.writeFileSync(path.join(SCREENS, 'hidden-tab-after-return.png'), Buffer.from(shot.data, 'base64'));
    await c.send('Target.closeTarget', { targetId: other }).catch(() => undefined);
    const hiddenFrom = report.visibility[1].wallMs as number;
    const hiddenTo = report.visibility[2].wallMs as number;
    const linkWhileHidden = (report.link as { wallMs: number; state: string }[]).filter((x) => x.wallMs >= hiddenFrom && x.wallMs <= hiddenTo).map((x) => x.state);
    const linkAtTheHide = (report.link as { wallMs: number; state: string }[]).filter((x) => x.wallMs < hiddenFrom).pop()?.state;
    const line =
      `HIDDEN behind another tab of its window for ${((hiddenTo - hiddenFrom) / 1000).toFixed(1)} s (the page's own record: ${report.visibility.map((v: { state: string }) => v.state).join(' > ')}); animation frames while hidden ${whileHidden.framesWhileHidden}; session timers that ran while hidden ${whileHidden.timersWhileHidden}, the longest gap between two ${Number(whileHidden.longestTimerGapMs).toFixed(0)} ms; ` +
      `the link at the hide ${linkAtTheHide}, its changes while hidden [${linkWhileHidden.join(', ')}], sockets opened in all ${report.sockets}; THE SERVER'S CRAFT: throttle ${before.vessel.throttle} before, ${during.vessel.throttle} after 60 s hidden, ${after.vessel.throttle} after the return; speed ${before.vessel.speed.toFixed(1)} > ${during.vessel.speed.toFixed(1)} > ${after.vessel.speed.toFixed(1)} m/s; ` +
      `after the return: islands entered ${report.enters}, resyncs asked ${report.resyncs} ${JSON.stringify(stats.resyncReasons)}, corrections ${stats.corrections.count} (before the hide ${stats0.corrections.count}; the largest ${Number(stats.corrections.maxSize).toFixed(3)} m), RESYNCED ${stats.corrections.resynced}, reversals ${stats.reversals}, levers lost ${stats.inputsLost}; page errors ${JSON.stringify(errors)}`;
    console.log(line);
    // IT WAS HIDDEN: the browser gave it next to no animation frame in a minute.
    expect(report.visibility.map((v: { state: string }) => v.state), line).toEqual(['visible', 'hidden', 'visible']);
    expect(hiddenTo - hiddenFrom, line).toBeGreaterThanOrEqual(60_000);
    expect(whileHidden.framesWhileHidden, line).toBeLessThan(10);
    // THE SESSION LIVED: its timers ran from the worker, never a second apart, and the link never left 'online' on its one socket.
    expect(whileHidden.timersWhileHidden, line).toBeGreaterThan(100);
    expect(whileHidden.longestTimerGapMs, line).toBeLessThan(1500);
    expect(linkAtTheHide, line).toBe('online');
    expect(linkWhileHidden.filter((s) => s !== 'online'), line).toEqual([]);
    expect(report.sockets, line).toBe(1);
    // THE BURN WAS KEPT: the server's throttle stood open and its craft gained speed all the while.
    expect(during.vessel.throttle, line).toBe(1);
    expect(after.vessel.throttle, line).toBe(1);
    expect(during.vessel.speed - before.vessel.speed, line).toBeGreaterThan(20);
    // THE RETURNING TAB TOOK ONE FRESH ISLAND (13.6: never by fast-forward).
    expect(report.resyncs, line).toBe(1);
    expect(report.enters, line).toBe(2);
    expect(stats.reversals, line).toBe(0);
    expect(errors, line).toEqual([]);
  } finally {
    cdp?.close();
    chrome.kill();
    await new Promise((r) => setTimeout(r, 800));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
