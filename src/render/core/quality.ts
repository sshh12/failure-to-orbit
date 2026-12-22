/**
 * Feature-declared quality (frontend-ux 9.4-9.5): the render core's own settings,
 * the registry of every declared setting, and the arithmetic of a `QualityProfile`.
 *
 * - A feature declares its settings in `RenderFeature.quality` (a `FeatureQualityDecl`): per setting its
 *   levels with the feature's own parameters, `live` or `rebuild`, a cost model and a perceptual weight. The
 *   core registers the declaration when the feature is added (before its `init`) and refuses a setting id
 *   that another feature already declared.
 * - A feature reads its parameters through `coreOf(ctx).quality.params(settingId)` whenever it uses them (a
 *   live setting is read every frame: a new level applies on the next frame), and for a `rebuild` setting
 *   registers `coreOf(ctx).quality.onRebuild(settingId, fn)`: `Renderer.setQuality` calls it under the core's
 *   1 s fade and resolves when it has finished.
 * - With no profile (the renderer as created) every setting is at 'ultra' and the internal resolution is
 *   not capped: exactly the renderer of before this module. The Ultra levels' parameters are the values the
 *   features used before (RENDER_API section 20 has the table), so Ultra is today's picture.
 * - The profile's top-level members: `pixelCap` (megapixels) caps the internal resolution at
 *   min(1, sqrt(pixelCap / display megapixels)) of the display (`NATIVE_PIXEL_CAP` is the display's own
 *   pixels), `renderScaleMin` is the governor's floor as a fraction of that cap, with an absolute minimum
 *   and an interior-view minimum in megapixels (`ResolutionProfile`, `resolutionLimits`), and the governor's
 *   budget is 0.66 x 1000 / targetFps (11 ms at 60 fps, the budget it always had).
 * - A pending `setQuality` (queued, fading, rebuilding) makes the renderer busy: `isIdle()` is false and
 *   `busy()` names 'core.quality', so a capture never lands inside a change (review finding 14).
 */
import type { FeatureQualityDecl, QualityLevelName, QualityProfile, QualitySettings } from '@/core/contracts/render';

/** The levels from the lowest to the highest. */
export const QUALITY_LEVELS: readonly QualityLevelName[] = ['low', 'medium', 'high', 'ultra'];

/** Fraction of the frame period the governor spends on the GPU: 11 ms at 60 fps. */
export const GOVERNOR_FRAME_SHARE = 0.66;

export const governorBudgetMs = (targetFps: number): number => (GOVERNOR_FRAME_SHARE * 1000) / targetFps;

/** The internal resolution scale (of the display) that a pixel cap allows: at most 1, never upscaled. */
export function renderScaleCap(pixelCapMp: number, displayW: number, displayH: number): number {
  const displayMp = (Math.max(1, displayW) * Math.max(1, displayH)) / 1e6;
  return Math.min(1, Math.sqrt(Math.max(1e-3, pixelCapMp) / displayMp));
}

/**
 * The pixel cap that means NATIVE: the display's own pixels, whatever the display (megapixels; no display
 * has this many, so `renderScaleCap` gives 1). The top of the resolution scale is native, as the renderer
 * drew before quality profiles existed: a player with a 4K display and the GPU for it gets 4K.
 */
export const NATIVE_PIXEL_CAP = 1000;

/**
 * A quality profile with the two resolution minima the contract's `QualityProfile` does not name yet
 * (request capability-settings-3 asks the lead for them): both optional, megapixels.
 *  - `renderScaleMin` (the contract's member) is the governor's floor as a fraction of the CAP's scale: the
 *    dynamic resolution moves between `renderScaleMin x cap` and the cap, on every display alike.
 *  - `pixelFloor`: the governor never goes below this many internal megapixels, whatever the fraction says.
 *    A cap at or under it has no dynamic range (the floor is the cap).
 *  - `interiorPixelMin`: in an interior view (the cockpit) neither the cap nor the floor is under this:
 *    what the player flies by must be legible at every profile (lead decision 8).
 *  - `governor`: the rule the governor shares with the solver that made the profile (post/governor.ts): the
 *    pressure line, the solver's share of the budget, and how the frame's time follows the pixels and the
 *    quality scale. Absent: the governor's own defaults.
 */
export interface ResolutionProfile extends QualityProfile {
  pixelFloor?: number;
  interiorPixelMin?: number;
  governor?: GovernorRule;
}

