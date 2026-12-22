/**
 * The shell lab's graphics settings (the Settings screen's `GraphicsHost`): capability-settings' own model
 * (`GraphicsSettings`, the store, the stale rule of src/bench) over this page's renderer. A change is applied with
 * `Renderer.setQuality` (the scene behind the menu is the live preview) and stored as the player's own choice.
 *
 * What this page stands in for, and says so:
 *  - THE RECORD. The game's start (`startGraphics` on the gate's report) reads the record of this adapter from
 *    `localStorage['fto.graphics.v1']`. This lab never reads or writes the game's record: its own is kept under
 *    `lab.shell.` + that key. With nothing stored there it starts from a RECORDED calibration of the reference
 *    machine (src/core/fakes/recordedCalibration.ts), so that the rows carry measured costs; `&graphics=fresh`
 *    starts with nothing measured (the seed preset of the adapter's class), `&graphics=display` and
 *    `&graphics=browser` as if the calibration had been made on another display or under another browser version.
 *  - THE CALIBRATION RUN. This page shows the menu alone: it has no real session to fly the four shots with (the
 *    app's `CalibrationHost` does: app-integration-1), so `run` is null and the screen says why.
 *    `&calibration=scripted` plays a run's progress for the screen's states only: it measures nothing and stores
 *    the record it already had.
 */
import { GraphicsSettings, parseQualityTable, presetOf, PRESET_NAMES, presetProfile, readGraphics, seedPreset, staleNow, storeCalibration, storeManual, type CalibrationResult, type GraphicsBootInput, type GraphicsChange as ModelChange, type KeyValueStore, type QualityTable, type StoredGraphics } from '@/bench';
import type { QualityLevelName } from '@/core/contracts/render';
import type { GpuHandle } from '@/core/gpu/device';
import type { RegisteredSetting, ResolutionProfile } from '@/render/core/quality';
import type { GraphicsChange, GraphicsHost, GraphicsView } from '@/shell';

export interface LabGraphicsDeps {
  gpu: GpuHandle;
  canvas: HTMLCanvasElement;
  settings(): readonly RegisteredSetting[];
  setQuality(profile: ResolutionProfile): Promise<void>;
  /** A recorded calibration and the wall time it was made at; null = start with nothing measured. */
  recorded: { result: CalibrationResult; wallMs: number } | null;
  /** 'display' | 'browser': the stored calibration is treated as made on another display or under another browser version. */
  staleAs: string | null;
  scriptedCalibration: boolean;
  reportError(message: string): void;
}

