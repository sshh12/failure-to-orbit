/**
 * Ground and sea of the lite renderer, from the same tiles, the same height authority and the same choice of tiles as the full
 * one (render/terrain/quadtree.ts): a craft stands on what is drawn, from the wheels to the whole globe, and no edge of a detailed
 * patch passes by. A tile here is a small mesh, its imagery and its slopes; one or two workers make them ready to upload (worker.ts),
 * one bake for each four, with a cache a phone can spare. The sea is part of the mesh and moves as ships ride it (waves.ts).
 */
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose, FrameContext } from '@/core/contracts/render';
import type { TileLayerManifest, TileManifest, TileSource, TileSourceSpec } from '@/core/contracts/terrain';
import { dirToTile, tileKeyString } from '@/core/geo/cubeSphere';
import { mat3, quat, v3, type Vec3 } from '@/core/math';
import { calmsOf, type Calm } from '@/core/geo/oceanSwell';
import { startWorker, type PageWorker } from '@/core/pageWorker';
import { bodyStrips } from '@/terrain/earthworks';
import { frustumTangents, lensShiftOf } from '../../core/frame/math';
import { fitLodScale, FADE_IN_SECONDS, FAST_FADE_SECONDS, FAST_FADE_WINDOW, GroundSpeed, capMorph, capRise, levelRange, lodK, morphWindow, smooth01, warpLevelCap } from '../../terrain/lod';
import { NIGHT_SIZE } from '../../terrain/nightImage';
import { STALE_FRAMES } from '../../terrain/poolPolicy';
import { BodyQuadtree, NIGHT_DARK, TILE_EMPTY, TILE_LOADING, TILE_QUEUED, TILE_READY, TILE_UPLOADING, type LodObserverFixed, type TileNode, type ViewFrustum } from '../../terrain/quadtree';
import { ownsData, resolveOwners } from '../../terrain/owners';
import { GroundPaint, PAINT_ROWS } from '../../terrain/paint';
import { sharedPackReader } from '../../terrain/sharedReader';
import { frameDir } from '../../terrain/tileMath';
import { absoluteTileSourceSpec } from '../../terrain/tileSourceSpec';
import type { WorkerInit } from '../../terrain/workerProtocol';
import { f16ToF32 } from '../../core/util/gpu';
import type { LiteMemory } from '../memory';
import { TILE_INSTANCE_BYTES } from '../pipelines';
import type { MipMaker } from '../textures';
import type { GroundAnswer, GroundJob, GroundTile } from './protocol';
import { ROCKS_WITHIN, type Rocky } from './rocks';
import { TILE_SLOTS } from './shader';
import { CONTACT_TILE, mipLevels, originOf, QUADS, RELIEF_SIZE, ROCK_FLOATS, TILE_VERTICES, VERTEX_WORDS, VERTS, WATER_SIZE } from './tile';
import { WAVE_TEXELS, waveRows } from './waves';

/** Layers of imagery and of night lights held. */
export const IMAGE_SLOTS = 144;
export const NIGHT_SLOTS = 144;
const IMAGE_SIZE = 256;
/** Edge of the finest quads, metres: finer ones would take more tiles than there are layers, for bumps a small screen does not show. */
const FINEST_QUAD = 1.2;
/** Frames a tile out of view keeps its layers when a tile in view needs them. */
const SEEN_FRAMES = 30;
/** Layers a view is not fitted to: tiles out of view hold some a while, and what arrives needs one free. */
const MOVING_SLOTS = 24;
/** Layers left free by the tiles that are only near the camera, not in view. */
const SPARE_SLOTS = 32;
/** Pixels a tile's texel of imagery covers where the next level takes over: about one. */
const PIXELS_PER_QUAD = 4;
/**
 * Tiles in view that a frame is fitted to: each is two thousand triangles, and there are other things to draw. It bites where the eye
 * is near the ground and sees a dozen levels at once; the finest of those have no imagery of their own that would be missed.
 */
const FITTED_TILES = 100;

/** The detail of the ground repeats over about this many metres at its finest octave but one. */
const DETAIL_METRES = 32;
/** Uploads of one frame: a tile's mesh is half a millisecond of a phone's page. */
const UPLOADS_A_FRAME = 2;
const JOBS_PER_WORKER = 3;
const WORKER_CACHE_BYTES = 16 * 1024 * 1024;
/** Frames before a tile whose worker failed is asked for again. */
const RETRY_FRAMES = 240;
/** Metres that what stands on the ground is moved at most to stand on the drawn one. */
const MOST_LIFT = 0.1;
/** Tiles drawn of one frame. */
const MAX_DRAWN = 320;
const TILE_FLOATS = TILE_INSTANCE_BYTES / 4;

/**
 * Indices of the tile's mesh with the skirts along its edges: all of it, quadrant after quadrant, then each quadrant as it stands in
 * for a child that is not there, with a skirt along its inner edges too: the child beside it may lie lower.
 */
