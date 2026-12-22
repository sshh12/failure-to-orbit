/**
 * TWO EXPOSURES IN AN INTERIOR VIEW (round picture-stability 9; post/exposure.ts `outsideMeterInput`,
 * `cabinMeterInput`, `MeterInput.cabinSamples`). The lead's law: in the cockpit the eye sees both - the world through the
 * windows exposed as the chase view of the same moment exposes it, the cabin as rule 9 exposes it. On cabins made up here:
 * the outside is metered as an exterior camera meters a frame of what the windows show (its shares against its own
 * samples), the cabin by the interior rules on its own samples alone (the window's terms have nothing to act on), and a
 * meter input without the member - every exterior, map and one-exposure input - meters to the bit as before.
 */
import { describe, expect, it } from 'vitest';
import {
  cabinMeterInput,
  HISTOGRAM_BINS,
  interiorFarGain,
  luminanceBin,
  meterExposure,
  outsideMeterInput,
  sunny16Ev,
  type MeterInput,
} from '@/render/core/post/exposure';

const SUN = 128_000;
/** A histogram from (luminance cd/m^2, samples) pairs. */
const hist = (pairs: [number, number][]): number[] => {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [l, n] of pairs) h[luminanceBin(l)] = h[luminanceBin(l)]! + n;
  return h;
};
const add = (a: number[], b: number[]): number[] => a.map((x, i) => x + b[i]!);
const N = 20_000;
/** A sunlit cabin: paint at 20-60 cd/m^2, recesses at 2, a sun patch at 9,000 on 3 % of the frame; 600 black display samples under the floor. */
const CABIN = hist([
  [2, 3_000],
  [20, 6_000],
  [40, 5_000],
  [60, 3_000],
  [9_000, 600],
]);
const CABIN_SAMPLES = 3_000 + 6_000 + 5_000 + 3_000 + 600 + 600;
/** The sunlit Earth in the windows: cloud tops at 25,000 cd/m^2, sea at 600, land at 1,500 (the rest of the frame). */
const EARTH = hist([
  [25_000, 500],
  [1_500, 400],
  [600, 900],
]);
const OUTSIDE_SAMPLES = N - CABIN_SAMPLES;

const base = (extra: Partial<MeterInput> = {}): MeterInput => ({
  histogram: add(CABIN, EARTH),
  histogramNear: CABIN,
  sampleCount: N,
  sunIlluminance: SUN,
  sunVisibility: 1,
  litObjectInView: true,
  kind: 'interior',
  exposureCompensation: 0,
  minEv100: null,
  look: 2,
  incidentBound: true,
  cabinTenth: true,
  sunElevationSin: 0.8,
  sunLitFraction: 0.05,
  ...extra,
});

