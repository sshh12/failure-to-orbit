/**
 * The breaking criterion of the whitecaps (foamMap.ts) as numbers: which waves it sums and with what weight, how large
 * it is in a body's sea, and the threshold that makes the right share of that sea white. No GPU: the sums over the whole
 * wave tables run where the tables are built (tables.ts), and the unit test follows a texel of the map with them.
 */
import { TWO_PI } from '@/core/math';
import type { OceanCascadeSet } from './cascades';
import { whitecapCoverage, type OceanTunables } from './params';
import { FFT_SIZE, freqIndex, type CascadeSpectrum } from './spectrum';

export const FOAM_LEVELS = 3;
export const FOAM_SIZE = 512;
/** Texel of level 0 (m) and the ratio between levels. */
const FOAM_TEXEL = 0.25;
const FOAM_RATIO = 3;
/** Between these widths of a pixel on the sea (m) the caps read off the waves (foamRead) take the foam map's place, */
export const FOAM_MAP_PIXEL = [0.5, 1] as const;
/** and between these distances from the eye (m): whatever a pixel's size, the last window ends where nothing is read from it. */
export const FOAM_MAP_DISTANCE = [0.25, 0.5].map((x) => x * FOAM_SIZE * FOAM_TEXEL * FOAM_RATIO ** (FOAM_LEVELS - 1)) as [number, number];
/** Between these widths a cap becomes as small as a pixel, and the pixel shows the mean of what breaks in it (foamSeen). */
export const FOAM_READ_PIXEL = [1, 2] as const;
/** Weights of the long-wave layer, cascade 0 and the low-passed cascade 1 in the smooth criterion; of the fine part. */
export const FOAM_WEIGHTS = { long: 0.8, c0: 1.0, c1: 0.6, fine: 0.35 } as const;
/** Width of the low-pass of cascade 1 in the smooth criterion, m. */
const FOAM_LOWPASS = 2.2;
/** Cascade 1 is averaged over two points this share of its longest wave to either side across the wind. */
const FOAM_ACROSS = 0.1;
/** The roller is gone in this many radians of the criterion's mean wave, and its line at least this many texels wide. */
export const FOAM_ROLLER = { fade: 0.5, texels: 1.2 } as const;
/** White (as fresh foam) of the sea per share of its crests that break, and the lowest threshold: past it foam lasts longer instead. */
const FOAM_WHITE = 0.0222;
const FOAM_LOWEST = 1.2;

/**
 * What makes the share 'white' of the sea white: the threshold (standard deviations of c), and how many times its usual
 * life foam lasts. The crests of a Gaussian signal that rise over s are the share e^(-s^2 / 2) of all (Rice), and each
 * makes one front of the same width. In a gale most crests break already: more white is foam that stays.
 */
function foamThreshold(white: number): { threshold: number; life: number } {
  const some = Math.max(white, 1e-9);
  const life = Math.max(1, some / (FOAM_WHITE * Math.exp(-(FOAM_LOWEST ** 2) / 2)));
  return { threshold: Math.sqrt(-2 * Math.log(some / (FOAM_WHITE * life))), life };
}

/**
 * Without the map: the weights of cascade 0, cascade 1 and the long-wave layer, in standard deviations of their sum. (A
 * pixel samples cascade 1 whole. Its weight here is what the map's low-pass leaves of its waves, so the same crests
 * break, as wide as in the map: with the full weight its ripples would tear them into specks.)
 */
export const FOAM_SEEN_WEIGHTS = [FOAM_WEIGHTS.c0, 0.25, FOAM_WEIGHTS.long].map((w, _, all) => w / Math.hypot(...all));
/** How white a breaking crest is, and the width (standard deviations) over which it comes to break. */
export const FOAM_SEEN = { white: 0.9, soft: 0.2 } as const;
/**
 * Share of a pixel that whitecaps make white where no foam map is (a pixel too coarse for it, or beyond its windows).
 * The pixel holds the mean 'c' of the same criterion over its footprint, and with it the share 'seen' of its variance;
 * the rest is a Gaussian of which the part over 'threshold' breaks. The mean over the sea is the same for every
 * footprint: the crests that a near pixel shows one by one are a far pixel's even sheen. (WGSL: oceanBreaking.)
 */
