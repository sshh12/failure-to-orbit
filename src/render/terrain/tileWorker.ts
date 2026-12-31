/// <reference lib="webworker" />
/**
 * Terrain tile worker (module worker). Owns one terrain-core height authority fed by the TileSource its init
 * message describes (`WorkerInit.source`: plain files over HTTP, or packs) and answers tile jobs: geometry +
 * normal/material bake, and the decode of the image layers (albedo: createImageBitmap; night: one channel
 * with a border from the neighbouring tiles, nightImage.ts; water mask, land cover: tileCodec).
 */
import { deepestAvailable, layerHasTile, TILE_LAYER, type TileLayerManifest, type TileManifest, type TileSource } from '@/core/contracts/terrain';
import { tileKeyString, type TileKey } from '@/core/geo/cubeSphere';
import { decodeTileFile, IMAGE_TILE_SIZE } from '@/core/geo/tileCodec';
import { workerArrived } from '@/core/pageWorker';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { connectPackReader, type ReaderPort } from '@/terrain/packReader';
import { createTileSource } from '@/terrain/tileSource';
import { buildNightImage } from './nightImage';
import { settleAll } from './settle';
import { IMAGE_DECODE_OPTIONS, type TileJob, type TileResult, type WorkerInit, type WorkerRequest, type WorkerResponse } from './workerProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
const post = (m: WorkerResponse, transfer: Transferable[] = []): void => scope.postMessage(m, transfer);

let provider: TerrainAuthority | null = null;
let source: TileSource | null = null;
/** Of the job whose reads are being asked for (all in one turn: `runJobIn`). */
let first = false;
let ready: Promise<void> | null = null;
const manifests = new Map<string, TileManifest>();
const N = IMAGE_TILE_SIZE;
/** The pyramid levels a worker's height authority holds from its start (the comment in `init`). */
const WORKER_RESIDENT_LEVEL = 0;

async function init(msg: WorkerInit): Promise<void> {
  // The page's one reader of packs when the streamer handed a port to it; else a source of this worker's own.
  const reader: TileSource = msg.port ? connectPackReader(msg.port as unknown as ReaderPort) : createTileSource(msg.source);
  const tiles: TileSource = {
    manifest: (tileset) => reader.manifest(tileset),
    tile: (tileset, layer, key) => reader.tile(tileset, layer, key, first),
    file: (tileset, path) => reader.file(tileset, path),
  };
  source = tiles;
  // Level 0 of the pyramid per body instead of the manifest's resident level: a worker bakes tiles, it never
  // answers collision queries, and every bake asks for all it reads itself (`prepareTile`: levels 0..its own
  // over its widened footprint), so what is resident here changes no bake. It decides when the worker is READY:
  // with levels 0..2 resident (as until cold-start) a worker waited for 26 MB of both bodies before its first
  // job, 20 MB of them not in the boot pack - three seconds of a 50 Mbit/s link before the first tile of the
  // title's planet; with level 0 it waits for twelve tiles the boot pack holds.
  provider = await createTerrainProvider(msg.defs, tiles, { bodies: msg.bodies, residentLevel: WORKER_RESIDENT_LEVEL, cacheBytes: msg.cacheBytes });
  // Asked for together: a pack source reads the indexes of the sets it is asked for in one turn side by side.
  const tilesets = msg.bodies.map((id) => msg.defs.bodies[id]!.terrain!.tileset);
  const loaded = await Promise.all(tilesets.map((tileset) => tiles.manifest(tileset)));
  for (const [i, tileset] of tilesets.entries()) manifests.set(tileset, loaded[i]!);
}

/** Small cache of decoded u8 tiles of coarser levels (aux data of tiles deeper than the layer's data). */
const u8Cache = new Map<string, Promise<Uint8Array | null>>();
function u8Tile(tileset: string, layer: string, key: TileKey): Promise<Uint8Array | null> {
  const id = `${tileset}/${layer}/${key.face}/${key.level}/${key.x}/${key.y}`;
  let p = u8Cache.get(id);
  if (!p) {
    p = (async () => {
      const bytes = await source!.tile(tileset, layer, key);
      if (!bytes) return null;
      const t = await decodeTileFile(bytes);
      if (t.kind !== 'u8' || t.width !== N || t.height !== N) throw new Error(`${id}: not a ${N} x ${N} u8 tile`);
      return t.data;
    })();
    u8Cache.set(id, p);
    if (u8Cache.size > 48) u8Cache.delete(u8Cache.keys().next().value!);
  }
  return p;
}

