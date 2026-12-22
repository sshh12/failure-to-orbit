/**
 * Baked occlusion of the interior, per vertex: how much of the cabin's own light reaches each vertex past the
 * interior's geometry. Computed once when the feature initialises, on the GPU (one invocation per vertex,
 * rays against the BVH of that detail level, bvh.ts), into a second vertex stream of 24 bytes:
 *
 *   byte 0       ambient occlusion: cosine-weighted hemisphere visibility within `transport.aoDistance`
 *                (the cabin's inter-reflected light, sun-patch bounce)
 *   byte 1       flood light visibility: the floods' unoccluded irradiance at the vertex that is not
 *                blocked, over all of it (they switch together with the lights)
 *   bytes 2..9   visibility of each window opening (MAX_WINDOWS slots; window order of the model)
 *   bytes 10..13 visibility of each display (MAX_DISPLAYS slots)
 *   bytes 14..15 zero
 *   bytes 16..23 visibility of each flood light on its own (MAX_FLOODS slots): every lamp casts its own
 *                shadow of the console, the couches and the frames
 *
 * Every vertex uses the same sample pattern (no per-vertex rotation): neighbouring vertices then differ only
 * by what they see, so the interpolated result is smooth instead of mottled.
 *
 * Source visibility weights each sample point by its form-factor kernel cos_r cos_e / d^2, so a source seen
 * at grazing incidence counts for little. `occlusionAt` is the same computation on the CPU (unit tests, and
 * the browser spec compares it with the GPU result).
 */
import { v3, type Vec3 } from '@/core/math';
import type { AddPipeline, Tracked } from '@/render/core';
import { bvhRay, type Bvh } from './bvh';
import type { CockpitModel } from './build';
import { MAX_DISPLAYS, MAX_FLOODS, MAX_WINDOWS } from './layout';
import { windowQuad } from './lighting';
import { VERTEX_STRIDE } from './mesh';
import { writeSliced, type UploadAccount } from './upload';

export const OCC_STRIDE = 24;
export { MAX_FLOODS };
/** Offset of the ray start along the vertex normal, and how far short of a source sample rays stop (m). */
const RAY_LIFT = 0.002;
const SOURCE_STOP = 0.012;
/** Window samples are spread over this fraction of the area-equivalent quad (inside the rounded corners). */
const WINDOW_SPREAD = 0.85;

/** A light-emitting quad: corners, unit normal facing the cabin, and its weight (floods: lumens). */
export interface OccSource {
  c: [Vec3, Vec3, Vec3, Vec3];
  n: Vec3;
  weight: number;
}

export interface OccSources {
  windows: OccSource[];
  displays: OccSource[];
  floods: OccSource[];
}

export function occlusionSources(model: CockpitModel): OccSources {
  const windows = model.windows.map((w): OccSource => {
    const q = windowQuad(w);
    const c = q.corners.map((p) => v3.lerp(q.centre, p, WINDOW_SPREAD)) as [Vec3, Vec3, Vec3, Vec3];
    return { c, n: v3.neg(q.outward), weight: 1 };
  });
  const displays = model.displays.map((d): OccSource => {
    const f = d.frame;
    const at = (a: number, b: number): Vec3 => v3.add(f.o, v3.add(v3.scale(f.x, a), v3.scale(f.y, b)));
    const hw = d.width / 2;
    const hh = d.height / 2;
    return { c: [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)], n: f.n, weight: 1 };
  });
  const floods = model.floods.map((f): OccSource => {
    const along = v3.normalize(v3.sub(f.p1, f.p0));
    const across = v3.scale(v3.normalize(v3.cross(f.n, along)), 0.018);
    return { c: [v3.sub(f.p0, across), v3.sub(f.p1, across), v3.add(f.p1, across), v3.add(f.p0, across)], n: f.n, weight: f.lumens };
  });
  if (windows.length > MAX_WINDOWS || displays.length > MAX_DISPLAYS || floods.length > MAX_FLOODS) throw new Error(`cockpit ${model.layoutId}: more windows, displays or floods than occlusion slots`);
  return { windows, displays, floods };
}

