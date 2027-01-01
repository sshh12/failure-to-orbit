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
  it('take soot and frost where their shape says so, with a picture on them or without', () => {
    const box = boxMesh(1, 1, 1);
    const count = box.positions.length / 3;
    // A quarter of the soot and no frost: foam stays orange on a craft that stands frosted on its pad.
    const mesh: MeshData = { ...box, masks: Uint8Array.from({ length: count * 4 }, (_, i) => [0, 255, 64, 0][i % 4]!) };
    for (const material of [paint, foam]) {
      const words = new Uint16Array(packMesh(mesh, [material], () => 7).vertices);
      for (let v = 0; v < count; v++) {
        const word = words[v * 8 + 3]!;
        expect(((word >> 8) & 15) / 15).toBeCloseTo(0.25, 1);
        expect(word >> 12).toBe(0);
        expect(word & 255).toBe(7);
      }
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

  it('are drawn into the picture where they are in view and into the shadow map where they cast, and nowhere twice', () => {
    const { lite, places } = meshes();
    const model = lite.createModel({ name: 'house', lods: [boxMesh(2, 2, 2)], materials: [paint] } as unknown as ModelData);
    const batch = lite.createBatch('town');
    /** How far to the side the boxes stand that a pass draws. */
    const drawn = (draw: (pass: GPURenderPassEncoder) => void): number[] => {
      const at: number[] = [];
      draw({ setVertexBuffer() {}, setIndexBuffer() {}, setBindGroup() {}, setPipeline() {}, drawIndexed: (_n: number, n: number, _start: number, _base: number, first: number) => void at.push(...Array.from({ length: n }, (_, k) => Math.round(places()[(first + k) * INSTANCE_FLOATS + 7]!))) } as unknown as GPURenderPassEncoder);
      return at.sort((a, b) => a - b);
    };
    lite.begin({ forward: { x: 1, y: 0, z: 0 }, cone: 0.9, scale: 1000, shadow: { centre: { x: 40, y: 0, z: 0 }, radius: 50 } }, 1);
    batch.begin({} as FrameContext);
    const q = quat.identity();
    const stand = (x: number, y: number, look: object): void => batch.add(model, { originRelCam: { x, y, z: 0 }, q, scale: 1, bodyFixed: true, ...look });
    for (const casts of [true, false]) {
      // One that is seen and casts, as one place or as two; one that only is seen; one that only casts.
      stand(40, casts ? 1 : 2, { castShadow: casts });
      stand(40, casts ? 3 : 4, { castShadow: true, casterOnly: casts });
    }
    batch.finish();
    lite.flush();
    expect(drawn((pass) => batch.drawGBuffer(pass))).toEqual([1, 2, 4]);
    expect(drawn((pass) => batch.drawShadow(pass))).toEqual([1, 3, 4]);
    expect([batch.stats.triangles, batch.stats.shadowTriangles]).toEqual([36, 36]);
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
