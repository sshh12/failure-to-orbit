/**
 * The settings screen as words and values (frontend-ux 5.14, 9.6), pure: what each row says, what a step to the
 * left or right asks of the host, what each level of the setting in focus costs, and what the screen says about
 * where the graphics profile came from. The screen (settingsScreen.ts) puts these into the DOM; the graphics
 * numbers are capability-settings' (its `GraphicsSettings` model reaches the shell as `GraphicsHost`): nothing of
 * its logic is repeated here.
 */
import type { GraphicsChange, GraphicsHost, GraphicsView } from './types';

export type SettingsSection = 'graphics' | 'display' | 'controls' | 'callsign' | 'sound';
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['graphics', 'display', 'controls', 'callsign', 'sound'];
export const SECTION_WORDS: Record<SettingsSection, string> = { graphics: 'Graphics', display: 'Display', controls: 'Controls', callsign: 'Callsign', sound: 'Sound' };

/** The sizes of the menu the Display section steps through (frontend-ux 4.10: 85 to 130 %). */
export const UI_SCALES: readonly number[] = [0.85, 1, 1.15, 1.3];

/** Ids of the two graphics rows that are not a declared setting. */
export const ROW_PRESET = 'preset';
export const ROW_RESOLUTION = 'resolution';
/** What `GraphicsHost.overrides()` calls the resolution. */
export const OVERRIDE_RESOLUTION = 'pixelCap';

export interface NumberWords {
  number(x: number, digits?: number): string;
}

