/**
 * THE FLARE'S NORMALISATION IS NEVER MADE WHOLE IN A FRAME (request app-integration-20: the browser mission's one
 * long stall, 617 ms in the sky's `prepare` in the frame of the Moon's arrival, was `flareNormalisation` made at
 * once in the frame in which the star's angular radius had moved by 0.1 % since the last one: 2.7 million profile
 * evaluations, a third of a second of one core headless).
 *
 * Held here, on src/render/sky/flare.ts:
 *   - the normalisation made in slices is the one made at once TO THE BIT, however the slices are cut, and no
 *     slice makes more than a whole ring (6,000 evaluations) beyond what it was asked for;
 *   - the normaliser a frame calls: nothing to draw with until the first one is whole; then, ACROSS A CHANGE OF
 *     THE STAR'S SIZE of more than 0.1 % (a craft that crosses a sphere of influence a few days out), the old
 *     one is drawn with in every frame while its successor is made, a slice a frame, and no frame makes more
 *     than its slice; a move inside 0.1 % starts nothing;
 *   - THE MEASURE THE REQUEST ASKS FOR, per frame across such a change: the evaluations of the most expensive
 *     frame before (the whole normalisation in one) and after (one slice).
 */
import { describe, expect, it } from 'vitest';
import { createFlareNormaliser, FLARE_NORMALISATION_STEP, flareNormalisation, startFlareNormalisation, type FlareNormalisation, type FlareNormalisationJob } from '@/render/sky/flare';

/** The star seen from the home body's distance, rad. */
const SUN_RADIUS = 0.004652;
/** A ring of an integral is the unit a slice ends on: at most this many evaluations. */
const LARGEST_RING = 6000;

/** The job driven to its end in slices of `slice` evaluations: the result, the slices, the largest slice made. */
function inSlices(sunRadius: number, slice: number): { result: FlareNormalisation; slices: number; largest: number; evaluations: number } {
  const job = startFlareNormalisation(sunRadius);
  let slices = 0;
  let largest = 0;
  let result: FlareNormalisation | null = null;
  while (result === null) {
    const before = job.evaluations;
    result = job.step(slice);
    largest = Math.max(largest, job.evaluations - before);
    slices++;
    if (slices > 1e7) throw new Error('the job does not end');
  }
  return { result, slices, largest, evaluations: job.evaluations };
}

describe("the flare's normalisation across frames", () => {
  it('made in slices it is the one made at once, to the bit, however the slices are cut; a slice ends on a whole ring', () => {
    for (const r of [SUN_RADIUS, SUN_RADIUS * 1.0033, SUN_RADIUS * 2.58]) {
      const whole = { ...flareNormalisation(r) };
      const a = inSlices(r, 2000);
      const b = inSlices(r, 37_123);
      expect(a.result, `${r}: slices of 2,000`).toEqual(whole);
      expect(b.result, `${r}: slices of 37,123`).toEqual(whole);
      expect(a.result.sunRadius).toBe(r);
      // the same work, cut differently
      expect(a.evaluations).toBe(b.evaluations);
      expect(a.evaluations).toBeGreaterThan(2e6);
      expect(a.slices).toBeGreaterThan(a.evaluations / (2000 + LARGEST_RING));
      expect(a.largest).toBeLessThanOrEqual(2000 + LARGEST_RING);
      expect(b.largest).toBeLessThanOrEqual(37_123 + LARGEST_RING);
      // a finished job stays finished and makes nothing more
      const job = startFlareNormalisation(r);
      const first = job.step(Number.POSITIVE_INFINITY);
      expect(first).toEqual(whole);
      expect(job.step(1000)).toBe(first);
      expect(job.evaluations).toBe(a.evaluations);
    }
  }, 120_000);

  it('a frame draws with the last finished normalisation while its successor is made, a slice a frame; nothing is made whole in a frame', () => {
    const SLICE = 20_000;
    const n = createFlareNormaliser();
    /** One frame: the normaliser's update with a spend of one slice; what the frame made. */
    const frame = (sunRadius: number): { norm: FlareNormalisation | null; made: number } => {
      let made = 0;
      const norm = n.update(sunRadius, (job: FlareNormalisationJob) => {
        const before = job.evaluations;
        const done = job.step(SLICE);
        made = job.evaluations - before;
        return done;
      });
      return { norm, made };
    };

    // THE FIRST FRAMES OF A PAGE: nothing to draw with until the first normalisation is whole.
    expect(n.busy).toBe(false);
    let frames = 0;
    let most = 0;
    let f = frame(SUN_RADIUS);
    while (f.norm === null) {
      expect(n.busy).toBe(true);
      most = Math.max(most, f.made);
      f = frame(SUN_RADIUS);
      frames++;
    }
    const first = f.norm;
    expect(n.busy).toBe(false);
    expect(first).toEqual({ ...flareNormalisation(SUN_RADIUS) });
    expect(frames).toBeGreaterThan(100);
    expect(most).toBeLessThanOrEqual(SLICE + LARGEST_RING);

    // The star's size moves inside the step (a craft in its orbit): nothing is made, the same object is drawn with.
    for (const k of [1, 1 + 0.5 * FLARE_NORMALISATION_STEP, 1 - 0.9 * FLARE_NORMALISATION_STEP]) {
      const g = frame(SUN_RADIUS * k);
      expect(g.norm).toBe(first);
      expect(g.made).toBe(0);
      expect(n.busy).toBe(false);
    }

    // ACROSS A CHANGE of more than the step (the frame's origin goes from the home body to its moon days after
    // the last normalisation): the old one in every frame until the successor is whole, a slice a frame.
    const moved = SUN_RADIUS * (1 + 2.6 * FLARE_NORMALISATION_STEP);
    let during = 0;
    let mostDuring = 0;
    let g = frame(moved);
    while (n.busy) {
      expect(g.norm).toBe(first);
      mostDuring = Math.max(mostDuring, g.made);
      during++;
      // the star goes on moving while the work is under way: the job is of the radius it began with
      g = frame(moved * (1 + 1e-6 * during));
    }
    expect(during).toBeGreaterThan(100);
    expect(mostDuring).toBeLessThanOrEqual(SLICE + LARGEST_RING);
    expect(g.norm).not.toBe(first);
    expect(g.norm).toEqual({ ...flareNormalisation(moved) });
    expect(g.norm!.sunRadius).toBe(moved);

    // THE MEASURE, in evaluations of the most expensive frame across the change: before the cure the frame of
    // the change made the whole normalisation; now a frame makes one slice.
    const whole = inSlices(moved, Number.POSITIVE_INFINITY);
    expect(whole.slices).toBe(1);
    expect(whole.largest).toBeGreaterThan(100 * mostDuring);

    // No star (a radius of 0): nothing is made and what there is stays.
    expect(n.update(0, () => null)).toBe(g.norm);
    expect(n.busy).toBe(false);
  }, 120_000);
});
