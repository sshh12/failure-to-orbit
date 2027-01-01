/**
 * The game's graphics profile: what
 * the capability gate found is read from `window.__ftoGate`, the record of this adapter from `localStorage`
 * (src/bench `startGraphics`, fitted to the canvas at its settled size), the profile is applied through
 * `Renderer.setQuality` before the title, and the Settings screen's graphics page is capability-settings' own
 * model over this page's renderer (`GraphicsHost`: a change is applied at once, the scene behind the menu is
 * the live preview, and stored as the player's own choice).
 *
 * Also here, per the same list: the page says that it draws while it is visible (`announceDrawing`: a
 * calibration in another tab is refused meanwhile); a canvas that has grown past what the record was solved for
 * is solved again when it has settled (`fitToCanvas`); the share of the session spent at the governor's floor
 * is written to the record when the page goes (`FloorMeter`).
 *
 * MENU PATH ONLY. The direct path (`?scenario=`) draws at the renderer's defaults: its pages are the reference
 * images' and the budget's, which are stated without a profile. A page that pins the renderer for a measurement
 * (`&governor=off`, `&scale=`) takes no profile either.
 *
 * THE CALIBRATION (calibration.ts is its host over the game): `GraphicsHost.calibration.run` flies it - the
 * probe, the four shots, the solver's confirmation, the processor's score - stores the result under the adapter's
 * key (`storeCalibration`) and applies THE RECORD's profile; the shell shows its plate meanwhile and the result's
 * card after (Settings' "Run it", and `Shell.calibrate()` at the first Play: game.ts). A run that measured nothing
 * it could stand on (a hidden tab, a resized canvas, another tab drawing) stores nothing and puts the profile
 * that was in force back. While a run is in flight nothing else sets a profile (`apply` and `reset` refuse).
 * NOT BUILT (docs/handoff/app-integration-1.md says so): the probe alone with the offer to skip the rest, and the
 * probe check of a record made in another session (both need a plate of their own, which the shell does not have).
 */
import {
  announceDrawing,
  busyLine,
  CalibrationAborted,
  CalibrationBusy,
  CalibrationNotReady,
  fitToCanvas,
  FloorMeter,
  GraphicsSettings,
  parseQualityTable,
  presetOf,
  PRESET_NAMES,
  presetProfile,
  progressLine,
  readGraphics,
  runCalibration,
  sameProfile,
  seedPreset,
  staleNow,
  startGraphics,
  storeCalibration,
  storeManual,
  whenCanvasSettled,
  withFloorShare,
  writeGraphics,
  type CalibrationResult,
  type GraphicsBoot,
  type GraphicsBootInput,
  type GraphicsChange as ModelChange,
  type KeyValueStore,
  type QualityTable,
  type StoredGraphics,
} from '@/bench';
import type { QualityLevelName } from '@/core/contracts/render';
import type { GpuHandle } from '@/core/gpu/device';
import { adapterKeyOf, contextOf } from '@/gate/report';
import { coreOf, type CoreRenderer } from '@/render/core';
import type { ResolutionProfile } from '@/render/core/quality';
import type { GraphicsChange, GraphicsHost, GraphicsView } from '@/shell';
import { createCalibrationRunner, type CalibrationRunner, type CalibrationRunnerDeps } from './calibration';

/**
 * WHAT THE PROFILE'S START WAITS FOR THAT NEEDS NOTHING OF THE FEATURES, begun by the page as soon as its canvas
 * has its size (game.ts, right after the render core is made): the quality table, and the canvas's size once it
 * has stood for the table's settle time (half a second). Run c10 began both after the last feature's start and
 * waited 0.57 s there, in front of the first frame; begun beside the features' starts they are in when the
 * starts are. `from` and `settledAt` are the page's clock, ms (`settledAt` null until the size has settled).
 */
export interface PreparedGraphics {
  table: Promise<QualityTable>;
  displayPx: Promise<[number, number]>;
  from: number;
  settledAt: number | null;
}

