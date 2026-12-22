/**
 * THE COLD START of the game (ARCHITECTURE 23, 29.2; app-integration-1's budget): from a clean profile, at
 * 50 Mbit/s, ON THE PRODUCTION CLIENT BUILD served by the local stack, the bytes and the seconds
 *   - to the first paint of the boot screen,
 *   - to THE TITLE (the shell's wordmark and status line on the page),
 *   - to the first frame of the live scene behind it,
 *   - to PLAY (the view from the menu orbit is final: the title offers its key),
 * against the budget of 25 MB and 8 s to the title, with what was fetched by kind. Reported; the lines that
 * are asserted are the ones this page can hold today (the title is on the page before the scene's data is in).
 *
 *   STACK_NAME=fto-app-integration-1 npm run stack -- --page=build --shape=split -- node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/coldstart.spec.ts --project=functional
 *
 * THE SHAPE: `split` (or `launch`), because the page reads PACKS only where an API candidate of the endpoint
 * document serves the pack list, and in the combined shape the game role does not serve one yet (the page then
 * reads plain tile files, which the stack's built page does not have, and says both in its fatal word).
 *
 * Without the stack (the dev server's unbundled modules cannot meet this budget and are not what a player gets)
 * the test is skipped and says so; `COLDSTART_ANYWHERE=1` runs it on whatever page the harness serves, for the
 * numbers only.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot, test } from '../harness';
import { gpuMadeBetween, recordGpuMade } from './menuDriver';

test.setTimeout(15 * 60_000);

/** 50 Mbit/s down and up, 20 ms of latency. */
const LINK = { downloadThroughput: (50e6 / 8) | 0, uploadThroughput: (50e6 / 8) | 0, latency: 20 };
const BUDGET = { titleBytes: 25e6, titleSeconds: 8 };
/** `COLDSTART_RUN` names the run (c11, c12) in the record's and the pictures' names, so that a later run does not write over them. */
const RUN = (process.env.COLDSTART_RUN ?? '').replace(/[^A-Za-z0-9]+/g, '-');
/**
 * The run's name in this test: `COLDSTART_RUN`, and under `--repeat-each=n` the second and later repeats with
 * their number (`c15`, `c15-r2`, `c15-r3`), so that no repeat writes over another. (`project.repeatEach` does not
 * see the command line's option; the repeat's index does.)
 */
const runName = (): string => {
  const i = test.info().repeatEachIndex;
  return i > 0 ? `${RUN ? `${RUN}-` : ''}r${i + 1}` : RUN;
};
const shotName = (what: string): string => `coldstart${runName() ? `-${runName()}` : ''}-${what}`;
/**
 * `COLDSTART_UNTIL=play`: the record ends when Play is offered and the frames after it are taken - no key, no
 * calibration (for runs about the title and Play: three of them in the GPU slot's time of one whole run).
 */
const UNTIL_PLAY = process.env.COLDSTART_UNTIL === 'play';
/** Seconds after the key is offered whose frame intervals are kept (the home bodies' heights are asked for at the offer). */
const AFTER_KEY_SECONDS = 4;
/**
 * `COLDSTART_TRACE=1`: the seconds after the key is offered are recorded as a Chrome trace with the GPU process's own
 * events (out/scratch/app-integration-1/traces/coldstart-<run>.json; the window begins at the page's mark
 * `legs:begin:1`, so the legs' readers take it). FOR FINDING A CAUSE, NOT FOR A NUMBER: tracing costs every process
 * time (the lead: a trace runs in class gpu, the numbers in gpu-quiet).
 */
const TRACE = process.env.COLDSTART_TRACE === '1';
/**
 * `COLDSTART_TRACE=boot`: the boot itself is traced, from before the navigation to four seconds after the scene's
 * first frame (out/scratch/app-integration-1/traces/coldstart-boot-<run>.json; the first frame marked
 * `legs:begin:1`): where the shell's raster ahead falls and what the GPU process does around the first frame.
 */
const TRACE_BOOT = process.env.COLDSTART_TRACE === 'boot';
const TRACE_CATEGORIES = ['toplevel', 'gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'gpu.service', 'viz', 'devtools.timeline', 'blink.user_timing', 'v8.gc'];
/** A list of frame intervals in one line: how many, the median, those of 33 ms or more with their place and the seconds into the list at which each fell. */
const intervalLine = (list: readonly number[]): { frames: number; median: number; longest: number; of33: { i: number; atS: number; ms: number }[] } => {
  const sorted = [...list].sort((a, b) => a - b);
  let at = 0;
  const of33: { i: number; atS: number; ms: number }[] = [];
  list.forEach((ms, i) => {
    at += ms;
    if (ms >= 33) of33.push({ i, atS: Number((at / 1000).toFixed(2)), ms: Number(ms.toFixed(1)) });
  });
  return { frames: list.length, median: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)), longest: Number((sorted[sorted.length - 1] ?? 0).toFixed(1)), of33 };
};

const kindOf = (pathname: string): string => {
  if (pathname.startsWith('/tiles/')) return `tiles/${pathname.split('/')[2] ?? ''}`;
  if (pathname.startsWith('/sky/')) return 'sky';
  if (pathname.startsWith('/defs/')) return 'defs';
  if (pathname.startsWith('/assets/audio/')) return 'audio';
  if (pathname.startsWith('/assets/ui/')) return 'ui (type, cards)';
  if (pathname.startsWith('/assets/terrain/')) return 'terrain materials';
  if (pathname.startsWith('/assets/')) return pathname.endsWith('.js') || pathname.endsWith('.css') ? 'program' : `assets/${pathname.split('/')[2] ?? ''}`;
  if (pathname.startsWith('/boot/')) return 'the boot pack';
  if (pathname.startsWith('/p/')) return 'packs (the mirror)';
  if (pathname === '/endpoints.json' || pathname === '/packs.json') return 'the endpoint document and the pack list';
  if (pathname.startsWith('/packs/') || pathname.includes('pack')) return 'packs';
  if (pathname === '/' || pathname.endsWith('.html')) return 'page';
  if (pathname.endsWith('.js') || pathname.endsWith('.ts') || pathname.endsWith('.css') || pathname.startsWith('/src/') || pathname.startsWith('/node_modules/') || pathname.startsWith('/@')) return 'program';
  return 'other';
};

