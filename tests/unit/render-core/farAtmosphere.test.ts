/**
 * THE SHELL BEYOND THE AERIAL VOLUME (request core-19's first half, round picture-stability 7): the chunk 'far_atmosphere',
 * `farShellTransmittance(transmittanceLut, posRelCam, bodyIndex)`, for a transparent far behind a body's limb (a ring
 * behind a giant). Its text, its includes, and that nothing of the game includes it (no pixel can move by it); the page
 * compiles it in tests/browser/render-core/ringshine.spec.ts.
 */
import { describe, expect, it } from 'vitest';
import { lightingSource } from '@/render/core/lighting/deferred';
import { ATMOSPHERE_COMMON_WGSL, FAR_ATMOSPHERE_WGSL, TRANSPARENCY_WGSL } from '@/render/core/shaders/chunksLighting';
import { FRAME_WGSL } from '@/render/core/shaders/chunksFrame';
import { expandIncludes } from '@/render/core/shaders/library';

describe('far_atmosphere (request core-19): the shell between the eye and a point beyond the aerial volume', () => {
  it('expands with the core\'s chunks; the transmittance from the table at the eye, 1 where the ray does not cross the shell in front of the point', () => {
    const chunks = new Map([['frame', FRAME_WGSL], ['atmosphere_common', ATMOSPHERE_COMMON_WGSL], ['far_atmosphere', FAR_ATMOSPHERE_WGSL]]);
    const out = expandIncludes('#include "far_atmosphere"\n', chunks);
    expect(out.includes).toEqual(['far_atmosphere', 'atmosphere_common', 'frame']);
    expect(FAR_ATMOSPHERE_WGSL).toContain('fn farShellTransmittance(lut: texture_2d_array<f32>, posRelCam: vec3f, i: u32) -> vec3f {');
    expect(FAR_ATMOSPHERE_WGSL).toContain('return atmosphereSunTransmittance(lut, i, r, mu);');
    expect(FAR_ATMOSPHERE_WGSL).toContain('if (closest <= 0.0 || closest >= len || dot(eye, eye) - closest * closest >= rt * rt) { return vec3f(1.0); }');
  });

  it('nothing of the game includes it: the deferred lighting, the transparency chunk', () => {
    expect(lightingSource('')).not.toContain('far_atmosphere');
    expect(TRANSPARENCY_WGSL).not.toContain('far_atmosphere');
    expect(ATMOSPHERE_COMMON_WGSL).not.toContain('farShellTransmittance');
  });
});
