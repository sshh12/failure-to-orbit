/**
 * The graphics side of the first minute (ARCHITECTURE 23, 24, 29.2), for the app shell: which profile the
 * renderer starts on, whether a calibration is due or offered, and what is stored after a measurement or a
 * change on the settings screen.
 *
 *  - `?safe=1`: the safe preset, nothing read and no calibration offered (the recovery after a crash).
 *  - A stored record for this adapter: ITS profile, always (the player's own choices included), whatever
 *    the browser version, the display or the benchmark version; `stale` says why the calibration should be
 *    offered again (store.ts `staleNow`), and the floor prompt when the governor sat at the floor in the
 *    last sessions.
 *  - Nothing stored: the seed preset of the adapter class hint; the calibration is due at the first Play
 *    (or from Settings) and starts only when the shots' data is resident. Its first second is the probe,
 *    which is not skippable: a player who skips the rest is stored on the probe's preset (`storeProbe`),
 *    never on the class hint's.
 *
 * NOTHING THAT WAS NOT MEASURED IS STORED AS A MEASUREMENT: `storeCalibration` refuses a result that is not
 * `measuredResult` (calibration.ts); an aborted calibration has no result at all; a failed one is stored as
 * 'failed' with no shots and no CPU score, so it is not run again in a loop and is offered from Settings.
 *
 * A RECORD IS SOLVED FOR A CANVAS (review 2, finding 1). "Native" in a record means native of the canvas it
 * was measured on (`canvasPx`). `fitToCanvas` (and `startGraphics` when it is told the canvas): a record
 * applied to a canvas with more than `canvas.regrow` times those pixels is SOLVED AGAIN from its stored shots
 * and cost model for the new pixel count, at once and without a flight; the record is rewritten with the new
 * canvas and the player's own choices go on top as always. The shots answer for at most `canvas.extrapolate`
 * times the pixels they were measured at: where the answer would lie beyond that, it stops there (a profile
 * the shots do answer for) and the calibration is stale as 'canvas' and offered. A record is never re-solved
 * for a SMALLER canvas: it holds there, and the window may grow again.
 *
 * THE STORE TRUSTS NOTHING IT IS HANDED (review 2, finding 7). Every record read here is put on the table's
 * own lines (its resolution minima, its governor rule, no cap under its lowest) before it is used; a change
 * on the settings screen is applied to the record IN THE STORAGE, not to the one the screen was holding; a
 * skipped calibration never replaces a full one; a failed run never replaces a measurement.
 */
import type { RegisteredSetting, ResolutionProfile } from '@/render/core/quality';
import { measuredResult, probeDecision, sameProfile, type CalibrationResult, type ProbeResult } from './calibration';
import { declaredModel, frameExponent, predictShot, type ShotMeasurement } from './costModel';
import { solve } from './solver';
import { applyOverrides, overridesOf, readGraphics, staleNow, wantsFloorPrompt, writeGraphics, type GraphicsOverrides, type KeyValueStore, type StaleReason, type StoredContext, type StoredGraphics } from './store';
import { governorRule, presetProfile, seedPreset, type AdapterClass, type PresetName, type QualityTable } from './table';

export interface GraphicsBootInput {
  table: QualityTable;
  /** The adapter's key, from the gate's report (`window.__ftoGate.report.fingerprint`). */
  adapterKey: string;
  /** What tells this adapter from another of the same key (`window.__ftoGate.traits`); absent or null when unknown. */
  adapterTraits?: string | null;
  adapterClass: AdapterClass;
  /** The browser and the display a calibration made now is measured under (`window.__ftoGate.context`); null when unknown. */
  context: StoredContext | null;
  safe: boolean;
  storage: KeyValueStore | null;
  /** The settings the renderer's features declare. */
  settingIds: readonly string[];
  /** The preset a profile is on this display (`presetOf` of solver.ts bound to the display), for a profile with the player's choices on it. */
  presetOf(profile: ResolutionProfile): PresetName | null;
  /**
   * The canvas the profile is applied to (device pixels, at its settled size) and the renderer's declared
   * settings: with them a stored record is fitted to the canvas before it is returned. Without them nothing
   * is re-solved (a caller that has no canvas yet calls `fitToCanvas` when it has).
   */
  canvas?: { settings: readonly RegisteredSetting[]; displayPx: readonly [number, number] };
}