/** The numbers of the governor's rule that a profile carries (fractions of the budget; exponents of the cost model). */
export interface GovernorRule {
  pressure: number;
  share: number;
  pixelExponent: number;
  qualityExponent: number;
}

/**
 * The governor's resolution limits (scales of the display) for a profile on a display, in an exterior or an
 * interior view. Never above 1 (no upscaling beyond native), the floor never above the cap.
 */
export function resolutionLimits(p: ResolutionProfile, displayW: number, displayH: number, interior: boolean): { scaleMin: number; scaleMax: number } {
  const interiorMp = interior ? (p.interiorPixelMin ?? 0) : 0;
  const scaleMax = renderScaleCap(Math.max(p.pixelCap, interiorMp), displayW, displayH);
  const floorMp = Math.max(p.pixelFloor ?? 0, interiorMp);
  const absolute = floorMp > 0 ? renderScaleCap(floorMp, displayW, displayH) : 0;
  return { scaleMin: Math.min(scaleMax, Math.max(p.renderScaleMin * scaleMax, absolute)), scaleMax };
}

/** What the governor is doing now (`CoreRenderer.governorState`). */
export interface GovernorReport {
  on: boolean;
  qualityScale: number;
  renderScale: number;
  /** The limits in force (scales of the display) and the budget, ms. */
  renderScaleMin: number;
  renderScaleMax: number;
  budgetMs: number;
  /** The governor's smoothed GPU frame time, ms (0 before the first measurement). */
  gpuMs: number;
  /** `atFloor` of these numbers. */
  atFloor: boolean;
}

/**
 * AT THE FLOOR: the governor has nothing left to give AND the frame is still over its budget: the quality
 * scale and the render scale are both at their minimum and the smoothed GPU time is above the budget. A
 * profile whose cap sits on the floor (no dynamic range) is therefore not "at the floor" while it holds its
 * frame rate; the share of flight time spent here is what the recalibration prompt counts (src/bench/store.ts).
 */
export function atFloor(g: { qualityScale: number; qualityMin: number; renderScale: number; renderScaleMin: number; gpuMs: number; budgetMs: number }): boolean {
  return g.qualityScale <= g.qualityMin + 1e-6 && g.renderScale <= g.renderScaleMin + 1e-6 && g.gpuMs > g.budgetMs;
}

/** One declared setting, with the feature that declared it. */
export type QualitySetting = FeatureQualityDecl['settings'][number];
export interface RegisteredSetting {
  featureId: string;
  setting: QualitySetting;
}

/**
 * The render core's own settings (featureId 'core'). Ultra = the values of before this module:
 *  - shadows (rebuild): the side of the sun-shadow cascade array, 2048 (shadows/shadowSystem.ts);
 *  - ambientOcclusion (live; every variant's pipeline is created ahead): GTAO slices x steps per side, 2 x 6
 *    (lighting/ao.ts).
 * Cost models measured on the reference GPU (RTX 5090, 2560 x 1440, attribution mode, every other setting at Ultra): `ratios` are the cost of a level against Ultra in the lift-off, `exponent`
 * how it follows the internal pixel count over the pixel caps 0.9 to 3.7 MP.
 */
export const CORE_QUALITY: FeatureQualityDecl = {
  featureId: 'core',
  settings: [
    {
      id: 'shadows',
      label: 'Shadows',
      levels: [
        { name: 'low', params: { mapSize: 1024 } },
        { name: 'medium', params: { mapSize: 1536 } },
        { name: 'high', params: { mapSize: 2048 } },
        { name: 'ultra', params: { mapSize: 2048 } },
      ],
      apply: 'rebuild',
      costModel: { exponent: 0.35, ratios: { low: 0.4, medium: 0.65, high: 1, ultra: 1 }, constantMs: 0 },
      weight: 3,
    },
    {
      id: 'ambientOcclusion',
      label: 'Ambient occlusion',
      levels: [
        // A level changes detail and noise, not exposure (review finding 11): every level has TWO slices.
        // One slice's cosine-weighted arc is above 1 on one side of a tilted surface and below it on the other
        // (two perpendicular slices average to 1), and the pass clamps what it stores at 1: with one slice the
        // occlusion of every grazing surface is over-stated, the sea of the overcast splashdown gets darker,
        // the exposure meter opens up, and the PICTURE got brighter by 6.1 of 255 in its mean display level
        // (the parachute descent 2.2, the sunset pad 1.2), with 4 steps and with 6 alike. The steps are what a
        // level lowers; their own effect on the level of the picture was under 0.1.
        { name: 'low', params: { slices: 2, steps: 4 } },
        { name: 'medium', params: { slices: 2, steps: 4 } },
        { name: 'high', params: { slices: 2, steps: 6 } },
        { name: 'ultra', params: { slices: 2, steps: 6 } },
      ],
      apply: 'live',
      // 0.86: 2 x 4 as measured in the lift-off (0.081 of 0.095 ms).
      costModel: { exponent: 1, ratios: { low: 0.86, medium: 0.86, high: 1, ultra: 1 }, constantMs: 0 },
      weight: 1,
    },
  ],
};

