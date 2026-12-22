/**
 * Messages between the terrain streamer (main thread) and its tile workers. A job produces everything a
 * render tile needs: the terrain-core bake (65 x 65 heights, 256 x 256 normal/material map) and, when the
 * tile sits at a level that has image data of its own, the decoded image tiles.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TileSourceSpec } from '@/core/contracts/terrain';
import type { TileKey } from '@/core/geo/cubeSphere';

export interface WorkerInit {
  type: 'init';
  /** Definitions the height authority needs (bodies and sites; the other sections may be empty). */
  defs: DefLibrary;
  /**
   * Where the worker reads tiles from: it calls `createTileSource(source)` (src/terrain). Its URLs are
   * absolute (`absoluteTileSourceSpec`): a worker resolves a relative URL against its own script.
   */
  source: TileSourceSpec;
  /**
   * A port to the page's one reader of packs (src/terrain/packReader.ts; transferred with this message). With
   * it the worker reads through that reader (`connectPackReader`) and makes no pack source of its own: the
   * pack list, the indexes, the boot pack, the cache and every byte range are then read once for the page.
   */
  port?: MessagePort;
  /** Bodies with terrain to serve. */
  bodies: string[];
  /** Decoded-tile cache budget of the worker's height authority, bytes. */
  cacheBytes: number;
}

export interface TileJob {
  type: 'tile';
  id: number;
  bodyId: string;
  tileset: string;
  key: TileKey;
  /** Fetch and decode the albedo image and the aux bytes (water mask, land cover) of this very tile. */
  image: boolean;
  /** Fetch and decode the night-light image of this very tile. */
  night: boolean;
  /** Somebody waits for this tile: its bytes are asked for as `first` (TileSource). */
  first: boolean;
}

export type WorkerRequest = WorkerInit | TileJob;

export interface TileResult {
  type: 'tile';
  id: number;
  /** 65 x 65 float32 heights (m above the reference radius), row = v. */
  heights: Float32Array<ArrayBuffer>;
  hMin: number;
  hMax: number;
  /** 256 x 256 rgba8: encoded slopes, AO, material weight (terrain-core NormalMaterialBake). */
  normal: Uint8Array<ArrayBuffer>;
  slopeScale: number;
  /** False when the bake ran on incomplete data (a bake bug: prepareTile loads everything). */
  complete: boolean;
  /** Decoded albedo (premultiplyAlpha 'none', colorSpaceConversion 'none'); null when not requested. */
  albedo: ImageBitmap | null;
  /** 256 x 256 x 2 bytes: r = water mask (0 land .. 255 water), g = land-cover class id; null when not requested. */
  aux: Uint8Array<ArrayBuffer> | null;
  /** Night lights, NIGHT_SIZE x NIGHT_SIZE bytes (nightImage.ts); null when not requested or when the tile is completely dark. */
  night: Uint8Array<ArrayBuffer> | null;
  nightDark: boolean;
  /**
   * Diagnostics, milliseconds: `bakeMs` from the start of the job until the bake is done (the heights read
   * and the bake itself); `imageMs` what the image layers, read and decoded beside it, took beyond that.
   */
  bakeMs: number;
  imageMs: number;
}

export interface WorkerReady {
  type: 'ready';
}

export interface WorkerFailure {
  type: 'error';
  /** Job id, or -1 for an initialisation failure. */
  id: number;
  message: string;
}

export type WorkerResponse = TileResult | WorkerReady | WorkerFailure;

/** Options every image tile is decoded with (row 5). */
export const IMAGE_DECODE_OPTIONS: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
