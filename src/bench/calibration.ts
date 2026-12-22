/**
 * The calibration (frontend-ux 5.2, 9.3), over a host page (the app, or labs/bench) that
 * knows the session, the pilot, the cameras and the renderer; this module knows none of them.
 *
 *  1. THE PROBE (`runProbe`, lead decision 6; not skippable): one second of the probe shot at the seed preset
 *     of the adapter class. It says where the machine stands: the preset a player who skips the rest is left
 *     on (the highest one the probe predicts inside the solver's limit, so no class hint leaves anyone on Low
 *     for good), the preset the shots are flown at (the highest one predicted under `probe.headroom` x the
 *     budget, so a slow GPU never flies four shots at a few frames a second), and "below the minimum" at once
 *     when even the minimum preset is.
 *  2. THE SHOTS at that start preset, governor off, per-pass GPU timings; the solver (solver.ts).
 *  3. THE CONFIRMATION measures the PROFILE, not the governor (lead decision 5): the confirmation shot at the
 *     chosen profile with the governor OFF and per-pass timings. The cost model's pixel exponents are then
 *     refit from this machine's two measurements of that shot and the solver runs once more.
 *     A CONFIRMATION HOLDS ONLY WHERE THE GOVERNOR WILL HOLD IT (review 2, finding 2): its p95 at or under
 *     (solver.budgetShare + solver.holdTolerance) x the budget and its mean at or under the share. The
 *     governor trims above its pressure line and restores a step only where the frame is predicted at or
 *     under the share, so a profile confirmed between the share and the whole budget would run trimmed for
 *     good while the stored profile says otherwise. So:
 *       - the confirmation does not hold (the model was optimistic): the profile re-solved with the refit
 *         model and the newest measurement if that is lower, else one step down; confirmed; and again, at
 *         most `confirmStepsMax` + 1 times;
 *       - the confirmation holds and the re-solved profile is higher (the model was pessimistic): ONE step up
 *         to it, confirmed; if that does not hold, the first profile stands (it was measured to hold).
 *     At most 2 + confirmStepsMax confirmation runs: the loop cannot run on. When the solved profile IS the
 *     profile the shots were flown at, the lift-off shot is that measurement already (governor off, per-pass)
 *     and no second flight is made (`confirm.reused`).
 *  4. Below the minimum (a warning, never a block), and the CPU score (`measureCpu`): the main thread's frame
 *     time in one second of the lift-off at a FIXED profile (the minimum preset's pixel cap and live levels,
 *     the same work on every machine whatever profile was chosen) and the best of several warm simulation probes.
 *
 * A CALIBRATION NEVER RETURNS WHAT IT DID NOT MEASURE (lead decision 2):
 *  - it refuses to start while `host.resident()` is false (`CalibrationNotReady`);
 *  - while the document is not visible it WAITS and says so (progress phase 'waiting'); a shot the tab was
 *    hidden under is flown again, `hiddenRetries` times, then the calibration is ABORTED;
 *  - a shot with too few frames (fewer than `minFps` per second of its measure time) is flown again once and
 *    then ABORTS the calibration. The probe as well (review 2, finding 3): few frames whose GPU time does not
 *    fill the measure time are a stall of something else, not a slow GPU; "below the minimum" is said only
 *    when the GPU time says so;
 *  - A RESULT IS SOLVED FOR A CANVAS, AND SAYS SO (review 2, finding 1): a run starts when the canvas has
 *    stopped changing size (`host.canvasSettled()`, the table's `canvas.settleS`), reads the size again after
 *    EVERY flight, and when it changed (or the flight itself saw a resize) flies the whole run again on the
 *    new size, `canvas.restarts` times at most, then ABORTS as 'resized'. The result names the canvas
 *    (`displayPx`); a probe handed in from another canvas size is flown again;
 *  - THE RUN OWNS THE RENDERER (review 2, finding 4): after every flight the profile in force
 *    (`host.appliedProfile()`) must be the one the flight applied; a change from outside ABORTS as 'changed'.
 *    One run at a time per host: a second `runCalibration` joins the one in flight, a probe or a CPU
 *    measurement meanwhile is refused (`CalibrationBusy`); across pages `opts.exclusive` (exclusive.ts);
 *  - `CalibrationAborted` carries no profile: nothing is stored, nothing is sent, the calibration stays due;
 *  - a lost device or a host error ends at the safe preset with a note (`outcome: 'failed'`, no CPU score),
 *    never in a loop and never as a rejection the page has to guess about.
 */
import { governorBudgetMs, type RegisteredSetting, type ResolutionProfile } from '@/render/core/quality';
import { declaredModel, frameExponent, measureShot, predictShot, profilePixels, refitModel, validMeasurement, type CostModel, type FrameSample, type ShotMeasurement } from './costModel';
import { bestProbe, cpuScoreOf, type CpuReference } from './cpuScore';
import { CalibrationBusy, exclusively, type CalibrationExclusive } from './exclusive';
import { presetOf, scoreOf, solve, stepDown, type SolveInput } from './solver';
import { governorRule, PRESET_NAMES, presetProfile, type PresetName, type QualityTable, type ShotDef } from './table';

