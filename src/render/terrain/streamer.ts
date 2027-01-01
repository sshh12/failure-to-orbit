/**
 * Tile streaming: the worker pool, the request queue (priorities, cancellation of stale requests), the
 * per-frame upload budget, the fixed GPU pools and LRU eviction. One streamer serves every terrain body.
 *
 * Life of a tile: EMPTY -> QUEUED (wanted by a selection pass) -> LOADING (a worker bakes and decodes it)
 * -> UPLOADING (result waits for its turn in the upload budget) -> READY (layers written, mips encoded).
 * A READY tile with READY children, a pinned tile (always-resident levels) and a tile touched recently are
 * never evicted, so a drawn tile's parents and image owners are always resident.
 *
 * Full pools. The pools are fixed, and a view can ask for more tiles than they
 * hold (the pad at 1440p with a vessel observer did). Three things keep that from costing anything but
 * detail: `demand()` reports the live demand on each pool so that the feature can shrink its level ranges
 * until the view fits (feature.ts, `lodScale`); a frame looks for an evictable tile at most once per kind of
 * layer (the search walks every node: with hundreds of arrived tiles waiting it was 2 to 3 ms a frame); and a
 * tile that has waited STALL_GIVE_UP_FRAMES for a layer is given up and not requested again for
 * STALL_RETRY_FRAMES, so the streamer comes to rest with its parent drawn in its place.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderContext } from '@/core/contracts/render';
import type { TileLayerManifest, TileSourceSpec } from '@/core/contracts/terrain';
import { coreOf } from '@/render/core';
import { BatchMipGenerator, LayerPool } from './gpuPools';
import { GRID_VERTS } from './lod';
import { BodyQuadtree, NIGHT_DARK, quadrantRanges, TILE_EMPTY, TILE_LOADING, TILE_QUEUED, TILE_READY, TILE_UPLOADING, type TileNode } from './quadtree';
import { NIGHT_SIZE } from './nightImage';
import { fitPools, KEEP_FRAMES, neededNow, pickEviction, STALE_FRAMES, tilesTo } from './poolPolicy';
import { levelShare, type Lease, type MemoryOwner } from '@/core/memory';
import { startWorker, type PageWorker } from '@/core/pageWorker';
import { ownsData } from './owners';
import { sharedPackReader } from './sharedReader';
import { absoluteTileSourceSpec, fetchTileSourceSpec } from './tileSourceSpec';
import type { TileJob, TileResult, WorkerInit, WorkerResponse } from './workerProtocol';

export interface StreamBody {
  id: string;
  tileset: string;
  tree: BodyQuadtree;
  albedoLayer: TileLayerManifest;
  /** Night-light layer, when the body shows night lights and its tile set has one. */
  nightLayer: TileLayerManifest | undefined;
}

export interface StreamerOptions {
  /** Module workers (default min(8, cores - 2)). */
  workers: number;
  /** Layers of the height and normal/material arrays (one of each per render tile). */
  tileLayers: number;
  /** Layers of the albedo and aux arrays (one of each per tile with image data of its own). */
  imageLayers: number;
  /**
   * Layers of the night-light array (one channel with a border texel; dark tiles take none). Night images
   * belong to tiles of the coarse levels, which almost always have resident children and so cannot be
   * evicted: the pool holds every lit tile of levels 0..3 of the near body and those of the two levels
   * below that were in view lately.
   */
  nightLayers: number;
  /** Upload budget per frame: tiles and milliseconds, whichever is reached first. */
  uploadTiles: number;
  uploadMs: number;
  /** Decoded-tile cache of each worker's height authority, bytes. */
  workerCacheBytes: number;
}

export const DEFAULT_STREAMER_OPTIONS: StreamerOptions = {
  workers: Math.max(1, Math.min(8, (globalThis.navigator?.hardwareConcurrency ?? 4) - 2)),
  tileLayers: 1280,
  imageLayers: 1024,
  nightLayers: 1024,
  uploadTiles: 8,
  uploadMs: 2,
  workerCacheBytes: 96 * 1024 * 1024,
};

const IMAGE_SIZE = 256;
/**
 * Jobs a worker holds at once. A job waits for its reads far longer than it computes (some 0.4 s of a bucket's answer
 * against 40 ms of baking): one at a time, eight workers got twenty tiles a second whatever the link and the machine.
 */
const JOBS_PER_WORKER = 4;
/** Frames an arrived tile waits for a layer in a full pool before it is given up. */
export const STALL_GIVE_UP_FRAMES = 240;
/** Frames a tile that was given up is not requested again. */
export const STALL_RETRY_FRAMES = 900;
/** Evictions remembered for the read-out `StreamStats.streamedAgainTotal` (three times the tile pool). */
const AGAIN_KEPT = 4096;

interface WorkerSlot {
  worker: PageWorker;
  ready: boolean;
  /** The jobs it has not answered yet, JOBS_PER_WORKER at most. */
  jobs: Map<number, { node: TileNode; body: StreamBody }>;
}

interface Arrived {
  result: TileResult;
  node: TileNode;
  body: StreamBody;
  /** performance.now() from which the result may be uploaded (artificial streaming delay). */
  at: number;
  /** Frames in which it found no layer. */
  stalled: number;
}

/** Live demand on the pools: tiles a counted selection pass used within the last `window` frames, and the pinned ones. */
export interface PoolDemand {
  /** Tiles (one height and one normal layer each), and those of them that own an image. */
  tiles: number;
  images: number;
  /** Largest share of a pool the demand takes (tiles / tile layers, images / image layers). */
  ratio: number;
  /**
   * Layers a tile that is only held ahead could take (poolPolicy.ts): free ones and those of tiles nothing has
   * touched for KEEP_FRAMES, in the tighter of the tile and the image pool. A request-only pass does not run
   * while this is small: what it asked for would arrive and be let go.
   */
  room: number;
}

