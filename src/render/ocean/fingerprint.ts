/**
 * What a picture of the sea is made from, as hashes (debug; OceanDebug.fingerprint, tests/browser/ocean/states.spec.ts):
 * the ocean's own state of the latest frame and the shared resources its passes read. Two
 * frame-exact captures of one scene that differ in the sea differ in at least one of these, and the name says
 * which input was not the same on both loads. Nothing here runs unless a spec asks for it.
 *
 * A texture is hashed on the GPU, one 32-bit hash per row of texels (all layers or slices of the row together; a
 * cube as 64 x 64 directions per face), so that no texture needs COPY_SRC and a difference can be located by its
 * rows; a uniform buffer is copied out word by word.
 */
import type { RenderContext } from '@/core/contracts/render';

export type FingerprintKind = '2d' | 'depth' | '2d-array' | 'depth-array' | '3d' | 'cube';

export interface FingerprintEntry {
  /** Hash of the whole entry, 8 hex digits ('-' = not there; 'error: ...' = it could not be read). */
  hash: string;
  /** Width and height of the texture's level (texels), or the number of 32-bit words of a buffer. */
  size: number[];
  /** Per row of a texture: its hash; of a buffer: its words. Only when asked for. */
  rows?: number[];
}

const MAX_ROWS = 4096;
const CUBE_N = 64;

const HASH_WGSL = /* wgsl */ `
fn fpMix(h: u32, v: u32) -> u32 {
  var x = (h ^ v) * 0x01000193u;
  x = x ^ (x >> 15u);
  return x * 0x2c1b3c6du + 0x9e3779b9u;
}
fn fpMix4(h: u32, v: vec4f) -> u32 {
  return fpMix(fpMix(fpMix(fpMix(h, bitcast<u32>(v.x)), bitcast<u32>(v.y)), bitcast<u32>(v.z)), bitcast<u32>(v.w));
}
`;

const DECL: Record<FingerprintKind, string> = {
  '2d': 'texture_2d<f32>',
  depth: 'texture_depth_2d',
  '2d-array': 'texture_2d_array<f32>',
  'depth-array': 'texture_depth_2d_array',
  '3d': 'texture_3d<f32>',
  cube: 'texture_cube<f32>',
};

const ROW: Record<FingerprintKind, string> = {
  '2d': /* wgsl */ `
  let size = textureDimensions(t, p.x);
  let rows = size.y;
  for (var x = 0u; x < size.x; x++) { h = fpMix4(h, textureLoad(t, vec2u(x, id.x), p.x)); }`,
  depth: /* wgsl */ `
  let size = textureDimensions(t, p.x);
  let rows = size.y;
  for (var x = 0u; x < size.x; x++) { h = fpMix(h, bitcast<u32>(textureLoad(t, vec2u(x, id.x), p.x))); }`,
  '2d-array': /* wgsl */ `
  let size = textureDimensions(t, p.x);
  let rows = size.y;
  let layers = textureNumLayers(t);
  for (var l = 0u; l < layers; l++) { for (var x = 0u; x < size.x; x++) { h = fpMix4(h, textureLoad(t, vec2u(x, id.x), l, p.x)); } }`,
  'depth-array': /* wgsl */ `
  let size = textureDimensions(t, p.x);
  let rows = size.y;
  let layers = textureNumLayers(t);
  for (var l = 0u; l < layers; l++) { for (var x = 0u; x < size.x; x++) { h = fpMix(h, bitcast<u32>(textureLoad(t, vec2u(x, id.x), l, p.x))); } }`,
  '3d': /* wgsl */ `
  let size3 = textureDimensions(t, p.x);
  let size = size3.xy;
  let rows = size.y;
  for (var z = 0u; z < size3.z; z++) { for (var x = 0u; x < size.x; x++) { h = fpMix4(h, textureLoad(t, vec3u(x, id.x, z), p.x)); } }`,
  cube: /* wgsl */ `
  let size = vec2u(${CUBE_N}u, ${6 * CUBE_N}u);
  let rows = size.y;
  let face = id.x / ${CUBE_N}u;
  let b = (f32(id.x % ${CUBE_N}u) + 0.5) / ${CUBE_N / 2}.0 - 1.0;
  for (var x = 0u; x < ${CUBE_N}u; x++) {
    let a = (f32(x) + 0.5) / ${CUBE_N / 2}.0 - 1.0;
    var d = vec3f(a, b, -1.0);
    switch (face) {
      case 0u: { d = vec3f(1.0, b, a); }
      case 1u: { d = vec3f(-1.0, b, a); }
      case 2u: { d = vec3f(a, 1.0, b); }
      case 3u: { d = vec3f(a, -1.0, b); }
      case 4u: { d = vec3f(a, b, 1.0); }
      default: {}
    }
    h = fpMix4(h, textureSampleLevel(t, smp, d, f32(p.x)));
  }`,
};