export function foamSeen(c: number, seen: number, threshold: number): number {
  const x = (threshold - c) / Math.sqrt(Math.max(1 - seen, 0) + FOAM_SEEN.soft ** 2);
  const t = 1 / (1 + 0.33267 * Math.abs(x));
  const above = (((0.937298 * t - 0.1201676) * t + 0.4361836) * t * Math.exp((-x * x) / 2)) / Math.sqrt(TWO_PI);
  return FOAM_SEEN.white * (x < 0 ? 1 - above : above);
}
/** The threshold that makes the share 'white' of the sea white this way. */
function seenThreshold(white: number): number {
  let lo = 0;
  let hi = 8;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (foamSeen(0, 0, mid) > white) lo = mid;
    else hi = mid;
  }
  return lo;
}

const saturate = (x: number): number => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number): number => {
  const t = saturate((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * What the foam map would hold here (breaker, left, roller), read off the waves of this moment. In a wave that runs with
 * the wind the slope along the wind tells what the convergence was a quarter of a period ago: the two, 'c' now and 'q'
 * then, each in units of its own standard deviation, are a hand that turns with the wave. Its length is the height of
 * the crest, its angle how long ago the crest passed (negative: how soon the next comes, taken to be as high). So a cap
 * has its line, its film and its place without a history, the same as in the map. (WGSL: oceanCapRead.)
 */
export function foamRead(c: number, q: number, sea: FoamReading): [number, number, number] {
  const s = sea.threshold;
  const r = Math.hypot(c, q);
  if (r <= s) return [0, 0, 0];
  const phase = Math.atan2(q, c);
  const since = phase < 0 ? phase + TWO_PI : phase;
  const until = Math.min(phase, 0);
  const over = (x: number): number => saturate((x - s) * sea.gain);
  // The roller is what became foam within its life where no foam lay from the crest before: the mean over the past with an
  // exponential weight, at two points.
  const past = FOAM_PAST.reduce((sum, [turn, share]) => sum + share * over(r * Math.cos(Math.max(until - turn * sea.roller, -Math.PI))), 0);
  const before = Math.max(past, over(r) * Math.exp(-sea.decay * (TWO_PI + until)));
  return [
    Math.max(over(c), over(r) * Math.exp(-sea.decay * since)),
    Math.max(over(c), over(r) * Math.exp(-sea.residualDecay * since)),
    Math.max(over(r * Math.cos(until)) - before, 0) * Math.exp(-Math.max(phase, 0) / sea.roller),
  ];
}
/** Points (in lives) and weights of the two-point rule for an exponential mean (Gauss and Laguerre). */
export const FOAM_PAST = [
  [2 - Math.SQRT2, (2 + Math.SQRT2) / 4],
  [2 + Math.SQRT2, (2 - Math.SQRT2) / 4],
] as const;

/**
 * Share of the surface that foam (breaker, left, roller) makes white, over all of the lace: its solid part and its film,
 * thicker the further the lace stands over the foam's edge. (WGSL: the density and the film of a whitecap in the surface
 * pass.)
 */
export function foamDrawn(breaker: number, left: number, roller: number, residualDensity: number): number {
  const density = Math.max(Math.min(Math.max(0.9 * breaker, residualDensity * smoothstep(0.15, 0.75, left)), 0.75), 0.92 * saturate(1.5 * roller));
  const d = (density - 0.08) / 0.92;
  if (d <= 0) return 0;
  const solid = smoothstep(0.15, 0.6, roller) * Math.max(d - 0.075, 0);
  return solid + ((0.05 + 0.13 * breaker) * Math.max(1 - 0.09 / d, 0) * (d - solid) ** 3) / d ** 2;
}

export const foamTexel = (level: number): number => FOAM_TEXEL * FOAM_RATIO ** level;

/**
 * The waves of the criterion as level 'level' of the map sees it, or a pixel without the map: `visit` gets each one's
 * share of the variance, before the normalisation, its angular frequency (rad/s), and how much of its slope lies along
 * the wind (of the square).
 */
export function foamCriterionWaves(set: OceanCascadeSet, t: Pick<OceanTunables, 'windDir' | 'repeatPeriod'>, level: number | 'pixel', visit: (variance: number, omega: number, along: number) => void): void {
  const W = FOAM_WEIGHTS;
  const omega0 = TWO_PI / t.repeatPeriod;
  const c1 = set.spectra[1]!;
  const texel1 = c1.band.length / FFT_SIZE;
  const low = foamLowLod(c1);
  const lod = level === 'pixel' ? 0 : Math.min(Math.max(0, Math.log2(foamTexel(level) / texel1)), low);
  const half = foamAcross(c1);
  // What is left of a wave's amplitude in a mip level (between two: their blend), and in one tap of a texture: between
  // the texels the tap's blend takes a part of the short waves away, on average over the places it falls on.
  const box = (kx: number, ky: number, l: number): number => sinc((kx * texel1 * 2 ** l) / 2) * sinc((ky * texel1 * 2 ** l) / 2);
  const mip = (kx: number, ky: number, l: number): number => (l > 0 ? 1 + (box(kx, ky, 1) - 1) * l : 1);
  const tap = (kx: number, ky: number, texel: number): number => Math.sqrt((1 - (1 - Math.cos(kx * texel)) / 3) * (1 - (1 - Math.cos(ky * texel)) / 3));
  const c1At = (kx: number, ky: number, l: number): number => mip(kx, ky, l) * tap(kx, ky, texel1 * 2 ** l);
  const [own0, own1, ownLong] = FOAM_SEEN_WEIGHTS as [number, number, number];
  const own = level === 'pixel';
  const layers: [CascadeSpectrum, (kx: number, ky: number) => number][] = [
    [set.long, (kx, ky) => (own ? ownLong : W.long) * tap(kx, ky, set.long.band.length / FFT_SIZE)],
    [set.spectra[0]!, (kx, ky) => (own ? own0 : W.c0) * tap(kx, ky, set.spectra[0]!.band.length / FFT_SIZE)],
    [c1, (kx, ky) => own ? own1 * tap(kx, ky, texel1) : Math.cos((kx * Math.cos(t.windDir) - ky * Math.sin(t.windDir)) * half) * ((W.c1 - W.fine) * c1At(kx, ky, low) + W.fine * c1At(kx, ky, lod))],
  ];
  for (const [s, gain] of layers) {
    if (!(s.slopeVariance > 0)) continue;
    const dk = TWO_PI / s.band.length;
    for (let o = 0; o < FFT_SIZE * FFT_SIZE; o++) {
      const e = s.h0[o * 4]! ** 2 + s.h0[o * 4 + 1]! ** 2 + s.h0[o * 4 + 2]! ** 2 + s.h0[o * 4 + 3]! ** 2;
      if (e === 0) continue;
      const kx = freqIndex(o % FFT_SIZE) * dk;
      const ky = freqIndex(Math.floor(o / FFT_SIZE)) * dk;
      const along = (kx * Math.sin(t.windDir) + ky * Math.cos(t.windDir)) ** 2 / (kx * kx + ky * ky);
      visit(((kx * kx + ky * ky) * e * gain(kx, ky) ** 2) / s.slopeVariance, s.omegaIndex[o]! * omega0, along);
    }
  }
}
const sinc = (x: number): number => (Math.abs(x) < 1e-6 ? 1 : Math.sin(x) / x);
const foamLowLod = (c1: CascadeSpectrum): number => Math.max(0, Math.log2((FOAM_LOWPASS * FFT_SIZE) / c1.band.length));
const foamAcross = (c1: CascadeSpectrum): number => (FOAM_ACROSS * TWO_PI) / c1.band.kLow;

/** Standard deviation of the criterion at a level, and its standard rate of change (rad/s): the frequency of its mean wave. */
function foamCriterionScale(set: OceanCascadeSet, t: Pick<OceanTunables, 'windDir' | 'repeatPeriod'>, level: number): { sigma: number; omega: number } {
  let v = 0;
  let r = 0;
  foamCriterionWaves(set, t, level, (variance, omega) => {
    v += variance;
    r += variance * omega * omega;
  });
  return { sigma: Math.sqrt(v), omega: Math.sqrt(r / v) };
}

/**
 * What foamRead needs to know: the threshold and how fast breaking comes to its full above it; how fast the breaker's foam
 * and what it leaves go, and how long the roller lasts, per radian of the wave.
 */
export interface FoamReading {
  threshold: number;
  gain: number;
  decay: number;
  residualDecay: number;
  roller: number;
}

/** What the foam map needs to know of a body's sea. */
export interface FoamSea {
  /** Standard deviation of the criterion per level. */
  sigma: number[];
  /** Frequency (rad/s) of the criterion's mean wave. */
  omega: number;
  /** Mip level of cascade 1's low-pass, and how far to either side across the wind it is averaged (m). */
  lowLod: number;
  across: number;
  threshold: number;
  life: number;
  /** Breaking per standard deviation over the threshold: 1 is full. */
  gain: number;
  /** Threshold of the criterion for a pixel without the map (foamSeen). */
  seen: number;
  /** For foamRead, with the standard deviations of the pixel's criterion and of the slope along the wind that goes with it. */
  read: FoamReading & { sigma: number; sigmaAlong: number };
}

/**
 * How steeply breaking comes above the threshold, so that the caps make the share 'white' of the sea white: their mean
 * over all the hands of foamRead, heights and angles, of a Gaussian sea. (The threshold gives the number of the caps; the
 * excess over it is about 1 / threshold high, the gain some two thirds of the threshold, in every wind.)
 */
function foamGain(white: number, sea: Omit<FoamReading, 'gain'>, residualDensity: number): number {
  const N = 48;
  const mean = (gain: number): number => {
    let sum = 0;
    let all = 0;
    for (let i = 0; i < N; i++) {
      const r = ((i + 0.5) / N) * 6;
      const share = r * Math.exp((-r * r) / 2);
      all += share * N;
      if (r <= sea.threshold) continue;
      for (let j = 0; j < N; j++) {
        const turn = ((j + 0.5) / N) * TWO_PI;
        sum += share * foamDrawn(...foamRead(r * Math.cos(turn), r * Math.sin(turn), { ...sea, gain }), residualDensity);
      }
    }
    return sum / all;
  };
  let lo = 0;
  let hi = 4 * sea.threshold;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (mean(mid) < white) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function foamSea(set: OceanCascadeSet, t: OceanTunables): FoamSea {
  const scales = Array.from({ length: FOAM_LEVELS }, (_, l) => foamCriterionScale(set, t, l));
  const c1 = set.spectra[1]!;
  const omega = scales[0]!.omega;
  const white = whitecapCoverage(t);
  const { threshold, life } = foamThreshold(white);
  let own = 0;
  let ownAlong = 0;
  foamCriterionWaves(set, t, 'pixel', (variance, _, along) => {
    own += variance;
    ownAlong += variance * along;
  });
  const rates = { threshold, decay: t.foamDecay / (life * omega), residualDecay: t.foamResidualDecay / (life * omega), roller: FOAM_ROLLER.fade * life };
  const gain = foamGain(white, rates, t.foamResidualDensity);
  const read = { ...rates, gain, sigma: Math.sqrt(own), sigmaAlong: Math.sqrt(ownAlong) };
  return { sigma: scales.map((x) => x.sigma), omega, lowLod: foamLowLod(c1), across: foamAcross(c1), threshold, life, gain, seen: seenThreshold(white), read };
}
