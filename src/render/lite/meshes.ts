/**
 * Solid things of the lite renderer: meshes of 16 bytes a vertex (core/packs/mesh.ts), each drawn as one draw for all its places.
 * What a mesh is of does not matter here: a pack's piece, a generator's model, or many of them put together (assembly.ts). The
 * pictures on them are small maps in two texture arrays.
 */
import type { FrameContext, MeshData, ModelData, PbrMaterialDef } from '@/core/contracts/render';
import type { Vec3, Vec3Tuple } from '@/core/math';
import type { InstanceLook, MeshBatch, MeshInstance, ModelHandle, ModelOptions } from '../core/mesh/meshSystem';
import { inPicture, pixelsOf, type PlaceView } from '../shared/placeThings';
import { instanceRows } from '../core/mesh/instanceRows';
import type { LiteMemory } from './memory';
import { INSTANCE_BYTES, MESH_VERTEX_BYTES } from './pipelines';
import { LITE_MATERIALS } from './shaders';
import type { MaterialMaps } from './textures';

export const INSTANCE_FLOATS = INSTANCE_BYTES / 4;
const MATERIAL_FLOATS = 16;
/** Places of one frame: craft, structures, cloth, cabins. */
export const MAX_INSTANCES = 1600;
/** The picture is a small one: a coarser form replaces a finer one sooner by this factor. */
const LOD_BIAS = 0.7;
const LOD_PIXELS: readonly number[] = [220, 60, 16];
/** Under this many pixels a thing is not drawn. */
const SMALLEST_PIXELS = 1.5;
/** A surface hotter than this glows, K. */
export const GLOWS_FROM = 700;
const NO_TINT = [1, 1, 1, 0] as const;

/** The texture coordinates of a vertex are fractions of one of these many tiles: letters need the fine one, long walls the wide one. */
const UV_RANGES = [2, 16, 128, 1024] as const;

/** One mesh ready to upload: vertices of MESH_VERTEX_BYTES, then its indices; what is cut out comes last (it casts no shadow). */
export interface PackedMesh {
  vertices: ArrayBuffer;
  indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  /** Indices in front of the first cut-out material. */
  solid: number;
  /** Corner and side of the cube the positions are fractions of. */
  box: [number, number, number, number];
}

/** A byte in four bits. */
const four = (v: number): number => Math.round(v / 17);
const snorm8 = (v: number): number => Math.round(Math.min(1, Math.max(-1, v)) * 127);
const bare = (def: PbrMaterialDef): boolean => !def.textures?.baseColor && !def.textures?.normal && !def.textures?.orm;
const unorm16 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 65535);

