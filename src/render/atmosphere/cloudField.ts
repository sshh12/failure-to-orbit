/**
 * The cache of the low clouds round the eye (shaders/cloudField.ts has the clouds themselves): where its rings lie
 * this frame, and the passes that fill what has come into reach. Everything in it can be thrown away and drawn
 * again, and comes out the same: a cut is drawn whole in the frame that shows it.
 */
import { v3, type Vec3 } from '@/core/math';
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import { addFullscreenPipeline, type CoreApi, type PipelineSet, type Tracked } from '@/render/core';
import { lowCeiling, type CloudParams } from './params';
import { CLOUD_FIELD_MODULES } from './shaders/clouds';
import { FIELD_DRAWN, FIELD_PERIOD, FIELD_PLUMES, FIELD_REACH, FIELD_RINGS, FIELD_TURN, FIELD_WEATHER_RINGS, FINE_TILE } from './shaders/cloudField';

const mod = (x: number, m: number): number => ((x % m) + m) % m;
const TAU = 2 * Math.PI;

/** Texels of the coarsest column ring, m: from there on clouds are shares of a pixel. */
const COARSEST_TEXEL = 1600;
/**
 * Angle (rad) that two texels of the finest ring fill where the eye looks down on the clouds: about a pixel's. Not the
 * pixel's own: a zoom and the governor's resolution would decide which clouds are drawn one by one.
 */
const TEXEL_ANGLE = 0.002;
/** Rings follow the eye in steps of so many texels. */
const RING_STEP = 8;
/** A ring is drawn again band by band, for the weather moves over the plumes. */
const BANDS = 16;
/** Width (m) of the finest weather ring, whatever its texels: three for every eight of a column ring along a side, and no more than this. */
const WEATHER_WIDTH = 115200;
const WEATHER_MOST = 192;
/**
 * Angle (rad) the eye may move from the anchor of the plane the rings lie in. Near the ground the smaller one: a
 * cloud is drawn from slightly other texels after a new anchor, which nobody may see on one that is close.
 */
const ANCHOR_NEAR = 0.05;
const ANCHOR_FAR = 0.25;
const ANCHOR_FAR_ALTITUDE = 30e3;
/**
 * ... and between the places that can be anchors: were it the eye's own, what is thinner than two texels would look
 * otherwise after every cut and to all who arrive in the same region.
 */
const ANCHOR_STEP = 0.02;
const FLOATS = 4 * (11 + FIELD_RINGS + FIELD_WEATHER_RINGS + 2 * FIELD_PLUMES.length);

type Rect = [x: number, y: number, width: number, height: number];
interface Centre {
  x: number;
  y: number;
}
interface Anchor {
  east: Vec3;
  north: Vec3;
  up: Vec3;
  lat: number;
  lon: number;
}
function anchorNear(up: Vec3): Anchor {
  const lat = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, ANCHOR_STEP * Math.round(Math.asin(Math.max(-1, Math.min(1, up.z))) / ANCHOR_STEP)));
  const width = TAU / Math.max(1, Math.round((TAU * Math.cos(lat)) / ANCHOR_STEP));
  const lon = width * Math.round(Math.atan2(up.y, up.x) / width);
  const east = { x: -Math.sin(lon), y: Math.cos(lon), z: 0 };
  const at = { x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) };
  return { east, north: v3.cross(at, east), up: at, lat, lon };
}
export interface CloudFieldViews {
  /** Changes with any of the others. */
  version: number;
  atmo: GPUBuffer;
  coverage: GPUTextureView;
  coverageWide: GPUTextureView;
  base: GPUTextureView;
  windTile: GPUTextureView;
  sheetSampler: GPUSampler;
  billow: GPUTextureView;
  warp: GPUTextureView;
}

/**
 * What of a toroidal ring of `size` texels has to be drawn when its centre has moved from `from` to `to`: the strips
 * that came into reach, and `band` of the rest (-1 = none). Without a place it was drawn at, all of it.
 */
