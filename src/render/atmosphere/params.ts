/**
 * Tunables of the cloud renderer: the free-form `params` record of CloudRenderDef
 * (data/defs/render/<body>.clouds.json) resolved against defaults, with validation. Pure data.
 */
import { BILLOW_REACH, BILLOW_REACH_TALL } from './shaders/cloudField';
import type { CloudRenderDef } from '@/core/contracts/defs';

export interface CloudParams {
  /** Shell above the reference radius, m. */
  bottomAltitude: number;
  topAltitude: number;
  /** Name of the coverage map under the tile set's `globals`. */
  coverageMap: string;

  // --- noise scales (tile sizes in metres)
  highNoiseScaleM: number;
  mesoscaleScaleM: number;
  weatherScaleM: number;

  // --- low layer (cumulus / stratocumulus)
  /** How high single low clouds may grow, m (the map's cloud top can make it up to half as much again, or less); a closed deck is about a third as deep. */
  lowThicknessM: number;
  /** Extinction inside low cloud, 1 / m. */
  lowExtinction: number;
  /** Width of the density ramp at an edge of the upper body, in units of the shape noise x 2.5. */
  lowEdgeSoftness: number;
  /** Low-layer coverage per unit of map coverage. */
  lowCoverageGain: number;
  /** Coverage of fair-weather cumulus fields where the map is clear (weather-scale noise decides where). */
  fairWeatherCoverage: number;
  /** Size of the low clouds and of everything on them (1 = cumulus from some hundred metres to a few kilometres wide). */
  lowScale: number;
  /** How far their billows stand out (1 = cumulus, 0 = smooth bodies). */
  lowBillow: number;
  /** 0 = clouds with a surface, 1 = veils that are thickest in the middle. */
  lowVeil: number;
  /** Which of the single clouds stand: another number, others in the same clusters. */
  seed: number;
  /** Strength of the erosion of the upper body (deep enough to open holes) and the pixel footprint (m) from which it fades. */
  detailErosion: number;
  detailFadeFootprintM: number;
  /** Extinction of the thinnest cloud the map shows, as a share of `lowExtinction` (the map's coverage is an opacity too). */
  lowThinDensity: number;
  /** Mesoscale variation of the low layer's extinction, in octaves either way (0 = uniform decks). */
  lowDensityVariation: number;

  // --- upper body (altostratus, anvils) and where it reaches down to the low layer (nimbostratus, cumulonimbus)
  highThicknessMinM: number;
  highThicknessMaxM: number;
  /** Optical depth of its sheets under closed cover where they stand high: about the middle value (they spread from nothing to seven times this). */
  highOpticalDepth: number;
  /** Map coverage round which its sheets close (only where the map's cloud top leaves room above the low layer). */
  highCoverage: number;
  /** Map coverage at which the upper body starts to reach down to the low layer / does. */
  deepCoverageStart: number;
  deepCoverageFull: number;
  /** Depth of the relief of the upper body's top, m (0.6 to 1.6 times this, growing with depth). */
  topReliefM: number;

  // --- lighting
  phaseG1: number;
  phaseG2: number;
  phaseMix: number;
  /** Reach of the cone samples towards the sun, m. */
  sunReachM: number;
  /** Gain of each further multi-scattering octave (Wrenninge a = b = c). */
  multiScatterGain: number;
  /** Strength of the diffuse field inside thick cloud (the high scattering orders), and the asymmetry g of real cloud droplets that sets how fast it decays with optical depth (two-stream). */
  diffuseScatter: number;
  diffusionG: number;
  /** Scale of the sky / ground ambient term. */
  ambientScale: number;
  /** Albedo of the ground for the light bounced into cloud bases. */
  groundAlbedo: number;

  // --- march
  /** Primary step = distance x stepFactor, clamped to [stepMinM, stepMaxM] (longer at a lower quality, past the step budget, and where a pixel is wider than the clouds are deep). */
  stepFactor: number;
  stepMinM: number;
  stepMaxM: number;
  // --- shadows
  /** Half width of the near shadow map at ground level, m; from above the layer it grows by `shadowAltitudeGain` per metre of distance to the point of the cloud base the camera looks at (the map's centre). */
  shadowHalfExtentM: number;
  shadowAltitudeGain: number;
  shadowMapSize: number;
  /** Density steps along a line of the shadow map with the sun overhead (up to twice as many as it gets low). */
  shadowSteps: number;