test('cold start at 50 Mbit/s from a clean profile: bytes and seconds to the title and to Play', async ({ page, request }) => {
  test.skip(!process.env.STACK_URL && process.env.COLDSTART_ANYWHERE !== '1', 'the cold start is measured on the production build the local stack serves (npm run stack -- --page=build -- ...); COLDSTART_ANYWHERE=1 runs it on the harness page for the numbers only');
  // THE TREE THE STACK BUILT ITS CLIENT FROM (the stack's build is of the working tree): the commit it stands at
  // now, as the test begins, and what is saved in it beyond that commit.
  const git = (args: string): string => {
    try {
      return execSync(`git ${args}`, { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  };
  const treeAtStart = { commit: git('rev-parse --short=8 HEAD'), modified: git('status --short --untracked-files=no').split('\n').filter((l) => l.trim() !== '').map((l) => l.trim()) };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, ...LINK });

  // Every response's bytes on the wire, by the time it finished (seconds since the navigation began).
  const urls = new Map<string, string>();
  const done: { t: number; bytes: number; path: string }[] = [];
  let t0 = 0;
  cdp.on('Network.requestWillBeSent', (e) => {
    urls.set(e.requestId, e.request.url);
  });
  cdp.on('Network.loadingFinished', (e) => {
    const url = urls.get(e.requestId);
    if (url === undefined || url.startsWith('data:') || url.startsWith('blob:')) return;
    done.push({ t: (Date.now() - t0) / 1000, bytes: e.encodedDataLength, path: new URL(url).pathname });
  });

  // The menu's universe is the definitions' scenario whose start enters no craft; a library that has none yet is
  // opened on its mission scenario by name, and the report says so (its craft and pad are loaded with the title).
  const index = (await (await request.get(appUrl('/defs/index.json'))).json()) as { files: string[] };
  let universe = 'the scenario whose start enters no craft';
  // COLDSTART_QUERY adds switches of the page to a measurement (`packcache=1`, `bootpack=0`: src/app/settings.ts);
  // its report is then written beside the plain one, under the switches' name.
  const extra = process.env.COLDSTART_QUERY ?? '';
  let query = `mute=1${extra ? `&${extra}` : ''}`;
  const kinds = await Promise.all(index.files.filter((f) => f.startsWith('scenarios/')).map(async (f) => ((await (await request.get(appUrl(`/defs/${f}`))).json()) as { start: { kind: string } }).start.kind));
  if (!kinds.includes('none')) {
    universe = 'lunar-direct by name (&menuscenario=): the definitions have no start of kind none yet';
    query = `mute=1&menuscenario=lunar-direct${extra ? `&${extra}` : ''}`;
  }
  done.length = 0;
  // THE PAGE'S OWN WORK BEFORE THE FIRST FRAME (the lead's word after run c9: it is the whole of T1 now and is
  // measured before anyone cuts it): everything the device is asked to make, with its label and moment
  // (menuDriver.ts `recordGpuMade`), and every task of 50 ms or more of the main thread from the navigation on.
  await recordGpuMade(page);
  await page.addInitScript(() => {
    const all: { at: number; ms: number }[] = [];
    (window as unknown as { __allLongTasks: typeof all }).__allLongTasks = all;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) all.push({ at: e.startTime, ms: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  });

  const bootTracePath = path.resolve('out', 'scratch', 'app-integration-1', 'traces', `coldstart-boot-${runName() || 'run'}.json`);
  if (TRACE_BOOT) {
    fs.mkdirSync(path.dirname(bootTracePath), { recursive: true });
    await page.context().browser()!.startTracing(page, { path: bootTracePath, categories: TRACE_CATEGORIES });
  }
  t0 = Date.now();
  const seconds = (): number => (Date.now() - t0) / 1000;
  const marks: Record<string, number> = {};
  await page.goto(appUrl(`/?${query}`), { waitUntil: 'commit' });
  await page.waitForSelector('#boot-splash, [data-shell]', { state: 'attached', timeout: 60_000 });
  marks['first paint (the boot screen)'] = seconds();
  // The program runs: the boot screen's status line names the boot's first step (or the shell, or the page's fatal word, is already there).
  await page.waitForFunction(() => document.querySelector('[data-shell], #fatal.visible') !== null || (document.getElementById('boot-status')?.textContent ?? 'Loading the program') !== 'Loading the program', undefined, { timeout: 120_000, polling: 20 });
  marks['the status line reports the boot (the program runs)'] = seconds();
  // The title, or the page's own word that it cannot start (then the run ends with that word and with what was reached, not with a timeout).
  await page.waitForSelector('[data-shell] [data-testid="boot-progress"], [data-shell] [data-testid="begin"], #fatal.visible', { state: 'attached', timeout: 300_000 });
  if ((await page.locator('#fatal.visible').count()) > 0) {
    const word = (await page.locator('#fatal-message').textContent()) ?? '';
    const stoppedAt = seconds();
    const reached = Object.fromEntries(Object.entries(marks).map(([k, t]) => [k, { seconds: Number(t.toFixed(2)), megabytes: Number((done.filter((d) => d.t <= t).reduce((a, d) => a + d.bytes, 0) / 1e6).toFixed(3)), requests: done.filter((d) => d.t <= t).length }]));
    const stopped = { page: process.env.STACK_URL ? 'the local stack (production build)' : 'the harness page (NOT the production build)', link: '50 Mbit/s, 20 ms', universe, reached, stoppedBy: word, stoppedAtSeconds: Number(stoppedAt.toFixed(2)), megabytesThen: Number((done.reduce((a, d) => a + d.bytes, 0) / 1e6).toFixed(3)), files: done.map((d) => `${d.t.toFixed(2)} s ${d.bytes} B ${d.path}`) };
    for (const [k, m] of Object.entries(reached)) console.log(`cold start: ${k}: ${m.seconds} s, ${m.megabytes} MB in ${m.requests} requests`);
    console.log(`cold start: THE PAGE STOPPED at ${stopped.stoppedAtSeconds} s after ${stopped.megabytesThen} MB with its own word: ${word}`);
    const dir = path.resolve('out', 'app-integration-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, process.env.STACK_URL ? 'coldstart-stopped.json' : 'coldstart-harness-stopped.json'), JSON.stringify(stopped, null, 2));
    await saveScreenshot(page, 'app-integration-1', shotName('stopped'));
  }
  expect(await page.locator('#fatal.visible').count(), `the page could not start: ${await page.locator('#fatal-message').textContent()}`).toBe(0);
  marks['THE TITLE (wordmark and status line)'] = seconds();
  const titleShot = await saveScreenshot(page, 'app-integration-1', shotName('title'));
  // The status line while the scene's data loads behind the title: its words every two seconds (real progress,
  // not a spinner: the line must name more than one step and its count must move).
  const statusLine: { t: number; words: string }[] = [];
  // THE READER'S BYTES (request app-integration-26, item 5): the page's one reader of packs is a worker; the
  // page's emulated link throttles its requests (tests/browser/cold-start/ranges.spec.ts measured it) but the
  // page's network events do not have them. Its own counters are sampled with the status line and added to the
  // megabytes of every mark.
  const reader: { t: number; requests: number; bytes: number }[] = [];
  const sample = async (): Promise<void> => {
    const words = ((await page.locator('[data-shell] [data-testid="boot-progress"]').first().textContent({ timeout: 2000 }).catch(() => null)) ?? '').replace(/\s+/g, ' ').trim();
    if (words !== '' && statusLine[statusLine.length - 1]?.words !== words) statusLine.push({ t: Number(seconds().toFixed(1)), words });
    const readers = await page.evaluate(() => (window as unknown as { __packReaders?: () => Promise<{ stats: { requests: Record<string, number>; bytesReceived: Record<string, number> } }[]> }).__packReaders?.() ?? []).catch(() => []);
    const sum = (rec: Record<string, number>): number => Object.values(rec).reduce((a, n) => a + n, 0);
    reader.push({ t: seconds(), requests: readers.reduce((a, r) => a + sum(r.stats.requests), 0), bytes: readers.reduce((a, r) => a + sum(r.stats.bytesReceived), 0) });
    // Who asked the reader for what (the page's own counters, delivery.ts): the height authority, and the two
    // bridged prefixes (the sky's files; the cloud map and the other global maps). What is left of the reader's
    // bytes is the terrain feature's tiles (and, after the key, the calibration's).
    const d = await page.evaluate(() => window.__delivery?.() ?? null).catch(() => null);
    if (d) askers.push({ t: seconds(), heights: d.heights.bytes, sky: d.bridge.find((b) => b.prefix === '/sky/')?.bytes ?? 0, globals: d.bridge.find((b) => b.prefix === '/tiles/')?.bytes ?? 0 });
  };
  const askers: { t: number; heights: number; sky: number; globals: number }[] = [];
  const until = async (what: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 600_000;
    for (;;) {
      await sample();
      if (await page.evaluate(what)) return;
      expect(await page.locator('#fatal.visible').count(), `the page stopped before ${label}: ${await page.locator('#fatal-message').textContent()}`).toBe(0);
      if (Date.now() > deadline) throw new Error(`cold start: ${label} was not reached in 600 s; the status line said: ${statusLine[statusLine.length - 1]?.words ?? '(nothing)'}`);
      await page.waitForTimeout(250);
    }
  };
  await until(() => (window.__app?.frames() ?? 0) > 0, 'the first frame of the scene');
  marks['first frame of the scene'] = seconds();
  if (TRACE_BOOT) {
    await page.evaluate(() => performance.mark('legs:begin:1'));
    // (Four seconds of the moving title after the first frame, then the trace is let go: the marks after it stand.)
    await page.waitForTimeout(4000);
    await page.context().browser()!.stopTracing();
    console.log(`cold start: traced the boot to 4 s after the first frame: ${bootTracePath} (the first frame at the mark legs:begin:1)`);
  }
  // THE FIRST FRAMES' OWN FUNCTION, BY STAGE, FEATURE AND HOOK (read before the reset below wipes it): runs c15 and
  // c16 had a task of 467 to 688 ms between the end of the wait and the first frame's stamp, which is set at the end
  // of the first frame's function.
  const firstFrames = await page.evaluate(() => window.__app!.cpuSlowest().slice(0, 3));
  // THE DISPLAY'S FRAME INTERVALS FROM HERE ON (the page's own list, `rafIntervals()`, begun again at each read):
  // from the first frame to the key, and the seconds after the key is offered (the home bodies' heights arrive
  // there: request app-integration-33). A page with `bootTimeline().frames` has them with their moments as well.
  await page.evaluate(() => window.__app!.resetCpu());
  const top = (o: Record<string, number>, n: number): string =>
    Object.entries(o)
      .filter(([, ms]) => ms >= 1)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, ms]) => `${k} ${ms.toFixed(1)}`)
      .join(', ');
  for (const f of firstFrames) console.log(`cold start, THE SLOWEST OF THE FIRST FRAMES: frame ${f.frame}, ${f.total.toFixed(1)} ms: stages ${top(f.stages, 6)}; hooks ${top(f.hooks, 8)}`);
  // What the first frame was drawn without (the home bodies' heights wait for nobody: "ground heights 0 of 2"
  // here is the planet drawn from its tiles with no height loaded).
  const arrivingAtFirstFrame = await page.evaluate(() => window.__app!.arriving());
  console.log(`cold start, still arriving at the first frame of the scene: ${arrivingAtFirstFrame.join(', ') || 'nothing'}`);
  await saveScreenshot(page, 'app-integration-1', shotName('first-frame'));
  await until(() => window.__boot?.().active === false, 'Play');
  marks['PLAY (the view is final)'] = seconds();
  const intervalsToKey = await page.evaluate(() => {
    const list = window.__app!.rafIntervals();
    window.__app!.resetCpu();
    return list;
  });
  const tracePath = path.resolve('out', 'scratch', 'app-integration-1', 'traces', `coldstart-${runName() || 'run'}.json`);
  if (TRACE) {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    await page.context().browser()!.startTracing(page, { path: tracePath, categories: TRACE_CATEGORIES });
  }
  const offeredAt = await page.evaluate(() => {
    performance.mark('legs:begin:1');
    return performance.now();
  });
  // (No picture and no question of the page for these seconds: a screenshot stops the page's frames.)
  await page.waitForTimeout(AFTER_KEY_SECONDS * 1000);
  const intervalsAfterKey = await page.evaluate(() => window.__app!.rafIntervals());
  if (TRACE) {
    await page.context().browser()!.stopTracing();
    console.log(`cold start: traced the seconds after the key is offered: ${tracePath} (they begin at the mark legs:begin:1)`);
  }
  // WHAT THE PAGE NOTED OF EVERY INTERVAL OF 33 ms OR MORE IN THOSE SECONDS (game.ts `longIntervals`, as the legs read
  // them: the heights answered, the model textures, the shader work, what the device was asked to make, the frame
  // function before it), and the slowest frame functions there by hook.
  {
    const to = await page.evaluate(() => performance.now());
    const noted = await page.evaluate(([a, b]) => window.__app!.longIntervals().filter((l) => l.at > a && l.at <= b), [offeredAt, to] as const);
    const made = await gpuMadeBetween(page, offeredAt, to);
    for (const l of noted) {
      const madeIn = made.filter((x) => x.at > l.at - l.ms && x.at <= l.at).map((x) => x.line);
      console.log(`cold start, after the key is offered: ${l.ms.toFixed(1)} ms at ${((l.at - offeredAt) / 1000).toFixed(2)} s: the frame function before it ${l.previousFrameMs.toFixed(1)} ms; the heights ${l.heights.answered - l.heights.answeredBefore} answers (${((l.heights.bytes - l.heights.bytesBefore) / 1e6).toFixed(1)} MB)${l.intake ? `, the intake ${l.intake.waiting} waiting` : ''}; model textures ${l.textures.pendingBefore - l.textures.pending} ended, ${l.textures.total - l.textures.totalBefore} asked; shader work ${l.shaders.total - l.shaders.totalBefore} begun; the device was asked for ${madeIn.length}: ${madeIn.slice(0, 4).join('; ') || 'nothing'}`);
    }
    const slowest = await page.evaluate(() => window.__app!.cpuSlowest().slice(0, 3));
    for (const f of slowest) {
      const parts = Object.entries(f.hooks).filter(([, ms]) => ms >= 0.5).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, ms]) => `${k} ${ms.toFixed(1)}`).join(', ');
      console.log(`cold start, after the key is offered, a slow frame function: frame ${f.frame}, ${f.total.toFixed(1)} ms: hooks ${parts}`);
    }
  }
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 60_000 });
  expect(await page.evaluate(() => window.__test!.ready), 'the page is ready with no error').toBe(true);
  await assertDiscreteGpu(page);
  await saveScreenshot(page, 'app-integration-1', shotName('play'));
  await sample();

  // TO THE END OF CALIBRATION (the brief's line): the title's key, then the page's own first calibration, begun
  // when the shots' data is resident and the scene has nothing left to load. A page that begins none in ten
  // minutes says what it waited for; the marks before it stand.
  type Cal = { due: boolean; running: boolean; resident: boolean; needs: { have: number; total: number; failed: string[]; absent: string[] }; last: { outcome: string; preset: string; wallMs: number | null; notes: string[] } | null };
  const cal = (): Promise<Cal | null> => page.evaluate(() => (window.__calibration?.() ?? null) as unknown as Cal | null);
  let calibration: { began: number | null; ended: number | null; waitedFor: string; last: Cal['last'] } = { began: null, ended: null, waitedFor: UNTIL_PLAY ? 'NOT RUN: the record ends at Play (COLDSTART_UNTIL=play)' : '', last: null };
  if (UNTIL_PLAY) console.log('cold start: THE RECORD ENDS AT PLAY (COLDSTART_UNTIL=play): no key, no calibration');
  else if ((await cal())?.due) {
    await page.keyboard.press('Enter');
    marks["the title's key (the hub)"] = seconds();
    const deadline = Date.now() + 600_000;
    for (;;) {
      await sample();
      const c = (await cal())!;
      if (c.running && calibration.began === null) calibration.began = seconds();
      if (!c.running && calibration.began !== null) {
        calibration = { ...calibration, ended: seconds(), last: c.last };
        break;
      }
      calibration.waitedFor = `data ${c.needs.have} of ${c.needs.total}, ${c.needs.failed.length} failed, ${c.needs.absent.length} not on this page; still arriving: ${(await page.evaluate(() => window.__app!.arriving())).join(', ') || 'nothing'}`;
      if (Date.now() > deadline) break;
      await page.waitForTimeout(250);
    }
    if (calibration.began !== null) marks['the calibration begins (its data is resident)'] = calibration.began;
    if (calibration.ended !== null) marks['THE END OF CALIBRATION'] = calibration.ended;
    await sample();
    console.log(`cold start, calibration: ${calibration.ended !== null ? `${calibration.last?.outcome} ${calibration.last?.preset} in ${((calibration.last?.wallMs ?? 0) / 1000).toFixed(1)} s, begun at ${calibration.began?.toFixed(1)} s, over at ${calibration.ended.toFixed(1)} s` : `NOT ${calibration.began === null ? 'BEGUN' : 'ENDED'} within ten minutes of the key (${calibration.waitedFor})`}`);
  }

  // THE BOOT'S TIMELINE BY FEATURE AND BY KIND: each step's window on the page's clock, what the device was asked
  // to make in it (shader modules; pipelines made synchronously, which compile where they are made; pipelines
  // made asynchronously), the shader modules still compiling at its end, and the main thread's long tasks in it.
  // (What a feature's start does inside its window - tables computed, textures decoded - is not separated here:
  // the window's length and its long tasks are what the page can see of it.)
  const raw = await page.evaluate(() => ({
    timeline: window.__app!.bootTimeline(),
    made: (window as unknown as { __gpuMade?: { kind: string; label: string; at: number }[] }).__gpuMade ?? [],
    tasks: (window as unknown as { __allLongTasks?: { at: number; ms: number }[] }).__allLongTasks ?? [],
    // Every pipeline created asynchronously with the moment it was asked for and the moment it existed (menuDriver.ts).
    created: (window as unknown as { __gpuCreated?: { label: string; from: number; to: number | null; ok: boolean }[] }).__gpuCreated ?? [],
    // The page's own steps as user-timing measures: `app.boot.<step>` (main.ts, boot.ts, game.ts: the program, the
    // GPU, the definitions, the type, the delivery, the boot pack, the shell, ...) and `terrain.init.<step>`.
    measures: performance
      .getEntriesByType('measure')
      .filter((m) => m.name.startsWith('app.boot.') || m.name.startsWith('terrain.init'))
      .map((m) => ({ name: m.name, from: m.startTime, to: m.startTime + m.duration })),
  }));
  const tl = raw.timeline;
  // (A page of before the staged start has no `stage`, no `frames` and no `behind`: every start was before the first frame.)
  const stageOf = (f: object): 'first' | 'behind' => (f as { stage?: 'first' | 'behind' }).stage ?? 'first';
  const frameList: [number, number][] = (tl as { frames?: [number, number][] }).frames ?? [];
  /** The display's frame intervals whose frame fell in a window of the page's clock: how many, the longest, those of 33 ms or more. */
  const framesIn = (from: number, to: number): { frames: number; longestMs: number; of33: number[] } => {
    const inside = frameList.filter(([at]) => at > from && at <= to).map(([, ms]) => ms);
    return { frames: inside.length, longestMs: Number(Math.max(0, ...inside).toFixed(1)), of33: inside.filter((ms) => ms >= 33).map((ms) => Number(ms.toFixed(1))) };
  };
  const windowOf = (name: string, pkg: string, from: number, to: number, extra: Record<string, unknown> = {}) => {
    const made = raw.made.filter((m) => m.at >= from && m.at < to);
    const tasks = raw.tasks.filter((x) => x.at >= from && x.at < to);
    return {
      step: name,
      package: pkg,
      fromS: Number((from / 1000).toFixed(2)),
      toS: Number((to / 1000).toFixed(2)),
      seconds: Number(((to - from) / 1000).toFixed(2)),
      shaderModules: made.filter((m) => m.kind === 'createShaderModule').length,
      pipelinesSync: made.filter((m) => m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline').length,
      pipelinesAsync: made.filter((m) => m.kind === 'createRenderPipelineAsync' || m.kind === 'createComputePipelineAsync').length,
      longTasks: tasks.length,
      longTaskMs: Math.round(tasks.reduce((a, x) => a + x.ms, 0)),
      longestTaskMs: Math.round(tasks.reduce((a, x) => Math.max(a, x.ms), 0)),
      ...extra,
    };
  };
  const firstFrameMs = tl.firstFrame ?? 0;
  const playMs = tl.play ?? firstFrameMs;
  const first = tl.features.filter((f) => stageOf(f) === 'first');
  const behind = tl.features.filter((f) => stageOf(f) === 'behind');
  const firstFrom = Math.min(...first.map((f) => f.from));
  const firstTo = Math.max(...first.map((f) => f.to));
  const bootWindows = [
    windowOf('before the render core (the program, the GPU, the definitions, the type, the shell)', '', 0, tl.core.from),
    windowOf('the render core', 'core', tl.core.from, tl.core.to),
    // BEFORE THE FIRST FRAME. On a page with the staged start these are the features of the title's picture, begun
    // side by side: their windows overlap, and what the device made in a window is whoever's.
    windowOf(`THE STARTS BEFORE THE FIRST FRAME, ${first.length} of ${tl.features.length} features (${first.map((f) => f.id).join(', ')})`, '', firstFrom, firstTo),
    ...first.map((f) => windowOf(`start of ${f.id} [before the first frame]`, f.package, f.from, f.to, { compilingAtEnd: f.compilingAtEnd, stage: 'first' })),
    ...(tl.graphics ? [windowOf('the graphics profile (the table and the canvas settled beside the starts; then setQuality)', 'app', tl.graphics.from, tl.graphics.to)] : []),
    ...(tl.warm ? [windowOf('the wait for the pipelines made ahead (renderer.warm of what has started)', 'core', tl.warm.from, tl.warm.to)] : []),
    windowOf('from there to the first frame', 'app', tl.warm?.to ?? tl.core.to, firstFrameMs),
    // BEHIND THE FIRST FRAME, one at a time, with the display's frames while each start ran: a start that holds a
    // frame shows here as an interval of 33 ms or more, and its task as a long task.
    ...behind.map((f) => windowOf(`start of ${f.id} [BEHIND THE FIRST FRAME]`, f.package, f.from, f.to, { compilingAtEnd: f.compilingAtEnd, stage: 'behind', display: framesIn(f.from, f.to + 20) })),
    windowOf('the first frame to the key', '', firstFrameMs, playMs, { display: framesIn(firstFrameMs, playMs) }),
    windowOf('the three seconds after the key is offered (the home heights are asked for here)', '', playMs, playMs + 3000, { display: framesIn(playMs, playMs + 3000) }),
  ];
  const compiling = (ms: number): number => [...tl.compilations].reverse().find((c) => c[0] <= ms)?.[2] ?? 0;
  const sumS = (list: readonly { from: number; to: number }[]): number => Number((list.reduce((a, f) => a + (f.to - f.from), 0) / 1000).toFixed(2));
  /** Every pipeline asked for asynchronously before the first frame; the package its label names (`<package>.<name>`). */
  const askedBeforeFirst = raw.created.filter((c) => c.from < firstFrameMs);
  const packageOfLabel = (label: string): string => label.split('.')[0] ?? label;
  const bootTimeline = {
    windows: bootWindows,
    // The page's own steps, by their beginning (they overlap where the page runs them side by side).
    steps: [...raw.measures].sort((a, b) => a.from - b.from).map((m) => ({ step: m.name, fromS: Number((m.from / 1000).toFixed(3)), toS: Number((m.to / 1000).toFixed(3)), seconds: Number(((m.to - m.from) / 1000).toFixed(3)) })),
    compilationsOverTime: tl.compilations.map(([ms, total, pending]) => [Number((ms / 1000).toFixed(2)), total, pending]),
    compilingAtTheFirstFrame: compiling(firstFrameMs),
    // (`addedS`: when the core took each start for over - on the menu path the first stage's together, so that its
    // lighting is warmed once with every chunk registered.)
    startsBeforeTheFirstFrame: { features: first.map((f) => f.id), sumS: sumS(first), fromFirstToLastS: Number(((firstTo - firstFrom) / 1000).toFixed(2)), addedS: first.map((f) => Number((((f as { added?: number }).added ?? f.to) / 1000).toFixed(2))) },
    startsBehindTheFirstFrame: { features: behind.map((f) => f.id), sumS: sumS(behind) },
    // Every frame interval of 33 ms or more from the first frame until the record ends, with its moment (s on the page's clock).
    framesOf33: frameList.filter(([, ms]) => ms >= 33).map(([at, ms]) => ({ atS: Number((at / 1000).toFixed(2)), ms: Number(ms.toFixed(1)) })),
    // THE PIPELINES CREATED AHEAD OF THE FIRST FRAME, BY HOW LONG EACH TOOK TO EXIST (asked for with
    // create...PipelineAsync before the first frame): the label, when it was asked for and when it existed, s. The
    // last of them to exist is what the first frame waited for; one label twice is one pipeline created twice.
    slowestPipelinesBeforeTheFirstFrame: raw.created
      .filter((c) => c.from < firstFrameMs)
      .map((c) => ({ label: c.label, fromS: Number((c.from / 1000).toFixed(2)), toS: c.to === null ? null : Number((c.to / 1000).toFixed(2)), seconds: c.to === null ? null : Number(((c.to - c.from) / 1000).toFixed(2)), failed: !c.ok }))
      .sort((a, b) => (b.seconds ?? Number.POSITIVE_INFINITY) - (a.seconds ?? Number.POSITIVE_INFINITY))
      .slice(0, 16),
    // The same by when each existed: the tail of the wait (those that existed before the first frame).
    lastPipelinesToExistBeforeTheFirstFrame: raw.created
      .filter((c) => c.from < firstFrameMs && c.to !== null && c.to <= firstFrameMs)
      .sort((a, b) => b.to! - a.to!)
      .slice(0, 8)
      .map((c) => ({ label: c.label, fromS: Number((c.from / 1000).toFixed(2)), toS: Number((c.to! / 1000).toFixed(2)) })),
    // THE FIRST FRAME'S WAIT BY LABEL (request app-integration-38: the menu path waits by name, `renderer.warm({
    // first })`): every pipeline asked for before the first frame, by the package its label names - how many, the
    // last to exist and when, and how many existed only BEHIND the first frame (not waited for: the near sea's).
    pipelinesAskedBeforeTheFirstFrameByPackage: [...new Set(askedBeforeFirst.map((c) => packageOfLabel(c.label)))].map((pkg) => {
      const mine = askedBeforeFirst.filter((c) => packageOfLabel(c.label) === pkg);
      const last = mine.filter((c) => c.to !== null).sort((a, b) => b.to! - a.to!)[0];
      const behind = mine.filter((c) => c.to === null || c.to > firstFrameMs);
      return {
        package: pkg,
        asked: mine.length,
        lastToExist: last ? { label: last.label, fromS: Number((last.from / 1000).toFixed(2)), toS: Number((last.to! / 1000).toFixed(2)) } : null,
        notExistingAtTheEnd: mine.length - mine.filter((c) => c.to !== null).length,
        behindTheFirstFrame: behind.length,
        behindLabels: [...new Set(behind.map((c) => c.label))].slice(0, 12),
      };
    }),
    // Pipelines made SYNCHRONOUSLY from the end of the wait to two seconds after the first frame: a pipeline the
    // first frames draw with that the wait did not name is built there, in a frame. `fromTheCache`: the same label
    // had been created asynchronously before (the shader library's builds after its `warm`: the device's cache
    // answers them); `built`: none had - compiled on the spot.
    syncPipelinesAtTheFirstFrames: (() => {
      const sync = raw.made.filter((m) => (m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline') && m.at >= (tl.warm?.to ?? firstFrameMs) && m.at <= firstFrameMs + 2000);
      const cached = (m: { label: string; at: number }): boolean => raw.created.some((c) => c.label === m.label && c.to !== null && c.to <= m.at + 1);
      return {
        fromTheCache: sync.filter(cached).length,
        built: sync.filter((m) => !cached(m)).map((m) => ({ label: m.label, atS: Number((m.at / 1000).toFixed(2)) })),
      };
    })(),
  };
  console.log('cold start, THE BOOT BY STEP (s on the page\'s clock; shader modules, pipelines made synchronously / asynchronously; long tasks):');
  for (const w of bootWindows) {
    const d = (w as { display?: { frames: number; longestMs: number; of33: number[] } }).display;
    console.log(`  ${w.fromS.toFixed(2)} -> ${w.toS.toFixed(2)} (${w.seconds.toFixed(2)} s) ${w.step}: ${w.shaderModules} modules, ${w.pipelinesSync} sync / ${w.pipelinesAsync} async pipelines${'compilingAtEnd' in w ? `, ${String(w.compilingAtEnd)} modules still compiling at its end` : ''}; ${w.longTasks} long task(s), ${w.longTaskMs} ms in all, the longest ${w.longestTaskMs} ms${d ? `; the display: ${d.frames} frames, the longest interval ${d.longestMs} ms, ${d.of33.length} of 33 ms or more${d.of33.length > 0 ? ` (${d.of33.slice(0, 12).join(', ')}${d.of33.length > 12 ? ', ...' : ''})` : ''}` : ''}`);
  }
  console.log(`cold start, the features' starts: before the first frame ${bootTimeline.startsBeforeTheFirstFrame.features.join(', ')} (${bootTimeline.startsBeforeTheFirstFrame.fromFirstToLastS} s from the first to begin to the last to end; ${bootTimeline.startsBeforeTheFirstFrame.sumS} s were they one after the other); behind it ${bootTimeline.startsBehindTheFirstFrame.features.join(', ') || 'none'} (${bootTimeline.startsBehindTheFirstFrame.sumS} s); ${bootTimeline.compilingAtTheFirstFrame} shader modules still compiling at the first frame`);
  if (bootTimeline.slowestPipelinesBeforeTheFirstFrame.length > 0) {
    console.log('cold start, THE PIPELINES CREATED AHEAD OF THE FIRST FRAME, the slowest to exist first (asked for -> existed, s):');
    for (const p of bootTimeline.slowestPipelinesBeforeTheFirstFrame) console.log(`  ${p.fromS.toFixed(2)} -> ${p.toS === null ? 'NOT YET' : p.toS.toFixed(2)} (${p.seconds === null ? '?' : p.seconds.toFixed(2)} s) ${p.label}${p.failed ? ' FAILED' : ''}`);
    console.log(`cold start, the last pipelines to exist before the first frame: ${bootTimeline.lastPipelinesToExistBeforeTheFirstFrame.map((p) => `${p.label} at ${p.toS.toFixed(2)} s (asked for at ${p.fromS.toFixed(2)})`).join('; ')}`);
  }
  console.log(`cold start, THE FIRST FRAME (${(firstFrameMs / 1000).toFixed(2)} s on the page's clock) AND THE PIPELINES ASKED FOR BEFORE IT, BY PACKAGE:`);
  for (const p of bootTimeline.pipelinesAskedBeforeTheFirstFrameByPackage) {
    console.log(`  ${p.package}: ${p.asked} asked; the last to exist ${p.lastToExist ? `${p.lastToExist.label} ${p.lastToExist.fromS.toFixed(2)} -> ${p.lastToExist.toS.toFixed(2)} s` : 'none'}; ${p.behindTheFirstFrame} existed only behind the first frame${p.behindLabels.length > 0 ? ` (${p.behindLabels.join(', ')})` : ''}${p.notExistingAtTheEnd > 0 ? `; ${p.notExistingAtTheEnd} NOT AT ALL by the record's end` : ''}`);
  }
  const sync = bootTimeline.syncPipelinesAtTheFirstFrames;
  console.log(`cold start, pipelines made SYNCHRONOUSLY from the end of the wait to 2 s after the first frame: ${sync.fromTheCache} answered from the cache (created asynchronously before); BUILT ON THE SPOT: ${sync.built.map((m) => `${m.label} at ${m.atS} s`).join(', ') || 'none'}`);
  // WHAT PLAY WAITED FOR OF THE NEAR SEA (the lead's question on request -38): when the ocean's last pipeline
  // existed against the moment Play was offered and the moments the boot's rows ended (`boot`: what the view waited
  // for, row by row).
  const nearSea = bootTimeline.pipelinesAskedBeforeTheFirstFrameByPackage.find((p) => p.package === 'ocean')?.lastToExist ?? null;
  const rowEnds = await page.evaluate(() => window.__boot!().steps.map((s) => `${s.id} ${s.endMs === null ? 'open' : (s.endMs / 1000).toFixed(2)}`));
  console.log(`cold start, THE NEAR SEA AND PLAY: the ocean's last pipeline ${nearSea ? `${nearSea.label} existed at ${nearSea.toS.toFixed(2)} s (asked for at ${nearSea.fromS.toFixed(2)})` : 'was not asked for before the first frame'}; Play offered at ${(playMs / 1000).toFixed(2)} s on the page's clock; the boot's rows ended: ${rowEnds.join(', ')}`);
  if (bootTimeline.steps.length > 0) {
    console.log("cold start, THE PAGE'S OWN STEPS (s on the page's clock, by their beginning):");
    for (const s of bootTimeline.steps) console.log(`  ${s.fromS.toFixed(2)} -> ${s.toS.toFixed(2)} (${s.seconds.toFixed(2)} s) ${s.step}`);
  }

  const readerAt = (t: number): { requests: number; bytes: number } => [...reader].reverse().find((r) => r.t <= t + 0.5) ?? { requests: 0, bytes: 0 };
  const bytesAt = (t: number): number => done.filter((d) => d.t <= t).reduce((a, d) => a + d.bytes, 0) + readerAt(t).bytes;
  const byKind = (t: number): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const d of done) if (d.t <= t) out[kindOf(d.path)] = (out[kindOf(d.path)] ?? 0) + d.bytes;
    return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
  };
  const mb = (n: number): string => (n / 1e6).toFixed(2);
  const bySet = (t: number): Record<string, number> => {
    const a = [...askers].reverse().find((x) => x.t <= t + 0.5) ?? { heights: 0, sky: 0, globals: 0 };
    const all = readerAt(t).bytes;
    return {
      ...Object.fromEntries(Object.entries(byKind(t)).map(([k, v]) => [k, Number(mb(v))])),
      'reader: the sky': Number(mb(a.sky)),
      'reader: the cloud map and the global maps': Number(mb(a.globals)),
      // (The terrain feature's tiles and the height authority's are the same height tiles where both want them:
      // the reader fetches each once and answers the second asker from its memory. Run c9: 62 MB were answered
      // to the authority in the half second after the key was offered, with no byte on the wire.)
      'reader: tiles (the terrain feature and the height authority)': Number(mb(Math.max(0, all - a.sky - a.globals))),
      'reader: all (on the wire)': Number(mb(all)),
      'answered to the height authority so far (the reader\'s memory and the boot pack included)': Number(mb(a.heights)),
    };
  };
  const report = {
    page: process.env.STACK_URL ? 'the local stack (production build)' : 'the harness page (NOT the production build)',
    link: '50 Mbit/s, 20 ms',
    universe,
    // (megabytes = the page's own requests + the reader's; `readerMegabytes` is the reader's share.)
    marks: Object.fromEntries(Object.entries(marks).map(([k, t]) => [k, { seconds: Number(t.toFixed(2)), megabytes: Number(mb(bytesAt(t))), readerMegabytes: Number(mb(readerAt(t).bytes)), requests: done.filter((d) => d.t <= t).length + readerAt(t).requests }])),
    calibration,
    // THE PROGRAM'S WORKERS ON THIS PAGE (the production build has them as chunks of their own: the pack reader,
    // the terrain's tile workers, the cockpit's cabin, the atmosphere's noise, the vehicle's and the site's
    // models): each script as the page's network saw it loaded (seconds since the navigation, bytes), and what is
    // still busy at the run's end. A worker that does not load leaves its feature busy for ever.
    workers: {
      scripts: done.filter((d) => /worker[^/]*\.js$/i.test(d.path)).map((d) => ({ atS: Number(d.t.toFixed(2)), bytes: d.bytes, script: d.path.split('/').pop() })),
      startingAtTheEnd: await page.evaluate(() => window.__app!.starting()),
      busyAtTheEnd: await page.evaluate(() => window.__app!.busyFeatures()),
      arrivingAtTheEnd: await page.evaluate(() => window.__app!.arriving()),
    },
    bootTimeline,
    // The slowest of the first frames (up to the first frame's stamp) with their breakdown: stages, features, hooks.
    slowestOfTheFirstFrames: firstFrames,
    // The display's frame intervals as the page's loop counted them: the first frame to the key (the spec's read
    // of the key is up to a quarter of a second late: the list's end is that much into the next), and the seconds
    // after the key was offered.
    frameIntervals: { firstFrameToKey: intervalLine(intervalsToKey), [`the ${AFTER_KEY_SECONDS} s after the key is offered`]: intervalLine(intervalsAfterKey) },
    // By file set at the two marks the targets are stated for: the page's own files by kind, and the reader's
    // megabytes by who asked (the heights and the bridged files as the page counted their bytes: a read the boot
    // pack answered is in them and not in the reader's network bytes, so "tiles" is a floor).
    bySetAtFirstFrame: bySet(marks['first frame of the scene']!),
    bySetAtPlay: bySet(marks['PLAY (the view is final)']!),
    arrivingAtFirstFrame,
    arrivingAtPlay: await page.evaluate(() => window.__boot!().reveal?.busy ?? []),
    byKindAtTitle: Object.fromEntries(Object.entries(byKind(marks['THE TITLE (wordmark and status line)']!)).map(([k, v]) => [k, Number(mb(v))])),
    byKindAtPlay: Object.fromEntries(Object.entries(byKind(marks['PLAY (the view is final)']!)).map(([k, v]) => [k, Number(mb(v))])),
    boot: await page.evaluate(() => window.__boot!().steps.map((s) => ({ id: s.id, from: s.startMs === null ? null : Math.round(s.startMs) / 1000, to: s.endMs === null ? null : Math.round(s.endMs) / 1000, done: s.done, total: s.total }))),
    budget: { titleMegabytes: BUDGET.titleBytes / 1e6, titleSeconds: BUDGET.titleSeconds },
    statusLine,
    // Where the page read its data from (src/app/delivery.ts), and what the features' plain addresses cost
    // through the bridge. (The terrain feature's workers hold pack sources of their own: their reads are not in
    // `packs`, and a page's network emulation and byte count do not reach a worker's requests.)
    delivery: await page.evaluate(() => {
      const d = window.__delivery?.() ?? null;
      return d === null ? null : { ...d, bridgedFiles: [...d.bridgedFiles].sort((a, b) => b.bytes - a.bytes).slice(0, 16) };
    }),
    errors: await page.evaluate(() => [...window.__test!.errors]),
  };
  console.log(`cold start, the status line: ${statusLine.map((s) => `${s.t} s "${s.words}"`).join(' | ')}`);
  if (report.delivery) {
    const d = report.delivery;
    console.log(`cold start, delivery: ${d.kind}${d.reason ? ` (${d.reason})` : ''}; boot pack ${d.bootPack ? `${mb(d.bootPack.bytes)} MB in ${(d.bootPack.ms / 1000).toFixed(2)} s` : 'none'}; heights ${d.heights.answered} of ${d.heights.asked} reads, ${mb(d.heights.bytes)} MB; reads from the boot pack ${d.packs?.fromBoot ?? 0}, the cache ${d.packs?.fromCache ?? 0}, the network ${d.packs?.fromNetwork ?? 0}`);
    for (const b of d.bridge) console.log(`cold start, bridged ${b.prefix}: ${b.requests} requests, ${mb(b.bytes)} MB, ${b.notFound} not in the packs`);
    for (const f of d.bridgedFiles) console.log(`cold start, bridged file ${f.url}: ${mb(f.bytes)} MB in ${(f.ms / 1000).toFixed(2)} s`);
  }
  for (const [k, m] of Object.entries(report.marks)) console.log(`cold start: ${k}: ${m.seconds} s, ${m.megabytes} MB (the reader's ${m.readerMegabytes}) in ${m.requests} requests`);
  console.log(`cold start, THE WORKERS' SCRIPTS LOADED ON THIS PAGE: ${report.workers.scripts.map((w) => `${w.script} at ${w.atS} s`).join(', ') || 'NONE SEEN by the page\'s network'}; at the run's end: starting ${report.workers.startingAtTheEnd.join(', ') || 'nothing'}, busy ${report.workers.busyAtTheEnd.join(', ') || 'nothing'}, arriving ${report.workers.arrivingAtTheEnd.join(', ') || 'nothing'}`);
  for (const [k, v] of Object.entries(report.frameIntervals)) console.log(`cold start, frame intervals, ${k}: ${v.frames} frames, median ${v.median} ms, the longest ${v.longest} ms, ${v.of33.length} of 33 ms or more${v.of33.length > 0 ? `: ${v.of33.map((f) => `${f.ms} ms at ${f.atS} s`).join(', ')}` : ''}`);
  console.log(`cold start, still arriving when Play was offered: ${report.arrivingAtPlay.join(', ') || 'nothing'}`);
  console.log(`cold start, BY FILE SET BEFORE THE FIRST FRAME (MB): ${JSON.stringify(report.bySetAtFirstFrame)}`);
  console.log(`cold start, BY FILE SET BEFORE THE KEY (MB): ${JSON.stringify(report.bySetAtPlay)}`);
  console.log(`cold start, by kind at the title (MB): ${JSON.stringify(report.byKindAtTitle)}`);
  console.log(`cold start, by kind at Play (MB): ${JSON.stringify(report.byKindAtPlay)}`);
  const out = path.resolve('out', 'app-integration-1');
  fs.mkdirSync(out, { recursive: true });
  // WHICH BOOT PACK THE STACK SERVED (the lead's word: never one number without its heading). `STACK_BOOT_PACK`
  // names a candidate pack of data/packs/boot that is not the deploy manifest's: its numbers are "with the
  // candidate boot pack, not deployed", and they are written beside the others, never over them.
  const candidate = process.env.STACK_BOOT_PACK ?? '';
  const heading = candidate ? `WITH THE CANDIDATE BOOT PACK, NOT DEPLOYED (${candidate})` : "THE DEPLOY MANIFEST'S BOOT PACK";
  console.log(`cold start, the boot pack: ${heading}`);
  // THE TREE THE STACK BUILT ITS CLIENT FROM, as the test's beginning read it (above).
  // (Read when the test began, seconds after the stack built its client: a builder who saves or commits while the
  // run is under way does not change what the page was built from. `atTheEnd` is the commit when the record was
  // written - run c11's record has only that one, taken three minutes after its page was built.)
  const tree = { ...treeAtStart, atTheEnd: git('rev-parse --short=8 HEAD') };
  console.log(`cold start, the tree the page was built from: ${tree.commit}${tree.modified.length > 0 ? ` with ${tree.modified.length} tracked file(s) modified beyond it: ${tree.modified.join(', ')}` : ', nothing modified beyond it'}`);
  const run = runName();
  const tag =`${extra ? `-${extra.replace(/[^A-Za-z0-9]+/g, '-')}` : ''}${candidate ? '-candidate-boot-pack' : ''}${run ? `-${run}` : ''}`;
  fs.writeFileSync(path.join(out, process.env.STACK_URL ? `coldstart${tag}.json` : `coldstart-harness${tag}.json`), JSON.stringify({ heading, run: run || null, tree, ...report, query }, null, 2));

  // What this page holds: the title (the wordmark, the status line with a step named) is on the page before
  // the first frame of the scene, and the picture of it is a real one; the status line moved while the data
  // loaded behind it. On the stack's production page the budget's two numbers are the title's (ARCHITECTURE
  // 29.2): the shell's title with its status line, NOT the planet behind it, which the report times apart.
  expect(titleShot.stats.width).toBeGreaterThan(0);
  expect(marks['THE TITLE (wordmark and status line)']!).toBeLessThanOrEqual(marks['first frame of the scene']!);
  expect(statusLine.length, 'the status line named more than one state while the scene loaded').toBeGreaterThan(1);
  if (process.env.STACK_URL) {
    const title = report.marks['THE TITLE (wordmark and status line)']!;
    expect.soft(title.seconds, 'seconds to the title').toBeLessThanOrEqual(BUDGET.titleSeconds);
    expect.soft(title.megabytes, 'megabytes to the title').toBeLessThanOrEqual(BUDGET.titleBytes / 1e6);
    expect.soft(report.delivery?.kind, 'the production page reads packs').toBe('pack');
  }
  expect.soft(report.errors, 'no error on the page').toEqual([]);
});
