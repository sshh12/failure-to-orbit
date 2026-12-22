/**
 * The graphics settings on this device (frontend-ux 9.6; user decision: settings stay on the device):
 * `localStorage['fto.graphics.v1']` holds one record per ADAPTER (the gate's `adapterKeyOf`, and beside it
 * the gate's `adapterTraitsOf`: see below), each with what was measured, the canvas it was solved for, the
 * profile it gave (`base`), the player's own choices on top of it (`overrides`), the profile applied
 * (`profile` = base + overrides) and the governor's record of the last sessions. Every access is wrapped: a
 * private window that refuses storage gives "nothing stored" and the game runs on the seed preset.
 *
 * THE PLAYER'S OWN CHOICE ALWAYS WINS AND IS NEVER LOST (lead decision 3, review finding 4):
 *  - the key is the adapter only; a new browser version, another window size, page zoom or another display
 *    never changes which record is read;
 *  - the game always starts on the stored `profile`;
 *  - a calibration made under another browser version, another display or another benchmark version is
 *    STALE (`staleReasons`): it is offered again, never forced, and nothing applied changes until the
 *    player runs it;
 *  - a new calibration replaces `base` and the measurements, and the overrides are applied on top again.
 *
 * ONE KEY CAN BE TWO ADAPTERS (review 2, finding 5): in a stock Chrome the key is vendor and architecture,
 * which a laptop's integrated and discrete part of one family share. Each record therefore also carries the
 * adapter's TRAITS (a digest of limits and features that WebGPU exposes without a permission) and the
 * one-second probe of its own run:
 *  - a record whose traits are today's is read first; otherwise the newest record of the key is read all the
 *    same (nothing of the player's is lost to a browser that changed a limit) and is STALE as 'adapter';
 *    a calibration made then is stored BESIDE the other one, so a machine with two such adapters keeps both;
 *  - where the traits are equal too, a one-second probe that reads more than `probe.disagree` away from the
 *    record's own probe marks the record stale as 'adapter' (boot.ts `storeProbeCheck`).
 *
 * THE STORE TRUSTS NOTHING IT IS HANDED (review 2, finding 7): a record is validated in depth before it is
 * read or written (`validRecord`: every shot a measurement, every number in its range), and a record that
 * was measured EARLIER than the one in the storage never replaces it (`writeGraphics`): a settings screen or
 * a second tab holding an old record cannot undo a newer calibration.
 */
import type { QualityLevelName } from '@/core/contracts/render';
import { NATIVE_PIXEL_CAP, QUALITY_LEVELS, validateProfile, type ResolutionProfile } from '@/render/core/quality';
import type { CostModel, ShotMeasurement } from './costModel';
import { PRESET_NAMES, type PresetName, type QualityTable } from './table';

export const GRAPHICS_STORE_KEY = 'fto.graphics.v1';
/** Records kept, the most recently written first. */
export const GRAPHICS_STORE_MAX = 4;
/** The floor prompt: sessions in a row, and the share of flight time at the floor in each. */
export const FLOOR_SESSIONS = 3;
export const FLOOR_SHARE = 0.3;
/** What a stored number may be at most: megapixels of a cap (the table's own range), a CPU score (100 is the reference machine), frames of a shot, milliseconds of a time. */
const MAX_PIXEL_CAP_MP = 40;
const MIN_PIXEL_CAP_MP = 0.1;
const MAX_CPU_SCORE = 10_000;
const MAX_FRAMES = 1_000_000;
const MAX_MS = 600_000;
const MAX_CANVAS_SIDE = 65_536;

/** What a calibration was measured under, beside the adapter (the gate's `contextOf`). */
export interface StoredContext {
  browser: string;
  displayBucket: number;
}

/** The player's own choices: what they set by hand on the settings screen, and nothing else. */
export interface GraphicsOverrides {
  levels: Record<string, QualityLevelName>;
  pixelCap?: number;
  targetFps?: number;
}