/** One shot as the host flew it. */
export interface ShotRun {
  /** Every measured frame (after the settle time), ballast excluded by the attribution's ignore rule. */
  frames: FrameSample[];
  /** p95 of the main thread's frame time over the same frames, ms: the 'frame' zone of the renderer's perf (`PerfSnapshot.cpu.p95` after a reset at the start of the measure time), on every path. */
  cpuP95Ms: number;
  /** Internal pixels rendered. */
  pixels: number;
  /** The GPU device was lost during the shot. */
  lost: boolean;
  /** The document was not visible at some moment of the shot: its frames are not a measurement. */
  hidden: boolean;
  /** The canvas changed size at some moment of the shot (also when it is back at its size by the end): its frames are not a measurement of one canvas. */
  resized?: boolean;
  /** False when the wait for the scene ended at its bound (`idleWaitS`) with the renderer still busy; absent or true: the scene was in. */
  idle?: boolean;
  /**
   * When the shot was asked for `cpuWindows`: the p95 of the main thread's frame time in each of that many
   * consecutive, equal parts of the measure time, ms (the same zone as `cpuP95Ms`). The CPU score takes the
   * least of them: another program's burst spoils one part, not the number.
   */
  cpuWindowsP95Ms?: number[];
}

/** What a shot is doing, for the progress line: streaming and building what it draws, then settling, then measuring. */
export type ShotStage = 'loading' | 'settling' | 'measuring';

export interface CalibrationHost {
  /** The quality settings the renderer's features declare (`coreOf(ctx).quality.settings()`). */
  settings(): readonly RegisteredSetting[];
  /** The display (canvas) size in device pixels, now. */
  displayPx(): [number, number];
  /**
   * The canvas size in device pixels once it has stopped changing (`whenCanvasSettled` over `displayPx` with
   * the table's `canvas` rule is the implementation): a page that has just loaded, or a window that is being
   * dragged, is not measured until it has its size. Rejects with `CalibrationAborted('resized')` when it does
   * not stop.
   */
  canvasSettled(): Promise<[number, number]>;
  /** The profile in force on the renderer now (`coreOf(ctx).quality.profile()`), or null when none was set. */
  appliedProfile(): ResolutionProfile | null;
  /** Every shot's tiles and assets are resident (the calibration does not start otherwise). */
  resident(): boolean;
  /** The document is visible now (`document.visibilityState === 'visible'`). */
  visible(): boolean;
  /** Resolves when the document is visible (at once when it is). */
  whenVisible(): Promise<void>;
  /**
   * Fly a shot at a profile: apply it (`Renderer.setQuality`), start the shot's scenario, wait (at most
   * `idleWaitS`) until the renderer is idle AND its exposure has settled (`CoreRenderer.exposureInfo()`: the
   * exposure within a tenth of a stop of its target; the meter stops down at 0.5 EV a second at most, so a
   * scene that was just placed is still adapting), ignite where the shot ignites, settle for `settleS`,
   * then record `measureS` seconds of frames.
   * `governor` false pins the quality scale at 1 and the resolution at the profile's cap; `attribution` asks
   * for per-pass GPU timings. `cpuWindows` (the CPU score's shot) asks for `ShotRun.cpuWindowsP95Ms`.
   * `onStage` is told when the shot starts loading, settling and measuring (the progress line says which).
   */
  runShot(shot: ShotDef, profile: ResolutionProfile, opts: { governor: boolean; attribution: boolean; settleS: number; measureS: number; idleWaitS: number; cpuWindows?: number; onStage?: (stage: ShotStage) => void }): Promise<ShotRun>;
  /** Wall time of the fixed headless simulation workload of the CPU score (cpuScore.ts), ms. */
  cpuProbe(): Promise<number>;
}

export interface CalibrationProgress {
  phase: 'waiting' | 'probe' | 'shot' | 'confirm' | 'cpu' | 'done';
  /** 1-based step of the run's steps (the probe is the first, the confirmation and the processor the last). */
  index: number;
  of: number;
  label: string;
  elapsedS: number;
}

/** The progress line of the pre-flight check (frontend-ux 5.2): "shot 2 of 6 · lift-off · 14 s". */
export const progressLine = (p: CalibrationProgress): string =>
  p.phase === 'done'
    ? 'calibration complete'
    : p.phase === 'waiting'
      ? `paused · ${p.label} · ${Math.round(p.elapsedS)} s`
      : `${p.phase === 'confirm' ? 'confirmation' : p.phase === 'cpu' ? 'processor' : p.phase === 'probe' ? 'first look' : `shot ${p.index} of ${p.of}`} · ${p.label} · ${Math.round(p.elapsedS)} s`;

/** What the one-second probe found. */
export interface ProbeResult {
  /** The preset it was flown at. */
  seed: PresetName;
  measurement: ShotMeasurement;
  /** The canvas it was flown on, device pixels: its presets are decided for this canvas. */
  displayPx: [number, number];
  /** The preset a player who skips the calibration is left on, as a profile, and its predicted p95 in the probe shot, ms. */
  preset: PresetName;
  profile: ResolutionProfile;
  predictedMs: number;
  /** The preset the calibration's shots are flown at. */
  start: PresetName;
  /** Set when the minimum preset cannot hold the minimum frame time (the calibration then ends here). */
  belowMinimum: { preset: PresetName; frameMs: number; limitMs: number } | null;
  wallMs: number;
}

