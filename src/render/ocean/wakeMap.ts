/**
 * THE WAKES' MAP: what ships do to the water, painted afresh every frame from their outlines and their tracks
 * (src/render/shared/wake.ts), in windows side by side in one texture of two layers:
 *   layer 0   r = white water 0..1, g = the share of the short waves' variance that the churned water has taken
 *   layer 1   the slope (east, north) of the waves the ships make: slope only, never height, for the height that is drawn is
 *             the sea the ships float on
 * One pass of strips, nothing carried from frame to frame: the picture is a function of the tracks, whatever the frame rate.
 *
 * The windows are stacks: one about the place of all wakes that is next to the eye, the others about the two craft that show
 * most. Each level of a stack is twice as coarse as the one inside it, and the sea reads between two of them (surfaceWgsl.ts
 * oceanWakeAt), so that nothing has an edge at a window's rim and nothing jumps when the eye goes away and the whole stack
 * becomes twice as coarse. What it costs is the waves of slow ships far off: those of 5 m/s are 11 m long and end some 400 m from
 * the middle of a stack, where the texels no longer hold them.
 */
import type { RenderContext } from '@/core/contracts/render';
import type { Tracked } from '@/render/core';
import { RIB_FLOATS, STREAK_CELLS, type Ribs } from '../shared/wake';
import type { OceanPipelines } from './pipelines';
import { FOAM_LATTICE_WGSL } from './shaders/latticeWgsl';

/** Levels of the stacks: the first reaches over all of a wake that lasts, the others over what of it is seen well. */
export const WAKE_STACKS: readonly number[] = [8, 4, 4];
export const WAKE_WINDOWS = WAKE_STACKS.reduce((n, levels) => n + levels, 0);
/** The most texels along a side of a window. */
export const WAKE_TEXELS = 512;
/** So far from its middle, in shares of its side, a window begins to run into the next, and has ended. */
export const WAKE_RIM: readonly [number, number] = [0.36, 0.48];
/** The finest texel is no finer than this, m, nor than a pixel. */
export const WAKE_FINEST = 0.25;
const FORMAT = 'rg16float';

/** One stack: its middle and those of its windows as offsets from the plane's reference point, m, the finest first. */
export interface WakeStack {
  x: number;
  y: number;
  /** Of the finest window, m, and how many times finer it is than was asked for, as a power of two, 0..1: at 0 it is given up. */
  texel: number;
  finer: number;
  levels: { x: number; y: number }[];
}
export interface WakeWindows {
  /** Texels along a side; 0 = nothing painted. */
  size: number;
  /** With the waves the ships make (layer 1). */
  arms: boolean;
  stacks: WakeStack[];
}

export const NO_WAKES: WakeWindows = { size: 0, arms: false, stacks: [] };

/**
 * A stack about (x, y) of the plane, where a pixel is `pixel` m wide. Each window lies on whole texels of its own that are fixed
 * to the planet, so that nothing in them creeps as they move along. `ref`: the plane's reference point.
 */
export function wakeStack(x: number, y: number, pixel: number, size: number, levels: number, ref: { x: number; y: number }): WakeStack {
  const finest = WAKE_FINEST * (WAKE_TEXELS / size);
  const wanted = Math.log2(pixel / finest);
  const level = Math.max(0, Math.ceil(wanted));
  const texel = finest * 2 ** level;
  return {
    x: x - ref.x,
    y: y - ref.y,
    texel,
    finer: Math.min(1, level - wanted),
    levels: Array.from({ length: levels }, (_, l) => {
      const step = texel * 2 ** l;
      return { x: Math.round(x / step) * step - ref.x, y: Math.round(y / step) * step - ref.y };
    }),
  };
}

const WAKE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> wakeWindows: array<vec4f, ${WAKE_WINDOWS}>;   // xy = middle (m), z = 1 / half its side (1/m), w = texel (m)
@group(0) @binding(1) var<storage, read> wakeRibs: array<vec4f>;                 // four a rib (shared/wake.ts Ribs)

struct WakeVertex {
  @builtin(position) position: vec4f,
  @location(0) cover: vec3f,    // foam, how often it has faded by 1/e, calm
  @location(1) wave: vec4f,     // phase, 1 = foam on the crests only, slope at its steepest
  @location(2) across: vec3f,   // way from the middle, the edge there, the edge of the white water (m: these run straight over a strip that widens)
  @location(3) thin: f32,       // 1 = narrower than the texels
  @location(4) along: f32,      // place along the track, in lengths of its streaks
  @location(5) @interpolate(flat) texel: f32,   // m
}

