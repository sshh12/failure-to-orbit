/**
 * THE LAMPS ALONG THE EARTHWORKS (`EarthworkLightsDef`): edge lights and the coloured row at each end of a runway,
 * as points of light by night. A lamp is far smaller than a pixel wherever it is worth seeing, so it is drawn as a
 * disc never less than a few pixels wide that sends what the lamp's intensity sends to the eye: it dims with the
 * square of the distance and never flickers. The lamps light nothing around them.
 *
 * Positions are kept from an anchor per work, so they are exact in 32 bits at any place on a planet.
 */
import type { EarthworkLightsDef } from '@/core/contracts/defs';
import { RENDER_FORMATS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { createSceneBindings, type AddPipeline, type SceneBindings, type Tracked } from '@/render/core';
import { locate, segmentEnds, SEG, stripPoint, type Strip } from '@/terrain/earthworks';

/** Floats of a lamp: place from the anchor and height of the lens, way it faces (0: all round), colour seen from in front and from behind (cd). */
export const LAMP_FLOATS = 16;
/** A lamp stands this far outside the paving's edge and this high, m. */
const OFFSET_M = 1.5;
const LENS_M = 0.35;
const GROUP_BYTES = 256;
/** Beyond this the row of a runway's lamps is a few pixels and too dim to see. */
const RANGE_M = 60_000;

export interface LampRow {
  /** Body-fixed, m. */
  anchor: Vec3;
  radius: number;
  lamps: Float32Array<ArrayBuffer>;
  count: number;
}

/** The lamps of a strip: at every `spacing` along both edges (none where another work's paving crosses), and its end rows. */
export function lampsOf(strip: Strip, others: readonly Strip[], radius: number, heightAt: (dir: Vec3) => number): LampRow {
  const lights = strip.def.lights as EarthworkLightsDef;
  const { origin: O, east: E, north: N } = strip.frame;
  const at = stripPoint();
  const lit = (rgb: readonly number[]): [number, number, number] => {
    const k = lights.candela / Math.max(1e-6, 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!);
    return [rgb[0]! * k, rgb[1]! * k, rgb[2]! * k];
  };
  const over = (e: number, n: number): Vec3 => {
    const u = e / radius;
    const v = n / radius;
    const w = Math.sqrt(1 - u * u - v * v);
    return { x: O.x * w + E.x * u + N.x * v, y: O.y * w + E.y * u + N.y * v, z: O.z * w + E.z * u + N.z * v };
  };
  const out: { p: Vec3; facing: Vec3; front: number[]; back: number[] }[] = [];
  const round = v3.zero();
  const colour = lit(lights.colour);
  const put = (e: number, n: number, facing: Vec3, front: number[], back: number[]): void => {
    const d = over(e, n);
    for (const o of others) {
      if (o === strip) continue;
      const f = o.frame;
      if (v3.dot(d, f.origin) > 0 && locate(o, null, radius * v3.dot(d, f.east), radius * v3.dot(d, f.north), at) && at.paved < 0) return;
    }
    out.push({ p: v3.scale(d, radius + heightAt(d) + LENS_M), facing, front, back });
  };
  const steps = Math.max(1, Math.round(strip.length / lights.spacing));
  let seg = 0;
  for (let k = 0; k <= steps; k++) {
    const s = Math.min(strip.length, (k * strip.length) / steps);
    while (seg < strip.count - 1 && s > strip.segs[seg * SEG + 9]!) seg++;
    const [ax, ay, bx, by] = segmentEnds(strip, seg);
    const s0 = strip.segs[seg * SEG + 8]!;
    const t = (s - s0) / (strip.segs[seg * SEG + 9]! - s0);
    const l = Math.hypot(bx - ax, by - ay);
    const [dx, dy] = [(bx - ax) / l, (by - ay) / l];
    const [x, y] = [ax + t * (bx - ax), ay + t * (by - ay)];
    for (const side of [1, -1]) put(x - side * dy * (strip.half + OFFSET_M), y + side * dx * (strip.half + OFFSET_M), round, colour, colour);
    if (lights.ends && (k === 0 || k === steps)) {
      const away = k === 0 ? -1 : 1;
      const facing = v3.add(v3.scale(E, away * dx), v3.scale(N, away * dy));
      for (let i = 0; i < lights.ends.count; i++) {
        const c = strip.half * (2 * ((i + 0.5) / lights.ends.count) - 1);
        put(x - dy * c + away * dx * OFFSET_M, y + dx * c + away * dy * OFFSET_M, facing, lit(lights.ends.approach), lit(lights.ends.over));
      }
    }
  }
  const anchor = out.length > 0 ? v3.scale(out.reduce((a, l) => v3.add(a, l.p), v3.zero()), 1 / out.length) : v3.zero();
  const lamps = new Float32Array(out.length * LAMP_FLOATS);
  let reach = 0;
  out.forEach((l, i) => {
    const p = v3.sub(l.p, anchor);
    reach = Math.max(reach, Math.hypot(p.x, p.y, p.z));
    lamps.set([p.x, p.y, p.z, 0, l.facing.x, l.facing.y, l.facing.z, 0, ...l.front, 0, ...l.back, 0], i * LAMP_FLOATS);
  });
  return { anchor, radius: reach, lamps, count: out.length };
}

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

  /** Works of a set that carry lamps. */
  static rowsIn(strips: readonly Strip[]): Strip[] {
    return strips.filter((s) => s.def.lights !== undefined);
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
      const rows = EdgeLights.rowsIn(strips).map((s) => lampsOf(s, strips, radius, heightAt));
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
      if (v3.dist(pose.cameraFixed, r.anchor) > RANGE_M + r.radius) return;
      const a = quat.rotate(pose.qFixedToRoot, r.anchor);
      const elevation = Math.asin(Math.max(-1, Math.min(1, v3.dot(v3.normalize(a), pose.sunDir)))) / DEG;
      // (On with the sun low, as the lamps of the pads.)
      const lit = Math.max(0, Math.min(1, (3 - elevation) / 4));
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
