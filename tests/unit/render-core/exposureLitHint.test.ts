/**
 * SUNLIT TRANSPARENTS (round picture-stability 6; post/exposure.ts `LitHint`, `withLitHints`,
 * CoreApi.addLitHint): a surface the sun lights that is drawn in the transparent pass (Saturn's rings) is counted by the
 * meter as the lit geometry it is - in the histogram at its luminance and in the sunlit share of the frame - not as an
 * emitter. Without a hint the meter is the meter to the bit. The cases are the request's: the rings alone in the frame
 * along the A ring (the camera in the sun) and from inside the planet's shadow (the camera not).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EV_DARK_FLOOR, EXPOSURE_K, HISTOGRAM_BINS, INCIDENT_MARGIN_EV, TOLD_SEAT_EV, exposureFromEv100, luminanceBin, meterExposure, sunny16Ev, withLitHints, type MeterInput } from '@/render/core/post/exposure';

const N = 100000;
/** The sun at Saturn (9.58 au): 128,000 lux at the Earth over 9.58^2. */
const SATURN_SUN = 128000 / 9.58 ** 2;
/** The A ring's lit face at I/F 0.5 and the B ring's at 0.6, in that sun (cd/m^2). */
const A_RING = (0.5 * SATURN_SUN) / Math.PI;

function frame(parts: [share: number, luminance: number][], extra: Partial<MeterInput> = {}): MeterInput {
  const histogram = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [share, luminance] of parts) histogram[luminanceBin(luminance)] = histogram[luminanceBin(luminance)]! + share * N;
  return {
    histogram,
    histogramNear: new Array<number>(HISTOGRAM_BINS).fill(0),
    sampleCount: N,
    sunIlluminance: SATURN_SUN,
    sunVisibility: 1,
    litObjectInView: false,
    kind: 'external',
    exposureCompensation: 0,
    minEv100: null,
    look: 2,
    incidentBound: true,
    ...extra,
  };
}
const ev = (m: MeterInput): number => meterExposure(m).targetEv100;

interface Packed {
  input: Omit<MeterInput, 'histogram' | 'histogramNear' | 'histogramSky'> & { histogram: [number, number][]; histogramNear: [number, number][]; histogramSky?: [number, number][] | null };
}
const packed = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'meterRecords.json'), 'utf8')) as Record<string, Packed>;
const dense = (pairs: [number, number][] | null | undefined): number[] => {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [bin, count] of pairs ?? []) h[bin] = count;
  return h;
};