export interface StreamStats {
  queued: number;
  loading: number;
  uploading: number;
  ready: number;
  freeTileLayers: number;
  freeImageLayers: number;
  freeNightLayers: number;
  uploadedTotal: number;
  evictedTotal: number;
  cancelledTotal: number;
  /** Uploads that had to wait because a pool was full and nothing could be evicted. */
  stalledTotal: number;
  /** Arrived tiles waiting for a layer in this frame. */
  stalled: number;
  /** Tiles given up after STALL_GIVE_UP_FRAMES without a layer (their parents stand in; retried later). */
  droppedTotal: number;
  /** Arrivals that no view needed and that found no layer to take within STALL_GIVE_UP_FRAMES: let go, and free to be asked for again (poolPolicy.ts). */
  aheadDroppedTotal: number;
  /** Live demand on the tile and image pools (`demand()`) and the factor on K the feature fits the view with (1 = full ranges). */
  demandTiles: number;
  demandImages: number;
  lodScale: number;
  /** Tiles uploaded without their night lights because the night pool was full (0 with a pool of the right size). */
  nightDropped: number;
  /** Bakes the height authority flagged as computed on incomplete data. */
  incompleteBakes: number;
  /** Largest number of tiles and milliseconds spent on uploads in one frame. */
  maxUploadTiles: number;
  maxUploadMs: number;
  /** 99th percentile of the upload time over the last 512 frames that uploaded something, ms. */
  /**
   * WHAT A FULL POOL GIVES AND TAKES BACK (read-outs): evictions of a tile that a counted pass - a camera
   * selection, the parked view - had used at some time (`evictedOfViewTotal`; the others were only held ahead
   * or cast from), and uploads of a tile that had been evicted before, among the last AGAIN_KEPT evictions
   * (`streamedAgainTotal`: a tile the page held and had to stream a second time).
   */
  evictedOfViewTotal: number;
  streamedAgainTotal: number;
  uploadMsP99: number;
  lastUploadMs: number;
  /**
   * The last upload pass by part (ms; they add up to `lastUploadMs`): `Find` = ordering what has arrived,
   * letting go of what nobody wants any more and finding layers (evictions); `Write` = the heights, the
   * normals, the masks and the lights handed to the queue; `Image` = the albedo bitmaps copied and closed;
   * `Tile` = the tile's ranges, its place in the tree and its record; `Mips` = the mip passes encoded; `Submit` = the
   * pass's command buffer submitted. `lastUploadLooked` = the arrivals the pass looked at (a count).
   */
  lastUploadFindMs: number;
  lastUploadWriteMs: number;
  lastUploadImageMs: number;
  lastUploadTileMs: number;
  lastUploadMipsMs: number;
  lastUploadSubmitMs: number;
  lastUploadLooked: number;
  /** Mean worker times of completed jobs, ms. */
  bakeMs: number;
  imageMs: number;
  jobs: number;
  /** Bytes of the terrain texture pools. */
  poolBytes: number;
}

export class TileStreamer {
  readonly heights: LayerPool;
  readonly normals: LayerPool;
  readonly albedo: LayerPool;
  readonly aux: LayerPool;
  readonly night: LayerPool;
  readonly options: StreamerOptions;
  private readonly mips: BatchMipGenerator;
  private readonly bodies: StreamBody[] = [];
  private readonly workers: WorkerSlot[] = [];
  private readonly queue = new Set<TileNode>();
  private readonly queueBody = new Map<TileNode, StreamBody>();
  private readonly arrived: Arrived[] = [];
  private nextJob = 1;
  /** Called for every tile that has just become READY, inside the frame's upload time (the feature builds its record). */
  onReady: ((body: StreamBody, node: TileNode) => void) | null = null;
  private frame = 0;
  private delayMs = 0;
  private readyCount = 0;
  private failed = false;
  private disposed = false;
  private readonly leases: Lease[] = [];
  private readonly s: StreamStats = {
    queued: 0,
    loading: 0,
    uploading: 0,
    ready: 0,
    freeTileLayers: 0,
    freeImageLayers: 0,
    freeNightLayers: 0,
    uploadedTotal: 0,
    evictedTotal: 0,
    cancelledTotal: 0,
    stalledTotal: 0,
    stalled: 0,
    droppedTotal: 0,
    aheadDroppedTotal: 0,
    demandTiles: 0,
    demandImages: 0,
    lodScale: 1,
    nightDropped: 0,
    incompleteBakes: 0,
    maxUploadTiles: 0,
    maxUploadMs: 0,
    evictedOfViewTotal: 0,
    streamedAgainTotal: 0,
    uploadMsP99: 0,
    lastUploadMs: 0,
    lastUploadFindMs: 0,
    lastUploadWriteMs: 0,
    lastUploadImageMs: 0,
    lastUploadTileMs: 0,
    lastUploadMipsMs: 0,
    lastUploadSubmitMs: 0,
    lastUploadLooked: 0,
    bakeMs: 0,
    imageMs: 0,
    jobs: 0,
    poolBytes: 0,
  };
  /** Running mean of the main-thread cost of uploading one tile, ms. */
  private tileUploadMs = 0.3;
  /** Running estimate of the cost of encoding and submitting the mip passes of a frame's uploads, ms. */
  private mipMs = 0.4;
  private readonly uploadTimes = new Float32Array(512);
  private uploadTimeCount = 0;
  private bakeSum = 0;
  private imageSum = 0;
  /** Kinds of eviction (bit 0: needs an image layer, bit 1: needs a night layer only) that found nothing this frame. */
  private evictFailed = 0;
  /** Arrived tiles without a layer in the last upload pass. */
  private stalledNow = 0;
  /** Arrived tiles that are only held ahead and found no layer in the last upload pass. */
  private aheadWaitingNow = 0;
  /** Tiles uploaded by the last upload pass. */
  private uploadedNow = 0;
  /** The workers have been told what they read (`start`). */
  private started = false;
  /** The tiles evicted last (`<body>/<tile id>`, at most AGAIN_KEPT, oldest first): an upload of one is a tile streamed again. */
  private readonly evictedLately = new Set<string>();
  /**
   * THE ALWAYS-RESIDENT TILES THAT ARE NOT RESIDENT YET (`image`: it will need an image layer as well), and how many
   * of them need an image. Their layers are KEPT FREE for them (`reserve`): no other arrival takes the last free
   * layers they will need, so an always-resident tile finds a layer whatever a view has asked for - a full pool
   * refuses what a view asks beyond it, it never refuses the levels that stand in for everything else
   * (a long lens's view filled the pools and the page failed on an always-resident tile).
   */
  private readonly pinsWaiting = new Map<TileNode, { image: boolean; body: StreamBody }>();
  private pinImagesWaiting = 0;

