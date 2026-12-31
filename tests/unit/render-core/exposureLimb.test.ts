/**
 * METER2, rule 6 (post/exposure.ts; round picture-stability, request core-12, B08): THE SUN BEHIND THE LIMB'S AIR
 * DOES NOT LIGHT THE FRAME. Above every atmosphere, at an orbital sunrise, the solar disc crosses the geometric
 * limb (the mean sphere says a part of it is visible) while the limb's air still takes its light (the
 * transmittance along its centre ray is 0, then a few thousandths): the rules under the sun bounded the
 * exposure at sunny 16 of that light and the target fell to EV_MIN (the measure's sunrise from 400 km,
 * an orbital sunrise: EV 5.2 -> -2.3 in three seconds, the
 * frame white, then back in one step). The frames below are made like the measure's: the planet's night side
 * with the bright air of the limb over its disc (lit geometry to the meter), the camera above the air.
 */
import { describe, expect, it } from 'vitest';
import { EV_MIN, HISTOGRAM_BINS, luminanceBin, meterExposure, sunArrivesWeight, type MeterInput } from '@/render/core/post/exposure';

const SUN = 128000;
const N = 100000;

function frame(parts: [share: number, luminance: number][], extra: Partial<MeterInput> = {}): MeterInput {
  const histogram = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [share, luminance] of parts) histogram[luminanceBin(luminance)] = histogram[luminanceBin(luminance)]! + share * N;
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
    // 400 km up the horizon dips 19.6 degrees: the sun on the limb is 19.6 degrees under the local horizontal.
    sunElevationSin: Math.sin((-19.6 * Math.PI) / 180),
    skyInAir: 0,
    incidentBound: true,
    ...extra,
  };
}

/** The night side (a twentieth of a candela), the limb's air over the planet's disc (3 % of the frame at 2 cd/m^2) and the craft in the dark. */
const LIMB: [number, number][] = [
  [0.4, 0.05],
  [0.03, 2],
  [0.01, 0.2],
];

/** The sunrise from 400 km: the disc's visible share by the mean sphere and the transmittance along its centre ray, as the disc comes up. */
const steps: { vis: number; t: number }[] = [
  { vis: 0, t: 0 },
  { vis: 0.1, t: 0 },
  { vis: 0.4, t: 0 },
  { vis: 0.8, t: 0 },
  { vis: 1, t: 0.0005 },
  { vis: 1, t: 0.002 },
  { vis: 1, t: 0.01 },
  { vis: 1, t: 0.03 },
  { vis: 1, t: 0.06 },
  { vis: 1, t: 0.2 },
  { vis: 1, t: 0.6 },
  { vis: 1, t: 1 },
];
const at = (s: { vis: number; t: number }, extra: Partial<MeterInput> = {}): MeterInput =>
  frame(LIMB, { sunIlluminance: SUN * s.t, sunVisibility: s.vis, sunDirectShare: s.vis * s.t, ...(s.vis > 0 && s.t > 0 ? { sunInFrame: SUN * s.t * s.vis } : {}), ...extra });

