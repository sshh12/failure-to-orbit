/**
 * RULE 7 UNDER THE HUE-TRUE SHOULDER (round picture-stability 4, item 3; post/exposure.ts EMITTER_AIM_*): by night a large
 * emitter's exposure is aimed so that the 98th percentile of its drawn luminance stands at 4 pre-exposed (the shoulder's
 * top); by day the scene's exposure stands; off unless the meter's input asks for it. On the night entry's recorded
 * input (fixtures/meterRecords.json, entryPeakHeating) with a drawn histogram laid over it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { drawnEmitter, drawnPercentile, EMITTER_AIM_PERCENTILE, EMITTER_AIM_PRE_EXPOSED, EXPOSURE_K, HISTOGRAM_BINS, HISTOGRAM_MIN_LOG2, HISTOGRAM_RANGE_LOG2, meterExposure, type MeterInput } from '@/render/core/post/exposure';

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