describe('two exposures in an interior view (request core-22)', () => {
  it('the outside is metered as an exterior camera meters a frame of what the windows show, every share over the outside\'s samples', () => {
    const m = base({ cabinSamples: CABIN_SAMPLES });
    const r = meterExposure(m);
    const exterior = meterExposure({ ...base(), kind: 'external', histogram: EARTH, histogramNear: new Array<number>(HISTOGRAM_BINS).fill(0), sampleCount: OUTSIDE_SAMPLES, sunLitFraction: 0.05 * (N / OUTSIDE_SAMPLES), emissive: [], cabinTenth: undefined });
    expect(r.targetEv100).toBe(exterior.targetEv100);
    expect(r.outsideShare).toBeCloseTo(OUTSIDE_SAMPLES / N, 12);
    // The sunlit Earth exposed for daylight (within the rules under the sun: sunny 16 - 0.5 .. + 0.5, the incident bound).
    expect(r.targetEv100).toBeGreaterThan(sunny16Ev(SUN) - 0.5);
    expect(r.targetEv100).toBeLessThanOrEqual(sunny16Ev(SUN) + 0.1 + 1e-9);
    // The one exposure kept the cabin's (stops under it) and scaled the window by the far gain.
    const one = meterExposure(base());
    expect(r.targetEv100 - one.targetEv100).toBeGreaterThan(4);
    expect(interiorFarGain(one.farLevel, one.targetEv100, one.farWeight)).toBeLessThan(0.1);
  });

  it('the cabin is metered by the interior rules on its own samples: what the windows show does not move it, the window\'s terms act on nothing', () => {
    const withEarth = meterExposure(base({ cabinSamples: CABIN_SAMPLES })).cabin!;
    const blackSpace = meterExposure(base({ cabinSamples: CABIN_SAMPLES, histogram: CABIN })).cabin!;
    expect(withEarth.targetEv100).toBe(blackSpace.targetEv100);
    expect(withEarth.farWeight).toBe(0);
    expect(withEarth.outsideWeight).toBe(0);
    expect(interiorFarGain(withEarth.farLevel, withEarth.targetEv100, withEarth.farWeight)).toBe(1);
    // It is the interior meter of the cabin alone (rule 9 and the bright areas included), not keyed low for the window.
    expect(withEarth.targetEv100).toBe(meterExposure({ ...base(), histogram: CABIN, histogramSky: undefined }).targetEv100);
    expect(withEarth.targetEv100).toBe(meterExposure(cabinMeterInput(base({ cabinSamples: CABIN_SAMPLES }))).targetEv100);
    // With one exposure the bright Earth keyed the cabin 2.25 EV low (cockpit-16).
    expect(meterExposure(base()).targetEv100).toBeGreaterThan(withEarth.targetEv100 + 1);
  });

  it('a window onto black space with the craft in the sun: the chase view\'s own prior (sunny 16); in the Earth\'s shadow the dark floor', () => {
    const day = meterExposure(base({ cabinSamples: CABIN_SAMPLES, histogram: CABIN, sunLitFraction: 0 }));
    expect(day.targetEv100).toBeCloseTo(sunny16Ev(SUN), 6);
    const night = meterExposure(base({ cabinSamples: CABIN_SAMPLES, histogram: CABIN, sunLitFraction: 0, sunIlluminance: 0, sunVisibility: 0, litObjectInView: false }));
    expect(night.targetEv100).toBe(-6);
    // The cabin at night by its own lamps (the night key), whatever the outside's floor.
    expect(night.cabin!.targetEv100).toBeGreaterThan(0);
  });

  it('the panes\' hints count for the outside as exterior hints over its samples; an unmarked hint is not the interior view\'s', () => {
    const m = base({ cabinSamples: CABIN_SAMPLES, emissive: [{ luminance: 2e5, coverage: 0.01, inside: true }, { luminance: 9e5, coverage: 0.3 }] });
    const o = outsideMeterInput(m);
    expect(o.kind).toBe('external');
    expect(o.sampleCount).toBe(OUTSIDE_SAMPLES);
    expect(o.emissive!.length).toBe(1);
    expect(o.emissive![0]!.luminance).toBe(2e5);
    expect(o.emissive![0]!.inside).toBeUndefined();
    expect(o.emissive![0]!.coverage).toBeCloseTo((0.01 * N) / OUTSIDE_SAMPLES, 12);
    expect(o.cabinSamples).toBeUndefined();
    expect(o.cabinTenth).toBeUndefined();
    // The panes' sheath stops the outside down; the cabin does not see it.
    const r = meterExposure(m);
    expect(r.targetEv100).toBeGreaterThan(meterExposure(base({ cabinSamples: CABIN_SAMPLES })).targetEv100);
    expect(r.cabin!.targetEv100).toBe(meterExposure(base({ cabinSamples: CABIN_SAMPLES })).cabin!.targetEv100);
  });

  it('minEv100 is the frame\'s, the compensation both\'s; with no outside sample the prior alone', () => {
    const r = meterExposure(base({ cabinSamples: CABIN_SAMPLES, minEv100: 16, exposureCompensation: 1 }));
    expect(r.targetEv100).toBe(16);
    const plain = meterExposure(base({ cabinSamples: CABIN_SAMPLES }));
    expect(r.cabin!.targetEv100).toBeCloseTo(plain.cabin!.targetEv100 - 1, 9);
    const console = meterExposure(base({ cabinSamples: N, histogram: CABIN }));
    expect(console.outsideShare).toBe(0);
    expect(Number.isFinite(console.targetEv100)).toBe(true);
    expect(console.targetEv100).toBeCloseTo(sunny16Ev(SUN), 6);
  });

  it('every input without the member, and an exterior or map view with it, meters to the bit as before', () => {
    for (const kind of ['external', 'map'] as const) {
      const m = base({ kind, cabinTenth: undefined });
      expect(meterExposure({ ...m, cabinSamples: CABIN_SAMPLES })).toEqual(meterExposure(m));
    }
    const r = meterExposure(base());
    expect(r.cabin).toBeUndefined();
    expect(r.outsideShare).toBeUndefined();
  });
});
