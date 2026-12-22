/**
 * THE CABIN'S UPLOAD UNDER A BUDGET A STEP, IN COUNTS. The Kestrel's cabin as the worker
 * builds it, written by the feature's own upload (feature.ts `uploadModel`) to a device that only records: per
 * step (one `next()`, one frame) the bytes handed over (buffer writes; four bytes a texel of a band of the painted
 * atlas) and the atlas's rows copied. No step hands over more than UPLOAD_STEP_BYTES or copies more than
 * ATLAS_BAND_ROWS rows; the account the feature reports is what the device received; the buffers hold the bytes of
 * the arrays, every one whole; the bands cover the atlas once, top to bottom, at the same place in source and
 * texture; the mips follow the last band and the painted image is closed by then; the bake dispatches each detail
 * level once, after every vertex is written. (Until cockpit-24 the first step wrote 21 MB, and the atlas was
 * painted on the main thread in one step and copied whole in the next: printed below.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(globalThis, {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  });
});

import type { RenderContext } from '@/core/contracts/render';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import type { CockpitModel } from '@/render/cockpit/build';
import { buildCabin, cabinModel, type CabinBuild } from '@/render/cockpit/cabinBuild';
import { ATLAS_HEIGHT, ATLAS_WIDTH } from '@/render/cockpit/cabin/context';
import { uploadModel } from '@/render/cockpit/feature';
import { loadCockpitLayout } from '@/render/cockpit/layout';
import { BAKE_RAYS_PER_PART, BAKE_VERTICES_PER_STEP, bakeParts, occlusionSources } from '@/render/cockpit/occlusion';
import { ATLAS_BAND_ROWS, PAINTED_TEXEL_BYTES, UPLOAD_STEP_BYTES, UploadAccount, type UploadStep } from '@/render/cockpit/upload';
import { testDefs } from './helpers';

interface FakeBuffer {
  label: string;
  size: number;
  bytes: Uint8Array;
  destroy(): void;
}

/** What the device received, step by step. */
interface Received {
  writes: { step: number; label: string; offset: number; size: number }[];
  copies: { step: number; srcY: number; dstY: number; width: number; rows: number; texture: string }[];
  dispatches: { step: number; label: string; workgroups: number }[];
  mips: { step: number; texture: string }[];
  closedAt: number | null;
}

let model: CockpitModel;
let build: CabinBuild;
let steps: UploadStep[];
let got: Received;
let buffers: Map<string, FakeBuffer>;

