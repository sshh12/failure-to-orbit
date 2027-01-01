/**
 * The calibration controller on fake hosts (review findings 3, 6, 9, 10 and 18; lead decisions 2, 5, 6, 9):
 * it never returns or stores what it did not measure; the one-second probe comes first and decides where the
 * shots are flown; the confirmation measures the profile with the governor off, the model is refit from it
 * and the solver runs once more, upward or downward, in a bounded number of runs; a lost device and a host
 * error end at the safe preset; the CPU score is the best of several warm probes or null.
 */
import { describe, expect, it } from 'vitest';
import { governorBudgetMs } from '@/render/core/quality';
import { CalibrationAborted, CalibrationNotReady, cpuFrameProfile, measuredResult, measureShot, presetProfile, profilePixels, progressLine, runCalibration, runProbe, scoreOf, solve, startGraphics, storeCalibration, storeProbe, validMeasurement, type CalibrationOptions, type CalibrationProgress, type KeyValueStore, type PresetName } from '@/bench';
import { declared, display, fakeHost, ids, settings, table } from './fixtures/fakeHost';

const opts = (seed: PresetName = 'high', onProgress?: (p: CalibrationProgress) => void): CalibrationOptions => ({ now: () => 0, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed, onProgress });
const budget = governorBudgetMs(table.targetFps);
const limit = table.solver.budgetShare * budget;
const hold = (table.solver.budgetShare + table.solver.holdTolerance) * budget;
const SHOTS = table.shots.length;
function memory(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}
const boot = (storage: KeyValueStore) => ({ table, adapterKey: 'adapter-a', adapterClass: 'discrete' as const, context: { browser: 'Chrome 142', displayBucket: 44 }, safe: false, storage, settingIds: ids, presetOf: () => null });

describe('a calibration never returns what it did not measure (finding 3)', () => {
  it('a shot without frames has no measurement: NaN, never 0', () => {
    const m = measureShot({ id: 'liftoff', interior: false }, [], Number.NaN, 3686400, {}, settings, table.attribution);
    expect([m.frames, m.gpuP95, m.gpuMean]).toEqual([0, Number.NaN, Number.NaN]);
    expect(validMeasurement(m, 3)).toBe(false);
  });
  it("the reviewer's host, hidden throughout (no frames in any run): aborted, nothing to store", async () => {
    // 10 times slower than the reference, and not one frame: this returned Ultra, held, cpuScore 8282.5.
    const host = fakeHost(10, { frames: () => 0 });
    const run = runCalibration(host, table, opts());
    await expect(run).rejects.toBeInstanceOf(CalibrationAborted);
    await expect(run).rejects.toMatchObject({ reason: 'tooFewFrames' });
    // The probe, flown twice, and nothing after it.
    expect(host.runs.map((r) => r.shotId)).toEqual(['liftoff', 'liftoff']);
    expect(host.cpuCalls).toBe(0);
  });
  it('no frames in the lift-off shot only, or in the confirmation only: aborted as well', async () => {
    // Call 0 is the probe; the shots are calls 1..4 (lift-off is the second shot); the confirmation follows.
    const liftoff = fakeHost(2, { frames: (call) => (call === 2 || call === 3 ? 0 : 60) });
    await expect(runCalibration(liftoff, table, opts())).rejects.toMatchObject({ reason: 'tooFewFrames' });
    const confirm = fakeHost(2, { frames: (call) => (call > SHOTS ? 0 : 60) });
    await expect(runCalibration(confirm, table, opts())).rejects.toMatchObject({ reason: 'tooFewFrames' });
    expect(confirm.cpuCalls).toBe(0);
  });
  it('a shot the tab was hidden under is flown again; hidden every time, the calibration is aborted as hidden', async () => {
    const once = fakeHost(1, { hiddenAt: (call) => call === 2 });
    const r = await runCalibration(once, table, opts());
    expect(r.outcome).toBe('calibrated');
    // The probe, the four shots with the lift-off flown twice, the confirmation flights (none: Ultra was flown), the CPU frame second.
    expect(once.runs.map((x) => x.shotId)).toEqual(['liftoff', 'pad-dawn', 'liftoff', 'liftoff', 'leo-terminator', 'cockpit', ...Array.from({ length: r.confirm.runs }, () => 'liftoff'), 'liftoff']);
    const always = fakeHost(1, { hiddenAt: (call) => call >= 1 });
    await expect(runCalibration(always, table, opts())).rejects.toMatchObject({ reason: 'hidden' });
    expect(always.runs).toHaveLength(1 + 1 + table.calibration.hiddenRetries);
  });
  it('while the tab is not visible it waits and says so, and goes on when it is', async () => {
    const host = fakeHost(1, { startHidden: true });
    const seen: CalibrationProgress[] = [];
    const run = runCalibration(host, table, opts('high', (p) => seen.push(p)));
    await new Promise((r) => setTimeout(r, 5));
    expect(host.runs).toHaveLength(0);
    expect(seen.map((p) => p.phase)).toEqual(['waiting']);
    expect(progressLine(seen[0]!)).toMatch(/^paused · bring this tab to the front/);
    host.show();
    const r = await run;
    expect(r.outcome).toBe('calibrated');
    expect(seen.at(-1)!.phase).toBe('done');
  });
  it('refuses to start while the shots data is not resident', async () => {
    await expect(runCalibration(fakeHost(1, { resident: false }), table, opts())).rejects.toBeInstanceOf(CalibrationNotReady);
    await expect(runProbe(fakeHost(1, { resident: false }), table, opts())).rejects.toBeInstanceOf(CalibrationNotReady);
  });
  it('the store refuses a "calibrated" result that holds a shot without frames, whatever host made it', async () => {
    const good = await runCalibration(fakeHost(1), table, opts());
    expect(measuredResult(good, table)).toBe(true);
    const forged = { ...good, shots: good.shots.map((s, i) => (i === 1 ? { ...s, frames: 0, gpuP95: 0, gpuMean: 0 } : s)) };
    expect(measuredResult(forged, table)).toBe(false);
    const s = memory();
    expect(() => storeCalibration(boot(s), forged, 1)).toThrow(/measured nothing/);
    expect(s.data.size).toBe(0);
    expect(measuredResult({ ...good, confirm: { ...good.confirm, measuredP95: 0 } }, table)).toBe(false);
  });
});