/** PCG hash (the same in occlusion WGSL). */
export function pcg(v: number): number {
  const s = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const w = Math.imul(((s >>> ((s >>> 28) + 4)) ^ s) >>> 0, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
}

/** Orthonormal basis around a unit normal (Duff et al. 2017; the same in WGSL). */
function basis(n: Vec3): [Vec3, Vec3] {
  const sign = n.z >= 0 ? 1 : -1;
  const a = -1 / (sign + n.z);
  const b = n.x * n.y * a;
  return [
    { x: 1 + sign * n.x * n.x * a, y: sign * b, z: -sign * n.x },
    { x: b, y: sign + n.y * n.y * a, z: -n.y },
  ];
}

const fract = (x: number): number => x - Math.floor(x);
/** Rotation of the sample patterns, the same at every vertex. */
const SAMPLE_ROTATION = 0.37;
const GOLDEN = 0.6180339887;

/** Point k of `count` stratified samples on a quad (bilinear), rotated by `rot`. */
function quadSample(c: [Vec3, Vec3, Vec3, Vec3], k: number, count: number, rot: number): Vec3 {
  const s = (k + 0.5) / count;
  const t = fract(k * GOLDEN + rot);
  return v3.lerp(v3.lerp(c[0], c[1], s), v3.lerp(c[3], c[2], s), t);
}

/** Visibility of a set of sources from p (normal n): sum of unblocked kernel weights over the total. */
function sourceVisibility(bvh: Bvh, p: Vec3, n: Vec3, sources: OccSource[], rays: number, rot: number): number {
  let total = 0;
  let seen = 0;
  const o = v3.addScaled(p, n, RAY_LIFT);
  for (const src of sources) {
    for (let k = 0; k < rays; k++) {
      const q = quadSample(src.c, k, rays, rot);
      const d = v3.sub(q, o);
      const dist = v3.len(d);
      if (dist < 1e-4) continue;
      const dir = v3.scale(d, 1 / dist);
      const w = Math.max(0, v3.dot(n, dir)) * Math.max(0, -v3.dot(src.n, dir)) * src.weight / (dist * dist);
      if (w <= 0) continue;
      total += w;
      if (!bvhRay(bvh, o, dir, 0, dist - SOURCE_STOP, true)) seen += w;
    }
  }
  return total > 0 ? seen / total : 1;
}

export interface VertexOcclusion {
  ao: number;
  flood: number;
  windows: number[];
  displays: number[];
  /** Each flood light on its own. */
  floods: number[];
}

/** The bake of one vertex on the CPU (position p, unit normal n, vertex index for the sample rotation). */
export function occlusionAt(model: CockpitModel, bvh: Bvh, sources: OccSources, p: Vec3, n: Vec3, index: number): VertexOcclusion {
  const t = model.layout.transport;
  void index;
  const rot = SAMPLE_ROTATION;
  const [tx, ty] = basis(n);
  const o = v3.addScaled(p, n, RAY_LIFT);
  let open = 0;
  for (let k = 0; k < t.aoRays; k++) {
    const u1 = (k + 0.5) / t.aoRays;
    const phi = 2 * Math.PI * fract(k * GOLDEN + rot);
    const r = Math.sqrt(u1);
    const dir = v3.add(v3.add(v3.scale(tx, r * Math.cos(phi)), v3.scale(ty, r * Math.sin(phi))), v3.scale(n, Math.sqrt(1 - u1)));
    if (!bvhRay(bvh, o, dir, 0, t.aoDistance, true)) open++;
  }
  return {
    ao: open / t.aoRays,
    flood: sourceVisibility(bvh, p, n, sources.floods, t.sourceRays, rot),
    windows: sources.windows.map((w) => sourceVisibility(bvh, p, n, [w], t.sourceRays, rot)),
    displays: sources.displays.map((d) => sourceVisibility(bvh, p, n, [d], t.sourceRays, rot)),
    floods: sources.floods.map((f) => sourceVisibility(bvh, p, n, [f], t.sourceRays, rot)),
  };
}

/** Position and unit normal of mesh vertex i as the GPU bake reads them (float32 position, snorm16 normal). */
export function bakeVertex(model: CockpitModel, i: number): { p: Vec3; n: Vec3 } {
  const f32 = new Float32Array(model.mesh.vertices, i * VERTEX_STRIDE, 3);
  const i16 = new Int16Array(model.mesh.vertices, i * VERTEX_STRIDE + 12, 3);
  const sn = (x: number): number => Math.max(-1, x / 32767);
  return { p: { x: f32[0]!, y: f32[1]!, z: f32[2]! }, n: v3.normalize({ x: sn(i16[0]!), y: sn(i16[1]!), z: sn(i16[2]!) }) };
}

/** Unpacked bytes of one vertex's occlusion record (as the shader reads them). */
export function unpackOcclusion(words: Uint32Array, vertex: number, windows: number, displays: number, floods = 0): VertexOcclusion {
  const byte = (k: number): number => ((words[vertex * (OCC_STRIDE / 4) + (k >> 2)]! >>> ((k & 3) * 8)) & 255) / 255;
  return {
    ao: byte(0),
    flood: byte(1),
    windows: Array.from({ length: windows }, (_, i) => byte(2 + i)),
    displays: Array.from({ length: displays }, (_, i) => byte(2 + MAX_WINDOWS + i)),
    floods: Array.from({ length: floods }, (_, i) => byte(16 + i)),
  };
}

/** Sources in the bake's uniform: 20 quads of 5 vec4 (corners, normal + weight). */
const QUAD_FLOATS = 20;
const PARAM_HEADER_FLOATS = 16;
export const BAKE_PARAM_FLOATS = PARAM_HEADER_FLOATS + (MAX_WINDOWS + MAX_DISPLAYS + MAX_FLOODS) * QUAD_FLOATS;
/** Floats of the bake's scratch a vertex (the shader's `scratch`: open AO rays, a source's sums, the floods' sum). */
const SCRATCH_FLOATS = 5;

/** A part of the bake: 0 AO, 1 a window, 2 a display, 3 a flood; which; its rays [first, first + count). */
export interface BakePart {
  what: 0 | 1 | 2 | 3;
  which: number;
  first: number;
  count: number;
}

/**
 * The parts of a vertex's bake, in the order they run: the AO rays, then every window, display and flood, each
 * in runs of at most `raysPerPart` rays (a part's GPU time is a run of rays for every vertex of a dispatch; one
 * pass of every ray of every vertex of the full level held the display 383 ms).
 */
export function bakeParts(model: CockpitModel, sources: OccSources, raysPerPart = BAKE_RAYS_PER_PART): BakePart[] {
  const t = model.layout.transport;
  const out: BakePart[] = [];
  const runs = (what: BakePart['what'], which: number, rays: number): void => {
    for (let first = 0; first < rays; first += raysPerPart) out.push({ what, which, first, count: Math.min(raysPerPart, rays - first) });
  };
  runs(0, 0, t.aoRays);
  sources.windows.forEach((_, i) => runs(1, i, t.sourceRays));
  sources.displays.forEach((_, i) => runs(2, i, t.sourceRays));
  sources.floods.forEach((_, i) => runs(3, i, t.sourceRays));
  return out;
}

export const OCCLUSION_WGSL = /* wgsl */ `
struct Node { bmin: vec3f, a: u32, bmax: vec3f, count: u32 }
struct Quad { c0: vec4f, c1: vec4f, c2: vec4f, c3: vec4f, n: vec4f }
struct Params {
  range: vec4u,      // x = first vertex, y = vertex count, z = windows, w = displays
  counts: vec4u,     // x = floods, y = AO rays, z = rays per source
  misc: vec4f,       // x = AO distance
  part: vec4u,       // x = what (0 AO, 1 a window, 2 a display, 3 a flood), y = which, z = first ray, w = rays of this part
  windows: array<Quad, ${MAX_WINDOWS}>,
  displays: array<Quad, ${MAX_DISPLAYS}>,
  floods: array<Quad, ${MAX_FLOODS}>,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> tris: array<vec4f>;
@group(0) @binding(3) var<storage, read> verts: array<u32>;
@group(0) @binding(4) var<storage, read_write> outOcc: array<u32>;
// Per vertex, between the parts: the open AO rays so far (bits of a u32), the source's (unblocked, total) so far,
// and the floods' sum so far.
@group(0) @binding(5) var<storage, read_write> scratch: array<f32>;

const RAY_LIFT = ${RAY_LIFT};
const SOURCE_STOP = ${SOURCE_STOP};
const GOLDEN = 0.6180339887;
const PI = 3.14159265358979;

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

/// Any hit of o + t d with 0 < t < tMax (d unit length).
fn occluded(o: vec3f, d: vec3f, tMax: f32) -> bool {
  let inv = vec3f(1.0) / select(d, vec3f(1e-30), abs(d) < vec3f(1e-30));
  var stack: array<u32, 48>;
  var sp = 1u;
  stack[0] = 0u;
  loop {
    if (sp == 0u) { break; }
    sp -= 1u;
    let node = nodes[stack[sp]];
    let t0 = (node.bmin - o) * inv;
    let t1 = (node.bmax - o) * inv;
    let tn = max(max(min(t0.x, t1.x), min(t0.y, t1.y)), max(min(t0.z, t1.z), 0.0));
    let tf = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), min(max(t0.z, t1.z), tMax));
    if (tn > tf) { continue; }
    if (node.count == 0u) {
      if (sp + 2u <= 48u) {
        stack[sp] = node.a;
        stack[sp + 1u] = node.a + 1u;
        sp += 2u;
      }
      continue;
    }
    for (var t = node.a; t < node.a + node.count; t++) {
      let a = tris[t * 3u].xyz;
      let e1 = tris[t * 3u + 1u].xyz - a;
      let e2 = tris[t * 3u + 2u].xyz - a;
      let pv = cross(d, e2);
      let det = dot(e1, pv);
      if (abs(det) < 1e-14) { continue; }
      let inv_det = 1.0 / det;
      let sv = o - a;
      let u = dot(sv, pv) * inv_det;
      if (u < 0.0 || u > 1.0) { continue; }
      let qv = cross(sv, e1);
      let v = dot(d, qv) * inv_det;
      if (v < 0.0 || u + v > 1.0) { continue; }
      let tt = dot(e2, qv) * inv_det;
      if (tt > 0.0 && tt < tMax) { return true; }
    }
  }
  return false;
}

fn quadSample(q: Quad, k: u32, count: u32, rot: f32) -> vec3f {
  let s = (f32(k) + 0.5) / f32(count);
  let t = fract(f32(k) * GOLDEN + rot);
  return mix(mix(q.c0.xyz, q.c1.xyz, s), mix(q.c3.xyz, q.c2.xyz, s), t);
}

/// Unblocked and total kernel weight of one source seen from p (normal n): its samples [k0, k1) of \`rays\`, added
/// to what its samples before k0 gave (\`acc0\`), in the order of the samples.
fn sourceWeights(q: Quad, p: vec3f, n: vec3f, rays: u32, rot: f32, k0: u32, k1: u32, acc0: vec2f) -> vec2f {
  var acc = acc0;
  let o = p + n * RAY_LIFT;
  for (var k = k0; k < k1; k++) {
    let d = quadSample(q, k, rays, rot) - o;
    let dist = length(d);
    if (dist < 1e-4) { continue; }
    let dir = d / dist;
    let w = max(dot(n, dir), 0.0) * max(-dot(q.n.xyz, dir), 0.0) * q.n.w / (dist * dist);
    if (w <= 0.0) { continue; }
    acc.y += w;
    if (!occluded(o, dir, dist - SOURCE_STOP)) { acc.x += w; }
  }
  return acc;
}
fn ratio(a: vec2f) -> f32 { return select(1.0, a.x / a.y, a.y > 0.0); }
fn byteOf(x: f32) -> u32 { return u32(clamp(x, 0.0, 1.0) * 255.0 + 0.5); }
/// Byte b (0..23) of a vertex's record (the stream starts zeroed: a byte no part writes stays 0).
fn setByte(index: u32, b: u32, v: u32) {
  let wi = index * 6u + b / 4u;
  let sh = (b % 4u) * 8u;
  outOcc[wi] = (outOcc[wi] & ~(0xffu << sh)) | (v << sh);
}

@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= P.range.y) { return; }
  let index = P.range.x + gid.x;
  // Mesh vertex: 12 words; position f32 x3 at word 0, normal snorm16 x4 at words 3..4.
  let w = index * 12u;
  let p = vec3f(bitcast<f32>(verts[w]), bitcast<f32>(verts[w + 1u]), bitcast<f32>(verts[w + 2u]));
  let nxy = unpack2x16snorm(verts[w + 3u]);
  let nzw = unpack2x16snorm(verts[w + 4u]);
  let n = normalize(vec3f(nxy, nzw.x));
  let rot = ${SAMPLE_ROTATION};
  let sgn = select(-1.0, 1.0, n.z >= 0.0);
  let ba = -1.0 / (sgn + n.z);
  let bb = n.x * n.y * ba;
  let tx = vec3f(1.0 + sgn * n.x * n.x * ba, sgn * bb, -sgn * n.x);
  let ty = vec3f(bb, sgn + n.y * n.y * ba, -n.y);
  let o = p + n * RAY_LIFT;
  let s = index * 5u;
  let k0 = P.part.z;
  let k1 = P.part.z + P.part.w;
  // The parts of a vertex run in order (bakeParts): the AO rays in runs, then each window, display and flood
  // (its samples in runs); every sum is added in the order the one pass added it, so the record is the one pass's.
  if (P.part.x == 0u) {
    let aoRays = P.counts.y;
    var open = select(bitcast<u32>(scratch[s]), 0u, k0 == 0u);
    for (var k = k0; k < k1; k++) {
      let u1 = (f32(k) + 0.5) / f32(aoRays);
      let phi = 2.0 * PI * fract(f32(k) * GOLDEN + rot);
      let r = sqrt(u1);
      let dir = tx * (r * cos(phi)) + ty * (r * sin(phi)) + n * sqrt(1.0 - u1);
      if (!occluded(o, dir, P.misc.x)) { open += 1u; }
    }
    scratch[s] = bitcast<f32>(open);
    if (k1 == aoRays) {
      setByte(index, 0u, byteOf(f32(open) / f32(aoRays)));
      // The floods' sum starts at zero; without a flood their visibility is the ratio of nothing (1).
      scratch[s + 3u] = 0.0;
      scratch[s + 4u] = 0.0;
      if (P.counts.x == 0u) { setByte(index, 1u, byteOf(ratio(vec2f(0.0)))); }
    }
    return;
  }
  let i = P.part.y;
  var q: Quad;
  if (P.part.x == 1u) { q = P.windows[i]; } else if (P.part.x == 2u) { q = P.displays[i]; } else { q = P.floods[i]; }
  let acc = sourceWeights(q, p, n, P.counts.z, rot, k0, k1, select(vec2f(scratch[s + 1u], scratch[s + 2u]), vec2f(0.0), k0 == 0u));
  scratch[s + 1u] = acc.x;
  scratch[s + 2u] = acc.y;
  if (k1 < P.counts.z) { return; }
  if (P.part.x == 1u) {
    setByte(index, 2u + i, byteOf(ratio(acc)));
  } else if (P.part.x == 2u) {
    setByte(index, 2u + ${MAX_WINDOWS}u + i, byteOf(ratio(acc)));
  } else {
    setByte(index, 16u + i, byteOf(ratio(acc)));
    let fl = vec2f(scratch[s + 3u], scratch[s + 4u]) + acc;
    scratch[s + 3u] = fl.x;
    scratch[s + 4u] = fl.y;
    if (i + 1u == P.counts.x) { setByte(index, 1u, byteOf(ratio(fl))); }
  }
}
`;

/** The bake's uniform data for the vertices [first, first + count) of a model. */
export function bakeParams(model: CockpitModel, sources: OccSources, first: number, count: number, part: BakePart): Float32Array<ArrayBuffer> {
  const t = model.layout.transport;
  const d = new Float32Array(BAKE_PARAM_FLOATS);
  const u = new Uint32Array(d.buffer);
  u.set([first, count, sources.windows.length, sources.displays.length, sources.floods.length, t.aoRays, t.sourceRays, 0], 0);
  d[8] = t.aoDistance;
  u.set([part.what, part.which, part.first, part.count], 12);
  const put = (slot: number, s: OccSource): void => {
    const o = PARAM_HEADER_FLOATS + slot * QUAD_FLOATS;
    s.c.forEach((p, k) => d.set([p.x, p.y, p.z, 0], o + k * 4));
    d.set([s.n.x, s.n.y, s.n.z, s.weight], o + 16);
  };
  sources.windows.forEach((s, i) => put(i, s));
  sources.displays.forEach((s, i) => put(MAX_WINDOWS + i, s));
  sources.floods.forEach((s, i) => put(MAX_WINDOWS + MAX_DISPLAYS + i, s));
  return d;
}

/**
 * Vertices one dispatch of the bake takes (a step of the cabin's upload, upload.ts): every vertex's record depends
 * on its index, the parameters and its own scratch alone, so the levels are baked in runs of this many.
 */
export const BAKE_VERTICES_PER_STEP = 32768;
/**
 * Rays a vertex traces in one dispatch (a part, `bakeParts`). A dispatch's GPU time is its vertices' work, and no
 * less than one vertex's: 2,048 vertices with every ray (552 for the Kestrel) took 33 to 50 ms each on the
 * machine's GPU (run j8), the full level in one dispatch 383 ms (run j2).
 */
export const BAKE_RAYS_PER_PART = 48;

/** The bake's pipeline and the layout of its one group. */
export interface OcclusionBake {
  /** Created ahead by the feature's set: `bakeOcclusion` is for frames whose set is ready. */
  pipeline: Tracked<GPUComputePipeline>;
  layout: GPUBindGroupLayout;
}

/**
 * The bake's pipeline, added to the feature's set (created ahead and asynchronously, once for every cabin),
 * with an explicit layout (PipelineSet says why).
 */
export function occlusionBake(device: GPUDevice, add: AddPipeline): OcclusionBake {
  const read = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } });
  const layout = device.createBindGroupLayout({
    label: 'cockpit.occlusionBake',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      read(1),
      read(2),
      read(3),
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });
  const pipeline = add((module) =>
    device.createComputePipeline({
      label: 'cockpit.occlusionBake',
      layout: device.createPipelineLayout({ label: 'cockpit.occlusionBake', bindGroupLayouts: [layout] }),
      compute: { module: module('cockpit.occlusionBake', OCCLUSION_WGSL), entryPoint: 'main' },
    }),
  );
  return { pipeline, layout };
}