export interface GraphicsBoot {
  profile: ResolutionProfile;
  preset: PresetName | 'custom';
  stored: StoredGraphics | null;
  /** 'firstRun': nothing is stored for this adapter, the pre-flight check runs at the first Play. 'safe': suppressed by ?safe=1. */
  calibrationDue: 'none' | 'firstRun' | 'safe';
  /** Why the calibration should be OFFERED again (never forced); empty when the stored one is current. */
  stale: StaleReason[];
  /** "Your settings may be too high · Recalibrate?" */
  floorPrompt: boolean;
}

/** A profile on the table's own lines: its resolution minima and governor rule (the machine's pixel exponent kept), no cap under its lowest. */
function onTable(table: QualityTable, p: ResolutionProfile): ResolutionProfile {
  const e = p.governor?.pixelExponent;
  return {
    ...p,
    pixelCap: Math.max(table.solver.pixelCaps[0]!, p.pixelCap),
    renderScaleMin: table.resolution.floorOfCap,
    pixelFloor: table.resolution.floorPixels,
    interiorPixelMin: table.resolution.interiorPixels,
    governor: governorRule(table, typeof e === 'number' && e >= 0 && e <= 1.5 ? e : undefined),
  };
}

/** The stored record of this adapter on the table's lines (a record written under another table's numbers runs under today's). */
function stored(input: GraphicsBootInput): StoredGraphics | null {
  const rec = readGraphics(input.storage, input.adapterKey, input.adapterTraits);
  if (!rec) return null;
  const base = onTable(input.table, rec.base.profile);
  return { ...rec, base: { ...rec.base, profile: base }, profile: onTable(input.table, rec.profile) };
}

const pixelsOf = (c: readonly [number, number]): number => c[0] * c[1];

/**
 * The record of this adapter, fitted to the canvas it is applied to (`input.canvas`): unchanged when the
 * canvas is not more than `canvas.regrow` times the pixels the record was solved for (or nothing was
 * measured); otherwise solved again from the stored shots, rewritten and returned. Call it at the start
 * (`startGraphics` does) and whenever the canvas has settled on a new size; apply the returned `profile`.
 */
export function fitToCanvas(input: GraphicsBootInput): StoredGraphics | null {
  const rec = stored(input);
  const c = input.canvas;
  if (!rec || !c || !rec.canvasPx || rec.shots.length === 0 || (rec.origin !== 'calibration' && rec.origin !== 'probe')) return rec;
  if (!(pixelsOf(c.displayPx) > input.table.canvas.regrow * pixelsOf(rec.canvasPx))) return rec;
  const { table } = input;
  const targetFps = rec.base.profile.targetFps;
  const model = rec.model ?? declaredModel(c.settings, table.attribution);
  // The shots' reach: the least pixel count an exterior shot was measured at, times canvas.extrapolate.
  const exterior = rec.shots.filter((m) => !m.interior);
  const reach = table.canvas.extrapolate * Math.min(...(exterior.length > 0 ? exterior : rec.shots).map((m) => m.pixels));
  const displayPx: [number, number] = [c.displayPx[0], c.displayPx[1]];
  let base: StoredGraphics['base'];
  let predicted: number;
  let complete: boolean;
  if (rec.origin === 'probe') {
    const d = probeDecision(table, c.settings, rec.shots[0]!, displayPx, targetFps, model, reach);
    base = { profile: { ...presetProfile(table, d.preset, input.settingIds), targetFps }, preset: d.preset };
    predicted = d.predictedMs;
    complete = !d.capped;
  } else {
    const r = solve({ table, settings: c.settings, shots: rec.shots, displayPx, targetFps, model, maxPixels: reach });
    const binding = rec.shots.find((m) => m.shotId === table.confirm.shot) ?? rec.shots[0]!;
    base = { profile: { ...r.profile, governor: governorRule(table, Math.round(frameExponent(binding, c.settings, r.profile, displayPx, model) * 1000) / 1000) }, preset: r.preset };
    predicted = r.worstMs;
    complete = !r.capped;
  }
  const profile = applyOverrides(base.profile, rec.overrides);
  const changed = hasOverrides(rec.overrides);
  const fitted: StoredGraphics = { ...rec, base, profile, preset: changed ? (input.presetOf(profile) ?? 'custom') : base.preset, predictedGpuMs: changed || !Number.isFinite(predicted) ? null : predicted, canvasPx: displayPx, canvasSolve: complete ? 'resolved' : 'beyond' };
  writeGraphics(input.storage, fitted, { table });
  return fitted;
}

