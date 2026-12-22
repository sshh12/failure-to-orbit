/**
 * Rock field: the instances of terrain-core's RockField around the LOD observers, drawn as instanced
 * procedural meshes into the G-buffer and the near shadow cascades (body-fixed casters).
 *
 * Rocks are gathered per chunk (a cube-sphere tile of about 40 m), each chunk with the smallest rock size
 * that can still cover `rockMinPixels` on screen at the chunk's distance. A rock is visible out to
 * radius x rangePerRadius (at most rockRangeM) and grows from nothing over the outer 30 % of that range,
 * so neither a rock nor a chunk ever pops in. A collidable rock is the ellipsoidal cap of the height
 * function: its mesh is the unit rock (a broken block around the unit ball, rockMesh.ts) scaled by the cap's
 * radius and height, centred on the base point: the lower part of the block is in the ground. The rock
 * carries the near layer of the set's rock material, triplanar in its own axes and tiled at a few times its
 * own size (a pebble does not show a boulder's facets magnified); soil is banked against its foot and lies
 * in its hollows.
 */
import type { BodyDef } from '@/core/contracts/defs';
import { MATERIAL_ID, RENDER_FORMATS, type FrameContext, type RenderContext, type ShadowCascadeView } from '@/core/contracts/render';
import { dirToTile, tileUvToDir, type TileKey } from '@/core/geo/cubeSphere';
import { hash4, hashToUnit, mat3, quat, v3, type Mat3, type Vec3 } from '@/core/math';
import { coreOf, PipelineSet, type AddPipeline, type Tracked } from '@/render/core';
import type { TerrainAuthority } from '@/terrain';
import { groundUnder } from './ground';
import { regionShareAt, type GroundTable, type MaterialSet, type SurfaceParams } from './materials';
import type { LodObserverFixed } from './quadtree';
import { buildRockMesh, ROCK_LODS, ROCK_VARIANTS, ROCK_VERTEX_FLOATS, type RockMeshData } from './rockMesh';
import { tileId } from './tileMath';

export interface RockBodyInfo {
  id: string;
  def: BodyDef;
  params: SurfaceParams;
  set: MaterialSet;
  /** Linear albedo of the body's low-resolution colour map at a body-fixed direction. */
  albedoAt: (dir: Vec3) => [number, number, number];
  /** The set's region table: inside its region a rock has the albedo the table gives the rock material. */
  groundTable?: GroundTable | null;
}

const ROCK_FLOATS = 16;
const MAX_ROCKS = 98304;
const MAX_CHUNKS = 1024;
const MAX_ROCK_INSTANCES = 1 << 17;
/** Chunk queries per frame are limited by time (ms). */
const BUILD_BUDGET_MS = 0.6;
/** An observer may move this far (m) before the G-buffer lists are built again (the vertex shader applies range and scale exactly every frame; the lists only decide levels of detail and which rocks are worth a draw). */
const LIST_TOLERANCE_M = 0.02;
/** Shadow cascades with texels larger than this hold no rocks. */
const SHADOW_MAX_TEXEL = 0.6;
/** Most rocks a chunk holds (the place of a record is carried in 16 bits of its sort key). */
const MAX_CHUNK_ROCKS = 65536;
/** The bits of a single-precision radius (positive radii order as their bits do). */
const RADIUS_BITS_F = new Float32Array(1);
const RADIUS_BITS_U = new Uint32Array(RADIUS_BITS_F.buffer);

/** A chunk being gathered over frames (RockRenderer.stepBuild). */
interface BuildJob {
  /** The smallest rock gathered, m. */
  minRadius: number;
  /** Sub-cells per side of the chunk, and the next one to ask the authority for (side x side = all asked). */
  side: number;
  next: number;
  /** Rocks gathered so far: their records (ROCK_FLOATS each), their sort keys, the largest radius. */
  count: number;
  data: Float32Array;
  keys: Float64Array;
  maxRadius: number;
}

const ROCK_WGSL = /* wgsl */ `
struct RockBody {
  rot: mat3x3f,
  prevRot: mat3x3f,
  p0: vec4f,       // range per metre of rock radius, largest range (m), material id, frame body index
  p1: vec4f,       // roughness, detail layer, largest detail tiling length (m), albedo of the soil relative to a rock's tint
}
struct RockRecord {
  pos: vec4f,      // xyz = base point relative to the chunk origin (body-fixed, m), w = horizontal radius (m)
  q: vec4f,        // rock axes -> body-fixed (rock +Z = local up)
  misc: vec4f,     // vertical semi-axis (m), chunk slot, texture offset, elongation along the rock's x axis
  tint: vec4f,     // rgb = linear albedo
}
struct RockChunk { origin: vec4f, prevOrigin: vec4f }
@group(2) @binding(0) var<uniform> rockBody: RockBody;
@group(2) @binding(1) var<storage, read> rocks: array<RockRecord>;
@group(2) @binding(2) var<storage, read> chunks: array<RockChunk>;
@group(2) @binding(3) var<storage, read> rockInstances: array<u32>;

fn quatRotate(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }

struct RockVertex {
  local: vec3f,    // position in rock axes (m), after the range scale
  fixed: vec3f,    // offset from the chunk origin (body-fixed)
  pos: vec3f,      // camera-relative
  normal: vec3f,   // body-fixed
  rock: u32,
}
fn rockVertex(position: vec3f, normal: vec3f, instance: u32) -> RockVertex {
  let ri = rockInstances[instance];
  let r = rocks[ri];
  let c = chunks[u32(r.misc.y)];
  let centre = rockBody.rot * r.pos.xyz + c.origin.xyz;
  let range = min(r.pos.w * rockBody.p0.x, rockBody.p0.y);
  let grow = saturate((range - length(centre)) / (0.3 * range));
  let scale = vec3f(r.pos.w * r.misc.w, r.pos.w, r.misc.x);
  var o: RockVertex;
  o.local = position * scale * grow;
  o.fixed = quatRotate(r.q, o.local) + r.pos.xyz;
  o.pos = rockBody.rot * o.fixed + c.origin.xyz;
  o.normal = quatRotate(r.q, normalize(normal / scale));
  o.rock = ri;
  return o;
}
`;

