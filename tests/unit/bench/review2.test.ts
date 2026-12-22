/**
 * The second review's findings on fake hosts, each with the reviewer's own input (docs/qa/v2/
 * capability-settings.review-2.md, the appendix): 1 (a result is solved for a canvas), 3 (a stall in the
 * probe's second), 4 (who owns the renderer during a run), 5 (one key for two adapters), 7 (the store trusts
 * nothing it is handed), 8 (the snap to a preset). Finding 2 is tests/unit/bench/held.test.ts; 6 and 9 are in
 * gate.test.ts and gatePlugin.test.ts. Every "was" in a comment is what the package gave at b324bdda.
 */
import { describe, expect, it } from 'vitest';
import { governorBudgetMs, NATIVE_PIXEL_CAP, type ResolutionProfile } from '@/render/core/quality';
import {
  announceDrawing,
  busyLine,
  CALIBRATION_LEASE_KEY,
  CALIBRATION_LEASE_MS,
  CalibrationAborted,
  CalibrationBusy,
  exclusively,
  fitToCanvas,
  GRAPHICS_STORE_KEY,
  GraphicsSettings,
  presetOf,
  presetProfile,
  probeDrift,
  profilePixels,
  readGraphics,
  runCalibration,
  runProbe,
  scoreOf,
  solve,
  startGraphics,
  storeCalibration,
  storeManual,
  storeProbe,
  storeProbeCheck,
  validRecord,
  whenCalibrationFree,
  whenCanvasSettled,
  writeGraphics,
  type CalibrationOptions,
  type CalibrationResult,
  type GraphicsBootInput,
  type KeyValueStore,
  type LockManagerLike,
  type StoredGraphics,
} from '@/bench';
import { adapterKeyOf, adapterTraitsOf, TRAIT_FEATURES, TRAIT_LIMITS } from '@/gate/report';
import { fakeHost, ids, settings, table, type FakeHost } from './fixtures/fakeHost';

const opts = (o: Partial<CalibrationOptions> = {}): CalibrationOptions => ({ now: () => 0, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed: 'high', ...o });
const budget = governorBudgetMs(table.targetFps);
const limit = table.solver.budgetShare * budget;
const hold = (table.solver.budgetShare + table.solver.holdTolerance) * budget;
const SHOTS = table.shots.length;
const UHD: [number, number] = [3840, 2160];

function memory(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}
const input = (storage: KeyValueStore | null, canvas?: [number, number], o: Partial<GraphicsBootInput> = {}): GraphicsBootInput => ({
  table,
  adapterKey: 'adapter-a',
  adapterClass: 'discrete',
  context: { browser: 'Chrome 142', displayBucket: 44 },
  safe: false,
  storage,
  settingIds: ids,
  presetOf: (p) => presetOf({ table, settings, displayPx: canvas ?? [2560, 1440] }, p),
  ...(canvas ? { canvas: { settings, displayPx: canvas } } : {}),
  ...o,
});
const levelsOf = (p: ResolutionProfile): string => `${p.pixelCap === NATIVE_PIXEL_CAP ? 'native' : `${p.pixelCap} MP`} ${ids.map((id) => p.levels[id]).join(',')}`;
const score = (p: ResolutionProfile, displayPx: [number, number]): number => scoreOf({ table, settings, displayPx }, p);