const settleClock = { now: () => performance.now(), wait: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

export function prepareAppGraphics(canvas: HTMLCanvasElement): PreparedGraphics {
  const table = fetch('/defs/render/quality.json').then(async (res) => parseQualityTable(await res.json()));
  const prepared: PreparedGraphics = {
    table,
    // The final canvas size: a profile is solved for a canvas, and a record made for a smaller one is solved again inside `startGraphics`.
    displayPx: table.then((t) => whenCanvasSettled(() => [canvas.width, canvas.height], t.canvas, settleClock)).then((px) => {
      prepared.settledAt = performance.now();
      return px;
    }),
    from: performance.now(),
    settledAt: null,
  };
  // (Awaited by `startAppGraphics`, which reports a failure; until then neither may be an unhandled rejection.)
  prepared.table.catch(() => undefined);
  prepared.displayPx.catch(() => undefined);
  return prepared;
}

/** What there is to know of this adapter and its player, as the profile is solved from it. */
function bootInput(gpu: GpuHandle, renderer: CoreRenderer, table: QualityTable, storage: KeyValueStore | null, displayPx: [number, number]): GraphicsBootInput {
  const settings = coreOf(renderer.context).quality.settings();
  // What the gate found (the adapter's key, its traits, its class, the browser and the display, `?safe=1`). A page
  // that was loaded without the gate's script states the same from the device it has.
  const gate = window.__ftoGate;
  const { vendor, architecture, description } = gpu.report;
  return {
    table,
    adapterKey: gate?.report.fingerprint ?? adapterKeyOf({ vendor, architecture, description }),
    adapterTraits: gate && gate.traits !== '' ? gate.traits : null,
    adapterClass: gate?.report.adapterClass ?? gpu.adapterClass,
    context: gate?.context ?? contextOf({ browser: /Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent)?.[0]?.toLowerCase().replace('/', ' ') ?? 'unknown', displayPx: [window.screen.width * window.devicePixelRatio, window.screen.height * window.devicePixelRatio], dpr: window.devicePixelRatio }),
    safe: gate?.safe ?? false,
    storage,
    settingIds: settings.map((s) => s.setting.id),
    presetOf: (profile) => presetOf({ table, settings, displayPx }, profile),
    canvas: { settings, displayPx },
  };
}

/**
 * The levels this adapter will have, in force before the first feature starts, so that none builds what only another
 * level draws with. The canvas may still change its size: `startAppGraphics` solves the profile for the settled one,
 * and only that is stored.
 */
export async function foreseeAppGraphics({ gpu, canvas, renderer, prepared }: Pick<AppGraphicsDeps, 'gpu' | 'canvas' | 'renderer' | 'prepared'>): Promise<void> {
  const kept = pageStorage();
  const readOnly = kept && { getItem: (k: string) => kept.getItem(k), setItem: () => undefined };
  const { profile } = startGraphics(bootInput(gpu, renderer, await prepared.table, readOnly, [canvas.width, canvas.height]));
  await renderer.setQuality?.(profile);
}

export interface AppGraphicsDeps {
  gpu: GpuHandle;
  canvas: HTMLCanvasElement;
  renderer: CoreRenderer;
  /** The table and the settled canvas, asked for ahead (`prepareAppGraphics`). */
  prepared: PreparedGraphics;
  reportError(message: string): void;
  /** What the calibration's host needs of the game (calibration.ts): the definitions, the height authority, a session per shot, the page's tiles. */
  shots: Pick<CalibrationRunnerDeps, 'defs' | 'terrain' | 'makeSession' | 'tiles' | 'packs' | 'fetch'>;
  /** Why a calibration cannot be flown now, in the player's words (a flight is on); null when it can. */
  cannotCalibrate(): string | null;
}

/** What the last calibration of this page found (the test hook and the hand-off's numbers). */
export interface CalibrationSummary {
  outcome: CalibrationResult['outcome'] | 'interrupted';
  preset: string;
  notes: string[];
  wallMs: number | null;
  displayPx: [number, number] | null;
  probe: { seed: string; preset: string; start: string; gpuP95: number } | null;
  confirm: CalibrationResult['confirm'] | null;
  predictedWorstMs: number | null;
  limitMs: number | null;
  cpuScore: number | null;
  shots: { id: string; gpuP95: number; frames: number }[];
  /** The record as stored: where it came from, its preset, its pixel cap. */
  stored: { origin: string; preset: string; pixelCap: number } | null;
}

