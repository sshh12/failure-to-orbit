/**
 * The calibration on the reference GPU (capability-settings acceptance; ARCHITECTURE 24, frontend-ux 14), in
 * the bench lab (labs/bench: the real renderer with every package, the real session, the four shots of
 * data/defs/render/quality.json) at 2560 x 1440, under the GPU lock:
 *  - before anything is measured the page runs on the seed preset of the adapter class hint, and the
 *    calibration refuses to start while the shots' data is not resident;
 *  - after the warm-up (the shots' data streamed in) it finishes in under 30 s and chooses Ultra, which is
 *    the display's own pixels; its first second is the probe;
 *  - with the slow-GPU ballast the shots are flown where the probe puts them, and the result is a lower
 *    profile that holds the budget with the governor OFF and uses it (review finding 6);
 *  - (a tab that is not visible: hidden.perf.spec.ts, with a really hidden tab;)
 *  - an integrated class hint on this GPU is not left on Low by a skip (finding 5);
 *  - without timestamp queries whole presets are measured.
 * Output: out/capability-settings/calibration.json (every result of this run, the needs, the CPU probes) and a
 * picture of every shot at the chosen profile (looked at). With NEEDS_RECORD=1 the needs recorded here are
 * written into src/bench/needs.json (the reference machine's lists; the page server serves the module as it
 * was when the run started, so the new lists are read by the next run).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/bench/calibration.perf.spec.ts --project=perf
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { parseQualityTable, presetProfile, type BenchNeeds, type CalibrationResult, type ProbeResult, type ShotNeeds } from '@/bench';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, saveScreenshot, test, withGpuLock } from '../harness';
import { settleExposure } from './exposureSettle';

test.use({ viewport: { width: 2560, height: 1440 } });
test.setTimeout(20 * 60_000);

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const OUT = path.join(ROOT, 'out', 'capability-settings');
const NEEDS = path.join(ROOT, 'src', 'bench', 'needs.json');
const table = parseQualityTable(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'defs', 'render', 'quality.json'), 'utf8')));
const DATA = /^\/(tiles|sky|assets)\//;
/**
 * The page's own start-up, which is not a need of the calibration (src/bench/resident.ts): the sky, the
 * tile sets' manifests and global maps, levels 0 to 3 of every body (the coarse globe a title has), and the
 * terrain materials.
 */
const BOOT = /^\/(sky\/|tiles\/index\.json$|tiles\/[^/]+\/manifest\.json$|tiles\/[^/]+\/globals\/|tiles\/[^/]+\/[^/]+\/\d+\/[0-3]\/|assets\/terrain\/)/;
const CATEGORY = (p: string): string => {
  const s = p.split('/');
  if (s[1] === 'tiles') return s.length > 5 ? `tiles/${s[2]} L${Number(s[5]) <= 3 ? '0-3' : '4+'}` : `tiles/${s[2]}/${s[3] === 'globals' ? 'globals' : 'manifest'}`;
  if (s[1] === 'assets') return `assets/${s[2]}`;
  return 'sky';
};

/**
 * Every data request of the page (workers included) from its first load on: the boot set, and per shot what
 * it drew beyond that while the page opened it and waited until the renderer was idle there (a path counts
 * for the first shot that asked for it; a 'coarse' shot's tiles are not a need). Started before the page is
 * opened; `done()` visits the shots and returns the lists.
 */
