/**
 * The settings on this device and the first minute (frontend-ux 9.6; review findings 4
 * and 18, lead decision 3): one record per ADAPTER; the game always starts on the stored profile; another
 * browser version, another display or another benchmark version makes the calibration stale (offered, never
 * forced) and changes nothing that is applied; a new calibration has the player's own choices applied on top
 * again; a stored record is validated before use; a storage that refuses; the floor prompt.
 */
import { describe, expect, it } from 'vitest';
import { NATIVE_PIXEL_CAP } from '@/render/core/quality';
import {
  FloorMeter,
  GRAPHICS_STORE_KEY,
  GRAPHICS_STORE_MAX,
  GraphicsSettings,
  presetOf,
  presetProfile,
  readGraphics,
  runCalibration,
  runProbe,
  startGraphics,
  staleReasons,
  storeCalibration,
  storeManual,
  storeProbe,
  validRecord,
  wantsFloorPrompt,
  withFloorShare,
  writeGraphics,
  type CalibrationResult,
  type GraphicsBootInput,
  type KeyValueStore,
  type StoredGraphics,
} from '@/bench';
import { display, fakeHost, ids, settings, table } from './fixtures/fakeHost';

function memory(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}
const refusing: KeyValueStore = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
};
const CHROME_142 = { browser: 'Chrome 142', displayBucket: 44 };
const input = (storage: KeyValueStore | null, o: Partial<GraphicsBootInput> = {}): GraphicsBootInput => ({ table, adapterKey: 'adapter-a', adapterClass: 'discrete', context: CHROME_142, safe: false, storage, settingIds: ids, presetOf: (p) => presetOf({ table, settings, displayPx: display }, p), ...o });
const record = (adapterKey: string, o: Partial<StoredGraphics> = {}): StoredGraphics => {
  const profile = presetProfile(table, 'high', ids);
  return { adapterKey, adapterTraits: null, origin: 'calibration', benchVersion: table.benchVersion, context: CHROME_142, measuredAt: 1, shots: [], cpuScore: 100, base: { profile, preset: 'high' }, overrides: { levels: {} }, profile, preset: 'high', predictedGpuMs: 5, floorShares: [], runMs: null, model: null, canvasPx: null, canvasSolve: null, probe: null, probeDrift: null, ...o };
};
let calibrated: CalibrationResult | null = null;
const calibration = async (): Promise<CalibrationResult> => (calibrated ??= await runCalibration(fakeHost(1), table, { now: () => 0, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed: 'high' }));

