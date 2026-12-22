/**
 * The settings screen's words and steps (src/shell/settingsView.ts) over capability-settings' OWN model
 * (`GraphicsSettings` of src/bench, on the recorded shots of its unit fixtures), and what the menu itself
 * remembers between visits (src/shell/prefs.ts; review finding 31).
 */
import { describe, expect, it } from 'vitest';
import { GraphicsSettings, PRESET_NAMES, presetProfile } from '@/bench';
import type { QualityLevelName } from '@/core/contracts/render';
import { NATIVE_PIXEL_CAP } from '@/render/core/quality';
import { MENU_PREFS_KEY, readPrefs, writePrefs, type KeyValueStore } from '@/shell/prefs';
import { calibrationWords, changeWords, graphicsRows, isCurrent, levelCells, lowestChange, profileWords, progressWords, restartsView, ROW_PRESET, ROW_RESOLUTION, stepChange } from '@/shell/settingsView';
import type { GraphicsChange, GraphicsHost } from '@/shell/types';
import { formatNumber } from '@/ui/format';
import { display, ids, recorded, settings, table } from '../bench/fixtures/fakeHost';

const fmt = { number: formatNumber };
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A host over the real model: what the lab's and the app's hosts do, without a renderer or a store. */
function hostOf(start: 'low' | 'medium' | 'high' | 'ultra', opts: { measured?: boolean; stale?: ReturnType<GraphicsHost['stale']>; origin?: ReturnType<GraphicsHost['origin']> } = {}): GraphicsHost & { applied: GraphicsChange[] } {
  const measured = opts.measured !== false;
  const make = (profile = presetProfile(table, start, ids)): GraphicsSettings => new GraphicsSettings(table, settings, display, profile, measured ? recorded : [], measured ? Date.UTC(2026, 11, 1) : null);
  let gs = make();
  const base = gs.profile();
  const change = (to: GraphicsSettings, c: GraphicsChange): void => {
    if ('preset' in c) to.setPreset(c.preset as (typeof PRESET_NAMES)[number]);
    else if ('pixelCap' in c) to.setPixelCap(c.pixelCap);
    else to.setLevel(c.settingId, c.level as QualityLevelName);
  };
  const applied: GraphicsChange[] = [];
  return {
    applied,
    view: () => gs.model(),
    preview: (c) => {
      const copy = make(gs.profile());
      change(copy, c);
      return copy.model();
    },
    presets: PRESET_NAMES,
    apply: (c) => {
      change(gs, c);
      applied.push(c);
      return Promise.resolve();
    },
    reset: () => {
      gs = make(base);
      return Promise.resolve();
    },
    adapter: 'NVIDIA · Blackwell',
    origin: () => opts.origin ?? (measured ? 'calibration' : 'seed'),
    stale: () => opts.stale ?? (measured ? [] : ['notCalibrated']),
    overrides: () => {
      const now = gs.profile();
      return [...Object.keys(now.levels).filter((id) => (base.levels[id] ?? 'ultra') !== now.levels[id]), ...(now.pixelCap !== base.pixelCap ? ['pixelCap'] : [])];
    },
    calibration: { shots: table.shots.map((s) => s.label), seconds: 27.7, run: null, unavailable: 'Not on this page.' },
  };
}

describe('the graphics rows', () => {
  it('are the preset, the resolution and every declared setting, each with its level and what it costs', () => {
    const g = hostOf('ultra');
    const rows = graphicsRows(g.view(), g, fmt);
    expect(rows.map((r) => r.id)).toEqual([ROW_PRESET, ROW_RESOLUTION, ...ids]);
    expect(rows[0]!.value).toBe('Ultra');
    expect(rows[0]!.caption).toMatch(/^About \d+(\.\d+)? ms of 11\.0 ms a frame$/);
    expect(rows[1]!.value).toMatch(/· native$/);
    for (const r of rows.slice(2)) {
      expect(r.value).toBe('Ultra');
      // A measured cost and when the change shows: at once, or after the view's restart.
      expect(r.caption).toMatch(/^\d+(\.\d+)? ms · (applies at once|the view restarts for a second)$/);
      expect(r.canRaise).toBe(false);
      expect(r.canLower).toBe(true);
      expect(r.own).toBe(false);
    }
    expect(rows.find((r) => r.id === 'shadows')!.caption).toContain('the view restarts for a second');
  });

  it('show no cost before anything was measured, and never a made-up number', () => {
    const g = hostOf('high', { measured: false });
    const rows = graphicsRows(g.view(), g, fmt);
    expect(rows[0]!.caption).toBe('Every setting at once');
    for (const r of rows.slice(2)) expect(r.caption).not.toMatch(/\d/);
    for (const c of levelCells(g, g.view(), 'clouds', fmt)) expect([c.cost, c.frame]).toEqual(['', '']);
    expect(profileWords(g.view(), g, day).line).toBe('NVIDIA · Blackwell · not calibrated yet');
    expect(profileWords(g.view(), g, day).notices.map((n) => n.text).join(' ')).toContain('Nothing was measured yet');
  });
});