const ROCK_GBUFFER_WGSL = /* wgsl */ `
#include "frame"
#include "gbuffer"
${ROCK_WGSL}
@group(2) @binding(4) var detailA: texture_2d_array<f32>;
@group(2) @binding(5) var detailB: texture_2d_array<f32>;
@group(2) @binding(6) var<uniform> rockMean: vec4f;

struct RockVaryings {
  @builtin(position) position: vec4f,
  @location(0) local: vec3f,
  @location(1) normal: vec3f,
  @location(2) currClip: vec4f,
  @location(3) prevClip: vec4f,
  @location(4) @interpolate(flat) rock: u32,
  @location(5) model: vec3f,
  @location(6) fixed: vec3f,
  @location(7) extra: vec2f,      // soil share at the foot, cavity (1 = open face)
}

@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f, @location(2) extra: vec2f, @builtin(instance_index) instance: u32) -> RockVaryings {
  let v = rockVertex(position, normal, instance);
  let r = rocks[v.rock];
  let c = chunks[u32(r.misc.y)];
  var o: RockVaryings;
  o.position = frame.viewProj * vec4f(v.pos, 1.0);
  o.local = v.local;
  o.normal = v.normal;
  o.currClip = frame.viewProjUnjittered * vec4f(v.pos, 1.0);
  o.prevClip = frame.prevViewProj * vec4f(rockBody.prevRot * v.fixed + c.prevOrigin.xyz, 1.0);
  o.rock = v.rock;
  o.model = position;
  o.fixed = v.fixed;
  o.extra = extra;
  return o;
}

@fragment fn fs(in: RockVaryings) -> GBufferOut {
  let r = rocks[in.rock];
  let layer = i32(rockBody.p1.y);
  // Triplanar rock texture in the rock's own axes (it turns with the rock), tiled at nine times the rock's
  // radius (never longer than the layer was made for): a hand-sized stone and a boulder both show grain,
  // pits and a facet or two, not a net of cracks.
  let p = (in.local + vec3f(r.misc.z)) / clamp(9.0 * r.pos.w, 0.6, rockBody.p1.z);
  let dpx = dpdx(p);
  let dpy = dpdy(p);
  let nm = normalize(in.model);
  var w = pow(abs(nm), vec3f(6.0));
  w /= w.x + w.y + w.z;
  var ratio = vec3f(0.0);
  var grad = vec3f(0.0);
  var rough = 0.0;
  var ao = 0.0;
  var relief = 0.0;
  for (var axis = 0; axis < 3; axis++) {
    var uv: vec2f; var dx: vec2f; var dy: vec2f; var au: vec3f; var av: vec3f;
    if (axis == 0) { uv = p.yz; dx = dpx.yz; dy = dpy.yz; au = vec3f(0.0, 1.0, 0.0); av = vec3f(0.0, 0.0, 1.0); }
    else if (axis == 1) { uv = p.zx; dx = dpx.zx; dy = dpy.zx; au = vec3f(0.0, 0.0, 1.0); av = vec3f(1.0, 0.0, 0.0); }
    else { uv = p.xy; dx = dpx.xy; dy = dpy.xy; au = vec3f(1.0, 0.0, 0.0); av = vec3f(0.0, 1.0, 0.0); }
    let a = textureSampleGrad(detailA, anisoRepeat, uv, layer, dx, dy);
    let b = textureSampleGrad(detailB, anisoRepeat, uv, layer, dx, dy);
    let nxy = b.rg * 2.0 - 1.0;
    let nz = sqrt(max(1.0 - dot(nxy, nxy), 0.04));
    ratio += w[axis] * a.rgb / max(rockMean.rgb, vec3f(1e-3));
    grad += w[axis] * (-nxy.x / nz * au - nxy.y / nz * av);
    rough += w[axis] * b.b;
    ao += w[axis] * b.a;
    relief += w[axis] * a.a;
  }
  // The mesh is one welded surface of a broken rock whose fracture faces are already planes of its vertices;
  // the smooth vertex normal shades them, with a share of the triangle's own normal (from the position
  // derivatives) that keeps their edges crisp. (With most of the shading from the triangles, the
  // tessellation itself showed as a net of facets on every rock near the eye.) The detail gradient (rock
  // axes, at one and a half times the layer's slopes) pits and roughens them.
  let nv = normalize(in.normal);
  var face = cross(dpdx(in.fixed), dpdy(in.fixed));
  let fl = length(face);
  if (fl > 0.0) { face /= fl; } else { face = nv; }
  if (dot(face, nv) < 0.0) { face = -face; }
  let nf = normalize(mix(nv, face, 0.3));
  var g = quatRotate(r.q, 1.5 * grad);
  g -= nf * dot(g, nf);
  let up = quatRotate(r.q, vec3f(0.0, 0.0, 1.0));
  let soilTint = rockBody.p1.w * r.tint.rgb;
  let cavity = saturate(in.extra.y);
  // Fracture faces differ in tone, the rock's grain shows at full contrast (crystals and vesicles survive a
  // flat light that washes out its shading); hollows are darker (dust and shade).
  let tone = mix(vec3f(luminance(ratio)), ratio, 0.6);
  var albedo = r.tint.rgb * tone * mix(0.72, 1.0, cavity);
  let id = u32(rockBody.p0.z);
  if (id == MATERIAL_REGOLITH) {
    // Level faces carry a thin film of the soil the rock sits in.
    let dust = 0.3 * smoothstep(0.6, 0.95, dot(nf, up));
    albedo = mix(albedo, soilTint, dust);
  }
  // Soil banked against the foot, reaching higher in the hollows of the face than on what stands out.
  let banked = smoothstep(0.42, 0.62, in.extra.x + 0.3 * (0.5 - relief));
  albedo = mix(albedo, soilTint, banked);
  let n = rockBody.rot * normalize(nf - g * (1.0 - 0.7 * banked));
  albedo = clamp(albedo, vec3f(0.0), vec3f(1.0));
  // Contact shading: the part of the rock near the ground sees less sky; hollows see less of everything.
  let contact = mix(0.45, 1.0, saturate(in.local.z / max(0.6 * r.misc.x, 1e-3))) * mix(0.6, 1.0, cavity);
  // Rock is fresh material: on a regolith body the opposition surge is weaker than on mature soil. There
  // the metallic channel is the RMS slope (x 2) of the facets within a pixel (shaders/lighting.ts): a rock
  // face is pitted and granular below what its normal map holds.
  let regolith = id == MATERIAL_REGOLITH;
  let param = select(0.0, 1.0, regolith);
  return gbufferPack(albedo, ao * contact, n, mix(rockBody.p1.x, rough, 0.5), select(0.0, 0.24, regolith), id, param, velocityFromClip(in.currClip, in.prevClip), vec3f(0.0));
}
`;

const ROCK_SHADOW_WGSL = /* wgsl */ `
#include "frame"
#include "shadow_pass"
${ROCK_WGSL}
@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f, @builtin(instance_index) instance: u32) -> @builtin(position) vec4f {
  let v = rockVertex(position, normal, instance);
  return shadowPass.viewProj * vec4f(v.pos, 1.0);
}
`;

interface Chunk {
  key: TileKey;
  id: number;
  centre: Vec3;
  /** Chunk origin in the body-fixed frame (float64). */
  origin: Vec3;
  /** Half diagonal of the chunk on the ground, m. */
  reach: number;
  /** Rock records (ROCK_FLOATS each) and how many; the smallest rock radius they were gathered with. */
  data: Float32Array;
  count: number;
  minRadius: number;
  /** Radius of the chunk's largest rock, m (0 without rocks). */
  maxRadius: number;
  /** The rocks' radii alone, in the order of `data` (the size searches stay within a few cache lines). */
  radii: Float32Array;
  /**
   * Of the G-buffer lists as last built: is the chunk in them, with which smallest radius, and where each
   * variant's prefix ends. The shadow lists are prefixes of the same prefixes.
   */
  listed: boolean;
  listMin: number;
  listEnd: Int32Array;
  built: boolean;
  /** A build (or a build to a smaller size) under way; the chunk draws what it holds until it is done. */
  job: BuildJob | null;
  /** Scratch of the scans: the serial of the last pass that listed the chunk. */
  mark: number;
  lastUsed: number;
  /** Offset of the chunk's rocks in the GPU rock buffer and its slot in the per-frame chunk buffer. */
  base: number;
  slot: number;
  /**
   * Rocks are stored by variant, largest first within a variant: variantStart[v] .. variantStart[v + 1] are
   * the rocks of variant v. A size threshold therefore selects a prefix of each variant's range.
   */
  variantStart: Int32Array;
  /** Distance from the camera to the nearest point of the chunk this frame, and to its centre, m. */
  near: number;
  far: number;
}