describe('the store', () => {
  it('keeps one record per adapter, the newest first, at most GRAPHICS_STORE_MAX', () => {
    const s = memory();
    for (let i = 0; i < GRAPHICS_STORE_MAX + 2; i++) expect(writeGraphics(s, record(`a${i}`))).toBe(true);
    const doc = JSON.parse(s.data.get(GRAPHICS_STORE_KEY)!) as { records: StoredGraphics[] };
    expect(doc.records.map((r) => r.adapterKey)).toEqual(['a5', 'a4', 'a3', 'a2']);
    expect(readGraphics(s, 'a4')?.preset).toBe('high');
    expect(readGraphics(s, 'a0')).toBeNull();
  });
  it('a storage that refuses gives nothing stored and does not throw', () => {
    expect(readGraphics(refusing, 'a')).toBeNull();
    expect(writeGraphics(refusing, record('a'))).toBe(false);
    expect(readGraphics(null, 'a')).toBeNull();
    const s = memory();
    s.setItem(GRAPHICS_STORE_KEY, '{not json');
    expect(readGraphics(s, 'a')).toBeNull();
    expect(startGraphics(input(refusing)).calibrationDue).toBe('firstRun');
  });
  it('validates a stored record before use: one the renderer would refuse is not read, and is not written (finding 18)', () => {
    const good = record('a');
    expect(validRecord(good)).toBe(true);
    const bad: unknown[] = [
      { ...good, profile: { ...good.profile, pixelCap: 'big' } },
      { ...good, profile: { ...good.profile, pixelCap: -1 } },
      { ...good, profile: { ...good.profile, levels: { clouds: 'epic' } } },
      { ...good, profile: { ...good.profile, renderScaleMin: 4 } },
      { ...good, profile: { ...good.profile, targetFps: 0 } },
      { ...good, profile: { pixelCap: 2.4 } },
      { ...good, base: null },
      { ...good, overrides: { levels: { clouds: 'max' } } },
      { ...good, cpuScore: 'fast' },
      { ...good, origin: 'guess' },
      { fingerprint: 'old-shape', profile: good.profile, preset: 'high' },
      null,
      'x',
    ];
    for (const r of bad) expect(validRecord(r), JSON.stringify(r)).toBe(false);
    const s = memory();
    s.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records: [bad[2], record('b')] }));
    expect(readGraphics(s, 'a')).toBeNull();
    expect(readGraphics(s, 'b')).not.toBeNull();
    expect(writeGraphics(s, bad[0] as StoredGraphics)).toBe(false);
    // The game starts on the seed preset, with the first run due, instead of on a profile it cannot apply.
    const b = startGraphics(input(s));
    expect([b.preset, b.calibrationDue, b.stored]).toEqual([table.classHint.discrete, 'firstRun', null]);
  });
  it('keeps how long the run took and the cost model it ended with, and the settings screen predicts with that model after a reload (request shell-menu-7)', async () => {
    // A GPU whose cost follows the pixels otherwise than the declared model says: the calibration refits it.
    const result = await runCalibration(fakeHost(1, { ballastMs: 20 }), table, { now: () => 31_000, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed: 'high' });
    expect(result.model.refit.length).toBeGreaterThan(0);
    const s = memory();
    const stored = storeCalibration(input(s), { ...result, wallMs: 31_500 }, 1_764_000_000_000);
    expect(stored.runMs).toBe(31_500);
    expect(stored.model).toEqual(result.model);
    // What the screen shows right after the run, and what it shows from the record after a reload: the same milliseconds.
    const live = new GraphicsSettings(table, settings, display, stored.profile, result.shots, stored.measuredAt, result.model, { px: stored.canvasPx, by: stored.canvasSolve }).model();
    // The record names the canvas it was solved for, and the model shows it (review 2, finding 1).
    expect([stored.canvasPx, stored.canvasSolve, live.resolution.solvedForPx, live.resolution.solvedBy]).toEqual([display, 'measured', display, 'measured']);
    const read = readGraphics(s, 'adapter-a')!;
    const reloaded = GraphicsSettings.fromRecord(table, settings, display, read).model();
    expect(reloaded).toEqual(live);
    // (With the declared model the same record reads other milliseconds: that was the gap.)
    const declared = new GraphicsSettings(table, settings, display, read.profile, read.shots, read.measuredAt).model();
    expect(declared.estimate.gpuMs).not.toBeCloseTo(live.estimate.gpuMs!, 3);
    // A probe alone has a duration and no model; a failed run neither; a record of before the two members reads them as null.
    const probe = await runProbe(fakeHost(1), table, { now: () => 0, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed: 'high' });
    const p = storeProbe(input(memory()), { ...probe, wallMs: 3_000 }, 5);
    expect([p.runMs, p.model]).toEqual([3_000, null]);
    const { runMs: _r, model: _m, ...older } = record('old');
    const o = memory();
    o.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records: [older] }));
    expect(readGraphics(o, 'old')).toMatchObject({ runMs: null, model: null, preset: 'high' });
    // A model that is not one is refused with its record, as a profile is.
    for (const model of [{ exponents: { clouds: 'steep' }, fixedExponent: 0.5, refit: [] }, { exponents: {}, fixedExponent: Number.NaN, refit: [] }, { exponents: {}, fixedExponent: 0.5 }, 'declared']) expect(validRecord({ ...record('a'), model }), JSON.stringify(model)).toBe(false);
    expect(validRecord({ ...record('a'), runMs: -1 })).toBe(false);
    // Before a first run a screen has the table's number.
    expect(table.calibration.nominalSeconds).toBe(28);
  });
  it('previews a change without making it: the strip of a row is the model at each of its levels (request shell-menu-7)', async () => {
    const result = await calibration();
    const g = new GraphicsSettings(table, settings, display, result.profile, result.shots, 1, result.model);
    const before = g.model();
    const row = (m: ReturnType<typeof g.model>, id: string) => m.rows.find((r) => r.settingId === id)!;
    const strip = row(before, 'shadows').levels.map((level) => g.preview({ settingId: 'shadows', level }));
    // Each level's own time and the frame's, falling towards Low; the instance is where it was.
    expect(strip.map((m) => row(m, 'shadows').level)).toEqual(['low', 'medium', 'high', 'ultra']);
    expect(row(strip[0]!, 'shadows').predictedMs!).toBeLessThan(row(strip[3]!, 'shadows').predictedMs!);
    expect(strip[0]!.estimate.gpuMs!).toBeLessThan(strip[3]!.estimate.gpuMs!);
    expect(g.model()).toEqual(before);
    // A preview is what the change itself gives.
    const copy = g.clone();
    copy.setLevel('shadows', 'low');
    expect(strip[0]).toEqual(copy.model());
    expect(g.preview({ preset: 'low' }).preset).toBe('low');
    expect(g.preview({ pixelCap: 1.6 }).resolution.pixelCap).toBe(1.6);
    expect(g.preview({ targetFps: 30 }).estimate.budgetMs).toBeCloseTo(22, 5);
    expect(() => g.preview({ settingId: 'nothing', level: 'low' })).toThrow(/no setting/);
    expect(() => g.preview({ pixelCap: 1.7 })).toThrow(/not one of/);
    expect(g.model()).toEqual(before);
  });
  it('prompts after three sessions in a row at the floor for more than 30 % of the flight', () => {
    let r = record('a');
    for (const share of [0.5, 0.4]) r = withFloorShare(r, share);
    expect(wantsFloorPrompt(r)).toBe(false);
    r = withFloorShare(r, 0.31);
    expect(wantsFloorPrompt(r)).toBe(true);
    r = withFloorShare(r, 0.1);
    expect(wantsFloorPrompt(r)).toBe(false);
    const meter = new FloorMeter();
    meter.sample(60, false);
    meter.sample(30, true);
    meter.sample(-1, true);
    expect(meter.share()).toBeCloseTo(1 / 3, 9);
    expect(new FloorMeter().share()).toBe(0);
  });
});