  /**
   * WHAT NEEDS NO DATA: the pools, the mip pipelines and the workers (their script loads from here on). Nothing
   * is read: the workers are told what they read by `start`.
   */
  constructor(
    private readonly ctx: RenderContext,
    private readonly defs: DefLibrary,
    options: Partial<StreamerOptions> = {},
    /** Where the workers read tiles from (default: the plain files of `ctx.tilesUrl`). */
    private readonly source: TileSourceSpec = fetchTileSourceSpec(ctx.tilesUrl),
    /** What the page may hold; on a page that starts lower the pools and the workers' memory are smaller. */
    memory?: MemoryOwner,
    /** The levels of every body that are always resident (`setResidentLevels`). */
    pinLevel = 0,
  ) {
    const drawn = Object.values(defs.bodies).filter((b) => b.terrain && b.render.surface).length;
    this.options = fitPools({ ...DEFAULT_STREAMER_OPTIONS, ...options }, levelShare(memory?.level ?? 0), drawn * tilesTo(pinLevel));
    const o = this.options;
    this.heights = new LayerPool(ctx, 'terrain.heights', 'r32float', GRID_VERTS, o.tileLayers, false, 4);
    this.normals = new LayerPool(ctx, 'terrain.normals', 'rgba8unorm', IMAGE_SIZE, o.tileLayers, true, 4);
    this.albedo = new LayerPool(ctx, 'terrain.albedo', 'rgba8unorm-srgb', IMAGE_SIZE, o.imageLayers, true, 4);
    this.aux = new LayerPool(ctx, 'terrain.aux', 'rg8unorm', IMAGE_SIZE, o.imageLayers, true, 2);
    // Night lights keep one channel (the sRGB-encoded red of the image; the colour is a per-body tint), so that
    // every always-resident tile can hold its lights within the VRAM budget.
    this.night = new LayerPool(ctx, 'terrain.night', 'r8unorm', NIGHT_SIZE, o.nightLayers, true, 1);
    this.s.poolBytes = this.heights.bytes + this.normals.bytes + this.albedo.bytes + this.aux.bytes + this.night.bytes;
    for (const [pool, bytes, gpu] of [['ground', this.s.poolBytes, true], ['heights', o.workers * o.workerCacheBytes, false]] as const) {
      const lease = memory?.claim(pool, bytes, { gpu, keep: 'must' });
      if (lease) this.leases.push(lease);
    }
    // The mip pipelines are made ahead, asynchronously, one per format; nothing is uploaded before they exist
    // (`upload`), and no upload creates one.
    this.mips = new BatchMipGenerator(ctx);
    this.mips.prepare([this.normals, this.albedo, this.aux, this.night]).catch((e: unknown) => this.fail(`terrain: the mip pipelines could not be made: ${e instanceof Error ? e.message : String(e)}`));

    for (let i = 0; i < o.workers; i++) {
      const worker = startWorker((Worker) => new Worker(new URL('./tileWorker.ts', import.meta.url), { type: 'module', name: `terrain-tiles-${i}` }));
      const slot: WorkerSlot = { worker, ready: false, jobs: new Map() };
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onMessage(slot, ev.data);
      worker.onerror = (ev) => this.fail(`terrain tile worker ${i}: ${ev.message}`);
      this.workers.push(slot);
    }
  }

  /**
   * THE WORKERS' FIRST READS BEGIN HERE (each one's height authority reads level 0 of `bodyIds` and their sets'
   * manifests): called once, with the bodies whose sets the source serves, when the page's reader has what it
   * is to answer from (the feature's start, in front of its own first read). A worker is ready, and is given
   * jobs, when it has answered.
   */
  start(bodyIds: string[]): void {
    if (this.started) throw new Error('TileStreamer.start: the workers were already told what they read');
    this.started = true;
    // The height authority in a worker needs the body and site definitions only.
    const defs = this.defs;
    const workerDefs: DefLibrary = { bodies: defs.bodies, rootBodyId: defs.rootBodyId, sites: defs.sites, resources: {}, surfaces: defs.surfaces, parts: {}, vehicles: {}, scenarios: {}, sections: {} };
    const init: WorkerInit = { type: 'init', defs: workerDefs, source: absoluteTileSourceSpec(this.source, globalThis.location.href), bodies: bodyIds, cacheBytes: this.options.workerCacheBytes };
    // On packs the workers read through THE PAGE'S ONE READER (sharedReader.ts): each gets a port of it, and
    // none makes a pack source of its own (eight sources read the indexes and the coarse pyramid eight times
    // and each other's neighbours again: 630 MB for the menu's view).
    const reader = init.source.kind === 'pack' ? sharedPackReader(init.source) : null;
    for (const slot of this.workers) {
      const port = reader?.connect();
      if (port) slot.worker.postMessage({ ...init, port } satisfies WorkerInit, [port]);
      else slot.worker.postMessage(init);
    }
  }

