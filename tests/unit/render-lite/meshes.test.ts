import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FrameContext, MeshData, ModelData, PbrMaterialDef } from '@/core/contracts/render';
import { quat, v3 } from '@/core/math';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { boxMesh } from '@/render/core/mesh/primitives';
import { LiteMemory } from '@/render/lite/memory';
import { INSTANCE_FLOATS, LiteMeshes, packMesh } from '@/render/lite/meshes';
import { MaterialMaps, type MipMaker } from '@/render/lite/textures';

beforeAll(() => {
  vi.stubGlobal('GPUBufferUsage', { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 });
  vi.stubGlobal('GPUTextureUsage', { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 });
});
afterAll(() => vi.unstubAllGlobals());

const paint: PbrMaterialDef = { name: 'paint', shading: 'standard', baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 0.5 };
const foam: PbrMaterialDef = { ...paint, name: 'foam', textures: { baseColor: 'foam.webp' } };

/** The meshes on a device that keeps what is written into it. */
function meshes(): { lite: LiteMeshes; places(): Float32Array; said: string[] } {
  const written = new Map<string, Float32Array>();
  const make = (d: { label?: string }): object => ({ label: d.label, destroy: () => undefined });
  const said: string[] = [];
  const queue = { writeBuffer: (b: { label: string }, _at: number, data: Float32Array) => void written.set(b.label, data) };
  const memory = new LiteMemory({ createBuffer: make, createTexture: make, queue } as unknown as GPUDevice, (m) => said.push(m));
  const maps = new MaterialMaps(memory, {} as MipMaker, '/assets', (m) => said.push(m));
  return { lite: new LiteMeshes(memory, maps, () => 0, (m) => said.push(m)), places: () => written.get('lite.instances')!, said };
}

describe('the craft of the lite renderer', () => {
  it('far away are as sooted and as frosted as their parts were near by', () => {
    const box = boxMesh(1, 1, 1);
    const count = box.positions.length / 3;
    // The far model of a craft says it in its vertices: here a quarter of the soot, no frost.
    const mesh: MeshData = { ...box, masks: Uint8Array.from({ length: count * 4 }, (_, i) => [0, 255, 64, 0][i % 4]!) };
    const words = new Uint16Array(packMesh(mesh, [paint], () => 0).vertices);
    for (let v = 0; v < count; v++) {
      expect(words[v * 8 + 6]! / 65535).toBeCloseTo(64 / 255, 3);
      expect(words[v * 8 + 7]).toBe(0);
    }
  });

  it('stand in the same place whether given by their pose or by their matrix', () => {
    const { lite, places } = meshes();
    const model = lite.createModel({ name: 'crate', lods: [boxMesh(2, 2, 2)], materials: [paint] } as unknown as ModelData);
    const batch = lite.createBatch('crate');
    const at = { x: 40, y: 3, z: -2 };
    const q = quat.fromAxisAngle(v3.normalize({ x: 1, y: 2, z: 3 }), 0.7);
    const rows = new Float64Array(12);
    instanceRows(rows, at, q, 2, 2, 2);
    lite.begin({ forward: { x: 1, y: 0, z: 0 }, cone: 1, scale: 1000, shadow: null }, 1);
    batch.begin({} as FrameContext);
    batch.add(model, { originRelCam: at, q, scale: 2, soot: 0.5, bodyFixed: false });
    batch.addRows(model, rows, rows, 2, { soot: 0.5, bodyFixed: false });
    batch.finish();
    lite.flush();
    const all = places();
    expect(all[3]).toBeCloseTo(40);
    expect(all.slice(INSTANCE_FLOATS, 2 * INSTANCE_FLOATS)).toEqual(all.slice(0, INSTANCE_FLOATS));
  });

  it('say when their maps are in, and do not wait for one that cannot be had', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 404 })));
    const { lite, said } = meshes();
    const model = lite.createModel({ name: 'tank', lods: [boxMesh(1, 1, 1)], materials: [foam, paint] } as unknown as ModelData);
    await model.requestTextures();
    expect(said).toHaveLength(1);
    expect(lite.isIdle()).toBe(true);
  });
});
