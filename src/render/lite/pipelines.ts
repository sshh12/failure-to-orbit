/**
 * The lite renderer's pipelines as one table. Each is created by the browser's compiler threads, none by a frame: a frame draws
 * what is there and leaves out the rest. The first picture's come first. A phone's driver finishes a shader only at its first
 * draw, so every new pipeline is drawn once into targets of a few pixels before a frame uses it (`warm` in renderer.ts).
 */
import { UI_SCRIM_SLOTS } from '@/core/contracts/render';
import { LITE_WGSL, type LitePipelineName } from './shaders';

export const DEPTH: GPUTextureFormat = 'depth32float';
export const SAMPLES = 4;

/** The layouts of group 0 (`frame`) and of group 1 by what a pipeline draws with. */
export interface LiteLayouts {
  frame: GPUBindGroupLayout;
  mesh: GPUBindGroupLayout;
  ground: GPUBindGroupLayout;
  pair: GPUBindGroupLayout;
  one: GPUBindGroupLayout;
  final: GPUBindGroupLayout;
  mip: GPUBindGroupLayout;
}

/** Bytes of one vertex and one instance of each buffer layout below. */
export const MESH_VERTEX_BYTES = 16;
export const INSTANCE_BYTES = 80;
export const TILE_VERTEX_BYTES = 36;
export const TILE_INSTANCE_BYTES = 160;
export const SPRITE_BYTES = 48;

const rows = (from: number, count: number, stride: number): GPUVertexBufferLayout => ({
  arrayStride: stride,
  stepMode: 'instance',
  attributes: Array.from({ length: count }, (_, i) => ({ shaderLocation: from + i, offset: i * 16, format: 'float32x4' as const })),
});
const MESH: GPUVertexBufferLayout = {
  arrayStride: MESH_VERTEX_BYTES,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'unorm16x4' },
    { shaderLocation: 1, offset: 8, format: 'snorm8x4' },
    { shaderLocation: 2, offset: 12, format: 'unorm16x2' },
  ],
};
const TILE: GPUVertexBufferLayout = {
  arrayStride: TILE_VERTEX_BYTES,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'float32x3' },
    { shaderLocation: 2, offset: 24, format: 'unorm16x2' },
    { shaderLocation: 3, offset: 28, format: 'float32x2' },
  ],
};
const INSTANCE = rows(3, 5, INSTANCE_BYTES);
const TILE_INSTANCE = rows(4, 10, TILE_INSTANCE_BYTES);
const SPRITE = rows(0, 3, SPRITE_BYTES);

const OVER: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
const MIX: GPUBlendState = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'zero' } };

interface Row {
  name: LitePipelineName;
  group: Exclude<keyof LiteLayouts, 'frame'> | null;
  buffers: GPUVertexBufferLayout[];
  /** 'lit': the multisampled picture with its depth, written ('solid') or only read ('see'). */
  into: 'solid' | 'see' | 'shadow' | 'scene' | 'canvas' | 'half' | 'colour';
  blend?: GPUBlendState;
  strip?: boolean;
  cull?: boolean;
  /** A first picture (a sky, a ground, a craft) can do without it for a moment. */
  later?: boolean;
}

const TABLE: readonly Row[] = [
  { name: 'final', group: 'final', buffers: [], into: 'canvas' },
  { name: 'sky.lut', group: null, buffers: [], into: 'half' },
  { name: 'sky', group: null, buffers: [], into: 'see' },
  { name: 'ground', group: 'ground', buffers: [TILE, TILE_INSTANCE], into: 'solid', cull: true },
  { name: 'mip', group: null, buffers: [], into: 'colour' },
  { name: 'mesh', group: 'mesh', buffers: [MESH, INSTANCE], into: 'solid' },
  { name: 'mesh.shadow', group: null, buffers: [MESH, INSTANCE], into: 'shadow' },
  { name: 'clouds', group: null, buffers: [], into: 'see', blend: OVER, later: true },
  { name: 'sprites', group: null, buffers: [SPRITE], into: 'see', blend: OVER, strip: true, later: true },
  { name: 'bloom', group: 'one', buffers: [], into: 'scene', blend: MIX, later: true },
  { name: 'plume', group: null, buffers: [INSTANCE], into: 'see', blend: OVER, strip: true, later: true },
  { name: 'screen', group: 'one', buffers: [SPRITE], into: 'solid', strip: true, later: true },
  { name: 'globe', group: 'pair', buffers: [INSTANCE], into: 'solid', blend: OVER, strip: true, later: true },
];

export const LITE_PIPELINES: readonly LitePipelineName[] = TABLE.map((r) => r.name);
export const FIRST_PIPELINES: readonly LitePipelineName[] = TABLE.filter((r) => !r.later).map((r) => r.name);

/** The scene's format: rg11b10ufloat where the device can draw into it, else rgb10a2unorm under a gamma. */
export function sceneFormat(device: GPUDevice): { format: GPUTextureFormat; encoded: boolean } {
  const wide = device.features.has('rg11b10ufloat-renderable');
  return { format: wide ? 'rg11b10ufloat' : 'rgb10a2unorm', encoded: !wide };
}

