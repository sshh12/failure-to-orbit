/**
 * THE LAMPS ALONG THE EARTHWORKS (`EarthworkLightsDef`): edge lights and the coloured row at each end of a runway,
 * as points of light by night. A lamp is far smaller than a pixel wherever it is worth seeing, so it is drawn as a
 * disc never less than a few pixels wide that sends what the lamp's intensity sends to the eye: it dims with the
 * square of the distance and never flickers. The lamps light nothing around them.
 *
 * Positions are kept from an anchor per work, so they are exact in 32 bits at any place on a planet.
 */
import { RENDER_FORMATS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import { quat, v3, type Vec3 } from '@/core/math';
import { createSceneBindings, type AddPipeline, type SceneBindings, type Tracked } from '@/render/core';
import type { Strip } from '@/terrain/earthworks';
import { LAMP_FLOATS, LAMP_RANGE_M, lampsLit, lampsOf, lampStrips, type LampRow } from './lampRows';

const GROUP_BYTES = 256;

const LAMPS_WGSL = (scene: string): string => /* wgsl */ `
#include "frame"
#include "transparency"
struct Row {
  anchor: vec4f,   // xyz = anchor relative to the camera (ROOT axes, m), w = how far the lamps are lit
  x: vec4f,        // body-fixed axes in ROOT
  y: vec4f,
  z: vec4f,
}
@group(1) @binding(0) var<uniform> row: Row;
${scene}
struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) q: vec2f,
  @location(1) @interpolate(flat) light: vec3f,    // luminance of the disc's middle, pre-exposed
  @location(2) @interpolate(flat) dist: f32,
}
const DISC_PIXELS = 1.8;
@vertex fn vs(@builtin(vertex_index) i: u32, @location(0) place: vec4f, @location(1) facing: vec4f, @location(2) front: vec4f, @location(3) back: vec4f) -> VOut {
  let at = row.anchor.xyz + row.x.xyz * place.x + row.y.xyz * place.y + row.z.xyz * place.z;
  let dist = length(at);
  let toEye = -at / max(dist, 0.1);
  let face = row.x.xyz * facing.x + row.y.xyz * facing.y + row.z.xyz * facing.z;
  let side = dot(face, toEye);
  let cd = select(front.rgb, mix(back.rgb, front.rgb, smoothstep(-0.02, 0.02, side)), dot(face, face) > 0.5);
  let pixel = 2.0 * frame.cameraUp.w * frame.renderSize.w * dist;
  let r = max(0.12, DISC_PIXELS * pixel);
  let corner = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
  // (Drawn a little nearer than it stands: the ground's own triangles rise over it by a pixel far off.)
  let near = at + toEye * min(0.5 * dist, 0.3 + 0.006 * dist);
  let shrink = length(near) / max(dist, 0.1);
  var o: VOut;
  o.pos = frame.viewProj * vec4f(near + (frame.cameraRight.xyz * corner.x + frame.cameraUp.xyz * corner.y) * r * shrink, 1.0);
  o.q = corner;
  // (The profile below holds 0.24 of the disc's square of area 4 r^2.)
  o.light = cd * (row.anchor.w / (0.96 * r * r)) * frame.exposure.x;
  o.dist = dist;
  return o;
}
@fragment fn fs(v: VOut) -> @location(0) vec4f {
  let r2 = dot(v.q, v.q);
  if (r2 >= 1.0) { discard; }
  let w = (1.0 - r2) * (1.0 - r2) * 0.92;
  let c = applyAtmosphere(v.pos.xy * frame.renderSize.zw, v.dist, v.light * w, 0.0);
  return vec4f(writeHdr(c.rgb), 0.0);
}
`;

interface BodyLamps {
  rows: LampRow[];
  buffer: GPUBuffer | null;
  /** First lamp of each row in the buffer. */
  first: number[];
}

export class EdgeLights {
  private readonly bodies = new Map<string, BodyLamps>();
  private readonly pipeline: Tracked<GPURenderPipeline>;
  private readonly scene: SceneBindings;
  private readonly layout: GPUBindGroupLayout;
  private readonly uniforms: GPUBuffer;
  private readonly data: Float32Array<ArrayBuffer>;
  private group: GPUBindGroup | null = null;
  private groupVersion = -1;
  private draws: { buffer: GPUBuffer; first: number; count: number }[] = [];

  constructor(
    private readonly ctx: RenderContext,
    add: AddPipeline,
    private readonly maxRows: number,
  ) {
    const { device } = ctx;
    this.scene = createSceneBindings(ctx, 1, 1, ['transparency']);
    this.layout = device.createBindGroupLayout({
      label: 'terrain.lamps',
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 } }, ...this.scene.layoutEntries],
    });
    this.uniforms = device.createBuffer({ label: 'terrain.lamps', size: Math.max(1, maxRows) * GROUP_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.data = new Float32Array((Math.max(1, maxRows) * GROUP_BYTES) / 4);
    this.pipeline = add((moduleOf) => {
      const module = moduleOf('terrain.lamps', LAMPS_WGSL(this.scene.wgsl));
      return device.createRenderPipeline({
        label: 'terrain.lamps',
        layout: device.createPipelineLayout({ label: 'terrain.lamps', bindGroupLayouts: [ctx.frameBindGroupLayout, this.layout] }),
        vertex: {
          module,
          entryPoint: 'vs',
          buffers: [{ arrayStride: LAMP_FLOATS * 4, stepMode: 'instance', attributes: [0, 1, 2, 3].map((i) => ({ shaderLocation: i, offset: 16 * i, format: 'float32x4' as const })) }],
        },
        fragment: { module, entryPoint: 'fs', targets: [{ format: RENDER_FORMATS.hdr, blend: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } }] },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
        depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'greater-equal' },
      });
    });
  }

  begin(): void {
    this.draws = [];
  }

  /** The lamps of a body that are lit and near enough. `heightAt`: the height authority's, which must hold the body. */
  prepare(frame: FrameContext, bodyId: string, strips: readonly Strip[], radius: number, heightAt: (dir: Vec3) => number): void {
    const pose = frame.bodies.find((b) => b.id === bodyId);
    if (!pose) return;
    let lamps = this.bodies.get(bodyId);
    if (!lamps) {
      const rows = lampStrips(strips).map((s) => lampsOf(s, strips, radius, heightAt));
      const total = rows.reduce((n, r) => n + r.count, 0);
      const buffer = total > 0 ? this.ctx.device.createBuffer({ label: `terrain.lamps.${bodyId}`, size: total * LAMP_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) : null;
      const first: number[] = [];
      let at = 0;
      for (const r of rows) {
        first.push(at);
        if (buffer && r.count > 0) this.ctx.device.queue.writeBuffer(buffer, at * LAMP_FLOATS * 4, r.lamps);
        at += r.count;
      }
      this.bodies.set(bodyId, (lamps = { rows, buffer, first }));
    }
    const axes = [v3.unitX(), v3.unitY(), v3.unitZ()].map((a) => quat.rotate(pose.qFixedToRoot, a));
    lamps.rows.forEach((r, i) => {
      if (r.count === 0 || this.draws.length >= this.maxRows) return;
      if (v3.dist(pose.cameraFixed, r.anchor) > LAMP_RANGE_M + r.radius) return;
      const a = quat.rotate(pose.qFixedToRoot, r.anchor);
      const lit = lampsLit(v3.dot(v3.normalize(a), pose.sunDir));
      if (lit <= 0) return;
      const p = v3.add(pose.centerRelCam, a);
      this.data.set([p.x, p.y, p.z, lit, ...axes.flatMap((v) => [v.x, v.y, v.z, 0])], (this.draws.length * GROUP_BYTES) / 4);
      this.draws.push({ buffer: lamps.buffer!, first: lamps.first[i]!, count: r.count });
    });
  }

  draw(pass: GPURenderPassEncoder): void {
    if (this.draws.length === 0) return;
    const { device } = this.ctx;
    device.queue.writeBuffer(this.uniforms, 0, this.data, 0, (this.draws.length * GROUP_BYTES) / 4);
    const version = this.scene.version();
    if (!this.group || version !== this.groupVersion) {
      this.groupVersion = version;
      this.group = device.createBindGroup({ label: 'terrain.lamps', layout: this.layout, entries: [{ binding: 0, resource: { buffer: this.uniforms, size: 64 } }, ...this.scene.entries()] });
    }
    pass.setPipeline(this.pipeline.get());
    this.draws.forEach((d, i) => {
      pass.setBindGroup(1, this.group, [i * GROUP_BYTES]);
      pass.setVertexBuffer(0, d.buffer);
      pass.draw(4, d.count, 0, d.first);
    });
  }

  dispose(): void {
    this.uniforms.destroy();
    for (const b of this.bodies.values()) b.buffer?.destroy();
  }
}
