/**
 * WebGPU half of the map overlay: turns a DrawList into buffers and records the draws into the LDR
 * overlay pass (display resolution, no depth attachment, after tonemapping). Float64 geometry is narrowed
 * to camera-relative float32 only here, as the last step.
 *
 * Its four pipelines are added to the feature's set (the render core's PipelineSet, mapView.ts): created ahead
 * and asynchronously from the end of the feature's start on, none with the synchronous call
 * (the display was late by 183 and 67 ms behind the four synchronous ones). Every one has an
 * explicit layout, as a set's pipelines must, and the bind groups are made from those layouts, not read back
 * from a pipeline. `draw` is for frames that asked the set's `ready()`.
 */
import type { GpuMaker } from '@/core/gpu/device';
import type { AddPipeline } from '@/render/core/shaders/pipelineSet';
import type { Tracked } from '@/render/core/shaders/library';
import { CASING_PX, COLORS, DASH_ON_PX, DASH_PERIOD_PX, FADE_FLOOR, OCCLUSION_FADE_PX, type Rgba } from '../constants';
import { isBlank, type DrawList, type IconInstance, type TextRun } from '../drawList';
import { GlyphAtlas } from './glyphAtlas';
import { GLYPH_WGSL, ICON_WGSL, LINE_WGSL, MAX_OCCLUDERS } from './shaders';

/** proj (64) + viewport, params, style (48) + bodies (16 per occluder) + visible-limb radii (4 per occluder). */
const UNIFORM_BYTES = 64 + 3 * 16 + MAX_OCCLUDERS * 16 + MAX_OCCLUDERS * 4;
const BODIES_F32 = 28;
const VIS_F32 = BODIES_F32 + 4 * MAX_OCCLUDERS;
/** SegmentIn in shaders.ts: pos, phase, color, flags, seglen, slack, modexp, cut0, cut1, dz. */
const POINT_WORDS = 12;
const POINT_BYTES = POINT_WORDS * 4;
/** The point buffer as the previous point of a segment, its first, its second and the next one: one point apart. */
const SEGMENT_BUFFERS: GPUVertexBufferLayout[] = (
  [
    [[5, 0, 'float32x3'], [6, 20, 'uint32']],
    [[0, 0, 'float32x3'], [1, 12, 'float32'], [2, 16, 'uint32x2'], [3, 24, 'float32x4'], [4, 40, 'float32x2']],
    [[7, 0, 'float32x3'], [8, 16, 'uint32x2'], [9, 44, 'float32']],
    [[10, 0, 'float32x3']],
  ] as [number, number, GPUVertexFormat][][]
).map((attributes) => ({
  arrayStride: POINT_BYTES,
  stepMode: 'instance',
  attributes: attributes.map(([shaderLocation, offset, format]) => ({ shaderLocation, offset, format })),
}));
const ICON_BYTES = 36;
const GLYPH_BYTES = 32;

const packColor = (c: Rgba, alpha: number): number => {
  const q = (x: number): number => Math.max(0, Math.min(255, Math.round(x * 255)));
  return (q(c[0]) | (q(c[1]) << 8) | (q(c[2]) << 16) | (q(c[3] * alpha) << 24)) >>> 0;
};

export interface OverlayCounts {
  points: number;
  icons: number;
  glyphs: number;
}

export class OverlayRenderer {
  private readonly device: GPUDevice;
  private readonly uniform: GPUBuffer;
  private readonly uniformData = new ArrayBuffer(UNIFORM_BYTES);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly linePipeline: Tracked<GPURenderPipeline>;
  /** All casings first, then all cores (same vertex stage and bind group layout). */
  private readonly casingPipeline: Tracked<GPURenderPipeline>;
  private readonly iconPipeline: Tracked<GPURenderPipeline>;
  private readonly glyphPipeline: Tracked<GPURenderPipeline>;
  private readonly glyphLayout: GPUBindGroupLayout;
  private pointBuf: GPUBuffer | null = null;
  private pointCap = 0;
  private pointData = new ArrayBuffer(0);
  private pointF32 = new Float32Array(0);
  private pointU32 = new Uint32Array(0);
  private iconBuf: GPUBuffer | null = null;
  private iconCap = 0;
  private iconData = new ArrayBuffer(0);
  private iconF32 = new Float32Array(0);
  private iconU32 = new Uint32Array(0);
  private glyphBuf: GPUBuffer | null = null;
  private glyphCap = 0;
  private glyphData = new ArrayBuffer(0);
  private glyphF32 = new Float32Array(0);
  private glyphU32 = new Uint32Array(0);
  private readonly lineGroup: GPUBindGroup;
  private iconGroup: GPUBindGroup;
  private glyphGroup: GPUBindGroup | null = null;
  private atlas: GlyphAtlas | null = null;
  // Draw ranges of the last upload.
  private nPoints = 0;
  private icons0 = 0;
  private icons1 = 0;
  private glyphs0 = 0;
  private glyphs1 = 0;

