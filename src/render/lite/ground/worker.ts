/// <reference lib="webworker" />
/** The lite ground off the page's thread: its meshes and slopes ready to upload (tile.ts), and its pictures decoded. */
import { deepestAvailable, layerHasTile, TILE_LAYER, type TileManifest, type TileSource } from '@/core/contracts/terrain';
import { dirToTile, tileKeyString, type TileKey } from '@/core/geo/cubeSphere';
import { decodeTileFile, IMAGE_TILE_SIZE } from '@/core/geo/tileCodec';
import { workerArrived } from '@/core/pageWorker';
import { createTerrainProvider } from '@/terrain';
import { connectPackReader, type ReaderPort } from '@/terrain/packReader';
import { createTileSource } from '@/terrain/tileSource';
import { buildNightImage } from '../../terrain/nightImage';
import { settleAll } from '../../terrain/settle';
import { IMAGE_DECODE_OPTIONS, type WorkerInit } from '../../terrain/workerProtocol';
import type { GroundAnswer, GroundJob, GroundRequest, GroundTile } from './protocol';
import { TileMaker, waterMips, type Tone } from './tile';

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
const post = (m: GroundAnswer, transfer: Transferable[] = []): void => scope.postMessage(m, transfer);
const N = IMAGE_TILE_SIZE;

/** A map that keeps the last `most` things asked of it. */
function lately<T>(most: number, make: (tileset: string, key: TileKey) => Promise<T>): (tileset: string, key: TileKey) => Promise<T> {
  const held = new Map<string, Promise<T>>();
  return (tileset, key) => {
    const id = `${tileset}/${tileKeyString(key)}`;
    const p = held.get(id) ?? make(tileset, key);
    held.delete(id);
    held.set(id, p);
    p.catch(() => held.delete(id));
    if (held.size > most) held.delete(held.keys().next().value!);
    return p;
  };
}

/** A decoded picture is memory the garbage collector does not see until it is closed. */
const closePicture = (value: unknown): void => {
  if (value instanceof ImageBitmap) value.close();
};

interface Shop {
  maker: TileMaker;
  manifests: ReadonlyMap<string, TileManifest>;
  source: TileSource;
}
let shop: Promise<Shop> | null = null;
/** Of the job whose reads are being asked for, all in one turn. */
let first = false;

async function open(msg: WorkerInit): Promise<Shop> {
  const reader: TileSource = msg.port ? connectPackReader(msg.port as unknown as ReaderPort) : createTileSource(msg.source);
  const source: TileSource = {
    manifest: (tileset) => reader.manifest(tileset),
    tile: (tileset, layer, key) => reader.tile(tileset, layer, key, first),
    file: (tileset, path) => reader.file(tileset, path),
  };
  // (Only the top of the pyramid is held from the start: every tile asks for what it reads.)
  const authority = await createTerrainProvider(msg.defs, source, { bodies: msg.bodies, residentLevel: 0, cacheBytes: msg.cacheBytes });
  const tilesets = [...new Set(msg.bodies.map((id) => msg.defs.bodies[id]!.terrain!.tileset))];
  const manifests = await Promise.all(tilesets.map((t) => source.manifest(t)));
  return { maker: new TileMaker(authority, msg.defs.bodies), manifests: new Map(tilesets.map((t, i) => [t, manifests[i]!])), source };
}

async function picture(source: TileSource, tileset: string, layer: string, key: TileKey): Promise<ImageBitmap | null> {
  const bytes = await source.tile(tileset, layer, key);
  if (!bytes) return null;
  const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/webp' }), IMAGE_DECODE_OPTIONS);
  if (bitmap.width === N && bitmap.height === N) return bitmap;
  const size = `${bitmap.width} x ${bitmap.height}`;
  bitmap.close();
  throw new Error(`${tileset}/${layer}/${tileKeyString(key)}: a picture of ${size}`);
}

