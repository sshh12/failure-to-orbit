/**
 * The reduced copies of the vehicle's textures (tools/vehicle/coarse.ts; request vehicle-pad-14): the
 * reduction is a box mean (colour in linear light), and the copies on disk are the reductions of the baked
 * maps on disk, texel for texel: a map that is baked again without its copy fails here.
 */
import { describe, expect, it } from 'vitest';
import { coarseProblems } from './coarse';
import { Image, linear, reduced, srgb } from './texlib';

describe('a reduced copy', () => {
  it('is the mean of 4 x 4 texels as stored for a data map', () => {
    const img = new Image(8, 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 8; x++) {
        const o = (y * 8 + x) * 4;
        img.data[o] = x < 4 ? 0 : 200;
        img.data[o + 1] = (y * 8 + x) % 2 === 0 ? 100 : 101;
        img.data[o + 2] = 255;
      }
    }
    const small = reduced(img, 4, false);
    expect([small.w, small.h, small.withAlpha]).toEqual([2, 1, false]);
    expect([...small.data]).toEqual([0, 101, 255, 255, 200, 101, 255, 255]);
  });

  it('averages colour in linear light: black and white texels in equal parts are sRGB 188, not 128', () => {
    const img = new Image(4, 4);
    for (let i = 0; i < 16; i++) img.data.fill(i % 2 === 0 ? 0 : 255, i * 4, i * 4 + 3);
    expect([...reduced(img, 4, true).data.subarray(0, 3)]).toEqual([188, 188, 188]);
    expect([...reduced(img, 4, false).data.subarray(0, 3)]).toEqual([128, 128, 128]);
    expect(Math.round(srgb(0.5) * 255)).toBe(188);
    expect(linear(srgb(0.25))).toBeCloseTo(0.25, 12);
  });

  it('keeps the alpha channel of a cut-out map and averages it as stored', () => {
    const img = new Image(4, 4).alpha((u) => (u < 0.5 ? 0 : 1));
    const small = reduced(img, 4, true);
    expect(small.withAlpha).toBe(true);
    expect(small.data[3]).toBe(128);
  });

  it('refuses a size that does not divide', () => {
    expect(() => reduced(new Image(6, 4), 4, false)).toThrow(/does not divide/);
  });
});

describe('the reduced copies on disk', () => {
  it('are the reductions of the baked maps on disk, one for every texture of the material library and none besides', () => {
    expect(coarseProblems()).toEqual([]);
  }, 120_000);
});