function needsRecorder(page: Page): { done(): Promise<{ needs: BenchNeeds; categories: Record<string, Record<string, { files: number; mb: number }>> }> } {
  const order = table.shots.map((s) => s.id);
  const by = new Map<string, Map<string, number>>([['boot', new Map()], ...order.map((id) => [id, new Map<string, number>()] as const)]);
  let current = order[0]!;
  const seen = new Set<string>();
  const pending: Promise<void>[] = [];
  page.on('requestfinished', (req) => {
    const p = new URL(req.url()).pathname;
    if (!DATA.test(p) || seen.has(p)) return;
    seen.add(p);
    const shot = table.shots.find((s) => s.id === current)!;
    const boot = BOOT.test(p);
    if (!boot && shot.tiles === 'coarse' && p.startsWith('/tiles/')) return;
    const bucket = by.get(boot ? 'boot' : current)!;
    // Only what arrived: a probe that found nothing (404) is not a need.
    pending.push(
      (async () => {
        const res = await req.response();
        if (!res || !res.ok()) return;
        bucket.set(p, (await req.sizes().catch(() => ({ responseBodySize: 0 }))).responseBodySize);
      })(),
    );
  });
  return {
    async done() {
      await page.exposeFunction('__benchShotStarts', (id: string) => void (current = id));
      await page.evaluate(() => window.__bench!.visitShots((id) => void (window as unknown as { __benchShotStarts(id: string): void }).__benchShotStarts(id)));
      await Promise.all(pending);
      const list = (id: string): { paths: string[]; bytes: number } => ({ paths: [...by.get(id)!.keys()].sort(), bytes: [...by.get(id)!.values()].reduce((a, b) => a + b, 0) });
      const categories: Record<string, Record<string, { files: number; mb: number }>> = {};
      for (const [id, m] of by) {
        const c: Record<string, { files: number; mb: number }> = {};
        for (const [p, bytes] of m) {
          const e = (c[CATEGORY(p)] ??= { files: 0, mb: 0 });
          e.files++;
          e.mb = Number((e.mb + bytes / 1e6).toFixed(3));
        }
        categories[id] = c;
      }
      return { needs: { recorded: `RTX 5090, 2560 x 1440, ${new Date().toISOString().slice(0, 10)} (tests/browser/bench/calibration.perf.spec.ts; response body sizes)`, boot: list('boot'), shots: order.map((id): ShotNeeds => ({ shotId: id, ...list(id) })) }, categories };
    },
  };
}

/** NEEDS_RECORD=1: the recorded lists into src/bench/needs.json (one path per line). */
function writeNeeds(n: BenchNeeds): void {
  const lines = (paths: string[], indent: string): string => (paths.length ? `\n${paths.map((p) => `${indent}  ${JSON.stringify(p)}`).join(',\n')}\n${indent}` : '');
  const text = `{\n  "recorded": ${JSON.stringify(n.recorded)},\n  "boot": { "bytes": ${n.boot.bytes}, "paths": [${lines(n.boot.paths, '  ')}] },\n  "shots": [\n${n.shots.map((s) => `    { "shotId": ${JSON.stringify(s.shotId)}, "bytes": ${s.bytes}, "paths": [${lines(s.paths, '    ')}] }`).join(',\n')}\n  ]\n}\n`;
  JSON.parse(text);
  fs.writeFileSync(NEEDS, text);
}
const record: Record<string, unknown> = fs.existsSync(path.join(OUT, 'calibration.json')) ? (JSON.parse(fs.readFileSync(path.join(OUT, 'calibration.json'), 'utf8')) as Record<string, unknown>) : {};
const save = (): void => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'calibration.json'), JSON.stringify(record, null, 2));
};
const line = (r: CalibrationResult): string =>
  `${r.outcome}: ${r.preset} at ${r.profile.pixelCap >= 1000 ? 'native' : `${r.profile.pixelCap} MP`} ${JSON.stringify(r.profile.levels)}; probe ${r.probe?.seed} -> skip ${r.probe?.preset}, shots at ${r.probe?.start} (${r.probe?.gpuP95.toFixed(2)} ms, ${r.probe?.frames} frames); predicted worst ${r.predictedWorstMs.toFixed(2)} ms (limit ${r.limitMs.toFixed(2)}); confirmation p95 ${r.confirm.measuredP95.toFixed(2)} ms, governor off, ${r.confirm.runs} run(s), ${r.confirm.steps} step(s) down, resolved ${r.confirm.resolved}, held ${r.confirm.held}; fixed exponent ${r.model.fixedExponent.toFixed(2)} (refit: ${r.model.refit.join(', ') || 'none'}); cpuScore ${r.cpuScore} ${JSON.stringify(r.cpu)}; ${(r.wallMs / 1000).toFixed(1)} s; notes: ${r.notes.join(' | ')}`;

