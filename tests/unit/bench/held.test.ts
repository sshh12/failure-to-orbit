/**
 * "Held" means what the governor will hold (review 2, finding 2; lead decision A's other half).
 *
 * The governor trims above `pressure` x its budget and restores a step only where the frame is predicted at
 * or under the solver's share. A confirmation that was accepted anywhere under the whole budget therefore
 * stored profiles the governor ran trimmed for good (the reviewer: 46 of 309 "held" results truly over 92 %
 * of the budget). The rule now: a confirmation holds at or under (share + holdTolerance) x budget with its
 * mean at or under the share; above it the calibration re-solves or steps down within its bound on flights.
 *
 * THE INVARIANT, over the reviewer's 378 fake machines (three displays, a GPU 1.3 to 4 times slower, a true
 * cost model whose exponents are 0.4 to 1.5 times the declared ones, a pixel-bound ballast of 0, 5, 15 ms)
 * and 126 of this file's own with frame-to-frame noise: EVERY RESULT STORED AS HELD IS A FIXED POINT OF THE
 * GOVERNOR. The real `governorStep` runs on the machine's true cost of the lift-off at the result's profile,
 * under the measurement's own noise, the GPU time arriving three frames late:
 *   - from the top, 60 s: quality scale 1 at the cap for at least 95 % of the time;
 *   - after a one-second doubling of the load: back at the top within 10 s, and there for at least 95 % of
 *     the rest of the 60 s that follow.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_GOVERNOR, governorStep, initialGovernorState, type GovernorConfig } from '@/render/core/post/governor';
import { governorBudgetMs, resolutionLimits, type ResolutionProfile } from '@/render/core/quality';
import { runCalibration, type CalibrationResult } from '@/bench';
import { declared, fakeHost, ids, table, type FakeHost } from './fixtures/fakeHost';

const FPS = 60;
const LATENCY = 3;
const budget = governorBudgetMs(table.targetFps);

interface Machine {
  display: [number, number];
  k: number;
  f: number;
  ballastMs: number;
  noise: number;
}

const DISPLAYS: [number, number][] = [
  [1920, 1080],
  [2560, 1440],
  [3840, 2160],
];
const KS = [1.3, 1.6, 2, 2.5, 3, 3.5, 4];
const FS = [0.4, 0.6, 0.8, 1, 1.2, 1.5];
/** The reviewer's sweep (appendix C of the review): 3 displays x 7 speeds x 6 exponent factors x 3 ballasts = 378. */
const REVIEWER: Machine[] = DISPLAYS.flatMap((display) => [0, 5, 15].flatMap((ballastMs) => KS.flatMap((k) => FS.map((f) => ({ display, k, f, ballastMs, noise: 0 })))));
/** This file's own: the same speeds and exponents at 1440p with a frame spread of 2, 4 and 7 % (what the reference machine shows). */
const NOISY: Machine[] = [0.02, 0.04, 0.07].flatMap((noise) => KS.flatMap((k) => FS.map((f) => ({ display: DISPLAYS[1]!, k, f, ballastMs: 0, noise }))));

const hostOf = (m: Machine, seed: number): FakeHost =>
  fakeHost(m.k, {
    displayPx: m.display,
    truth: { exponents: Object.fromEntries(ids.map((id) => [id, declared.exponents[id]! * m.f])), fixedExponent: declared.fixedExponent * m.f, refit: [] },
    ...(m.ballastMs ? { ballastMs: m.ballastMs } : {}),
    ...(m.noise ? { noise: m.noise, noiseSeed: seed } : {}),
  });

const calibrate = (host: FakeHost): Promise<CalibrationResult> => runCalibration(host, table, { now: () => 0, cpuReference: { frameP95Ms: 4, simMs: 43.7, simSteps: 1200 }, seed: 'high' });

/** A seeded uniform generator in -1..1 (mulberry32). */
function uniformOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/**
 * The real governor on a machine at a profile: the plant is the machine's TRUE mean cost of the lift-off at
 * the governor's resolution, times qualityScale ^ qualityExponent, times the frame noise, measured three
 * frames late. `spikeS`: the load is doubled for that long before the counted time begins.
 */
function governorOn(host: FakeHost, profile: ResolutionProfile, m: Machine, seconds: number, spikeS: number): { topShare: number; backS: number; endQuality: number; endScale: number; cap: number } {
  const [w, h] = m.display;
  const limits = resolutionLimits(profile, w, h, false);
  const cfg: GovernorConfig = { ...DEFAULT_GOVERNOR, ...profile.governor, budgetMs: governorBudgetMs(profile.targetFps), renderScaleMin: limits.scaleMin, renderScaleMax: limits.scaleMax };
  const u = uniformOf(7);
  const atScale = new Map<number, number>();
  const load = (scale: number): number => {
    let ms = atScale.get(scale);
    if (ms === undefined) {
      const pixels = Math.round(w * scale) * Math.round(h * scale);
      ms = host.trueMs('liftoff', { ...profile, pixelCap: pixels / 1e6 }, m.display);
      atScale.set(scale, ms);
    }
    return ms;
  };
  let state = initialGovernorState(cfg);
  const queue: number[] = [];
  const spikeFrames = Math.round(spikeS * FPS);
  const frames = Math.round(seconds * FPS);
  let top = 0;
  let since = 0;
  let back = -1;
  for (let i = 0; i < spikeFrames + frames; i++) {
    const ms = load(state.renderScale) * state.qualityScale ** cfg.qualityExponent * (1 + m.noise * u()) * (i < spikeFrames ? 2 : 1);
    queue.push(ms);
    state = governorStep(state, queue.length > LATENCY ? queue.shift()! : null, cfg);
    if (i < spikeFrames) continue;
    const atTop = state.qualityScale >= 1 - 1e-9 && state.renderScale >= cfg.renderScaleMax - 1e-9;
    if (atTop && back < 0) back = (i - spikeFrames) / FPS;
    if (back >= 0) {
      since++;
      if (atTop) top++;
    }
  }
  // The share of the time at the top, counted from the first frame at the top (the whole time when it starts there).
  return { topShare: since > 0 ? top / since : 0, backS: back, endQuality: state.qualityScale, endScale: state.renderScale, cap: cfg.renderScaleMax };
}

