/**
 * THE MENU'S LEGS, FRAME BY FRAME ("the page never stalls": no display interval of 33 ms or more from the title's
 * key to control on the pad; requests app-integration-33 and terrain-core-5): by keyboard from the title - the hub,
 * "Choose a craft", "Choose a pad", the briefing, the launch key, the transit, the hand-over - at 2560 x 1440 with
 * the renderer pinned (`&scale=1&governor=off`), under the GPU lock. The key is pressed as soon as it is offered,
 * so the home bodies' heights arrive in the first leg.
 *
 * EVERY INTERVAL OF 33 ms OR MORE IS NAMED BY WHAT THE PAGE SAYS OF IT (src/app/game.ts `longIntervals`: read by
 * the frame loop in the frame that came late): what the height authority's source answered in the interval and
 * what its intake held (`terrain.diagnostics().intake`), the model textures whose loads ended, the shader work
 * that ended, the shell's screen and whether this is its first frame, the frame function before it; and by what
 * the browser says: Chrome's long-animation-frame record of the frame (its part before the rendering, its
 * callbacks, its style and layout, the scripts of 5 ms or more) and what the device was asked to make in the
 * interval (shader modules, pipelines, textures: menuDriver.ts `recordGpuMade`).
 *
 * ON THE DEV SERVER:        node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/legs.perf.spec.ts --project=perf
 * ON THE PRODUCTION PAGE:   STACK_NAME=fto-app-integration-1 npm run stack -- --page=build --shape=split -- node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/legs.perf.spec.ts --project=perf
 *                           (`LEGS_LINK_MBIT=50` puts the cold start's link in front of the page; `LEGS_QUERY` adds switches of the page.)
 * After the hand-over: the first views of the flight (the cabin, the chase view again, the map and back), each a leg.
 *
 * Record: out/app-integration-1/legs-<dev|production>[-<LEGS_RUN>].json. Nothing here asserts a time but the one
 * line it is there for (soft: the legs are reported whole either way).
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LongInterval } from '../../../src/app/game';
import type { LaunchRehearsalReport } from '../../../src/app/launchRehearsal';
import { assertDiscreteGpu, expect, measureHarnessClock, openPage, saveScreenshot, test, withGpuLock } from '../harness';
import { focusCraft, gpuMadeBetween, heroSettled, hooks, key, longFrameLine, mainThreadSince, recordGpuMade, slowFrameLine, waitMain, watchMainThread, type LongFrame } from './menuDriver';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
test.setTimeout(20 * 60_000);

const RUN = (process.env.LEGS_RUN ?? '').replace(/[^A-Za-z0-9]+/g, '-');
const PRODUCTION = !!process.env.STACK_URL;
const LINK_MBIT = Number(process.env.LEGS_LINK_MBIT ?? 0);
/**
 * `LEGS_TRACE=1`: every leg is also recorded as a Chrome trace with the GPU process's own events (its tasks, Dawn's
 * pipeline creations and texture writes, the compositor's frames), out/scratch/app-integration-1/traces/
 * legs-<run>-<n>.json, the leg's beginning marked `legs:begin:<n>` in the page's timeline so that the trace's clock
 * can be read as the page's. FOR FINDING A CAUSE, NOT FOR A NUMBER: tracing costs every process time; a traced
 * run's intervals are not the line's (the lead: a trace runs in class gpu, the numbers in gpu-quiet).
 */
const TRACE = process.env.LEGS_TRACE === '1';
/**
 * `LEGS_CRAFT=<vehicle id>`: the craft chosen on "Choose a craft" by name (menuDriver.ts `focusCraft`). Without it
 * the legs fly the craft the list opens on - the beginner's, since 864e750b offers the whole fleet (the lead's
 * word of 2026-12-08: fly both ends once, the lunar stack `meridian-lunar` on lc-1 and the default the player
 * meets first). The record and the log say which craft and which pad were flown.
 */
