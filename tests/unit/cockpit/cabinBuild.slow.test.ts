/**
 * The cabin built off the main thread (src/render/cockpit/cabinBuild.ts, cabinWorker.ts; cold-start, the lead's
 * conditions of 2026-12-03): what crosses from the worker is THE SAME BYTES as the interior built on the spot,
 * and every array of it is handed over, none copied.
 *
 * The worker runs `buildCabin` and posts its result with `cabinTransfer` as the transfer list; the page puts the
 * definitions back with `cabinModel`. Here the same three run in one process and the message crosses a
 * structured clone with the same transfer list - what `postMessage` does to it.
 */
import { describe, expect, it } from 'vitest';
import { buildCockpitModel, meshBvh } from '@/render/cockpit/build';
import { buildCabin, cabinModel, cabinTransfer, type CabinBuild } from '@/render/cockpit/cabinBuild';
import { buildChunks } from '@/render/cockpit/chunks';
import { cockpitLayouts, loadCockpitLayout } from '@/render/cockpit/layout';
import { testDefs } from './helpers';

const same = (a: ArrayBufferLike, b: ArrayBufferLike): boolean => Buffer.from(a as ArrayBuffer).equals(Buffer.from(b as ArrayBuffer));

/** Every ArrayBuffer reachable in a value (through objects, arrays and typed arrays). */
function buffersOf(value: unknown, out = new Set<ArrayBufferLike>()): Set<ArrayBufferLike> {
  if (value instanceof ArrayBuffer) out.add(value);
  else if (ArrayBuffer.isView(value)) out.add(value.buffer);
  else if (Array.isArray(value)) for (const v of value) buffersOf(v, out);
  else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) buffersOf(v, out);
  return out;
}

describe('a cabin built in the worker', () => {
  it('is, byte for byte and field for field, the interior built on the spot - for every layout of the library', async () => {
    const defs = await testDefs();
    const ids = Object.keys(cockpitLayouts(defs));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const direct = buildCockpitModel(defs, id);
      const { layout, mould } = loadCockpitLayout(defs, id);
      // The worker's side, then the message as it crosses.
      const built = buildCabin({ layoutId: id, layout: structuredClone(layout), mould: structuredClone(mould) });
      const crossed: CabinBuild = structuredClone(built, { transfer: cabinTransfer(built) });
      const model = cabinModel(crossed, layout, mould);

      // The vertex and index buffers, the assemblies, the three BVHs.
      expect(model.mesh.vertexCount).toBe(direct.mesh.vertexCount);
      expect(model.mesh.vertices.byteLength).toBe(direct.mesh.vertices.byteLength);
      expect(same(model.mesh.vertices, direct.mesh.vertices), 'the vertex buffer').toBe(true);
      expect(model.mesh.indices.length).toBe(direct.mesh.indices.length);
      expect(same(model.mesh.indices.buffer, direct.mesh.indices.buffer), 'the index buffer').toBe(true);
      expect(same(model.mesh.vertexGroup.buffer, direct.mesh.vertexGroup.buffer), 'the assembly of every vertex').toBe(true);
      expect(same(model.bvh.nodes, direct.bvh.nodes) && same(model.bvh.tris.buffer, direct.bvh.tris.buffer), "the full level's BVH").toBe(true);
      for (const [lod, bvh] of [['lod1', crossed.bvhLod1], ['lod2', crossed.bvhLod2]] as const) {
        const here = meshBvh(direct.mesh, lod);
        expect(bvh.nodeCount).toBe(here.nodeCount);
        expect(bvh.triCount).toBe(here.triCount);
        expect(same(bvh.nodes, here.nodes) && same(bvh.tris.buffer, here.tris.buffer), `the BVH of ${lod}`).toBe(true);
      }
      // Everything else of the interior (a region's opening carries its outline as a function: the page finds
      // the opening again in its mould line - the same numbers, the same outline), and the chunks.
      const opening = (o: (typeof direct.regions)[number]['opening']): unknown => ({ ...o, outline: o.outline(64) });
      const plain = (m: typeof direct): unknown => ({ ...m, mesh: { ...m.mesh, vertices: null, indices: null, vertexGroup: null }, bvh: { nodeCount: m.bvh.nodeCount, triCount: m.bvh.triCount }, regions: m.regions.map((r) => ({ ...r, opening: opening(r.opening) })) });
      expect(direct.regions.length).toBeGreaterThan(0);
      expect(plain(model)).toEqual(plain(direct));
      expect(model.layout).toBe(layout);
      expect(model.mould).toBe(mould);
      expect(crossed.chunks).toEqual(buildChunks(direct));
      expect(crossed.chunks.reduce((n, c) => n + c.count, 0)).toBe(direct.mesh.ranges.lod0!.count);
    }
  }, 120_000);

  it('hands every array over: nothing of the message is copied, and the worker keeps none of it', async () => {
    const defs = await testDefs();
    const id = Object.keys(cockpitLayouts(defs))[0]!;
    const { layout, mould } = loadCockpitLayout(defs, id);
    const built = buildCabin({ layoutId: id, layout, mould });
    const transfer = cabinTransfer(built);
    // Every buffer of the message is in the transfer list, once.
    const all = buffersOf(built);
    expect(new Set(transfer).size).toBe(transfer.length);
    expect([...all].filter((b) => !transfer.includes(b as ArrayBuffer))).toEqual([]);
    const bytes = transfer.reduce((n, b) => n + b.byteLength, 0);
    expect(bytes).toBeGreaterThan(built.model.mesh.vertexCount * 48);
    const crossed: CabinBuild = structuredClone(built, { transfer });
    // Moved: the sender's buffers are empty, the receiver's hold the bytes.
    expect(transfer.map((b) => b.byteLength)).toEqual(transfer.map(() => 0));
    expect(cabinTransfer(crossed).reduce((n, b) => n + b.byteLength, 0)).toBe(bytes);
  }, 120_000);
});