describe('finding 1: a result is solved for a canvas, and says so', () => {
  /** A calibration in a window of `small`, stored as the app stores it; then the game on a canvas of 3840 x 2160. */
  const grown = async (k: number, small: [number, number]): Promise<{ s: ReturnType<typeof memory>; result: CalibrationResult; before: StoredGraphics; boot: ReturnType<typeof startGraphics>; big: FakeHost; there: CalibrationResult }> => {
    const s = memory();
    const result = await runCalibration(fakeHost(k, { displayPx: small }), table, opts());
    const before = storeCalibration(input(s, small), result, 1);
    const boot = startGraphics(input(s, UHD));
    const big = fakeHost(k, { displayPx: UHD });
    const there = await runCalibration(fakeHost(k, { displayPx: UHD }), table, opts());
    return { s, result, before, boot, big, there };
  };

  it("the reviewer's fake: a GPU twice as slow, calibrated at 1600 x 900, applied at 3840 x 2160: solved again to what a calibration there gives", async () => {
    const { result, before, boot, big, there } = await grown(2, [1600, 900]);
    // The record says what it was solved for.
    expect([result.displayPx, before.canvasPx, before.canvasSolve, before.preset]).toEqual([[1600, 900], [1600, 900], 'measured', 'ultra']);
    // WAS: that record applied as it is: 19.2 ms at its cap, the governor at its floor at 9.8 ms, atFloor false, no prompt.
    expect(big.trueMs('liftoff', before.profile)).toBeGreaterThan(19);
    // NOW: solved again from the stored shots, at once; the record carries the new canvas.
    const rec = boot.stored!;
    expect([rec.canvasPx, rec.canvasSolve, boot.stale]).toEqual([UHD, 'resolved', []]);
    // THE STATED TOLERANCE: the same profile as a calibration made on the large canvas when the machine follows
    // the model (this fake does); in general within one step of the pixel cap of it, and never over the line a
    // confirmation holds under.
    expect(levelsOf(rec.profile)).toBe(levelsOf(there.profile));
    expect(levelsOf(rec.profile)).toBe('2.4 MP medium,ultra,ultra,ultra,ultra,ultra');
    expect(big.trueMs('liftoff', rec.profile)).toBeLessThanOrEqual(hold);
    expect(Math.abs(score(rec.profile, UHD) - score(there.profile, UHD))).toBeLessThanOrEqual(table.solver.resolutionWeight);
    // What is stored is what is applied, and a second start changes nothing.
    expect(boot.profile).toEqual(rec.profile);
    expect(rec.predictedGpuMs!).toBeLessThanOrEqual(limit);
    expect(rec.profile.governor!.share).toBe(table.solver.budgetShare);
  });

  it("the other rows of the reviewer's table: x1.5 from 1080p is answered, x1 from 720p is beyond the shots' reach and is offered, x3 has an absolute cap", async () => {
    const a = await grown(1.5, [1920, 1080]);
    expect([a.boot.stored!.canvasSolve, levelsOf(a.boot.profile), levelsOf(a.there.profile)]).toEqual(['resolved', '3.7 MP ultra,ultra,ultra,ultra,ultra,ultra', '3.7 MP ultra,ultra,ultra,ultra,ultra,ultra']);
    // 1280 x 720 to 3840 x 2160 is nine times the pixels: the shots answer for four times (canvas.extrapolate).
    const b = await grown(1, [1280, 720]);
    expect(levelsOf(b.there.profile)).toBe('native medium,ultra,ultra,ultra,ultra,ultra');
    expect([b.boot.stored!.canvasSolve, b.boot.stale]).toEqual(['beyond', ['canvas']]);
    // What is applied meanwhile is a profile the shots DO answer for: inside their reach, and it holds (it was 9.6 ms at native, unconfirmed).
    expect(profilePixels(b.boot.profile, UHD)).toBeLessThanOrEqual(table.canvas.extrapolate * 1280 * 720);
    expect(b.big.trueMs('liftoff', b.boot.profile)).toBeLessThanOrEqual(limit);
    expect(levelsOf(b.boot.profile)).toBe('3 MP ultra,ultra,ultra,ultra,ultra,ultra');
    // A new calibration on the large canvas ends the offer.
    const again = storeCalibration(input(b.s, UHD), b.there, 9);
    expect([again.canvasPx, again.canvasSolve, startGraphics(input(b.s, UHD)).stale]).toEqual([UHD, 'measured', []]);
    const c = await grown(3, [1600, 900]);
    expect(levelsOf(c.boot.profile)).toBe(levelsOf(c.there.profile));
    expect(c.big.trueMs('liftoff', c.boot.profile)).toBeLessThanOrEqual(hold);
  });

  it("the player's own choices go on top of the re-solved profile, and a smaller or barely larger canvas changes nothing", async () => {
    const s = memory();
    const small: [number, number] = [1600, 900];
    const rec = storeCalibration(input(s, small), await runCalibration(fakeHost(2, { displayPx: small }), table, opts()), 1);
    storeManual(input(s, small), rec, { ...rec.profile, levels: { ...rec.profile.levels, clouds: 'low' } }, null);
    // 4 % more pixels (a bookmarks bar hidden) and fewer pixels: the record as it is.
    for (const canvas of [[1600, 936], [1280, 720], [1600, 900]] as [number, number][]) {
      const b = startGraphics(input(s, canvas));
      expect([b.stored!.canvasPx, b.stored!.canvasSolve, b.profile.pixelCap], canvas.join('x')).toEqual([small, 'measured', NATIVE_PIXEL_CAP]);
    }
    const b = startGraphics(input(s, UHD));
    expect(b.stored!.overrides).toEqual({ levels: { clouds: 'low' } });
    expect([b.profile.pixelCap, b.profile.levels['clouds'], b.preset]).toEqual([b.stored!.base.profile.pixelCap, 'low', 'custom']);
    expect(b.stored!.base.profile.pixelCap).toBeLessThan(NATIVE_PIXEL_CAP);
    // Back in the small window the larger canvas's answer stands (it holds there): no ping-pong with the window.
    expect(startGraphics(input(s, small)).stored!.canvasPx).toEqual(UHD);
    // fitToCanvas is what a resize calls: nothing stored, nothing to fit.
    expect(fitToCanvas(input(memory(), UHD))).toBeNull();
  });

  it('a record of the probe alone (the rest was skipped) is decided again for a larger canvas', async () => {
    const s = memory();
    const small: [number, number] = [1600, 900];
    const probe = await runProbe(fakeHost(2.1, { displayPx: small }), table, opts());
    expect([probe.displayPx, probe.preset]).toEqual([small, 'ultra']);
    const rec = storeProbe(input(s, small), probe, 1);
    expect([rec.canvasPx, rec.canvasSolve]).toEqual([small, 'measured']);
    const b = startGraphics(input(s, UHD));
    // What a probe flown on the large canvas itself says (Medium: High is predicted over the share).
    const there = await runProbe(fakeHost(2.1, { displayPx: UHD }), table, opts());
    expect([b.stored!.canvasPx, b.stored!.canvasSolve, b.preset]).toEqual([UHD, 'resolved', there.preset]);
    expect(there.preset).toBe('medium');
    expect(fakeHost(2.1, { displayPx: UHD }).trueMs('liftoff', b.profile)).toBeLessThanOrEqual(limit);
  });

  it("the reviewer's real case: a resize from 1280 x 720 to 2560 x 1440 after the second flight: everything is flown again on the new size", async () => {
    // WAS (a GPU 2.5 times slower): shots of 0.92 and 3.69 MP mixed, stored as "native, predicted 7.21 ms" beside a confirmation of 14.49 ms.
    const host = fakeHost(2.5, { displayAt: (n) => (n < 2 ? [1280, 720] : [2560, 1440]) });
    const seen: string[] = [];
    const r = await runCalibration(host, table, opts({ onProgress: (p) => seen.push(`${p.phase}:${p.label}`) }));
    expect([r.outcome, r.displayPx]).toEqual(['calibrated', [2560, 1440]]);
    // The first attempt: the probe, one shot, and the resize is seen after it; then the whole run on the new canvas.
    expect(host.runs.slice(0, 3).map((x) => x.shotId)).toEqual(['liftoff', 'pad-dawn', 'liftoff']);
    expect(seen).toContain('waiting:the window changed size · starting again');
    expect(r.notes[0]).toMatch(/window changed size during the pad at dawn shot \(it was 1280 x 720\)/);
    // Every measurement of the result is of the new canvas: none has more pixels than it, and the result holds there.
    const same = await runCalibration(fakeHost(2.5), table, opts());
    expect(levelsOf(r.profile)).toBe(levelsOf(same.profile));
    expect(r.shots.map((m) => m.pixels)).toEqual(same.shots.map((m) => m.pixels));
    expect(r.confirm.held).toBe(true);
    expect(Math.abs(r.predicted['liftoff']! - r.confirm.measuredP95)).toBeLessThan(0.05);
    const rec = storeCalibration(input(memory(), [2560, 1440]), r, 1);
    expect([rec.canvasPx, rec.canvasSolve]).toEqual([[2560, 1440], 'measured']);
  });

  it('a canvas that keeps changing aborts the run with the reason, and nothing is stored', async () => {
    const host = fakeHost(1, { displayAt: (n) => [1280 + 16 * n, 720] });
    const run = runCalibration(host, table, opts());
    await expect(run).rejects.toBeInstanceOf(CalibrationAborted);
    await expect(run).rejects.toMatchObject({ reason: 'resized', message: expect.stringMatching(/window changed size during the lift-off shot, for the 3rd time/) });
    // One flight per attempt: the first try and canvas.restarts more.
    expect(host.runs).toHaveLength(1 + table.canvas.restarts);
    // A flight that saw the canvas change and come back is not a measurement either.
    const flicker = fakeHost(1, { resizedAt: (call) => call === 3 });
    const r = await runCalibration(flicker, table, opts());
    expect(r.outcome).toBe('calibrated');
    expect(flicker.runs.length).toBe(4 + 1 + SHOTS + 1);
    expect(r.notes[0]).toMatch(/window changed size during the LEO terminator shot/);
  });

  it('a probe flown in another window size is flown again, and the probe aborts on a canvas that does not settle', async () => {
    const probe = await runProbe(fakeHost(1, { displayPx: [1280, 720] }), table, opts());
    const host = fakeHost(1);
    const r = await runCalibration(host, table, opts({ probe }));
    expect(host.runs[0]).toMatchObject({ shotId: 'liftoff', measureS: table.probe.measureS });
    expect(r.notes.join(' ')).toMatch(/window changed size since the first look \(it was 1280 x 720\)/);
    // The same canvas: the probe handed in stands and is not flown again.
    const kept = fakeHost(1, { displayPx: [1280, 720] });
    await runCalibration(kept, table, opts({ probe }));
    expect(kept.runs).toHaveLength(SHOTS + 1);
    await expect(runProbe(fakeHost(1, { displayAt: (n) => [1280 + n, 720] }), table, opts())).rejects.toMatchObject({ reason: 'resized' });
  });

  it('the settle rule: the canvas has its final size when it has not changed for canvas.settleS; a window that never stops aborts', async () => {
    // A page that comes up at 300 x 150, is laid out at 1280 x 720 after 120 ms and maximised at 400 ms.
    let t = 0;
    const clock = { now: () => t, wait: async (ms: number) => void (t += ms) };
    const at = (): [number, number] => (t < 120 ? [300, 150] : t < 400 ? [1280, 720] : [2560, 1440]);
    expect(await whenCanvasSettled(at, table.canvas, clock)).toEqual([2560, 1440]);
    // The last change was seen at 400 ms; the size is believed settleS later.
    expect(t).toBeGreaterThanOrEqual(400 + 1000 * table.canvas.settleS);
    expect(t).toBeLessThan(400 + 1000 * table.canvas.settleS + 100);
    t = 0;
    await expect(whenCanvasSettled(() => [1000 + Math.floor(t / 50), 700], table.canvas, clock)).rejects.toMatchObject({ reason: 'resized' });
    expect(t).toBeLessThanOrEqual(1000 * table.canvas.settleMaxS + 100);
    // The numbers are the table's, and a profile at the share stays under the pressure line on a canvas that is not re-solved.
    expect(table.canvas).toMatchObject({ settleS: 0.5, settleMaxS: 5, restarts: 2, extrapolate: 4 });
    expect(table.canvas.regrow).toBeLessThanOrEqual(table.governor.pressure / table.solver.budgetShare);
  });

  it('the settings model shows the pixels a result was solved for', async () => {
    const { boot } = await grown(1, [1280, 720]);
    const m = GraphicsSettings.fromRecord(table, settings, UHD, boot.stored!).model();
    expect([m.resolution.solvedForPx, m.resolution.solvedBy, m.resolution.displayPx]).toEqual([UHD, 'beyond', UHD]);
    const seed = new GraphicsSettings(table, settings, UHD, presetProfile(table, 'high', ids)).model();
    expect([seed.resolution.solvedForPx, seed.resolution.solvedBy]).toEqual([null, null]);
  });
});