  // --- motion (sim time)
  /** Eastward drift of the clouds through the weather map, which stays where it is, m/s at the equator. */
  noiseDriftMps: number;
  /** Shear of the wind with altitude (m of drift per m of altitude), with which the clouds lean and the weather's sheets are drawn out, and vertical evolution speed of the detail, m/s. */
  windShear: number;
  detailRiseMps: number;
  /** Under a time warp of more than this the clouds of its beginning are held. */
  maxTimeRate: number;
}

/** Width (m) of a pixel from which on clouds of the scale 1 are sheets. */
const SHEET_PIXEL = 220;
/** An eye less than this (m) above clouds of the scale 1 sees their sides: they are sheets the further from it. */
const SHEET_RISE = 40000;
/** Width (m) of a pixel from which on clouds are sheets for an eye `over` (m) above the roof of their shell: wider than their billows, and the more so the lower the eye; never for one under the roof. */
export function sheetPixel(p: CloudParams, over: number): number {
  const scale = p.weatherScaleM / 350000;
  return over <= 0 ? 1e30 : SHEET_PIXEL * Math.max(scale, p.lowScale) * Math.max((SHEET_RISE * scale) / over, 1);
}

/** How far the shell has room for sheets over the low clouds: 0 for a shallow one, which is fog or a deck and nothing else (`sheetRoom` of the shaders). */
export function sheetRoom(p: CloudParams): number {
  const depth = p.topAltitude - p.bottomAltitude;
  const from = 0.8 * p.highThicknessMinM;
  const t = Math.min(Math.max((depth - Math.min(depth, 1.5 * p.lowThicknessM) - from) / Math.max(0.8 * p.highThicknessMaxM - from, 200), 0), 1);
  return t * t * (3 - 2 * t);
}

/** A low cloud that grows as high as it may, in units of `lowThicknessM`: 1.5 (the most that the shaders' cloudWeatherAt gives it) x 1.03 (the highest dome of a plume). */
const GROWN = 1.55;
/** How far its billows stand out at most (m). */
const billows = (p: CloudParams): number => (BILLOW_REACH + BILLOW_REACH_TALL) * p.lowScale * Math.max(p.lowBillow, 1);
/** Where the shell that is marched for low clouds ends, m of altitude. (The rise of a base is not counted: billows seldom stand out as far as they may.) */
export const lowCeiling = (p: CloudParams): number => Math.min(p.bottomAltitude + GROWN * p.lowThicknessM + billows(p), p.topAltitude);

const DEFAULTS: Omit<CloudParams, 'bottomAltitude' | 'topAltitude' | 'coverageMap'> = {
  highNoiseScaleM: 14000,
  mesoscaleScaleM: 46000,
  weatherScaleM: 350000,
  lowThicknessM: 1900,
  lowExtinction: 0.07,
  lowEdgeSoftness: 0.05,
  lowCoverageGain: 1,
  fairWeatherCoverage: 0.2,
  lowScale: 1,
  lowBillow: 1,
  lowVeil: 0,
  seed: 7,
  detailErosion: 0.3,
  detailFadeFootprintM: 400,
  lowThinDensity: 0.2,
  lowDensityVariation: 1,
  highThicknessMinM: 600,
  highThicknessMaxM: 2600,
  highOpticalDepth: 12.4,
  highCoverage: 0.64,
  deepCoverageStart: 0.72,
  deepCoverageFull: 0.95,
  topReliefM: 600,
  phaseG1: 0.8,
  phaseG2: -0.3,
  phaseMix: 0.5,
  sunReachM: 2000,
  multiScatterGain: 0.5,
  diffuseScatter: 0.9,
  diffusionG: 0.85,
  ambientScale: 1,
  groundAlbedo: 0.1,
  stepFactor: 0.008,
  stepMinM: 40,
  stepMaxM: 600,
  shadowHalfExtentM: 30000,
  shadowAltitudeGain: 0.75,
  shadowMapSize: 1024,
  shadowSteps: 16,
  noiseDriftMps: 8,
  windShear: 0.12,
  detailRiseMps: 1.5,
  maxTimeRate: 12,
};