  private fail(message: string): void {
    if (this.disposed) return;
    this.failed = true;
    coreOf(this.ctx).reportError(message);
  }

  addBody(body: StreamBody): void {
    this.bodies.push(body);
  }

  /** Delay every worker result by `ms` before it may be uploaded (tests of late streaming). */
  setDelay(ms: number): void {
    this.delayMs = ms;
  }

  /**
   * Levels 0..pinLevel of a body are always resident (never evicted); levels up to `preloadLevel` are
   * loaded now as well and then kept like any other tile (evicted only when a pool is full and they have
   * not been touched for a while).
   */
  setResidentLevels(body: StreamBody, pinLevel: number, preloadLevel: number): void {
    const visit = (n: TileNode): void => {
      const pin = n.level <= pinLevel;
      if (n.state === TILE_EMPTY) {
        // Pinned while it loads, so that the request is neither cancelled nor dropped on arrival.
        n.pinned = true;
        n.preload = !pin;
        this.enqueue(n, body, 0);
      } else if (n.state === TILE_READY) {
        n.pinned = pin;
        n.preload = false;
      } else if (pin) {
        n.pinned = true;
        n.preload = false;
      }
      if (pin && n.state !== TILE_READY) this.waitForPin(n, body);
      if (n.level < Math.max(pinLevel, preloadLevel)) for (const c of body.tree.childrenOf(n)) visit(c);
    };
    for (const root of body.tree.roots) visit(root);
    // The always-resident levels of every body are a fixed number of tiles, whatever any view asks for: pools
    // that cannot hold them are a configuration that cannot work, said at once (not after a view has filled them).
    let tiles = 0;
    let images = 0;
    for (const b of this.bodies) {
      for (const n of b.tree.allNodes()) {
        if (!n.pinned || n.preload) continue;
        tiles++;
        if (n.state === TILE_READY ? n.imageLayer >= 0 : ownsData(b.albedoLayer, n)) images++;
      }
    }
    if (tiles > this.options.tileLayers || images > this.options.imageLayers) {
      this.fail(`terrain: the always-resident levels need ${tiles} tile and ${images} image layers; the pools hold ${this.options.tileLayers} and ${this.options.imageLayers} (pools too small)`);
    }
  }

  /** An always-resident tile on its way: its layers are kept free until it is resident (`reserve`). */
  private waitForPin(n: TileNode, body: StreamBody): void {
    if (this.pinsWaiting.has(n)) return;
    const image = ownsData(body.albedoLayer, n);
    this.pinsWaiting.set(n, { image, body });
    if (image) this.pinImagesWaiting++;
  }

  /** It is resident: its layers are no longer kept. */
  private pinArrived(n: TileNode): void {
    const pin = this.pinsWaiting.get(n);
    if (pin === undefined) return;
    this.pinsWaiting.delete(n);
    if (pin.image) this.pinImagesWaiting--;
  }

  /** A worker failed on the tile: its parent stands in, and it is asked for again after a pause that grows. */
  private failedOn(n: TileNode, message: string): void {
    n.state = TILE_EMPTY;
    n.deferUntil = this.frame + Math.min(STALL_RETRY_FRAMES, 60 * 2 ** n.failures++);
    // (A tile loaded ahead waits from here on for a view that wants it.)
    if (n.preload) n.pinned = n.preload = false;
    if (n.failures === 1) coreOf(this.ctx).reportError(`terrain tile worker: ${message}`);
  }

  private enqueue(n: TileNode, body: StreamBody, priority: number): void {
    n.state = TILE_QUEUED;
    n.priority = priority;
    n.queuedAt = this.frame;
    this.queue.add(n);
    this.queueBody.set(n, body);
  }

  private onMessage(slot: WorkerSlot, msg: WorkerResponse): void {
    if (this.disposed) return;
    if (msg.type === 'ready') {
      slot.ready = true;
      return;
    }
    if (msg.type === 'error') {
      const job = slot.jobs.get(msg.id);
      if (!job) return this.fail(`terrain tile worker: ${msg.message}`);
      slot.jobs.delete(msg.id);
      this.failedOn(job.node, msg.message);
      this.dispatch();
      return;
    }
    const job = slot.jobs.get(msg.id);
    if (!job) return;
    slot.jobs.delete(msg.id);
    // prepareTile loads everything a bake reads, so an incomplete bake is a defect of the height authority
    // (docs/requests/terrain-render-1.md was one): report it with the tile key, and count it.
    if (!msg.complete) {
      this.s.incompleteBakes++;
      coreOf(this.ctx).reportError(`terrain tile ${job.body.id} ${job.node.key.face}/${job.node.key.level}/${job.node.key.x}/${job.node.key.y}: baked on incomplete data`);
    }
    this.bakeSum += msg.bakeMs;
    this.imageSum += msg.imageMs;
    this.s.jobs++;
    job.node.failures = 0;
    job.node.state = TILE_UPLOADING;
    this.arrived.push({ result: msg, node: job.node, body: job.body, at: performance.now() + this.delayMs, stalled: 0 });
    // The next job goes out at once: the bake rate must not depend on the frame rate (at start-up the first
    // frames take half a second each, and eight workers baked 90 tiles in 11 s).
    this.dispatch();
  }

