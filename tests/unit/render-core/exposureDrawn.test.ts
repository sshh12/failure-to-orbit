/**
 * WHAT IS DRAWN (post/exposure.ts `drawnEmitter`, MeterInput.histogramDrawn; round picture-stability 3, B09 by day): the
 * meter takes an emitter's share of the frame and its level for METER2 rules 4 and 7 from what the frame draws, where
 * that covers more than the emitter's hint says. The frames below are made like the sunlit entry's: a daylight scene
 * (sunlit cloud), the sheath told with the ellipse of the body (3 % of the frame).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DRAWN_RANGE_STOPS, EXPOSURE_K, HISTOGRAM_BINS, binLuminance, drawnEmitter, interiorFarGain, luminanceBin, meterExposure, panesHints, type MeterInput } from '@/render/core/post/exposure';

const N = 100000;
const SUN = 128000;
const SHEATH = 7.2e5;

function day(extra: Partial<MeterInput> = {}): MeterInput {
  const histogram = new Array<number>(HISTOGRAM_BINS).fill(0);
  // Sunlit cloud and ground under the entry: 60 % of the frame about a white card's luminance in that sun.
  histogram[luminanceBin(0.75 * (SUN / Math.PI))] = 0.6 * N;
  return {
    histogram,
    histogramNear: new Array<number>(HISTOGRAM_BINS).fill(0),
    sampleCount: N,
    sunIlluminance: SUN,
    sunVisibility: 1,
    litObjectInView: true,
    kind: 'external',
    exposureCompensation: 0,
    minEv100: null,
    sunElevationSin: 0.64,
    skyInAir: 0,
    incidentBound: true,
    emissive: [{ luminance: SHEATH / 2, coverage: 0.03 }],
    ...extra,
  };
}
/** What the frame draws: `share` of the frame at `level`, and a faint glow over as much again, six stops under it. */
function drawn(share: number, level: number): number[] {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  h[luminanceBin(level)] = share * N;
  h[luminanceBin(level / 64)] = share * N;
  return h;
}

describe('the drawn emitter', () => {
  it('its level is the luminance-weighted mean of what is drawn, its share what lies within DRAWN_RANGE_STOPS of it', () => {
    const d = drawnEmitter(drawn(0.05, 8e5), N)!;
    const L = binLuminance(luminanceBin(8e5));
    const l = binLuminance(luminanceBin(8e5 / 64));
    expect(d.level).toBeCloseTo((L * L + l * l) / (L + l), 6);
    // (The glow six stops under the level is not the emitter the eye sees.)
    expect(DRAWN_RANGE_STOPS).toBeLessThan(6);
    expect(d.share).toBeCloseTo(0.05, 12);
    expect(drawnEmitter(new Array<number>(HISTOGRAM_BINS).fill(0), N)).toBeNull();
    expect(drawnEmitter(undefined, N)).toBeNull();
  });

  it('B09 BY DAY: the sheath told as 3 % of the frame and drawn over 12 % - rule 7 acts on the drawn share and level (the exposure stops down for it); told alone it does not', () => {
    const told = meterExposure(day());
    const seen = meterExposure(day({ histogramDrawn: drawn(0.12, 8e5) }));
    expect(seen.targetEv100).toBeGreaterThan(told.targetEv100 + 0.5);
    // (Rule 7 is a floor: the emitter's own exposure less a stop, whole from 15 % of the frame.)
    const own = Math.log2(drawnEmitter(drawn(0.12, 8e5), N)!.level / (4 * 0.18 * 1.2)) - 1;
    expect(seen.targetEv100).toBeLessThan(own);
    expect(meterExposure(day({ histogramDrawn: drawn(0.15, 8e5) })).targetEv100).toBeCloseTo(own, 9);
  });

  it('a drawing that covers no more than the hint changes nothing (the same result to the bit); without a hint the drawing is not read', () => {
    expect(meterExposure(day({ histogramDrawn: drawn(0.02, 8e5) }))).toEqual(meterExposure(day()));
    expect(meterExposure(day({ emissive: [], histogramDrawn: drawn(0.2, 8e5) }))).toEqual(meterExposure(day({ emissive: [] })));
  });
});

describe('an entry\'s glow in a cabin\'s windows, on a cabin recorded in the game', () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cabinRecords.json');
  const recorded = (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { input: Record<string, unknown> }>)['sweep-cockpit-leo']!.input;
  const dense = (pairs: unknown): number[] => {
    const h = new Array<number>(HISTOGRAM_BINS).fill(0);
    for (const [bin, count] of pairs as [number, number][]) h[bin] = count;
    return h;
  };
  const cabin = { ...recorded, histogram: dense(recorded['histogram']), histogramNear: dense(recorded['histogramNear']), histogramSky: dense(recorded['histogramSky']), cabinTenth: true } as unknown as MeterInput;
  const night: MeterInput = { ...cabin, sunIlluminance: 0, sunVisibility: 0, sunDirectShare: 0, sunLitFraction: 0, sunElevationSin: -0.2 };
  /** The panes, 9 % of the frame, their glow a stop from its dimmest part to its brightest about `level`. */
  const panes = (level: number): number[] => {
    const h = new Array<number>(HISTOGRAM_BINS).fill(0);
    for (let i = 0; i < 20; i++) h[luminanceBin(level * 2 ** ((i - 9.5) / 20))]! += (0.09 * cabin.sampleCount) / 20;
    return h;
  };

  it('stands near white however bright the entry is, by day and by night: neither burnt out nor dull', () => {
    for (const [name, seat] of [['day', cabin], ['night', night]] as const) {
      for (let level = 200; level <= 6400; level *= 2 ** 0.5) {
        const r = meterExposure({ ...seat, emissive: panesHints(panes(level), seat.sampleCount) });
        const shown = (level * interiorFarGain(r.farLevel, r.targetEv100, r.farWeight)) / (EXPOSURE_K * 2 ** r.targetEv100);
        expect(Math.log2(shown), `${name}, ${level.toFixed(0)} cd/m^2`).toBeGreaterThan(-0.5);
        expect(Math.log2(shown), `${name}, ${level.toFixed(0)} cd/m^2`).toBeLessThan(0.6);
      }
    }
  });

  it('leaves the cabin as it was while it is fainter than the sunlit cabin, and where nothing glows', () => {
    for (const drawn of [panes(20), new Array<number>(HISTOGRAM_BINS).fill(0)]) {
      const r = meterExposure({ ...cabin, emissive: panesHints(drawn, cabin.sampleCount) });
      expect(r.targetEv100).toBe(meterExposure(cabin).targetEv100);
      expect(interiorFarGain(r.farLevel, r.targetEv100, r.farWeight)).toBe(1);
    }
  });
});
