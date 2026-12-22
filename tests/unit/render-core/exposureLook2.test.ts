/**
 * The meter's rules of look 2 (the switch RendererOptions.look) on what the meter
 * was actually given in the scenes they are for: ten inputs recorded with CoreRenderer.meterInput() on
 * 2026-11-17 (the curve A/B spec; fixtures/meterRecords.json, histograms as [bin, count] pairs) from the pad
 * at noon, the lift-off, the dawn splashdown of the real app (before the contact, with both canopies
 * standing in the frame, after they had gone under) and the night entry (a thruster pulse, the dark between
 * pulses, the peak of heating, the peak of g); and four recorded on 2026-11-30 for the sky rule (METER2
 * rule 1 within the lead's bounds): the reference checkpoints ocean-climb-2m, ocean-climb-200m and
 * pad-sunset, and the splashdown under overcast of the A/B. Their `recordedEv100` is the exposure they were
 * rendered at with the sky rule as it was until then (the sky held at 0.7 pre-exposed whatever it cost).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EV_MAX,
  HISTOGRAM_BINS,
  EV_DARK_FLOOR,
  METER2_EMITTER_DARK_EV,
  METER2_EMITTER_FOLLOW_EV_PER_S,
  METER2_EMITTER_SMALL_EV,
  smallEmitterInFrame,
  METER2_EV_MAX,
  METER2_SKY_HOLD_MAX_EV,
  METER2_SKY_MAX,
  METER2_SKY_MAX_OVERCAST,
  SUNLIT_HIGHLIGHT_MAX_EV,
  EXPOSURE_K,
  meterExposure,
  sunny16Ev,
  type MeterInput,
} from '@/render/core/post/exposure';

interface Packed {
  label: string;
  recordedEv100: number;
  input: Omit<MeterInput, 'histogram' | 'histogramNear' | 'histogramSky'> & { histogram: [number, number][]; histogramNear: [number, number][]; histogramSky?: [number, number][] | null };
}
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'meterRecords.json');
const packed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Packed>;
const dense = (pairs: [number, number][] | null | undefined): number[] => {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [bin, count] of pairs ?? []) h[bin] = count;
  return h;
};
const input = (name: string, look: 1 | 2, extra: Partial<MeterInput> = {}): MeterInput => {
  const p = packed[name]!.input;
  return { ...p, histogram: dense(p.histogram), histogramNear: dense(p.histogramNear), ...(p.histogramSky ? { histogramSky: dense(p.histogramSky) } : {}), look, ...extra } as MeterInput;
};
const target = (name: string, look: 1 | 2, extra: Partial<MeterInput> = {}): number => meterExposure(input(name, look, extra)).targetEv100;

/** A percentile of a recorded histogram, cd/m^2 (the middle of its bin: bins are an eighth of a stop). */
const percentile = (h: ArrayLike<number>, p: number): number => {
  let total = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) total += h[i]!;
  let acc = 0;
  for (let bin = 0; bin < HISTOGRAM_BINS; bin++) {
    acc += h[bin]!;
    if (acc >= p * total) return 2 ** (-12 + ((bin + 0.5) / HISTOGRAM_BINS) * 32);
  }
  return 0;
};
/** Where a luminance stands at an exposure, pre-exposed (0.18 is mid-grey; the camera curve reaches display white at 2.33). */
const preExposed = (luminance: number, ev100: number): number => luminance / (EXPOSURE_K * 2 ** ev100);
/** The frame's target without the sky rule (rule 1 reads the sky's histogram and nothing else of these frames does). */
const NO_SKY = { histogramSky: new Array<number>(HISTOGRAM_BINS).fill(0) };
/** The frame under a sky `bins` eighths of a stop brighter (darker when negative). */
const skyMoved = (name: string, bins: number): Partial<MeterInput> => {
  const sky = input(name, 2).histogramSky as number[];
  const moved = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (let i = 0; i < HISTOGRAM_BINS; i++) {
    const j = Math.max(0, Math.min(HISTOGRAM_BINS - 1, i + bins));
    moved[j] = moved[j]! + sky[i]!;
  }
  return { histogramSky: moved };
};