describe('a sunlit transparent told to the meter (request core-17): lit geometry, not an emitter', () => {
  it('without a hint the meter is the meter to the bit: every recorded input, with no `lit` and with an empty one', () => {
    let n = 0;
    for (const [name, p] of Object.entries(packed)) {
      const m: MeterInput = { ...p.input, histogram: dense(p.input.histogram), histogramNear: dense(p.input.histogramNear), ...(p.input.histogramSky ? { histogramSky: dense(p.input.histogramSky) } : {}) } as MeterInput;
      expect(withLitHints(m)).toBe(m);
      expect(meterExposure({ ...m, lit: [] }), name).toEqual(meterExposure(m));
      n++;
    }
    expect(n).toBeGreaterThan(10);
  });

  it('it is counted in the histogram at its luminance and in the sunlit share; an interior view takes it beyond the cabin', () => {
    const m = frame([], { lit: [{ luminance: A_RING, coverage: 0.3 }], sunLitFraction: 0.01 });
    const w = withLitHints(m);
    expect(w.histogram[luminanceBin(A_RING)]).toBeCloseTo(0.3 * N, 6);
    expect(w.sunLitFraction).toBeCloseTo(0.31, 12);
    expect(meterExposure(m).litFraction).toBeCloseTo(0.3, 6);
    // (Under the floor of the histogram, or of no coverage: nothing.)
    expect(withLitHints(frame([], { lit: [{ luminance: 0.001, coverage: 0.3 }, { luminance: A_RING, coverage: 0 }] })).histogram).toEqual(frame([]).histogram);
    const inside = meterExposure(frame([[0.6, 2]], { kind: 'interior', histogramNear: frame([[0.6, 2]]).histogram as number[], lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    expect(inside.outsideFraction).toBeCloseTo(0.3, 6);
  });

  it('the rings alone along the A ring, the camera in the sun: from the dark floor to rule 10\'s seat for Saturn\'s sun (sunny 16 + 0.767 since round 9, request core-23); the ring under the knee', () => {
    const without = ev(frame([]));
    expect(without).toBeLessThanOrEqual(EV_DARK_FLOOR + 1e-9);
    const told = ev(frame([], { lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    const s16 = sunny16Ev(SATURN_SUN);
    expect(told).toBeCloseTo(s16 + TOLD_SEAT_EV, 9);
    // The A ring (I/F 0.5) then stands at half of the white card's 0.59, pre-exposed (round 8: 0.47 at the bound's + 0.1).
    const level = A_RING * exposureFromEv100(told);
    expect(level).toBeCloseTo(0.5 * 2 ** -TOLD_SEAT_EV, 9);
    // As an emitter of the same luminance and coverage it would not be held by the incident-light bound.
    expect(ev(frame([], { emissive: [{ luminance: A_RING, coverage: 0.3 }] }))).not.toBeCloseTo(told, 2);
  });

  it('rule 10: the rings from inside the planet\'s shadow (no sun at the camera) are held by the incident-light bound of the unoccluded sun, as with the camera in the sun', () => {
    const shadow = { sunVisibility: 0 };
    expect(ev(frame([], shadow))).toBeLessThanOrEqual(EV_DARK_FLOOR + 1e-9);
    const told = ev(frame([], { ...shadow, lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    const inSun = ev(frame([], { lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    expect(Math.abs(told - inSun)).toBeLessThan(1e-9);
    expect(told).toBeCloseTo(sunny16Ev(SATURN_SUN) + TOLD_SEAT_EV, 9);
    // Without the rule (the input asks for no incident-light bound) the rings are metered by their mean: EV 9.5, 1.4 x mid-grey.
    const mean = ev(frame([], { ...shadow, incidentBound: false, lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    expect(Math.abs(mean - (Math.log2(A_RING / (0.18 * EXPOSURE_K)) - Math.min(0.8, (Math.log2(A_RING / (0.18 * EXPOSURE_K)) - 4) * 0.08)))).toBeLessThan(0.1);
    // The rule's evidence: a told surface under a quarter of a white card in that sun is no evidence; here its seat brightens.
    const dim = (0.2 * SATURN_SUN) / Math.PI;
    const dimTold = meterExposure(frame([], { ...shadow, lit: [{ luminance: dim, coverage: 0.3 }] }));
    expect(dimTold.incident).toBe(0);
    expect(meterExposure(frame([], { ...shadow, lit: [{ luminance: A_RING, coverage: 0.3 }] })).incidentEv).toBeLessThan(0);
    // Never in a cabin.
    const cabin = { kind: 'interior' as const, histogramNear: frame([[0.6, 2]]).histogram as number[], histogram: frame([[0.6, 2]]).histogram as number[] };
    expect(meterExposure(frame([], { ...shadow, ...cabin, lit: [{ luminance: A_RING, coverage: 0.3 }] })).incident).toBe(0);
  });

  it("rule 10 by the sun AT THE SURFACE (request core-21, round 8): inside the planet's shadow the renderer's sun at the camera is 0 lux - the unoccluded sun holds the lit face, the unlit face is metered by its mean, nothing falls to the floor", () => {
    // What the renderer gives inside Saturn's shadow: the sun after the solid body, 0 lux, none of its disc; and, in a frame
    // with a told surface, the star with nothing in the way (`sunUnoccluded`).
    const shadow = { sunIlluminance: 0, sunVisibility: 0 };
    const unoccluded = { ...shadow, sunUnoccluded: SATURN_SUN };
    // THE THREE VIEWS OF THE REQUEST (the giants' lab, out/screens/planet-render/r4/r2-a/measures.json F5-saturn): the unlit
    // face told at 11.1 cd/m^2 on 2.8 % of the frame (37 radii), 11.8 on 3.1 % (15), 5.7 on 4.9 % (6) - before this round
    // EV_MIN (the rule's bound at sunny 16 of 0 lux), the frame falling by dark adaptation (-3.96, -4.67, -5.39 settled).
    for (const [luminance, coverage] of [[11.1, 0.028], [11.8, 0.031], [5.7, 0.049]] as const) {
      const told = meterExposure(frame([], { ...unoccluded, lit: [{ luminance, coverage }] }));
      // The review's line: EV 4 to 8.5. The unlit face (a fortieth of a white card) is no evidence of the beam: the told
      // surface is the lit thing of a dark frame and is metered by its mean (about mid-grey), as core-17 says.
      expect(told.targetEv100, `${luminance} cd/m^2 on ${coverage}`).toBeGreaterThan(4);
      expect(told.targetEv100).toBeLessThan(8.5);
      expect(told.incident).toBe(0);
      expect(Math.abs(told.targetEv100 - (Math.log2(luminance / (0.18 * EXPOSURE_K)) - Math.min(0.8, (Math.log2(luminance / (0.18 * EXPOSURE_K)) - 4) * 0.08)))).toBeLessThan(0.1);
      // The surface stands under the display curve's knee (0.7 pre-exposed): it does not burn.
      expect(luminance * exposureFromEv100(told.targetEv100)).toBeLessThan(0.7);
      // Without its sun's number (`sunUnoccluded` absent: a sun of 0 lux) there is no bound, and no fall: the same target.
      expect(ev(frame([], { ...shadow, lit: [{ luminance, coverage }] }))).toBeCloseTo(told.targetEv100, 9);
    }
    // THE LIT FACE from inside the shadow: seated by the unoccluded sun's incident reading, as with the camera in the sun.
    const inSun = ev(frame([], { lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    const lit = meterExposure(frame([], { ...unoccluded, lit: [{ luminance: A_RING, coverage: 0.3 }] }));
    expect(lit.targetEv100).toBeCloseTo(inSun, 9);
    expect(lit.targetEv100).toBeCloseTo(sunny16Ev(SATURN_SUN) + TOLD_SEAT_EV, 9);
    expect(lit.incident).toBeCloseTo(1, 9);
    // The camera in the sun above the air: `sunUnoccluded` is `sunIlluminance` there, and nothing moves.
    expect(ev(frame([], { sunUnoccluded: SATURN_SUN, lit: [{ luminance: A_RING, coverage: 0.3 }] }))).toBe(inSun);
    expect(ev(frame([], { ...unoccluded }))).toBe(ev(frame([], { ...shadow })));
  });

  it("rule 10's seat (request core-23, the lead's ruling): a white card at 0.59 pre-exposed - sunny 16 + 0.767, the sheet's third column - set from either side; a giant's deck told as geometry adds no pixel; no frame without a told surface moves", () => {
    expect(2 ** -TOLD_SEAT_EV).toBeCloseTo(0.588, 3);
    // Jupiter on the sheet's pages: its sun 4,729 lux, sunny 16 at 10.293; the general bound held it at 10.398 (+ 0.1).
    const JUPITER_SUN = 4729;
    const card = JUPITER_SUN / Math.PI;
    const s16 = sunny16Ev(JUPITER_SUN);
    expect(s16 + TOLD_SEAT_EV).toBeCloseTo(11.06, 2);
    // A lit disc on 6 % of the frame: zones at 0.87 of a white card, belts at 0.55, the limb at 0.37 (its mean 0.6).
    const disc: [number, number][] = [
      [0.02, 0.87 * card],
      [0.02, 0.55 * card],
      [0.02, 0.37 * card],
    ];
    const at = { sunIlluminance: JUPITER_SUN, litObjectInView: true, sunElevationSin: undefined };
    const general = meterExposure(frame(disc, at));
    expect(general.targetEv100).toBeCloseTo(s16 + INCIDENT_MARGIN_EV, 9);
    // Told as geometry: no pixel added, no sunlit share - and the target is the seat, from the side under it (the reflected
    // meter and the general bound asked for less).
    const deck = { luminance: 0.6 * card, coverage: 0.06, geometry: true };
    const m = frame(disc, { ...at, lit: [deck] });
    expect(withLitHints(m)).toBe(m);
    const seated = meterExposure(m);
    expect(seated.targetEv100).toBeCloseTo(s16 + TOLD_SEAT_EV, 9);
    expect(seated.incidentEv).toBeGreaterThan(0);
    expect(0.87 * card * exposureFromEv100(seated.targetEv100)).toBeCloseTo(0.87 * 2 ** -TOLD_SEAT_EV, 9);
    // From the side over it: a told surface metered darker than the seat is brought down to it (the rings alone above).
    // Partly: a small disc (0.05 % of the frame, inside the evidence's ramp) moves the target part of the way.
    const small = meterExposure(frame([[0.0005, 0.87 * card]], { ...at, lit: [{ ...deck, coverage: 0.0005 }] }));
    const smallGeneral = meterExposure(frame([[0.0005, 0.87 * card]], at));
    expect(small.targetEv100).toBeGreaterThan(smallGeneral.targetEv100);
    expect(small.targetEv100).toBeLessThan(s16 + TOLD_SEAT_EV);
  });
});