describe('the first minute', () => {
  it('starts on the seed preset of the class hint with the first run due; ?safe=1 starts at Low with none and reads nothing', () => {
    const s = memory();
    const b = startGraphics(input(s));
    expect([b.preset, b.calibrationDue, b.stale]).toEqual([table.classHint.discrete, 'firstRun', []]);
    expect(startGraphics(input(s, { adapterClass: 'integrated' })).profile).toEqual(presetProfile(table, 'low', ids));
    expect(startGraphics(input(s, { adapterClass: 'unknown' })).preset).toBe('medium');
    writeGraphics(s, record('adapter-a', { preset: 'ultra', profile: presetProfile(table, 'ultra', ids) }));
    const safe = startGraphics(input(s, { safe: true }));
    expect([safe.preset, safe.calibrationDue, safe.stored]).toEqual([table.safePreset, 'safe', null]);
  });
  it('after a calibration starts on its profile with nothing due and nothing stale', async () => {
    const s = memory();
    const rec = storeCalibration(input(s), await calibration(), 1234);
    expect([rec.origin, rec.preset, rec.measuredAt, rec.cpuScore, rec.shots.length]).toEqual(['calibration', 'ultra', 1234, 100, 4]);
    const b = startGraphics(input(s));
    expect([b.preset, b.calibrationDue, b.stale, b.stored?.measuredAt]).toEqual(['ultra', 'none', [], 1234]);
    expect(b.profile.pixelCap).toBe(NATIVE_PIXEL_CAP);
  });
});