/**
 * One byte channel of a 256 x 256 aux tile for `key` from `layer`: the layer's own tile when it has one,
 * else the sub-rectangle of its deepest ancestor (bilinear for a mask, nearest for class ids).
 */
async function auxChannel(tileset: string, layer: TileLayerManifest | undefined, name: string, key: TileKey, nearest: boolean, out: Uint8Array, channel: number): Promise<void> {
  if (!layer) return;
  const src = deepestAvailable(layer, key);
  if (!layerHasTile(layer, src)) return;
  const data = await u8Tile(tileset, name, src);
  if (!data) return;
  if (src.level === key.level) {
    for (let i = 0, o = channel; i < N * N; i++, o += 2) out[o] = data[i]!;
    return;
  }
  const d = key.level - src.level;
  const scale = 1 / 2 ** d;
  const u0 = (key.x - src.x * 2 ** d) * scale;
  const v0 = (key.y - src.y * 2 ** d) * scale;
  for (let j = 0; j < N; j++) {
    const fy = (v0 + ((j + 0.5) / N) * scale) * N - 0.5;
    for (let i = 0; i < N; i++) {
      const fx = (u0 + ((i + 0.5) / N) * scale) * N - 0.5;
      let value: number;
      if (nearest) {
        const x = Math.min(N - 1, Math.max(0, Math.round(fx)));
        const y = Math.min(N - 1, Math.max(0, Math.round(fy)));
        value = data[y * N + x]!;
      } else {
        const x0 = Math.min(N - 1, Math.max(0, Math.floor(fx)));
        const y0 = Math.min(N - 1, Math.max(0, Math.floor(fy)));
        const x1 = Math.min(N - 1, x0 + 1);
        const y1 = Math.min(N - 1, y0 + 1);
        const tx = Math.min(1, Math.max(0, fx - x0));
        const ty = Math.min(1, Math.max(0, fy - y0));
        value = Math.round((data[y0 * N + x0]! * (1 - tx) + data[y0 * N + x1]! * tx) * (1 - ty) + (data[y1 * N + x0]! * (1 - tx) + data[y1 * N + x1]! * tx) * ty);
      }
      out[(j * N + i) * 2 + channel] = value;
    }
  }
}

async function imageTile(tileset: string, layer: string, key: TileKey): Promise<ImageBitmap | null> {
  const bytes = await source!.tile(tileset, layer, key);
  if (!bytes) return null;
  const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/webp' }), IMAGE_DECODE_OPTIONS);
  if (bitmap.width !== N || bitmap.height !== N) {
    const size = `${bitmap.width} x ${bitmap.height}`;
    bitmap.close();
    throw new Error(`${tileset}/${layer}/${key.face}/${key.level}/${key.x}/${key.y}: image is ${size}`);
  }
  return bitmap;
}

/** A decoded image is memory the garbage collector does not see until it is closed: what a failed job releases. */
const closeBitmap = (value: unknown): void => {
  if (value instanceof ImageBitmap) value.close();
};

let probe: OffscreenCanvasRenderingContext2D | null = null;
/**
 * Red channel of a night image (the lights are warm white: red is their largest channel), cached: every
 * tile is also read for the borders of the eight tiles around it.
 */
const redCache = new Map<string, Promise<Uint8Array | null>>();
function nightRed(tileset: string, key: TileKey): Promise<Uint8Array | null> {
  const id = `${tileset}/${tileKeyString(key)}`;
  let p = redCache.get(id);
  if (p) {
    redCache.delete(id);
    redCache.set(id, p);
    return p;
  }
  p = (async () => {
    const bitmap = await imageTile(tileset, TILE_LAYER.night, key);
    if (!bitmap) return null;
    if (!probe) probe = new OffscreenCanvas(N, N).getContext('2d', { willReadFrequently: true })!;
    probe.globalCompositeOperation = 'copy';
    probe.drawImage(bitmap, 0, 0);
    bitmap.close();
    const px = probe.getImageData(0, 0, N, N).data;
    const out = new Uint8Array(N * N);
    for (let i = 0; i < out.length; i++) out[i] = px[i * 4]!;
    return out;
  })();
  redCache.set(id, p);
  if (redCache.size > 96) redCache.delete(redCache.keys().next().value!);
  return p;
}