export function ringRects(size: number, from: Centre | null, to: Centre, band: number): Rect[] {
  if (!from || Math.abs(to.x - from.x) >= size / 2 || Math.abs(to.y - from.y) >= size / 2) return [[0, 0, size, size]];
  const strips = (a: number, b: number): [number, number][] => {
    if (a === b) return [];
    const count = Math.abs(b - a);
    const at = mod(a < b ? a + size / 2 : b - size / 2, size);
    return at + count > size ? [[at, size - at], [0, at + count - size]] : [[at, count]];
  };
  const rects: Rect[] = [];
  for (const [at, n] of strips(from.x, to.x)) rects.push([at, 0, n, size]);
  for (const [at, n] of strips(from.y, to.y)) rects.push([0, at, size, n]);
  if (band >= 0) rects.push([0, (band * size) / BANDS, size, size / BANDS]);
  return rects;
}

/**
 * The band of a ring that is drawn again in a turn (two frames): of the first ring every second turn, of the next every
 * fourth, and so on; the last takes what is left.
 */
export function ringDue(turn: number, first: number, last: number): { ring: number; band: number } {
  let ring = first;
  while (ring < last && (turn >> (ring - first)) % 2 === 0) ring++;
  return { ring, band: Math.floor(turn / 2 ** (ring - first + (ring < last ? 1 : 0))) % BANDS };
}

export class CloudField {
  readonly uniform: GPUBuffer;
  private readonly values = new Float32Array(FLOATS);
  private readonly passUniform: GPUBuffer;
  private readonly baseLayout: GPUBindGroupLayout;
  private readonly weatherLayout: GPUBindGroupLayout;
  private readonly plumeLayout: GPUBindGroupLayout;
  private readonly drawLayout: GPUBindGroupLayout;
  private readonly weatherPipeline: Tracked<GPUComputePipeline>;
  private readonly plumePipeline: Tracked<GPUComputePipeline>;
  private readonly columnPipeline: Tracked<GPURenderPipeline>;

  // --- what follows the quality level
  private size = 0;
  private weatherSize = 0;
  private weather: GPUTexture | null = null;
  private weatherView: GPUTextureView | null = null;
  private texel = 0;
  private kept = 0;
  private scale = 1;
  private columns: GPUTexture | null = null;
  private columnsView: GPUTextureView | null = null;
  private rowBuffer: GPUBuffer | null = null;
  private rows = new Float32Array(0);
  private plumeBuffer: GPUBuffer | null = null;
  /** Per size of plumes: its first entry in the table of rows, its part of the records, and what of its window is filled this frame: rows, cells of the longest. */
  private windows: { row: number; record: number; end: number; rows: number; widest: number }[] = [];
  private allocated = 0;

  // --- this frame
  private anchor: Anchor | null = null;
  private lastEye: Vec3 | null = null;
  private lastMoved = 0;
  /** False from so far away that no single cloud is drawn. */
  private inUse = false;
  private first = 0;
  private last = 0;
  private readonly centres: Centre[] = [];
  private readonly weatherCentres: Centre[] = [];
  private turn = 0;
  // --- what the textures hold: per layer the ring and where it was drawn
  private drawn: (Centre & { ring: number })[] = [];
  private weatherDrawn: (Centre | undefined)[] = [];
  private groups: { key: string; base: GPUBindGroup; weather: GPUBindGroup[]; plumes: GPUBindGroup[]; draw: GPUBindGroup[]; layers: GPUTextureView[] } | null = null;