/**
 * Bake every detail level of a model on the GPU, A STEP AT A TIME (the cabin's upload under
 * a budget a step, upload.ts): each detail level's BVH is written under the step's budget (`writeSliced`: a
 * step boundary wherever the budget is spent) and its vertices are baked BAKE_VERTICES_PER_STEP at a time, a
 * dispatch a step; the generator returns the
 * occlusion vertex stream (STORAGE | VERTEX, OCC_STRIDE bytes per vertex). `bvhs` holds the BVH of each detail
 * level's triangles, `vertex` the mesh's vertex buffer (with STORAGE usage, written before the first dispatch).
 * Each invocation writes its own vertex's record from its index and the parameters alone, so the stream is the
 * one the single submission of every level made before. The stream is put into `made` when it is created (a
 * feature disposed before the last step gives it back).
 */
export function* bakeOcclusion(device: GPUDevice, bake: OcclusionBake, model: CockpitModel, vertex: GPUBuffer, bvhs: Record<string, Bvh>, acct: UploadAccount, made: { destroy(): void }[]): Generator<void, GPUBuffer> {
  const sources = occlusionSources(model);
  // COPY_SRC: tests read the bake back and compare it with occlusionAt.
  const out = device.createBuffer({ label: `cockpit.${model.layoutId}.occlusion`, size: Math.max(16, model.mesh.vertexCount * OCC_STRIDE), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC });
  made.push(out);
  const pipeline = bake.pipeline.get();
  const temp: GPUBuffer[] = [];
  const mk = function* (label: string, data: ArrayBufferView<ArrayBuffer>, usage: GPUBufferUsageFlags): Generator<void, GPUBuffer> {
    const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage: usage | GPUBufferUsage.COPY_DST });
    temp.push(b);
    yield* writeSliced(device.queue, b, data, acct, label);
    return b;
  };
  // Between the parts of a vertex: its scratch (STORAGE only; the stream starts zeroed, as WebGPU's buffers do).
  const scratch = device.createBuffer({ label: `cockpit.${model.layoutId}.occlusionBake.scratch`, size: Math.max(16, model.mesh.vertexCount * SCRATCH_FLOATS * 4), usage: GPUBufferUsage.STORAGE });
  temp.push(scratch);
  const parts = bakeParts(model, sources);
  for (const [lod, range] of Object.entries(model.mesh.vertexRanges)) {
    const bvh = bvhs[lod];
    if (!bvh || range.count === 0) continue;
    const nBuf = yield* mk(`cockpit.occlusionBake.nodes.${lod}`, new Uint8Array(bvh.nodes), GPUBufferUsage.STORAGE);
    const tBuf = yield* mk(`cockpit.occlusionBake.tris.${lod}`, bvh.tris, GPUBufferUsage.STORAGE);
    // The level's vertices BAKE_VERTICES_PER_STEP at a time, and of them a part a dispatch, a dispatch a step: one
    // dispatch of every ray of the full level (294 thousand vertices) held the display 383 ms.
    for (let first = range.start; first < range.start + range.count; first += BAKE_VERTICES_PER_STEP) {
      const count = Math.min(BAKE_VERTICES_PER_STEP, range.start + range.count - first);
      for (const part of parts) {
        const pBuf = yield* mk(`cockpit.occlusionBake.params.${lod}.${first}.${part.what}.${part.which}.${part.first}`, bakeParams(model, sources, first, count, part), GPUBufferUsage.UNIFORM);
        const group = device.createBindGroup({
          layout: bake.layout,
          entries: [
            { binding: 0, resource: { buffer: pBuf } },
            { binding: 1, resource: { buffer: nBuf } },
            { binding: 2, resource: { buffer: tBuf } },
            { binding: 3, resource: { buffer: vertex } },
            { binding: 4, resource: { buffer: out } },
            { binding: 5, resource: { buffer: scratch } },
          ],
        });
        const enc = device.createCommandEncoder({ label: `cockpit.occlusionBake.${lod}` });
        const pass = enc.beginComputePass({ label: `cockpit.occlusionBake.${lod}` });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(count / 64));
        pass.end();
        device.queue.submit([enc.finish()]);
        acct.did(`occlusion bake ${lod} vertices ${first}-${first + count - 1}, ${['AO', 'window', 'display', 'flood'][part.what]}${part.what > 0 ? ` ${part.which}` : ''} rays ${part.first}-${part.first + part.count - 1}`);
        yield;
      }
    }
  }
  void device.queue.onSubmittedWorkDone().then(() => temp.forEach((b) => b.destroy()));
  return out;
}