/** The calibration as the game and the specs see it. */
export interface AppCalibration {
  /** The host's shots (game.ts draws `runner.scene()` while one is flown). */
  readonly runner: CalibrationRunner;
  running(): boolean;
  last(): CalibrationSummary | null;
  /** The last run's progress, in the plate's words. */
  progress(): string[];
}

export interface AppGraphics {
  /** The Settings screen's graphics page. */
  readonly host: GraphicsHost;
  /** What the start found: the profile, its preset, the stored record, whether a calibration is due or stale. */
  readonly boot: GraphicsBoot;
  readonly calibration: AppCalibration;
  /** Draw with a preset's values without keeping them; null: with the player's own again. */
  trial(preset: string | null): Promise<void>;
  /** The profile the renderer has in force (read back from the render core; null before the first `setQuality`). */
  applied(): ResolutionProfile | null;
  /** The preset in force ('custom' after a change by hand) and where the record came from. */
  state(): { preset: string; origin: string; stale: readonly string[]; overrides: readonly string[]; calibrationDue: string; adapterKey: string };
  /** Once per presented frame: the share of the session at the governor's floor. */
  frame(realDt: number): void;
  dispose(): void;
}

const VENDOR_WORDS: Record<string, string> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', apple: 'Apple', qualcomm: 'Qualcomm', arm: 'Arm' };
const cap = (s: string): string => (s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** The adapter in words: its own description where the browser gives one, else the vendor and the architecture. */
export function adapterWords(report: { vendor: string; architecture: string; description: string }): string {
  if (report.description.trim() !== '') return report.description.trim();
  const vendor = VENDOR_WORDS[report.vendor.toLowerCase()] ?? cap(report.vendor);
  if (vendor === '' && report.architecture === '') return 'This graphics card';
  return report.architecture !== '' ? `${vendor} · ${cap(report.architecture)}` : vendor;
}

/** The page's storage; null where the browser refuses it (the profile is then the starting preset every time, and nothing is kept). */
function pageStorage(): KeyValueStore | null {
  try {
    const s = window.localStorage;
    return { getItem: (k) => s.getItem(k), setItem: (k, v) => s.setItem(k, v) };
  } catch {
    return null;
  }
}

export async function startAppGraphics(deps: AppGraphicsDeps): Promise<AppGraphics> {
  const { canvas, renderer } = deps;
  const quality = coreOf(renderer.context).quality;
  const meshes = coreOf(renderer.context).meshes;
  const table: QualityTable = await deps.prepared.table;
  const settings = (): ReturnType<typeof quality.settings> => quality.settings();
  const setQuality = (profile: ResolutionProfile): Promise<void> => {
    if (!renderer.setQuality) throw new Error('graphics: this renderer takes no quality profile');
    return renderer.setQuality(profile);
  };
  // The final canvas size first (asked for ahead: `prepareAppGraphics`).
  const clock = settleClock;
  let displayPx = await deps.prepared.displayPx;
  const storage = pageStorage();
  const input = (): GraphicsBootInput => bootInput(deps.gpu, renderer, table, storage, displayPx);

  const boot = startGraphics(input());
  let record: StoredGraphics | null = boot.stored;
  const seed = seedPreset(table, input().adapterClass, input().safe);
  // The model over a profile: from the record when there is one (its shots, its date and the cost model its
  // calibration ended with: the milliseconds after a reload are those of right after the run).
  const make = (profile: ResolutionProfile): GraphicsSettings => (record ? GraphicsSettings.fromRecord(table, settings(), displayPx, { ...record, profile }) : new GraphicsSettings(table, settings(), displayPx, profile));
  let gs = make(boot.profile);
  await setQuality(boot.profile);

  /** The shell's change in the model's own types: a preset the table does not have is refused here, a level or a cap by the model. */
  const modelChange = (c: GraphicsChange): ModelChange => {
    if ('preset' in c) {
      if (!(PRESET_NAMES as readonly string[]).includes(c.preset)) throw new Error(`graphics: no preset "${c.preset}"`);
      return { preset: c.preset as (typeof PRESET_NAMES)[number] };
    }
    return 'pixelCap' in c ? { pixelCap: c.pixelCap } : { settingId: c.settingId, level: c.level as QualityLevelName };
  };
  /** Store the model's profile as the player's own choice on the record that is in the storage NOW, and apply the record's profile. */
  const storeAndApply = async (): Promise<void> => {
    if (running) throw new Error('graphics: a calibration is in flight; nothing else sets a profile until it is over');
    record = storeManual(input(), record, gs.profile(), gs.model().estimate.gpuMs);
    await setQuality(record.profile);
  };

  // ------------------------------------------------------------------------------------- the calibration
  const runner = createCalibrationRunner({ ...deps.shots, table, canvas, gpu: deps.gpu, renderer });
  let running = false;
  let last: CalibrationSummary | null = null;
  let progress: string[] = [];
  const presetNow = (): string => gs.model().preset;
  const interrupted = (notes: string[]): { outcome: 'interrupted'; preset: string; notes: string[] } => {
    last = { outcome: 'interrupted', preset: presetNow(), notes, wallMs: null, displayPx: null, probe: null, confirm: null, predictedWorstMs: null, limitMs: null, cpuScore: null, shots: [], stored: null };
    return { outcome: 'interrupted', preset: presetNow(), notes };
  };
  const runCalibrationHere: NonNullable<GraphicsHost['calibration']['run']> = async (onProgress) => {
    if (running) return interrupted(['A calibration is already in flight.']);
    const refused = deps.cannotCalibrate();
    if (refused !== null) return interrupted([refused]);
    running = true;
    progress = [];
    const before = quality.profile();
    try {
      // The shots' data first (only when it is resident): whatever is still missing is streamed
      // now, under the plate's first line.
      if (!runner.resident()) {
        onProgress({ phase: 'waiting', index: 0, of: 0, label: 'the data of the short flights is arriving', elapsedS: 0 });
        await runner.warm();
        if (!runner.resident()) throw new CalibrationNotReady();
      }
      // The shots ask for the FULL maps alone (cold-start's word; `MeshSystem.setCoarseFirst`): their needs list
      // has brought them, so a reduced copy would be megabytes the full map replaces at once (the bench's own
      // calibration: 146.5 MB against its 150 MB line with this, 156.1 without). Back to coarse first behind
      // the last shot (`finally`, below).
      meshes.setCoarseFirst(false);
      const result = await runCalibration(runner.host, table, {
        now: () => performance.now(),
        cpuReference: table.cpuReference,
        seed,
        // One calibration at a time among the pages of the origin (the Web Locks API; a lease in the storage without it).
        exclusive: { locks: navigator.locks ?? null, storage: window.localStorage },
        onProgress: (p) => {
          progress.push(progressLine(p));
          onProgress(p);
        },
      });
      runner.end();
      record = storeCalibration(input(), result, Date.now());
      gs = make(record.profile);
      await setQuality(record.profile);
      last = {
        outcome: result.outcome,
        preset: record.preset,
        notes: [...result.notes],
        wallMs: result.wallMs,
        displayPx: result.displayPx,
        probe: result.probe ? { seed: result.probe.seed, preset: result.probe.preset, start: result.probe.start, gpuP95: result.probe.gpuP95 } : null,
        confirm: { ...result.confirm },
        predictedWorstMs: result.predictedWorstMs,
        limitMs: result.limitMs,
        cpuScore: result.cpuScore,
        shots: result.shots.map((s) => ({ id: s.shotId, gpuP95: s.gpuP95, frames: s.frames })),
        stored: { origin: record.origin, preset: record.preset, pixelCap: record.profile.pixelCap },
      };
      return { outcome: result.outcome, preset: record.preset, notes: result.notes };
    } catch (e) {
      runner.end();
      // Nothing was measured that could be stood on: nothing is stored, and the profile that was in force is back.
      if (before && !sameProfile(before, quality.profile())) await setQuality(before);
      if (e instanceof CalibrationAborted) return interrupted([e.message]);
      if (e instanceof CalibrationBusy) return interrupted([busyLine(e)]);
      if (e instanceof CalibrationNotReady) {
        const n = runner.needs();
        return interrupted([`The data of the short flights is not all here yet (${n.have} of ${n.total} files${n.failed.length > 0 ? `; ${n.failed.length} could not be read` : ''}). Run it again in a moment.`]);
      }
      throw e;
    } finally {
      meshes.setCoarseFirst(true);
      running = false;
    }
  };

  // A canvas that has grown (the window maximised, full screen, another monitor): once it has settled, the record
  // is fitted to it; nothing happens unless it has more than `table.canvas.regrow` times the pixels it was solved for.
  let refit = 0;
  const onResize = (): void => {
    const mine = ++refit;
    void whenCanvasSettled(() => [canvas.width, canvas.height], table.canvas, clock).then(async (px) => {
      if (mine !== refit || (px[0] === displayPx[0] && px[1] === displayPx[1])) return;
      displayPx = px;
      const fitted = fitToCanvas(input());
      if (!fitted) return;
      record = fitted;
      gs = make(fitted.profile);
      if (!sameProfile(fitted.profile, quality.profile())) await setQuality(fitted.profile);
    }, deps.reportError);
  };
  const resizeObserver = new ResizeObserver(onResize);
  resizeObserver.observe(canvas);

  // The page draws while it is visible: a calibration in another tab is refused meanwhile, and this tab's while another draws.
  let stopDrawing: (() => void) | null = document.visibilityState === 'visible' ? announceDrawing(navigator.locks) : null;
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') stopDrawing ??= announceDrawing(navigator.locks);
    else {
      stopDrawing?.();
      stopDrawing = null;
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  // The share of the session at the governor's floor goes to the record when the page goes (re-read first: a
  // copy held since the start is refused when a newer measurement was stored meanwhile).
  const meter = new FloorMeter();
  const onHide = (): void => {
    const { adapterKey, adapterTraits } = input();
    const now = readGraphics(storage, adapterKey, adapterTraits ?? null);
    if (now) writeGraphics(storage, withFloorShare(now, meter.share()), { table });
  };
  window.addEventListener('pagehide', onHide);

  const host: GraphicsHost = {
    view: (): GraphicsView => gs.model(),
    preview: (c) => gs.preview(modelChange(c)),
    presets: PRESET_NAMES,
    apply: async (c) => {
      const m = modelChange(c);
      if ('preset' in m) gs.setPreset(m.preset);
      else if ('pixelCap' in m) gs.setPixelCap(m.pixelCap);
      else if ('settingId' in m) gs.setLevel(m.settingId, m.level);
      await storeAndApply();
    },
    reset: async () => {
      gs = make(record ? record.base.profile : presetProfile(table, seed, settings().map((s) => s.setting.id)));
      await storeAndApply();
    },
    adapter: adapterWords(deps.gpu.report),
    origin: () => record?.origin ?? 'seed',
    stale: () => {
      const { context, adapterTraits } = input();
      return record ? staleNow(record, table.benchVersion, context, adapterTraits) : ['notCalibrated'];
    },
    overrides: () => (record ? [...Object.keys(record.overrides.levels), ...(record.overrides.pixelCap !== undefined ? ['pixelCap'] : [])] : []),
    calibration: {
      shots: table.shots.map((s) => s.label),
      get seconds() {
        return record?.runMs != null ? record.runMs / 1000 : table.calibration.nominalSeconds;
      },
      run: runCalibrationHere,
      unavailable: null,
    },
  };

  return {
    host,
    boot,
    calibration: {
      runner,
      running: () => running,
      last: () => (last ? structuredClone(last) : null),
      progress: () => [...progress],
    },
    async trial(preset) {
      if (running) throw new Error('a calibration is in flight');
      const wanted = preset === null ? gs.profile() : presetProfile(table, preset as (typeof PRESET_NAMES)[number], settings().map((s) => s.setting.id));
      const now = quality.profile();
      if (!now || !sameProfile(now, wanted)) await setQuality(wanted);
    },
    applied: () => quality.profile(),
    state: () => ({ preset: gs.model().preset, origin: host.origin(), stale: host.stale(), overrides: host.overrides(), calibrationDue: boot.calibrationDue, adapterKey: input().adapterKey }),
    frame(realDt) {
      // (A calibration's frames are not the session's: its shots pin the governor.)
      if (!running) meter.sample(realDt, renderer.governorState().atFloor);
    },
    dispose() {
      resizeObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      stopDrawing?.();
    },
  };
}
