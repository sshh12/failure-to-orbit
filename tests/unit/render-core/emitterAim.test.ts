/**
 * RULE 7 UNDER THE HUE-TRUE SHOULDER (round picture-stability 4, item 3; post/exposure.ts EMITTER_AIM_*): by night a large
 * emitter's exposure is aimed so that the 98th percentile of its drawn luminance stands at 4 pre-exposed (the shoulder's
 * top); by day the scene's exposure stands; off unless the meter's input asks for it. On the night entry's recorded
 * input (fixtures/meterRecords.json, entryPeakHeating) with a drawn histogram laid over it. Between the two, at first light,
 * on the night entry as it was drawn (fixtures/nightRecords.json, nightEntry16m).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { drawnEmitter, drawnPercentile, EMITTER_AIM_PERCENTILE, EMITTER_AIM_PRE_EXPOSED, EXPOSURE_K, HISTOGRAM_BINS, HISTOGRAM_MIN_LOG2, HISTOGRAM_RANGE_LOG2, meterExposure, sunThroughAir, type MeterInput } from '@/render/core/post/exposure';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'meterRecords.json');
const packed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { input: Record<string, unknown> }>;
const dense = (pairs: [number, number][] | null | undefined): number[] => {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [bin, count] of pairs ?? []) h[bin] = count;
  return h;
};
const binOf = (l: number): number => Math.floor(((Math.log2(l) - HISTOGRAM_MIN_LOG2) / HISTOGRAM_RANGE_LOG2) * HISTOGRAM_BINS);
const night = (extra: Partial<MeterInput> = {}): MeterInput => {
  const p = packed['entryPeakHeating']!.input;
  return { ...p, histogram: dense(p['histogram'] as [number, number][]), histogramNear: dense(p['histogramNear'] as [number, number][]), ...(p['histogramSky'] ? { histogramSky: dense(p['histogramSky'] as [number, number][]) } : {}), look: 2, ...extra } as MeterInput;
};
/** A drawn sheath over a fifth of the frame: its samples spread evenly over four stops up to 6e5 cd/m^2. */
function drawnSheath(sampleCount: number): number[] {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  const top = binOf(6e5);
  const bins = Math.round((4 * HISTOGRAM_BINS) / HISTOGRAM_RANGE_LOG2);
  for (let i = top - bins + 1; i <= top; i++) h[i] = Math.round((0.2 * sampleCount) / bins);
  return h;
}

describe('rule 7 aims a large emitter\'s drawn light at the shoulder\'s top by night (item 3)', () => {
  it('the percentile of what is drawn: the 98th of the samples within four stops of the drawn level', () => {
    const n = night().sampleCount;
    const h = drawnSheath(n);
    const d = drawnEmitter(h, n)!;
    expect(d.share).toBeGreaterThan(0.15);
    const p = drawnPercentile(h, n, EMITTER_AIM_PERCENTILE)!;
    expect(p).toBeGreaterThan(4.5e5);
    expect(p).toBeLessThan(6.5e5);
    expect(drawnPercentile(new Array<number>(HISTOGRAM_BINS).fill(0), n, 0.98)).toBeNull();
  });

  it('by night the target puts that percentile at 4 pre-exposed (a drawn share over 1 %: the whole weight); without the switch rule 7 is as before', () => {
    const base = night();
    const h = drawnSheath(base.sampleCount);
    const without = meterExposure({ ...base, histogramDrawn: h }).targetEv100;
    const withAim = meterExposure({ ...base, histogramDrawn: h, emitterAim: true }).targetEv100;
    const p = drawnPercentile(h, base.sampleCount, EMITTER_AIM_PERCENTILE)!;
    expect(withAim).toBeCloseTo(Math.log2(p / (EXPOSURE_K * EMITTER_AIM_PRE_EXPOSED)), 6);
    expect(withAim).not.toBeCloseTo(without, 1);
    // The hottest part stands at the shoulder's top at that exposure.
    expect(p / (EXPOSURE_K * 2 ** withAim)).toBeCloseTo(EMITTER_AIM_PRE_EXPOSED, 6);
    // With the switch absent or false the meter is the meter before the round, to the bit.
    expect(meterExposure({ ...base, histogramDrawn: h, emitterAim: false }).targetEv100).toBe(without);
  });

  it('by day the scene\'s exposure stands: under the sun the aim has no weight', () => {
    const day = night({ sunIlluminance: 128_000, sunVisibility: 1, sunDirectShare: 1, litObjectInView: true, sunElevationSin: 0.6, sunLitFraction: 0.3 });
    const h = drawnSheath(day.sampleCount);
    const without = meterExposure({ ...day, histogramDrawn: h }).targetEv100;
    const withAim = meterExposure({ ...day, histogramDrawn: h, emitterAim: true }).targetEv100;
    expect(Math.abs(withAim - without)).toBeLessThan(1e-9);
  });
});

