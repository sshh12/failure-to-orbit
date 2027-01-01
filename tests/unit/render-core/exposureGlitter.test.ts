/** A sea that glitters: the picture is exposed for what stands on it, and the path of the sun or the Moon burns out. */
import { describe, expect, it } from 'vitest';
import { HISTOGRAM_BINS, LUMINANCE_FLOOR, luminanceBin, meterExposure, sunny16Ev, sunThroughAir, type MeterInput } from '@/render/core/post/exposure';

const N = 100_000;
type Part = [share: number, luminance: number];
const bins = (parts: readonly Part[]): number[] => {
  const h = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const [share, l] of parts) if (l >= LUMINANCE_FLOOR) h[luminanceBin(l)]! += share * N;
  return h;
};
/** The sparkles of a path on 0.4 of the frame: a few hold most of its light. */
const path = (level: number): Part[] => [[0.2, level / 4], [0.12, level], [0.06, 4 * level], [0.02, 30 * level]];
/** A view of the sea with a path of this level on it (null: none), the sea without it at `sea`, and what else the frame holds. */
const view = (level: number | null, sea: number, rest: Part[], sky: Part[], extra: Partial<MeterInput>): MeterInput => ({
  histogram: bins([...(level === null ? [[0.4, sea] as Part] : path(level)), [0.4, sea], ...rest]),
  histogramScene: bins([[0.8, sea], ...rest]),
  histogramNear: bins([]), histogramSky: bins(sky), sampleCount: N, sunIlluminance: 0, sunVisibility: 0, litObjectInView: true, kind: 'external',
  exposureCompensation: 0, minEv100: null, look: 2, incidentBound: true, skyInAir: 1, ...extra,
});
const ev = (m: MeterInput): number => meterExposure(m).targetEv100;
const sunAt = (degrees: number, share: number): Partial<MeterInput> => ({ sunIlluminance: sunThroughAir(127_500, share, false), sunVisibility: 1, sunElevationSin: Math.sin((degrees * Math.PI) / 180), sunDirectShare: share });
const NOON = sunAt(35, 0.76);
const noon16 = sunny16Ev(NOON.sunIlluminance!);
const SKY: Part[] = [[0.1, 9000]];

describe('a ship on a glittering sea', () => {
  const ship: Part[] = [[0.05, 460], [0.05, 1900]];

  it('under a low sun is exposed as on the same sea without the path', () => {
    const low = sunAt(5, 0.17), dim: Part[] = [[0.05, 60], [0.05, 130]], sky: Part[] = [[0.1, 1500]];
    expect(Math.abs(ev(view(5000, 250, dim, sky, low)) - ev(view(null, 250, dim, sky, low)))).toBeLessThan(0.1);
  });

  it('by day is not stopped down by the path, whether there is white paint on it or not', () => {
    const plain = ev(view(12_000, 800, ship, SKY, NOON));
    expect(plain).toBeLessThan(noon16 - 0.4);
    expect(ev(view(12_000, 800, [...ship, [0.005, 18_000]], SKY, NOON))).toBeCloseTo(plain, 1);
  });

  it('under a full Moon is exposed for moonlight', () => {
    const night: Partial<MeterInput> = { litObjectInView: false, sunElevationSin: -0.7, sunDirectShare: 0, shine: { illuminance: 0.249, share: 0.98 } };
    const lit = ev(view(0.02, 0.003, [[0.05, 0.002], [0.05, 0.012]], [[0.1, 0.03]], night));
    expect(Math.abs(lit - sunny16Ev(0.249))).toBeLessThan(0.6);
  });
});

it('a bare sea by day with the sun\'s path on it keeps the exposure of daylight', () => {
  for (const sky of [SKY, []]) {
    const bare = ev(view(12_000, 800, [], sky, NOON));
    expect(bare).toBeGreaterThan(noon16 - 0.51);
    expect(bare).toBeLessThan(noon16 + 0.11);
  }
});

it('the sea in a cockpit\'s windows is exposed as from outside', () => {
  const cabin: Part[] = [[1, 30]], add = (a: ArrayLike<number>, b: number[]): number[] => b.map((n, i) => n + a[i]!);
  const out = view(12_000, 800, [], SKY, NOON), near = bins(cabin);
  const seat: MeterInput = { ...out, kind: 'interior', histogram: add(out.histogram, near), histogramScene: add(out.histogramScene!, near), histogramNear: near, sampleCount: 2 * N, cabinSamples: N };
  expect(ev(seat)).toBeCloseTo(ev(out), 6);
});