describe('a lost device and a host error end at the safe preset (finding 18)', () => {
  it('a device lost in a shot: failed, the safe preset, a note, no score, never a loop', async () => {
    const host = fakeHost(1, { lostAt: 2 });
    const r = await runCalibration(host, table, opts());
    expect([r.outcome, r.preset, r.cpuScore]).toEqual(['failed', table.safePreset, null]);
    expect(r.notes[0]).toMatch(/graphics device was lost in the lift-off shot: the low preset is used/);
    expect(host.runs).toHaveLength(3);
    expect(measuredResult(r, table)).toBe(false);
  });
  it('a host that throws in a shot: failed in the same way, not a rejection', async () => {
    const r = await runCalibration(fakeHost(1, { throwAt: 3 }), table, opts());
    expect(r.outcome).toBe('failed');
    expect(r.notes[0]).toMatch(/LEO terminator shot failed \(the scenario did not load\)/);
    const s = memory();
    const rec = storeCalibration(boot(s), r, 5);
    expect([rec.origin, rec.measuredAt, rec.cpuScore, rec.shots.length, rec.preset]).toEqual(['failed', null, null, 0, 'low']);
    // Not run again in a loop: nothing is due, and it is offered from Settings.
    const b = startGraphics(boot(s));
    expect([b.calibrationDue, b.stale]).toEqual(['none', ['notCalibrated']]);
  });
});

