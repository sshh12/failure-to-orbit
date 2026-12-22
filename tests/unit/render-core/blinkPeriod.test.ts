/**
 * THE BLINK METER's PERIOD (round picture-stability 8; tests/browser/render-core/blinkMeter.ts
 * `blinkPeriod`, `summarise`). Until this round the meter's "period" was the first lag of 2..48 at which the raw series of
 * log(1 + blink pixels per frame) correlated with itself over 0.3: a series with a slow trend correlates at about 0.97 at
 * every small lag, so lag 2 won on every record of B11 ("period 2 (r 0.94 to 0.98)") whatever the blinks did. On
 * synthetic series of known make (each case through `summarise`, as a run's summary reads it): a true period of 2, a true
 * period of 5, white flicker, a slow drift, and the night lift-off's kind - a drift with the TAA jitter's eight-frame cycle
 * in it, whose cycle also correlates within itself at lag 5. The meter as it was reads the drift and the night lift-off's
 * kind "period 2" (r 0.99, 0.976), and every case here fails on it (its `period` had no r at lag 2, no phase share, and was
 * null where none stood out).
 */
import { describe, expect, it } from 'vitest';
import { PERIOD_FLOOR, blinkPeriod, describeSummary, summarise, type BlinkCapture, type BlinkFrame } from '../../browser/render-core/blinkMeter';

/** A seeded uniform generator in [0, 1) (mulberry32): the cases are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A capture of the given blink pixels per frame at the thresholds 16 and 32 (the same series at both), its game frame counter starting at `first`. */
function capture(pixels: number[], first = 1003): BlinkCapture {
  const frames: BlinkFrame[] = pixels.map((p, k) => {
    const at = { pixels: Math.round(p), events: p > 0 ? 1 : 0, largest: Math.round(p), box: null, over16: p >= 16 ? 1 : 0, over256: p >= 256 ? 1 : 0 };
    return { i: k + 1, app: first + k, t: (k * 1000) / 60, ev: 13, target: 13, meanLuma: 10, changed: 1000, kept: Math.round(p), located: Math.round(p), dips: 0, peak: 40, at: { '16': at, '32': at } };
  });
  return { width: 1280, height: 720, options: { frames: pixels.length, keepAbove: 16, thresholds: [16, 32], cap: 65536, ring: 10, crop: 320, keep: 3, link: 2 }, frames, top: [], counterGaps: 0, duplicates: 0, wallMs: 0, cost: { hzBefore: 60, copyMsPerFrame: 0, tickMsPerFrame: 0, analyseMsPerFrame: 0, pictureMs: 0 } };
}

/** White flicker: blink pixels per frame of an exponential law about `mean`. */
const flicker = (n: number, mean: number, seed: number): number[] => {
  const u = rng(seed);
  return Array.from({ length: n }, () => -mean * Math.log(1 - u()));
};
/**
 * A slow trend: many blinks at the start and the end of the run, next to none in the middle (the night lift-off's
 * ignition, mid-flight, 300 m up). As in B11's records it holds nearly all of the raw series' variance (their raw r is
 * 0.94 to 0.98 at every small lag).
 */
const drift = (k: number, n: number): number => 2000 * ((2 * k) / n - 1) ** 4;

describe('the blink meter reads a period only where there is one (request core-20)', () => {
  it('a true period of two frames: period 2, r over 0.8, lag 2 high and lag 1 low', () => {
    const u = rng(2);
    const s = summarise(capture(Array.from({ length: 360 }, (_, k) => (k % 2 === 0 ? 300 * (0.7 + 0.6 * u()) : 5 * u()))));
    expect(s.period.lag).toBe(2);
    expect(s.period.r!).toBeGreaterThan(0.8);
    expect(s.period.r2!).toBeGreaterThan(0.8);
    expect(s.period.r1!).toBeLessThan(-0.8);
    expect(s.period.phase2!).toBeGreaterThan(0.8);
  });

  it('a true period of five frames: period 5 (not 10, 15 or any multiple), r over 0.8', () => {
    const u = rng(5);
    const s = summarise(capture(Array.from({ length: 360 }, (_, k) => (k % 5 === 0 ? 600 * (0.7 + 0.6 * u()) : 20 * u()))));
    expect(s.period.lag).toBe(5);
    expect(s.period.r!).toBeGreaterThan(0.8);
    expect(s.period.r2!).toBeLessThan(0);
  });

  it('white flicker: no period, of 360 and of 1,200 frames; the frame counter explains no more than chance', () => {
    for (const [n, seed] of [[360, 11], [360, 12], [1200, 13]] as const) {
      const s = summarise(capture(flicker(n, 60, seed)));
      expect(s.period.lag, `${n} frames, seed ${seed}`).toBeNull();
      expect(s.period.peak!.r).toBeLessThan(PERIOD_FLOOR);
      expect(s.period.phase8!).toBeLessThan(5 * s.period.chance8);
    }
  });

  it('a slow drift with flicker on it (the trend alone): no period - the meter as it was read "period 2 (r 0.9+)"', () => {
    const u = rng(21);
    const n = 1200;
    const s = summarise(capture(Array.from({ length: n }, (_, k) => drift(k, n) * (0.6 + 0.8 * u()))));
    expect(s.period.lag).toBeNull();
    expect(Math.abs(s.period.r2!)).toBeLessThan(0.25);
  });

  it("the night lift-off's kind: a drift and flicker with an eight-frame cycle of the frame counter in it - period 8 (not 2, not the in-cycle likeness at 5, not a multiple of 8), the phase mod 8 explaining far over chance and mod 2 not", () => {
    const u = rng(8);
    const n = 1200;
    // An eight-frame pattern of the game's frame counter (as the TAA jitter's Halton(2, 3) positions): phases 0 and 5 alike.
    // (The meter as it was reads this series "period 2 (r 0.976)"; the corrected one "period 8 (r 0.377, comb 0.374;
    // highest peak lag 24 r 0.401)", as it reads B11's records.)
    const cycle = [1.45, 0.8, 1.0, 0.85, 1.0, 1.4, 0.75, 1.05];
    const first = 1003;
    const c = capture(Array.from({ length: n }, (_, k) => drift(k, n) * cycle[(first + k) % 8]! * (0.5 + 1.0 * u())), first);
    const s = summarise(c);
    expect(s.period.lag).toBe(8);
    expect(s.period.comb!).toBeGreaterThanOrEqual(PERIOD_FLOOR);
    expect(s.period.phase8!).toBeGreaterThan(20 * s.period.chance8);
    expect(s.period.phase2!).toBeLessThan(0.05);
    expect(s.period.r2!).toBeLessThan(0.1);
    // The same series read against another frame counter (shifted by three) has its period and its phase share alike.
    const shifted = summarise(capture(c.frames.map((f) => f.at['32']!.pixels), first + 3));
    expect(shifted.period.lag).toBe(8);
    // The line a run prints says it.
    expect(describeSummary('synthetic', s)).toContain('period 8 (r ');
    expect(describeSummary('synthetic', summarise(capture(flicker(360, 60, 11))))).toContain('period none (');
  });

  it('a constant series (nothing blinks): no period, no r', () => {
    const p = blinkPeriod(new Array<number>(360).fill(0), Array.from({ length: 360 }, (_, k) => k));
    expect(p.lag).toBeNull();
    expect(p.r1).toBeNull();
    expect(p.phase8).toBeNull();
  });
});