describe('a step to the left or right', () => {
  it('moves one level, stops at the ends, and Enter at the top starts over at the lowest', () => {
    const g = hostOf('ultra');
    expect(stepChange(g.view(), g.presets, 'clouds', 1)).toBeNull();
    expect(stepChange(g.view(), g.presets, 'clouds', -1)).toEqual({ settingId: 'clouds', level: 'high' });
    expect(lowestChange(g.view(), g.presets, 'clouds')).toEqual({ settingId: 'clouds', level: 'low' });
    expect(stepChange(g.view(), g.presets, ROW_PRESET, -1)).toEqual({ preset: 'high' });
    expect(stepChange(g.view(), g.presets, ROW_PRESET, 1)).toBeNull();
    const caps = g.view().resolution.caps;
    expect(caps[caps.length - 1]).toBe(NATIVE_PIXEL_CAP);
    expect(stepChange(g.view(), g.presets, ROW_RESOLUTION, -1)).toEqual({ pixelCap: caps[caps.length - 2] });
    expect(stepChange(g.view(), g.presets, 'no-such-setting', 1)).toBeNull();
    expect(isCurrent(g.view(), { settingId: 'clouds', level: 'ultra' })).toBe(true);
    expect(isCurrent(g.view(), { preset: 'low' })).toBe(false);
  });

  it('makes the preset custom, marks the setting as the player own, and a step from custom goes to a named preset', async () => {
    const g = hostOf('ultra');
    await g.apply(stepChange(g.view(), g.presets, 'clouds', -1)!);
    expect(g.view().preset).toBe('custom');
    const rows = graphicsRows(g.view(), g, fmt);
    expect(rows.find((r) => r.id === 'clouds')).toMatchObject({ value: 'High', own: true, canRaise: true });
    expect(rows[0]!.value).toBe('Custom');
    expect(stepChange(g.view(), g.presets, ROW_PRESET, 1)).toEqual({ preset: 'ultra' });
    expect(stepChange(g.view(), g.presets, ROW_PRESET, -1)).toEqual({ preset: 'low' });
    const w = profileWords(g.view(), g, day);
    expect(w.kicker).toBe('Your own choice, over the calibration');
    expect(w.notices[0]!.text).toContain('1 setting is your own choice');
    expect(changeWords(g.view(), { settingId: 'clouds', level: 'high' }, fmt)).toBe('Clouds: High');
  });
});

describe('the strip: every choice of the row in focus with the cost it buys', () => {
  it('states the setting at each level and the frame with it, from the model, and marks the level in force', () => {
    const g = hostOf('ultra');
    const cells = levelCells(g, g.view(), 'clouds', fmt);
    expect(cells.map((c) => c.name)).toEqual(['Low', 'Medium', 'High', 'Ultra']);
    expect(cells.map((c) => c.current)).toEqual([false, false, false, true]);
    const ms = cells.map((c) => Number(/^([\d.]+) ms$/.exec(c.cost)![1]));
    // A lower level never costs more, and the lowest costs less than the highest.
    for (let i = 1; i < ms.length; i++) expect(ms[i]!).toBeGreaterThanOrEqual(ms[i - 1]!);
    expect(ms[0]!).toBeLessThan(ms[3]!);
    // The numbers are the model's own: the cell of the level in force is the row's prediction.
    const row = g.view().rows.find((r) => r.settingId === 'clouds')!;
    expect(cells[3]!.cost).toBe(`${formatNumber(row.predictedMs!, row.predictedMs! < 0.095 ? 2 : row.predictedMs! < 10 ? 1 : 0)} ms`);
    for (const c of cells) expect(c.frame).toMatch(/^\d+(\.\d+)? ms a frame$/);
    // The preview did not change the model.
    expect(g.view().preset).toBe('ultra');
    expect(g.applied).toEqual([]);
  });

  it('lists the presets and the resolutions this display can choose between, native last', () => {
    const g = hostOf('high');
    expect(levelCells(g, g.view(), ROW_PRESET, fmt).map((c) => [c.name, c.current])).toEqual([['Low', false], ['Medium', false], ['High', true], ['Ultra', false]]);
    const res = levelCells(g, g.view(), ROW_RESOLUTION, fmt);
    expect(res[res.length - 1]!.name).toBe('Native');
    expect(res.filter((c) => c.current)).toHaveLength(1);
    // A picture size is written as it always is: whole pixels, no thousands space.
    for (const c of res) expect(c.cost).toMatch(/^\d+ × \d+$/);
  });

  it('knows which change restarts the view', () => {
    const g = hostOf('ultra');
    expect(restartsView(g.view(), g.preview({ settingId: 'shadows', level: 'low' }))).toBe(true);
    expect(restartsView(g.view(), g.preview({ settingId: 'clouds', level: 'low' }))).toBe(false);
    expect(restartsView(g.view(), g.preview({ preset: 'low' }))).toBe(true);
  });
});