/** Pack a mesh. `rowOf(material, range)` names the row of the material table for coordinates that span `range` tiles. */
export function packMesh(mesh: MeshData, materials: readonly PbrMaterialDef[], rowOf: (material: PbrMaterialDef, range: number) => number): PackedMesh {
  const { positions, normals, uvs, masks, indices, bounds } = mesh;
  const side = Math.max(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2], 1e-4);
  const groups = mesh.groups.map((g) => {
    const def = materials[g.material]!;
    const [su, sv] = def.uvScale ?? [1, 1];
    let u0 = Infinity;
    let v0 = Infinity;
    let reach = 0;
    for (let i = g.start; i < g.start + g.count; i++) {
      u0 = Math.min(u0, uvs[indices[i]! * 2]! * su);
      v0 = Math.min(v0, uvs[indices[i]! * 2 + 1]! * sv);
    }
    u0 = Number.isFinite(u0) ? Math.floor(u0) : 0;
    v0 = Number.isFinite(v0) ? Math.floor(v0) : 0;
    for (let i = g.start; i < g.start + g.count; i++) reach = Math.max(reach, uvs[indices[i]! * 2]! * su - u0, uvs[indices[i]! * 2 + 1]! * sv - v0);
    // (Without maps the coordinates say nothing: one row does for all of them.)
    const range = bare(def) ? UV_RANGES[0] : (UV_RANGES.find((r) => reach <= r) ?? UV_RANGES[UV_RANGES.length - 1]!);
    return { start: g.start, count: g.count, su, sv, u0, v0, range, row: rowOf(def, range), cut: (def.alphaCutoff ?? 0) > 0 };
  });
  const place = new Map<number, number>();
  const source: number[] = [];
  const owner: number[] = [];
  const out: number[] = [];
  let solid = 0;
  for (const cut of [false, true]) {
    groups.forEach((g, index) => {
      if (g.cut !== cut) return;
      for (let i = g.start; i < g.start + g.count; i++) {
        // A corner two materials share is two vertices: the material travels with the vertex.
        const key = indices[i]! * groups.length + index;
        let at = place.get(key);
        if (at === undefined) {
          at = source.length;
          place.set(key, at);
          source.push(indices[i]!);
          owner.push(index);
        }
        out.push(at);
      }
    });
    if (!cut) solid = out.length;
  }
  const vertices = new ArrayBuffer(source.length * MESH_VERTEX_BYTES);
  const u16 = new Uint16Array(vertices);
  const i8 = new Int8Array(vertices);
  source.forEach((v, i) => {
    const g = groups[owner[i]!]!;
    const a = i * 8;
    for (let k = 0; k < 3; k++) {
      u16[a + k] = unorm16((positions[v * 3 + k]! - bounds.min[k]!) / side);
      i8[a * 2 + 8 + k] = snorm8(normals[v * 3 + k]!);
    }
    // Four bits each for the soot and the frost the vertex takes, over the material's row.
    u16[a + 3] = g.row | (four(masks ? masks[v * 4 + 2]! : 255) << 8) | (four(masks ? masks[v * 4 + 3]! : 255) << 12);
    i8[a * 2 + 11] = masks ? masks[v * 4 + 1]! >> 1 : 127;
    u16[a + 6] = unorm16((uvs[v * 2]! * g.su - g.u0) / g.range);
    u16[a + 7] = unorm16((uvs[v * 2 + 1]! * g.sv - g.v0) / g.range);
  });
  return { vertices, indices: source.length > 65535 ? Uint32Array.from(out) : Uint16Array.from(out), solid, box: [bounds.min[0], bounds.min[1], bounds.min[2], side] };
}

interface Form {
  buffer: GPUBuffer;
  indexAt: number;
  format: GPUIndexFormat;
  count: number;
  solid: number;
  box: [number, number, number, number];
  /** First vertex of the form in its model's buffer. */
  base: number;
}

export class LiteModel implements ModelHandle {
  readonly forms: Form[] = [];
  constructor(
    readonly name: string,
    readonly boundsCenter: Vec3Tuple,
    readonly boundsRadius: number,
    readonly triangles: readonly number[],
    readonly lodPixels: readonly number[],
    private readonly materials: readonly PbrMaterialDef[],
    private readonly owner: LiteMeshes,
    private readonly key: string,
  ) {}
  get lodCount(): number {
    return this.forms.length;
  }
  requestTextures(): Promise<void> {
    return this.owner.mapsOf(this.materials);
  }
  destroy(): void {
    this.owner.release(this.key);
    this.forms.length = 0;
  }
}

/** Indices of a form: where they begin and how many. */
export type Span = readonly [first: number, count: number];

export interface LiteLook extends InstanceLook {
  /** Only its shadow is drawn. */
  casterOnly?: boolean;
  /** The row of the room it is in (rooms.ts); left out: the open. */
  room?: number;
}

interface Item {
  form: Form;
  span: Span | null;
  at: number;
  seen: boolean;
  casts: boolean;
}

interface Run {
  form: Form;
  span: Span | null;
  /** So many places from `first` on are in the view, and so many from `firstCast` on cast into the shadow map: what does both lies in both. */
  first: number;
  seen: number;
  firstCast: number;
  casts: number;
}