  /** Upload budget per frame: tiles and milliseconds (a loading screen that nobody watches frames of may raise it). */
  setUploadBudget(tiles: number, ms: number): void {
    this.options.uploadTiles = Math.max(1, Math.floor(tiles));
    this.options.uploadMs = Math.max(0.1, ms);
  }

  /**
   * Once per frame, after the selection passes: take the bodies' wanted tiles, cancel stale requests,
   * hand jobs to idle workers by priority, and upload finished tiles within the budget.
   */
  update(frameIndex: number): void {
    this.frame = frameIndex;
    this.evictFailed = 0;
    for (const body of this.bodies) {
      for (const n of body.tree.wanted) {
        if (n.state === TILE_EMPTY && n.deferUntil <= frameIndex) this.enqueue(n, body, n.priority);
      }
      body.tree.wanted.length = 0;
    }
    for (const [n, { body }] of this.pinsWaiting) if (n.state === TILE_EMPTY && n.deferUntil <= frameIndex) this.enqueue(n, body, 0);
    // Cancel requests nobody has asked for lately (the camera moved on) before a worker starts them.
    for (const n of this.queue) {
      if (!n.pinned && n.lastTouched < frameIndex - STALE_FRAMES) {
        this.queue.delete(n);
        this.queueBody.delete(n);
        n.state = TILE_EMPTY;
        this.s.cancelledTotal++;
      }
    }
    this.dispatch();
    this.upload();
    const st = this.s;
    st.queued = this.queue.size;
    st.loading = this.loading;
    st.uploading = this.arrived.length;
    st.stalled = this.stalledNow;
    st.ready = this.readyCount;
    st.freeTileLayers = this.heights.freeLayers;
    st.freeImageLayers = this.albedo.freeLayers;
    st.freeNightLayers = this.night.freeLayers;
    st.bakeMs = st.jobs > 0 ? this.bakeSum / st.jobs : 0;
    st.imageMs = st.jobs > 0 ? this.imageSum / st.jobs : 0;
  }

  /**
   * The order in which queued tiles go to the workers (the highest first): the roots, without which a body is not
   * drawn; what a view wants now, the always-resident levels of it before the finer ones that need them for parents and
   * the ground by a craft that is waited for before the rest; then the coarse levels nobody looks at, coarse before
   * fine. The always-resident levels and the one loaded ahead are hundreds of tiles of the far sides of the planets: in
   * front of the view they were a minute of a player's wait.
   */
  private rank(n: TileNode): number {
    const pin = n.pinned && !n.preload;
    if (n.level === 0) return 1e9;
    if (n.wantedFrame >= this.frame - STALE_FRAMES) return pin ? 1e9 - n.level * 1e6 : n.awaited * 1e8 + n.priority;
    return n.pinned ? -n.level : n.priority;
  }

  /** Tiles the workers have in hand. */
  private get loading(): number {
    return this.workers.reduce((n, w) => n + w.jobs.size, 0);
  }

  private dispatch(): void {
    if (this.queue.size === 0) return;
    // While finished tiles wait for a layer, baking more of them only adds to the wait: pinned tiles alone go out.
    // And while as many arrivals that are only held ahead wait for one (they hold nobody else back), nothing
    // more that is only held ahead is baked: what a view needs still goes out.
    const blocked = this.stalledNow >= this.workers.length;
    const blockedAhead = this.aheadWaitingNow >= this.workers.length;
    for (;;) {
      let slot: WorkerSlot | null = null;
      for (const w of this.workers) if (w.ready && w.jobs.size < JOBS_PER_WORKER && (!slot || w.jobs.size < slot.jobs.size)) slot = w;
      if (!slot) return;
      let best: TileNode | null = null;
      let bestRank = -Infinity;
      for (const n of this.queue) {
        if (blocked && !n.pinned) continue;
        if (blockedAhead && !neededNow(n, this.frame)) continue;
        const rank = this.rank(n);
        if (!best || rank > bestRank) {
          best = n;
          bestRank = rank;
        }
      }
      if (!best) return;
      const body = this.queueBody.get(best)!;
      this.queue.delete(best);
      this.queueBody.delete(best);
      best.state = TILE_LOADING;
      const id = this.nextJob++;
      const job: TileJob = { type: 'tile', id, bodyId: body.id, tileset: body.tileset, key: best.key, image: ownsData(body.albedoLayer, best), night: ownsData(body.nightLayer, best), first: best.awaited > 0 };
      slot.jobs.set(id, { node: best, body });
      slot.worker.postMessage(job);
    }
  }

  private discard(a: Arrived): void {
    a.result.albedo?.close();
    a.node.state = TILE_EMPTY;
    // A tile of a level loaded ahead that is let go is an ordinary tile again (pinned only while it loaded).
    if (a.node.preload) {
      a.node.preload = false;
      a.node.pinned = false;
    }
  }