let canvas: OffscreenCanvasRenderingContext2D | null = null;
function texels(bitmap: ImageBitmap): Uint8ClampedArray {
  canvas ??= new OffscreenCanvas(N, N).getContext('2d', { willReadFrequently: true })!;
  canvas.globalCompositeOperation = 'copy';
  canvas.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.getImageData(0, 0, N, N).data;
}

/** The lights are warm white: red is their largest part. (Every tile is read again for the borders of the eight round it.) */
const lights = lately(96, async (tileset, key) => {
  const bitmap = await picture((await shop!).source, tileset, TILE_LAYER.night, key);
  if (!bitmap) return null;
  const px = texels(bitmap);
  return Uint8Array.from({ length: N * N }, (_, i) => px[i * 4]!);
});

async function water({ source, manifests }: Shop, tileset: string, key: TileKey): Promise<Uint8Array<ArrayBuffer>> {
  const layer = manifests.get(tileset)!.layers[TILE_LAYER.watermask];
  const bytes = layer && layerHasTile(layer, key) ? await source.tile(tileset, TILE_LAYER.watermask, key) : null;
  if (!bytes) return waterMips(new Uint8Array(N * N));
  const tile = await decodeTileFile(bytes);
  if (tile.kind !== 'u8' || tile.width !== N || tile.height !== N) throw new Error(`${tileset}/${TILE_LAYER.watermask}/${tileKeyString(key)}: not a mask of ${N} x ${N}`);
  return waterMips(tile.data);
}

const linear = (byte: number): number => (byte <= 10 ? byte / 3294.6 : ((byte / 255 + 0.055) / 1.055) ** 2.4);
/** What the pictures say of the colour round a place. */
const tones = lately(6, async (tileset, key): Promise<Tone> => {
  const bitmap = await picture((await shop!).source, tileset, TILE_LAYER.albedo, key);
  if (!bitmap) return () => [0.2, 0.2, 0.2];
  const px = texels(bitmap);
  return (dir) => {
    const at = dirToTile(dir, key.level);
    const k = (Math.min(N - 1, Math.floor(at.v * N)) * N + Math.min(N - 1, Math.floor(at.u * N))) * 4;
    return [linear(px[k]!), linear(px[k + 1]!), linear(px[k + 2]!)];
  };
});

async function run(job: GroundJob): Promise<void> {
  const s = await shop!;
  const { tileset, key } = job;
  // Asked for in one turn: a source of packs makes one request of what is asked together, and the layers of a tile lie side by side.
  first = job.first;
  const [shape, albedo, mask, night] = await settleAll(
    [
      s.maker.make(job.bodyId, key, (k) => tones(tileset, deepestAvailable(s.manifests.get(tileset)!.layers[TILE_LAYER.albedo]!, k))),
      job.image ? picture(s.source, tileset, TILE_LAYER.albedo, key) : null,
      job.image ? water(s, tileset, key) : null,
      job.night ? buildNightImage(key, (k) => lights(tileset, k)) : null,
    ],
    closePicture,
  );
  try {
    if (job.image && !albedo) throw new Error(`${tileset}/${TILE_LAYER.albedo}/${tileKeyString(key)} does not exist`);
    const tile: GroundTile = { ...shape, type: 'tile', id: job.id, albedo, water: mask, night, dark: job.night && night === null };
    const own: (Transferable | undefined | null)[] = [shape.vertices, shape.relief.buffer, shape.rocks?.buffer, albedo, mask?.buffer, night?.buffer];
    post(tile, own.filter((t) => t !== undefined && t !== null));
  } catch (e) {
    closePicture(albedo);
    throw e;
  }
}

scope.onmessage = (ev: MessageEvent<GroundRequest>): void => {
  const msg = ev.data;
  const fail = (id: number) => (e: unknown): void => post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) });
  if (msg.type === 'init') {
    shop = open(msg);
    shop.then(() => post({ type: 'ready' }), fail(-1));
  } else run(msg).catch(fail(msg.id));
};