describe('the meter with look 1 is the meter as it was; without a look it is look 2 (the default since 2026-11-24)', () => {
  it('gives every recorded frame the target it had when it was recorded with look 1, and with no look at all what look 2 gives it', () => {
    const recorded: Record<string, number> = { padNoon: 14.576, liftoff: 14.648, dawnBefore: 9.023, dawnCanopies5s: 12.49, dawnCanopies8s: 12.522, dawnAfter15s: 8.581, entryThrusterPulse: 11.808, entryDark: 1.416, entryPeakHeating: 16.5, entryPeakG: 12.301 };
    for (const [name, ev] of Object.entries(recorded)) {
      expect(target(name, 1), name).toBeCloseTo(ev, 2);
      const { look: _look, ...without } = input(name, 1);
      expect(meterExposure(without as MeterInput), name).toEqual(meterExposure(input(name, 2)));
    }
  });
});

describe('look 2, by day: nothing moves', () => {
  it('the pad at noon and the lift-off are metered as with look 1', () => {
    for (const name of ['padNoon', 'liftoff']) expect(target(name, 2), name).toBeCloseTo(target(name, 1), 9);
  });
});

describe('look 2 under a low sun: the dawn splashdown (request ocean-13)', () => {
  it('with look 1 the two sunlit canopies take the target up by three and a half stops, and back when they have gone under', () => {
    expect(target('dawnCanopies5s', 1) - target('dawnBefore', 1)).toBeGreaterThan(3.4);
    expect(target('dawnCanopies8s', 1) - target('dawnAfter15s', 1)).toBeGreaterThan(3.8);
  });

  it('with look 2 the target moves by a stop and a quarter at most from before the contact, through the canopies, to after it (10.02, 10.65, 10.77, 9.56), where it moved by three and a half', () => {
    // Until 2026-11-30 the sky's hold kept the four within a quarter stop (11.56 to 11.69), at the price of
    // a sea at 0.03 pre-exposed. The sky now takes one stop over the frame's own target, so what rule 2
    // leaves of the canopies in that target (the mean with them and a highlight term bounded at a stop:
    // 9.65 and 9.77 against 9.02 and 8.56 without them) shows: 1.2 stops between the canopies and the
    // frame after them. (Counted from the frame's mean, as the first cut of 7a33550 did, it was 9.69,
    // 10.26, 10.28, 9.56: 0.7 of a stop; the pad at sunset then had 0.4 of a stop for its sky.)
    const names = ['dawnBefore', 'dawnCanopies5s', 'dawnCanopies8s', 'dawnAfter15s'];
    const evs = names.map((n) => target(n, 2));
    expect(evs[0]).toBeCloseTo(10.023, 2);
    expect(evs[1]).toBeCloseTo(10.648, 2);
    expect(evs[2]).toBeCloseTo(10.773, 2);
    expect(evs[3]).toBeCloseTo(9.564, 2);
    expect(Math.max(...evs) - Math.min(...evs)).toBeLessThan(1.25);
    expect(target('dawnCanopies8s', 1) - target('dawnAfter15s', 1)).toBeGreaterThan(3.9);
    for (const name of names) {
      // The sky is held by its stop: its bulk would need two to three (it stands at 1.2 to 3.1 pre-exposed now, white)...
      expect(target(name, 2) - target(name, 2, NO_SKY), name).toBeCloseTo(METER2_SKY_HOLD_MAX_EV, 6);
      expect(preExposed(percentile(input(name, 2).histogramSky as number[], 0.9), target(name, 2)), name).toBeGreaterThan(1.2);
      // ... and the sea's median stands at 0.05 to 0.10 pre-exposed (0.015 to 0.03 with the sky held at 0.7).
      const sea = preExposed(percentile(input(name, 2).histogram, 0.5), target(name, 2));
      expect(sea, name).toBeGreaterThan(0.045);
      expect(sea, name).toBeLessThan(0.11);
    }
  });

  it('without a sky in the frame (the camera looking down at the sea) the canopies raise the target by a stop and a half at most, where they raised it by three and a half', () => {
    const noSky = { histogramSky: new Array<number>(HISTOGRAM_BINS).fill(0) };
    const before = target('dawnBefore', 2, noSky);
    expect(target('dawnCanopies5s', 2, noSky) - before).toBeLessThan(1.5);
    expect(target('dawnCanopies8s', 2, noSky) - before).toBeLessThan(1.5);
    expect(target('dawnCanopies5s', 1, noSky) - target('dawnBefore', 1, noSky)).toBeGreaterThan(3.4);
  });
});