export interface CalibrationResult {
  /** 'calibrated': shots, solver and confirmation ran; 'belowMinimum': the probe ended it; 'failed': a lost device or a host error (the safe preset). */
  outcome: 'calibrated' | 'belowMinimum' | 'failed';
  profile: ResolutionProfile;
  preset: PresetName | 'custom';
  /** The canvas the result was measured on and solved for, device pixels: "native" in `profile` is native of THIS canvas. */
  displayPx: [number, number];
  /** The solver's prediction for the profile: per shot and the worst, p95 GPU ms; the limit it was held under. */
  predicted: Record<string, number>;
  predictedWorstMs: number;
  limitMs: number;
  probe: { seed: PresetName; preset: PresetName; start: PresetName; gpuP95: number; frames: number; measurement: ShotMeasurement } | null;
  shots: ShotMeasurement[];
  /**
   * The last confirmation: its p95 (governor off), the budget, the line a confirmation holds under
   * ((share + holdTolerance) x budget; its mean must also be at or under the share), how many confirmation
   * flights, whether the lift-off shot itself was the confirmation (the solved profile is the one the shots
   * flew at), how many steps down, whether it HELD (what the governor will hold), and what the re-solve did.
   */
  confirm: { measuredP95: number; budgetMs: number; holdMs: number; runs: number; reused: boolean; steps: number; held: boolean; resolved: 'none' | 'up' | 'upRejected' | 'down' };
  /** The cost model the result was solved with (the exponents refit on this machine are named in `refit`). */
  model: CostModel;
  /** Set when the minimum preset cannot hold the minimum frame time in the confirmation shot (a warning, never a block). */
  belowMinimum: { preset: PresetName; frameMs: number; limitMs: number } | null;
  /** Null unless both of its numbers were measured. */
  cpuScore: number | null;
  cpu: { frameP95Ms: number; simMs: number; probesMs: number[] } | null;
  /** Plain notes for the player and the log (a lost device, no timestamp queries, ...). */
  notes: string[];
  wallMs: number;
}

export class CalibrationNotReady extends Error {
  constructor() {
    super('calibration: the shots data is not resident yet');
    this.name = 'CalibrationNotReady';
  }
}

/**
 * The calibration measured nothing it could stand on: nothing is stored or sent, and it stays due.
 * 'hidden': the tab; 'tooFewFrames': a stall; 'resized': the canvas kept changing size; 'changed': something
 * else set a quality profile on the renderer during the run.
 */
export class CalibrationAborted extends Error {
  constructor(
    readonly reason: 'hidden' | 'tooFewFrames' | 'resized' | 'changed',
    detail: string,
  ) {
    super(`calibration aborted: ${detail}`);
    this.name = 'CalibrationAborted';
  }
}

/** A lost device or a host error inside a shot (caught by `runCalibration`: the safe preset). */
class ShotFailed extends Error {}

/** The canvas is not the one this run began on (the run is flown again on the new size). */
class CanvasChanged extends Error {
  constructor(readonly label: string) {
    super(`the canvas changed size during the ${label} shot`);
  }
}

export interface CalibrationOptions {
  onProgress?: (p: CalibrationProgress) => void;
  /** Wall clock, ms. */
  now: () => number;
  targetFps?: number;
  cpuReference: CpuReference;
  /** The preset the probe is flown at (`seedPreset(table, adapterClass, false)`). */
  seed: PresetName;
  /** A probe already flown for this calibration (the app flies it first and offers the rest); flown again when the canvas is not the one it was flown on. */
  probe?: ProbeResult;
  /** The page's lock against another page of the game calibrating at the same time (`{ locks: navigator.locks, storage: localStorage }`, exclusive.ts). */
  exclusive?: CalibrationExclusive;
}

/**
 * The canvas size once it has not changed for `rule.settleS` seconds (`read`: the canvas in device pixels;
 * `clock`: the page's time and sleep). Aborts as 'resized' when it is still changing after `rule.settleMaxS`.
 * This is what a host's `canvasSettled()` calls.
 */
export async function whenCanvasSettled(read: () => [number, number], rule: QualityTable['canvas'], clock: { now(): number; wait(ms: number): Promise<void> }): Promise<[number, number]> {
  const t0 = clock.now();
  let size = read();
  let since = t0;
  for (;;) {
    const t = clock.now();
    if (t - since >= 1000 * rule.settleS) return size;
    if (t - t0 > 1000 * rule.settleMaxS) throw new CalibrationAborted('resized', `the window did not stop changing size within ${rule.settleMaxS} s`);
    await clock.wait(50);
    const next = read();
    if (next[0] !== size[0] || next[1] !== size[1]) {
      size = next;
      since = clock.now();
    }
  }
}

const sameSize = (a: readonly [number, number], b: readonly [number, number]): boolean => a[0] === b[0] && a[1] === b[1];

/** Two profiles are the same to the renderer: the caps, the minima, the frame rate, the governor's rule, every level (a level not named is 'ultra'). */
export function sameProfile(a: ResolutionProfile | null, b: ResolutionProfile | null): boolean {
  if (!a || !b) return a === b;
  if (a.pixelCap !== b.pixelCap || a.renderScaleMin !== b.renderScaleMin || a.targetFps !== b.targetFps || a.pixelFloor !== b.pixelFloor || a.interiorPixelMin !== b.interiorPixelMin) return false;
  const ga = a.governor;
  const gb = b.governor;
  if ((ga === undefined) !== (gb === undefined)) return false;
  if (ga && gb && (ga.pressure !== gb.pressure || ga.share !== gb.share || ga.pixelExponent !== gb.pixelExponent || ga.qualityExponent !== gb.qualityExponent)) return false;
  for (const id of new Set([...Object.keys(a.levels), ...Object.keys(b.levels)])) if ((a.levels[id] ?? 'ultra') !== (b.levels[id] ?? 'ultra')) return false;
  return true;
}