describe("the player's own choice always wins and is never lost (finding 4, decision 3)", () => {
  /** The reviewer's sequence: a calibration, then a custom profile by hand (1.6 MP, clouds and shadows Low). */
  const custom = async (s: KeyValueStore): Promise<StoredGraphics> => {
    const rec = storeCalibration(input(s), await calibration(), 1);
    return storeManual(input(s), rec, { ...rec.profile, pixelCap: 1.6, levels: { ...rec.profile.levels, clouds: 'low', shadows: 'low' } }, 4);
  };
  const expectCustom = (b: ReturnType<typeof startGraphics>): void => {
    expect(b.preset).toBe('custom');
    expect(b.profile.pixelCap).toBe(1.6);
    expect([b.profile.levels['clouds'], b.profile.levels['shadows'], b.profile.levels['terrain']]).toEqual(['low', 'low', 'ultra']);
    expect(b.calibrationDue).toBe('none');
  };
  it('a manual change is stored as the player own choices over the calibration result', async () => {
    const s = memory();
    const manual = await custom(s);
    expect(manual.overrides).toEqual({ levels: { clouds: 'low', shadows: 'low' }, pixelCap: 1.6 });
    expect(manual.base.preset).toBe('ultra');
    const b = startGraphics(input(s));
    expectCustom(b);
    expect(b.stale).toEqual([]);
  });
  it('the next browser version, another browser, another display: the same profile, the calibration stale and only offered', async () => {
    const s = memory();
    await custom(s);
    const cases: [string, GraphicsBootInput['context'], string[]][] = [
      ['Chrome 143', { browser: 'Chrome 143', displayBucket: 44 }, ['browser']],
      ['Edge 142', { browser: 'Edge 142', displayBucket: 44 }, ['browser']],
      ['a 4K display', { browser: 'Chrome 142', displayBucket: 46 }, ['display']],
      ['both', { browser: 'Chrome 143', displayBucket: 42 }, ['browser', 'display']],
      ['a context the gate could not read', null, []],
    ];
    for (const [name, context, stale] of cases) {
      const b = startGraphics(input(s, { context }));
      expectCustom(b);
      expect(b.stale, name).toEqual(stale);
    }
  });
  it('a benchmark-version bump: the same profile, the calibration offered again, not the seed preset', async () => {
    const s = memory();
    await custom(s);
    const b = startGraphics(input(s, { table: { ...table, benchVersion: table.benchVersion + 1 } }));
    expectCustom(b);
    expect(b.stale).toEqual(['benchVersion']);
  });
  it('a new calibration replaces the measurement and applies the player choices on top again', async () => {
    const s = memory();
    await custom(s);
    // The machine is now measured slower: the calibration gives High.
    const slower: CalibrationResult = { ...(await calibration()), profile: presetProfile(table, 'high', ids), preset: 'high', predictedWorstMs: 8.8 };
    const rec = storeCalibration(input(s, { context: { browser: 'Chrome 143', displayBucket: 44 } }), slower, 99);
    expect(rec.base).toEqual({ profile: presetProfile(table, 'high', ids), preset: 'high' });
    expect(rec.overrides).toEqual({ levels: { clouds: 'low', shadows: 'low' }, pixelCap: 1.6 });
    expect([rec.profile.pixelCap, rec.profile.levels['clouds'], rec.profile.levels['shadows'], rec.profile.levels['terrain']]).toEqual([1.6, 'low', 'low', 'high']);
    expect([rec.preset, rec.measuredAt, rec.predictedGpuMs]).toEqual(['custom', 99, null]);
    const b = startGraphics(input(s, { context: { browser: 'Chrome 143', displayBucket: 44 } }));
    expect(b.profile).toEqual(rec.profile);
    expect(b.stale).toEqual([]);
  });
  it('back to a preset by hand clears the choices; a change before any calibration keeps the first run due', async () => {
    const s = memory();
    const manual = await custom(s);
    const back = storeManual(input(s), manual, manual.base.profile, 6.2);
    expect(back.overrides).toEqual({ levels: {} });
    expect(back.preset).toBe('ultra');
    const s2 = memory();
    const early = storeManual(input(s2), null, { ...presetProfile(table, 'high', ids), levels: { ...presetProfile(table, 'high', ids).levels, clouds: 'ultra' } }, null);
    expect([early.origin, early.overrides]).toEqual(['seed', { levels: { clouds: 'ultra' } }]);
    const b = startGraphics(input(s2));
    expect([b.calibrationDue, b.profile.levels['clouds'], b.stale]).toEqual(['firstRun', 'ultra', ['notCalibrated']]);
    // The first calibration then keeps that choice.
    expect(storeCalibration(input(s2), await calibration(), 5).profile.levels['clouds']).toBe('ultra');
  });
  it('staleReasons reads the record, not the storage', () => {
    expect(staleReasons(record('a'), table.benchVersion, CHROME_142)).toEqual([]);
    expect(staleReasons(record('a', { origin: 'probe' }), table.benchVersion, { browser: 'Chrome 150', displayBucket: 40 })).toEqual(['notCalibrated']);
    expect(staleReasons(record('a', { context: null }), table.benchVersion + 1, CHROME_142)).toEqual(['benchVersion']);
  });
});
