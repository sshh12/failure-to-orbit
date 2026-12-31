/**
 * The meter's own test of the solar disc against the frame's depth (post/exposureMeter.ts): the share of the disc the
 * picture shows, from the counts the GPU pass reads back with the histograms. Where the depth settles nothing (no
 * point of the disc in the frame, or something near the eye before it) what lights a craft at the eye decides: the
 * reference spheres, less what far ground hides.
 */
import { describe, expect, it } from 'vitest';
import { discVisibilityOf, DISC_CYCLE, DISC_NEAR_OCCLUDER, DISC_SAMPLES, starShareOf, sumDiscCounts } from '@/render/core/post/exposureMeter';

const counts = (settled: number, seen: number, hidden = 0) => ({ settled, seen, hidden });

describe('the solar disc as the picture shows it', () => {
  it('is what the depth shows of it, whatever the spheres say: a terrain lower than the mean sphere shows it early, a higher one hides it late', () => {
    expect(discVisibilityOf(counts(DISC_SAMPLES, DISC_SAMPLES), 0)).toBe(1);
    expect(discVisibilityOf(counts(DISC_SAMPLES, 0), 1)).toBe(0);
    // A sliver over the terrain's limb.
    expect(discVisibilityOf(counts(DISC_SAMPLES, 5), 1)).toBeCloseTo(5 / 64, 12);
    // Half of it beyond the frame's edge or behind a craft that flies past: what is seen speaks for the rest.
    expect(discVisibilityOf(counts(32, 32), 0)).toBe(1);
  });

  it('is the spheres\' share where no point is settled: the disc outside the frame, a craft or the ground underfoot before it, nothing read back yet', () => {
    for (const spheres of [0, 0.3, 1]) {
      expect(discVisibilityOf(null, spheres)).toBe(spheres);
      expect(discVisibilityOf(counts(0, 0), spheres)).toBe(spheres);
    }
  });

  it('is nothing while a mountain at the limb keeps the star from the craft, out of the frame as in it, and all of it again within a cycle of reads', () => {
    const hidden = counts(0, 0, 1);
    const clear = counts(0, 0);
    expect(discVisibilityOf(hidden, 1)).toBe(0);
    expect(starShareOf(hidden, 1)).toBe(0);
    // The disc in the frame over a nearer limb, the craft still in the mountain's shadow: the picture shows it.
    expect(discVisibilityOf(counts(DISC_SAMPLES, 12, 1), 1)).toBeCloseTo(12 / DISC_SAMPLES, 12);
    let ring = Array.from({ length: DISC_CYCLE }, () => hidden);
    let last = 0;
    for (let k = 0; k < DISC_CYCLE; k++) {
      ring = [...ring.slice(1), clear];
      const share = starShareOf(sumDiscCounts(ring), 1);
      expect(share).toBeGreaterThan(last);
      last = share;
    }
    expect(last).toBeCloseTo(1, 12);
  });

  it('takes the default chase view\'s craft for near, and a horizon seen from low orbit for far', () => {
    expect(DISC_NEAR_OCCLUDER).toBeGreaterThan(3000);
    expect(DISC_NEAR_OCCLUDER).toBeLessThan(10_000);
  });
});

describe("the disc's share over the jitter's cycle", () => {
  it("a point that the jitter's phase shows on every other frame gives one steady share, not 1/64 and 0 in turn", () => {
    const frames = Array.from({ length: 4 * DISC_CYCLE }, (_, k) => counts(DISC_SAMPLES, k % 2));
    const shares: number[] = [];
    for (let k = DISC_CYCLE; k <= frames.length; k++) shares.push(discVisibilityOf(sumDiscCounts(frames.slice(k - DISC_CYCLE, k)), 0));
    for (const v of shares) expect(v).toBeCloseTo(0.5 / DISC_SAMPLES, 12);
    expect(sumDiscCounts([])).toBeNull();
  });

  it("a disc that leaves the frame is what the last frames with it saw, then the spheres'", () => {
    const on = counts(DISC_SAMPLES, DISC_SAMPLES);
    const off = counts(0, 0);
    expect(discVisibilityOf(sumDiscCounts([on, on, off, off]), 0)).toBe(1);
    expect(discVisibilityOf(sumDiscCounts([off, off]), 0.7)).toBeCloseTo(0.7, 12);
  });
});