/**
 * Few frames are the GPU's doing when their GPU time fills at least this share of the measure time; else
 * something else stalled the page. A third: a page bound by a GPU frame of T ms draws floor(1000 / T) frames
 * a second or, by the phase of the window, one fewer; with fewer than three frames drawn that leaves the
 * least share at T just over a third of a second with one frame caught: T / 1000, a third.
 */
const GPU_BOUND_SHARE = 1 / 3;

/** What every flight of a run shares: the host's numbers for ONE canvas, the flight of one shot with its guards. */
async function session(host: CalibrationHost, table: QualityTable, opts: CalibrationOptions, steps: number, t0: number, renew: () => void) {
  const settings = host.settings();
  const ids = settings.map((s) => s.setting.id);
  const displayPx = await host.canvasSettled();
  const targetFps = opts.targetFps ?? table.targetFps;
  const budgetMs = governorBudgetMs(targetFps);
  const limitMs = table.solver.budgetShare * budgetMs;
  /** The line a confirmation holds under, and whether a measurement holds: what the governor will hold. */
  const holdMs = (table.solver.budgetShare + table.solver.holdTolerance) * budgetMs;
  const holds = (m: ShotMeasurement): boolean => m.gpuP95 <= holdMs && m.gpuMean <= limitMs;
  const elapsed = (): number => (opts.now() - t0) / 1000;
  const report = (phase: CalibrationProgress['phase'], index: number, label: string): void => {
    renew();
    opts.onProgress?.({ phase, index, of: steps, label, elapsedS: elapsed() });
  };
  const minFrames = (measureS: number): number => Math.max(3, Math.ceil(table.calibration.minFps * measureS));
  const preset = (name: PresetName): ResolutionProfile => ({ ...presetProfile(table, name, ids), targetFps });
  /** Shots that were measured with the scene still loading (the wait ended at its bound). */
  const notIdle: string[] = [];
  /**
   * Fly one shot and reduce it. Waits while the document is hidden; flies again a shot the tab was hidden
   * under (`hiddenRetries` times) or that has too few frames (once); then aborts. `fewOk` says of a
   * measurement with too few frames whether it is returned all the same (the probe: when the GPU time fills
   * the measure time, which is "below the minimum"; the processor's second: any frame).
   */
  const fly = async (phase: CalibrationProgress['phase'], index: number, shot: ShotDef, profile: ResolutionProfile, o: { attribution: boolean; settleS: number; measureS: number; fewOk?: (m: ShotMeasurement) => boolean; cpuWindows?: number }): Promise<ShotMeasurement> => {
    let hiddenLeft = table.calibration.hiddenRetries;
    let fewLeft = 1;
    for (;;) {
      if (!host.visible()) {
        report('waiting', index, 'bring this tab to the front to go on');
        await host.whenVisible();
      }
      report(phase, index, shot.label);
      let run: ShotRun;
      try {
        // The player is told what the seconds are: a shot that is still streaming and building its scene says so.
        const onStage = (stage: ShotStage): void => report(phase, index, stage === 'loading' ? `${shot.label} · loading the scene` : shot.label);
        run = await host.runShot(shot, profile, { governor: false, attribution: o.attribution, settleS: o.settleS, measureS: o.measureS, idleWaitS: table.calibration.idleWaitS, onStage, ...(o.cpuWindows ? { cpuWindows: o.cpuWindows } : {}) });
      } catch (e) {
        throw new ShotFailed(`the ${shot.label} shot failed (${e instanceof Error ? e.message : String(e)})`);
      }
      if (run.lost) throw new ShotFailed(`the graphics device was lost in the ${shot.label} shot`);
      // The run owns the renderer: the profile in force is still the one this flight applied.
      if (!sameProfile(host.appliedProfile(), profile)) throw new CalibrationAborted('changed', `the graphics settings were changed from outside during the ${shot.label} shot`);
      // The canvas is still the one this run is solved for (read again after every flight).
      if (run.resized || !sameSize(host.displayPx(), displayPx)) throw new CanvasChanged(shot.label);
      if (run.hidden) {
        if (hiddenLeft-- > 0) continue;
        throw new CalibrationAborted('hidden', `the tab was not visible during the ${shot.label} shot`);
      }
      // The CPU score's shot: the best of the windows' p95 (a host that gives no windows: the whole measure time's).
      const windows = o.cpuWindows ? (run.cpuWindowsP95Ms ?? []).filter((x) => Number.isFinite(x) && x > 0) : [];
      const m = measureShot({ id: shot.id, interior: shot.camera === 'cockpit' }, run.frames, windows.length > 0 ? Math.min(...windows) : run.cpuP95Ms, run.pixels, profile.levels, settings, table.attribution);
      const ok = validMeasurement(m, minFrames(o.measureS));
      if (ok || (o.fewOk && m.frames >= 1 && Number.isFinite(m.gpuP95) && o.fewOk(m))) {
        if (run.idle === false && !notIdle.includes(shot.label)) notIdle.push(shot.label);
        return m;
      }
      if (fewLeft-- > 0) continue;
      throw new CalibrationAborted('tooFewFrames', `the ${shot.label} shot drew ${m.frames} frames in ${o.measureS} s (at least ${minFrames(o.measureS)} make a measurement)`);
    }
  };
  return { t0, settings, ids, displayPx, targetFps, budgetMs, limitMs, holdMs, holds, elapsed, report, minFrames, preset, fly, notIdle };
}
type Session = Awaited<ReturnType<typeof session>>;

