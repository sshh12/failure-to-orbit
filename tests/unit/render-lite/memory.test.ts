import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelData } from '@/core/contracts/render';
import { sphereMesh } from '@/render/core/mesh/primitives';
import { LiteMemory } from '@/render/lite/memory';
import { LiteMeshes } from '@/render/lite/meshes';
import type { MaterialMaps } from '@/render/lite/textures';

beforeAll(() => {
  vi.stubGlobal('GPUBufferUsage', { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 });
});
afterAll(() => vi.unstubAllGlobals());

const device = (): GPUDevice => {
  const make = (d: { label?: string }): object => ({ label: d.label, destroy: () => undefined });
  return { createBuffer: make, createTexture: make, queue: { writeBuffer: () => undefined } } as unknown as GPUDevice;
};

describe('the memory of the lite renderer', () => {
  it('a thing made when it is nearly full is there in its coarser forms, within the budget', () => {
    const said: string[] = [];
    const steel = { name: 'steel', shading: 'standard', baseColor: [0.5, 0.5, 0.5], metallic: 1, roughness: 0.4 } as const;
    const data = { name: 'tank', lods: [sphereMesh(1, 64, 32), sphereMesh(1, 32, 16), sphereMesh(1, 8, 4)], materials: [steel] } as unknown as ModelData;
    const triangles = (budget: number): readonly number[] => {
      const memory = new LiteMemory(device(), (m) => said.push(m), budget);
      const model = new LiteMeshes(memory, {} as MaterialMaps, () => 0, (m) => said.push(m)).createModel(data);
      expect(memory.bytes).toBeLessThanOrEqual(budget);
      return model.triangles;
    };
    const all = triangles(1e9);
    expect(all).toHaveLength(3);
    const held = new LiteMemory(device(), () => undefined, 1e9);
    new LiteMeshes(held, {} as MaterialMaps, () => 0, () => undefined);
    expect(triangles(held.bytes + 24_000)).toEqual(all.slice(1));
    expect(triangles(held.bytes + 4_000)).toEqual(all.slice(2));
    expect(said).toEqual([]);
  });

  it('counts what is drawn beside the renderer until that is let go', () => {
    const memory = new LiteMemory(device(), () => undefined);
    const ball = memory.beside.createTexture({ label: 'ball', size: { width: 1024, height: 512 }, format: 'rgba8unorm-srgb', usage: 4 });
    const lines = memory.beside.createBuffer({ size: 4096, usage: 32 });
    expect(memory.bytes).toBe(1024 * 512 * 4 + 4096);
    ball.destroy();
    lines.destroy();
    lines.destroy();
    expect(memory.bytes).toBe(0);
  });
});
