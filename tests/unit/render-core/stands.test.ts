/** What stands is drawn by every pass as if it were placed anew in each picture, wherever one looks from and whatever comes and goes. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { FrameContext, ShadowCascadeView } from '@/core/contracts/render';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { buildProjection } from '@/render/core/frame/math';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { createMeshSystem, INSTANCE_FLOATS, INSTANCE_PLACE, PLACE_FLOATS, type InstanceLook, type ModelHandle } from '@/render/core/mesh/meshSystem';
import { COARSE, FINE, SEEN, type Stand } from '@/render/core/mesh/stands';
import { rowsMul } from '@/render/vehicle/instancePose';

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUColorWrite']) g[name] ??= new Proxy({}, { get: () => 1 });
});

interface Buffer { data: ArrayBuffer }
type Entries = { binding: number; resource: { buffer: Buffer } }[];

/** A mesh system on a card that keeps what it is sent, and the drawing of a pass told piece by piece. */
function card() {
  const sent = { bytes: 0 };
  const device = {
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: ({ entries }: { entries: Entries }) => entries, createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBuffer: ({ size }: { size: number }) => ({ data: new ArrayBuffer(size), destroy() {} }),
    pushErrorScope() {}, popErrorScope: () => Promise.resolve(null),
    queue: {
      writeTexture() {},
      writeBuffer({ data }: Buffer, at: number, from: Float32Array, first = 0, count = from.length) {
        const size = from.BYTES_PER_ELEMENT;
        new Uint8Array(data).set(new Uint8Array(from.buffer, from.byteOffset + first * size, count * size), at);
        sent.bytes += count * size;
      },
    },
  };
  const pipeline = { back: {}, none: {}, mark: {} };
  const meshes = createMeshSystem({
    device, shaders: { tracked: () => ({ get: () => pipeline }), createModule: () => ({}) }, frameLayout: {}, shadowPassLayout: {}, textures: { resolve: () => ({ version: 1, view: {}, seen: Promise.resolve() }) },
    resources: { version: () => 1, get: () => ({}) }, reportError: (m: string) => { throw new Error(m); },
  } as unknown as Parameters<typeof createMeshSystem>[0]);
  /** A plate of `n` triangles, by which it is told in a pass. */
  const plate = (n: number, size: number): ModelHandle => {
    const flat = { positions: new Float32Array(9 * n), normals: new Float32Array(9 * n), tangents: new Float32Array(12 * n), uvs: new Float32Array(6 * n), indices: new Uint32Array(3 * n), groups: [{ material: 0, start: 0, count: 3 * n }], bounds: { min: [0, 0, 0], max: [size, size, size] } };
    return meshes.createModel({ name: `plate${n}`, lods: [flat], materials: [{ name: 'paint', baseColor: [1, 1, 1], metallic: 0, roughness: 1 }] } as unknown as Parameters<typeof meshes.createModel>[0]);
  };
  /** Each piece a pass draws: which plate and where; to the eye also where it was a picture ago, how much of it is there and its colour. */
  const drawnBy = (draw: (pass: GPURenderPassEncoder) => void, seen: boolean): string[] => {
    const out: string[] = [];
    let group: Entries | null = null;
    draw({
      setPipeline() {}, setVertexBuffer() {}, setIndexBuffer() {},
      setBindGroup: (_slot: number, g: Entries) => void (Array.isArray(g) && g[3]?.resource.buffer && (group = g)),
      drawIndexed(count: number, n: number, _start: number, _base: number, first: number) {
        const of = (binding: number): ArrayBuffer => group!.find((e) => e.binding === binding)!.resource.buffer.data;
        const rows = new Float32Array(of(0));
        const places = new Float32Array(of(3));
        const list = new Uint32Array(of(4));
        const fades = new Float32Array(of(4));
        for (let k = first; k < first + n; k++) {
          const i = list[2 * k]! * INSTANCE_FLOATS;
          const p = rows[i + INSTANCE_PLACE]! * PLACE_FLOATS;
          const at = [0, 12].map((then) => [0, 4, 8].map((r) => {
            const P = places.subarray(p + then + r, p + then + r + 4);
            return (P[0]! * rows[i + then + 3]! + P[1]! * rows[i + then + 7]! + P[2]! * rows[i + then + 11]! + P[3]!).toFixed(2);
          }).join(' '));
          out.push(`${count / 3}: ${at[0]}${seen ? ` from ${at[1]}, ${fades[2 * k + 1]!.toFixed(3)}, painted ${rows[i + 32]!.toFixed(2)}` : ''}`);
        }
      },
    } as unknown as GPURenderPassEncoder);
    return out.sort();
  };
  return { meshes, plate, drawnBy, sent };
}

const turned = (by: number): Quat => quat.fromAxisAngle(v3.normalize({ x: 0.2, y: 1, z: 0.1 * by }), by);
/** Numbers that look like chance and are the same in every run. */
const chance = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

interface House { at: Vec3; q: Quat; pieces: { model: number; p: Vec3; q: Quat; fade: number; red: number; moved: number }[]; stand: Stand | null; kept: number }