async function shots(page: Page, tag: string): Promise<void> {
  for (const s of table.shots) {
    await page.evaluate((id) => window.__bench!.showShot(id), s.id);
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    await page.evaluate(() => window.__test!.waitFrames(90));
    // A picture is taken at a settled exposure (the lift-off keeps brightening: it may run to the limit, and says so).
    const e = await settleExposure(page);
    if (!e.settled) console.log(`[bench] picture ${tag}-${s.id}: the exposure was still moving after ${e.seconds} s (EV100 ${e.ev100}, target ${e.targetEv100})`);
    await saveScreenshot(page, 'capability-settings', `bench-${tag}-${s.id}`);
  }
}

test('the calibration on the reference GPU: seed preset first, refused until resident, then Ultra in under 30 s', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    const recorder = needsRecorder(page);
    await openPage(page, '/labs/bench/', { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    const seed = await page.evaluate(() => ({ seed: window.__bench!.seed, profile: window.__lab!.renderer.core.quality.profile(), problems: window.__bench!.problems }));
    record['seed'] = seed;
    expect(seed.problems).toEqual([]);
    expect(seed.seed).toBe('high');
    expect(seed.profile?.pixelCap).toBe(2.4);
    expect(Object.values(seed.profile!.levels).every((l) => l === 'high')).toBe(true);
    // Not resident yet: the calibration and the probe refuse.
    expect(await page.evaluate(() => window.__bench!.resident())).toBe(false);
    expect(await page.evaluate(() => window.__bench!.calibrate().then(() => 'ran', (e: Error) => e.name))).toBe('CalibrationNotReady');
    expect(await page.evaluate(() => window.__bench!.probe().then(() => 'ran', (e: Error) => e.name))).toBe('CalibrationNotReady');

    // The needs: every data request (workers included), the page's boot set apart from what each shot drew.
    const { needs, categories } = await recorder.done();
    const mb = (b: number): string => (b / 1e6).toFixed(1);
    const shotsMb = needs.shots.reduce((a, n) => a + n.bytes, 0) / 1e6;
    record['needsRecorded'] = { boot: { files: needs.boot.paths.length, bytes: needs.boot.bytes }, shots: needs.shots.map((n) => ({ shotId: n.shotId, files: n.paths.length, bytes: n.bytes })), shotsMb, categories };
    // THE LINE AND ITS UNIT (review 2, finding 10): what a player has to DOWNLOAD before the pre-flight check can
    // start is under 150 MB, megabytes of 10^6 bytes of response bodies (transfer). On disk the same files are a
    // few megabytes more (150.9 MB in the reviewer's run against 145.6 MB transferred); 95 MB of it are the
    // vehicle's PNG textures, which are another package's to compress.
    expect(shotsMb).toBeLessThan(150);
    console.log(`[bench] needs: boot ${needs.boot.paths.length} files ${mb(needs.boot.bytes)} MB; ${needs.shots.map((n) => `${n.shotId} ${n.paths.length} files ${mb(n.bytes)} MB`).join(', ')}; the calibration needs ${shotsMb.toFixed(1)} MB resident`);
    for (const [id, c] of Object.entries(categories)) console.log(`[bench]   ${id}: ${Object.entries(c).map(([k, v]) => `${k} ${v.files} files ${v.mb.toFixed(1)} MB`).join('; ')}`);
    if (process.env.NEEDS_RECORD === '1') {
      writeNeeds(needs);
      test.info().annotations.push({ type: 'needs', description: 'recorded into src/bench/needs.json; the next run reads them' });
    }
    // What this page was served as the needs (the module as it was when the run started) covers what it drew.
    const listed = new Set(await page.evaluate(() => window.__bench!.needs.shots.flatMap((n) => n.paths)));
    const all = needs.shots.flatMap((n) => n.paths);
    const covered = all.filter((p) => listed.has(p)).length / Math.max(1, all.length);
    record['needsCoverage'] = covered;
    console.log(`[bench] ${(100 * covered).toFixed(1)} % of what the shots drew in this run is in the needs the page was served`);
    expect(covered).toBeGreaterThanOrEqual(0.9);
    const t0 = Date.now();
    const warm = await page.evaluate(() => window.__bench!.warmUp());
    record['warmUp'] = { s: (Date.now() - t0) / 1000, ...warm };
    expect(warm.failed).toEqual([]);
    expect(await page.evaluate(() => window.__bench!.resident())).toBe(true);
    save();

    // What the page waited for so far (the first visit of every shot, for the needs): the cold first look at the pad is in it.
    const visits = await page.evaluate(() => window.__bench!.idleLog.slice());
    const w0 = Date.now();
    const result: CalibrationResult = await page.evaluate(() => window.__bench!.calibrate());
    const wallS = (Date.now() - w0) / 1000;
    record['reference'] = { wallS, result, progress: await page.evaluate(() => window.__bench!.progress) };
    save();
    console.log(`[bench] reference, ${wallS.toFixed(1)} s: ${line(result)}`);
    for (const s of result.shots) console.log(`[bench]   ${s.shotId}: p95 ${s.gpuP95.toFixed(2)} mean ${s.gpuMean.toFixed(2)} cpu p95 ${s.cpuP95.toFixed(2)} frames ${s.frames} ${JSON.stringify(Object.fromEntries(Object.entries(s.groups).map(([k, v]) => [k, Number(v.toFixed(3))])))}`);
    // What each flight waited for before it settled and measured: the scene (who was not idle) and the exposure.
    const waits = (await page.evaluate(() => window.__bench!.idleLog.slice())).slice(visits.length);
    record['referenceWaits'] = waits;
    record['referenceVisits'] = visits;
    save();
    console.log(`[bench] the waits of the flights (seconds into the wait, who was not ready): ${waits.map((w) => `${w.shot} ${w.s.toFixed(2)} ${w.busy.join('+') || 'ready'}`).join(' | ')}`);
    expect(wallS).toBeLessThan(30);
    expect(result.outcome).toBe('calibrated');
    expect(result.preset).toBe('ultra');
    // THE BOUND IS NOT WHAT ENDS A WAIT ON THIS MACHINE (review 2, finding 10): every flight's scene was in before
    // idleWaitS (the first, cold one included), and no shot says it was measured while the scene was loading.
    // The longest wait of a flight of this calibration (the scene had been visited: what the app has behind its
    // title), and the cold first look at the pad straight after the page came up (the needs' visit above).
    const longest = Math.max(0, ...waits.map((w) => w.s));
    const cold = visits.find((w) => w.busy.length === 0);
    record['referenceWaitsLongestS'] = longest;
    console.log(`[bench] the flights' scenes were ready at most ${longest.toFixed(2)} s into their wait; the cold first look at the pad needed ${cold ? cold.s.toFixed(2) : '?'} s (the bound is ${table.calibration.idleWaitS} s; it was 8 s)`);
    expect(longest).toBeLessThan(table.calibration.idleWaitS - 1);
    expect(cold).toBeDefined();
    expect(cold!.s).toBeLessThan(table.calibration.idleWaitS - 1);
    expect(result.notes.filter((n) => /still loading/.test(n))).toEqual([]);
    // The result names its canvas, and holds where the governor holds (review 2, findings 1 and 2).
    expect(result.displayPx).toEqual([2560, 1440]);
    expect(result.confirm.measuredP95).toBeLessThanOrEqual(result.confirm.holdMs);
    expect(result.confirm.holdMs).toBeCloseTo((table.solver.budgetShare + table.solver.holdTolerance) * result.confirm.budgetMs, 6);
    expect(result.probe).toMatchObject({ seed: 'high', preset: 'ultra', start: 'ultra' });
    // Ultra is what the shots flew at: the lift-off shot (governor off) is the confirmation, no second flight.
    expect(result.confirm).toMatchObject({ reused: true, runs: 0 });
    expect(result.confirm.held).toBe(true);
    expect(result.belowMinimum).toBeNull();
    expect(result.cpuScore).toBeGreaterThan(20);
    // Ultra is the display's own pixels, and a raised cap takes effect at once (lead decision B): the page was on
    // the seed's 2.4 MP before; three frames after the result is applied it draws 2560 x 1440.
    await page.evaluate(() => window.__test!.waitFrames(3));
    expect(await page.evaluate(() => window.__lab!.renderer.governorState().renderScale)).toBe(1);
    expect(await page.evaluate(() => window.__lab!.renderer.frameContext!.renderSize)).toEqual([2560, 1440]);
    // The result is stored as the app will store it, with the governor's rule of this calibration.
    const stored = await page.evaluate(() => window.__bench!.stored());
    record['referenceStored'] = stored;
    expect(stored).toMatchObject({ origin: 'calibration', preset: 'ultra', canvasPx: [2560, 1440], canvasSolve: 'measured' });
    expect(stored!.cpuScore).toBe(result.cpuScore);
    expect(stored!.profile.governor).toMatchObject({ pressure: table.governor.pressure, share: table.solver.budgetShare });
    console.log(`[bench] stored: ${stored!.origin}, ${stored!.preset}, cpuScore ${stored!.cpuScore}, governor ${JSON.stringify(stored!.profile.governor)}; cpu windows ${JSON.stringify(result.cpu)}`);
    await shots(page, 'ultra');
    await expectNoErrors(page, pageLog);
  });
});