  private upload(): void {
    this.uploadedNow = 0;
    // (Before the mip pipelines exist - the first moments of the start - what has arrived waits.)
    const s = this.s;
    s.lastUploadFindMs = s.lastUploadWriteMs = s.lastUploadImageMs = s.lastUploadTileMs = s.lastUploadMipsMs = s.lastUploadSubmitMs = s.lastUploadLooked = 0;
    if (this.arrived.length === 0 || !this.mips.ready) {
      this.s.lastUploadMs = 0;
      this.stalledNow = 0;
      return;
    }
    let stalled = 0;
    const t0 = performance.now();
    // (The pass by part, for the read-out: the time since the last mark goes to the part that ends here.)
    let mark = t0;
    const lap = (): number => {
      const now = performance.now();
      const d = now - mark;
      mark = now;
      return d;
    };
    const o = this.options;
    const device = this.ctx.device;
    // WHAT SOMEBODY WAITS FOR GOES FIRST, THEN WHAT A VIEW NEEDS NOW (poolPolicy.ts): in the order of the upload, and in whose layer it may take.
    if (this.arrived.length > 1) {
      const need = (n: TileNode): number => (n.awaited > 0 && n.wantedFrame >= this.frame - STALE_FRAMES ? 1 + n.awaited : neededNow(n, this.frame) ? 1 : 0);
      this.arrived.sort((p, q) => need(q.node) - need(p.node));
    }
    const fresh = { normals: [] as number[], albedo: [] as number[], aux: [] as number[], night: [] as number[] };
    let count = 0;
    let i = 0;
    let aheadWaiting = 0;
    let looked = 0;
    // At least one tile per frame; after that, stop before the tile that would take the frame over the
    // time budget, judging by the running cost of a tile and of the frame's mip passes with a margin of a
    // quarter (the estimates lean towards the expensive frames, and still one copy in a hundred is slower).
    while (i < this.arrived.length && count < o.uploadTiles && (count === 0 || performance.now() - t0 + 1.25 * (this.tileUploadMs + this.mipMs) < o.uploadMs)) {
      // EVERYTHING THE PASS DOES IS INSIDE ITS TIME, not only the uploads: letting go of arrivals nobody wants
      // any more (an image is closed with each) and looking for layers. The rest waits for the next frame.
      if ((++looked & 7) === 0 && performance.now() - t0 > o.uploadMs) break;
      const a = this.arrived[i]!;
      if (a.at > t0) {
        i++;
        continue;
      }
      const n = a.node;
      const r = a.result;
      // The camera has moved on while the tile was baked: drop it rather than spend a layer on it.
      if (!n.pinned && n.lastTouched < this.frame - STALE_FRAMES) {
        this.arrived.splice(i, 1);
        this.discard(a);
        this.s.cancelledTotal++;
        continue;
      }
      const needImage = r.albedo !== null;
      const needNight = r.night !== null;
      const needed = neededNow(n, this.frame);
      let room = this.reserve(n, needImage, needNight, needed);
      if (!room && needNight && this.reserve(n, needImage, false, needed)) {
        // Lights are not worth holding a tile back for: with only the night pool full it goes up dark.
        r.night = null;
        r.nightDark = true;
        this.s.nightDropped++;
        room = true;
      }
      if (!room && !needed) {
        // Held ahead only, and no layer it may take (poolPolicy.ts): it waits for one as long as any arrival
        // does, but it is no waiter that holds the workers back from what a view needs (`stalledNow`), and when
        // it is let go the tile may be asked for again at once - the camera may be the one that asks.
        if (++a.stalled > STALL_GIVE_UP_FRAMES) {
          this.arrived.splice(i, 1);
          this.discard(a);
          this.s.aheadDroppedTotal++;
          continue;
        }
        aheadWaiting++;
        i++;
        continue;
      }
      if (!room) {
        this.s.stalledTotal++;
        // (An always-resident tile always finds a layer: its layers are kept free for it, `reserve`.) Given up
        // after a long wait: the parent keeps standing in, and the tile is not asked for again for a while.
        if (!n.pinned && ++a.stalled > STALL_GIVE_UP_FRAMES) {
          this.arrived.splice(i, 1);
          this.discard(a);
          n.deferUntil = this.frame + STALL_RETRY_FRAMES;
          this.s.droppedTotal++;
          continue;
        }
        stalled++;
        i++;
        continue;
      }
      this.arrived.splice(i, 1);
      const layer = this.heights.alloc();
      n.heightLayer = layer;
      n.normalLayer = layer;
      this.normals.alloc();
      s.lastUploadFindMs += lap();
      device.queue.writeTexture({ texture: this.heights.texture, origin: [0, 0, layer] }, r.heights, { bytesPerRow: GRID_VERTS * 4, rowsPerImage: GRID_VERTS }, [GRID_VERTS, GRID_VERTS, 1]);
      device.queue.writeTexture({ texture: this.normals.texture, origin: [0, 0, layer] }, r.normal, { bytesPerRow: IMAGE_SIZE * 4, rowsPerImage: IMAGE_SIZE }, [IMAGE_SIZE, IMAGE_SIZE, 1]);
      fresh.normals.push(layer);
      s.lastUploadWriteMs += lap();
      if (r.albedo) {
        const il = this.albedo.alloc();
        this.aux.alloc();
        n.imageLayer = il;
        device.queue.copyExternalImageToTexture({ source: r.albedo }, { texture: this.albedo.texture, origin: [0, 0, il], premultipliedAlpha: false }, [IMAGE_SIZE, IMAGE_SIZE]);
        r.albedo.close();
        s.lastUploadImageMs += lap();
        device.queue.writeTexture({ texture: this.aux.texture, origin: [0, 0, il] }, r.aux!, { bytesPerRow: IMAGE_SIZE * 2, rowsPerImage: IMAGE_SIZE }, [IMAGE_SIZE, IMAGE_SIZE, 1]);
        fresh.albedo.push(il);
        fresh.aux.push(il);
      }
      if (r.night) {
        const nl = this.night.alloc();
        n.nightLayer = nl;
        device.queue.writeTexture({ texture: this.night.texture, origin: [0, 0, nl] }, r.night, { bytesPerRow: NIGHT_SIZE, rowsPerImage: NIGHT_SIZE }, [NIGHT_SIZE, NIGHT_SIZE, 1]);
        fresh.night.push(nl);
      } else if (r.nightDark) {
        n.nightLayer = NIGHT_DARK;
      }
      s.lastUploadWriteMs += lap();
      n.slopeScale = r.slopeScale;
      a.body.tree.applyBake(n, r.hMin, r.hMax, quadrantRanges(r.heights, GRID_VERTS));
      n.h0 = 0.5 * (r.hMin + r.hMax);
      const rr = a.body.tree.radius + n.h0;
      n.origin = { x: n.frame.cHat.x * rr, y: n.frame.cHat.y * rr, z: n.frame.cHat.z * rr };
      n.constants = null;
      n.imageOwner = null;
      n.nightOwner = null;
      n.state = TILE_READY;
      n.readyFrame = this.frame;
      n.lastTouched = Math.max(n.lastTouched, this.frame);
      this.pinArrived(n);
      if (n.preload) {
        n.preload = false;
        n.pinned = false;
      }
      if (n.parent) n.parent.readyChildren++;
      this.readyCount++;
      this.s.uploadedTotal++;
      if (this.evictedLately.delete(`${a.body.id}/${n.id}`)) this.s.streamedAgainTotal++;
      count++;
      // What else a tile needs before it can be drawn is made here, inside the upload's time (the loop's
      // clock and the running cost of a tile hold it): the feature's record of the tile
      // (built in the frame that first drew a tile, the records of a batch of arrivals
      // were 1.8 to 2.8 ms of one frame).
      this.onReady?.(a.body, n);
      s.lastUploadTileMs += lap();
    }
    this.stalledNow = stalled;
    this.aheadWaitingNow = aheadWaiting;
    this.uploadedNow = count;
    // With uploads stalled for good, what is still queued behind them is given up with them.
    if (stalled > 0 && count === 0) this.giveUpQueue();
    s.lastUploadLooked = looked;
    s.lastUploadFindMs += lap();
    const tMips = mark;
    let encoder: GPUCommandEncoder | null = null;
    if (count > 0) {
      encoder = device.createCommandEncoder({ label: 'terrain.upload' });
      this.mips.generate(encoder, this.normals, fresh.normals);
      this.mips.generate(encoder, this.albedo, fresh.albedo);
      this.mips.generate(encoder, this.aux, fresh.aux);
      this.mips.generate(encoder, this.night, fresh.night);
    }
    s.lastUploadMipsMs = lap();
    // (The submit apart: it hands the pass's writes and mip passes to the GPU process, and is where the page waits
    // when that process is behind.)
    if (encoder) device.queue.submit([encoder.finish()]);
    s.lastUploadSubmitMs = lap();
    const ms = mark - t0;
    if (count > 0) {
      const mips = s.lastUploadMipsMs + s.lastUploadSubmitMs;
      // Running estimates, leaning towards the expensive frames (a budget is about the worst ones).
      const perTile = (tMips - t0) / count;
      this.tileUploadMs += (perTile - this.tileUploadMs) * (perTile > this.tileUploadMs ? 0.5 : 0.05);
      this.mipMs += (mips - this.mipMs) * (mips > this.mipMs ? 0.5 : 0.05);
    }
    this.s.lastUploadMs = ms;
    if (count > 0) {
      this.uploadTimes[this.uploadTimeCount++ % this.uploadTimes.length] = ms;
      const n = Math.min(this.uploadTimeCount, this.uploadTimes.length);
      const sorted = Array.from(this.uploadTimes.subarray(0, n)).sort((p, q) => p - q);
      this.s.uploadMsP99 = sorted[Math.min(n - 1, Math.floor(n * 0.99))]!;
    }
    if (count > this.s.maxUploadTiles) this.s.maxUploadTiles = count;
    if (ms > this.s.maxUploadMs) this.s.maxUploadMs = ms;
  }