/** A setting's parameters at a level: the level's own, or, when the setting does not declare it, the nearest declared level above it. */
export function paramsAt(setting: QualitySetting, level: QualityLevelName): Readonly<Record<string, number>> {
  for (let i = QUALITY_LEVELS.indexOf(level); i < QUALITY_LEVELS.length; i++) {
    const found = setting.levels.find((l) => l.name === QUALITY_LEVELS[i]);
    if (found) return found.params;
  }
  throw new Error(`quality: setting "${setting.id}" declares no level at or above "${level}"`);
}

/** What a feature sees of the quality state (`coreOf(ctx).quality`). */
export interface CoreQuality {
  /**
   * Parameters of a declared setting at its current level ('ultra' until a profile says otherwise). A feature
   * passes its own declaration: it is registered here when the page added the feature through a wrapper
   * that did not forward `RenderFeature.quality`.
   */
  params(settingId: string, decl?: FeatureQualityDecl): Readonly<Record<string, number>>;
  level(settingId: string): QualityLevelName;
  /**
   * For a 'rebuild' setting: what to do when its level changes. Called by `Renderer.setQuality` while the
   * frame is faded out, with the new level's parameters; the promise it returns is awaited before the fade
   * in. One callback per setting.
   */
  onRebuild(settingId: string, rebuild: (params: Readonly<Record<string, number>>) => void | Promise<void>): void;
  /** The profile in force, or null for the renderer's defaults (every setting at 'ultra', no pixel cap). */
  profile(): ResolutionProfile | null;
  /** Every setting declared so far, the core's first, then the features' in the order they were added. */
  settings(): readonly RegisteredSetting[];
}

/** What changing to a profile does. */
export interface QualityChange {
  /** Settings whose level changed, by apply class. */
  live: string[];
  rebuild: string[];
}

/** Validate a profile: finite positive numbers, known level names (unknown setting ids are allowed: a page may not load every feature). */
export function validateProfile(p: ResolutionProfile): void {
  if (!(Number.isFinite(p.pixelCap) && p.pixelCap > 0)) throw new Error(`quality: pixelCap ${p.pixelCap} is not a positive number of megapixels`);
  if (!(Number.isFinite(p.renderScaleMin) && p.renderScaleMin > 0 && p.renderScaleMin <= 1)) throw new Error(`quality: renderScaleMin ${p.renderScaleMin} is not in (0, 1]`);
  for (const k of ['pixelFloor', 'interiorPixelMin'] as const) if (p[k] !== undefined && !(Number.isFinite(p[k]) && p[k]! >= 0)) throw new Error(`quality: ${k} ${p[k]} is not a number of megapixels`);
  if (typeof p.levels !== 'object' || p.levels === null) throw new Error('quality: the profile has no levels');
  if (!(Number.isFinite(p.targetFps) && p.targetFps >= 20 && p.targetFps <= 360)) throw new Error(`quality: targetFps ${p.targetFps} is not in 20..360`);
  for (const [id, level] of Object.entries(p.levels)) if (!QUALITY_LEVELS.includes(level)) throw new Error(`quality: level "${level}" of "${id}" is not one of ${QUALITY_LEVELS.join(', ')}`);
  const g = p.governor;
  if (g !== undefined) {
    const frac = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 1;
    const exp = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 2;
    if (typeof g !== 'object' || g === null || !frac(g.pressure) || !frac(g.share) || !(g.share < g.pressure) || !exp(g.pixelExponent) || !exp(g.qualityExponent)) throw new Error('quality: the governor rule needs 0 < share < pressure <= 1 and exponents in 0..2');
  }
}