test('with the slow-GPU ballast: the shots fly where the probe puts them, and the result holds the budget with the governor off and uses it', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await openPage(page, '/labs/bench/', { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    expect((await page.evaluate(() => window.__bench!.warmUp())).failed).toEqual([]);
    // A ballast of about 7 ms at the seed preset (2.4 MP) in the lift-off: about 20 ms at the display's own pixels.
    const ballast = await page.evaluate(async () => {
      const b = window.__bench!;
      await b.showShot('liftoff');
      const r = window.__lab!.renderer;
      // The governor off while the ballast is sized: it would lower the resolution under the load, and the ballast would be sized for fewer pixels.
      r.setGovernor(false);
      let n = 64;
      let ms = 0;
      for (let round = 0; round < 6; round++) {
        b.setBallast(n);
        r.resetPerf();
        await window.__test!.waitFrames(90);
        ms = r.passStats()['bench-slow-gpu.march']?.p50 ?? 0;
        if (ms > 0) n = Math.max(8, Math.round((n * 7) / ms));
      }
      b.setBallast(n);
      r.setGovernor(true);
      return { iterations: n, ms };
    });
    const w0 = Date.now();
    const result: CalibrationResult = await page.evaluate(() => window.__bench!.calibrate());
    record['ballast'] = { ballast, wallS: (Date.now() - w0) / 1000, result };
    save();
    console.log(`[bench] ballast ${ballast.iterations} iterations (${ballast.ms.toFixed(2)} ms at the seed): ${line(result)}`);
    expect(result.outcome).toBe('calibrated');
    expect(result.preset).not.toBe('ultra');
    // The shots flew where the probe put them: none at more than the headroom over the budget (a ballast of 7 ms at the seed
    // leaves Ultra inside it; a heavier one is flown at High or Medium: the runs of 2026-12-01 in the hand-off, and the unit tests).
    for (const s of result.shots) expect(s.gpuP95, s.shotId).toBeLessThanOrEqual(1.15 * table.probe.headroom * result.confirm.budgetMs);
    expect(result.confirm.held).toBe(true);
    // The budget is used: the confirmation (governor off) is above 60 % of the solver's limit, not "all Low with half unused".
    // (How heavy the ballast is on the day decides WHICH profile that is: 0.9 MP with the levels at Ultra at 8.99 ms in one run, all-Low at 0.9 MP at 10.76 ms of 11 in another.)
    expect(result.confirm.measuredP95).toBeGreaterThan(0.6 * result.limitMs);
    // The profile holds in the game's own frame as well: with the governor on, it stays at quality scale 1 at the cap.
    const governed = await page.evaluate(async () => {
      await window.__bench!.showShot('liftoff');
      await window.__test!.waitFrames(240);
      return window.__lab!.renderer.governorState();
    });
    record['ballastGoverned'] = governed;
    console.log(`[bench] ballast, the chosen profile with the governor on: ${JSON.stringify(governed)}`);
    expect(governed.atFloor).toBe(false);
    // Held is what the governor holds (review 2, finding 2): the quality scale at 1 and the resolution at the profile's cap.
    expect(result.confirm.measuredP95).toBeLessThanOrEqual(result.confirm.holdMs);
    expect(governed.qualityScale).toBe(1);
    expect(governed.renderScale).toBeCloseTo(governed.renderScaleMax, 6);
    await shots(page, 'ballast');
    await expectNoErrors(page, pageLog);
  });
});