interface RockBody {
  info: RockBodyInfo;
  chunkLevel: number;
  chunkSize: number;
  chunks: Map<number, Chunk>;
  uniform: GPUBuffer;
  meanBuffer: GPUBuffer;
  group: GPUBindGroup;
  /** Disc of the height authority's data that is resident for rock queries, per observer slot. */
  loaded: ({ centre: Vec3; radius: number } | null)[];
  loading: boolean[];
  /** Instance ranges of this frame per (variant, lod), and of the shadow lists. */
  draws: Int32Array;
  active: boolean;
  bodyIndex: number;
  rot: Mat3;
  centre: Vec3;
  prevRot: Mat3;
  prevCentre: Vec3;
  rangePerRadius: number;
  /** Chunks in range of the observers: the union of the observers' scans. */
  wanted: Chunk[];
  /**
   * Per observer (the camera first): where it was when the chunks around it were last looked for, and those
   * chunks; null = to be looked for. `skipped`: nothing was looked for, the camera being far from it.
   */
  scans: ({ pos: Vec3; chunks: Chunk[]; skipped: boolean } | null)[];
  /** Where the camera was, and the range per metre of radius, when the G-buffer lists were last built. */
  listEye: Vec3 | null;
  listRangePerRadius: number;
  /** No chunk in range holds a rock (as of the last build of the lists): nothing to write or draw. */
  empty: boolean;
}

interface MeshBuffers {
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  indexCount: number;
}

/** The rock field's pipelines and the layouts they are made with (`RockRenderer.pipelines`). */
export interface RockPipelines {
  layout: GPUBindGroupLayout;
  emptyGroup: GPUBindGroup;
  gbuffer: Tracked<GPURenderPipeline>;
  shadow: Tracked<GPURenderPipeline>;
}

export class RockRenderer {
  private readonly device: GPUDevice;
  private readonly bodies: RockBody[] = [];
  private readonly meshes: MeshBuffers[] = [];
  private readonly gbuffer: Tracked<GPURenderPipeline>;
  private readonly shadow: Tracked<GPURenderPipeline>;
  /** The pipelines the frames draw with: the last ones taken from the set (`takePipelines`); null before the first. */
  private gbufferNow: GPURenderPipeline | null = null;
  private shadowNow: GPURenderPipeline | null = null;
  private readonly layout: GPUBindGroupLayout;
  private readonly rockBuffer: GPUBuffer;
  private readonly chunkBuffer: GPUBuffer;
  private readonly instanceBuffer: GPUBuffer;
  private readonly rockData = new Float32Array(MAX_ROCKS * ROCK_FLOATS);
  private readonly chunkData = new Float32Array(MAX_CHUNKS * 8);
  private readonly instances = new Uint32Array(MAX_ROCK_INSTANCES);
  /** Instance lists under construction, per (variant, level of detail): indices into the rock buffer. */
  private bucketData: Uint32Array<ArrayBuffer>[] = Array.from({ length: ROCK_VARIANTS * ROCK_LODS }, () => new Uint32Array(1024));
  private readonly bucketCount = new Int32Array(ROCK_VARIANTS * ROCK_LODS);
  private readonly shadowRanges = new Int32Array(ROCK_VARIANTS * ROCK_LODS * 2);
  /**
   * The G-buffer lists are kept from frame to frame while nothing they depend on has changed: the chunks, the
   * size threshold per metre, and the observers (to within LIST_TOLERANCE_M of where the lists were built).
   */
  private listsStale = true;
  private gbufferCount = 0;
  private gbufferTriangles = 0;
  private readonly uniformData = new Float32Array(32);
  private instanceCount = 0;
  /** Rocks in use at the front of the GPU rock buffer (chunks are appended; holes are closed by compact()). */
  private used = 0;
  private scanSerial = 0;
  private buildBudgetMs = BUILD_BUDGET_MS;
  private pending = 0;
  private frameIndex = 0;
  private triangles = 0;
  private overflow = false;
  private unbuilt = 0;
  private readonly freeSlots: number[] = Array.from({ length: MAX_CHUNKS }, (_, i) => MAX_CHUNKS - 1 - i);

  /**
   * The rock meshes of every variant and level of detail, in the order the renderer holds them (variant by
   * variant, its levels within). 10 to 22 ms of computation in all: `between` is awaited after each mesh, so
   * a start can give the thread away between two (feature.ts).
   */
  static async meshes(between: () => Promise<void>): Promise<RockMeshData[]> {
    const out: RockMeshData[] = [];
    for (let variant = 0; variant < ROCK_VARIANTS; variant++) {
      for (let lod = 0; lod < ROCK_LODS; lod++) {
        out.push(buildRockMesh(variant, lod));
        await between();
      }
    }
    return out;
  }