const shotOf = (table: QualityTable, id: string): ShotDef => table.shots.find((s) => s.id === id)!;

/**
 * What a probe measurement says on a canvas: the preset a skip leaves (the highest predicted inside the
 * solver's limit), its prediction, the preset the shots are flown at, and "below the minimum". `maxPixels`
 * (a stored probe carried to another canvas, boot.ts): presets that would render more than this are not
 * judged, and `capped` says that the answer stopped there.
 */
export function probeDecision(table: QualityTable, settings: readonly RegisteredSetting[], m: ShotMeasurement, displayPx: readonly [number, number], targetFps: number, model: CostModel, maxPixels = Number.POSITIVE_INFINITY): { preset: PresetName; predictedMs: number; start: PresetName; belowMinimum: { preset: PresetName; frameMs: number; limitMs: number } | null; capped: boolean } {
  const ids = settings.map((s) => s.setting.id);
  const budgetMs = governorBudgetMs(targetFps);
  const profile = (name: PresetName): ResolutionProfile => ({ ...presetProfile(table, name, ids), targetFps });
  const predict = (name: PresetName): number => predictShot(m, settings, profile(name), displayPx, model);
  const judged = PRESET_NAMES.filter((n, i) => i === 0 || profilePixels(profile(n), displayPx, m.interior) <= maxPixels);
  const highestUnder = (ms: number): PresetName => [...judged].reverse().find((n) => predict(n) <= ms) ?? PRESET_NAMES[0]!;
  const preset = highestUnder(table.solver.budgetShare * budgetMs);
  const min = table.solver.minimum;
  const atMinimum = predict(min.preset);
  return {
    preset,
    predictedMs: predict(preset),
    start: highestUnder(table.probe.headroom * budgetMs),
    belowMinimum: atMinimum > min.frameMs ? { preset: min.preset, frameMs: atMinimum, limitMs: min.frameMs } : null,
    capped: judged.length < PRESET_NAMES.length && preset === judged[judged.length - 1],
  };
}

async function probeIn(s: Session, table: QualityTable, opts: CalibrationOptions): Promise<ProbeResult> {
  const shot = shotOf(table, table.probe.shot);
  const model = declaredModel(s.settings, table.attribution);
  // Few frames are returned only when the GPU time accounts for them (each frame took that long on the GPU):
  // that is a GPU below the minimum. Few frames with little GPU time are a stall of something else: the
  // probe is flown again once and then aborts (review 2, finding 3), as every other shot.
  const gpuBound = (m: ShotMeasurement): boolean => m.gpuMean * m.frames >= GPU_BOUND_SHARE * 1000 * table.probe.measureS;
  const m = await s.fly('probe', 1, shot, s.preset(opts.seed), { attribution: true, settleS: table.probe.settleS, measureS: table.probe.measureS, fewOk: gpuBound });
  const min = table.solver.minimum;
  const base = { seed: opts.seed, measurement: m, displayPx: s.displayPx };
  if (m.frames < s.minFrames(table.probe.measureS)) {
    // Visible, the GPU busy for most of the second, and still fewer frames than a measurement needs: each
    // took longer than 1 / minFps ON THE GPU. That is below the minimum whatever the settings.
    const frameMs = Math.max(m.gpuP95, (1000 * table.probe.measureS) / m.frames);
    return { ...base, preset: min.preset, profile: s.preset(min.preset), predictedMs: frameMs, start: min.preset, belowMinimum: { preset: min.preset, frameMs, limitMs: min.frameMs }, wallMs: opts.now() - s.t0 };
  }
  const d = probeDecision(table, s.settings, m, s.displayPx, s.targetFps, model);
  return { ...base, preset: d.preset, profile: s.preset(d.preset), predictedMs: d.predictedMs, start: d.start, belowMinimum: d.belowMinimum, wallMs: opts.now() - s.t0 };
}

/**
 * The profile the CPU score's frame time is measured at: the minimum preset's pixel cap and its level of
 * every LIVE setting (the same main-thread work on every machine), every 'rebuild' setting left as it is in
 * `applied` (no fade for a one-second measurement; a rebuild setting sizes GPU resources, not CPU work).
 */
export function cpuFrameProfile(table: QualityTable, settings: readonly RegisteredSetting[], applied: ResolutionProfile, targetFps = table.targetFps): ResolutionProfile {
  const min = table.solver.minimum.preset;
  const base = presetProfile(table, min, []);
  const levels = Object.fromEntries(settings.map(({ setting }) => [setting.id, setting.apply === 'rebuild' ? (applied.levels[setting.id] ?? 'ultra') : min]));
  return { ...base, targetFps, levels };
}

async function cpuIn(s: Session, host: CalibrationHost, table: QualityTable, opts: CalibrationOptions, applied: ResolutionProfile, step: number): Promise<{ score: number | null; cpu: CalibrationResult['cpu'] }> {
  // The frame time: the confirmation shot as the game draws it (no attribution), at the fixed profile, as the
  // BEST of several warm windows' p95 (decision 9: what another program does to one window is not this machine).
  const frame = await s.fly('cpu', step, shotOf(table, table.confirm.shot), cpuFrameProfile(table, s.settings, applied, s.targetFps), { attribution: false, settleS: table.probe.settleS, measureS: table.calibration.cpuMeasureS, fewOk: () => true, cpuWindows: table.calibration.cpuWindows });
  const probesMs: number[] = [];
  for (let i = 0; i < table.calibration.cpuProbes; i++) probesMs.push(await host.cpuProbe());
  const simMs = bestProbe(probesMs);
  const frameP95Ms = frame.cpuP95;
  if (!(Number.isFinite(simMs) && simMs > 0 && Number.isFinite(frameP95Ms) && frameP95Ms > 0)) return { score: null, cpu: null };
  return { score: cpuScoreOf({ frameP95Ms, simMs }, opts.cpuReference), cpu: { frameP95Ms, simMs, probesMs } };
}

