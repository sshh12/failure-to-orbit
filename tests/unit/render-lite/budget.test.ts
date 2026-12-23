import { describe, expect, it } from 'vitest';
import { FIRST_PIPELINES, LITE_PIPELINES, wgslOf } from '@/render/lite/pipelines';

describe('what a phone compiles before a ship can be flown', () => {
  it('is few pipelines, of shaders each a few kilobytes', () => {
    // (Two more are the navigation ball's: the whole count is held on a device in compat.test.ts.)
    expect(LITE_PIPELINES.length).toBeLessThanOrEqual(13);
    expect(FIRST_PIPELINES.length).toBeLessThan(LITE_PIPELINES.length);
    const sizes = LITE_PIPELINES.map((name) => wgslOf(name, true).length);
    expect(Math.max(...sizes)).toBeLessThan(18_000);
    expect(sizes.reduce((a, b) => a + b)).toBeLessThan(140_000);
  });

  it('asks for nothing compatibility mode has not', () => {
    for (const name of LITE_PIPELINES) {
      const code = wgslOf(name, true);
      expect(code, name).not.toMatch(/var<storage|@compute|texture_depth_2d_array|textureLoad\(|dpdxFine|dpdyFine/);
      // A flat value comes from either vertex: compatibility mode has no say in which.
      expect(code.match(/@interpolate\(flat\)/), name).toBeNull();
    }
  });
});