const VENDOR_WORDS: Record<string, string> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', apple: 'Apple', qualcomm: 'Qualcomm', arm: 'Arm' };
const cap = (s: string): string => (s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The adapter in words: its own description where the browser gives one, else the vendor and the architecture. */
export function adapterWords(report: { vendor: string; architecture: string; description: string }): string {
  const vendor = VENDOR_WORDS[report.vendor.toLowerCase()] ?? cap(report.vendor);
  if (report.description.trim() !== '') return report.description.trim();
  if (vendor === '' && report.architecture === '') return 'This graphics card';
  return report.architecture !== '' ? `${vendor} · ${cap(report.architecture)}` : vendor;
}

/** The page's storage under a prefix of the lab's own; null where the browser refuses storage. */
function labStorage(prefix: string): KeyValueStore | null {
  try {
    const s = window.localStorage;
    return { getItem: (k) => s.getItem(prefix + k), setItem: (k, v) => s.setItem(prefix + k, v) };
  } catch {
    return null;
  }
}

export async function createLabGraphicsHost(deps: LabGraphicsDeps): Promise<GraphicsHost> {
  const table: QualityTable = parseQualityTable(await (await fetch('/defs/render/quality.json', { cache: 'no-store' })).json());
  const displayPx = (): [number, number] => [deps.canvas.width, deps.canvas.height];
  const settingIds = (): string[] => deps.settings().map((s) => s.setting.id);
  const bucket = (px: readonly [number, number]): number => Math.round(2 * Math.log2(Math.max(1, px[0] * px[1])));
  const browser = /Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent);
  const context = { browser: `chrome ${browser ? browser[1] : '0'}`, displayBucket: bucket(displayPx()) };
  const report = deps.gpu.report;
  const input: GraphicsBootInput = {
    table,
    adapterKey: `lab:${report.vendor}:${report.architecture}`,
    adapterClass: deps.gpu.adapterClass,
    context,
    safe: false,
    storage: labStorage('lab.shell.'),
    settingIds: settingIds(),
    presetOf: (profile) => presetOf({ table, settings: deps.settings(), displayPx: displayPx() }, profile),
  };

  let record: StoredGraphics | null = readGraphics(input.storage, input.adapterKey);
  if (!record && deps.recorded) {
    // The recording was made on another display and under another browser: for this page it counts as made here
    // unless a stale state is asked for.
    try {
      record = storeCalibration({ ...input, context: deps.staleAs === 'display' ? { ...context, displayBucket: context.displayBucket + 2 } : deps.staleAs === 'browser' ? { ...context, browser: 'chrome 0' } : context }, deps.recorded.result, deps.recorded.wallMs);
    } catch (err) {
      deps.reportError(`shell lab: the recorded calibration is not one the store takes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const seed = seedPreset(table, deps.gpu.adapterClass, false);
  const startProfile = record ? record.profile : presetProfile(table, seed, settingIds());
  // The model over a profile. With a record it is built from the record (capability-settings hand-off 10b): its
  // shots, its date and the cost model its calibration ended with, so the milliseconds after a reload are those
  // of right after the run.
  const make = (profile: ResolutionProfile): GraphicsSettings => (record ? GraphicsSettings.fromRecord(table, deps.settings(), displayPx(), { ...record, profile }) : new GraphicsSettings(table, deps.settings(), displayPx(), profile));
  let gs = make(startProfile);
  await deps.setQuality(gs.profile());

  /** The shell's change in the model's own types: a preset the table does not have is refused here, a level or a cap by the model. */
  const modelChange = (c: GraphicsChange): ModelChange => {
    if ('preset' in c) {
      if (!(PRESET_NAMES as readonly string[]).includes(c.preset)) throw new Error(`graphics: no preset "${c.preset}"`);
      return { preset: c.preset as (typeof PRESET_NAMES)[number] };
    }
    return 'pixelCap' in c ? { pixelCap: c.pixelCap } : { settingId: c.settingId, level: c.level as QualityLevelName };
  };
  const change = (to: GraphicsSettings, c: GraphicsChange): void => {
    const m = modelChange(c);
    if ('preset' in m) to.setPreset(m.preset);
    else if ('pixelCap' in m) to.setPixelCap(m.pixelCap);
    else if ('settingId' in m) to.setLevel(m.settingId, m.level);
  };
  const store = (): void => {
    record = storeManual(input, record, gs.profile(), gs.model().estimate.gpuMs);
  };

  const shots = table.shots.map((s) => s.label);
  const host: GraphicsHost = {
    view: (): GraphicsView => gs.model(),
    // The model as it would stand after the change: the model's own preview (nothing is applied, the instance is unchanged).
    preview: (c) => gs.preview(modelChange(c)),
    presets: PRESET_NAMES,
    apply: async (c) => {
      change(gs, c);
      store();
      await deps.setQuality(gs.profile());
    },
    reset: async () => {
      const base = record ? record.base.profile : presetProfile(table, seed, settingIds());
      gs = make(base);
      store();
      await deps.setQuality(gs.profile());
    },
    adapter: adapterWords(report),
    origin: () => record?.origin ?? 'seed',
    // Every reason the model knows (review 2 of capability-settings added the canvas and the adapter). This page does
    // not fit the record to its canvas (`fitToCanvas`: the app's start does), so 'canvas' cannot arise here.
    stale: () => (record ? staleNow(record, table.benchVersion, context) : ['notCalibrated']),
    overrides: () => (record ? [...Object.keys(record.overrides.levels), ...(record.overrides.pixelCap !== undefined ? ['pixelCap'] : [])] : []),
    calibration: {
      shots,
      // How long a run takes: this record's own run when it has one, else the table's nominal time (the reference
      // machine's; request shell-menu-7, granted).
      seconds: record?.runMs != null ? record.runMs / 1000 : table.calibration.nominalSeconds,
      unavailable: deps.scriptedCalibration ? null : 'The calibration is not available here.',
      run: deps.scriptedCalibration
        ? (onProgress) => {
            // The screen's states only: the run's steps at a tenth of their length, nothing measured, the record as it was.
            const steps = [{ phase: 'probe', label: shots[1] ?? shots[0] ?? '' }, ...shots.map((label) => ({ phase: 'shot', label })), { phase: 'cpu', label: 'the simulation' }];
            return (async () => {
              for (let i = 0; i < steps.length; i++) {
                onProgress({ phase: steps[i]!.phase, index: i, of: shots.length, label: steps[i]!.label, elapsedS: 0 });
                await new Promise((r) => setTimeout(r, 700));
              }
              return { outcome: 'calibrated' as const, preset: gs.model().preset, notes: ['This was a rehearsal of the steps: nothing was measured.'] };
            })();
          }
        : null,
    },
  };
  return host;
}