const CRAFT = process.env.LEGS_CRAFT ?? '';
const TRACE_CATEGORIES = ['toplevel', 'gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'gpu.service', 'viz', 'devtools.timeline', 'blink.user_timing', 'v8.gc'];

interface Leg {
  leg: string;
  /** The page's clock at the leg's beginning, ms (a trace's mark `legs:begin:<n>` stands there). */
  beganAtMs: number;
  frames: number;
  median: number;
  longest: number;
  of33: number;
  /** Main-thread time of the frame function over the leg's last 300 frames, ms. */
  frameFunction: { p50: number; p99: number; max: number };
  /** The same by stage of the frame and by render feature (`core` = the render stage less the features' hooks): [p50, p99] ms, those of 0.3 ms or more at p99. */
  stages: Record<string, [number, number]>;
  features: Record<string, [number, number]>;
  /** The leg's three slowest frame functions, each by what it was made of. */
  slowest: string[];
  /** Where the launch's rehearsal stood at the leg's end, in words. */
  rehearsal: string;
  /** Tasks of 50 ms or more in the leg (ms since its beginning). */
  tasks: { at: number; ms: number }[];
  long: Named[];
}

/** One interval of 33 ms or more with everything said of it. */
interface Named {
  /** Seconds into the leg. */
  atS: number;
  ms: number;
  /** The causes this interval shows, in words; empty = nothing of the page accounts for it. */
  causes: string[];
  page: LongInterval;
  /** Chrome's record of the frame, when it kept one (frames of 50 ms or more). */
  browser: LongFrame | null;
  /** What the device was asked to make in the interval. */
  made: string[];
}

const mb = (bytes: number): string => (bytes / 1e6).toFixed(1);

/** The causes an interval shows of itself, most telling first. */
function causesOf(l: LongInterval, made: readonly string[], browser: LongFrame | null): string[] {
  const out: string[] = [];
  const answers = l.heights.answered - l.heights.answeredBefore;
  if (answers > 0 || (l.intake !== null && l.intake.waiting + l.intake.open > 0)) {
    out.push(`the heights: ${answers} answers (${mb(l.heights.bytes - l.heights.bytesBefore)} MB) arrived in the interval${l.intake ? `; the intake had ${l.intake.waiting} waiting and ${l.intake.open} being taken up, ${l.intake.slices} slices so far, the longest ${l.intake.longestSliceTiles} tiles` : '; NO INTAKE (the authority was given no turn)'}`);
  }
  if (l.framesOnScreen !== null && l.framesOnScreen <= 1) out.push(`the first frame of the screen "${l.screen}"`);
  const textures = l.textures.pendingBefore - l.textures.pending;
  if (textures > 0 || l.textures.total > l.textures.totalBefore) out.push(`model textures: ${Math.max(0, textures)} loads ended, ${l.textures.total - l.textures.totalBefore} asked for (${l.textures.pending} outstanding)`);
  if (l.shaders.pendingBefore !== l.shaders.pending || l.shaders.total > l.shaders.totalBefore) out.push(`shader work: ${l.shaders.total - l.shaders.totalBefore} begun, ${l.shaders.pendingBefore} outstanding before and ${l.shaders.pending} after`);
  // What the device was asked to make, and what was written to its textures (megapixels: the GPU process's share of an upload).
  const written = made.filter((m) => m.startsWith('writeTexture ') || m.startsWith('copyExternalImageToTexture '));
  const created = made.filter((m) => !written.includes(m));
  if (created.length > 0) out.push(`the device was asked for ${created.length} thing(s): ${created.slice(0, 6).join('; ')}${created.length > 6 ? `; and ${created.length - 6} more` : ''}`);
  const megapixels = written.reduce((a, m) => a + (m.split(' ')[1] ?? '').split('x').reduce((p, n) => p * Number(n), 1), 0) / 1e6;
  // (A frame of the menu writes under a megapixel: tiles a few at a time, a model's map in bands. Four or more in one interval is an upload worth naming.)
  // The writes BY THEIR TEXTURE (request fleet-pads-2): the destination's label, how many writes and their megapixels.
  if (megapixels >= 4) {
    const byLabel = new Map<string, { n: number; mp: number }>();
    for (const m of written) {
      const [, dims = '', ...label] = m.split(' ');
      const e = byLabel.get(label.join(' ')) ?? { n: 0, mp: 0 };
      e.n++;
      e.mp += dims.split('x').reduce((p, x) => p * Number(x), 1) / 1e6;
      byLabel.set(label.join(' '), e);
    }
    const named = [...byLabel].sort((a, b) => b[1].mp - a[1].mp).map(([label, e]) => `${label || '(no label)'} ${e.n} x ${e.mp.toFixed(2)} MP`);
    out.push(`${written.length} texture writes, ${megapixels.toFixed(1)} megapixels: ${named.slice(0, 8).join('; ')}${named.length > 8 ? `; and ${named.length - 8} more` : ''}`);
  }
  // What the mesh store handed the GPU in the interval's frames, by texture and by feature, against its budget
  // (request fleet-pads-2; `MeshSystem.textureWrites`, game.ts `LongInterval.uploads`).
  for (const f of l.uploads ?? []) if (f.bytes > 0) out.push(`the store wrote ${(f.bytes / 1048576).toFixed(2)} MiB (budget ${(f.budget / 1048576).toFixed(2)}): ${[...f.textures.map((t) => `${t.label} ${t.bands} bands${t.mips ? ' + a mip level' : ''} (${t.bandsLeft} bands, ${t.mipsLeft} levels left)`), ...f.features.map((x) => `${x.label} ${(x.bytes / 1048576).toFixed(2)} MiB`)].join('; ')}`);
  if (l.previousFrameMs >= 8) out.push(`the frame function before it took ${l.previousFrameMs.toFixed(1)} ms`);
  if (l.rehearsal) out.push(`A SLICE OF THE LAUNCH'S REHEARSAL ran behind the frame before it: ${l.rehearsal.phase}, ${l.rehearsal.sliceMs.toFixed(1)} ms after a frame function of ${l.previousFrameMs.toFixed(1)} ms`);
  const scripts = browser?.scripts.filter((s) => s.ms >= 5) ?? [];
  if (scripts.length > 0) out.push(`scripts: ${scripts.map((s) => `${s.ms.toFixed(0)} ms ${s.source}`).join('; ')}`);
  return out;
}

test('the menu\'s legs at 2560 x 1440: every display interval of 33 ms or more from the title\'s key to control on the pad, named', async ({ page }) => {
  await recordGpuMade(page, { textures: true });
  if (LINK_MBIT > 0) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, downloadThroughput: ((LINK_MBIT * 1e6) / 8) | 0, uploadThroughput: ((LINK_MBIT * 1e6) / 8) | 0, latency: 20 });
  }
  const extra = process.env.LEGS_QUERY ?? '';
  const query = `mute=1&scale=1&governor=off${extra ? `&${extra}` : ''}`;
  const legs: Leg[] = [];
  let clock = { p50: 0, hz: 0 };
  let intakeAtEnd: unknown = null;
  let rehearsalAtEnd: LaunchRehearsalReport | null = null;
  let delivery: unknown = null;
  let flownCraft = '';
  let flownPad = '';

  await withGpuLock(async () => {
    // `ready` resolves when the title offers its key.
    await openPage(page, `/?${query}`, { timeoutMs: 600_000 });
    await assertDiscreteGpu(page);

    /** Begin a leg: the watch of the main thread, and the page's clock (marked `legs:begin:<n>` for a trace). */
    let legNo = 0;
    const traceDir = path.resolve('out', 'scratch', 'app-integration-1', 'traces');
    const begin = async (): Promise<number> => {
      legNo++;
      if (TRACE) {
        fs.mkdirSync(traceDir, { recursive: true });
        await page.context().browser()!.startTracing(page, { path: path.join(traceDir, `legs-${RUN || 'run'}-${legNo}.json`), categories: TRACE_CATEGORIES });
      }
      await watchMainThread(page);
      return page.evaluate((n) => {
        performance.mark(`legs:begin:${n}`);
        return performance.now();
      }, legNo);
    };
    /** End a leg: its intervals, each of 33 ms or more named. */
    const end = async (leg: string, from: number): Promise<void> => {
      const m = await mainThreadSince(page);
      const { to, long } = await page.evaluate(() => ({ to: performance.now(), long: window.__app!.longIntervals() }));
      const made = await gpuMadeBetween(page, from, to);
      const sorted = [...m.intervals].sort((a, b) => a - b);
      const named: Named[] = long
        .filter((l) => l.at > from && l.at <= to)
        .map((l) => {
          // Chrome's record of the frame this callback ran in: the one whose span holds the callback's moment.
          const browser = m.longFrames.find((f) => from + f.at <= l.at + 1 && from + f.at + f.ms >= l.at - 1) ?? null;
          const madeIn = made.filter((x) => x.at > l.at - l.ms && x.at <= l.at).map((x) => x.line);
          return { atS: Number(((l.at - from) / 1000).toFixed(2)), ms: Number(l.ms.toFixed(1)), causes: causesOf(l, madeIn, browser), page: l, browser, made: madeIn };
        });
      // The frame function's own time over the leg's last 300 frames - whole, by stage and by render feature - and
      // where the launch's rehearsal stands.
      const { cpu, stages, features, rehearsal } = await page.evaluate(() => {
        const c = window.__app!.cpu();
        const round = (o: Record<string, { p50: number; p99: number }>): Record<string, [number, number]> => Object.fromEntries(Object.entries(o).filter(([, v]) => v.p99 >= 0.3).map(([k, v]) => [k, [Number(v.p50.toFixed(2)), Number(v.p99.toFixed(2))]]));
        return { cpu: c.frame, stages: round(c.stages), features: round(c.features), rehearsal: window.__app!.rehearsal() };
      });
      const row: Leg = {
        leg,
        beganAtMs: Number(from.toFixed(1)),
        frames: m.intervals.length,
        median: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)),
        longest: Number((sorted[sorted.length - 1] ?? 0).toFixed(1)),
        of33: m.intervals.filter((ms) => ms >= 33).length,
        frameFunction: { p50: Number(cpu.p50.toFixed(2)), p99: Number(cpu.p99.toFixed(2)), max: Number(cpu.max.toFixed(2)) },
        stages,
        features,
        slowest: m.slowest.slice(0, 3).map(slowFrameLine),
        rehearsal: rehearsal ? `${rehearsal.state}${rehearsal.phase ? ` (${rehearsal.phase})` : ''}: ${rehearsal.slices} slices, ${rehearsal.launchSlices} of the launch, ${rehearsal.frames} frames flown, ${rehearsal.waits} waits; no room in ${rehearsal.noRoom} frames, not here in ${rehearsal.notHere}` : 'none',
        tasks: m.tasks,
        long: named,
      };
      legs.push(row);
      console.log(`legs: ${leg}: ${row.frames} frames, median ${row.median} ms, the longest ${row.longest} ms, ${row.of33} of 33 ms or more; the frame function p50 ${row.frameFunction.p50} ms, p99 ${row.frameFunction.p99} ms; tasks of 50 ms or more: ${row.tasks.map((x) => `${x.ms.toFixed(0)} ms at ${(x.at / 1000).toFixed(2)} s`).join(', ') || 'none'}; the rehearsal ${row.rehearsal}`);
      const pairs = (o: Record<string, [number, number]>): string => Object.entries(o).sort((a, b) => b[1][1] - a[1][1]).map(([k, [p50, p99]]) => `${k} ${p50} / ${p99}`).join(', ');
      console.log(`legs:   the frame function by stage (p50 / p99 ms): ${pairs(row.stages)}; by feature: ${pairs(row.features)}`);
      for (const s of row.slowest) console.log(`legs:   ${s}`);
      for (const n of named) {
        console.log(`legs:   ${n.ms} ms at ${n.atS} s (frame ${n.page.frame}, screen "${n.page.screen}"): ${n.causes.join(' | ') || 'NOTHING OF THE PAGE ACCOUNTS FOR IT'}`);
        if (n.browser) console.log(`legs:     the browser's record: ${longFrameLine(n.browser)}`);
      }
      // (An interval the page's loop did not log: counted by the loop's list and absent from `longIntervals` only if the log's ring turned over.)
      if (named.length !== row.of33) console.log(`legs:   (${row.of33} intervals of 33 ms or more by the loop's list, ${named.length} in the page's log of them)`);
      if (TRACE) {
        await page.context().browser()!.stopTracing();
        console.log(`legs:   traced: ${path.join(traceDir, `legs-${RUN || 'run'}-${legNo}.json`)} (the leg begins at the mark legs:begin:${legNo})`);
      }
    };

    // Where the shell's raster ahead of the next screens stood when the key was pressed (shell-menu-12: the hub's and
    // "Choose a craft"'s first paints were Chrome's first-use compiles in run l2t).
    const atKey = await page.evaluate(() => ({ now: performance.now(), warm: (window.__menu!.hooks() as { warm?: unknown }).warm ?? null }));
    console.log(`legs: at the title's key (${(atKey.now / 1000).toFixed(2)} s on the page's clock): the shell's raster ahead ${JSON.stringify(atKey.warm)}`);
    let from = await begin();
    await key(page, 'Enter', 'hub/play');
    await key(page, 'Enter', 'deploy/vehicle');
    await heroSettled(page);
    await end('title to "Choose a craft" (the turntable)', from);
    await saveScreenshot(page, 'app-integration-1', `legs${RUN ? `-${RUN}` : ''}-${PRODUCTION ? 'production' : 'dev'}-1-craft`);

    if (CRAFT) await focusCraft(page, CRAFT);
    flownCraft = ((await hooks(page)).focus ?? '').replace(/^vehicle-/, '');
    from = await begin();
    await key(page, 'Enter', 'deploy/pad');
    await heroSettled(page);
    await end('"Choose a craft" to "Choose a pad"', from);

    from = await begin();
    await key(page, 'Enter', 'deploy/briefing');
    await heroSettled(page);
    await end('"Choose a pad" to the briefing', from);

    from = await begin();
    await page.keyboard.press('Enter');
    await waitMain(page, 'transit', 30_000);
    await waitMain(page, 'flight', 180_000);
    await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
    await end('the launch key, the transit, the hand-over (control on the pad)', from);
    await saveScreenshot(page, 'app-integration-1', `legs${RUN ? `-${RUN}` : ''}-${PRODUCTION ? 'production' : 'dev'}-4-pad`);
    expect((await hooks(page)).flown, 'the shell named the craft that is flown').not.toBeNull();
    flownPad = (await hooks(page)).lastTransit?.pad ?? '';
    console.log(`legs: THE CRAFT FLOWN: ${flownCraft || '(unknown)'}${CRAFT ? ' (named by LEGS_CRAFT)' : ' (the one the list opens on)'}, to the pad ${flownPad || '(unknown)'}`);

    // THE FIRST VIEWS OF THE FLIGHT (B24 of docs/qa/v2/trailer-platform-feedback.md: first-use hitches of 450 to
    // 550 ms at the first exterior view; request app-integration-37): from the chase view the transit ended in, C
    // to the cabin, C back to the chase view, M to the map and M back - each the session's first switch of its
    // kind, each a leg with every interval of 33 ms or more named (a pipeline made at its first use is in `made`).
    // The switch is the test API's (`__test.setView`: the view manager's own switch, as the mission spec takes its
    // views; run l2 pressed C after the hand-over and the view did not change in 20 s). A leg ends 90 frames after
    // its blend.
    // A view the seated craft does not offer (the cabin of a craft without a cabin seat: the view manager refuses the
    // switch, run l2t - the legs fly the first craft "Choose a craft" offers) is said and left out.
    const firstView = async (mode: string, leg: string): Promise<boolean> => {
      const f0 = await begin();
      await page.evaluate((m) => window.__test!.setView(m), mode);
      const switched = await page
        .waitForFunction((m) => window.__app!.viewMode() === m && !window.__app!.viewBlending(), mode, { timeout: 5_000 })
        .then(() => true)
        .catch(() => false);
      const n = await page.evaluate(() => window.__app!.frames());
      await page.waitForFunction((target) => window.__app!.frames() >= target, n + 90, { timeout: 30_000 });
      await end(switched ? leg : `${leg}: NOT TAKEN - the seated craft does not offer the view "${mode}" (the view stayed ${await page.evaluate(() => window.__app!.viewMode())})`, f0);
      return switched;
    };
    if (await firstView('cockpit', 'the first view from the cabin (from the chase view)')) await firstView('chase', 'back to the chase view');
    if (await firstView('map', 'the first map')) await firstView('chase', 'back from the map to the chase view');

    rehearsalAtEnd = await page.evaluate(() => window.__app!.rehearsal());
    intakeAtEnd = await page.evaluate(() => window.__app!.terrainIntake());
    delivery = await page.evaluate(() => {
      const d = window.__delivery?.() ?? null;
      return d === null ? null : { kind: d.kind, reader: d.reader, heights: d.heights, bootPack: d.bootPack };
    });
    // The page's frame clock without the game's load (a pacing line is judged against a nominal clock).
    const c = await measureHarnessClock(page);
    clock = { p50: c.p50, hz: c.hz };
  });

  const git = (args: string): string => {
    try {
      return execSync(`git ${args}`, { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  };
  const errors = await page.evaluate(() => [...window.__test!.errors]);
  const record = {
    when: new Date().toISOString(),
    page: PRODUCTION ? `the local stack (production build: the build of the commit the stack serves, ${process.env.STACK_COMMIT ?? 'its header names it'})` : 'the dev server (a snapshot of HEAD)',
    link: LINK_MBIT > 0 ? `${LINK_MBIT} Mbit/s, 20 ms` : 'the local link',
    viewport: '2560 x 1440',
    query,
    tree: { commit: git('rev-parse --short=8 HEAD'), modified: git('status --short --untracked-files=no').split('\n').filter((l) => l.trim() !== '').map((l) => l.trim()) },
    clock,
    intakeAtEnd,
    // The launch's rehearsal when the flight had the view (launchRehearsal.ts): how far it got before the hand-over,
    // its slices and their time by phase, the longest frame function and slice together.
    rehearsal: rehearsalAtEnd,
    delivery,
    craft: { flown: flownCraft, pad: flownPad, named: CRAFT !== '' },
    legs,
    errors,
  };
  const out = path.resolve('out', 'app-integration-1');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `legs-${PRODUCTION ? 'production' : 'dev'}${RUN ? `-${RUN}` : ''}.json`), JSON.stringify(record, null, 2));
  console.log(`legs: the harness clock ${clock.p50.toFixed(2)} ms (${clock.hz.toFixed(2)} Hz); the intake at the end: ${JSON.stringify(intakeAtEnd)}; the tree ${record.tree.commit}${record.tree.modified.length > 0 ? ` with ${record.tree.modified.length} tracked file(s) modified beyond it` : ''}`);

  const reh = rehearsalAtEnd as LaunchRehearsalReport | null;
  if (reh) {
    const perPhase = Object.entries(reh.phases).map(([phase, c]) => `${phase} ${c!.slices} slices, ${c!.ms.toFixed(1)} ms in all, the longest ${c!.longestMs.toFixed(1)} ms`);
    console.log(`legs: THE LAUNCH'S REHEARSAL at the hand-over: ${reh.state}; ${reh.slices} slices of work (${reh.launchSlices} of the launch), ${reh.frames} frames flown, ${reh.waits} waits; ${perPhase.join('; ') || 'no slice taken'}; no room in ${reh.noRoom} frames, not here in ${reh.notHere}; the longest frame function and slice together ${reh.longestFrameWithSliceMs.toFixed(1)} ms; slices of 5 ms or more: ${reh.listed.map((l) => `${l.phase} ${l.sliceMs.toFixed(1)} ms after a frame of ${l.frameMs.toFixed(1)} ms`).join(', ') || 'none'}; run once: ${reh.warmed.join(', ') || 'nothing'}${reh.error ? `; ERROR: ${reh.error}` : ''}`);
  }
  expect.soft(errors, 'no error on the page').toEqual([]);
  // THE LINE OF REQUEST app-integration-33: with a turn given, the height authority has an intake and no slice of
  // it is larger than the stated one.
  const intake = intakeAtEnd as { longestSliceBytes: number; sliceBytes: number } | null;
  expect.soft(intake, 'the height authority has an intake (the page gave it a turn)').not.toBeNull();
  if (intake) expect.soft(intake.longestSliceBytes, 'no slice of the intake is larger than the stated one').toBeLessThanOrEqual(intake.sliceBytes);
  for (const l of legs) expect.soft(l.of33, `no display interval of 33 ms or more: ${l.leg} (the longest ${l.longest} ms)`).toBe(0);
});