export function startGraphics(input: GraphicsBootInput): GraphicsBoot {
  const { table } = input;
  if (input.safe) return { profile: presetProfile(table, table.safePreset, input.settingIds), preset: table.safePreset, stored: null, calibrationDue: 'safe', stale: [], floorPrompt: false };
  const rec = fitToCanvas(input);
  // A record that holds only the player's choices over the seed preset (nothing was ever measured) leaves the first run due.
  if (rec) return { profile: rec.profile, preset: rec.preset, stored: rec, calibrationDue: rec.origin === 'seed' ? 'firstRun' : 'none', stale: staleNow(rec, table.benchVersion, input.context, input.adapterTraits), floorPrompt: wantsFloorPrompt(rec) };
  const seed = seedPreset(table, input.adapterClass, false);
  return { profile: presetProfile(table, seed, input.settingIds), preset: seed, stored: null, calibrationDue: 'firstRun', stale: [], floorPrompt: false };
}

const NO_OVERRIDES: GraphicsOverrides = { levels: {} };
const hasOverrides = (o: GraphicsOverrides): boolean => Object.keys(o.levels).length > 0 || o.pixelCap !== undefined || o.targetFps !== undefined;
/** A shot as it is stored: a main-thread time that was not measured is 0, not a value JSON cannot hold. */
const storable = (m: ShotMeasurement): ShotMeasurement => ({ ...m, cpuP95: Number.isFinite(m.cpuP95) && m.cpuP95 >= 0 ? m.cpuP95 : 0 });

function record(input: GraphicsBootInput, previous: StoredGraphics | null, r: Pick<StoredGraphics, 'origin' | 'measuredAt' | 'shots' | 'cpuScore' | 'base' | 'predictedGpuMs' | 'runMs' | 'model' | 'canvasPx' | 'canvasSolve' | 'probe'>): StoredGraphics {
  // The player's own choices survive every new measurement: they are applied on top of the new base.
  const overrides = previous ? previous.overrides : NO_OVERRIDES;
  const base = { ...r.base, profile: onTable(input.table, r.base.profile) };
  const profile = applyOverrides(base.profile, overrides);
  const changed = hasOverrides(overrides);
  const rec: StoredGraphics = {
    adapterKey: input.adapterKey,
    adapterTraits: input.adapterTraits ?? null,
    benchVersion: input.table.benchVersion,
    context: input.context,
    ...r,
    shots: r.shots.map(storable),
    probe: r.probe ? storable(r.probe) : null,
    base,
    overrides,
    profile,
    preset: changed ? (input.presetOf(profile) ?? 'custom') : r.base.preset,
    // A prediction is of the base profile: with the player's choices on top it is the settings screen's to recompute.
    predictedGpuMs: changed ? null : r.predictedGpuMs,
    floorShares: [],
    probeDrift: null,
  };
  // A measurement made now replaces whatever is stored for this adapter.
  writeGraphics(input.storage, rec, { table: input.table, measuredNow: true });
  // Measured on one canvas and applied to another (a resize since the run's last flight): fitted at once.
  return input.canvas ? (fitToCanvas(input) ?? rec) : rec;
}