describe('METER2 rule 6: the sun behind the limb\'s air does not light the frame', () => {
  it('while the disc crosses the geometric limb behind the air, the target stays where it was before the crossing (it fell to EV_MIN)', () => {
    const before = meterExposure(at(steps[0]!)).targetEv100;
    expect(before).toBeGreaterThan(EV_MIN + 3);
    for (const s of steps.slice(1, 4)) {
      const ev = meterExposure(at(s)).targetEv100;
      expect(ev, `visible share ${s.vis}, transmittance 0`).toBeCloseTo(before, 6);
    }
    // Look 1 (the comparison, kept for one round) is the meter as it was: the floor of the scale.
    expect(meterExposure(at(steps[2]!, { look: 1 })).targetEv100).toBe(EV_MIN);
  });

  it('as the light clears the air the target rises with it, step by step, to the daylight exposure (no fall, no jump back)', () => {
    const evs = steps.map((s) => meterExposure(at(s)).targetEv100);
    for (let k = 1; k < evs.length; k++) expect(evs[k]!, `step ${k}`).toBeGreaterThanOrEqual(evs[k - 1]! - 1e-9);
    // The sun clear of the air: sunny 16 of the sun at the camera, as before the rule.
    expect(evs[evs.length - 1]!).toBeGreaterThan(13);
    expect(evs[evs.length - 1]!).toBe(meterExposure(at(steps[steps.length - 1]!, { sunDirectShare: undefined })).targetEv100);
  });

  it('METER2 rule 7: a sheath over a tenth of the frame and more under a sun just over the limb is exposed for its own light, not for that sun (B09)', () => {
    // The sun through the limb's air: 3,000 lux at the camera (rule 4's own example), the camera inside the air
    // (rule 6 is not this case); the hull dark under it; the sheath's hint: 5e5 cd/m^2 (its own exposure, at the
    // highlight cap: EV 19.1) over 12, 15 and 18 % of the frame.
    const own = (l: number): number => Math.log2(l / (4 * 0.18 * 1.2));
    for (const coverage of [0.12, 0.15, 0.18]) {
      const sheath = { luminance: 5e5, coverage };
      const m = frame([[0.1, 20]], { sunIlluminance: 3000, sunVisibility: 1, skyInAir: 0.3, emissive: [sheath], sunElevationSin: 0.3 });
      // Without the rule (look 1's meter) the target stood stops under the sheath's own exposure.
      expect(meterExposure({ ...m, look: 1 }).targetEv100, `look 1, ${coverage}`).toBeLessThan(own(5e5) - 3);
      // With it: from 15 % of the frame no more than a stop under it (within the top of the scale), and on the way there from 10 %.
      const ev = meterExposure(m).targetEv100;
      if (coverage >= 0.15) expect(ev, `${coverage}`).toBeGreaterThanOrEqual(Math.min(18, own(5e5) - 1) - 1e-9);
      else expect(ev, `${coverage}`).toBeGreaterThan(meterExposure({ ...m, look: 1 }).targetEv100);
    }
    // A daylight flame of a few per cent keeps clipping: nothing changes under 10 %.
    const flame = frame([[0.6, 3000]], { emissive: [{ luminance: 5e6, coverage: 0.05 }], sunElevationSin: 0.8, skyInAir: 1 });
    expect(meterExposure(flame).targetEv100).toBeLessThan(own(5e6) - 3);
  });

  it('the same high inside the air: no fall at the first light, however little of it the air lets through', () => {
    const rise = [...steps.slice(0, 4), ...[1e-5, 3e-5, 1e-4, 3e-4, 1e-3, 3e-3, 0.01, 0.03, 0.1, 0.3].map((t) => ({ vis: 0.6, t })), ...steps.slice(-1)];
    for (const skyInAir of [0.02, 0.1, 0.35]) {
      // 80 to 97 km up the horizon dips 9.5 degrees; the sky over the limb is a faint glow. (Inside the air the disc in the frame is no floor of the exposure.)
      const histogramSky = new Array<number>(HISTOGRAM_BINS).fill(0);
      histogramSky[luminanceBin(0.5)] = 60000;
      const evs = rise.map((s) => meterExposure(at(s, { skyInAir, histogramSky, sunInFrame: undefined, sunElevationSin: Math.sin((-9.5 * Math.PI) / 180) })).targetEv100);
      expect(evs[0]!).toBeGreaterThan(EV_MIN + 3);
      for (let k = 1; k < evs.length; k++) expect(evs[k]!, `${skyInAir} of the air, visible share ${rise[k]!.vis}, transmittance ${rise[k]!.t}`).toBeGreaterThan(evs[0]! - 0.1);
    }
  });

  it('changes nothing where the air is not in the way, nor inside it while a hundredth of the light arrives', () => {
    // A hull against black space with the sun high over the limb, and partly eclipsed.
    for (const sunDirectShare of [0.05, 0.1, 0.3, 0.7, 1]) expect(sunArrivesWeight({ skyInAir: 0, sunDirectShare })).toBe(1);
    for (const sunDirectShare of [0.01, 0.03, 1]) expect(sunArrivesWeight({ skyInAir: 0.5, sunDirectShare })).toBe(1);
    expect(sunArrivesWeight({ skyInAir: 0 })).toBe(1);
    const hull: [number, number][] = [[0.05, (0.7 * SUN) / Math.PI]];
    for (const vis of [0.1, 0.5, 1]) {
      const m = frame(hull, { sunVisibility: vis, sunDirectShare: vis });
      expect(meterExposure(m).targetEv100).toBe(meterExposure({ ...m, sunDirectShare: undefined }).targetEv100);
    }
  });
});