/** The run in flight on a host: a calibration can be joined, a probe or a CPU measurement cannot. */
const inFlight = new WeakMap<CalibrationHost, { calibration: Promise<CalibrationResult> | null }>();

/**
 * One run at a time per host (review 2, finding 4), alone among the pages of the origin (`opts.exclusive`),
 * and only while the shots' data is resident. `join`: a second calibration gets the first one's promise.
 */
function owned<T>(host: CalibrationHost, opts: CalibrationOptions, join: boolean, run: (renew: () => void) => Promise<T>): Promise<T> {
  const now = inFlight.get(host);
  if (now) return join && now.calibration ? (now.calibration as unknown as Promise<T>) : Promise.reject(new CalibrationBusy('running'));
  const entry: { calibration: Promise<CalibrationResult> | null } = { calibration: null };
  inFlight.set(host, entry);
  const promise = (async (): Promise<T> => {
    try {
      if (!host.resident()) throw new CalibrationNotReady();
      return await exclusively(opts.exclusive, run);
    } finally {
      inFlight.delete(host);
    }
  })();
  if (join) entry.calibration = promise as unknown as Promise<CalibrationResult>;
  return promise;
}

/**
 * Fly `body` on the canvas as it is; when the canvas changes under it, fly it again on the new size,
 * `canvas.restarts` times at most, then abort as 'resized'. `carry` collects what a later attempt says about
 * the earlier ones.
 */
async function onOneCanvas<T>(host: CalibrationHost, table: QualityTable, opts: CalibrationOptions, steps: number, renew: () => void, body: (s: Session, carry: readonly string[]) => Promise<T>): Promise<T> {
  const t0 = opts.now();
  const carry: string[] = [];
  for (let attempt = 0; ; attempt++) {
    const s = await session(host, table, opts, steps, t0, renew);
    try {
      return await body(s, carry);
    } catch (e) {
      if (!(e instanceof CanvasChanged)) throw e;
      if (attempt >= table.canvas.restarts) throw new CalibrationAborted('resized', `the window changed size during the ${e.label} shot, for the ${attempt + 1}${attempt === 0 ? 'st' : attempt === 1 ? 'nd' : attempt === 2 ? 'rd' : 'th'} time in this run`);
      s.report('waiting', 1, 'the window changed size · starting again');
      carry.length = 0;
      carry.push(`The window changed size during the ${e.label} shot (it was ${s.displayPx[0]} x ${s.displayPx[1]}): everything was flown again on the new size.`);
    }
  }
}

/** The one-second probe. Rejects with `CalibrationNotReady` / `CalibrationAborted` / `CalibrationBusy`; a lost device or a host error is the caller's (`runCalibration` turns it into 'failed'). */
export function runProbe(host: CalibrationHost, table: QualityTable, opts: CalibrationOptions): Promise<ProbeResult> {
  return owned(host, opts, false, (renew) => onOneCanvas(host, table, opts, 1, renew, (s) => probeIn(s, table, opts)));
}

/**
 * The CPU score alone, as a calibration ends with it (the frame time at the fixed profile, the simulation
 * probes): for a page that measures it apart (tests/browser/bench/cpu.perf.spec.ts). `applied` is the
 * profile in force; the host is left on the fixed profile (apply yours again).
 */
export function measureCpu(host: CalibrationHost, table: QualityTable, opts: CalibrationOptions, applied: ResolutionProfile): Promise<{ score: number | null; cpu: CalibrationResult['cpu'] }> {
  return owned(host, opts, false, (renew) => onOneCanvas(host, table, opts, 1, renew, (s) => cpuIn(s, host, table, opts, applied, 1)));
}

/**
 * The calibration. A second call while one is in flight on the same host returns THAT run's promise (the
 * same result object); it starts nothing and applies nothing. Rejects with `CalibrationNotReady`,
 * `CalibrationAborted` or `CalibrationBusy` (a probe in flight here, or another page of the game calibrating).
 */
export function runCalibration(host: CalibrationHost, table: QualityTable, opts: CalibrationOptions): Promise<CalibrationResult> {
  // The steps of the progress line: the probe, the shots, the confirmation, the processor.
  const steps = table.shots.length + 3;
  return owned(host, opts, true, (renew) => onOneCanvas(host, table, opts, steps, renew, (s, carry) => calibrateOn(s, carry, host, table, opts, steps)));
}