describe('the one-second probe comes first (finding 9, decisions 4 and 6)', () => {
  it('is one second of the lift-off at the seed preset with per-pass timings and the governor off', async () => {
    const host = fakeHost(1);
    const p = await runProbe(host, table, opts('high'));
    expect(host.runs).toHaveLength(1);
    expect(host.runs[0]).toMatchObject({ shotId: 'liftoff', governor: false, attribution: true, measureS: 1 });
    expect(host.runs[0]!.profile).toEqual(presetProfile(table, 'high', ids));
    expect([p.seed, p.preset, p.start, p.belowMinimum]).toEqual(['high', 'ultra', 'ultra', null]);
  });
  it('an integrated-class seed on a fast GPU is not left on Low: a skip stores the probe preset', async () => {
    const p = await runProbe(fakeHost(1), table, opts('low'));
    expect(p.preset).toBe('ultra');
    const s = memory();
    const rec = storeProbe({ ...boot(s), adapterClass: 'integrated' }, p, 9);
    expect([rec.origin, rec.preset, rec.cpuScore]).toEqual(['probe', 'ultra', null]);
    const b = startGraphics({ ...boot(s), adapterClass: 'integrated' });
    expect([b.preset, b.calibrationDue, b.stale]).toEqual(['ultra', 'none', ['notCalibrated']]);
  });
  it.each([1, 2, 3, 5, 8])('a GPU %d times slower never flies a shot at a profile the probe put over twice the budget', async (k) => {
    const host = fakeHost(k);
    const r = await runCalibration(host, table, opts(k >= 5 ? 'low' : 'high'));
    expect(r.outcome).toBe('calibrated');
    const start = r.probe!.start;
    // The four shots are flown at the probe's start preset, and their true cost there is under twice the budget.
    const flown = host.runs.slice(1, 1 + SHOTS);
    expect(flown.map((x) => x.shotId)).toEqual(table.shots.map((x) => x.id));
    for (const x of flown) {
      expect(x.profile).toEqual(presetProfile(table, start, ids));
      if (start !== 'low') expect(x.ms).toBeLessThanOrEqual(table.probe.headroom * budget * 1.05);
    }
    if (k === 1) expect(start).toBe('ultra');
    if (k >= 5) expect(start).not.toBe('ultra');
  });
  it('a GPU below the minimum is told so after the probe: no shot is flown at all', async () => {
    const host = fakeHost(30);
    const r = await runCalibration(host, table, opts('low'));
    expect(r.outcome).toBe('belowMinimum');
    // The probe, and the one second of the CPU score: none of the four shots.
    expect(host.runs.map((x) => [x.shotId, x.attribution])).toEqual([['liftoff', true], ['liftoff', false]]);
    expect(r.preset).toBe('low');
    expect(r.belowMinimum!.frameMs).toBeGreaterThan(table.solver.minimum.frameMs);
    expect(r.notes.join(' ')).toMatch(/the minimum is 33\.3 ms/);
    const s = memory();
    expect(storeCalibration(boot(s), r, 3).origin).toBe('probe');
  });
  it('a visible page that draws one frame in the probe second is below the minimum, not aborted', async () => {
    const host = fakeHost(200, { frames: () => 1 });
    const r = await runCalibration(host, table, opts('low'));
    expect(r.outcome).toBe('belowMinimum');
    expect(r.belowMinimum!.frameMs).toBeGreaterThanOrEqual(1000);
  });
});