const textureWgsl = (kind: FingerprintKind): string => /* wgsl */ `
@group(0) @binding(0) var t: ${DECL[kind]};
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@group(0) @binding(2) var<uniform> p: vec4u;   // x = mip level
${kind === 'cube' ? '@group(0) @binding(3) var smp: sampler;' : ''}
${HASH_WGSL}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  var h = 0x811c9dc5u;
  ${ROW[kind]}
  if (id.x == 0u) {
    out[0] = size.x;
    out[1] = size.y;
  }
  if (id.x >= rows || id.x >= ${MAX_ROWS}u) { return; }
  out[2u + id.x] = h;
}
`;

const bufferWgsl = (words4: number): string => /* wgsl */ `
@group(0) @binding(0) var<uniform> u: array<vec4u, ${words4}>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(1) fn main() {
  for (var i = 0u; i < ${words4}u; i++) {
    let v = u[i];
    out[4u * i] = v.x;
    out[4u * i + 1u] = v.y;
    out[4u * i + 2u] = v.z;
    out[4u * i + 3u] = v.w;
  }
}
`;

/** FNV-1a over 32-bit words, as 8 hex digits. */
export function hashWords(words: ArrayLike<number>): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]! >>> 0;
    for (let k = 0; k < 4; k++) {
      h ^= (w >>> (8 * k)) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, '0');
}

export class OceanFingerprinter {
  private readonly device: GPUDevice;
  private readonly pipelines = new Map<string, { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout }>();
  private readonly params: GPUBuffer;
  private readonly sampler: GPUSampler;