/** The whole WGSL of a pipeline as it is compiled. */
export const wgslOf = (name: LitePipelineName, encoded: boolean): string => `const ENC: bool = ${encoded};\n${LITE_WGSL[name].replace('SCRIM_ROWS', String(UI_SCRIM_SLOTS * 2))}`;

export function createLayouts(device: GPUDevice): LiteLayouts {
  const F = GPUShaderStage.FRAGMENT;
  const VF = F | GPUShaderStage.VERTEX;
  const texture = (binding: number, viewDimension: GPUTextureViewDimension = '2d', visibility = F, sampleType: GPUTextureSampleType = 'float'): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { viewDimension, sampleType } });
  const uniform = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({ binding, visibility, buffer: {} });
  const layout = (label: string, entries: GPUBindGroupLayoutEntry[]): GPUBindGroupLayout => device.createBindGroupLayout({ label: `lite.${label}`, entries });
  return {
    frame: layout('frame', [
      uniform(0, VF),
      { binding: 1, visibility: F, sampler: {} },
      { binding: 2, visibility: VF, sampler: {} },
      texture(3, '2d', VF),
      texture(4),
      texture(5),
      texture(6),
      texture(7, '2d', F, 'depth'),
      { binding: 8, visibility: F, sampler: { type: 'comparison' } },
    ]),
    mesh: layout('mesh', [uniform(0, F), texture(1, '2d-array'), texture(2, '2d-array')]),
    ground: layout('ground', [texture(0, '2d-array'), texture(1, '2d-array'), texture(2, '2d-array'), texture(3, '2d-array'), texture(4, '2d', F, 'uint')]),
    pair: layout('pair', [texture(0), texture(1)]),
    one: layout('one', [texture(0)]),
    final: layout('final', [texture(0), texture(1), texture(2), uniform(3, F)]),
    mip: layout('mip', [texture(0, '2d-array'), { binding: 1, visibility: F, sampler: {} }]),
  };
}

export class LitePipelines {
  readonly made: Partial<Record<LitePipelineName, GPURenderPipeline>> = {};
  /** Names in the order they came to exist, with the milliseconds each took. */
  readonly times: { name: LitePipelineName; ms: number }[] = [];
  private asked = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly layouts: LiteLayouts,
    private readonly canvasFormat: GPUTextureFormat,
  ) {}

  get pending(): number {
    return this.asked - this.times.length;
  }

  get total(): number {
    return this.asked;
  }

  has(name: LitePipelineName): boolean {
    return this.made[name] !== undefined;
  }

  /** Create the named ones that were not asked for yet; resolves when they exist. */
  async create(names: readonly LitePipelineName[]): Promise<void> {
    const wanted = TABLE.filter((r) => names.includes(r.name) && !this.started.has(r.name));
    await Promise.all(wanted.map((r) => this.make(r)));
  }

  private readonly started = new Set<LitePipelineName>();

  private async make(row: Row): Promise<void> {
    this.started.add(row.name);
    this.asked++;
    const from = performance.now();
    const { format, encoded } = sceneFormat(this.device);
    // The module is let go once its pipeline exists: a shader holds a megabyte in a phone's GPU process while anything refers to it.
    const module = this.device.createShaderModule({ label: `lite.${row.name}`, code: wgslOf(row.name, encoded) });
    const groups = row.name === 'mip' ? [this.layouts.mip] : [this.layouts.frame, ...(row.group ? [this.layouts[row.group]] : [])];
    const target: Record<Row['into'], GPUTextureFormat | null> = { solid: format, see: format, scene: format, canvas: this.canvasFormat, half: 'rgba16float', colour: 'rgba8unorm-srgb', shadow: null };
    const color = target[row.into];
    const lit = row.into === 'solid' || row.into === 'see';
    const pipeline = await this.device.createRenderPipelineAsync({
      label: `lite.${row.name}`,
      layout: this.device.createPipelineLayout({ label: `lite.${row.name}`, bindGroupLayouts: groups }),
      vertex: { module, entryPoint: 'vs', buffers: row.buffers },
      ...(color ? { fragment: { module, entryPoint: 'fs', targets: [{ format: color, ...(row.blend ? { blend: row.blend } : {}) }] } } : {}),
      primitive: { topology: row.strip ? 'triangle-strip' : 'triangle-list', cullMode: row.cull ? 'back' : 'none' },
      multisample: { count: lit ? SAMPLES : 1 },
      ...(lit ? { depthStencil: { format: DEPTH, depthCompare: row.into === 'solid' ? ('greater' as const) : ('greater-equal' as const), depthWriteEnabled: row.into === 'solid' } } : {}),
      ...(row.into === 'shadow' ? { depthStencil: { format: DEPTH, depthCompare: 'less' as const, depthWriteEnabled: true, depthBias: 1, depthBiasSlopeScale: 1.5 } } : {}),
    });
    this.made[row.name] = pipeline;
    this.times.push({ name: row.name, ms: performance.now() - from });
  }
}
