/**
 * Fixed-size texture-array pools for tile data and the batched mip generator that fills the mip chains of
 * newly uploaded layers. Arrays are allocated once (under out-of-memory scopes, each well under 2 GiB);
 * layers are recycled through free lists, never reallocated.
 */
import type { RenderContext } from '@/core/contracts/render';
import { coreOf } from '@/render/core';

export class LayerPool {
  readonly texture: GPUTexture;
  /** View of the whole array with every mip (what shaders bind). */
  readonly view: GPUTextureView;
  readonly mipLevels: number;
  readonly bytes: number;
  private readonly free: number[] = [];
  private readonly mipViews: GPUTextureView[] = [];
  private readonly layerViews = new Map<number, GPUTextureView>();

  constructor(
    ctx: RenderContext,
    readonly label: string,
    readonly format: GPUTextureFormat,
    readonly size: number,
    readonly layers: number,
    mips: boolean,
    bytesPerTexel: number,
  ) {
    this.mipLevels = mips ? Math.floor(Math.log2(size)) + 1 : 1;
    let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
    // Mip generation renders into the layers; copyExternalImageToTexture needs the attachment usage too.
    if (mips) usage |= GPUTextureUsage.RENDER_ATTACHMENT;
    this.texture = coreOf(ctx).createTextureChecked({ label, format, size: [size, size, layers], mipLevelCount: this.mipLevels, usage });
    this.view = this.texture.createView({ label, dimension: '2d-array' });
    let texels = 0;
    for (let m = 0; m < this.mipLevels; m++) texels += Math.max(1, size >> m) ** 2;
    this.bytes = texels * bytesPerTexel * layers;
    for (let i = layers - 1; i >= 0; i--) this.free.push(i);
  }

  get freeLayers(): number {
    return this.free.length;
  }

  /** A free layer, or -1 when the pool is exhausted. */
  alloc(): number {
    return this.free.length > 0 ? this.free.pop()! : -1;
  }

  release(layer: number): void {
    if (layer >= 0) this.free.push(layer);
  }

  /** Array view restricted to one mip level (source of a downsample). */
  mipView(mip: number): GPUTextureView {
    return (this.mipViews[mip] ??= this.texture.createView({ label: `${this.label}.mip${mip}`, dimension: '2d-array', baseMipLevel: mip, mipLevelCount: 1 }));
  }

  /** 2-D view of one layer and mip (target of a downsample). */
  layerView(layer: number, mip: number): GPUTextureView {
    const key = layer * 16 + mip;
    let v = this.layerViews.get(key);
    if (!v) {
      v = this.texture.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
      this.layerViews.set(key, v);
    }
    return v;
  }

  destroy(): void {
    this.texture.destroy();
  }
}

export const MAX_BATCH = 8;

/** The scratch layers that stand in for the layers a batch does not have (BatchMipGenerator). */
interface Scratch {
  texture: GPUTexture;
  /** View of scratch layer `i` at the size of the pool's mip `m` (index `i * 16 + m`). */
  views: Map<number, GPUTextureView>;
}

/**
 * Mip chains for up to 8 freshly written layers of one pool per pass: mip m of every layer is rendered in
 * ONE pass with one colour attachment per layer, so a frame's uploads cost at most `mipLevels - 1` small
 * passes per pool instead of one pass per layer and level.
 *
 * ONE PIPELINE PER TEXTURE FORMAT, MADE AHEAD (`prepare`, the asynchronous creation), whatever the number of
 * layers in a batch: a pass always has MAX_BATCH attachments, and the places a batch does not fill are layers
 * of a small scratch array of the pool's format (half its size, never read). Until the round of 2026-12-03
 * there was a module and a pipeline per format AND per number of layers, made at the first upload that had
 * that number: synchronously, in the start's root-tile loop and later inside whatever frame first uploaded
 * two, three, ... tiles at once - an upload of 4.6 ms for two to four tiles in three groups of the flight
 * spec, where the same batch is 1 to 1.5 ms otherwise.
 */
export class BatchMipGenerator {
  private readonly device: GPUDevice;
  private readonly sampler: GPUSampler;
  private readonly pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  private readonly scratch = new Map<LayerPool, Scratch>();
  private readonly layout: GPUBindGroupLayout;
  private readonly uniforms: GPUBuffer[] = [];
  private nextUniform = 0;
  private wanted = 0;
  /**
   * The bind group of each (pool, mip level, uniform buffer): made once, then reused
   * (a frame's mip passes made one bind group each - up to 31 a frame - inside the upload's time).
   */
  private readonly binds = new Map<LayerPool, GPUBindGroup[]>();

