/**
 * THE RINGS' SHADOW AS A RESOURCE OF THE FRAME (request core-15's second half; round picture-stability 6, the lead's
 * leave in lead-28): the key 'rings.opticalDepth', the scene binding set 'rings' and the chunk 'rings' with
 * `ringSunTransmittance`, the function the deferred lighting had in its own module, moved as it was (the lighting
 * includes the chunk at the same place: its module expands to the same text).
 */
import { describe, expect, it } from 'vitest';
import { lightingSource, RING_DEPTH_LEVELS, RING_DEPTH_WIDTH, RINGS_WGSL } from '@/render/core/lighting/deferred';
import { createSceneBindings } from '@/render/core/sceneBindings';
import type { RenderContext, SharedResourceKey } from '@/core/contracts/render';

describe('the rings\' shadow for every pass (core-15, second half)', () => {
  it('the chunk holds ringSunTransmittance with the table\'s width and levels; the lighting includes it where its function stood', () => {
    expect(RINGS_WGSL).toContain('fn ringSunTransmittance(posRelCam: vec3f, sunDir: vec3f) -> f32 {');
    expect(RINGS_WGSL).toContain(`log2(max(2.0 * h * ${RING_DEPTH_WIDTH}.0, 1.0)), 0.0, ${RING_DEPTH_LEVELS - 1}.0)`);
    expect(RINGS_WGSL).toContain('textureSampleLevel(ringDepthTex, linearClamp');
    const src = lightingSource('BINDINGS;', 'sites');
    expect(src).not.toContain('fn ringSunTransmittance');
    const binding = '@group(2) @binding(8) var ringDepthTex: texture_2d_array<f32>;';
    const at = src.indexOf(binding);
    expect(at).toBeGreaterThan(0);
    // The include after the lighting's own bindings of the tables: the optical depth (8) and, since round picture-stability
    // 7, the ringshine (9).
    expect(src.slice(at).split('\n')[1]).toBe('@group(2) @binding(9) var ringshineTex: texture_2d_array<f32>;   // frame body i\'s ringshine: layer 2i the irradiance on a face up over the sun\'s, 2i + 1 its direction (east, north, up)');
    expect(src.slice(at).split('\n')[2]).toBe('#include "rings"');
    expect(src.split('#include "rings"').length).toBe(2);
  });

  it('the scene binding set \'rings\' declares the table under the chunk\'s name, a filterable 2d-array, from the key \'rings.opticalDepth\'', () => {
    // (Node has no WebGPU: the stage flags' constants of the spec.)
    const g = globalThis as unknown as { GPUShaderStage?: { VERTEX: number; FRAGMENT: number; COMPUTE: number } };
    g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
    const asked: SharedResourceKey[] = [];
    const view = { label: 'rings' } as unknown as GPUTextureView;
    const ctx = { resources: { get: (k: SharedResourceKey) => (asked.push(k), view), version: () => 3 } } as unknown as RenderContext;
    const b = createSceneBindings(ctx, 1, 4, ['rings']);
    expect(b.wgsl).toBe('@group(1) @binding(4) var ringDepthTex: texture_2d_array<f32>;');
    expect(b.nextBinding).toBe(5);
    expect(b.layoutEntries).toEqual([{ binding: 4, visibility: GPUShaderStageFlags(), texture: { sampleType: 'float', viewDimension: '2d-array' } }]);
    expect(b.entries()).toEqual([{ binding: 4, resource: view }]);
    expect(asked).toEqual(['rings.opticalDepth']);
    expect(b.version()).toBe(3);
  });
});

/** GPUShaderStage.FRAGMENT | COMPUTE as the bindings give a texture (the constants of the WebGPU spec: 2 and 4). */
function GPUShaderStageFlags(): number {
  const g = (globalThis as unknown as { GPUShaderStage?: { FRAGMENT: number; COMPUTE: number } }).GPUShaderStage;
  return g ? g.FRAGMENT | g.COMPUTE : 2 | 4;
}