describe('finding 3: a stall in the probe second is not a slow GPU', () => {
  it("the reviewer's host (the reference GPU, two frames drawn in the probe's second): the probe is flown again, and the calibration goes on", async () => {
    // WAS: outcome 'belowMinimum', "about 500 ms of GPU time per frame", Low stored, the shots never flown.
    const host = fakeHost(1, { frames: (call) => (call === 0 ? 2 : 60) });
    const r = await runCalibration(host, table, opts());
    expect([r.outcome, r.preset, r.belowMinimum]).toEqual(['calibrated', 'ultra', null]);
    expect(host.runs.slice(0, 2).map((x) => [x.shotId, x.measureS])).toEqual([['liftoff', 1], ['liftoff', 1]]);
    expect(r.probe!.frames).toBe(60);
    // One frame: the same.
    expect((await runCalibration(fakeHost(1, { frames: (call) => (call === 0 ? 1 : 60) }), table, opts())).outcome).toBe('calibrated');
  });
  it('a stall in both flights of the probe aborts as too few frames: Low is never stored from two frames', async () => {
    const host = fakeHost(1, { frames: (call) => (call < 2 ? 2 : 60) });
    const run = runCalibration(host, table, opts());
    await expect(run).rejects.toMatchObject({ reason: 'tooFewFrames', message: expect.stringMatching(/lift-off shot drew 2 frames in 1 s/) });
    expect(host.runs).toHaveLength(2);
    await expect(runProbe(fakeHost(1, { frames: () => 2 }), table, opts())).rejects.toMatchObject({ reason: 'tooFewFrames' });
  });
  it('"below the minimum" is said when the GPU time says so: few frames whose GPU time fills the second', async () => {
    // 150 times slower at Low: 345 ms of GPU time a frame, two frames in the second.
    const host = fakeHost(150, { frames: () => 2 });
    const r = await runCalibration(host, table, opts({ seed: 'low' }));
    expect(r.outcome).toBe('belowMinimum');
    expect(r.probe!.gpuP95).toBeGreaterThan(300);
    expect(r.notes[0]).toMatch(/takes about \d+ ms of GPU time per frame; the minimum is 33\.3 ms/);
    expect(host.runs).toHaveLength(2);
  });
});