const canvasOf = (px: readonly [number, number] | undefined): [number, number] | null => (px && Number.isInteger(px[0]) && Number.isInteger(px[1]) && px[0] > 0 && px[1] > 0 ? [px[0], px[1]] : null);

/**
 * Store a calibration's outcome for this adapter and return the record (its `profile` is what to apply: the
 * result with the player's earlier choices on top). A 'calibrated' result must be `measuredResult`, or this
 * throws and nothing is written; 'belowMinimum' stores the probe's preset; 'failed' the safe preset, unless
 * a MEASUREMENT is stored already, which a failed run does not replace (that record is returned).
 */
export function storeCalibration(input: GraphicsBootInput, result: CalibrationResult, wallMs: number): StoredGraphics {
  const previous = stored(input);
  const base = { profile: result.profile, preset: result.preset };
  if (result.outcome === 'failed') {
    if (previous && (previous.origin === 'calibration' || previous.origin === 'probe')) return previous;
    return record(input, previous, { origin: 'failed', measuredAt: null, shots: [], cpuScore: null, base, predictedGpuMs: null, runMs: null, model: null, canvasPx: null, canvasSolve: null, probe: null });
  }
  if (result.outcome === 'calibrated' && !measuredResult(result, input.table)) throw new Error('graphics store: the calibration result holds a shot that measured nothing; it is not stored');
  const cpuScore = result.cpuScore !== null && Number.isFinite(result.cpuScore) && result.cpuScore > 0 ? result.cpuScore : null;
  // The run's own duration and the cost model it ended with travel with the record (request shell-menu-7).
  const runMs = Number.isFinite(result.wallMs) && result.wallMs >= 0 ? result.wallMs : null;
  const canvasPx = canvasOf(result.displayPx);
  return record(input, previous, {
    origin: result.outcome === 'calibrated' ? 'calibration' : 'probe',
    measuredAt: wallMs,
    shots: result.shots,
    cpuScore,
    base,
    predictedGpuMs: Number.isFinite(result.predictedWorstMs) ? result.predictedWorstMs : null,
    runMs,
    model: result.outcome === 'calibrated' ? result.model : null,
    canvasPx,
    canvasSolve: canvasPx ? 'measured' : null,
    probe: result.probe?.measurement ?? null,
  });
}

/**
 * The player skipped the calibration after its probe: the probe's preset is stored, and the calibration
 * stays offered ('notCalibrated'). A FULL CALIBRATION that is stored already is never replaced by a probe
 * (a skipped re-run): that record is returned as it is, and stays as stale as it was.
 */
export function storeProbe(input: GraphicsBootInput, probe: ProbeResult, wallMs: number): StoredGraphics {
  const previous = stored(input);
  if (previous && previous.origin === 'calibration') return input.canvas ? (fitToCanvas(input) ?? previous) : previous;
  const canvasPx = canvasOf(probe.displayPx);
  return record(input, previous, { origin: 'probe', measuredAt: wallMs, shots: [probe.measurement], cpuScore: null, base: { profile: probe.profile, preset: probe.preset }, predictedGpuMs: Number.isFinite(probe.predictedMs) ? probe.predictedMs : null, runMs: Number.isFinite(probe.wallMs) && probe.wallMs >= 0 ? probe.wallMs : null, model: null, canvasPx, canvasSolve: canvasPx ? 'measured' : null, probe: probe.measurement });
}

/**
 * A change on the settings screen: `profile` is what the player now wants, and `base` the record the screen
 * was showing (null: none). What `profile` changes against THAT record's base is the player's own choices;
 * they are put on the record that is IN THE STORAGE now (a newer calibration made meanwhile, in this tab or
 * another, is kept with its shots and its date, and the choices go on top of it), and they survive every
 * later calibration. With nothing stored the seed preset of the class hint is the base. APPLY THE RETURNED
 * RECORD'S `profile`: it is `profile` unless a newer measurement lies under it.
 */