test('an integrated class hint is not the last word: the probe alone puts this GPU on Ultra', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await openPage(page, '/labs/bench/?class=integrated', { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    expect(await page.evaluate(() => window.__bench!.seed)).toBe('low');
    expect((await page.evaluate(() => window.__bench!.warmUp())).failed).toEqual([]);
    // Cold: straight after the page came up, the pad not yet idle (the probe waits for it, at most idleWaitS).
    const c0 = Date.now();
    const cold: ProbeResult = await page.evaluate(() => window.__bench!.probe());
    const coldS = (Date.now() - c0) / 1000;
    // What the cold seconds are (who was not idle while the probe waited for its scene) and what the player was told meanwhile.
    const coldTimeline = await page.evaluate(() => ({ idle: window.__bench!.idleLog.slice(), told: window.__bench!.progress.map((p) => ({ s: Number(p.elapsedS.toFixed(2)), line: `${p.phase}: ${p.label}` })) }));
    record['probeColdTimeline'] = coldTimeline;
    console.log(`[bench] the cold probe's wait: ${coldTimeline.idle.map((e) => `${e.s.toFixed(2)} s ${e.busy.join('+') || 'idle'}`).join(' -> ')}; the player was told: ${coldTimeline.told.map((t) => `${t.s} s "${t.line}"`).join(', ')}`);
    expect(coldTimeline.told.some((t) => /loading the scene/.test(t.line))).toBe(true);
    // Warm: the scene is in (what the app has behind its title): one second to settle, one to measure.
    const seedProfile = presetProfile(table, 'low', await page.evaluate(() => window.__bench!.settingIds()));
    await page.evaluate((p) => window.__bench!.showShot('pad-dawn', p), seedProfile);
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    const w0 = Date.now();
    const probe: ProbeResult = await page.evaluate(() => window.__bench!.probe());
    const warmS = (Date.now() - w0) / 1000;
    record['probeFromLow'] = { coldS, warmS, cold, probe };
    save();
    console.log(`[bench] the probe at Low on this GPU: ${warmS.toFixed(1)} s with the pad idle (${coldS.toFixed(1)} s straight after the page came up): ${probe.measurement.gpuP95.toFixed(2)} ms (${probe.measurement.frames} frames) -> a skip leaves ${probe.preset} (predicted ${probe.predictedMs.toFixed(2)} ms), the shots would fly at ${probe.start}`);
    expect(probe.seed).toBe('low');
    expect(probe.preset).toBe('ultra');
    expect(cold.preset).toBe('ultra');
    expect(warmS).toBeLessThan(4.5);
    expect(coldS).toBeLessThan(table.calibration.idleWaitS + 4.5);
    await expectNoErrors(page, pageLog);
  });
});

test('without timestamp queries the calibration measures whole presets and holds the budget', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    // &timestamps=0: the bench lab measures as a device without timestamp queries does (frontend-ux 9.3).
    await openPage(page, '/labs/bench/?timestamps=0', { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    expect((await page.evaluate(() => window.__bench!.warmUp())).failed).toEqual([]);
    const result: CalibrationResult = await page.evaluate(() => window.__bench!.calibrate());
    record['coarse'] = result;
    save();
    console.log(`[bench] without timestamps: ${line(result)}`);
    expect(result.notes.join(' ')).toMatch(/no per-pass GPU timings/);
    expect(result.outcome).toBe('calibrated');
    expect(result.confirm.held).toBe(true);
    // The same statistic for the main thread as with timestamps: a p95 of the frame zone, never 0 or a median pushed per frame.
    expect(result.cpu!.frameP95Ms).toBeGreaterThan(0.5);
    await expectNoErrors(page, pageLog);
  });
});