describe('what the screen says about the profile', () => {
  it('names the adapter and the day of the calibration', () => {
    const g = hostOf('ultra');
    const w = profileWords(g.view(), g, day);
    expect(w).toMatchObject({ kicker: 'Chosen for this machine', headline: 'Ultra', line: 'NVIDIA · Blackwell · calibrated 2026-12-01', notices: [] });
  });

  it('says plainly when the calibration is stale, and that its values still apply', () => {
    const shown = hostOf('ultra', { stale: ['display'] });
    expect(profileWords(shown.view(), shown, day).notices).toEqual([{ tone: 'warn', text: 'The calibration was made on another display. Its values still apply; run it again to measure this one.' }]);
    const browser = hostOf('ultra', { stale: ['browser'] });
    expect(profileWords(browser.view(), browser, day).notices[0]).toMatchObject({ tone: '' });
    const probe = hostOf('high', { stale: ['notCalibrated'], origin: 'probe' });
    expect(profileWords(probe.view(), probe, day).kicker).toBe('From a one-second look at this machine');
    const failed = hostOf('low', { stale: ['notCalibrated'], origin: 'failed' });
    expect(profileWords(failed.view(), failed, day).notices[0]!.text).toContain('did not finish');
    // The two reasons of capability-settings' review 2 have words of their own, each a warning, neither the words of "nothing measured".
    const grown = hostOf('ultra', { stale: ['canvas', 'adapter'] });
    const said = profileWords(grown.view(), grown, day).notices;
    expect(said.map((n) => n.tone)).toEqual(['warn', 'warn']);
    expect(said[0]!.text).toContain('far larger than the one the calibration was measured in');
    expect(said[1]!.text).toContain('not the graphics card the calibration was made on');
    for (const n of said) expect(n.text).not.toContain('Nothing was measured');
  });

  it('says what a run of the calibration does and how long it takes', () => {
    const g = hostOf('ultra');
    expect(calibrationWords(g.calibration, fmt)).toBe(`${table.shots.length} short flights on your graphics card (${table.shots.map((s) => s.label).join(', ')}), about 30 s. Your own choices stay.`);
    expect(calibrationWords({ ...g.calibration, seconds: null }, fmt)).not.toContain('about');
    expect(progressWords({ phase: 'shot', index: 2, of: 4, label: 'lift-off' })).toBe('Flight 2 of 4 · lift-off');
    expect(progressWords({ phase: 'waiting', index: 1, of: 4, label: 'bring this tab to the front' })).toBe('Paused · bring this tab to the front');
  });
});

describe('what the menu remembers between visits', () => {
  const memory = (): KeyValueStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
  };

  it('stores and restores the tab, the section, the start view, the name, the size and less motion', () => {
    const s = memory();
    expect(readPrefs(s)).toEqual({});
    expect(writePrefs(s, { tab: 'hangar', section: 'graphics', startView: 'cockpit', craftName: 'Meridian 4', uiScale: 1.15, reducedMotion: true, codeOffered: true })).toBe(true);
    expect(readPrefs(s)).toEqual({ tab: 'hangar', section: 'graphics', startView: 'cockpit', craftName: 'Meridian 4', uiScale: 1.15, reducedMotion: true, codeOffered: true });
  });

  it('takes a stored value field by field, and only one the menu could have written', () => {
    const s = memory();
    s.data.set(MENU_PREFS_KEY, JSON.stringify({ tab: 'admin', section: 7, startView: 'cockpit', craftName: 'x'.repeat(500), uiScale: 40, reducedMotion: 'yes', extra: { deep: true } }));
    const p = readPrefs(s);
    expect(p).toEqual({ startView: 'cockpit', craftName: 'x'.repeat(32) });
    s.data.set(MENU_PREFS_KEY, '{"tab":');
    expect(readPrefs(s)).toEqual({});
    s.data.set(MENU_PREFS_KEY, '"a string"');
    expect(readPrefs(s)).toEqual({});
  });

  it('runs on its defaults where the browser refuses storage', () => {
    const refuses: KeyValueStore = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readPrefs(refuses)).toEqual({});
    expect(writePrefs(refuses, { tab: 'play' })).toBe(false);
    expect(readPrefs(null)).toEqual({});
    expect(writePrefs(null, { tab: 'play' })).toBe(false);
  });
});
