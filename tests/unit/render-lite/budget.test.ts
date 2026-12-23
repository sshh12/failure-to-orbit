import { describe, expect, it } from 'vitest';
import { FIRST_PIPELINES, LITE_PIPELINES, wgslOf } from '@/render/lite/pipelines';

describe('what a phone compiles before a ship can be flown', () => {
  it('is few pipelines, of shaders each a few kilobytes', () => {
    // (Two more are the navigation ball's: the whole count, and what compatibility mode allows, are held on a device in
    // compat.test.ts.)
    expect(LITE_PIPELINES.length).toBeLessThanOrEqual(13);
    expect(FIRST_PIPELINES.length).toBeLessThan(LITE_PIPELINES.length);
    const sizes = LITE_PIPELINES.map((name) => wgslOf(name, true).length);
    // (The longest is the ground's: it holds the paving, the roads and the runways' markings.)
    expect(Math.max(...sizes)).toBeLessThan(23_000);
    expect(sizes.reduce((a, b) => a + b)).toBeLessThan(140_000);
  });
});