  constructor(private readonly ctx: RenderContext) {
    this.device = ctx.device;
    this.sampler = this.device.createSampler({ label: 'terrain.mipgen', minFilter: 'linear', magFilter: 'linear' });
    this.layout = this.device.createBindGroupLayout({
      label: 'terrain.mipgen',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    for (let i = 0; i < 16; i++) this.uniforms.push(this.device.createBuffer({ label: `terrain.mipgen.${i}`, size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
  }

  /** The pipeline of every format among `pools` exists: `generate` may be called for them. */
  get ready(): boolean {
    return this.wanted > 0 && this.pipelines.size === this.wanted;
  }

  /**
   * Make what the mip chains of these pools need, ahead: the scratch layers of each pool with mips, and the
   * pipeline of each of their formats with the ASYNCHRONOUS creation (on the browser's worker threads; on a
   * device without it, the synchronous one). Resolves when every pipeline exists; rejects when one cannot be made.
   */
  prepare(pools: readonly LayerPool[]): Promise<void> {
    const withMips = pools.filter((p) => p.mipLevels > 1);
    const formats = [...new Set(withMips.map((p) => p.format))];
    this.wanted = formats.length;
    for (const pool of withMips) {
      if (this.scratch.has(pool)) continue;
      const texture = coreOf(this.ctx).createTextureChecked({
        label: `terrain.mipgen.scratch.${pool.label}`,
        format: pool.format,
        size: [pool.size >> 1, pool.size >> 1, MAX_BATCH - 1],
        mipLevelCount: pool.mipLevels - 1,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.scratch.set(pool, { texture, views: new Map() });
    }
    const outs = Array.from({ length: MAX_BATCH }, (_, i) => `@location(${i}) c${i}: vec4f,`).join(' ');
    const body = Array.from({ length: MAX_BATCH }, (_, i) => `o.c${i} = textureSampleLevel(src, smp, v.uv, u.layers[${i >> 2}][${i & 3}], 0.0);`).join('\n  ');
    const code = /* wgsl */ `
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(q * 2.0 - 1.0, 0.0, 1.0), vec2f(q.x, 1.0 - q.y));
}
struct U { layers: array<vec4u, 2> }
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var<uniform> u: U;
struct Out { ${outs} }
@fragment fn fs(v: V) -> Out {
  var o: Out;
  ${body}
  return o;
}`;
    const module = this.device.createShaderModule({ label: 'terrain.mipgen', code });
    const layout = this.device.createPipelineLayout({ label: 'terrain.mipgen', bindGroupLayouts: [this.layout] });
    return Promise.all(
      formats.map(async (format) => {
        if (this.pipelines.has(format)) return;
        const descriptor: GPURenderPipelineDescriptor = {
          label: `terrain.mipgen.${format}`,
          layout,
          vertex: { module, entryPoint: 'vs' },
          fragment: { module, entryPoint: 'fs', targets: Array.from({ length: MAX_BATCH }, () => ({ format })) },
        };
        const pipeline = typeof this.device.createRenderPipelineAsync === 'function' ? await this.device.createRenderPipelineAsync(descriptor) : this.device.createRenderPipeline(descriptor);
        this.pipelines.set(format, pipeline);
      }),
    ).then(() => undefined);
  }

  /** Scratch layer `i` of a pool at the size of the pool's mip `mip` (>= 1). */
  private scratchView(pool: LayerPool, i: number, mip: number): GPUTextureView {
    const s = this.scratch.get(pool)!;
    const key = i * 16 + mip;
    let v = s.views.get(key);
    if (!v) {
      v = s.texture.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1, baseMipLevel: mip - 1, mipLevelCount: 1 });
      s.views.set(key, v);
    }
    return v;
  }

  /**
   * Encode the mip chains of `layers` of `pool` (mip 0 must already be written; `prepare` has resolved for
   * the pool). The cost of a call does not depend on how many layers it is given, up to MAX_BATCH.
   */
  generate(encoder: GPUCommandEncoder, pool: LayerPool, layers: readonly number[]): void {
    if (pool.mipLevels <= 1 || layers.length === 0) return;
    const pipeline = this.pipelines.get(pool.format);
    if (!pipeline || !this.scratch.has(pool)) throw new Error(`terrain: the mip pipeline of ${pool.label} was not prepared`);
    let binds = this.binds.get(pool);
    if (!binds) this.binds.set(pool, (binds = []));
    for (let start = 0; start < layers.length; start += MAX_BATCH) {
      const batch = layers.slice(start, start + MAX_BATCH);
      const u = this.nextUniform++ % this.uniforms.length;
      const uniform = this.uniforms[u]!;
      // (A place the batch does not fill samples the batch's first layer into a scratch layer.)
      const data = new Uint32Array(8).fill(batch[0]!);
      batch.forEach((l, i) => (data[i] = l));
      this.device.queue.writeBuffer(uniform, 0, data);
      for (let mip = 1; mip < pool.mipLevels; mip++) {
        const key = u * 16 + mip;
        const bind = (binds[key] ??= this.device.createBindGroup({
          layout: this.layout,
          entries: [
            { binding: 0, resource: pool.mipView(mip - 1) },
            { binding: 1, resource: this.sampler },
            { binding: 2, resource: { buffer: uniform } },
          ],
        }));
        const colorAttachments: GPURenderPassColorAttachment[] = [];
        for (let i = 0; i < MAX_BATCH; i++) {
          if (i < batch.length) colorAttachments.push({ view: pool.layerView(batch[i]!, mip), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] });
          else colorAttachments.push({ view: this.scratchView(pool, i - batch.length, mip), loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 0] });
        }
        const pass = encoder.beginRenderPass({
          label: `terrain.mipgen.${pool.label}`,
          colorAttachments,
          timestampWrites: this.ctx.perf.gpuPass('terrain.mipgen') as GPURenderPassTimestampWrites | undefined,
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bind);
        pass.draw(3);
        pass.end();
      }
    }
  }

  destroy(): void {
    for (const s of this.scratch.values()) s.texture.destroy();
    this.scratch.clear();
  }
}