describe('finding 4: a run owns the renderer', () => {
  it("calibrate() twice: the second call joins the first run; nothing is flown, applied or stored by it", async () => {
    // WAS: the second returned 'failed' after 0.41 s and stored and applied Low until the first finished.
    const host = fakeHost(1);
    const first = runCalibration(host, table, opts());
    const second = runCalibration(host, table, opts());
    expect(second).toBe(first);
    const [a, b] = await Promise.all([first, second]);
    expect(b).toBe(a);
    expect([a.outcome, a.preset]).toEqual(['calibrated', 'ultra']);
    expect(host.runs).toHaveLength(1 + SHOTS + 1);
    // A probe or a processor measurement asked for meanwhile is refused, and the run is not disturbed.
    const busy = fakeHost(1);
    const run = runCalibration(busy, table, opts());
    await expect(runProbe(busy, table, opts())).rejects.toMatchObject({ name: 'CalibrationBusy', where: 'running' });
    expect((await run).outcome).toBe('calibrated');
    expect(busy.runs).toHaveLength(1 + SHOTS + 1);
    // Afterwards the host is free again; and a calibration asked for during a probe is refused, not joined.
    const probe = runProbe(busy, table, opts());
    await expect(runCalibration(busy, table, opts())).rejects.toBeInstanceOf(CalibrationBusy);
    expect((await probe).preset).toBe('ultra');
    expect((await runCalibration(busy, table, opts())).outcome).toBe('calibrated');
  });

  it("the reviewer's outside change: a setting changed from outside during a flight aborts the run, and nothing is stored", async () => {
    // WAS: the run ended "Ultra, corrected up" with a cost model refit from a contaminated pair, and stored it.
    const host = fakeHost(1, { outsideAt: (call) => (call === 2 ? presetProfile(table, 'low', ids) : null) });
    const s = memory();
    const run = runCalibration(host, table, opts()).then((r) => storeCalibration(input(s), r, 1));
    await expect(run).rejects.toBeInstanceOf(CalibrationAborted);
    await expect(run).rejects.toMatchObject({ reason: 'changed', message: expect.stringMatching(/settings were changed from outside during the lift-off shot/) });
    expect(host.runs).toHaveLength(3);
    expect(s.data.size).toBe(0);
    expect(startGraphics(input(s)).calibrationDue).toBe('firstRun');
  });

  /**
   * The lock managers of the pages of one origin, as far as the calibration uses them: `origin()` is the
   * shared state, `page(id)` one page's `navigator.locks` (exclusive and shared locks, `ifAvailable`, `query`).
   */
  function origin(): { page(id: string): LockManagerLike } {
    const held: { name: string; clientId: string; mode: 'shared' | 'exclusive' }[] = [];
    const waiting: { name: string; mode: 'shared' | 'exclusive'; go: () => void }[] = [];
    const free = (name: string, mode: 'shared' | 'exclusive'): boolean => held.filter((h) => h.name === name).every((h) => mode === 'shared' && h.mode === 'shared');
    const wake = (): void => {
      for (const w of [...waiting]) {
        if (!free(w.name, w.mode)) continue;
        waiting.splice(waiting.indexOf(w), 1);
        w.go();
      }
    };
    return {
      page: (clientId) => ({
        async request<T>(name: string, o: { ifAvailable?: boolean; mode?: 'shared' | 'exclusive' }, cb: (lock: unknown) => Promise<T> | T): Promise<T> {
          const mode = o.mode ?? 'exclusive';
          if (!free(name, mode)) {
            if (o.ifAvailable) return cb(null);
            await new Promise<void>((go) => waiting.push({ name, mode, go }));
          }
          const entry = { name, clientId, mode };
          held.push(entry);
          try {
            return await cb({ name, mode });
          } finally {
            held.splice(held.indexOf(entry), 1);
            wake();
          }
        },
        query: async () => ({ held: held.map((h) => ({ name: h.name, clientId: h.clientId })) }),
      }),
    };
  }
  const lockManager = (): LockManagerLike => origin().page('only');

  it('a page of the game that is only DRAWING disturbs a run as well: the run is refused while another page draws, and flies when that page is hidden', async () => {
    // MEASURED (run10, two visible pages, one calibrating): the lift-off 7.09 ms over 120 frames, against about 4.5 ms over 240 alone.
    const o = origin();
    const a = fakeHost(1);
    const stopB = announceDrawing(o.page('b'));
    const stopA = announceDrawing(o.page('a'));
    await Promise.resolve();
    const refused = await runCalibration(a, table, opts({ exclusive: { locks: o.page('a') } })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({ name: 'CalibrationBusy', where: 'otherPageDrawing' });
    expect(busyLine(refused as CalibrationBusy)).toBe('The game is open in another tab · close or hide that tab to check the graphics here');
    expect(a.runs).toHaveLength(0);
    // The lock is not kept by the refusal, and the page's own drawing does not count against it.
    stopB();
    await Promise.resolve();
    expect((await runCalibration(a, table, opts({ exclusive: { locks: o.page('a') } }))).outcome).toBe('calibrated');
    stopA();
    // Two workers and a page that draw are told apart by their client: one other page is one other page.
    const stops = [announceDrawing(o.page('b')), announceDrawing(o.page('b'))];
    await Promise.resolve();
    await expect(runProbe(a, table, opts({ exclusive: { locks: o.page('a') } }))).rejects.toMatchObject({ where: 'otherPageDrawing' });
    for (const stop of stops) stop();
    // A browser without the Web Locks API has nothing to announce with.
    expect(announceDrawing(null)()).toBeUndefined();
  });

  it('two pages of the game: the second is refused by the lock, flies nothing, and is told when the first is done', async () => {
    // WAS: both ran; the lift-off's p95 read 6.90 and 6.89 ms against 4.52 ms alone, and both stored.
    const locks = lockManager();
    const pageA = fakeHost(1);
    const pageB = fakeHost(1);
    const a = runCalibration(pageA, table, opts({ exclusive: { locks } }));
    const b = runCalibration(pageB, table, opts({ exclusive: { locks } }));
    const refused = await b.then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(CalibrationBusy);
    expect((refused as CalibrationBusy).where).toBe('otherPage');
    expect(busyLine(refused as CalibrationBusy)).toMatch(/^Another tab of the game is checking the graphics/);
    expect(pageB.runs).toHaveLength(0);
    // The refused page waits for the other one and takes its record (the store is the origin's).
    let free = false;
    const waited = whenCalibrationFree({ locks }, async () => undefined).then(() => (free = true));
    expect(free).toBe(false);
    const s = memory();
    storeCalibration(input(s), await a, 1);
    await waited;
    expect(startGraphics(input(s)).preset).toBe('ultra');
    // And may then calibrate itself.
    expect((await runCalibration(pageB, table, opts({ exclusive: { locks } }))).outcome).toBe('calibrated');
  });

  it('without the Web Locks API: a lease in the storage, renewed by the run, given up at its end, and running out when its page died', async () => {
    const storage = memory();
    let wall = 1_000_000;
    const x = (id: string) => ({ locks: null, storage, wallNow: () => wall, id });
    const pageA = fakeHost(1);
    const pageB = fakeHost(1);
    const a = runCalibration(pageA, table, opts({ exclusive: x('a'), onProgress: () => void (wall += 4_000) }));
    await expect(runCalibration(pageB, table, opts({ exclusive: x('b') }))).rejects.toMatchObject({ where: 'otherPage' });
    expect(pageB.runs).toHaveLength(0);
    await a;
    // The run renewed its lease at every progress event (far more than one lease's length went by) and gave it up at the end.
    expect(wall - 1_000_000).toBeGreaterThan(CALIBRATION_LEASE_MS);
    expect(JSON.parse(storage.data.get(CALIBRATION_LEASE_KEY)!)).toEqual({ id: 'a', until: 0 });
    expect((await runCalibration(pageB, table, opts({ exclusive: x('b') }))).outcome).toBe('calibrated');
    // A page that died with the lease: it runs out by itself.
    storage.setItem(CALIBRATION_LEASE_KEY, JSON.stringify({ id: 'dead', until: wall + CALIBRATION_LEASE_MS }));
    await expect(exclusively(x('b'), async () => 1)).rejects.toBeInstanceOf(CalibrationBusy);
    let waits = 0;
    await whenCalibrationFree(x('b'), async (ms) => void ((wall += ms), waits++));
    expect(waits).toBeGreaterThan(0);
    expect(await exclusively(x('b'), async () => 1)).toBe(1);
    // A storage that refuses holds no lease: the run goes on alone.
    const refusing = { getItem: () => null, setItem: () => void (() => { throw new Error('QuotaExceededError'); })() };
    expect(await exclusively({ locks: null, storage: refusing }, async () => 2)).toBe(2);
  });
});

describe('finding 5: one key for two adapters', () => {
  const limitsOf = (o: Record<string, number> = {}) => (name: string): number | undefined => ({ maxTextureDimension2D: 16384, maxBufferSize: 2 ** 31, maxStorageBufferBindingSize: 2 ** 31 - 4, ...o })[name];
  const features = new Set(['texture-compression-bc', 'float32-filterable', 'depth-clip-control', 'timestamp-query', 'shader-f16']);
  const discrete = adapterTraitsOf((f) => features.has(f), limitsOf());
  const integrated = adapterTraitsOf((f) => features.has(f), limitsOf({ maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 30 }));
  const key = adapterKeyOf({ vendor: 'amd', architecture: 'rdna-3' });

  it('the key is still the adapter alone; the traits are a digest of fixed lists of limits and features', () => {
    // The reviewer's pair: an RX 7600M XT and a Radeon 780M both report amd / rdna-3.
    expect(key).toBe('1f5e3e29be5b90ab');
    expect(discrete).not.toBe(integrated);
    expect(discrete).toMatch(/^[0-9a-f]{16}$/);
    // A feature a later browser adds is not in the lists and does not move the digest; one of the lists does.
    expect(adapterTraitsOf((f) => features.has(f) || f === 'a-feature-of-chrome-170', limitsOf())).toBe(discrete);
    expect(adapterTraitsOf((f) => features.has(f) && f !== 'shader-f16', limitsOf())).not.toBe(discrete);
    expect(adapterTraitsOf((f) => features.has(f), (name) => (name === 'aLimitOfLater' ? 7 : limitsOf()(name)))).toBe(discrete);
    expect([TRAIT_LIMITS.length, TRAIT_FEATURES.length]).toEqual([28, 17]);
  });

  it('two adapters of one key whose traits differ keep a record each; the other one is used meanwhile and is stale as another adapter', async () => {
    const s = memory();
    const fast = await runCalibration(fakeHost(1), table, opts());
    const onFast = input(s, undefined, { adapterKey: key, adapterTraits: discrete });
    const onSlow = input(s, undefined, { adapterKey: key, adapterTraits: integrated });
    storeCalibration(onFast, fast, 1);
    expect(startGraphics(onFast).stale).toEqual([]);
    // WAS: the fast adapter's record applied on the slow one with no stale reason (its lift-off predicted at 25.7 ms).
    const b = startGraphics(onSlow);
    expect([b.preset, b.calibrationDue, b.stale]).toEqual(['ultra', 'none', ['adapter']]);
    // The player's choice made there is kept on that record, which stays the fast adapter's.
    storeManual(onSlow, b.stored, { ...b.profile, levels: { ...b.profile.levels, clouds: 'low' } }, null);
    expect(startGraphics(onSlow).stale).toEqual(['adapter']);
    // A calibration on the slow adapter is stored beside it, with the choice on top; each adapter then reads its own.
    const slow = await runCalibration(fakeHost(4), table, opts());
    const rec = storeCalibration(onSlow, slow, 2);
    expect([rec.adapterTraits, rec.profile.levels['clouds']]).toEqual([integrated, 'low']);
    expect((JSON.parse(s.data.get(GRAPHICS_STORE_KEY)!) as { records: StoredGraphics[] }).records.map((r) => r.adapterTraits)).toEqual([integrated, discrete]);
    expect([startGraphics(onSlow).stale, startGraphics(onSlow).stored!.base.preset]).toEqual([[], slow.preset]);
    expect([startGraphics(onFast).stale, startGraphics(onFast).stored!.base.preset]).toEqual([[], 'ultra']);
    // A record of before the traits were stored is this adapter's until something says otherwise.
    expect(startGraphics(input(s, undefined, { adapterKey: key })).stale).toEqual([]);
  });

  it('where nothing tells them apart: a one-second probe that disagrees with the record own probe marks it stale', async () => {
    const s = memory();
    const boot = input(s, undefined, { adapterKey: key, adapterTraits: discrete });
    const rec = storeCalibration(boot, await runCalibration(fakeHost(1), table, opts()), 1);
    expect(rec.probe).toMatchObject({ shotId: 'liftoff', frames: 60 });
    // The same GPU, another day, a noisier second, another seed preset and another window: it agrees.
    const again = await runProbe(fakeHost(1.15, { noise: 0.05, displayPx: [1920, 1080] }), table, opts({ seed: 'medium' }));
    const ok = storeProbeCheck(boot, settings, again);
    expect(ok.disagrees).toBe(false);
    expect(ok.ratio!).toBeGreaterThan(1 / table.probe.disagree);
    expect(ok.ratio!).toBeLessThan(table.probe.disagree);
    expect(startGraphics(boot).stale).toEqual([]);
    // The slow adapter of the same key and traits (a quarter of the speed): the probe reads four times the record's own.
    const other = await runProbe(fakeHost(4), table, opts());
    expect(probeDrift(table, settings, rec, other)!).toBeCloseTo(4, 1);
    const bad = storeProbeCheck(boot, settings, other);
    expect([bad.disagrees, bad.record!.probeDrift !== null]).toEqual([true, true]);
    const b = startGraphics(boot);
    expect([b.stale, b.preset]).toEqual([['adapter'], 'ultra']);
    // The faster one is told as well (the record was made on the slow part), and a probe that agrees again clears the mark.
    expect(storeProbeCheck(boot, settings, await runProbe(fakeHost(0.4), table, opts())).disagrees).toBe(true);
    expect(storeProbeCheck(boot, settings, await runProbe(fakeHost(1), table, opts())).disagrees).toBe(false);
    expect(startGraphics(boot).stale).toEqual([]);
    // A new calibration replaces the record and its probe.
    storeProbeCheck(boot, settings, other);
    expect(storeCalibration(boot, await runCalibration(fakeHost(4), table, opts()), 3).probeDrift).toBeNull();
    expect(table.probe.disagree).toBe(1.5);
    // Nothing stored, or a record without a probe: nothing to compare.
    expect(storeProbeCheck(input(memory()), settings, other)).toEqual({ record: null, ratio: null, disagrees: false });
  });
});

describe('finding 7: the store trusts nothing it is handed', () => {
  let calibrated: CalibrationResult | null = null;
  const calibration = async (): Promise<CalibrationResult> => (calibrated ??= await runCalibration(fakeHost(1), table, opts()));
  const slower = async (): Promise<CalibrationResult> => runCalibration(fakeHost(3), table, opts());

  it("the reviewer's two tabs: a settings screen holding an older record does not undo a newer calibration", async () => {
    const s = memory();
    storeCalibration(input(s), await calibration(), 1);
    const old = readGraphics(s, 'adapter-a')!;
    const newer = storeCalibration(input(s), await slower(), 5);
    // WAS: the record's measuredAt was 1 again, with the old calibration's shots.
    const rec = storeManual(input(s), old, { ...old.profile, levels: { ...old.profile.levels, effects: 'high' } }, 6);
    expect([rec.measuredAt, rec.shots[1]!.gpuP95, rec.base.profile.pixelCap]).toEqual([5, newer.shots[1]!.gpuP95, newer.base.profile.pixelCap]);
    // The player's choice is what the old screen changed, on top of the newer measurement.
    expect(rec.overrides).toEqual({ levels: { effects: 'high' } });
    expect([rec.profile.levels['effects'], rec.profile.pixelCap, rec.predictedGpuMs]).toEqual(['high', newer.base.profile.pixelCap, null]);
    expect(readGraphics(s, 'adapter-a')).toEqual(rec);
    // The same through the store itself: an older record in hand is not written over a newer measurement.
    expect(writeGraphics(s, { ...old, floorShares: [0.4] })).toBe(false);
    expect(readGraphics(s, 'adapter-a')!.measuredAt).toBe(5);
    expect(writeGraphics(s, { ...rec, floorShares: [0.4] })).toBe(true);
  });

  it('a skipped re-run does not replace a full calibration with its probe, and a failed run does not replace a measurement', async () => {
    const s = memory();
    const full = storeCalibration(input(s), await calibration(), 1);
    const probe = await runProbe(fakeHost(1), table, opts());
    // WAS: origin 'probe' with one shot and no CPU score.
    const kept = storeProbe(input(s), probe, 7);
    expect([kept.origin, kept.measuredAt, kept.shots.length, kept.cpuScore]).toEqual(['calibration', 1, SHOTS, full.cpuScore]);
    const failed = await runCalibration(fakeHost(1, { lostAt: 2 }), table, opts());
    expect(failed.outcome).toBe('failed');
    expect(storeCalibration(input(s), failed, 8).origin).toBe('calibration');
    expect(readGraphics(s, 'adapter-a')!.preset).toBe('ultra');
    // With no measurement stored, a probe and a failure are stored as before.
    expect(storeProbe(input(memory()), probe, 7).origin).toBe('probe');
    expect(storeCalibration(input(memory()), failed, 8).origin).toBe('failed');
  });

  it("the reviewer's records are refused: malformed shots, a cap of a billionth of a megapixel, a floor of a millionth, a score of a billion, a governor rule off the table", async () => {
    const good = storeCalibration(input(memory()), await calibration(), 1);
    expect(validRecord(good)).toBe(true);
    expect(validRecord(good, table)).toBe(true);
    const bad: [string, unknown][] = [
      ['shots', { ...good, shots: [null, 7, 'x'] }],
      ['a shot without frames', { ...good, shots: [{ ...good.shots[0]!, frames: 0 }] }],
      ['a shot whose groups are not numbers', { ...good, shots: [{ ...good.shots[0]!, groups: { fixed: 'much' } }] }],
      ['pixelCap', { ...good, profile: { ...good.profile, pixelCap: 1e-9 } }],
      ['renderScaleMin', { ...good, profile: { ...good.profile, renderScaleMin: 1e-6, pixelFloor: 0 } }],
      ['cpuScore', { ...good, cpuScore: 1e9 }],
      ['a probe that is not a measurement', { ...good, probe: { shotId: 'liftoff' } }],
      ['a canvas that is not a size', { ...good, canvasPx: [0, 900] }],
      ['a canvas without its solve', { ...good, canvasSolve: null }],
      ['an override cap', { ...good, overrides: { levels: {}, pixelCap: 1e-9 } }],
    ];
    for (const [name, r] of bad) expect(validRecord(r), name).toBe(false);
    // On the table's lines: the rule the governor runs by is the table's, not what a record says.
    const loose = { ...good, profile: { ...good.profile, governor: { pressure: 1, share: 0.999, pixelExponent: 0, qualityExponent: 0 } } };
    expect(validRecord(loose, table)).toBe(false);
    expect(writeGraphics(memory(), loose as StoredGraphics, { table })).toBe(false);
    // And such a record in the storage is run on the table's rule all the same (it was valid for the renderer).
    const s = memory();
    s.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records: [loose] }));
    expect(startGraphics(input(s)).profile.governor).toMatchObject({ pressure: table.governor.pressure, share: table.solver.budgetShare, qualityExponent: table.governor.qualityExponent });
    // Garbage is not read: the seed preset, the first run due.
    s.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records: [bad[0]![1]] }));
    expect(startGraphics(input(s)).calibrationDue).toBe('firstRun');
  });

  it('property: no record mutated in the storage makes the first minute or the settings model throw', async () => {
    const good = storeCalibration(input(memory()), await runCalibration(fakeHost(1, { ballastMs: 20 }), table, opts()), 1);
    const VALUES: unknown[] = [null, 7, 'x', Number.NaN, 1e-9, 1e9, -1, 0, [], {}, true, [null, 7, 'x'], { fixed: 'much' }, '__delete__'];
    let seed = 20261202;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    /** Every path into the record, containers included. */
    const paths = (v: unknown, at: (string | number)[] = []): (string | number)[][] => {
      if (typeof v !== 'object' || v === null) return [at];
      const keys: (string | number)[] = Array.isArray(v) ? v.map((_x, i) => i) : Object.keys(v);
      return [at, ...keys.flatMap((k) => paths((v as Record<string | number, unknown>)[k], [...at, k]))];
    };
    const all = paths(good).filter((p) => p.length > 0);
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 4000; i++) {
      const copy = JSON.parse(JSON.stringify(good)) as Record<string | number, unknown>;
      for (let n = 1 + rnd(2); n > 0; n--) {
        const path = all[rnd(all.length)]!;
        const value = VALUES[rnd(VALUES.length)];
        let at: Record<string | number, unknown> | undefined = copy;
        for (const k of path.slice(0, -1)) at = typeof at === 'object' && at !== null ? (at[k] as Record<string | number, unknown> | undefined) : undefined;
        if (typeof at !== 'object' || at === null) continue;
        const last = path[path.length - 1]!;
        if (value === '__delete__') delete at[last];
        else at[last] = value;
      }
      const s = memory();
      s.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records: [copy] }));
      const what = JSON.stringify(copy).slice(0, 300);
      // The first minute on that storage: on the small canvas it was measured for, and on a larger one (the re-solve).
      for (const canvas of [undefined, UHD] as const) {
        const b = startGraphics(input(s, canvas));
        expect(Number.isFinite(b.profile.pixelCap) && b.profile.pixelCap >= table.solver.pixelCaps[0]!, what).toBe(true);
        expect(b.profile.governor, what).toMatchObject({ share: table.solver.budgetShare, pressure: table.governor.pressure });
        if (!b.stored) continue;
        const g = GraphicsSettings.fromRecord(table, settings, canvas ?? [2560, 1440], b.stored);
        const m = g.model();
        expect(m.estimate.gpuMs === null || Number.isFinite(m.estimate.gpuMs), what).toBe(true);
        for (const row of m.rows) {
          expect(row.predictedMs === null || Number.isFinite(row.predictedMs), what).toBe(true);
          for (const level of row.levels) g.preview({ settingId: row.settingId, level });
        }
        g.preview({ preset: 'low' });
        g.fixedMs();
        storeManual(input(s, canvas), b.stored, g.setLevel('clouds', 'low'), m.estimate.gpuMs);
      }
      if (validRecord(copy)) accepted++;
      else refused++;
    }
    // Both happen: most mutations are refused, and those that are let through are harmless.
    expect(refused).toBeGreaterThan(1500);
    expect(accepted).toBeGreaterThan(200);
  });
});