  /** Requests that have waited STALL_GIVE_UP_FRAMES in the queue behind stalled uploads are given up with them. */
  private giveUpQueue(): void {
    for (const n of this.queue) {
      if (n.pinned || this.frame - n.queuedAt <= STALL_GIVE_UP_FRAMES) continue;
      this.queue.delete(n);
      this.queueBody.delete(n);
      n.state = TILE_EMPTY;
      n.deferUntil = this.frame + STALL_RETRY_FRAMES;
      this.s.droppedTotal++;
    }
  }

  /**
   * Make sure the pools have a layer of every kind the tile needs, evicting the tile that may go first if not
   * (poolPolicy.ts; `needed`: a view needs the arrival now, so it may take the layer of a tile that is only
   * held ahead).
   */
  private reserve(n: TileNode, image: boolean, night: boolean, needed: boolean): boolean {
    // The layers kept free for the always-resident tiles still on their way (`pinsWaiting`): an always-resident
    // tile may take them, nothing else may.
    const pin = this.pinsWaiting.get(n);
    const keepTiles = this.pinsWaiting.size - (pin === undefined ? 0 : 1);
    const keepImages = this.pinImagesWaiting - (pin?.image ? 1 : 0);
    for (let guard = 0; guard < 8; guard++) {
      const needTile = this.heights.freeLayers <= keepTiles;
      const needImage = image && this.albedo.freeLayers <= keepImages;
      const needNight = night && this.night.freeLayers === 0;
      if (!needTile && !needImage && !needNight) return true;
      // One search per kind of layer and frame: when it found nothing, the next tile of the frame finds nothing either.
      // (Bit 4 = a search among all tiles, whose failure covers the two narrower ones. The searches for a needed
      // arrival are the low three bits, those for one held ahead the next three: where a needed arrival finds
      // nothing, one held ahead finds nothing either.)
      // (An always-resident tile searches wider - a tile a view needs may go for it - and on its own: a failed
      // search of a view's arrival says nothing about it.)
      const kind = needImage ? 1 : needNight ? 2 : 4;
      const failed = needed ? this.evictFailed : this.evictFailed | (this.evictFailed >> 3);
      if (pin === undefined && (failed & (kind | 4)) !== 0) return false;
      if (!this.evictOne(n, needImage, needNight, needed, pin !== undefined)) {
        if (pin === undefined) this.evictFailed |= needed ? kind : kind << 3;
        return false;
      }
    }
    return false;
  }