async function calibrateOn(s: Session, carry: readonly string[], host: CalibrationHost, table: QualityTable, opts: CalibrationOptions, steps: number): Promise<CalibrationResult> {
  const { settings, displayPx, budgetMs, limitMs, holdMs, holds, targetFps } = s;
  const notes: string[] = [...carry];
  const shots: ShotMeasurement[] = [];
  let model = declaredModel(settings, table.attribution);
  // A probe flown before this run stands only for the canvas it was flown on.
  let probe: ProbeResult | null = opts.probe && sameSize(opts.probe.displayPx, displayPx) ? opts.probe : null;
  if (opts.probe && !probe) notes.push(`The window changed size since the first look (it was ${opts.probe.displayPx[0]} x ${opts.probe.displayPx[1]}): the first look was flown again.`);
  const probeSummary = (): CalibrationResult['probe'] => (probe ? { seed: probe.seed, preset: probe.preset, start: probe.start, gpuP95: probe.measurement.gpuP95, frames: probe.measurement.frames, measurement: probe.measurement } : null);
  const noConfirm = { measuredP95: Number.NaN, budgetMs, holdMs, runs: 0, reused: false, steps: 0, held: false, resolved: 'none' as const };
  const failed = (why: string): CalibrationResult => {
    notes.push(`${why[0]!.toUpperCase()}${why.slice(1)}: the ${table.safePreset} preset is used.`);
    return { outcome: 'failed', profile: s.preset(table.safePreset), preset: table.safePreset, displayPx, predicted: {}, predictedWorstMs: Number.NaN, limitMs, probe: probeSummary(), shots, confirm: noConfirm, model, belowMinimum: null, cpuScore: null, cpu: null, notes, wallMs: opts.now() - s.t0 };
  };
  const cpu = (applied: ResolutionProfile): Promise<{ score: number | null; cpu: CalibrationResult['cpu'] }> => cpuIn(s, host, table, opts, applied, steps);
  const stillLoading = (): void => {
    for (const label of s.notIdle) notes.push(`The scene was still loading when the ${label} shot was measured (the wait ended at its ${table.calibration.idleWaitS} s bound).`);
  };

  try {
    probe ??= await probeIn(s, table, opts);
    const min = table.solver.minimum;
    if (probe.belowMinimum) {
      notes.push(`At the ${min.preset} preset the lift-off takes about ${probe.belowMinimum.frameMs.toFixed(0)} ms of GPU time per frame; the minimum is ${min.frameMs} ms.`);
      const c = await cpu(probe.profile);
      stillLoading();
      s.report('done', steps, 'done');
      return { outcome: 'belowMinimum', profile: probe.profile, preset: probe.preset, displayPx, predicted: { [probe.measurement.shotId]: probe.predictedMs }, predictedWorstMs: probe.predictedMs, limitMs, probe: probeSummary(), shots: [probe.measurement], confirm: noConfirm, model, belowMinimum: probe.belowMinimum, cpuScore: c.score, cpu: c.cpu, notes, wallMs: opts.now() - s.t0 };
    }

    // The shots, at the preset the probe says this machine can fly them at.
    const start = s.preset(probe.start);
    for (const [i, shot] of table.shots.entries()) shots.push(await s.fly('shot', i + 2, shot, start, { attribution: true, settleS: shot.settleS, measureS: shot.measureS }));
    const confirmDef = shotOf(table, table.confirm.shot);
    const confirmAt = (p: ResolutionProfile): Promise<ShotMeasurement> => s.fly('confirm', steps - 1, confirmDef, p, { attribution: true, settleS: confirmDef.settleS, measureS: table.confirm.measureS });
    const input = (): SolveInput => ({ table, settings, shots, displayPx, targetFps, model });
    let profile: ResolutionProfile;
    let last: ShotMeasurement;
    let runs = 0;
    let reused = false;
    let down = 0;
    /** The profile the shots flew at IS this one on this display: the lift-off shot is its measurement. */
    const flownAt = (p: ResolutionProfile): boolean => profilePixels(p, displayPx) === profilePixels(start, displayPx) && settings.every(({ setting }) => (p.levels[setting.id] ?? 'ultra') === (start.levels[setting.id] ?? 'ultra'));
    const measuredFirst = (): ShotMeasurement => shots.find((m) => m.shotId === confirmDef.id)!;
    let resolved: CalibrationResult['confirm']['resolved'] = 'none';

    if (!shots.every((m) => m.perPass)) {
      // No timestamp queries: whole presets, each measured at most once, from the probe's start preset: up
      // while they hold the solver's limit, down while they do not hold.
      notes.push('This browser gives no per-pass GPU timings: the presets were measured whole.');
      const order = PRESET_NAMES;
      let i = order.indexOf(probe.start);
      profile = s.preset(order[i]!);
      // The shots flew at this preset: the lift-off shot is its measurement.
      last = measuredFirst();
      reused = true;
      if (last.gpuP95 <= limitMs) {
        while (i + 1 < order.length) {
          const higher = s.preset(order[i + 1]!);
          const m = await confirmAt(higher);
          runs++;
          if (m.gpuP95 > limitMs) break;
          i++;
          profile = higher;
          last = m;
          reused = false;
          resolved = 'up';
        }
      } else {
        while (!holds(last) && i > 0) {
          i--;
          down++;
          profile = s.preset(order[i]!);
          last = await confirmAt(profile);
          reused = false;
          runs++;
        }
      }
    } else {
      const first = solve(input());
      if (first.overBudget) notes.push('The first solution was over the frame budget at the lowest settings (as predicted from the shots).');
      const exemptNote = (ids: readonly string[], predicted: Record<string, number>): void => {
        for (const id of ids) notes.push(`The ${shotOf(table, id).label} view is over the budget at its minimum resolution (${predicted[id]!.toFixed(1)} ms predicted): it did not hold the other views down.`);
      };
      profile = first.profile;
      const firstShot = measuredFirst();
      if (flownAt(profile)) {
        last = firstShot;
        reused = true;
      } else {
        last = await confirmAt(profile);
        runs++;
      }
      // This machine's own exponents, from the confirmation shot at two resolutions (nothing to refit when
      // it was flown once); the confirmation is from now on the measurement of that shot (the nearest to the answer).
      const replace = (m: ShotMeasurement): void => void shots.splice(shots.findIndex((x) => x.shotId === confirmDef.id), 1, m);
      const learn = (m: ShotMeasurement): void => {
        model = refitModel(model, firstShot, m, settings);
        replace(m);
      };
      learn(last);
      let again = solve(input());
      exemptNote(again.overBudget ? [] : again.exempt, again.predicted);
      if (!holds(last)) {
        // The model was optimistic: the governor would not hold this profile. The profile re-solved from the
        // newest measurement if it is lower, else one step down; confirmed; and again while it does not hold.
        while (down <= table.solver.confirmStepsMax) {
          const lower: ResolutionProfile | null = scoreOf(input(), again.profile) < scoreOf(input(), profile) ? again.profile : stepDown(input(), profile, last);
          if (!lower) break;
          profile = lower;
          down++;
          resolved = 'down';
          last = await confirmAt(profile);
          reused = false;
          runs++;
          learn(last);
          if (holds(last)) break;
          again = solve(input());
        }
      } else if (!again.overBudget && scoreOf(input(), again.profile) > scoreOf(input(), profile)) {
        // The model was pessimistic: once upward, confirmed; the first profile stands if the higher one does not hold.
        const m = await confirmAt(again.profile);
        runs++;
        if (holds(m)) {
          profile = again.profile;
          last = m;
          reused = false;
          replace(m);
          resolved = 'up';
        } else {
          resolved = 'upRejected';
        }
      }
    }

    const final = input();
    const predicted: Record<string, number> = {};
    let predictedWorstMs = 0;
    for (const m of shots) {
      const ms = predictShot(m, settings, profile, displayPx, model);
      predicted[m.shotId] = ms;
      predictedWorstMs = Math.max(predictedWorstMs, ms);
    }
    // Below the minimum: the minimum preset over the minimum frame time in the confirmation shot.
    const isMin = presetOf(final, profile) === min.preset;
    const atMinimum = isMin || !last.perPass ? last.gpuP95 : predictShot(last, settings, s.preset(min.preset), displayPx, model);
    const belowMinimum = (isMin || last.perPass) && atMinimum > min.frameMs ? { preset: min.preset, frameMs: atMinimum, limitMs: min.frameMs } : null;
    if (belowMinimum) notes.push(`At the ${min.preset} preset the lift-off takes ${atMinimum.toFixed(1)} ms of GPU time per frame; the minimum is ${min.frameMs} ms.`);
    if (model.refit.length > 0) notes.push(`Cost model refit on this GPU for: ${model.refit.join(', ')}.`);
    const held = holds(last);
    if (!held) notes.push(`The confirmation read ${last.gpuP95.toFixed(1)} ms; the frame-rate governor holds ${holdMs.toFixed(1)} ms: it will lower the detail and the resolution in heavy scenes.`);
    const c = await cpu(profile);
    stillLoading();
    s.report('done', steps, 'done');
    const pixels = profilePixels(profile, displayPx);
    if (pixels < displayPx[0] * displayPx[1]) notes.push(`Internal resolution ${(pixels / 1e6).toFixed(2)} MP.`);
    // The governor restores by the model this calibration ended with: the frame's pixel exponent of the
    // confirmation shot at the chosen profile (the exterior view that binds), on this machine.
    profile = { ...profile, governor: governorRule(table, Math.round(frameExponent(last, settings, profile, displayPx, model) * 1000) / 1000) };
    return {
      outcome: 'calibrated',
      profile,
      preset: presetOf(final, profile) ?? 'custom',
      displayPx,
      predicted,
      predictedWorstMs,
      limitMs,
      probe: probeSummary(),
      shots,
      confirm: { measuredP95: last.gpuP95, budgetMs, holdMs, runs, reused, steps: down, held, resolved },
      model,
      belowMinimum,
      cpuScore: c.score,
      cpu: c.cpu,
      notes,
      wallMs: opts.now() - s.t0,
    };
  } catch (e) {
    if (e instanceof ShotFailed) return failed(e.message);
    throw e;
  }
}

/**
 * A result that may be stored as a calibration and whose CPU score may be sent: it says 'calibrated', every
 * shot and the confirmation are measurements (frames, finite positive times), it names the canvas it was
 * solved for, and its profile is one the renderer takes. The store asks this before it writes (boot.ts),
 * whatever the host handed it.
 */
export function measuredResult(result: CalibrationResult, table: QualityTable): boolean {
  if (result.outcome !== 'calibrated') return false;
  if (result.shots.length !== table.shots.length) return false;
  for (const [i, m] of result.shots.entries()) {
    const def = table.shots[i]!;
    if (m.shotId !== def.id) return false;
    const measureS = def.id === table.confirm.shot ? Math.min(def.measureS, table.confirm.measureS) : def.measureS;
    if (!validMeasurement(m, Math.max(3, Math.ceil(table.calibration.minFps * measureS)))) return false;
  }
  const d = result.displayPx;
  if (!(Array.isArray(d) && d.length === 2 && d.every((x) => Number.isInteger(x) && x > 0))) return false;
  return Number.isFinite(result.confirm.measuredP95) && result.confirm.measuredP95 > 0 && (result.confirm.runs >= 1 || result.confirm.reused);
}