describe('look 2, rule 1: the sky is held by one stop at most (lead decision of 2026-11-30)', () => {
  const scenes = ['oceanClimb2m', 'oceanClimb200m', 'padSunset', 'splashdownOvercast'];

  it('the overcast sea of the ocean climb, the pad at sunset and the splashdown under overcast: the frame without its sky is no longer near black', () => {
    // Target with look 2: as rendered until now -> now (the frame's own target without the rule).
    //   ocean-climb-2m     13.06 -> 10.84 (9.84)      ocean-climb-200m     13.06 -> 11.23 (11.02)
    //   pad-sunset         12.19 -> 10.15 (9.15)      splashdown, overcast 11.69 -> 10.89 (9.89)
    const now: Record<string, number> = { oceanClimb2m: 10.836, oceanClimb200m: 11.226, padSunset: 10.148, splashdownOvercast: 10.894 };
    const was: Record<string, number> = { oceanClimb2m: 13.064, oceanClimb200m: 13.064, padSunset: 12.189, splashdownOvercast: 11.689 };
    for (const name of scenes) {
      expect(target(name, 2), name).toBeCloseTo(now[name]!, 2);
      expect(packed[name]!.recordedEv100, name).toBeCloseTo(was[name]!, 2);
      // The median of the frame without its sky, pre-exposed: 0.017, 0.022, 0.012, 0.062 as rendered until now ...
      const median = percentile(input(name, 2).histogram, 0.5);
      expect(preExposed(median, was[name]!), name).toBeLessThan(0.065);
      // ... 0.079, 0.078, 0.049, 0.107 now (the pad at noon has its ground at 0.073): under the overcasts
      // what is under the sky stands where the pad's ground stands at noon, at sunset two thirds of a stop
      // under it (the sky has its stop there, on top of what the sunlit stack has taken).
      expect(preExposed(median, target(name, 2)), name).toBeGreaterThan(name === 'padSunset' ? 0.045 : 0.07);
      expect(preExposed(median, target(name, 2)), name).toBeLessThan(name === 'padSunset' ? 0.055 : 0.12);
    }
    expect(preExposed(percentile(input('padNoon', 2).histogram, 0.5), target('padNoon', 2))).toBeCloseTo(0.073, 3);
  });

  it('bound (a): never more than one stop over the target without the rule; under an overcast, what the highlight term has taken of that stop the sky does not take again', () => {
    const raise = (name: string): number => target(name, 2) - target(name, 2, NO_SKY);
    for (const name of [...scenes, 'dawnBefore', 'dawnCanopies5s', 'dawnCanopies8s', 'dawnAfter15s', 'padNoon', 'liftoff']) {
      expect(raise(name), name).toBeGreaterThanOrEqual(0);
      expect(raise(name), name).toBeLessThanOrEqual(METER2_SKY_HOLD_MAX_EV + 1e-9);
    }
    // Under an overcast, frames whose own target is their mean (no highlight stands out): the whole stop.
    expect(raise('oceanClimb2m')).toBeCloseTo(1, 6);
    expect(raise('splashdownOvercast')).toBeCloseTo(1, 6);
    // From 200 m the far sea mirrors the bright band under the deck and the highlight term has taken 0.8 of
    // the stop: the sky takes the other 0.2, and the two views of one sea come out alike (0.079 and 0.078).
    expect(raise('oceanClimb200m')).toBeCloseTo(0.202, 2);
    // Under a low sun (no overcast is read under 10 degrees) the sky has its whole stop, on top of what the
    // sunlit stack and mount (0.6 at sunset) or two canopies (0.5 at dawn) have taken: the pad at sunset
    // stands at 10.15, half a stop over look 1 (9.65).
    for (const name of ['padSunset', 'dawnBefore', 'dawnCanopies5s', 'dawnCanopies8s', 'dawnAfter15s']) expect(raise(name), name).toBeCloseTo(1, 6);
    expect(target('padSunset', 1)).toBeCloseTo(9.648, 2);
    // However bright the sky, the stop is the most. (Sixteen times as bright it is no overcast sky any
    // more, so the stop counts from the target in every scene.)
    for (const name of scenes) expect(target(name, 2, skyMoved(name, 32)) - target(name, 2, NO_SKY), name).toBeCloseTo(1, 6);
  });

  it('bound (b): never over the daylight bound for that sun (sunny 16 + half a stop), whatever the sky', () => {
    for (const name of ['padNoon', 'liftoff']) {
      const m = input(name, 2);
      const bound = sunny16Ev(m.sunIlluminance * m.sunVisibility) + SUNLIT_HIGHLIGHT_MAX_EV;
      for (const bins of [8, 16, 24, 32]) expect(target(name, 2, skyMoved(name, bins)), `${name}, sky +${bins} bins`).toBeLessThanOrEqual(bound + 1e-9);
    }
    // The lift-off under a sky eight times as bright: one stop would be 15.65; the daylight bound is 15.58.
    const m = input('liftoff', 2);
    expect(target('liftoff', 2, skyMoved('liftoff', 24))).toBeCloseTo(sunny16Ev(m.sunIlluminance * m.sunVisibility) + SUNLIT_HIGHLIGHT_MAX_EV, 6);
    expect(target('liftoff', 2, skyMoved('liftoff', 24)) - target('liftoff', 2)).toBeCloseTo(0.928, 2);
    // By day, as it is: the sky's bulk stands at 0.38 and 0.30 and the rule does not act; twice as bright, the pad's sky is held at 0.7.
    for (const name of ['padNoon', 'liftoff']) expect(target(name, 2), name).toBe(target(name, 2, NO_SKY));
    const twice = target('padNoon', 2, skyMoved('padNoon', 8));
    expect(twice - target('padNoon', 2)).toBeCloseTo(0.113, 2);
    expect(preExposed(percentile(skyMoved('padNoon', 8).histogramSky as number[], 0.9), twice)).toBeCloseTo(METER2_SKY_MAX, 2);
  });

  it('bound (c): under an overcast the sky may stand at 0.95 before the rule acts; under a clear sky at 0.7', () => {
    const skyAt = (name: string, bins: number, ev: number): number => preExposed(percentile(skyMoved(name, bins).histogramSky as number[], 0.9), ev);
    // The splashdown under overcast (the sun 35 degrees up, nothing in its beam, the sky's median at 0.11 of
    // a white card in it) with its sky a stop and a half darker: 0.86 pre-exposed at the frame's own target. Left alone.
    const base = target('splashdownOvercast', 2, NO_SKY);
    expect(skyAt('splashdownOvercast', -12, base)).toBeCloseTo(0.859, 2);
    expect(target('splashdownOvercast', 2, skyMoved('splashdownOvercast', -12))).toBe(base);
    // A stop darker than it is (1.21): brought to 0.95, not to 0.7.
    const held = target('splashdownOvercast', 2, skyMoved('splashdownOvercast', -8));
    expect(held - base).toBeCloseTo(0.355, 2);
    expect(skyAt('splashdownOvercast', -8, held)).toBeCloseTo(METER2_SKY_MAX_OVERCAST, 2);
    // The same under the ocean climb's deck (its median at 0.135 of the card), two stops darker (1.64 -> 0.95).
    const climb = target('oceanClimb2m', 2, skyMoved('oceanClimb2m', -16));
    expect(skyAt('oceanClimb2m', -16, climb)).toBeCloseTo(METER2_SKY_MAX_OVERCAST, 2);
    // Not an overcast: the dawn (a low sun: a clear sky is several times the card there), its sky two stops
    // darker (1.02 at the frame's own target), is held at 0.7.
    const dawn = target('dawnBefore', 2, skyMoved('dawnBefore', -16));
    expect(skyAt('dawnBefore', -16, target('dawnBefore', 2, NO_SKY))).toBeCloseTo(1.018, 2);
    expect(skyAt('dawnBefore', -16, dawn)).toBeCloseTo(METER2_SKY_MAX, 2);
    // Nor a frame with something in the sun's beam: with a fifth of a per cent of it as bright as a sunlit
    // surface (15,000 cd/m^2) the bound from below takes the overcast splashdown to the daylight exposure
    // (sunny 16 less half a stop), where its sky stands at 0.1 and the rule has nothing to hold.
    const lit = input('splashdownOvercast', 2);
    const geometry = Array.from(lit.histogram);
    const bin = Math.floor(((Math.log2(15000) + 12) / 32) * HISTOGRAM_BINS);
    geometry[bin] = geometry[bin]! + 0.002 * lit.sampleCount;
    const inBeam = meterExposure({ ...lit, histogram: geometry }).targetEv100;
    expect(inBeam).toBeCloseTo(sunny16Ev(lit.sunIlluminance * lit.sunVisibility) - 0.5, 6);
    expect(meterExposure({ ...lit, histogram: geometry, ...NO_SKY }).targetEv100).toBe(inBeam);
  });
});