export function storeManual(input: GraphicsBootInput, base: StoredGraphics | null, profile: ResolutionProfile, predictedGpuMs: number | null): StoredGraphics {
  const seed = seedPreset(input.table, input.adapterClass, false);
  const seedProfile = presetProfile(input.table, seed, input.settingIds);
  const current = stored(input);
  const from: StoredGraphics = current ?? base ?? { adapterKey: input.adapterKey, adapterTraits: input.adapterTraits ?? null, origin: 'seed', benchVersion: input.table.benchVersion, context: input.context, measuredAt: null, shots: [], cpuScore: null, base: { profile: seedProfile, preset: seed }, overrides: NO_OVERRIDES, profile: seedProfile, preset: seed, predictedGpuMs: null, floorShares: [], runMs: null, model: null, canvasPx: null, canvasSolve: null, probe: null, probeDrift: null };
  // The player's choices as the screen saw them: against the base the screen was showing.
  const shown = base ? onTable(input.table, base.base.profile) : current ? current.base.profile : seedProfile;
  const overrides = overridesOf(shown, onTable(input.table, profile));
  const applied = applyOverrides(from.base.profile, overrides);
  // The prediction the screen made is of the profile it showed: under another base it is the screen's to make again.
  const same = sameProfile(shown, from.base.profile);
  const rec: StoredGraphics = { ...from, overrides, profile: applied, preset: input.presetOf(applied) ?? 'custom', predictedGpuMs: same && predictedGpuMs !== null && Number.isFinite(predictedGpuMs) && predictedGpuMs >= 0 ? predictedGpuMs : null };
  writeGraphics(input.storage, rec, { table: input.table });
  return rec;
}

/**
 * How far a one-second probe flown NOW is from the record's own probe (review 2, finding 5): the record's
 * probe carried to the profile and the canvas of today's by the record's cost model, and the factor
 * now / then of the two p95s. Null when the record holds no probe.
 */
export function probeDrift(table: QualityTable, settings: readonly RegisteredSetting[], rec: Pick<StoredGraphics, 'probe' | 'model'>, probe: ProbeResult): number | null {
  if (!rec.probe) return null;
  const ids = settings.map((s) => s.setting.id);
  const then = predictShot(rec.probe, settings, presetProfile(table, probe.seed, ids), probe.displayPx, rec.model ?? declaredModel(settings, table.attribution));
  const now = probe.measurement.gpuP95;
  return Number.isFinite(then) && then > 0 && Number.isFinite(now) && now > 0 ? now / then : null;
}

/**
 * A one-second probe was flown on a machine that has a stored record (the app flies one when it applies a
 * record: the hand-off says when): the record is marked when the probe reads more than `probe.disagree`
 * away from the record's own, either way, and unmarked when it agrees. A marked record is stale as
 * 'adapter' (the same key, another GPU: a laptop's second adapter, a card swapped within a family) and the
 * calibration is offered; what is applied does not change. Returns the record and the factor (null: nothing
 * to compare).
 */
export function storeProbeCheck(input: GraphicsBootInput, settings: readonly RegisteredSetting[], probe: ProbeResult): { record: StoredGraphics | null; ratio: number | null; disagrees: boolean } {
  const rec = stored(input);
  if (!rec) return { record: null, ratio: null, disagrees: false };
  const ratio = probeDrift(input.table, settings, rec, probe);
  const disagrees = ratio !== null && (ratio > input.table.probe.disagree || ratio < 1 / input.table.probe.disagree);
  const next: StoredGraphics = { ...rec, probeDrift: disagrees ? ratio : null };
  if (next.probeDrift !== rec.probeDrift) writeGraphics(input.storage, next, { table: input.table });
  return { record: next, ratio, disagrees };
}