beforeAll(async () => {
  const defs = await testDefs();
  const { layout, mould } = loadCockpitLayout(defs, 'kestrel');
  build = buildCabin({ layoutId: 'kestrel', layout, mould });
  model = cabinModel(build, layout, mould);

  let step = 0;
  got = { writes: [], copies: [], dispatches: [], mips: [], closedAt: null };
  buffers = new Map();
  const device = {
    createBuffer(d: { label: string; size: number }): FakeBuffer {
      const b = { label: d.label, size: d.size, bytes: new Uint8Array(d.size), destroy() {} };
      buffers.set(d.label, b);
      return b;
    },
    createBindGroup: (d: { label?: string }) => ({ label: d.label ?? '' }),
    createBindGroupLayout: (d: { label?: string }) => ({ label: d.label ?? '' }),
    createCommandEncoder: (d: { label?: string }) => ({
      beginComputePass: () => ({
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups(n: number) {
          got.dispatches.push({ step, label: d.label ?? '', workgroups: n });
        },
        end() {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(b: FakeBuffer, offset: number, data: ArrayBufferView, dataOffset = 0, size?: number) {
        const src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const n = size ?? src.byteLength - dataOffset;
        b.bytes.set(src.subarray(dataOffset, dataOffset + n), offset);
        got.writes.push({ step, label: b.label, offset, size: n });
      },
      copyExternalImageToTexture(src: { origin?: [number, number] }, dst: { texture: { label: string }; origin?: [number, number] }, size: [number, number]) {
        got.copies.push({ step, srcY: src.origin?.[1] ?? 0, dstY: dst.origin?.[1] ?? 0, width: size[0], rows: size[1], texture: dst.texture.label });
      },
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  };
  const ctx = { device } as unknown as RenderContext;
  registerCore(ctx, {
    createTextureChecked: (d: GPUTextureDescriptor) => ({ label: d.label, width: (d.size as number[])[0], height: (d.size as number[])[1], format: d.format, destroy() {} }),
    mips: { generate: (t: { label: string }) => got.mips.push({ step, texture: t.label }) },
    reportError: (m: string) => {
      throw new Error(m);
    },
  } as unknown as CoreApi);

  const manifest = JSON.parse(fs.readFileSync(path.resolve('public/assets/cockpit/detail.json'), 'utf8')) as { layers: { name: string; tile: number }[] };
  const layers: Record<string, { index: number; tile: number }> = {};
  manifest.layers.forEach((l, index) => (layers[l.name] = { index, tile: l.tile }));
  const detail = { n: {}, m: {}, layers };
  const maps = { group: () => ({}) };
  const bake = { pipeline: { get: () => ({}) }, layout: {} };
  const painted = {
    width: ATLAS_WIDTH,
    height: ATLAS_HEIGHT,
    close() {
      got.closedAt ??= step;
    },
  } as unknown as ImageBitmap;

  const acct = new UploadAccount();
  type Args = Parameters<typeof uploadModel>;
  const gen = uploadModel(ctx, model, build, painted, detail as unknown as Args[4], maps as unknown as Args[5], maps as unknown as Args[6], bake as unknown as Args[7], [], acct);
  steps = [];
  for (;;) {
    const r = gen.next();
    steps.push(acct.close(0));
    if (r.done) break;
    step++;
    if (step > 10_000) throw new Error('the upload does not end');
  }
});

describe("the cabin's upload, a step a frame under its budget (cockpit-24)", () => {
  it('no step hands the GPU process more than UPLOAD_STEP_BYTES or copies more than ATLAS_BAND_ROWS rows of the atlas; the account is what the device received', () => {
    const received = steps.map((_, i) => got.writes.filter((w) => w.step === i).reduce((s, w) => s + w.size, 0) + got.copies.filter((c) => c.step === i).reduce((s, c) => s + c.width * c.rows * PAINTED_TEXEL_BYTES, 0));
    const rows = steps.map((_, i) => got.copies.filter((c) => c.step === i).reduce((s, c) => s + c.rows, 0));
    expect(steps.map((s) => s.bytes), 'the account of each step').toEqual(received);
    expect(steps.map((s) => s.rows)).toEqual(rows);
    const largest = steps.reduce((a, s) => (s.bytes > a.bytes ? s : a));
    const mostRows = Math.max(...rows);
    for (const s of steps) expect(s.bytes, s.step).toBeLessThanOrEqual(UPLOAD_STEP_BYTES);
    expect(mostRows).toBeLessThanOrEqual(ATLAS_BAND_ROWS);
    for (const s of steps) expect(s.step, 'every step says what it did').not.toBe('');
    const total = received.reduce((a, b) => a + b, 0);
    console.log(
      `[cockpit-24] the Kestrel's upload: ${steps.length} steps, ${(total / 2 ** 20).toFixed(1)} MiB handed over; the largest step ${largest.bytes} bytes (${largest.step}); the most rows of the atlas in one step ${mostRows}. ` +
        `Before cockpit-24: the first step wrote ${model.mesh.vertices.byteLength + model.mesh.indices.byteLength} bytes (vertices ${model.mesh.vertices.byteLength}, indices ${model.mesh.indices.byteLength}); the bake's step ${['lod0', 'lod1', 'lod2'].map((l) => { const b = l === 'lod0' ? model.bvh : l === 'lod1' ? build.bvhLod1 : build.bvhLod2; return b.nodes.byteLength + b.tris.byteLength; }).reduce((a, b) => a + b, 0)} bytes of BVHs; the atlas ${ATLAS_HEIGHT} rows (${ATLAS_WIDTH * ATLAS_HEIGHT * PAINTED_TEXEL_BYTES} bytes of the painted canvas) in one step, painted on the main thread the step before`,
    );
    console.log(`[cockpit-24] the steps: ${steps.map((s, i) => `${i + 1} ${s.step} (${s.bytes} B${s.rows ? `, ${s.rows} rows` : ''})`).join('; ')}`);
  });

  it('every buffer holds the bytes of its array, whole', () => {
    const holds = (label: string, data: ArrayBufferLike | ArrayBufferView): void => {
      const b = buffers.get(label);
      expect(b, label).toBeDefined();
      const src = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      expect(Buffer.from(b!.bytes.subarray(0, src.byteLength)).equals(Buffer.from(src)), label).toBe(true);
      // Written once, every byte: the slices are disjoint and cover the array.
      const ws = got.writes.filter((w) => w.label === label).sort((x, y) => x.offset - y.offset);
      let at = 0;
      for (const w of ws) {
        expect(w.offset, `${label}: the slices follow each other`).toBe(at);
        at += w.size;
      }
      expect(at, `${label}: every byte written once`).toBe(src.byteLength);
    };
    holds('cockpit.kestrel.vertices', model.mesh.vertices);
    holds('cockpit.kestrel.indices', model.mesh.indices);
    holds('cockpit.occlusionBake.nodes.lod0', model.bvh.nodes);
    holds('cockpit.occlusionBake.tris.lod0', model.bvh.tris);
    holds('cockpit.occlusionBake.nodes.lod1', build.bvhLod1.nodes);
    holds('cockpit.occlusionBake.tris.lod1', build.bvhLod1.tris);
    holds('cockpit.occlusionBake.nodes.lod2', build.bvhLod2.nodes);
    holds('cockpit.occlusionBake.tris.lod2', build.bvhLod2.tris);
  });

  it("the bands cover the atlas once, top to bottom, at the same place in the painted image and the texture; the mips after the last band, the image closed by then", () => {
    const bands = got.copies;
    expect(bands.every((c) => c.texture === 'cockpit.kestrel.labels' && c.width === ATLAS_WIDTH && c.srcY === c.dstY)).toBe(true);
    let y = 0;
    for (const c of bands) {
      expect(c.srcY).toBe(y);
      y += c.rows;
    }
    expect(y).toBe(ATLAS_HEIGHT);
    expect(new Set(bands.map((c) => c.step)).size, 'a band a step').toBe(bands.length);
    expect(got.mips).toHaveLength(1);
    expect(got.mips[0]!.texture).toBe('cockpit.kestrel.labels');
    const lastBand = Math.max(...bands.map((c) => c.step));
    expect(got.mips[0]!.step).toBeGreaterThan(lastBand);
    expect(got.closedAt).not.toBeNull();
    expect(got.closedAt!).toBeGreaterThan(lastBand);
    expect(got.closedAt!).toBeLessThanOrEqual(got.mips[0]!.step);
  });

  it("the bake covers each detail level's vertices once, at most BAKE_VERTICES_PER_STEP a dispatch and a dispatch a step, after every vertex is written and with its BVH whole", () => {
    const lastVertexWrite = Math.max(...got.writes.filter((w) => w.label === 'cockpit.kestrel.vertices').map((w) => w.step));
    expect(new Set(got.dispatches.map((d) => d.step)).size, 'a dispatch a step').toBe(got.dispatches.length);
    const parts = bakeParts(model, occlusionSources(model));
    // Every part a run of at most BAKE_RAYS_PER_PART rays; a source's runs cover its rays once, in order.
    for (const p of parts) expect(p.count).toBeLessThanOrEqual(BAKE_RAYS_PER_PART);
    for (const key of new Set(parts.map((p) => `${p.what}.${p.which}`))) {
      const runs = parts.filter((p) => `${p.what}.${p.which}` === key);
      runs.forEach((p, i) => expect(p.first).toBe(i === 0 ? 0 : runs[i - 1]!.first + runs[i - 1]!.count));
      const t = model.layout.transport;
      expect(runs[runs.length - 1]!.first + runs[runs.length - 1]!.count).toBe(runs[0]!.what === 0 ? t.aoRays : t.sourceRays);
    }
    for (const lod of ['lod0', 'lod1', 'lod2']) {
      const r = model.mesh.vertexRanges[lod]!;
      const ds = got.dispatches.filter((d) => d.label === `cockpit.occlusionBake.${lod}`);
      // Each dispatch's parameters, in the order they were made: its vertices (words 0 and 1) and its part (12 to 15).
      const params = [...buffers.values()]
        .filter((b) => b.label.startsWith(`cockpit.occlusionBake.params.${lod}.`))
        .map((b) => {
          const u = new Uint32Array(b.bytes.buffer, 0, 16);
          return { first: u[0]!, count: u[1]!, part: { what: u[12]!, which: u[13]!, first: u[14]!, count: u[15]! } };
        });
      expect(params.length, `${lod}: a dispatch for every part of every run of vertices`).toBe(ds.length);
      let at = r.start;
      for (let k = 0; k < params.length; k += parts.length) {
        const run = params.slice(k, k + parts.length);
        expect(run.every((p) => p.first === at && p.count === run[0]!.count), `${lod}: the parts of one run of vertices`).toBe(true);
        expect(run.map((p) => p.part), `${lod}: the parts in their order`).toEqual(parts);
        expect(run[0]!.count).toBeLessThanOrEqual(BAKE_VERTICES_PER_STEP);
        at += run[0]!.count;
      }
      expect(at, `${lod}: every vertex baked once`).toBe(r.start + r.count);
      expect(ds.map((d) => d.workgroups)).toEqual(params.map((p) => Math.ceil(p.count / 64)));
      const lastBvh = Math.max(...got.writes.filter((w) => w.label === `cockpit.occlusionBake.nodes.${lod}` || w.label === `cockpit.occlusionBake.tris.${lod}`).map((w) => w.step));
      for (const d of ds) {
        expect(d.step).toBeGreaterThanOrEqual(lastVertexWrite);
        expect(d.step, `${lod}: dispatched after its BVH is written`).toBeGreaterThanOrEqual(lastBvh);
      }
    }
  });
});
