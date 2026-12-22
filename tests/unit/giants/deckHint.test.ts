/**
 * THE DECK's HINT TO THE METER (src/render/giants/deckHint.ts, by the lead's leave): the lit disc's share
 * of the frame and the mean luminance of its lit pixels, a Lambert sphere whose geometric albedo is the body's mean colour.
 */
import { describe, expect, it } from 'vitest';
import { deckHint } from '@/render/giants/deckHint';

const E = 4729;
const tanY = Math.tan((50 * Math.PI) / 360);
const tanX = (tanY * 16) / 9;
const view = { right: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, forward: { x: 0, y: 0, z: 1 }, tanX, tanY };
const grey = [0.52, 0.52, 0.52] as const;
const lux = [E, E, E] as const;

describe("a giant's deck tells the meter its lit disc (request core-23)", () => {
  it('a far disc at full phase: its share of the frame is the disc\'s, its mean luminance the geometric albedo times a white card', () => {
    const R = 7e7;
    const D = 20 * R;
    const h = deckHint({ ...view, centre: { x: 0, y: 0, z: D }, radius: R, sunDir: { x: 0, y: 0, z: -1 }, sunLux: lux, albedo: grey, grid: 64 });
    const disc = (Math.PI * (R / Math.sqrt(D * D - R * R)) ** 2) / (4 * tanX * tanY);
    // (Within 5 %: the grid's cells at the limb.)
    expect(h.coverage / disc).toBeGreaterThan(0.95);
    expect(h.coverage / disc).toBeLessThan(1.05);
    expect(h.luminance / ((0.52 * E) / Math.PI)).toBeGreaterThan(0.95);
    expect(h.luminance / ((0.52 * E) / Math.PI)).toBeLessThan(1.05);
  });

  it('at phase 90 half the disc is lit; beyond the frame, behind the eye, or with the eye inside, nothing is told', () => {
    const R = 7e7;
    const D = 20 * R;
    const full = deckHint({ ...view, centre: { x: 0, y: 0, z: D }, radius: R, sunDir: { x: 0, y: 0, z: -1 }, sunLux: lux, albedo: grey, grid: 64 });
    const half = deckHint({ ...view, centre: { x: 0, y: 0, z: D }, radius: R, sunDir: { x: 1, y: 0, z: 0 }, sunLux: lux, albedo: grey, grid: 64 });
    expect(half.coverage / full.coverage).toBeCloseTo(0.5, 1);
    expect(half.luminance).toBeLessThan(full.luminance);
    expect(half.luminance).toBeGreaterThan(0.25 * (E / Math.PI));
    expect(deckHint({ ...view, centre: { x: 3 * D, y: 0, z: D }, radius: R, sunDir: { x: 0, y: 0, z: -1 }, sunLux: lux, albedo: grey })).toEqual({ luminance: 0, coverage: 0 });
    expect(deckHint({ ...view, centre: { x: 0, y: 0, z: -D }, radius: R, sunDir: { x: 0, y: 0, z: 1 }, sunLux: lux, albedo: grey })).toEqual({ luminance: 0, coverage: 0 });
    expect(deckHint({ ...view, centre: { x: 0, y: 0, z: R / 2 }, radius: R, sunDir: { x: 0, y: 0, z: -1 }, sunLux: lux, albedo: grey })).toEqual({ luminance: 0, coverage: 0 });
  });

  it('a near view where the deck fills the frame: the whole frame told', () => {
    const R = 7e7;
    const h = deckHint({ ...view, centre: { x: 0, y: 0, z: R + 1e6 }, radius: R, sunDir: { x: 0, y: 0, z: -1 }, sunLux: lux, albedo: grey, grid: 96 });
    expect(h.coverage).toBeGreaterThan(0.95);
  });
});