  constructor(
    private readonly ctx: RenderContext,
    private readonly core: CoreApi,
    private readonly id: string,
    pipes: PipelineSet,
  ) {
    const device = ctx.device;
    const C = GPUShaderStage.COMPUTE;
    const F = GPUShaderStage.FRAGMENT;
    this.uniform = device.createBuffer({ label: `${id}.cloudField`, size: FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.passUniform = device.createBuffer({ label: `${id}.cloudField.rings`, size: 256 * FIELD_RINGS, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    for (let i = 0; i < FIELD_RINGS; i++) device.queue.writeBuffer(this.passUniform, 256 * i, new Uint32Array([i, 0, 0, 0]));
    const tex = (binding: number, visibility: number, viewDimension: GPUTextureViewDimension = '2d'): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { sampleType: 'float', viewDimension } });
    const buf = (binding: number, visibility: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({ binding, visibility, buffer: { type } });
    const layout = (name: string, entries: GPUBindGroupLayoutEntry[]): GPUBindGroupLayout => device.createBindGroupLayout({ label: `${id}.cloudField.${name}`, entries });
    this.baseLayout = layout('base', [buf(0, C | F, 'uniform'), tex(1, C | F), tex(2, C | F, '3d'), tex(9, C | F), tex(15, C | F), { binding: 16, visibility: C | F, sampler: {} }]);
    this.weatherLayout = layout('weather', [buf(0, C, 'uniform'), buf(1, C, 'uniform'), { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } }]);
    this.plumeLayout = layout('plumes', [buf(0, C, 'uniform'), buf(1, C, 'uniform'), tex(3, C, '3d'), buf(4, C, 'read-only-storage'), buf(5, C, 'storage')]);
    this.drawLayout = layout('draw', [buf(0, F, 'uniform'), buf(1, F, 'uniform'), tex(3, F, '3d'), buf(4, F, 'read-only-storage'), buf(5, F, 'read-only-storage'), tex(6, F, '3d')]);
    const compute = (name: string, code: string, own: GPUBindGroupLayout): Tracked<GPUComputePipeline> => {
      const label = `${id}.cloudField${name}`;
      return pipes.add((module) => device.createComputePipeline({ label, layout: device.createPipelineLayout({ label, bindGroupLayouts: [ctx.frameBindGroupLayout, this.baseLayout, own] }), compute: { module: module(label, code), entryPoint: 'main' } }));
    };
    this.weatherPipeline = compute('Weather', CLOUD_FIELD_MODULES.weather, this.weatherLayout);
    this.plumePipeline = compute('Plumes', CLOUD_FIELD_MODULES.plumes, this.plumeLayout);
    this.columnPipeline = addFullscreenPipeline(pipes.add, ctx, { label: `${id}.cloudFieldColumns`, fragment: CLOUD_FIELD_MODULES.columns, layouts: [this.baseLayout, this.drawLayout], targets: [{ format: 'rg16float' }] });
  }

  /** Changes whenever what `entries` hands out was replaced. */
  get version(): number {
    return this.allocated;
  }

  /** What a pass that marches the clouds binds beside its own, from binding 10 on (declared by CLOUD_HEADER). */
  static layoutEntries(visibility: number): GPUBindGroupLayoutEntry[] {
    const tex = (binding: number, viewDimension: GPUTextureViewDimension): GPUBindGroupLayoutEntry => ({ binding, visibility, texture: { sampleType: 'float', viewDimension } });
    return [{ binding: 10, visibility, buffer: { type: 'uniform' } }, tex(11, '2d-array'), tex(12, '2d-array'), tex(13, '3d'), tex(14, '3d')];
  }
  entries(billow: GPUTextureView, warp: GPUTextureView): GPUBindGroupEntry[] {
    return [
      { binding: 10, resource: { buffer: this.uniform } },
      { binding: 11, resource: this.columnsView! },
      { binding: 12, resource: this.weatherView! },
      { binding: 13, resource: billow },
      { binding: 14, resource: warp },
    ];
  }

  /**
   * The rings of a quality level: texels along a side (a multiple of 32), the finest texel (m), rings kept (they reach
   * FIELD_REACH x size x texel x 2^(kept - 1) from the eye); and the scale of the body's clouds, which are larger or smaller plumes.
   */
  configure(size: number, texel: number, kept: number, scale: number): void {
    if (size === this.size && texel === this.texel && kept === this.kept && scale === this.scale) return;
    const device = this.ctx.device;
    this.columns?.destroy();
    this.weather?.destroy();
    this.rowBuffer?.destroy();
    this.plumeBuffer?.destroy();
    this.size = size;
    this.texel = texel;
    this.kept = kept;
    this.scale = scale;
    this.columns = this.core.createTextureChecked({ label: `${this.id}.cloudField.columns`, format: 'rg16float', size: [size, size, kept], usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.columnsView = this.columns.createView({ dimension: '2d-array' });
    this.weatherSize = Math.min(8 * Math.floor((3 * size) / 64), WEATHER_MOST);
    this.weather = this.core.createTextureChecked({ label: `${this.id}.cloudField.weather`, format: 'rgba16float', size: [this.weatherSize, this.weatherSize, 2 * FIELD_WEATHER_RINGS], usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    this.weatherView = this.weather.createView({ dimension: '2d-array' });
    let record = 0;
    let row = 0;
    this.windows = FIELD_PLUMES.map((plume, k) => {
      const cells = this.windowCells(plume.size * scale, this.goneFrom(k) - 1);
      const rows = 2 * Math.ceil(cells) + 1;
      const at = { row, record, end: 0, rows: 0, widest: 0 };
      // (Two plumes a cell of the disc; a row is rounded up at both ends.)
      record += 2 * Math.ceil(Math.PI * cells * cells + 4 * rows);
      at.end = record;
      row += rows;
      return at;
    });
    this.rows = new Float32Array(8 * row);
    this.rowBuffer = device.createBuffer({ label: `${this.id}.cloudField.rows`, size: this.rows.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.plumeBuffer = device.createBuffer({ label: `${this.id}.cloudField.plumes`, size: record * 16, usage: GPUBufferUsage.STORAGE });
    this.allocated++;
    this.first = 0;
    this.forget();
  }

  private get coarsest(): number {
    return Math.min(Math.round(Math.log2(COARSEST_TEXEL / this.texel)), FIELD_RINGS - 1);
  }
  /** The first ring whose texels are too large to draw plumes of size k. */
  private goneFrom(k: number): number {
    const plume = FIELD_PLUMES[k]!;
    return Math.min(Math.floor(Math.log2((plume.texel * plume.size * this.scale) / this.texel)) + 1, this.coarsest + 1);
  }

  /** Half width (cells) of the window that a ring draws its plumes from: as far as the ring is drawn, and the cells that are looked through beside a place. */
  private windowCells(cell: number, ring: number): number {
    return (FIELD_DRAWN * FIELD_REACH * this.size * this.texel * 2 ** ring) / cell + 4;
  }

  /** Nothing of the cache holds any more: the next frame draws all of it. */
  forget(): void {
    this.drawn = [];
    this.weatherDrawn = [];
  }

  /** As if it had never been used. */
  reset(): void {
    this.forget();
    this.anchor = this.lastEye = null;
    this.lastMoved = this.turn = this.first = 0;
  }

  /**
   * Place the rings for this frame. `eye` = the eye in the noise frame (m from the body's centre, float64), `rise` = how
   * far (m) the finest billows have risen.
   */
  place(eye: Vec3, radius: number, params: CloudParams, rise: number): void {
    const up = v3.normalize(eye);
    const altitude = v3.len(eye) - radius;
    const scale = this.scale;
    if (!this.anchor || v3.dot(this.anchor.up, up) < Math.cos(altitude < ANCHOR_FAR_ALTITUDE ? ANCHOR_NEAR : ANCHOR_FAR)) {
      this.anchor = anchorNear(up);
      this.forget();
    }
    const a = this.anchor;
    // (The rings are centred on the place where the eye's vertical meets the reference sphere.)
    const toSphere = radius / v3.len(eye);
    const x = v3.dot(eye, a.east);
    const y = v3.dot(eye, a.north);
    const above = altitude - lowCeiling(params);
    // Seen from above, the finest ring is the one whose texels the nearest clouds' pixels still show. (Where the eye flies
    // so fast that a ring would be drawn whole in every frame, a coarser one. A cut is no flight: it is one frame.)
    const moved = this.lastEye ? v3.len(v3.sub(eye, this.lastEye)) : 0;
    const flown = Math.min(moved, this.lastMoved);
    this.lastEye = eye;
    this.lastMoved = moved;
    const level = Math.log2(Math.max((above * TEXEL_ANGLE) / 2, (4 * flown) / this.size, 1e-3) / this.texel);
    if (level >= this.first + 1 || level < this.first - 0.1) this.first = Math.max(0, Math.floor(level));
    this.last = Math.min(this.coarsest, this.first + this.kept - 1);
    this.inUse = this.first <= this.coarsest;
    // (How far single clouds are drawn goes with the altitude, not with the steps of the rings.)
    // (Nor further than plumes are placed in the anchor's plane, on a small body: from an eye a quarter of a radian from it.)
    const far = Math.min(FIELD_REACH * this.size * this.texel * 2 ** Math.min(this.kept - 1 + Math.max(Math.min(level, this.first + 1) - 1, 0), this.last), 0.6 * radius);

    const f = this.values;
    let at = 0;
    const put = (...v: number[]): void => {
      f.set(v, at);
      at += 4;
    };
    const period = FIELD_PERIOD * scale;
    put(a.east.x, a.east.y, a.east.z, x);
    put(a.north.x, a.north.y, a.north.z, y);
    put(a.up.x, a.up.y, a.up.z, radius - v3.dot(eye, a.up));
    put(Math.sin(a.lat), Math.cos(a.lat), params.seed, radius);
    put(mod(eye.x, period), mod(eye.y, period), mod(eye.z, period), toSphere);
    const turned = (row: 0 | 1 | 2): number => mod(FIELD_TURN[0][row] * eye.x + FIELD_TURN[1][row] * eye.y + FIELD_TURN[2][row] * eye.z, period);
    put(turned(0), turned(1), turned(2), mod(rise / (FINE_TILE * scale), 1));
    put(scale, params.lowBillow, params.lowVeil, Math.min(Math.max(level + 0.1, this.first), this.first + 1));
    put(this.size, this.inUse ? this.last + 1 : 0, this.weatherSize, this.kept);
    const centre = (texel: number, step: number): Centre => ({ x: step * Math.round((x * toSphere) / texel / step), y: step * Math.round((y * toSphere) / texel / step) });
    put(...FIELD_PLUMES.map((p) => p.share));
    put(...FIELD_PLUMES.map((_, k) => this.goneFrom(k)));
    put(far);
    for (let i = 0; i < FIELD_RINGS; i++) {
      const texel = this.texel * 2 ** i;
      const c = (this.centres[i] = centre(texel, RING_STEP));
      put(c.x, c.y, texel, FIELD_REACH * this.size * texel);
    }
    for (let i = 0; i < FIELD_WEATHER_RINGS; i++) {
      const texel = (WEATHER_WIDTH / this.weatherSize) * 2 ** i;
      const c = (this.weatherCentres[i] = centre(texel, 1));
      put(c.x, c.y, texel, FIELD_REACH * this.weatherSize * texel);
    }

    // The part of the lattice in the window, a disc: rows of latitude, each with a whole number of cells round the body.
    const rows = this.rows.fill(0);
    const lat = Math.asin(Math.max(-1, Math.min(1, up.z)));
    const lon = Math.atan2(up.y, up.x);
    const ahead = mod(lon - a.lon + Math.PI, TAU) - Math.PI;
    const lattice = FIELD_PLUMES.map((plume, k) => {
      const size = plume.size * scale;
      const window = this.windows[k]!;
      const count = Math.round((Math.PI * radius) / size);
      const height = Math.PI / count;
      const ring = Math.min(this.goneFrom(k) - 1, this.last);
      const cells = this.windowCells(size, ring);
      window.rows = ring < this.first ? 0 : 2 * Math.ceil(cells) + 1;
      window.widest = 0;
      const first = Math.floor((lat + Math.PI / 2) / height) - (window.rows >> 1);
      const reach = Math.cos(Math.min((cells * size) / radius, Math.PI));
      let record = window.record;
      for (let r = 0; r < window.rows; r++) {
        const row = first + r;
        if (row < 0 || row >= count) continue;
        const middle = -Math.PI / 2 + (row + 0.5) * height;
        const round = Math.max(1, Math.round((TAU * Math.cos(middle) * radius) / size));
        const width = TAU / round;
        // (How far along the row the disc reaches: all round it where that holds the pole.)
        const c = (reach - Math.sin(lat) * Math.sin(middle)) / Math.max(Math.cos(lat) * Math.cos(middle), 1e-12);
        if (c >= 1) continue;
        const half = Math.ceil(Math.acos(Math.max(c, -1)) / width);
        const n = Math.min(round, 2 * half + 1, (window.end - record) >> 1);
        const here = mod(lon, TAU) / width;
        const from = n === round ? 0 : Math.floor(here) - half;
        rows.set([round, mod(from, round), (from - here) * width + ahead, width, record, n], 8 * (window.row + r));
        record += 2 * n;
        window.widest = Math.max(window.widest, n);
      }
      return { size, window, height, first };
    });
    for (const l of lattice) put(l.size, l.window.rows);
    for (const l of lattice) put(-Math.PI / 2 + l.first * l.height - a.lat, l.height, l.window.row, l.first);
    this.ctx.device.queue.writeBuffer(this.uniform, 0, f);
    this.ctx.device.queue.writeBuffer(this.rowBuffer!, 0, rows);
  }

  private groupsFor(views: CloudFieldViews): NonNullable<typeof this.groups> {
    const key = `${views.version}:${this.allocated}`;
    if (this.groups?.key === key) return this.groups;
    // (Another map, or other noise: what was drawn from the old holds no more.)
    this.forget();
    const device = this.ctx.device;
    const group = (layout: GPUBindGroupLayout, resources: Record<number, GPUBindingResource>): GPUBindGroup => device.createBindGroup({ label: `${this.id}.cloudField`, layout, entries: Object.entries(resources).map(([binding, resource]) => ({ binding: Number(binding), resource })) });
    const ring = (i: number): GPUBufferBinding => ({ buffer: this.passUniform, offset: 256 * i, size: 16 });
    const own = { buffer: this.uniform };
    const rows = { buffer: this.rowBuffer! };
    const plumes = { buffer: this.plumeBuffer! };
    return (this.groups = {
      key,
      base: group(this.baseLayout, { 0: { buffer: views.atmo }, 1: views.coverage, 2: views.base, 9: views.coverageWide, 15: views.windTile, 16: views.sheetSampler }),
      weather: Array.from({ length: FIELD_WEATHER_RINGS }, (_, i) => group(this.weatherLayout, { 0: own, 1: ring(i), 2: this.weatherView! })),
      plumes: FIELD_PLUMES.map((_, k) => group(this.plumeLayout, { 0: own, 1: ring(k), 3: views.warp, 4: rows, 5: plumes })),
      draw: Array.from({ length: FIELD_RINGS }, (_, i) => group(this.drawLayout, { 0: own, 1: ring(i), 3: views.warp, 4: rows, 5: plumes, 6: views.billow })),
      layers: Array.from({ length: this.kept }, (_, i) => this.columns!.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 })),
    });
  }

  /** The passes of a frame: the weather, the plumes, and what of the rings is new. */
  render(frame: FrameContext, encoder: GPUCommandEncoder, views: CloudFieldViews): void {
    const groups = this.groupsFor(views);
    if (!this.inUse) {
      this.forget();
      return;
    }
    // (Every second frame: a ring holds a little more than it is read for, and the weather moves slowly.)
    this.turn++;
    const held = (i: number): (Centre & { ring: number }) | null => {
      const d = this.drawn[i % this.kept];
      return d?.ring === i ? d : null;
    };
    const past = (a: Centre, b: Centre, by: number): boolean => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) > by;
    // (Of the weather's rings each half as often as the one inside it, unless the eye has moved by some of its texels.)
    const weather = this.weatherCentres.flatMap((c, i) => (!this.weatherDrawn[i] || past(this.weatherDrawn[i]!, c, 2) || this.turn % 2 ** (i + 1) === 0 ? [i] : []));
    // (How far, in texels, a ring may lag behind its place: the eye stands up to half a step beside that, and no texel is read that was not drawn.)
    const lag = Math.min(RING_STEP, (0.5 - FIELD_REACH) * this.size - RING_STEP / 2 - 1);
    let fresh = !weather.length;
    for (let i = this.first; i <= this.last; i++) {
      const d = held(i);
      if (!d || past(d, this.centres[i]!, lag)) fresh = false;
    }
    if (fresh) return;
    for (const i of weather) this.weatherDrawn[i] = this.weatherCentres[i];
    const label = `${this.id}.cloudFieldPlumes`;
    const pass = encoder.beginComputePass({ label, timestampWrites: this.ctx.perf.gpuPass(label) as GPUComputePassTimestampWrites | undefined });
    pass.setBindGroup(0, frame.frameBindGroup);
    pass.setBindGroup(1, groups.base);
    pass.setPipeline(this.weatherPipeline.get());
    for (const i of weather) {
      pass.setBindGroup(2, groups.weather[i]!);
      pass.dispatchWorkgroups(this.weatherSize / 8, this.weatherSize / 8);
    }
    pass.setPipeline(this.plumePipeline.get());
    for (const [k, window] of this.windows.entries()) {
      if (window.rows === 0) continue;
      pass.setBindGroup(2, groups.plumes[k]!);
      pass.dispatchWorkgroups(Math.ceil((2 * window.widest) / 64), window.rows);
    }
    pass.end();

    const draw = (name: string, view: GPUTextureView, pipeline: Tracked<GPURenderPipeline>, group: GPUBindGroup, rects: Rect[]): void => {
      if (!rects.length) return;
      const label = `${this.id}.cloudField${name}`;
      const p = encoder.beginRenderPass({ label, colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }], timestampWrites: this.ctx.perf.gpuPass(label) as GPURenderPassTimestampWrites | undefined });
      p.setPipeline(pipeline.get());
      p.setBindGroup(0, frame.frameBindGroup);
      p.setBindGroup(1, groups.base);
      p.setBindGroup(2, group);
      for (const [x, y, w, h] of rects) {
        p.setScissorRect(x, y, w, h);
        p.draw(3);
      }
      p.end();
    };
    const due = ringDue(this.turn >> 1, this.first, this.last);
    for (let i = this.first; i <= this.last; i++) {
      const layer = i % this.kept;
      draw(`Columns${i}`, groups.layers[layer]!, this.columnPipeline, groups.draw[i]!, ringRects(this.size, held(i), this.centres[i]!, i === due.ring ? due.band : -1));
      this.drawn[layer] = { ...this.centres[i]!, ring: i };
    }
  }

  dispose(): void {
    for (const r of [this.uniform, this.passUniform, this.weather, this.columns, this.rowBuffer, this.plumeBuffer]) r?.destroy();
  }
}