describe('the confirmation measures the profile, and the model is corrected once (finding 6, decision 5)', () => {
  it('every run is flown with the governor off', async () => {
    const host = fakeHost(2.5);
    await runCalibration(host, table, opts());
    expect(host.runs.every((x) => x.governor === false)).toBe(true);
  });
  it('on the reference timings: Ultra, which the shots flew at: the lift-off shot is the confirmation, no second flight', async () => {
    const host = fakeHost(1);
    const r = await runCalibration(host, table, opts());
    expect([r.preset, r.confirm.runs, r.confirm.reused, r.confirm.steps, r.confirm.held, r.confirm.resolved]).toEqual(['ultra', 0, true, 0, true, 'none']);
    expect(r.confirm.measuredP95).toBeCloseTo(r.shots.find((m) => m.shotId === 'liftoff')!.gpuP95, 9);
    // The probe, the four shots, the CPU frame second: six flights.
    expect(host.runs).toHaveLength(1 + SHOTS + 1);
    expect(profilePixels(r.profile, display)).toBe(display[0] * display[1]);
  });
  it('the slow-GPU ballast (a pixel-bound load the declared model under-scales): corrected UPWARD to the best profile that holds', async () => {
    // 7 ms of ballast at 1440p following the pixels by an exponent of 1; the model gives the fixed cost 0.5.
    const host = fakeHost(1, { ballastMs: 20 });
    const r = await runCalibration(host, table, opts());
    expect(r.outcome).toBe('calibrated');
    expect(r.confirm.held).toBe(true);
    expect(r.model.refit).toContain('fixed');
    expect(r.model.fixedExponent).toBeGreaterThan(0.85);
    // What the first, pessimistic solution was, from the same shots with the declared model:
    const first = solve({ table, settings, shots: await shotsOf(host), displayPx: display });
    expect(r.confirm.resolved).toBe('up');
    expect(scoreOf({ table, settings, displayPx: display }, r.profile)).toBeGreaterThan(scoreOf({ table, settings, displayPx: display }, first.profile));
    // It holds on the machine itself, and the budget is used, not half of it left over.
    const trueMs = host.trueMs('liftoff', r.profile);
    expect(trueMs).toBeLessThanOrEqual(budget);
    expect(trueMs).toBeGreaterThan(0.75 * limit);
    expect(r.confirm.runs).toBe(2);
  });
  it('a model that is optimistic for this GPU: corrected DOWNWARD, and the result holds', async () => {
    // The machine's settings do not get cheaper with fewer pixels at all (exponents 0), which the model expects.
    const truth = { ...declared, exponents: Object.fromEntries(ids.map((id) => [id, 0])), fixedExponent: 0.2 };
    const host = fakeHost(2, { truth });
    const r = await runCalibration(host, table, opts());
    expect(r.confirm.resolved).toBe('down');
    expect(r.confirm.held).toBe(true);
    // Held is what the governor will hold (review 2, finding 2): under the share plus the tolerance, not under the whole budget.
    expect(host.trueMs('liftoff', r.profile)).toBeLessThanOrEqual(hold);
    // The same machine 15 % slower cannot hold its lowest profile under that line (9.61 ms of 9.57): it says so, though that is under the whole budget of 11.
    const slower = await runCalibration(fakeHost(2.3, { truth }), table, opts());
    expect([slower.confirm.held, slower.preset]).toEqual([false, 'low']);
    expect(slower.confirm.measuredP95).toBeLessThanOrEqual(budget);
    expect(slower.notes.join(' ')).toMatch(/the frame-rate governor holds 9.6 ms/);
    expect(r.confirm.runs).toBeLessThanOrEqual(2 + table.solver.confirmStepsMax);
  });
  it('terminates on a machine nothing holds on: at most 2 + confirmStepsMax confirmation runs, and it says not held', async () => {
    const truth = { ...declared, exponents: Object.fromEntries(ids.map((id) => [id, 0])), fixedExponent: 0 };
    const host = fakeHost(4.2, { truth });
    const r = await runCalibration(host, table, opts('medium'));
    expect(r.confirm.held).toBe(false);
    expect(r.confirm.runs).toBeLessThanOrEqual(2 + table.solver.confirmStepsMax);
    expect(host.runs.length).toBeLessThanOrEqual(1 + SHOTS + 2 + table.solver.confirmStepsMax + 1);
  });
  it('an upward step that does not hold is taken back: the first profile, which was measured to hold, stands', async () => {
    // The lift-off alone gets a load at the higher resolution that the refit cannot see from below.
    const host = fakeHost(1, { ballastMs: 20 });
    const real = host.runShot.bind(host);
    let confirms = 0;
    host.runShot = async (shot, profile, o) => {
      const run = await real(shot, profile, o);
      if (shot.id === 'liftoff' && host.runs.length > 1 + SHOTS && ++confirms === 2) return { ...run, frames: run.frames.map((f) => ({ total: f.total * 3, passes: Object.fromEntries(Object.entries(f.passes).map(([k, v]) => [k, v * 3])) })) };
      return run;
    };
    const r = await runCalibration(host, table, opts());
    expect(r.confirm.resolved).toBe('upRejected');
    expect(r.confirm.held).toBe(true);
    // The profile that was confirmed, with the governor's rule of this calibration: the table's lines and the
    // pixel exponent of the confirmation shot's frame by the model the calibration ended with.
    expect(r.profile).toEqual({ ...host.runs[1 + SHOTS]!.profile, governor: r.profile.governor });
    expect(r.profile.governor).toMatchObject({ pressure: table.governor.pressure, share: table.solver.budgetShare, qualityExponent: table.governor.qualityExponent });
    expect(r.profile.governor!.pixelExponent).toBeGreaterThan(0);
    expect(r.profile.governor!.pixelExponent).toBeLessThanOrEqual(1.5);
  });
  it('without per-pass timings: whole presets from the probe start, each measured at most once', async () => {
    const host = fakeHost(3, { perPass: false });
    const r = await runCalibration(host, table, opts('medium'));
    expect(r.notes.join(' ')).toMatch(/no per-pass GPU timings/);
    expect(r.confirm.held).toBe(true);
    expect(['low', 'medium', 'high']).toContain(r.preset);
    // The start preset was flown by the shots; every other preset is flown at most once (the last flight is the CPU frame second).
    const confirmed = [JSON.stringify(host.runs[1]!.profile), ...host.runs.slice(1 + SHOTS, -1).map((x) => JSON.stringify(x.profile))];
    expect(new Set(confirmed).size).toBe(confirmed.length);
    expect(confirmed.length).toBeLessThanOrEqual(4);
  });
});