export interface StoredGraphics {
  /** The adapter's key (`CapabilityReport.fingerprint`). */
  adapterKey: string;
  /** What tells this adapter from another of the same key (the gate's `adapterTraitsOf`, `window.__ftoGate.traits`), as it was when the record was measured; null: unknown, or a record of before this member. */
  adapterTraits: string | null;
  /** Where `base` came from: a full calibration, the one-second probe alone (the rest was skipped), a calibration that failed (the safe preset), or the seed preset of the class hint (nothing measured). */
  origin: 'calibration' | 'probe' | 'failed' | 'seed';
  benchVersion: number;
  context: StoredContext | null;
  /** Wall time of the measurement (ms since the epoch); null for 'failed' and 'seed'. */
  measuredAt: number | null;
  shots: ShotMeasurement[];
  cpuScore: number | null;
  /** What the measurement (or the seed) gave, before the player's choices. */
  base: { profile: ResolutionProfile; preset: PresetName | 'custom' };
  overrides: GraphicsOverrides;
  /** The profile applied: `applyOverrides(base.profile, overrides)`. */
  profile: ResolutionProfile;
  preset: PresetName | 'custom';
  /** The calibration's predicted worst-shot GPU ms for `profile`; null without one. */
  predictedGpuMs: number | null;
  /** Share of each recent session's flight time the governor spent at the floor (newest last). */
  floorShares: number[];
  /**
   * How long the run that measured `base` took, ms (the calibration's own wall time, or the probe's): what a
   * settings screen says a re-run takes on THIS machine. Null for 'failed' and 'seed' (the table's
   * `calibration.nominalSeconds` stands in), and in a record written before this member existed.
   */
  runMs: number | null;
  /**
   * The cost model the calibration ended with (the exponents refit on this machine): `GraphicsSettings`
   * predicts with it, so the settings screen shows the same milliseconds after a reload as right after the
   * run. Null where no calibration made the record: the declared model is used.
   */
  model: CostModel | null;
  /**
   * The canvas `base` is solved for, device pixels (review 2, finding 1): "native" in `base.profile` means
   * native of THIS canvas. Null: nothing was measured, or a record of before this member.
   */
  canvasPx: [number, number] | null;
  /**
   * How `base` came to be the answer for `canvasPx`: 'measured' (the run was flown on it), 'resolved' (solved
   * again from the stored shots when the record was applied to a larger canvas: boot.ts `fitToCanvas`),
   * 'beyond' (solved again as far as the shots reach, `canvas.extrapolate`: the calibration is stale as
   * 'canvas' and offered). Null with `canvasPx` null.
   */
  canvasSolve: 'measured' | 'resolved' | 'beyond' | null;
  /** The one-second probe of the run that measured the record (null: none, or a record of before this member). */
  probe: ShotMeasurement | null;
  /**
   * Set when a one-second probe flown later on this record read more than `probe.disagree` away from
   * `probe` (the factor now / then, at the same profile and canvas): the record is stale as 'adapter'. Null:
   * no such probe, or it agreed.
   */
  probeDrift: number | null;
}

export type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

type Document = { records: StoredGraphics[] };

/** `base` with the player's choices on top. */
export function applyOverrides(base: ResolutionProfile, o: GraphicsOverrides): ResolutionProfile {
  return { ...base, pixelCap: o.pixelCap ?? base.pixelCap, targetFps: o.targetFps ?? base.targetFps, levels: { ...base.levels, ...o.levels } };
}