interface Row {
  m: Machine;
  result: CalibrationResult;
  trueShare: number;
  steady: ReturnType<typeof governorOn>;
  spiked: ReturnType<typeof governorOn>;
}

async function sweep(machines: Machine[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const [i, m] of machines.entries()) {
    const host = hostOf(m, i + 1);
    const result = await calibrate(host);
    if (result.outcome !== 'calibrated') continue;
    rows.push({ m, result, trueShare: host.trueMs('liftoff', result.profile) / budget, steady: governorOn(host, result.profile, m, 60, 0), spiked: governorOn(host, result.profile, m, 60, 1) });
  }
  return rows;
}

const name = (r: Row): string => `${r.m.display.join('x')} k${r.m.k} f${r.m.f} ballast${r.m.ballastMs} noise${r.m.noise}: confirm ${r.result.confirm.measuredP95.toFixed(2)} ms, true ${(100 * r.trueShare).toFixed(1)} %, steady top ${(100 * r.steady.topShare).toFixed(0)} % (q ${r.steady.endQuality.toFixed(2)}), after a spike top ${(100 * r.spiked.topShare).toFixed(0)} % back ${r.spiked.backS.toFixed(1)} s (q ${r.spiked.endQuality.toFixed(2)})`;

describe('every result stored as held is a fixed point of the governor (review 2, finding 2)', () => {
  it("the reviewer's 378 machines and 126 noisy ones", async () => {
    const rows = [...(await sweep(REVIEWER)), ...(await sweep(NOISY))];
    const held = rows.filter((r) => r.result.confirm.held);
    const overShare = held.filter((r) => r.trueShare > table.solver.budgetShare + 1e-9);
    const overPressure = held.filter((r) => r.trueShare > table.governor.pressure);
    const notSteady = held.filter((r) => r.steady.topShare < 0.95);
    const notBack = held.filter((r) => !(r.spiked.backS >= 0 && r.spiked.backS <= 10 && r.spiked.topShare >= 0.95));
    const flights = Math.max(...rows.map((r) => r.result.confirm.runs));
    const lowest = (r: Row): boolean => r.result.profile.pixelCap <= table.solver.pixelCaps[0]! && Object.values(r.result.profile.levels).every((l) => l === 'low');
    const notHeld = rows.filter((r) => !r.result.confirm.held);
    const mine = held.filter((r) => r.m.noise > 0).length;
    // The numbers of the hand-off's table (review 2, finding 2).
    console.log(
      `held sweep: ${rows.length} calibrated, ${held.length} held (${held.length - mine} of the reviewer's 378, ${mine} of the 126 noisy), ${notHeld.length} not held, all ${notHeld.filter(lowest).length} of them at the lowest profile; held and truly over the share ${overShare.length}, over the pressure line ${overPressure.length}; ` +
        `not at the top for 95 % of 60 s: ${notSteady.length}; not back at the top after a one-second doubling: ${notBack.length}; most confirmation flights ${flights}`,
    );
    expect(rows.length).toBe(REVIEWER.length + NOISY.length);
    expect(notSteady.map(name)).toEqual([]);
    expect(notBack.map(name)).toEqual([]);
    expect(overPressure.map(name)).toEqual([]);
    // The bound on flights stands: the first confirmation, the re-solve or the step up, and confirmStepsMax steps.
    expect(flights).toBeLessThanOrEqual(2 + table.solver.confirmStepsMax);
    // And "not held" is never a profile the calibration could still have lowered: it is the lowest one, on a
    // machine that cannot hold it (the governor and the floor prompt are what is left there).
    expect(notHeld.filter((r) => !lowest(r)).map(name)).toEqual([]);
    expect(held.length).toBeGreaterThan(0.7 * rows.length);
  }, 120_000);

  it("the reviewer's four machines of the acceptance band are no longer held over the line", async () => {
    // k 2.5 f 0.6 ended "held" at 10.99 ms after one flight; k 3.5 f 0.8 at 10.11; k 2 f 0.7 at 9.75; k 3 f 0.5 at 9.70.
    const hold = (table.solver.budgetShare + table.solver.holdTolerance) * budget;
    for (const [k, f] of [
      [2.5, 0.6],
      [3.5, 0.8],
      [2, 0.7],
      [3, 0.5],
    ] as const) {
      const m: Machine = { display: [2560, 1440], k, f, ballastMs: 0, noise: 0 };
      const host = hostOf(m, 1);
      const r = await calibrate(host);
      expect(r.confirm.holdMs).toBeCloseTo(hold, 9);
      if (r.confirm.held) {
        expect(r.confirm.measuredP95, `k ${k} f ${f}`).toBeLessThanOrEqual(hold);
        expect(governorOn(host, r.profile, m, 60, 0).topShare, `k ${k} f ${f}`).toBeGreaterThanOrEqual(0.95);
      }
    }
  });
});