const entry = (JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'nightRecords.json'), 'utf8')) as typeof packed)['nightEntry16m']!.input;
/** The recorded night entry from `metres`, its glow `dimmer` stops down, its hull in what arrives of a sun: `share` of its light (0: under the horizon). */
function entryAt(share: number, metres: number, dimmer = 0): MeterInput {
  const nearer = (16 / metres) ** 2;
  const samples = entry['sampleCount'] as number;
  const glow = (entry['emissive'] as { luminance: number; coverage: number }[])[0]!;
  // The craft and its glow go with the distance, the dark ground does not.
  const histogram = dense(entry['histogram'] as [number, number][]).map((n, bin) => (bin > binOf(1) ? n * nearer : n));
  if (share > 0) histogram[binOf((0.4 * 128_000 * share) / Math.PI)]! += 0.01 * nearer * samples;
  const drawn = dense(entry['histogramDrawn'] as [number, number][]).map((n) => n * nearer);
  return {
    ...entry,
    histogram,
    histogramNear: dense(null),
    histogramSky: dense(entry['histogramSky'] as [number, number][]),
    histogramDrawn: drawn.map((_, bin) => drawn[bin + (dimmer * HISTOGRAM_BINS) / HISTOGRAM_RANGE_LOG2] ?? 0),
    // (Never told smaller than its glare: 1.1 % of the frame.)
    emissive: [{ ...glow, luminance: glow.luminance / 2 ** dimmer, coverage: Math.max(0.011, glow.coverage * nearer) }],
    emitterHeldSeconds: 60,
    litObjectInView: true,
    sunIlluminance: sunThroughAir(128_000, share, false),
    sunVisibility: share > 0 ? 1 : 0,
    sunDirectShare: share,
  } as unknown as MeterInput;
}
/** The sun's light as it clears the limb's air: from a hundred thousandth to the whole, a quarter of a stop at a time. */
const rising = Array.from({ length: 67 }, (_, k) => 2 ** (-16.5 + k / 4));

describe('a glowing entry at the sun\'s first light', () => {
  it('goes from the glow\'s exposure to the day\'s and does not burn out on the way, from beside the craft and from far off', () => {
    for (const metres of [16, 22, 40, 60, 100]) {
      const night = meterExposure(entryAt(0, metres)).targetEv100;
      const day = meterExposure(entryAt(1, metres)).targetEv100;
      expect(day, `${metres} m`).toBeLessThan(night - 1);
      let last = night;
      for (const share of rising) {
        const ev = meterExposure(entryAt(share, metres)).targetEv100;
        const at = `${metres} m, ${share} of the light`;
        expect(ev, at).toBeGreaterThan(day - 0.3);
        expect(ev, at).toBeLessThan(night + 0.1);
        expect(Math.abs(ev - last), at).toBeLessThan(0.4);
        last = ev;
      }
    }
  });

  it('the picture darkens by no jump as the sunlit scene outshines a dimmer glow', () => {
    for (const [metres, dimmer] of [[40, 4], [60, 4], [80, 5], [110, 5]] as const) {
      let last = meterExposure(entryAt(2 ** -5, metres, dimmer)).targetEv100;
      for (let stops = -5; stops <= 0; stops += 1 / 64) {
        const ev = meterExposure(entryAt(2 ** stops, metres, dimmer)).targetEv100;
        expect(Math.abs(ev - last), `${metres} m, ${dimmer} stops, ${(2 ** stops).toFixed(3)} of the light`).toBeLessThan(0.3);
        last = ev;
      }
    }
  });

  it('a glow that has all but gone does not burn the scene the sun lights by then', () => {
    for (const share of rising.filter((s) => s > 0.05)) {
      const faint = entryAt(share, 22, 9);
      const without = meterExposure({ ...faint, emissive: [], histogramDrawn: dense(null) }).targetEv100;
      expect(meterExposure(faint).targetEv100, `${share} of the light`).toBeGreaterThan(without - 0.5);
    }
  });

  it('by day a glint of the sun beside a glow fainter than it sets no exposure, as without the glow', () => {
    const day = entryAt(1, 16);
    const histogram = dense(null);
    histogram[binOf(1500)] = 0.6 * day.sampleCount;
    histogram[binOf(1.5e5)] = 0.01 * day.sampleCount;
    const at = (luminance: number): number => meterExposure({ ...day, sunElevationSin: 0.34, histogram, histogramDrawn: dense(null), emissive: luminance > 0 ? [{ luminance, coverage: 0.0113 }] : [] }).targetEv100;
    expect(Math.abs(at(3800) - at(0))).toBeLessThan(0.1);
    // Over the white of what the sun lights it goes out of the frame's level by no jump.
    for (let level = 40_000; level < 160_000; level *= 1.02) expect(Math.abs(at(level * 1.02) - at(level)), `${level.toFixed(0)} cd/m^2`).toBeLessThan(0.15);
  });
});