export const CLOUD_PARAM_KEYS = Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[];

/** Resolve a CloudRenderDef; unknown keys and non-finite or negative values are reported in `problems`. */
export function resolveCloudParams(def: CloudRenderDef): { params: CloudParams; problems: string[] } {
  const problems: string[] = [];
  const out: CloudParams = { ...DEFAULTS, bottomAltitude: def.bottomAltitude, topAltitude: def.topAltitude, coverageMap: def.coverageMap };
  const signed = new Set<string>(['phaseG2', 'noiseDriftMps', 'windShear', 'detailRiseMps']);
  for (const [key, value] of Object.entries(def.params ?? {})) {
    if (!(key in DEFAULTS)) {
      problems.push(`unknown cloud parameter "${key}"`);
      continue;
    }
    if (!Number.isFinite(value) || (value < 0 && !signed.has(key))) {
      problems.push(`cloud parameter "${key}" = ${value} is not a valid number`);
      continue;
    }
    (out as unknown as Record<string, number>)[key] = value;
  }
  if (!(out.topAltitude > out.bottomAltitude) || out.bottomAltitude < 0) problems.push(`cloud shell ${out.bottomAltitude}..${out.topAltitude} m is empty`);
  // Ranges outside which the model stops meaning anything (a threshold that never lets go, a sheet thicker
  // than the shell, steps that cannot fit their budget): reported where the definition asks for it, and the default is
  // used, or what of it fits.
  const range = (key: keyof typeof DEFAULTS, lo: number, hi: number): void => {
    const v = out[key];
    if (v < lo || v > hi) {
      if (def.params?.[key] !== undefined) problems.push(`cloud parameter "${key}" = ${v} is outside ${lo}..${hi}`);
      (out as unknown as Record<string, number>)[key] = Math.min(Math.max(DEFAULTS[key], lo), hi);
    }
  };
  range('lowEdgeSoftness', 0.01, 1);
  range('detailErosion', 0, 0.6);
  range('lowCoverageGain', 0, 2);
  range('fairWeatherCoverage', 0, 1);
  range('lowScale', 0.25, 4);
  range('lowBillow', 0, 2);
  range('lowVeil', 0, 1);
  range('seed', 0, 2 ** 24);
  range('lowThinDensity', 0.01, 1);
  range('lowDensityVariation', 0, 3);
  range('lowExtinction', 1e-5, 1);
  range('highOpticalDepth', 0.01, 1000);
  range('phaseG1', 0, 0.98);
  range('phaseG2', -0.98, 0);
  range('phaseMix', 0, 1);
  range('multiScatterGain', 0, 1);
  range('diffusionG', 0, 0.99);
  range('stepFactor', 0.001, 0.2);
  range('stepMinM', 5, 2000);
  range('stepMaxM', out.stepMinM, 20000);
  range('shadowSteps', 4, 64);
  range('maxTimeRate', 1, 1000);
  const depth = out.topAltitude - out.bottomAltitude;
  range('lowThicknessM', 100, Math.max(100, (depth - billows(out)) / GROWN));
  range('highThicknessMinM', 50, depth);
  range('highThicknessMaxM', out.highThicknessMinM, depth);
  range('topReliefM', 0, out.highThicknessMaxM);
  for (const scale of ['highNoiseScaleM', 'mesoscaleScaleM', 'weatherScaleM', 'sunReachM', 'shadowHalfExtentM', 'detailFadeFootprintM'] as const) range(scale, 1, 1e8);
  if (out.shadowMapSize < 64 || out.shadowMapSize > 4096 || (out.shadowMapSize & (out.shadowMapSize - 1)) !== 0) {
    problems.push(`shadowMapSize ${out.shadowMapSize} must be a power of two in 64..4096`);
    out.shadowMapSize = DEFAULTS.shadowMapSize;
  }
  return { params: out, problems };
}