  /**
   * THE ROCK FIELD'S PIPELINES AND THEIR LAYOUTS, WHICH NEED NO DATA: made before the feature reads anything
   * (its start begins every pipeline of the package in its synchronous head, feature.ts). `add` adds a build to
   * the set the pipelines belong to (the core's `PipelineSet`); its owner asks `ready()` of it, calls
   * `takePipelines` when it says yes and reports busy until it has settled.
   */
  static pipelines(ctx: RenderContext, add: AddPipeline): RockPipelines {
    const device = ctx.device;
    const core = coreOf(ctx);
    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const F = GPUShaderStage.FRAGMENT;
    const layout = device.createBindGroupLayout({
      label: 'terrain.rocks',
      entries: [
        { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
        { binding: 1, visibility: VF, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: VF, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 5, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 6, visibility: F, buffer: { type: 'uniform' } },
      ],
    });
    const vertexLayout: GPUVertexBufferLayout = {
      arrayStride: ROCK_VERTEX_FLOATS * 4,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
      ],
    };
    const emptyLayout = device.createBindGroupLayout({ label: 'terrain.rocks.empty', entries: [] });
    const emptyGroup = device.createBindGroup({ layout: emptyLayout, entries: [] });
    const gbuffer = add((moduleOf) => {
      const module = moduleOf('terrain.rocks.gbuffer', ROCK_GBUFFER_WGSL);
      return device.createRenderPipeline({
        label: 'terrain.rocks.gbuffer',
        layout: device.createPipelineLayout({ bindGroupLayouts: [ctx.frameBindGroupLayout, emptyLayout, layout] }),
        vertex: { module, entryPoint: 'vs', buffers: [vertexLayout] },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [
            { format: RENDER_FORMATS.gbufferAlbedo },
            { format: RENDER_FORMATS.gbufferNormal },
            { format: RENDER_FORMATS.gbufferMaterial },
            { format: RENDER_FORMATS.gbufferVelocity },
            { format: RENDER_FORMATS.gbufferExtra },
            { format: RENDER_FORMATS.hdr },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'back' },
        depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: true, depthCompare: 'greater' },
      });
    });
    const shadow = add((moduleOf) => {
      const module = moduleOf('terrain.rocks.shadow', ROCK_SHADOW_WGSL);
      return device.createRenderPipeline({
        label: 'terrain.rocks.shadow',
        layout: device.createPipelineLayout({ bindGroupLayouts: [ctx.frameBindGroupLayout, core.shadowPassLayout, layout] }),
        vertex: { module, entryPoint: 'vs', buffers: [vertexLayout] },
        primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
        depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
      });
    });
    return { layout, emptyGroup, gbuffer, shadow };
  }

  /**
   * `pipelines`: what `RockRenderer.pipelines` returned (the feature makes them ahead of everything it reads);
   * absent, they are made here in a set of their own, which nobody asks (a renderer made without the feature
   * draws nothing). Neither the renderer's `prepare` nor its draws create a pipeline. `meshes`: what
   * `RockRenderer.meshes` returned; absent, they are built here.
   */
  constructor(
    private readonly ctx: RenderContext,
    private readonly provider: TerrainAuthority,
    infos: RockBodyInfo[],
    pipelines?: RockPipelines,
    meshes?: readonly RockMeshData[],
  ) {
    const device = (this.device = ctx.device);
    const core = coreOf(ctx);
    const made = pipelines ?? RockRenderer.pipelines(ctx, new PipelineSet(core.shaders, 'terrain rocks', (m) => core.reportError(m)).add);
    this.layout = made.layout;
    this.emptyGroup = made.emptyGroup;
    this.gbuffer = made.gbuffer;
    this.shadow = made.shadow;
    for (let variant = 0; variant < ROCK_VARIANTS; variant++) {
      for (let lod = 0; lod < ROCK_LODS; lod++) {
        const m = meshes ? meshes[variant * ROCK_LODS + lod]! : buildRockMesh(variant, lod);
        const vertexBuffer = device.createBuffer({ label: `terrain.rock.${variant}.${lod}`, size: m.vertices.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(vertexBuffer, 0, m.vertices);
        const indexBuffer = device.createBuffer({ label: `terrain.rock.${variant}.${lod}.i`, size: Math.ceil(m.indices.byteLength / 4) * 4, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
        // Buffer writes are whole 4-byte words: an odd number of 16-bit indices is padded (never drawn).
        const padded = m.indices.length % 2 === 0 ? m.indices : new Uint16Array(m.indices.length + 1);
        if (padded !== m.indices) padded.set(m.indices);
        device.queue.writeBuffer(indexBuffer, 0, padded);
        this.meshes.push({ vertexBuffer, indexBuffer, indexCount: m.indices.length });
      }
    }
    this.rockBuffer = device.createBuffer({ label: 'terrain.rocks', size: this.rockData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.chunkBuffer = device.createBuffer({ label: 'terrain.rockChunks', size: this.chunkData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.instanceBuffer = device.createBuffer({ label: 'terrain.rockInstances', size: this.instances.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

    for (const info of infos) {
      const faceSize = (Math.PI * info.def.radius) / 2;
      const chunkLevel = Math.max(0, Math.round(Math.log2(faceSize / 40)));
      const rockLayer = info.set.index.get(info.set.manifest.rockMaterial);
      if (rockLayer === undefined) throw new Error(`terrain material set "${info.set.manifest.id}": rockMaterial "${info.set.manifest.rockMaterial}" is not one of its materials`);
      const uniform = device.createBuffer({ label: `terrain.rocks.body.${info.id}`, size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const meanBuffer = device.createBuffer({ label: `terrain.rocks.mean.${info.id}`, size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const mean = info.set.manifest.materials[rockLayer]!.layers[0].meanAlbedo;
      device.queue.writeBuffer(meanBuffer, 0, new Float32Array([mean[0], mean[1], mean[2], rockLayer]));
      const group = device.createBindGroup({
        label: `terrain.rocks.${info.id}`,
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: uniform } },
          { binding: 1, resource: { buffer: this.rockBuffer } },
          { binding: 2, resource: { buffer: this.chunkBuffer } },
          { binding: 3, resource: { buffer: this.instanceBuffer } },
          { binding: 4, resource: info.set.viewNearA },
          { binding: 5, resource: info.set.viewNearB },
          { binding: 6, resource: { buffer: meanBuffer } },
        ],
      });
      this.bodies.push({
        info,
        chunkLevel,
        chunkSize: faceSize / 2 ** chunkLevel,
        chunks: new Map(),
        uniform,
        meanBuffer,
        group,
        loaded: [null, null, null, null],
        loading: [false, false, false, false],
        draws: new Int32Array(ROCK_VARIANTS * ROCK_LODS * 2),
        active: false,
        bodyIndex: 0,
        rot: mat3.identity(),
        centre: v3.zero(),
        prevRot: mat3.identity(),
        prevCentre: v3.zero(),
        rangePerRadius: 0,
        wanted: [],
        scans: [],
        listEye: null,
        listRangePerRadius: 0,
        empty: true,
      });
    }
  }

  private readonly emptyGroup: GPUBindGroup;

  /**
   * ONE STEP OF A CHUNK'S BUILD, and whether the chunk is built with it. A chunk is gathered OVER FRAMES:
   * asking the authority for every rock of a 40 m chunk down to the size the
   * camera can resolve is 1.4 ms where it holds six rocks and 8 to 10 ms where it holds two thousand (measured
   * on the lunar site), and that was one frame: 8 to 12.6 ms of this renderer in single frames below 250 m of
   * the way down, with a budget that was only tested between chunks. So the chunk is asked for sub-cell by
   * sub-cell (4 x 4, 8 x 8 or 16 x 16 by the size of the smallest rock: a cell is a query of a sixteenth to a
   * 256th of the area), one cell a step, each rock's record computed with its cell; the last step puts the
   * records in order. Until then the chunk draws what it held before.
   */
  private stepBuild(b: RockBody, c: Chunk, minRadius: number): boolean {
    let job = c.job;
    if (!job) {
      const side = minRadius >= 0.2 ? 4 : minRadius >= 0.05 ? 8 : 16;
      job = c.job = { minRadius, side, next: 0, count: 0, data: new Float32Array(64 * ROCK_FLOATS), keys: new Float64Array(64), maxRadius: 0 };
    }
    if (job.next < job.side * job.side) {
      this.gatherCell(b, c, job);
      job.next++;
      return false;
    }
    // By shape, largest first (a size threshold then selects a prefix of each shape): one numeric sort of
    // keys that carry the shape, the radius' own bits (descending) and the place of the record.
    const n = Math.min(job.count, MAX_CHUNK_ROCKS);
    const order = job.keys.subarray(0, n).sort();
    const out = new Float32Array(n * ROCK_FLOATS);
    const radii = new Float32Array(n);
    c.variantStart.fill(n);
    for (let i = 0; i < n; i++) {
      const from = (order[i]! % 65536) * ROCK_FLOATS;
      const o = i * ROCK_FLOATS;
      for (let k = 0; k < ROCK_FLOATS; k++) out[o + k] = job.data[from + k]!;
      radii[i] = out[o + 3]!;
      const variant = out[o + 15]!;
      for (let v = variant; v >= 0 && c.variantStart[v]! > i; v--) c.variantStart[v] = i;
    }
    c.data = out;
    c.count = n;
    c.minRadius = job.minRadius;
    c.maxRadius = job.maxRadius;
    c.radii = radii;
    c.listed = false;
    c.built = true;
    c.job = null;
    this.place(c);
    this.listsStale = true;
    return true;
  }

  /** The rocks of one sub-cell of a chunk under construction: asked of the authority, their records computed. */
  private gatherCell(b: RockBody, c: Chunk, job: BuildJob): void {
    const id = b.info.id;
    const R = b.info.def.radius;
    const side = job.side;
    const level = b.chunkLevel + Math.log2(side);
    const sub: TileKey = { face: c.key.face, level, x: c.key.x * side + (job.next % side), y: c.key.y * side + Math.floor(job.next / side) };
    const found = this.provider.rocksNear(id, tileUvToDir(sub, 0.5, 0.5), (c.reach / side) * 1.05, job.minRadius).filter((rock) => {
      const tile = dirToTile(rock.dir, level).key;
      return tile.face === sub.face && tile.x === sub.x && tile.y === sub.y;
    });
    if (found.length === 0) return;
    if (job.count + found.length > job.keys.length) {
      const size = Math.max(2 * job.keys.length, job.count + found.length);
      const data = new Float32Array(size * ROCK_FLOATS);
      data.set(job.data.subarray(0, job.count * ROCK_FLOATS));
      const keys = new Float64Array(size);
      keys.set(job.keys.subarray(0, job.count));
      job.data = data;
      job.keys = keys;
    }
    const out = job.data;
    const collideRadius = 0.25;
    const band = b.chunkSize / 2 ** (b.info.def.terrain!.maxRenderLevel - b.chunkLevel) / 32;
    // Colour: the ground's own (the body's low-resolution albedo map) times the rock scale; where the ground
    // takes its colour from its materials (the imagery there is a graded picture, not an albedo), the rock
    // material's own albedo.
    const anchored = b.info.params.anchorNear > 0.5;
    const rockLayer = b.info.set.index.get(b.info.set.manifest.rockMaterial)!;
    const rockId = b.info.set.manifest.rockMaterial;
    let tint = anchored ? (b.info.set.manifest.anchorAlbedo[rockId] ?? b.info.set.manifest.materials[rockLayer]!.layers[0].meanAlbedo) : b.info.albedoAt(c.centre);
    // Inside a region with a table of its own the rock material is what that table makes of it (by the share of
    // the region's feather, as the ground under it): a block of limestone on a desert, not of basalt.
    const ground = b.info.groundTable;
    const own = anchored && ground ? ground.table.anchorAlbedo[rockId] : undefined;
    if (own && ground) {
      const share = regionShareAt(ground.region, v3.normalize(c.centre));
      if (share > 0) tint = [tint[0] + (own[0] - tint[0]) * share, tint[1] + (own[1] - tint[1]) * share, tint[2] + (own[2] - tint[2]) * share];
    }
    // (No lift over the material's albedo: a block of clinker is as dark as the flow it broke from. With one
    // and a half times the mean of the photographs the blocks were pale boxes on dark ground.)
    const scale = b.info.params.rockAlbedoScale;
    for (const rock of found) {
      const n = job.count++;
      // The height authority names six variants; the seed doubles them, so that neighbours of one variant differ.
      const variant = ((rock.variant % 6) + 6 * (hash4(rock.seed, 9, 0, 0) & 1)) % ROCK_VARIANTS;
      RADIUS_BITS_F[0] = rock.radius;
      job.keys[n] = (variant * 4294967296 + (4294967295 - RADIUS_BITS_U[0]!)) * 65536 + (n % 65536);
      if (rock.radius > job.maxRadius) job.maxRadius = rock.radius;
      const u1 = hashToUnit(hash4(rock.seed, 1, 0, 0));
      const u2 = hashToUnit(hash4(rock.seed, 2, 0, 0));
      const u3 = hashToUnit(hash4(rock.seed, 3, 0, 0));
      // Vertical semi-axis: the cap the height function carries for a collidable rock, else from the seed
      // (a loose block stands about as high as it is wide: 0.4 - 0.8 of its radius drew half-buried domes).
      let cap = rock.radius * (0.55 + 0.55 * u1);
      if (rock.radius >= collideRadius) {
        const bump = this.provider.heightAt(id, rock.dir, band) - rock.baseHeight;
        if (bump > 0.1 * rock.radius) cap = bump;
      }
      const base = v3.scale(rock.dir, R + rock.baseHeight);
      // Rock axes: +Z along the local vertical, turned about it by the seed, tilted a little.
      const up = quat.fromTo({ x: 0, y: 0, z: 1 }, rock.dir);
      const yaw = quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, u2 * 2 * Math.PI);
      const tilt = quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, (u3 - 0.5) * 0.35);
      const q = quat.mul(up, quat.mul(yaw, tilt));
      const o = n * ROCK_FLOATS;
      out[o] = base.x - c.origin.x;
      out[o + 1] = base.y - c.origin.y;
      out[o + 2] = base.z - c.origin.z;
      out[o + 3] = rock.radius;
      out[o + 4] = q.x;
      out[o + 5] = q.y;
      out[o + 6] = q.z;
      out[o + 7] = q.w;
      out[o + 8] = cap;
      out[o + 9] = c.slot;
      out[o + 10] = u1 * 7;
      // Elongated along one horizontal axis (never narrower than the collision cap).
      out[o + 11] = 1 + 0.5 * hashToUnit(hash4(rock.seed, 4, 0, 0));
      const shade = scale * (0.85 + 0.3 * u3);
      out[o + 12] = Math.min(1, tint[0] * shade);
      out[o + 13] = Math.min(1, tint[1] * shade);
      out[o + 14] = Math.min(1, tint[2] * shade);
      out[o + 15] = variant;
    }
  }

  /**
   * Give a built chunk its place in the GPU rock buffer: appended, and only its own records are sent (every
   * build used to pack and send the rocks of every chunk again). A chunk that is built again leaves a hole;
   * the holes are closed when the end of the buffer is reached.
   */
  private place(c: Chunk): void {
    if (c.count === 0) {
      c.base = 0;
      return;
    }
    if (this.used + c.count > MAX_ROCKS) this.compact();
    if (this.used + c.count > MAX_ROCKS) {
      if (!this.overflow) {
        this.overflow = true;
        coreOf(this.ctx).reportError('terrain rocks: rock buffer is full; distant rocks are missing');
      }
      c.base = -1;
      return;
    }
    c.base = this.used;
    this.rockData.set(c.data.subarray(0, c.count * ROCK_FLOATS), this.used * ROCK_FLOATS);
    this.device.queue.writeBuffer(this.rockBuffer, this.used * ROCK_FLOATS * 4, this.rockData, this.used * ROCK_FLOATS, c.count * ROCK_FLOATS);
    this.used += c.count;
  }

  /** Lay every built chunk's rocks out again from the front of the GPU rock buffer. */
  private compact(): void {
    this.listsStale = true;
    let n = 0;
    for (const b of this.bodies) {
      for (const c of b.chunks.values()) {
        if (!c.built || c.count === 0) continue;
        if (n + c.count > MAX_ROCKS) {
          c.base = -1;
          continue;
        }
        c.base = n;
        this.rockData.set(c.data.subarray(0, c.count * ROCK_FLOATS), n * ROCK_FLOATS);
        n += c.count;
      }
    }
    this.used = n;
    if (n > 0) this.device.queue.writeBuffer(this.rockBuffer, 0, this.rockData, 0, n * ROCK_FLOATS);
  }

  /** Ground height above the reference radius under a direction, m (coarse: for range decisions only). On a loaded body only. */
  private groundHeight(b: RockBody, dir: Vec3): number {
    return this.provider.heightAt(b.info.id, dir, 20);
  }

  /**
   * The authority does not hold the body (not yet, or no longer): a body that is not loaded has no heights
   * and so no rocks (ground.ts). The discs this renderer held on it went with it, and the chunks in range are
   * looked for again in the frame that finds the body loaded; nothing is asked of the authority until then.
   */
  private forgetHeights(b: RockBody): void {
    b.loaded.fill(null);
    b.scans.fill(null);
  }

  /**
   * The chunks within range of ONE observer (and the height disc the rock queries around it need): none where
   * no ground is within range; null where the authority does not hold the body.
   */
  private scanObserver(b: RockBody, o: LodObserverFixed, oi: number): Chunk[] | null {
    const range = b.info.params.rockRangeM;
    const R = b.info.def.radius;
    // Before any height is asked for: is ground within range at all, and does the authority hold the body?
    const under = groundUnder(this.provider, b.info.id, b.info.def.terrain!.maxElevation, o.r - R, o.dir, range);
    if (under.state === 'unloaded') return null;
    if (under.state !== 'near') return [];
    const ground = under.height;
    // Height data for the rock queries around this observer (pinned under its own slot).
    const loaded = b.loaded[oi];
    const groundPos = v3.scale(o.dir, R + ground);
    if (!b.loading[oi] && (!loaded || v3.dist(loaded.centre, groundPos) > 0.5 * range)) {
      b.loading[oi] = true;
      this.pending++;
      const radius = 2 * range;
      this.provider.ensureLoaded(b.info.id, o.dir, radius, `terrain-render:rocks:${oi}`).then(
        () => {
          b.loaded[oi] = { centre: groundPos, radius };
          b.loading[oi] = false;
          if (oi < b.scans.length) b.scans[oi] = null;
          this.pending--;
        },
        (e: unknown) => {
          b.loading[oi] = false;
          this.pending--;
          coreOf(this.ctx).reportError(`terrain rocks: ${e instanceof Error ? e.message : String(e)}`);
        },
      );
    }
    const out: Chunk[] = [];
    if (!loaded) return out;
    // Sample the tangent plane on a grid finer than the chunks; the tile under each sample is a chunk.
    const east = v3.normalize(v3.cross(Math.abs(o.dir.z) < 0.99 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 }, o.dir));
    const north = v3.cross(o.dir, east);
    const step = 0.5 * b.chunkSize;
    const steps = Math.ceil((range + b.chunkSize) / step);
    const mark = ++this.scanSerial;
    for (let j = -steps; j <= steps; j++) {
      for (let i = -steps; i <= steps; i++) {
        if (Math.hypot(i, j) * step > range + 2 * b.chunkSize) continue;
        const dir = v3.normalize(v3.add(v3.scale(o.dir, R), v3.add(v3.scale(east, i * step), v3.scale(north, j * step))));
        const key = dirToTile(dir, b.chunkLevel).key;
        const id = tileId(key.face, key.level, key.x, key.y);
        let c = b.chunks.get(id);
        if (!c) {
          const slot = this.freeSlots.pop();
          if (slot === undefined) continue;
          const centre = tileUvToDir(key, 0.5, 0.5);
          c = {
            key,
            id,
            centre,
            origin: v3.scale(centre, R + this.groundHeight(b, centre)),
            reach: 0.75 * b.chunkSize * 1.3,
            data: new Float32Array(0),
            count: 0,
            minRadius: Infinity,
            maxRadius: 0,
            radii: new Float32Array(0),
            listed: false,
            listMin: 0,
            listEnd: new Int32Array(ROCK_VARIANTS),
            built: false,
            job: null,
            mark: 0,
            lastUsed: -1,
            base: 0,
            slot,
            variantStart: new Int32Array(ROCK_VARIANTS + 1),
            near: 0,
            far: 0,
          };
          b.chunks.set(id, c);
        }
        if (c.mark === mark) continue;
        c.mark = mark;
        // Only inside the disc whose height data is resident.
        if (v3.dist(c.origin, loaded.centre) + c.reach > loaded.radius) continue;
        out.push(c);
      }
    }
    return out;
  }

  /**
   * Which chunks are wanted: those around every observer near the ground, scanned again for an observer when
   * THAT observer has moved a quarter of a chunk (the camera in orbit moves every frame; a craft that stands
   * on the ground does not). The G-buffer lists are stale only when the set of wanted chunks has changed: a
   * scan that finds what the last one found leaves them (with two bodies in the frame the far body's scan ran
   * in every frame, its fixed frame turning under the camera, and the near body's lists were made again every
   * frame: the rock field's 0.3 to 0.5 ms of a frame at rest on the Moon).
   *
   * An observer that the camera is far from has no rock on screen (the shader draws a rock within its range
   * of the CAMERA): what was scanned around it while it stood still is kept (the camera may come back: the
   * map view), and once it moves nothing is scanned for it until the camera is near again.
   */
  private scanChunks(b: RockBody, observers: readonly LodObserverFixed[]): void {
    const count = Math.min(observers.length, 4);
    let changed = false;
    if (b.scans.length !== count) {
      while (b.scans.length < count) b.scans.push(null);
      b.scans.length = count;
      changed = true;
    }
    const camera = observers[0]!.pos;
    const reach = 2.5 * b.info.params.rockRangeM + 2 * b.chunkSize;
    for (let oi = 0; oi < count; oi++) {
      const o = observers[oi]!;
      const s = b.scans[oi] ?? null;
      const far = oi > 0 && v3.dist(o.pos, camera) > reach;
      const still = s !== null && v3.dist(o.pos, s.pos) <= 0.25 * b.chunkSize;
      if (still && (!s.skipped || far)) continue;
      if (far) {
        if (s !== null && s.chunks.length > 0) changed = true;
        b.scans[oi] = { pos: v3.clone(o.pos), chunks: [], skipped: true };
        continue;
      }
      const chunks = this.scanObserver(b, o, oi);
      if (chunks === null) {
        // A body is loaded or not for every observer alike: with it out, nothing is placed for any of them.
        if (b.wanted.length > 0) this.listsStale = true;
        b.wanted.length = 0;
        this.forgetHeights(b);
        return;
      }
      if (chunks.length > 0 || s === null || s.chunks.length > 0) changed = true;
      b.scans[oi] = { pos: v3.clone(o.pos), chunks, skipped: false };
    }
    if (!changed) return;
    const mark = ++this.scanSerial;
    const next: Chunk[] = [];
    for (const s of b.scans) {
      if (!s) continue;
      for (const c of s.chunks) {
        if (c.mark === mark) continue;
        c.mark = mark;
        next.push(c);
      }
    }
    if (next.length !== b.wanted.length || next.some((c, i) => c !== b.wanted[i])) this.listsStale = true;
    b.wanted = next;
  }

  prepare(frame: FrameContext, active: { id: string; bodyIndex: number; observers: readonly LodObserverFixed[] }[]): void {
    this.frameIndex = frame.frameIndex;
    this.instanceCount = 0;
    this.triangles = 0;
    this.unbuilt = 0;
    const t0 = performance.now();
    let stepped = false;
    const pixelAngle = (2 * Math.tan(frame.camera.fovY / 2)) / frame.renderSize[1];
    for (const b of this.bodies) {
      const a = active.find((x) => x.id === b.info.id);
      const wasActive = b.active;
      b.active = false;
      if (!a) {
        if (wasActive) this.listsStale = true;
        continue;
      }
      const p = b.info.params;
      const pose = frame.bodies[a.bodyIndex]!;
      b.bodyIndex = a.bodyIndex;
      b.rot = mat3.fromQuat(pose.qFixedToRoot);
      b.prevRot = mat3.fromQuat(pose.prevQFixedToRoot);
      b.centre = pose.centerRelCam;
      b.prevCentre = pose.prevCenterRelCam;
      b.rangePerRadius = 2 / (Math.max(p.rockMinPixels, 0.5) * pixelAngle);
      const range = p.rockRangeM;

      // Which chunks are in range changes slowly: an observer's are looked for again when it has moved a quarter chunk.
      this.scanChunks(b, a.observers);
      // The authority let go of the body since the scan (the observers stood still): as in the scan, a body
      // that is not loaded has no rocks.
      if (b.wanted.length > 0 && !this.provider.bodyLoaded(b.info.id)) {
        b.wanted.length = 0;
        this.forgetHeights(b);
      }
      if (b.wanted.length === 0) {
        if (wasActive) this.listsStale = true;
        continue;
      }

      // Distances of this frame, and the chunks to build or refine (nearest first, within the time budget).
      // A chunk is kept while ANY observer is within range of it; what it must hold, and whether it is listed,
      // is decided by the CAMERA's distance alone (the first observer): the shader draws a rock within its
      // range of the camera, so a chunk around a craft the camera is far from draws nothing.
      const camera = a.observers[0]!.pos;
      let work: Chunk[] | null = null;
      for (const c of b.wanted) {
        let nearest = Infinity;
        for (const o of a.observers) {
          const d = v3.dist(c.origin, o.pos) - c.reach;
          if (d < nearest) nearest = d;
        }
        if (nearest <= range) c.lastUsed = this.frameIndex;
        const near = Math.max(0, v3.dist(c.origin, camera) - c.reach);
        c.near = near;
        if (near > range) continue;
        const need = Math.max(p.rockMinRadiusM, near / b.rangePerRadius);
        if (!c.built || c.minRadius > need * 1.05 + 1e-6) (work ??= []).push(c);
      }
      if (work) {
        work.sort((x, y) => x.near - y.near);
        for (const c of work) {
          // Well below what is needed now, so that the chunk is not rebuilt for every metre of approach;
          // never below the smallest rock the body draws as a mesh (smaller stones are in the detail layers).
          // (A build under way keeps the size it was begun with.)
          const target = c.job ? c.job.minRadius : Math.max(p.rockMinRadiusM, (c.near / b.rangePerRadius) * 0.75);
          // (One step a frame whatever the clock says, as the tile uploads have their one tile: a slow frame
          // must not stop the field from being gathered.)
          let built = false;
          while (!built && (!stepped || performance.now() - t0 < this.buildBudgetMs)) {
            built = this.stepBuild(b, c, target);
            stepped = true;
          }
          if (!built) this.unbuilt++;
        }
      }
      // Forget chunks that have not been in range for a while (their rocks become a hole in the GPU buffer).
      if (this.frameIndex % 120 === 0) {
        for (const [id, c] of b.chunks) {
          if (c.lastUsed < this.frameIndex - 600 && !b.wanted.includes(c)) {
            b.chunks.delete(id);
            this.freeSlots.push(c.slot);
          }
        }
      }
      if (!wasActive) this.listsStale = true;
      b.active = true;
      const eye = b.listEye;
      if (eye === null || b.listRangePerRadius !== b.rangePerRadius || v3.dist(camera, eye) > LIST_TOLERANCE_M) this.listsStale = true;

      // Chunk origins of this frame, relative to the camera (of the chunks within its range that hold rocks).
      for (const c of b.wanted) {
        if (c.near > range || c.count === 0) continue;
        const g = c.origin;
        const m = b.rot;
        const q = b.prevRot;
        const o = c.slot * 8;
        const d = this.chunkData;
        d[o] = m[0] * g.x + m[1] * g.y + m[2] * g.z + b.centre.x;
        d[o + 1] = m[3] * g.x + m[4] * g.y + m[5] * g.z + b.centre.y;
        d[o + 2] = m[6] * g.x + m[7] * g.y + m[8] * g.z + b.centre.z;
        d[o + 4] = q[0] * g.x + q[1] * g.y + q[2] * g.z + b.prevCentre.x;
        d[o + 5] = q[3] * g.x + q[4] * g.y + q[5] * g.z + b.prevCentre.y;
        d[o + 6] = q[6] * g.x + q[7] * g.y + q[8] * g.z + b.prevCentre.z;
        c.far = Math.sqrt(d[o]! * d[o]! + d[o + 1]! * d[o + 1]! + d[o + 2]! * d[o + 2]!);
      }
    }
    const rebuild = this.listsStale;
    if (!rebuild) {
      this.instanceCount = this.gbufferCount;
      this.triangles = this.gbufferTriangles;
    }
    for (const b of this.bodies) {
      if (!b.active) continue;
      if (rebuild) {
        this.buildDraws(b, pixelAngle);
        b.listEye = v3.clone(active.find((x) => x.id === b.info.id)!.observers[0]!.pos);
        b.listRangePerRadius = b.rangePerRadius;
        b.empty = !b.wanted.some((c) => c.listed);
      }
      if (b.empty) continue;
      const u = this.uniformData;
      const m = b.rot;
      const pm = b.prevRot;
      u.set([m[0], m[3], m[6], 0, m[1], m[4], m[7], 0, m[2], m[5], m[8], 0], 0);
      u.set([pm[0], pm[3], pm[6], 0, pm[1], pm[4], pm[7], 0, pm[2], pm[5], pm[8], 0], 12);
      const hapke = b.info.def.render.surface!.brdf === 'hapke';
      u.set([b.rangePerRadius, b.info.params.rockRangeM, hapke ? MATERIAL_ID.regolith : MATERIAL_ID.terrain, b.bodyIndex], 24);
      const rockLayer = b.info.set.index.get(b.info.set.manifest.rockMaterial)!;
      u.set([b.info.params.rockRoughness, rockLayer, b.info.params.detailScale0M, b.info.params.anchorNear > 0.5 ? 0.85 : 1 / Math.max(b.info.params.rockAlbedoScale, 1e-3)], 28);
      this.device.queue.writeBuffer(b.uniform, 0, u);
    }
    if (rebuild) {
      this.listsStale = false;
      this.gbufferCount = this.instanceCount;
      this.gbufferTriangles = this.triangles;
    }
    if (this.bodies.some((b) => b.active && !b.empty)) {
      this.device.queue.writeBuffer(this.chunkBuffer, 0, this.chunkData);
      if (rebuild && this.instanceCount > 0) this.device.queue.writeBuffer(this.instanceBuffer, 0, this.instances, 0, this.instanceCount);
    }
  }

  /**
   * Main-thread time a frame may spend gathering chunks, ms (default BUILD_BUDGET_MS; a loading screen that
   * nobody watches the frames of raises it with the upload budget). A step that begins inside it is finished,
   * and a frame takes one step whatever the budget (0: exactly one).
   */
  setBuildBudget(ms: number): void {
    this.buildBudgetMs = Math.max(0, ms);
  }

  /** Append the rock indices from .. to - 1 to a list. */
  private pushRange(bucket: number, from: number, to: number): void {
    const n = to - from;
    if (n <= 0) return;
    const count = this.bucketCount[bucket]!;
    let data = this.bucketData[bucket]!;
    if (count + n > data.length) {
      const grown = new Uint32Array(Math.max(2 * data.length, count + n));
      grown.set(data.subarray(0, count));
      this.bucketData[bucket] = data = grown;
    }
    for (let i = 0; i < n; i++) data[count + i] = from + i;
    this.bucketCount[bucket] = count + n;
  }

  /**
   * End of the prefix of a chunk's rocks start .. end - 1 (one variant, largest first) whose radius is at
   * least minRadius.
   */
  private static prefixEnd(radii: Float32Array, start: number, end: number, minRadius: number): number {
    let lo = start;
    let hi = end;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (radii[mid]! >= minRadius) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Move the lists built by pushRange into the instance buffer; returns nothing, fills `ranges` (start, count per list). */
  private flushBuckets(ranges: Int32Array): void {
    for (let k = 0; k < this.bucketCount.length; k++) {
      const count = Math.min(this.bucketCount[k]!, MAX_ROCK_INSTANCES - this.instanceCount);
      ranges[k * 2] = this.instanceCount;
      ranges[k * 2 + 1] = count;
      if (count > 0) this.instances.set(this.bucketData[k]!.subarray(0, count), this.instanceCount);
      this.instanceCount += count;
    }
  }

  /**
   * Instance lists of the G-buffer pass, per (variant, level of detail). A rock is in while it can cover
   * rockMinPixels: within a chunk that is a prefix of each variant's rocks (largest first), found with
   * the chunk's nearest distance; the vertex shader applies the exact per-rock range and scale. Only the
   * rocks large enough for a finer level of detail are walked one by one.
   */
  private buildDraws(b: RockBody, pixelAngle: number): void {
    this.bucketCount.fill(0);
    const range = b.info.params.rockRangeM;
    const rpr2 = b.rangePerRadius * b.rangePerRadius;
    const range2 = range * range;
    // Squared size thresholds of the levels of detail: (pixels)^2 = 4 r^2 / (d^2 pixelAngle^2).
    const k = 4 / (pixelAngle * pixelAngle);
    for (const c of b.wanted) {
      c.listed = false;
      if (!c.built || c.base < 0 || c.lastUsed !== this.frameIndex || c.near >= range) continue;
      const d = c.data;
      const radii = c.radii;
      const minRadius = c.near / b.rangePerRadius;
      if (c.maxRadius < minRadius) continue;
      c.listed = true;
      c.listMin = minRadius;
      // A rock below this radius is under the size of the middle level of detail even at the chunk's
      // nearest point: that tail of every variant's prefix goes to the coarse list as it stands (a rock
      // of it that lies beyond its own range is drawn with scale 0 by the vertex shader). Only the larger
      // rocks in front of it are looked at one by one.
      const coarseRadius = c.near * Math.sqrt(484 / k);
      // The camera in the chunk's own (body-fixed) axes: a rock's distance is then three subtractions.
      const slotBase = c.slot * 8;
      const ox = -this.chunkData[slotBase]!;
      const oy = -this.chunkData[slotBase + 1]!;
      const oz = -this.chunkData[slotBase + 2]!;
      const cx = b.rot[0] * ox + b.rot[3] * oy + b.rot[6] * oz;
      const cy = b.rot[1] * ox + b.rot[4] * oy + b.rot[7] * oz;
      const cz = b.rot[2] * ox + b.rot[5] * oy + b.rot[8] * oz;
      for (let v = 0; v < ROCK_VARIANTS; v++) {
        const start = c.variantStart[v]!;
        const end = RockRenderer.prefixEnd(radii, start, c.variantStart[v + 1]!, minRadius);
        c.listEnd[v] = end;
        if (end === start) continue;
        // (The chunks around the camera hold the small stones, and most of those are beyond their own
        // range from the far side of the chunk: there every rock is looked at.)
        const fine = c.near < 2 * b.chunkSize ? end : RockRenderer.prefixEnd(radii, start, end, coarseRadius);
        for (let i = start; i < fine; i++) {
          const o = i * ROCK_FLOATS;
          const radius = radii[i]!;
          const dx = d[o]! - cx;
          const dy = d[o + 1]! - cy;
          const dz = d[o + 2]! - cz;
          const d2 = dx * dx + dy * dy + dz * dz;
          const r2 = radius * radius;
          if (d2 >= r2 * rpr2 || d2 >= range2) continue;
          const pixels2 = (k * r2) / (d2 > 0.0025 ? d2 : 0.0025);
          this.pushRange(v * ROCK_LODS + (pixels2 > 8100 ? 0 : pixels2 > 484 ? 1 : 2), c.base + i, c.base + i + 1);
        }
        this.pushRange(v * ROCK_LODS + 2, c.base + fine, c.base + end);
      }
    }
    this.flushBuckets(b.draws);
    for (let j = 0; j < this.bucketCount.length; j++) this.triangles += (b.draws[j * 2 + 1]! * this.meshes[j]!.indexCount) / 3;
  }

  /**
   * Every pipeline of the set is current (its owner asked `ready()`): the frames draw with these from now on
   * (`get()` creates nothing then). Until the next call they draw with what they have.
   */
  takePipelines(): void {
    this.gbufferNow = this.gbuffer.get();
    this.shadowNow = this.shadow.get();
  }

  drawGBuffer(pass: GPURenderPassEncoder): void {
    // (The last pipeline taken from the set; none yet: nothing is drawn, and the set's owner is not idle.)
    const pipeline = this.gbufferNow;
    if (!pipeline) return;
    let set = false;
    for (const b of this.bodies) {
      if (!b.active || b.empty) continue;
      if (!set) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(1, this.emptyGroup);
        set = true;
      }
      pass.setBindGroup(2, b.group);
      for (let k = 0; k < ROCK_VARIANTS * ROCK_LODS; k++) {
        const count = b.draws[k * 2 + 1]!;
        if (count === 0) continue;
        const m = this.meshes[k]!;
        pass.setVertexBuffer(0, m.vertexBuffer);
        pass.setIndexBuffer(m.indexBuffer, 'uint16');
        pass.drawIndexed(m.indexCount, count, 0, 0, b.draws[k * 2]!);
      }
    }
  }

  /**
   * Rocks are body-fixed casters: they go into every cascade of their body that is fine enough to hold them.
   * Only rocks that are drawn cast: the lists are prefixes of the same chunks, and the vertex shader gives a
   * rock beyond its own range the same scale 0 as in the G-buffer.
   */
  drawShadow(pass: GPURenderPassEncoder, cascade: ShadowCascadeView, bodyId: string): void {
    if (cascade.texelSize > SHADOW_MAX_TEXEL) return;
    const pipeline = this.shadowNow;
    const b = this.bodies.find((x) => x.info.id === bodyId);
    if (!pipeline || !b || !b.active || b.empty) return;
    const m = cascade.viewProj;
    // A rock smaller than half a texel leaves no mark in the map.
    const texelRadius = 0.5 * cascade.texelSize;
    // The coarsest mesh that still has the silhouette at this texel size.
    const middleRadius = 24 * cascade.texelSize;
    const ndcPerMetre = 1 / (cascade.texelSize * 1024);
    const start0 = this.instanceCount;
    this.bucketCount.fill(0);
    for (const c of b.wanted) {
      if (!c.listed || c.base < 0 || c.maxRadius < texelRadius) continue;
      // The chunk against the cascade's rectangle (its casters reach a little beyond its own footprint).
      const o = c.slot * 8;
      const px = this.chunkData[o]!;
      const py = this.chunkData[o + 1]!;
      const pz = this.chunkData[o + 2]!;
      const margin = 1 + (c.reach + 4) * ndcPerMetre;
      if (Math.abs(m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!) > margin || Math.abs(m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!) > margin) continue;
      const radii = c.radii;
      const search = texelRadius > c.listMin;
      const coarseOnly = c.maxRadius < middleRadius;
      for (let v = 0; v < ROCK_VARIANTS; v++) {
        const start = c.variantStart[v]!;
        const end = search ? RockRenderer.prefixEnd(radii, start, c.listEnd[v]!, texelRadius) : c.listEnd[v]!;
        if (end === start) continue;
        const middle = coarseOnly ? start : RockRenderer.prefixEnd(radii, start, end, middleRadius);
        this.pushRange(v * ROCK_LODS + 1, c.base + start, c.base + middle);
        this.pushRange(v * ROCK_LODS + 2, c.base + middle, c.base + end);
      }
    }
    const ranges = this.shadowRanges;
    this.flushBuckets(ranges);
    if (this.instanceCount === start0) return;
    this.device.queue.writeBuffer(this.instanceBuffer, start0 * 4, this.instances, start0, this.instanceCount - start0);
    pass.setPipeline(pipeline);
    pass.setBindGroup(2, b.group);
    for (let k = 0; k < this.bucketCount.length; k++) {
      const count = ranges[k * 2 + 1]!;
      if (count === 0) continue;
      const mesh = this.meshes[k]!;
      pass.setVertexBuffer(0, mesh.vertexBuffer);
      pass.setIndexBuffer(mesh.indexBuffer, 'uint16');
      pass.drawIndexed(mesh.indexCount, count, 0, 0, ranges[k * 2]!);
    }
  }

  isIdle(): boolean {
    return this.pending === 0 && this.unbuilt === 0;
  }

  /** `unbuilt`: chunks within the camera's range that the last frame left not built down to what the camera resolves (they draw what they held). */
  stats(): { instances: number; chunks: number; triangles: number; unbuilt: number } {
    return { instances: this.instanceCount, chunks: this.bodies.reduce((a, b) => a + b.chunks.size, 0), triangles: Math.round(this.triangles), unbuilt: this.unbuilt };
  }

  dispose(): void {
    this.rockBuffer.destroy();
    this.chunkBuffer.destroy();
    this.instanceBuffer.destroy();
    for (const m of this.meshes) {
      m.vertexBuffer.destroy();
      m.indexBuffer.destroy();
    }
  }
}