  constructor(private readonly ctx: RenderContext) {
    this.device = ctx.device;
    this.params = this.device.createBuffer({ label: 'ocean.fingerprint.params', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = this.device.createSampler({ label: 'ocean.fingerprint', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'nearest' });
  }

  private textureProgram(kind: FingerprintKind): { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout } {
    let p = this.pipelines.get(kind);
    if (!p) {
      const C = GPUShaderStage.COMPUTE;
      const depth = kind === 'depth' || kind === 'depth-array';
      const viewDimension: GPUTextureViewDimension = kind === 'depth' ? '2d' : kind === 'depth-array' ? '2d-array' : kind;
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: C, texture: { sampleType: depth ? 'depth' : kind === 'cube' ? 'float' : 'unfilterable-float', viewDimension } },
        { binding: 1, visibility: C, buffer: { type: 'storage' } },
        { binding: 2, visibility: C, buffer: { type: 'uniform' } },
      ];
      if (kind === 'cube') entries.push({ binding: 3, visibility: C, sampler: { type: 'filtering' } });
      const layout = this.device.createBindGroupLayout({ label: `ocean.fingerprint.${kind}`, entries });
      const pipeline = this.device.createComputePipeline({
        label: `ocean.fingerprint.${kind}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: this.device.createShaderModule({ label: `ocean.fingerprint.${kind}`, code: textureWgsl(kind) }), entryPoint: 'main' },
      });
      p = { pipeline, layout };
      this.pipelines.set(kind, p);
    }
    return p;
  }

  private async run(words: number, record: (pass: GPUComputePassEncoder, out: GPUBuffer) => void): Promise<Uint32Array> {
    const device = this.device;
    const out = device.createBuffer({ label: 'ocean.fingerprint.out', size: words * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const map = device.createBuffer({ label: 'ocean.fingerprint.map', size: words * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder({ label: 'ocean.fingerprint' });
    const pass = enc.beginComputePass({ label: 'ocean.fingerprint' });
    record(pass, out);
    pass.end();
    enc.copyBufferToBuffer(out, 0, map, 0, words * 4);
    device.queue.submit([enc.finish()]);
    await map.mapAsync(GPUMapMode.READ);
    const r = new Uint32Array(map.getMappedRange().slice(0));
    out.destroy();
    map.destroy();
    return r;
  }

  /** One mip level of a texture view (every layer or slice of it). A view that does not fit `kind` gives 'error: ...'. */
  async texture(view: GPUTextureView, kind: FingerprintKind, mip: number, withRows: boolean): Promise<FingerprintEntry> {
    const device = this.device;
    device.pushErrorScope('validation');
    let words: Uint32Array | null = null;
    try {
      const { pipeline, layout } = this.textureProgram(kind);
      device.queue.writeBuffer(this.params, 0, new Uint32Array([mip, 0, 0, 0]));
      words = await this.run(2 + MAX_ROWS, (pass, out) => {
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: view },
          { binding: 1, resource: { buffer: out } },
          { binding: 2, resource: { buffer: this.params } },
        ];
        if (kind === 'cube') entries.push({ binding: 3, resource: this.sampler });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout, entries }));
        pass.dispatchWorkgroups(MAX_ROWS / 64);
      });
    } catch (e) {
      await device.popErrorScope();
      return { hash: `error: ${(e as Error).message.slice(0, 120)}`, size: [] };
    }
    const err = await device.popErrorScope();
    if (err) return { hash: `error: ${err.message.slice(0, 120)}`, size: [] };
    const width = words[0]!;
    const height = Math.min(words[1]!, MAX_ROWS);
    const rows = words.subarray(2, 2 + height);
    return { hash: hashWords(rows), size: [width, words[1]!], ...(withRows ? { rows: Array.from(rows) } : {}) };
  }

  /** A uniform buffer, word by word. */
  async buffer(buffer: GPUBuffer, withRows: boolean): Promise<FingerprintEntry> {
    const device = this.device;
    const words4 = Math.floor(buffer.size / 16);
    if (words4 === 0) return { hash: '-', size: [0] };
    device.pushErrorScope('validation');
    let words: Uint32Array | null = null;
    try {
      const key = `buffer${words4}`;
      let p = this.pipelines.get(key);
      if (!p) {
        const C = GPUShaderStage.COMPUTE;
        const layout = device.createBindGroupLayout({
          label: `ocean.fingerprint.${key}`,
          entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform' } },
            { binding: 1, visibility: C, buffer: { type: 'storage' } },
          ],
        });
        const pipeline = device.createComputePipeline({
          label: `ocean.fingerprint.${key}`,
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
          compute: { module: device.createShaderModule({ label: `ocean.fingerprint.${key}`, code: bufferWgsl(words4) }), entryPoint: 'main' },
        });
        p = { pipeline, layout };
        this.pipelines.set(key, p);
      }
      const { pipeline, layout } = p;
      words = await this.run(words4 * 4, (pass, out) => {
        pass.setPipeline(pipeline);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: { buffer, size: words4 * 16 } },
              { binding: 1, resource: { buffer: out } },
            ],
          }),
        );
        pass.dispatchWorkgroups(1);
      });
    } catch (e) {
      await device.popErrorScope();
      return { hash: `error: ${(e as Error).message.slice(0, 120)}`, size: [] };
    }
    const err = await device.popErrorScope();
    if (err) return { hash: `error: ${err.message.slice(0, 120)}`, size: [] };
    return { hash: hashWords(words), size: [words.length], ...(withRows ? { rows: Array.from(words) } : {}) };
  }

  /** Plain words of the CPU side (a uniform block as it was uploaded, a list). */
  words(words: ArrayLike<number>, withRows: boolean): FingerprintEntry {
    return { hash: hashWords(words), size: [words.length], ...(withRows ? { rows: Array.from(words, (w) => w >>> 0) } : {}) };
  }

  dispose(): void {
    this.params.destroy();
  }
}

/** The shared resources the ocean's passes and brdf_water read (sceneBindings.ts), with the kind of each view. */
export const FINGERPRINT_INPUTS: readonly { key: string; kind: FingerprintKind | 'buffer' }[] = [
  { key: 'scene.depthOpaque', kind: 'depth' },
  { key: 'scene.colorCopy', kind: '2d' },
  { key: 'gbuffer.albedo', kind: '2d' },
  { key: 'gbuffer.normal', kind: '2d' },
  { key: 'gbuffer.material', kind: '2d' },
  { key: 'shadow.cascades', kind: 'depth-array' },
  { key: 'shadow.uniforms', kind: 'buffer' },
  { key: 'clouds.shadowMap', kind: '2d' },
  { key: 'clouds.coverageMap', kind: '2d' },
  { key: 'clouds.screen', kind: '2d' },
  { key: 'clouds.depth', kind: '2d' },
  { key: 'atmosphere.transmittanceLut', kind: '2d-array' },
  { key: 'atmosphere.skyIrradianceLut', kind: '2d-array' },
  { key: 'atmosphere.skyViewLut', kind: '2d' },
  { key: 'atmosphere.aerialPerspective', kind: '3d' },
  { key: 'atmosphere.aerialTransmittance', kind: '3d' },
  { key: 'env.probeCube', kind: 'cube' },
  { key: 'env.sh9', kind: 'buffer' },
];
