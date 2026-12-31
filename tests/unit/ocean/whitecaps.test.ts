/**
 * How much of the sea the drawn whitecaps make white, near and far. The foam map keeps no neighbours: what a texel holds
 * follows from the breaking criterion at that point of the water over time, a Gaussian signal whose waves are the body's
 * own (foamCriterionWaves). So one texel is followed for hours, and what the surface pass makes of it averaged over the
 * lace. A pixel without the map reads the wave fields themselves: they are built here as the page builds them.
 */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { hash4, hashToUnit, TWO_PI } from '@/core/math';
import { buildCascades } from '@/render/ocean/cascades';
import { FOAM_READ_PIXEL, FOAM_ROLLER, FOAM_SEEN_WEIGHTS, foamCriterionWaves, foamDrawn, foamRead, foamSea, foamSeen, type FoamSea } from '@/render/ocean/foamCriterion';
import { oceanTunables, whitecapCoverage, type OceanTunables } from '@/render/ocean/params';
import { FFT_SIZE, freqIndex, type CascadeSpectrum } from '@/render/ocean/spectrum';

const defs = await loadDefs(fsDefSource());
const sea = oceanTunables(Object.values(defs.bodies).find((b) => b.ocean !== null)!)!;

const sat = (x: number): number => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number): number => {
  const t = sat((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Inverse Fourier transform in place (length a power of two), without a factor. */
function transform(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len *= 2) {
    const half = len / 2;
    for (let k = 0; k < half; k++) {
      const c = Math.cos((TWO_PI * k) / len);
      const s = Math.sin((TWO_PI * k) / len);
      for (let a = k; a < n; a += len) {
        const b = a + half;
        const x = re[b]! * c - im[b]! * s;
        const y = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a]! += x;
        im[a]! += y;
      }
    }
  }
}

const STEPS = 2 ** 20;

/**
 * The criterion of two texels far apart over STEPS frames; `running`: of one, in waves that all run with the wind, and
 * what it was a quarter of a wave before.
 */
function criterion(t: OceanTunables, fps: number, running = false): { signals: [Float64Array, Float64Array]; foam: FoamSea } {
  const set = buildCascades(t);
  const foam = foamSea(set, t);
  const variance = new Float64Array(STEPS / 2);
  foamCriterionWaves(set, t, 0, (v, w) => {
    const bin = Math.round((w * STEPS) / fps / TWO_PI);
    if (bin < variance.length) variance[bin]! += v / foam.sigma[0]! ** 2;
  });
  const re = new Float64Array(STEPS);
  const im = new Float64Array(STEPS);
  for (let b = 1; b < variance.length; b++) {
    // (A wave of its own for each direction of rotation: the two parts of the sum are then two independent seas.)
    for (const [side, bin] of (running ? [b] : [b, STEPS - b]).entries()) {
      const amplitude = Math.sqrt(-(running ? 2 : 1) * variance[b]! * Math.log(hashToUnit(hash4(b, side, 1, 7)) + 1e-9));
      const phase = TWO_PI * hashToUnit(hash4(b, side, 2, 7));
      re[bin] = amplitude * Math.cos(phase);
      im[bin] = amplitude * Math.sin(phase);
    }
  }
  transform(re, im);
  return { signals: [re, im], foam };
}

/** White of a texel of the foam map (foamMap.ts) over the frames of its criterion, through the lace (surfaceWgsl.ts). */
function* mapped(c: Float64Array, t: OceanTunables, { omega, threshold, life, gain }: FoamSea, fps: number): Generator<number> {
  const dt = 1 / fps;
  let breaker = 0;
  let left = 0;
  let roller = 0;
  for (let i = 1; i < c.length; i++) {
    const fresh = sat((c[i]! - threshold) * gain);
    roller = Math.min(1, roller * Math.exp((-dt * omega) / (FOAM_ROLLER.fade * life)) + Math.max(0, fresh - breaker));
    breaker = Math.max(breaker * Math.exp((-t.foamDecay * dt) / life), fresh);
    left = Math.max(left * Math.exp((-t.foamResidualDecay * dt) / life), breaker);
    yield foamDrawn(breaker, left, roller, t.foamResidualDensity);
  }
}

/** Share of the sea that the whitecaps of the foam map make white. */
function drawnWhite(t: OceanTunables, fps = 30): number {
  const { signals, foam } = criterion(t, fps);
  let sum = 0;
  for (const c of signals) for (const white of mapped(c, t, foam, fps)) sum += white;
  return sum / (2 * STEPS);
}

/**
 * A wave layer's convergence at a time (s), with its mips, as the derivative texture holds it, or what it was a quarter
 * of a wave ago in water that runs 'down' the wind (rad): the slope along it. Both in standard deviations of the layer's slope.
 */
function convergence(s: CascadeSpectrum, tau: number, down?: number): Float64Array[] {
  const N = FFT_SIZE;
  const re = new Float64Array(N * N);
  const im = new Float64Array(N * N);
  for (let o = 0; o < N * N; o++) {
    const [a, b, c, d] = [s.h0[o * 4]!, s.h0[o * 4 + 1]!, s.h0[o * 4 + 2]!, s.h0[o * 4 + 3]!];
    const unit = TWO_PI / s.band.length / Math.sqrt(s.slopeVariance);
    const [kx, ky] = [freqIndex(o % N) * unit, freqIndex(Math.floor(o / N)) * unit];
    const k = down === undefined ? Math.hypot(kx, ky) : kx * Math.sin(down) + ky * Math.cos(down);
    const ph = TWO_PI * ((s.omegaIndex[o]! * tau) % 1);
    const [C, S] = [Math.cos(ph), Math.sin(ph)];
    const [x, y] = [k * (a * C + b * S + c * C - d * S), k * (b * C - a * S + d * C + c * S)];
    [re[o], im[o]] = down === undefined ? [x, y] : [-y, x];
  }
  const lineRe = new Float64Array(N);
  const lineIm = new Float64Array(N);
  for (const step of [1, N]) {
    for (let j = 0; j < N; j++) {
      const at = j * (N / step);
      for (let i = 0; i < N; i++) {
        lineRe[i] = re[at + i * step]!;
        lineIm[i] = im[at + i * step]!;
      }
      transform(lineRe, lineIm);
      for (let i = 0; i < N; i++) {
        re[at + i * step] = lineRe[i]!;
        im[at + i * step] = lineIm[i]!;
      }
    }
  }
  const mips = [re];
  for (let n = N / 2; n >= 1; n /= 2) {
    const fine = mips[mips.length - 1]!;
    mips.push(Float64Array.from({ length: n * n }, (_, o) => {
      const at = Math.floor(o / n) * 4 * n + (o % n) * 2;
      return (fine[at]! + fine[at + 1]! + fine[at + 2 * n]! + fine[at + 2 * n + 1]!) / 4;
    }));
  }
  return mips;
}

/** The sampler's trilinear tap at texture coordinates (u, v). */
function tap(mips: readonly Float64Array[], u: number, v: number, lod: number): number {
  const at = (level: number): number => {
    const f = mips[level]!;
    const n = Math.sqrt(f.length);
    const x = (u - Math.floor(u)) * n - 0.5;
    const y = (v - Math.floor(v)) * n - 0.5;
    const [i, j] = [Math.floor(x), Math.floor(y)];
    const g = (a: number, b: number): number => f[((b + n) % n) * n + ((a + n) % n)]!;
    return (g(i, j) * (1 - x + i) + g(i + 1, j) * (x - i)) * (1 - y + j) + (g(i, j + 1) * (1 - x + i) + g(i + 1, j + 1) * (x - i)) * (y - j);
  };
  const l = Math.max(0, lod);
  const lo = Math.floor(l);
  return l === lo ? at(lo) : at(lo) * (1 - l + lo) + at(lo + 1) * (l - lo);
}

/**
 * Share of the sea that pixels without the map show white: pixels 'width' (m) wide and 'long' times as long (a grazing
 * view), along the wind and across it, scattered over the sea.
 */
function seenWhite(t: OceanTunables): (width: number, long: number) => number {
  const set = buildCascades(t);
  const { seen: threshold, read } = foamSea(set, t);
  const layers = [set.spectra[0]!, set.spectra[1]!, set.long];
  const times = [0.1, 0.4, 0.7].map((tau) => layers.map((s) => [convergence(s, tau), convergence(s, tau, t.windDir)] as const));
  const filtered = (s: CascadeSpectrum, lod: number): number => {
    const l = Math.min(Math.max(lod, 0), s.filteredSlopeFraction.length - 1);
    const lo = Math.floor(l);
    return s.filteredSlopeFraction[lo]! * (1 - l + lo) + (s.filteredSlopeFraction[lo + 1] ?? 0) * (l - lo);
  };
  return (width, long) => {
    const drawn = 1 - smoothstep(FOAM_READ_PIXEL[0], FOAM_READ_PIXEL[1], width);
    const lods = layers.map((s) => Math.log2((width * FFT_SIZE) / s.band.length));
    let seen = 0;
    layers.forEach((s, l) => (seen += (filtered(s, lods[l]! + 0.5 * Math.log2(long)) * FOAM_SEEN_WEIGHTS[l]!) ** 2));
    let sum = 0;
    const PIXELS = 24000;
    for (let p = 0; p < PIXELS; p++) {
      const fields = times[p % times.length]!;
      const [x0, y0] = [1e5 * hashToUnit(hash4(p, 1, 0, 3)), 1e5 * hashToUnit(hash4(p, 2, 0, 3))];
      const along = p % 2 === 0;
      let c = 0;
      let past = 0;
      for (let n = 0; n < long; n++) {
        const off = (n - (long - 1) / 2) * width;
        const x = x0 + off * (along ? Math.sin(t.windDir) : Math.cos(t.windDir));
        const y = y0 + off * (along ? Math.cos(t.windDir) : -Math.sin(t.windDir));
        layers.forEach((s, l) => {
          // (The long-wave layer is drawn as two copies turned apart, half the variance each.)
          const turns = l === 2 ? [-t.longWaveSpread, t.longWaveSpread] : [0];
          for (const turn of turns) {
            const [cs, sn] = [Math.cos(turn), Math.sin(turn)];
            const share = FOAM_SEEN_WEIGHTS[l]! / (Math.sqrt(turns.length) * long);
            const [u, v] = [(cs * x - sn * y) / s.band.length, (sn * x + cs * y) / s.band.length];
            c += share * tap(fields[l]![0], u, v, lods[l]!);
            past += share * tap(fields[l]![1], u, v, lods[l]!);
          }
        });
      }
      if (drawn > 0) sum += drawn * foamDrawn(...foamRead(c / read.sigma, past / read.sigmaAlong, read), t.foamResidualDensity);
      if (drawn < 1) sum += (1 - drawn) * foamSeen(c, seen, threshold);
    }
    return sum / PIXELS;
  };
}

describe('whitecaps', () => {
  it('make as much of the sea white as the body\'s wind and gravity say, and more in a stronger wind', () => {
    const seas = [
      { ...sea, windSpeed: 5 },
      { ...sea, windSpeed: 7 },
      { ...sea, windSpeed: 13 },
      { ...sea, windSpeed: 20 },
      { ...sea, windSpeed: 13, gravity: 0.4 * sea.gravity },
    ];
    const drawn = seas.map((t) => {
      const law = whitecapCoverage(t);
      const white = drawnWhite(t);
      console.log(`wind ${t.windSpeed} m/s, gravity ${t.gravity.toFixed(1)}: law ${(100 * law).toFixed(3)} %, drawn ${(100 * white).toFixed(3)} %`);
      expect(white / law).toBeGreaterThan(0.6);
      expect(white / law).toBeLessThan(1.7);
      return white;
    });
    expect(drawn[1]!).toBeGreaterThan(1.5 * drawn[0]!);
    expect(drawn[2]!).toBeGreaterThan(3 * drawn[1]!);
  }, 60_000);

  it('far away, and in the pixels of a low and fast flight, are as many as near by', () => {
    for (const windSpeed of [5, 7, 13]) {
      const t = { ...sea, windSpeed };
      const law = whitecapCoverage(t);
      const near = drawnWhite(t);
      const far = seenWhite(t);
      for (const [width, long] of [[0.5, 1], [1, 1], [4, 1], [16, 1], [1, 4], [4, 4]] as const) {
        const white = far(width, long);
        console.log(`wind ${windSpeed} m/s, pixel ${width} x ${width * long} m: ${(white / law).toFixed(2)} of the law, ${(white / near).toFixed(2)} of near by`);
        expect(white / near).toBeGreaterThan(0.5);
        expect(white / near).toBeLessThan(2);
      }
    }
  }, 60_000);

  it('stand in the same places, whether the foam map holds them or a far pixel reads them off the waves', () => {
    for (const windSpeed of [7, 13]) {
      const t = { ...sea, windSpeed };
      const { signals, foam } = criterion(t, 30, true);
      let [map, far, both, most] = [0, 0, 0, 0];
      let i = 0;
      for (const white of mapped(signals[0], t, foam, 30)) {
        i++;
        const read = foamDrawn(...foamRead(signals[0][i]!, signals[1][i]!, foam.read), t.foamResidualDensity);
        map += white;
        far += read;
        both += Math.min(white, read);
        most += Math.max(white, read);
      }
      console.log(`wind ${windSpeed} m/s: read ${(far / map).toFixed(2)} of the map's white, ${(both / most).toFixed(2)} of all of it in both`);
      expect(far / map).toBeGreaterThan(0.75);
      expect(far / map).toBeLessThan(1.33);
      expect(both / most).toBeGreaterThan(0.6);
    }
  }, 60_000);

  it('are the same at 60 and at 144 pictures a second', () => {
    const rough = { ...sea, windSpeed: 13 };
    const at60 = drawnWhite(rough, 60);
    const at144 = drawnWhite(rough, 144);
    console.log(`drawn at 60 Hz ${(100 * at60).toFixed(3)} %, at 144 Hz ${(100 * at144).toFixed(3)} %`);
    expect(at144 / at60).toBeGreaterThan(0.75);
    expect(at144 / at60).toBeLessThan(1.33);
  }, 60_000);
});