/** In a run: what is only seen, what also casts, what only casts. */
const turnOf = (it: Item): number => (!it.casts ? 0 : it.seen ? 1 : 2);

/** What the frame shows and where the shadow map lies: what a batch leaves out by. */
export interface LiteView extends PlaceView {
  shadow: { centre: Vec3; radius: number } | null;
}

export class LiteBatch implements MeshBatch {
  readonly stats = { instances: 0, triangles: 0, shadowTriangles: 0 };
  private readonly items: Item[] = [];
  private runs: Run[] = [];
  private readonly rows = new Float64Array(12);
  private data = new Float32Array(INSTANCE_FLOATS * 32);

  constructor(
    readonly label: string,
    private readonly owner: LiteMeshes,
  ) {}

  begin(_frame: FrameContext): void {
    this.items.length = 0;
    this.runs = [];
  }

  add(model: ModelHandle, i: MeshInstance): void {
    const s = i.scale ?? 1;
    const [sx, sy, sz] = typeof s === 'number' ? [s, s, s] : s;
    instanceRows(this.rows, i.originRelCam, i.q, sx, sy, sz);
    this.addRows(model, this.rows, this.rows, Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz)), i);
  }

  addRows(model: ModelHandle, r: Float64Array, _before: Float64Array, scale: number, i: InstanceLook): void {
    this.addSpans(model as LiteModel, r, scale, i, null);
  }

  /** A model by the rows of its place; `spans`: only these of its indices. */
  addSpans(m: LiteModel, r: Float64Array, scale: number, i: LiteLook, spans: readonly Span[] | null): void {
    if (m.forms.length === 0) return;
    const at = this.items.length;
    if ((at + 1) * INSTANCE_FLOATS > this.data.length) {
      const more = new Float32Array(this.data.length * 2);
      more.set(this.data);
      this.data = more;
    }
    const [bx, by, bz] = m.boundsCenter;
    const c = { x: r[0]! * bx + r[1]! * by + r[2]! * bz + r[3]!, y: r[4]! * bx + r[5]! * by + r[6]! * bz + r[7]!, z: r[8]! * bx + r[9]! * by + r[10]! * bz + r[11]! };
    const radius = m.boundsRadius * scale;
    const v = this.owner.view;
    const pixels = pixelsOf(Math.sqrt(c.x * c.x + c.y * c.y + c.z * c.z), radius, v.scale);
    const seen = i.casterOnly !== true && pixels > SMALLEST_PIXELS && inPicture(c, radius, v);
    const casts = i.castShadow !== false && this.owner.casts(c, radius);
    if (!seen && !casts) return;
    let lod = 0;
    while (lod < m.forms.length - 1 && pixels * LOD_BIAS < (m.lodPixels[lod] ?? 0)) lod++;
    const form = m.forms[lod]!;
    const o = at * INSTANCE_FLOATS;
    this.data.set(r, o);
    this.data.set(form.box, o + 12);
    const heat = i.temperature !== undefined && i.temperature > GLOWS_FROM ? this.owner.glowOf(i.temperature) : 0;
    this.data[o + 16] = heat;
    this.data[o + 17] = Math.min(1, i.fade ?? 1) + 2 * (i.room ?? 0);
    this.data[o + 18] = (i.emissiveScale ?? 1) * this.owner.exposure;
    this.data[o + 19] = Math.min(0.99, Math.max(0, i.frost ?? 0)) + Math.floor(Math.min(1, Math.max(0, i.soot ?? 0)) * 15);
    const tint = i.tint ?? NO_TINT;
    for (let k = 0; k < 4; k++) this.data[o + 20 + k] = tint[k]!;
    if (spans) for (const span of spans) this.items.push({ form, span, at, seen, casts });
    else this.items.push({ form, span: null, at, seen, casts });
  }

  finish(): void {
    const order = [...this.items].sort((a, b) => this.owner.rank(a.form) - this.owner.rank(b.form) || (a.span?.[0] ?? -1) - (b.span?.[0] ?? -1) || (a.span?.[1] ?? 0) - (b.span?.[1] ?? 0) || turnOf(a) - turnOf(b));
    this.stats.instances = 0;
    this.stats.triangles = 0;
    this.stats.shadowTriangles = 0;
    for (const it of order) {
      const place = this.owner.place(this.data, it.at * INSTANCE_FLOATS);
      if (place < 0) return;
      let run = this.runs[this.runs.length - 1];
      if (!run || run.form !== it.form || run.span?.[0] !== it.span?.[0] || run.span?.[1] !== it.span?.[1]) {
        run = { form: it.form, span: it.span, first: place, seen: 0, firstCast: place, casts: 0 };
        this.runs.push(run);
      }
      if (it.seen) run.seen++;
      if (it.casts && run.casts++ === 0) run.firstCast = place;
    }
  }

  drawGBuffer(pass: GPURenderPassEncoder): void {
    for (const r of this.runs) {
      if (r.seen === 0) continue;
      const [first, count] = r.span ?? [0, r.form.count];
      this.draw(pass, r, first, count, r.first, r.seen);
      this.stats.instances += r.seen;
      this.stats.triangles += (count / 3) * r.seen;
    }
  }

  drawShadow(pass: GPURenderPassEncoder): void {
    for (const r of this.runs) {
      if (r.casts === 0) continue;
      const [first, count] = r.span ?? [0, r.form.solid];
      if (count === 0) continue;
      this.draw(pass, r, first, count, r.firstCast, r.casts);
      this.stats.shadowTriangles += (count / 3) * r.casts;
    }
  }

  drawSpotShadow(): void {
    // One shadow map, the Sun's: a lamp of this renderer casts none.
  }

  destroy(): void {
    this.items.length = 0;
    this.runs = [];
  }

  private draw(pass: GPURenderPassEncoder, r: Run, first: number, count: number, place: number, places: number): void {
    const f = r.form;
    pass.setVertexBuffer(0, f.buffer);
    pass.setIndexBuffer(f.buffer, f.format, f.indexAt);
    pass.drawIndexed(count, places, first, f.base, place);
    this.owner.draws++;
    this.owner.triangles += (count / 3) * places;
  }
}