/** What `profile` changes against `base`: the player's choices when `profile` came from the settings screen. */
export function overridesOf(base: ResolutionProfile, profile: ResolutionProfile): GraphicsOverrides {
  const o: GraphicsOverrides = { levels: {} };
  for (const [id, level] of Object.entries(profile.levels)) if ((base.levels[id] ?? 'ultra') !== level) o.levels[id] = level;
  if (profile.pixelCap !== base.pixelCap) o.pixelCap = profile.pixelCap;
  if (profile.targetFps !== base.targetFps) o.targetFps = profile.targetFps;
  return o;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isPreset = (v: unknown): v is PresetName | 'custom' => v === 'custom' || PRESET_NAMES.includes(v as PresetName);
const isLevel = (v: unknown): v is QualityLevelName => QUALITY_LEVELS.includes(v as QualityLevelName);
const okCap = (v: unknown): boolean => v === NATIVE_PIXEL_CAP || finite(v, MIN_PIXEL_CAP_MP, MAX_PIXEL_CAP_MP);

/** A profile the renderer takes, with its numbers in the ranges the table's parser gives them; with a table: on the table's own lines. */
function okProfile(p: unknown, table?: QualityTable): p is ResolutionProfile {
  if (!isObject(p)) return false;
  try {
    validateProfile(p as unknown as ResolutionProfile);
  } catch {
    return false;
  }
  const x = p as unknown as ResolutionProfile;
  if (!okCap(x.pixelCap) || !finite(x.renderScaleMin, 0.1, 1)) return false;
  if (x.pixelFloor !== undefined && !finite(x.pixelFloor, 0, MAX_PIXEL_CAP_MP)) return false;
  if (x.interiorPixelMin !== undefined && !finite(x.interiorPixelMin, 0, MAX_PIXEL_CAP_MP)) return false;
  if (!table) return true;
  // Bound by the table (review 2, finding 7): no cap under its lowest, its resolution minima, its governor lines.
  if (x.pixelCap < table.solver.pixelCaps[0]! - 1e-9) return false;
  if (x.renderScaleMin !== table.resolution.floorOfCap || x.pixelFloor !== table.resolution.floorPixels || x.interiorPixelMin !== table.resolution.interiorPixels) return false;
  const g = x.governor;
  return g === undefined || (g.pressure === table.governor.pressure && g.share === table.solver.budgetShare && g.qualityExponent === table.governor.qualityExponent && finite(g.pixelExponent, 0, REFIT_EXPONENT_MAX));
}
/** The largest pixel exponent a refit gives (costModel.ts). */
const REFIT_EXPONENT_MAX = 1.5;

/** A shot's measurement as `measureShot` gives it for a shot that measured something. */
export function okMeasurement(m: unknown): m is ShotMeasurement {
  if (!isObject(m)) return false;
  if (typeof m['shotId'] !== 'string' || m['shotId'].length === 0 || typeof m['interior'] !== 'boolean' || typeof m['perPass'] !== 'boolean') return false;
  if (!finite(m['pixels'], 1, MAX_CANVAS_SIDE * MAX_CANVAS_SIDE) || !Number.isInteger(m['frames']) || !finite(m['frames'], 1, MAX_FRAMES)) return false;
  if (!finite(m['gpuP95'], Number.MIN_VALUE, MAX_MS) || !finite(m['gpuMean'], Number.MIN_VALUE, MAX_MS) || !finite(m['cpuP95'], 0, MAX_MS)) return false;
  if (!isObject(m['levels']) || !Object.values(m['levels']).every(isLevel)) return false;
  return isObject(m['groups']) && Object.values(m['groups']).every((v) => finite(v, 0, MAX_MS));
}

const okExponent = (e: unknown): boolean => finite(e, 0, 2);
/** A cost model as `refitModel` gives it: every exponent a number in 0..2, the refit groups named. */
function okModel(m: unknown): m is CostModel {
  if (!isObject(m)) return false;
  if (!isObject(m['exponents']) || !Object.values(m['exponents']).every(okExponent)) return false;
  return okExponent(m['fixedExponent']) && Array.isArray(m['refit']) && m['refit'].every((g) => typeof g === 'string');
}

const okCanvas = (c: unknown): boolean => Array.isArray(c) && c.length === 2 && c.every((x) => Number.isInteger(x) && finite(x, 1, MAX_CANVAS_SIDE));
const absentOrNull = (v: unknown): boolean => v === undefined || v === null;

/**
 * A record as this module writes it and as the renderer takes it: anything else in the storage is not used.
 * In depth: every shot and the probe are measurements, every number is in its range (no pixel cap of a
 * billionth of a megapixel, no CPU score of a billion), the canvas is a size. With a `table` the two profiles
 * are also on the table's lines (its lowest cap, its resolution minima, its governor rule): what boot.ts
 * asks of a record before it writes one. A record that passes never makes `GraphicsSettings` or the solver throw.
 */
export function validRecord(r: unknown, table?: QualityTable): r is StoredGraphics {
  if (!isObject(r)) return false;
  const x = r as Partial<StoredGraphics>;
  if (typeof x.adapterKey !== 'string' || x.adapterKey.length === 0) return false;
  if (!(absentOrNull(x.adapterTraits) || typeof x.adapterTraits === 'string')) return false;
  if (x.origin !== 'calibration' && x.origin !== 'probe' && x.origin !== 'failed' && x.origin !== 'seed') return false;
  if (!finite(x.benchVersion, 0, 1e9)) return false;
  if (!(x.measuredAt === null || finite(x.measuredAt, 0, 1e16))) return false;
  if (!(x.cpuScore === null || finite(x.cpuScore, Number.MIN_VALUE, MAX_CPU_SCORE))) return false;
  if (!(x.predictedGpuMs === null || finite(x.predictedGpuMs, 0, MAX_MS))) return false;
  if (!okProfile(x.profile, table) || !isPreset(x.preset)) return false;
  if (!isObject(x.base) || !okProfile(x.base.profile, table) || !isPreset(x.base.preset)) return false;
  const o = x.overrides;
  if (!isObject(o) || !isObject(o.levels) || !Object.values(o.levels).every(isLevel)) return false;
  if (o.pixelCap !== undefined && !okCap(o.pixelCap)) return false;
  if (o.targetFps !== undefined && !finite(o.targetFps, 20, 360)) return false;
  if (!(x.context === null || (isObject(x.context) && typeof x.context.browser === 'string' && finite(x.context.displayBucket, 0, 200)))) return false;
  if (!Array.isArray(x.shots) || !x.shots.every(okMeasurement)) return false;
  if (!Array.isArray(x.floorShares) || !x.floorShares.every((s) => finite(s, 0, 1))) return false;
  // The members added later: absent in an older record (read as null), validated when present.
  if (!(absentOrNull(x.runMs) || finite(x.runMs, 0, 1e9))) return false;
  if (!(absentOrNull(x.model) || okModel(x.model))) return false;
  if (!(absentOrNull(x.canvasPx) || okCanvas(x.canvasPx))) return false;
  if (!(absentOrNull(x.canvasSolve) || x.canvasSolve === 'measured' || x.canvasSolve === 'resolved' || x.canvasSolve === 'beyond')) return false;
  if (absentOrNull(x.canvasPx) !== absentOrNull(x.canvasSolve)) return false;
  if (!(absentOrNull(x.probe) || okMeasurement(x.probe))) return false;
  if (!(absentOrNull(x.probeDrift) || finite(x.probeDrift, Number.MIN_VALUE, 1e6))) return false;
  return true;
}

/** A valid record with the later members stated (an older record has none of them). */
const withLaterMembers = (r: StoredGraphics): StoredGraphics => ({ ...r, adapterTraits: r.adapterTraits ?? null, runMs: r.runMs ?? null, model: r.model ?? null, canvasPx: r.canvasPx ?? null, canvasSolve: r.canvasSolve ?? null, probe: r.probe ?? null, probeDrift: r.probeDrift ?? null });

function readAll(storage: KeyValueStore | null): Document {
  if (!storage) return { records: [] };
  try {
    const raw = storage.getItem(GRAPHICS_STORE_KEY);
    if (!raw) return { records: [] };
    const doc = JSON.parse(raw) as Partial<Document>;
    return { records: Array.isArray(doc.records) ? doc.records.filter((r) => validRecord(r)).map(withLaterMembers) : [] };
  } catch {
    return { records: [] };
  }
}

/** Two records are one adapter's: the same key, and the same traits where both state them. */
const sameAdapter = (a: Pick<StoredGraphics, 'adapterKey'> & Partial<Pick<StoredGraphics, 'adapterTraits'>>, key: string, traits: string | null | undefined): boolean => a.adapterKey === key && (absentOrNull(a.adapterTraits) || absentOrNull(traits) || a.adapterTraits === traits);

/**
 * The record of this adapter, or null (nothing stored, the storage refused, or what is stored is not valid).
 * With `traits` (the gate's `adapterTraitsOf`): the record measured under these traits when there is one;
 * otherwise the newest record of the key, which `staleReasons` then calls stale as 'adapter'.
 */
export function readGraphics(storage: KeyValueStore | null, adapterKey: string, traits?: string | null): StoredGraphics | null {
  const records = readAll(storage).records.filter((r) => r.adapterKey === adapterKey);
  return records.find((r) => sameAdapter(r, adapterKey, traits)) ?? records[0] ?? null;
}

/** Why a stored record's measurement no longer describes this machine as it is now: what the record and the gate's context say, and what the canvas and the adapter say (review 2). */
export type ContextStaleReason = 'notCalibrated' | 'benchVersion' | 'browser' | 'display';
export type StaleReason = ContextStaleReason | 'canvas' | 'adapter';

/**
 * Why the calibration should be OFFERED again (never forced; the stored profile stays applied):
 *  - 'notCalibrated': the record holds no full calibration (the player skipped after the probe, or it failed);
 *  - 'benchVersion': the benchmark changed since;
 *  - 'browser' / 'display': it was measured under another browser version or another display.
 * A shell may offer loudly for all but 'browser', which is a line on the settings screen. `staleNow` adds
 * the two reasons of review 2 (the canvas, the adapter); `startGraphics` gives them all.
 */
export function staleReasons(rec: StoredGraphics, benchVersion: number, context: StoredContext | null): ContextStaleReason[] {
  const out: ContextStaleReason[] = [];
  if (rec.origin !== 'calibration') out.push('notCalibrated');
  if (rec.benchVersion !== benchVersion) out.push('benchVersion');
  if (rec.origin === 'calibration' && rec.context && context) {
    if (rec.context.browser !== context.browser) out.push('browser');
    if (rec.context.displayBucket !== context.displayBucket) out.push('display');
  }
  return out;
}

/**
 * Every reason the calibration should be offered again: `staleReasons`, and
 *  - 'canvas': the record is applied to a canvas so much larger than the one it was measured on that its
 *    shots could not say what holds there (the profile in force is the highest they could answer for);
 *  - 'adapter': the adapter's traits today (`traits`: the gate's `adapterTraitsOf`) are not the record's, or
 *    a one-second probe disagreed with the record's own (`probeDrift`): the same key, another GPU.
 * Both are offered loudly.
 */
export function staleNow(rec: StoredGraphics, benchVersion: number, context: StoredContext | null, traits?: string | null): StaleReason[] {
  const out: StaleReason[] = staleReasons(rec, benchVersion, context);
  if (rec.canvasSolve === 'beyond') out.push('canvas');
  if ((rec.origin === 'calibration' || rec.origin === 'probe') && (!sameAdapter(rec, rec.adapterKey, traits) || !absentOrNull(rec.probeDrift))) out.push('adapter');
  return out;
}

const measuredOrder = (r: Pick<StoredGraphics, 'measuredAt'>): number => r.measuredAt ?? Number.NEGATIVE_INFINITY;

/**
 * Store a record (this adapter's replaced, moved to the front). False when the storage refused, the record
 * is not valid (with `table`: not on the table's lines either), or the storage holds a record of this
 * adapter that was MEASURED LATER than this one: an older record never replaces a newer measurement.
 * `measuredNow`: the record is a measurement made now (a calibration, a probe): it replaces whatever is there.
 */
export function writeGraphics(storage: KeyValueStore | null, rec: StoredGraphics, o: { table?: QualityTable; measuredNow?: boolean } = {}): boolean {
  if (!storage || !validRecord(rec, o.table)) return false;
  const doc = readAll(storage);
  const mine = (r: StoredGraphics): boolean => sameAdapter(r, rec.adapterKey, rec.adapterTraits);
  if (!o.measuredNow && doc.records.some((r) => mine(r) && measuredOrder(r) > measuredOrder(rec))) return false;
  const records = [rec, ...doc.records.filter((r) => !mine(r))].slice(0, GRAPHICS_STORE_MAX);
  try {
    storage.setItem(GRAPHICS_STORE_KEY, JSON.stringify({ records }));
    return true;
  } catch {
    return false;
  }
}

/** The record after a session whose governor sat AT THE FLOOR (render core `atFloor`) for `share` of the flight time. */
export function withFloorShare(rec: StoredGraphics, share: number): StoredGraphics {
  return { ...rec, floorShares: [...rec.floorShares, Math.max(0, Math.min(1, share))].slice(-FLOOR_SESSIONS) };
}

/** "Your settings may be too high · Recalibrate?": the last FLOOR_SESSIONS sessions were all at the floor for more than FLOOR_SHARE of the flight. */
export function wantsFloorPrompt(rec: StoredGraphics): boolean {
  return rec.floorShares.length >= FLOOR_SESSIONS && rec.floorShares.slice(-FLOOR_SESSIONS).every((s) => s > FLOOR_SHARE);
}

/**
 * The share of a session's flight time at the floor: feed it the governor's report once per frame
 * (`CoreRenderer.governorState().atFloor`: the quality scale and the render scale both at their minimum AND
 * the frame over its budget) with the frame's duration; `share()` goes into `withFloorShare` at the session's end.
 */
export class FloorMeter {
  private total = 0;
  private floor = 0;
  sample(dtS: number, atFloor: boolean): void {
    if (!(dtS > 0)) return;
    this.total += dtS;
    if (atFloor) this.floor += dtS;
  }
  share(): number {
    return this.total > 0 ? this.floor / this.total : 0;
  }
}