  /** `add`: the feature's pipeline set (its pipelines are created ahead from the first `ready()` on); `memory`: who makes its textures and buffers. */
  constructor(
    device: GPUDevice,
    format: GPUTextureFormat,
    add: AddPipeline,
    private readonly memory: GpuMaker = device,
  ) {
    this.device = device;
    this.uniform = memory.createBuffer({ label: 'map.uniforms', size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const blend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    const targets: GPUColorTargetState[] = [{ format, blend }];
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    // One explicit layout for both line passes, so one bind group serves them.
    const lineLayout = device.createBindGroupLayout({ label: 'map.lines', entries: [{ binding: 0, visibility: both, buffer: { type: 'uniform' } }] });
    this.lineGroup = device.createBindGroup({ label: 'map.lines', layout: lineLayout, entries: [{ binding: 0, resource: { buffer: this.uniform } }] });
    const linePipelineLayout = device.createPipelineLayout({ label: 'map.lines', bindGroupLayouts: [lineLayout] });
    this.casingPipeline = add((module) => {
      const lineModule = module('map.lines', LINE_WGSL);
      return device.createRenderPipeline({
        label: 'map.lineCasings',
        layout: linePipelineLayout,
        vertex: { module: lineModule, entryPoint: 'vsLine', buffers: SEGMENT_BUFFERS },
        fragment: { module: lineModule, entryPoint: 'fsLineCasing', targets },
        primitive: { topology: 'triangle-list' },
      });
    });
    this.linePipeline = add((module) => {
      const lineModule = module('map.lines', LINE_WGSL);
      return device.createRenderPipeline({
        label: 'map.lines',
        layout: linePipelineLayout,
        vertex: { module: lineModule, entryPoint: 'vsLine', buffers: SEGMENT_BUFFERS },
        fragment: { module: lineModule, entryPoint: 'fsLineCore', targets },
        primitive: { topology: 'triangle-list' },
      });
    });
    // The icons read the uniforms alone; the glyphs the uniforms and the atlas, whose texels are loaded 1:1.
    const iconLayout = device.createBindGroupLayout({ label: 'map.icons', entries: [{ binding: 0, visibility: both, buffer: { type: 'uniform' } }] });
    this.glyphLayout = device.createBindGroupLayout({
      label: 'map.glyphs',
      entries: [
        { binding: 0, visibility: both, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.iconPipeline = add((module) => {
      const iconModule = module('map.icons', ICON_WGSL);
      return device.createRenderPipeline({
        label: 'map.icons',
        layout: device.createPipelineLayout({ label: 'map.icons', bindGroupLayouts: [iconLayout] }),
        vertex: {
          module: iconModule,
          entryPoint: 'vsIcon',
          buffers: [
            {
              arrayStride: ICON_BYTES,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x2' },
                { shaderLocation: 1, offset: 8, format: 'float32x2' },
                { shaderLocation: 2, offset: 16, format: 'float32' },
                { shaderLocation: 3, offset: 20, format: 'uint32' },
                { shaderLocation: 4, offset: 24, format: 'unorm8x4' },
                { shaderLocation: 5, offset: 28, format: 'float32' },
                { shaderLocation: 6, offset: 32, format: 'float32' },
              ],
            },
          ],
        },
        fragment: { module: iconModule, entryPoint: 'fsIcon', targets },
        primitive: { topology: 'triangle-list' },
      });
    });
    this.glyphPipeline = add((module) => {
      const glyphModule = module('map.glyphs', GLYPH_WGSL);
      return device.createRenderPipeline({
        label: 'map.glyphs',
        layout: device.createPipelineLayout({ label: 'map.glyphs', bindGroupLayouts: [this.glyphLayout] }),
        vertex: {
          module: glyphModule,
          entryPoint: 'vsGlyph',
          buffers: [
            {
              arrayStride: GLYPH_BYTES,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x2' },
                { shaderLocation: 1, offset: 8, format: 'float32x2' },
                { shaderLocation: 2, offset: 16, format: 'float32x2' },
                { shaderLocation: 3, offset: 24, format: 'unorm8x4' },
                { shaderLocation: 4, offset: 28, format: 'unorm8x4' },
              ],
            },
          ],
        },
        fragment: { module: glyphModule, entryPoint: 'fsGlyph', targets },
        primitive: { topology: 'triangle-list' },
      });
    });
    this.iconGroup = device.createBindGroup({ label: 'map.icons', layout: iconLayout, entries: [{ binding: 0, resource: { buffer: this.uniform } }] });
  }

  /** Text metrics of the atlas for a pixel scale (builds the atlas on first use or when the scale changes). */
  atlasFor(pxScale: number): GlyphAtlas {
    if (!this.atlas || this.atlas.pxScale !== pxScale) {
      this.atlas?.destroy();
      this.atlas = new GlyphAtlas(this.device, pxScale, this.memory);
      this.glyphGroup = this.device.createBindGroup({
        label: 'map.glyphs',
        layout: this.glyphLayout,
        entries: [
          { binding: 0, resource: { buffer: this.uniform } },
          { binding: 1, resource: this.atlas.view },
        ],
      });
    }
    return this.atlas;
  }

  /** Write everything the draw list needs into GPU buffers (call before the overlay pass is recorded). */
  upload(list: DrawList): OverlayCounts {
    const scene = list.scene;
    const proj = scene.proj;
    const k = proj.pxScale;
    // Uniforms.
    const f = this.uniformF32;
    f.set(proj.projectionMatrix(), 0);
    f[16] = proj.width;
    f[17] = proj.height;
    f[18] = 1 / proj.width;
    f[19] = 1 / proj.height;
    // The first ones of the scene's list: the scene orders it by what can hide a line of the view (occlusion.ts).
    const nOcc = Math.min(MAX_OCCLUDERS, scene.occluders.length);
    f[20] = k;
    f[21] = proj.focal;
    f[22] = proj.near;
    f[23] = nOcc;
    const period = DASH_PERIOD_PX * k;
    f[24] = OCCLUSION_FADE_PX * k;
    f[25] = period;
    f[26] = DASH_ON_PX * k;
    f[27] = CASING_PX * k;
    for (let i = 0; i < nOcc; i++) {
      const o = scene.occluders[i]!;
      f[BODIES_F32 + 4 * i] = o.x;
      f[BODIES_F32 + 1 + 4 * i] = o.y;
      f[BODIES_F32 + 2 + 4 * i] = o.z;
      f[BODIES_F32 + 3 + 4 * i] = o.radius;
      f[VIS_F32 + i] = o.vis;
    }
    this.device.queue.writeBuffer(this.uniform, 0, this.uniformData);

    // Line points.
    const verts = scene.verts;
    let n = 0;
    for (const l of scene.lines) n += l.count;
    this.ensurePoints(n);
    const pf = this.pointF32;
    const pu = this.pointU32;
    // (The first segment's previous point is an empty one, before all.)
    let j = 1;
    for (const l of scene.lines) {
      const style = (l.dashed ? 2 : 0) | (l.casing ? 0 : 8) | (Math.min(65535, Math.round(l.width * 64)) << 16);
      const a = l.color[3] * 255;
      const base = packColor(l.color, 0);
      const end = l.start + l.count;
      for (let s = l.start; s < end; s++) {
        const o = j * POINT_WORDS;
        pf[o] = verts.vx[s]!;
        pf[o + 1] = verts.vy[s]!;
        pf[o + 2] = verts.vz[s]!;
        const len = verts.len[s]!;
        if (l.dashed) {
          // the dash coordinate modulo a power of two two octaves above the segment's coarsest dash period
          // (scene.ts): the shader picks its octave per cell from it (shaders.ts dashOctave)
          const e = Math.max(verts.oct[s]!, s + 1 < end ? verts.oct[s + 1]! : -Infinity) + 2;
          const m = Math.pow(2, e);
          pf[o + 3] = len - Math.floor(len / m) * m;
          pf[o + 8] = e;
        } else {
          pf[o + 3] = len - Math.floor(len / period) * period;
          pf[o + 8] = 0;
        }
        pf[o + 9] = verts.cut0[s]!;
        pf[o + 10] = verts.cut1[s]!;
        pf[o + 11] = verts.dz[s]!;
        // Fade with time ahead: alpha alone falls toward FADE_FLOOR, the hue is kept (constants.ts).
        const alpha = (a * verts.alpha[s]! * (1 - (1 - FADE_FLOOR) * verts.fade[s]!) + 0.5) | 0;
        pu[o + 4] = (base | (alpha << 24)) >>> 0;
        const drawn = verts.seg[s] === 1 && verts.cover[s] === 0;
        pu[o + 5] = (style | (drawn ? 1 : 0) | (verts.join[s] === 1 ? 4 : 0)) >>> 0;
        pf[o + 6] = drawn ? verts.len[s + 1]! - len : 0;
        pf[o + 7] = l.occlusionSlack;
        j++;
      }
    }
    this.nPoints = n;
    if (n > 0) {
      pu[n * POINT_WORDS + 5]! &= ~5; // no segment leaves the last point
      this.device.queue.writeBuffer(this.pointBuf!, 0, this.pointData, 0, (n + 1) * POINT_BYTES);
    }

    // Icons (two layers in one buffer).
    const [i0, i1] = list.icons;
    this.ensureIcons(i0.length + i1.length);
    const ivf = this.iconF32;
    const ivu = this.iconU32;
    let ic = 0;
    for (const icon of i0) this.writeIcon(ivf, ivu, ic++, icon);
    for (const icon of i1) this.writeIcon(ivf, ivu, ic++, icon);
    this.icons0 = i0.length;
    this.icons1 = i1.length;
    if (ic > 0) this.device.queue.writeBuffer(this.iconBuf!, 0, this.iconData, 0, ic * ICON_BYTES);

    // Glyphs: halos of a layer first, then its fills, so a halo never covers a neighbouring glyph.
    const atlas = this.atlasFor(k);
    const [t0, t1] = list.texts;
    let chars = 0;
    for (const r of t0) chars += r.text.length;
    for (const r of t1) chars += r.text.length;
    this.ensureGlyphs(2 * chars);
    const gvf = this.glyphF32;
    const gvu = this.glyphU32;
    let g = 0;
    for (const run of t0) g = this.writeRun(gvf, gvu, g, run, atlas, true);
    for (const run of t0) g = this.writeRun(gvf, gvu, g, run, atlas, false);
    this.glyphs0 = g;
    for (const run of t1) g = this.writeRun(gvf, gvu, g, run, atlas, true);
    for (const run of t1) g = this.writeRun(gvf, gvu, g, run, atlas, false);
    this.glyphs1 = g - this.glyphs0;
    if (g > 0) this.device.queue.writeBuffer(this.glyphBuf!, 0, this.glyphData, 0, g * GLYPH_BYTES);
    return { points: n, icons: ic, glyphs: g };
  }

  /** Record the overlay draws into the LDR pass (a frame that asked the set's `ready()`: no `get()` creates anything). */
  draw(pass: GPURenderPassEncoder): void {
    if (this.nPoints > 1) {
      // every casing, then every core: a line crossing another never cuts it with its casing
      pass.setPipeline(this.casingPipeline.get());
      pass.setBindGroup(0, this.lineGroup);
      for (let i = 0; i < SEGMENT_BUFFERS.length; i++) pass.setVertexBuffer(i, this.pointBuf!, i * POINT_BYTES);
      pass.draw(6, this.nPoints - 1);
      pass.setPipeline(this.linePipeline.get());
      pass.draw(6, this.nPoints - 1);
    }
    if (this.icons0 > 0) {
      pass.setPipeline(this.iconPipeline.get());
      pass.setBindGroup(0, this.iconGroup);
      pass.setVertexBuffer(0, this.iconBuf!);
      pass.draw(6, this.icons0, 0, 0);
    }
    if (this.glyphs0 > 0 && this.glyphGroup) {
      pass.setPipeline(this.glyphPipeline.get());
      pass.setBindGroup(0, this.glyphGroup);
      pass.setVertexBuffer(0, this.glyphBuf!);
      pass.draw(6, this.glyphs0, 0, 0);
    }
    if (this.icons1 > 0) {
      pass.setPipeline(this.iconPipeline.get());
      pass.setBindGroup(0, this.iconGroup);
      pass.setVertexBuffer(0, this.iconBuf!);
      pass.draw(6, this.icons1, 0, this.icons0);
    }
    if (this.glyphs1 > 0 && this.glyphGroup) {
      pass.setPipeline(this.glyphPipeline.get());
      pass.setBindGroup(0, this.glyphGroup);
      pass.setVertexBuffer(0, this.glyphBuf!);
      pass.draw(6, this.glyphs1, 0, this.glyphs0);
    }
  }

  dispose(): void {
    this.uniform.destroy();
    this.pointBuf?.destroy();
    this.iconBuf?.destroy();
    this.glyphBuf?.destroy();
    this.atlas?.destroy();
  }

  // --------------------------------------------------------------------------------- internals

  private writeIcon(f: Float32Array, u: Uint32Array, i: number, icon: IconInstance): void {
    const o = i * (ICON_BYTES / 4);
    f[o] = icon.x;
    f[o + 1] = icon.y;
    f[o + 2] = icon.hx;
    f[o + 3] = icon.hy;
    f[o + 4] = icon.rot;
    u[o + 5] = icon.shape;
    u[o + 6] = packColor(icon.color, 1);
    f[o + 7] = icon.alpha;
    f[o + 8] = icon.aux;
  }

  private writeRun(f: Float32Array, u: Uint32Array, g: number, run: TextRun, atlas: GlyphAtlas, halo: boolean): number {
    const m = atlas.margin;
    const x0 = Math.round(run.x) - m;
    const y0 = Math.round(run.y) - m;
    const color = packColor(run.color, halo ? 0 : run.alpha);
    const haloColor = packColor(COLORS.halo, halo ? run.alpha : 0);
    const text = run.text;
    let pen = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const cell = atlas.cell(code);
      const x = x0 + Math.round(pen);
      pen += cell.advance + run.tracking;
      if (isBlank(code)) continue;
      const o = g * (GLYPH_BYTES / 4);
      f[o] = x;
      f[o + 1] = y0;
      f[o + 2] = cell.w;
      f[o + 3] = atlas.cellH;
      f[o + 4] = cell.u;
      f[o + 5] = cell.v;
      u[o + 6] = color;
      u[o + 7] = haloColor;
      g++;
    }
    return g;
  }

  /** Room for `n` points between an empty one before and one after them. */
  private ensurePoints(n: number): void {
    if (n <= this.pointCap && this.pointBuf) return;
    const cap = Math.max(n, Math.ceil(this.pointCap * 1.5), 8192);
    this.pointBuf?.destroy();
    this.pointBuf = this.memory.createBuffer({ label: 'map.linePoints', size: (cap + 2) * POINT_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.pointData = new ArrayBuffer((cap + 2) * POINT_BYTES);
    this.pointF32 = new Float32Array(this.pointData);
    this.pointU32 = new Uint32Array(this.pointData);
    this.pointCap = cap;
  }

  private ensureIcons(n: number): void {
    if (n <= this.iconCap && this.iconBuf) return;
    const cap = Math.max(n, Math.ceil(this.iconCap * 1.5), 1024);
    this.iconBuf?.destroy();
    this.iconBuf = this.memory.createBuffer({ label: 'map.icons', size: cap * ICON_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.iconData = new ArrayBuffer(cap * ICON_BYTES);
    this.iconF32 = new Float32Array(this.iconData);
    this.iconU32 = new Uint32Array(this.iconData);
    this.iconCap = cap;
  }

  private ensureGlyphs(n: number): void {
    if (n <= this.glyphCap && this.glyphBuf) return;
    const cap = Math.max(n, Math.ceil(this.glyphCap * 1.5), 4096);
    this.glyphBuf?.destroy();
    this.glyphBuf = this.memory.createBuffer({ label: 'map.glyphs', size: cap * GLYPH_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.glyphData = new ArrayBuffer(cap * GLYPH_BYTES);
    this.glyphF32 = new Float32Array(this.glyphData);
    this.glyphU32 = new Uint32Array(this.glyphData);
    this.glyphCap = cap;
  }
}