/** Every part of a model's buffer begins at a multiple of a vertex. */
const whole = (n: number): number => (n + 15) & ~15;
const bytesOf = (packed: readonly PackedMesh[]): number => packed.reduce((sum, p) => sum + whole(p.vertices.byteLength) + whole(p.indices.byteLength), 0);

export class LiteMeshes {
  readonly instances: GPUBuffer;
  readonly materials: GPUBuffer;
  draws = 0;
  triangles = 0;
  exposure = 1;
  /** Triangles a frame has for things: what the ground leaves of all it may have. */
  room = Infinity;
  view: LiteView = { forward: { x: 1, y: 0, z: 0 }, cone: 1, scale: 1000, shadow: null };
  private readonly data = new Float32Array(MAX_INSTANCES * INSTANCE_FLOATS);
  private count = 0;
  private readonly table = new Float32Array(LITE_MATERIALS * MATERIAL_FLOATS);
  private readonly defs: { def: PbrMaterialDef; range: number }[] = [];
  private readonly rowsByKey = new Map<string, number>();
  private readonly keyOf = new WeakMap<PbrMaterialDef, string>();
  private readonly ranks = new Map<Form, number>();
  private tableVersion = -1;
  private next = 0;
  private told = false;

  constructor(
    private readonly memory: LiteMemory,
    private readonly maps: MaterialMaps,
    private readonly radiance: (kelvin: number) => number,
    private readonly report: (message: string) => void,
  ) {
    this.instances = memory.buffer('instances', this.data.byteLength, GPUBufferUsage.VERTEX);
    this.materials = memory.buffer('materials', this.table.byteLength, GPUBufferUsage.UNIFORM);
  }