/** The registry and the levels in force. */
export class QualityState implements CoreQuality {
  private readonly registered: RegisteredSetting[] = [];
  private readonly byId = new Map<string, RegisteredSetting>();
  private readonly levels = new Map<string, QualityLevelName>();
  private readonly rebuilders = new Map<string, (params: Readonly<Record<string, number>>) => void | Promise<void>>();
  private current: ResolutionProfile | null = null;

  constructor(core: FeatureQualityDecl) {
    this.register(core);
  }

  /** Register a feature's declaration (`addFeature`, before the feature's `init`). */
  register(decl: FeatureQualityDecl): void {
    for (const s of decl.settings) {
      const other = this.byId.get(s.id);
      // A second instance of the same feature (two atmosphere features, each with its own id) shares the setting.
      if (other && JSON.stringify(other.setting) === JSON.stringify(s)) continue;
      if (other) throw new Error(`quality: setting "${s.id}" of "${decl.featureId}" is already declared differently by "${other.featureId}"`);
      if (!s.levels.some((l) => l.name === 'ultra')) throw new Error(`quality: setting "${s.id}" of "${decl.featureId}" has no 'ultra' level`);
      const entry = { featureId: decl.featureId, setting: s };
      this.registered.push(entry);
      this.byId.set(s.id, entry);
    }
  }

  settings(): readonly RegisteredSetting[] {
    return this.registered;
  }

  level(settingId: string): QualityLevelName {
    return this.levels.get(settingId) ?? 'ultra';
  }

  params(settingId: string, decl?: FeatureQualityDecl): Readonly<Record<string, number>> {
    // A page that wraps a feature without its `quality` member still has the feature's own declaration.
    if (!this.byId.has(settingId) && decl) this.register(decl);
    const entry = this.byId.get(settingId);
    if (!entry) throw new Error(`quality: no feature declares the setting "${settingId}"`);
    return paramsAt(entry.setting, this.level(settingId));
  }

  onRebuild(settingId: string, rebuild: (params: Readonly<Record<string, number>>) => void | Promise<void>): void {
    const entry = this.byId.get(settingId);
    if (!entry) throw new Error(`quality: onRebuild("${settingId}"): no feature declares it`);
    if (entry.setting.apply !== 'rebuild') throw new Error(`quality: onRebuild("${settingId}"): the setting is applied live`);
    if (this.rebuilders.has(settingId)) throw new Error(`quality: onRebuild("${settingId}") is registered twice`);
    this.rebuilders.set(settingId, rebuild);
  }

  profile(): ResolutionProfile | null {
    return this.current ? { ...this.current, levels: { ...this.current.levels } } : null;
  }

  /** Take a profile: the levels change at once (live settings are read from the next frame on); returns what changed. */
  set(profile: ResolutionProfile): QualityChange {
    validateProfile(profile);
    const change: QualityChange = { live: [], rebuild: [] };
    for (const { setting } of this.registered) {
      const before = this.level(setting.id);
      const after = profile.levels[setting.id] ?? 'ultra';
      if (before === after) continue;
      const a = paramsAt(setting, before);
      const b = paramsAt(setting, after);
      this.levels.set(setting.id, after);
      const same = Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
      if (same) continue;
      (setting.apply === 'rebuild' ? change.rebuild : change.live).push(setting.id);
    }
    this.current = { ...profile, levels: { ...profile.levels } };
    return change;
  }

  /** Run the rebuilds of these settings (each with its current parameters), in the order given. */
  async rebuild(ids: readonly string[]): Promise<void> {
    for (const id of ids) await this.rebuilders.get(id)?.(this.params(id));
  }
}

/**
 * The six fields of the deprecated `QualitySettings` (RenderContext.quality), kept as the resolved view of
 * the profile for any reader of the contract until the lead retires it.
 */
export function legacyQualityView(q: CoreQuality, renderScaleMin: number, renderScaleMax: number, legacy: QualitySettings): QualitySettings {
  const has = (id: string): boolean => q.settings().some((s) => s.setting.id === id);
  return {
    renderScaleMin,
    renderScaleMax,
    terrainPxPerQuad: has('terrain') ? q.params('terrain')['pxPerQuad']! : legacy.terrainPxPerQuad,
    shadowResolution: q.params('shadows')['mapSize']!,
    cloudSteps: has('clouds') ? q.params('clouds')['steps']! : legacy.cloudSteps,
    atmosphereSteps: has('atmosphere') ? q.params('atmosphere')['steps']! : legacy.atmosphereSteps,
  };
}