describe('look 2 and emitters: the night entry', () => {
  it('a sheath a quarter of the frame wide is the scene: look 1 stands at the top of its scale, look 2 at what the sheath asks for, under its top (round picture-stability 2: the top is what the brightest emitter needs and a stop)', () => {
    expect(target('entryPeakHeating', 1)).toBe(EV_MAX);
    const r = meterExposure(input('entryPeakHeating', 2));
    expect(r.targetEv100).toBeGreaterThan(19);
    expect(r.targetEv100).toBeLessThan(METER2_EV_MAX - 1);
    expect(METER2_EV_MAX).toBeGreaterThan(EV_MAX);
  });

  it("a thruster's pulse raises the target by two stops over the frame without it, where it raised it by five and a half (6.27 -> 11.81)", () => {
    const withoutPulse = target('entryThrusterPulse', 2, { emissive: [] });
    expect(target('entryThrusterPulse', 1) - target('entryThrusterPulse', 1, { emissive: [] })).toBeGreaterThan(5.4);
    expect(target('entryThrusterPulse', 2) - withoutPulse).toBeCloseTo(METER2_EMITTER_SMALL_EV, 6);
    // The frame without emitters is metered alike by both looks.
    expect(withoutPulse).toBeCloseTo(target('entryThrusterPulse', 1, { emissive: [] }), 9);
    expect(target('entryDark', 2)).toBeCloseTo(target('entryDark', 1), 9);
  });

  it('a pulse in a frame that is dark but for it raises the target to 4, not to 12 (the lead\'s item of 2026-11-24); an emitter that lasts earns its exposure', () => {
    const dark = { histogram: new Array<number>(HISTOGRAM_BINS).fill(0), histogramNear: new Array<number>(HISTOGRAM_BINS).fill(0), litObjectInView: false };
    // With look 1 the frame follows the pulse from the dark floor (-6) to 12.07: eighteen stops, ten over the frames beside it.
    expect(target('entryThrusterPulse', 1, { ...dark, emissive: [] })).toBe(EV_DARK_FLOOR);
    expect(target('entryThrusterPulse', 1, dark)).toBeCloseTo(12.07, 1);
    // With look 2 the frame without the emitter counts as no darker than METER2_EMITTER_DARK_EV, and the pulse adds two stops.
    expect(target('entryThrusterPulse', 2, dark)).toBe(METER2_EMITTER_DARK_EV + METER2_EMITTER_SMALL_EV);
    // The same pulse over the hull in its own faint light (1.4): 4 as well, so the two kinds of frame no longer differ by ten stops.
    const hull = input('entryDark', 2, { emissive: packed['entryThrusterPulse']!.input.emissive });
    expect(meterExposure(hull).targetEv100).toBe(METER2_EMITTER_DARK_EV + METER2_EMITTER_SMALL_EV);
    // An emitter that has stood in the frame earns METER2_EMITTER_FOLLOW_EV_PER_S a second, up to its own exposure.
    expect(target('entryThrusterPulse', 2, { ...dark, emitterHeldSeconds: 1 })).toBe(METER2_EMITTER_DARK_EV + METER2_EMITTER_SMALL_EV + METER2_EMITTER_FOLLOW_EV_PER_S);
    expect(target('entryThrusterPulse', 2, { ...dark, emitterHeldSeconds: 10 })).toBeCloseTo(target('entryThrusterPulse', 1, dark), 9);
    // What the ExposureMeter counts as such an emitter: the largest hint outside a cabin under METER2_EMITTER_FREE of the frame.
    expect(smallEmitterInFrame(packed['entryThrusterPulse']!.input.emissive)).toBe(true);
    expect(smallEmitterInFrame(packed['entryPeakHeating']!.input.emissive)).toBe(false);
    expect(smallEmitterInFrame([])).toBe(false);
    expect(smallEmitterInFrame([{ luminance: 1e4, coverage: 0.01, inside: true }])).toBe(false);
  });

  it('at the peak of g the meter is told of no emitter (the vfx withholds its hints once a sun is up), so both looks expose for the hull; with the hint, look 2 exposes for the sheath and look 1 is held at that weak sun', () => {
    expect(packed['entryPeakG']!.input.emissive ?? []).toEqual([]);
    expect(target('entryPeakG', 2)).toBeCloseTo(target('entryPeakG', 1), 9);
    const sheath = { emissive: [{ luminance: 5e4, coverage: 0.235 }] };
    expect(target('entryPeakG', 1, sheath)).toBeLessThan(13.5);
    expect(target('entryPeakG', 2, sheath)).toBeGreaterThan(16.5);
  });
});