/** A street of houses on a card: every picture is drawn from what is kept and from pieces that are placed anew, and told both ways. */
function street(count: number) {
  const { meshes, plate, drawnBy, sent } = card();
  const models = Array.from({ length: 6 }, (_, i) => plate(i + 1, [0.05, 0.4, 1, 2, 4, 9][i]!));
  const any = chance(7);
  const build = (pieces = 3 + Math.floor(9 * any())): House => ({
    at: { x: 160 * any() - 80, y: 6 * any() - 3, z: -140 * any() + 30 }, q: turned(6 * any()), stand: null, kept: -1,
    pieces: Array.from({ length: pieces }, () => ({ model: Math.floor(6 * any()), p: { x: 9 * any() - 4, y: 4 * any(), z: 9 * any() - 4 }, q: turned(6 * any()), fade: any() < 0.8 ? 1 : any(), red: any(), moved: 0 })),
  });
  const houses = Array.from({ length: count }, () => build());
  const stands = meshes.createStands('kept');
  const batches = ['seen', 'fine', 'coarse'].map((label) => meshes.createBatch(label));
  let index = 0;
  let eye = v3.zero();
  /** The picture from there; `after`: so many others were drawn since the last one. */
  const picture = (to: Vec3, after = 0): { kept: string[]; anew: string[] }[] => {
    index += 1 + after;
    const was = eye;
    eye = to;
    const { proj, projUnjittered } = buildProjection(0.8, 1280, 720, [0, 0]);
    const frame = { frameIndex: index, view: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj, projUnjittered, renderSize: [1280, 720], camera: {} } as unknown as FrameContext;
    stands.begin(frame);
    for (const b of batches) b.begin(frame);
    for (const h of houses) {
      const [now, then, own, rows, before] = Array.from({ length: 5 }, () => new Float64Array(12)) as [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array];
      instanceRows(now, v3.sub(h.at, eye), h.q, 1, 1, 1);
      instanceRows(then, v3.sub(h.at, was), h.q, 1, 1, 1);
      const list = !h.stand || h.stand.gone || h.kept !== h.pieces.length;
      if (list) {
        if (!h.stand || h.stand.gone) h.stand = stands.stand();
        h.stand.clear();
        h.kept = h.pieces.length;
      }
      h.pieces.forEach((piece, i) => {
        const tint = [piece.red, 1, 1, 0] as const;
        instanceRows(own, piece.p, piece.q, 1, 1, 1);
        const model = models[piece.model]!;
        if (list) {
          h.stand!.put(i, own, own, { tint });
          for (const layer of [SEEN, FINE, COARSE] as const) h.stand!.draw(layer, model, i, 1, layer === SEEN ? piece.fade : 1, piece.moved);
        }
        rowsMul(rows, now, own);
        rowsMul(before, then, own);
        const look: InstanceLook = { bodyFixed: piece.moved === 0, moved: piece.moved, tint };
        batches[SEEN]!.addRows(model, rows, before, 1, { ...look, fade: piece.fade, castShadow: false });
        for (const layer of [FINE, COARSE]) batches[layer]!.addRows(model, rows, before, 1, { ...look, casterOnly: true });
      });
      h.stand!.show(now, then, 0);
    }
    for (const b of [stands, ...batches]) b.finish();
    const lamp = buildProjection(0.9, 512, 512, [0, 0]).projUnjittered;
    const both = (kept: (pass: GPURenderPassEncoder) => void, anew: (pass: GPURenderPassEncoder) => void, seen = false) => ({ kept: drawnBy(kept, seen), anew: drawnBy(anew, seen) });
    const sun = (half: number, texelSize: number, everyFrame: boolean, layer: typeof FINE | typeof COARSE) => {
      const s = 1 / half;
      const view = { viewProj: Float64Array.from([s, 0, 0, 0, 0, 0, 0.005, 0, 0, -s, 0, 0, 0.1, 0, 0.5, 1]), texelSize, everyFrame } as unknown as ShadowCascadeView;
      return both((pass) => stands.drawShadow(pass, view, layer), (pass) => batches[layer]!.drawShadow(pass, view));
    };
    return [
      both((pass) => stands.drawGBuffer(pass), (pass) => batches[SEEN]!.drawGBuffer(pass), true),
      sun(20, 0.03, true, FINE), sun(70, 0.3, false, COARSE), sun(300, 1.6, false, COARSE),
      both((pass) => stands.drawSpotShadow(pass, lamp, index), (pass) => { for (const layer of [FINE, COARSE]) batches[layer]!.drawSpotShadow(pass, lamp, index); }),
    ];
  };
  return { houses, build, picture, sent, stands };
}

describe('what stands', () => {
  it('is in every pass what it would be if it were placed anew, as one walks past it and as houses are built, changed and taken down', () => {
    const s = street(40);
    for (let k = 0; k < 60; k++) {
      if (k % 7 === 3) s.houses.splice(k % s.houses.length, 1);
      if (k % 5 === 2) s.houses.push(s.build(k % 10 === 2 ? 60 : 4));
      if (k % 4 === 1) s.houses[k % s.houses.length]!.pieces.push({ ...s.houses[0]!.pieces[0]!, red: 0.5, moved: k % 8 === 1 ? 3 : 0 });
      const passes = s.picture({ x: 0.4 * k, y: 1, z: -0.7 * k });
      for (const [i, { kept, anew }] of passes.entries()) {
        expect(kept, `pass ${i} of picture ${k}`).toEqual(anew);
        if (k < 30) expect(kept.length, `pass ${i} of picture ${k}`).toBeGreaterThan(0);
      }
    }
  });

  it('comes back whole after it was out of the picture for a long time and others were built in its place', () => {
    const s = street(40);
    s.picture(v3.zero());
    const first = s.houses.slice(0, 30);
    for (let round = 0; round < 6; round++) {
      s.houses.splice(0, 30);
      for (let k = 0; k < 3; k++) s.picture(v3.zero(), 400);
      s.houses.push(...(round % 2 === 1 ? first : Array.from({ length: 30 }, () => s.build())));
      for (const { kept, anew } of s.picture({ x: round, y: 0, z: 0 })) expect(kept).toEqual(anew);
    }
  });
});