  /**
   * Live demand on the pools: tiles that a counted selection pass used within the last `window` frames
   * (drawn, parents of drawn tiles, wanted and on their way) and the pinned ones. What is merely resident
   * (touched a while ago, kept until its layer is needed) is not demand.
   */
  demand(frameIndex: number, window: number): PoolDemand {
    let tiles = 0;
    let images = 0;
    // Tiles nothing has touched for KEEP_FRAMES and that may go (what an arrival held ahead could take the layer of).
    let idle = 0;
    let idleImages = 0;
    const since = frameIndex - window;
    const old = frameIndex - KEEP_FRAMES;
    for (const body of this.bodies) {
      for (const n of body.tree.allNodes()) {
        if (n.state === TILE_EMPTY) continue;
        if (!n.pinned && n.neededFrame < since) {
          if (n.state === TILE_READY && n.readyChildren === 0 && n.lastTouched < old && n.neededFrame < old) {
            idle++;
            if (n.imageLayer >= 0) idleImages++;
          }
          continue;
        }
        tiles++;
        if (n.state === TILE_READY ? n.imageLayer >= 0 : ownsData(body.albedoLayer, n)) images++;
      }
    }
    return {
      tiles,
      images,
      ratio: Math.max(tiles / this.options.tileLayers, images / this.options.imageLayers),
      room: Math.min(this.heights.freeLayers + idle, this.albedo.freeLayers + idleImages),
    };
  }

  private evictOne(keep: TileNode, needImage: boolean, needNight: boolean, forNeeded: boolean, forPin: boolean): boolean {
    let best: TileNode | null = null;
    let bestBody: StreamBody | null = null;
    for (const body of this.bodies) {
      const n = pickEviction(body.tree.allNodes(), this.frame, keep, needImage, needNight, forNeeded, forPin);
      if (n && (!best || n.lastTouched < best.lastTouched)) {
        best = n;
        bestBody = body;
      }
    }
    if (!best || !bestBody) return false;
    this.evict(best, bestBody);
    return true;
  }

  private evict(n: TileNode, body: StreamBody): void {
    if (n.children) {
      for (const c of n.children) {
        if (c.state === TILE_QUEUED) {
          this.queue.delete(c);
          this.queueBody.delete(c);
          c.state = TILE_EMPTY;
        }
      }
      body.tree.dropChildren(n);
    }
    this.heights.release(n.heightLayer);
    this.normals.release(n.normalLayer);
    if (n.imageLayer >= 0) {
      this.albedo.release(n.imageLayer);
      this.aux.release(n.imageLayer);
    }
    if (n.nightLayer >= 0) this.night.release(n.nightLayer);
    n.heightLayer = -1;
    n.normalLayer = -1;
    n.imageLayer = -1;
    n.nightLayer = -1;
    n.constants = null;
    n.imageOwner = null;
    n.nightOwner = null;
    n.state = TILE_EMPTY;
    n.lastCovered = -2;
    // Its bounds are again what its parent's range allows it (quadtree.ts: bounds follow the bakes that are held).
    body.tree.release(n);
    if (n.parent) n.parent.readyChildren--;
    this.readyCount--;
    this.s.evictedTotal++;
    if (n.neededFrame >= 0) this.s.evictedOfViewTotal++;
    this.evictedLately.add(`${body.id}/${n.id}`);
    if (this.evictedLately.size > AGAIN_KEPT) this.evictedLately.delete(this.evictedLately.values().next().value!);
  }

  /** The feature's fit of the view into the pools, for the stats. */
  noteFit(lodScale: number, demand: PoolDemand): void {
    this.s.lodScale = lodScale;
    this.s.demandTiles = demand.tiles;
    this.s.demandImages = demand.images;
  }

  /** Nothing queued, baking or waiting for upload (also after a reported worker failure, so callers do not wait forever). */
  isIdle(): boolean {
    return this.failed || (this.queue.size === 0 && this.loading === 0 && this.arrived.length === 0 && this.workers.every((w) => w.ready));
  }

  /** Tiles that have arrived and wait for the frame's upload. */
  get waiting(): number {
    return this.arrived.length;
  }

  /** Tiles the last `update` uploaded. */
  get uploaded(): number {
    return this.uploadedNow;
  }

  get workersReady(): boolean {
    return this.workers.every((w) => w.ready);
  }

  stats(): StreamStats {
    return { ...this.s };
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.workers) w.worker.terminate();
    for (const a of this.arrived) {
      a.result.albedo?.close();
    }
    this.arrived.length = 0;
    this.mips.destroy();
    this.heights.destroy();
    this.normals.destroy();
    this.albedo.destroy();
    this.aux.destroy();
    this.night.destroy();
    for (const lease of this.leases) lease.free();
  }
}