/** The four shots as a host's machine measures them at the start preset of its probe (what the solver first sees). */
async function shotsOf(host: ReturnType<typeof fakeHost>) {
  const flown = host.runs.slice(1, 1 + SHOTS);
  const out = [];
  for (const x of flown) {
    const def = table.shots.find((s) => s.id === x.shotId)!;
    const run = await host.runShot(def, x.profile, { governor: false, attribution: true, settleS: 0, measureS: def.measureS, idleWaitS: 0 });
    host.runs.pop();
    out.push(measureShot({ id: def.id, interior: def.camera === 'cockpit' }, run.frames, run.cpuP95Ms, run.pixels, x.profile.levels, settings, table.attribution));
  }
  return out;
}

describe('the CPU score (finding 10, decision 9)', () => {
  it('is the best of the warm simulation probes (the first is not counted) with the frame time of one second at a fixed profile', async () => {
    const host = fakeHost(1, { cpuProbes: [60, 44, 43.7, 45] });
    const r = await runCalibration(host, table, opts());
    expect(host.cpuCalls).toBe(table.calibration.cpuProbes);
    // The frame second: the lift-off as the game draws it (no attribution), at the minimum preset's cap and live levels, the rebuild setting left alone.
    const frame = host.runs.at(-1)!;
    expect(frame).toMatchObject({ shotId: 'liftoff', attribution: false, governor: false, measureS: table.calibration.cpuMeasureS });
    expect(frame.profile).toEqual(cpuFrameProfile(table, settings, r.profile));
    expect([frame.profile.pixelCap, frame.profile.levels['clouds'], frame.profile.levels['terrain'], frame.profile.levels['shadows']]).toEqual([0.9, 'low', 'low', 'ultra']);
    // The same profile whatever the calibration chose (a slower GPU, another result): the same main-thread work.
    const slow = fakeHost(3);
    const rs = await runCalibration(slow, table, opts());
    expect({ ...slow.runs.at(-1)!.profile, levels: { ...slow.runs.at(-1)!.profile.levels, shadows: 'ultra' } }).toEqual(frame.profile);
    expect(rs.cpuScore).toBe(r.cpuScore);
    expect(r.cpu).toEqual({ frameP95Ms: 4, simMs: 43.7, probesMs: [60, 44, 43.7, 45] });
    expect(r.cpuScore).toBe(100);
  });
  it('takes the frame time as the best of several warm windows: a burst of another program spoils one window, not the score', async () => {
    // Three windows of the measure time; the first was hit by something else on the machine.
    const burst = await runCalibration(fakeHost(1, { cpuWindows: [9.5, 4.1, 4.3] }), table, opts());
    expect(burst.cpu!.frameP95Ms).toBe(4.1);
    const quiet = await runCalibration(fakeHost(1, { cpuWindows: [4.2, 4.1, 4.3] }), table, opts());
    expect(quiet.cpuScore).toBe(burst.cpuScore);
    // A window that measured nothing is not a best: it is left out; a host that gives no windows is read over the whole time.
    expect((await runCalibration(fakeHost(1, { cpuWindows: [0, Number.NaN, 4.4] }), table, opts())).cpu!.frameP95Ms).toBe(4.4);
    expect((await runCalibration(fakeHost(1), table, opts())).cpu!.frameP95Ms).toBe(4);
    expect(table.calibration.cpuWindows).toBeGreaterThanOrEqual(3);
  });
  it('says what a shot is doing while it streams its scene (the first minute: the seconds are named)', async () => {
    const seen: string[] = [];
    await runCalibration(fakeHost(1), table, { ...opts(), onProgress: (p) => seen.push(progressLine(p)) });
    expect(seen.some((l) => /^first look · lift-off · loading the scene · \d+ s$/.test(l))).toBe(true);
    expect(seen.some((l) => /^shot 2 of \d+ · pad at dawn · loading the scene/.test(l))).toBe(true);
    expect(seen.some((l) => /^shot 2 of \d+ · pad at dawn · \d+ s$/.test(l))).toBe(true);
  });
  it('is null, never a number, when a probe did not measure', async () => {
    const r = await runCalibration(fakeHost(1, { cpuProbes: [Number.NaN] }), table, opts());
    expect([r.outcome, r.cpuScore, r.cpu]).toEqual(['calibrated', null, null]);
    const s = memory();
    expect(storeCalibration(boot(s), r, 1).cpuScore).toBeNull();
  });
});