/** The names under which the jobs in hand hold their heights resident, those of finished ones first in use again. */
const slots: string[] = [];
let slotsMade = 0;

async function runJob(job: TileJob): Promise<void> {
  const slot = slots.pop() ?? `render${slotsMade++}`;
  try {
    await runJobIn(slot, job);
  } finally {
    slots.push(slot);
  }
}

async function runJobIn(slot: string, job: TileJob): Promise<void> {
  const p = provider!;
  const t0 = performance.now();
  let t1 = t0;
  const manifest = manifests.get(job.tileset)!;
  // Every read of the job is asked for in this one turn (the heights the bake needs, the image layers, the
  // tile's own night image): a pack source collects what is asked together into one ranged request per run
  // of bytes, and the layers of a tile lie next to each other in a pack. Over plain files the requests
  // simply overlap.
  first = job.first;
  const baked = p.prepareTile(job.bodyId, job.key, slot).then(() => {
    const b = p.bakeTile(job.bodyId, job.key);
    t1 = performance.now();
    return b;
  });
  const aux: Uint8Array<ArrayBuffer> | null = job.image ? new Uint8Array(N * N * 2) : null;
  // Every read is waited for, whatever becomes of the others: when one fails (the bake, a mask, the night
  // image), the albedo bitmap another one decoded, before or after that failure, is closed before the job
  // reports it (settle.ts).
  const [bake, albedo, , , night] = await settleAll(
    [
      baked,
      aux ? imageTile(job.tileset, TILE_LAYER.albedo, job.key) : null,
      aux ? auxChannel(job.tileset, manifest.layers[TILE_LAYER.watermask], TILE_LAYER.watermask, job.key, false, aux, 0) : null,
      aux ? auxChannel(job.tileset, manifest.layers[TILE_LAYER.landcover], TILE_LAYER.landcover, job.key, true, aux, 1) : null,
      job.night ? buildNightImage(job.key, (k) => nightRed(job.tileset, k)) : null,
    ],
    closeBitmap,
  );
  if (job.image && !albedo) throw new Error(`albedo tile ${job.key.face}/${job.key.level}/${job.key.x}/${job.key.y} of "${job.tileset}" does not exist`);
  try {
    const nightDark = job.night && night === null;
    const heights = bake.geometry.heights as Float32Array<ArrayBuffer>;
    const normal = bake.normalMaterial.rgba as Uint8Array<ArrayBuffer>;
    const result: TileResult = {
      type: 'tile',
      id: job.id,
      heights,
      hMin: bake.geometry.hMin,
      hMax: bake.geometry.hMax,
      normal,
      slopeScale: bake.normalMaterial.slopeScale,
      complete: bake.geometry.complete && bake.normalMaterial.complete,
      albedo,
      aux,
      night,
      nightDark,
      bakeMs: t1 - t0,
      imageMs: performance.now() - t1,
    };
    const transfer: Transferable[] = [heights.buffer, normal.buffer];
    if (aux) transfer.push(aux.buffer);
    if (albedo) transfer.push(albedo);
    if (night) transfer.push(night.buffer);
    post(result, transfer);
  } catch (e) {
    // A result that could not be posted handed nothing over: the bitmap is still this worker's to close.
    closeBitmap(albedo);
    throw e;
  }
}

scope.onmessage = (ev: MessageEvent<WorkerRequest>): void => {
  const msg = ev.data;
  if (msg.type === 'init') {
    ready = init(msg).then(
      () => post({ type: 'ready' }),
      (e: unknown) => {
        post({ type: 'error', id: -1, message: e instanceof Error ? e.message : String(e) });
        throw e;
      },
    );
    ready.catch(() => undefined);
    return;
  }
  const job = msg;
  (ready ?? Promise.reject(new Error('tile worker: job before init')))
    .then(() => runJob(job))
    .catch((e: unknown) => post({ type: 'error', id: job.id, message: e instanceof Error ? e.message : String(e) }));
};