${FOAM_LATTICE_WGSL}
/// How foam that is 'faded' old gathers in lines along the track, about a mean of one: 'v' = place across the white water, -1..1,
/// 'wide' = half its width, m. The hull's screws and the eddies behind her draw it out lengthwise, whatever the wind does.
fn wakeLines(along: f32, v: f32, wide: f32, faded: f32, texel: f32) -> f32 {
  let period = vec2f(${STREAK_CELLS}.0, 64.0);
  let cell = wide / 4.0;
  let a = oceanStreakLattice(vec2f(along, 4.0 * v), period);
  let b = oceanStreakLattice(vec2f(3.0 * along, 11.0 * v), period * vec2f(3.0, 1.0));
  // (Each fades to its mean where the texels no longer hold it.)
  let n = 0.65 * (a - 0.5) * (1.0 - smoothstep(0.4, 1.0, texel / cell)) + 0.35 * (b - 0.5) * (1.0 - smoothstep(0.15, 0.4, texel / cell));
  return 1.0 + 1.6 * (smoothstep(-0.25, 0.25, n) - 0.5) * min(faded, 1.0);
}

/// How far out the water reaches on one side of the track once it is 'faded' old, in shares of the furthest: eddies fray its
/// edge, inwards only.
fn wakeEdge(along: f32, side: f32, faded: f32) -> f32 {
  let period = vec2f(${STREAK_CELLS}.0, 64.0);
  let row = 32.0 + 8.0 * side;
  let n = 0.65 * oceanStreakLattice(vec2f(along, row), period) + 0.35 * oceanStreakLattice(vec2f(3.0 * along, row), period * vec2f(3.0, 1.0));
  return 1.0 - 0.4 * n * min(faded, 1.0);
}

@vertex fn vs(@builtin(vertex_index) index: u32, @builtin(instance_index) window: u32) -> WakeVertex {
  let rib = (index >> 1u) * ${RIB_FLOATS / 4}u;
  let place = wakeRibs[rib];
  let cover = wakeRibs[rib + 1u];
  let wave = wakeRibs[rib + 2u];
  let across = select(1.0, -1.0, (index & 1u) == 1u);
  let w = wakeWindows[window];
  // A strip that the texels would miss is drawn two of them wide and as much paler.
  let half = max(length(place.zw), 1e-4);
  let wider = max(1.0, w.w / half);
  let p = (place.xy + place.zw * (across * wider) - w.xy) * w.z;
  var o: WakeVertex;
  // (Rows of texels run north.)
  o.position = vec4f(p.x, -p.y, 0.5, 1.0);
  o.cover = vec3f(cover.x / wider, cover.y, cover.w / wider);
  o.wave = vec4f(wave.x + wave.y * across * wider, wakeRibs[rib + 3u].x, wave.zw / wider);
  o.across = vec3f(across * half, half, cover.z) * wider;
  o.thin = smoothstep(1.0, 1.6, wider);
  o.along = wakeRibs[rib + 3u].y;
  o.texel = w.w;
  return o;
}

struct WakeTexel {
  @location(0) cover: vec2f,
  @location(1) slope: vec2f,
}