  createModel(data: ModelData, options: ModelOptions = {}): LiteModel {
    const packed = data.lods.map((mesh) => packMesh(mesh, data.materials, (def, range) => this.row(def, range)));
    return this.model(data.name, packed, data.materials, data.lods[0]!.bounds, options.lodPixels ?? LOD_PIXELS);
  }

  /** A mesh a worker packed, whose material numbers count in `materials`: they become rows of the table here. */
  adopt(name: string, packed: PackedMesh, materials: readonly PbrMaterialDef[], bounds: MeshData['bounds']): LiteModel {
    const rows = materials.map((def) => this.row(def, UV_RANGES[0]));
    const words = new Uint16Array(packed.vertices);
    for (let i = 3; i < words.length; i += MESH_VERTEX_BYTES / 2) words[i] = (words[i]! & 0xff00) | rows[words[i]! & 0xff]!;
    return this.model(name, [packed], materials, bounds, []);
  }

  /** Meshes whose vertices already have rows of this table for materials (`rowsOf`). */
  model(name: string, all: readonly PackedMesh[], materials: readonly PbrMaterialDef[], { min, max }: MeshData['bounds'], pixels: readonly number[]): LiteModel {
    // Where the memory is full a thing goes without its finer forms, never without its coarsest.
    let finest = 0;
    while (finest < all.length - 1 && !this.memory.fits(bytesOf(all.slice(finest)))) finest++;
    const packed = all.slice(finest);
    const lodPixels = pixels.slice(finest);
    const radius = Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2, 1e-3);
    const key = `model.${this.next++}.${name}`;
    const triangles = packed.map((p) => p.indices.length / 3);
    const model = new LiteModel(name, [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], radius, triangles, lodPixels, materials, this, key);
    model.forms.push(...this.upload(key, packed));
    return model;
  }

  /** The rows of the table for a look's materials, each with the repeats its texture coordinates span. */
  rowsOf(materials: readonly { def: PbrMaterialDef; tiles: number }[]): Uint8Array {
    return Uint8Array.from(materials, ({ def, tiles }) => this.row(def, bare(def) ? UV_RANGES[0] : tiles));
  }

  /** Is there room for `bytes` more of what can be left out? */
  fits(bytes: number): boolean {
    return this.memory.fits(bytes);
  }

  /** Does something at `c` throw its shadow into the frame's map? */
  casts(c: Vec3, radius: number): boolean {
    const sh = this.view.shadow;
    return sh !== null && Math.hypot(c.x - sh.centre.x, c.y - sh.centre.y, c.z - sh.centre.z) < sh.radius + radius;
  }

  /** Meshes in one buffer under a name. */
  private upload(key: string, packed: readonly PackedMesh[]): Form[] {
    const bytes = bytesOf(packed);
    const buffer = this.memory.buffer(key, bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX);
    // Every part begins at a multiple of a vertex, so that a form is drawn by its first vertex from the one binding.
    const all = new Uint8Array(bytes);
    let at = 0;
    const forms: Form[] = [];
    for (const p of packed) {
      const base = at / MESH_VERTEX_BYTES;
      all.set(new Uint8Array(p.vertices), at);
      at += whole(p.vertices.byteLength);
      const wide = p.indices.BYTES_PER_ELEMENT === 4;
      all.set(new Uint8Array(p.indices.buffer), at);
      const form: Form = { buffer, indexAt: at, format: wide ? 'uint32' : 'uint16', count: p.indices.length, solid: p.solid, box: p.box, base };
      this.ranks.set(form, this.ranks.size);
      forms.push(form);
      at += whole(p.indices.byteLength);
    }
    this.memory.device.queue.writeBuffer(buffer, 0, all);
    return forms;
  }

  release(key: string): void {
    this.memory.free(key);
  }

  createBatch(label: string): LiteBatch {
    return new LiteBatch(label, this);
  }

  registerCoarseTexture(file: string, coarse: string): void {
    this.maps.register(file, coarse);
  }

  isIdle(): boolean {
    return this.maps.pending === 0;
  }

  loads(): { pending: number; total: number; unseen: number } {
    return { pending: this.maps.pending, total: this.maps.total, unseen: this.maps.pending };
  }

  /** Geometry goes up as it is made: the builders of the features take one model a step. */
  takeUploadBytes(): boolean {
    return true;
  }

  rank(f: Form): number {
    return this.ranks.get(f) ?? 0;
  }

  /** Pre-exposed luminance of a surface at a temperature. */
  glowOf(kelvin: number): number {
    return Math.min(this.radiance(kelvin) * this.exposure, 40);
  }

  begin(view: LiteView, exposure: number): void {
    this.view = view;
    this.exposure = exposure;
    this.count = 0;
    this.draws = 0;
    this.triangles = 0;
  }

  /** One instance's place in the frame's buffer; -1: the frame is full. */
  place(from: Float32Array, at: number): number {
    if (this.count >= MAX_INSTANCES) {
      if (!this.told) this.report(`lite renderer: more than ${MAX_INSTANCES} things in one frame`);
      this.told = true;
      return -1;
    }
    this.data.set(from.subarray(at, at + INSTANCE_FLOATS), this.count * INSTANCE_FLOATS);
    return this.count++;
  }

  /** The frame's places and the material table go up, once, before the passes are submitted. */
  flush(): void {
    const { queue } = this.memory.device;
    if (this.count > 0) queue.writeBuffer(this.instances, 0, this.data, 0, this.count * INSTANCE_FLOATS);
    this.askMaps();
    if (this.tableVersion === this.maps.version * 1000 + this.defs.length) return;
    this.tableVersion = this.maps.version * 1000 + this.defs.length;
    this.defs.forEach(({ def, range }, i) => this.table.set(this.rowOf(def, range), i * MATERIAL_FLOATS));
    if (this.defs.length > 0) queue.writeBuffer(this.materials, 0, this.table, 0, this.defs.length * MATERIAL_FLOATS);
  }

  /** Resolves when the maps of these materials are in, or cannot be had. */
  async mapsOf(materials: readonly PbrMaterialDef[]): Promise<void> {
    await Promise.all(materials.map((def) => this.maps.seen(def.textures)));
  }

  private askMaps(): void {
    for (const { def } of this.defs) {
      this.maps.colourLayer(def.textures?.baseColor);
      this.maps.reliefLayer(def.textures?.normal, def.textures?.orm);
    }
  }

  private rowOf(def: PbrMaterialDef, range: number): number[] {
    const colour = this.maps.colourLayer(def.textures?.baseColor);
    const relief = this.maps.reliefLayer(def.textures?.normal, def.textures?.orm);
    // Until its picture is in, a surface has a middling tone: white foam that turns orange is worse than grey that does.
    const wait = def.textures?.baseColor && colour < 0 ? 0.35 : 1;
    const e = def.emissive ?? [0, 0, 0];
    const cut = def.alphaCutoff && colour >= 0 ? def.alphaCutoff : 0;
    return [def.baseColor[0] * wait, def.baseColor[1] * wait, def.baseColor[2] * wait, def.metallic, colour, relief, def.roughness, def.clearcoat ?? 0, e[0], e[1], e[2], cut, range, def.name.startsWith('@') ? 1 : 0, 0, 0];
  }

  private row(def: PbrMaterialDef, range: number): number {
    let text = this.keyOf.get(def);
    if (text === undefined) {
      text = JSON.stringify(def);
      this.keyOf.set(def, text);
    }
    const key = `${range}|${text}`;
    let row = this.rowsByKey.get(key);
    if (row === undefined) {
      if (this.defs.length >= LITE_MATERIALS) {
        this.report(`lite renderer: more than ${LITE_MATERIALS} materials (${def.name})`);
        return 0;
      }
      row = this.defs.length;
      this.defs.push({ def, range });
      this.rowsByKey.set(key, row);
    }
    return row;
  }
}