describe('finding 8: the snap to a named preset does not cost detail that holds', () => {
  it("the reviewer's fake ballast machine: 2.4 MP with the same levels, not 2 MP at 72 % of the budget", async () => {
    // WAS: 2 MP with shadows Medium (score 75) at 7.96 ms, 72 %: the re-solve returned the High preset (score 74), so no step was made.
    const host = fakeHost(1, { ballastMs: 7 });
    const r = await runCalibration(host, table, opts());
    expect(levelsOf(r.profile)).toBe('2.4 MP medium,ultra,ultra,ultra,ultra,ultra');
    expect(score(r.profile, [2560, 1440])).toBeGreaterThan(75);
    expect([r.confirm.held, r.confirm.resolved]).toEqual([true, 'up']);
    const t = host.trueMs('liftoff', r.profile);
    expect(t).toBeLessThanOrEqual(limit);
    expect(t / budget).toBeGreaterThan(0.8);
  });
  it('a solution is never replaced by a preset of a lower score, and still is by one of the same or a higher score', async () => {
    const at = (k: number, ballastMs: number) => runCalibration(fakeHost(k, ballastMs ? { ballastMs } : {}), table, opts());
    // WAS: the High preset (score 74) at 72 % of the budget, snapped down from a solution above it.
    const five = await at(1, 5);
    expect(score(five.profile, [2560, 1440])).toBeGreaterThan(74);
    expect(five.confirm.held).toBe(true);
    // The reference machine is Ultra by the solver itself, and a machine whose solution IS a preset is named.
    expect((await at(1, 0)).preset).toBe('ultra');
    const shots = (await at(1, 0)).shots;
    for (const k of [1.3, 1.6, 2, 2.5, 3, 3.5, 4]) {
      const scaled = shots.map((m) => ({ ...m, gpuP95: m.gpuP95 * k, gpuMean: m.gpuMean * k, groups: Object.fromEntries(Object.entries(m.groups).map(([g, v]) => [g, v * k])) }));
      const r = solve({ table, settings, shots: scaled, displayPx: [2560, 1440] });
      if (r.preset === 'custom' || r.overBudget) continue;
      // A named result fits and is the best the search found: no preset above it fits.
      expect(r.worstMs, `k ${k}`).toBeLessThanOrEqual(limit);
    }
  });
});