@fragment fn fs(i: WakeVertex) -> WakeTexel {
  // Waves that the texels do not hold are not drawn; the foam on their crests is then their mean.
  let held = 1.0 - smoothstep(1.2, 2.4, length(vec2f(dpdx(i.wave.x), dpdy(i.wave.x))));
  let u = min(abs(i.across.x) / i.across.y, 1.0);
  let old = i.cover.y * (1.0 - i.wave.y);
  let edge = wakeEdge(i.along, sign(i.across.x), old);
  let bell = (1.0 - u * u) * (1.0 - u * u);
  let crest = max(cos(i.wave.x), 0.0);
  // (Across a thin one: whatever its place between the texels, what they make of it adds up to the same.)
  let tent = 1.6 * (1.0 - u) * (1.0 - 0.2 * min(old, 1.0));
  let even = mix(1.0 - smoothstep(0.6, 1.0, abs(i.across.x) / max(i.across.z * edge, 1e-4)), tent * i.across.z / i.across.y, i.thin);
  let lines = wakeLines(i.along, i.across.x / max(i.across.z, 1e-4), i.across.z, old, i.texel);
  let white = mix(even * lines, bell * mix(0.1875, crest * crest * crest * crest, held), i.wave.y);
  var o: WakeTexel;
  o.cover = vec2f(i.cover.x * exp(-i.cover.y) * white, i.cover.z * mix(1.0 - smoothstep(0.6, 1.0, u / edge), tent, i.thin));
  o.slope = i.wave.zw * (-sin(i.wave.x) * bell * held);
  return o;
}
`;

export class WakeMap {
  /** As large as the windows painted last; next to nothing until there are some. */
  private texture!: GPUTexture;
  /** Both layers, for the sea's shaders. */
  view!: GPUTextureView;
  private layers: GPUTextureView[] = [];
  private readonly pipeline: Tracked<GPURenderPipeline>;
  private readonly layout: GPUBindGroupLayout;
  private readonly uniforms: GPUBuffer;
  private readonly data = new Float32Array(WAKE_WINDOWS * 4);
  private ribs: GPUBuffer | null = null;
  private group: GPUBindGroup | null = null;
  /** What `paint` draws. */
  private windows: WakeWindows = NO_WAKES;
  private strips: { first: number; count: number }[] = [];
  private painted = 0;

  constructor(
    private readonly ctx: RenderContext,
    pipes: OceanPipelines,
  ) {
    const device = ctx.device;
    this.make(1);
    this.uniforms = device.createBuffer({ label: 'ocean.wakeWindows', size: this.data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.layout = device.createBindGroupLayout({
      label: 'ocean.wake',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    const blend = (operation: GPUBlendOperation): GPUBlendState => {
      const c: GPUBlendComponent = { operation, srcFactor: 'one', dstFactor: 'one' };
      return { color: c, alpha: c };
    };
    this.pipeline = pipes.add((moduleOf) => {
      const module = moduleOf('ocean.wake', WAKE_WGSL);
      return device.createRenderPipeline({
        label: 'ocean.wake',
        layout: device.createPipelineLayout({ label: 'ocean.wake', bindGroupLayouts: [this.layout] }),
        vertex: { module, entryPoint: 'vs' },
        // Where wakes cross, the whiter water and the calmer count; their waves add.
        fragment: { module, entryPoint: 'fs', targets: [{ format: FORMAT, blend: blend('max') }, { format: FORMAT, blend: blend('add') }] },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
      });
    });
  }

  private make(size: number): void {
    this.texture = this.ctx.device.createTexture({ label: 'ocean.wake', format: FORMAT, size: [size * WAKE_WINDOWS, size, 2], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    this.view = this.texture.createView({ dimension: '2d-array' });
    this.layers = [0, 1].map((baseArrayLayer) => this.texture.createView({ dimension: '2d', baseArrayLayer, arrayLayerCount: 1 }));
  }

  /** What this frame's map shows. */
  update(ribs: Ribs, windows: WakeWindows): void {
    this.windows = windows;
    this.strips = ribs.strips;
    if (windows.size === 0) return;
    if (windows.size !== this.texture.width / WAKE_WINDOWS) {
      this.texture.destroy();
      this.make(windows.size);
    }
    const { device } = this.ctx;
    let i = 0;
    for (const stack of windows.stacks) {
      stack.levels.forEach((w, l) => {
        const texel = stack.texel * 2 ** l;
        this.data.set([w.x, w.y, 2 / (texel * windows.size), texel], 4 * i++);
      });
    }
    this.painted = i;
    device.queue.writeBuffer(this.uniforms, 0, this.data);
    const size = ribs.data.byteLength;
    if (!this.ribs || this.ribs.size < size) {
      this.ribs?.destroy();
      this.ribs = device.createBuffer({ label: 'ocean.wakeRibs', size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.group = device.createBindGroup({
        label: 'ocean.wake',
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.uniforms } },
          { binding: 1, resource: { buffer: this.ribs } },
        ],
      });
    }
    device.queue.writeBuffer(this.ribs, 0, ribs.data, 0, ribs.count * RIB_FLOATS);
  }

  /** Paint it. Nothing at all while no craft moves the water. */
  paint(encoder: GPUCommandEncoder, timestampWrites: GPURenderPassTimestampWrites | undefined): void {
    const { size } = this.windows;
    if (size === 0) return;
    const pass = encoder.beginRenderPass({
      label: 'ocean.wake',
      colorAttachments: this.layers.map((view): GPURenderPassColorAttachment => ({ view, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' })),
      timestampWrites,
    });
    pass.setPipeline(this.pipeline.get());
    pass.setBindGroup(0, this.group);
    for (let w = 0; w < this.painted; w++) {
      pass.setViewport(w * size, 0, size, size, 0, 1);
      for (const s of this.strips) pass.draw(s.count * 2, 1, s.first * 2, w);
    }
    pass.end();
  }

  dispose(): void {
    this.texture.destroy();
    this.uniforms.destroy();
    this.ribs?.destroy();
  }
}