const cap = (s: string): string => (s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** A time in milliseconds: two digits under a tenth (a setting that costs 0.02 ms is not "0.0"), one under ten. */
const ms = (fmt: NumberWords, x: number): string => `${fmt.number(x, x < 0.095 ? 2 : x < 10 ? 1 : 0)} ms`;
/** A picture size as it is always written: whole pixels, no thousands space ("2560 × 1440"). */
const px = (p: readonly [number, number]): string => `${Math.round(p[0])} × ${Math.round(p[1])}`;

/** A row whose value is changed with left and right. */
export interface ValueRow {
  id: string;
  label: string;
  value: string;
  caption: string;
  canLower: boolean;
  canRaise: boolean;
  /** The player set it by hand: it overrides the calibration. */
  own: boolean;
}

/** The step from `current` in a list ordered lowest first; null at its end. A value not in the list (a custom preset) steps to the list's nearer end. */
function stepIn<T>(list: readonly T[], current: T, dir: -1 | 1): T | null {
  const i = list.indexOf(current);
  if (i < 0) return list.length > 0 ? list[dir > 0 ? list.length - 1 : 0]! : null;
  return list[i + dir] ?? null;
}

/** The graphics rows: the preset, the resolution, then one row per declared setting, in the model's order. */
export function graphicsRows(view: GraphicsView, host: Pick<GraphicsHost, 'presets' | 'overrides'>, fmt: NumberWords): ValueRow[] {
  const own = new Set(host.overrides());
  const r = view.resolution;
  const rows: ValueRow[] = [
    {
      id: ROW_PRESET,
      label: 'Preset',
      value: cap(view.preset),
      caption: view.estimate.gpuMs !== null ? `About ${ms(fmt, view.estimate.gpuMs)} of ${fmt.number(view.estimate.budgetMs, 1)} ms a frame` : 'Every setting at once',
      canLower: stepIn(host.presets, view.preset, -1) !== null,
      canRaise: stepIn(host.presets, view.preset, 1) !== null,
      own: false,
    },
    {
      id: ROW_RESOLUTION,
      label: 'Resolution',
      value: `${px(r.internalPx)}${r.native ? ' · native' : ''}`,
      caption: r.dynamic ? `Drops as far as ${px(r.floorPx)} when a frame is late` : 'Fixed: this is the lowest the game draws at',
      canLower: stepIn(r.caps, r.pixelCap, -1) !== null,
      canRaise: stepIn(r.caps, r.pixelCap, 1) !== null,
      own: own.has(OVERRIDE_RESOLUTION),
    },
  ];
  for (const s of view.rows) {
    const applies = s.apply === 'rebuild' ? 'the view restarts for a second' : 'applies at once';
    rows.push({
      id: s.settingId,
      label: s.label,
      value: cap(s.level),
      caption: s.predictedMs !== null ? `${ms(fmt, s.predictedMs)} · ${applies}` : cap(applies),
      canLower: stepIn(s.levels, s.level, -1) !== null,
      canRaise: stepIn(s.levels, s.level, 1) !== null,
      own: own.has(s.settingId),
    });
  }
  return rows;
}

/** What one step of a graphics row to the left (-1) or right (+1) asks of the host; null when the row is at that end. */
export function stepChange(view: GraphicsView, presets: readonly string[], rowId: string, dir: -1 | 1): GraphicsChange | null {
  if (rowId === ROW_PRESET) {
    const next = stepIn(presets, view.preset, dir);
    return next !== null ? { preset: next } : null;
  }
  if (rowId === ROW_RESOLUTION) {
    const next = stepIn(view.resolution.caps, view.resolution.pixelCap, dir);
    return next !== null ? { pixelCap: next } : null;
  }
  const row = view.rows.find((r) => r.settingId === rowId);
  if (!row) return null;
  const next = stepIn(row.levels, row.level, dir);
  return next !== null ? { settingId: rowId, level: next } : null;
}

/** One choice of the row in focus as the strip shows it: what it is, what it costs, what the whole frame then costs. */
export interface LevelCell {
  name: string;
  /** The setting's own predicted time at this level, or the pixels of this resolution; '' when nothing was measured. */
  cost: string;
  /** The whole frame with this choice ("6.5 ms a frame"); '' when nothing was measured. */
  frame: string;
  current: boolean;
  /** Over the budget at this choice. */
  over: boolean;
  change: GraphicsChange;
}

/** Every choice of a graphics row with the cost it buys: the model's own prediction for each (`GraphicsHost.preview`). */
export function levelCells(host: Pick<GraphicsHost, 'presets' | 'preview'>, view: GraphicsView, rowId: string, fmt: NumberWords): LevelCell[] {
  const frameOf = (v: GraphicsView): { frame: string; over: boolean } => ({ frame: v.estimate.gpuMs !== null ? `${ms(fmt, v.estimate.gpuMs)} a frame` : '', over: v.estimate.gpuMs !== null && v.estimate.gpuMs > v.estimate.budgetMs });
  if (rowId === ROW_PRESET) {
    return host.presets.map((name) => {
      const change: GraphicsChange = { preset: name };
      const v = host.preview(change);
      return { name: cap(name), cost: `${px(v.resolution.internalPx)}`, ...frameOf(v), current: view.preset === name, change };
    });
  }
  if (rowId === ROW_RESOLUTION) {
    return view.resolution.caps.map((pixelCap) => {
      const change: GraphicsChange = { pixelCap };
      const v = host.preview(change);
      return { name: v.resolution.native ? 'Native' : `${fmt.number(pixelCap, 1)} MP`, cost: px(v.resolution.internalPx), ...frameOf(v), current: view.resolution.pixelCap === pixelCap, change };
    });
  }
  const row = view.rows.find((r) => r.settingId === rowId);
  if (!row) return [];
  return row.levels.map((level) => {
    const change: GraphicsChange = { settingId: rowId, level };
    const v = host.preview(change);
    const at = v.rows.find((r) => r.settingId === rowId);
    return { name: cap(level), cost: at && at.predictedMs !== null ? ms(fmt, at.predictedMs) : '', ...frameOf(v), current: row.level === level, change };
  });
}

/** The label of a change, for the line that says it was applied ("Clouds: High"). */
export function changeWords(view: GraphicsView, change: GraphicsChange, fmt: NumberWords): string {
  if ('preset' in change) return `Preset: ${cap(change.preset)}`;
  if ('pixelCap' in change) return `Resolution: ${px(view.resolution.internalPx)}`;
  const row = view.rows.find((r) => r.settingId === change.settingId);
  return `${row?.label ?? change.settingId}: ${cap(change.level)}`;
}

/** True when the renderer applies `change` under its one-second fade (a 'rebuild' setting moves, alone or in a preset). */
export function restartsView(before: GraphicsView, after: GraphicsView): boolean {
  return after.rows.some((r) => r.apply === 'rebuild' && before.rows.find((b) => b.settingId === r.settingId)?.level !== r.level);
}

export interface ProfileWords {
  /** Where the profile came from. */
  kicker: string;
  /** The preset, as the headline. */
  headline: string;
  /** The adapter and when it was calibrated. */
  line: string;
  notices: { tone: 'warn' | ''; text: string }[];
}

/** What the screen says about the graphics profile: chosen for THIS machine, when, and what has changed since. */
export function profileWords(view: GraphicsView, host: Pick<GraphicsHost, 'adapter' | 'origin' | 'stale' | 'overrides'> & Partial<Pick<GraphicsHost, 'calibration'>>, formatWallDate: (wallMs: number) => string): ProfileWords {
  const origin = host.origin();
  // A renderer that has nothing to measure.
  if (host.calibration?.shots.length === 0) return { kicker: 'One setting for every device', headline: cap(view.preset), line: host.adapter, notices: [] };
  const own = host.overrides().length;
  const kicker = own > 0 ? 'Your own choice, over the calibration' : origin === 'calibration' ? 'Chosen for this machine' : origin === 'probe' ? 'From a one-second look at this machine' : origin === 'failed' ? 'Safe values: the calibration did not finish' : 'Starting values for this kind of graphics card';
  const when = origin === 'calibration' && view.calibratedWallMs !== null ? `calibrated ${formatWallDate(view.calibratedWallMs)}` : origin === 'probe' && view.calibratedWallMs !== null ? `looked at ${formatWallDate(view.calibratedWallMs)}` : 'not calibrated yet';
  const notices: ProfileWords['notices'] = [];
  if (own > 0) notices.push({ tone: '', text: `${own === 1 ? '1 setting is' : `${own} settings are`} your own choice (marked ●). ${own === 1 ? 'It overrides' : 'They override'} the calibration and ${own === 1 ? 'stays' : 'stay'} through every new one.` });
  for (const reason of host.stale()) {
    if (reason === 'display') notices.push({ tone: 'warn', text: 'The calibration was made on another display. Its values still apply; run it again to measure this one.' });
    else if (reason === 'browser') notices.push({ tone: '', text: 'The calibration was made under another browser version. Its values still apply.' });
    else if (reason === 'benchVersion') notices.push({ tone: 'warn', text: 'The calibration has changed since yours was made. Run it again for values measured the new way.' });
    // The two reasons of capability-settings' review 2 (`staleNow`): the canvas, the adapter.
    else if (reason === 'canvas') notices.push({ tone: 'warn', text: 'This window is far larger than the one the calibration was measured in. The settings in force are the highest it can answer for; run it again to measure this size.' });
    else if (reason === 'adapter') notices.push({ tone: 'warn', text: 'This is not the graphics card the calibration was made on. Run it again to measure this one.' });
    else if (origin === 'probe') notices.push({ tone: '', text: 'Only a one-second look was taken. The calibration measures every setting.' });
    else if (origin === 'failed') notices.push({ tone: 'warn', text: 'The last calibration did not finish. Run it again when nothing else loads the graphics card.' });
    else notices.push({ tone: '', text: 'Nothing was measured yet: what each setting costs appears after a calibration.' });
  }
  return { kicker, headline: cap(view.preset), line: `${host.adapter} · ${when}`, notices };
}

/** What a run of the calibration does and how long it takes, in one line. */
export function calibrationWords(c: GraphicsHost['calibration'], fmt: NumberWords): string {
  const flights = c.shots.length === 1 ? '1 short flight' : `${fmt.number(c.shots.length)} short flights`;
  return `${flights} on your graphics card (${c.shots.join(', ')})${c.seconds !== null ? `, about ${fmt.number(Math.round(c.seconds / 5) * 5)} s` : ''}. Your own choices stay.`;
}

/** The calibration's progress in the player's words ("Flight 2 of 4 · lift-off"). */
export function progressWords(p: { phase: string; index: number; of: number; label: string }): string {
  switch (p.phase) {
    case 'waiting':
      return `Paused · ${p.label}`;
    case 'probe':
      return `A first look · ${p.label}`;
    case 'confirm':
      return `Checking the result · ${p.label}`;
    case 'cpu':
      return `Measuring the processor · ${p.label}`;
    case 'done':
      return 'Done';
    default:
      return `Flight ${p.index} of ${p.of} · ${p.label}`;
  }
}

/** The lowest choice of a graphics row (Enter on a value at its top starts over there); null when the row has none. */
export function lowestChange(view: GraphicsView, presets: readonly string[], rowId: string): GraphicsChange | null {
  if (rowId === ROW_PRESET) return presets[0] !== undefined ? { preset: presets[0] } : null;
  if (rowId === ROW_RESOLUTION) return view.resolution.caps[0] !== undefined ? { pixelCap: view.resolution.caps[0] } : null;
  const row = view.rows.find((r) => r.settingId === rowId);
  return row && row.levels[0] !== undefined ? { settingId: rowId, level: row.levels[0] } : null;
}

/** True when `change` asks for what the model already has. */
export function isCurrent(view: GraphicsView, change: GraphicsChange): boolean {
  if ('preset' in change) return view.preset === change.preset;
  if ('pixelCap' in change) return view.resolution.pixelCap === change.pixelCap;
  return view.rows.find((r) => r.settingId === change.settingId)?.level === change.level;
}
