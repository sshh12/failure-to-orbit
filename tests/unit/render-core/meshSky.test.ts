/** What stands in a room without a sky is as dark as that room: the share of the sky's light that is asked for an instance goes to the card. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { FrameContext } from '@/core/contracts/render';
import { quat, v3 } from '@/core/math';
import { buildProjection } from '@/render/core/frame/math';
import { createMeshSystem, type InstanceLook, type MeshInstance } from '@/render/core/mesh/meshSystem';

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUColorWrite']) g[name] ??= new Proxy({}, { get: () => 1 });
});

/** The rows a batch writes for a triangle before the camera, one for each look. */
function written(looks: readonly Partial<InstanceLook>[]): number[][] {
  let rows: number[] = [];
  const device = {
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}), createTexture: () => ({ createView: () => ({}), destroy() {} }), createBuffer: ({ label }: { label: string }) => ({ label, destroy() {} }),
    pushErrorScope() {}, popErrorScope: () => Promise.resolve(null),
    queue: { writeTexture() {}, writeBuffer: ({ label }: { label: string }, _at: number, data: Float32Array, from: number, count: number) => void (/batch/.test(label) && (rows = [...data.subarray(from, from + count)])) },
  };
  const texture = { version: 1, view: {}, seen: Promise.resolve() };
  const meshes = createMeshSystem({
    device, shaders: { tracked: () => ({ get: () => ({}) }), createModule: () => ({}) }, frameLayout: {}, shadowPassLayout: {}, textures: { resolve: () => texture }, resources: { version: () => 1, get: () => ({}) }, reportError: (m: string) => { throw new Error(m); },
  } as unknown as Parameters<typeof createMeshSystem>[0]);
  const flat = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), tangents: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), uvs: new Float32Array(6), indices: new Uint32Array([0, 1, 2]), groups: [{ material: 0, start: 0, count: 3 }], bounds: { min: [0, 0, 0] as [number, number, number], max: [1, 1, 0] as [number, number, number] } };
  const model = meshes.createModel({ name: 'triangle', lods: [flat], materials: [{ name: 'paint', baseColor: [1, 1, 1], metallic: 0, roughness: 1 }] } as unknown as Parameters<typeof meshes.createModel>[0]);
  const batch = meshes.createBatch('test');
  const { proj, projUnjittered } = buildProjection(0.8, 1280, 720, [0, 0]);
  batch.begin({ view: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj, projUnjittered, renderSize: [1280, 720], camera: {} } as unknown as FrameContext);
  for (const look of looks) batch.add(model, { originRelCam: v3.new(0, 0, -5), q: quat.identity(), bodyFixed: false, ...look } as MeshInstance);
  batch.finish();
  const long = rows.length / looks.length;
  return looks.map((_, i) => rows.slice(i * long, (i + 1) * long));
}

describe('an instance', () => {
  it('has all of the sky unless it is said to have less', () => {
    const [plain, whole, dark] = written([{}, { sky: 1 }, { sky: 0.125 }]);
    expect(plain!.length).toBeGreaterThan(0);
    expect(plain).toEqual(whole);
    const other = dark!.flatMap((x, i) => (x === plain![i] ? [] : [[plain![i], x]]));
    expect(other).toEqual([[1, 0.125]]);
  });
});