function tileIndices(): { indices: Uint16Array<ArrayBuffer>; whole: number; quadrant: number } {
  const out: number[] = [];
  const half = QUADS / 2;
  const at = (i: number, j: number): number => j * VERTS + i;
  /** The skirt vertex of the k-th vertex of a line: 0 v = 0, 1 u = 1, 2 v = 1, 3 u = 0, 4 u = 1/2, 5 v = 1/2. */
  const low = (line: number, k: number): number => VERTS * VERTS + line * VERTS + k;
  const wall = (line: number, a: number, ka: number, b: number, kb: number): void => void out.push(low(line, ka), low(line, kb), b, low(line, ka), b, a);
  const quadrant = (q: number, alone: boolean): void => {
    const i0 = (q & 1) * half;
    const j0 = (q >> 1) * half;
    for (let j = j0; j < j0 + half; j++) {
      for (let i = i0; i < i0 + half; i++) out.push(at(i, j), at(i + 1, j), at(i, j + 1), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
    }
    for (let k = 0; k < half; k++) {
      const [i, j] = [i0 + k, j0 + k];
      if (j0 === 0 || alone) wall(j0 === 0 ? 0 : 5, at(i, j0), i, at(i + 1, j0), i + 1);
      if (i0 > 0 || alone) wall(i0 > 0 ? 1 : 4, at(i0 + half, j), j, at(i0 + half, j + 1), j + 1);
      if (j0 > 0 || alone) wall(j0 > 0 ? 2 : 5, at(i + 1, j0 + half), i + 1, at(i, j0 + half), i);
      if (i0 === 0 || alone) wall(i0 === 0 ? 3 : 4, at(i0, j + 1), j + 1, at(i0, j), j);
    }
  };
  for (let q = 0; q < 4; q++) quadrant(q, false);
  const whole = out.length;
  for (let q = 0; q < 4; q++) quadrant(q, true);
  return { indices: Uint16Array.from(out), whole, quadrant: (out.length - whole) / 4 };
}

class Slots {
  private readonly free: number[];
  constructor(readonly size: number) {
    this.free = Array.from({ length: size }, (_, i) => size - 1 - i);
  }
  get left(): number {
    return this.free.length;
  }
  take(): number {
    return this.free.pop() ?? -1;
  }
  give(i: number): void {
    if (i >= 0) this.free.push(i);
  }
}

interface Land {
  def: BodyDef;
  tree: BodyQuadtree;
  tileset: string;
  albedo: TileLayerManifest;
  night: TileLayerManifest | undefined;
  sea: number | null;
  calms: Calm[];
  /** The paving, the roads and their markings. */
  paint: GroundPaint;
  detailLevel: number;
  camera: { last: Vec3 | null; track: GroundSpeed; cap: number; cutAt: number };
  maxLevel: number;
  look: Look | null;
  K: number;
  frame: number;
  eager: boolean;
  drawn: number;
}

interface Drawn {
  land: Land;
  node: TileNode;
  /** -1: all of the tile. */
  quadrant: number;
  slot: number;
  distance: number;
  row: number;
}

export interface GroundStats {
  /** The finest level drawn. */
  level: number;
  drawn: number;
  /** Of these, tiles with paving, roads or markings on them. */
  paved: number;
  ready: number;
  waiting: number;
  loading: number;
  scale: number;
}

/** A tile's bounds: the sphere round it, and how high it reaches. */
type Bounds = Pick<TileNode, 'cull' | 'cullTop'>;

/** Can any of a tile be in view: is the sphere round it in the picture, and its top over the horizon? */
function inView(n: TileNode, { cull: s, cullTop }: Bounds, view: ViewFrustum, radius: number, occluder: number): boolean {
  const { eye } = view;
  const d = { x: s.cx - eye.x, y: s.cy - eye.y, z: s.cz - eye.z };
  if (!view.planes.every((p) => v3.dot(p, d) >= -s.r)) return false;
  const r = v3.len(eye);
  if (n.level < 2 || r <= occluder) return true;
  const beyond = Math.acos(Math.min(1, Math.max(-1, v3.dot(n.frame.cHat, eye) / r))) - n.angularRadius - Math.acos(occluder / r);
  return beyond <= Math.acos(Math.min(1, occluder / (radius + cullTop)));
}

interface Look {
  view: ViewFrustum;
  K: number;
  /** Metres to the horizon. */
  horizon: number;
}

/** Is a look the one before, but for less than a tile of `size` metres shows? */
function sameLook(was: Look, now: Look, size: number): boolean {
  return (
    Math.abs(now.K / was.K - 1) < 0.02 &&
    v3.dist(was.view.eye, now.view.eye) + Math.abs(now.horizon - was.horizon) < size / 32 &&
    now.view.planes.every((p, i) => v3.dot(p, was.view.planes[i]!) > 0.9995)
  );
}

/**
 * Is all of a tile, or of a quadrant of it, beside the picture? By a block round it: the sphere of a flat tile is mostly air, and
 * a third of what it lets through is a draw that shows nothing.
 */
function aside(n: TileNode, quadrant: number, radius: number, view: ViewFrustum): boolean {
  if (n.level < 3) return false;
  const u0 = quadrant < 0 ? 0 : (quadrant & 1) * 0.5;
  const v0 = quadrant < 0 ? 0 : (quadrant >> 1) * 0.5;
  const side = quadrant < 0 ? 1 : 0.5;
  // (The corners of the top stand so high that the round of the ground between them is under the plane through them.)
  const heights = [radius + n.hMin, (radius + n.cullTop) / Math.cos(n.angularRadius)];
  const block: Vec3[] = [];
  for (const u of [u0, u0 + side]) for (const v of [v0, v0 + side]) for (const r of heights) block.push(v3.sub(v3.scale(frameDir(n.frame, u, v), r), view.eye));
  return view.planes.some((p) => block.every((c) => v3.dot(p, c) < 0));
}

/** Distance from the body's middle of a vertex as the vertex stage places it (shader.ts), on the bed where there is sea over it. */
function bedOf(mesh: Float32Array, k: number, origin: Vec3, eye: Vec3, inst: Float32Array): number {
  const o = k * VERTEX_WORDS;
  const p = { x: mesh[o]! + origin.x, y: mesh[o + 1]! + origin.y, z: mesh[o + 2]! + origin.z };
  const wide = Math.min(1, Math.max(0, (v3.dist(p, eye) * inst[27]! - inst[38]!) / (inst[39]! - inst[38]!)));
  const placed = v3.addScaled(p, { x: mesh[o + 3]!, y: mesh[o + 4]!, z: mesh[o + 5]! }, Math.max(wide, inst[31]!));
  return v3.len(placed) - Math.max(0, f16ToF32(new Uint16Array(mesh.buffer, (o + 7) * 4 + 2, 1)[0]!));
}

export class LiteGround {
  /** A row a slot (`tileVertices`): read by the vertex stage, so that a tile is an instance and not a draw. */
  readonly vertices: GPUTexture;
  readonly indices: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly albedo: GPUTexture;
  readonly relief: GPUTexture;
  readonly water: GPUTexture;
  readonly night: GPUTexture;
  /** What of the earthworks shows on each tile: a row of texels a slot. */
  readonly paint: GPUTexture;
  private readonly painted = new Uint8Array(TILE_SLOTS);
  readonly stats: GroundStats = { drawn: 0, level: 0, paved: 0, ready: 0, waiting: 0, loading: 0, scale: 1 };
  /** Indices of a whole tile, and of a quadrant alone. */
  private readonly whole: number;
  private readonly quadrant: number;
  private readonly slots = new Slots(TILE_SLOTS);
  private readonly images = new Slots(IMAGE_SLOTS);
  private readonly nights = new Slots(NIGHT_SLOTS);
  private readonly lands = new Map<string, Land>();
  private readonly opening = new Set<string>();
  private readonly queue = new Map<TileNode, Land>();
  private readonly arrived: { land: Land; node: TileNode; result: GroundTile }[] = [];
  private readonly data = new Float32Array(MAX_DRAWN * TILE_FLOATS);
  private draws: Drawn[] = [];
  /** The tiles of the frame that was prepared whose rocks are near enough to be drawn. */
  rocky: Rocky[] = [];
  private workers: { worker: PageWorker; ready: boolean; jobs: Map<number, { land: Land; node: TileNode }>; family: string | null }[] = [];
  /** Of each slot: the rocks on its tile. */
  private readonly stones: (Float32Array | null)[] = Array.from({ length: TILE_SLOTS }, () => null);
  /** Of each slot: the vertices, where wheels and feet are seen on the tile. */
  private readonly trodden: (Float32Array | null)[] = Array.from({ length: TILE_SLOTS }, () => null);
  private readable = new Set<string>();
  private source: TileSource | null = null;
  private readonly manifests = new Map<string, Promise<TileManifest>>();
  private nextJob = 1;
  private scale = 1;
  private clock = 0;
  /** The tiles the view of the frame takes: drawn in view, over such a one, or asked for. */
  private inUse = new Set<TileNode>();
  /** What is known of tiles that were let go, so that they are not fetched to be found out of sight again: their own bounds, and the look they had no part in. */
  private readonly known = new WeakMap<TileNode, Bounds & { look: Look }>();
  /** The last frame each tile was among them. */
  private readonly seen = new WeakMap<TileNode, number>();
  private frameIndex = 0;
  private disposed = false;

  constructor(
    private readonly memory: LiteMemory,
    private readonly mips: MipMaker,
    private readonly defs: DefLibrary,
    private readonly spec: TileSourceSpec,
    private readonly makeSource: (spec: TileSourceSpec) => TileSource,
    private readonly readerReady: Promise<void>,
    private readonly workerCount: number,
    private readonly report: (message: string) => void,
  ) {
    const { device } = memory;
    const { indices, whole, quadrant } = tileIndices();
    this.whole = whole;
    this.quadrant = quadrant;
    const V = GPUBufferUsage.VERTEX;
    this.indices = memory.buffer('ground.indices', indices.byteLength, GPUBufferUsage.INDEX);
    device.queue.writeBuffer(this.indices, 0, indices);
    this.instances = memory.buffer('ground.instances', this.data.byteLength, V);
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    this.albedo = memory.texture('ground.albedo', { size: [IMAGE_SIZE, IMAGE_SIZE, IMAGE_SLOTS], format: 'rgba8unorm-srgb', mipLevelCount: mipLevels(IMAGE_SIZE), usage: usage | GPUTextureUsage.RENDER_ATTACHMENT });
    this.relief = memory.texture('ground.relief', { size: [RELIEF_SIZE, RELIEF_SIZE, TILE_SLOTS], format: 'rgba8unorm', mipLevelCount: mipLevels(RELIEF_SIZE), usage });
    this.water = memory.texture('ground.water', { size: [WATER_SIZE, WATER_SIZE, IMAGE_SLOTS], format: 'r8unorm', mipLevelCount: mipLevels(WATER_SIZE), usage });
    this.night = memory.texture('ground.night', { size: [NIGHT_SIZE, NIGHT_SIZE, NIGHT_SLOTS], format: 'r8unorm', mipLevelCount: 1, usage });
    this.vertices = memory.texture('ground.vertices', { size: [(TILE_VERTICES * VERTEX_WORDS) / 4, TILE_SLOTS + 1], format: 'rgba32uint', usage });
    this.paint = memory.texture('ground.paint', { size: [PAINT_ROWS, TILE_SLOTS], format: 'rgba32uint', usage });
  }

  /** The body's ground is drawn from its tiles this frame (false: something else must stand in for it). */
  covers(bodyId: string): boolean {
    const land = this.lands.get(bodyId);
    return land !== undefined && land.drawn > 0 && land.tree.roots.every((n) => n.state === TILE_READY);
  }

  /** The tiles a view wants are there. */
  isIdle(): boolean {
    return this.opening.size === 0 && this.queue.size === 0 && this.arrived.length === 0 && this.workers.every((w) => w.ready && w.jobs.size === 0);
  }

  /**
   * Is the ground under a body-fixed direction drawn as fine as the view wants it? A tile the picture does not show is not waited
   * for: with the layers full it is not even asked for (`select`), and whoever waited would wait until the camera turned.
   */
  settledAt(bodyId: string, dir: Vec3): boolean {
    return this.lands.get(bodyId)?.tree.settledAt(dir, this.frameIndex, (n) => n.state === TILE_READY || this.inUse.has(n)) ?? false;
  }

  readyTileAt(bodyId: string, dir: Vec3): TileNode | null {
    const land = this.lands.get(bodyId);
    if (!land) return null;
    let found: TileNode | null = null;
    for (const n of land.tree.allNodes()) {
      if (n.state !== TILE_READY || (found && n.level <= found.level)) continue;
      if (n.frame.edgeNormals.every((e) => v3.dot(e, dir) >= 0) && v3.dot(n.frame.cHat, dir) > 0) found = n;
    }
    return found;
  }

  /**
   * How far to lift what stands at a body-fixed direction, `height` metres over the datum, so that it stands on the ground of the last
   * frame, which is flat between vertices a stride apart. At most a hand's breadth: more would show it where it is not. On a rock,
   * which is drawn by itself, and where no fine ground is drawn: nothing.
   */
  liftAt(bodyId: string, dir: Vec3, height: number): number {
    for (const { land, node: n, quadrant, slot, row } of this.draws) {
      const mesh = this.trodden[slot];
      if (!mesh || land.def.id !== bodyId) continue;
      const { key, u, v } = dirToTile(dir, n.level);
      if (key.face !== n.key.face || key.x !== n.key.x || key.y !== n.key.y) continue;
      if (quadrant >= 0 && quadrant !== (u < 0.5 ? 0 : 1) + (v < 0.5 ? 0 : 2)) continue;
      const inst = this.data.subarray(row * TILE_FLOATS, (row + 1) * TILE_FLOATS);
      const at = (i: number, j: number): number => bedOf(mesh, j * VERTS + i, n.origin, land.look!.view.eye, inst) - land.def.radius;
      const [i, j] = [Math.min(Math.floor(u * QUADS), QUADS - 1), Math.min(Math.floor(v * QUADS), QUADS - 1)];
      const [s, t] = [u * QUADS - i, v * QUADS - j];
      const [b, c] = [at(i + 1, j), at(i, j + 1)];
      const a = s + t <= 1 ? at(i, j) : at(i + 1, j + 1);
      const drawn = s + t <= 1 ? a + (b - a) * s + (c - a) * t : a + (c - a) * (1 - s) + (b - a) * (1 - t);
      return this.onRock(land, dir) ? 0 : Math.min(MOST_LIFT, Math.max(-MOST_LIFT, drawn - height));
    }
    return 0;
  }

  private onRock(land: Land, dir: Vec3): boolean {
    return this.draws.some(({ land: of, node: { origin }, slot, distance }) => {
      const rocks = this.stones[slot];
      if (of !== land || !rocks || distance > ROCKS_WITHIN) return false;
      for (let i = 0; i < rocks.length; i += ROCK_FLOATS) {
        const foot = { x: origin.x + rocks[i]!, y: origin.y + rocks[i + 1]!, z: origin.z + rocks[i + 2]! };
        const beside = v3.addScaled(foot, dir, -v3.dot(foot, dir));
        if (v3.lenSq(beside) < rocks[i + 7]! ** 2 && v3.dot(foot, dir) > 0) return true;
      }
      return false;
    });
  }

  /** The tile set of a body: read once, by whoever asks first. */
  async files(): Promise<{ source: TileSource; manifest(tileset: string): Promise<TileManifest> }> {
    await this.readerReady;
    const source = (this.source ??= this.makeSource(this.spec));
    return {
      source,
      manifest: (tileset) => {
        let m = this.manifests.get(tileset);
        if (!m) this.manifests.set(tileset, (m = source.manifest(tileset)));
        return m;
      },
    };
  }

  /**
   * Choose the tiles of the frame's bodies, take what arrived, and write the places of what is drawn. `shown`: the bodies near
   * enough to be more than a point, the nearest first.
   */
  prepare(frame: FrameContext, shown: readonly BodyPose[], airBody: string | null): void {
    this.frameIndex = frame.frameIndex;
    this.clock += Math.min(Math.max(frame.realDt, 0), 0.1);
    this.fit(frame.realDt);
    this.inUse.clear();
    for (const pose of shown) {
      const land = this.lands.get(pose.id);
      if (land) this.select(land, frame, pose);
      else this.open(pose.id);
    }
    this.hire(shown.map((p) => p.id).filter((id) => this.lands.has(id)));
    for (const [n] of this.queue) {
      if (n.pinned || n.lastTouched >= this.frameIndex - STALE_FRAMES) continue;
      this.queue.delete(n);
      n.state = TILE_EMPTY;
    }
    this.dispatch();
    this.take();
    this.draws = [];
    this.rocky = [];
    for (const pose of shown) {
      const land = this.lands.get(pose.id);
      if (!land) continue;
      const waves = land.sea !== null && pose.id === airBody;
      if (waves) this.memory.device.queue.writeTexture({ texture: this.vertices, origin: [0, TILE_SLOTS] }, waveRows(land.def, land.calms, pose, frame.snapshot.ut), { bytesPerRow: WAVE_TEXELS * 16 }, [WAVE_TEXELS, 1]);
      this.place(land, frame, pose, waves ? 2 : pose.id === airBody ? 1 : 0);
    }
    this.draws.sort((a, b) => a.quadrant - b.quadrant || a.distance - b.distance);
    if (this.draws.length > 0) {
      // The rows go up in the order they are drawn: near ground first, so that what it hides is not shaded.
      const sorted = new Float32Array(this.draws.length * TILE_FLOATS);
      this.draws.forEach((d, i) => {
        sorted.set(this.data.subarray(d.row * TILE_FLOATS, (d.row + 1) * TILE_FLOATS), i * TILE_FLOATS);
        d.row = i;
      });
      this.data.set(sorted);
      this.memory.device.queue.writeBuffer(this.instances, 0, sorted);
    }
    this.stats.drawn = this.draws.length;
    this.stats.level = this.draws.reduce((most, d) => Math.max(most, d.node.level), 0);
    this.stats.paved = this.draws.reduce((n, d) => n + this.painted[d.slot]!, 0);
    this.stats.waiting = this.queue.size + this.arrived.length;
    this.stats.loading = this.workers.reduce((n, w) => n + w.jobs.size, 0);
    this.stats.ready = TILE_SLOTS - this.slots.left;
    this.stats.scale = this.scale;
  }

  /** Of the frame that was prepared. */
  get triangles(): number {
    return this.draws.reduce((sum, d) => sum + (d.quadrant < 0 ? this.whole : this.quadrant), 0) / 3;
  }

  draw(pass: GPURenderPassEncoder): void {
    pass.setVertexBuffer(0, this.instances);
    pass.setIndexBuffer(this.indices, 'uint16');
    this.drawCalls = 0;
    // Whole tiles, then each of the four quadrants that stand in for a child: at most five draws.
    for (let from = 0; from < this.draws.length; ) {
      const { quadrant } = this.draws[from]!;
      let to = from + 1;
      while (this.draws[to]?.quadrant === quadrant) to++;
      const [count, first] = quadrant < 0 ? [this.whole, 0] : [this.quadrant, this.whole + quadrant * this.quadrant];
      pass.drawIndexed(count, to - from, first, 0, from);
      this.drawCalls++;
      from = to;
    }
  }

  /** Draws of the last frame: many tiles are one. */
  drawCalls = 0;

  get drawCount(): number {
    return this.draws.length;
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.workers) w.worker.terminate();
    for (const a of this.arrived) a.result.albedo?.close();
  }

  // ------------------------------------------------------------------------------------------------- bodies

  private open(id: string): void {
    const def = this.defs.bodies[id];
    if (!def?.terrain || this.opening.has(id)) return;
    this.opening.add(id);
    const terrain = def.terrain;
    void (async () => {
      try {
        const files = await this.files();
        const manifest = await files.manifest(terrain.tileset);
        if (this.disposed) return;
        const albedo = manifest.layers['albedo'];
        if (!albedo) throw new Error(`tile set "${terrain.tileset}" has no albedo layer`);
        const sea = def.ocean ? def.ocean.seaLevel : null;
        const tree = new BodyQuadtree(def.radius, terrain.minElevation, terrain.maxElevation, sea);
        const maxLevel = Math.min(terrain.maxRenderLevel, Math.round(Math.log2(tree.faceSize / (QUADS * FINEST_QUAD))));
        this.lands.set(id, {
          def,
          tree,
          tileset: terrain.tileset,
          albedo,
          night: def.render.surface?.nightLights ? manifest.layers['night'] : undefined,
          sea,
          calms: calmsOf(Object.values(this.defs.sites).filter((s) => s.bodyId === def.id)),
          paint: new GroundPaint(bodyStrips(def, Object.values(this.defs.sites)), this.defs.surfaces, def.radius),
          detailLevel: Math.round(Math.log2(tree.faceSize / DETAIL_METRES)),
          camera: { last: null, track: new GroundSpeed(), cap: maxLevel + 1, cutAt: 0 },
          maxLevel,
          look: null,
          K: 0,
          frame: -1,
          eager: true,
          drawn: 0,
        });
        this.opening.delete(id);
      } catch (e) {
        // (It stays among the ones being opened: a set that cannot be read is said once, and the body keeps its stand-in.)
        this.report(`lite ground: ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
  }

  /** Workers that can read these bodies: a worker is told its bodies once, so a new body means new workers. */
  private hire(ids: readonly string[]): void {
    if (ids.length === 0 || ids.every((id) => this.readable.has(id))) return;
    for (const id of ids) this.readable.add(id);
    // The bodies of the last few views, no more: every body a worker knows costs it a start and memory.
    while (this.readable.size > 3) this.readable.delete([...this.readable].find((id) => !ids.includes(id)) ?? this.readable.values().next().value!);
    for (const w of this.workers) {
      w.worker.terminate();
      for (const { node } of w.jobs.values()) node.state = TILE_EMPTY;
    }
    const { defs } = this;
    const init: WorkerInit = {
      type: 'init',
      defs: { bodies: defs.bodies, rootBodyId: defs.rootBodyId, sites: defs.sites, resources: {}, surfaces: defs.surfaces, parts: {}, vehicles: {}, scenarios: {}, sections: {} },
      source: absoluteTileSourceSpec(this.spec, globalThis.location.href),
      bodies: [...this.readable],
      cacheBytes: WORKER_CACHE_BYTES,
    };
    const reader = init.source.kind === 'pack' ? sharedPackReader(init.source) : null;
    this.workers = Array.from({ length: this.workerCount }, (_, i) => {
      const worker = startWorker((Worker) => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: `lite-ground-${i}` }));
      const slot: LiteGround['workers'][number] = { worker, ready: false, jobs: new Map(), family: null };
      worker.onmessage = (ev: MessageEvent<GroundAnswer>) => this.answer(slot, ev.data);
      worker.onerror = (ev) => this.report(`lite ground: a tile worker: ${ev.message}`);
      const port = reader?.connect();
      if (port) worker.postMessage({ ...init, port }, [port]);
      else worker.postMessage(init);
      return slot;
    });
  }

  private answer(slot: LiteGround['workers'][number], msg: GroundAnswer): void {
    if (this.disposed) return;
    if (msg.type === 'ready') {
      slot.ready = true;
      this.dispatch();
      return;
    }
    const job = slot.jobs.get(msg.id);
    if (!job) {
      if (msg.type === 'error') this.report(`lite ground: ${msg.message}`);
      else msg.albedo?.close();
      return;
    }
    slot.jobs.delete(msg.id);
    if (msg.type === 'error') {
      if (job.node.failures++ === 0) this.report(`lite ground: ${msg.message}`);
      job.node.state = TILE_EMPTY;
      job.node.deferUntil = this.frameIndex + RETRY_FRAMES;
    } else {
      job.node.state = TILE_UPLOADING;
      this.arrived.push({ ...job, result: msg });
    }
    this.dispatch();
  }

  /** 2: somebody waits for the tile, 1: it is in view, 0: it is only near the camera. */
  private need(n: TileNode): number {
    return n.level === 0 ? 2 : !this.inUse.has(n) ? 0 : n.awaited > 0 ? 2 : 1;
  }

  private dispatch(): void {
    while (this.queue.size > 0 && this.arrived.length < 2 * UPLOADS_A_FRAME + this.workers.length) {
      const free = this.workers.filter((w) => w.ready && w.jobs.size < JOBS_PER_WORKER).sort((a, b) => a.jobs.size - b.jobs.size);
      if (free.length === 0) return;
      let best: TileNode | null = null;
      let bestRank = -Infinity;
      for (const [n, land] of this.queue) {
        if (!this.readable.has(land.def.id)) continue;
        const rank = n.level === 0 ? Infinity : this.need(n) * 1e8 + n.priority;
        if (best === null || rank > bestRank) {
          best = n;
          bestRank = rank;
        }
      }
      if (!best) return;
      const land = this.queue.get(best)!;
      this.queue.delete(best);
      best.state = TILE_LOADING;
      // Tiles of one parent are one bake: to the worker that has it.
      const family = `${land.def.id}/${best.parent ? tileKeyString(best.parent.key) : ''}`;
      const slot = free.find((w) => w.family === family) ?? free[0]!;
      slot.family = family;
      const id = this.nextJob++;
      slot.jobs.set(id, { land, node: best });
      const job: GroundJob = { type: 'tile', id, bodyId: land.def.id, tileset: land.tileset, key: best.key, image: ownsData(land.albedo, best), night: ownsData(land.night, best), first: this.inUse.has(best) };
      slot.worker.postMessage(job);
    }
  }

  // ------------------------------------------------------------------------------------------------- tiles

  /** Tiles that arrived become meshes and layers, the needed ones first. */
  private take(): void {
    this.arrived.sort((p, q) => this.need(q.node) - this.need(p.node));
    let done = 0;
    for (let i = 0; i < this.arrived.length && done < UPLOADS_A_FRAME; ) {
      const a = this.arrived[i]!;
      const n = a.node;
      const stale = this.need(n) === 0 && (n.lastTouched < this.frameIndex - STALE_FRAMES || !this.roomy());
      if (!stale && !this.room(a)) {
        i++;
        continue;
      }
      this.arrived.splice(i, 1);
      if (stale) {
        a.result.albedo?.close();
        n.state = TILE_EMPTY;
      } else {
        this.upload(a);
        done++;
      }
    }
  }

  /** Is there room for tiles that are only near the camera? */
  private roomy(): boolean {
    return this.slots.left > SPARE_SLOTS && this.images.left > SPARE_SLOTS / 2 && this.nights.left > SPARE_SLOTS / 2;
  }

  /** Are there slots for the tile, others letting theirs go if need be? */
  private room(a: LiteGround['arrived'][number]): boolean {
    const image = a.result.albedo !== null;
    const night = a.result.night !== null;
    for (let tries = 0; tries < 4; tries++) {
      const short = this.slots.left === 0 || (image && this.images.left === 0) || (night && this.nights.left === 0);
      if (!short) return true;
      let best: { node: TileNode; land: Land; helps: boolean } | null = null;
      for (const land of this.lands.values()) {
        for (const n of land.tree.allNodes()) {
          if (n === a.node || !this.spare(n)) continue;
          // (One without what is short goes too when nothing better may: a picture is let go only when nothing is drawn with it.)
          const helps = this.slots.left === 0 || (image && this.images.left === 0 && n.imageLayer >= 0) || (night && this.nights.left === 0 && n.nightLayer >= 0);
          if (!best || Number(helps) - Number(best.helps) > 0 || (helps === best.helps && n.lastTouched < best.node.lastTouched)) best = { node: n, land, helps };
        }
      }
      if (!best) return false;
      this.drop(best.land, best.node);
    }
    return false;
  }

  private drop(land: Land, n: TileNode): void {
    this.slots.give(n.heightLayer);
    if (n.imageLayer >= 0) this.images.give(n.imageLayer);
    if (n.nightLayer >= 0) this.nights.give(n.nightLayer);
    n.heightLayer = n.normalLayer = n.imageLayer = n.nightLayer = -1;
    n.imageOwner = n.nightOwner = null;
    n.state = TILE_EMPTY;
    if (n.parent) n.parent.readyChildren--;
    this.known.set(n, { cull: n.cull, cullTop: n.cullTop, look: land.look! });
    land.tree.release(n);
  }

  private upload({ land, node: n, result: r }: LiteGround['arrived'][number]): void {
    const { device } = this.memory;
    const slot = this.slots.take();
    n.heightLayer = n.normalLayer = slot;
    n.h0 = r.h0;
    n.origin = originOf(n.key, land.def.radius, r.h0);
    this.stones[slot] = r.rocks;
    this.trodden[slot] = land.tree.faceSize / 2 ** n.level <= CONTACT_TILE ? new Float32Array(r.vertices) : null;
    device.queue.writeTexture({ texture: this.vertices, origin: [0, slot] }, r.vertices, { bytesPerRow: TILE_VERTICES * VERTEX_WORDS * 4 }, [(TILE_VERTICES * VERTEX_WORDS) / 4, 1]);
    this.layer(this.relief, slot, r.relief, RELIEF_SIZE, 4);
    const paint = land.paint.block(n.frame.cHat, land.tree.faceSize / 2 ** n.level);
    this.painted[slot] = paint ? 1 : 0;
    if (paint) device.queue.writeTexture({ texture: this.paint, origin: [0, slot] }, paint, { bytesPerRow: PAINT_ROWS * 16 }, [PAINT_ROWS, 1]);
    if (r.albedo) {
      n.imageLayer = this.images.take();
      device.queue.copyExternalImageToTexture({ source: r.albedo }, { texture: this.albedo, origin: [0, 0, n.imageLayer] }, [IMAGE_SIZE, IMAGE_SIZE]);
      r.albedo.close();
      this.mips.ask(this.albedo, n.imageLayer);
      if (r.water) this.layer(this.water, n.imageLayer, r.water, WATER_SIZE, 1);
    }
    if (r.night) {
      n.nightLayer = this.nights.take();
      this.layer(this.night, n.nightLayer, r.night, NIGHT_SIZE, 1);
    } else if (r.dark) n.nightLayer = NIGHT_DARK;
    n.slopeScale = r.slopeScale;
    n.failures = 0;
    land.tree.applyBake(n, r.hMin, r.hMax, r.quadrants);
    n.state = TILE_READY;
    n.readyFrame = this.frameIndex;
    n.lastTouched = Math.max(n.lastTouched, this.frameIndex);
    if (n.parent) n.parent.readyChildren++;
  }

  /** A layer and its mip levels, which lie one behind another. */
  private layer(texture: GPUTexture, layer: number, data: Uint8Array<ArrayBuffer>, size: number, channels: number): void {
    let offset = 0;
    for (let m = 0; m < texture.mipLevelCount; m++) {
      const w = size >> m;
      this.memory.device.queue.writeTexture({ texture, mipLevel: m, origin: [0, 0, layer] }, data, { offset, bytesPerRow: w * channels, rowsPerImage: w }, [w, w]);
      offset += w * w * channels;
    }
  }

  // ------------------------------------------------------------------------------------------------- the view

  /** Hold the view inside the slots there are: with more wanted than fit, every tile is used at a shorter distance. */
  private fit(dt: number): void {
    let images = 0;
    for (const land of this.lands.values()) {
      for (const n of land.tree.allNodes()) if (this.inUse.has(n) && (n.imageLayer >= 0 || (n.state !== TILE_READY && ownsData(land.albedo, n)))) images++;
    }
    this.scale = fitLodScale(this.scale, this.scale, Math.max(this.inUse.size / (TILE_SLOTS - MOVING_SLOTS), images / (IMAGE_SLOTS - MOVING_SLOTS), this.draws.reduce((n, d) => n + (d.quadrant < 0 ? 1 : 0.25), 0) / FITTED_TILES), dt);
  }

  private frustum(frame: FrameContext, pose: BodyPose): ViewFrustum {
    const q = frame.camera.qViewToRoot;
    const f = quat.rotate(q, { x: 0, y: 0, z: -1 });
    const r = quat.rotate(q, { x: 1, y: 0, z: 0 });
    const u = quat.rotate(q, { x: 0, y: 1, z: 0 });
    const tan = Math.tan(frame.camera.fovY / 2);
    const side = frustumTangents((tan * frame.renderSize[0]) / frame.renderSize[1], tan, lensShiftOf(frame.camera));
    const plane = (a: Vec3, t: number, sign: number): Vec3 => quat.rotateInv(pose.qFixedToRoot, v3.normalize(v3.addScaled(v3.scale(f, t), a, sign)));
    return { eye: pose.cameraFixed, planes: [plane(r, side.right, -1), plane(r, side.left, 1), plane(u, side.top, -1), plane(u, side.bottom, 1)] };
  }

  private use(n: TileNode): void {
    for (let t: TileNode | null = n; t && !this.inUse.has(t); t = t.parent) {
      this.inUse.add(t);
      this.seen.set(t, this.frameIndex);
    }
  }

  /** May this tile's layers go to one in view? Not while anything finer of it is there or on its way. */
  private spare(n: TileNode): boolean {
    if (n.state !== TILE_READY || n.level === 0 || n.readyChildren > 0 || n.readyFrame >= this.frameIndex) return false;
    if ((this.seen.get(n) ?? -SEEN_FRAMES) >= this.frameIndex - SEEN_FRAMES) return false;
    return !n.children?.some((c) => c.state === TILE_LOADING || c.state === TILE_UPLOADING);
  }

  private select(land: Land, frame: FrameContext, pose: BodyPose): void {
    const { tree } = land;
    const terrain = land.def.terrain!;
    const dt = Math.max(frame.realDt, 1e-4);
    const cam = pose.cameraFixed;
    const r = v3.len(cam);
    const across = (from: Vec3, to: Vec3): number => {
      const d = v3.sub(to, from);
      const radial = v3.dot(d, to) / Math.max(v3.len(to), 1);
      return Math.sqrt(Math.max(0, v3.lenSq(d) - radial * radial));
    };
    const last = land.frame === frame.frameIndex - 1 ? land.camera.last : null;
    const cut = last === null || v3.dist(last, cam) > Math.max(50, 0.25 * Math.max(pose.cameraAltitude, 0));
    const speed = last ? land.camera.track.update(across(last, cam), dt) : 0;
    const cap = warpLevelCap(tree.faceSize, speed, land.maxLevel);
    land.camera.cap = cut ? cap : capRise(land.camera.cap, cap);
    land.camera.last = v3.clone(cam);
    land.frame = frame.frameIndex;
    if (cut) land.eager = true;
    // (Whoever waits for the ground right after a cut does not show it yet.)
    const unseen = cut || (this.clock < land.camera.cutAt + FAST_FADE_WINDOW && tree.waitedFor(frame.frameIndex));
    if (unseen) land.camera.cutAt = this.clock;
    const target = Math.max(1.25, lodK(frame.renderSize[1], frame.camera.fovY, PIXELS_PER_QUAD) * this.scale);
    land.K = land.K === 0 || cut ? target : land.K + (target - land.K) * (1 - Math.exp(-dt / 0.25));
    const observers: LodObserverFixed[] = [{ pos: cam, r, dir: v3.scale(cam, 1 / r), bias: 0, vessel: false, cap: land.camera.cap }];
    const view = this.frustum(frame, pose);
    const look: Look = { view, K: land.K, horizon: Math.sqrt(2 * land.def.radius * Math.max(pose.cameraAltitude, 0)) };
    land.look = look;
    const occluderRadius = land.sea !== null ? land.def.radius + land.sea - 100 : land.def.radius + terrain.minElevation;
    tree.select({
      frameIndex: frame.frameIndex,
      time: this.clock,
      observers,
      K: land.K,
      window: morphWindow(land.K),
      cap: land.camera.cap,
      maxLevel: land.maxLevel,
      frustum: view,
      occluderRadius,
      fadeSeconds: unseen ? 0 : this.clock < land.camera.cutAt + FAST_FADE_WINDOW ? FAST_FADE_SECONDS : FADE_IN_SECONDS,
      prefetch: 0,
      relief: null,
      eager: land.eager,
    });
    if (tree.wanted.length === 0) land.eager = false;
    for (const item of tree.items) if (item.visible) this.use(item.node);
    for (const n of tree.wanted) {
      const known = this.known.get(n);
      const seen = n.level === 0 || (inView(n, known ?? n, view, land.def.radius, occluderRadius) && !(known && sameLook(known.look, look, tree.faceSize / 2 ** n.level)));
      if (seen) this.use(n);
      if (n.state !== TILE_EMPTY || n.deferUntil > frame.frameIndex || (!seen && !this.roomy())) continue;
      n.state = TILE_QUEUED;
      n.queuedAt = frame.frameIndex;
      this.queue.set(n, land);
    }
    tree.wanted.length = 0;
  }

  /** The rows of the tiles of a body that are in view. `air`: 0 none, 1 it has the frame's air, 2 and the waves of its sea. */
  private place(land: Land, frame: FrameContext, pose: BodyPose, air: number): void {
    const m = mat3.fromQuat(pose.qFixedToRoot);
    const c = pose.centerRelCam;
    const w = morphWindow(land.K);
    const turn = (p: Vec3): Vec3 => ({ x: m[0]! * p.x + m[1]! * p.y + m[2]! * p.z, y: m[3]! * p.x + m[4]! * p.y + m[5]! * p.z, z: m[6]! * p.x + m[7]! * p.y + m[8]! * p.z });
    land.drawn = 0;
    for (const { node: n, quadrant, visible } of land.tree.items) {
      if (!visible || n.state !== TILE_READY || this.draws.length >= MAX_DRAWN || aside(n, quadrant, land.def.radius, land.look!.view)) continue;
      if (!n.imageOwner) resolveOwners(n, land.albedo, land.night);
      const image = n.imageOwner!;
      const night = n.nightOwner;
      const o = turn(n.origin);
      const row = this.draws.length;
      const f = this.data;
      const k = row * TILE_FLOATS;
      f[k] = m[0]!;
      f[k + 1] = m[1]!;
      f[k + 2] = m[2]!;
      f[k + 3] = o.x + c.x;
      f[k + 4] = m[3]!;
      f[k + 5] = m[4]!;
      f[k + 6] = m[5]!;
      f[k + 7] = o.y + c.y;
      f[k + 8] = m[6]!;
      f[k + 9] = m[7]!;
      f[k + 10] = m[8]!;
      f[k + 11] = o.z + c.z;
      this.into(k + 12, n, image, image.imageLayer, 0);
      this.into(k + 16, n, night ?? n, night && night.nightLayer >= 0 ? night.nightLayer : -1, 1 / NIGHT_SIZE);
      const fine = 2 ** (land.detailLevel - n.level);
      f[k + 20] = (n.key.x * fine) % 64;
      f[k + 21] = (n.key.y * fine) % 64;
      f[k + 22] = fine;
      f[k + 23] = n.normalLayer;
      const a = turn(v3.normalize(n.frame.a));
      const b = turn(v3.normalize(n.frame.b));
      const age = this.clock - n.activatedAt;
      const fade = n.fadeSeconds > 0 && age < n.fadeSeconds ? 1 - smooth01(age / n.fadeSeconds) : 0;
      f.set([a.x, a.y, a.z, n.level > 0 ? 1 / levelRange(n.level, land.K, land.tree.faceSize) : 0], k + 24);
      f.set([b.x, b.y, b.z, n.level > 0 ? Math.max(fade, capMorph(n.level, n.capFrame === frame.frameIndex ? n.cap : land.camera.cap)) : 0], k + 28);
      f.set([c.x, c.y, c.z, air, n.slopeScale, this.painted[n.heightLayer]!, w.m0, w.m1], k + 32);
      const s = n.sphere;
      const at = turn({ x: s.cx, y: s.cy, z: s.cz });
      const distance = Math.hypot(at.x + c.x, at.y + c.y, at.z + c.z) - s.r;
      this.draws.push({ land, node: n, quadrant, slot: n.heightLayer, distance, row });
      land.drawn++;
      const rocks = this.stones[n.heightLayer];
      if (rocks && distance < ROCKS_WITHIN) this.rocky.push({ rocks, at: v3.add(o, c), turn: pose.qFixedToRoot, quadrant });
    }
  }

  /** Where a tile lies in the picture of an ancestor: offset, scale, layer. `border`: texels round the picture that belong to its neighbours. */
  private into(k: number, n: TileNode, owner: TileNode, layer: number, border: number): void {
    const d = 2 ** (n.level - owner.level);
    const inside = 1 - 2 * border;
    this.data[k] = border + ((n.key.x - owner.key.x * d) / d) * inside;
    this.data[k + 1] = border + ((n.key.y - owner.key.y * d) / d) * inside;
    this.data[k + 2] = inside / d;
    this.data[k + 3] = layer;
  }
}
